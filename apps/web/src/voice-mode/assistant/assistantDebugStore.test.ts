import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ScreenSightV2DebugResponse } from "../screenSight/screenSightBridge";
import { useVoiceModeStore } from "../voiceModeStore";
import {
  ASSISTANT_DEBUG_MAX_ACTIVATIONS,
  ASSISTANT_DEBUG_MAX_TURNS,
  abortAssistantTurn,
  assistantDebugCounters,
  assistantDebugCounterTelemetry,
  beginAssistantTurn,
  clearAssistantDebug,
  computeLatencyPercentiles,
  expireStaleActivations,
  hasRecordedLatency,
  recordAssistantActivation,
  recordScreenSightDebugPoll,
  recordScreenSightTelemetry,
  recordTurnLatency,
  resetAssistantDebugForTests,
  resolveReadoutDecision,
  startAssistantDebugBridge,
  stopAssistantDebugBridge,
  useAssistantDebugStore,
} from "./assistantDebugStore";

const memory = new Map<string, string>();
vi.stubGlobal("window", {
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    removeItem: (key: string) => void memory.delete(key),
  },
});

const debug = () => useAssistantDebugStore.getState();
const voice = () => useVoiceModeStore.getState();
const porchRef = scopeThreadRef("env-garden" as EnvironmentId, "thread-porch" as ThreadId);

function makeScreenSightSnapshot(
  overrides: Partial<ScreenSightV2DebugResponse["trigger"]> = {},
): ScreenSightV2DebugResponse {
  return {
    ok: true,
    protocolVersion: 2,
    state: "ambient",
    callId: "call-porch",
    pausedReason: null,
    capture: {
      backend: "wgc",
      targetFps: 8,
      actualFps: 8,
      ambientFrames: 10,
      ambientBytes: 500_000,
      burstFrames: 0,
      burstBytes: 0,
      lastCaptureMs: 5,
      targetWindowTitle: "Porch Lamp",
      targetMonitor: null,
    },
    cursor: {
      sampleRateHz: 60,
      samplesInRing: 120,
      screenXY: null,
      windowXY: null,
      dwellMs: 0,
      velocityPxS: 0,
      circling: false,
      uiaHint: null,
    },
    trigger: {
      lastUtterance: { callId: "call-porch", generation: 1, revision: 1 },
      lastTriggerTier: "tier1_jev",
      lastTriggerReason: "pointer dwell",
      tier0LatencyMs: 12,
      lastJevMs: 88,
      lastJevScores: { refersToScreen: 0.85, needsMotionBurst: 0.12 },
      ...overrides,
    },
    privacy: {
      allowJevApi: true,
      allowLocalGemini: true,
      winEventHookActive: true,
      blockedCount: 0,
      lastBlockedBy: null,
    },
    paperTrail: {
      logDir: "screen-sight-log",
      retentionHours: 72,
      maxBytes: 1_000_000_000,
      usedBytes: 0,
      refCount: 0,
      lastCleanupIso: null,
    },
    recentRefs: [],
  };
}

describe("assistantDebugStore", () => {
  beforeEach(() => {
    resetAssistantDebugForTests();
    voice().resetAllForTests();
  });

  it("keeps the last 50 turns and 250 activations, dropping rows of dropped turns", () => {
    for (let i = 0; i < ASSISTANT_DEBUG_MAX_TURNS + 10; i += 1) {
      beginAssistantTurn({ words: `Porch lamp ${i}` });
      recordAssistantActivation({ kind: "stt", status: "done" });
    }
    expect(debug().turns).toHaveLength(ASSISTANT_DEBUG_MAX_TURNS);
    expect(debug().turns[0]!.words).toBe("Porch lamp 10");
    const kept = new Set(debug().turns.map((turn) => turn.id));
    expect(debug().activations.every((row) => kept.has(row.turnId))).toBe(true);

    for (let i = 0; i < ASSISTANT_DEBUG_MAX_ACTIVATIONS + 20; i += 1) {
      recordAssistantActivation({ kind: "worker", status: "done" });
    }
    expect(debug().activations).toHaveLength(ASSISTANT_DEBUG_MAX_ACTIVATIONS);

    clearAssistantDebug();
    expect(debug().turns).toHaveLength(0);
    expect(debug().activations).toHaveLength(0);
    expect(debug().currentTurnId).toBeNull();
  });

  it("groups rows under the open turn, updates by id, and counts tools, corrections and stalls", () => {
    const fence = beginAssistantTurn({ words: "Paint the garden fence" });
    const helper = recordAssistantActivation({ kind: "call_helper", status: "running" });
    recordAssistantActivation({ id: helper, kind: "call_helper", status: "done", durationMs: 840 });
    recordAssistantActivation({ kind: "worker", status: "done", summary: "Paint Shop" });
    recordAssistantActivation({ kind: "second_look", status: "corrected" });
    const shop = beginAssistantTurn({ words: "Ask the paint shop" });
    recordAssistantActivation({ kind: "tts", status: "stalled" });
    recordAssistantActivation({ kind: "local_nav", status: "done", turnId: fence });

    const rows = debug().activations;
    expect(rows.find((row) => row.id === helper)).toMatchObject({
      status: "done",
      durationMs: 840,
      type: "Agent",
      turnId: fence,
    });
    expect(rows.filter((row) => row.turnId === shop).map((row) => row.kind)).toEqual(["tts"]);
    expect(assistantDebugCounters(rows)).toEqual({
      toolsFired: 2,
      correctedCount: 1,
      stallCount: 1,
    });
    expect(assistantDebugCounters([])).toEqual({ toolsFired: 0, correctedCount: 0, stallCount: 0 });
  });

  it("reports null for unwired corrected/stalled counters and honest 0 once wired", () => {
    beginAssistantTurn({ words: "Check rain chart" });
    recordAssistantActivation({ kind: "stt", status: "done", source: "passive" });
    expect(assistantDebugCounterTelemetry(debug().activations, debug().wiredKinds)).toMatchObject({
      toolsFired: 0,
      correctedDisplay: null,
      stalledDisplay: null,
    });

    recordAssistantActivation({ kind: "second_look", status: "done", source: "wired" });
    recordAssistantActivation({ kind: "tts", status: "done", source: "wired" });
    expect(assistantDebugCounterTelemetry(debug().activations, debug().wiredKinds)).toMatchObject({
      correctedDisplay: 0,
      stalledDisplay: 0,
    });
  });

  it("merges waits into the waterfall and sums only measured waits as dead air", () => {
    const turn = beginAssistantTurn({ mode: "hold-release" });
    recordTurnLatency({ turnId: turn, wait1SilenceMs: 120, wait2SttMs: 310 });
    recordTurnLatency({ turnId: turn, wait4HelperMs: 900.4, wait5TtsMs: Number.NaN });
    expect(debug().turns[0]!.latency).toEqual({
      wait1SilenceMs: 120,
      wait2SttMs: 310,
      wait3ScreenSightMs: null,
      wait4HelperMs: 900,
      wait5TtsMs: null,
      deadAirMs: 1_330,
    });
    expect(debug().turns[0]!.mode).toBe("hold-release");
  });

  it("merges extended collapsed-latency stage telemetry and rejects invalid values", () => {
    const turn = beginAssistantTurn({ words: "Open rain chart" });
    recordTurnLatency({
      turnId: turn,
      wait1SilenceMs: 880,
      silenceTier: "crisp",
      speculativePrep: { hit: true, triggerMs: 500, savedMs: 310 },
    });
    recordTurnLatency({
      turnId: turn,
      wait4HelperMs: 140,
      route: "streamed_sonnet",
      routeTtftMs: 140,
      tts: {
        engine: "kokoro",
        priorityLane: "helper_reply",
        queueWaitMs: 0,
        sentencePreempted: true,
      },
    });
    expect(debug().turns[0]!.latency).toMatchObject({
      wait1SilenceMs: 880,
      wait4HelperMs: 140,
      deadAirMs: 1_020,
      silenceTier: "crisp",
      speculativePrep: { hit: true, triggerMs: 500, savedMs: 310 },
      route: "streamed_sonnet",
      routeTtftMs: 140,
      tts: { engine: "kokoro", priorityLane: 2, queueWaitMs: 0, sentencePreempted: true },
    });

    // Negative cases: invalid enums, out-of-range priority lanes, and negative durations are ignored.
    const invalidTurn = beginAssistantTurn({ words: "Bad metrics" });
    recordTurnLatency({
      turnId: invalidTurn,
      wait1SilenceMs: -10,
      silenceTier: "bogus" as never,
      route: "unknown" as never,
      routeTtftMs: -5,
      tts: {
        engine: "unknown" as never,
        priorityLane: 9,
        queueWaitMs: -2,
      },
    });
    const invalidLatency = debug().turns[1]!.latency!;
    expect(hasRecordedLatency(invalidLatency)).toBe(false);
    expect(invalidLatency.silenceTier).toBeUndefined();
    expect(invalidLatency.route).toBeUndefined();
    expect(invalidLatency.routeTtftMs).toBeUndefined();
    expect(invalidLatency.tts).toBeUndefined();

    // Out-of-range priorityLane 0 or float is also rejected.
    recordTurnLatency({
      turnId: invalidTurn,
      tts: { engine: "system", priorityLane: 0, queueWaitMs: 25 },
    });
    expect(debug().turns[1]!.latency!.tts).toEqual({ engine: "system", queueWaitMs: 25 });
  });

  it("computes rolling p50/p95 dead air while excluding unrecorded turns and keeping genuine 0 ms turns", () => {
    const t1 = beginAssistantTurn({ words: "Instant local nav" });
    recordTurnLatency({
      turnId: t1,
      wait1SilenceMs: 0,
      route: "local_fast",
      speculativePrep: { hit: true, savedMs: 200 },
    });
    const t2 = beginAssistantTurn({ words: "Metadata only" });
    recordTurnLatency({ turnId: t2, route: "buffered_sonnet" });
    const t3 = beginAssistantTurn({ words: "Porch lamp check" });
    recordTurnLatency({
      turnId: t3,
      wait1SilenceMs: 400,
      wait4HelperMs: 600,
      speculativePrep: { hit: false },
    });
    const t4 = beginAssistantTurn({ words: "Garden fence stain" });
    recordTurnLatency({ turnId: t4, wait1SilenceMs: 900, wait4HelperMs: 1_100 });
    const t5 = beginAssistantTurn({ words: "Rain chart forecast" });
    recordTurnLatency({ turnId: t5, wait1SilenceMs: 1_450, wait4HelperMs: 1_550 });

    expect(hasRecordedLatency(debug().turns[0]!.latency)).toBe(true);
    expect(hasRecordedLatency(debug().turns[1]!.latency)).toBe(false);
    // Recorded dead air samples sorted: [0, 1000, 2000, 3000] (unrecorded t2 excluded)
    expect(computeLatencyPercentiles(debug().turns)).toEqual({
      sampleCount: 4,
      p50Ms: 1_000,
      p95Ms: 3_000,
      speculativeHits: 1,
      speculativeTotal: 2,
    });
  });

  it("never keeps tokens, keys or audio in summaries or details", () => {
    // Fake look-alike secrets are joined at runtime so no literal sits in the source.
    const bearer = ["Bearer", "porchlamp".repeat(3)].join(" ");
    const skKey = ["sk", "gardenfence".repeat(2)].join("-");
    const clip = "QmFzZTY0".repeat(8);
    beginAssistantTurn({ words: "Porch lamp" });
    recordAssistantActivation({
      kind: "call_helper",
      status: "done",
      summary: `${bearer} used`,
      input: `key ${skKey} and token: xyz`,
      output: {
        reply: "Lamp on at dusk",
        accessToken: "porch-paint-value",
        audio: clip,
        pcm: new Uint8Array([1, 2, 3]),
        outputTokens: 42,
      },
    });
    const row = debug().activations[0]!;
    const all = JSON.stringify(row);
    expect(all).not.toContain("porchlamp");
    expect(all).not.toContain("gardenfence");
    expect(all).not.toContain("porch-paint-value");
    expect(all).not.toContain("QmFzZTY0");
    expect(all).not.toContain("xyz");
    expect(row.output).toContain("Lamp on at dusk");
    expect(row.output).toContain('"outputTokens": 42');
    expect(row.output).toContain("[binary dropped]");
    // Plain words that only mention a key stay readable.
    recordAssistantActivation({ kind: "stt", status: "done", output: "Find the garden key" });
    expect(debug().activations[1]!.output).toBe("Find the garden key");
  });

  it("resolves Readout Gate decisions accurately and never misclassifies unrelated rows", () => {
    beginAssistantTurn({ words: "Check rain chart" });
    recordAssistantActivation({
      kind: "readout_gate",
      status: "done",
      label: "Readout Gate",
      summary: "Background porch build muted",
      readoutDecision: "hold_silent",
    });
    recordAssistantActivation({
      kind: "readout_gate",
      status: "done",
      label: "Readout Gate",
      output: { decision: "brief_chime", reason: "worker finished" },
    });
    // Negative cases: non-readout_gate row mentioning "speak", and unknown readout_gate output.
    recordAssistantActivation({
      kind: "worker",
      status: "done",
      summary: "Agent will speak about garden fence later",
    });
    recordAssistantActivation({
      kind: "readout_gate",
      status: "done",
      summary: "unknown verdict",
    });

    const rows = debug().activations;
    expect(resolveReadoutDecision(rows[0]!)).toBe("hold_silent");
    expect(resolveReadoutDecision(rows[1]!)).toBe("brief_chime");
    expect(resolveReadoutDecision(rows[2]!)).toBeNull();
    expect(resolveReadoutDecision(rows[3]!)).toBeNull();
  });

  it("sanitizes Screen Sight telemetry bounds and redacts sensitive text", () => {
    const skKey = ["sk", "rainchart".repeat(2)].join("-");
    recordScreenSightTelemetry({
      captureMode: "cancel",
      refersToScreen: 0.22,
      needsMotionBurst: 0.08,
      jevMs: 36.6,
      uiaTarget: { controlType: "Button", name: `Confirm ${skKey}` },
      activeSurface: {
        kind: "design-area",
        cardTitle: "Garden Fence Stain",
        ownerTitle: "Paint Shop",
      },
      updatedAtMs: 5_000,
    });
    expect(debug().screenSightTelemetry).toMatchObject({
      captureMode: "cancelled",
      refersToScreen: 0.22,
      needsMotionBurst: 0.08,
      jevMs: 37,
      activeSurface: {
        kind: "design-area",
        cardTitle: "Garden Fence Stain",
        ownerTitle: "Paint Shop",
      },
    });
    expect(debug().screenSightTelemetry!.uiaTarget!.name).not.toContain("rainchart");

    // Negative cases: out-of-range JEV probabilities and negative latency become null.
    recordScreenSightTelemetry({
      refersToScreen: 1.4,
      needsMotionBurst: -0.2,
      jevMs: -15,
    });
    expect(debug().screenSightTelemetry!.refersToScreen).toBeNull();
    expect(debug().screenSightTelemetry!.needsMotionBurst).toBeNull();
    expect(debug().screenSightTelemetry!.jevMs).toBeNull();
  });

  describe("passive voice bridge & #295 guards", () => {
    it("turns one spoken turn into mic, STT and TTS rows plus a waterfall marked with wait1IsSetting", () => {
      let clock = 10_000;
      const stop = startAssistantDebugBridge(() => clock, { enableWatchdog: false });
      voice().joinThread({ threadRef: porchRef, title: "Porch Lamp" });
      const callKey = voice().sessionOrder[0]!;

      voice().setMicState({ micPhase: "speech-detected" });
      clock += 2_000;
      voice().setMicState({ micPhase: "processing" });
      clock += 400;
      voice().setMicState({ micPhase: "listening", liveTranscript: "Turn on the porch lamp" });
      clock += 1_100;
      voice().setSpeakingState({ speakingThreadKey: callKey, effectiveTtsLabel: "Kokoro" });
      clock += 900;
      voice().setSpeakingState({ speakingThreadKey: null });
      stop();

      const [turn] = debug().turns;
      expect(turn).toMatchObject({
        words: "Turn on the porch lamp",
        callTitle: "Porch Lamp",
        mode: "hands-free",
      });
      expect(turn!.latency).toMatchObject({
        wait1SilenceMs: voice().settings.silenceMs,
        wait1IsSetting: true,
        wait2SttMs: 400,
        wait4HelperMs: 1_100,
      });
      expect(debug().activations.map((row) => [row.kind, row.status, row.durationMs])).toEqual([
        ["mic_vad", "done", 2_000],
        ["stt", "done", 400],
        ["tts", "done", 900],
      ]);
    });

    it("records nothing without a call, and skips kinds that real wiring already reports", () => {
      const stop = startAssistantDebugBridge(() => 1, { enableWatchdog: false });
      voice().setMicState({ micPhase: "speech-detected" });
      voice().setMicState({ micPhase: "processing" });
      expect(debug().turns).toHaveLength(0);

      voice().setMicState({ micPhase: "idle" });
      recordAssistantActivation({ kind: "mic_vad", status: "done" });
      clearAssistantDebug();
      voice().joinThread({ threadRef: porchRef, title: "Porch Lamp" });
      voice().setMicState({ micPhase: "speech-detected" });
      voice().setMicState({ micPhase: "processing" });
      stop();
      expect(debug().activations.map((row) => row.kind)).toEqual(["stt"]);
    });

    it("guards the voice store listener in try/catch and prevents duplicate or stale-stop teardown", () => {
      let shouldThrow = true;
      const stopThrowing = startAssistantDebugBridge(
        () => {
          if (shouldThrow) throw new Error("clock fault");
          return 5_000;
        },
        { enableWatchdog: false },
      );
      // Duplicate start does not register a second subscriber.
      const stopDuplicate = startAssistantDebugBridge(() => 5_000, { enableWatchdog: false });

      expect(() => voice().joinThread({ threadRef: porchRef, title: "Porch Lamp" })).not.toThrow();
      expect(() => voice().setMicState({ micPhase: "speech-detected" })).not.toThrow();
      expect(voice().micPhase).toBe("speech-detected");

      shouldThrow = false;
      stopThrowing();
      stopDuplicate();

      // Restarting creates a new bridge generation; an older stop handle cannot tear it down.
      let clock = 20_000;
      const stopNew = startAssistantDebugBridge(() => clock, { enableWatchdog: false });
      stopThrowing();
      voice().setMicState({ micPhase: "idle" });
      clock += 100;
      voice().setMicState({ micPhase: "speech-detected" });
      expect(debug().turns).toHaveLength(1);
      stopNew();
    });

    it("never double-counts Screen Sight in dead air even when the debug poll arrives after first sound", () => {
      let clock = 10_000;
      const stop = startAssistantDebugBridge(() => clock, { enableWatchdog: false });
      voice().joinThread({ threadRef: porchRef, title: "Porch Lamp" });
      const callKey = voice().sessionOrder[0]!;

      voice().setMicState({ micPhase: "speech-detected" });
      clock += 1_500;
      voice().setMicState({ micPhase: "processing" });
      clock += 300;
      voice().setMicState({ micPhase: "listening", liveTranscript: "Look at the rain chart" });
      clock += 1_000;
      // First sound arrives BEFORE Screen Sight debug poll fires: wait4 = 1000.
      voice().setSpeakingState({ speakingThreadKey: callKey });
      expect(debug().turns[0]!.latency).toMatchObject({
        wait3ScreenSightMs: null,
        wait4HelperMs: 1_000,
      });

      // Now Screen Sight poll arrives reporting 12 + 88 = 100 ms: wait4 adjusts to 900 so total stays 1000!
      recordScreenSightDebugPoll(makeScreenSightSnapshot());
      const latency = debug().turns[0]!.latency!;
      expect(latency.wait3ScreenSightMs).toBe(100);
      expect(latency.wait4HelperMs).toBe(900);
      expect((latency.wait3ScreenSightMs ?? 0) + (latency.wait4HelperMs ?? 0)).toBe(1_000);

      // Negative case: poll with null tier0 and null jev does NOT fabricate 0 ms.
      recordScreenSightDebugPoll(
        makeScreenSightSnapshot({
          lastUtterance: { callId: "call-porch", generation: 1, revision: 2 },
          tier0LatencyMs: null,
          lastJevMs: null,
        }),
      );
      const lastScreenRow = debug().activations.at(-1)!;
      expect(lastScreenRow.kind).toBe("screen_sight");
      expect(lastScreenRow.durationMs).toBeNull();
      expect(debug().turns[0]!.latency!.wait3ScreenSightMs).toBe(100);
      stop();
    });

    it("settles stuck Running rows on call end, mic abort, turn abort, and watchdog timeout", () => {
      let clock = 10_000;
      const stop = startAssistantDebugBridge(() => clock, { enableWatchdog: false });
      voice().joinThread({ threadRef: porchRef, title: "Porch Lamp" });

      // 1) Speech aborted back to listening without processing: mic_vad must not stay Running.
      voice().setMicState({ micPhase: "speech-detected" });
      clock += 600;
      voice().setMicState({ micPhase: "listening" });
      expect(debug().activations[0]).toMatchObject({
        kind: "mic_vad",
        status: "done",
        durationMs: 600,
      });

      // 2) Call ends while STT and a wired helper row are Running: both settle cleanly.
      clock += 500;
      voice().setMicState({ micPhase: "speech-detected" });
      clock += 1_000;
      voice().setMicState({ micPhase: "processing" });
      recordAssistantActivation({
        kind: "call_helper",
        status: "running",
        startedAtMs: clock,
      });
      clock += 700;
      voice().leaveAll();
      expect(debug().activations.some((row) => row.status === "running")).toBe(false);
      const sttRow = debug().activations.find((row) => row.kind === "stt")!;
      const helperRow = debug().activations.find((row) => row.kind === "call_helper")!;
      expect(sttRow).toMatchObject({ status: "failed", durationMs: 700 });
      expect(helperRow).toMatchObject({ status: "failed", durationMs: 700 });
      stop();

      // 3) Explicit turn abort settles only that turn's running rows.
      const abortedTurn = beginAssistantTurn({ words: "Paint the porch", startedAtMs: 30_000 });
      recordAssistantActivation({
        turnId: abortedTurn,
        kind: "call_helper",
        status: "running",
        startedAtMs: 30_000,
      });
      expect(
        abortAssistantTurn({ turnId: abortedTurn, reason: "User cancelled", nowMs: 30_850 }),
      ).toBe(1);
      expect(debug().activations.at(-1)).toMatchObject({
        status: "failed",
        durationMs: 850,
      });

      // 4) Watchdog expiry: stalls old running rows, leaves fresh running and waiting rows untouched.
      const watchTurn = beginAssistantTurn({ words: "Rain chart check", startedAtMs: 50_000 });
      const staleId = recordAssistantActivation({
        turnId: watchTurn,
        kind: "call_helper",
        status: "running",
        startedAtMs: 50_000,
      });
      const freshId = recordAssistantActivation({
        turnId: watchTurn,
        kind: "stt",
        status: "running",
        startedAtMs: 90_000,
      });
      const waitingId = recordAssistantActivation({
        turnId: watchTurn,
        kind: "worker",
        status: "waiting",
        startedAtMs: 50_000,
      });
      expect(expireStaleActivations(96_000, 45_000)).toBe(1);
      expect(debug().activations.find((r) => r.id === staleId)).toMatchObject({
        status: "stalled",
        durationMs: 46_000,
      });
      expect(debug().activations.find((r) => r.id === freshId)!.status).toBe("running");
      expect(debug().activations.find((r) => r.id === waitingId)!.status).toBe("waiting");
    });

    it("auto-expires stuck Running rows via bounded bridge watchdog timer and cleans up on stop", () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(100_000);
        const stop = startAssistantDebugBridge(undefined, { runningTimeoutMs: 5_000 });
        const turn = beginAssistantTurn({ words: "Porch lamp timer", startedAtMs: 100_000 });
        const id = recordAssistantActivation({
          turnId: turn,
          kind: "call_helper",
          status: "running",
          startedAtMs: 100_000,
        });

        vi.advanceTimersByTime(4_999);
        expect(debug().activations.find((r) => r.id === id)!.status).toBe("running");

        vi.advanceTimersByTime(2);
        expect(debug().activations.find((r) => r.id === id)).toMatchObject({
          status: "stalled",
          durationMs: 5_000,
        });

        // After stop, no timer fires on newly added running rows.
        stop();
        const afterStopId = recordAssistantActivation({
          turnId: turn,
          kind: "call_helper",
          status: "running",
          startedAtMs: 105_001,
        });
        vi.advanceTimersByTime(10_000);
        expect(debug().activations.find((r) => r.id === afterStopId)!.status).toBe("running");
        stopAssistantDebugBridge();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
