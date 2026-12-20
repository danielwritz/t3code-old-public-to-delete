// Fork-only (#43): one warm Claude Code process per voice call, so a turn skips the CLI's start.
import { type EnvironmentVoiceConverseRequest, TextGenerationError } from "@t3tools/contracts";
import type {
  TextGenerationUsage,
  VoiceSession,
} from "@t3tools/provider-core/server/textGeneration";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const OPERATION = "openVoiceSession";
const REPLY_TIMEOUT = Duration.seconds(15);
// Ending stdin makes Claude Code exit; a kill is only the fallback, since a shell wrapper would
// survive it on Windows and leave the CLI running.
const EXIT_GRACE = Duration.seconds(3);

const tokenCount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/** Token use and API-price figure from one `result` message, when the CLI reports them. */
export function claudeResultUsage(
  result: Record<string, unknown>,
): TextGenerationUsage | undefined {
  const usage = result.usage;
  if (!Predicate.isObject(usage)) return undefined;
  const cost = result.total_cost_usd;
  return {
    inputTokens: tokenCount(usage.input_tokens),
    outputTokens: tokenCount(usage.output_tokens),
    cacheReadTokens: tokenCount(usage.cache_read_input_tokens),
    cacheCreationTokens: tokenCount(usage.cache_creation_input_tokens),
    costUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
  };
}

type Images = NonNullable<EnvironmentVoiceConverseRequest["images"]>;
export type VoiceDeltaHandler = (delta: string) => Effect.Effect<void>;

/** Extracts incremental text chunks from Claude CLI `--include-partial-messages` stream frames. */
export function extractClaudeStreamDelta(message: Record<string, unknown>): string | undefined {
  const event =
    message.type === "stream_event" && Predicate.isObject(message.event) ? message.event : message;
  if (event.type !== "content_block_delta" || !Predicate.isObject(event.delta)) {
    return undefined;
  }
  if (event.delta.type !== "text_delta" || typeof event.delta.text !== "string") {
    return undefined;
  }
  return event.delta.text.length > 0 ? event.delta.text : undefined;
}

// Only this concrete session can take pixels or stream incremental deltas. Generic provider
// sessions stay text-only and buffered.
export class ClaudeVoiceSession implements VoiceSession {
  readonly reply: VoiceSession["reply"];
  readonly replyWithImages:
    | ((message: string, images: Images) => ReturnType<VoiceSession["reply"]>)
    | undefined;
  readonly replyStream: (
    message: string,
    onDelta: VoiceDeltaHandler,
  ) => ReturnType<VoiceSession["reply"]>;
  readonly replyStreamWithImages:
    | ((
        message: string,
        images: Images,
        onDelta: VoiceDeltaHandler,
      ) => ReturnType<VoiceSession["reply"]>)
    | undefined;
  readonly isAlive: () => boolean;

  constructor(
    reply: VoiceSession["reply"],
    replyWithImages: ClaudeVoiceSession["replyWithImages"],
    options?: {
      readonly replyStream?: ClaudeVoiceSession["replyStream"];
      readonly replyStreamWithImages?: ClaudeVoiceSession["replyStreamWithImages"];
      readonly isAlive?: () => boolean;
    },
  ) {
    this.reply = reply;
    this.replyWithImages = replyWithImages;
    this.replyStream = options?.replyStream ?? ((message) => reply(message));
    this.replyStreamWithImages =
      options?.replyStreamWithImages ??
      (replyWithImages ? (message, images) => replyWithImages(message, images) : undefined);
    this.isAlive = options?.isAlive ?? (() => true);
  }
}

function directAnthropic(env: NodeJS.ProcessEnv) {
  return Object.entries(env).every(([key, value]) => {
    if (!value) return true;
    if (key.toUpperCase() === "ANTHROPIC_BASE_URL") {
      return /^https:\/\/api\.anthropic\.com\/?$/i.test(value);
    }
    return !/^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY|CUSTOM)/i.test(key);
  });
}

function userLine(message: string, images?: Images) {
  const content = images?.length
    ? [
        ...images.map(({ mimeType, dataBase64 }) => ({
          type: "image",
          source: { type: "base64", media_type: mimeType, data: dataBase64 },
        })),
        { type: "text", text: message },
      ]
    : message;
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

const failure = (detail: string, cause?: unknown) =>
  new TextGenerationError({ operation: OPERATION, detail, ...(cause ? { cause } : {}) });

type SessionEvent =
  | { readonly kind: "delta"; readonly text: string }
  | { readonly kind: "result"; readonly message: Record<string, unknown> };

/**
 * Starts `command` (a `claude -p` stream-json session) in `scope`. Turns run one at a time and
 * each takes incremental `stream_event`/`content_block_delta` text chunks followed by the next
 * `result`. A failed, timed-out or interrupted turn ends the process, so a late answer can never
 * be read as the next turn's.
 */
export const openClaudeVoiceSession = Effect.fn("openClaudeVoiceSession")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly launchEnv?: NodeJS.ProcessEnv | undefined;
  readonly scope: Scope.Scope;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lines = yield* Queue.unbounded<string, Cause.Done>();
  const events = yield* Queue.unbounded<SessionEvent, Cause.Done>();
  const turns = yield* Semaphore.make(1);
  const command = ChildProcess.make(input.command, [...input.args], {
    cwd: input.cwd,
    env: input.env,
    shell: input.shell,
    stdin: { stream: Stream.encodeText(Stream.fromQueue(lines)) },
    forceKillAfter: "1 second",
  });
  const child = yield* spawner.spawn(command).pipe(
    Effect.provideService(Scope.Scope, input.scope),
    Effect.mapError((cause) => failure("Failed to start the Claude voice session.", cause)),
  );

  let ended = false;
  const end = Effect.gen(function* () {
    if (ended) return;
    ended = true;
    yield* Queue.end(lines);
    const exited = yield* child.exitCode.pipe(
      Effect.timeoutOption(EXIT_GRACE),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isSome(exited)) return;
    yield* child.kill().pipe(Effect.ignore);
  }).pipe(Effect.uninterruptible);
  yield* Scope.addFinalizer(input.scope, end);

  yield* child.stdout.pipe(
    Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
    Stream.runForEach((message) => {
      if (!Predicate.isObject(message)) return Effect.void;
      if (message.type === "result") {
        return Queue.offer(events, { kind: "result", message });
      }
      const delta = extractClaudeStreamDelta(message);
      return delta !== undefined
        ? Queue.offer(events, { kind: "delta", text: delta })
        : Effect.void;
    }),
    Effect.ignore,
    Effect.ensuring(Queue.end(events)),
    Effect.forkIn(input.scope),
  );
  yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(input.scope));

  const turn = Effect.fn("ClaudeVoiceSession.turn")(
    function* (message: string, images?: Images, onDelta?: VoiceDeltaHandler) {
      if (ended) return yield* failure("The voice session has ended.");
      if (!(yield* Queue.offer(lines, userLine(message, images)))) {
        return yield* failure("The voice session has ended.");
      }
      const waitForResult = Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events).pipe(
            Effect.mapError(() => failure("The voice session ended during a turn.")),
          );
          if (event.kind === "delta") {
            if (onDelta) yield* onDelta(event.text);
            continue;
          }
          return event.message;
        }
      });
      const result = yield* waitForResult.pipe(
        Effect.timeoutOption(REPLY_TIMEOUT),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(failure("The voice session did not answer in time.")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (result.is_error === true || typeof result.result !== "string") {
        return yield* failure(
          !images && typeof result.result === "string" && result.result.trim()
            ? `Claude could not answer: ${result.result.trim()}`
            : "Claude could not answer.",
        );
      }
      return { text: result.result, usage: claudeResultUsage(result) };
    },
    Effect.tapError(() => end),
    Effect.onInterrupt(() => end),
  );

  const allowImages = directAnthropic(input.env) && directAnthropic(input.launchEnv ?? {});
  return new ClaudeVoiceSession(
    (message) => turns.withPermits(1)(turn(message)),
    allowImages ? (message, images) => turns.withPermits(1)(turn(message, images)) : undefined,
    {
      replyStream: (message, onDelta) => turns.withPermits(1)(turn(message, undefined, onDelta)),
      replyStreamWithImages: allowImages
        ? (message, images, onDelta) => turns.withPermits(1)(turn(message, images, onDelta))
        : undefined,
      isAlive: () => !ended,
    },
  );
});
