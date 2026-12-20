// Fork-only: Web Audio API loudness normalization, gentle speech dynamics compression, and
// brickwall ceiling limiting for Voice Mode TTS playback. Pure web-only DSP with zero OS mixer
// hooks and safe bypass/no-op fallbacks when disabled or when AudioContext is unavailable.

export interface VoiceLoudnessOptions {
  /** Whether processing is engaged; false keeps unity-gain dry bypass. Default: true. */
  readonly enabled?: boolean;
  /** Sub-bass rumble cut frequency in Hz. Default: 85. */
  readonly highPassHz?: number;
  /** High-pass Butterworth Q factor. Default: Math.SQRT1_2. */
  readonly highPassQ?: number;
  /** Vocal presence peaking band center in Hz. Default: 2800. */
  readonly presenceHz?: number;
  /** Gentle speech presence lift in dB. Default: 2.5. */
  readonly presenceGainDb?: number;
  /** Vocal presence peaking Q factor. Default: 1.0. */
  readonly presenceQ?: number;
  /** Main compressor threshold in dB. Default: -18. */
  readonly compressorThresholdDb?: number;
  /** Main compressor soft knee in dB. Default: 6. */
  readonly compressorKneeDb?: number;
  /** Main compressor ratio (N:1). Default: 3.5. */
  readonly compressorRatio?: number;
  /** Main compressor attack time in seconds. Default: 0.006 (6 ms). */
  readonly compressorAttackSec?: number;
  /** Main compressor release time in seconds. Default: 0.12 (120 ms). */
  readonly compressorReleaseSec?: number;
  /** Post-compression makeup gain in dB. Default: 3.5. */
  readonly makeupGainDb?: number;
  /** Brickwall true-peak ceiling in dBTP. Default: -1.5. */
  readonly ceilingDb?: number;
  /** Ceiling limiter ratio (N:1). Default: 20. */
  readonly limiterRatio?: number;
  /** Ceiling limiter attack time in seconds. Default: 0.001 (1 ms). */
  readonly limiterAttackSec?: number;
  /** Ceiling limiter release time in seconds. Default: 0.05 (50 ms). */
  readonly limiterReleaseSec?: number;
}

export type ResolvedVoiceLoudnessOptions = {
  readonly [K in keyof VoiceLoudnessOptions]-?: NonNullable<VoiceLoudnessOptions[K]>;
};

export const DEFAULT_VOICE_LOUDNESS_OPTIONS: ResolvedVoiceLoudnessOptions = {
  enabled: true,
  highPassHz: 85,
  highPassQ: Math.SQRT1_2,
  presenceHz: 2_800,
  presenceGainDb: 2.5,
  presenceQ: 1.0,
  compressorThresholdDb: -18,
  compressorKneeDb: 6,
  compressorRatio: 3.5,
  compressorAttackSec: 0.006,
  compressorReleaseSec: 0.12,
  makeupGainDb: 3.5,
  ceilingDb: -1.5,
  limiterRatio: 20,
  limiterAttackSec: 0.001,
  limiterReleaseSec: 0.05,
};

/** Minimal AudioParam surface compatible with real browsers and lightweight test doubles. */
export interface VoiceAudioParamLike {
  value: number;
  setValueAtTime?: (value: number, startTime: number) => unknown;
}

export interface VoiceAudioNodeLike {
  connect: (destination: VoiceAudioNodeLike) => unknown;
  disconnect: () => void;
}

export interface VoiceGainNodeLike extends VoiceAudioNodeLike {
  readonly gain: VoiceAudioParamLike;
}

export interface VoiceBiquadFilterNodeLike extends VoiceAudioNodeLike {
  type: BiquadFilterType;
  readonly frequency: VoiceAudioParamLike;
  readonly Q: VoiceAudioParamLike;
  readonly gain: VoiceAudioParamLike;
}

export interface VoiceDynamicsCompressorNodeLike extends VoiceAudioNodeLike {
  readonly threshold: VoiceAudioParamLike;
  readonly knee: VoiceAudioParamLike;
  readonly ratio: VoiceAudioParamLike;
  readonly attack: VoiceAudioParamLike;
  readonly release: VoiceAudioParamLike;
}

export interface VoiceWaveShaperNodeLike extends VoiceAudioNodeLike {
  curve: Float32Array | null;
  oversample: OverSampleType;
}

export interface VoiceBufferSourceNodeLike extends VoiceAudioNodeLike {
  buffer: AudioBuffer | null;
  start: (when?: number) => void;
}

export interface VoiceAudioContextLike {
  readonly currentTime?: number;
  readonly state?: AudioContextState;
  readonly destination: VoiceAudioNodeLike;
  createGain: () => VoiceGainNodeLike;
  createBiquadFilter: () => VoiceBiquadFilterNodeLike;
  createDynamicsCompressor: () => VoiceDynamicsCompressorNodeLike;
  createWaveShaper?: () => VoiceWaveShaperNodeLike;
  createMediaElementSource?: (mediaElement: HTMLMediaElement) => VoiceAudioNodeLike;
  resume?: () => Promise<void>;
  close?: () => Promise<void>;
}

export interface VoiceOfflineAudioContextLike extends VoiceAudioContextLike {
  createBufferSource: () => VoiceBufferSourceNodeLike;
  startRendering: () => Promise<AudioBuffer>;
}

export interface VoiceLoudnessNodes {
  readonly highPassFilter: VoiceBiquadFilterNodeLike;
  readonly presenceFilter: VoiceBiquadFilterNodeLike;
  readonly compressor: VoiceDynamicsCompressorNodeLike;
  readonly makeupGain: VoiceGainNodeLike;
  readonly limiter: VoiceDynamicsCompressorNodeLike;
  readonly ceilingShaper: VoiceWaveShaperNodeLike | null;
  readonly wetGain: VoiceGainNodeLike;
  readonly bypassGain: VoiceGainNodeLike;
}

export interface VoiceLoudnessChain {
  /** True when backed by an AudioContext graph; false for no-op fallback. */
  readonly active: boolean;
  readonly input: VoiceAudioNodeLike | null;
  readonly output: VoiceAudioNodeLike | null;
  readonly nodes: VoiceLoudnessNodes | null;
  readonly options: ResolvedVoiceLoudnessOptions;
  isEnabled: () => boolean;
  setEnabled: (enabled: boolean) => void;
  connect: (destination: VoiceAudioNodeLike) => void;
  disconnect: () => void;
}

export interface ConnectMediaElementOptions extends VoiceLoudnessOptions {
  /** Optional shared AudioContext; when omitted a dedicated AudioContext is created on demand. */
  readonly audioContext?: VoiceAudioContextLike | null;
  /** Optional factory override for creating a browser AudioContext (useful in unit tests). */
  readonly createAudioContext?: () => VoiceAudioContextLike;
  /** Optional destination node; defaults to `audioContext.destination`. */
  readonly destination?: VoiceAudioNodeLike;
}

export interface ConnectedMediaElementChain {
  readonly active: boolean;
  readonly chain: VoiceLoudnessChain;
  isEnabled: () => boolean;
  setEnabled: (enabled: boolean) => void;
  disconnect: () => void;
}

export interface ProcessAudioBufferOptions extends VoiceLoudnessOptions {
  /** Optional factory override for OfflineAudioContext (useful in unit tests). */
  readonly createOfflineAudioContext?: (
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ) => VoiceOfflineAudioContextLike;
}

const DEFAULT_SHAPER_SAMPLES = 2_049;

/** Converts decibels to linear amplitude gain. */
export function dbToLinear(db: number): number {
  if (!Number.isFinite(db)) return 1;
  return 10 ** (db / 20);
}

/** Converts linear amplitude (> 0) to decibels. */
export function linearToDb(linear: number): number {
  if (!Number.isFinite(linear) || linear <= 0) return -Infinity;
  return 20 * Math.log10(linear);
}

function clampFinite(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const num = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, num));
}

export function resolveVoiceLoudnessOptions(
  opts?: VoiceLoudnessOptions,
): ResolvedVoiceLoudnessOptions {
  const d = DEFAULT_VOICE_LOUDNESS_OPTIONS;
  return {
    enabled: opts?.enabled ?? d.enabled,
    highPassHz: clampFinite(opts?.highPassHz, d.highPassHz, 20, 400),
    highPassQ: clampFinite(opts?.highPassQ, d.highPassQ, 0.1, 4),
    presenceHz: clampFinite(opts?.presenceHz, d.presenceHz, 1_000, 6_000),
    presenceGainDb: clampFinite(opts?.presenceGainDb, d.presenceGainDb, -6, 9),
    presenceQ: clampFinite(opts?.presenceQ, d.presenceQ, 0.3, 4),
    compressorThresholdDb: clampFinite(
      opts?.compressorThresholdDb,
      d.compressorThresholdDb,
      -60,
      0,
    ),
    compressorKneeDb: clampFinite(opts?.compressorKneeDb, d.compressorKneeDb, 0, 40),
    compressorRatio: clampFinite(opts?.compressorRatio, d.compressorRatio, 1, 20),
    compressorAttackSec: clampFinite(opts?.compressorAttackSec, d.compressorAttackSec, 0, 1),
    compressorReleaseSec: clampFinite(opts?.compressorReleaseSec, d.compressorReleaseSec, 0.01, 1),
    makeupGainDb: clampFinite(opts?.makeupGainDb, d.makeupGainDb, -12, 18),
    ceilingDb: clampFinite(opts?.ceilingDb, d.ceilingDb, -12, 0),
    limiterRatio: clampFinite(opts?.limiterRatio, d.limiterRatio, 1, 20),
    limiterAttackSec: clampFinite(opts?.limiterAttackSec, d.limiterAttackSec, 0, 0.1),
    limiterReleaseSec: clampFinite(opts?.limiterReleaseSec, d.limiterReleaseSec, 0.01, 1),
  };
}

function setParam(param: VoiceAudioParamLike, value: number, time?: number): void {
  if (
    typeof param.setValueAtTime === "function" &&
    typeof time === "number" &&
    Number.isFinite(time)
  ) {
    param.setValueAtTime(value, time);
  }
  param.value = value;
}

/**
 * Builds a symmetric soft-knee brickwall transfer curve whose output never exceeds `ceilingDb`.
 * Linear below 85% of the ceiling so normal speech stays clean, with smooth tanh saturation above.
 */
export function buildBrickwallCurve(
  ceilingDb: number = DEFAULT_VOICE_LOUDNESS_OPTIONS.ceilingDb,
  samples: number = DEFAULT_SHAPER_SAMPLES,
): Float32Array {
  const safeCeilingDb = clampFinite(ceilingDb, DEFAULT_VOICE_LOUDNESS_OPTIONS.ceilingDb, -12, 0);
  const ceiling = dbToLinear(safeCeilingDb);
  // Odd length ensures exact zero at the center sample (zero DC offset).
  const rawCount = Number.isFinite(samples)
    ? Math.max(3, Math.floor(samples))
    : DEFAULT_SHAPER_SAMPLES;
  const count = rawCount % 2 === 1 ? rawCount : rawCount + 1;
  const curve = new Float32Array(count);
  const kneeStart = ceiling * 0.85;
  const headroom = Math.max(1e-6, ceiling - kneeStart);

  for (let i = 0; i < count; i++) {
    const x = (i / (count - 1)) * 2 - 1;
    const absX = Math.abs(x);
    let y: number;
    if (absX <= kneeStart) {
      y = x;
    } else {
      const excess = (absX - kneeStart) / headroom;
      const shaped = kneeStart + headroom * Math.tanh(excess);
      y = Math.sign(x) * Math.min(ceiling, shaped);
    }
    curve[i] = Math.max(-ceiling, Math.min(ceiling, y));
  }
  return curve;
}

/**
 * Applies the same brickwall ceiling curve directly to a Float32 PCM buffer.
 * Guarantees zero clipping and strictly bounds every sample to `<= ceilingDb`.
 */
export function applyBrickwallCeilingPcm(
  samples: Float32Array,
  ceilingDb: number = DEFAULT_VOICE_LOUDNESS_OPTIONS.ceilingDb,
): Float32Array {
  const safeCeilingDb = clampFinite(ceilingDb, DEFAULT_VOICE_LOUDNESS_OPTIONS.ceilingDb, -12, 0);
  const ceiling = dbToLinear(safeCeilingDb);
  const kneeStart = ceiling * 0.85;
  const headroom = Math.max(1e-6, ceiling - kneeStart);
  const out = new Float32Array(samples.length);

  for (let i = 0; i < samples.length; i++) {
    const x = samples[i] ?? 0;
    const absX = Math.abs(x);
    if (absX <= kneeStart) {
      out[i] = x;
    } else {
      const shaped = kneeStart + headroom * Math.tanh((absX - kneeStart) / headroom);
      out[i] = Math.sign(x) * Math.min(ceiling, shaped);
    }
  }
  return out;
}

function createNoopChain(options: ResolvedVoiceLoudnessOptions): VoiceLoudnessChain {
  let enabled = options.enabled;
  return {
    active: false,
    input: null,
    output: null,
    nodes: null,
    options,
    isEnabled: () => enabled,
    setEnabled: (next) => {
      enabled = Boolean(next);
    },
    connect: () => {},
    disconnect: () => {},
  };
}

/**
 * Builds the Web Audio loudness chain (85 Hz HPF -> presence -> compressor -> makeup -> -1.5 dBTP
 * limiter/shaper) with a parallel unity dry bypass so toggling `setEnabled` never drops routing.
 * Returns a safe no-op chain when `audioContext` is missing or unavailable.
 */
export function createVoiceLoudnessChain(
  audioContext: VoiceAudioContextLike | null | undefined,
  opts?: VoiceLoudnessOptions,
): VoiceLoudnessChain {
  const options = resolveVoiceLoudnessOptions(opts);
  if (!audioContext) return createNoopChain(options);

  try {
    const now = audioContext.currentTime;
    const input = audioContext.createGain();
    const output = audioContext.createGain();
    const wetGain = audioContext.createGain();
    const bypassGain = audioContext.createGain();

    const highPassFilter = audioContext.createBiquadFilter();
    highPassFilter.type = "highpass";
    setParam(highPassFilter.frequency, options.highPassHz, now);
    setParam(highPassFilter.Q, options.highPassQ, now);

    const presenceFilter = audioContext.createBiquadFilter();
    presenceFilter.type = "peaking";
    setParam(presenceFilter.frequency, options.presenceHz, now);
    setParam(presenceFilter.Q, options.presenceQ, now);
    setParam(presenceFilter.gain, options.presenceGainDb, now);

    const compressor = audioContext.createDynamicsCompressor();
    setParam(compressor.threshold, options.compressorThresholdDb, now);
    setParam(compressor.knee, options.compressorKneeDb, now);
    setParam(compressor.ratio, options.compressorRatio, now);
    setParam(compressor.attack, options.compressorAttackSec, now);
    setParam(compressor.release, options.compressorReleaseSec, now);

    const makeupGain = audioContext.createGain();
    setParam(makeupGain.gain, dbToLinear(options.makeupGainDb), now);

    const limiter = audioContext.createDynamicsCompressor();
    setParam(limiter.threshold, options.ceilingDb, now);
    setParam(limiter.knee, 0, now);
    setParam(limiter.ratio, options.limiterRatio, now);
    setParam(limiter.attack, options.limiterAttackSec, now);
    setParam(limiter.release, options.limiterReleaseSec, now);

    let ceilingShaper: VoiceWaveShaperNodeLike | null = null;
    if (typeof audioContext.createWaveShaper === "function") {
      ceilingShaper = audioContext.createWaveShaper();
      ceilingShaper.curve = buildBrickwallCurve(options.ceilingDb);
      ceilingShaper.oversample = "2x";
    }

    // Wire processed voice branch.
    input.connect(highPassFilter);
    highPassFilter.connect(presenceFilter);
    presenceFilter.connect(compressor);
    compressor.connect(makeupGain);
    makeupGain.connect(limiter);
    if (ceilingShaper) {
      limiter.connect(ceilingShaper);
      ceilingShaper.connect(wetGain);
    } else {
      limiter.connect(wetGain);
    }
    wetGain.connect(output);

    // Wire unity-gain bypass branch.
    input.connect(bypassGain);
    bypassGain.connect(output);

    let enabled = options.enabled;
    const applyEnabled = (next: boolean) => {
      enabled = next;
      const t = audioContext.currentTime;
      setParam(wetGain.gain, next ? 1 : 0, t);
      setParam(bypassGain.gain, next ? 0 : 1, t);
    };
    applyEnabled(enabled);

    const nodes: VoiceLoudnessNodes = {
      highPassFilter,
      presenceFilter,
      compressor,
      makeupGain,
      limiter,
      ceilingShaper,
      wetGain,
      bypassGain,
    };

    const allNodes: ReadonlyArray<VoiceAudioNodeLike> = [
      input,
      highPassFilter,
      presenceFilter,
      compressor,
      makeupGain,
      limiter,
      ...(ceilingShaper ? [ceilingShaper] : []),
      wetGain,
      bypassGain,
      output,
    ];

    return {
      active: true,
      input,
      output,
      nodes,
      options,
      isEnabled: () => enabled,
      setEnabled: (next) => applyEnabled(Boolean(next)),
      connect: (destination) => {
        output.connect(destination);
      },
      disconnect: () => {
        for (const node of allNodes) {
          try {
            node.disconnect();
          } catch {
            // Safe teardown even if already disconnected.
          }
        }
      },
    };
  } catch {
    return createNoopChain(options);
  }
}

/**
 * Per-context cache of MediaElementAudioSourceNode instances so re-attaching the same
 * HTMLMediaElement onto the same AudioContext reuses the existing source instead of throwing
 * `InvalidStateError`.
 */
const mediaElementSources = new WeakMap<
  VoiceAudioContextLike,
  WeakMap<HTMLMediaElement, VoiceAudioNodeLike>
>();

function getOrCreateMediaElementSource(
  context: VoiceAudioContextLike,
  element: HTMLMediaElement,
): VoiceAudioNodeLike | null {
  if (typeof context.createMediaElementSource !== "function") return null;
  let byElement = mediaElementSources.get(context);
  if (!byElement) {
    byElement = new WeakMap();
    mediaElementSources.set(context, byElement);
  }
  const existing = byElement.get(element);
  if (existing) return existing;
  const created = context.createMediaElementSource(element);
  byElement.set(element, created);
  return created;
}

function defaultCreateAudioContext(): VoiceAudioContextLike | null {
  const Ctor =
    (
      globalThis as typeof globalThis & {
        readonly webkitAudioContext?: typeof AudioContext;
      }
    ).AudioContext ??
    (
      globalThis as typeof globalThis & {
        readonly webkitAudioContext?: typeof AudioContext;
      }
    ).webkitAudioContext;
  if (typeof Ctor !== "function") return null;
  return new Ctor() as unknown as VoiceAudioContextLike;
}

/**
 * Routes an `HTMLMediaElement` through the Web Audio loudness chain to the destination.
 * Skips AudioContext creation when disabled with no shared context, and returns a no-op on error.
 */
export function connectMediaElement(
  element: HTMLMediaElement | null | undefined,
  opts?: ConnectMediaElementOptions,
): ConnectedMediaElementChain {
  const options = resolveVoiceLoudnessOptions(opts);
  const noop = (): ConnectedMediaElementChain => {
    const chain = createNoopChain(options);
    return {
      active: false,
      chain,
      isEnabled: () => chain.isEnabled(),
      setEnabled: (next) => chain.setEnabled(next),
      disconnect: () => chain.disconnect(),
    };
  };

  if (!element) return noop();
  // When loudness boost starts disabled and no shared context was passed, keep native audio untouched.
  if (!options.enabled && !opts?.audioContext) return noop();

  let ownedContext = false;
  let context: VoiceAudioContextLike | null = opts?.audioContext ?? null;
  try {
    if (!context) {
      context = opts?.createAudioContext ? opts.createAudioContext() : defaultCreateAudioContext();
      ownedContext = context !== null;
    }
    if (!context) return noop();

    const source = getOrCreateMediaElementSource(context, element);
    if (!source) {
      if (ownedContext) void context.close?.().catch(() => {});
      return noop();
    }

    const chain = createVoiceLoudnessChain(context, options);
    if (!chain.active || !chain.input || !chain.output) {
      if (ownedContext) void context.close?.().catch(() => {});
      return noop();
    }

    source.connect(chain.input);
    chain.connect(opts?.destination ?? context.destination);
    if (context.state === "suspended") {
      void context.resume?.().catch(() => {});
    }

    let disconnected = false;
    return {
      active: true,
      chain,
      isEnabled: () => chain.isEnabled(),
      setEnabled: (next) => {
        if (disconnected) return;
        chain.setEnabled(next);
      },
      disconnect: () => {
        if (disconnected) return;
        disconnected = true;
        try {
          source.disconnect();
        } catch {
          // Ignore already disconnected source.
        }
        chain.disconnect();
        if (ownedContext) {
          void context?.close?.().catch(() => {});
        }
      },
    };
  } catch {
    if (ownedContext) void context?.close?.().catch(() => {});
    return noop();
  }
}

function defaultCreateOfflineAudioContext(
  numberOfChannels: number,
  length: number,
  sampleRate: number,
): VoiceOfflineAudioContextLike | null {
  const Ctor =
    (
      globalThis as typeof globalThis & {
        readonly webkitOfflineAudioContext?: typeof OfflineAudioContext;
      }
    ).OfflineAudioContext ??
    (
      globalThis as typeof globalThis & {
        readonly webkitOfflineAudioContext?: typeof OfflineAudioContext;
      }
    ).webkitOfflineAudioContext;
  if (typeof Ctor !== "function") return null;
  return new Ctor(numberOfChannels, length, sampleRate) as unknown as VoiceOfflineAudioContextLike;
}

/**
 * Processes an `AudioBuffer` offline through the voice loudness chain.
 * Returns the original `buffer` untouched when `enabled` is false or `OfflineAudioContext` is
 * unavailable.
 */
export async function processAudioBuffer(
  buffer: AudioBuffer,
  opts?: ProcessAudioBufferOptions,
): Promise<AudioBuffer> {
  const options = resolveVoiceLoudnessOptions(opts);
  if (!options.enabled || buffer.length <= 0 || buffer.numberOfChannels <= 0) {
    return buffer;
  }

  let offlineCtx: VoiceOfflineAudioContextLike | null = null;
  try {
    offlineCtx = opts?.createOfflineAudioContext
      ? opts.createOfflineAudioContext(buffer.numberOfChannels, buffer.length, buffer.sampleRate)
      : defaultCreateOfflineAudioContext(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
  } catch {
    return buffer;
  }
  if (!offlineCtx) return buffer;

  const chain = createVoiceLoudnessChain(offlineCtx, options);
  if (!chain.active || !chain.input || !chain.output) {
    return buffer;
  }

  try {
    const source = offlineCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(chain.input);
    chain.connect(offlineCtx.destination);
    source.start(0);
    return await offlineCtx.startRendering();
  } catch {
    return buffer;
  } finally {
    chain.disconnect();
  }
}
