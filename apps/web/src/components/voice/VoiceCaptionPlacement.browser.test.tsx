import "~/index.css";

import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useVoiceModeStore } from "../../voice-mode/voiceModeStore";
import { GlobalVoiceDock } from "./GlobalVoiceDock";
import { VOICE_DOCK_STORAGE_KEY } from "./voiceOrbPlacement";

const envId = "env-garden" as EnvironmentId;
const lampRef = scopeThreadRef(envId, "thread-porch-lamp" as ThreadId);
const lampKey = scopedThreadKey(lampRef);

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

async function dragOrbToTopBar(targetX: number, targetY = 28) {
  const grip = document.querySelector<HTMLButtonElement>("[data-voice-orbs-grip]")!;
  const gripRect = grip.getBoundingClientRect();
  const startX = gripRect.left + gripRect.width / 2;
  const startY = gripRect.top + gripRect.height / 2;
  await act(async () => {
    grip.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: startX,
        clientY: startY,
      }),
    );
    grip.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: targetX,
        clientY: targetY,
      }),
    );
    grip.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: targetX,
        clientY: targetY,
      }),
    );
  });
}

describe("Voice Orb caption placement over Design Area, footer, and composer", () => {
  it("clears Design Area header, subtitle, and footer buttons at 1280x800 and 390x844 and keeps short live text unmasked", async () => {
    using _voiceStore = useCleanVoiceStore();
    const initial = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(initial.width, initial.height),
    };

    for (const vp of [
      { width: 1280, height: 800, dragX: 640, rightInset: 360 },
      { width: 390, height: 844, dragX: 195, rightInset: 0 },
    ]) {
      await page.viewport(vp.width, vp.height);
      useVoiceModeStore.getState().resetAllForTests();
      localStorage.removeItem(VOICE_DOCK_STORAGE_KEY);
      await act(async () => {
        const store = useVoiceModeStore.getState();
        store.joinThread({ threadRef: lampRef, title: "Porch Lamp Plan" });
        store.setMicMuted(true);
        store.setScreenSightV2({ state: "ambient", pausedReason: null, callId: lampKey });
      });

      const clicks: string[] = [];
      await using _screen = await render(
        <div className="fixed inset-0 bg-background text-foreground">
          <div className="flex h-12 items-center border-b border-border/70 px-4 text-xs text-muted-foreground">
            T3 Code
          </div>
          <section
            role="dialog"
            aria-modal="false"
            data-design-area
            data-design-full-width={vp.rightInset === 0 ? "true" : "false"}
            tabIndex={-1}
            style={{ top: 48, right: vp.rightInset }}
            className="fixed bottom-0 left-0 z-50 flex flex-col bg-background pb-safe text-foreground"
          >
            <div
              data-test-design-topbar
              className="flex shrink-0 flex-wrap items-center gap-2 px-4 pt-2"
            >
              <button
                type="button"
                className="h-8 rounded-md px-2 text-xs"
                onClick={() => clicks.push("back")}
              >
                Back to chat
              </button>
              <span className="flex-1" />
              <button
                type="button"
                className="h-8 rounded-md border border-border px-2 text-xs"
                onClick={() => clicks.push("layout")}
              >
                Side by side
              </button>
              <button
                type="button"
                className="h-8 rounded-md border border-border px-2 text-xs"
                onClick={() => clicks.push("open")}
              >
                Open thread
              </button>
            </div>
            <div className="shrink-0 px-4 pt-3 pb-3">
              <p
                data-test-design-subtitle
                className="mb-1 flex items-center gap-2 text-xs text-muted-foreground"
              >
                <span>Porch Lamp Plan</span>
                <span aria-hidden>·</span>
                <span>Decision</span>
              </p>
              <h2 data-test-design-title className="text-base font-semibold">
                Which porch lamp finish should we pick?
              </h2>
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-4 pb-4" />
            <div
              data-test-design-footer
              className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3"
            >
              <button
                type="button"
                className="h-11 rounded-md border border-border px-3 text-xs sm:h-7"
                onClick={() => clicks.push("prev")}
              >
                Previous
              </button>
              <button
                type="button"
                className="h-11 rounded-md bg-primary px-3 text-xs text-primary-foreground sm:h-7"
                onClick={() => clicks.push("submit")}
              >
                Submit answer
              </button>
              <span className="flex-1" />
              <button
                type="button"
                className="h-11 rounded-md px-3 text-xs text-muted-foreground sm:h-7"
                onClick={() => clicks.push("dismiss")}
              >
                Dismiss
              </button>
            </div>
          </section>
          <GlobalVoiceDock />
        </div>,
      );

      await dragOrbToTopBar(vp.dragX, 28);

      // 1) Live spoken transcript caption (short text stays unmasked and sits above the footer)
      await act(async () => {
        useVoiceModeStore.getState().setMicState({
          micPhase: "speech-detected",
          micError: null,
          liveTranscript: "Pick the warm brass porch lamp",
          liveTranscriptTentative: "for the entry",
        });
      });

      const subtitleEl = document.querySelector<HTMLElement>("[data-test-design-subtitle]")!;
      const titleEl = document.querySelector<HTMLElement>("[data-test-design-title]")!;
      const topBarEl = document.querySelector<HTMLElement>("[data-test-design-topbar]")!;
      const footerEl = document.querySelector<HTMLElement>("[data-test-design-footer]")!;

      await vi.waitFor(() => {
        const liveCaption = document.querySelector<HTMLElement>("[data-voice-subtitle='live']")!;
        const livePill = liveCaption.querySelector<HTMLElement>("[data-voice-caption-pill]")!;
        const rollingEl = liveCaption.querySelector<HTMLElement>("[data-voice-live-rolling]")!;
        expect(liveCaption.dataset.voiceCaptionSlot).toBe("bottom-dock");
        expect(getComputedStyle(liveCaption).pointerEvents).toBe("none");
        expect(liveCaption.style.bottom).toContain("env(safe-area-inset-bottom");
        expect(livePill.getBoundingClientRect().height).toBeLessThanOrEqual(29);
        expect(rollingEl.style.maskImage).toBe("");
        expect(
          rectsOverlap(liveCaption.getBoundingClientRect(), subtitleEl.getBoundingClientRect()),
        ).toBe(false);
        expect(
          rectsOverlap(liveCaption.getBoundingClientRect(), titleEl.getBoundingClientRect()),
        ).toBe(false);
        expect(
          rectsOverlap(liveCaption.getBoundingClientRect(), topBarEl.getBoundingClientRect()),
        ).toBe(false);
        expect(
          rectsOverlap(liveCaption.getBoundingClientRect(), footerEl.getBoundingClientRect()),
        ).toBe(false);
        expect(liveCaption.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          footerEl.getBoundingClientRect().top,
        );
      });

      // 2) Active speaking reply caption (VoiceSpeakerCaption) also clears header and footer
      await act(async () => {
        useVoiceModeStore.getState().setMicState({
          micPhase: "idle",
          liveTranscript: "",
          liveTranscriptTentative: "",
        });
        useVoiceModeStore.getState().setSpeakingState({
          speakingThreadKey: lampKey,
          speakingKind: "reply",
          speakingCaption: "Warm brass matches the door hardware cleanly.",
          speakingLevel: 0.6,
        });
      });

      const speakingCaption = document.querySelector<HTMLElement>(
        "[data-voice-subtitle='speaking']",
      )!;
      const speakingPill = speakingCaption.querySelector<HTMLElement>("[data-voice-caption-pill]")!;
      expect(speakingCaption.dataset.voiceCaptionSlot).toBe("bottom-dock");
      expect(getComputedStyle(speakingCaption).pointerEvents).toBe("none");
      expect(speakingCaption.style.bottom).toContain("env(safe-area-inset-bottom");
      expect(speakingPill.getBoundingClientRect().height).toBeLessThanOrEqual(29);
      expect(
        rectsOverlap(speakingCaption.getBoundingClientRect(), subtitleEl.getBoundingClientRect()),
      ).toBe(false);
      expect(
        rectsOverlap(speakingCaption.getBoundingClientRect(), titleEl.getBoundingClientRect()),
      ).toBe(false);
      expect(
        rectsOverlap(speakingCaption.getBoundingClientRect(), topBarEl.getBoundingClientRect()),
      ).toBe(false);
      expect(
        rectsOverlap(speakingCaption.getBoundingClientRect(), footerEl.getBoundingClientRect()),
      ).toBe(false);

      // Header and footer controls stay clickable; Sight sign has zero FPS clutter.
      await page.getByRole("button", { name: "Back to chat" }).click();
      await page.getByRole("button", { name: "Side by side" }).click();
      await page.getByRole("button", { name: "Open thread" }).click();
      await page.getByRole("button", { name: "Submit answer" }).click();
      expect(clicks).toEqual(["back", "layout", "open", "submit"]);
      expect(document.body.innerText).not.toMatch(/\bfps\b|Hz|MB|KB/i);
    }
  });

  it("places phone bottom-dock caption above the chat composer when orbs are dragged high without Design Area", async () => {
    using _voiceStore = useCleanVoiceStore();
    const initial = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(initial.width, initial.height),
    };
    await page.viewport(390, 844);

    await act(async () => {
      const store = useVoiceModeStore.getState();
      store.joinThread({ threadRef: lampRef, title: "Porch Lamp Plan" });
      store.setMicMuted(true);
    });

    let sent = 0;
    await using _screen = await render(
      <div data-chat-column className="fixed inset-0 flex flex-col bg-background text-foreground">
        <header data-chat-header className="h-12 shrink-0 border-b border-border px-4 leading-12">
          Porch Lamp Plan
        </header>
        <div className="min-h-0 flex-1" />
        <div
          data-chat-composer-stack="true"
          className="shrink-0 border-t border-border bg-card p-3"
        >
          <div className="flex items-center gap-2">
            <div className="h-10 flex-1 rounded-md border border-border px-3 text-xs leading-10 text-muted-foreground">
              Write a message
            </div>
            <button
              type="button"
              className="h-10 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground"
              onClick={() => {
                sent += 1;
              }}
            >
              Send
            </button>
          </div>
        </div>
        <GlobalVoiceDock />
      </div>,
    );

    await dragOrbToTopBar(195, 28);

    await act(async () => {
      useVoiceModeStore.getState().setMicState({
        micPhase: "speech-detected",
        micError: null,
        liveTranscript: "Check the warm brass porch lamp",
        liveTranscriptTentative: "delivery date",
      });
    });

    const composerEl = document.querySelector<HTMLElement>('[data-chat-composer-stack="true"]')!;
    const headerEl = document.querySelector<HTMLElement>("[data-chat-header]")!;

    await vi.waitFor(() => {
      const liveCaption = document.querySelector<HTMLElement>("[data-voice-subtitle='live']")!;
      expect(liveCaption.dataset.voiceCaptionSlot).toBe("bottom-dock");
      expect(
        rectsOverlap(liveCaption.getBoundingClientRect(), composerEl.getBoundingClientRect()),
      ).toBe(false);
      expect(
        rectsOverlap(liveCaption.getBoundingClientRect(), headerEl.getBoundingClientRect()),
      ).toBe(false);
      expect(liveCaption.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        composerEl.getBoundingClientRect().top,
      );
    });

    await page.getByRole("button", { name: "Send" }).click();
    expect(sent).toBe(1);
  });

  it("docks caption inline beside a wide top-bar orb without overflowing into the header below, and restores below-orb on reset", async () => {
    using _voiceStore = useCleanVoiceStore();
    const initial = { width: window.innerWidth, height: window.innerHeight };
    await using _restore = {
      [Symbol.asyncDispose]: () => page.viewport(initial.width, initial.height),
    };
    await page.viewport(1280, 800);

    await act(async () => {
      const store = useVoiceModeStore.getState();
      store.joinThread({ threadRef: lampRef, title: "Porch Lamp Plan" });
      store.setMicMuted(true);
      store.setSpeakingState({
        speakingThreadKey: lampKey,
        speakingKind: "reply",
        speakingCaption: "Checking the updated lamp fixture dimensions now.",
        speakingLevel: 0.5,
      });
    });

    await using _screen = await render(
      <div className="fixed inset-0 bg-background text-foreground">
        <div className="h-16 border-b border-border" />
        <header data-test-thread-header className="px-4 py-2 text-sm font-medium">
          Porch Lamp Plan · Thread header
        </header>
        <GlobalVoiceDock />
      </div>,
    );

    // Default lower-half position keeps below-orb placement.
    expect(
      document.querySelector<HTMLElement>("[data-voice-subtitle='speaking']")?.dataset
        .voiceCaptionSlot,
    ).toBe("below-orb");

    // Dragging into the wide top bar places the single-line pill inline beside the orb.
    await dragOrbToTopBar(640, 28);
    const sideCaption = document.querySelector<HTMLElement>("[data-voice-subtitle='speaking']")!;
    const orbCluster = document.querySelector<HTMLElement>("[data-voice-orbs]")!;
    const threadHeader = document.querySelector<HTMLElement>("[data-test-thread-header]")!;
    expect(sideCaption.dataset.voiceCaptionSlot).toBe("side-right");
    expect(sideCaption.getBoundingClientRect().height).toBeLessThanOrEqual(29);
    expect(sideCaption.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      orbCluster.getBoundingClientRect().bottom + 1,
    );
    expect(
      rectsOverlap(sideCaption.getBoundingClientRect(), threadHeader.getBoundingClientRect()),
    ).toBe(false);

    // Double-clicking the grip resets home and restores below-orb placement cleanly.
    await page.getByRole("button", { name: /Move voice orbs/ }).dblClick();
    expect(
      document.querySelector<HTMLElement>("[data-voice-subtitle='speaking']")?.dataset
        .voiceCaptionSlot,
    ).toBe("below-orb");
  });
});
