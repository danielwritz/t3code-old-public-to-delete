// Fork-only: low-latency, pipelined multi-thread TTS playback queue for Voice Mode.
// Prefers free local Kokoro on the local voice server (port 8879), then T3's stock streaming
// synthesis endpoints (Local Vulkan/CPU TTS & ElevenLabs), with instant System voice fallback, concurrency-2 lookahead synthesis, live level metering,
// multi-thread speaker switch chimes, and immediate barge-in cancellation.
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { startSpeechSynthesis } from "@t3tools/client-runtime/voice-input";
import {
  SPEECH_SYNTHESIS_AUDIO_PATH,
  speechSpeedAppliedByProvider,
  type EnvironmentId,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts";
import { mSource as m, msg } from "gt-react";

import { getClientSettings } from "../hooks/useSettings";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { readPreparedConnection } from "../state/session";
import { connectMediaElement } from "./audio/voiceAudioCompressor";
import {
  recordTurnLatency,
  useAssistantDebugStore,
  type TtsEngineKind,
} from "./assistant/assistantDebugStore";
import {
  isKokoroVoiceId,
  kokoroVoiceOrDefault,
  probeLocalKokoroTts,
  synthesizeLocalKokoroWav,
} from "./localKokoroTts";
import {
  DEFAULT_ELEVENLABS_VOICE_ID,
  DEFAULT_ELEVENLABS_VOICE_MODEL,
  useVoiceModeStore,
  type VoiceSpeakingKind,
  type VoiceTtsProvider,
} from "./voiceModeStore";
import { callVoiceBackend, fastHelperBackend, type HelperVoiceSources } from "./voiceHelperVoice";
import { NARRATION_PRIORITY, type NarrationLane, type NarrationStage } from "./recording/types";
import { traceCall, traceVoice } from "./recording/evaluation";
import {
  beginPlaybackReference,
  loopbackOrigin,
  type PlaybackScope,
} from "./recording/playbackReference";
import { NEUTRAL_VOICE_TONE, playbackLevelsAndTone, quantizeVoiceTone } from "./voiceTone";

export interface NarrationItem {
  readonly id: string;
  readonly threadKey: string;
  readonly threadTitle: string;
  readonly environmentId: EnvironmentId;
  readonly text: string;
  readonly priority?: "normal" | "high" | NarrationLane;
  /** Only for the owner of this line, including a player failure before sound starts. */
  readonly onProgress?: (chars: number) => void;
  /** A stop can interrupt a line without a playback failure. */
  readonly onSettled?: (interrupted: boolean, playedChars?: number, failure?: Error) => void;
  /** Announces speaker switch when multiple voice threads are active. */
  readonly announceSpeaker?: boolean;
  /** `whisper` is hushed live thinking that always yields to a `reply`. Defaults to `reply`. */
  readonly kind?: VoiceSpeakingKind;
  /** The call's fast helper is speaking: it gets its own voice. "window": the app's own line. */
  readonly speaker?: "helper" | "window";
  /**
   * When true and lower-priority speech is actively playing, let the current sentence finish
   * naturally or fade out within `YIELD_FADE_MS` (400 ms) instead of hard-cutting mid-word.
   */
  readonly yieldAfterSentence?: boolean;
}

export interface NarrationLineEnd {
  readonly threadKey: string;
  readonly threadTitle: string;
  readonly speaker: "thread" | "helper" | "window";
  readonly text: string;
  readonly interrupted: boolean;
  readonly playedChars: number | undefined;
}

const WHISPER_VOLUME = 0.32;
const WHISPER_RATE_MULTIPLIER = 1.15;
const MAX_PLAYBACK_RATE = 2;
/** Maximum wait/fade time before lower-priority active speech yields to a higher-priority reply. */
export const YIELD_FADE_MS = 400;

function priorityLane(item: Omit<NarrationItem, "id">): NarrationLane {
  if (item.kind === "whisper") return "thinking_whisper";
  if (item.priority && item.priority !== "normal" && item.priority !== "high") return item.priority;
  if (item.speaker === "helper") return "helper_reply";
  if (item.priority === "high") return "urgent_question";
  return "unsolicited_update";
}

const isWhisper = (entry: QueuedEntry | null | undefined): boolean =>
  entry?.lane === "thinking_whisper";

/** The user is talking, or a clip is held in case they go on: no line may start now. */
function userIsTalking(): boolean {
  const { micPhase, stitchPending, pttActive } = useVoiceModeStore.getState();
  return micPhase === "speech-detected" || stitchPending || pttActive;
}

export interface ResolvedTtsBackend {
  /** `local-kokoro` is the free local voice server; `local` is T3's own local TTS. */
  readonly provider: "local-kokoro" | "local" | "elevenlabs" | "system";
  readonly prepared: PreparedConnection | null;
  readonly model: string;
  readonly voice: string;
  readonly speed: number;
  readonly language: string;
  readonly label: string;
}

interface PlaybackEvents {
  readonly length: number;
  readonly started: () => void;
  readonly observed: () => void;
}

interface PreparedAudioHandle {
  /** Legacy drivers start synchronously. Native players wait for an actual start event. */
  readonly reportsStart?: boolean;
  readonly kind: "stream" | "system";
  /** `tone` (0 deep … 1 bright) comes with the level when the player can measure it. */
  readonly play: (
    onLevel: (level: number, tone?: number) => void,
    events: PlaybackEvents,
  ) => Promise<void>;
  readonly stop: () => void;
  /** Smoothly lowers playback volume over `durationMs` while waiting for a sentence boundary yield. */
  readonly fadeOut?: (durationMs: number) => void;
  /** Characters known to have played so far, only when measured (never 0 as a guess). */
  readonly playedChars?: () => number | undefined;
}

interface QueuedEntry {
  readonly joinedAt: number;
  readonly enqueuedAtMs: number;
  synthRequestedAtMs: number | null;
  sentencePreempted: boolean;
  readonly item: NarrationItem;
  readonly effectiveText: string;
  backend: ResolvedTtsBackend;
  readonly lane: NarrationLane;
  fallbackReason: string | null;
  gated: boolean;
  readonly abort: AbortController;
  /** Aborted when single-GPU Kokoro prep yields to a higher-priority line; recreated on retry. */
  prepAbort: AbortController;
  synthesisReady: boolean;
  preparedPromise: Promise<PreparedAudioHandle> | null;
}

function ttsEngineKindOf(provider: ResolvedTtsBackend["provider"]): TtsEngineKind {
  switch (provider) {
    case "local-kokoro":
      return "kokoro";
    case "local":
      return "local";
    case "elevenlabs":
      return "elevenlabs";
    case "system":
      return "system";
  }
}

export interface NarrationQueueDrivers {
  readonly playbackStartMs?: number;
  readonly playbackCompletionMs?: number;
  /** Cap (ms, <= `YIELD_FADE_MS`) for sentence-boundary yield fade before interrupting active speech. */
  readonly yieldFadeMs?: number;
  readonly startStreamSynthesis: (
    prepared: PreparedConnection,
    provider: SpeechSynthesisProvider,
    payload: {
      readonly text: string;
      readonly model: string;
      readonly voice: string;
      readonly speed: number;
      readonly language: string;
    },
    signal: AbortSignal,
  ) => Promise<{ readonly url: string }>;
  /** Free local Kokoro: a whole WAV clip, with `revoke` to free its object URL afterwards. */
  readonly synthesizeLocalKokoro: (
    payload: { readonly text: string; readonly voice: string; readonly speed: number },
    signal: AbortSignal,
  ) => Promise<{
    readonly url: string;
    readonly verifiedLocal?: boolean;
    readonly revoke?: () => void;
  }>;
  readonly probeLocalKokoro: () => Promise<{ readonly available: boolean }>;
  readonly createStreamPlayer: (
    url: string,
    speed: number,
    volume: number,
    scope: PlaybackScope,
  ) => PreparedAudioHandle;
  readonly createSystemPlayer: (
    text: string,
    voice: string,
    speed: number,
    language: string,
    volume: number,
    scope: PlaybackScope,
  ) => PreparedAudioHandle;
  readonly playChime: (tone: "switch" | "alert" | "ready") => void;
  readonly resolveConnection: (environmentId: EnvironmentId) => PreparedConnection | null;
}

export function playSoftVoiceChime(tone: "switch" | "alert" | "ready"): void {
  try {
    if (typeof window === "undefined" || typeof AudioContext === "undefined") return;
    const ctx = new AudioContext();
    const now = ctx.currentTime;
    const notes =
      tone === "alert"
        ? [587.33, 880] // D5 -> A5 gentle prompt
        : tone === "ready"
          ? [523.25, 659.25] // C5 -> E5 soft chime
          : [440, 554.37]; // A4 -> C#5 speaker handoff

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.085);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.055, now + idx * 0.085 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.085 + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.085);
      osc.stop(now + idx * 0.085 + 0.16);
    });
    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 500);
  } catch {
    // AudioContext blocked before gesture or unsupported.
  }
}

function defaultStreamPlayer(
  url: string,
  speed: number,
  volume: number,
  scope: PlaybackScope,
): PreparedAudioHandle {
  const audio = new Audio();
  audio.crossOrigin = "anonymous";
  audio.src = url;
  audio.defaultPlaybackRate = speed;
  audio.playbackRate = speed;
  audio.volume = volume;
  const loudness = connectMediaElement(audio, {
    enabled: useVoiceModeStore.getState().settings.voiceLoudnessBoost,
  });
  let stopLevels: (() => void) | null = null;
  let stopReference: ReturnType<typeof beginPlaybackReference>;
  let settle: (() => void) | null = null;
  let fadeTimer: ReturnType<typeof setInterval> | null = null;
  let length = 0;
  let heard: number | undefined;
  const clearFade = () => {
    if (fadeTimer === null) return;
    clearInterval(fadeTimer);
    fadeTimer = null;
  };
  const playedChars = () => {
    if (length && audio.currentTime > 0) {
      // currentTime is media time, already adjusted for the element's playback rate.
      const estimate =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? (audio.currentTime / audio.duration) * length
          : audio.currentTime * 14;
      heard = Math.max(heard ?? 0, Math.min(length, Math.floor(estimate)));
    }
    return heard;
  };
  const cleanup = (interrupted: boolean) => {
    clearFade();
    audio.onplaying = audio.onwaiting = audio.ontimeupdate = audio.onended = audio.onerror = null;
    stopReference?.(interrupted);
    stopReference = undefined;
    stopLevels?.();
    stopLevels = null;
    loudness.disconnect();
  };
  return {
    kind: "stream",
    reportsStart: true,
    playedChars,
    fadeOut: (durationMs) => {
      if (fadeTimer !== null) return;
      const startVol = audio.volume;
      if (startVol <= 0 || durationMs <= 0) {
        audio.volume = 0;
        return;
      }
      const steps = Math.max(1, Math.min(10, Math.round(durationMs / 40)));
      const stepMs = Math.max(10, Math.floor(durationMs / steps));
      let step = 0;
      fadeTimer = setInterval(() => {
        step++;
        audio.volume = Math.max(0, startVol * (1 - step / steps));
        if (step >= steps) clearFade();
      }, stepMs);
    },
    play: (onLevel, events) =>
      new Promise<void>((resolve, reject) => {
        settle = resolve;
        stopLevels = playbackLevelsAndTone(audio, (level, tone) => {
          if (level > 0) events.observed();
          onLevel(level, tone);
        });
        audio.onplaying = () => {
          length = events.length;
          events.started();
          stopReference?.();
          stopReference = beginPlaybackReference(scope, audio);
        };
        audio.ontimeupdate = () => {
          if (audio.currentTime > 0) events.observed();
        };
        audio.onwaiting = () => stopReference?.();
        audio.onended = () => {
          cleanup(false);
          onLevel(0);
          resolve();
        };
        audio.onerror = () => reject(new Error("Could not play generated voice audio."));
        void audio.play().catch(reject);
      }),
    stop: () => {
      playedChars();
      length = 0;
      cleanup(true);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      settle?.();
      settle = null;
    },
  };
}

function defaultSystemPlayer(
  text: string,
  voice: string,
  speed: number,
  language: string,
  volume: number,
  scope: PlaybackScope,
): PreparedAudioHandle {
  let stopReference: ReturnType<typeof beginPlaybackReference>;
  let done: (() => void) | null = null;
  let utterance: SpeechSynthesisUtterance | null = null;
  let levelTimer: number | null = null;
  let heard = 0;

  return {
    kind: "system",
    reportsStart: true,
    playedChars: () => (heard > 0 ? heard : undefined),
    play: (onLevel, events) =>
      new Promise<void>((resolve, reject) => {
        if (typeof window === "undefined" || !("speechSynthesis" in window)) {
          reject(new Error("System speech synthesis is unavailable."));
          return;
        }
        done = resolve;
        const synth = window.speechSynthesis;
        const nextUtterance = new SpeechSynthesisUtterance(text);
        utterance = nextUtterance;
        nextUtterance.rate = speed;
        nextUtterance.volume = volume;
        if (language && language !== "auto") nextUtterance.lang = language;
        if (voice) {
          const match = synth.getVoices().find((v) => v.voiceURI === voice || v.name === voice);
          if (match) nextUtterance.voice = match;
        }

        const cleanup = () => {
          if (levelTimer !== null) {
            window.clearInterval(levelTimer);
            levelTimer = null;
          }
          onLevel(0);
        };
        nextUtterance.onstart = () => {
          events.started();
          stopReference = beginPlaybackReference(scope);
          // System has no PCM. The orb's synthetic pulse is never audio evidence.
          let tick = 0;
          levelTimer = window.setInterval(() => {
            tick++;
            onLevel(
              0.28 + 0.22 * Math.abs(Math.sin(tick * 0.7)),
              NEUTRAL_VOICE_TONE + 0.12 * Math.sin(tick * 0.13),
            );
          }, 70);
        };
        nextUtterance.onboundary = (event) => {
          if (event.charIndex > heard) heard = event.charIndex;
          events.observed();
        };
        nextUtterance.onend = () => {
          stopReference?.(false);
          cleanup();
          resolve();
        };
        nextUtterance.onerror = () => reject(new Error("System speech failed."));
        synth.resume();
        synth.speak(nextUtterance);
      }),
    stop: () => {
      if (levelTimer !== null) {
        window.clearInterval(levelTimer);
        levelTimer = null;
      }
      stopReference?.();
      if (utterance) {
        utterance.onstart = null;
        utterance.onboundary = null;
        utterance.onend = null;
        utterance.onerror = null;
      }
      if (utterance && typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      done?.();
      done = null;
    },
  };
}

const DEFAULT_DRIVERS: NarrationQueueDrivers = {
  startStreamSynthesis: (prepared, provider, payload, signal) =>
    runEnvironmentSpeech(startSpeechSynthesis(prepared, provider, payload), { signal }),
  synthesizeLocalKokoro: async (payload, signal) => {
    let verifiedLocal = false;
    const blob = await synthesizeLocalKokoroWav({
      ...payload,
      signal,
      onSourceVerified: () => {
        verifiedLocal = true;
      },
    });
    const url = URL.createObjectURL(blob);
    return { url, verifiedLocal, revoke: () => URL.revokeObjectURL(url) };
  },
  probeLocalKokoro: () => probeLocalKokoroTts(),
  createStreamPlayer: defaultStreamPlayer,
  createSystemPlayer: defaultSystemPlayer,
  playChime: playSoftVoiceChime,
  resolveConnection: readPreparedConnection,
};

/** After Kokoro fails, ask the local voice server this often whether it is back. */
export const KOKORO_REPROBE_MS = 5_000;

/**
 * True when narration should go to free local Kokoro: it is ready, and either the engine is
 * "Local" with no T3 model picked, or "Auto" with no explicit ElevenLabs or Local Read Aloud pick.
 */
export function prefersLocalKokoro(input: {
  readonly preferredProvider: VoiceTtsProvider;
  readonly preferredModel: string;
  readonly localKokoroAvailable: boolean;
  readonly readAloudProvider: string | undefined;
}): boolean {
  if (!input.localKokoroAvailable) return false;
  if (input.preferredProvider === "local") return !input.preferredModel;
  if (input.preferredProvider !== "auto") return false;
  return input.readAloudProvider !== "elevenlabs" && input.readAloudProvider !== "local";
}

/**
 * Resolves which TTS backend to use for a narration item based on Voice Mode settings,
 * per-thread voice overrides, T3's configured Read Aloud settings, and availability flags.
 */
export function resolveTtsBackend(input: {
  readonly environmentId: EnvironmentId;
  readonly threadKey: string;
  readonly preferredProvider: VoiceTtsProvider;
  readonly preferredModel: string;
  readonly preferredVoice: string;
  readonly speed: number;
  readonly perThreadVoiceId?: string;
  readonly elevenLabsKeyAvailable: boolean;
  readonly localModelInstalled: boolean;
  readonly installedLocalModelId?: string;
  /** The local voice server answered with Kokoro ready. */
  readonly localKokoroAvailable?: boolean;
  readonly resolveConnection: (environmentId: EnvironmentId) => PreparedConnection | null;
}): ResolvedTtsBackend {
  const clientSettings = getClientSettings();
  const readAloud = clientSettings?.readAloud;
  const language = clientSettings?.speechLanguage || "auto";
  const prepared =
    input.resolveConnection(input.environmentId) ??
    (readAloud?.environmentId ? input.resolveConnection(readAloud.environmentId) : null);

  if (
    prefersLocalKokoro({
      preferredProvider: input.preferredProvider,
      preferredModel: input.preferredModel,
      localKokoroAvailable: input.localKokoroAvailable === true,
      readAloudProvider: readAloud?.provider,
    })
  ) {
    // Kokoro runs on the local voice server, so it needs no T3 connection.
    return {
      provider: "local-kokoro",
      prepared: null,
      model: "kokoro",
      voice: kokoroVoiceOrDefault(input.perThreadVoiceId || input.preferredVoice),
      speed: input.speed,
      language,
      label: m(msg("Local Kokoro")),
    };
  }

  // A saved Kokoro voice (`am_eric`) means nothing to ElevenLabs or the System voice.
  const otherEngineVoice =
    [input.perThreadVoiceId, input.preferredVoice].find(
      (voice) => voice && !isKokoroVoiceId(voice),
    ) ?? "";

  let chosen: "local" | "elevenlabs" | "system";
  if (input.preferredProvider !== "auto") {
    chosen = input.preferredProvider;
  } else if (readAloud && (readAloud.provider === "elevenlabs" || readAloud.provider === "local")) {
    chosen = readAloud.provider;
  } else if (input.localModelInstalled) {
    chosen = "local";
  } else if (input.elevenLabsKeyAvailable) {
    chosen = "elevenlabs";
  } else {
    chosen = "system";
  }

  if (chosen !== "system" && !prepared) {
    chosen = "system";
  }

  if (chosen === "elevenlabs") {
    const model =
      input.preferredModel ||
      (readAloud?.provider === "elevenlabs" && readAloud.model
        ? readAloud.model
        : DEFAULT_ELEVENLABS_VOICE_MODEL);
    const voice =
      otherEngineVoice ||
      (readAloud?.provider === "elevenlabs" && readAloud.voice
        ? readAloud.voice
        : DEFAULT_ELEVENLABS_VOICE_ID);
    const shortModel =
      model === "eleven_v4_turbo"
        ? "ElevenLabs v4 Turbo"
        : model === "eleven_flash_v2_5"
          ? "ElevenLabs Flash"
          : model === "eleven_v4"
            ? "ElevenLabs v4"
            : "ElevenLabs";
    return {
      provider: "elevenlabs",
      prepared,
      model,
      voice,
      speed: input.speed,
      language,
      label: shortModel,
    };
  }

  if (chosen === "local") {
    const model =
      input.preferredModel ||
      (readAloud?.provider === "local" && readAloud.model
        ? readAloud.model
        : (input.installedLocalModelId ?? ""));
    // T3's own Kokoro model (the default when none is named) takes Kokoro voice ids.
    const takesKokoroVoices = !model || model.includes("kokoro");
    const voice =
      (takesKokoroVoices ? input.perThreadVoiceId || input.preferredVoice : otherEngineVoice) ||
      (readAloud?.provider === "local" ? readAloud.voice : "");
    return {
      provider: "local",
      prepared,
      model,
      voice,
      speed: input.speed,
      language,
      label: m(msg("Local TTS")),
    };
  }

  return {
    provider: "system",
    prepared: null,
    model: "",
    voice: otherEngineVoice || (readAloud?.provider === "system" ? readAloud.voice : ""),
    speed: input.speed,
    language,
    label: m(msg("System voice")),
  };
}

export class VoiceNarrationQueue {
  private readonly drivers: NarrationQueueDrivers;
  private readonly allowKokoroProbe: boolean;
  private kokoroReprobeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped on every Kokoro answer, so a probe that started before a newer one is ignored. */
  private kokoroGeneration = 0;
  private consecutiveKokoroTimeouts = 0;
  private probing: Promise<void> | null = null;
  private yieldPreparation: (() => void) | null = null;
  private yieldFadeTimer: ReturnType<typeof setTimeout> | null = null;
  private yieldFadeTarget: QueuedEntry | null = null;
  private readonly stages = new Set<(stage: NarrationStage) => void>();
  private queue: QueuedEntry[] = [];
  private activeEntry: QueuedEntry | null = null;
  private activeHandle: PreparedAudioHandle | null = null;
  private pumping = false;
  private lastSpokenThreadKey: string | null = null;
  private elevenLabsKeyAvailable = false;
  private localModelInstalled = false;
  private installedLocalModelId = "";
  private localKokoroAvailable = false;
  private catalogs: Partial<Record<"local" | "elevenlabs", SpeechSynthesisCatalog>> = {};
  private stopListeners = new Set<(threadKey: string | null) => void>();
  private lineEndListeners = new Set<(event: NarrationLineEnd) => void>();
  private finishActiveLine: ((interrupted: boolean, rawPlayed: number | undefined) => void) | null =
    null;
  private wakeWaitingPump: (() => void) | null = null;
  private nextId = 1;

  constructor(drivers: Partial<NarrationQueueDrivers> = {}) {
    this.drivers = { ...DEFAULT_DRIVERS, ...drivers };
    this.allowKokoroProbe = Boolean(drivers.probeLocalKokoro || typeof window !== "undefined");
    // Give synchronous capability overrides precedence. Never probe the network in a Node reader.
    if (this.allowKokoroProbe) {
      this.probing = Promise.resolve().then(() => {
        if (this.kokoroGeneration === 0) return this.probeKokoro();
      });
    }
  }

  onStage(listener: (stage: NarrationStage) => void): () => void {
    this.stages.add(listener);
    return () => this.stages.delete(listener);
  }

  private stage(entry: QueuedEntry, stage: NarrationStage["stage"]) {
    const detail: NarrationStage = {
      stage,
      atMs: performance.now(),
      lineId: entry.item.id,
      priorityLane: entry.lane,
      backend: entry.backend.provider,
      queueDepth: this.queue.length,
      fallbackReason: entry.fallbackReason,
    };
    // Reuse the recorder's consent, call, turn and work gates. Never copy speech into a stage.
    traceCall(entry.item.threadKey, "rt-narration", entry, JSON.stringify(detail));
    for (const listener of this.stages) {
      try {
        listener(detail);
      } catch {
        // The debugger cannot hold the speaker.
      }
    }
  }

  /** Subscribe to explicit stop/barge-in events (`null` means all threads stopped). */
  onStop(listener: (threadKey: string | null) => void): () => void {
    this.stopListeners.add(listener);
    return () => {
      this.stopListeners.delete(listener);
    };
  }

  private notifyStopped(threadKey: string | null): void {
    for (const listener of this.stopListeners) {
      listener(threadKey);
    }
  }

  /**
   * Subscribe to non-whisper lines after playback actually starts and either finishes or is
   * interrupted by `stopAll()` / `stopThread()`. Never fires for whispers or unplayed queued lines.
   */
  onLineEnd(listener: (event: NarrationLineEnd) => void): () => void {
    this.lineEndListeners.add(listener);
    return () => {
      this.lineEndListeners.delete(listener);
    };
  }

  private notifyLineEnd(event: NarrationLineEnd): void {
    for (const listener of this.lineEndListeners) {
      listener(event);
    }
  }

  setEnvironmentCapabilities(caps: {
    readonly elevenLabsKeyAvailable?: boolean;
    readonly localModelInstalled?: boolean;
    readonly installedLocalModelId?: string;
    readonly localCatalog?: SpeechSynthesisCatalog | null;
    readonly elevenLabsCatalog?: SpeechSynthesisCatalog | null;
    readonly localKokoroAvailable?: boolean;
  }): void {
    if (caps.elevenLabsKeyAvailable !== undefined) {
      this.elevenLabsKeyAvailable = caps.elevenLabsKeyAvailable;
    }
    if (caps.localKokoroAvailable !== undefined) {
      this.setLocalKokoroAvailable(caps.localKokoroAvailable);
    }
    if (caps.localCatalog !== undefined) {
      if (caps.localCatalog) {
        this.catalogs.local = caps.localCatalog;
        const installedModel = caps.localCatalog.models.find(
          (model) => model.install?.state === "installed",
        );
        this.localModelInstalled = installedModel !== undefined;
        this.installedLocalModelId = installedModel?.id ?? "";
      } else {
        delete this.catalogs.local;
      }
    }
    if (caps.elevenLabsCatalog !== undefined) {
      if (caps.elevenLabsCatalog) this.catalogs.elevenlabs = caps.elevenLabsCatalog;
      else delete this.catalogs.elevenlabs;
    }
    if (caps.localModelInstalled !== undefined) {
      this.localModelInstalled = caps.localModelInstalled;
    }
    if (caps.installedLocalModelId !== undefined) {
      this.installedLocalModelId = caps.installedLocalModelId;
    }
  }

  /**
   * True only while audio plays. A line still being made, or waiting for the user to finish, is
   * not speech yet, so the mic keeps its normal threshold and hears the user resume.
   */
  isSpeaking(): boolean {
    return this.activeHandle !== null;
  }

  enqueue(input: Omit<NarrationItem, "id">): boolean {
    const store = useVoiceModeStore.getState();
    const session = store.sessions[input.threadKey];
    if (!session) return false;
    const text = input.text.trim();
    if (!text) return false;
    const lane = priorityLane(input);
    const whisper = lane === "thinking_whisper";

    // Always update the thread's latest caption even when muted so captions stay helpful.
    // Thinking is excluded: this caption outlives playback and would read as a real reply.
    if (!whisper) store.patchSession(input.threadKey, { lastCaption: text });
    if (store.speakerMuted || session.muted) return false;

    if (whisper) {
      const replyPending = [this.activeEntry, ...this.queue].some(
        (entry) => entry?.item.threadKey === input.threadKey && !isWhisper(entry),
      );
      if (replyPending) return false;
      // Only the newest thought may wait, so whispers never lag behind the agent.
      this.dropQueuedWhispers(input.threadKey);
    } else {
      // A real reply never waits behind a whisper, whichever thread is whispering.
      this.cutWhispers(null);
    }

    // If startup probing ran before any call opened (so reprobe was skipped), probe promptly on
    // the first enqueued line so line 1 can still catch local Kokoro once it is ready.
    if (
      this.allowKokoroProbe &&
      !this.localKokoroAvailable &&
      !this.probing &&
      this.kokoroReprobeTimer === null
    ) {
      this.probing = this.probeKokoro();
    }

    const insertIndex = this.queue.findIndex(
      (next) => NARRATION_PRIORITY[next.lane] > NARRATION_PRIORITY[lane],
    );
    const position = insertIndex < 0 ? this.queue.length : insertIndex;
    const multiActive = store.sessionOrder.length > 1;
    const threadVoice = store.settings.perThreadVoice[input.threadKey]?.voiceId;
    const backend = this.resolveBackend(input);

    // No whisper can be active or queued here when `input` is a reply, so these are all replies.
    const speakerChanged =
      multiActive &&
      (this.lastSpokenThreadKey !== null || this.activeEntry !== null || this.queue.length > 0) &&
      (this.queue[position - 1]?.item.threadKey ??
        this.activeEntry?.item.threadKey ??
        this.lastSpokenThreadKey) !== input.threadKey;

    const shouldPrefixSpeaker =
      !whisper && (input.announceSpeaker ?? speakerChanged) && multiActive && !threadVoice;
    const shortTitle = input.threadTitle
      .replace(/^[^\p{L}\p{N}]+/u, "")
      .trim()
      .slice(0, 42);
    const effectiveText = shouldPrefixSpeaker && shortTitle ? `In ${shortTitle}: ${text}` : text;

    const entry: QueuedEntry = {
      joinedAt: session.joinedAt,
      enqueuedAtMs: performance.now(),
      synthRequestedAtMs: null,
      sentencePreempted: false,
      item: { ...input, id: `vn-${this.nextId++}`, text, ...(whisper ? { kind: "whisper" } : {}) },
      lane,
      gated: false,
      fallbackReason: null,
      effectiveText,
      backend,
      abort: new AbortController(),
      prepAbort: new AbortController(),
      synthesisReady: false,
      preparedPromise: null,
    };

    const insertedAt = this.insertByPriority(entry, false);
    // If a lower-priority lookahead was still hitting single-GPU Kokoro, abort it so this
    // higher-priority entry does not race it on the GPU.
    const displaced = this.queue[insertedAt + 1];
    if (displaced && NARRATION_PRIORITY[lane] < NARRATION_PRIORITY[displaced.lane]) {
      this.cancelInFlightKokoroPrep(displaced);
    }
    traceVoice("queued", entry);
    this.stage(entry, "queued");
    if (userIsTalking()) this.enterGate(entry);
    const active = this.activeEntry;
    if (active && NARRATION_PRIORITY[lane] < NARRATION_PRIORITY[active.lane]) {
      // A line still synthesizing can yield its place without losing the clip. Once
      // playing, only the user or a higher-priority reply can preempt active speech.
      if (!this.activeHandle) {
        this.cancelInFlightKokoroPrep(active);
        this.insertByPriority(active, true);
        this.activeEntry = null;
        this.yieldPreparation?.();
      } else if (lane === "user_hold") {
        this.interruptActive();
      } else if (entry.item.yieldAfterSentence) {
        entry.sentencePreempted = true;
        this.scheduleYieldAfterSentence(active);
      } else if (lane === "helper_reply") {
        entry.sentencePreempted = true;
        this.interruptActive();
      }
    }

    this.syncCounts();
    this.prefetchLookahead();
    void this.pump();
    return true;
  }

  /**
   * Lets the currently playing sentence finish cleanly if it ends within `fadeMs` (default 400 ms),
   * or fades and interrupts it at that deadline so higher-priority speech never waits behind chatter.
   */
  yieldAfterSentence(fadeMs?: number): boolean {
    if (!this.activeEntry || !this.activeHandle) return false;
    this.scheduleYieldAfterSentence(this.activeEntry, fadeMs);
    return true;
  }

  private insertByPriority(entry: QueuedEntry, beforeSameLane: boolean): number {
    const entryPriority = NARRATION_PRIORITY[entry.lane];
    const index = this.queue.findIndex((next) =>
      beforeSameLane
        ? NARRATION_PRIORITY[next.lane] >= entryPriority
        : NARRATION_PRIORITY[next.lane] > entryPriority,
    );
    const position = index < 0 ? this.queue.length : index;
    this.queue.splice(position, 0, entry);
    return position;
  }

  /** Aborts an in-flight local Kokoro HTTP request so single-GPU Kokoro never races itself. */
  private cancelInFlightKokoroPrep(entry: QueuedEntry): void {
    if (
      !entry.preparedPromise ||
      entry.synthesisReady ||
      entry.backend.provider !== "local-kokoro"
    ) {
      return;
    }
    entry.prepAbort.abort(new DOMException("Kokoro preparation yielded.", "AbortError"));
    entry.prepAbort = new AbortController();
    entry.preparedPromise = null;
  }

  private clearYieldFadeTimer(): void {
    if (this.yieldFadeTimer !== null) {
      clearTimeout(this.yieldFadeTimer);
      this.yieldFadeTimer = null;
    }
    this.yieldFadeTarget = null;
  }

  private scheduleYieldAfterSentence(target: QueuedEntry, fadeMs?: number): void {
    if (this.yieldFadeTarget === target && this.yieldFadeTimer !== null) return;
    this.clearYieldFadeTimer();
    const limitMs = Math.max(
      0,
      Math.min(YIELD_FADE_MS, fadeMs ?? this.drivers.yieldFadeMs ?? YIELD_FADE_MS),
    );
    if (limitMs === 0) {
      if (this.activeEntry === target && this.activeHandle) this.interruptActive();
      return;
    }
    this.yieldFadeTarget = target;
    this.activeHandle?.fadeOut?.(limitMs);
    this.yieldFadeTimer = setTimeout(() => {
      this.clearYieldFadeTimer();
      if (this.activeEntry === target && this.activeHandle) {
        this.interruptActive();
      }
    }, limitMs);
  }

  private enterGate(entry: QueuedEntry) {
    if (entry.gated) return;
    entry.gated = true;
    this.stage(entry, "speech_gate_entered");
  }

  private interruptActive() {
    this.clearYieldFadeTimer();
    const finish = this.finishActiveLine;
    this.finishActiveLine = null;
    const rawPlayed = this.activeHandle?.playedChars?.();
    this.activeEntry?.abort.abort();
    this.activeEntry = null;
    this.activeHandle?.stop();
    this.activeHandle = null;
    this.yieldPreparation?.();
    finish?.(true, rawPlayed);
  }

  /** Cancels everything currently playing or queued (used for barge-in, mute, or end call). */
  stopAll(): void {
    for (const queued of this.queue) {
      queued.abort.abort();
    }
    this.queue = [];
    this.interruptActive();
    this.wakeWaitingPump?.();
    useVoiceModeStore.getState().setSpeakingState({
      speakingThreadKey: null,
      speakingKind: null,
      speakingHelper: false,
      speakingCaption: null,
      speakingLevel: 0,
      queuedSpeechCount: 0,
    });
    this.notifyStopped(null);
  }

  /** Cancels queued and active speech for one specific thread (e.g. per-thread mute or leave). */
  stopThread(threadKey: string): void {
    const remaining: QueuedEntry[] = [];
    for (const entry of this.queue) {
      if (entry.item.threadKey === threadKey) entry.abort.abort();
      else remaining.push(entry);
    }
    this.queue = remaining;
    if (this.activeEntry?.item.threadKey === threadKey) this.interruptActive();
    this.wakeWaitingPump?.();
    this.syncCounts();
    this.notifyStopped(threadKey);
    if (useVoiceModeStore.getState().sessionOrder.length === 0) this.cancelKokoroReprobe();
  }

  /**
   * Cuts off this thread's whispers so its real reply can start at once. Unlike `stopThread` this
   * never fires `onStop`, which would mark the reply that is about to speak as interrupted.
   */
  stopWhispersForThread(threadKey: string): void {
    this.cutWhispers(threadKey);
  }

  /** Drops queued whispers for `threadKey`, or for every thread when `null`. */
  private dropQueuedWhispers(threadKey: string | null): void {
    this.queue = this.queue.filter((entry) => {
      if (!isWhisper(entry) || (threadKey !== null && entry.item.threadKey !== threadKey)) {
        return true;
      }
      entry.abort.abort();
      return false;
    });
    this.syncCounts();
  }

  private cutWhispers(threadKey: string | null): void {
    this.dropQueuedWhispers(threadKey);
    const active = this.activeEntry;
    if (!active || !isWhisper(active)) return;
    if (threadKey !== null && active.item.threadKey !== threadKey) return;
    this.interruptActive();
    useVoiceModeStore.getState().setSpeakingState({
      speakingThreadKey: null,
      speakingKind: null,
      speakingHelper: false,
      speakingCaption: null,
      speakingLevel: 0,
    });
  }

  /** The backend for one item from the latest settings and what this machine can do now. */
  private resolveBackend(
    item: Pick<NarrationItem, "environmentId" | "threadKey" | "speaker">,
    allowKokoro = true,
  ): ResolvedTtsBackend {
    const settings = useVoiceModeStore.getState().settings;
    const threadVoice = settings.perThreadVoice[item.threadKey]?.voiceId;
    const backend = resolveTtsBackend({
      environmentId: item.environmentId,
      threadKey: item.threadKey,
      preferredProvider: settings.ttsProvider,
      preferredModel: settings.ttsModel,
      preferredVoice: settings.ttsVoice,
      speed: settings.ttsSpeed,
      ...(threadVoice ? { perThreadVoiceId: threadVoice } : {}),
      elevenLabsKeyAvailable: this.elevenLabsKeyAvailable,
      localModelInstalled: this.localModelInstalled,
      ...(this.installedLocalModelId ? { installedLocalModelId: this.installedLocalModelId } : {}),
      localKokoroAvailable: allowKokoro && this.localKokoroAvailable,
      resolveConnection: this.drivers.resolveConnection,
    });
    const sources = {
      catalogs: this.catalogs,
      systemVoices: () =>
        typeof window !== "undefined" && "speechSynthesis" in window
          ? window.speechSynthesis.getVoices()
          : [],
    };
    const call =
      threadVoice || settings.ttsVoice ? backend : this.callBackend(backend, item, sources);
    return item.speaker === "helper"
      ? fastHelperBackend(call, settings.fastHelperVoice, sources)
      : call;
  }

  /** With no voice picked by the user, each call speaks in its own automatic voice. */
  private callBackend(
    backend: ResolvedTtsBackend,
    item: Pick<NarrationItem, "threadKey">,
    sources: HelperVoiceSources,
  ): ResolvedTtsBackend {
    const store = useVoiceModeStore.getState();
    const look = store.sessions[item.threadKey]?.look;
    if (!look) return backend;
    const taken = store.sessionOrder.flatMap((key) => {
      if (key === item.threadKey) return [];
      const own = store.settings.perThreadVoice[key]?.voiceId;
      const auto = store.sessions[key]?.look?.voice?.id;
      return own ? [own] : auto ? [auto] : [];
    });
    // The helper voice the user picked stays the helper's.
    if (store.settings.fastConversation && store.settings.fastHelperVoice) {
      taken.push(store.settings.fastHelperVoice);
    }
    const picked = callVoiceBackend(
      backend,
      { seq: look.seq, ...(look.voice ? { voice: look.voice } : {}), avoid: taken },
      sources,
    );
    if (picked.voice && picked.voice.id !== look.voice?.id) {
      store.patchSession(item.threadKey, { look: { ...look, voice: picked.voice } });
    }
    return picked.backend;
  }

  private syncCounts(): void {
    useVoiceModeStore.getState().setSpeakingState({
      queuedSpeechCount: this.queue.length,
    });
  }

  private prepareEntry(entry: QueuedEntry): Promise<PreparedAudioHandle> {
    if (entry.preparedPromise) return entry.preparedPromise;

    entry.preparedPromise = this.synthesize(entry);
    // Prevent unhandled rejection warnings if aborted while prefetched.
    entry.preparedPromise.catch(() => {});
    return entry.preparedPromise;
  }

  private async synthesize(entry: QueuedEntry) {
    const prepSignal = entry.prepAbort.signal;
    const { settings } = useVoiceModeStore.getState();
    if (
      this.probing &&
      prefersLocalKokoro({
        preferredProvider: settings.ttsProvider,
        preferredModel: settings.ttsModel,
        localKokoroAvailable: true,
        readAloudProvider: getClientSettings()?.readAloud?.provider,
      })
    ) {
      // A slow/offline config endpoint must not add its entire timeout to the first word.
      const grace = Promise.withResolvers<void>();
      const timer = setTimeout(grace.resolve, 350);
      await Promise.race([this.probing, grace.promise]);
      clearTimeout(timer);
      entry.abort.signal.throwIfAborted();
      prepSignal.throwIfAborted();
    }
    const backend = this.resolveBackend(entry.item);
    entry.backend = backend;
    if (!isWhisper(entry)) traceCall(entry.item.threadKey, "synthesis", entry);
    entry.synthRequestedAtMs ??= performance.now();
    this.stage(entry, "synthesis_requested");
    const handle = await (backend.provider === "local-kokoro"
      ? this.prepareLocalKokoroOrFallback(entry, backend, prepSignal)
      : this.prepareWithBackend(entry, backend, prepSignal));
    if (!entry.abort.signal.aborted && !prepSignal.aborted) {
      entry.synthesisReady = true;
      this.stage(entry, "synthesis_ready");
    }
    return handle;
  }

  /** Free local Kokoro first; if the local voice server fails, the next ready engine speaks. */
  private async prepareLocalKokoroOrFallback(
    entry: QueuedEntry,
    backend: ResolvedTtsBackend,
    prepSignal: AbortSignal,
  ): Promise<PreparedAudioHandle> {
    try {
      const handle = await this.prepareLocalKokoro(entry, backend, prepSignal);
      this.consecutiveKokoroTimeouts = 0;
      return handle;
    } catch (error) {
      if (entry.abort.signal.aborted || prepSignal.aborted) throw error;
      const isTimeout = error instanceof DOMException && error.name === "TimeoutError";
      if (isTimeout) {
        // Keep Kokoro available after a single timeout (GPU cold-clock / busy worker); disable
        // only after two consecutive timeouts so one slow sentence never traps the call on SAPI.
        this.consecutiveKokoroTimeouts += 1;
        if (this.consecutiveKokoroTimeouts >= 2) {
          this.setLocalKokoroAvailable(false);
        }
      } else {
        this.consecutiveKokoroTimeouts = 0;
        // The local voice server stopped or turned its voice off: use the next engine from now on.
        this.setLocalKokoroAvailable(false);
      }
      const fallback = this.resolveBackend(entry.item, false);
      entry.backend = fallback;
      entry.fallbackReason = isTimeout ? "kokoro_timeout" : "kokoro_unavailable";
      const reason = error instanceof Error ? error.message : "Local voice unavailable.";
      useVoiceModeStore.getState().patchSession(entry.item.threadKey, {
        lastError: `${backend.label} fell back to ${fallback.label}: ${reason}`,
      });
      return this.prepareWithBackend(entry, fallback, prepSignal, false);
    }
  }

  /** While Voice Mode is on, an unavailable Kokoro is asked again until the server answers. */
  private setLocalKokoroAvailable(available: boolean): void {
    this.kokoroGeneration += 1;
    this.probing = null;
    this.localKokoroAvailable = available;
    if (available) this.consecutiveKokoroTimeouts = 0;
    if (available || useVoiceModeStore.getState().sessionOrder.length === 0) {
      this.cancelKokoroReprobe();
    } else {
      this.scheduleKokoroReprobe();
    }
  }

  private cancelKokoroReprobe(): void {
    if (this.kokoroReprobeTimer === null) return;
    clearTimeout(this.kokoroReprobeTimer);
    this.kokoroReprobeTimer = null;
  }

  private async probeKokoro() {
    const generation = this.kokoroGeneration;
    const status = await this.drivers.probeLocalKokoro().catch(() => ({ available: false }));
    if (generation === this.kokoroGeneration) this.setLocalKokoroAvailable(status.available);
  }

  private scheduleKokoroReprobe(): void {
    if (this.kokoroReprobeTimer !== null) return;
    this.kokoroReprobeTimer = setTimeout(() => {
      this.kokoroReprobeTimer = null;
      if (this.localKokoroAvailable) return;
      if (useVoiceModeStore.getState().sessionOrder.length === 0) return;
      this.probing = this.probeKokoro();
    }, KOKORO_REPROBE_MS);
  }

  /** Kokoro sends a whole WAV clip; its object URL is freed once it ends, stops, or is dropped. */
  private async prepareLocalKokoro(
    entry: QueuedEntry,
    backend: ResolvedTtsBackend,
    prepSignal: AbortSignal,
  ): Promise<PreparedAudioHandle> {
    const { effectiveText, abort } = entry;
    const whisper = isWhisper(entry);
    const synthesisSignal = AbortSignal.any([abort.signal, prepSignal]);
    const started = await this.drivers.synthesizeLocalKokoro(
      { text: effectiveText, voice: backend.voice, speed: backend.speed },
      synthesisSignal,
    );
    let revoked = false;
    const revoke = () => {
      if (revoked) return;
      revoked = true;
      abort.signal.removeEventListener("abort", revoke);
      started.revoke?.();
    };
    if (abort.signal.aborted || prepSignal.aborted) {
      revoke();
      throw new Error("Narration was stopped before it played.");
    }
    // A queued clip dropped by barge-in or mute is never played, so free it on abort too.
    abort.signal.addEventListener("abort", revoke, { once: true });
    // Kokoro already applied the speed, so only a whisper plays a little faster.
    const inner = this.drivers.createStreamPlayer(
      started.url,
      whisper ? WHISPER_RATE_MULTIPLIER : 1,
      whisper ? WHISPER_VOLUME : 1,
      {
        threadKey: entry.item.threadKey,
        joinedAt: entry.joinedAt,
        local: !whisper && started.verifiedLocal === true && started.url.startsWith("blob:"),
      },
    );
    return {
      kind: inner.kind,
      reportsStart: inner.reportsStart === true,
      ...(inner.fadeOut ? { fadeOut: inner.fadeOut } : {}),
      ...(inner.playedChars ? { playedChars: inner.playedChars } : {}),
      play: (onLevel, events) => inner.play(onLevel, events).finally(revoke),
      stop: () => {
        inner.stop();
        revoke();
      },
    };
  }

  private async prepareWithBackend(
    entry: QueuedEntry,
    backend: ResolvedTtsBackend,
    prepSignal: AbortSignal = entry.prepAbort.signal,
    tryKokoroOnFailure = true,
  ): Promise<PreparedAudioHandle> {
    const { effectiveText, abort } = entry;
    const whisper = isWhisper(entry);
    const volume = whisper ? WHISPER_VOLUME : 1;
    const scope = {
      threadKey: entry.item.threadKey,
      joinedAt: entry.joinedAt,
      local:
        !whisper &&
        backend.provider === "local" &&
        backend.prepared?.environmentId === entry.item.environmentId &&
        backend.prepared.target?._tag === "PrimaryConnectionTarget",
    };
    const rateFor = (speed: number) =>
      whisper ? Math.min(MAX_PLAYBACK_RATE, speed * WHISPER_RATE_MULTIPLIER) : speed;
    if (backend.provider === "system" || backend.provider === "local-kokoro" || !backend.prepared) {
      return this.drivers.createSystemPlayer(
        effectiveText,
        backend.voice,
        rateFor(backend.speed),
        backend.language,
        volume,
        scope,
      );
    }
    try {
      const started = await this.drivers.startStreamSynthesis(
        backend.prepared,
        backend.provider,
        {
          text: effectiveText,
          model: backend.model,
          voice: backend.voice,
          speed: backend.speed,
          language: backend.language,
        },
        abort.signal,
      );
      const catalog = this.catalogs[backend.provider];
      const playbackRate =
        catalog && speechSpeedAppliedByProvider(catalog, backend.model) ? 1 : backend.speed;
      const origin = scope.local && loopbackOrigin(backend.prepared.httpBaseUrl);
      const local = !!origin && started.url.split("?")[0] === origin + SPEECH_SYNTHESIS_AUDIO_PATH;
      return this.drivers.createStreamPlayer(started.url, rateFor(playbackRate), volume, {
        ...scope,
        local,
      });
    } catch (error) {
      if (abort.signal.aborted) throw error;
      if (tryKokoroOnFailure && this.localKokoroAvailable) {
        const settings = useVoiceModeStore.getState().settings;
        const threadVoice = settings.perThreadVoice[entry.item.threadKey]?.voiceId;
        const kokoroBackend: ResolvedTtsBackend = {
          provider: "local-kokoro",
          prepared: null,
          model: "kokoro",
          voice: kokoroVoiceOrDefault(threadVoice || settings.ttsVoice),
          speed: backend.speed,
          language: backend.language,
          label: m(msg("Local Kokoro")),
        };
        try {
          const handle = await this.prepareLocalKokoro(entry, kokoroBackend, prepSignal);
          this.consecutiveKokoroTimeouts = 0;
          entry.backend = kokoroBackend;
          entry.fallbackReason = "stream_synthesis_failed";
          return handle;
        } catch (kokoroError) {
          if (abort.signal.aborted || prepSignal.aborted) throw kokoroError;
        }
      }
      entry.backend = { ...backend, provider: "system", label: m(msg("System voice")) };
      entry.fallbackReason = "stream_synthesis_failed";
      // Graceful instant fallback to System voice so the user never gets stuck in silence.
      const reason = error instanceof Error ? error.message : "Voice synthesis unavailable.";
      useVoiceModeStore.getState().patchSession(entry.item.threadKey, {
        lastError: `${backend.label} fell back to System voice: ${reason}`,
      });
      return this.drivers.createSystemPlayer(
        effectiveText,
        "",
        rateFor(backend.speed),
        backend.language,
        volume,
        scope,
      );
    }
  }

  /**
   * Pre-synthesizes the next 1 queued sentence in parallel while current audio plays. A waiting
   * whisper is skipped: a newer thought usually replaces it, which would waste paid synthesis.
   */
  private prefetchLookahead(): void {
    const next = this.queue[0];
    if (next && !isWhisper(next) && !next.preparedPromise && !next.abort.signal.aborted) {
      void this.prepareEntry(next);
    }
  }

  /** Resolves once the user stops talking, or when a stop clears the queue. */
  private waitForUserToFinish(): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        unsubscribe();
        if (this.wakeWaitingPump === wake) this.wakeWaitingPump = null;
        resolve();
      };
      const unsubscribe = useVoiceModeStore.subscribe(() => {
        if (!userIsTalking()) wake();
      });
      this.wakeWaitingPump = wake;
      if (!userIsTalking()) wake();
    });
  }

  private async playEntry(entry: QueuedEntry, handle: PreparedAudioHandle) {
    const { item, abort, effectiveText } = entry;
    const deadline = Promise.withResolvers<void>();
    const cancel = () => deadline.resolve();
    abort.signal.addEventListener("abort", cancel, { once: true });
    let started = false;
    let observed = false;
    let ended = false;
    const prefix = effectiveText.length - item.text.length;
    const progress = (raw: number | undefined) =>
      raw === undefined ? undefined : Math.min(item.text.length, Math.max(0, raw - prefix));
    const finish = (interrupted: boolean, rawPlayed?: number, failure?: Error) => {
      if (ended) return;
      ended = true;
      this.finishActiveLine = null;
      const playedChars = progress(rawPlayed);
      if (started && !isWhisper(entry)) {
        this.notifyLineEnd({
          threadKey: item.threadKey,
          threadTitle: item.threadTitle,
          speaker: item.speaker ?? "thread",
          text: item.text,
          interrupted,
          playedChars,
        });
      }
      item.onSettled?.(interrupted, playedChars, failure);
      this.stage(entry, "player_ended");
      traceVoice(interrupted ? "failed" : "end", entry, rawPlayed);
    };
    this.finishActiveLine = finish;
    const timeout = () => {
      entry.fallbackReason = started ? "playback_stalled" : "playback_start_timeout";
      deadline.reject(new Error(entry.fallbackReason));
    };
    let timer = setTimeout(timeout, this.drivers.playbackStartMs ?? 2_500);
    const events: PlaybackEvents = {
      length: effectiveText.length,
      started: () => {
        if (started || ended) return;
        started = true;
        clearTimeout(timer);
        // Allow slow voices and punctuation plus five seconds of slack. Rebuffering
        // must never restart this deadline.
        const budget = 5_000 + (effectiveText.length * 150) / Math.max(0.5, entry.backend.speed);
        timer = setTimeout(timeout, this.drivers.playbackCompletionMs ?? Math.min(180_000, budget));
        if (!isWhisper(entry)) {
          this.lastSpokenThreadKey = item.threadKey;
          const debugTurnId = useAssistantDebugStore.getState().currentTurnId;
          if (debugTurnId) {
            const startedAtMs = performance.now();
            const queueWaitMs =
              entry.synthRequestedAtMs !== null
                ? Math.max(0, Math.round(entry.synthRequestedAtMs - entry.enqueuedAtMs))
                : 0;
            recordTurnLatency({
              turnId: debugTurnId,
              wait5TtsMs: Math.max(0, Math.round(startedAtMs - entry.enqueuedAtMs)),
              tts: {
                engine: ttsEngineKindOf(entry.backend.provider),
                priorityLane: entry.lane,
                queueWaitMs,
                ...(entry.sentencePreempted ? { sentencePreempted: true } : {}),
              },
            });
          }
        }
        traceVoice("play", entry);
        this.stage(entry, "player_started");
      },
      observed: () => {
        if (!started || ended) return;
        if (item.onProgress) {
          const chars = progress(handle.playedChars?.());
          if (chars !== undefined) item.onProgress(chars);
        }
        if (observed) return;
        observed = true;
        this.stage(entry, "first_audio_observed");
      },
    };
    try {
      this.stage(entry, "player_requested");
      if (!handle.reportsStart) events.started();
      const playing = handle.play((level, tone) => {
        if (this.activeEntry !== entry) return;
        const store = useVoiceModeStore.getState();
        const speakingTone = tone === undefined ? store.speakingTone : quantizeVoiceTone(tone);
        store.setSpeakingState(
          speakingTone === store.speakingTone
            ? { speakingLevel: level }
            : { speakingLevel: level, speakingTone },
        );
      }, events);
      await Promise.race([playing, deadline.promise]);
      if (!started && !abort.signal.aborted) throw new Error("Voice playback did not start.");
      finish(abort.signal.aborted, handle.playedChars?.());
    } catch {
      if (ended) return;
      entry.fallbackReason ??= "playback_failed";
      const played = handle.playedChars?.();
      handle.stop();
      // Preserve the measured prefix on a stall just as on a manual cutoff.
      if (started) abort.abort();
      finish(true, played, new Error("Voice playback failed."));
    } finally {
      if (this.yieldFadeTarget === entry) this.clearYieldFadeTimer();
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", cancel);
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0) {
        if (userIsTalking()) {
          // A thought is stale once the user has spoken, so only real lines wait.
          this.dropQueuedWhispers(null);
          if (this.queue.length === 0) break;
          for (const waiting of this.queue) this.enterGate(waiting);
          await this.waitForUserToFinish();
          continue;
        }
        const entry = this.queue.shift()!;
        this.syncCounts();

        const store = useVoiceModeStore.getState();
        const session = store.sessions[entry.item.threadKey];
        if (!session || session.muted || store.speakerMuted || entry.abort.signal.aborted) {
          // Frees a prefetched Kokoro clip that will never play.
          entry.abort.abort();
          continue;
        }

        this.activeEntry = entry;
        const whisper = isWhisper(entry);
        // Start lookahead synthesis for the next sentence immediately!
        this.prefetchLookahead();

        if (
          !whisper &&
          store.settings.speakerChimes &&
          store.sessionOrder.length > 1 &&
          this.lastSpokenThreadKey !== null &&
          this.lastSpokenThreadKey !== entry.item.threadKey
        ) {
          this.drivers.playChime("switch");
        }

        store.setSpeakingState({
          speakingThreadKey: entry.item.threadKey,
          speakingKind: whisper ? "whisper" : "reply",
          speakingHelper: entry.item.speaker === "helper",
          speakingCaption: entry.item.text,
          effectiveTtsLabel: entry.backend.label,
        });
        // A whispering thread is still thinking, so its phase stays as it is.
        if (!whisper) store.patchSession(entry.item.threadKey, { phase: "speaking" });

        try {
          const yielded = Promise.withResolvers<null>();
          this.yieldPreparation = () => yielded.resolve(null);
          const handle = await Promise.race([this.prepareEntry(entry), yielded.promise]);
          this.yieldPreparation = null;
          if (!handle || this.activeEntry !== entry) continue;
          this.enterGate(entry);
          if (this.activeEntry !== entry) continue;
          if (
            entry.abort.signal.aborted ||
            useVoiceModeStore.getState().speakerMuted ||
            useVoiceModeStore.getState().sessions[entry.item.threadKey]?.muted
          ) {
            handle.stop();
            continue;
          }
          if (userIsTalking()) {
            // The user began while this line was being made: it waits in priority order so a
            // higher-priority reply queued during the pause still plays first.
            this.activeEntry = null;
            if (whisper) {
              entry.abort.abort();
              handle.stop();
            } else {
              this.insertByPriority(entry, true);
            }
            this.syncCounts();
            useVoiceModeStore.getState().setSpeakingState({
              speakingThreadKey: null,
              speakingKind: null,
              speakingHelper: false,
              speakingCaption: null,
              speakingLevel: 0,
            });
            continue;
          }
          this.stage(entry, "speech_gate_released");
          useVoiceModeStore.getState().setSpeakingState({ effectiveTtsLabel: entry.backend.label });
          this.activeHandle = handle;
          await this.playEntry(entry, handle);
        } catch {
          if (!entry.abort.signal.aborted) {
            entry.item.onSettled?.(true, undefined, new Error("Voice preparation failed."));
          }
          traceVoice("failed", entry);
        } finally {
          this.yieldPreparation = null;
          if (this.activeEntry === entry) {
            this.activeHandle = null;
            this.activeEntry = null;
          }
          const latest = useVoiceModeStore.getState();
          const latestSession = latest.sessions[entry.item.threadKey];
          if (latestSession && latestSession.phase === "speaking") {
            // A line put back to wait for the user is not more to say yet.
            const hasMoreForThread = this.queue.some(
              (q) => q !== entry && q.item.threadKey === entry.item.threadKey,
            );
            if (!hasMoreForThread) {
              latest.patchSession(entry.item.threadKey, {
                phase: latest.micTargetKey === entry.item.threadKey ? "listening" : "watching",
              });
            }
          }
        }
      }
    } finally {
      this.pumping = false;
      if (this.activeEntry === null) {
        useVoiceModeStore.getState().setSpeakingState({
          speakingThreadKey: null,
          speakingKind: null,
          speakingHelper: false,
          speakingCaption: null,
          speakingLevel: 0,
          queuedSpeechCount: this.queue.length,
        });
      }
    }
  }
}

export const voiceNarrationQueue = new VoiceNarrationQueue();
