import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  READOUT_GATE_VERSION,
  type EnvironmentId,
  type ThreadId,
  type VoiceReadoutRequest,
} from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useScreenThreadStore } from "../../screenThread/screenThreadState";
import { useVoiceModeStore } from "../voiceModeStore";
import { decideReadout, type ReadoutVerdict } from "./voiceReadoutGate";
import { createReadoutJudge, cueReadout } from "./voiceReadoutGateClient";

const routine = {
  kind: "reply",
  origin: "scheduled_task",
  final: true,
  text: "Rain chart updated.",
} as const;
const result = {
  version: READOUT_GATE_VERSION,
  decision: "brief_chime",
  tier: "tier1_jev",
  confidence: 0.9,
  reason: "choice",
  briefLine: "Rain Chart update ready.",
  latencyMs: 150,
  scores: { needsDecision: 0, matchesFocus: 0, routineChatter: 0 },
} as const;
const store = useVoiceModeStore.getState;

afterEach(() => {
  store().resetAllForTests();
  useScreenThreadStore.getState().setCurrent(null);
});

it("keeps Tier 0 when off, shadowing or connected to an older server", async () => {
  const send = vi.fn(async () => result);
  const run = (
    mode: "off" | "shadow" | "active",
    capability?: number,
    text = routine.text as string,
  ) =>
    new Promise<ReadoutVerdict>((resolve) => {
      decideReadout(
        { ...routine, text },
        resolve,
        createReadoutJudge(mode, capability, "Rain Chart", "Bike Route", false, send),
      );
    });
  expect((await run("active")).decision).toBe("hold_silent");
  expect((await run("off", 1)).decision).toBe("hold_silent");
  expect((await run("active", 1, "Build failed.")).decision).toBe("speak");
  expect((await run("active", 1, "Choose the new route?")).decision).toBe("speak");
  expect(send).not.toHaveBeenCalled();
  expect((await run("active", 1)).decision).toBe("hold_silent");
  expect((await run("active", 1, "Merged, checkout blank.")).decision).toBe("speak");
  expect(send).not.toHaveBeenCalled();
  const unsure = "Rain Chart result available.";
  expect((await run("shadow", 1, unsure)).tier).toBe("tier0");
  expect((await run("active", 1, unsure)).decision).toBe("brief_chime");
  expect(send).toHaveBeenCalledTimes(2);
  const linked = "Rain Chart job running at https://private.example/test?id=1.";
  expect((await run("active", 1, linked)).tier).toBe("tier1");
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ textSnippet: "Rain Chart job running at" }),
    expect.any(AbortSignal),
  );
});

it("sends bounded prose only and discards a fallback as a model prediction", async () => {
  const send = vi.fn(async (_payload: VoiceReadoutRequest) => ({
    ...result,
    tier: "tier0" as const,
  }));
  const judge = createReadoutJudge("active", 1, "X:\\private", "token hidden", true, send, true);
  const text =
    "Done. https://example.test/key `private@example.test /private/route` " +
    "```" +
    "rain ".repeat(90) +
    "```";
  expect(await judge?.({ ...routine, text }, new AbortController().signal)).toBeNull();
  const payload = send.mock.calls[0]![0];
  expect(payload).toMatchObject({
    origin: "helper_news",
    sourceThreadTitle: "",
    currentTopic: "",
    eyesFree: true,
  });
  expect(payload.textSnippet.length).toBeLessThanOrEqual(320);
  expect(JSON.stringify(payload)).not.toMatch(/private|hidden|https|example|code/);
});

it("chimes with a quiet caption in front and speaks at most eight words only when eyes free", () => {
  const threadRef = scopeThreadRef("local" as EnvironmentId, "lamp" as ThreadId);
  const key = store().joinThread({ threadRef, title: "Porch Lamp" });
  store().updateSettings({ readoutGateMode: "active", speakerChimes: true });
  const play = vi.fn();
  const say = vi.fn();
  const cue = (visible: boolean) => {
    useScreenThreadStore.getState().setCurrent({ kind: "none", visible, since: 1 });
    cueReadout(key, "Porch Lamp", play, say);
  };
  cue(true);
  expect(play).toHaveBeenCalledWith("ready");
  expect(store().helperActionCues.at(-1)?.title).toBe("Porch Lamp update ready.");
  expect(say).not.toHaveBeenCalled();
  cue(false);
  expect(say).toHaveBeenCalledWith("Porch Lamp update ready.");
  cueReadout(key, "Porch Lamp Garden Fence Bike Route Library Shelf", play, say);
  expect(say.mock.calls.at(-1)?.[0].split(" ")).toHaveLength(8);
  store().setThreadMuted(key, true);
  cue(false);
  store().leaveThread(key);
  cue(false);
  expect(say).toHaveBeenCalledTimes(2);
  expect(play).toHaveBeenCalledTimes(3);
});
