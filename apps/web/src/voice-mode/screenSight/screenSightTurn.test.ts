import {
  EnvironmentId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ThreadId,
  UploadChatImageAttachment,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  SCREEN_SIGHT_MAX_IMAGE_BYTES,
  SCREEN_SIGHT_STATUS_TIMEOUT_MS,
  type ScreenSightBridge,
  type ScreenSightDestination,
  type ScreenSightPicture,
  type ScreenSightSnapshot,
  type ScreenSightStatus,
  type ScreenSightV2CommitRefRequest,
  type ScreenSightV2CommitRefResponse,
  type ScreenSightV2PartialRequest,
} from "./screenSightBridge";
import {
  SCREEN_SIGHT_NOT_ALLOWED_LINE,
  SCREEN_SIGHT_NOT_CLAUDE_OR_CODEX_LINE,
  SCREEN_SIGHT_PARTIAL_DEBOUNCE_MS,
  asksToSeeScreen,
  createScreenSightPartialTap,
  createScreenSightTurns,
  isScreenSightDestinationAllowed,
  sanitizeV2HelperLine,
  screenSightDestination,
  screenSightHelperLine,
  snapshotAttachment,
  type ScreenSightCaptureEvent,
  type ScreenSightTurn,
  type ScreenSightV2LiveState,
} from "./screenSightTurn";

// Made-up windows only (garden, lamps, weather, library). No real screen, title or token.
const ENV = EnvironmentId.make("env-garden");
const CLAUDE_THREAD = "thread-lamps";
const CODEX_THREAD = "thread-weather";
const ROUTER_THREAD = "thread-library-router";

const snapshot = (overrides: Partial<ScreenSightSnapshot> = {}): ScreenSightSnapshot => ({
  snapshotId: "snap-1",
  trigger: "mark",
  tsMs: 1_000,
  windowTitle: "Garden Lamps — Porch Timer",
  monitorLabel: "left screen",
  width: 1280,
  height: 720,
  mediaType: "image/jpeg",
  marks: [{ kind: "circle", x: 170, y: 350, bbox: [56, 320, 286, 386], text: "" }],
  imageBase64: "AAAA",
  ...overrides,
});

const turn = (threadId: string, text: string): ScreenSightTurn => ({
  environmentId: ENV,
  input: {
    threadId: ThreadId.make(threadId),
    message: { messageId: MessageId.make(`m-${threadId}`), role: "user", text, attachments: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
  },
});

const claudeTarget = {
  driverKind: "claudeAgent",
  providerInstanceId: "claudeAgent",
  modelId: "claude-opus-5-5",
};
const codexTarget = {
  driverKind: "codex",
  providerInstanceId: "codex",
  modelId: "gpt-6.3-astra",
};
const routerTarget = {
  driverKind: "openrouter",
  providerInstanceId: "openrouter",
  modelId: "router-lamp-1",
};

const PROVIDERS = [
  { instanceId: "claudeAgent", driver: "claudeAgent" },
  { instanceId: "codex", driver: "codex" },
  { instanceId: "openrouter", driver: "openrouter" },
] as never;
const MODEL_BY_THREAD: Readonly<Record<string, { instanceId: string; model: string }>> = {
  [CODEX_THREAD]: { instanceId: "codex", model: "gpt-6.3-astra" },
  [ROUTER_THREAD]: { instanceId: "openrouter", model: "router-lamp-1" },
};

/** A fake overlay: `pending` pictures go out once each, as the real one marks them used. */
function fakeBridge(options: {
  pending?: ScreenSightSnapshot[];
  snap?: ScreenSightSnapshot | null;
  status?: ScreenSightStatus | null;
  reachable?: boolean | null;
  /** Holds each pull until the test lets it go. */
  pullGate?: Promise<void>;
}) {
  const calls: string[] = [];
  const pending = [...(options.pending ?? [])];
  const picture = (s: ScreenSightSnapshot | null | undefined): ScreenSightPicture => ({
    helperLine: null,
    snapshot: s ?? null,
  });
  const bridge: Pick<ScreenSightBridge, "status" | "pull" | "voiceSnap" | "reachable"> = {
    status: async () => {
      calls.push("status");
      return options.status === undefined
        ? { screenSightOn: true, pendingCount: pending.length, helperLine: null }
        : options.status;
    },
    pull: async (destination: ScreenSightDestination) => {
      calls.push(`pull:${destination.driverKind}`);
      if (options.pullGate) await options.pullGate;
      return picture(pending.shift());
    },
    voiceSnap: async (destination: ScreenSightDestination) => {
      calls.push(`snap:${destination.driverKind}`);
      return picture(options.snap);
    },
    reachable: () => (options.reachable === undefined ? true : options.reachable),
  };
  return { bridge, calls };
}

function setup(
  bridge: Pick<ScreenSightBridge, "status" | "pull" | "voiceSnap" | "reachable">,
  enabled = true,
) {
  let nowMs = 2_000;
  const turns = createScreenSightTurns({
    enabled: () => enabled,
    bridge,
    target: (t) =>
      screenSightDestination(
        (MODEL_BY_THREAD[t.input.threadId] ?? {
          instanceId: "claudeAgent",
          model: "claude-opus-5-5",
        }) as never,
        PROVIDERS,
      ),
    now: () => nowMs,
  });
  return { turns, advance: (ms: number) => (nowMs += ms) };
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe("Screen sight turns", () => {
  it("attaches a marked picture and a mark note to a Claude turn", async () => {
    const { bridge } = fakeBridge({ pending: [snapshot()] });
    const out = await setup(bridge).turns.withPicture(turn(CLAUDE_THREAD, "Fix the porch timer"));
    expect(out.input.message.attachments).toHaveLength(1);
    expect(out.input.message.attachments[0]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
      name: "screen-sight-snap-1.jpg",
      dataUrl: "data:image/jpeg;base64,AAAA",
    });
    expect(out.input.message.text).toContain("Fix the porch timer");
    expect(out.input.message.text).toContain('window "Garden Lamps — Porch Timer"');
    expect(out.input.message.text).toContain("red circle at (170, 350)");
  });

  it("gives a Codex turn the waiting picture, and a fresh snap when the user asks", async () => {
    const { bridge, calls } = fakeBridge({
      pending: [snapshot()],
      snap: snapshot({ snapshotId: "snap-2" }),
    });
    const { turns, advance } = setup(bridge);
    const pulled = await turns.withPicture(turn(CODEX_THREAD, "Check the weather page"));
    advance(10_000);
    const snapped = await turns.withPicture(turn(CODEX_THREAD, "look at this weather page"));
    expect(calls).toEqual(["pull:codex", "snap:codex"]);
    expect(pulled.input.message.attachments[0]).toMatchObject({ name: "screen-sight-snap-1.jpg" });
    expect(snapped.input.message.attachments[0]).toMatchObject({ name: "screen-sight-snap-2.jpg" });
  });

  it("gives a blocked turn no picture and tells the user to use a Claude or Codex thread", async () => {
    const { bridge, calls } = fakeBridge({ pending: [snapshot()] });
    const notices: string[] = [];
    const original = turn(ROUTER_THREAD, "Check the weather page");
    const out = await setup(bridge).turns.withPicture(original, (line) => notices.push(line));
    await flush();
    expect(out).toBe(original);
    expect(calls).toEqual(["status"]);
    expect(notices).toEqual([SCREEN_SIGHT_NOT_CLAUDE_OR_CODEX_LINE]);
  });

  it("stays quiet on a blocked turn when nothing is waiting and nobody asked", async () => {
    const { bridge } = fakeBridge({});
    const notices: string[] = [];
    await setup(bridge).turns.withPicture(turn(ROUTER_THREAD, "Read the library list"), (l) =>
      notices.push(l),
    );
    await flush();
    expect(notices).toEqual([]);
  });

  it("makes no bridge call at all when the setting is off", async () => {
    const { bridge, calls } = fakeBridge({ pending: [snapshot()] });
    const { turns } = setup(bridge, false);
    const original = turn(CLAUDE_THREAD, "look at this");
    await expect(turns.withPicture(original)).resolves.toBe(original);
    await expect(turns.helperLine("look at this")).resolves.toBeNull();
    await flush();
    expect(calls).toEqual([]);
  });

  it("sends the turn unchanged when the overlay has nothing or fails", async () => {
    const empty = fakeBridge({});
    const original = turn(CLAUDE_THREAD, "Water the garden");
    await expect(setup(empty.bridge).turns.withPicture(original)).resolves.toBe(original);

    const broken: Pick<ScreenSightBridge, "status" | "pull" | "voiceSnap" | "reachable"> = {
      ...empty.bridge,
      pull: () => Promise.reject(new Error("overlay gone")),
    };
    await expect(setup(broken).turns.withPicture(original)).resolves.toBe(original);
  });

  it("one picture, one turn: two Claude jobs at once, only the first gets it", async () => {
    let release: () => void = () => {};
    const pullGate = new Promise<void>((r) => (release = r));
    const { bridge, calls } = fakeBridge({ pending: [snapshot()], pullGate });
    const { turns } = setup(bridge);
    const both = Promise.all([
      turns.withPicture(turn("thread-lamps", "Fix the porch timer")),
      turns.withPicture(turn("thread-library", "Sort the shelf list")),
    ]);
    await flush();
    // The second job waits for the first job's pull to finish.
    expect(calls).toEqual(["pull:claudeAgent"]);
    release();
    const [first, second] = await both;
    expect(first.input.message.attachments).toHaveLength(1);
    expect(second.input.message.attachments).toHaveLength(0);
  });

  it("a spoken ask snaps once; a second job in the same breath gets no second snap", async () => {
    const { bridge, calls } = fakeBridge({ snap: snapshot({ trigger: "voice" }) });
    const { turns, advance } = setup(bridge);
    await turns.helperLine("can you look at this for me");
    advance(3_000);
    const [first, second] = await Promise.all([
      turns.withPicture(turn("thread-lamps", "The user says: look at this")),
      turns.withPicture(turn("thread-library", "The user says: look at this")),
    ]);
    expect(first.input.message.attachments).toHaveLength(1);
    expect(second.input.message.attachments).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith("snap"))).toEqual(["snap:claudeAgent"]);
  });

  it("a blocked job first leaves the picture for the next Claude job", async () => {
    const { bridge } = fakeBridge({ pending: [snapshot()] });
    const { turns } = setup(bridge);
    const weather = await turns.withPicture(turn(ROUTER_THREAD, "Check the weather page"));
    const lamps = await turns.withPicture(turn(CLAUDE_THREAD, "Fix the porch timer"));
    expect(weather.input.message.attachments).toHaveLength(0);
    expect(lamps.input.message.attachments).toHaveLength(1);
  });

  it("never delays speech: the helper line does not take a picture", async () => {
    const { bridge, calls } = fakeBridge({ snap: snapshot() });
    const line = await setup(bridge).turns.helperLine("look at this");
    expect(calls).toEqual(["status"]);
    expect(line).toContain("look at their screen");
  });

  it("never delays speech: an overlay that never answered is not waited on", async () => {
    let answer: (s: ScreenSightStatus | null) => void = () => {};
    const slow: Pick<ScreenSightBridge, "status" | "pull" | "voiceSnap" | "reachable"> = {
      ...fakeBridge({}).bridge,
      status: () => new Promise((r) => (answer = r)),
      reachable: () => null,
    };
    await expect(setup(slow).turns.helperLine("look at this")).resolves.toBeNull();
    answer(null);
  });

  it("never delays speech: caps helperLine at 100 ms when a reachable marker stalls", async () => {
    vi.useFakeTimers();
    try {
      const slow: Pick<ScreenSightBridge, "status" | "pull" | "voiceSnap" | "reachable"> = {
        ...fakeBridge({ snap: snapshot({ snapshotId: "snap-after-slow" }) }).bridge,
        status: () => new Promise<ScreenSightStatus | null>(() => {}),
        reachable: () => true,
      };
      const { turns } = setup(slow);
      let settled = false;
      const pending = turns.helperLine("look at this").then((line) => {
        settled = true;
        return line;
      });
      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_STATUS_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeNull();
      // The spoken ask was still recorded even though status timed out.
      const out = await turns.withPicture(turn(CLAUDE_THREAD, "Fix the porch timer"));
      expect(out.input.message.attachments).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports each attached picture once with its mark count, never on retries or failures", async () => {
    const first = snapshot({ snapshotId: "snap-101", marks: [] });
    const second = snapshot({
      snapshotId: "snap-102",
      marks: [
        { kind: "circle", x: 100, y: 120, bbox: [80, 100, 120, 140], text: "" },
        { kind: "highlight", x: 200, y: 220, bbox: [180, 210, 240, 230], text: "timer" },
      ],
    });
    // Third entry simulates a retry returning the same snapshotId as `second`.
    const { bridge } = fakeBridge({ pending: [first, second, second] });
    const { turns } = setup(bridge);
    const events: ScreenSightCaptureEvent[] = [];

    await turns.withPicture(
      turn(CLAUDE_THREAD, "Check the garden"),
      () => {},
      (e) => events.push(e),
    );
    await turns.withPicture(
      turn(CLAUDE_THREAD, "Check the porch"),
      () => {},
      (e) => events.push(e),
    );
    await turns.withPicture(
      turn(CLAUDE_THREAD, "Retry porch"),
      () => {},
      (e) => events.push(e),
    );
    expect(events).toEqual([
      { snapshotId: "snap-101", markCount: 0 },
      { snapshotId: "snap-102", markCount: 2 },
    ]);

    // Negative cases: blocked thread, Screen Sight off, and empty bridge never report a capture.
    const ignored: ScreenSightCaptureEvent[] = [];
    const { bridge: nonClaudeBridge } = fakeBridge({
      pending: [snapshot({ snapshotId: "snap-x" })],
    });
    await setup(nonClaudeBridge).turns.withPicture(
      turn(ROUTER_THREAD, "Weather"),
      () => {},
      (e) => ignored.push(e),
    );
    await setup(nonClaudeBridge, false).turns.withPicture(
      turn(CLAUDE_THREAD, "Lamps"),
      () => {},
      (e) => ignored.push(e),
    );
    await setup(fakeBridge({}).bridge).turns.withPicture(
      turn(CLAUDE_THREAD, "Library"),
      () => {},
      (e) => ignored.push(e),
    );
    expect(ignored).toEqual([]);
  });

  it("still attaches the picture if the capture callback throws", async () => {
    const { bridge } = fakeBridge({ pending: [snapshot({ snapshotId: "snap-safe" })] });
    const out = await setup(bridge).turns.withPicture(
      turn(CLAUDE_THREAD, "Check the lamp"),
      () => {},
      () => {
        throw new Error("ui error");
      },
    );
    expect(out.input.message.attachments).toHaveLength(1);
  });
});

describe("Screen sight helper line", () => {
  it("is text only, never picture data", async () => {
    const big = snapshot({ imageBase64: "QUJD".repeat(1000), windowTitle: "Weather Radar" });
    const { bridge } = fakeBridge({
      pending: [big],
      status: {
        screenSightOn: true,
        pendingCount: 1,
        helperLine: '1 mark on "Weather Radar", 0.6 s ago',
      },
    });
    const line = await setup(bridge).turns.helperLine("what's next");
    expect(line).toContain("Weather Radar");
    expect(line).not.toContain("QUJD");
    expect(line).not.toContain("base64");
    expect(line).not.toContain("data:");
  });

  it("says how to turn the marker on when it is off and the user asked", () => {
    expect(
      screenSightHelperLine({
        status: { screenSightOn: false, pendingCount: 0, helperLine: null },
        asked: true,
      }),
    ).toContain("Alt+Shift+M");
    expect(screenSightHelperLine({ status: null, asked: true })).toBeNull();
  });
});

describe("asksToSeeScreen", () => {
  it("hears an ask", () => {
    expect(asksToSeeScreen("look at this")).toBe(true);
    expect(asksToSeeScreen("Can you take a screenshot")).toBe(true);
    expect(asksToSeeScreen("could you see my screen")).toBe(true);
  });

  it("ignores lines that are not an ask", () => {
    expect(asksToSeeScreen("don't look at this yet")).toBe(false);
    expect(asksToSeeScreen("I'll take a screenshot later")).toBe(false);
    expect(asksToSeeScreen("the lamps look fine")).toBe(false);
  });

  it("hears grab and capture asks", () => {
    for (const yes of [
      "grab the screen please",
      "can you grab my screen",
      "grab this for the lamp thread",
      "ok grab that",
      "capture the screen now",
      "please capture my screen",
      "grab my drawing of the garden",
      "capture my drawings",
      "grab my annotations",
      "capture my annotation on the weather map",
      "grab my marks",
      "capture my mark",
    ]) {
      expect(asksToSeeScreen(yes), yes).toBe(true);
    }
  });

  it("ignores grab and capture lines that are not an ask", () => {
    for (const no of [
      "don't grab the screen yet",
      "do not grab this",
      "I'll capture my screen later",
      "I will capture the screen myself",
      "let me grab my drawings first",
      "we'll capture my marks after lunch",
      "grab a coffee",
      "capture the library hours in the notes",
      "the lamp has a grab handle",
    ]) {
      expect(asksToSeeScreen(no), no).toBe(false);
    }
  });
});

describe("screenSightDestination", () => {
  const providers = [
    { instanceId: "claudeAgent", driver: "claudeAgent" },
    { instanceId: "antigravity", driver: "claudeAgent" },
    { instanceId: "codex", driver: "codex" },
    { instanceId: "openrouter", driver: "codex" },
    { instanceId: "router", driver: "openrouter" },
    { instanceId: "gemini", driver: "gemini" },
  ] as never;
  const allowed = (instanceId: string, model: string) =>
    screenSightDestination({ instanceId, model } as never, providers).allowed;

  it("allows the Claude and Codex drivers for v1 pictures", () => {
    expect(allowed("claudeAgent", "claude-opus-5-5")).toBe(true);
    expect(allowed("codex", "gpt-6.3-astra")).toBe(true);
  });

  it("blocks other drivers, spoofed names, and an unknown instance", () => {
    expect(allowed("antigravity", "claude-opus-5-5")).toBe(false);
    expect(allowed("openrouter", "gpt-6.3-astra")).toBe(false);
    expect(allowed("codex", "jev-lamp-2")).toBe(false);
    expect(allowed("router", "router-lamp-1")).toBe(false);
    expect(allowed("gemini", "gemini-3-pro")).toBe(false);
    expect(allowed("porch-box", "gpt-6.3-astra")).toBe(false);
    expect(screenSightDestination(null, providers)).toEqual({ destination: null, allowed: false });
  });
});

describe("snapshotAttachment size", () => {
  const ofBytes = (bytes: number) => "A".repeat((bytes / 3) * 4);
  const decode = Schema.decodeUnknownSync(UploadChatImageAttachment);

  it("keeps under the send-turn image cap", () => {
    expect(SCREEN_SIGHT_MAX_IMAGE_BYTES).toBeLessThanOrEqual(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
  });

  it("a full 7 MB picture passes the send-turn attachment check", () => {
    const bytes = 7 * 1024 * 1024 - 1;
    const attachment = snapshotAttachment(snapshot({ imageBase64: ofBytes(bytes - (bytes % 3)) }));
    expect(attachment).not.toBeNull();
    expect(() => decode(attachment)).not.toThrow();
  });

  it("drops a picture over 7 MB", () => {
    const bytes = 7 * 1024 * 1024 + 3;
    expect(snapshotAttachment(snapshot({ imageBase64: ofBytes(bytes - (bytes % 3)) }))).toBeNull();
  });
});

describe("Screen sight v2 destination guard", () => {
  const claude = {
    driverKind: "claudeAgent",
    providerInstanceId: "claudeAgent",
    modelId: "claude-opus-5-5",
  };
  const antigravity = {
    driverKind: "antigravity",
    providerInstanceId: "antigravity",
    modelId: "gemini-4-neon",
  };
  const gemini = { driverKind: "gemini", providerInstanceId: "gemini", modelId: "gemini-3-pro" };
  const codex = { driverKind: "codex", providerInstanceId: "codex", modelId: "gpt-6.3-astra" };
  const spoofedOpenAi = {
    driverKind: "antigravity",
    providerInstanceId: "openai",
    modelId: "gemini-4-neon",
  };
  const spoofedClaude = {
    driverKind: "claudeAgent",
    providerInstanceId: "antigravity",
    modelId: "claude-opus-5-5",
  };
  const unknown = { driverKind: "", providerInstanceId: "local-box", modelId: "local-model" };

  it("allows Claude and Codex always and gates local Gemini/Antigravity on allowLocalGemini", () => {
    expect(isScreenSightDestinationAllowed(claude, { allowLocalGemini: true })).toBe(true);
    expect(isScreenSightDestinationAllowed(claude, { allowLocalGemini: false })).toBe(true);
    expect(isScreenSightDestinationAllowed(codex, { allowLocalGemini: true })).toBe(true);
    expect(isScreenSightDestinationAllowed(codex, { allowLocalGemini: false })).toBe(true);
    expect(isScreenSightDestinationAllowed(antigravity, { allowLocalGemini: true })).toBe(true);
    expect(isScreenSightDestinationAllowed(gemini, { allowLocalGemini: true })).toBe(true);
    expect(isScreenSightDestinationAllowed(antigravity, { allowLocalGemini: false })).toBe(false);
    expect(isScreenSightDestinationAllowed(gemini, { allowLocalGemini: false })).toBe(false);
  });

  it("blocks external, spoofed, and unknown providers even when allowLocalGemini is true", () => {
    const blocked = [
      { driverKind: "openai", providerInstanceId: "openai", modelId: "gpt-6.3-astra" },
      { driverKind: "openrouter", providerInstanceId: "openrouter", modelId: "router-lamp-1" },
      { driverKind: "xai", providerInstanceId: "xai", modelId: "weather-1" },
      { driverKind: "jev", providerInstanceId: "jev", modelId: "jev-lamp-2" },
      { driverKind: "cursor", providerInstanceId: "cursor", modelId: "library-1" },
      { driverKind: "opencode", providerInstanceId: "opencode", modelId: "library-2" },
      { driverKind: "codex", providerInstanceId: "openrouter", modelId: "gpt-6.3-astra" },
      { driverKind: "codex", providerInstanceId: "codex", modelId: "jev-lamp-2" },
      { driverKind: "codex", providerInstanceId: "antigravity", modelId: "gemini-4-neon" },
      { driverKind: "  ", providerInstanceId: "codex", modelId: "gpt-6.3-astra" },
    ];
    for (const destination of blocked) {
      expect(
        isScreenSightDestinationAllowed(destination, { allowLocalGemini: true }),
        JSON.stringify(destination),
      ).toBe(false);
    }
    expect(isScreenSightDestinationAllowed(spoofedOpenAi, { allowLocalGemini: true })).toBe(false);
    expect(isScreenSightDestinationAllowed(spoofedClaude, { allowLocalGemini: true })).toBe(false);
    expect(isScreenSightDestinationAllowed(unknown, { allowLocalGemini: true })).toBe(false);
    expect(isScreenSightDestinationAllowed(null, { allowLocalGemini: true })).toBe(false);
  });
});

describe("createScreenSightPartialTap", () => {
  it("debounces partials, enforces monotonic revision, and flushes cancel/mute immediately", async () => {
    vi.useFakeTimers();
    try {
      const sent: ScreenSightV2PartialRequest[] = [];
      const states: ScreenSightV2LiveState[] = [];
      const tap = createScreenSightPartialTap({
        enabled: () => true,
        send: async (req) => {
          sent.push(req);
          return {
            ok: true,
            stale: false,
            state: req.cancelled || req.muted ? "ambient" : "burst",
            burstActive: !req.cancelled && !req.muted,
            burstId: "b1",
            triggerTier: "tier0_local",
            triggerReason: "deictic",
            jevQueued: false,
          };
        },
        onState: (s) => states.push(s),
      });

      tap.push({
        callId: "c1",
        generation: 1,
        revision: 1,
        committed: "look",
        tentative: "",
        speechMs: 120,
      });
      tap.push({
        callId: "c1",
        generation: 1,
        revision: 2,
        committed: "look at",
        tentative: "this",
        speechMs: 240,
      });
      // Stale revision must be dropped.
      tap.push({
        callId: "c1",
        generation: 1,
        revision: 1,
        committed: "old",
        tentative: "",
        speechMs: 100,
      });
      expect(sent).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_PARTIAL_DEBOUNCE_MS);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        generation: 1,
        revision: 2,
        tentative: "this",
        cancelled: false,
        muted: false,
      });
      expect(states.at(-1)?.state).toBe("burst");

      // Queue another partial, then mute immediately: pending timer is dropped and muted: true fires now.
      tap.push({
        callId: "c1",
        generation: 1,
        revision: 3,
        committed: "look at this button",
        tentative: "",
        speechMs: 400,
      });
      tap.cancel({ callId: "c1", generation: 1, revision: 3, muted: true });
      await flush();
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ generation: 1, revision: 4, muted: true, cancelled: false });
      // Advancing timers must not fire the cancelled pending partial.
      await vi.advanceTimersByTimeAsync(SCREEN_SIGHT_PARTIAL_DEBOUNCE_MS * 2);
      expect(sent).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Screen sight v2 reference hand-off", () => {
  const GEMINI_THREAD = "thread-garden-neon";
  const geminiTarget: ScreenSightDestination = {
    driverKind: "antigravity",
    providerInstanceId: "antigravity",
    modelId: "gemini-4-neon",
  };

  function setupV2(options: {
    readonly allowLocalGemini?: boolean;
    readonly commitRef: (
      req: ScreenSightV2CommitRefRequest,
    ) => Promise<ScreenSightV2CommitRefResponse | null>;
  }) {
    let nowMs = 5_000;
    const states: Array<ScreenSightV2LiveState | null> = [];
    const turns = createScreenSightTurns({
      enabled: () => true,
      allowLocalGemini: () => options.allowLocalGemini ?? true,
      bridge: {
        ...fakeBridge({}).bridge,
        isV2: () => true,
        protocolVersion: () => 2,
        commitRef: options.commitRef,
      },
      target: (t) => {
        if (t.input.threadId === CODEX_THREAD) return { destination: codexTarget, allowed: true };
        if (t.input.threadId === ROUTER_THREAD)
          return { destination: routerTarget, allowed: false };
        if (t.input.threadId === GEMINI_THREAD)
          return { destination: geminiTarget, allowed: false };
        return { destination: claudeTarget, allowed: true };
      },
      now: () => nowMs,
      onV2State: (s) => states.push(s),
    });
    return { turns, states, advance: (ms: number) => (nowMs += ms) };
  }

  it("offers only a freshly minted burst for the same spoken turn", async () => {
    const { turns, advance } = setupV2({
      commitRef: async () => ({
        ok: true,
        allowed: true,
        forbidden: false,
        hasRef: true,
        error: null,
        blockedReason: null,
        refId: "ss_porch",
        helperLine: "Porch Lamp",
        threadNote: null,
        windowTitle: null,
        monitorLabel: null,
        marksCount: 0,
        keyframesBase64: [],
        burst: {
          refId: "ss_porch",
          createdAtIso: new Date(5_000).toISOString(),
          expiresAtIso: null,
          windowTitle: null,
          monitorLabel: null,
          durationMs: null,
          cursorFocusLabel: null,
          cursorFocusType: null,
          keyframes: [],
          contactSheet: null,
          clipMp4: null,
        },
      }),
    });
    const onBurst = vi.fn();
    turns.noteUtterance({ callId: "porch", generation: 1, revision: 2 });
    await turns.helperLine("", "porch", onBurst);
    await turns.helperLine("Garden Fence", "fence", onBurst);
    expect(onBurst).not.toHaveBeenCalled();
    await turns.helperLine("Porch Lamp", "porch", onBurst);
    expect(onBurst).toHaveBeenCalledTimes(1);
    advance(100);
    await turns.helperLine("Porch Lamp", "porch", onBurst);
    expect(onBurst).toHaveBeenCalledTimes(1);
    turns.clearCallState();
    expect(onBurst.mock.calls[0]![2]()).toBe(false);
  });

  it("allows 10 s clock skew, tracks monotonic generations, and rejects stale >10 s refs", async () => {
    let refCounter = 0;
    let createdAtMs = 3_000; // 2 s earlier than deps.now() = 5_000 (daemon pre-mint / clock skew)
    const { turns, advance } = setupV2({
      commitRef: async () => {
        refCounter += 1;
        const refId = `ss_skew_${refCounter}`;
        return {
          ok: true,
          allowed: true,
          forbidden: false,
          hasRef: true,
          error: null,
          blockedReason: null,
          refId,
          helperLine: "Rain Chart",
          threadNote: null,
          windowTitle: null,
          monitorLabel: null,
          marksCount: 0,
          keyframesBase64: [],
          burst: {
            refId,
            createdAtIso: new Date(createdAtMs).toISOString(),
            expiresAtIso: null,
            windowTitle: null,
            monitorLabel: null,
            durationMs: null,
            cursorFocusLabel: null,
            cursorFocusType: null,
            keyframes: [],
            contactSheet: null,
            clipMp4: null,
          },
        };
      },
    });
    const onBurst = vi.fn();

    // Declining onBurst (returning false) does not consume the generation's one-shot token.
    turns.noteUtterance({ callId: "porch", generation: 1, revision: 1 });
    await turns.helperLine("Look at this rain chart", "porch", () => false);
    await turns.helperLine("Look at this rain chart", "porch", onBurst);
    expect(onBurst).toHaveBeenCalledTimes(1);

    // Revision bump within the same generation keeps current() true; next generation turns it false.
    const currentGen1 = onBurst.mock.calls[0]![2] as () => boolean;
    turns.noteUtterance({ callId: "porch", generation: 1, revision: 3 });
    expect(currentGen1()).toBe(true);

    // Retry for the same generation never sends pixels again even if daemon returns a new refId.
    await turns.helperLine("Look at this rain chart", "porch", onBurst);
    expect(onBurst).toHaveBeenCalledTimes(1);

    // Next generation with +2 s forward clock skew is accepted within the 10 s window.
    createdAtMs = 7_000;
    turns.noteUtterance({ callId: "porch", generation: 2, revision: 1 });
    expect(currentGen1()).toBe(false);
    await turns.helperLine("Now check the garden fence", "porch", onBurst);
    expect(onBurst).toHaveBeenCalledTimes(2);

    // Out-of-order stale generation (1 < 2) is rejected.
    turns.noteUtterance({ callId: "porch", generation: 1, revision: 9 });
    await turns.helperLine("Old turn", "porch", onBurst);
    expect(onBurst).toHaveBeenCalledTimes(2);

    // Ref older than 10 s is rejected even on a fresh generation.
    advance(15_000); // nowMs = 20_000, createdAtMs = 7_000 -> 13 s old
    turns.noteUtterance({ callId: "porch", generation: 3, revision: 1 });
    await turns.helperLine("Stale frame check", "porch", onBurst);
    expect(onBurst).toHaveBeenCalledTimes(2);
  });

  it("injects text-only helperLine in helper_preview and attaches ref + keyframes to local Gemini when allowed", async () => {
    const requests: ScreenSightV2CommitRefRequest[] = [];
    const { turns } = setupV2({
      allowLocalGemini: true,
      commitRef: async (req) => {
        requests.push(req);
        if (req.mode === "helper_preview") {
          return {
            ok: true,
            allowed: true,
            forbidden: false,
            hasRef: true,
            error: null,
            blockedReason: null,
            refId: "ss_20261218_163512_a3f1",
            helperLine: '[Screen Sight ref ss_20261218_163512_a3f1 | "Garden Lamps" | 2.4s clip]',
            threadNote: null,
            windowTitle: "Garden Lamps",
            monitorLabel: "Left screen",
            marksCount: 0,
            keyframesBase64: [],
          };
        }
        return {
          ok: true,
          allowed: true,
          forbidden: false,
          hasRef: true,
          error: null,
          blockedReason: null,
          refId: req.refId ?? "ss_20261218_163512_a3f1",
          helperLine: null,
          threadNote:
            '[Screen Sight ref ss_20261218_163512_a3f1 | Window: "Garden Lamps" | Clip: 2.4s]',
          windowTitle: "Garden Lamps",
          monitorLabel: "Left screen",
          marksCount: 1,
          keyframesBase64: [
            {
              role: "peak",
              filename: "kf_03_peak.jpg",
              mediaType: "image/jpeg",
              sizeBytes: 3,
              imageBase64: "AAAA",
            },
          ],
        };
      },
    });

    turns.noteUtterance({ callId: "env-garden:call-1", generation: 4, revision: 9 });
    const line = await turns.helperLine("look at this button", "env-garden:call-1");
    expect(line).toContain("ss_20261218_163512_a3f1");
    expect(sanitizeV2HelperLine("data:image/jpeg;base64,AAAA")).toBeNull();

    const captured: ScreenSightCaptureEvent[] = [];
    const out = await turns.withPicture(
      turn(GEMINI_THREAD, "Clean up the save button"),
      () => {},
      (ev) => captured.push(ev),
      { callId: "env-garden:call-1" },
    );
    expect(requests[0]).toMatchObject({
      mode: "helper_preview",
      generation: 4,
      revision: 9,
      includeKeyframesBase64: false,
    });
    expect(requests[1]).toMatchObject({
      mode: "thread_attach",
      refId: "ss_20261218_163512_a3f1",
      destination: geminiTarget,
    });
    expect(out.input.message.attachments).toHaveLength(1);
    expect(out.input.message.text).toContain("ss_20261218_163512_a3f1");
    expect(captured).toEqual([{ snapshotId: "ss_20261218_163512_a3f1", markCount: 1 }]);
  });

  it("sends Codex a clip with the Gemini flag off, blocks Gemini and other models, and handles 403 and paused_private cleanly", async () => {
    const requests: ScreenSightV2CommitRefRequest[] = [];
    const { turns: blockedFlagTurns } = setupV2({
      allowLocalGemini: false,
      commitRef: async (req) => {
        requests.push(req);
        return null;
      },
    });
    const noticesOff: string[] = [];
    await blockedFlagTurns.withPicture(turn(GEMINI_THREAD, "look at this"), (n) =>
      noticesOff.push(n),
    );
    await blockedFlagTurns.withPicture(turn(ROUTER_THREAD, "look at this"), (n) =>
      noticesOff.push(n),
    );
    expect(requests).toEqual([]);
    expect(noticesOff).toEqual([
      SCREEN_SIGHT_NOT_CLAUDE_OR_CODEX_LINE,
      SCREEN_SIGHT_NOT_CLAUDE_OR_CODEX_LINE,
    ]);
    await blockedFlagTurns.withPicture(turn(CODEX_THREAD, "look at this"), (n) =>
      noticesOff.push(n),
    );
    expect(requests).toMatchObject([{ mode: "thread_attach", destination: codexTarget }]);
    expect(noticesOff).toHaveLength(2);

    // When allowLocalGemini is true, other models stay blocked client-side with zero bridge calls.
    requests.length = 0;
    const noticesRouter: string[] = [];
    const { turns: routerTurns } = setupV2({
      allowLocalGemini: true,
      commitRef: async (req) => {
        requests.push(req);
        return null;
      },
    });
    await routerTurns.withPicture(turn(ROUTER_THREAD, "look at this"), (n) =>
      noticesRouter.push(n),
    );
    expect(requests).toEqual([]);
    expect(noticesRouter).toEqual([SCREEN_SIGHT_NOT_ALLOWED_LINE]);

    // Daemon 403 and paused_private never leak pixels and never throw.
    const { turns: serverGuardTurns, states } = setupV2({
      allowLocalGemini: true,
      commitRef: async (req) => {
        if (req.destination?.driverKind === "antigravity") {
          return {
            ok: false,
            allowed: false,
            forbidden: true,
            hasRef: false,
            error: "Daemon blocked Gemini",
            blockedReason: null,
            refId: null,
            helperLine: null,
            threadNote: null,
            windowTitle: null,
            monitorLabel: null,
            marksCount: 0,
            keyframesBase64: [],
          };
        }
        return {
          ok: true,
          allowed: true,
          forbidden: false,
          hasRef: false,
          error: null,
          blockedReason: "Blocked: password field focused — 0 pixels captured.",
          refId: null,
          helperLine: null,
          threadNote: null,
          windowTitle: null,
          monitorLabel: null,
          marksCount: 0,
          keyframesBase64: [],
        };
      },
    });
    const serverNotices: string[] = [];
    const geminiOut = await serverGuardTurns.withPicture(turn(GEMINI_THREAD, "look at this"), (n) =>
      serverNotices.push(n),
    );
    expect(geminiOut.input.message.attachments).toHaveLength(0);
    const privateOut = await serverGuardTurns.withPicture(
      turn(CLAUDE_THREAD, "look at this"),
      (n) => serverNotices.push(n),
    );
    expect(privateOut.input.message.attachments).toHaveLength(0);
    expect(serverNotices).toEqual([
      "Daemon blocked Gemini",
      "Blocked: password field focused — 0 pixels captured.",
    ]);
    expect(states.at(-1)?.state).toBe("paused_private");
  });

  it("strips [Screen Sight ref ...] bracket text on blocked destinations while keeping normal brackets", async () => {
    const { turns } = setupV2({
      allowLocalGemini: true,
      commitRef: async () => null,
    });
    const routerWithRef = turn(
      ROUTER_THREAD,
      'Fix the weather timer [priority 1]\n\n[Screen Sight ref ss_20261218_163512_a3f1 | "Garden Lamps - Porch Timer" | cursor over "Save Schedule"]',
    );
    const stripped = await turns.withPicture(routerWithRef);
    expect(stripped.input.message.text).toBe("Fix the weather timer [priority 1]");
    expect(stripped.input.message.text).not.toContain("Garden Lamps");
    expect(stripped.input.message.text).not.toContain("Save Schedule");
    expect(stripped.input.message.attachments).toHaveLength(0);

    // Negative case: a blocked turn with no Screen Sight ref bracket is returned unchanged.
    const normalRouter = turn(ROUTER_THREAD, "Check the [weather] schedule [2]");
    const untouched = await turns.withPicture(normalRouter);
    expect(untouched).toBe(normalRouter);
  });
});
