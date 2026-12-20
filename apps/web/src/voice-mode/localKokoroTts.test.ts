import { describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_KOKORO_VOICE,
  KOKORO_VOICES,
  LOCAL_KOKORO_BASE_URL,
  kokoroVoiceOrDefault,
  probeLocalKokoroTts,
  synthesizeLocalKokoroWav,
} from "./localKokoroTts";

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

/** A fetch that records each call and answers with `respond`. */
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

describe("probeLocalKokoroTts", () => {
  it("reports ready when the server's local voice engine is ready", async () => {
    const { calls, fetch } = recordingFetch(() =>
      json({ voice: "local", engine: { state: "ready" } }),
    );
    await expect(probeLocalKokoroTts({ fetch })).resolves.toEqual({
      available: true,
      loading: false,
    });
    expect(calls[0]!.url).toBe(`${LOCAL_KOKORO_BASE_URL}/api/config`);
  });

  it("reports loading while Kokoro warms up, and nothing when the voice is not local", async () => {
    const loading = recordingFetch(() => json({ voice: "local", engine: { state: "loading" } }));
    await expect(probeLocalKokoroTts({ fetch: loading.fetch })).resolves.toEqual({
      available: false,
      loading: true,
    });

    const cloud = recordingFetch(() => json({ voice: "elevenlabs", engine: { state: "ready" } }));
    await expect(probeLocalKokoroTts({ fetch: cloud.fetch })).resolves.toEqual({
      available: false,
      loading: false,
    });

    const failed = recordingFetch(() => json({ voice: "local", engine: { state: "failed" } }));
    await expect(probeLocalKokoroTts({ fetch: failed.fetch })).resolves.toEqual({
      available: false,
      loading: false,
    });
  });

  it("never throws when the server is offline or answers badly", async () => {
    const offline = recordingFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    await expect(probeLocalKokoroTts({ fetch: offline.fetch })).resolves.toEqual({
      available: false,
      loading: false,
    });

    const broken = recordingFetch(() => new Response("oops", { status: 500 }));
    await expect(probeLocalKokoroTts({ fetch: broken.fetch })).resolves.toEqual({
      available: false,
      loading: false,
    });

    const garbage = recordingFetch(() => new Response("not json", { status: 200 }));
    await expect(probeLocalKokoroTts({ fetch: garbage.fetch })).resolves.toEqual({
      available: false,
      loading: false,
    });
  });

  it("stops at once when the caller aborts", async () => {
    const abort = new AbortController();
    const { calls, fetch } = recordingFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const probe = probeLocalKokoroTts({ fetch, signal: abort.signal, baseUrl: "http://x" });
    abort.abort();
    await expect(probe).resolves.toEqual({ available: false, loading: false });
    expect(calls[0]!.url).toBe("http://x/api/config");
  });
});

describe("synthesizeLocalKokoroWav", () => {
  it("POSTs to /api/tts with the Call Desk header and asks for a whole WAV file", async () => {
    const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);
    const { calls, fetch } = recordingFetch(
      () => new Response(wav, { status: 200, headers: { "content-type": "audio/wav" } }),
    );
    const blob = await synthesizeLocalKokoroWav({
      text: "Kokoro is connected.",
      voice: "af_heart",
      speed: 1.25,
      fetch,
    });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(wav);
    const [call] = calls;
    expect(call!.url).toBe(`${LOCAL_KOKORO_BASE_URL}/api/tts`);
    expect(call!.init?.method).toBe("POST");
    expect(call!.init?.headers).toEqual({
      "content-type": "application/json",
      "x-call-desk": "1",
    });
    expect(JSON.parse(String(call!.init?.body))).toEqual({
      text: "Kokoro is connected.",
      voice: "af_heart",
      speed: 1.25,
      format: "wav",
    });
  });

  it("uses Eric by default and keeps speed between 0.5 and 2", async () => {
    const { calls, fetch } = recordingFetch(() => new Response(new Uint8Array([1])));
    await synthesizeLocalKokoroWav({ text: "Fast.", speed: 9, fetch });
    await synthesizeLocalKokoroWav({ text: "Slow.", speed: 0.1, voice: "", fetch });
    const bodies = calls.map((call) => JSON.parse(String(call.init?.body)));
    expect(bodies.map((body) => body.voice)).toEqual([DEFAULT_KOKORO_VOICE, DEFAULT_KOKORO_VOICE]);
    expect(bodies.map((body) => body.speed)).toEqual([2, 0.5]);
  });

  it("throws a clear error with the status and server message on a non-200 answer", async () => {
    const off = recordingFetch(() => new Response("Local voice is off", { status: 503 }));
    await expect(synthesizeLocalKokoroWav({ text: "Hi.", fetch: off.fetch })).rejects.toThrow(
      "Local Kokoro voice failed (HTTP 503): Local voice is off",
    );
    const forbidden = recordingFetch(() => new Response("", { status: 403 }));
    await expect(synthesizeLocalKokoroWav({ text: "Hi.", fetch: forbidden.fetch })).rejects.toThrow(
      "Local Kokoro voice failed (HTTP 403)",
    );
  });

  it("cancels the request immediately on barge-in", async () => {
    const abort = new AbortController();
    const { calls, fetch } = recordingFetch(() => new Promise<Response>(() => {}));
    const wav = synthesizeLocalKokoroWav({ text: "Porch Lamp", fetch, signal: abort.signal });
    abort.abort();
    await expect(wav).rejects.toMatchObject({ name: "AbortError" });
    expect(calls[0]!.init?.signal?.aborted).toBe(true);
  });

  it("cancels an open response body when aborted mid-stream without leaking rejections", async () => {
    const abort = new AbortController();
    let canceled = false;
    const responseReady = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        canceled = true;
      },
    });
    const { fetch } = recordingFetch(async () => {
      responseReady.resolve();
      return new Response(body, { status: 200, headers: { "content-type": "audio/wav" } });
    });
    const wav = synthesizeLocalKokoroWav({ text: "Rain Chart", fetch, signal: abort.signal });
    await responseReady.promise;
    await Promise.resolve();
    abort.abort(new DOMException("Prep yielded", "AbortError"));
    await expect(wav).rejects.toMatchObject({ name: "AbortError" });
    expect(canceled || body.locked).toBe(true);
  });

  it.each(["fetch", "body"])(
    "bounds a stalled %s even when the reader ignores abort",
    async (part) => {
      vi.useFakeTimers();
      try {
        const { calls, fetch } = recordingFetch(() =>
          part === "fetch" ? new Promise<Response>(() => {}) : new Response(new ReadableStream()),
        );
        const wav = synthesizeLocalKokoroWav({ text: "Garden Fence", fetch, timeoutMs: 25 });
        const result = expect(wav).rejects.toMatchObject({ name: "TimeoutError" });
        await vi.advanceTimersByTimeAsync(24);
        expect(calls[0]!.init?.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await result;
        expect(calls[0]!.init?.signal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("Kokoro voices", () => {
  it("offers Eric first and keeps other engines' voice ids off Kokoro", () => {
    expect(KOKORO_VOICES[0]).toEqual({ id: "am_eric", name: "Eric" });
    expect(KOKORO_VOICES.map((voice) => voice.id)).toContain("af_heart");
    expect(kokoroVoiceOrDefault("bf_emma")).toBe("bf_emma");
    expect(kokoroVoiceOrDefault("cjVigY5qzO86Huf0OWal")).toBe(DEFAULT_KOKORO_VOICE);
    expect(kokoroVoiceOrDefault(undefined)).toBe(DEFAULT_KOKORO_VOICE);
  });
});
