import { describe, expect, it, vi } from "vite-plus/test";

import {
  SCREEN_SIGHT_BASE_URL,
  SCREEN_SIGHT_MAX_IMAGE_BYTES,
  SCREEN_SIGHT_PULL_TIMEOUT_MS,
  SCREEN_SIGHT_SNAP_TIMEOUT_MS,
  SCREEN_SIGHT_STATUS_TIMEOUT_MS,
  SCREEN_SIGHT_V2_PARTIAL_TIMEOUT_MS,
  SCREEN_SIGHT_V2_SESSION_TIMEOUT_MS,
  createScreenSightBridge,
  isAllowlistedScreenSightAsset,
  isSafeScreenSightRefId,
  readSnapshot,
} from "./screenSightBridge";

// Made-up token and windows only: no real overlay, screen or secret is ever used here.
const TOKEN = "garden-lamp-test-token-0001";
const CLAUDE = {
  driverKind: "claudeAgent",
  providerInstanceId: "claudeAgent",
  modelId: "claude-opus-5-5",
};

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function recordingFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return respond(call);
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const path = (call: Call) => call.url.replace(SCREEN_SIGHT_BASE_URL, "");
const header = (call: Call, name: string) => new Headers(call.init?.headers).get(name);

const snapshot = (overrides: Record<string, unknown> = {}) => ({
  snapshotId: "snap-1",
  trigger: "mark",
  tsMs: 1_000,
  windowTitle: "Garden Lamps — Porch Timer",
  monitorLabel: "left screen",
  width: 1280,
  height: 720,
  mediaType: "image/jpeg",
  marks: [{ id: 1, kind: "circle", x: 170, y: 350, bbox: [56, 320, 286, 386], text: "" }],
  imageBase64: "AAAA",
  ...overrides,
});

/** A bridge that answers the handshake and then `routes`. */
function workingBridge(routes: (call: Call) => Response) {
  return recordingFetch((call) =>
    path(call) === "/api/screen-mark/handshake"
      ? json({ ok: true, token: TOKEN, port: 5792, screenSightOn: true })
      : routes(call),
  );
}

describe("screen sight bridge", () => {
  it("stays silent when the overlay is not running", async () => {
    const { calls, fetch } = recordingFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const bridge = createScreenSightBridge({ fetch });
    await expect(bridge.status()).resolves.toBeNull();
    await expect(bridge.pull(CLAUDE)).resolves.toBeNull();
    await expect(bridge.voiceSnap(CLAUDE)).resolves.toBeNull();
    expect(bridge.reachable()).toBe(false);
    // One handshake try per call, never a retry loop.
    expect(calls.map(path)).toEqual([
      "/api/screen-mark/handshake",
      "/api/screen-mark/handshake",
      "/api/screen-mark/handshake",
    ]);
  });

  it("gives up after a short timeout when the overlay hangs", async () => {
    vi.useFakeTimers();
    try {
      const fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout")));
        })) as typeof globalThis.fetch;
      const pending = createScreenSightBridge({ fetch }).status();
      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_STATUS_TIMEOUT_MS);
      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps status (handshake + 401 retry combined) at 100 ms on a slow marker", async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      let finishHandshake: () => void = () => {};
      let finishFirstStatus: () => void = () => {};
      const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const route = String(input).replace(SCREEN_SIGHT_BASE_URL, "");
        calls.push(route);
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout")), {
            once: true,
          });
          if (route === "/api/screen-mark/handshake" && calls.length === 1) {
            finishHandshake = () =>
              resolve(json({ ok: true, token: TOKEN, port: 5792, screenSightOn: true }));
          } else if (route === "/api/screen-mark/status" && calls.length === 2) {
            finishFirstStatus = () => resolve(json({ error: "unauthorized" }, 401));
          }
        });
      }) as typeof globalThis.fetch;
      const bridge = createScreenSightBridge({ fetch });
      let settled = false;
      const pending = bridge.status().then((result) => {
        settled = true;
        return result;
      });
      // 40 ms in handshake + 40 ms in 401 status leaves only 20 ms for retry; shared 100 ms cap aborts it.
      await vi.advanceTimersByTimeAsync(40);
      finishHandshake();
      await vi.advanceTimersByTimeAsync(40);
      finishFirstStatus();
      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_STATUS_TIMEOUT_MS - 80 - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeNull();
      expect(bridge.reachable()).toBe(false);
      // Never reached the second status request before the 100 ms total budget expired.
      expect(calls).toEqual([
        "/api/screen-mark/handshake",
        "/api/screen-mark/status",
        "/api/screen-mark/handshake",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps pull at 500 ms and voiceSnap at 1200 ms when the marker stalls", async () => {
    vi.useFakeTimers();
    try {
      const hangingFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const route = String(input).replace(SCREEN_SIGHT_BASE_URL, "");
        if (route === "/api/screen-mark/handshake") {
          return Promise.resolve(json({ ok: true, token: TOKEN, port: 5792, screenSightOn: true }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout")), {
            once: true,
          });
        });
      }) as typeof globalThis.fetch;

      const bridge = createScreenSightBridge({ fetch: hangingFetch });

      let pullDone = false;
      const pullPending = bridge.pull(CLAUDE).then((res) => {
        pullDone = true;
        return res;
      });
      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_PULL_TIMEOUT_MS - 1);
      expect(pullDone).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pullPending).resolves.toBeNull();
      expect(bridge.reachable()).toBe(false);

      let snapDone = false;
      const snapPending = bridge.voiceSnap(CLAUDE).then((res) => {
        snapDone = true;
        return res;
      });
      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_SNAP_TIMEOUT_MS - 1);
      expect(snapDone).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(snapPending).resolves.toBeNull();
      expect(bridge.reachable()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handshakes once, then sends the token as a Bearer header", async () => {
    const { calls, fetch } = workingBridge(() =>
      json({ ok: true, screenSightOn: true, drawMode: false, pendingCount: 1, helperLine: null }),
    );
    const bridge = createScreenSightBridge({ fetch });
    await expect(bridge.status()).resolves.toEqual({
      screenSightOn: true,
      pendingCount: 1,
      helperLine: null,
    });
    await bridge.status();
    expect(calls.map(path)).toEqual([
      "/api/screen-mark/handshake",
      "/api/screen-mark/status",
      "/api/screen-mark/status",
    ]);
    expect(header(calls[0]!, "X-T3-Screen-Sight")).toBe("1");
    expect(header(calls[0]!, "Authorization")).toBeNull();
    expect(header(calls[1]!, "Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[1]!.init?.credentials).toBe("omit");
  });

  it("handshakes once more after a 401, then gives up", async () => {
    const { calls, fetch } = workingBridge(() => json({ error: "unauthorized" }, 401));
    const bridge = createScreenSightBridge({ fetch });
    await expect(bridge.status()).resolves.toBeNull();
    expect(calls.map(path)).toEqual([
      "/api/screen-mark/handshake",
      "/api/screen-mark/status",
      "/api/screen-mark/handshake",
      "/api/screen-mark/status",
    ]);
  });

  it("uses a fresh token when the old one expired", async () => {
    let expired = true;
    const { calls, fetch } = workingBridge(() => {
      if (expired) {
        expired = false;
        return json({ error: "unauthorized" }, 401);
      }
      return json({ ok: true, screenSightOn: true, pendingCount: 0, helperLine: null });
    });
    await expect(createScreenSightBridge({ fetch }).status()).resolves.toMatchObject({
      screenSightOn: true,
    });
    expect(calls).toHaveLength(4);
  });

  it("returns nothing when the handshake is refused", async () => {
    const { calls, fetch } = recordingFetch(() => json({ error: "origin" }, 403));
    await expect(createScreenSightBridge({ fetch }).pull(CLAUDE)).resolves.toBeNull();
    expect(calls.map(path)).toEqual(["/api/screen-mark/handshake"]);
  });

  it("returns nothing when the bridge refuses the destination", async () => {
    const { fetch } = workingBridge(() => json({ allowed: false, snapshot: null }, 403));
    await expect(createScreenSightBridge({ fetch }).pull(CLAUDE)).resolves.toBeNull();
  });

  it("pulls a picture for a Claude destination", async () => {
    const { calls, fetch } = workingBridge(() =>
      json({ allowed: true, helperLine: "[Screen snapshot ready]", snapshot: snapshot() }),
    );
    const picture = await createScreenSightBridge({ fetch }).pull(CLAUDE);
    expect(picture?.snapshot?.windowTitle).toBe("Garden Lamps — Porch Timer");
    expect(picture?.snapshot?.marks[0]).toEqual({
      kind: "circle",
      x: 170,
      y: 350,
      bbox: [56, 320, 286, 386],
      text: "",
    });
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ ...CLAUDE, maxAgeMs: 15_000 });
  });

  it("asks for a voice snap on its own route", async () => {
    const { calls, fetch } = workingBridge(() =>
      json({ allowed: true, captured: false, reason: "Screen sight is OFF.", snapshot: null }),
    );
    const picture = await createScreenSightBridge({ fetch }).voiceSnap(CLAUDE);
    expect(path(calls[1]!)).toBe("/api/screen-mark/voice-snap");
    expect(picture).toEqual({
      helperLine: null,
      snapshot: null,
      captured: false,
      reason: "Screen sight is OFF.",
    });
  });
});

describe("readSnapshot", () => {
  it("keeps a picture up to 7 MB and drops a larger one", () => {
    const at = (bytes: number) => "A".repeat(Math.ceil(bytes / 3) * 4);
    expect(
      readSnapshot(snapshot({ imageBase64: at(SCREEN_SIGHT_MAX_IMAGE_BYTES) })),
    ).not.toBeNull();
    expect(
      readSnapshot(snapshot({ imageBase64: at(SCREEN_SIGHT_MAX_IMAGE_BYTES + 3) })),
    ).toBeNull();
  });

  it("drops pictures that are not plain images", () => {
    expect(readSnapshot(snapshot({ mediaType: "image/svg+xml" }))).toBeNull();
    expect(readSnapshot(snapshot({ mediaType: "text/html" }))).toBeNull();
    expect(readSnapshot(snapshot({ imageBase64: "not base64!" }))).toBeNull();
    expect(readSnapshot(snapshot({ imageBase64: "" }))).toBeNull();
    expect(readSnapshot(null)).toBeNull();
  });
});

function workingV2Bridge(routes: (call: Call) => Response) {
  return recordingFetch((call) =>
    path(call) === "/api/screen-mark/handshake"
      ? json({
          ok: true,
          token: TOKEN,
          port: 5792,
          screenSightOn: true,
          drawMode: false,
          protocolVersion: 2,
          capabilities: [
            "v1-marks",
            "v2-session",
            "v2-partial",
            "v2-commit-ref",
            "v2-debug",
            "v2-control",
          ],
        })
      : routes(call),
  );
}

describe("screen sight bridge v2", () => {
  it("discovers protocolVersion 2 and calls session, partial, debug, and control routes", async () => {
    const { calls, fetch } = workingV2Bridge((call) => {
      switch (path(call)) {
        case "/api/screen-sight/v2/session":
          return json({
            ok: true,
            protocolVersion: 2,
            active: true,
            callId: "env-garden:thread-lamps",
            state: "ambient",
            pausedReason: null,
            flags: { allowJevApi: true, allowLocalGemini: true },
          });
        case "/api/screen-sight/v2/partial":
          return json({
            ok: true,
            stale: false,
            state: "burst",
            burstActive: true,
            burstId: "burst_1234",
            triggerTier: "tier0_local",
            triggerReason: "deictic_phrase",
            jevQueued: false,
          });
        case "/api/screen-sight/v2/debug":
          return json({
            ok: true,
            protocolVersion: 2,
            state: "burst",
            callId: "env-garden:thread-lamps",
            pausedReason: null,
            capture: {
              backend: "wgc",
              targetFps: 24,
              actualFps: 23.8,
              ambientFrames: 15,
              ambientBytes: 980_000,
              burstFrames: 40,
              burstBytes: 2_100_000,
              lastCaptureMs: 9.4,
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
              lastUtterance: { callId: "env-garden:thread-lamps", generation: 2, revision: 5 },
              lastTriggerTier: "tier0_local",
              lastTriggerReason: "deictic_phrase+cursor_dwell",
              tier0LatencyMs: 0.4,
              lastJevMs: 210,
              lastJevScores: { refers_to_screen_now: 0.92 },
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
          });
        case "/api/screen-sight/v2/control":
          return json({ ok: true, state: "paused_user", ramCleared: false });
        default:
          return json({ error: "not found" }, 404);
      }
    });

    const bridge = createScreenSightBridge({ fetch });
    expect(bridge.protocolVersion()).toBeNull();
    expect(bridge.isV2()).toBe(false);

    const session = await bridge.session({
      active: true,
      callId: "env-garden:thread-lamps",
      threadTitle: "Garden Lamps",
      activeCallCount: 1,
    });
    expect(bridge.protocolVersion()).toBe(2);
    expect(bridge.isV2()).toBe(true);
    expect(session).toMatchObject({
      state: "ambient",
      flags: { allowJevApi: true, allowLocalGemini: true },
    });

    const partial = await bridge.partial({
      callId: "env-garden:thread-lamps",
      generation: 2,
      revision: 5,
      committed: "look at",
      tentative: "this button",
      speechMs: 900,
      cancelled: false,
      muted: false,
    });
    expect(partial).toMatchObject({
      state: "burst",
      burstActive: true,
      triggerTier: "tier0_local",
    });

    const debug = await bridge.debug();
    expect(debug?.capture.backend).toBe("wgc");
    expect(debug?.cursor.uiaHint).toEqual({ name: "Save Schedule", controlType: "Button" });
    expect(debug?.paperTrail.refCount).toBe(2);

    const ctrl = await bridge.control("pause");
    expect(ctrl).toEqual({ ok: true, state: "paused_user", ramCleared: false });
    expect(calls.map(path)).toEqual([
      "/api/screen-mark/handshake",
      "/api/screen-sight/v2/session",
      "/api/screen-sight/v2/partial",
      "/api/screen-sight/v2/debug",
      "/api/screen-sight/v2/control",
    ]);
  });

  it("degrades silently on a v1 bridge without hitting v2 routes while keeping v1 working", async () => {
    const { calls, fetch } = workingBridge(() =>
      json({ ok: true, screenSightOn: true, pendingCount: 1, helperLine: "1 mark ready" }),
    );
    const bridge = createScreenSightBridge({ fetch });

    await expect(
      bridge.session({
        active: true,
        callId: "env-garden:thread-lamps",
        threadTitle: "Garden Lamps",
        activeCallCount: 1,
      }),
    ).resolves.toBeNull();
    expect(bridge.protocolVersion()).toBe(1);
    expect(bridge.isV2()).toBe(false);
    await expect(bridge.debug()).resolves.toBeNull();
    await expect(bridge.control("pause")).resolves.toBeNull();
    await expect(bridge.status()).resolves.toMatchObject({ screenSightOn: true, pendingCount: 1 });
    // Only handshake + v1 status were sent; zero requests hit /api/screen-sight/v2/*.
    expect(calls.map(path)).toEqual(["/api/screen-mark/handshake", "/api/screen-mark/status"]);
  });

  it("forces zero keyframes on helper_preview and returns forbidden cleanly on 403", async () => {
    const { calls, fetch } = workingV2Bridge((call) => {
      const body = JSON.parse(String(call.init?.body)) as Record<string, unknown>;
      if (body.mode === "helper_preview") {
        // Even if a buggy server sends keyframesBase64, client strips them on helper_preview.
        return json({
          ok: true,
          allowed: true,
          hasRef: true,
          refId: "ss_test_1",
          helperLine: '[Screen Sight ref ss_test_1 | "Garden Lamps"]',
          keyframesBase64: [
            {
              role: "peak",
              filename: "kf.jpg",
              mediaType: "image/jpeg",
              sizeBytes: 3,
              imageBase64: "AAAA",
            },
          ],
        });
      }
      return json({ ok: false, allowed: false, error: "Blocked provider" }, 403);
    });
    const bridge = createScreenSightBridge({ fetch });
    const preview = await bridge.commitRef({
      mode: "helper_preview",
      callId: "env-garden:thread-lamps",
      generation: 1,
      revision: 2,
      refId: null,
      finalTranscript: "look at this",
      includeKeyframesBase64: true,
      maxKeyframes: 4,
    });
    expect(preview?.hasRef).toBe(true);
    expect(preview?.keyframesBase64).toEqual([]);
    expect(JSON.parse(String(calls[1]!.init?.body))).toMatchObject({
      includeKeyframesBase64: false,
      maxKeyframes: 0,
    });

    const denied = await bridge.commitRef({
      mode: "thread_attach",
      callId: "env-garden:thread-lamps",
      generation: 1,
      revision: 2,
      refId: "ss_test_1",
      finalTranscript: "look at this",
      destination: {
        driverKind: "openrouter",
        providerInstanceId: "openrouter",
        modelId: "router-lamp-1",
      },
      includeKeyframesBase64: true,
      maxKeyframes: 4,
    });
    expect(denied).toMatchObject({
      ok: false,
      allowed: false,
      forbidden: true,
      error: "Blocked provider",
      keyframesBase64: [],
    });
  });

  it("caps v2 session at 200 ms and partial at 120 ms when the daemon stalls", async () => {
    vi.useFakeTimers();
    try {
      const hanging = ((input: RequestInfo | URL, init?: RequestInit) => {
        const route = String(input).replace(SCREEN_SIGHT_BASE_URL, "");
        if (route === "/api/screen-mark/handshake") {
          return Promise.resolve(
            json({ ok: true, token: TOKEN, port: 5792, screenSightOn: true, protocolVersion: 2 }),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout")), {
            once: true,
          });
        });
      }) as typeof globalThis.fetch;
      const bridge = createScreenSightBridge({ fetch: hanging });

      const sessionPending = bridge.session({
        active: true,
        callId: "c1",
        threadTitle: "Lamps",
        activeCallCount: 1,
      });
      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_V2_SESSION_TIMEOUT_MS);
      await expect(sessionPending).resolves.toBeNull();

      const partialPending = bridge.partial({
        callId: "c1",
        generation: 1,
        revision: 1,
        committed: "this",
        tentative: "",
        speechMs: 200,
        cancelled: false,
        muted: false,
      });
      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_V2_PARTIAL_TIMEOUT_MS);
      await expect(partialPending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fetches ref manifests and allowlisted asset blobs using Bearer header auth and 1x 401 retry", async () => {
    let refAttempt = 0;
    const { calls, fetch } = recordingFetch((call) => {
      const route = path(call);
      if (route === "/api/screen-mark/handshake") {
        return json({
          ok: true,
          token: refAttempt === 0 ? TOKEN : `${TOKEN}-fresh`,
          port: 5792,
          screenSightOn: true,
          protocolVersion: 2,
          capabilities: ["v2-session", "v2-ref-assets"],
        });
      }
      if (route === "/api/screen-sight/v2/ref/ss_20261218_163512_a3f1") {
        refAttempt += 1;
        if (refAttempt === 1) return json({ ok: false, error: "unauthorized" }, 401);
        return json({
          ok: true,
          manifest: {
            version: 2,
            refId: "ss_20261218_163512_a3f1",
            createdAtIso: "2026-12-18T21:35:12.400Z",
            target: {
              windowTitle: "Garden Lamps — Porch Timer",
              monitorLabel: "Left screen",
            },
            capture: { durationMs: 2400 },
            cursor: {
              uiaHint: { name: "Save Schedule", controlType: "Button" },
            },
            assets: {
              contactSheet: "contact_2x2.jpg",
              keyframes: [
                {
                  role: "preroll",
                  tRelMs: -1000,
                  filename: "kf_01_preroll.jpg",
                  cursorXY: [10, 20],
                },
                { role: "evil", tRelMs: 0, filename: "../secret.jpg", cursorXY: [0, 0] },
                { role: "peak", tRelMs: 400, filename: "kf_03_peak.jpg", cursorXY: [412, 628] },
              ],
              clipMp4: { file: "burst.mp4", status: "ready", bytes: 120_000 },
            },
          },
        });
      }
      if (route === "/api/screen-sight/v2/ref/ss_20261218_163512_a3f1/asset/kf_01_preroll.jpg") {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return json({ ok: false, error: "ref not found" }, 404);
    });

    const bridge = createScreenSightBridge({ fetch });
    const manifestResult = await bridge.getRefManifest("ss_20261218_163512_a3f1");
    expect(manifestResult).toEqual({
      status: "ok",
      manifest: {
        refId: "ss_20261218_163512_a3f1",
        createdAtIso: "2026-12-18T21:35:12.400Z",
        expiresAtIso: null,
        windowTitle: "Garden Lamps — Porch Timer",
        monitorLabel: "Left screen",
        durationMs: 2400,
        cursorFocusLabel: "Save Schedule",
        cursorFocusType: "Button",
        keyframes: [
          { role: "preroll", tRelMs: -1000, filename: "kf_01_preroll.jpg", cursorXY: [10, 20] },
          { role: "peak", tRelMs: 400, filename: "kf_03_peak.jpg", cursorXY: [412, 628] },
        ],
        contactSheet: "contact_2x2.jpg",
        clipMp4: { file: "burst.mp4", status: "ready", bytes: 120_000 },
      },
    });

    const assetResult = await bridge.getRefAssetBlob(
      "ss_20261218_163512_a3f1",
      "kf_01_preroll.jpg",
    );
    expect(assetResult.status).toBe("ok");
    if (assetResult.status === "ok") {
      expect(assetResult.contentType).toBe("image/jpeg");
      expect(assetResult.blob.size).toBe(4);
    }

    // Token travels strictly in the Authorization header and never in query params.
    const assetCall = calls.at(-1)!;
    expect(assetCall.url).not.toContain("?");
    expect(assetCall.url).not.toContain(TOKEN);
    expect(header(assetCall, "authorization")).toBe(`Bearer ${TOKEN}-fresh`);

    // 404 returns not_found cleanly.
    await expect(bridge.getRefManifest("ss_20261218_160000_dead")).resolves.toEqual({
      status: "not_found",
    });
  });

  it("rejects unsafe refIds and non-allowlisted asset filenames without any fetch and degrades offline", async () => {
    const { calls, fetch } = recordingFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const bridge = createScreenSightBridge({ fetch });

    expect(isSafeScreenSightRefId("ss_20261218_163512_a3f1")).toBe(true);
    expect(isSafeScreenSightRefId("../ss_20261218_163512_a3f1")).toBe(false);
    expect(isSafeScreenSightRefId("ss_1234?token=abc")).toBe(false);
    expect(isAllowlistedScreenSightAsset("kf_01_preroll.jpg")).toBe(true);
    expect(isAllowlistedScreenSightAsset("contact_2x2.jpg")).toBe(true);
    expect(isAllowlistedScreenSightAsset("burst.mp4")).toBe(true);
    expect(isAllowlistedScreenSightAsset("manifest.json")).toBe(false);
    expect(isAllowlistedScreenSightAsset("../burst.mp4")).toBe(false);

    await expect(bridge.getRefManifest("../escape")).resolves.toEqual({ status: "not_found" });
    await expect(
      bridge.getRefAssetBlob("ss_20261218_163512_a3f1", "manifest.json"),
    ).resolves.toEqual({ status: "not_found" });
    await expect(
      bridge.getRefAssetBlob("ss_20261218_163512_a3f1", "../secret.jpg"),
    ).resolves.toEqual({ status: "not_found" });
    expect(calls).toHaveLength(0);

    // Valid refId when daemon is offline degrades cleanly to { status: "offline" }.
    await expect(bridge.getRefManifest("ss_20261218_163512_a3f1")).resolves.toEqual({
      status: "offline",
    });
  });

  it("populates burst, still, captureMode, and liveState for explicit_ask and ambient_still tiers", async () => {
    for (const tier of ["explicit_ask", "ambient_still"] as const) {
      const { fetch } = workingV2Bridge(() =>
        json({
          ok: true,
          allowed: true,
          hasRef: true,
          refId: "ss_porch_still_1",
          helperLine: '[Screen Sight ref ss_porch_still_1 | "Porch Lamp"]',
          captureMode: "ambient_still",
          privacyGuardsPassed: true,
          stillAssetFilename: "kf_01_peak.jpg",
          liveState: {
            callId: "env-garden:thread-lamps",
            generation: 3,
            state: "ambient",
            pausedReason: null,
          },
          ref: {
            refId: "ss_porch_still_1",
            callId: "env-garden:thread-lamps",
            createdAtIso: "2026-12-19T12:00:00.000Z",
            triggerTier: tier,
            captureMode: "ambient_still",
            utterance: { generation: 3, revision: 2 },
            keyframes: [{ role: "peak", filename: "kf_01_peak.jpg", tRelMs: 0 }],
          },
        }),
      );
      const bridge = createScreenSightBridge({ fetch });
      // Revision advanced from 2 -> 5 on the browser, same generation 3 still matches.
      const preview = await bridge.commitRef({
        mode: "helper_preview",
        callId: "env-garden:thread-lamps",
        generation: 3,
        revision: 5,
        refId: null,
        finalTranscript: "look at this",
        includeKeyframesBase64: false,
        maxKeyframes: 0,
      });
      expect(preview?.captureMode).toBe("ambient_still");
      expect(preview?.privacyGuardsPassed).toBe(true);
      expect(preview?.still).toEqual({
        refId: "ss_porch_still_1",
        filename: "kf_01_peak.jpg",
      });
      expect(preview?.liveState).toEqual({
        callId: "env-garden:thread-lamps",
        generation: 3,
        state: "ambient",
        pausedReason: null,
      });
      expect(preview?.burst?.captureMode).toBe("ambient_still");
      expect(preview?.burst?.stillAssetFilename).toBe("kf_01_peak.jpg");
    }
  });

  it("drops burst/still on failed privacy guards, paused/stale liveState, or unsafe still filenames", async () => {
    const cases: Array<Record<string, unknown>> = [
      { privacyGuardsPassed: false },
      {
        liveState: {
          callId: "env-garden:thread-lamps",
          generation: 3,
          state: "paused_private",
          pausedReason: "Password field focused",
        },
      },
      {
        liveState: {
          callId: "env-garden:thread-lamps",
          generation: 2,
          state: "ambient",
          pausedReason: null,
        },
      },
      {
        liveState: {
          callId: "env-garden:other-call",
          generation: 3,
          state: "ambient",
          pausedReason: null,
        },
      },
    ];
    for (const override of cases) {
      const { fetch } = workingV2Bridge(() =>
        json({
          ok: true,
          allowed: true,
          hasRef: true,
          refId: "ss_porch_guard_1",
          helperLine: '[Screen Sight ref ss_porch_guard_1 | "Porch Lamp"]',
          captureMode: "ambient_still",
          privacyGuardsPassed: true,
          stillAssetFilename: "kf_01_peak.jpg",
          liveState: {
            callId: "env-garden:thread-lamps",
            generation: 3,
            state: "ambient",
            pausedReason: null,
          },
          ref: {
            refId: "ss_porch_guard_1",
            callId: "env-garden:thread-lamps",
            createdAtIso: "2026-12-19T12:00:00.000Z",
            triggerTier: "ambient_still",
            utterance: { generation: 3, revision: 2 },
            keyframes: [{ role: "peak", filename: "kf_01_peak.jpg", tRelMs: 0 }],
          },
          ...override,
        }),
      );
      const bridge = createScreenSightBridge({ fetch });
      const preview = await bridge.commitRef({
        mode: "helper_preview",
        callId: "env-garden:thread-lamps",
        generation: 3,
        revision: 2,
        refId: null,
        finalTranscript: "look at this",
        includeKeyframesBase64: false,
        maxKeyframes: 0,
      });
      expect(preview?.burst).toBeUndefined();
      expect(preview?.still).toBeUndefined();
    }

    // Unsafe stillAssetFilename is stripped even when burst itself is valid.
    const { fetch } = workingV2Bridge(() =>
      json({
        ok: true,
        allowed: true,
        hasRef: true,
        refId: "ss_porch_unsafe_still",
        helperLine: '[Screen Sight ref ss_porch_unsafe_still | "Porch Lamp"]',
        captureMode: "ambient_still",
        privacyGuardsPassed: true,
        stillAssetFilename: "../secret.jpg",
        ref: {
          refId: "ss_porch_unsafe_still",
          callId: "env-garden:thread-lamps",
          createdAtIso: "2026-12-19T12:00:00.000Z",
          triggerTier: "explicit_ask",
          utterance: { generation: 3, revision: 2 },
          keyframes: [{ role: "peak", filename: "kf_01_peak.jpg", tRelMs: 0 }],
        },
      }),
    );
    const bridge = createScreenSightBridge({ fetch });
    const preview = await bridge.commitRef({
      mode: "helper_preview",
      callId: "env-garden:thread-lamps",
      generation: 3,
      revision: 2,
      refId: null,
      finalTranscript: "look at this",
      includeKeyframesBase64: false,
      maxKeyframes: 0,
    });
    expect(preview?.burst?.refId).toBe("ss_porch_unsafe_still");
    expect(preview?.still).toBeUndefined();
    expect(preview?.burst?.stillAssetFilename).toBeUndefined();
  });
});
