import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_VOICE_LOUDNESS_OPTIONS,
  applyBrickwallCeilingPcm,
  buildBrickwallCurve,
  connectMediaElement,
  createVoiceLoudnessChain,
  dbToLinear,
  linearToDb,
  processAudioBuffer,
  resolveVoiceLoudnessOptions,
  type VoiceAudioContextLike,
  type VoiceAudioNodeLike,
  type VoiceAudioParamLike,
  type VoiceBiquadFilterNodeLike,
  type VoiceBufferSourceNodeLike,
  type VoiceDynamicsCompressorNodeLike,
  type VoiceGainNodeLike,
  type VoiceOfflineAudioContextLike,
  type VoiceWaveShaperNodeLike,
} from "./voiceAudioCompressor";

interface MockNode extends VoiceAudioNodeLike {
  readonly id: string;
  readonly connections: MockNode[];
  disconnected: boolean;
}

function makeParam(initial = 0): VoiceAudioParamLike & {
  readonly history: Array<{ readonly value: number; readonly time: number }>;
} {
  const history: Array<{ readonly value: number; readonly time: number }> = [];
  const param = {
    value: initial,
    history,
    setValueAtTime(value: number, time: number) {
      param.value = value;
      history.push({ value, time });
      return param;
    },
  };
  return param;
}

function makeBaseNode(id: string): MockNode {
  const node: MockNode = {
    id,
    connections: [],
    disconnected: false,
    connect(dest: VoiceAudioNodeLike) {
      node.connections.push(dest as MockNode);
      return dest;
    },
    disconnect() {
      node.disconnected = true;
      node.connections.length = 0;
    },
  };
  return node;
}

function createMockAudioContext(
  options: {
    readonly withWaveShaper?: boolean;
    readonly withMediaElementSource?: boolean;
    readonly state?: AudioContextState;
    readonly throwOnCreate?: boolean;
    readonly renderedBuffer?: AudioBuffer;
  } = {},
) {
  let gainIndex = 0;
  let filterIndex = 0;
  let compIndex = 0;
  let mediaSourceCalls = 0;
  let closed = false;
  let resumed = false;
  let startedAt: number | null = null;
  let lastBufferSource: (MockNode & VoiceBufferSourceNodeLike) | null = null;

  const destination = makeBaseNode("destination");
  const gains: Array<MockNode & VoiceGainNodeLike> = [];
  const filters: Array<MockNode & VoiceBiquadFilterNodeLike> = [];
  const compressors: Array<MockNode & VoiceDynamicsCompressorNodeLike> = [];
  const shapers: Array<MockNode & VoiceWaveShaperNodeLike> = [];
  const mediaSources: MockNode[] = [];

  const ctx: VoiceOfflineAudioContextLike = {
    currentTime: 0.25,
    state: options.state ?? "running",
    destination,
    createGain() {
      if (options.throwOnCreate) throw new Error("AudioContext blocked");
      const node = Object.assign(makeBaseNode(`gain-${gainIndex++}`), {
        gain: makeParam(1),
      });
      gains.push(node);
      return node;
    },
    createBiquadFilter() {
      const node = Object.assign(makeBaseNode(`filter-${filterIndex++}`), {
        type: "lowpass" as BiquadFilterType,
        frequency: makeParam(350),
        Q: makeParam(1),
        gain: makeParam(0),
      });
      filters.push(node);
      return node;
    },
    createDynamicsCompressor() {
      const node = Object.assign(makeBaseNode(`comp-${compIndex++}`), {
        threshold: makeParam(-24),
        knee: makeParam(30),
        ratio: makeParam(12),
        attack: makeParam(0.003),
        release: makeParam(0.25),
      });
      compressors.push(node);
      return node;
    },
    ...(options.withWaveShaper === false
      ? {}
      : {
          createWaveShaper() {
            const node = Object.assign(makeBaseNode(`shaper-${shapers.length}`), {
              curve: null as Float32Array | null,
              oversample: "none" as OverSampleType,
            });
            shapers.push(node);
            return node;
          },
        }),
    ...(options.withMediaElementSource === false
      ? {}
      : {
          createMediaElementSource(_element: HTMLMediaElement) {
            mediaSourceCalls += 1;
            const node = makeBaseNode(`media-source-${mediaSourceCalls}`);
            mediaSources.push(node);
            return node;
          },
        }),
    createBufferSource(): VoiceBufferSourceNodeLike {
      const node: MockNode & VoiceBufferSourceNodeLike = {
        ...makeBaseNode("buffer-source"),
        buffer: null,
        start(when = 0) {
          startedAt = when;
        },
      };
      lastBufferSource = node;
      return node;
    },
    async startRendering() {
      if (!options.renderedBuffer) {
        throw new Error("missing rendered buffer");
      }
      return options.renderedBuffer;
    },
    async resume() {
      resumed = true;
    },
    async close() {
      closed = true;
    },
  };

  return {
    ctx,
    destination,
    gains,
    filters,
    compressors,
    shapers,
    mediaSources,
    get mediaSourceCalls() {
      return mediaSourceCalls;
    },
    get closed() {
      return closed;
    },
    get resumed() {
      return resumed;
    },
    get startedAt() {
      return startedAt;
    },
    get bufferSourceBuffer() {
      return lastBufferSource?.buffer ?? null;
    },
  };
}

function fakeAudioBuffer(samples: Float32Array, sampleRate = 24_000): AudioBuffer {
  return {
    length: samples.length,
    numberOfChannels: 1,
    sampleRate,
    duration: samples.length / sampleRate,
    getChannelData: () => samples,
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function asMockNode(node: VoiceAudioNodeLike | null): MockNode {
  return node as unknown as MockNode;
}

describe("voiceAudioCompressor", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("wires the full Web Audio loudness chain with calibrated speech defaults", () => {
    const mock = createMockAudioContext();
    const chain = createVoiceLoudnessChain(mock.ctx);

    expect(chain.active).toBe(true);
    expect(chain.isEnabled()).toBe(true);
    expect(chain.nodes).not.toBeNull();

    const nodes = chain.nodes!;
    // High-pass 85 Hz rumble filter -> gentle vocal presence lift
    expect(nodes.highPassFilter.type).toBe("highpass");
    expect(nodes.highPassFilter.frequency.value).toBe(85);
    expect(nodes.highPassFilter.Q.value).toBeCloseTo(Math.SQRT1_2, 3);

    expect(nodes.presenceFilter.type).toBe("peaking");
    expect(nodes.presenceFilter.frequency.value).toBe(2_800);
    expect(nodes.presenceFilter.gain.value).toBe(2.5);
    expect(nodes.presenceFilter.Q.value).toBe(1.0);

    // Voice compressor: -18 dB, 3.5:1, 6 ms attack, 120 ms release
    expect(nodes.compressor.threshold.value).toBe(-18);
    expect(nodes.compressor.knee.value).toBe(6);
    expect(nodes.compressor.ratio.value).toBe(3.5);
    expect(nodes.compressor.attack.value).toBeCloseTo(0.006, 5);
    expect(nodes.compressor.release.value).toBeCloseTo(0.12, 5);

    // Makeup gain (+3.5 dB) + brickwall ceiling limiter (-1.5 dBTP)
    expect(nodes.makeupGain.gain.value).toBeCloseTo(dbToLinear(3.5), 4);
    expect(nodes.limiter.threshold.value).toBe(-1.5);
    expect(nodes.limiter.knee.value).toBe(0);
    expect(nodes.limiter.ratio.value).toBe(20);
    expect(nodes.limiter.attack.value).toBeCloseTo(0.001, 5);
    expect(nodes.limiter.release.value).toBeCloseTo(0.05, 5);
    expect(nodes.ceilingShaper).not.toBeNull();
    expect(nodes.ceilingShaper!.oversample).toBe("2x");
    expect(nodes.ceilingShaper!.curve).toBeInstanceOf(Float32Array);

    // Verify graph topology:
    // input -> highPass -> presence -> compressor -> makeupGain -> limiter -> ceilingShaper -> wetGain -> output
    // input -> bypassGain -> output
    const input = asMockNode(chain.input);
    const output = asMockNode(chain.output);
    expect(input.connections).toEqual([nodes.highPassFilter, nodes.bypassGain]);
    expect(asMockNode(nodes.highPassFilter).connections).toEqual([nodes.presenceFilter]);
    expect(asMockNode(nodes.presenceFilter).connections).toEqual([nodes.compressor]);
    expect(asMockNode(nodes.compressor).connections).toEqual([nodes.makeupGain]);
    expect(asMockNode(nodes.makeupGain).connections).toEqual([nodes.limiter]);
    expect(asMockNode(nodes.limiter).connections).toEqual([nodes.ceilingShaper]);
    expect(asMockNode(nodes.ceilingShaper).connections).toEqual([nodes.wetGain]);
    expect(asMockNode(nodes.wetGain).connections).toEqual([output]);
    expect(asMockNode(nodes.bypassGain).connections).toEqual([output]);

    // Wet engaged, dry muted when enabled.
    expect(nodes.wetGain.gain.value).toBe(1);
    expect(nodes.bypassGain.gain.value).toBe(0);

    // Connecting output wires to destination; disconnecting tears down cleanly.
    chain.connect(mock.destination);
    expect(output.connections).toEqual([mock.destination]);
    chain.disconnect();
    expect(output.disconnected).toBe(true);
    expect(asMockNode(nodes.compressor).disconnected).toBe(true);
  });

  it("switches cleanly between processed and unity-gain bypass without dropping routing", () => {
    const mock = createMockAudioContext({ withWaveShaper: false });
    const chain = createVoiceLoudnessChain(mock.ctx, { enabled: false });

    expect(chain.active).toBe(true);
    expect(chain.isEnabled()).toBe(false);
    expect(chain.nodes!.ceilingShaper).toBeNull();
    // Without WaveShaperNode, limiter connects directly to wetGain.
    expect(asMockNode(chain.nodes!.limiter).connections).toEqual([chain.nodes!.wetGain]);
    expect(chain.nodes!.wetGain.gain.value).toBe(0);
    expect(chain.nodes!.bypassGain.gain.value).toBe(1);

    chain.setEnabled(true);
    expect(chain.isEnabled()).toBe(true);
    expect(chain.nodes!.wetGain.gain.value).toBe(1);
    expect(chain.nodes!.bypassGain.gain.value).toBe(0);

    chain.setEnabled(false);
    expect(chain.isEnabled()).toBe(false);
    expect(chain.nodes!.wetGain.gain.value).toBe(0);
    expect(chain.nodes!.bypassGain.gain.value).toBe(1);
  });

  it("returns a safe no-op chain when AudioContext is missing or throws", () => {
    const missing = createVoiceLoudnessChain(null);
    expect(missing.active).toBe(false);
    expect(missing.input).toBeNull();
    expect(missing.output).toBeNull();
    expect(missing.nodes).toBeNull();
    expect(missing.isEnabled()).toBe(true);
    missing.setEnabled(false);
    expect(missing.isEnabled()).toBe(false);
    expect(() => missing.connect(makeBaseNode("dest"))).not.toThrow();
    expect(() => missing.disconnect()).not.toThrow();

    const broken = createMockAudioContext({ throwOnCreate: true });
    const fallback = createVoiceLoudnessChain(broken.ctx);
    expect(fallback.active).toBe(false);
    expect(fallback.nodes).toBeNull();
  });

  it("enforces the -1.5 dBTP brickwall ceiling with zero DC offset and linear passband", () => {
    const ceilingLinear = dbToLinear(-1.5);
    const curve = buildBrickwallCurve(-1.5, 2_048);
    // Even count rounds up to odd so center sample is exact zero.
    expect(curve.length).toBe(2_049);
    expect(curve[1_024]).toBe(0);

    let maxAbs = 0;
    for (const sample of curve) {
      maxAbs = Math.max(maxAbs, Math.abs(sample));
    }
    expect(maxAbs).toBeLessThanOrEqual(ceilingLinear + 1e-6);
    expect(linearToDb(maxAbs)).toBeLessThanOrEqual(-1.49);

    // Hot PCM peaks (including over-0 dBFS transients) stay strictly within -1.5 dBTP,
    // while quiet speech stays linear and unaltered.
    const pcm = new Float32Array([0, 0.25, -0.4, 0.98, -1.6, 2.4]);
    const limited = applyBrickwallCeilingPcm(pcm, -1.5);
    expect(limited[0]).toBe(0);
    expect(limited[1]).toBeCloseTo(0.25, 5);
    expect(limited[2]).toBeCloseTo(-0.4, 5);
    expect(Math.abs(limited[3]!)).toBeLessThanOrEqual(ceilingLinear + 1e-6);
    expect(Math.abs(limited[4]!)).toBeLessThanOrEqual(ceilingLinear + 1e-6);
    expect(Math.abs(limited[5]!)).toBeLessThanOrEqual(ceilingLinear + 1e-6);
    expect(limited[4]!).toBeLessThan(0);
    expect(limited[5]!).toBeGreaterThan(0);
  });

  it("clamps invalid option values safely without breaking defaults", () => {
    const resolved = resolveVoiceLoudnessOptions({
      highPassHz: Number.NaN,
      compressorRatio: 99,
      compressorThresholdDb: 12,
      ceilingDb: 3,
      makeupGainDb: -50,
    });
    expect(resolved.highPassHz).toBe(DEFAULT_VOICE_LOUDNESS_OPTIONS.highPassHz);
    expect(resolved.compressorRatio).toBe(20);
    expect(resolved.compressorThresholdDb).toBe(0);
    expect(resolved.ceilingDb).toBe(0);
    expect(resolved.makeupGainDb).toBe(-12);
    expect(dbToLinear(Number.NaN)).toBe(1);
    expect(linearToDb(0)).toBe(-Infinity);
  });

  describe("connectMediaElement", () => {
    it("connects an audio element through the chain, resumes suspended context, and closes owned context", () => {
      const mock = createMockAudioContext({ state: "suspended" });
      const element = {} as HTMLMediaElement;

      const handle = connectMediaElement(element, {
        createAudioContext: () => mock.ctx,
      });

      expect(handle.active).toBe(true);
      expect(handle.isEnabled()).toBe(true);
      expect(mock.resumed).toBe(true);
      expect(mock.mediaSources).toHaveLength(1);
      expect(mock.mediaSources[0]!.connections).toEqual([handle.chain.input]);
      expect(asMockNode(handle.chain.output).connections).toEqual([mock.destination]);

      handle.setEnabled(false);
      expect(handle.isEnabled()).toBe(false);
      expect(handle.chain.nodes!.bypassGain.gain.value).toBe(1);

      handle.disconnect();
      expect(mock.mediaSources[0]!.disconnected).toBe(true);
      expect(mock.closed).toBe(true);
    });

    it("reuses a cached MediaElementAudioSourceNode on a shared context without closing the shared context", () => {
      const mock = createMockAudioContext();
      const element = {} as HTMLMediaElement;

      const first = connectMediaElement(element, { audioContext: mock.ctx });
      const second = connectMediaElement(element, { audioContext: mock.ctx });

      expect(first.active).toBe(true);
      expect(second.active).toBe(true);
      expect(mock.mediaSourceCalls).toBe(1);

      first.disconnect();
      second.disconnect();
      expect(mock.closed).toBe(false);
    });

    it("skips creating an AudioContext when loudness boost is disabled (negative bypass case)", () => {
      const createAudioContext = vi.fn(() => createMockAudioContext().ctx);
      const element = {} as HTMLMediaElement;

      const handle = connectMediaElement(element, {
        enabled: false,
        createAudioContext,
      });

      expect(handle.active).toBe(false);
      expect(handle.isEnabled()).toBe(false);
      expect(createAudioContext).not.toHaveBeenCalled();
      expect(() => handle.disconnect()).not.toThrow();
    });

    it("falls back safely when AudioContext or createMediaElementSource is unavailable (negative fallback case)", () => {
      vi.stubGlobal("AudioContext", undefined);
      vi.stubGlobal("webkitAudioContext", undefined);
      const element = {} as HTMLMediaElement;

      const noCtx = connectMediaElement(element);
      expect(noCtx.active).toBe(false);

      const noMedia = createMockAudioContext({ withMediaElementSource: false });
      const noSource = connectMediaElement(element, {
        createAudioContext: () => noMedia.ctx as VoiceAudioContextLike,
      });
      expect(noSource.active).toBe(false);
      expect(noMedia.closed).toBe(true);
    });
  });

  describe("processAudioBuffer", () => {
    it("renders an AudioBuffer through the voice chain via OfflineAudioContext", async () => {
      const inputBuffer = fakeAudioBuffer(new Float32Array([0.1, 0.2, 0.3, 0.4]));
      const renderedBuffer = fakeAudioBuffer(new Float32Array([0.15, 0.3, 0.45, 0.6]));
      const mock = createMockAudioContext({ renderedBuffer });

      const result = await processAudioBuffer(inputBuffer, {
        createOfflineAudioContext: (channels, length, sampleRate) => {
          expect(channels).toBe(1);
          expect(length).toBe(4);
          expect(sampleRate).toBe(24_000);
          return mock.ctx;
        },
      });

      expect(result).toBe(renderedBuffer);
      expect(mock.bufferSourceBuffer).toBe(inputBuffer);
      expect(mock.startedAt).toBe(0);
      expect((mock.gains[1] as MockNode).disconnected).toBe(true);
    });

    it("returns the original buffer untouched when disabled or when OfflineAudioContext is unavailable", async () => {
      const inputBuffer = fakeAudioBuffer(new Float32Array([0.2, -0.2]));
      const factory = vi.fn(() => createMockAudioContext({ renderedBuffer: inputBuffer }).ctx);

      const bypassed = await processAudioBuffer(inputBuffer, {
        enabled: false,
        createOfflineAudioContext: factory,
      });
      expect(bypassed).toBe(inputBuffer);
      expect(factory).not.toHaveBeenCalled();

      vi.stubGlobal("OfflineAudioContext", undefined);
      vi.stubGlobal("webkitOfflineAudioContext", undefined);
      const unavailable = await processAudioBuffer(inputBuffer);
      expect(unavailable).toBe(inputBuffer);
    });
  });
});
