import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import type { LocalKokoroStatus } from "../../voice-mode/localKokoroTts";
import { loadStoredVoiceModeSettings, useVoiceModeStore } from "../../voice-mode/voiceModeStore";
import { VoiceSettingsPopover } from "./VoiceSettingsPopover";

const environmentId = EnvironmentId.make("porch");
const settingsKey = "t3code:voice-mode-settings:v1";

function renderPopover(probeKokoro: () => Promise<LocalKokoroStatus>) {
  const config = {
    environment: {
      capabilities: {
        voiceFastConversation: 1,
        voiceCallHelper: 1,
      },
    },
  } as ServerConfig;
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        environmentCatalog.catalogAtom,
        AsyncResult.success({ isReady: true, entries: new Map() }),
        { skipInitialRun: true },
      ),
      Atom.initialValue(
        environmentPresentations.serverConfigsAtom,
        new Map([[environmentId, config]]),
      ),
    ],
  });
  registry.mount(environmentPresentations.serverConfigsAtom);
  return (
    <RegistryContext value={registry}>
      <div className="fixed inset-x-0 bottom-5 flex justify-center">
        <VoiceSettingsPopover
          environmentId={environmentId}
          activeThreadKey={null}
          activeThreadTitle={null}
          directAudioSupported={false}
          directAudioLabel={null}
          probeKokoro={probeKokoro}
        />
      </div>
    </RegistryContext>
  );
}

describe("VoiceSettingsPopover — Voice Speed & Clarity", () => {
  it("shows live System Voice vs Kokoro Local status and updates on 1-click re-probe", async () => {
    localStorage.removeItem(settingsKey);
    useVoiceModeStore.getState().resetAllForTests();
    let probeCount = 0;
    const probeKokoro = async (): Promise<LocalKokoroStatus> => {
      probeCount += 1;
      if (probeCount === 1) return { available: false, loading: false };
      return { available: true, loading: false };
    };

    try {
      await using _screen = await render(renderPopover(probeKokoro));
      const trigger = page.getByRole("button", { name: "Voice mode settings" });
      await trigger.click();

      const section = document.querySelector("[data-voice-speed-clarity]");
      expect(section).not.toBeNull();

      // First probe offline -> System Voice badge + helpful note.
      await expect.element(page.getByText("System Voice", { exact: true })).toBeVisible();
      expect(
        document.querySelector("[data-voice-tts-status]")?.getAttribute("data-voice-tts-status"),
      ).toBe("system");
      await expect
        .element(page.getByText("Kokoro Local (:8879) not reached. Using System Voice."))
        .toBeVisible();

      // 1-click re-probe flips to Kokoro Local once server answers ready.
      const reprobe = page.getByRole("button", { name: "Re-check local Kokoro voice" });
      await reprobe.click();
      await expect.element(page.getByText("Kokoro Local", { exact: true })).toBeVisible();
      expect(probeCount).toBe(2);
      expect(
        document.querySelector("[data-voice-tts-status]")?.getAttribute("data-voice-tts-status"),
      ).toBe("kokoro");
      expect(document.querySelector("[data-voice-kokoro-badge]")).not.toBeNull();

      // Escape closes cleanly and restores focus to trigger even after clicking inside.
      await userEvent.keyboard("{Escape}");
      await expect.element(trigger).toHaveFocus();
    } finally {
      localStorage.removeItem(settingsKey);
      useVoiceModeStore.getState().resetAllForTests();
    }
  });

  it("offers 1-click Use Kokoro rescue when Kokoro is ready but bypassed by System Voice setting", async () => {
    localStorage.removeItem(settingsKey);
    useVoiceModeStore.getState().resetAllForTests();
    useVoiceModeStore.getState().updateSettings({ ttsProvider: "system" });

    try {
      await using _screen = await render(
        renderPopover(async () => ({ available: true, loading: false })),
      );
      await page.getByRole("button", { name: "Voice mode settings" }).click();

      await expect.element(page.getByText("System Voice", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("Kokoro Local is ready, but current voice settings bypass it."))
        .toBeVisible();

      const useKokoro = page.getByRole("button", { name: "Use Kokoro" });
      await expect.element(useKokoro).toBeVisible();
      await useKokoro.click();

      expect(useVoiceModeStore.getState().settings.ttsProvider).toBe("local");
      await expect.element(page.getByText("Kokoro Local", { exact: true })).toBeVisible();
      await expect.element(useKokoro).not.toBeInTheDocument();
    } finally {
      localStorage.removeItem(settingsKey);
      useVoiceModeStore.getState().resetAllForTests();
    }
  });

  it("shows warming-up note without Use Kokoro while Kokoro is still loading (negative case)", async () => {
    localStorage.removeItem(settingsKey);
    useVoiceModeStore.getState().resetAllForTests();

    try {
      await using _screen = await render(
        renderPopover(async () => ({ available: false, loading: true })),
      );
      await page.getByRole("button", { name: "Voice mode settings" }).click();

      await expect.element(page.getByText("System Voice", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("Kokoro Local is warming up on your GPU. Re-check in a moment."))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Use Kokoro" }))
        .not.toBeInTheDocument();
    } finally {
      localStorage.removeItem(settingsKey);
      useVoiceModeStore.getState().resetAllForTests();
    }
  });

  it("toggles loudness boost, adaptive pause timing, typing auto-pause, and Tasks triage order", async () => {
    localStorage.removeItem(settingsKey);
    useVoiceModeStore.getState().resetAllForTests();

    try {
      await using _screen = await render(
        renderPopover(async () => ({ available: true, loading: false })),
      );
      await page.getByRole("button", { name: "Voice mode settings" }).click();

      const loudness = page.getByRole("switch", { name: /Voice loudness boost/ });
      const adaptive = page.getByRole("switch", { name: /Adaptive pause timing/ });
      const autoPause = page.getByRole("switch", { name: /Auto-pause while typing \/ Wispr Flow/ });
      const triageOrder = page.getByRole("combobox", { name: "Tasks triage order" });

      await expect.element(loudness).toHaveAttribute("aria-checked", "true");
      await expect.element(adaptive).toHaveAttribute("aria-checked", "true");
      await expect.element(autoPause).toHaveAttribute("aria-checked", "true");
      await expect.element(triageOrder).toHaveTextContent("Leverage (highest impact)");

      await loudness.click();
      await adaptive.click();
      await autoPause.click();

      expect(useVoiceModeStore.getState().settings).toMatchObject({
        voiceLoudnessBoost: false,
        adaptiveEndpointing: false,
        autoPauseForTyping: false,
      });

      await triageOrder.click();
      await expect
        .element(page.getByRole("option", { name: "Quick wins (fastest first)" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("option", { name: "Oldest waiting first" }))
        .toBeVisible();
      await page.getByRole("option", { name: "Quick wins (fastest first)" }).click();

      expect(useVoiceModeStore.getState().settings.triageDefaultOrder).toBe("quick-wins");
      expect(loadStoredVoiceModeSettings()).toMatchObject({
        voiceLoudnessBoost: false,
        adaptiveEndpointing: false,
        autoPauseForTyping: false,
        triageDefaultOrder: "quick-wins",
      });
    } finally {
      localStorage.removeItem(settingsKey);
      useVoiceModeStore.getState().resetAllForTests();
    }
  });
});
