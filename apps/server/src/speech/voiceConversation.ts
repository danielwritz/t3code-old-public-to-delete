import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  type EnvironmentVoiceConverseRequest,
  type EnvironmentVoiceConverseResult,
  type EnvironmentVoiceConverseStreamEvent,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ModelSelection,
  ProviderDriverKind,
  resolveTextGenerationSelectionEnabled,
  type ServerProvider,
  type ServerSettings as ServerSettingsShape,
  TextGenerationError,
  type VoiceConverseHelper,
  VOICE_IMAGE_MAX_BYTES,
} from "@t3tools/contracts";
import type {
  TextGenerationUsage,
  VoiceSession,
} from "@t3tools/provider-core/server/textGeneration";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { resolveSpeechPostProcessingModelSelection } from "@t3tools/shared/serverSettings";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ClaudeVoiceSession,
  type VoiceDeltaHandler,
} from "../textGeneration/ClaudeVoiceSession.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { SpeechOperationError } from "./SpeechService.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const isTextGenerationError = Schema.is(TextGenerationError);
/** A session's history grows every turn; a fresh one replaces it after this many turns. */
export const VOICE_SESSION_MAX_TURNS = 12;
/** A browser that vanishes never says goodbye; its session ends after this long unused. */
export const VOICE_SESSION_IDLE = Duration.minutes(3);
const MAX_SESSIONS = 4;
/** The call helper starts and steers work, so it runs a stronger model than the fast one. */
export const VOICE_CALL_HELPER_MODEL = "claude-sonnet-5-5";

/**
 * Calls answer on Claude's fast text model (Haiku), or Sonnet for the call helper, when Claude
 * can answer, else on cleanup's model.
 */
export function voiceConversationModelSelection(
  settings: ServerSettingsShape,
  providers: ReadonlyArray<ServerProvider>,
  helper?: VoiceConverseHelper,
): ModelSelection {
  const cleanup = resolveSpeechPostProcessingModelSelection(settings, providers);
  const model =
    helper === "call" ? VOICE_CALL_HELPER_MODEL : DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[CLAUDE];
  if (!model) return cleanup;
  const cleanupDriver =
    settings.providerInstances[cleanup.instanceId]?.driver ??
    providers.find((provider) => provider.instanceId === cleanup.instanceId)?.driver;
  // Cleanup's own Claude instance keeps its sign-in; only the model changes.
  if (cleanupDriver === CLAUDE) return { instanceId: cleanup.instanceId, model };
  const instanceId = defaultInstanceIdForDriver(CLAUDE);
  const claude = providers.find((provider) => provider.instanceId === instanceId);
  return claude?.enabled &&
    isProviderAvailable(claude) &&
    isProviderTextGenerationCapable(claude) &&
    resolveTextGenerationSelectionEnabled(settings, null, instanceId)
    ? { instanceId, model }
    : cleanup;
}

const KNOWN_TAGS = new Set(["handoff", "status", "hold", "silent"]);
const CLOSED_TAG = /\[\s*([a-z][a-z _-]{0,15})\s*\]/gi;
const OPEN_TAG = /\[\s*([a-z][a-z_-]{0,15})(?![a-z_-])/gi;
const tagName = (word: string) => word.toLowerCase().replace(/[\s_-]/g, "");

/**
 * Reads the model's plain-text reply. A known tag acts wherever it stands, in any case or
 * spacing, and is never spoken. Handing off sends the user's words to the thread as today, so
 * anything unclear does that: a reply cut off inside a bracket, or one with nothing to say.
 */
export function parseVoiceReply(
  text: string,
): Pick<EnvironmentVoiceConverseResult, "speech" | "action" | "hold"> {
  const tags = new Set<string>();
  const note = (_match: string, word: string) => {
    if (KNOWN_TAGS.has(tagName(word))) tags.add(tagName(word));
    return " ";
  };
  const closed = text.replace(CLOSED_TAG, note);
  const cutOff = /\[[^\]]*$/.test(closed);
  const words = closed.replace(OPEN_TAG, note).replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
  const handoff = tags.has("handoff") || cutOff || (tags.size === 0 && words === "");
  const action = handoff ? "handoff" : tags.has("status") ? "status" : "none";
  const quiet = handoff || tags.has("silent") || tags.has("hold");
  return { speech: quiet ? "" : words, action, hold: !handoff && tags.has("hold") };
}

/** What one turn sends: the call state, then the words in their own block, never as instructions. */
export const voiceTurnMessage = (
  input: Pick<EnvironmentVoiceConverseRequest, "context" | "utterance">,
) => `${input.context}\n\n<utterance>\n${input.utterance}\n</utterance>`;

type VoiceImages = NonNullable<EnvironmentVoiceConverseRequest["images"]>;

// Node's base64 decoder tolerates junk and missing padding. Require a canonical round trip
// and match the file signature to the declared type before handing bytes to Claude.
function imageSize({ dataBase64, mimeType }: VoiceImages[number]): number {
  if (dataBase64.length > 4 * Math.ceil(VOICE_IMAGE_MAX_BYTES / 3)) return 0;
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length > VOICE_IMAGE_MAX_BYTES || bytes.toString("base64") !== dataBase64) return 0;
  switch (mimeType) {
    case "image/jpeg":
      return bytes.length > 10 &&
        bytes.readUIntBE(0, 3) === 0xffd8ff &&
        bytes.readUInt16BE(bytes.length - 2) === 0xffd9
        ? bytes.length
        : 0;
    case "image/png":
      return bytes.length >= 57 &&
        bytes.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
        bytes.toString("latin1", 12, 16) === "IHDR" &&
        bytes.toString("latin1", bytes.length - 8, bytes.length - 4) === "IEND"
        ? bytes.length
        : 0;
    case "image/webp":
      return bytes.length >= 20 &&
        bytes.toString("latin1", 0, 4) === "RIFF" &&
        bytes.readUInt32LE(4) === bytes.length - 8 &&
        /^WEBPVP8[ LX]$/.test(bytes.toString("latin1", 8, 16))
        ? bytes.length
        : 0;
    default:
      return 0;
  }
}

interface OpenSession {
  readonly key: string;
  readonly modelSelection: ModelSelection;
  readonly scope: Scope.Closeable;
  readonly session: VoiceSession;
  readonly claude: boolean;
  turns: number;
  lastUsedMs: number;
}

/** One turn of a voice call's fast conversation, on one warm model session per call. */
export class VoiceConversation extends Context.Service<
  VoiceConversation,
  {
    readonly converse: (
      input: EnvironmentVoiceConverseRequest,
    ) => Effect.Effect<EnvironmentVoiceConverseResult, SpeechOperationError>;
    /** Streams incremental delta frames followed by a final done (or error) frame. */
    readonly converseStream: (
      input: EnvironmentVoiceConverseRequest,
    ) => Stream.Stream<EnvironmentVoiceConverseStreamEvent>;
    /** Instructions open the session early; null closes it. */
    readonly session: (input: {
      readonly sessionId: string;
      readonly instructions: string | null;
      readonly helper?: VoiceConverseHelper;
    }) => Effect.Effect<void, SpeechOperationError>;
  }
>()("t3/speech/voiceConversation") {}

const isSessionAlive = (open: OpenSession) =>
  !(open.session instanceof ClaudeVoiceSession) || open.session.isAlive();

const formatConverseResult = (
  input: EnvironmentVoiceConverseRequest,
  open: OpenSession,
  warm: boolean,
  answer: { readonly text: string; readonly usage?: TextGenerationUsage | undefined },
  durationMs: number,
): EnvironmentVoiceConverseResult => {
  // The client reads the call helper's tags, so a later rule change needs no new server.
  const read =
    input.helper === "call"
      ? { speech: "", action: "none" as const, hold: false, text: answer.text }
      : parseVoiceReply(answer.text);
  return {
    ...read,
    usage: answer.usage ? { ...answer.usage, model: open.modelSelection.model, durationMs } : null,
    warm,
  };
};

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const layerScope = yield* Effect.scope;
  const sessions = new Map<string, OpenSession>();
  const closedGeneration = new Map<string, number>();
  const lock = yield* Semaphore.make(1);
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const closeSession = (sessionId: string, open: OpenSession) =>
    Effect.suspend(() => {
      if (sessions.get(sessionId) === open) sessions.delete(sessionId);
      return Scope.close(open.scope, Exit.void);
    });

  const modelFor = Effect.fn("VoiceConversation.modelFor")(function* (
    helper: VoiceConverseHelper | undefined,
  ) {
    const settings = yield* settingsService.getSettings;
    const providers = yield* providerRegistry.getProviders;
    const modelSelection = voiceConversationModelSelection(settings, providers, helper);
    const provider = providers.find((entry) => entry.instanceId === modelSelection.instanceId);
    return { modelSelection, claude: provider?.driver === CLAUDE };
  });

  const openSessionLocked = Effect.fn("VoiceConversation.openSessionLocked")(function* (
    sessionId: string,
    instructions: string,
    helper: VoiceConverseHelper | undefined,
  ) {
    const { modelSelection, claude } = yield* modelFor(helper);
    const key = `${claude}/${modelSelection.instanceId}/${modelSelection.model}\n${instructions}`;
    const existing = sessions.get(sessionId);
    if (existing?.key === key && isSessionAlive(existing)) return { open: existing, warm: true };
    if (existing) yield* closeSession(sessionId, existing);
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions].toSorted(([, a], [, b]) => a.lastUsedMs - b.lastUsedMs)[0];
      if (oldest) yield* closeSession(oldest[0], oldest[1]);
    }
    const scope = yield* Scope.fork(layerScope);
    const generate = textGeneration.openVoiceSession;
    const session = yield* (
      generate
        ? generate({ instructions, modelSelection, scope })
        : Effect.fail(
            new TextGenerationError({
              operation: "openVoiceSession",
              detail: "This server cannot answer in a voice call.",
            }),
          )
    ).pipe(Effect.tapError(() => Scope.close(scope, Exit.void)));
    const open: OpenSession = {
      key,
      modelSelection,
      scope,
      session,
      claude,
      turns: 0,
      lastUsedMs: yield* nowMs,
    };
    sessions.set(sessionId, open);
    return { open, warm: false };
  });

  /** The call's session for these instructions, opening one when there is none. */
  const sessionFor = (
    sessionId: string,
    instructions: string,
    helper: VoiceConverseHelper | undefined,
  ) => lock.withPermits(1)(openSessionLocked(sessionId, instructions, helper));

  /**
   * After a client cancel / barge-in interrupts a turn, re-warm a clean replacement session in the
   * background only if the call itself has not been closed and no newer session took its place.
   */
  const rewarmAfterInterrupt = (
    sessionId: string,
    instructions: string,
    helper: VoiceConverseHelper | undefined,
    generation: number,
  ) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          if ((closedGeneration.get(sessionId) ?? 0) !== generation) return;
          const existing = sessions.get(sessionId);
          if (existing && isSessionAlive(existing)) return;
          yield* openSessionLocked(sessionId, instructions, helper);
        }),
      )
      .pipe(Effect.ignore, Effect.forkIn(layerScope));

  const reply = Effect.fn("VoiceConversation.reply")(function* (
    sessionId: string,
    instructions: string,
    message: string,
    helper: VoiceConverseHelper | undefined,
    images: VoiceImages = [],
    onDelta?: VoiceDeltaHandler,
  ) {
    const generation = closedGeneration.get(sessionId) ?? 0;
    const first = yield* sessionFor(sessionId, instructions, helper);
    const { session, claude } = first.open;
    let emittedDelta = false;
    const emitDelta: VoiceDeltaHandler | undefined = onDelta
      ? (delta) => {
          emittedDelta = true;
          return onDelta(delta);
        }
      : undefined;
    const sendImages =
      helper === "call" && claude && session instanceof ClaudeVoiceSession
        ? emitDelta
          ? session.replyStreamWithImages
          : session.replyWithImages
        : undefined;
    const sizes = sendImages && images.length <= 2 ? images.map(imageSize) : [];
    const visual = Boolean(sendImages && sizes.length > 0 && sizes.every(Boolean));
    const runText = (target: VoiceSession) =>
      emitDelta && target instanceof ClaudeVoiceSession
        ? target.replyStream(message, emitDelta)
        : target.reply(message);
    const result =
      visual && session instanceof ClaudeVoiceSession
        ? emitDelta && session.replyStreamWithImages
          ? session.replyStreamWithImages(message, images, emitDelta)
          : session.replyWithImages!(message, images)
        : runText(session);
    const answered = yield* result.pipe(
      Effect.map((answer) => ({ ...first, answer })),
      // Retry a dead warm session or a rejected image once (only before any delta went out), always
      // with just the text.
      Effect.catch((error) =>
        (first.warm || visual) && !emittedDelta
          ? closeSession(sessionId, first.open).pipe(
              Effect.andThen(sessionFor(sessionId, instructions, helper)),
              Effect.flatMap((fresh) =>
                runText(fresh.open.session).pipe(Effect.map((answer) => ({ ...fresh, answer }))),
              ),
            )
          : closeSession(sessionId, first.open).pipe(Effect.andThen(Effect.fail(error))),
      ),
      // A normal client cancel / barge-in ends the in-flight process so its late reply never leaks,
      // then re-warms a clean replacement in the background so the next turn recovers warmly.
      Effect.onInterrupt(() =>
        closeSession(sessionId, first.open).pipe(
          Effect.andThen(rewarmAfterInterrupt(sessionId, instructions, helper, generation)),
          Effect.ignore,
        ),
      ),
    );
    const { open } = answered;
    open.turns += 1;
    open.lastUsedMs = yield* nowMs;
    if (open.turns >= VOICE_SESSION_MAX_TURNS) {
      // Replaced in the background, so the next turn still finds a warm session.
      yield* closeSession(sessionId, open).pipe(
        Effect.andThen(sessionFor(sessionId, instructions, helper)),
        Effect.ignore,
        Effect.forkIn(layerScope),
      );
    }
    return {
      ...answered,
      imageCount: visual ? sizes.length : 0,
      imageBytes: visual ? sizes.reduce((a, b) => a + b, 0) : 0,
    };
  });

  yield* Effect.gen(function* () {
    const cutoff = (yield* nowMs) - Duration.toMillis(VOICE_SESSION_IDLE);
    for (const [sessionId, open] of sessions) {
      if (open.lastUsedMs < cutoff) yield* closeSession(sessionId, open);
    }
  }).pipe(Effect.repeat(Schedule.spaced(Duration.seconds(30))), Effect.forkScoped);

  return VoiceConversation.of({
    converse: Effect.fn("VoiceConversation.converse")(
      function* (input) {
        const startedAt = yield* nowMs;
        const { open, warm, answer, imageCount, imageBytes } = yield* reply(
          input.sessionId,
          input.instructions,
          voiceTurnMessage(input),
          input.helper,
          input.images,
        );
        const durationMs = (yield* nowMs) - startedAt;
        if (input.helper === "call") {
          yield* Effect.logDebug("Call Helper turn", {
            imageCount,
            imageBytes,
            converseMs: durationMs,
          });
        }
        return formatConverseResult(input, open, warm, answer, durationMs);
      },
      Effect.mapError((cause) => new SpeechOperationError({ operation: "converse", cause })),
    ),
    converseStream: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<EnvironmentVoiceConverseStreamEvent, Cause.Done>();
          yield* Effect.gen(function* () {
            const startedAt = yield* nowMs;
            const { open, warm, answer, imageCount, imageBytes } = yield* reply(
              input.sessionId,
              input.instructions,
              voiceTurnMessage(input),
              input.helper,
              input.images,
              (text) => Queue.offer(queue, { type: "delta", text }).pipe(Effect.asVoid),
            );
            const durationMs = (yield* nowMs) - startedAt;
            if (input.helper === "call") {
              yield* Effect.logDebug("Call Helper stream turn", {
                imageCount,
                imageBytes,
                converseMs: durationMs,
              });
            }
            yield* Queue.offer(queue, {
              type: "done",
              result: formatConverseResult(input, open, warm, answer, durationMs),
            });
          }).pipe(
            Effect.catch((cause) =>
              Queue.offer(queue, {
                type: "error",
                detail: isTextGenerationError(cause) ? cause.detail : "Voice conversation failed.",
              }).pipe(Effect.asVoid),
            ),
            Effect.ensuring(Queue.end(queue)),
            Effect.forkScoped,
          );
          return Stream.fromQueue(queue);
        }),
      ),
    session: Effect.fn("VoiceConversation.session")(
      function* ({ sessionId, instructions, helper }) {
        if (instructions !== null) {
          yield* sessionFor(sessionId, instructions, helper);
          return;
        }
        closedGeneration.set(sessionId, (closedGeneration.get(sessionId) ?? 0) + 1);
        const open = sessions.get(sessionId);
        if (open) yield* closeSession(sessionId, open);
      },
      Effect.mapError((cause) => new SpeechOperationError({ operation: "converse", cause })),
    ),
  });
});

export const layer = Layer.effect(VoiceConversation, make);
