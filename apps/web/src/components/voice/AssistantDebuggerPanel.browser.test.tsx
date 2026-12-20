import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../../test/render";
import { useScreenThreadStore } from "../../screenThread/screenThreadState";
import {
  beginAssistantTurn,
  recordAssistantActivation,
  recordScreenSightTelemetry,
  recordTurnLatency,
  resetAssistantDebugForTests,
  useAssistantDebugStore,
} from "../../voice-mode/assistant/assistantDebugStore";
import type {
  ScreenSightV2ControlAction,
  ScreenSightV2DebugResponse,
} from "../../voice-mode/screenSight/screenSightBridge";
import { useVoiceModeStore } from "../../voice-mode/voiceModeStore";
import { AssistantDebuggerPanel } from "./AssistantDebuggerPanel";
import { closeAssistantDebuggerWindow, useAssistantDebuggerStore } from "./assistantDebuggerWindow";
import { GlobalVoiceDock } from "./GlobalVoiceDock";

const PAUSED_DEBUG: ScreenSightV2DebugResponse = {
  ok: true,
  protocolVersion: 2,
  state: "ambient",
  callId: null,
  pausedReason: null,
  capture: {
    backend: "wgc",
    targetFps: 8,
    actualFps: 7.9,
    ambientFrames: 12,
    ambientBytes: 640_000,
    burstFrames: 0,
    burstBytes: 0,
    lastCaptureMs: 6.1,
    targetWindowTitle: "Garden Fence — Paint Shop",
    targetMonitor: null,
  },
  cursor: {
    sampleRateHz: 60,
    samplesInRing: 600,
    screenXY: null,
    windowXY: null,
    dwellMs: 0,
    velocityPxS: 0,
    circling: false,
    uiaHint: null,
  },
  trigger: {
    lastUtterance: null,
    lastTriggerTier: "none",
    lastTriggerReason: null,
    tier0LatencyMs: null,
    lastJevMs: null,
    lastJevScores: null,
  },
  privacy: {
    allowJevApi: false,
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

function seedPaintShopTurn() {
  const turn = beginAssistantTurn({ words: "Ask the paint shop about fence stain" });
  recordAssistantActivation({ kind: "worker", status: "running", label: "Started Paint Shop" });
  recordAssistantActivation({
    kind: "second_look",
    status: "corrected",
    label: "Second Look",
    summary: "Garden Fence → Paint Shop",
    durationMs: 420,
    input: "Send to Garden Fence",
    output: "Send to Paint Shop",
    stages: [{ label: "Check", ms: 420 }],
  });
  recordTurnLatency({ turnId: turn, wait1SilenceMs: 700, wait2SttMs: 300, wait4HelperMs: 1_000 });
}

describe("AssistantDebuggerPanel", () => {
  it("opens on Live Activations with honest unwired counters, keeps Screen Sight one tab away, and moves by arrow keys", async () => {
    resetAssistantDebugForTests();
    useScreenThreadStore.setState({ current: null });
    const actions: ScreenSightV2ControlAction[] = [];
    await using screen = await render(
      <AssistantDebuggerPanel
        onClose={() => undefined}
        fetchDebug={async () => PAUSED_DEBUG}
        sendControl={async (action) => {
          actions.push(action);
          return null;
        }}
        pollIntervalMs={60_000}
      />,
    );

    await expect.element(screen.getByText(/No call turns yet/)).toBeVisible();
    await expect.element(screen.getByText("Tools fired 0 · corrected - · stalled -")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
    // Telemetry has loaded (header badge), yet its controls stay out of view on this tab.
    await expect.element(screen.getByText("Ambient")).toBeVisible();
    expect(screen.getByRole("button", { name: "Pause" }).query()).toBeNull();

    await screen.getByRole("tab", { name: "Screen Sight" }).click();
    await expect.element(screen.getByText("7.9 / 8.0 fps")).toBeVisible();
    await screen.getByRole("button", { name: "Pause" }).click();
    await screen.getByRole("button", { name: "Stop & wipe" }).click();
    expect(actions).toEqual(["pause", "stop"]);

    // After a mouse click inside the tab, arrow keys still move between tabs.
    await screen.getByRole("tab", { name: "Screen Sight" }).click();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(screen.getByRole("tab", { name: "Waterfall" })).toHaveFocus();
    await expect.element(screen.getByText(/No timed turns yet/)).toBeVisible();
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .element(screen.getByRole("tab", { name: "Activations" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("shows counts, a red-outlined corrected row with its local detail, a waterfall bar, and Clear", async () => {
    resetAssistantDebugForTests();
    await using screen = await render(
      <AssistantDebuggerPanel
        onClose={vi.fn()}
        fetchDebug={async () => PAUSED_DEBUG}
        pollIntervalMs={60_000}
      />,
    );
    await act(() => seedPaintShopTurn());

    await expect.element(screen.getByText("Tools fired 1 · corrected 1 · stalled -")).toBeVisible();
    await expect
      .element(screen.getByText("You: “Ask the paint shop about fence stain”"))
      .toBeVisible();
    const corrected = screen.getByRole("button", { name: /Second Look/ });
    expect(corrected.element().closest("[data-assistant-activation-flagged]")).not.toBeNull();
    const running = screen.getByRole("button", { name: /Started Paint Shop/ });
    expect(running.element().closest("[data-assistant-activation-flagged]")).toBeNull();

    await corrected.click();
    await expect.element(corrected).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("Send to Paint Shop")).toBeVisible();

    await screen.getByRole("tab", { name: "Waterfall" }).click();
    await expect.element(screen.getByText("Dead air 2.00 s")).toBeVisible();
    await expect.element(screen.getByText("#1 700 ms · #2 300 ms · #4 1.00 s")).toBeVisible();

    await screen.getByRole("tab", { name: "Activations" }).click();
    await screen.getByRole("button", { name: "Clear" }).click();
    await expect.element(screen.getByText(/No call turns yet/)).toBeVisible();
    expect(useAssistantDebugStore.getState().turns).toHaveLength(0);
  });

  it("filters Readout Gate rows cleanly (speak / brief_chime / hold_silent) and distinguishes 0 ms vs not recorded", async () => {
    resetAssistantDebugForTests();
    await using screen = await render(
      <AssistantDebuggerPanel
        onClose={vi.fn()}
        fetchDebug={async () => PAUSED_DEBUG}
        pollIntervalMs={60_000}
      />,
    );
    await act(() => {
      const turn = beginAssistantTurn({ words: "Check rain chart updates" });
      recordAssistantActivation({
        turnId: turn,
        kind: "readout_gate",
        status: "done",
        label: "Porch Lamp build note",
        summary: "Quietly held in background",
        readoutDecision: "hold_silent",
        durationMs: 0,
      });
      recordAssistantActivation({
        turnId: turn,
        kind: "readout_gate",
        status: "done",
        label: "Rain Chart finished",
        summary: "Short chime played",
        readoutDecision: "brief_chime",
        durationMs: null,
      });
      recordAssistantActivation({
        turnId: turn,
        kind: "readout_gate",
        status: "done",
        label: "Garden Fence needs answer",
        summary: "Spoken aloud",
        readoutDecision: "speak",
        durationMs: 12,
      });
      // Negative case: non-readout_gate row mentioning "speak" must not match Speak filter.
      recordAssistantActivation({
        turnId: turn,
        kind: "worker",
        status: "done",
        label: "Paint Shop worker",
        summary: "Will speak after drying",
        durationMs: 25,
      });
    });

    // Honest duration: 0 ms vs not recorded on done rows.
    expect(
      document.querySelector("[data-readout-decision='hold_silent'] [data-activation-duration]")
        ?.textContent,
    ).toBe("0 ms");
    expect(
      document.querySelector("[data-readout-decision='brief_chime'] [data-activation-duration]")
        ?.textContent,
    ).toBe("not recorded");

    const filters = screen.getByRole("group", { name: "Readout Gate filter" });
    const holdSilentBtn = filters.getByRole("button", { name: /^Hold silent/ });
    await holdSilentBtn.click();
    await expect.element(holdSilentBtn).toHaveAttribute("aria-pressed", "true");
    await expect.element(holdSilentBtn).toHaveFocus();
    await expect.element(screen.getByText("Porch Lamp build note")).toBeVisible();
    expect(screen.getByText("Rain Chart finished").query()).toBeNull();
    expect(screen.getByText("Paint Shop worker").query()).toBeNull();

    const speakBtn = filters.getByRole("button", { name: /^Speak/ });
    await speakBtn.click();
    await expect.element(screen.getByText("Garden Fence needs answer")).toBeVisible();
    expect(screen.getByText("Paint Shop worker").query()).toBeNull();

    // Clicking active filter pill toggles back to All.
    await speakBtn.click();
    await expect.element(screen.getByText("Paint Shop worker")).toBeVisible();
    await expect.element(screen.getByText("Porch Lamp build note")).toBeVisible();

    // Empty-filter state when a decision has zero matches.
    await act(() => {
      resetAssistantDebugForTests();
      const emptyTurn = beginAssistantTurn({ words: "Quiet update only" });
      recordAssistantActivation({
        turnId: emptyTurn,
        kind: "readout_gate",
        status: "done",
        label: "Porch Lamp muted note",
        readoutDecision: "hold_silent",
        durationMs: 0,
      });
    });
    const chimeBtn = filters.getByRole("button", { name: /^Brief chime/ });
    await chimeBtn.click();
    await expect
      .element(screen.getByText("No “Brief chime” Readout Gate updates yet."))
      .toBeVisible();
    await screen.getByRole("button", { name: "Show all" }).click();
    await expect.element(screen.getByText("Porch Lamp muted note")).toBeVisible();
  });

  it("renders collapsed-latency Waterfall stages, rolling p50/p95 strip, honest Wait #1 (setting) and unrecorded turns", async () => {
    resetAssistantDebugForTests();
    await using screen = await render(
      <AssistantDebuggerPanel
        onClose={vi.fn()}
        fetchDebug={async () => PAUSED_DEBUG}
        pollIntervalMs={60_000}
      />,
    );
    await act(() => {
      const t1 = beginAssistantTurn({ words: "Check garden fence", mode: "hands-free" });
      recordTurnLatency({
        turnId: t1,
        wait1SilenceMs: 900,
        wait1IsSetting: true,
        wait2SttMs: 300,
        wait4HelperMs: 800,
        silenceTier: "flat",
        source: "passive",
      });

      const t2 = beginAssistantTurn({ words: "Next task" });
      recordTurnLatency({
        turnId: t2,
        wait1SilenceMs: 0,
        silenceTier: "crisp",
        speculativePrep: { hit: true, triggerMs: 500, savedMs: 310 },
        route: "local_fast",
        tts: { engine: "kokoro", priorityLane: 2, queueWaitMs: 0, sentencePreempted: true },
      });

      const t3 = beginAssistantTurn({ words: "Summarize rain chart" });
      recordTurnLatency({
        turnId: t3,
        wait1SilenceMs: 1_450,
        wait4HelperMs: 1_550,
        silenceTier: "complete",
        speculativePrep: { hit: false, triggerMs: 500 },
        route: "streamed_sonnet",
        routeTtftMs: 280,
        tts: { engine: "system", priorityLane: "worker_summary", queueWaitMs: 65 },
      });

      // Unrecorded waits: must show "not recorded", never fake "0 s" or skew p50/p95.
      const t4 = beginAssistantTurn({ words: "Pending buffered turn" });
      recordTurnLatency({
        turnId: t4,
        route: "buffered_sonnet",
      });
    });

    await screen.getByRole("tab", { name: "Waterfall" }).click();

    // Rolling p50/p95 over sorted measured turns [0, 2000, 3000] -> p50 = 2.00 s, p95 = 3.00 s
    expect(document.querySelector("[data-waterfall-p50]")?.textContent).toBe("2.00 s");
    expect(document.querySelector("[data-waterfall-p95]")?.textContent).toBe("3.00 s");
    expect(document.querySelector("[data-waterfall-sample-count]")?.textContent).toBe("3");
    expect(document.querySelector("[data-waterfall-prep-rate]")?.textContent).toBe("1/2");

    // Wait #1 marked "(setting)" right in the Waterfall line.
    await expect
      .element(screen.getByText("#1 900 ms (setting) · #2 300 ms · #4 800 ms"))
      .toBeVisible();
    expect(document.querySelector("[data-waterfall-wait-setting='true']")).not.toBeNull();

    // Crisp local fast turn with genuine 0 ms, speculative prep hit, Kokoro lane 2 + Preempted.
    await expect.element(screen.getByText("Dead air 0 ms")).toBeVisible();
    await expect.element(screen.getByText("Crisp (0.9s) · 0 ms")).toBeVisible();
    await expect.element(screen.getByText("Prep 500 ms hit · saved 310 ms")).toBeVisible();
    await expect.element(screen.getByText("Local Fast (<0.2s)")).toBeVisible();
    await expect.element(screen.getByText("Kokoro · Lane 2 · 0 ms queue")).toBeVisible();
    await expect.element(screen.getByText("Preempted")).toBeVisible();

    // Streamed Sonnet turn with TTFT + System Voice Lane 5 + Prep miss.
    await expect.element(screen.getByText("Complete (1.45s) · 1.45 s")).toBeVisible();
    await expect.element(screen.getByText("Prep 500 ms miss")).toBeVisible();
    await expect.element(screen.getByText("Streamed Sonnet (280 ms TTFT)")).toBeVisible();
    await expect.element(screen.getByText("System Voice · Lane 5 · 65 ms queue")).toBeVisible();

    // Unrecorded waits turn shows honest "Dead air not recorded".
    await expect.element(screen.getByText("Dead air not recorded")).toBeVisible();
    await expect.element(screen.getByText("Stage timings not recorded")).toBeVisible();
    await expect.element(screen.getByText("Buffered Sonnet")).toBeVisible();
  });

  it("inspects ScreenSight capture modes, JEV scores, Windows UIA cursor target, and active Design Area board context", async () => {
    resetAssistantDebugForTests();
    useScreenThreadStore.setState({ current: null });

    let currentDebug: ScreenSightV2DebugResponse = {
      ...PAUSED_DEBUG,
      cursor: {
        ...PAUSED_DEBUG.cursor,
        uiaHint: { controlType: "Button", name: "Confirm Release" },
      },
      trigger: {
        lastUtterance: { callId: "call-porch", generation: 2, revision: 1 },
        lastTriggerTier: "tier1_jev",
        lastTriggerReason: "cursor dwell on button",
        tier0LatencyMs: 9.5,
        lastJevMs: 38,
        lastJevScores: { refersToScreen: 0.88, needsMotionBurst: 0.14 },
      },
    };

    await using screen = await render(
      <AssistantDebuggerPanel
        onClose={vi.fn()}
        fetchDebug={async () => currentDebug}
        pollIntervalMs={60_000}
      />,
    );

    await act(() => {
      recordScreenSightTelemetry({
        activeSurface: {
          kind: "design-area",
          cardTitle: "Porch Lamp Brightness",
          ownerTitle: "Porch Lamp",
          activeView: "before-after",
        },
      });
    });

    await screen.getByRole("tab", { name: "Screen Sight" }).click();

    // 1-Frame Still + UIA cursor target + JEV scores + Design Area board context.
    await expect.element(screen.getByText("1-Frame Still (<40ms)")).toBeVisible();
    await expect.element(screen.getByText('Cursor over Button "Confirm Release"')).toBeVisible();
    await expect.element(screen.getByText("0.88")).toBeVisible();
    await expect.element(screen.getByText("0.14")).toBeVisible();
    await expect.element(screen.getByText("38 ms")).toBeVisible();
    await expect.element(screen.getByText("Design Area")).toBeVisible();
    await expect.element(screen.getByText("Porch Lamp Brightness")).toBeVisible();
    await expect.element(screen.getByText("before-after")).toBeVisible();

    // Switch to 24 FPS Motion Burst.
    currentDebug = {
      ...currentDebug,
      state: "burst",
      trigger: {
        ...currentDebug.trigger,
        lastJevScores: { refersToScreen: 0.91, needsMotionBurst: 0.78 },
      },
    };
    await screen.getByRole("button", { name: "Refresh Screen Sight telemetry" }).click();
    await expect.element(screen.getByText("24 FPS Motion Burst")).toBeVisible();

    // Switch to Cancelled (No Visual) + null UIA target (negative case: never blank!).
    currentDebug = {
      ...PAUSED_DEBUG,
      cursor: { ...PAUSED_DEBUG.cursor, uiaHint: null },
      trigger: {
        ...PAUSED_DEBUG.trigger,
        lastJevScores: { refersToScreen: 0.12, needsMotionBurst: 0.05 },
      },
    };
    await screen.getByRole("button", { name: "Refresh Screen Sight telemetry" }).click();
    await expect.element(screen.getByText("Cancelled (No Visual)")).toBeVisible();
    await expect.element(screen.getByText("No UIA target")).toBeVisible();

    // Switch to Privacy Paused + missing JEV scores (negative case: "not recorded", never 0.00).
    currentDebug = {
      ...PAUSED_DEBUG,
      state: "paused_private",
      pausedReason: "Password field focused",
    };
    await screen.getByRole("button", { name: "Refresh Screen Sight telemetry" }).click();
    await expect.element(screen.getByText("Privacy Paused")).toBeVisible();
    expect(
      document.querySelector("[data-assistant-debugger-field='jev-refers-to-screen']")?.textContent,
    ).toContain("not recorded");
  });
});

/** A Porch Lamp call with the desktop app's pop-out bridge, reset after the test. */
function usePorchLampCall(bridge: Record<string, unknown>): Disposable {
  const stub = stubGlobal("desktopBridge", bridge);
  const reset = () => {
    closeAssistantDebuggerWindow();
    useAssistantDebuggerStore.setState({ popout: null, inline: false });
    useVoiceModeStore.getState().resetAllForTests();
  };
  reset();
  useVoiceModeStore.getState().joinThread({
    threadRef: scopeThreadRef("env-porch" as EnvironmentId, "thread-porch-lamp" as ThreadId),
    title: "Porch Lamp",
  });
  return {
    [Symbol.dispose]() {
      reset();
      stub[Symbol.dispose]();
    },
  };
}

const click = (element: Element | null | undefined) =>
  act(() => (element as HTMLElement | null | undefined)?.click());
const trigger = () => document.querySelector("[data-assistant-debugger-trigger]");
const openVoiceCard = () => click(document.querySelector("[data-voice-orbs-controls]"));

describe("Assistant debugger in its own window", () => {
  it("opens from the Voice Card, outlives the card, raises on a second press, and docks back", async () => {
    const bridge = {
      allowThreadPopout: vi.fn(async (_name: string) => undefined),
      revealThreadPopout: vi.fn(async (_name: string) => undefined),
      revealWindow: vi.fn(async () => undefined),
    };
    using _call = usePorchLampCall(bridge);
    using open = vi.spyOn(window, "open");
    const debug = vi.fn(async () => PAUSED_DEBUG);
    await using _screen = await render(<GlobalVoiceDock screenSightDebug={debug} />);

    await openVoiceCard();
    await click(trigger());
    await expect.poll(() => useAssistantDebuggerStore.getState().popout).not.toBeNull();
    const popout = useAssistantDebuggerStore.getState().popout!;
    expect(popout.name).toMatch(/^t3-assistant-debugger:\d+$/);
    expect(bridge.allowThreadPopout).toHaveBeenCalledWith(popout.name);
    expect(open).toHaveBeenCalledWith("about:blank", popout.name, "popup,width=560,height=720");
    expect(popout.window.document.title).toBe("Assistant debugger");
    const panel = popout.window.document.querySelector("[data-assistant-debugger='window']");
    expect(panel?.querySelector("[data-assistant-debugger-titlebar]")?.className).toContain(
      "drag-region",
    );
    await expect.poll(() => debug.mock.calls.length).toBeGreaterThan(0);
    expect(document.querySelector("[data-assistant-debugger]")).toBeNull();
    expect(trigger()?.getAttribute("data-assistant-debugger-trigger")).toBe("window");

    // Closing the Voice Card leaves the window open and drawing.
    await click(document.querySelector("[aria-label='Close voice card']"));
    expect(trigger()).toBeNull();
    expect(popout.window.closed).toBe(false);
    expect(
      popout.window.document.querySelector("[data-assistant-debugger='window']"),
    ).not.toBeNull();

    // A second press raises the same window instead of opening another.
    await openVoiceCard();
    await click(trigger());
    expect(bridge.revealThreadPopout).toHaveBeenCalledWith(popout.name);
    expect(open).toHaveBeenCalledTimes(1);

    // Dock inside card closes the window and shows the debugger in the card.
    await click(popout.window.document.querySelector("[data-assistant-debugger-dock]"));
    await expect.poll(() => popout.window.closed).toBe(true);
    expect(useAssistantDebuggerStore.getState().popout).toBeNull();
    expect(bridge.revealWindow).toHaveBeenCalled();
    expect(document.querySelector("[data-assistant-debugger]")).not.toBeNull();

    // Pop out to window moves it back out of the card.
    await click(document.querySelector("[data-assistant-debugger-popout]"));
    await expect.poll(() => useAssistantDebuggerStore.getState().popout).not.toBeNull();
    const second = useAssistantDebuggerStore.getState().popout!;
    expect(second.name).not.toBe(popout.name);
    expect(document.querySelector("[data-assistant-debugger]")).toBeNull();

    // The user closing the window ends it: nothing is left drawing or listening.
    await act(() => second.window.dispatchEvent(new Event("pagehide")));
    expect(useAssistantDebuggerStore.getState()).toMatchObject({ popout: null, inline: false });
    await expect.poll(() => second.window.closed).toBe(true);
    expect(trigger()?.getAttribute("data-assistant-debugger-trigger")).toBe("closed");

    // Stale pagehide on the already-closed first window does not error or disturb state.
    expect(() => popout.window.dispatchEvent(new Event("pagehide"))).not.toThrow();
  });

  it("shows the debugger inside the card when the window is blocked", async () => {
    using _call = usePorchLampCall({
      allowThreadPopout: vi.fn(async () => undefined),
      revealThreadPopout: vi.fn(async () => undefined),
    });
    using _open = vi.spyOn(window, "open").mockReturnValue(null);
    await using _screen = await render(
      <GlobalVoiceDock screenSightDebug={async () => PAUSED_DEBUG} />,
    );

    await openVoiceCard();
    await click(trigger());
    await expect.poll(() => document.querySelector("[data-assistant-debugger]")).not.toBeNull();
    expect(useAssistantDebuggerStore.getState().popout).toBeNull();
    expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
  });
});
