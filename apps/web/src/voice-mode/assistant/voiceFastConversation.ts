// Fork-only: connects the per-call conversation runtime (#43) to a real model. Each open voice
// call gets its own memory; the model answers in conversation and hands work to the thread.
import type {
  EnvironmentVoiceConverseRequest,
  EnvironmentVoiceConverseResult,
  EnvironmentVoiceConverseSessionRequest,
  OrchestrationV2ShellThreadStatus,
} from "@t3tools/contracts";

import * as Schema from "effect/Schema";

import type { VoiceCallContextLine, VoiceCallHandoffContext } from "../voiceMessageFormat";
import type { VoiceFastUsage } from "../voiceModeStore";
import type { CallOrigin, VoiceActionReceipt } from "./actionContract";
import { recordTurnLatency, useAssistantDebugStore } from "./assistantDebugStore";
import {
  createCallHelper,
  type CallHelper,
  type CallHelperActions,
  type CallHelperWorkAction,
  type ThreadSettled,
} from "./callHelper/callHelper";
import { callHelperInstructions } from "./callHelper/callHelperInstructions";
import { readTags, type HelperTag } from "./callHelper/callHelperTags";
import type { VoiceCallMemorySnapshot, VoiceExchange } from "./voiceCallMemory";
import {
  createVoiceCallRuntime,
  type VoiceConversationModel,
  type VoiceSpeakerPort,
  type VoiceTimingEvent,
} from "./voiceCallRuntime";
import { voiceInstructionText, type VoiceCallScope } from "./voiceInstructions";
import {
  composeVoiceTurnContext,
  resultDeliveryKey,
  type VoiceCallSnapshot,
} from "./voiceInstructionsContext";
import { isSilentReply } from "./voiceInstructionsPolicy";
import { createVoiceStatusPort } from "./voiceStatusPort";

/** Model-facing, so plain and short. The server reads the tags; they are never spoken. */
const REPLY_FORMAT = `Reply format
Reply with the words to say aloud, as plain sentences. Start with one tag only when it applies:
- [handoff] for anything the thread should know or act on, however it is phrased: work, decisions, corrections, plans, preferences, ideas (even unsure or half-finished ones), and any feedback, complaint, observation or puzzled remark about the work, a product or this app. Also any request to stop, cancel or change work (always, even when the call state shows no job), to send something or the conversation to the thread, and anything that needs facts you do not have. The user never has to say "tell the thread". Write nothing after it: the thread's own agent takes over and gets this call's recent lines.
- [status] only when the user asks how this thread's work is going; you will hear the answer. You may add one short line to say while you check.
- [hold] when the user asked you to wait quietly. Write nothing after it.
- [silent] when nothing should be said, for example "stop talking" or a bare "stop".
Answer without a tag only for small talk, greetings and thanks, "say that again", and questions the call state above already answers. On this call a note, a wish or feedback is passed on with [handoff]; the thread keeps it. When unsure, use [handoff]: an extra message costs little, a lost one costs a lot.

What the app does before you hear the words
- Opens a thread on screen: "take me to", "open", "show me" a thread. It matches names that sound close and asks when two fit.
- Moves this call: "move this call to" a thread, "back to Everything".
If such a request still reaches you, use [handoff], so the thread can find it. Never say you cannot do something; use [handoff] instead.`;

/** Said by the helper at every hand-off, so passing words on is never silent. */
export const HANDOFF_LINE = "I'll pass that on.";
/** Past this, a helper reply counts as failed and the words go to the thread at once. */
export const HELPER_REPLY_LIMIT_MS = 8_000;
/** The call helper reads the whole board and may start work, so it gets longer to answer. */
export const CALL_HELPER_REPLY_LIMIT_MS = 12_000;
/** A helper that starts listening this long after the call began missed the call's first lines. */
const HELPER_LATE_MS = 10_000;

export function fastConversationInstructions(scope: VoiceCallScope): string {
  return `${voiceInstructionText(scope)}\n\n${REPLY_FORMAT}`;
}

const STATUS_LINES: Readonly<Record<OrchestrationV2ShellThreadStatus, string>> = {
  idle: "is not working on anything right now",
  preparing: "is about to start",
  queued: "is about to start",
  starting: "is about to start",
  running: "is working right now",
  waiting: "is waiting before it can go on",
  completed: "has finished its last work",
  interrupted: "was stopped",
  cancelled: "was stopped",
  rolled_back: "was stopped",
  failed: "stopped because of an error",
};

/** What the call says after a status check. */
function statusLine(receipt: VoiceActionReceipt, title: string): string {
  const line = STATUS_LINES[receipt.summary as OrchestrationV2ShellThreadStatus];
  if (receipt.state === "complete" && line) return `${title} ${line}.`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- spoken in English, like the call runtime's other lines
  return `I could not check on ${title} just now. Ask me again, or open the thread to see it.`;
}

/** The #43 → #44 mapping: one call's memory as the context composer's snapshot. */
export function toVoiceCallSnapshot(input: {
  readonly callId: string;
  readonly scope: VoiceCallScope;
  readonly memory: VoiceCallMemorySnapshot;
  readonly nowMs: number;
  readonly toIso: (atMs: number) => string;
  readonly timeZone: string;
  readonly screen?: VoiceCallSnapshot["screen"];
}): VoiceCallSnapshot {
  const { callId, memory, toIso } = input;
  return {
    sessionKind: "voice-call",
    callId,
    scope: input.scope,
    now: toIso(input.nowMs),
    timeZone: input.timeZone,
    screen: input.screen ?? { threadId: null, title: null },
    subject: memory.subject,
    recap: memory.recap,
    exchanges: memory.recent.map(({ role, text, atMs, spokenChars }) => ({
      role: role === "user" ? ("user" as const) : ("assistant" as const),
      text,
      at: toIso(atMs),
      ...(spokenChars === undefined ? {} : { spokenChars }),
    })),
    unresolvedReferences: memory.unresolvedReferences,
    jobs: memory.jobs.map((job) => ({
      requestId: job.requestId,
      label: job.label,
      sourceTitle:
        input.scope.kind === "thread" && job.threadId === input.scope.threadId
          ? input.scope.threadTitle
          : job.threadId,
      ownerCallId: callId,
      state: job.state,
      receipt: null,
      updatedAt: toIso(job.updatedAtMs),
      ...(job.summary === undefined ? {} : { resultText: job.summary }),
    })),
    events: [],
    // The runtime itself announces results; played ones must never be announced again.
    spokenResultKeys: memory.jobs
      .filter((job) => job.delivery === "played")
      .map((job) => resultDeliveryKey(job)),
    pendingConfirmations: [],
    otherCalls: [],
    acknowledgementPlayed: false,
  };
}

export interface FastConversationCall {
  readonly callId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  /** Wall-clock time the call began. */
  readonly joinedAt?: number;
  /** This call runs the call helper, which starts and steers threads. */
  readonly helper?: boolean;
}

/** The host's thread actions for one call; `settled` hears when a thread it used finishes. */
export type CallHelperHost = (
  call: Pick<FastConversationCall, "callId" | "environmentId" | "threadId" | "title">,
  settled: (threadId: string, outcome: ThreadSettled) => void,
) => CallHelperActions & { readonly close: () => void };

type StatusLookup = Parameters<typeof createVoiceStatusPort>[1];

export interface TagPrefixStreamCallbacks {
  readonly onTagsReady?: (tags: ReadonlyArray<HelperTag>) => void;
  readonly onSpokenDelta?: (delta: string) => void;
}

export interface TagPrefixStreamResult {
  readonly raw: string;
  readonly tags: ReadonlyArray<HelperTag>;
  readonly spoken: string;
}

export interface TagPrefixStreamParser {
  push(chunk: string): void;
  finish(): TagPrefixStreamResult;
}

/**
 * Pure streaming parser for Call Helper replies where leading `{...}` tags precede spoken text.
 * Emits parsed tags on the first spoken char, streams spoken deltas without leaking `{...}` tags,
 * and collects the exact `raw` reply for post-turn guard checks.
 */
export function createTagPrefixStreamParser(
  callbacks: TagPrefixStreamCallbacks = {},
): TagPrefixStreamParser {
  let raw = "";
  let phase: "prefix" | "spoken" = "prefix";
  let prefixBuffer = "";
  let inTag = false;
  let tagsEmitted = false;
  let parsedTags: ReadonlyArray<HelperTag> = [];
  let spoken = "";
  let pendingSep = false;
  let finished = false;

  const emitTagsIfNeeded = () => {
    if (tagsEmitted) return;
    tagsEmitted = true;
    parsedTags = readTags(prefixBuffer);
    callbacks.onTagsReady?.(parsedTags);
  };

  const emitSpoken = (delta: string) => {
    if (delta.length === 0) return;
    spoken += delta;
    callbacks.onSpokenDelta?.(delta);
  };

  return {
    push(chunk: string): void {
      if (finished || chunk.length === 0) return;
      raw += chunk;
      let i = 0;
      while (i < chunk.length) {
        if (phase === "prefix") {
          if (inTag) {
            const closeIdx = chunk.indexOf("}", i);
            if (closeIdx === -1) {
              prefixBuffer += chunk.slice(i);
              return;
            }
            prefixBuffer += chunk.slice(i, closeIdx + 1);
            inTag = false;
            i = closeIdx + 1;
            continue;
          }
          while (i < chunk.length && /\s/.test(chunk[i]!)) {
            prefixBuffer += chunk[i]!;
            i += 1;
          }
          if (i >= chunk.length) return;
          if (chunk[i] === "{") {
            inTag = true;
            prefixBuffer += "{";
            i += 1;
            continue;
          }
          phase = "spoken";
          emitTagsIfNeeded();
          continue;
        }

        if (inTag) {
          const closeIdx = chunk.indexOf("}", i);
          if (closeIdx === -1) return;
          inTag = false;
          pendingSep = true;
          i = closeIdx + 1;
          continue;
        }

        const openIdx = chunk.indexOf("{", i);
        const end = openIdx === -1 ? chunk.length : openIdx;
        let slice = chunk.slice(i, end);
        if (openIdx !== -1 && /^\s+$/.test(slice)) {
          // Whitespace directly before a mid-reply or trailing tag: wait to see if speech follows.
          pendingSep = true;
          inTag = true;
          i = openIdx + 1;
          continue;
        }
        if (slice.length > 0) {
          if (pendingSep) {
            pendingSep = false;
            if (spoken.length > 0 && !/\s$/.test(spoken) && !/^[\s.,!?;:)\]]/.test(slice)) {
              slice = ` ${slice}`;
            }
          }
          emitSpoken(slice);
        }
        if (openIdx !== -1) {
          inTag = true;
          i = openIdx + 1;
        } else {
          return;
        }
      }
    },

    finish(): TagPrefixStreamResult {
      if (!finished) {
        finished = true;
        emitTagsIfNeeded();
      }
      return { raw, tags: parsedTags, spoken };
    },
  };
}

/** Raised when `/api/voice/converse/stream` is unavailable on an older server (404/405/501). */
export class VoiceConverseStreamUnsupportedError extends Schema.TaggedError<VoiceConverseStreamUnsupportedError>()(
  "VoiceConverseStreamUnsupportedError",
  { status: Schema.Number },
) {
  override get message(): string {
    return `Voice converse stream unsupported (${this.status}).`;
  }
}

export const isVoiceConverseStreamUnsupportedError = Schema.is(VoiceConverseStreamUnsupportedError);

interface ParsedStreamFrame {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly result?: unknown;
  readonly detail?: unknown;
}

/**
 * Reads an SSE (`data: {...}\n\n`) or NDJSON (`{...}\n`) response from
 * `POST /api/voice/converse/stream`, emitting text deltas immediately and resolving with the final
 * `EnvironmentVoiceConverseResult`.
 */
export async function readVoiceConverseEventStream(
  response: Response,
  callbacks: { readonly onDelta?: (delta: string) => void } = {},
  signal?: AbortSignal,
): Promise<EnvironmentVoiceConverseResult> {
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    throw new VoiceConverseStreamUnsupportedError({ status: response.status });
  }
  if (!response.ok || !response.body) {
    throw new Error(`Voice converse stream failed (${response.status}).`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal?.aborted) {
    onAbort();
    throw new DOMException("Aborted", "AbortError");
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  let buffer = "";
  let doneResult: EnvironmentVoiceConverseResult | null = null;

  const consumeLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(":")) return;
    const jsonText = line.startsWith("data:") ? line.slice("data:".length).trim() : line;
    if (!jsonText.startsWith("{")) return;
    const frame = JSON.parse(jsonText) as ParsedStreamFrame;
    if (frame.type === "delta" && typeof frame.text === "string") {
      callbacks.onDelta?.(frame.text);
      return;
    }
    if (frame.type === "done" && frame.result && typeof frame.result === "object") {
      doneResult = frame.result as EnvironmentVoiceConverseResult;
      return;
    }
    if (frame.type === "error") {
      throw new Error(
        typeof frame.detail === "string" && frame.detail.trim()
          ? frame.detail
          : "Voice conversation stream failed.",
      );
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        consumeLine(line);
        newlineIdx = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consumeLine(buffer);
    if (!doneResult) {
      throw new Error("Voice conversation stream ended before returning a result.");
    }
    return doneResult;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export interface FastConversationDeps {
  readonly converse: (
    environmentId: string,
    payload: EnvironmentVoiceConverseRequest,
    signal: AbortSignal,
  ) => Promise<EnvironmentVoiceConverseResult>;
  /**
   * Optional streaming transport for `POST /api/voice/converse/stream`. Used automatically on Call
   * Helper turns when `capabilities(environmentId)?.voiceConverseStream === 1` (or when
   * `capabilities` is omitted) and falls back transparently to `converse` otherwise.
   */
  readonly converseStream?: (
    environmentId: string,
    payload: EnvironmentVoiceConverseRequest,
    signal: AbortSignal,
    callbacks: { readonly onDelta: (delta: string) => void },
  ) => Promise<EnvironmentVoiceConverseResult>;
  /** Capability lookup per environment; enables streaming only when `voiceConverseStream === 1`. */
  readonly capabilities?: (
    environmentId: string,
  ) => { readonly voiceConverseStream?: number } | null | undefined;
  /** Starts a call's model early and ends it with the call; failures only cost speed. */
  readonly setSession: (
    environmentId: string,
    payload: EnvironmentVoiceConverseSessionRequest,
  ) => Promise<void>;
  /** Bound once per call, when it opens. */
  readonly bindStatus: (environmentId: string) => StatusLookup;
  readonly speaker: VoiceSpeakerPort;
  readonly newId: () => string;
  readonly now?: () => number;
  readonly wallClock?: () => number;
  readonly timeZone?: string;
  readonly onUsage?: (callId: string, usage: VoiceFastUsage) => void;
  readonly onFirstPhrase?: (callId: string) => void;
  readonly onError?: (callId: string, message: string) => void;
  readonly onTiming?: (event: VoiceTimingEvent) => void;
  /** Present when this window can run the call helper. */
  readonly callHelper?: CallHelperHost;
  /** The "Second look" setting, read at each helper turn. */
  readonly secondLook?: () => boolean;
  /** Called with the tags and resolved start/send actions Call Helper actually ran in a turn. */
  readonly onHelperActions?: (
    callId: string,
    tags: ReadonlyArray<HelperTag>,
    work: ReadonlyArray<CallHelperWorkAction>,
  ) => void;
  /** Called once leading `{...}` action tags finish streaming on a Call Helper turn. */
  readonly onTagsReady?: (callId: string, tags: ReadonlyArray<HelperTag>) => void;
  /** Called incrementally with spoken text chunks once leading `{...}` tags finish streaming. */
  readonly onSpokenDelta?: (callId: string, delta: string) => void;
  /** When true, Call Helper renders `<board>` with `buildCuratedBoardDigest` + per-call delta state. */
  readonly useCuratedDigest?: boolean;
}

/** "handoff" and "failed" both send the words to the thread as today. */
export type FastConversationOutcome = "answered" | "handoff" | "failed";

interface OpenCall extends FastConversationCall {
  /** Follows a rename in place, so a turn in flight still finds its own call. */
  title: string;
  /** This call's own model session on the server: never shared, not even with a reopened call. */
  readonly sessionId: string;
  /** Fixed when the call opens: a renamed thread would otherwise cost a cold session start. */
  readonly instructions: string;
  usage: VoiceFastUsage | null;
  outcome: FastConversationOutcome | null;
  /** Wall-clock time this memory began. */
  readonly openedAt: number;
  /** Transcript positions of requests already sent to the thread. */
  readonly sent: Set<number>;
  /** Active per-turn streaming callbacks (when passed to `fast.converse`). */
  turnStreamCallbacks: TagPrefixStreamCallbacks | null;
  /** Set when the call helper runs this call. */
  running: { readonly core: CallHelper; readonly close: () => void } | null;
}

const callsWithHelper = new Map<string, CallHelper>();
/** The call's own thread is working for the call helper: its replies come back through it. */
export const helperSpeaksForCall = (callId: string, threadId: string) =>
  callsWithHelper.get(callId)?.owns(threadId) ?? false;
/** The call helper runs this call, so it tells helper news itself. */
export const helperOnCall = (callId: string) => callsWithHelper.has(callId);

/** A whole line and how much of it played, so the note can say what the user heard and missed. */
const heardLine = (entry: VoiceExchange): VoiceCallContextLine => {
  if (entry.role === "user") return { speaker: "user", text: entry.text };
  const speaker = entry.role === "thread" ? ("thread" as const) : ("helper" as const);
  const titleField =
    speaker === "thread" && entry.threadTitle ? { threadTitle: entry.threadTitle } : {};
  if (entry.spokenChars === undefined) return { speaker, text: entry.text, ...titleField };
  return {
    speaker,
    text: entry.text,
    ...titleField,
    heardChars: entry.spokenChars,
    ...(entry.partialUncertain ? { partialUncertain: true } : {}),
    ...(entry.interruptionId === undefined ? {} : { interrupted: true }),
  };
};

const addUsage = (
  previous: VoiceFastUsage | null,
  usage: NonNullable<EnvironmentVoiceConverseResult["usage"]>,
  warm: boolean,
): VoiceFastUsage => ({
  model: usage.model,
  turns: (previous?.turns ?? 0) + 1,
  coldTurns: (previous?.coldTurns ?? 0) + (warm ? 0 : 1),
  inputTokens:
    (previous?.inputTokens ?? 0) +
    usage.inputTokens +
    usage.cacheReadTokens +
    usage.cacheCreationTokens,
  outputTokens: (previous?.outputTokens ?? 0) + usage.outputTokens,
  costUsd:
    usage.costUsd === null || (previous !== null && previous.costUsd === null)
      ? null
      : (previous?.costUsd ?? 0) + usage.costUsd,
});

/**
 * One per window, because there is one mic. A call opens with its voice session and closes with
 * it; nothing is shared or cloned between calls.
 */
export function createFastConversation(deps: FastConversationDeps) {
  const calls = new Map<string, OpenCall>();
  let micCallId: string | null = null;
  const wallClock = deps.wallClock ?? Date.now;
  const now = deps.now ?? (() => performance.now());
  const toIso = (atMs: number) => new Date(wallClock() - now() + atMs).toISOString();
  const timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const scopeOf = (call: Pick<OpenCall, "threadId" | "title">): VoiceCallScope => ({
    kind: "thread",
    threadId: call.threadId,
    threadTitle: call.title,
    groupId: null,
  });

  const endSession = (call: OpenCall) => {
    if (call.running) {
      call.running.core.close();
      call.running.close();
      if (callsWithHelper.get(call.callId) === call.running.core)
        callsWithHelper.delete(call.callId);
    }
    void deps
      .setSession(call.environmentId, { sessionId: call.sessionId, instructions: null })
      .catch(() => {});
  };

  const canStreamEnvironment = (environmentId: string): boolean => {
    if (deps.converseStream === undefined) return false;
    if (deps.capabilities === undefined) return true;
    const version = deps.capabilities(environmentId)?.voiceConverseStream;
    return typeof version === "number" && Number.isInteger(version) && version >= 1;
  };

  /** The call helper for a call that opens with it on. */
  const openHelper = (call: OpenCall, host: CallHelperHost) => {
    const current = () => {
      const open = calls.get(call.callId);
      return open?.running?.core === core ? open : null;
    };
    const actions = host(call, (threadId, outcome) =>
      current()?.running?.core.threadSettled(threadId, outcome),
    );
    const core: CallHelper = createCallHelper({
      callThread: { threadId: call.threadId, title: call.title },
      converse: async ({ context, utterance }, signal) => {
        const payload: EnvironmentVoiceConverseRequest = {
          sessionId: call.sessionId,
          instructions: call.instructions,
          context,
          utterance,
          helper: "call",
        };
        let reply: EnvironmentVoiceConverseResult;
        const turnStartMs = performance.now();
        let firstDeltaMs: number | null = null;
        let usedStream = false;
        if (canStreamEnvironment(call.environmentId)) {
          const turnCallbacks = current()?.turnStreamCallbacks ?? null;
          const parser = createTagPrefixStreamParser({
            onTagsReady: (tags) => {
              deps.onTagsReady?.(call.callId, tags);
              turnCallbacks?.onTagsReady?.(tags);
            },
            onSpokenDelta: (delta) => {
              if (firstDeltaMs === null) firstDeltaMs = performance.now();
              deps.onSpokenDelta?.(call.callId, delta);
              turnCallbacks?.onSpokenDelta?.(delta);
            },
          });
          let sawDelta = false;
          try {
            reply = await askInTimeStream(
              call,
              payload,
              signal,
              CALL_HELPER_REPLY_LIMIT_MS,
              (delta) => {
                sawDelta = true;
                parser.push(delta);
              },
            );
            usedStream = true;
            parser.finish();
          } catch (error) {
            if (!sawDelta && isVoiceConverseStreamUnsupportedError(error)) {
              reply = await askInTime(call, payload, signal, CALL_HELPER_REPLY_LIMIT_MS);
            } else {
              throw error;
            }
          }
        } else {
          reply = await askInTime(call, payload, signal, CALL_HELPER_REPLY_LIMIT_MS);
        }
        if (utterance.trim().length > 0) {
          const debugTurnId = useAssistantDebugStore.getState().currentTurnId;
          if (debugTurnId) {
            const totalMs = Math.max(0, Math.round(performance.now() - turnStartMs));
            const ttftMs =
              firstDeltaMs !== null ? Math.max(0, Math.round(firstDeltaMs - turnStartMs)) : null;
            recordTurnLatency({
              turnId: debugTurnId,
              wait4HelperMs: usedStream && ttftMs !== null ? ttftMs : totalMs,
              route: usedStream ? "streamed_sonnet" : "buffered_sonnet",
              ...(ttftMs !== null ? { routeTtftMs: ttftMs } : {}),
            });
          }
        }
        const open = current();
        if (reply.usage && open) {
          open.usage = addUsage(open.usage, reply.usage, reply.warm);
          deps.onUsage?.(call.callId, open.usage);
        }
        // An older server answers without the reply's own text: today's path takes the words.
        if (reply.text === undefined) throw new Error("This server has no call helper.");
        return reply.text;
      },
      actions,
      announce: (text) => runtime.announce(call.callId, text),
      busy: () => runtime.busy(call.callId),
      talk: () =>
        (runtime.memory(call.callId)?.recent ?? []).map((entry) => ({
          who:
            entry.role === "user"
              ? ("user" as const)
              : entry.role === "thread"
                ? ("thread" as const)
                : ("helper" as const),
          text: entry.text,
          atMs: wallClock() - now() + entry.atMs,
          key: entry.atMs,
          ...(entry.role === "thread" && entry.threadTitle
            ? { threadTitle: entry.threadTitle }
            : {}),
          ...(entry.spokenChars === undefined ? {} : { heardChars: entry.spokenChars }),
          ...(entry.partialUncertain ? { partialUncertain: true } : {}),
          ...(entry.interruptionId === undefined || entry.role === "user"
            ? {}
            : { interrupted: true }),
        })),
      now: wallClock,
      clock: (atMs) =>
        new Date(atMs).toLocaleTimeString("en-US", {
          hour: "numeric",
          minute: "2-digit",
          timeZone,
        }),
      onError: (message) => deps.onError?.(call.callId, message),
      secondLook: () => deps.secondLook?.() === true,
      ...(deps.onHelperActions
        ? { onActions: (tags, work) => deps.onHelperActions?.(call.callId, tags, work) }
        : {}),
      ...(deps.useCuratedDigest === undefined ? {} : { useCuratedDigest: deps.useCuratedDigest }),
    });
    call.running = { core, close: actions.close };
    callsWithHelper.set(call.callId, core);
  };

  /** The model's reply, or a failure once `HELPER_REPLY_LIMIT_MS` passes. */
  const askInTime = (
    call: OpenCall,
    payload: EnvironmentVoiceConverseRequest,
    signal: AbortSignal,
    limitMs = HELPER_REPLY_LIMIT_MS,
  ) => {
    const limit = new AbortController();
    const stop = () => limit.abort();
    signal.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        limit.abort();
        reject(new Error("The fast helper took too long."));
      }, limitMs);
    });
    return Promise.race([deps.converse(call.environmentId, payload, limit.signal), late]).finally(
      () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      },
    );
  };

  /** Streaming twin of `askInTime`, forwarding incremental text deltas while enforcing the turn timeout. */
  const askInTimeStream = (
    call: OpenCall,
    payload: EnvironmentVoiceConverseRequest,
    signal: AbortSignal,
    limitMs: number,
    onDelta: (delta: string) => void,
  ) => {
    const converseStream = deps.converseStream;
    if (!converseStream) return askInTime(call, payload, signal, limitMs);
    const limit = new AbortController();
    const stop = () => limit.abort();
    signal.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        limit.abort();
        reject(new Error("The fast helper took too long."));
      }, limitMs);
    });
    return Promise.race([
      converseStream(call.environmentId, payload, limit.signal, { onDelta }),
      late,
    ]).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    });
  };

  const model: VoiceConversationModel = {
    respond: async ({ callId, utterance, memory, signal }) => {
      const call = calls.get(callId);
      if (!call) throw new Error("The call has ended.");
      if (call.running) {
        const { core } = call.running;
        const answer = await core.respond(utterance, signal);
        const open = calls.get(callId);
        if (signal.aborted || open?.running?.core !== core) return { speech: "", intent: null };
        open.outcome = answer.handoff ? "handoff" : "answered";
        if (answer.handoff) return { speech: HANDOFF_LINE, intent: null };
        return { speech: answer.speech, intent: null, hold: answer.hold };
      }
      const scope = scopeOf(call);
      const { context } = composeVoiceTurnContext(
        toVoiceCallSnapshot({ callId, scope, memory, nowMs: now(), toIso, timeZone }),
      );
      let reply: EnvironmentVoiceConverseResult;
      const bufferedStartMs = performance.now();
      try {
        reply = await askInTime(
          call,
          { sessionId: call.sessionId, instructions: call.instructions, context, utterance },
          signal,
        );
      } catch (error) {
        // A merged utterance or a closed call says nothing; anything else is passed on aloud.
        if (signal.aborted || calls.get(callId) !== call) throw error;
        call.outcome = "failed";
        deps.onError?.(callId, error instanceof Error ? error.message : String(error));
        return { speech: HANDOFF_LINE, intent: null };
      }
      const debugTurnId = useAssistantDebugStore.getState().currentTurnId;
      if (debugTurnId) {
        recordTurnLatency({
          turnId: debugTurnId,
          wait4HelperMs: Math.max(0, Math.round(performance.now() - bufferedStartMs)),
          route: "buffered_sonnet",
        });
      }
      if (reply.usage && calls.get(callId) === call) {
        call.usage = addUsage(call.usage, reply.usage, reply.warm);
        deps.onUsage?.(callId, call.usage);
      }
      if (reply.action === "handoff") {
        call.outcome = "handoff";
        // The server drops any words after [handoff]; the user still hears that it went on.
        return { speech: HANDOFF_LINE, intent: null };
      }
      call.outcome = "answered";
      return {
        speech: isSilentReply(reply.speech) ? "" : reply.speech,
        // Only this call's own thread: the model never names a target.
        intent:
          reply.action === "status"
            ? { action: { kind: "status", threadId: call.threadId }, reference: "named" }
            : null,
        hold: reply.hold,
      };
    },
  };

  const runtime = createVoiceCallRuntime({
    createPort: (origin: CallOrigin) =>
      createVoiceStatusPort(origin, deps.bindStatus(origin.environmentId)),
    model,
    speaker: deps.speaker,
    newId: deps.newId,
    nameThread: (callId, threadId) => {
      const call = calls.get(callId);
      return call?.threadId === threadId ? call.title : "that thread";
    },
    describeReceipt: (receipt) =>
      statusLine(receipt, calls.get(receipt.callId)?.title ?? "that thread"),
    now,
    hooks: {
      onFirstPhrase: (callId) => deps.onFirstPhrase?.(callId),
      onError: (callId, message) => {
        const call = calls.get(callId);
        if (call && call.outcome === null) call.outcome = "failed";
        deps.onError?.(callId, message);
      },
      ...(deps.onTiming ? { onTiming: deps.onTiming } : {}),
    },
  });

  return {
    /** Opens and closes calls to match the voice sessions, and follows the mic and mutes. */
    sync(input: {
      readonly calls: ReadonlyArray<FastConversationCall & { readonly muted: boolean }>;
      readonly micCallId: string | null;
    }): void {
      const wanted = new Map(input.calls.map((call) => [call.callId, call]));
      for (const [callId, open] of calls) {
        const next = wanted.get(callId);
        const helperChanged =
          (next?.helper === true && deps.callHelper !== undefined) !== (open.running !== null);
        if (
          !next ||
          next.environmentId !== open.environmentId ||
          next.threadId !== open.threadId ||
          helperChanged
        ) {
          calls.delete(callId);
          runtime.closeCall(callId);
          endSession(open);
        }
      }
      for (const call of input.calls) {
        const open = calls.get(call.callId);
        if (open) {
          open.title = call.title;
        } else {
          const helper = call.helper === true && deps.callHelper !== undefined;
          const opened: OpenCall = {
            callId: call.callId,
            sessionId: deps.newId(),
            instructions: helper
              ? callHelperInstructions(call.title)
              : fastConversationInstructions(
                  scopeOf({ threadId: call.threadId, title: call.title }),
                ),
            environmentId: call.environmentId,
            threadId: call.threadId,
            title: call.title,
            ...(call.joinedAt === undefined ? {} : { joinedAt: call.joinedAt }),
            usage: null,
            outcome: null,
            openedAt: wallClock(),
            sent: new Set(),
            turnStreamCallbacks: null,
            running: null,
          };
          calls.set(call.callId, opened);
          void deps
            .setSession(opened.environmentId, {
              sessionId: opened.sessionId,
              instructions: opened.instructions,
              ...(helper ? { helper: "call" as const } : {}),
            })
            .catch(() => {});
          const origin: CallOrigin = {
            callId: call.callId,
            environmentId: call.environmentId,
            anchorThreadId: call.threadId,
            groupId: null,
            scope: "local",
          };
          runtime.openCall(origin);
          if (helper && deps.callHelper) openHelper(opened, deps.callHelper);
        }
        runtime.setCallMuted(call.callId, call.muted);
      }
      micCallId = input.micCallId;
      runtime.rebindMic(micCallId);
      runtime.setFocusedCall(micCallId);
    },

    /**
     * One finished utterance for `callId`. Settles once the reply is handed to the speaker.
     * "handoff" means the thread gets the words as today: work, a failure or no such call.
     */
    async converse(
      callId: string,
      transcript: string,
      streamCallbacks?: TagPrefixStreamCallbacks,
    ): Promise<FastConversationOutcome> {
      const call = calls.get(callId);
      if (!call || !transcript.trim()) return "handoff";
      call.outcome = null;
      call.turnStreamCallbacks = streamCallbacks ?? null;
      // The words were spoken to this call, even if the mic has moved on since.
      runtime.rebindMic(callId);
      const token = runtime.beginCapture();
      runtime.rebindMic(micCallId);
      if (!token) {
        call.turnStreamCallbacks = null;
        return "handoff";
      }
      try {
        await runtime.finalizeCapture(token, transcript);
      } finally {
        if (calls.get(callId) === call) call.turnStreamCallbacks = null;
      }
      return calls.get(callId) === call ? (call.outcome ?? "failed") : "handoff";
    },

    memory: (callId: string) => runtime.memory(callId),

    recordThreadSpeech(
      callId: string,
      input: {
        readonly text: string;
        readonly interrupted: boolean;
        readonly threadTitle?: string | undefined;
        readonly playedChars?: number | undefined;
      },
    ): void {
      runtime.recordThreadSpeech(callId, input);
    },

    /**
     * Everything the user heard on the call before `request`, both sides, oldest first. Requests
     * an earlier hand-off sent are kept and marked, so the thread sees the whole recent talk.
     */
    takeHandoffContext(callId: string, request: string): VoiceCallHandoffContext {
      const call = calls.get(callId);
      const transcript = runtime.memory(callId)?.transcript;
      if (!call || !transcript) return { lines: [], helperSince: null };
      const words = request.trim();
      const at = transcript.findLastIndex((entry) => entry.role === "user");
      const isRequest = at >= 0 && words !== "" && transcript[at]!.text.trim().endsWith(words);
      const lines = (isRequest ? transcript.slice(0, at) : transcript).flatMap(
        (entry, index): VoiceCallContextLine[] => {
          const line = heardLine(entry);
          return [call.sent.has(index) ? { ...line, sent: true } : line];
        },
      );
      if (isRequest) call.sent.add(at);
      const late = call.joinedAt !== undefined && call.openedAt - call.joinedAt > HELPER_LATE_MS;
      return late ? { lines, helperSince: call.openedAt } : { lines };
    },

    /** Whether `callId` is answered here; other calls take today's path untouched. */
    has: (callId: string) => calls.has(callId),

    dispose(): void {
      for (const call of calls.values()) endSession(call);
      calls.clear();
      runtime.dispose();
    },
  };
}

export type FastConversation = ReturnType<typeof createFastConversation>;
