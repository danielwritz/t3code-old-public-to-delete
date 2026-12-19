import "~/index.css";

import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import type {
  ScreenSightV2ControlAction,
  ScreenSightV2DebugResponse,
  ScreenSightV2PartialRequest,
  ScreenSightV2SessionRequest,
  ScreenSightV2State,
} from "../../voice-mode/screenSight/screenSightBridge";
import type { VoiceMicCaptureConfig } from "../../voice-mode/voiceMicCapture";
import { createLocalVoiceLab } from "../../voice-mode/localVoiceControlClient";
import { VoiceModeRuntime, type VoiceRuntimeDrivers } from "../../voice-mode/VoiceModeRuntime";
import { useVoiceModeStore } from "../../voice-mode/voiceModeStore";
import { GlobalVoiceDock } from "./GlobalVoiceDock";

const envId = "env-garden" as EnvironmentId;
const refA = scopeThreadRef(envId, "thread-lamps" as ThreadId);
const refB = scopeThreadRef(envId, "thread-porch" as ThreadId);
const keyA = scopedThreadKey(refA);

const SAMPLE_DEBUG: ScreenSightV2DebugResponse = {
  ok: true,
  protocolVersion: 2,
  state: "burst",
  callId: keyA,
  pausedReason: null,
  capture: {
    backend: "wgc",
    targetFps: 24,
    actualFps: 18.4,
    ambientFrames: 15,
    ambientBytes: 980_000,
    burstFrames: 42,
    burstBytes: 2_450_000,
    lastCaptureMs: 9.2,
    targetWindowTitle: "Garden Lamps — Porch Timer",
    targetMonitor: "Left screen",
  },
  cursor: {
    sampleRateHz: 60,
    samplesInRing: 900,
    screenXY: [412, 628],
    windowXY: [272, 518],
    dwellMs: 680,
    velocityPxS: 12.4,
    circling: true,
    uiaHint: { name: "Save Schedule", controlType: "Button" },
  },
  trigger: {
    lastUtterance: { callId: keyA, generation: 7, revision: 18 },
    lastTriggerTier: "tier0_local",
    lastTriggerReason: "deictic_phrase+cursor_dwell",
    tier0LatencyMs: 0.4,
    lastJevMs: 215,
    lastJevScores: { refers_to_screen_now: 0.94 },
  },
  privacy: {
    allowJevApi: true,
    allowLocalGemini: true,
    winEventHookActive: true,
    blockedCount: 1,
    lastBlockedBy: null,
  },
  paperTrail: {
    logDir: "screen-sight-log",
    retentionHours: 72,
    maxBytes: 5_000_000_000,
    usedBytes: 420_000,
    refCount: 2,
    lastCleanupIso: "2026-12-18T21:35:00.000Z",
  },
  recentRefs: [
    {
      refId: "ss_20261218_163512_a3f1",
      createdAtIso: "2026-12-18T21:35:12.400Z",
      windowTitle: "Garden Lamps — Porch Timer",
      clipMp4Status: "ready",
    },
  ],
};

function useCleanVoiceStore(): Disposable {
  useVoiceModeStore.getState().resetAllForTests();
  return {
    [Symbol.dispose]() {
      useVoiceModeStore.getState().resetAllForTests();
    },
  };
}

describe("Screen Sight v2 voice hook, quiet orb sign, and Assistant Debugger", () => {
  it("arms on 0->1, updates on call switch, wipes on 1->0, and taps partials with cancel/mute", async () => {
    using _voiceStore = useCleanVoiceStore();
    const sessions: ScreenSightV2SessionRequest[] = [];
    const partials: Array<Omit<ScreenSightV2PartialRequest, "cancelled" | "muted">> = [];
    const cancels: Array<{
      callId: string;
      generation: number;
      revision: number;
      muted?: boolean;
    }> = [];
    let micConfig: VoiceMicCaptureConfig | null = null;
    let onPartialCb: ((p: { committed: string; tentative: string }) => void) | undefined;

    const drivers: Partial<VoiceRuntimeDrivers> = {
      readThreadProjection: () => undefined,
      readShell: () => null,
      getShell: () => null,
      readProviders: () => undefined,
      readConnection: () =>
        ({ environmentId: envId, httpBaseUrl: "http://127.0.0.1:4242" }) as never,
      readTranscriptionDestination: () => ({}),
      playChime: () => {},
      probeLocalKokoro: async () => ({ available: false, loading: false }),
      localVoiceLab: createLocalVoiceLab({
        manifest: async () => null,
        command: async () => ({ ok: false, reason: "disconnected" }),
      }),
      prewarmSpeech: () => {},
      createMicCapture: (config) => {
        micConfig = config;
        return {
          start: () => {
            config.onReady();
            return Promise.resolve();
          },
          flushPushToTalk: () => {},
          stop: () => {},
        };
      },
      createLiveSpeechStream: (opts) => {
        onPartialCb = opts.onPartial;
        return {
          feed: () => {},
          finish: async () => null,
          cancel: () => {},
          closed: Promise.resolve(),
        };
      },
      screenSight: {
        syncSession: async (req) => {
          sessions.push(req);
          return null;
        },
        tapPartial: (req) => {
          partials.push(req);
        },
        cancelPartial: (input) => {
          cancels.push(input);
        },
        clearPendingPartial: () => {},
        noteUtterance: () => {},
      },
    };

    await using _screen = await render(<VoiceModeRuntime drivers={drivers} />);
    expect(sessions).toEqual([]);

    // 0 -> 1 arms ambient watching.
    await act(async () => {
      useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Garden Lamps" });
    });
    expect(sessions.at(-1)).toEqual({
      active: true,
      callId: keyA,
      threadTitle: "Garden Lamps",
      activeCallCount: 1,
    });

    // Mid-speech onPartial taps with monotonic (callId, generation, revision).
    await act(async () => {
      micConfig?.onSpeechStart(false, []);
      onPartialCb?.({ committed: "look at", tentative: "this button" });
    });
    expect(partials).toHaveLength(1);
    expect(partials[0]).toMatchObject({
      callId: keyA,
      generation: 1,
      revision: 1,
      committed: "look at",
      tentative: "this button",
    });

    // Speech cancel flushes cancelPartial immediately.
    await act(async () => {
      micConfig?.onSpeechCancel?.();
    });
    expect(cancels.at(-1)).toMatchObject({
      callId: keyA,
      generation: 1,
      revision: 2,
      muted: false,
    });

    // Muting mid-speech flushes muted: true immediately.
    await act(async () => {
      micConfig?.onSpeechStart(false, []);
      onPartialCb?.({ committed: "hold on", tentative: "" });
      useVoiceModeStore.getState().setMicMuted(true);
    });
    expect(cancels.at(-1)).toMatchObject({
      callId: keyA,
      generation: 2,
      muted: true,
    });

    // Switching active call updates session; leaving last call (1 -> 0) wipes RAM.
    await act(async () => {
      useVoiceModeStore.getState().joinThread({ threadRef: refB, title: "Porch Timer" });
    });
    expect(sessions.at(-1)).toMatchObject({
      active: true,
      threadTitle: "Porch Timer",
      activeCallCount: 2,
    });

    await act(async () => {
      useVoiceModeStore.getState().leaveAll();
    });
    expect(sessions.at(-1)).toEqual({
      active: false,
      callId: null,
      threadTitle: null,
      activeCallCount: 0,
    });
  });

  it("shows a minimal quiet Sight sign with zero FPS clutter and Pause/Resume/Stop controls", async () => {
    using _voiceStore = useCleanVoiceStore();
    const controlActions: ScreenSightV2ControlAction[] = [];
    const sendControl = async (action: ScreenSightV2ControlAction) => {
      controlActions.push(action);
      const nextState: ScreenSightV2State =
        action === "pause" ? "paused_user" : action === "resume" ? "ambient" : "off";
      useVoiceModeStore
        .getState()
        .setScreenSightV2(
          nextState === "off" ? null : { state: nextState, pausedReason: null, callId: keyA },
        );
      return { ok: true as const, state: nextState, ramCleared: nextState === "off" };
    };

    await act(async () => {
      const store = useVoiceModeStore.getState();
      store.joinThread({ threadRef: refA, title: "Garden Lamps" });
      store.setScreenSightV2({ state: "burst", pausedReason: null, callId: keyA });
    });

    await using _screen = await render(<GlobalVoiceDock screenSightControl={sendControl} />);

    const sign = document.querySelector<HTMLElement>("[data-screen-sight-sign='burst']")!;
    expect(sign).not.toBeNull();
    expect(sign.textContent).toBe("Sight · Capturing");
    // Locked rule: zero FPS or telemetry numbers on the live orb/screen.
    expect(document.body.innerText).not.toMatch(/\bfps\b|Hz|MB|KB/i);

    // Pause -> Resume -> Stop all flow through /v2/control cleanly.
    await page.getByRole("button", { name: "Pause Screen Sight" }).click();
    expect(controlActions).toEqual(["pause"]);
    expect(document.querySelector("[data-screen-sight-sign='paused_user']")?.textContent).toBe(
      "Sight paused",
    );

    await page.getByRole("button", { name: "Resume Screen Sight" }).click();
    expect(controlActions).toEqual(["pause", "resume"]);
    expect(document.querySelector("[data-screen-sight-sign='ambient']")?.textContent).toBe("Sight");

    await page.getByRole("button", { name: "Stop Screen Sight" }).click();
    expect(controlActions).toEqual(["pause", "resume", "stop"]);
    expect(document.querySelector("[data-screen-sight-sign]")).toBeNull();
  });

  it("polls /v2/debug ONLY while Assistant Debugger is open, renders telemetry, and cleans up on close", async () => {
    using _voiceStore = useCleanVoiceStore();
    using _timers = fakeTimers();
    const debugSpy = vi.fn(async () => SAMPLE_DEBUG);

    await act(async () => {
      const store = useVoiceModeStore.getState();
      store.joinThread({ threadRef: refA, title: "Garden Lamps" });
      store.setScreenSightV2({ state: "burst", pausedReason: null, callId: keyA });
    });

    await using _screen = await render(<GlobalVoiceDock screenSightDebug={debugSpy} />);

    // Open full Voice Card: Assistant Debugger is closed by default -> zero debug polls!
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-voice-orbs-controls]")!.click();
    });
    expect(document.querySelector("[data-assistant-debugger]")).toBeNull();
    expect(debugSpy).toHaveBeenCalledTimes(0);

    // Open Assistant Debugger -> polls immediately and displays FPS, backend, cursor, trigger, privacy, paper trail.
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-assistant-debugger-trigger]")!.click();
      await Promise.resolve();
    });
    expect(debugSpy).toHaveBeenCalledTimes(1);
    const panel = document.querySelector<HTMLElement>("[data-assistant-debugger]")!;
    expect(panel).not.toBeNull();
    expect(panel.getAttribute("tabindex")).toBe("-1");
    expect(panel.textContent).toContain("18.4 / 24.0 fps");
    expect(panel.textContent).toContain("WGC");
    expect(panel.textContent).toContain("Save Schedule");
    expect(panel.textContent).toContain("tier0_local");
    expect(panel.textContent).toContain("JEV API (daemon)");
    expect(panel.textContent).toContain("Gemini threads");
    expect(panel.textContent).toContain("2 · 72 h");

    // Advance 1 poll interval while open -> polls once more.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(debugSpy).toHaveBeenCalledTimes(2);

    // Clicking inside the panel keeps focus inside, and Escape closes it and returns focus to trigger.
    await act(async () => {
      panel.focus();
      panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector("[data-assistant-debugger]")).toBeNull();
    expect(document.activeElement).toBe(
      document.querySelector("[data-assistant-debugger-trigger]"),
    );

    // Advancing timers after close MUST NOT poll again!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(debugSpy).toHaveBeenCalledTimes(2);
  });
});
