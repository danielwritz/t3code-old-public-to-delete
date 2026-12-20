import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useVoiceModeStore } from "../../voice-mode/voiceModeStore";
import { GlobalVoiceDock, VOICE_MIC_PAUSED_EVENT } from "./GlobalVoiceDock";
import { VOICE_DOCK_STORAGE_KEY } from "./voiceOrbPlacement";

const envId = "env-garden" as EnvironmentId;
const fenceRef = scopeThreadRef(envId, "thread-garden-fence" as ThreadId);
const lampRef = scopeThreadRef(envId, "thread-porch-lamp" as ThreadId);

function useCleanVoiceStore(): Disposable {
  useVoiceModeStore.getState().resetAllForTests();
  localStorage.removeItem(VOICE_DOCK_STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      useVoiceModeStore.getState().resetAllForTests();
      localStorage.removeItem(VOICE_DOCK_STORAGE_KEY);
    },
  };
}

function rectsOverlap(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

describe("GlobalVoiceDock magnetic dock, obstacle avoidance, and unified status row", () => {
  it("defaults to bottom-right-rail on /tasks and clears Design Area buttons without mid-screen overlap", async () => {
    using _voiceStore = useCleanVoiceStore();
    const initial = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(initial.width, initial.height),
    };
    await page.viewport(1280, 800);

    await act(async () => {
      const store = useVoiceModeStore.getState();
      store.joinThread({ threadRef: fenceRef, title: "Garden Fence" });
      store.setMicMuted(true);
    });

    await using _tasksScreen = await render(<GlobalVoiceDock />, { router: "/tasks" });
    const cluster = document.querySelector<HTMLElement>("[data-voice-orbs]")!;
    expect(cluster.dataset.voiceOrbsSlot).toBe("bottom-right-rail");
    expect(cluster.getBoundingClientRect().left).toBeGreaterThan(800);
  });

  it("shows magnetic drop-zone hints while dragging, snaps to top-right-utility, persists, and re-clamps on resize instead of wiping", async () => {
    using _voiceStore = useCleanVoiceStore();
    const initial = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(initial.width, initial.height),
    };
    await page.viewport(1280, 800);

    await act(async () => {
      const store = useVoiceModeStore.getState();
      store.joinThread({ threadRef: lampRef, title: "Porch Lamp" });
      store.setMicMuted(true);
    });

    await using _screen = await render(
      <div className="fixed inset-0 bg-background text-foreground">
        <header data-chat-header className="h-12 border-b border-border px-4 leading-12">
          Porch Lamp
        </header>
        <GlobalVoiceDock />
      </div>,
    );

    const grip = document.querySelector<HTMLButtonElement>("[data-voice-orbs-grip]")!;
    const gripRect = grip.getBoundingClientRect();
    const startX = gripRect.left + gripRect.width / 2;
    const startY = gripRect.top + gripRect.height / 2;

    // Drag near top-right-utility slot (x ~ 1110, y ~ 90)
    await act(async () => {
      grip.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientX: startX,
          clientY: startY,
        }),
      );
      grip.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientX: 1105,
          clientY: 92,
        }),
      );
    });

    // All 4 drop-zone hints appear while dragging, with top-right-utility highlighted active
    const zones = document.querySelectorAll("[data-voice-dock-dropzone]");
    expect(zones.length).toBe(4);
    expect(
      document
        .querySelector('[data-voice-dock-dropzone="top-right-utility"]')
        ?.getAttribute("data-voice-dock-dropzone-active"),
    ).toBe("true");

    await act(async () => {
      grip.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientX: 1105,
          clientY: 92,
        }),
      );
    });

    // Snapped cleanly into top-right-utility, drop-zones dismissed, persisted to localStorage
    expect(document.querySelectorAll("[data-voice-dock-dropzone]").length).toBe(0);
    const cluster = document.querySelector<HTMLElement>("[data-voice-orbs]")!;
    expect(cluster.dataset.voiceOrbsSlot).toBe("top-right-utility");
    expect(cluster.dataset.voiceOrbsFineOffset).toBe("0,0");
    expect(JSON.parse(localStorage.getItem(VOICE_DOCK_STORAGE_KEY) ?? "null")).toEqual({
      slot: "top-right-utility",
      fineOffset: { x: 0, y: 0 },
    });

    // Resize smaller -> keeps top-right-utility persisted and stays inside viewport & below header
    await page.viewport(920, 680);
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });

    const headerRect = document
      .querySelector<HTMLElement>("[data-chat-header]")!
      .getBoundingClientRect();
    await vi.waitFor(() => {
      const rect = cluster.getBoundingClientRect();
      expect(cluster.dataset.voiceOrbsSlot).toBe("top-right-utility");
      expect(rect.top).toBeGreaterThanOrEqual(headerRect.bottom - 1);
      expect(rect.right).toBeLessThanOrEqual(920);
      expect(rectsOverlap(rect, headerRect)).toBe(false);
    });
  });

  it("renders Sight, Paused · Typing, capture, and helper cue on one compact row inside sidebar bounds", async () => {
    using _voiceStore = useCleanVoiceStore();
    const initial = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(initial.width, initial.height),
    };
    await page.viewport(1280, 800);

    await act(async () => {
      const store = useVoiceModeStore.getState();
      store.joinThread({ threadRef: lampRef, title: "Porch Lamp" });
      store.setMicMuted(true);
      store.setScreenSightV2({ state: "ambient", pausedReason: null, callId: "call-lamp" });
      store.recordScreenSightCapture({ snapshotId: "snap-1", markCount: 2 });
      store.recordHelperActionCue({ kind: "sent", title: "Garden Fence", threadRef: fenceRef });
    });

    await using _screen = await render(
      <div data-slot="sidebar-wrapper" data-sidebar-state="expanded" className="fixed inset-0 flex">
        <aside
          data-slot="sidebar"
          data-side="left"
          className="h-full w-64 shrink-0 border-r border-border"
        >
          <div data-slot="sidebar-gap" className="h-full w-64" />
        </aside>
        <div data-chat-column className="relative flex min-w-0 flex-1 flex-col">
          <header data-chat-header className="h-12 shrink-0 border-b border-border" />
          <div className="min-h-0 flex-1" />
          <div data-chat-composer-stack="true" className="h-24 shrink-0 border-t border-border" />
        </div>
        <GlobalVoiceDock />
      </div>,
    );

    // Emit Wispr Flow / typing pause event -> calm "Paused · Typing" pill joins the unified row
    await act(async () => {
      window.dispatchEvent(new CustomEvent(VOICE_MIC_PAUSED_EVENT, { detail: "typing" }));
    });

    const row = document.querySelector<HTMLElement>("[data-voice-unified-status-row]")!;
    const pausedEl = document.querySelector<HTMLElement>('[data-voice-mic-paused="typing"]')!;
    const sightEl = document.querySelector<HTMLElement>("[data-screen-sight-sign]")!;
    const captureEl = document.querySelector<HTMLElement>("[data-screen-sight-captured]")!;
    const helperEl = document.querySelector<HTMLElement>("[data-voice-helper-cue]")!;
    const sidebarRect = document
      .querySelector<HTMLElement>('[data-slot="sidebar-gap"]')!
      .getBoundingClientRect();

    expect(pausedEl.textContent).toBe("Paused · Typing");
    // Single sleek row: total row height stays compact (< 40px) rather than stacking 3–4 vertical boxes
    expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(40);
    // Zero overlap between adjacent items in the unified row
    expect(rectsOverlap(pausedEl.getBoundingClientRect(), sightEl.getBoundingClientRect())).toBe(
      false,
    );
    expect(rectsOverlap(sightEl.getBoundingClientRect(), captureEl.getBoundingClientRect())).toBe(
      false,
    );
    expect(rectsOverlap(captureEl.getBoundingClientRect(), helperEl.getBoundingClientRect())).toBe(
      false,
    );
    // Stays strictly clear of expanded left sidebar
    expect(row.getBoundingClientRect().left).toBeGreaterThanOrEqual(sidebarRect.right);

    // Negative case: clearing pause event removes Paused · Typing cleanly
    await act(async () => {
      window.dispatchEvent(new CustomEvent(VOICE_MIC_PAUSED_EVENT, { detail: null }));
    });
    expect(document.querySelector("[data-voice-mic-paused]")).toBeNull();
  });
});
