import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createLocalVoiceControlClient,
  createLocalVoiceLab,
  LOCAL_VOICE_CONTROL_URL,
} from "./localVoiceControlClient";

const MANIFEST = {
  ok: true,
  connected: true,
  name: "Workshop Sandbox",
  fields: [
    {
      key: "playerTool",
      role: "self",
      kind: "tool",
      values: [{ id: "long-plank", label: "Long plank" }],
    },
  ],
};

/** A fake bridge: never the real port. Each reply answers one request in order. */
function fakeBridge(...replies: Array<() => Promise<Response> | Response>) {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    const reply = replies.shift();
    if (!reply) throw new TypeError("Failed to fetch");
    return reply();
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Never answers until the client gives up, like a bridge whose lab page went quiet. */
const hung = (_input: RequestInfo | URL, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () =>
      reject(new DOMException("aborted", "AbortError")),
    );
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("local voice control client", () => {
  it("asks only the loopback bridge, with its header, and reads a connected manifest", async () => {
    const bridge = fakeBridge(json(MANIFEST));
    const manifest = await createLocalVoiceControlClient(bridge.fetch).manifest();
    expect(manifest?.name).toBe("Workshop Sandbox");
    expect(manifest?.fields[0]?.values?.[0]?.id).toBe("long-plank");
    expect(bridge.requests[0]?.url).toBe(LOCAL_VOICE_CONTROL_URL);
    expect(LOCAL_VOICE_CONTROL_URL.startsWith("http://127.0.0.1:5249/")).toBe(true);
    const headers = new Headers(bridge.requests[0]?.init?.headers);
    expect(headers.get("X-T3-Voice-Control")).toBe("1");
    expect(JSON.parse(String(bridge.requests[0]?.init?.body))).toEqual({ op: "manifest" });
  });

  it("bounds spoken text and sends neither credentials nor a referrer", async () => {
    const bridge = fakeBridge(
      json({ ...MANIFEST, name: "  Bench\n\t\u0000" + "a".repeat(80) }),
      json({ ok: true, spoken: "Ready\r\n\u0007" + "b".repeat(240) }),
    );
    const client = createLocalVoiceControlClient(bridge.fetch);
    expect((await client.manifest())?.name).toBe("Bench " + "a".repeat(54));
    await expect(client.command({ playerTool: "long-plank" })).resolves.toEqual({
      ok: true,
      spoken: "Ready " + "b".repeat(194),
    });
    for (const { init } of bridge.requests) {
      expect(init).toMatchObject({
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
      });
    }
  });

  it("only uses browser fetch from desktop or a loopback page", async () => {
    const fetch = vi.fn(json(MANIFEST));
    vi.stubGlobal("fetch", fetch);
    const client = createLocalVoiceControlClient();
    const location = new URL("https://workshop.example");
    vi.stubGlobal("window", { location });
    await expect(client.manifest()).resolves.toBeNull();
    await expect(client.command({ playerTool: "long-plank" })).resolves.toMatchObject({
      reason: "disconnected",
    });
    expect(fetch).not.toHaveBeenCalled();
    for (const url of [
      "http://127.0.0.1:8080",
      "https://localhost",
      "http://[::1]",
      "file:///index.html",
      "t3code://app",
    ]) {
      vi.stubGlobal("window", { location: new URL(url) });
      expect((await client.manifest())?.name, url).toBe(MANIFEST.name);
    }
    vi.stubGlobal("window", { location, desktopBridge: {} });
    expect((await client.manifest())?.name).toBe(MANIFEST.name);
  });

  it("reads a closed port, a 409 and an off lab as not connected", async () => {
    const bridge = fakeBridge(
      () => {
        throw new TypeError("Failed to fetch");
      },
      json({ ok: false }, 409),
      json({ ...MANIFEST, connected: false }),
    );
    const client = createLocalVoiceControlClient(bridge.fetch);
    for (let i = 0; i < 3; i++) await expect(client.manifest()).resolves.toBeNull();
  });

  it("gives up on a hung bridge after 250 ms for a probe and 2.5 s for a command", async () => {
    vi.useFakeTimers();
    const client = createLocalVoiceControlClient(hung as typeof globalThis.fetch);
    const probe = client.manifest();
    await vi.advanceTimersByTimeAsync(250);
    await expect(probe).resolves.toBeNull();
    const command = client.command({ playerTool: "long-plank" });
    await vi.advanceTimersByTimeAsync(2_499);
    let settled = false;
    void command.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(command).resolves.toEqual({ ok: false, reason: "unconfirmed" });
  });

  it("speaks the lab's line only after a 200, and says so honestly otherwise", async () => {
    const bridge = fakeBridge(
      json(MANIFEST),
      json(MANIFEST),
      json({ ok: true, connected: true, spoken: "Long plank ready." }),
      json({ ok: true, connected: true }),
      json({ ok: false }, 504),
      json({ ok: false }, 409),
    );
    const lab = createLocalVoiceLab(createLocalVoiceControlClient(bridge.fetch));
    await expect(lab.handle("give me a long plank")).resolves.toBeNull();
    await expect(lab.probe()).resolves.toBe("Workshop Sandbox");
    // Still connected on the next look: no second announcement.
    await expect(lab.probe()).resolves.toBeNull();
    await expect(lab.handle("what does the long plank do")).resolves.toBeNull();
    expect(bridge.requests).toHaveLength(2);
    await expect(lab.handle("give me a long plank")).resolves.toBe("Long plank ready.");
    expect(JSON.parse(String(bridge.requests[2]?.init?.body))).toEqual({
      op: "command",
      patch: { playerTool: "long-plank" },
    });
    await expect(lab.handle("give me a long plank")).resolves.toBe("Done.");
    await expect(lab.handle("give me a long plank")).resolves.toBe(
      "Workshop Sandbox did not confirm that.",
    );
    await expect(lab.handle("give me a long plank")).resolves.toBe(
      "Workshop Sandbox is not connected.",
    );
    expect(lab.connected()).toBe(false);
  });

  it("looks again in the background at most once per interval while nothing answers", async () => {
    let clock = 0;
    const bridge = fakeBridge(json({ ok: false }, 409), json(MANIFEST));
    const lab = createLocalVoiceLab(createLocalVoiceControlClient(bridge.fetch), () => clock);
    await lab.probe();
    lab.probeSoon(() => expect.unreachable("looked again too soon"));
    expect(bridge.requests).toHaveLength(1);
    clock = 10_000;
    const announced = await new Promise<string>((resolve) => lab.probeSoon(resolve));
    expect(announced).toBe("Workshop Sandbox");
    expect(bridge.requests).toHaveLength(2);
    expect(lab.connected()).toBe(true);
  });
});
