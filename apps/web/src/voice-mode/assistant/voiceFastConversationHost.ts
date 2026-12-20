// Fork-only: the app's real ports for the fast conversation: the server's converse & streaming
// SSE endpoints, the voice status read, and the narration queue as the single playback owner.
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { environmentEndpointUrl, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  converseEnvironmentVoice,
  setEnvironmentVoiceSession,
} from "@t3tools/client-runtime/voice-input";
import {
  VOICE_CONVERSE_STREAM_PATH,
  type EnvironmentId,
  type EnvironmentVoiceConverseRequest,
  type EnvironmentVoiceConverseResult,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { bindVoiceThreadStatus } from "../../rpc/voiceThreadStatus";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { readEnvironmentThreadGroupsEnabled, readThreadShell } from "../../state/entities";
import { readPreparedConnection } from "../../state/session";
import {
  recordConverse,
  traceCall,
  traceHelperActions,
  traceTiming,
} from "../recording/evaluation";
import { useVoiceModeStore } from "../voiceModeStore";
import type { NarrationLineEnd, VoiceNarrationQueue } from "../voiceNarrationQueue";
import { StreamingSentenceExtractor } from "../voiceTextFormatter";
import type { CallHelperGoBackResult, CallHelperWorkAction } from "./callHelper/callHelper";
import { appCallHelperHost } from "./callHelper/callHelperHost";
import { createFastConversation, readVoiceConverseEventStream } from "./voiceFastConversation";
import { createNarrationSpeaker } from "./voiceNarrationSpeaker";
import { withScreenSightConverse } from "../screenSight/screenSightApp";
import { withCurrentGroup } from "./voiceStatusPort";

/** Records quiet orb cues for confirmed Call Helper start/send actions on an active call. */
export function recordHelperActionCues(
  callId: string,
  work: ReadonlyArray<CallHelperWorkAction>,
): void {
  if (work.length === 0) return;
  const store = useVoiceModeStore.getState();
  const session = store.sessions[callId];
  if (!session) return;
  const { environmentId } = session.threadRef;
  for (const action of work) {
    const threadRef = action.threadId
      ? scopeThreadRef(environmentId, action.threadId as ThreadId)
      : undefined;
    const cueId = store.recordHelperActionCue({
      kind: action.kind,
      title: action.title,
      callKey: callId,
      ...(threadRef ? { threadRef } : {}),
    });
    if (cueId !== null && !threadRef && action.threadIdReady) {
      void action.threadIdReady.then(
        (threadId) => {
          const current = useVoiceModeStore.getState();
          if (!threadId || !(callId in current.sessions)) return;
          current.attachHelperActionCueThread(
            cueId,
            scopeThreadRef(environmentId, threadId as ThreadId),
          );
        },
        () => {
          useVoiceModeStore.getState().clearHelperActionCue(cueId);
        },
      );
    }
  }
}

/** Maximum age of a live spoken turn eligible to attach Screen Sight vision frames. */
export const SPOKEN_VISION_FRESHNESS_MS = 10_000;

export interface SpokenTurnTicket {
  readonly callId: string;
  readonly generation: number;
  readonly startedAtMs: number;
}

/**
 * Tracks live spoken turns by monotonic generation + `performance.now()` freshness window so
 * merged or normalized utterances keep Screen Sight pixels while news/stale turns stay text-only.
 */
export function createSpokenVisionGate(now: () => number = () => performance.now()) {
  let latestGeneration = 0;
  let active: SpokenTurnTicket | undefined;
  return {
    begin(callId: string): SpokenTurnTicket {
      const ticket: SpokenTurnTicket = {
        callId,
        generation: ++latestGeneration,
        startedAtMs: now(),
      };
      active = ticket;
      return ticket;
    },
    end(ticket: SpokenTurnTicket): void {
      if (active === ticket) active = undefined;
    },
    allows(callId: string, utterance: string): boolean {
      if (!utterance.trim()) return false;
      if (!active || active.callId !== callId || active.generation !== latestGeneration) {
        return false;
      }
      const ageMs = now() - active.startedAtMs;
      return ageMs >= 0 && ageMs <= SPOKEN_VISION_FRESHNESS_MS;
    },
  };
}

interface StreamAuthInit {
  readonly headers: Record<string, string>;
  readonly credentials: RequestCredentials;
}

async function resolveStreamAuthInit(
  prepared: PreparedConnection,
  url: string,
): Promise<StreamAuthInit> {
  const auth = prepared.httpAuthorization;
  if (auth === null) {
    return {
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      credentials: "include",
    };
  }
  if (auth._tag === "Bearer") {
    return {
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${auth.token}`,
      },
      credentials: "omit",
    };
  }
  const proofAtom = connectionAtomRuntime.atom(
    Effect.gen(function* () {
      const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
      if (Option.isNone(signer)) return null;
      return yield* signer.value
        .createProof({ method: "POST", url, accessToken: auth.accessToken })
        .pipe(Effect.orElseSucceed(() => null));
    }),
  );
  const proof = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, proofAtom, { suspendOnWaiting: true }).pipe(
      Effect.timeoutOption("2 seconds"),
      Effect.map((opt) => (Option.isSome(opt) ? opt.value : null)),
      Effect.orElseSucceed(() => null),
    ),
  );
  if (proof === null) {
    throw new Error("Could not sign voice stream request.");
  }
  return {
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      authorization: `DPoP ${auth.accessToken}`,
      dpop: proof,
    },
    credentials: "omit",
  };
}

async function postEnvironmentVoiceConverseStream(
  environmentId: string,
  payload: EnvironmentVoiceConverseRequest,
  signal: AbortSignal,
  callbacks: { readonly onDelta: (delta: string) => void },
): Promise<EnvironmentVoiceConverseResult> {
  const prepared = readPreparedConnection(environmentId as EnvironmentId);
  if (!prepared) {
    throw new Error("Environment is disconnected.");
  }
  const url = environmentEndpointUrl(prepared.httpBaseUrl, VOICE_CONVERSE_STREAM_PATH);
  const authInit = await resolveStreamAuthInit(prepared, url);
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const response = await fetch(url, {
    method: "POST",
    headers: authInit.headers,
    credentials: authInit.credentials,
    redirect: "error",
    body: JSON.stringify(payload),
    signal,
  });
  return readVoiceConverseEventStream(response, callbacks, signal);
}

/**
 * Matches already-streamed sentences sequentially at the start of `finalText`, tolerating single
 * whitespace differences between chunks. Returns the end index in `finalText` or `-1` on mismatch.
 */
export function matchStreamedPrefixEnd(
  finalText: string,
  streamedSentences: ReadonlyArray<string>,
): number {
  let cursor = 0;
  for (const sentence of streamedSentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    while (cursor < finalText.length && /\s/.test(finalText[cursor]!)) cursor += 1;
    if (finalText.startsWith(trimmed, cursor)) {
      cursor += trimmed.length;
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    let probe = cursor;
    let matchedAll = true;
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (i > 0) {
        const wsStart = probe;
        while (probe < finalText.length && /\s/.test(finalText[probe]!)) probe += 1;
        if (probe === wsStart) {
          matchedAll = false;
          break;
        }
      }
      if (!finalText.startsWith(token, probe)) {
        matchedAll = false;
        break;
      }
      probe += token.length;
    }
    if (!matchedAll) return -1;
    cursor = probe;
  }
  return cursor;
}

interface ActiveStreamTurn {
  readonly callId: string;
  readonly extractor: StreamingSentenceExtractor;
  buffer: string;
  readonly enqueued: string[];
  inFlight: number;
  failedError: Error | null;
  cancelled: boolean;
  consumed: boolean;
  readonly waiters: Set<() => void>;
}

/**
 * Coordinates mid-stream sentence enqueuing (`StreamingSentenceExtractor` -> `voiceNarrationQueue`)
 * with post-turn guard verification in `voiceCallRuntime` so sentence 1 plays immediately while
 * post-turn rewrites/silences cancel speculative speech and never double-speak.
 */
export function createStreamingSentenceBridge(
  queue: Pick<VoiceNarrationQueue, "enqueue" | "stopThread" | "onStop">,
  resolveCall: (callId: string) => {
    readonly threadKey: string;
    readonly threadTitle: string;
    readonly environmentId: EnvironmentId;
  } | null,
) {
  const activeByCall = new Map<string, ActiveStreamTurn>();

  const notifyWaiters = (turn: ActiveStreamTurn) => {
    for (const wake of turn.waiters) wake();
    turn.waiters.clear();
  };

  const beginTurn = (callId: string) => {
    const previous = activeByCall.get(callId);
    if (previous) {
      previous.cancelled = true;
      notifyWaiters(previous);
    }
    const turn: ActiveStreamTurn = {
      callId,
      extractor: new StreamingSentenceExtractor({
        skipCodeBlocks: true,
        mentionSkippedCode: false,
        mentionSkippedTables: false,
        spokenWordBudget: null,
      }),
      buffer: "",
      enqueued: [],
      inFlight: 0,
      failedError: null,
      cancelled: false,
      consumed: false,
      waiters: new Set(),
    };
    activeByCall.set(callId, turn);

    return {
      onSpokenDelta(delta: string): void {
        if (turn.cancelled || turn.consumed || !delta) return;
        turn.buffer += delta;
        const sentences = turn.extractor.push(turn.buffer);
        if (sentences.length === 0) return;
        const voice = resolveCall(callId);
        if (!voice) return;
        for (const sentence of sentences) {
          const clean = sentence.trim();
          if (!clean) continue;
          const isFirst = turn.enqueued.length === 0;
          const accepted = queue.enqueue({
            ...voice,
            text: clean,
            kind: "reply",
            speaker: "helper",
            priority: "helper_reply",
            ...(isFirst ? { yieldAfterSentence: true } : {}),
            onSettled: (_interrupted, _chars, failure) => {
              if (failure && !turn.failedError) turn.failedError = failure;
              turn.inFlight = Math.max(0, turn.inFlight - 1);
              if (turn.inFlight === 0) notifyWaiters(turn);
            },
          });
          if (accepted) {
            turn.enqueued.push(clean);
            turn.inFlight += 1;
          }
        }
      },
      finishTurn(): void {
        if (activeByCall.get(callId) === turn) {
          activeByCall.delete(callId);
        }
        if (!turn.consumed && turn.enqueued.length > 0 && !turn.cancelled) {
          // Turn ended without speaking (e.g. {hold}/{silent}/abort): cancel speculative speech.
          turn.cancelled = true;
          queue.stopThread(callId);
          notifyWaiters(turn);
        }
      },
    };
  };

  const wrapSpeaker = (
    baseSpeaker: ReturnType<typeof createNarrationSpeaker>,
  ): ReturnType<typeof createNarrationSpeaker> => ({
    speak: async (callId, text, signal, onProgress, priority = "helper_reply") => {
      const turn = activeByCall.get(callId);
      if (!turn || turn.cancelled || turn.enqueued.length === 0 || priority !== "helper_reply") {
        return baseSpeaker.speak(callId, text, signal, onProgress, priority);
      }
      turn.consumed = true;
      activeByCall.delete(callId);
      const matchedEnd = matchStreamedPrefixEnd(text, turn.enqueued);
      if (matchedEnd < 0) {
        // Post-turn safety guard rewrote or replaced the streamed reply: cancel & speak the safe line.
        turn.cancelled = true;
        notifyWaiters(turn);
        queue.stopThread(callId);
        if (!text.trim() || signal.aborted) return;
        return baseSpeaker.speak(callId, text, signal, onProgress, priority);
      }
      onProgress?.(matchedEnd);
      const remainder = text.slice(matchedEnd).trim();
      const waitStreamed = () =>
        turn.inFlight <= 0
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const done = () => {
                turn.waiters.delete(done);
                signal.removeEventListener("abort", done);
                offStop();
                resolve();
              };
              const offStop = queue.onStop((stopped) => {
                if (stopped === null || stopped === callId) done();
              });
              turn.waiters.add(done);
              if (signal.aborted) done();
              else signal.addEventListener("abort", done, { once: true });
            });
      if (remainder.length > 0 && !signal.aborted) {
        const remainderOffset = text.indexOf(remainder, matchedEnd);
        const offset = remainderOffset >= 0 ? remainderOffset : matchedEnd;
        await Promise.all([
          waitStreamed(),
          baseSpeaker.speak(
            callId,
            remainder,
            signal,
            onProgress ? (chars) => onProgress(offset + chars) : undefined,
            priority,
          ),
        ]);
      } else {
        await waitStreamed();
      }
      if (turn.failedError && !signal.aborted) {
        throw turn.failedError;
      }
    },
    stop: (callId) => {
      const turn = activeByCall.get(callId);
      if (turn) {
        turn.cancelled = true;
        notifyWaiters(turn);
      }
      baseSpeaker.stop(callId);
    },
  });

  return { beginTurn, wrapSpeaker };
}

export function createAppFastConversation(
  queue: Pick<VoiceNarrationQueue, "enqueue" | "stopThread" | "onStop"> &
    Partial<Pick<VoiceNarrationQueue, "onLineEnd">>,
  openThread: (ref: ScopedThreadRef) => void = () => {},
  goBack?: () => CallHelperGoBackResult,
) {
  // Helper news, retries and other calls share this port. Only a fresh live spoken turn owns a burst.
  const spokenGate = createSpokenVisionGate();
  const supportsVision = (environmentId: string, callId: string, utterance: string) =>
    spokenGate.allows(callId, utterance) &&
    readPreparedConnection(environmentId as EnvironmentId)?.descriptor?.capabilities
      .voiceCallHelperVision === 1;
  const resolveCall = (callId: string) => {
    const session = useVoiceModeStore.getState().sessions[callId];
    return session
      ? {
          threadKey: callId,
          threadTitle: session.title,
          environmentId: session.threadRef.environmentId,
        }
      : null;
  };
  const streamingBridge = createStreamingSentenceBridge(queue, resolveCall);
  const baseSpeaker = createNarrationSpeaker({ queue, resolveCall });

  const fast = createFastConversation({
    callHelper: appCallHelperHost(openThread, goBack),
    useCuratedDigest: true,
    secondLook: () => useVoiceModeStore.getState().settings.secondLook,
    capabilities: (environmentId) =>
      readPreparedConnection(environmentId as EnvironmentId)?.descriptor?.capabilities,
    converse: withScreenSightConverse(
      recordConverse((environmentId, payload, signal) => {
        const prepared = readPreparedConnection(environmentId as EnvironmentId);
        if (!prepared) return Promise.reject(new Error("Environment is disconnected."));
        return runEnvironmentSpeech(
          converseEnvironmentVoice(prepared, payload, () => !signal.aborted),
          { signal },
        );
      }),
      supportsVision,
    ),
    converseStream: (environmentId, payload, signal, callbacks) =>
      withScreenSightConverse(
        recordConverse((envId, nextPayload, nextSignal) =>
          postEnvironmentVoiceConverseStream(envId, nextPayload, nextSignal, callbacks),
        ),
        supportsVision,
      )(environmentId, payload, signal),
    setSession: async (environmentId, payload) => {
      const prepared = readPreparedConnection(environmentId as EnvironmentId);
      if (!prepared) return;
      await runEnvironmentSpeech(setEnvironmentVoiceSession(prepared, payload));
    },
    bindStatus: (id) => {
      const environmentId = id as EnvironmentId;
      return withCurrentGroup(bindVoiceThreadStatus(environmentId), (threadId) =>
        readEnvironmentThreadGroupsEnabled(environmentId)
          ? (readThreadShell(scopeThreadRef(environmentId, threadId as ThreadId))?.group?.id ??
            null)
          : null,
      );
    },
    speaker: streamingBridge.wrapSpeaker(baseSpeaker),
    newId: randomUUID,
    onUsage: (callId, usage) =>
      useVoiceModeStore.getState().patchSession(callId, { fastUsage: usage }),
    onFirstPhrase: (callId) => traceCall(callId, "first-output"),
    onError: (callId, message) => traceCall(callId, "helper-error", undefined, message),
    onTiming: traceTiming,
    onHelperActions: (callId, tags, work) => {
      traceHelperActions(callId, tags);
      recordHelperActionCues(callId, work);
    },
  });
  const offLineEnd = queue.onLineEnd?.((line: NarrationLineEnd) => {
    if (line.speaker === "thread") {
      fast.recordThreadSpeech(line.threadKey, {
        text: line.text,
        threadTitle: line.threadTitle,
        interrupted: line.interrupted,
        playedChars: line.playedChars,
      });
    }
  });
  return {
    ...fast,
    async converse(callId: string, transcript: string) {
      const ticket = spokenGate.begin(callId);
      const streamTurn = streamingBridge.beginTurn(callId);
      try {
        return await fast.converse(callId, transcript, {
          onSpokenDelta: (delta) => streamTurn.onSpokenDelta(delta),
        });
      } finally {
        streamTurn.finishTurn();
        spokenGate.end(ticket);
      }
    },
    dispose(): void {
      offLineEnd?.();
      fast.dispose();
    },
  };
}
