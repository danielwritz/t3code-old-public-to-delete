// Fork-only: Zustand store for multi-thread live Voice Mode state and persisted settings.
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import {
  isVoiceOrbPalette,
  isVoiceOrbShape,
  sanitizePerThreadOrb,
  type VoiceOrbAppearanceOverride,
  type VoiceOrbPalette,
  type VoiceOrbShape,
} from "./voiceOrbAppearance";
import type { CallVoice } from "./voiceHelperVoice";
import type { ScreenSightV2State } from "./screenSight/screenSightBridge";

export type VoiceInputMode = "auto" | "direct-audio" | "stt";
export type VoiceCaptureMode = "hands-free" | "push-to-talk";
export type VoiceTtsProvider = "auto" | "local" | "elevenlabs" | "system";
export type VoiceVadSensitivity = "low" | "normal" | "high";
export type VoiceReplyStyle = "brief" | "normal" | "off";
export type VoiceTriageOrder = "leverage" | "quick-wins" | "oldest";
export type VoiceMicPausedReason = "typing" | null;

export type VoiceThreadPhase =
  | "listening"
  | "watching"
  | "capturing"
  | "sending"
  | "thinking"
  | "speaking"
  | "needs-input"
  | "error";

export type VoiceMicPhase =
  | "idle"
  | "starting"
  | "listening"
  | "speech-detected"
  | "processing"
  | "error";

/** What the narrator is saying: a real reply or alert, or a hushed read of the agent's thinking. */
export type VoiceSpeakingKind = "reply" | "whisper";

export interface VoiceThreadVoiceAssignment {
  readonly voiceId: string;
  readonly voiceName?: string;
}

export interface VoiceModeSettings {
  readonly inputMode: VoiceInputMode;
  readonly captureMode: VoiceCaptureMode;
  readonly ttsProvider: VoiceTtsProvider;
  readonly ttsModel: string;
  readonly ttsVoice: string;
  readonly ttsSpeed: number;
  readonly vadSensitivity: VoiceVadSensitivity;
  readonly silenceMs: number;
  /** Hands-free: hold a finished clip briefly so a mid-thought pause joins the next one. */
  readonly stitchPauses: boolean;
  readonly bargeInEnabled: boolean;
  readonly proactiveAnnouncements: boolean;
  /** Play a short spoken "got it" before Voice Mode starts a tool or task. */
  readonly spokenAcknowledgments: boolean;
  readonly replyStyle: VoiceReplyStyle;
  readonly conciseVoiceHint: boolean;
  readonly speakerChimes: boolean;
  /**
   * Shadow only scores replies; it never changes what is spoken. Letting JEV silence
   * replies stays locked until order and trouble lines beside progress words never reach it.
   */
  readonly readoutGateMode: "off" | "shadow";
  readonly whisperThinking: boolean;
  readonly perThreadVoice: Readonly<Record<string, VoiceThreadVoiceAssignment>>;
  /** Colour every Thread Voice orb wears; "auto" gives each its own. */
  readonly threadOrbPalette: "auto" | VoiceOrbPalette;
  /** Shape every Thread Voice orb wears; "auto" gives each its own. */
  readonly threadOrbShape: "auto" | VoiceOrbShape;
  /** Beta: a fast model answers each call in conversation; work still goes to the thread. */
  readonly fastConversation: boolean;
  /**
   * With fast conversation on: the call helper starts and steers threads and tells their results
   * in one voice. It needs a server that has it; off keeps today's fast helper.
   */
  readonly callHelper: boolean;
  /** With the call helper on: the Everything call's main thread checks each job handed out. */
  readonly secondLook: boolean;
  /** On a call, Screen Sight watches and sends window references to allowed local threads. */
  readonly screenSight: boolean;
  /** Share up to two small frames with Claude for a spoken question. Explicit opt-in. */
  readonly screenSightCallHelper: boolean;
  /** Screen Sight v2: allows local Antigravity / Gemini threads in addition to Claude (default on). */
  readonly screenSightAllowLocalGemini: boolean;
  /** On a call, an opt-in local lab page on this PC (127.0.0.1:5249) may take spoken commands. */
  readonly localVoiceControlEnabled: boolean;
  /** The fast helper's own voice; "" picks one that differs from the thread's. */
  readonly fastHelperVoice: string;
  /** Saves call sound, words and timings in this window's own storage on this PC (#47). */
  readonly recordCalls: boolean;
  /** Web Audio loudness normalization and gentle dynamics compression for spoken replies. */
  readonly voiceLoudnessBoost: boolean;
  /** Adjusts end-of-speech silence timing (0.9–1.45 s) for complete vs trailing thoughts. */
  readonly adaptiveEndpointing: boolean;
  /** Auto-pauses the voice mic while typing or dictating with Wispr Flow in a card/note input. */
  readonly autoPauseForTyping: boolean;
  /** Default ordering for the Tasks triage queue. */
  readonly triageDefaultOrder: VoiceTriageOrder;
  /** One thread's own colour or shape, over the thread default. */
  readonly perThreadOrb: Readonly<Record<string, VoiceOrbAppearanceOverride>>;
}

export interface VoiceThreadSession {
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly muted: boolean;
  readonly phase: VoiceThreadPhase;
  readonly joinedAt: number;
  readonly lastCaption: string | null;
  readonly lastError: string | null;
  readonly inputRouteLabel: string | null;
  readonly directAudioSupported: boolean;
  /** What this call's fast conversation model used so far. Absent until its first reply. */
  readonly fastUsage?: VoiceFastUsage;
  /** Where the last words went when the fast conversation model heard them first. */
  readonly wordsHandled?: VoiceWordsHandled;
  /** This call's own automatic look and voice; it stays with the call when the call moves. */
  readonly look?: VoiceCallLook;
}

/** Each call opens next in line, so it gets a new colour, shape and voice. */
export interface VoiceCallLook {
  readonly seq: number;
  /** Picked from the provider's list at the call's first spoken line. */
  readonly voice?: CallVoice;
}

// A random start, so the first call of the day is not always the same look.
let nextCallSeq = Math.floor(Math.random() * 720);

/** How long the "Screen captured" pill stays visible near the voice orbs. */
export const SCREEN_SIGHT_CAPTURE_PILL_MS = 5_000;

export interface VoiceScreenSightCapture {
  readonly id: number;
  readonly snapshotId: string;
  readonly markCount: number;
  readonly capturedAtMs: number;
}

/** Live Screen Sight v2 state shown as a quiet orb sign (zero FPS or telemetry numbers). */
export interface VoiceScreenSightV2Status {
  readonly state: ScreenSightV2State;
  readonly pausedReason: string | null;
  readonly callId: string | null;
}

let nextScreenSightCaptureId = 0;
let screenSightCaptureTimer: ReturnType<typeof setTimeout> | undefined;

function clearScreenSightCaptureTimer() {
  if (screenSightCaptureTimer !== undefined) {
    clearTimeout(screenSightCaptureTimer);
    screenSightCaptureTimer = undefined;
  }
}

/** How long a Call Helper action cue holds near the voice orbs before fading out. */
export const HELPER_ACTION_CUE_HOLD_MS = 3_500;
/** Fade-out tail after the hold before the cue leaves the DOM. */
export const HELPER_ACTION_CUE_FADE_MS = 300;
/** Total lifetime of one Call Helper action cue (hold + fade). */
export const HELPER_ACTION_CUE_MS = HELPER_ACTION_CUE_HOLD_MS + HELPER_ACTION_CUE_FADE_MS;
/** Maximum simultaneous Call Helper action cues; newest replaces oldest. */
export const HELPER_ACTION_CUE_MAX = 2;

export type VoiceHelperActionKind = "started" | "sent" | "queued" | "readout";

export interface VoiceHelperActionCue {
  readonly id: number;
  readonly kind: VoiceHelperActionKind;
  readonly title: string;
  readonly threadRef?: ScopedThreadRef;
  readonly callKey?: string;
  readonly createdAtMs: number;
  /** True during the fade-out tail right before the cue clears. */
  readonly fading: boolean;
}

interface HelperActionCueTimers {
  hold: ReturnType<typeof setTimeout> | undefined;
  remove: ReturnType<typeof setTimeout> | undefined;
}

let nextHelperActionCueId = 0;
const helperActionCueTimers = new Map<number, HelperActionCueTimers>();

function clearHelperActionCueTimer(id: number) {
  const timers = helperActionCueTimers.get(id);
  if (!timers) return;
  if (timers.hold !== undefined) clearTimeout(timers.hold);
  if (timers.remove !== undefined) clearTimeout(timers.remove);
  helperActionCueTimers.delete(id);
}

function clearAllHelperActionCueTimers() {
  for (const id of helperActionCueTimers.keys()) clearHelperActionCueTimer(id);
}

function isSameHelperActionCue(
  a: Pick<VoiceHelperActionCue, "kind" | "title" | "threadRef">,
  b: Pick<VoiceHelperActionCue, "kind" | "title" | "threadRef">,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.threadRef && b.threadRef) {
    return scopedThreadKey(a.threadRef) === scopedThreadKey(b.threadRef);
  }
  return a.title.trim().toLowerCase() === b.title.trim().toLowerCase();
}

/** The fast helper is deciding, the words stayed in the call, or they went on to the thread. */
export type VoiceWordsHandled =
  | { readonly to: "helper" }
  | { readonly to: "call" }
  | {
      readonly to: "thread";
      readonly fastFailed: boolean;
      /** When the words went on, so the caption can say so for a moment. */
      readonly atMs?: number;
    };

export interface VoiceFastUsage {
  readonly model: string;
  readonly turns: number;
  /** Turns that had to start the call's model first: the slower fallback. */
  readonly coldTurns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** API-price figure the provider reported; null when any turn reported none. */
  readonly costUsd: number | null;
}

export interface VoiceTransferredCall {
  /** The old thread, still owed delivery of speech captured before the transfer. */
  readonly threadRef: ScopedThreadRef;
  /** The call it moved to; ending that call cancels the leftovers. */
  readonly toKey: string;
}

export type VoiceCallTransferResult =
  | { readonly ok: true; readonly threadKey: string }
  | { readonly ok: false; readonly reason: "no-call" | "same-thread" | "target-open" };

export interface VoiceModeState {
  readonly settings: VoiceModeSettings;
  readonly sessions: Readonly<Record<string, VoiceThreadSession>>;
  readonly sessionOrder: ReadonlyArray<string>;
  /** Calls moved to another thread, keyed by the old thread's key. */
  readonly transferredFrom: Readonly<Record<string, VoiceTransferredCall>>;
  readonly micTargetKey: string | null;
  readonly micMuted: boolean;
  readonly speakerMuted: boolean;
  readonly pttActive: boolean;
  readonly micPhase: VoiceMicPhase;
  readonly micLevel: number;
  /** 0 deep/warm … 1 bright/crisp: the tone of the user's voice, for the orb's bars. */
  readonly micTone: number;
  readonly micError: string | null;
  /** Set when the voice mic is temporarily paused so typing or Wispr Flow never double-captures. */
  readonly micPausedReason: VoiceMicPausedReason;
  readonly liveTranscript: string;
  readonly liveTranscriptTentative: string;
  readonly speakingThreadKey: string | null;
  readonly speakingKind: VoiceSpeakingKind | null;
  /** The line playing now is the fast helper's, not the thread's. */
  readonly speakingHelper: boolean;
  readonly speakingCaption: string | null;
  readonly speakingLevel: number;
  /** 0 deep/warm … 1 bright/crisp: the tone of the narration playing now, for the orb's wave. */
  readonly speakingTone: number;
  readonly queuedSpeechCount: number;
  readonly effectiveTtsLabel: string | null;
  readonly dockCollapsed: boolean;
  /** A finished hands-free clip is held for a moment in case the user keeps talking. */
  readonly stitchPending: boolean;
  /** Bumped to ask the runtime to send a held clip now. */
  readonly stitchFlushRequest: number;
  /** Short-lived confirmation shown near the voice orbs after Screen Sight attaches a picture. */
  readonly screenSightCapture: VoiceScreenSightCapture | null;
  /** Live Screen Sight v2 state when a v2 daemon is active during a call; null when off/v1/offline. */
  readonly screenSightV2: VoiceScreenSightV2Status | null;
  /** Short-lived confirmations shown near the voice orbs when Call Helper starts or sends work. */
  readonly helperActionCues: ReadonlyArray<VoiceHelperActionCue>;

  joinThread: (input: {
    readonly threadRef: ScopedThreadRef;
    readonly title: string;
    readonly focusMic?: boolean;
  }) => string;
  leaveThread: (threadKey: string) => void;
  /** Moves one call to another thread: same orb slot, mute and mic ownership. */
  transferCall: (
    fromKey: string,
    to: { readonly threadRef: ScopedThreadRef; readonly title: string },
  ) => VoiceCallTransferResult;
  toggleThread: (input: { readonly threadRef: ScopedThreadRef; readonly title: string }) => boolean;
  leaveAll: () => void;
  setMicTarget: (threadKey: string | null) => void;
  toggleMicMuted: () => void;
  setMicMuted: (muted: boolean) => void;
  /**
   * One call's own mic switch. The mic reaches one call at a time: a call that hears you goes
   * quiet; any other call takes the mic and hears you, and the rest stop hearing you.
   */
  toggleThreadMic: (threadKey: string) => void;
  toggleSpeakerMuted: () => void;
  setSpeakerMuted: (muted: boolean) => void;
  setPttActive: (active: boolean) => void;
  toggleThreadMuted: (threadKey: string) => void;
  setThreadMuted: (threadKey: string, muted: boolean) => void;
  setThreadVoice: (threadKey: string, assignment: VoiceThreadVoiceAssignment | null) => void;
  /** Sets one thread's orb colour or shape; `null` (or an empty patch) goes back to the default. */
  setThreadOrb: (
    threadKey: string,
    appearance: {
      readonly palette?: VoiceOrbPalette | undefined;
      readonly shape?: VoiceOrbShape | undefined;
    } | null,
  ) => void;
  updateSettings: (patch: Partial<VoiceModeSettings>) => void;
  patchSession: (
    threadKey: string,
    patch: Partial<
      Pick<
        VoiceThreadSession,
        | "title"
        | "phase"
        | "lastCaption"
        | "lastError"
        | "inputRouteLabel"
        | "directAudioSupported"
        | "fastUsage"
        | "wordsHandled"
        | "look"
      >
    >,
  ) => void;
  setMicState: (
    patch: Partial<
      Pick<
        VoiceModeState,
        | "micPhase"
        | "micLevel"
        | "micTone"
        | "micError"
        | "liveTranscript"
        | "liveTranscriptTentative"
      >
    >,
  ) => void;
  setMicPausedReason: (reason: VoiceMicPausedReason) => void;
  setSpeakingState: (
    patch: Partial<
      Pick<
        VoiceModeState,
        | "speakingThreadKey"
        | "speakingKind"
        | "speakingHelper"
        | "speakingCaption"
        | "speakingLevel"
        | "speakingTone"
        | "queuedSpeechCount"
        | "effectiveTtsLabel"
      >
    >,
  ) => void;
  setDockCollapsed: (collapsed: boolean) => void;
  setStitchPending: (pending: boolean) => void;
  /** Sends a clip held for stitching right away instead of waiting out the pause. */
  flushPendingStitch: () => void;
  /** Shows the short-lived "Screen captured" pill near the voice orbs; clears after 5 s. */
  recordScreenSightCapture: (input: {
    readonly snapshotId?: string;
    readonly markCount: number;
  }) => void;
  clearScreenSightCapture: (id?: number) => void;
  /** Updates the quiet live Screen Sight v2 orb sign; null or `state: "off"` hides it. */
  setScreenSightV2: (status: VoiceScreenSightV2Status | null) => void;
  /** Shows a quiet fade-away cue near the voice orbs for a confirmed Call Helper start/send. */
  recordHelperActionCue: (input: {
    readonly kind: VoiceHelperActionKind;
    readonly title: string;
    readonly threadRef?: ScopedThreadRef;
    readonly callKey?: string;
  }) => number | null;
  /** Attaches the created thread's ref to an active `Started` cue once its id is known. */
  attachHelperActionCueThread: (id: number, threadRef: ScopedThreadRef) => void;
  clearHelperActionCue: (id?: number) => void;
  resetAllForTests: () => void;
}

const STORAGE_KEY = "t3code:voice-mode-settings:v1";

/** Default ElevenLabs model: empirically fastest TTFB (~195 ms) with v4 voice quality. */
export const DEFAULT_ELEVENLABS_VOICE_MODEL = "eleven_v4_turbo";
/** Eric: smooth, natural conversational premade voice present on ElevenLabs accounts. */
export const DEFAULT_ELEVENLABS_VOICE_ID = "cjVigY5qzO86Huf0OWal";

export const DEFAULT_VOICE_MODE_SETTINGS: VoiceModeSettings = {
  inputMode: "auto",
  captureMode: "hands-free",
  ttsProvider: "auto",
  ttsModel: "",
  ttsVoice: "",
  ttsSpeed: 1.05,
  vadSensitivity: "normal",
  silenceMs: 1_500,
  stitchPauses: true,
  bargeInEnabled: true,
  proactiveAnnouncements: true,
  spokenAcknowledgments: true,
  replyStyle: "brief",
  conciseVoiceHint: true,
  speakerChimes: true,
  readoutGateMode: "off",
  whisperThinking: true,
  perThreadVoice: {},
  threadOrbPalette: "auto",
  threadOrbShape: "auto",
  perThreadOrb: {},
  fastConversation: false,
  callHelper: true,
  secondLook: false,
  screenSight: true,
  screenSightCallHelper: false,
  screenSightAllowLocalGemini: true,
  localVoiceControlEnabled: true,
  fastHelperVoice: "",
  recordCalls: false,
  voiceLoudnessBoost: true,
  adaptiveEndpointing: true,
  autoPauseForTyping: true,
  triageDefaultOrder: "leverage",
};

function clampSpeed(value: unknown): number {
  const num = typeof value === "number" && Number.isFinite(value) ? value : 1.05;
  return Math.max(0.7, Math.min(1.5, Math.round(num * 100) / 100));
}

/** Old defaults split mid-thought pauses into several clips; no preset picks them any more. */
const LEGACY_DEFAULT_SILENCE_MS: ReadonlySet<number> = new Set([650, 1_150]);
const MIN_SILENCE_MS = 400;
const MAX_SILENCE_MS = 4_000;

function clampSilenceMs(value: unknown): number {
  const num =
    typeof value === "number" && Number.isFinite(value) && !LEGACY_DEFAULT_SILENCE_MS.has(value)
      ? value
      : DEFAULT_VOICE_MODE_SETTINGS.silenceMs;
  return Math.max(MIN_SILENCE_MS, Math.min(MAX_SILENCE_MS, Math.round(num)));
}

/** Builds settings from known keys only, so retired ones (the Call Desk orb's look) just drop. */
function sanitizeSettings(raw: unknown): VoiceModeSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_VOICE_MODE_SETTINGS;
  const obj = raw as Record<string, unknown>;
  const inputMode =
    obj.inputMode === "auto" || obj.inputMode === "direct-audio" || obj.inputMode === "stt"
      ? obj.inputMode
      : DEFAULT_VOICE_MODE_SETTINGS.inputMode;
  const captureMode =
    obj.captureMode === "hands-free" || obj.captureMode === "push-to-talk"
      ? obj.captureMode
      : DEFAULT_VOICE_MODE_SETTINGS.captureMode;
  const ttsProvider =
    obj.ttsProvider === "auto" ||
    obj.ttsProvider === "local" ||
    obj.ttsProvider === "elevenlabs" ||
    obj.ttsProvider === "system"
      ? obj.ttsProvider
      : DEFAULT_VOICE_MODE_SETTINGS.ttsProvider;
  const vadSensitivity =
    obj.vadSensitivity === "low" || obj.vadSensitivity === "normal" || obj.vadSensitivity === "high"
      ? obj.vadSensitivity
      : DEFAULT_VOICE_MODE_SETTINGS.vadSensitivity;
  const replyStyle: VoiceReplyStyle =
    obj.replyStyle === "brief" || obj.replyStyle === "normal" || obj.replyStyle === "off"
      ? obj.replyStyle
      : obj.conciseVoiceHint === false
        ? "off"
        : DEFAULT_VOICE_MODE_SETTINGS.replyStyle;
  const triageDefaultOrder: VoiceTriageOrder =
    obj.triageDefaultOrder === "leverage" ||
    obj.triageDefaultOrder === "quick-wins" ||
    obj.triageDefaultOrder === "oldest"
      ? obj.triageDefaultOrder
      : DEFAULT_VOICE_MODE_SETTINGS.triageDefaultOrder;

  const perThreadVoice: Record<string, VoiceThreadVoiceAssignment> = {};
  if (obj.perThreadVoice && typeof obj.perThreadVoice === "object") {
    for (const [k, v] of Object.entries(obj.perThreadVoice as Record<string, unknown>)) {
      if (
        v &&
        typeof v === "object" &&
        typeof (v as Record<string, unknown>).voiceId === "string"
      ) {
        const entry = v as Record<string, unknown>;
        perThreadVoice[k] = {
          voiceId: entry.voiceId as string,
          ...(typeof entry.voiceName === "string" ? { voiceName: entry.voiceName } : {}),
        };
      }
    }
  }

  return {
    inputMode,
    captureMode,
    ttsProvider,
    ttsModel: typeof obj.ttsModel === "string" ? obj.ttsModel : "",
    ttsVoice: typeof obj.ttsVoice === "string" ? obj.ttsVoice : "",
    ttsSpeed: clampSpeed(obj.ttsSpeed),
    vadSensitivity,
    silenceMs: clampSilenceMs(obj.silenceMs),
    stitchPauses:
      typeof obj.stitchPauses === "boolean"
        ? obj.stitchPauses
        : DEFAULT_VOICE_MODE_SETTINGS.stitchPauses,
    bargeInEnabled:
      typeof obj.bargeInEnabled === "boolean"
        ? obj.bargeInEnabled
        : DEFAULT_VOICE_MODE_SETTINGS.bargeInEnabled,
    proactiveAnnouncements:
      typeof obj.proactiveAnnouncements === "boolean"
        ? obj.proactiveAnnouncements
        : DEFAULT_VOICE_MODE_SETTINGS.proactiveAnnouncements,
    spokenAcknowledgments:
      typeof obj.spokenAcknowledgments === "boolean"
        ? obj.spokenAcknowledgments
        : DEFAULT_VOICE_MODE_SETTINGS.spokenAcknowledgments,
    replyStyle,
    conciseVoiceHint: replyStyle !== "off",
    readoutGateMode:
      obj.readoutGateMode === "active" || obj.readoutGateMode === "shadow" ? "shadow" : "off",
    speakerChimes:
      typeof obj.speakerChimes === "boolean"
        ? obj.speakerChimes
        : DEFAULT_VOICE_MODE_SETTINGS.speakerChimes,
    whisperThinking:
      typeof obj.whisperThinking === "boolean"
        ? obj.whisperThinking
        : DEFAULT_VOICE_MODE_SETTINGS.whisperThinking,
    fastConversation: obj.fastConversation === true,
    callHelper: obj.callHelper !== false,
    secondLook: obj.secondLook === true,
    screenSight: obj.screenSight !== false,
    screenSightCallHelper: obj.screenSightCallHelper === true,
    screenSightAllowLocalGemini: obj.screenSightAllowLocalGemini !== false,
    localVoiceControlEnabled: obj.localVoiceControlEnabled !== false,
    fastHelperVoice: typeof obj.fastHelperVoice === "string" ? obj.fastHelperVoice : "",
    recordCalls: obj.recordCalls === true,
    voiceLoudnessBoost:
      typeof obj.voiceLoudnessBoost === "boolean"
        ? obj.voiceLoudnessBoost
        : DEFAULT_VOICE_MODE_SETTINGS.voiceLoudnessBoost,
    adaptiveEndpointing:
      typeof obj.adaptiveEndpointing === "boolean"
        ? obj.adaptiveEndpointing
        : DEFAULT_VOICE_MODE_SETTINGS.adaptiveEndpointing,
    autoPauseForTyping:
      typeof obj.autoPauseForTyping === "boolean"
        ? obj.autoPauseForTyping
        : DEFAULT_VOICE_MODE_SETTINGS.autoPauseForTyping,
    triageDefaultOrder,
    perThreadVoice,
    threadOrbPalette:
      obj.threadOrbPalette === "auto" || isVoiceOrbPalette(obj.threadOrbPalette)
        ? obj.threadOrbPalette
        : DEFAULT_VOICE_MODE_SETTINGS.threadOrbPalette,
    threadOrbShape:
      obj.threadOrbShape === "auto" || isVoiceOrbShape(obj.threadOrbShape)
        ? obj.threadOrbShape
        : DEFAULT_VOICE_MODE_SETTINGS.threadOrbShape,
    perThreadOrb: sanitizePerThreadOrb(obj.perThreadOrb),
  };
}

export function loadStoredVoiceModeSettings(): VoiceModeSettings {
  return loadSettings();
}

function loadSettings(): VoiceModeSettings {
  try {
    if (typeof window === "undefined" || !window.localStorage) return DEFAULT_VOICE_MODE_SETTINGS;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_VOICE_MODE_SETTINGS;
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_VOICE_MODE_SETTINGS;
  }
}

function saveSettings(settings: VoiceModeSettings): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage quota or private browsing; keep in memory.
  }
}

/** Where a clip captured for `key` goes: its open call, or the thread its call moved away from. */
export function voiceDeliveryRef(
  state: Pick<VoiceModeState, "sessions" | "transferredFrom">,
  key: string,
): ScopedThreadRef | null {
  return state.sessions[key]?.threadRef ?? state.transferredFrom[key]?.threadRef ?? null;
}

function withoutTransfersInvolving(
  transferredFrom: Readonly<Record<string, VoiceTransferredCall>>,
  key: string,
): Readonly<Record<string, VoiceTransferredCall>> {
  const next: Record<string, VoiceTransferredCall> = {};
  for (const [fromKey, entry] of Object.entries(transferredFrom)) {
    if (fromKey !== key && entry.toKey !== key) next[fromKey] = entry;
  }
  return next;
}

function createInitialRuntimeState() {
  return {
    sessions: {} as Readonly<Record<string, VoiceThreadSession>>,
    sessionOrder: [] as ReadonlyArray<string>,
    transferredFrom: {} as Readonly<Record<string, VoiceTransferredCall>>,
    micTargetKey: null as string | null,
    micMuted: false,
    speakerMuted: false,
    pttActive: false,
    micPhase: "idle" as VoiceMicPhase,
    micLevel: 0,
    micTone: 0.5,
    micError: null as string | null,
    micPausedReason: null as VoiceMicPausedReason,
    liveTranscript: "",
    liveTranscriptTentative: "",
    speakingThreadKey: null as string | null,
    speakingKind: null as VoiceSpeakingKind | null,
    speakingHelper: false,
    speakingCaption: null as string | null,
    speakingLevel: 0,
    speakingTone: 0.5,
    queuedSpeechCount: 0,
    effectiveTtsLabel: null as string | null,
    dockCollapsed: false,
    stitchPending: false,
    stitchFlushRequest: 0,
    screenSightCapture: null as VoiceScreenSightCapture | null,
    screenSightV2: null as VoiceScreenSightV2Status | null,
    helperActionCues: [] as ReadonlyArray<VoiceHelperActionCue>,
  };
}

function micMutedPatch(muted: boolean) {
  return {
    micMuted: muted,
    ...(muted
      ? {
          micLevel: 0,
          micError: null,
          pttActive: false,
          liveTranscript: "",
          liveTranscriptTentative: "",
        }
      : {}),
  };
}

export const useVoiceModeStore = create<VoiceModeState>((set, get) => ({
  settings: loadSettings(),
  ...createInitialRuntimeState(),

  joinThread: ({ threadRef, title, focusMic = true }) => {
    const key = scopedThreadKey(threadRef);
    set((state) => {
      const existing = state.sessions[key];
      const nextMicTarget = focusMic || state.micTargetKey === null ? key : state.micTargetKey;
      const nextSession: VoiceThreadSession = existing
        ? { ...existing, title }
        : {
            threadKey: key,
            threadRef,
            title,
            muted: false,
            phase: nextMicTarget === key ? "listening" : "watching",
            joinedAt: Date.now(),
            lastCaption: null,
            lastError: null,
            inputRouteLabel: null,
            directAudioSupported: false,
            look: { seq: nextCallSeq++ },
          };
      const nextOrder = state.sessionOrder.includes(key)
        ? state.sessionOrder
        : [...state.sessionOrder, key];
      const nextTransferredFrom = { ...state.transferredFrom };
      delete nextTransferredFrom[key];

      const nextSessions: Record<string, VoiceThreadSession> = {
        ...state.sessions,
        [key]: nextSession,
      };
      // Update listening/watching role when mic target shifts.
      for (const id of nextOrder) {
        const s = nextSessions[id];
        if (!s) continue;
        if (s.phase === "listening" && id !== nextMicTarget) {
          nextSessions[id] = { ...s, phase: "watching" };
        } else if (s.phase === "watching" && id === nextMicTarget) {
          nextSessions[id] = { ...s, phase: "listening" };
        }
      }

      return {
        sessions: nextSessions,
        sessionOrder: nextOrder,
        transferredFrom: nextTransferredFrom,
        micTargetKey: nextMicTarget,
        dockCollapsed: false,
        // Starting a call is a wish to talk to it: the new call hears you, the others do not.
        ...(focusMic && !existing ? micMutedPatch(false) : {}),
      };
    });
    return key;
  },

  leaveThread: (threadKey) => {
    set((state) => {
      if (!(threadKey in state.sessions)) return state;
      const nextSessions = { ...state.sessions };
      delete nextSessions[threadKey];
      const nextOrder = state.sessionOrder.filter((id) => id !== threadKey);
      const nextMicTarget =
        state.micTargetKey === threadKey
          ? (nextOrder[nextOrder.length - 1] ?? null)
          : state.micTargetKey;
      // Hanging up the call that hears you never hands a live mic to another call: the mic moves
      // there muted, and that call hears you only after a click.
      const handsMicOn = state.micTargetKey === threadKey && nextMicTarget !== null;

      if (nextMicTarget && nextSessions[nextMicTarget]?.phase === "watching") {
        nextSessions[nextMicTarget] = {
          ...nextSessions[nextMicTarget]!,
          phase: "listening",
        };
      }

      let nextHelperCues = state.helperActionCues;
      if (nextOrder.length === 0) {
        clearScreenSightCaptureTimer();
        clearAllHelperActionCueTimers();
        nextHelperCues = [];
      } else if (state.helperActionCues.some((cue) => cue.callKey === threadKey)) {
        nextHelperCues = state.helperActionCues.filter((cue) => {
          if (cue.callKey === threadKey) {
            clearHelperActionCueTimer(cue.id);
            return false;
          }
          return true;
        });
      }
      return {
        sessions: nextSessions,
        sessionOrder: nextOrder,
        transferredFrom:
          nextOrder.length === 0 ? {} : withoutTransfersInvolving(state.transferredFrom, threadKey),
        micTargetKey: nextMicTarget,
        helperActionCues: nextHelperCues,
        ...(handsMicOn ? micMutedPatch(true) : {}),
        ...(nextOrder.length === 0
          ? {
              micPhase: "idle" as const,
              micLevel: 0,
              micError: null,
              micPausedReason: null,
              liveTranscript: "",
              liveTranscriptTentative: "",
              pttActive: false,
              stitchPending: false,
              speakingThreadKey: null,
              speakingKind: null,
              speakingHelper: false,
              speakingCaption: null,
              speakingLevel: 0,
              queuedSpeechCount: 0,
              screenSightCapture: null,
              screenSightV2: null,
            }
          : {}),
      };
    });
  },

  transferCall: (fromKey, { threadRef, title }) => {
    const state = get();
    const from = state.sessions[fromKey];
    if (!from) return { ok: false, reason: "no-call" };
    const toKey = scopedThreadKey(threadRef);
    if (toKey === fromKey) return { ok: false, reason: "same-thread" };
    if (toKey in state.sessions) return { ok: false, reason: "target-open" };

    const micMoves = state.micTargetKey === fromKey;
    const nextSessions: Record<string, VoiceThreadSession> = { ...state.sessions };
    delete nextSessions[fromKey];
    nextSessions[toKey] = {
      threadKey: toKey,
      threadRef,
      title,
      muted: from.muted,
      phase: micMoves ? "listening" : "watching",
      joinedAt: Date.now(),
      lastCaption: null,
      lastError: null,
      inputRouteLabel: null,
      directAudioSupported: false,
      ...(from.look ? { look: from.look } : {}),
    };
    const nextTransferredFrom: Record<string, VoiceTransferredCall> = {};
    for (const [key, entry] of Object.entries(state.transferredFrom)) {
      if (key === toKey) continue;
      nextTransferredFrom[key] = entry.toKey === fromKey ? { ...entry, toKey } : entry;
    }
    nextTransferredFrom[fromKey] = { threadRef: from.threadRef, toKey };
    set({
      sessions: nextSessions,
      sessionOrder: state.sessionOrder.map((id) => (id === fromKey ? toKey : id)),
      transferredFrom: nextTransferredFrom,
      micTargetKey: micMoves ? toKey : state.micTargetKey,
      helperActionCues: state.helperActionCues.map((cue) =>
        cue.callKey === fromKey ? { ...cue, callKey: toKey } : cue,
      ),
    });
    return { ok: true, threadKey: toKey };
  },

  toggleThread: ({ threadRef, title }) => {
    const key = scopedThreadKey(threadRef);
    const active = key in get().sessions;
    if (active) {
      get().leaveThread(key);
      return false;
    }
    get().joinThread({ threadRef, title, focusMic: true });
    return true;
  },

  leaveAll: () => {
    clearScreenSightCaptureTimer();
    clearAllHelperActionCueTimers();
    set(() => createInitialRuntimeState());
  },

  setMicTarget: (threadKey) => {
    set((state) => {
      if (threadKey !== null && !(threadKey in state.sessions)) return state;
      const nextSessions = { ...state.sessions };
      for (const id of state.sessionOrder) {
        const s = nextSessions[id];
        if (!s) continue;
        if (s.phase === "listening" && id !== threadKey) {
          nextSessions[id] = { ...s, phase: "watching" };
        } else if (s.phase === "watching" && id === threadKey) {
          nextSessions[id] = { ...s, phase: "listening" };
        }
      }
      return { sessions: nextSessions, micTargetKey: threadKey };
    });
  },

  toggleMicMuted: () => {
    set((state) => micMutedPatch(!state.micMuted));
  },

  setMicMuted: (muted) => {
    set(() => micMutedPatch(muted));
  },

  toggleThreadMic: (threadKey) => {
    const state = get();
    if (!(threadKey in state.sessions)) return;
    if (state.micTargetKey === threadKey) {
      state.setMicMuted(!state.micMuted);
      return;
    }
    state.setMicTarget(threadKey);
    get().setMicMuted(false);
  },

  toggleSpeakerMuted: () => {
    set((state) => ({ speakerMuted: !state.speakerMuted }));
  },

  setSpeakerMuted: (muted) => {
    set(() => ({ speakerMuted: muted }));
  },

  setPttActive: (active) => {
    set(() => ({ pttActive: active }));
  },

  toggleThreadMuted: (threadKey) => {
    set((state) => {
      const current = state.sessions[threadKey];
      if (!current) return state;
      return {
        sessions: {
          ...state.sessions,
          [threadKey]: { ...current, muted: !current.muted },
        },
      };
    });
  },

  setThreadMuted: (threadKey, muted) => {
    set((state) => {
      const current = state.sessions[threadKey];
      if (!current || current.muted === muted) return state;
      return {
        sessions: {
          ...state.sessions,
          [threadKey]: { ...current, muted },
        },
      };
    });
  },

  setThreadVoice: (threadKey, assignment) => {
    set((state) => {
      const nextPerThread = { ...state.settings.perThreadVoice };
      if (assignment === null || !assignment.voiceId) {
        delete nextPerThread[threadKey];
      } else {
        nextPerThread[threadKey] = assignment;
      }
      const nextSettings: VoiceModeSettings = {
        ...state.settings,
        perThreadVoice: nextPerThread,
      };
      saveSettings(nextSettings);
      return { settings: nextSettings };
    });
  },

  setThreadOrb: (threadKey, appearance) => {
    set((state) => {
      const nextPerThread = { ...state.settings.perThreadOrb };
      const merged = appearance === null ? {} : { ...nextPerThread[threadKey], ...appearance };
      const clean = sanitizePerThreadOrb({ [threadKey]: merged })[threadKey];
      if (clean) nextPerThread[threadKey] = clean;
      else delete nextPerThread[threadKey];
      const nextSettings: VoiceModeSettings = { ...state.settings, perThreadOrb: nextPerThread };
      saveSettings(nextSettings);
      return { settings: nextSettings };
    });
  },

  updateSettings: (patch) => {
    set((state) => {
      const merged: Record<string, unknown> = { ...state.settings, ...patch };
      if (patch.replyStyle !== undefined) {
        merged.conciseVoiceHint = patch.replyStyle !== "off";
      } else if (patch.conciseVoiceHint !== undefined) {
        merged.replyStyle = patch.conciseVoiceHint ? "brief" : "off";
      }
      const nextSettings = sanitizeSettings(merged);
      saveSettings(nextSettings);
      return { settings: nextSettings };
    });
  },

  patchSession: (threadKey, patch) => {
    set((state) => {
      const current = state.sessions[threadKey];
      if (!current) return state;
      const updated = { ...current, ...patch };
      if (
        updated.title === current.title &&
        updated.phase === current.phase &&
        updated.lastCaption === current.lastCaption &&
        updated.lastError === current.lastError &&
        updated.inputRouteLabel === current.inputRouteLabel &&
        updated.directAudioSupported === current.directAudioSupported &&
        updated.fastUsage === current.fastUsage &&
        updated.wordsHandled === current.wordsHandled &&
        updated.look === current.look
      ) {
        return state;
      }
      return {
        sessions: {
          ...state.sessions,
          [threadKey]: updated,
        },
      };
    });
  },

  setMicState: (patch) => {
    set((state) => {
      let changed = false;
      for (const [key, value] of Object.entries(patch)) {
        if (state[key as keyof VoiceModeState] !== value) {
          changed = true;
          break;
        }
      }
      return changed ? patch : state;
    });
  },

  setMicPausedReason: (reason) => {
    const normalized: VoiceMicPausedReason = reason === "typing" ? "typing" : null;
    set((state) =>
      state.micPausedReason === normalized ? state : { micPausedReason: normalized },
    );
  },

  setSpeakingState: (patch) => {
    set((state) => {
      let changed = false;
      for (const [key, value] of Object.entries(patch)) {
        if (state[key as keyof VoiceModeState] !== value) {
          changed = true;
          break;
        }
      }
      return changed ? patch : state;
    });
  },

  setDockCollapsed: (collapsed) => {
    set(() => ({ dockCollapsed: collapsed }));
  },

  setStitchPending: (pending) => {
    set((state) => (state.stitchPending === pending ? state : { stitchPending: pending }));
  },

  flushPendingStitch: () => {
    set((state) =>
      state.stitchPending ? { stitchFlushRequest: state.stitchFlushRequest + 1 } : state,
    );
  },

  recordScreenSightCapture: ({ snapshotId = "", markCount }) => {
    const cleanSnapshotId = snapshotId.trim();
    const current = get().screenSightCapture;
    if (
      cleanSnapshotId &&
      cleanSnapshotId !== "snapshot" &&
      current?.snapshotId === cleanSnapshotId
    ) {
      return;
    }
    const id = ++nextScreenSightCaptureId;
    const safeMarks = Number.isFinite(markCount) ? Math.max(0, Math.floor(markCount)) : 0;
    clearScreenSightCaptureTimer();
    set({
      screenSightCapture: {
        id,
        snapshotId: cleanSnapshotId,
        markCount: safeMarks,
        capturedAtMs: Date.now(),
      },
    });
    screenSightCaptureTimer = setTimeout(() => {
      screenSightCaptureTimer = undefined;
      get().clearScreenSightCapture(id);
    }, SCREEN_SIGHT_CAPTURE_PILL_MS);
  },

  clearScreenSightCapture: (id) => {
    set((state) => {
      if (!state.screenSightCapture) return state;
      if (id !== undefined && state.screenSightCapture.id !== id) return state;
      clearScreenSightCaptureTimer();
      return { screenSightCapture: null };
    });
  },

  setScreenSightV2: (status) => {
    const next = status && status.state !== "off" ? status : null;
    set((state) => {
      const prev = state.screenSightV2;
      if (prev === null && next === null) return state;
      if (
        prev !== null &&
        next !== null &&
        prev.state === next.state &&
        prev.pausedReason === next.pausedReason &&
        prev.callId === next.callId
      ) {
        return state;
      }
      return { screenSightV2: next };
    });
  },

  recordHelperActionCue: ({ kind, title, threadRef, callKey }) => {
    const cleanTitle = title.trim();
    if (!cleanTitle) return null;
    const incoming = {
      kind,
      title: cleanTitle,
      ...(threadRef ? { threadRef } : {}),
    };
    const nowMs = Date.now();
    let cueId = 0;

    set((state) => {
      const existingIndex = state.helperActionCues.findIndex((cue) =>
        isSameHelperActionCue(cue, incoming),
      );
      if (existingIndex >= 0) {
        const existing = state.helperActionCues[existingIndex]!;
        cueId = existing.id;
        clearHelperActionCueTimer(cueId);
        const refreshed: VoiceHelperActionCue = {
          id: cueId,
          kind,
          title: cleanTitle,
          ...(threadRef
            ? { threadRef }
            : existing.threadRef
              ? { threadRef: existing.threadRef }
              : {}),
          ...(callKey ? { callKey } : existing.callKey ? { callKey: existing.callKey } : {}),
          createdAtMs: nowMs,
          fading: false,
        };
        const rest = state.helperActionCues.filter((_, index) => index !== existingIndex);
        return { helperActionCues: [...rest, refreshed] };
      }

      cueId = ++nextHelperActionCueId;
      const added: VoiceHelperActionCue = {
        id: cueId,
        kind,
        title: cleanTitle,
        ...(threadRef ? { threadRef } : {}),
        ...(callKey ? { callKey } : {}),
        createdAtMs: nowMs,
        fading: false,
      };
      const combined = [...state.helperActionCues, added];
      if (combined.length > HELPER_ACTION_CUE_MAX) {
        const overflow = combined.length - HELPER_ACTION_CUE_MAX;
        for (const evicted of combined.slice(0, overflow)) {
          clearHelperActionCueTimer(evicted.id);
        }
        return { helperActionCues: combined.slice(overflow) };
      }
      return { helperActionCues: combined };
    });

    const hold = setTimeout(() => {
      set((state) => {
        const index = state.helperActionCues.findIndex((cue) => cue.id === cueId);
        if (index < 0 || state.helperActionCues[index]!.fading) return state;
        const next = state.helperActionCues.slice();
        next[index] = { ...next[index]!, fading: true };
        return { helperActionCues: next };
      });
    }, HELPER_ACTION_CUE_HOLD_MS);
    const remove = setTimeout(() => {
      helperActionCueTimers.delete(cueId);
      get().clearHelperActionCue(cueId);
    }, HELPER_ACTION_CUE_MS);
    helperActionCueTimers.set(cueId, { hold, remove });
    return cueId;
  },

  attachHelperActionCueThread: (id, threadRef) => {
    set((state) => {
      const index = state.helperActionCues.findIndex((cue) => cue.id === id);
      if (index < 0) return state;
      const current = state.helperActionCues[index]!;
      if (current.threadRef && scopedThreadKey(current.threadRef) === scopedThreadKey(threadRef)) {
        return state;
      }
      const next = state.helperActionCues.slice();
      next[index] = { ...current, threadRef };
      return { helperActionCues: next };
    });
  },

  clearHelperActionCue: (id) => {
    set((state) => {
      if (id === undefined) {
        clearAllHelperActionCueTimers();
        return state.helperActionCues.length === 0 ? state : { helperActionCues: [] };
      }
      clearHelperActionCueTimer(id);
      const next = state.helperActionCues.filter((cue) => cue.id !== id);
      return next.length === state.helperActionCues.length ? state : { helperActionCues: next };
    });
  },

  resetAllForTests: () => {
    nextCallSeq = 0;
    nextScreenSightCaptureId = 0;
    nextHelperActionCueId = 0;
    clearScreenSightCaptureTimer();
    clearAllHelperActionCueTimers();
    try {
      if (typeof window !== "undefined") {
        window.localStorage?.removeItem("t3code:voice-dock-placement:v1");
      }
    } catch {
      // Ignore unavailable storage in non-browser tests.
    }
    set(() => ({
      settings: DEFAULT_VOICE_MODE_SETTINGS,
      ...createInitialRuntimeState(),
    }));
  },
}));
