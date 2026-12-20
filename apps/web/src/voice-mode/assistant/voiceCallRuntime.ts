import type { NarrationLane } from "../recording/types";
import type {
  CallOrigin,
  VoiceActionPort,
  VoiceActionReceipt,
  VoiceActionRequest,
} from "./actionContract";
import { VoiceCallMemory, type VoiceCallMemorySnapshot } from "./voiceCallMemory";

/** The only thing model output may propose. Identity always comes from the call's trusted origin. */
export type VoiceStatusIntent = VoiceActionRequest["action"];

export interface VoiceModelReply {
  readonly speech: string;
  /**
   * `named`: the user named the target in this utterance. `deictic`: they said "that" or "it", so
   * the runtime resolves the target from call memory and the model's guess is ignored.
   */
  readonly intent: {
    readonly action: VoiceStatusIntent;
    readonly reference: "named" | "deictic";
  } | null;
  /** The user asked for quiet (reading, thinking): hold results as badges until their next request. */
  readonly hold?: boolean;
  /** Narration priority lane; defaults to `helper_reply` (direct answer to the user). */
  readonly priority?: NarrationLane;
}

export interface VoiceConversationModel {
  respond(input: {
    readonly callId: string;
    readonly utterance: string;
    readonly memory: VoiceCallMemorySnapshot;
    readonly signal: AbortSignal;
  }): Promise<VoiceModelReply>;
}

/** The single playback owner. `speak` settles when playback ends or `signal` aborts. */
export interface VoiceSpeakerPort {
  speak(
    callId: string,
    text: string,
    signal: AbortSignal,
    onProgress?: (spokenChars: number) => void,
    priority?: NarrationLane,
  ): Promise<void>;
  stop(callId: string): void;
}

/**
 * #16/#19 drive the orb from onSpeechStart/onFirstPhrase/onSpeechEnd, #35 owns barge-in UX via
 * onInterrupted, and #36 owns navigation/transfer on top of setFocusedCall and rebindMic.
 */
export interface VoiceCallHooks {
  readonly onSpeechStart?: (callId: string) => void;
  readonly onFirstPhrase?: (callId: string, phrase: string) => void;
  readonly onSpeechEnd?: (callId: string) => void;
  readonly onInterrupted?: (callId: string) => void;
  readonly onFocusChange?: (callId: string | null) => void;
  readonly onMicOwnerChange?: (callId: string | null) => void;
  readonly onBadge?: (callId: string, count: number) => void;
  readonly onError?: (callId: string, message: string) => void;
  readonly onTiming?: (event: VoiceTimingEvent) => void;
}

/** #46 voice-replay/v1 timing marks. `atMs` comes from the injected monotonic clock. */
export interface VoiceTimingEvent {
  readonly kind:
    | "capture-start"
    | "utterance-final"
    | "utterance-merged"
    | "call-free"
    | "clarify"
    | "action-submitted"
    | "receipt"
    | "result-held"
    | "result-spoken"
    | "result-played"
    | "speech-start"
    | "first-phrase"
    | "speech-end"
    | "interrupted";
  readonly callId: string;
  readonly requestId?: string;
  readonly atMs: number;
}

type CallPort = VoiceActionPort & { readonly close?: () => void };

/** A request still open when its call closed. Never announced; kept so the UI can show it. */
export interface AbandonedVoiceRequest {
  readonly callId: string;
  readonly requestId: string;
  readonly topic: string;
}

export interface VoiceCallRuntimeDeps {
  /** One port per open call, bound by the trusted host to that call's origin. */
  readonly createPort: (origin: CallOrigin) => CallPort;
  readonly model: VoiceConversationModel;
  readonly speaker: VoiceSpeakerPort;
  readonly newId: () => string;
  readonly describeReceipt?: (receipt: VoiceActionReceipt, topic: string) => string;
  /** The title to say and show for a thread; the raw id when the host has none. */
  readonly nameThread?: (callId: string, threadId: string) => string;
  readonly now?: () => number;
  readonly hooks?: VoiceCallHooks;
}

export interface VoiceCaptureToken {
  readonly id: string;
  readonly callId: string;
}

interface HeldResult {
  readonly text: string;
  readonly requestId: string;
  readonly priority: NarrationLane;
}

interface Line {
  readonly exchange: number;
  readonly result: HeldResult | null;
  spokenChars: number;
}

interface CaptureState {
  readonly callId: string;
  readonly abort: AbortController;
  finalized: boolean;
}

interface CallState {
  readonly origin: CallOrigin;
  readonly port: CallPort;
  readonly unsubscribe: () => void;
  readonly memory: VoiceCallMemory;
  readonly speaking: Map<AbortController, Line>;
  readonly requests: Map<string, AbortController>;
  readonly held: HeldResult[];
  /** The user turn still waiting on the model; a fragment that lands now joins it. */
  turn: { readonly capture: CaptureState; readonly text: string } | null;
  muted: boolean;
  holding: boolean;
}

const firstPhrase = (text: string) => /^[^.!?]*[.!?]?/.exec(text.trim())?.[0] ?? text;
const describeReceiptDefault = (receipt: VoiceActionReceipt, topic: string) =>
  receipt.summary !== undefined
    ? `${topic}: ${receipt.summary}.`
    : receipt.state === "complete"
      ? `Done: ${topic}.`
      : `Could not get ${topic}: ${receipt.state}.`;
const clarifyQuestion = (candidates: ReadonlyArray<string>) =>
  candidates.length >= 2
    ? `Which one do you mean: ${candidates.slice(0, -1).join(", ")} or ${candidates.at(-1)}?`
    : "Which one do you mean?";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Adapters may throw synchronously; the call must survive either way. */
function attempt<A>(run: () => Promise<A>): Promise<A> {
  try {
    return run();
  } catch (error) {
    return Promise.reject(error);
  }
}

export function createVoiceCallRuntime(deps: VoiceCallRuntimeDeps) {
  const { createPort, model, speaker, newId, hooks = {} } = deps;
  const describeReceipt = deps.describeReceipt ?? describeReceiptDefault;
  const nameThread = deps.nameThread ?? ((_callId, threadId) => threadId);
  const now = deps.now ?? (() => performance.now());
  const calls = new Map<string, CallState>();
  const captures = new Map<string, CaptureState>();
  const abandoned: AbandonedVoiceRequest[] = [];
  let focusedCallId: string | null = null;
  let micCallId: string | null = null;
  let speakerCallId: string | null = null;
  let micMuted = false;

  const mark = (kind: VoiceTimingEvent["kind"], callId: string, requestId?: string) =>
    hooks.onTiming?.({
      kind,
      callId,
      ...(requestId === undefined ? {} : { requestId }),
      atMs: now(),
    });

  const audible = (callId: string) => {
    const call = calls.get(callId);
    return callId === focusedCallId && call !== undefined && !call.muted && !call.holding;
  };

  const hold = (callId: string, call: CallState, result: HeldResult) => {
    call.held.push(result);
    call.memory.setDelivery(result.requestId, "held");
    mark("result-held", callId, result.requestId);
    hooks.onBadge?.(callId, call.held.length);
  };

  /**
   * Stops a call's lines. Each keeps only what was played; a cut-off result is held again for
   * its own call when `rehold` (lost focus, muted), and dropped on barge-in.
   */
  const silence = (callId: string, rehold: boolean): boolean => {
    const call = calls.get(callId);
    if (!call || call.speaking.size === 0) return false;
    const lines = [...call.speaking];
    call.speaking.clear();
    const interruptionId = newId();
    for (const [abort, line] of lines) {
      abort.abort();
      call.memory.markInterrupted(line.exchange, line.spokenChars, interruptionId);
      if (!line.result) continue;
      if (rehold) hold(callId, call, line.result);
      else call.memory.setDelivery(line.result.requestId, "cut-off");
    }
    speaker.stop(callId);
    if (speakerCallId === callId) speakerCallId = null;
    hooks.onSpeechEnd?.(callId);
    mark("speech-end", callId);
    return true;
  };

  /** Records the line as it is said; held results are recorded only when they finally play. */
  const say = (
    callId: string,
    call: CallState,
    text: string,
    result: HeldResult | null = null,
    priority: NarrationLane = result?.priority ?? "helper_reply",
  ) => {
    if (speakerCallId !== null && speakerCallId !== callId) silence(speakerCallId, true);
    const abort = new AbortController();
    const line: Line = {
      exchange: call.memory.record({ role: "assistant", text, atMs: now() }),
      result,
      spokenChars: 0,
    };
    call.speaking.set(abort, line);
    speakerCallId = callId;
    if (call.speaking.size === 1) {
      hooks.onSpeechStart?.(callId);
      mark("speech-start", callId);
    }
    hooks.onFirstPhrase?.(callId, firstPhrase(text));
    mark("first-phrase", callId);
    const progress = (spokenChars: number) => {
      line.spokenChars = Math.max(line.spokenChars, Math.min(spokenChars, text.length));
    };
    void attempt(() => speaker.speak(callId, text, abort.signal, progress, priority)).then(
      () => {
        if (abort.signal.aborted || !call.speaking.delete(abort)) return;
        if (result) {
          call.memory.setDelivery(result.requestId, "played");
          mark("result-played", callId, result.requestId);
        }
        settle(callId, call);
      },
      (error: unknown) => {
        if (abort.signal.aborted || !call.speaking.delete(abort)) return;
        hooks.onError?.(callId, messageOf(error));
        call.memory.markInterrupted(line.exchange, line.spokenChars, newId());
        if (result && calls.get(callId) === call) hold(callId, call, result);
        settle(callId, call);
      },
    );
  };

  const settle = (callId: string, call: CallState) => {
    if (call.speaking.size > 0) return;
    if (speakerCallId === callId) speakerCallId = null;
    hooks.onSpeechEnd?.(callId);
    mark("speech-end", callId);
  };

  const reply = (
    callId: string,
    call: CallState,
    text: string,
    priority: NarrationLane = "helper_reply",
  ) => {
    if (audible(callId)) return say(callId, call, text, null, priority);
    call.memory.markUnplayed(call.memory.record({ role: "assistant", text, atMs: now() }));
  };

  const flushHeld = (callId: string | null) => {
    const call = callId === null ? undefined : calls.get(callId);
    if (!callId || !call || call.held.length === 0 || !audible(callId)) return;
    const held = call.held.splice(0);
    hooks.onBadge?.(callId, 0);
    for (const result of held) {
      mark("result-spoken", callId, result.requestId);
      say(callId, call, result.text, result, result.priority);
    }
  };

  const onReceipt = (callId: string, receipt: VoiceActionReceipt) => {
    const call = calls.get(callId);
    if (!call || receipt.callId !== callId) return;
    const job = call.memory.applyReceipt(receipt, now());
    if (!job) return;
    call.requests.delete(job.requestId);
    mark("receipt", callId, job.requestId);
    if (job.state === "cancelled") return;
    const result: HeldResult = {
      text: describeReceipt(receipt, job.label),
      requestId: job.requestId,
      priority: "requested_readout",
    };
    if (!audible(callId)) return hold(callId, call, result);
    mark("result-spoken", callId, job.requestId);
    say(callId, call, result.text, result, result.priority);
  };

  const submit = (callId: string, call: CallState, threadId: string) => {
    const requestId = newId();
    const label = `status of ${nameThread(callId, threadId)}`;
    const action: VoiceStatusIntent = { kind: "status", threadId };
    const abort = new AbortController();
    call.requests.set(requestId, abort);
    call.memory.addJob({ requestId, label, threadId, atMs: now() });
    mark("action-submitted", callId, requestId);
    const request = { requestId, origin: call.origin, action };
    void attempt(() => call.port.submit(request, abort.signal)).then(
      (receipt) => onReceipt(callId, receipt),
      (error: unknown) => {
        if (abort.signal.aborted || !call.memory.failJob(requestId, now())) return;
        call.requests.delete(requestId);
        hooks.onError?.(callId, messageOf(error));
      },
    );
    return requestId;
  };

  /** Applies a model reply. Target identity for "that" comes from memory, never the model. */
  const act = (callId: string, call: CallState, utterance: string, answer: VoiceModelReply) => {
    let speech = answer.speech.trim();
    const intent = answer.intent;
    if (intent) {
      const resolved =
        intent.reference === "named"
          ? { kind: "target" as const, threadId: intent.action.threadId }
          : call.memory.resolveReference();
      if (resolved.kind === "clarify") {
        call.memory.addUnresolved({
          phrase: utterance.slice(0, 40),
          candidates: resolved.candidates,
        });
        mark("clarify", callId);
        speech = clarifyQuestion(resolved.candidates);
      } else {
        const requestId = submit(callId, call, resolved.threadId);
        call.memory.setSubject({ kind: "job", requestId });
        if (resolved.threadId !== intent.action.threadId)
          speech = `Checking status of ${nameThread(callId, resolved.threadId)}.`;
      }
    }
    if (speech) reply(callId, call, speech, answer.priority ?? "helper_reply");
    if (answer.hold) call.holding = true;
  };

  const setFocusedCall = (callId: string | null): void => {
    focusedCallId = callId !== null && calls.has(callId) ? callId : null;
    if (speakerCallId !== null && speakerCallId !== focusedCallId) silence(speakerCallId, true);
    hooks.onFocusChange?.(focusedCallId);
    flushHeld(focusedCallId);
  };

  /** Moves the mic to another call. Captures already begun stay anchored where they started. */
  const rebindMic = (callId: string | null): void => {
    micCallId = callId !== null && calls.has(callId) ? callId : null;
    hooks.onMicOwnerChange?.(micCallId);
  };

  /** Detaches before aborting, so the port's own `cancelled` receipts can never be spoken. */
  const closeCall = (callId: string): void => {
    const call = calls.get(callId);
    if (!call) return;
    silence(callId, false);
    calls.delete(callId);
    call.unsubscribe();
    for (const job of call.memory.openJobs()) {
      abandoned.push({ callId, requestId: job.requestId, topic: job.label });
    }
    for (const abort of call.requests.values()) abort.abort();
    call.port.close?.();
    for (const [id, capture] of captures) {
      if (capture.callId !== callId) continue;
      capture.abort.abort();
      captures.delete(id);
    }
    if (focusedCallId === callId) setFocusedCall(null);
    if (micCallId === callId) rebindMic(null);
  };

  return {
    setFocusedCall,
    rebindMic,
    closeCall,

    openCall(origin: CallOrigin): void {
      if (calls.has(origin.callId)) return;
      const port = createPort(origin);
      calls.set(origin.callId, {
        origin,
        port,
        unsubscribe: port.subscribe((receipt) => onReceipt(origin.callId, receipt)),
        memory: new VoiceCallMemory(),
        speaking: new Map(),
        requests: new Map(),
        held: [],
        turn: null,
        muted: false,
        holding: false,
      });
      if (micCallId === null) rebindMic(origin.callId);
      if (focusedCallId === null) setFocusedCall(origin.callId);
    },

    setCallMuted(callId: string, muted: boolean): void {
      const call = calls.get(callId);
      if (!call) return;
      call.muted = muted;
      if (muted) silence(callId, true);
      else flushHeld(callId);
    },

    /** Muting drops any clip still being captured, so unmuting can never replay it. */
    setMicMuted(muted: boolean): void {
      micMuted = muted;
      if (!muted) return;
      for (const [id, capture] of captures) {
        if (capture.finalized) continue;
        capture.abort.abort();
        captures.delete(id);
      }
    },

    beginCapture(): VoiceCaptureToken | null {
      if (micMuted || micCallId === null) return null;
      const interrupted = speakerCallId;
      if (interrupted !== null && silence(interrupted, false)) {
        hooks.onInterrupted?.(interrupted);
        mark("interrupted", interrupted);
      }
      const token = { id: newId(), callId: micCallId };
      captures.set(token.id, {
        callId: token.callId,
        abort: new AbortController(),
        finalized: false,
      });
      mark("capture-start", token.callId);
      return token;
    },

    cancelCapture(token: VoiceCaptureToken): void {
      captures.get(token.id)?.abort.abort();
      captures.delete(token.id);
    },

    /**
     * Settles once the reply is handed to the speaker; a lookup keeps running in the background.
     * A fragment finalized while the previous turn still waits on the model replaces that turn.
     */
    async finalizeCapture(token: VoiceCaptureToken, text: string): Promise<void> {
      const capture = captures.get(token.id);
      if (!capture || capture.finalized) return;
      // The stored capture, never the caller's token, names the call: a token cannot redirect a clip.
      const { callId } = capture;
      const call = calls.get(callId);
      const fragment = text.trim();
      if (!call || !fragment) {
        captures.delete(token.id);
        return;
      }
      capture.finalized = true;
      call.holding = false;
      const previous = call.turn;
      const utterance = previous ? `${previous.text} ${fragment}` : fragment;
      if (previous) {
        previous.capture.abort.abort();
        call.memory.amendLastUser(utterance);
        mark("utterance-merged", callId);
      } else {
        call.memory.record({ role: "user", text: utterance, atMs: now() });
      }
      mark("utterance-final", callId);
      call.turn = { capture, text: utterance };
      const { signal } = capture.abort;
      try {
        const answer = await attempt(() =>
          model.respond({ callId, utterance, memory: call.memory.snapshot(), signal }),
        );
        if (signal.aborted || !calls.has(callId)) return;
        act(callId, call, utterance, answer);
        mark("call-free", callId);
        flushHeld(callId);
      } catch (error) {
        if (signal.aborted) return;
        hooks.onError?.(callId, messageOf(error));
        mark("call-free", callId);
      } finally {
        captures.delete(token.id);
        if (call.turn?.capture === capture) call.turn = null;
      }
    },

    memory(callId: string): VoiceCallMemorySnapshot | null {
      return calls.get(callId)?.memory.snapshot() ?? null;
    },

    /** Records a thread-narrated line that actually started playing (finished or cut off). */
    recordThreadSpeech(
      callId: string,
      input: {
        readonly text: string;
        readonly interrupted: boolean;
        readonly threadTitle?: string | undefined;
        readonly playedChars?: number | undefined;
      },
    ): void {
      const call = calls.get(callId);
      if (!call || !input.text.trim()) return;
      call.memory.recordThreadLine({
        text: input.text,
        atMs: now(),
        interrupted: input.interrupted,
        ...(input.threadTitle === undefined ? {} : { threadTitle: input.threadTitle }),
        ...(input.playedChars === undefined ? {} : { playedChars: input.playedChars }),
        ...(input.interrupted ? { interruptionId: newId() } : {}),
      });
    },

    /** Says a line nobody asked for, like news from a thread; held while the call cannot hear. */
    announce(callId: string, text: string, priority: NarrationLane = "worker_summary"): void {
      const call = calls.get(callId);
      if (!call || !text.trim()) return;
      const result: HeldResult = { text, requestId: newId(), priority };
      if (!audible(callId) || call.turn) return hold(callId, call, result);
      mark("result-spoken", callId, result.requestId);
      say(callId, call, text, result, priority);
    },

    /** True while the user is talking to the call, their words are handled, or it speaks. */
    busy(callId: string): boolean {
      const call = calls.get(callId);
      if (!call) return false;
      if (call.turn || call.speaking.size > 0) return true;
      return [...captures.values()].some((capture) => capture.callId === callId);
    },

    abandonedRequests(): ReadonlyArray<AbandonedVoiceRequest> {
      return [...abandoned];
    },

    dispose(): void {
      for (const callId of calls.keys()) closeCall(callId);
    },
  };
}
