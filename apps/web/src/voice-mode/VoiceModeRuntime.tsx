// Fork-only: headless runtime that drives live multi-thread Voice Mode —
// keeps thread streams mounted for every active voice thread, extracts streaming sentences
// into the low-latency TTS queue, speaks proactive updates (delegated tasks & questions),
// runs hands-free VAD / Push-to-Talk mic capture, and handles barge-in + mute shortcuts.
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { getCloudSpeechKeys, getSpeechSynthesisModels } from "@t3tools/client-runtime/voice-input";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { mSource as m, msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { readThreadVisits } from "../components/recentThreads/recentThreadVisitsStore";
import { selectActiveTriageItem, useDesignAreaStore } from "../designAreaStore";
import { writeLocalStorageValue } from "../hooks/useLocalStorage";
import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentProviders } from "../state/environments";
import {
  readThreadShell,
  readVisibleThreadShells,
  useServerConfigs,
  useThreadShell,
} from "../state/entities";
import { readPreparedConnection } from "../state/session";
import { environmentThreadShells, threadEnvironment, useEnvironmentThread } from "../state/threads";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import { useVoiceTranscriptionDestination } from "../speech/useEnvironmentSpeechInput";
import { loopbackOrigin } from "./recording/playbackReference";
import {
  clearVoiceSentMessages,
  noteThreadActivity,
  noteTypedMessages,
  observeTranscript,
  traceCall,
} from "./recording/evaluation";
import { probeLocalKokoroTts } from "./localKokoroTts";
import { resolveThreadAudioCapability } from "./voiceDirectAudio";
import {
  createLiveSpeechStream,
  prewarmVoiceSpeech,
  type LiveSpeechStreamHandle,
} from "./voiceLiveTranscriber";
import {
  canStitchUtterances,
  isCardNoteInputElement,
  isEditableTypingElement,
  isWisprShortcutEvent,
  silentVoiceSpacer,
  stitchVoiceUtterances,
  VOICE_MIC_PAUSED_EVENT,
  VoiceMicCapture,
  type CapturedVoiceUtterance,
  type VoiceLiveTranscriptProgress,
  type VoiceMicPausedReason,
} from "./voiceMicCapture";

export {
  isCardNoteInputElement,
  isEditableTypingElement,
  isWisprShortcutEvent,
  VOICE_MIC_PAUSED_EVENT,
};
import { useVoiceModeStore, voiceDeliveryRef, type VoiceThreadSession } from "./voiceModeStore";
import type { VoiceNarrationQueue } from "./voiceNarrationQueue";
import { playSoftVoiceChime, voiceNarrationQueue } from "./voiceNarrationQueue";
import { capWhisperText, StreamingSentenceExtractor } from "./voiceTextFormatter";
import type { CallHelperGoBackResult } from "./assistant/callHelper/callHelper";
import { performVoiceGoBack } from "./assistant/callHelper/callHelperHost";
import { secondLookRuns } from "./assistant/callHelper/callHelperSecondLook";
import {
  helperOnCall,
  helperSpeaksForCall,
  type FastConversation,
} from "./assistant/voiceFastConversation";
import { createAppFastConversation } from "./assistant/voiceFastConversationHost";
import { fastConversationCalls } from "./assistant/voiceFastSupport";
import { appReadoutJudge, cueReadout } from "./assistant/voiceReadoutGateClient";
import {
  decideReadout,
  readoutTier0,
  runOrigin,
  type ReadoutDecision,
  type RunOrigin,
} from "./assistant/voiceReadoutGate";
import {
  beginAssistantTurn,
  recordAssistantActivation,
  recordTurnLatency,
  type SilenceTierKind,
  type SpeculativePrepTelemetry,
} from "./assistant/assistantDebugStore";
import {
  createVoiceEndpointCoordinator,
  decideAdaptiveSilence,
  type AdaptiveSilenceDecision,
  type VoiceEndpointHint,
  type VoiceEndpointVerdict,
  type VoiceFinalUtterance,
  type VoiceUtteranceRef,
} from "./assistant/voiceEndpointing";
import {
  moveVoiceCallBySpeech,
  openAppVoiceThreadBySpeech,
  readVoiceEverythingRef,
  type TriageSnoozePreset,
  type TriageVoiceActions,
} from "./voiceCallIntents";
import { createVoiceToneTracker } from "./voiceTone";
import { voiceCallContextNote } from "./voiceMessageFormat";
import { dispatchVoiceUtterance } from "./voiceTurnDispatch";
import { appScreenSightDriver } from "./screenSight/screenSightApp";
import {
  createLocalVoiceLab,
  localVoiceLabConnectedLine,
  type LocalVoiceLab,
} from "./localVoiceControlClient";
import { useComposerDraftStore } from "../composerDraftStore";
import { resolveDraftFirstSend } from "../lib/draftFirstSend";

export interface VoiceRuntimeDrivers {
  readonly readThreadProjection?: (
    ref: VoiceThreadSession["threadRef"],
  ) => Option.Option.Value<ReturnType<typeof useEnvironmentThread>["data"]> | undefined;
  readonly readShell?: (ref: VoiceThreadSession["threadRef"]) => ReturnType<typeof useThreadShell>;
  readonly getShell: (ref: VoiceThreadSession["threadRef"]) => ReturnType<typeof useThreadShell>;
  readonly readProviders?: (
    environmentId: VoiceThreadSession["threadRef"]["environmentId"],
  ) => ReturnType<ReturnType<typeof useEnvironmentProviders>["get"]>;
  readonly readConnection: typeof readPreparedConnection;
  readonly readTranscriptionDestination?: () => Partial<
    ReturnType<typeof useVoiceTranscriptionDestination>
  >;
  readonly createMicCapture: (
    config: ConstructorParameters<typeof VoiceMicCapture>[0],
  ) => Pick<VoiceMicCapture, "start" | "stop" | "flushPushToTalk"> &
    Partial<Pick<VoiceMicCapture, "setPaused">>;
  readonly createLiveSpeechStream: typeof createLiveSpeechStream;
  readonly prewarmSpeech: typeof prewarmVoiceSpeech;
  readonly dispatchUtterance: typeof dispatchVoiceUtterance;
  /** A spoken "move this call to …" or "back to Everything" on the call `fromKey`. */
  readonly moveCallBySpeech: (fromKey: string, words: string) => boolean;
  /** A spoken "take me to <thread>" or "go back" on the call `callKey`. */
  readonly openThreadBySpeech: (
    callKey: string,
    words: string,
    open: (threadRef: VoiceThreadSession["threadRef"]) => Promise<boolean>,
    goBack?: () => CallHelperGoBackResult,
  ) => boolean;
  readonly narrationQueue: Pick<
    VoiceNarrationQueue,
    | "setEnvironmentCapabilities"
    | "isSpeaking"
    | "enqueue"
    | "onStop"
    | "stopAll"
    | "stopThread"
    | "stopWhispersForThread"
  >;
  readonly playChime: typeof playSoftVoiceChime;
  readonly readoutJudge: typeof appReadoutJudge;
  /** Asks the local voice server (port 8879) whether free local Kokoro is ready. */
  readonly probeLocalKokoro: typeof probeLocalKokoroTts;
  /** Hands-free stitch hold in ms (defaults to `STITCH_GRACE_MS`); 0 sends every clip at once. */
  readonly stitchGraceMs?: number;
  /** Opt-in per-call conversation model (Settings: fast conversation). */
  readonly createFastConversation: (
    queue: VoiceRuntimeDrivers["narrationQueue"],
    openThread: (ref: VoiceThreadSession["threadRef"]) => void,
    goBack?: () => CallHelperGoBackResult,
  ) => Pick<FastConversation, "sync" | "converse" | "dispose" | "has" | "takeHandoffContext">;
  /** Screen Sight v2 call lifecycle and mid-speech partial tap driver. */
  readonly screenSight: typeof appScreenSightDriver;
  /** The opt-in local lab bridge (127.0.0.1:5249); tests pass a fake so none reach the port. */
  readonly localVoiceLab: LocalVoiceLab;
  /** Fires at ~500 ms silence when the local partial is ready for speculative reply preparation. */
  readonly onSpeculativePrep?: (hint: VoiceEndpointHint, signal: AbortSignal) => void;
  /** Observer invoked whenever the endpoint coordinator commits a finalized utterance. */
  readonly onEndpointCommit?: (utterance: VoiceFinalUtterance) => void;
  /** Observer invoked when Call Helper mic capture auto-pauses or resumes for typing / Wispr Flow. */
  readonly onMicPausedReasonChange?: (reason: VoiceMicPausedReason | null) => void;
  /** True while Hold-to-Continue is active, extending adaptive silence to 2,800 ms. */
  readonly isHoldToContinueActive?: () => boolean;
  /** Optional override for instant local `<0.2 s` triage actions (`openTasks`, `startTriage`, etc.). */
  readonly triageActions?: TriageVoiceActions;
}

const DEFAULT_RUNTIME_DRIVERS: VoiceRuntimeDrivers = {
  getShell: (ref) => appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)),
  readConnection: readPreparedConnection,
  createMicCapture: (config) => new VoiceMicCapture(config),
  createLiveSpeechStream,
  prewarmSpeech: prewarmVoiceSpeech,
  dispatchUtterance: dispatchVoiceUtterance,
  moveCallBySpeech: moveVoiceCallBySpeech,
  openThreadBySpeech: openAppVoiceThreadBySpeech,
  narrationQueue: voiceNarrationQueue,
  playChime: playSoftVoiceChime,
  readoutJudge: appReadoutJudge,
  probeLocalKokoro: probeLocalKokoroTts,
  createFastConversation: createAppFastConversation,
  screenSight: appScreenSightDriver,
  localVoiceLab: createLocalVoiceLab(),
};

/** One short app line on a call (the mic's call when none is named); a muted call only captions it. */
function sayOnCall(
  queue: VoiceRuntimeDrivers["narrationQueue"],
  threadKey: string | null,
  text: string,
): void {
  const store = useVoiceModeStore.getState();
  const key = threadKey ?? store.micTargetKey ?? store.sessionOrder[0] ?? null;
  const session = key ? store.sessions[key] : undefined;
  if (!key || !session) return;
  queue.enqueue({
    threadKey: key,
    threadTitle: session.title,
    environmentId: session.threadRef.environmentId,
    text,
    priority: "high",
    announceSpeaker: false,
    speaker: "window",
  });
}

const TYPING_PAUSE_IDLE_MS = 2_500;
const WORKFLOW_CARD_SNOOZE_KEY = "t3code:workflow-card-snooze:v1";
const WORKFLOW_CARD_SNOOZE_SCHEMA = Schema.Record(Schema.String, Schema.String);

function silenceTierKindOf(tier: AdaptiveSilenceDecision["tier"]): SilenceTierKind {
  return tier === "fallback" ? "flat" : tier;
}

/** Resolves a spoken triage snooze preset (`1h|tomorrow|later|indefinite`) to an ISO wake timestamp. */
export function snoozeUntilForTriagePreset(
  preset: TriageSnoozePreset,
  now: Date = new Date(),
): string {
  switch (preset) {
    case "1h":
      return new Date(now.getTime() + 60 * 60_000).toISOString();
    case "later":
      return new Date(now.getTime() + 3 * 60 * 60_000).toISOString();
    case "tomorrow": {
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0);
      return next.toISOString();
    }
    case "indefinite":
      return INDEFINITE_SNOOZE_UNTIL;
  }
}

/** Builds zero-LLM local triage actions backed by `useDesignAreaStore` and `useRightPanelStore`. */
export function createAppTriageVoiceActions(
  fallbackRef: VoiceThreadSession["threadRef"],
): TriageVoiceActions {
  const ensureTasksPanelOpen = () => {
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/tasks")) {
      return;
    }
    useRightPanelStore.getState().open(readVoiceEverythingRef() ?? fallbackRef, "tasks");
  };

  const isTriageSurfaceOpen = (): boolean => {
    const design = useDesignAreaStore.getState();
    if (design.triage.active || design.target !== null) return true;
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/tasks")) {
      return true;
    }
    const byThreadKey = useRightPanelStore.getState().byThreadKey;
    if (selectActiveRightPanel(byThreadKey, fallbackRef) === "tasks") return true;
    const everythingRef = readVoiceEverythingRef();
    if (everythingRef && selectActiveRightPanel(byThreadKey, everythingRef) === "tasks") {
      return true;
    }
    return false;
  };

  return {
    openTasks() {
      ensureTasksPanelOpen();
      return true;
    },
    startTriage() {
      const opened = useDesignAreaStore.getState().startTriage();
      if (opened === null) return false;
      ensureTasksPanelOpen();
      return true;
    },
    nextTask() {
      if (!isTriageSurfaceOpen()) return false;
      const store = useDesignAreaStore.getState();
      if (store.queue.length === 0) return false;
      const next = store.nextInTriage();
      if (next === null) return false;
      ensureTasksPanelOpen();
      return true;
    },
    prevTask() {
      if (!isTriageSurfaceOpen()) return false;
      const store = useDesignAreaStore.getState();
      if (store.queue.length === 0) return false;
      const prev = store.prevInTriage();
      if (prev === null) return false;
      ensureTasksPanelOpen();
      return true;
    },
    skipTask() {
      if (!isTriageSurfaceOpen()) return false;
      const store = useDesignAreaStore.getState();
      if (store.queue.length === 0) return false;
      const next = store.skipCurrent();
      if (next === null) return false;
      ensureTasksPanelOpen();
      return true;
    },
    snoozeTask(preset) {
      if (!isTriageSurfaceOpen()) return false;
      const store = useDesignAreaStore.getState();
      const activeItem = selectActiveTriageItem(store);
      if (!activeItem?.target) return false;
      const until = snoozeUntilForTriagePreset(preset);
      if (activeItem.target.kind === "workflow") {
        writeLocalStorageValue(
          WORKFLOW_CARD_SNOOZE_KEY,
          (current) => ({ ...current, [activeItem.target!.key]: until }),
          {},
          WORKFLOW_CARD_SNOOZE_SCHEMA,
        );
        store.completeAndAdvance(activeItem.target.key);
        return true;
      }
      if (activeItem.thread) {
        void runAtomCommand(
          appAtomRegistry,
          threadEnvironment.snooze,
          {
            environmentId: activeItem.thread.environmentId,
            input: { threadId: activeItem.thread.threadId, snoozedUntil: until },
          },
          { reportFailure: false },
        );
        store.completeAndAdvance(activeItem.target.key);
        return true;
      }
      return false;
    },
    openProof() {
      if (!isTriageSurfaceOpen()) return false;
      const store = useDesignAreaStore.getState();
      if (store.target === null) {
        const opened = store.startTriage();
        if (opened === null) return false;
        ensureTasksPanelOpen();
        return true;
      }
      if (typeof document !== "undefined") {
        const pageButton = document.querySelector<HTMLElement>(
          '[data-design-area] [data-value="page"], [data-design-area] button[value="page"]',
        );
        if (pageButton) {
          pageButton.click();
        } else {
          const previewButton = document.querySelector<HTMLElement>(
            '[data-design-area] [data-design-screen-sight-preview][aria-expanded="false"]',
          );
          if (previewButton) {
            previewButton.click();
          } else {
            const expandButton = document.querySelector<HTMLElement>(
              '[data-design-area] [data-design-full-width-toggle][aria-pressed="false"]',
            );
            expandButton?.click();
          }
        }
        document.querySelector<HTMLElement>("[data-design-area]")?.focus();
      }
      return true;
    },
  };
}

function isTypingKeyDown(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  return (
    event.key.length === 1 ||
    event.key === "Backspace" ||
    event.key === "Delete" ||
    event.key === "Enter"
  );
}

function countTranscriptWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/** Kokoro takes a few seconds to load on the GPU; one more look after this long. */
const KOKORO_LOADING_RETRY_MS = 4_000;

const RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
/** Tracks currently-streaming assistant replies and whispered thinking across active voice threads so Esc works even during silent gaps between sentences. */
const activeStreamingReplies = new Set<string>();

interface ReplyGate {
  decision: ReadoutDecision | null;
  asked: boolean;
  held: string[];
  ended: boolean;
}

function clearStreamingRepliesForThread(threadKey: string): void {
  const prefix = `${threadKey}:`;
  for (const key of activeStreamingReplies) {
    if (key.startsWith(prefix)) activeStreamingReplies.delete(key);
  }
}

function timestampEpochMs(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (DateTime.isDateTime(value)) {
    return DateTime.toEpochMillis(value);
  }
  return 0;
}

function turnItemTimestampMs(item: {
  readonly startedAt?: unknown;
  readonly completedAt?: unknown;
  readonly updatedAt?: unknown;
}): number {
  return (
    timestampEpochMs(item.startedAt) ||
    timestampEpochMs(item.completedAt) ||
    timestampEpochMs(item.updatedAt)
  );
}

function VoiceThreadWatcher({
  session,
  drivers,
}: {
  readonly session: VoiceThreadSession;
  readonly drivers: VoiceRuntimeDrivers;
}) {
  const { threadKey, threadRef } = session;
  const liveShell = useThreadShell(threadRef);
  // A draft's thread does not exist yet: its detail is read once the server has it, as on
  // screen.
  const isDraft = useComposerDraftStore((store) => store.getDraftSessionByRef(threadRef) !== null);
  const waitsForThread = isDraft && liveShell === null;
  const threadState = useEnvironmentThread(
    threadRef.environmentId,
    waitsForThread ? null : threadRef.threadId,
  );
  const providersByEnv = useEnvironmentProviders();

  const projection = drivers.readThreadProjection
    ? drivers.readThreadProjection(threadRef)
    : Option.getOrUndefined(threadState.data);
  const shell = drivers.readShell ? drivers.readShell(threadRef) : liveShell;
  const providers = drivers.readProviders
    ? drivers.readProviders(threadRef.environmentId)
    : providersByEnv.get(threadRef.environmentId);
  const title = projection?.thread.title || shell?.title || session.title;
  const modelSelection = projection?.thread.modelSelection ?? shell?.modelSelection;
  const inputMode = useVoiceModeStore((s) => s.settings.inputMode);
  const whisperThinking = useVoiceModeStore((s) => s.settings.whisperThinking);

  const initializedRef = useRef(false);
  /** The call began before its thread existed, so everything the thread shows is from it. */
  const startedOnDraftRef = useRef(waitsForThread);
  const joinMaxOrdinalRef = useRef(-1);
  const joinMaxTimestampMsRef = useRef(0);
  const joinMaxRequestTimeMsRef = useRef(0);
  const completedMessagesRef = useRef<Set<string>>(new Set());
  const streamedMessagesRef = useRef<Set<string>>(new Set());
  const extractorsRef = useRef<Map<string, StreamingSentenceExtractor>>(new Map());
  /** Replies the user did not ask for, held by the readout gate until it decides. */
  const replyGatesRef = useRef<Map<string, ReplyGate>>(new Map());
  /** Thinking already in progress when whispering became possible: only its new text is whispered. */
  const thinkingToCatchUpRef = useRef<Set<string>>(new Set());
  const wasRunActiveRef = useRef(false);
  const seenRequestsRef = useRef<Set<string>>(new Set());
  const subagentStatusesRef = useRef<Map<string, string>>(new Map());
  const latestProjectionRef = useRef<typeof projection>(undefined);
  const watcherDriversRef = useRef<VoiceRuntimeDrivers>(drivers);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest projection and drivers readable from imperative stop/probe listeners
  useEffect(() => {
    latestProjectionRef.current = projection;
    watcherDriversRef.current = drivers;
  }, [drivers, projection]);

  // On barge-in, Esc, Stop, or mute, mark currently-streaming messages finished for speech
  // so subsequent chunks of the interrupted reply never restart playback.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to imperative narration queue stop events to suppress interrupted streams
  useEffect(() => {
    return watcherDriversRef.current.narrationQueue.onStop((stoppedThreadKey) => {
      if (stoppedThreadKey !== null && stoppedThreadKey !== threadKey) return;
      clearStreamingRepliesForThread(threadKey);
      for (const activeMessageId of extractorsRef.current.keys()) {
        completedMessagesRef.current.add(activeMessageId);
      }
      extractorsRef.current.clear();
      replyGatesRef.current.clear();
      for (const streamingId of streamedMessagesRef.current) {
        completedMessagesRef.current.add(streamingId);
      }
      streamedMessagesRef.current.clear();
      const latest = latestProjectionRef.current;
      if (!latest) return;
      for (const item of latest.turnItems) {
        if ((item.type === "assistant_message" || item.type === "reasoning") && item.streaming) {
          completedMessagesRef.current.add(item.id);
        }
      }
    });
  }, [threadKey]);

  // Keep provider capability & title synced for this voice session.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors live thread metadata and audio-input capability into the external voice store
  useEffect(() => {
    const store = useVoiceModeStore.getState();
    if (!modelSelection || !providers) {
      store.patchSession(threadKey, { title });
      return;
    }
    const cap = resolveThreadAudioCapability({ modelSelection, providers });
    const routeLabel =
      cap.supported && (inputMode === "auto" || inputMode === "direct-audio")
        ? cap.providerLabel
        : m(msg("Live STT"));
    store.patchSession(threadKey, {
      title,
      directAudioSupported: cap.supported,
      inputRouteLabel: routeLabel,
    });
  }, [inputMode, modelSelection, providers, threadKey, title]);

  // Probe free local Kokoro and environment TTS capabilities, and prewarm local STT, once per
  // environment while active.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes local Kokoro plus stock T3 environment speech keys/catalog and prewarms local STT once per connection
  useEffect(() => {
    const currentDrivers = watcherDriversRef.current;
    const abort = new AbortController();
    let kokoroRetry: ReturnType<typeof setTimeout> | undefined;
    const probeKokoro = (retryWhileLoading: boolean) => {
      void watcherDriversRef.current.probeLocalKokoro({ signal: abort.signal }).then((status) => {
        if (abort.signal.aborted) return;
        watcherDriversRef.current.narrationQueue.setEnvironmentCapabilities({
          localKokoroAvailable: status.available,
        });
        if (status.loading && retryWhileLoading) {
          kokoroRetry = setTimeout(() => probeKokoro(false), KOKORO_LOADING_RETRY_MS);
        }
      });
    };
    // Kokoro lives on the local voice server, so it needs no T3 connection.
    probeKokoro(true);
    const stop = () => {
      abort.abort();
      clearTimeout(kokoroRetry);
    };
    const prepared = currentDrivers.readConnection(threadRef.environmentId);
    if (!prepared) return stop;
    currentDrivers.prewarmSpeech(prepared);
    void Promise.all([
      runEnvironmentSpeech(getCloudSpeechKeys(prepared), { signal: abort.signal }).catch(
        () => null,
      ),
      runEnvironmentSpeech(getSpeechSynthesisModels(prepared, "local"), {
        signal: abort.signal,
      }).catch(() => null),
    ]).then(([keys, localCatalog]) => {
      if (abort.signal.aborted) return;
      const elevenLabsKeyAvailable = keys?.elevenlabs === true;
      watcherDriversRef.current.narrationQueue.setEnvironmentCapabilities({
        elevenLabsKeyAvailable,
        localCatalog,
      });
      // Each call's automatic voice, and the fast helper's, come from the account's own voice list.
      if (!elevenLabsKeyAvailable) return;
      void runEnvironmentSpeech(getSpeechSynthesisModels(prepared, "elevenlabs"), {
        signal: abort.signal,
      }).then(
        (elevenLabsCatalog) => {
          if (abort.signal.aborted) return;
          watcherDriversRef.current.narrationQueue.setEnvironmentCapabilities({
            elevenLabsCatalog,
          });
        },
        () => {},
      );
    });
    return stop;
  }, [threadRef.environmentId]);

  // Observe live streaming assistant messages, pending requests, and delegated subagents.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives imperative streaming TTS queue and proactive alerts from live thread projections
  useEffect(() => {
    if (!projection) return;

    const assistantItems = projection.turnItems.filter(
      (item): item is Extract<typeof item, { readonly type: "assistant_message" }> =>
        item.type === "assistant_message",
    );
    const thinkingItems = projection.turnItems.filter(
      (item): item is Extract<typeof item, { readonly type: "reasoning" }> =>
        item.type === "reasoning",
    );

    // First hydration: snapshot existing items & join watermark so older history loaded on scroll-up never speaks.
    // A thread born during this call has no older history: its first reply is spoken too.
    if (!initializedRef.current && startedOnDraftRef.current) initializedRef.current = true;
    if (!initializedRef.current) {
      initializedRef.current = true;
      let maxOrdinal = -1;
      let maxTimestampMs = 0;
      for (const item of projection.turnItems) {
        if (typeof item.ordinal === "number" && item.ordinal > maxOrdinal) {
          maxOrdinal = item.ordinal;
        }
        const ts = turnItemTimestampMs(item);
        if (ts > maxTimestampMs) maxTimestampMs = ts;
      }
      joinMaxOrdinalRef.current = maxOrdinal;
      joinMaxTimestampMsRef.current = maxTimestampMs;
      for (const item of assistantItems) {
        if (!item.streaming) {
          completedMessagesRef.current.add(item.id);
        } else {
          streamedMessagesRef.current.add(item.id);
        }
      }
      for (const item of thinkingItems) {
        if (item.streaming) {
          streamedMessagesRef.current.add(item.id);
          thinkingToCatchUpRef.current.add(item.id);
        } else {
          completedMessagesRef.current.add(item.id);
        }
      }
      let maxRequestMs = 0;
      for (const req of projection.runtimeRequests) {
        seenRequestsRef.current.add(req.id);
        const reqTs = timestampEpochMs((req as { readonly createdAt?: unknown }).createdAt);
        if (reqTs > maxRequestMs) maxRequestMs = reqTs;
      }
      joinMaxRequestTimeMsRef.current = maxRequestMs;
      for (const sub of projection.subagents) {
        subagentStatusesRef.current.set(sub.id, sub.status);
      }
      return;
    }

    const store = useVoiceModeStore.getState();
    const currentSession = store.sessions[threadKey];
    if (!currentSession) return;

    // A second look reaches the call only through the call helper: never read out or whispered.
    const lookRuns = secondLookRuns(projection);
    const isRunActive = projection.runs.some(
      (run) => RUNNING_STATUSES.has(run.status) && !lookRuns.has(run.id),
    );
    noteThreadActivity(threadKey, projection.turnItems, isRunActive);
    noteTypedMessages(threadKey, projection.messages, currentSession.joinedAt);
    const pendingRequests = projection.runtimeRequests.filter((req) => req.status === "pending");

    const isOlderThanJoin = (item: (typeof projection.turnItems)[number]): boolean => {
      if (joinMaxOrdinalRef.current >= 0 && typeof item.ordinal === "number") {
        return item.ordinal <= joinMaxOrdinalRef.current;
      }
      const itemTs = turnItemTimestampMs(item);
      return (
        joinMaxTimestampMsRef.current > 0 && itemTs > 0 && itemTs <= joinMaxTimestampMsRef.current
      );
    };
    const finishItem = (itemId: string) => {
      completedMessagesRef.current.add(itemId);
      streamedMessagesRef.current.delete(itemId);
      activeStreamingReplies.delete(`${threadKey}:${itemId}`);
      extractorsRef.current.delete(itemId);
    };

    // Once the agent stops thinking (it finished, was stopped, or waits on the user), so do whispers.
    const runEnded = wasRunActiveRef.current && !isRunActive;
    wasRunActiveRef.current = isRunActive;
    if (runEnded || pendingRequests.length > 0) {
      drivers.narrationQueue.stopWhispersForThread(threadKey);
    }

    const speakReply = (sentences: ReadonlyArray<string>, origin: RunOrigin) => {
      const priority = origin === "user_solicited" ? "requested_readout" : "unsolicited_update";
      for (const sentence of sentences) {
        drivers.narrationQueue.enqueue({
          threadKey,
          threadTitle: title,
          environmentId: threadRef.environmentId,
          text: sentence,
          priority,
        });
      }
    };
    const judge = drivers.readoutJudge(threadRef.environmentId, title);
    // A reply the user asked for streams as before. Any other reply is held until the gate
    // decides, so its first sentence never plays before the gate has read it.
    const gateReply = (
      item: { readonly id: string; readonly text: string; readonly streaming: boolean },
      origin: RunOrigin,
      sentences: ReadonlyArray<string>,
    ) => {
      const itemId = item.id;
      const gates = replyGatesRef.current;
      let gate = gates.get(itemId);
      if (!gate) {
        gate = { decision: null, asked: false, held: [], ended: false };
        gates.set(itemId, gate);
      }
      gate.ended = !item.streaming;
      if (gate.decision === "speak") speakReply(sentences, origin);
      else if (gate.decision === null) gate.held.push(...sentences);
      if (!gate.asked) {
        const current = gate;
        current.asked = decideReadout(
          { kind: "reply", origin, text: item.text, final: !item.streaming },
          (verdict) => {
            if (gates.get(itemId) !== current) return;
            const live = useVoiceModeStore.getState().sessions[threadKey];
            if (!live || live.joinedAt !== currentSession.joinedAt) {
              gates.delete(itemId);
              return;
            }
            recordAssistantActivation({
              kind: "readout_gate",
              status: "done",
              label: m(msg("Readout gate")),
              summary: `${verdict.decision} · ${verdict.reason}`,
              readoutDecision: verdict.decision,
            });
            current.decision = verdict.decision;
            if (verdict.decision === "speak") speakReply(current.held, origin);
            else if (verdict.decision === "brief_chime") {
              cueReadout(threadKey, title, drivers.playChime, (line) => speakReply([line], origin));
            }
            current.held = [];
            if (current.ended) gates.delete(itemId);
          },
          judge,
        );
      }
      if (gate.ended && gate.decision !== null) gates.delete(itemId);
    };

    // 1. Stream spoken sentences from live assistant messages (never older paged-in history).
    for (const item of assistantItems) {
      if (completedMessagesRef.current.has(item.id)) continue;
      if (item.streaming) {
        streamedMessagesRef.current.add(item.id);
        activeStreamingReplies.add(`${threadKey}:${item.id}`);
      } else if (!streamedMessagesRef.current.has(item.id)) {
        if (isOlderThanJoin(item)) {
          completedMessagesRef.current.add(item.id);
          continue;
        }
      }

      let extractor = extractorsRef.current.get(item.id);
      if (!extractor) {
        traceCall(threadKey, "first-output");
        extractor = new StreamingSentenceExtractor({ skipCodeBlocks: true });
        extractorsRef.current.set(item.id, extractor);
      }

      const chunks = item.streaming ? extractor.push(item.text) : extractor.flush(item.text);
      // Work the call helper sent here comes back through the helper, so it is not read out twice.
      const toHelper =
        lookRuns.has(item.runId ?? "") || helperSpeaksForCall(threadKey, threadRef.threadId);
      // Cut the whisper first so the real reply starts at full voice without waiting for it.
      if (chunks.length > 0) drivers.narrationQueue.stopWhispersForThread(threadKey);
      if (!toHelper) {
        gateReply(item, runOrigin(projection, item.runId, lookRuns, threadRef.threadId), chunks);
      }

      if (!item.streaming) finishItem(item.id);
    }

    // 2. Proactively announce newly arrived pending questions or approvals.
    if (store.settings.proactiveAnnouncements) {
      for (const req of pendingRequests) {
        if (seenRequestsRef.current.has(req.id)) continue;
        const reqTs = timestampEpochMs((req as { readonly createdAt?: unknown }).createdAt);
        if (
          joinMaxRequestTimeMsRef.current > 0 &&
          reqTs > 0 &&
          reqTs <= joinMaxRequestTimeMsRef.current
        ) {
          seenRequestsRef.current.add(req.id);
          continue;
        }
        const alert = readoutTier0({
          kind: "pending_request",
          helperOwnsThread: helperSpeaksForCall(threadKey, threadRef.threadId),
        });
        if (alert) {
          recordAssistantActivation({
            kind: "readout_gate",
            status: "done",
            label: m(msg("Readout gate")),
            summary: `${alert.decision} · ${alert.reason}`,
            readoutDecision: alert.decision,
          });
        }
        // Left unseen while the helper holds the thread: if it lets go first, the card still speaks.
        if (alert?.decision !== "speak") continue;
        seenRequestsRef.current.add(req.id);
        if (store.settings.speakerChimes && !store.speakerMuted && !currentSession.muted) {
          drivers.playChime("alert");
        }
        const prompt =
          req.kind === "user_input"
            ? m(msg("I have a question waiting for your answer on screen."))
            : m(msg("Waiting for your approval to continue."));
        drivers.narrationQueue.enqueue({
          threadKey,
          threadTitle: title,
          environmentId: threadRef.environmentId,
          text: prompt,
          priority: "urgent_question",
          announceSpeaker: true,
        });
      }

      // 3. Proactively announce delegated child tasks completing or failing.
      for (const sub of projection.subagents) {
        const previous = subagentStatusesRef.current.get(sub.id);
        subagentStatusesRef.current.set(sub.id, sub.status);
        const wasWorking = previous === "running" || previous === "pending";
        if (wasWorking && (sub.status === "completed" || sub.status === "failed")) {
          const ping = readoutTier0({
            kind: "helper_done",
            failed: sub.status === "failed",
            helperOnCall: helperOnCall(threadKey),
          });
          if (ping) {
            recordAssistantActivation({
              kind: "readout_gate",
              status: "done",
              label: m(msg("Readout gate")),
              summary: `${ping.decision} · ${ping.reason}`,
              readoutDecision: ping.decision,
            });
          }
          if (ping?.decision !== "speak") continue;
          // A helper's title is an internal label ("Garden fix 1: …"), not words for the call. It
          // stays on screen; the thread's own reply tells the news in plain words (#19).
          if (store.settings.speakerChimes && !store.speakerMuted && !currentSession.muted) {
            drivers.playChime("ready");
          }
          drivers.narrationQueue.enqueue({
            threadKey,
            threadTitle: title,
            environmentId: threadRef.environmentId,
            text:
              sub.status === "completed"
                ? m(msg("A helper finished."))
                : m(msg("A helper ran into a problem.")),
            priority: "worker_summary",
            announceSpeaker: true,
          });
        }
      }
    }

    // 4. Whisper live thinking while there is no reply to hear and nobody else is talking.
    const canWhisper =
      !currentSession.muted &&
      !store.speakerMuted &&
      !store.pttActive &&
      store.micPhase !== "speech-detected" &&
      !runEnded &&
      pendingRequests.length === 0 &&
      assistantItems.at(-1)?.streaming !== true;
    for (const item of thinkingItems) {
      if (completedMessagesRef.current.has(item.id)) continue;
      if (!streamedMessagesRef.current.has(item.id)) {
        // Unlike replies, the watermark also covers streaming items: old thinking never whispers.
        if (isOlderThanJoin(item)) {
          completedMessagesRef.current.add(item.id);
          continue;
        }
        streamedMessagesRef.current.add(item.id);
      }
      if (!store.settings.whisperThinking) {
        if (item.streaming) {
          extractorsRef.current.delete(item.id);
          activeStreamingReplies.delete(`${threadKey}:${item.id}`);
          thinkingToCatchUpRef.current.add(item.id);
        } else {
          finishItem(item.id);
        }
        continue;
      }

      let extractor = extractorsRef.current.get(item.id);
      if (!extractor) {
        extractor = new StreamingSentenceExtractor({
          skipCodeBlocks: true,
          mentionSkippedCode: false,
          spokenWordBudget: null,
        });
        extractorsRef.current.set(item.id, extractor);
      }
      const catchingUp = thinkingToCatchUpRef.current.delete(item.id);
      // Clipped text ends mid-sentence, so only its complete sentences are safe to speak.
      const chunks =
        item.streaming || item.textOmitted === true
          ? extractor.push(item.text)
          : extractor.flush(item.text);
      const whisper = readoutTier0({
        kind: "thinking",
        origin: runOrigin(projection, item.runId, lookRuns, threadRef.threadId),
      });
      if (canWhisper && !catchingUp && whisper?.decision === "speak") {
        for (const sentence of chunks) {
          drivers.narrationQueue.enqueue({
            threadKey,
            threadTitle: title,
            environmentId: threadRef.environmentId,
            text: capWhisperText(sentence),
            kind: "whisper",
            priority: "thinking_whisper",
            announceSpeaker: false,
          });
        }
      }
      if (item.streaming) activeStreamingReplies.add(`${threadKey}:${item.id}`);
      else finishItem(item.id);
    }

    // 5. Sync session phase cleanly. A whispering thread is still thinking.
    if (store.speakingThreadKey === threadKey && store.speakingKind !== "whisper") {
      store.patchSession(threadKey, { phase: "speaking" });
    } else if (pendingRequests.length > 0) {
      store.patchSession(threadKey, { phase: "needs-input" });
    } else if (isRunActive) {
      if (currentSession.phase !== "sending" && currentSession.phase !== "capturing") {
        store.patchSession(threadKey, { phase: "thinking" });
      }
    } else if (currentSession.phase !== "sending" && currentSession.phase !== "capturing") {
      store.patchSession(threadKey, {
        phase: store.micTargetKey === threadKey ? "listening" : "watching",
      });
    }
  }, [drivers, projection, threadKey, threadRef.environmentId, threadRef.threadId, title]);

  // Silence a whisper already in progress when the setting is switched off.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- halts whispered thinking in the imperative audio queue when the user turns it off
  useEffect(() => {
    if (!whisperThinking) drivers.narrationQueue.stopWhispersForThread(threadKey);
  }, [drivers, threadKey, whisperThinking]);

  // Stop any queued/playing speech for this thread if muted or unmounted.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- halts audio stream when this thread is muted or leaves voice mode
  useEffect(() => {
    if (session.muted) {
      drivers.narrationQueue.stopThread(threadKey);
    }
  }, [drivers, session.muted, threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up active speech for this thread on leave
  useEffect(
    () => () => {
      clearStreamingRepliesForThread(threadKey);
      clearVoiceSentMessages(threadKey);
      watcherDriversRef.current.narrationQueue.stopThread(threadKey);
    },
    [threadKey],
  );

  return null;
}

/** How long a finished hands-free clip waits for the user to keep talking before it is sent. */
const STITCH_GRACE_MS = 850;

interface PendingVoiceUtterance {
  readonly utterance: CapturedVoiceUtterance;
  readonly targetKey: string;
  readonly liveStream: LiveSpeechStreamHandle | null;
  readonly silenceDecision?: AdaptiveSilenceDecision | null;
  readonly speculativePrep?: SpeculativePrepTelemetry | null;
}

interface HeldVoiceStitch extends PendingVoiceUtterance {
  timer: ReturnType<typeof setTimeout> | null;
}

interface VoiceRuntimeRefs {
  readonly drivers: { current: VoiceRuntimeDrivers };
  readonly providers: { current: ReturnType<typeof useEnvironmentProviders> };
  readonly targetShell: { current: ReturnType<typeof useThreadShell> };
  readonly speechDest: {
    current: Partial<ReturnType<typeof useVoiceTranscriptionDestination>>;
  };
  readonly utteranceTargetKey: { current: string | null };
  readonly activeLiveStream: { current: LiveSpeechStreamHandle | null };
  readonly streamToken: { current: number };
  readonly pendingUtterances: { current: PendingVoiceUtterance[] };
  readonly activeDispatch: {
    current: { readonly threadKey: string; readonly abort: AbortController } | null;
  };
  readonly draining: { current: boolean };
  readonly held: { current: HeldVoiceStitch | null };
  /** True while the user speaks again on top of a held clip, feeding the same live stream. */
  readonly resumingHeld: { current: boolean };
  /** Shows a thread on the main screen through the window's router. */
  readonly openThreadOnScreen: {
    current: (threadRef: VoiceThreadSession["threadRef"]) => Promise<boolean>;
  };
  /** Navigates back to the previous visited thread or router history entry. */
  readonly goBackOnScreen: {
    current: () => CallHelperGoBackResult;
  };
  /** Present only while the fast conversation setting is on. */
  readonly fastConversation: {
    current: Pick<
      FastConversation,
      "sync" | "converse" | "dispose" | "has" | "takeHandoffContext"
    > | null;
  };
  /** Optional prop callback invoked alongside `drivers.onSpeculativePrep` at ~500 ms silence. */
  readonly onSpeculativePrep: {
    current: ((hint: VoiceEndpointHint, signal: AbortSignal) => void) | undefined;
  };
  /** Tracks live partials, ~500 ms speculative prep, and end-of-turn verdicts for Call Helper. */
  readonly endpoint: {
    readonly current: {
      readonly coordinator: ReturnType<typeof createVoiceEndpointCoordinator>;
      readonly generations: Map<string, number>;
      utterance: VoiceUtteranceRef | null;
      quiet: boolean;
      hasLiveStream: boolean;
      transcriptProgress: VoiceLiveTranscriptProgress;
      lastPartialText: string;
      lastSilenceDecision: AdaptiveSilenceDecision | null;
      lastSpeculativePrep: {
        readonly callId: string;
        readonly generation: number;
        readonly triggeredAtMs: number;
      } | null;
      speechStartedAtMs: number | null;
    };
  };
}

function idleMicPhase(refs: VoiceRuntimeRefs): "processing" | "idle" | "listening" {
  return refs.activeDispatch.current
    ? "processing"
    : useVoiceModeStore.getState().micMuted
      ? "idle"
      : "listening";
}

/**
 * The send side of Voice Mode: a FIFO of finished clips drained one turn at a time, plus the
 * short hold that lets a hands-free pause mid-thought join the next clip instead of becoming
 * its own message.
 */
function createVoiceUtteranceQueue(initial: {
  readonly drivers: VoiceRuntimeDrivers;
  readonly providers: ReturnType<typeof useEnvironmentProviders>;
  readonly targetShell: ReturnType<typeof useThreadShell>;
  readonly speechDest: Partial<ReturnType<typeof useVoiceTranscriptionDestination>>;
}) {
  const refs: VoiceRuntimeRefs = {
    drivers: { current: initial.drivers },
    providers: { current: initial.providers },
    targetShell: { current: initial.targetShell },
    speechDest: { current: initial.speechDest },
    utteranceTargetKey: { current: null },
    activeLiveStream: { current: null },
    streamToken: { current: 0 },
    pendingUtterances: { current: [] },
    activeDispatch: { current: null },
    draining: { current: false },
    held: { current: null },
    resumingHeld: { current: false },
    openThreadOnScreen: { current: async () => false },
    goBackOnScreen: { current: () => ({ ok: false }) },
    fastConversation: { current: null },
    onSpeculativePrep: { current: undefined },
    endpoint: {
      current: {
        coordinator: createVoiceEndpointCoordinator({
          hints: true,
          deferPrepare: true,
          prepare: (hint, signal) => {
            refs.endpoint.current.lastSpeculativePrep = {
              callId: hint.callId,
              generation: hint.generation,
              triggeredAtMs: performance.now(),
            };
            refs.onSpeculativePrep.current?.(hint, signal);
            refs.drivers.current.onSpeculativePrep?.(hint, signal);
          },
          commit: (utterance) => {
            refs.drivers.current.onEndpointCommit?.(utterance);
          },
        }),
        generations: new Map<string, number>(),
        utterance: null,
        quiet: false,
        hasLiveStream: false,
        transcriptProgress: { words: 0, revision: 0 },
        lastPartialText: "",
        lastSilenceDecision: null,
        lastSpeculativePrep: null,
        speechStartedAtMs: null,
      },
    },
  };
  const drain = async () => {
    if (refs.draining.current) return;
    refs.draining.current = true;
    try {
      while (refs.pendingUtterances.current.length > 0) {
        const next = refs.pendingUtterances.current.shift()!;
        const store = useVoiceModeStore.getState();
        const threadKey = next.targetKey;
        const threadRef = voiceDeliveryRef(store, threadKey);
        if (!threadRef) {
          next.liveStream?.cancel();
          continue;
        }

        const abort = new AbortController();
        refs.activeDispatch.current = { threadKey, abort };

        const hasLivePreview = Boolean(
          store.liveTranscript.trim() || store.liveTranscriptTentative.trim(),
        );
        traceCall(next.targetKey, "dispatch", next.utterance);
        store.setMicState({
          micPhase: "processing",
          micError: null,
          ...(!hasLivePreview && !next.liveStream ? { liveTranscript: m(msg("Sending…")) } : {}),
        });
        store.patchSession(threadKey, { phase: "sending", lastError: null });

        try {
          const drivers = refs.drivers.current;
          const debugTurnId = beginAssistantTurn({
            mode: store.settings.captureMode === "push-to-talk" ? "hold-release" : "hands-free",
            callTitle: store.sessions[threadKey]?.title ?? null,
          });
          const silenceDecision = next.silenceDecision ?? null;
          if (silenceDecision || next.speculativePrep) {
            recordTurnLatency({
              turnId: debugTurnId,
              ...(silenceDecision
                ? {
                    wait1SilenceMs: silenceDecision.silenceLimitMs,
                    wait1IsSetting: silenceDecision.tier === "fallback",
                    silenceTier: silenceTierKindOf(silenceDecision.tier),
                  }
                : {}),
              ...(next.speculativePrep ? { speculativePrep: next.speculativePrep } : {}),
            });
          }
          const sttStartMs = performance.now();
          let sttRecorded = false;
          let handledLocally: string | null = null;
          const recordLocalAction = (label: string, words: string) => {
            handledLocally = label;
            if (!sttRecorded) {
              sttRecorded = true;
              recordTurnLatency({
                turnId: debugTurnId,
                words,
                wait2SttMs: Math.max(0, Math.round(performance.now() - sttStartMs)),
                wait4HelperMs: 0,
                route: "local_fast",
              });
            } else {
              recordTurnLatency({
                turnId: debugTurnId,
                wait4HelperMs: 0,
                route: "local_fast",
              });
            }
            recordAssistantActivation({
              turnId: debugTurnId,
              kind: "local_nav",
              status: "done",
              label,
              summary: words,
            });
          };
          const everythingRef = readVoiceEverythingRef();
          const isEverythingCall =
            everythingRef !== null && scopedThreadKey(everythingRef) === threadKey;
          const isCallHelperOrEverything =
            isEverythingCall ||
            (Boolean(
              store.settings.fastConversation && refs.fastConversation.current?.has(threadKey),
            ) &&
              helperOnCall(threadKey));
          const rawTriage = drivers.triageActions ?? createAppTriageVoiceActions(threadRef);
          const instrumentedTriage: TriageVoiceActions = {
            openTasks: () => {
              const ok = rawTriage.openTasks();
              if (ok) recordLocalAction(m(msg("Local triage")), "openTasks");
              return ok;
            },
            startTriage: () => {
              const ok = rawTriage.startTriage();
              if (ok) recordLocalAction(m(msg("Local triage")), "startTriage");
              return ok;
            },
            nextTask: () => {
              const ok = rawTriage.nextTask();
              if (ok) recordLocalAction(m(msg("Local triage")), "nextTask");
              return ok;
            },
            prevTask: () => {
              const ok = rawTriage.prevTask();
              if (ok) recordLocalAction(m(msg("Local triage")), "prevTask");
              return ok;
            },
            skipTask: () => {
              const ok = rawTriage.skipTask();
              if (ok) recordLocalAction(m(msg("Local triage")), "skipTask");
              return ok;
            },
            snoozeTask: (preset) => {
              const ok = rawTriage.snoozeTask(preset);
              if (ok) recordLocalAction(m(msg("Local triage")), `snoozeTask:${preset}`);
              return ok;
            },
            openProof: () => {
              const ok = rawTriage.openProof();
              if (ok) recordLocalAction(m(msg("Local triage")), "openProof");
              return ok;
            },
          };
          const shell = drivers.getShell(threadRef) ?? refs.targetShell.current;
          // A call on a draft sends with the model and mode its first send creates it with.
          const draft = shell ? null : resolveDraftFirstSend(threadRef);
          const providers = drivers.readProviders
            ? drivers.readProviders(threadRef.environmentId)
            : refs.providers.current.get(threadRef.environmentId);
          const dest = refs.speechDest.current;
          const result = await drivers.dispatchUtterance(next.utterance, {
            threadRef,
            modelSelection: shell?.modelSelection ?? draft?.modelSelection,
            runtimeMode: shell?.runtimeMode ?? draft?.runtimeMode,
            threadRunning: threadRuntimeIsActive(shell?.runtime),
            providers,
            inputMode: store.settings.inputMode,
            replyStyle: store.settings.replyStyle,
            conciseVoiceHint: store.settings.conciseVoiceHint,
            ...(dest.cloudProvider ? { cloudSpeechProvider: dest.cloudProvider } : {}),
            ...(dest.cloudModel ? { cloudSpeechModel: dest.cloudModel } : {}),
            ...(next.liveStream ? { liveStream: next.liveStream } : {}),
            moveCall: (words) => {
              const ok = drivers.moveCallBySpeech(threadKey, words);
              if (ok) recordLocalAction(m(msg("Move call")), words);
              return ok;
            },
            ...(isCallHelperOrEverything
              ? { triageActions: instrumentedTriage, triageAllowed: true }
              : { triageAllowed: false }),
            openThread: (words) => {
              const ok = drivers.openThreadBySpeech(
                threadKey,
                words,
                refs.openThreadOnScreen.current,
                refs.goBackOnScreen.current,
              );
              if (ok) recordLocalAction(m(msg("Open thread")), words);
              return ok;
            },
            ...(store.settings.localVoiceControlEnabled && drivers.localVoiceLab.connected()
              ? {
                  localLab: async (words: string) => {
                    const line = await drivers.localVoiceLab.handle(words);
                    if (line === null) return false;
                    if (abort.signal.aborted) {
                      traceCall(threadKey, "cancel", next.utterance, "lab reply after cancel");
                      return false;
                    }
                    sayOnCall(drivers.narrationQueue, threadKey, line);
                    return true;
                  },
                }
              : {}),
            ...(store.settings.fastConversation && refs.fastConversation.current?.has(threadKey)
              ? {
                  converse: (transcript: string) => {
                    if (!sttRecorded) {
                      sttRecorded = true;
                      recordTurnLatency({
                        turnId: debugTurnId,
                        words: transcript,
                        wait2SttMs: Math.max(0, Math.round(performance.now() - sttStartMs)),
                      });
                    }
                    useVoiceModeStore
                      .getState()
                      .patchSession(threadKey, { wordsHandled: { to: "helper" } });
                    return (
                      refs.fastConversation.current?.converse(threadKey, transcript) ??
                      Promise.resolve("handoff" as const)
                    );
                  },
                  handoffContext: (transcript: string) =>
                    voiceCallContextNote(
                      refs.fastConversation.current?.takeHandoffContext(threadKey, transcript) ?? {
                        lines: [],
                        helperSince: null,
                      },
                    ),
                }
              : {}),
            onStatus: (status) => {
              if (abort.signal.aborted) return;
              if (
                status !== "Transcribing…" &&
                !status.startsWith("Uploading audio") &&
                !sttRecorded
              ) {
                sttRecorded = true;
                recordTurnLatency({
                  turnId: debugTurnId,
                  words: status,
                  wait2SttMs: Math.max(0, Math.round(performance.now() - sttStartMs)),
                });
              }
              const current = useVoiceModeStore.getState();
              if (
                status === "Transcribing…" &&
                (current.liveTranscript.trim() || current.liveTranscriptTentative.trim())
              ) {
                return;
              }
              current.setMicState({ liveTranscript: status, liveTranscriptTentative: "" });
            },
            signal: abort.signal,
          });
          if (!sttRecorded && !handledLocally && result?.transcript) {
            recordTurnLatency({
              turnId: debugTurnId,
              words: result.transcript,
              wait2SttMs: Math.max(0, Math.round(performance.now() - sttStartMs)),
            });
          }

          if (abort.signal.aborted) continue;
          if (useVoiceModeStore.getState().settings.localVoiceControlEnabled) {
            drivers.localVoiceLab.probeSoon((name) =>
              sayOnCall(drivers.narrationQueue, null, localVoiceLabConnectedLine(name)),
            );
          }
          traceCall(next.targetKey, result ? "sent" : "cancel", next.utterance);
          const latestStore = useVoiceModeStore.getState();
          const capturingNow =
            refs.utteranceTargetKey.current !== null || refs.held.current !== null;
          const capturingSameThread =
            refs.utteranceTargetKey.current === threadKey ||
            refs.held.current?.targetKey === threadKey;
          const postMicPhase = latestStore.micMuted ? "idle" : "listening";
          if (result) {
            latestStore.patchSession(threadKey, {
              ...(capturingSameThread ? {} : { phase: "thinking" }),
              inputRouteLabel: result.routeLabel,
              ...(result.handled
                ? {
                    wordsHandled:
                      result.handled.to === "thread"
                        ? { ...result.handled, atMs: Date.now() }
                        : result.handled,
                  }
                : {}),
              lastError: null,
            });
            if (!capturingNow) {
              latestStore.setMicState({
                micPhase: postMicPhase,
                liveTranscript: result.transcript ?? "",
                liveTranscriptTentative: "",
                micError: null,
              });
            }
          } else {
            if (!capturingSameThread) {
              latestStore.patchSession(threadKey, {
                phase: latestStore.micTargetKey === threadKey ? "listening" : "watching",
              });
            }
            if (!capturingNow) {
              latestStore.setMicState({
                micPhase: postMicPhase,
                liveTranscript: "",
                liveTranscriptTentative: "",
              });
            }
          }
        } catch (error) {
          if (abort.signal.aborted) continue;
          traceCall(next.targetKey, "failed", next.utterance);
          const message =
            error instanceof Error ? error.message : m(msg("Could not send voice message."));
          const latestStore = useVoiceModeStore.getState();
          const capturingNow =
            refs.utteranceTargetKey.current !== null || refs.held.current !== null;
          latestStore.patchSession(threadKey, {
            ...(refs.utteranceTargetKey.current === threadKey ? {} : { phase: "error" }),
            lastError: message,
          });
          latestStore.setMicState({
            micError: message,
            ...(capturingNow
              ? {}
              : {
                  micPhase: latestStore.micMuted ? "idle" : "listening",
                  liveTranscript: "",
                  liveTranscriptTentative: "",
                }),
          });
        } finally {
          if (refs.activeDispatch.current?.abort === abort) {
            refs.activeDispatch.current = null;
          }
        }
      }
    } finally {
      refs.draining.current = false;
    }
  };

  /** Queues a finished clip. A clip for the same thread still waiting its turn absorbs it. */
  const enqueue = (entry: PendingVoiceUtterance) => {
    traceCall(entry.targetKey, "queued", entry.utterance);
    const queue = refs.pendingUtterances.current;
    const tail = queue.at(-1);
    if (
      tail &&
      tail.targetKey === entry.targetKey &&
      useVoiceModeStore.getState().settings.stitchPauses &&
      canStitchUtterances(tail.utterance, entry.utterance)
    ) {
      // Each live stream heard only its own half, so the joined clip is transcribed whole.
      traceCall(entry.targetKey, "joined", entry.utterance);
      tail.liveStream?.cancel();
      entry.liveStream?.cancel();
      queue[queue.length - 1] = {
        utterance: stitchVoiceUtterances(tail.utterance, entry.utterance),
        targetKey: entry.targetKey,
        liveStream: null,
      };
    } else {
      queue.push(entry);
    }
    void drain();
  };

  const clearHoldTimer = (held: HeldVoiceStitch) => {
    if (held.timer === null) return;
    clearTimeout(held.timer);
    held.timer = null;
  };

  const armHoldTimer = (held: HeldVoiceStitch) => {
    clearHoldTimer(held);
    held.timer = setTimeout(() => {
      held.timer = null;
      if (refs.held.current === held && !refs.resumingHeld.current) flushHeld();
    }, refs.drivers.current.stitchGraceMs ?? STITCH_GRACE_MS);
  };

  const hold = (entry: PendingVoiceUtterance) => {
    traceCall(entry.targetKey, "held", entry.utterance);
    const held: HeldVoiceStitch = { ...entry, timer: null };
    refs.held.current = held;
    armHoldTimer(held);
    const store = useVoiceModeStore.getState();
    store.setStitchPending(true);
    store.setMicState({ micPhase: idleMicPhase(refs) });
  };

  /** Sends the held clip now. A clip for a thread the user left is dropped instead. */
  const flushHeld = () => {
    const held = refs.held.current;
    if (!held) return;
    refs.held.current = null;
    clearHoldTimer(held);
    useVoiceModeStore.getState().setStitchPending(false);
    let liveStream = held.liveStream;
    if (refs.resumingHeld.current) {
      // The user is mid-sentence on the same live stream: the held clip goes on its own by batch
      // transcription, and the words still coming become a clip of their own.
      refs.resumingHeld.current = false;
      if (refs.activeLiveStream.current === liveStream) refs.activeLiveStream.current = null;
      refs.streamToken.current += 1;
      liveStream?.cancel();
      liveStream = null;
    }
    if (!voiceDeliveryRef(useVoiceModeStore.getState(), held.targetKey)) {
      liveStream?.cancel();
      return;
    }
    enqueue({ utterance: held.utterance, targetKey: held.targetKey, liveStream });
  };

  /** Forgets the held clip without sending it (its thread was left, or the runtime unmounts). */
  const dropHeld = () => {
    const held = refs.held.current;
    if (!held) return;
    refs.held.current = null;
    clearHoldTimer(held);
    if (refs.resumingHeld.current) {
      refs.resumingHeld.current = false;
      if (refs.activeLiveStream.current === held.liveStream) refs.activeLiveStream.current = null;
    }
    held.liveStream?.cancel();
    useVoiceModeStore.getState().setStitchPending(false);
  };

  /**
   * Speech started again on the held clip's thread: stop the countdown and keep feeding the same
   * live stream, after a short breath so the speech model hears a natural pause.
   */
  const resumeHeld = (
    targetKey: string,
    initialChunks: ReadonlyArray<Float32Array> | undefined,
  ): boolean => {
    const held = refs.held.current;
    if (!held || held.targetKey !== targetKey) return false;
    clearHoldTimer(held);
    refs.resumingHeld.current = true;
    if (held.liveStream) {
      held.liveStream.feed(silentVoiceSpacer());
      for (const chunk of initialChunks ?? []) held.liveStream.feed(chunk);
    }
    refs.activeLiveStream.current = held.liveStream;
    return true;
  };

  /** A noise blip on top of a held clip: the held clip stays, and its countdown starts again. */
  const abandonResume = (): boolean => {
    if (!refs.resumingHeld.current) return false;
    refs.resumingHeld.current = false;
    refs.activeLiveStream.current = null;
    const held = refs.held.current;
    if (held) armHoldTimer(held);
    return true;
  };

  /**
   * The continuation ended: join it to the held clip and honor the endpoint verdict.
   * - `commit`: dispatch the stitched clip immediately (skip another stitch hold).
   * - `hold` / `discard`: keep the mic open quietly without dispatching.
   * - `stitch`: hold once more for any further continuation.
   */
  const completeResume = (
    utterance: CapturedVoiceUtterance,
    targetKey: string,
    verdict: VoiceEndpointVerdict = "stitch",
  ): boolean => {
    const wasResuming = refs.resumingHeld.current;
    refs.resumingHeld.current = false;
    const held = refs.held.current;
    if (!wasResuming || !held || held.targetKey !== targetKey) return false;
    refs.held.current = null;
    clearHoldTimer(held);
    if (verdict === "hold" || verdict === "discard") {
      held.liveStream?.cancel();
      const store = useVoiceModeStore.getState();
      store.setStitchPending(false);
      if (store.sessions[targetKey]?.phase === "capturing") {
        store.patchSession(targetKey, {
          phase: store.micTargetKey === targetKey ? "listening" : "watching",
        });
      }
      store.setMicState({
        micPhase: idleMicPhase(refs),
        liveTranscript: "",
        liveTranscriptTentative: "",
      });
      return true;
    }
    if (canStitchUtterances(held.utterance, utterance)) {
      traceCall(targetKey, "joined");
      const joined = {
        utterance: stitchVoiceUtterances(held.utterance, utterance),
        targetKey,
        liveStream: held.liveStream,
      };
      if (verdict === "commit") {
        useVoiceModeStore.getState().setStitchPending(false);
        enqueue(joined);
      } else {
        hold(joined);
      }
      return true;
    }
    // Past 90 s: the held clip goes now, and the new words start a fresh hold (or commit).
    held.liveStream?.cancel();
    useVoiceModeStore.getState().setStitchPending(false);
    enqueue({ utterance: held.utterance, targetKey, liveStream: null });
    if (verdict === "commit") {
      enqueue({ utterance, targetKey, liveStream: null });
    } else {
      hold({ utterance, targetKey, liveStream: null });
    }
    return true;
  };

  /** Keeps the mic open quietly without dispatching when the user asked for a pause ("hold"). */
  const keepQuiet = (targetKey: string, liveStream: LiveSpeechStreamHandle | null) => {
    liveStream?.cancel();
    const store = useVoiceModeStore.getState();
    store.setStitchPending(false);
    if (store.sessions[targetKey]?.phase === "capturing") {
      store.patchSession(targetKey, {
        phase: store.micTargetKey === targetKey ? "listening" : "watching",
      });
    }
    store.setMicState({
      micPhase: idleMicPhase(refs),
      liveTranscript: "",
      liveTranscriptTentative: "",
    });
  };

  return {
    /** Mutable state shared with the mic callbacks, which only touch it from effects and events. */
    refs,
    enqueue,
    hold,
    flushHeld,
    dropHeld,
    resumeHeld,
    abandonResume,
    completeResume,
    keepQuiet,
  };
}

/**
 * Mounted once at the root `_chat` layout so Voice Mode stays continuously live across
 * thread switches, multi-thread calls, and background completions.
 */
export function VoiceModeRuntime(
  props: {
    readonly paused?: boolean;
    readonly drivers?: Partial<VoiceRuntimeDrivers>;
    readonly onSpeculativePrep?: (hint: VoiceEndpointHint, signal: AbortSignal) => void;
    readonly onMicPausedReasonChange?: (reason: VoiceMicPausedReason | null) => void;
  } = {},
) {
  const drivers: VoiceRuntimeDrivers = props.drivers
    ? { ...DEFAULT_RUNTIME_DRIVERS, ...props.drivers }
    : DEFAULT_RUNTIME_DRIVERS;

  const sessionOrder = useVoiceModeStore((s) => s.sessionOrder);
  const sessions = useVoiceModeStore((s) => s.sessions);
  const transferredFrom = useVoiceModeStore((s) => s.transferredFrom);
  const micTargetKey = useVoiceModeStore((s) => s.micTargetKey);
  const micMuted = useVoiceModeStore((s) => s.micMuted);
  const speakerMuted = useVoiceModeStore((s) => s.speakerMuted);
  const pttActive = useVoiceModeStore((s) => s.pttActive);
  const captureMode = useVoiceModeStore((s) => s.settings.captureMode);
  const stitchFlushRequest = useVoiceModeStore((s) => s.stitchFlushRequest);
  const fastConversationOn = useVoiceModeStore((s) => s.settings.fastConversation);
  const callHelper = useVoiceModeStore((s) => s.settings.callHelper);
  const screenSightOn = useVoiceModeStore((s) => s.settings.screenSight);
  const localVoiceControlOn = useVoiceModeStore((s) => s.settings.localVoiceControlEnabled);
  const serverConfigs = useServerConfigs();

  const providersByEnv = useEnvironmentProviders();
  const liveSpeechDestination = useVoiceTranscriptionDestination();
  const micTargetSession = micTargetKey ? sessions[micTargetKey] : undefined;
  const liveTargetShell = useThreadShell(micTargetSession?.threadRef ?? null);
  const targetShell =
    micTargetSession && drivers.readShell
      ? drivers.readShell(micTargetSession.threadRef)
      : liveTargetShell;
  const speechDestination = drivers.readTranscriptionDestination
    ? drivers.readTranscriptionDestination()
    : liveSpeechDestination;

  const [queue] = useState(() =>
    createVoiceUtteranceQueue({
      drivers: DEFAULT_RUNTIME_DRIVERS,
      providers: providersByEnv,
      targetShell,
      speechDest: speechDestination,
    }),
  );
  const {
    drivers: driversRef,
    providers: providersRef,
    targetShell: targetShellRef,
    speechDest: speechDestRef,
    utteranceTargetKey: utteranceTargetKeyRef,
    activeLiveStream: activeLiveStreamRef,
    streamToken: streamTokenRef,
    pendingUtterances: pendingUtterancesRef,
    activeDispatch: activeDispatchRef,
    held: heldStitchRef,
    resumingHeld: resumingHeldRef,
    openThreadOnScreen: openThreadOnScreenRef,
    goBackOnScreen: goBackOnScreenRef,
    fastConversation: fastConversationRef,
    onSpeculativePrep: onSpeculativePrepRef,
    endpoint: endpointRef,
  } = queue.refs;
  const navigate = useNavigate();
  const router = useRouter();

  const onMicPausedReasonChangeRef = useRef(props.onMicPausedReasonChange);
  const micPausedReasonRef = useRef<VoiceMicPausedReason | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps imperative mic callback refs synchronized with live atoms
  useEffect(() => {
    onSpeculativePrepRef.current = props.onSpeculativePrep;
    onMicPausedReasonChangeRef.current = props.onMicPausedReasonChange;
    driversRef.current = drivers;
    providersRef.current = providersByEnv;
    targetShellRef.current = targetShell;
    speechDestRef.current = speechDestination;
    openThreadOnScreenRef.current = (threadRef) =>
      navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(
          resolveThreadOpenRoute(threadRef, readThreadShell(threadRef), false),
        ),
      }).then(
        () => true,
        () => false,
      );
    goBackOnScreenRef.current = () => {
      const currentRef = resolveThreadRouteRef(
        router.matchRoutes(router.latestLocation).at(-1)?.params ??
          router.state.matches.at(-1)?.params ??
          {},
      );
      return performVoiceGoBack({
        visits: readThreadVisits(),
        shells: readVisibleThreadShells(),
        currentThreadKey: currentRef ? scopedThreadKey(currentRef) : null,
        resolveOpenRef: (ref) => resolveThreadOpenRoute(ref, readThreadShell(ref), false),
        openThread: (ref) => void openThreadOnScreenRef.current(ref),
        canHistoryBack: () =>
          (router.history.location.state.__TSR_index ??
            router.state.location.state.__TSR_index ??
            0) > 0,
        historyBack: () => router.history.back(),
      });
    };
  }, [
    drivers,
    driversRef,
    goBackOnScreenRef,
    navigate,
    onSpeculativePrepRef,
    openThreadOnScreenRef,
    props.onMicPausedReasonChange,
    props.onSpeculativePrep,
    providersByEnv,
    providersRef,
    router,
    speechDestination,
    speechDestRef,
    targetShell,
    targetShellRef,
  ]);

  const screenSightArmedRef = useRef(false);
  const lastScreenSightSessionSigRef = useRef<string | null>(null);
  const screenSightUtteranceRef = useRef<{
    callId: string;
    generation: number;
    revision: number;
    startedAtMs: number;
  } | null>(null);
  const micRef = useRef<
    | (Pick<VoiceMicCapture, "start" | "stop" | "flushPushToTalk"> &
        Partial<Pick<VoiceMicCapture, "setPaused">>)
    | null
  >(null);
  const lastStreamClosedRef = useRef<Promise<void>>(Promise.resolve());
  const activeCount = sessionOrder.length;
  const shouldCaptureMic =
    activeCount > 0 && !micMuted && micTargetKey !== null && props.paused !== true;

  // Cancel queued or in-flight dispatches ONLY for threads the user explicitly left. A thread a
  // call moved away from still gets what was spoken to it, until the moved call ends.
  // Muting the mic stops capture only and never aborts a finished utterance.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts pending voice uploads only when the user leaves that thread's call
  useEffect(() => {
    const deliverable = (key: string) =>
      voiceDeliveryRef({ sessions, transferredFrom }, key) !== null;
    const held = heldStitchRef.current;
    if (held && !deliverable(held.targetKey)) {
      queue.dropHeld();
    }
    const kept: typeof pendingUtterancesRef.current = [];
    for (const entry of pendingUtterancesRef.current) {
      if (deliverable(entry.targetKey)) {
        kept.push(entry);
      } else {
        entry.liveStream?.cancel();
      }
    }
    pendingUtterancesRef.current = kept;
    if (utteranceTargetKeyRef.current && !deliverable(utteranceTargetKeyRef.current)) {
      streamTokenRef.current += 1;
      activeLiveStreamRef.current?.cancel();
      activeLiveStreamRef.current = null;
      // Keep utteranceTargetKeyRef pointing at the left thread until onUtterance/onSpeechCancel
      // consumes it, so the in-progress speech is dropped instead of redirected to another thread.
      useVoiceModeStore.getState().setMicState({
        liveTranscript: "",
        liveTranscriptTentative: "",
      });
    }
    const active = activeDispatchRef.current;
    if (active && !deliverable(active.threadKey)) {
      active.abort.abort();
      activeDispatchRef.current = null;
    }
  }, [
    activeDispatchRef,
    activeLiveStreamRef,
    heldStitchRef,
    pendingUtterancesRef,
    queue,
    sessions,
    streamTokenRef,
    transferredFrom,
    utteranceTargetKeyRef,
  ]);

  // A clip held for stitching belongs to the thread it was spoken to: moving the mic sends it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes the imperative stitch hold when the mic target moves to another thread
  useEffect(() => {
    const held = heldStitchRef.current;
    if (held && held.targetKey !== micTargetKey) queue.flushHeld();
  }, [heldStitchRef, micTargetKey, queue]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends a held clip when the user asks to send it now
  useEffect(() => {
    if (stitchFlushRequest > 0) queue.flushHeld();
  }, [queue, stitchFlushRequest]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens and closes each call's conversation memory to match the live voice sessions
  useEffect(() => {
    const calls = fastConversationOn
      ? fastConversationCalls({ sessionOrder, sessions, configs: serverConfigs, callHelper })
      : [];
    if (calls.length === 0) {
      fastConversationRef.current?.dispose();
      fastConversationRef.current = null;
      return;
    }
    // React Compiler skips a component that uses `??=`.
    if (!fastConversationRef.current) {
      fastConversationRef.current = driversRef.current.createFastConversation(
        driversRef.current.narrationQueue,
        (ref) => void openThreadOnScreenRef.current(ref),
        () => goBackOnScreenRef.current(),
      );
    }
    fastConversationRef.current.sync({ calls, micCallId: micTargetKey });
  }, [
    callHelper,
    driversRef,
    fastConversationOn,
    fastConversationRef,
    goBackOnScreenRef,
    micTargetKey,
    openThreadOnScreenRef,
    serverConfigs,
    sessionOrder,
    sessions,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a moved mic invalidates any end-of-speech decision begun before the move
  useEffect(
    () =>
      useVoiceModeStore.subscribe((state, previous) => {
        if (state.micTargetKey !== previous.micTargetKey) {
          endpointRef.current.coordinator.focusChanged();
        }
      }),
    [endpointRef],
  );

  // Couple Screen Sight v2 lifecycle to active voice calls (0→1 arm, call change, 1→0 wipe).
  const activeScreenSightCallId = micTargetKey ?? sessionOrder[0] ?? null;
  const activeScreenSightTitle = activeScreenSightCallId
    ? (sessions[activeScreenSightCallId]?.title ?? null)
    : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs imperative loopback Screen Sight v2 session with active voice calls
  useEffect(() => {
    if (activeCount > 0 && screenSightOn) {
      const sig = `${activeScreenSightCallId ?? ""}|${activeScreenSightTitle ?? ""}|${activeCount}`;
      if (!screenSightArmedRef.current || lastScreenSightSessionSigRef.current !== sig) {
        screenSightArmedRef.current = true;
        lastScreenSightSessionSigRef.current = sig;
        void driversRef.current.screenSight.syncSession({
          active: true,
          callId: activeScreenSightCallId,
          threadTitle: activeScreenSightTitle,
          activeCallCount: activeCount,
        });
      }
      return;
    }
    if (screenSightArmedRef.current) {
      screenSightArmedRef.current = false;
      lastScreenSightSessionSigRef.current = null;
      void driversRef.current.screenSight.syncSession({
        active: false,
        callId: null,
        threadTitle: null,
        activeCallCount: 0,
      });
    }
  }, [activeCount, activeScreenSightCallId, activeScreenSightTitle, driversRef, screenSightOn]);

  const callActive = activeCount > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the opt-in loopback lab bridge once when a call starts or the setting turns on
  useEffect(() => {
    const lab = driversRef.current.localVoiceLab;
    if (!callActive || !localVoiceControlOn) {
      lab.reset();
      return;
    }
    void lab.probe().then((name) => {
      if (name) {
        sayOnCall(driversRef.current.narrationQueue, null, localVoiceLabConnectedLine(name));
      }
    });
  }, [callActive, driversRef, localVoiceControlOn]);

  // Abort everything on full runtime unmount.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up pending voice dispatches on unmount
  useEffect(
    () => () => {
      queue.dropHeld();
      streamTokenRef.current += 1;
      activeLiveStreamRef.current?.cancel();
      activeLiveStreamRef.current = null;
      for (const entry of pendingUtterancesRef.current) {
        entry.liveStream?.cancel();
      }
      pendingUtterancesRef.current = [];
      activeDispatchRef.current?.abort.abort();
      activeDispatchRef.current = null;
      fastConversationRef.current?.dispose();
      fastConversationRef.current = null;
      driversRef.current.screenSight.clearPendingPartial();
      if (screenSightArmedRef.current) {
        screenSightArmedRef.current = false;
        lastScreenSightSessionSigRef.current = null;
        void driversRef.current.screenSight.syncSession({
          active: false,
          callId: null,
          threadTitle: null,
          activeCallCount: 0,
        });
      }
    },
    [
      activeDispatchRef,
      activeLiveStreamRef,
      driversRef,
      fastConversationRef,
      pendingUtterancesRef,
      queue,
      streamTokenRef,
    ],
  );

  // Immediately stop narration when global speaker mute is turned on or all calls end.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops audio output immediately on global speaker mute or call end
  useEffect(() => {
    if (speakerMuted || activeCount === 0) {
      driversRef.current.narrationQueue.stopAll();
    }
  }, [activeCount, driversRef, speakerMuted]);

  // Flush push-to-talk immediately on release.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes buffered PTT audio when user releases push-to-talk
  useEffect(() => {
    if (captureMode === "push-to-talk" && !pttActive) {
      micRef.current?.flushPushToTalk();
    }
  }, [captureMode, pttActive]);

  // Wispr Flow & card-note typing coexistence: auto-pause Call Helper mic while focused inside
  // `[data-card-note-input]`, actively typing/dictating in a `<textarea>` / `[contenteditable]`,
  // or holding `Ctrl+Win`, so Wispr Flow and Call Helper never double-capture the same sentence.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window focus/typing/shortcut events while voice calls are active
  useEffect(() => {
    const emitPausedReason = (next: VoiceMicPausedReason | null) => {
      if (micPausedReasonRef.current === next) return;
      micPausedReasonRef.current = next;
      micRef.current?.setPaused?.(next);
      (
        useVoiceModeStore.getState() as {
          setMicPausedReason?: (reason: VoiceMicPausedReason | null) => void;
        }
      ).setMicPausedReason?.(next);
      onMicPausedReasonChangeRef.current?.(next);
      driversRef.current.onMicPausedReasonChange?.(next);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(VOICE_MIC_PAUSED_EVENT, { detail: next }));
      }
      if (next !== null && endpointRef.current.utterance) {
        endpointRef.current.coordinator.invalidate(endpointRef.current.utterance.callId, "cancel");
        endpointRef.current.quiet = false;
      }
    };

    if (activeCount === 0) {
      emitPausedReason(null);
      return;
    }

    let cardNoteFocused =
      typeof document !== "undefined" && isCardNoteInputElement(document.activeElement);
    let typingActive = false;
    let wisprHeld = false;
    let typingTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTypingTimer = () => {
      if (typingTimer !== null) {
        clearTimeout(typingTimer);
        typingTimer = null;
      }
    };

    const sync = () => {
      const settings = useVoiceModeStore.getState().settings as {
        readonly autoPauseForTyping?: boolean;
      };
      const enabled = settings.autoPauseForTyping !== false;
      emitPausedReason(enabled && (cardNoteFocused || typingActive || wisprHeld) ? "typing" : null);
    };

    const markTypingActivity = () => {
      typingActive = true;
      clearTypingTimer();
      typingTimer = setTimeout(() => {
        typingTimer = null;
        typingActive = false;
        sync();
      }, TYPING_PAUSE_IDLE_MS);
      sync();
    };

    const onFocusIn = (event: FocusEvent) => {
      cardNoteFocused = isCardNoteInputElement(event.target);
      if (!isEditableTypingElement(event.target)) {
        clearTypingTimer();
        typingActive = false;
      }
      sync();
    };

    const onFocusOut = (event: FocusEvent) => {
      cardNoteFocused = isCardNoteInputElement(event.relatedTarget);
      if (!isEditableTypingElement(event.relatedTarget)) {
        clearTypingTimer();
        typingActive = false;
      }
      sync();
    };

    const onInput = (event: Event) => {
      if (!isEditableTypingElement(event.target)) return;
      markTypingActivity();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isWisprShortcutEvent(event)) {
        wisprHeld = true;
        sync();
        return;
      }
      if (isEditableTypingElement(event.target) && isTypingKeyDown(event)) {
        markTypingActivity();
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (!wisprHeld) return;
      if (
        event.key === "Meta" ||
        event.key === "OS" ||
        event.key === "Control" ||
        !(event.ctrlKey && event.metaKey)
      ) {
        wisprHeld = false;
        sync();
      }
    };

    sync();
    const unsubscribeStore = useVoiceModeStore.subscribe(() => sync());
    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("focusout", onFocusOut, true);
    window.addEventListener("input", onInput, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      clearTypingTimer();
      unsubscribeStore();
      window.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("focusout", onFocusOut, true);
      window.removeEventListener("input", onInput, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      emitPausedReason(null);
    };
  }, [activeCount, driversRef, endpointRef]);

  // Own the single continuous microphone stream while >=1 voice thread is active and unmuted.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages Web Audio microphone capture lifecycle for active voice sessions
  useEffect(() => {
    if (!shouldCaptureMic) {
      micRef.current?.stop();
      micRef.current = null;
      if (screenSightUtteranceRef.current) {
        const ref = screenSightUtteranceRef.current;
        screenSightUtteranceRef.current = null;
        driversRef.current.screenSight.cancelPartial({
          callId: ref.callId,
          generation: ref.generation,
          revision: ref.revision + 1,
          muted: useVoiceModeStore.getState().micMuted,
        });
      }
      utteranceTargetKeyRef.current = null;
      // Muting never drops finished speech: a clip held for stitching is sent now.
      queue.flushHeld();
      useVoiceModeStore.getState().setMicState({
        micPhase: activeDispatchRef.current ? "processing" : "idle",
        micLevel: 0,
      });
      return;
    }

    const micTone = createVoiceToneTracker((tone) =>
      useVoiceModeStore.getState().setMicState({ micTone: tone }),
    );
    // A stopped capture never starts or sends speech: once the mic stops (mute, or the call that
    // heard you hangs up), late words cannot reach whichever call holds the mic next.
    let live = true;
    const capture = driversRef.current.createMicCapture({
      utteranceTarget: () => utteranceTargetKeyRef.current,
      getCaptureMode: () => useVoiceModeStore.getState().settings.captureMode,
      isPttPressed: () => useVoiceModeStore.getState().pttActive,
      getSensitivity: () => useVoiceModeStore.getState().settings.vadSensitivity,
      getSilenceMs: () => useVoiceModeStore.getState().settings.silenceMs,
      getSilenceLimitMs: () => {
        const state = useVoiceModeStore.getState();
        const settings = state.settings as typeof state.settings & {
          readonly adaptiveEndpointing?: boolean;
        };
        const decision = decideAdaptiveSilence({
          text: state.liveTranscript + state.liveTranscriptTentative,
          stable: state.liveTranscriptTentative.trim() === "",
          holdToContinue: driversRef.current.isHoldToContinueActive?.() === true,
          fallbackMs: settings.silenceMs,
          enabled: settings.adaptiveEndpointing !== false,
        });
        endpointRef.current.lastSilenceDecision = decision;
        return decision.silenceLimitMs;
      },
      getLiveTranscriptProgress: () =>
        endpointRef.current.hasLiveStream ? endpointRef.current.transcriptProgress : null,
      onQuietChange: (quiet) => {
        if (!live) return;
        endpointRef.current.quiet = quiet;
        const ref = endpointRef.current.utterance;
        if (!ref) return;
        if (quiet) {
          endpointRef.current.coordinator.prepareIfReady(ref.callId);
        } else {
          endpointRef.current.coordinator.invalidate(ref.callId, "resumed-speech");
        }
      },
      isAgentSpeaking: () => driversRef.current.narrationQueue.isSpeaking(),
      isBargeInEnabled: () => useVoiceModeStore.getState().settings.bargeInEnabled,
      onLevel: (level) => {
        useVoiceModeStore.getState().setMicState({ micLevel: level });
      },
      onTone: (reading) => micTone.push(reading),
      onSpeechStart: (bargeIn, initialChunks) => {
        if (!live || micPausedReasonRef.current !== null) return;
        const store = useVoiceModeStore.getState();
        const targetKey = store.micTargetKey;
        if (targetKey) traceCall(targetKey, "speech", undefined, bargeIn ? "barge-in" : undefined);
        utteranceTargetKeyRef.current = targetKey;
        endpointRef.current.quiet = false;
        endpointRef.current.lastSilenceDecision = null;
        endpointRef.current.lastSpeculativePrep = null;
        endpointRef.current.speechStartedAtMs = performance.now();
        if (targetKey) {
          const generation = (endpointRef.current.generations.get(targetKey) ?? 0) + 1;
          endpointRef.current.generations.set(targetKey, generation);
          const startedRef = { callId: targetKey, generation, revision: 0 };
          endpointRef.current.utterance = startedRef;
          endpointRef.current.coordinator.speechStart(startedRef);
          screenSightUtteranceRef.current = {
            callId: targetKey,
            generation,
            revision: 0,
            startedAtMs: Date.now(),
          };
          driversRef.current.screenSight.noteUtterance(startedRef);
        }
        // Never speak over the user: whatever plays stops, even if the mic did not flag it as
        // barge-in (the line began while the user was already talking).
        if (bargeIn || driversRef.current.narrationQueue.isSpeaking()) {
          driversRef.current.narrationQueue.stopAll();
        }
        // Talking again after a pause continues the held clip: same live stream, same words.
        if (targetKey && queue.resumeHeld(targetKey, initialChunks)) {
          const existingText = store.liveTranscript + store.liveTranscriptTentative;
          endpointRef.current.hasLiveStream = activeLiveStreamRef.current !== null;
          endpointRef.current.lastPartialText = existingText.trim();
          endpointRef.current.transcriptProgress = {
            words: countTranscriptWords(existingText),
            revision: endpointRef.current.transcriptProgress.revision + 1,
          };
          store.setMicState({ micPhase: "speech-detected", micError: null });
          store.patchSession(targetKey, { phase: "capturing" });
          return;
        }
        // A clip still held for another thread goes to that thread now.
        queue.flushHeld();
        // Defensively cancel any un-flushed previous stream before opening the next one.
        activeLiveStreamRef.current?.cancel();
        activeLiveStreamRef.current = null;
        endpointRef.current.hasLiveStream = false;
        endpointRef.current.lastPartialText = "";
        endpointRef.current.transcriptProgress = { words: 0, revision: 0 };

        const streamToken = ++streamTokenRef.current;
        const targetSession = targetKey ? store.sessions[targetKey] : undefined;
        if (targetSession) {
          const hasCloudOverride = Boolean(speechDestRef.current.cloudProvider);
          const prepared = driversRef.current.readConnection(targetSession.threadRef.environmentId);

          // Direct-audio threads stream too: the words caption the orb and become the clip's
          // transcript in the timeline, while the clip itself is sent without waiting for them.
          const local =
            !hasCloudOverride &&
            prepared?.target?._tag === "PrimaryConnectionTarget" &&
            prepared.environmentId === targetSession.threadRef.environmentId &&
            loopbackOrigin(prepared.httpBaseUrl);
          if (!local) traceCall(targetSession.threadKey, "transcript-gap");
          if (!hasCloudOverride && prepared) {
            const observe = local
              ? observeTranscript(targetSession.threadKey, initialChunks ?? [])
              : undefined;
            const liveStream = driversRef.current.createLiveSpeechStream({
              ...(observe ? { onFinal: (text: string) => observe("final", text) } : {}),
              prepared,
              waitForPrevious: lastStreamClosedRef.current,
              onPartial: (partial) => {
                if (streamTokenRef.current !== streamToken) return;
                const fullText = partial.committed + partial.tentative;
                const trimmedFull = fullText.trim();
                const words = countTranscriptWords(trimmedFull);
                if (
                  words !== endpointRef.current.transcriptProgress.words ||
                  trimmedFull !== endpointRef.current.lastPartialText
                ) {
                  endpointRef.current.lastPartialText = trimmedFull;
                  endpointRef.current.transcriptProgress = {
                    words,
                    revision: endpointRef.current.transcriptProgress.revision + 1,
                  };
                }
                if (endpointRef.current.utterance) {
                  const nextRef = {
                    ...endpointRef.current.utterance,
                    revision: endpointRef.current.utterance.revision + 1,
                  };
                  endpointRef.current.utterance = nextRef;
                  const currentStore = useVoiceModeStore.getState();
                  endpointRef.current.coordinator.partial(nextRef, {
                    text: fullText,
                    stable: partial.tentative.trim() === "",
                    muted: currentStore.micMuted,
                    cancelled: false,
                    protectedTurn: false,
                  });
                  if (endpointRef.current.quiet) {
                    endpointRef.current.coordinator.prepareIfReady(nextRef.callId);
                  }
                }
                if (screenSightUtteranceRef.current) {
                  const nextRev = screenSightUtteranceRef.current.revision + 1;
                  screenSightUtteranceRef.current = {
                    ...screenSightUtteranceRef.current,
                    revision: nextRev,
                  };
                  driversRef.current.screenSight.tapPartial({
                    callId: screenSightUtteranceRef.current.callId,
                    generation: screenSightUtteranceRef.current.generation,
                    revision: nextRev,
                    committed: partial.committed,
                    tentative: partial.tentative,
                    speechMs: Math.max(0, Date.now() - screenSightUtteranceRef.current.startedAtMs),
                  });
                }
                observe?.("partial", fullText);
                useVoiceModeStore.getState().setMicState({
                  liveTranscript: partial.committed,
                  liveTranscriptTentative: partial.tentative,
                });
              },
            });
            for (const chunk of initialChunks ?? []) {
              liveStream.feed(chunk);
            }
            activeLiveStreamRef.current = liveStream;
            endpointRef.current.hasLiveStream = true;
            lastStreamClosedRef.current = liveStream.closed;
          }
        }

        store.setMicState({
          micPhase: "speech-detected",
          micError: null,
          liveTranscript: "",
          liveTranscriptTentative: "",
        });
        if (targetKey) {
          store.patchSession(targetKey, { phase: "capturing" });
        }
      },
      onSpeechChunk: (chunk) => {
        if (micPausedReasonRef.current !== null) return;
        activeLiveStreamRef.current?.feed(chunk);
      },
      onSpeechCancel: () => {
        const cancelled = utteranceTargetKeyRef.current;
        if (cancelled) traceCall(cancelled, "speech-cancel");
        if (endpointRef.current.utterance) {
          endpointRef.current.coordinator.invalidate(
            endpointRef.current.utterance.callId,
            "cancel",
          );
          endpointRef.current.utterance = null;
        }
        endpointRef.current.quiet = false;
        // A blip on top of a held clip never loses the words already held.
        if (queue.abandonResume()) {
          utteranceTargetKeyRef.current = null;
          const store = useVoiceModeStore.getState();
          store.setMicState({
            micPhase: activeDispatchRef.current
              ? "processing"
              : store.micMuted
                ? "idle"
                : "listening",
          });
          return;
        }
        streamTokenRef.current += 1;
        activeLiveStreamRef.current?.cancel();
        activeLiveStreamRef.current = null;
        endpointRef.current.hasLiveStream = false;
        if (screenSightUtteranceRef.current) {
          const ref = screenSightUtteranceRef.current;
          screenSightUtteranceRef.current = null;
          driversRef.current.screenSight.cancelPartial({
            callId: ref.callId,
            generation: ref.generation,
            revision: ref.revision + 1,
            muted: false,
          });
        }
        const cancelledTarget = utteranceTargetKeyRef.current;
        utteranceTargetKeyRef.current = null;
        const store = useVoiceModeStore.getState();
        if (cancelledTarget && store.sessions[cancelledTarget]?.phase === "capturing") {
          store.patchSession(cancelledTarget, {
            phase: store.micTargetKey === cancelledTarget ? "listening" : "watching",
          });
        }
        store.setMicState({
          micPhase: activeDispatchRef.current
            ? "processing"
            : store.micMuted
              ? "idle"
              : "listening",
          liveTranscript: "",
          liveTranscriptTentative: "",
        });
      },
      onUtterance: (utterance) => {
        if (!live || micPausedReasonRef.current !== null) return;
        const store = useVoiceModeStore.getState();
        const targetKey = utteranceTargetKeyRef.current ?? store.micTargetKey;
        if (targetKey) traceCall(targetKey, "speech-end", utterance);
        screenSightUtteranceRef.current = null;
        driversRef.current.screenSight.clearPendingPartial();
        utteranceTargetKeyRef.current = null;
        endpointRef.current.quiet = false;
        endpointRef.current.hasLiveStream = false;
        const ref = endpointRef.current.utterance;
        endpointRef.current.utterance = null;
        const silenceDecision = endpointRef.current.lastSilenceDecision;
        const rawSpecPrep = endpointRef.current.lastSpeculativePrep;
        endpointRef.current.lastSilenceDecision = null;
        endpointRef.current.lastSpeculativePrep = null;
        const specPrepHit =
          ref !== null &&
          rawSpecPrep !== null &&
          rawSpecPrep.callId === ref.callId &&
          rawSpecPrep.generation === ref.generation;
        const speculativePrep: SpeculativePrepTelemetry | null = rawSpecPrep
          ? {
              hit: specPrepHit,
              triggerMs: 500,
              savedMs: Math.max(0, Math.round(performance.now() - rawSpecPrep.triggeredAtMs)),
            }
          : null;
        const liveStream = activeLiveStreamRef.current;
        activeLiveStreamRef.current = null;
        if (!targetKey || !voiceDeliveryRef(store, targetKey)) {
          resumingHeldRef.current = false;
          liveStream?.cancel();
          store.setMicState({
            micPhase: activeDispatchRef.current
              ? "processing"
              : store.micMuted
                ? "idle"
                : "listening",
            liveTranscript: "",
            liveTranscriptTentative: "",
          });
          return;
        }
        const { settings } = store;
        const graceMs = driversRef.current.stitchGraceMs ?? STITCH_GRACE_MS;
        const shouldConsultEndpoint =
          settings.captureMode === "hands-free" &&
          settings.stitchPauses &&
          graceMs > 0 &&
          settings.fastConversation &&
          ref?.callId === targetKey &&
          fastConversationRef.current?.has(targetKey) === true;
        const verdict: VoiceEndpointVerdict = shouldConsultEndpoint
          ? endpointRef.current.coordinator.final(ref, {
              text: store.liveTranscript + store.liveTranscriptTentative,
              stable: store.liveTranscriptTentative.trim() === "",
              muted: store.micMuted,
              cancelled: false,
              protectedTurn: false,
            })
          : "stitch";
        if (queue.completeResume(utterance, targetKey, verdict)) return;
        queue.flushHeld();
        if (settings.captureMode === "hands-free" && settings.stitchPauses && graceMs > 0) {
          if (verdict === "commit") {
            queue.enqueue({
              utterance,
              targetKey,
              liveStream,
              silenceDecision,
              speculativePrep,
            });
          } else if (verdict === "hold" || verdict === "discard") {
            queue.keepQuiet(targetKey, liveStream);
          } else {
            queue.hold({
              utterance,
              targetKey,
              liveStream,
              silenceDecision,
              speculativePrep,
            });
          }
        } else {
          queue.enqueue({
            utterance,
            targetKey,
            liveStream,
            silenceDecision,
            speculativePrep,
          });
        }
      },
      onError: (message) => {
        useVoiceModeStore.getState().setMicState({
          micPhase: "error",
          micError: message,
        });
      },
      onReady: () => {
        useVoiceModeStore.getState().setMicState({
          micPhase: activeDispatchRef.current ? "processing" : "listening",
          micError: null,
        });
      },
    });

    micRef.current = capture;
    if (micPausedReasonRef.current !== null) {
      capture.setPaused?.(micPausedReasonRef.current);
    }
    useVoiceModeStore.getState().setMicState({
      micPhase: activeDispatchRef.current ? "processing" : "starting",
      micError: null,
    });
    void capture.start();

    return () => {
      capture.stop();
      live = false;
      if (micRef.current === capture) micRef.current = null;
    };
  }, [
    activeDispatchRef,
    activeLiveStreamRef,
    driversRef,
    endpointRef,
    fastConversationRef,
    queue,
    resumingHeldRef,
    shouldCaptureMic,
    speechDestRef,
    streamTokenRef,
    utteranceTargetKeyRef,
  ]);

  // Global Voice Mode keyboard shortcuts while at least one call is active.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers window keydown listener while voice calls are active
  useEffect(() => {
    if (activeCount === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        if (event.shiftKey) {
          useVoiceModeStore.getState().toggleSpeakerMuted();
        } else {
          useVoiceModeStore.getState().toggleMicMuted();
        }
        return;
      }
      const { speakingThreadKey, queuedSpeechCount } = useVoiceModeStore.getState();
      // A line still being made or waiting for the user is not audible yet; Esc still drops it.
      const speechPending = speakingThreadKey !== null || queuedSpeechCount > 0;
      if (
        event.key === "Escape" &&
        (driversRef.current.narrationQueue.isSpeaking() ||
          speechPending ||
          activeStreamingReplies.size > 0)
      ) {
        driversRef.current.narrationQueue.stopAll();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeCount, driversRef]);

  if (activeCount === 0) return null;

  return (
    <>
      {sessionOrder.map((key) => {
        const session = sessions[key];
        return session ? (
          <VoiceThreadWatcher key={key} session={session} drivers={drivers} />
        ) : null;
      })}
    </>
  );
}
