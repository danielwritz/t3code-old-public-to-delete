import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useVoiceModeStore } from "../voiceModeStore";
import {
  noteScreenSightUtterance,
  SCREEN_SIGHT_IMAGE_ATTACHED_MARKER,
  syncScreenSightSession,
  withScreenSightConverse,
} from "./screenSightApp";
import {
  createScreenSightBridge,
  type ScreenSightTriggerTier,
  type ScreenSightV2CaptureMode,
  type ScreenSightV2State,
} from "./screenSightBridge";
import { screenSightImages } from "./screenSightVision";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(5_000);
});

afterEach(() => {
  useVoiceModeStore.getState().resetAllForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function preview(
  options: {
    callId?: string;
    generation?: number;
    status?: number;
    state?: ScreenSightV2State;
    triggerTier?: ScreenSightTriggerTier;
    captureMode?: ScreenSightV2CaptureMode;
    stillAssetFilename?: string | null;
    privacyGuardsPassed?: boolean;
    stale?: boolean;
    oldBurst?: boolean;
    slow?: boolean;
    size?: number;
    pauseAfter?: boolean;
  } = {},
) {
  const assets: string[] = [];
  let debugCalls = 0;
  let liveEnabled = true;
  const refId = "ss_porch";
  const callId = options.callId ?? "porch";
  const generation = options.generation ?? 2;
  const captureMode = options.captureMode ?? "motion_burst";
  const keyframes =
    captureMode === "ambient_still"
      ? [{ role: "peak", filename: "kf_01_peak.jpg" }]
      : ["preroll", "peak", "trigger", "end"].map((role, i) => ({
          role,
          filename: `kf_0${i + 1}_${role}.jpg`,
        }));
  const stillAssetFilename =
    options.stillAssetFilename === undefined
      ? captureMode === "ambient_still"
        ? "kf_01_peak.jpg"
        : "kf_02_peak.jpg"
      : options.stillAssetFilename;

  const fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/handshake")) {
      return Response.json({ ok: true, token: "porch-lamp-garden-fence", protocolVersion: 2 });
    }
    if (path.endsWith("/session")) {
      return Response.json({
        ok: true,
        protocolVersion: 2,
        active: true,
        state: "ambient",
        callId,
      });
    }
    if (path.endsWith("/commit-ref")) {
      return Response.json({
        ok: true,
        allowed: true,
        hasRef: true,
        helperLine: "Porch Lamp",
        refId,
        captureMode,
        privacyGuardsPassed: options.privacyGuardsPassed ?? true,
        stillAssetFilename,
        liveState: {
          callId,
          generation: options.oldBurst ? generation - 1 : generation,
          state: options.state ?? "ambient",
          pausedReason: options.state === "paused_private" ? "Password field" : null,
        },
        ref: {
          refId,
          createdAtIso: new Date(5_000).toISOString(),
          callId,
          utterance: { generation: options.stale ? generation - 1 : generation, revision: 4 },
          triggerTier: options.triggerTier ?? "tier0_local",
          captureMode,
          keyframes,
        },
      });
    }
    if (path.endsWith("/debug")) {
      debugCalls += 1;
      return Response.json({
        ok: true,
        callId,
        protocolVersion: 2,
        trigger: { lastUtterance: { callId, generation, revision: 4 } },
        state: options.state ?? "ambient",
      });
    }
    assets.push(path);
    if (options.pauseAfter) liveEnabled = false;
    if (!new Headers(init?.headers).has("Authorization")) throw new Error("missing auth");
    if (options.slow) return new Promise<Response>(() => {});
    if (options.status === 0) throw new Error("offline");
    return new Response("Porch Lamp", {
      status: options.status ?? 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof globalThis.fetch;
  vi.stubGlobal("fetch", fetch);
  const bridge = createScreenSightBridge({ fetch });
  const result = await bridge.commitRef({
    mode: "helper_preview",
    callId,
    generation,
    revision: 4,
    refId: null,
    finalTranscript: "Porch Lamp",
    includeKeyframesBase64: false,
    maxKeyframes: 0,
  });
  const bitmap = { width: 1920, height: 1080, close: vi.fn() };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: vi.fn() }),
    toBlob: vi.fn((done: BlobCallback, type: string) =>
      done(new Blob([new Uint8Array(options.size ?? 4)], { type })),
    ),
  };
  vi.stubGlobal("createImageBitmap", async () => bitmap);
  vi.stubGlobal("document", { createElement: () => canvas });
  const read = (enabled = true) =>
    screenSightImages({
      bridge,
      burst: result!.burst!,
      turn: { callId, generation, revision: 4 },
      enabled: () => enabled && liveEnabled,
      signal: new AbortController().signal,
      started: 0,
    });
  return { assets, read, canvas, bitmap, result, getDebugCalls: () => debugCalls };
}

it("reads authenticated trigger and peak assets with zero /v2/debug calls and adds the image marker", async () => {
  const environmentId = EnvironmentId.make("porch");
  const store = useVoiceModeStore.getState();
  const callId = store.joinThread({
    threadRef: scopeThreadRef(environmentId, ThreadId.make("garden")),
    title: "Garden Fence",
  });
  const { assets, canvas, bitmap, getDebugCalls } = await preview({
    callId,
    triggerTier: "explicit_ask",
  });
  await syncScreenSightSession({
    active: true,
    callId,
    activeCallCount: 1,
    threadTitle: "Garden Fence",
  });
  noteScreenSightUtterance({ callId, generation: 2, revision: 4 });
  const ask = (supported: boolean) =>
    withScreenSightConverse(
      async (_, payload) => payload,
      () => supported,
    )(
      environmentId,
      {
        helper: "call",
        sessionId: "porch",
        instructions: "",
        context: "",
        utterance: "Look at this porch lamp",
      },
      new AbortController().signal,
    );
  const noSetting = await ask(true);
  expect(noSetting.images).toBeUndefined();
  expect(noSetting.context).not.toContain(SCREEN_SIGHT_IMAGE_ATTACHED_MARKER);
  store.updateSettings({ screenSightCallHelper: true });
  const unsupported = await ask(false);
  expect(unsupported.images).toBeUndefined();
  expect(unsupported.context).not.toContain(SCREEN_SIGHT_IMAGE_ATTACHED_MARKER);
  expect(assets).toEqual([]);
  const { images, context } = await ask(true);
  expect(context).toContain("Porch Lamp");
  expect(context).toContain(SCREEN_SIGHT_IMAGE_ATTACHED_MARKER);
  expect(images?.map((frame) => frame.label)).toEqual(["trigger", "peak"]);
  expect(assets).toEqual([
    "/api/screen-sight/v2/ref/ss_porch/asset/kf_03_trigger.jpg",
    "/api/screen-sight/v2/ref/ss_porch/asset/kf_02_peak.jpg",
  ]);
  expect(getDebugCalls()).toBe(0);
  expect(canvas).toMatchObject({ width: 768, height: 432 });
  expect(canvas.toBlob).toHaveBeenCalledWith(expect.any(Function), "image/jpeg", 0.7);
  expect(bitmap.close).toHaveBeenCalledTimes(2);
});

it("reads only the single crisp still frame on ambient_still with zero /v2/debug calls", async () => {
  const { assets, read, bitmap, getDebugCalls } = await preview({
    triggerTier: "ambient_still",
    captureMode: "ambient_still",
    stillAssetFilename: "kf_01_peak.jpg",
  });
  const images = await read();
  expect(images.map((frame) => frame.label)).toEqual(["still"]);
  expect(assets).toEqual(["/api/screen-sight/v2/ref/ss_porch/asset/kf_01_peak.jpg"]);
  expect(bitmap.close).toHaveBeenCalledTimes(1);
  expect(getDebugCalls()).toBe(0);
});

it("skips disabled, stale, paused, denied, offline and oversized frames without calling /v2/debug", async () => {
  const off = await preview();
  expect(await off.read(false)).toEqual([]);
  expect(off.assets).toEqual([]);
  expect(off.getDebugCalls()).toBe(0);

  expect((await preview({ stale: true })).result?.burst).toBeUndefined();
  expect((await preview({ oldBurst: true })).result?.burst).toBeUndefined();
  expect((await preview({ privacyGuardsPassed: false })).result?.burst).toBeUndefined();

  for (const state of ["paused_private", "paused_user", "off"] as const) {
    const paused = await preview({ state });
    expect(paused.result?.burst).toBeUndefined();
    expect(paused.assets).toEqual([]);
    expect(paused.getDebugCalls()).toBe(0);
  }
  for (const failure of [{ status: 403 }, { status: 0 }, { size: 120_001 }, { pauseAfter: true }]) {
    const res = await preview(failure);
    expect(await res.read()).toEqual([]);
    expect(res.getDebugCalls()).toBe(0);
  }
});

it("rejects directly passed paused or mismatched liveState in screenSightImages with zero fetches", async () => {
  const { assets, result } = await preview();
  const bridge = createScreenSightBridge();
  const blocked = await screenSightImages({
    bridge: { isV2: () => true, getRefAssetBlob: vi.fn() },
    burst: result!.burst!,
    turn: { callId: "porch", generation: 2, revision: 4 },
    liveState: {
      callId: "porch",
      generation: 2,
      state: "paused_private",
      pausedReason: "Password field",
    },
    enabled: () => true,
    signal: new AbortController().signal,
    started: 0,
  });
  expect(blocked).toEqual([]);
  expect(assets).toEqual([]);
  expect(bridge.reachable()).toBeNull();
});

it("abandons the whole read by 250 ms even if fetch ignores abort", async () => {
  const { read } = await preview({ slow: true });
  const pending = read();
  await vi.advanceTimersByTimeAsync(250);
  expect(await pending).toEqual([]);
});
