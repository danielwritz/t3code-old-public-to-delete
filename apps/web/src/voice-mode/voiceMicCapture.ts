// Fork-only: continuous hands-free VAD + Push-to-Talk 16 kHz PCM capture for Voice Mode.
// Reuses T3's `pcmWorklet.ts` (16 kHz mono resampler + level meter) and microphone priority order.
import { mSource as m, msg } from "gt-react";

import { chooseRecordingMicrophone } from "../speech/browserMicrophones";
import workletUrl from "../speech/pcmWorklet.ts?worker&url";
import { requestMicrophone } from "../speech/requestMicrophone";
import type { VoiceCaptureMode, VoiceVadSensitivity } from "./voiceModeStore";
import { attachEvaluationMic, noteStitched, observeMic } from "./recording/evaluation";
import { zeroCrossingTone } from "./voiceTone";

const SAMPLE_RATE = 16_000;
/** Keep 400 ms of rolling pre-speech PCM so the first syllable is never clipped when VAD opens. */
const PRE_ROLL_CHUNKS = 4;
const MIN_UTTERANCE_SAMPLES = Math.round(SAMPLE_RATE * 0.28);
/** The longest single clip Voice Mode sends (90 s); stitching never goes past it. */
export const MAX_UTTERANCE_SAMPLES = SAMPLE_RATE * 90;
/** Quiet kept after the last word so soft final consonants are never clipped. */
const TRAILING_SILENCE_KEEP_SAMPLES = Math.round(SAMPLE_RATE * 0.25);
/** A short breath between two stitched clips, so speech models hear a natural pause. */
const STITCH_GAP_MS = 180;
/** Room noise level the detector starts from (and goes back to on `reset`). */
const INITIAL_NOISE_FLOOR = 0.015;
/** Highest room noise the detector will learn; louder than this is treated as voice. */
const MAX_NOISE_FLOOR = 0.18;
/** How many recent chunks (100 ms each) the quietest-moment tracker looks back over: 5 s. */
const AMBIENT_WINDOW_CHUNKS = 50;
/** Share of the gap to the quietest recent moment the floor climbs per chunk (slow, ~3 s). */
const AMBIENT_RISE_RATE = 0.03;
/** Slow drift rate when idle ambient sound sits between `speechStart` and `adaptiveStart`. */
const AMBIENT_HIGH_RISE_RATE = 0.02;
const AMBIENT_HIGH_FALL_RATE = 0.04;
/** Live speech-to-text heard no new words for this long while sound kept the clip open. */
export const TRANSCRIPT_STALL_MS = 1_800;
/** Quiet after the last word at which the runtime may start speculative reply preparation. */
export const SPECULATIVE_PREP_SILENCE_MS = 500;

export type VoiceMicPausedReason = "typing";

/** Custom event dispatched on `window` whenever Call Helper mic auto-pauses or resumes. */
export const VOICE_MIC_PAUSED_EVENT = "t3:voice-mic-paused";

interface ElementLike {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  readonly readOnly?: boolean;
  readonly disabled?: boolean;
  readonly closest?: (selector: string) => unknown;
}

function asElementLike(target: unknown): ElementLike | null {
  return typeof target === "object" &&
    target !== null &&
    typeof (target as ElementLike).closest === "function"
    ? (target as ElementLike)
    : null;
}

/** True when `target` is inside an explicit card-note / Ask-back input (`[data-card-note-input]`). */
export function isCardNoteInputElement(target: unknown): boolean {
  const el = asElementLike(target);
  if (!el?.closest) return false;
  return el.closest('[data-card-note-input="true"], [data-card-note-input]') !== null;
}

/** True when `target` is an editable textarea, contenteditable host, or card-note input. */
export function isEditableTypingElement(target: unknown): boolean {
  const el = asElementLike(target);
  if (!el) return false;
  if (isCardNoteInputElement(el)) return true;
  if (el.tagName?.toUpperCase() === "TEXTAREA") return !el.readOnly && !el.disabled;
  if (el.isContentEditable === true) return true;
  return el.closest?.('[contenteditable]:not([contenteditable="false"])') != null;
}

/** True when the Windows Wispr Flow hold-to-dictate shortcut (`Ctrl+Win`) is pressed. */
export function isWisprShortcutEvent(
  event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "key">,
): boolean {
  if (event.ctrlKey && event.metaKey) return true;
  if (event.ctrlKey && (event.key === "Meta" || event.key === "OS")) return true;
  if (event.metaKey && event.key === "Control") return true;
  return false;
}

/** Live speech-to-text progress for the clip currently being captured. */
export interface VoiceLiveTranscriptProgress {
  readonly words: number;
  readonly revision: number;
}

/**
 * Speech-band check for one chunk from its zero-crossing tone (0 deep … 1 bright, -1 quiet).
 * Voices sit inside the band; mains hum reads as 0 and hiss or broadband noise reads as 1.
 */
export function isSpeechBandTone(reading: number): boolean {
  return reading > 0.02 && reading < 0.95;
}

export interface CapturedVoiceUtterance {
  readonly pcm16k: Float32Array<ArrayBuffer>;
  readonly sampleRate: number;
  readonly durationMs: number;
  /** Quiet the mic waited through after the last voiced sound, when a pause ended the clip. */
  readonly quietMs?: number;
}

export interface VadThresholds {
  readonly speechStart: number;
  readonly speechContinue: number;
  readonly bargeInStart: number;
}

export function vadThresholdsFor(sensitivity: VoiceVadSensitivity): VadThresholds {
  switch (sensitivity) {
    case "high":
      return { speechStart: 0.045, speechContinue: 0.025, bargeInStart: 0.14 };
    case "low":
      return { speechStart: 0.12, speechContinue: 0.065, bargeInStart: 0.24 };
    case "normal":
    default:
      return { speechStart: 0.075, speechContinue: 0.04, bargeInStart: 0.18 };
  }
}

export function concatFloat32Chunks(
  chunks: ReadonlyArray<Float32Array>,
): Float32Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Float32Array(new ArrayBuffer(total * 4));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Silent 16 kHz PCM lasting `gapMs`. */
export function silentVoiceSpacer(gapMs: number = STITCH_GAP_MS): Float32Array<ArrayBuffer> {
  const samples = Math.max(0, Math.round((gapMs / 1000) * SAMPLE_RATE));
  return new Float32Array(new ArrayBuffer(samples * 4));
}

/** True when two clips joined by a `gapMs` breath still fit in one clip. */
export function canStitchUtterances(
  first: CapturedVoiceUtterance,
  second: CapturedVoiceUtterance,
  gapMs: number = STITCH_GAP_MS,
): boolean {
  const gapSamples = Math.max(0, Math.round((gapMs / 1000) * SAMPLE_RATE));
  return first.pcm16k.length + gapSamples + second.pcm16k.length <= MAX_UTTERANCE_SAMPLES;
}

/** Joins two 16 kHz clips into one, with a `gapMs` silent breath between them. */
export function stitchVoiceUtterances(
  first: CapturedVoiceUtterance,
  second: CapturedVoiceUtterance,
  gapMs: number = STITCH_GAP_MS,
): CapturedVoiceUtterance {
  const pcm16k = concatFloat32Chunks([first.pcm16k, silentVoiceSpacer(gapMs), second.pcm16k]);
  const durationMs = Math.round((pcm16k.length / SAMPLE_RATE) * 1000);
  const joined = { pcm16k, sampleRate: SAMPLE_RATE, durationMs };
  noteStitched(joined, [first, second]);
  return joined;
}

export function chunkRmsLevel(chunk: Float32Array): number {
  if (chunk.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < chunk.length; i++) {
    const sample = chunk[i]!;
    sumSq += sample * sample;
  }
  return Math.min(1, Math.sqrt(sumSq / chunk.length) * 4);
}

/**
 * Pure VAD state machine (tested directly in unit tests).
 * Takes 100 ms 16 kHz PCM chunks and returns completed utterances + barge-in events.
 */
export class VoiceActivityDetector {
  private preRoll: Float32Array[] = [];
  private speechChunks: Float32Array[] = [];
  private speechSamples = 0;
  private inSpeech = false;
  private silenceMs = 0;
  /** Quiet chunks in a row at the end of the current speech. */
  private trailingSilentChunks = 0;
  private bargeInFrames = 0;
  private noiseFloor = INITIAL_NOISE_FLOOR;
  private idleFrames = 0;
  /** Levels of the most recent chunks heard while the agent was quiet (newest last). */
  private ambient: number[] = [];
  /** Voiced audio accumulated since the last live-STT word revision in this clip. */
  private voicedWithoutNewWordsMs = 0;
  private lastTranscriptRevision = -1;
  private lastTranscriptWords = 0;

  reset(): void {
    this.preRoll = [];
    this.speechChunks = [];
    this.speechSamples = 0;
    this.inSpeech = false;
    this.silenceMs = 0;
    this.trailingSilentChunks = 0;
    this.bargeInFrames = 0;
    this.idleFrames = 0;
    // A fresh mic (or a new room) learns its own noise again instead of keeping the old one.
    this.noiseFloor = INITIAL_NOISE_FLOOR;
    this.ambient = [];
    this.voicedWithoutNewWordsMs = 0;
    this.lastTranscriptRevision = -1;
    this.lastTranscriptWords = 0;
  }

  get isSpeaking(): boolean {
    return this.inSpeech;
  }

  /** The room noise level the detector has learned (for tests and the debugger). */
  get learnedNoiseFloor(): number {
    return this.noiseFloor;
  }

  private resetSpeechTracking(): void {
    this.silenceMs = 0;
    this.trailingSilentChunks = 0;
    this.voicedWithoutNewWordsMs = 0;
    this.lastTranscriptRevision = -1;
    this.lastTranscriptWords = 0;
  }

  private discardSpeech(): void {
    this.inSpeech = false;
    this.speechChunks = [];
    this.speechSamples = 0;
    this.bargeInFrames = 0;
    this.resetSpeechTracking();
  }

  /** Quietest level among the last `count` ambient chunks, or null before that many arrived. */
  private quietestRecent(count: number): number | null {
    if (this.ambient.length < count) return null;
    let quietest = Number.POSITIVE_INFINITY;
    for (let index = this.ambient.length - count; index < this.ambient.length; index++) {
      quietest = Math.min(quietest, this.ambient[index]!);
    }
    return quietest;
  }

  /**
   * Learns room noise only while the agent is quiet, so narration bleed never becomes the floor.
   * Below `speechStart` it calibrates fast (~800 ms) then drifts. When ambient sound sits above
   * `speechStart` (game audio, loud fan) it still adapts slowly instead of freezing, and steady
   * noise holding speech open climbs slowly toward the quietest moment of the last 5 s.
   */
  private learnNoise(level: number, speechStart: number, adaptiveStart: number): void {
    this.ambient.push(level);
    if (this.ambient.length > AMBIENT_WINDOW_CHUNKS) this.ambient.shift();
    if (!this.inSpeech) {
      if (level < speechStart) {
        const alpha = this.idleFrames < 8 ? 0.35 : 0.06;
        this.noiseFloor = Math.min(MAX_NOISE_FLOOR, this.noiseFloor * (1 - alpha) + level * alpha);
        this.idleFrames++;
        return;
      }
      if (level < adaptiveStart) {
        const alpha = level < this.noiseFloor ? AMBIENT_HIGH_FALL_RATE : AMBIENT_HIGH_RISE_RATE;
        this.noiseFloor = Math.max(
          0,
          Math.min(MAX_NOISE_FLOOR, this.noiseFloor + (level - this.noiseFloor) * alpha),
        );
        return;
      }
    }
    const quietest = this.quietestRecent(AMBIENT_WINDOW_CHUNKS);
    if (quietest !== null && quietest > this.noiseFloor) {
      this.noiseFloor = Math.min(
        MAX_NOISE_FLOOR,
        this.noiseFloor + (quietest - this.noiseFloor) * AMBIENT_RISE_RATE,
      );
    }
  }

  pushChunk(input: {
    readonly chunk: Float32Array;
    readonly sensitivity: VoiceVadSensitivity;
    readonly silenceLimitMs: number;
    readonly agentSpeaking: boolean;
    readonly bargeInEnabled: boolean;
    /**
     * Live speech-to-text progress for the open clip, or null when no live STT is running.
     * Past `TRANSCRIPT_STALL_MS` of active sound with 0 new words, the clip ends so bleed never
     * locks `userIsTalking()` open.
     */
    readonly liveTranscript?: VoiceLiveTranscriptProgress | null;
  }): {
    readonly level: number;
    readonly speechStarted: boolean;
    readonly bargeInTriggered: boolean;
    readonly speechActive: boolean;
    readonly speechCanceled: boolean;
    readonly initialChunks: ReadonlyArray<Float32Array> | null;
    readonly utterance: CapturedVoiceUtterance | null;
    /** Quiet since the last voiced chunk of the clip being captured (0 when not capturing). */
    readonly silenceMs: number;
    /** The clip ended because sound went on with no new words (speaker or game bleed). */
    readonly stalled: boolean;
  } {
    const step = this.step(input);
    return {
      ...step,
      silenceMs: this.inSpeech ? this.silenceMs : 0,
      stalled: step.stalled ?? false,
    };
  }

  private step(input: Parameters<VoiceActivityDetector["pushChunk"]>[0]): {
    readonly level: number;
    readonly speechStarted: boolean;
    readonly bargeInTriggered: boolean;
    readonly speechActive: boolean;
    readonly speechCanceled: boolean;
    readonly initialChunks: ReadonlyArray<Float32Array> | null;
    readonly utterance: CapturedVoiceUtterance | null;
    readonly stalled?: boolean;
  } {
    const level = chunkRmsLevel(input.chunk);
    const chunkMs = (input.chunk.length / SAMPLE_RATE) * 1000;
    const thresholds = vadThresholdsFor(input.sensitivity);
    const currentAdaptiveStart = Math.max(thresholds.speechStart, this.noiseFloor * 2.4);
    if (!input.agentSpeaking) this.learnNoise(level, thresholds.speechStart, currentAdaptiveStart);

    if (!this.inSpeech) {
      const adaptiveStart = Math.max(thresholds.speechStart, this.noiseFloor * 2.4);

      if (input.agentSpeaking) {
        if (!input.bargeInEnabled) {
          this.bargeInFrames = 0;
          return {
            level,
            speechStarted: false,
            bargeInTriggered: false,
            speechActive: false,
            speechCanceled: false,
            initialChunks: null,
            utterance: null,
          };
        }
        const bargeThreshold = Math.max(thresholds.bargeInStart, this.noiseFloor * 3.0);
        // Only voice-like sound may cut the agent off: hum and hiss over playback never do.
        if (
          level >= bargeThreshold &&
          isSpeechBandTone(zeroCrossingTone(input.chunk, SAMPLE_RATE))
        ) {
          this.bargeInFrames++;
          this.preRoll.push(input.chunk);
          if (this.preRoll.length > PRE_ROLL_CHUNKS) this.preRoll.shift();
          // Require ~200 ms sustained loud voice over playback to avoid speaker echo triggers.
          if (this.bargeInFrames >= 2) {
            this.inSpeech = true;
            this.resetSpeechTracking();
            this.speechChunks = [...this.preRoll];
            this.speechSamples = this.speechChunks.reduce((n, c) => n + c.length, 0);
            this.preRoll = [];
            this.bargeInFrames = 0;
            return {
              level,
              speechStarted: true,
              bargeInTriggered: true,
              speechActive: true,
              speechCanceled: false,
              initialChunks: [...this.speechChunks],
              utterance: null,
            };
          }
        } else {
          this.bargeInFrames = 0;
        }
        return {
          level,
          speechStarted: false,
          bargeInTriggered: false,
          speechActive: false,
          speechCanceled: false,
          initialChunks: null,
          utterance: null,
        };
      }

      this.preRoll.push(input.chunk);
      if (this.preRoll.length > PRE_ROLL_CHUNKS) this.preRoll.shift();

      if (level >= adaptiveStart) {
        this.inSpeech = true;
        this.resetSpeechTracking();
        this.speechChunks = [...this.preRoll];
        this.speechSamples = this.speechChunks.reduce((n, c) => n + c.length, 0);
        this.preRoll = [];
        return {
          level,
          speechStarted: true,
          bargeInTriggered: false,
          speechActive: true,
          speechCanceled: false,
          initialChunks: [...this.speechChunks],
          utterance: null,
        };
      }
      return {
        level,
        speechStarted: false,
        bargeInTriggered: false,
        speechActive: false,
        speechCanceled: false,
        initialChunks: null,
        utterance: null,
      };
    }

    // Currently capturing speech.
    this.speechChunks.push(input.chunk);
    this.speechSamples += input.chunk.length;

    const adaptiveContinue = Math.max(thresholds.speechContinue, this.noiseFloor * 1.8);
    const voiced = level >= adaptiveContinue;
    if (voiced) {
      this.silenceMs = 0;
      this.trailingSilentChunks = 0;
    } else {
      this.silenceMs += chunkMs;
      this.trailingSilentChunks++;
    }

    const live = input.liveTranscript;
    if (live) {
      if (live.revision !== this.lastTranscriptRevision || live.words > this.lastTranscriptWords) {
        this.lastTranscriptRevision = live.revision;
        this.lastTranscriptWords = live.words;
        this.voicedWithoutNewWordsMs = 0;
      } else if (voiced) {
        this.voicedWithoutNewWordsMs += chunkMs;
      }
    } else {
      this.voicedWithoutNewWordsMs = 0;
    }

    const endedBySilence = this.silenceMs >= input.silenceLimitMs;
    // Active sound with 0 new words from live STT for too long: speaker or game bleed is holding
    // the clip (and "the user is talking") open. Adapt the noise floor up so it stops re-opening
    // and end the clip (cancel when 0 words were ever heard; flush if the user spoke before bleed).
    const stalled =
      !endedBySilence && live != null && this.voicedWithoutNewWordsMs >= TRANSCRIPT_STALL_MS;
    if (stalled) {
      const stallChunks = Math.max(1, Math.round(TRANSCRIPT_STALL_MS / Math.max(1, chunkMs)));
      const quietest = this.quietestRecent(stallChunks);
      if (quietest !== null) {
        this.noiseFloor = Math.min(MAX_NOISE_FLOOR, Math.max(this.noiseFloor, quietest / 1.8));
      }
      if (live.words === 0) {
        this.discardSpeech();
        return {
          level,
          speechStarted: false,
          bargeInTriggered: false,
          speechActive: false,
          speechCanceled: true,
          initialChunks: null,
          utterance: null,
          stalled: true,
        };
      }
      const utterance = this.flush({ trimTrailingSilence: false });
      return {
        level,
        speechStarted: false,
        bargeInTriggered: false,
        speechActive: false,
        speechCanceled: utterance === null,
        initialChunks: null,
        utterance,
        stalled: true,
      };
    }
    if (endedBySilence || this.speechSamples >= MAX_UTTERANCE_SAMPLES) {
      // Only a pause leaves dead air at the end; a 90 s cut is mid-speech.
      const utterance = this.flush({ trimTrailingSilence: endedBySilence });
      return {
        level,
        speechStarted: false,
        bargeInTriggered: false,
        speechActive: false,
        speechCanceled: utterance === null,
        initialChunks: null,
        utterance,
      };
    }

    return {
      level,
      speechStarted: false,
      bargeInTriggered: false,
      speechActive: true,
      speechCanceled: false,
      initialChunks: null,
      utterance: null,
    };
  }

  flush(options?: { readonly trimTrailingSilence?: boolean }): CapturedVoiceUtterance | null {
    if (!this.inSpeech && this.speechChunks.length === 0) return null;
    let chunks = this.speechChunks;
    let samples = this.speechSamples;
    if (options?.trimTrailingSilence === true && this.trailingSilentChunks > 0) {
      const trimmed = trimTrailingSilence(chunks, samples, this.trailingSilentChunks);
      chunks = trimmed.chunks;
      samples = trimmed.samples;
    }
    const quietMs = options?.trimTrailingSilence === true ? this.silenceMs : undefined;
    this.inSpeech = false;
    this.speechChunks = [];
    this.speechSamples = 0;
    this.bargeInFrames = 0;
    this.resetSpeechTracking();
    if (samples < MIN_UTTERANCE_SAMPLES) return null;
    const pcm16k = concatFloat32Chunks(chunks);
    return {
      pcm16k,
      sampleRate: SAMPLE_RATE,
      durationMs: Math.round((pcm16k.length / SAMPLE_RATE) * 1000),
      ...(quietMs === undefined ? {} : { quietMs }),
    };
  }
}

/**
 * Drops the dead air the silence hang-time leaves at the end of a clip, keeping about 250 ms of
 * it and never cutting the clip below the shortest one Voice Mode sends.
 */
function trimTrailingSilence(
  chunks: ReadonlyArray<Float32Array>,
  samples: number,
  quietChunks: number,
): { readonly chunks: Float32Array[]; readonly samples: number } {
  const quietStart = Math.max(0, chunks.length - quietChunks);
  let end = quietStart;
  let keptQuiet = 0;
  while (end < chunks.length && keptQuiet < TRAILING_SILENCE_KEEP_SAMPLES) {
    keptQuiet += chunks[end]!.length;
    end++;
  }
  let total = samples;
  for (let index = chunks.length - 1; index >= end; index--) {
    total -= chunks[index]!.length;
  }
  while (total < MIN_UTTERANCE_SAMPLES && end < chunks.length) {
    total += chunks[end]!.length;
    end++;
  }
  return { chunks: chunks.slice(0, end), samples: total };
}

/** A mic chunk from `pcmWorklet.ts`: bare samples, or samples with their audio-clock start time. */
export type VoiceMicChunkMessage =
  | Float32Array
  | { readonly pcm: Float32Array; readonly startTime: number };

/**
 * Reads a mic chunk in either shape. `startTime` is null for a bare chunk or a non-finite time,
 * so an untimed chunk still reaches speech detection but never the recording timeline.
 */
export function readVoiceMicChunk(
  data: unknown,
): { readonly pcm: Float32Array; readonly startTime: number | null } | null {
  if (data instanceof Float32Array) return { pcm: data, startTime: null };
  if (typeof data !== "object" || data === null || !("pcm" in data)) return null;
  if (!(data.pcm instanceof Float32Array)) return null;
  const startTime =
    "startTime" in data && typeof data.startTime === "number" && Number.isFinite(data.startTime)
      ? data.startTime
      : null;
  return { pcm: data.pcm, startTime };
}

/**
 * Wall-clock time (ms, `performance.now()` scale) when a chunk started, or null when the audio
 * clock cannot place it (no start time, or a context whose `currentTime` is not a finite number).
 */
export function voiceMicChunkAtMs(
  startTime: number | null,
  currentTime: number,
  nowMs: number,
): number | null {
  if (startTime === null || !Number.isFinite(currentTime) || !Number.isFinite(nowMs)) return null;
  const atMs = nowMs - (currentTime - startTime) * 1000;
  return Number.isFinite(atMs) ? atMs : null;
}

export interface VoiceMicCaptureConfig {
  readonly utteranceTarget?: () => string | null;
  readonly getCaptureMode: () => VoiceCaptureMode;
  readonly isPttPressed: () => boolean;
  readonly getSensitivity: () => VoiceVadSensitivity;
  readonly getSilenceMs: () => number;
  /**
   * Adaptive end-of-turn quiet, read on every chunk (e.g. shorter after a crisp command, longer
   * after "and…"). Falls back to `getSilenceMs` when absent.
   */
  readonly getSilenceLimitMs?: () => number;
  /** Live speech-to-text progress for the open clip; null when no live STT is running. */
  readonly getLiveTranscriptProgress?: () => VoiceLiveTranscriptProgress | null;
  /**
   * `true` once the user has been quiet `SPECULATIVE_PREP_SILENCE_MS` inside a clip, `false` when
   * they speak again in the same clip. Fires only on change.
   */
  readonly onQuietChange?: (quiet: boolean) => void;
  readonly isAgentSpeaking: () => boolean;
  readonly isBargeInEnabled: () => boolean;
  readonly onLevel: (level: number) => void;
  /** Raw tone reading (0 deep … 1 bright) per chunk, or -1 when the chunk is too quiet. */
  readonly onTone?: (reading: number) => void;
  readonly onSpeechStart: (bargeIn: boolean, initialChunks?: ReadonlyArray<Float32Array>) => void;
  readonly onSpeechChunk?: (chunk: Float32Array) => void;
  readonly onSpeechCancel?: () => void;
  readonly onUtterance: (utterance: CapturedVoiceUtterance) => void;
  readonly onError: (message: string) => void;
  readonly onReady: () => void;
}

/**
 * Owns a single open microphone stream while Voice Mode is active and unmuted.
 * Supports both hands-free VAD and instant-start Push-to-Talk.
 */
export class VoiceMicCapture {
  private readonly config: VoiceMicCaptureConfig;
  private readonly vad = new VoiceActivityDetector();
  private pttChunks: Float32Array[] = [];
  private wasPttPressed = false;
  private stream: MediaStream | undefined;
  private audioContext: AudioContext | undefined;
  private worklet: AudioWorkletNode | undefined;
  private abort: AbortController | undefined;
  private running = false;
  private detachEvaluation: (() => void) | undefined;
  private quiet = false;
  private pausedReason: VoiceMicPausedReason | null = null;

  constructor(config: VoiceMicCaptureConfig) {
    this.config = config;
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Soft pause (the stream stays open so resuming is instant): chunks are ignored, and a clip
   * already being captured is dropped, so typing or another dictation app never becomes a turn.
   */
  setPaused(reason: VoiceMicPausedReason | null): void {
    if (this.pausedReason === reason) return;
    this.pausedReason = reason;
    if (reason === null) return;
    const hadOpenCapture = this.vad.isSpeaking || this.wasPttPressed;
    this.vad.reset();
    this.pttChunks = [];
    this.wasPttPressed = false;
    this.setQuiet(false);
    if (hadOpenCapture) this.config.onSpeechCancel?.();
    this.config.onLevel(0);
  }

  private setQuiet(quiet: boolean): void {
    if (this.quiet === quiet) return;
    this.quiet = quiet;
    this.config.onQuietChange?.(quiet);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const abort = new AbortController();
    this.abort = abort;
    this.vad.reset();
    this.pttChunks = [];
    this.wasPttPressed = false;

    try {
      const micId = await chooseRecordingMicrophone();
      if (abort.signal.aborted) return;
      const media = await requestMicrophone(micId, abort.signal);
      if (abort.signal.aborted) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = media;

      const context = new AudioContext();
      this.audioContext = context;
      await context.audioWorklet.addModule(workletUrl);
      if (abort.signal.aborted) {
        this.stop();
        return;
      }
      const node = new AudioWorkletNode(context, "t3-pcm-capture", {
        channelCount: 1,
        processorOptions: { timed: true },
      });
      this.worklet = node;

      node.port.onmessage = ({ data }: MessageEvent<VoiceMicChunkMessage | number | "stopped">) => {
        if (abort.signal.aborted || !this.running) return;
        if (data === "stopped") return;
        if (this.pausedReason !== null) return;
        if (typeof data === "number") {
          this.config.onLevel(data);
          return;
        }
        const chunk = readVoiceMicChunk(data);
        if (!chunk) return;
        const atMs = voiceMicChunkAtMs(chunk.startTime, context.currentTime, performance.now());
        if (chunk.startTime !== null && atMs !== null) {
          observeMic(
            context,
            chunk.startTime,
            atMs,
            chunk.pcm,
            this.config.utteranceTarget?.() ?? null,
          );
        }
        this.config.onTone?.(zeroCrossingTone(chunk.pcm, SAMPLE_RATE));
        this.handlePcmChunk(chunk.pcm);
      };

      node.onprocessorerror = () => {
        this.config.onError(m(msg("Microphone audio processor failed.")));
      };

      for (const track of media.getTracks()) {
        track.addEventListener(
          "ended",
          () => {
            if (this.running) {
              this.config.onError(m(msg("Microphone disconnected.")));
              this.stop();
            }
          },
          { once: true },
        );
      }

      context.createMediaStreamSource(media).connect(node);
      node.connect(context.destination);
      await context.resume();
      if (abort.signal.aborted) {
        this.stop();
        return;
      }
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      node.port.postMessage("start");
      const track = media.getAudioTracks()[0];
      if (track) {
        this.detachEvaluation = attachEvaluationMic(context, track);
      }
      this.config.onReady();
    } catch (error) {
      if (!abort.signal.aborted) {
        const message =
          error instanceof Error ? error.message : "Could not open microphone for Voice Mode.";
        this.config.onError(message);
      }
      this.stop();
    }
  }

  /** Flushes any in-progress PTT capture when the user releases the push-to-talk control. */
  flushPushToTalk(): void {
    if (this.pttChunks.length === 0) {
      if (this.wasPttPressed) {
        this.wasPttPressed = false;
        this.config.onSpeechCancel?.();
      }
      return;
    }
    const pcm16k = concatFloat32Chunks(this.pttChunks);
    this.pttChunks = [];
    this.wasPttPressed = false;
    if (pcm16k.length < MIN_UTTERANCE_SAMPLES) {
      this.config.onSpeechCancel?.();
      return;
    }
    this.config.onUtterance({
      pcm16k,
      sampleRate: SAMPLE_RATE,
      durationMs: Math.round((pcm16k.length / SAMPLE_RATE) * 1000),
    });
  }

  stop(): void {
    const hadOpenCapture = this.vad.isSpeaking || this.wasPttPressed;
    this.running = false;
    this.detachEvaluation?.();
    this.detachEvaluation = undefined;
    this.abort?.abort();
    this.abort = undefined;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      this.worklet?.port.postMessage("stop");
    } catch {
      // Already closed.
    }
    this.worklet?.disconnect();
    this.worklet?.port.close();
    this.worklet = undefined;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = undefined;
    void this.audioContext?.close().catch(() => {});
    this.audioContext = undefined;
    this.vad.reset();
    this.pttChunks = [];
    this.wasPttPressed = false;
    this.setQuiet(false);
    if (hadOpenCapture) {
      this.config.onSpeechCancel?.();
    }
    this.config.onLevel(0);
  }

  private handlePcmChunk(chunk: Float32Array): void {
    const mode = this.config.getCaptureMode();
    if (mode === "push-to-talk") {
      const pressed = this.config.isPttPressed();
      if (pressed) {
        if (!this.wasPttPressed) {
          this.wasPttPressed = true;
          this.pttChunks = [chunk];
          this.config.onSpeechStart(this.config.isAgentSpeaking(), [chunk]);
          return;
        }
        this.pttChunks.push(chunk);
        this.config.onSpeechChunk?.(chunk);
      } else if (this.wasPttPressed) {
        this.flushPushToTalk();
      }
      return;
    }

    // Hands-free VAD mode.
    const step = this.vad.pushChunk({
      chunk,
      sensitivity: this.config.getSensitivity(),
      silenceLimitMs: this.config.getSilenceLimitMs?.() ?? this.config.getSilenceMs(),
      agentSpeaking: this.config.isAgentSpeaking(),
      bargeInEnabled: this.config.isBargeInEnabled(),
      liveTranscript: this.vad.isSpeaking
        ? (this.config.getLiveTranscriptProgress?.() ?? null)
        : null,
    });
    if (step.speechStarted) {
      this.config.onSpeechStart(step.bargeInTriggered, step.initialChunks ?? [chunk]);
    } else if (step.speechActive || step.utterance) {
      this.config.onSpeechChunk?.(chunk);
    }
    this.setQuiet(step.speechActive && step.silenceMs >= SPECULATIVE_PREP_SILENCE_MS);
    if (step.speechCanceled) {
      this.config.onSpeechCancel?.();
    }
    if (step.utterance) {
      this.config.onUtterance(step.utterance);
    }
  }
}
