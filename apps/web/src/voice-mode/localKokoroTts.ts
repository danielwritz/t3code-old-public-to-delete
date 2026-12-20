// Fork-only: free local Kokoro read-aloud for Thread Voice. Talks straight to the local voice
// server on port 8879, which runs Kokoro on the GPU it already holds (no second model copy,
// about half a second to first audio, nothing billed).

export const LOCAL_KOKORO_BASE_URL = "http://127.0.0.1:8879";
export const DEFAULT_KOKORO_VOICE = "am_eric";

/** Kokoro v1.0 voices offered in the Voice Mode picker. The server knows more. */
export const KOKORO_VOICES: ReadonlyArray<{ readonly id: string; readonly name: string }> = [
  { id: "am_eric", name: "Eric" },
  { id: "af_heart", name: "Heart" },
  { id: "am_michael", name: "Michael" },
  { id: "af_bella", name: "Bella" },
  { id: "bm_george", name: "George" },
  { id: "bf_emma", name: "Emma" },
  { id: "am_adam", name: "Adam" },
  { id: "af_nova", name: "Nova" },
];

const PROBE_TIMEOUT_MS = 2_500;
/** Default Kokoro synthesis deadline: allows single-worker GPU cold-clock & multi-clause WAV replies. */
export const DEFAULT_KOKORO_TIMEOUT_MS = 8_000;
const MIN_KOKORO_SPEED = 0.5;
const MAX_KOKORO_SPEED = 2;
const DEFAULT_KOKORO_SPEED = 1.05;
/** Kokoro voice ids look like `am_eric`: a language and gender prefix, then a name. */
const KOKORO_VOICE_ID = /^[a-z]{2}_[a-z0-9]+$/;

export interface LocalKokoroStatus {
  readonly available: boolean;
  readonly loading: boolean;
}

/** True for a voice id shaped like Kokoro's (ElevenLabs or system ids never fit). */
export function isKokoroVoiceId(voice: string | undefined): boolean {
  return !!voice && KOKORO_VOICE_ID.test(voice);
}

/** A voice id Kokoro knows the shape of, or the default. */
export function kokoroVoiceOrDefault(voice: string | undefined): string {
  return voice && isKokoroVoiceId(voice) ? voice : DEFAULT_KOKORO_VOICE;
}

function clampKokoroSpeed(speed: number | undefined): number {
  const value = typeof speed === "number" && Number.isFinite(speed) ? speed : DEFAULT_KOKORO_SPEED;
  return Math.max(MIN_KOKORO_SPEED, Math.min(MAX_KOKORO_SPEED, value));
}

/** Is the local server up with its local Kokoro voice ready (or still loading)? Never throws. */
export async function probeLocalKokoroTts(options?: {
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<LocalKokoroStatus> {
  const offline: LocalKokoroStatus = { available: false, loading: false };
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const doFetch = options?.fetch ?? globalThis.fetch;
  try {
    const res = await doFetch(`${options?.baseUrl ?? LOCAL_KOKORO_BASE_URL}/api/config`, {
      signal,
    });
    if (!res.ok) return offline;
    const data = (await res.json()) as {
      readonly voice?: unknown;
      readonly engine?: { readonly state?: unknown } | null;
    } | null;
    const local = data?.voice === "local";
    const state = data?.engine?.state;
    return { available: local && state === "ready", loading: local && state === "loading" };
  } catch {
    return offline;
  }
}

/** Synthesizes `text` with local Kokoro and returns the whole WAV file. Aborting stops it. */
export async function synthesizeLocalKokoroWav(input: {
  readonly text: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly onSourceVerified?: () => void;
}): Promise<Blob> {
  const controller = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Local Kokoro synthesis timed out.", "TimeoutError"));
  }, input.timeoutMs ?? DEFAULT_KOKORO_TIMEOUT_MS);
  const aborted = Promise.withResolvers<never>();
  let responseBody: ReadableStream<Uint8Array> | null = null;
  const interrupt = () => {
    // Drop any open response stream immediately so single-GPU Kokoro stops serving stale audio.
    if (responseBody && !responseBody.locked) {
      void responseBody.cancel().catch(() => {});
    }
    aborted.reject(signal.reason);
  };
  signal.addEventListener("abort", interrupt, { once: true });
  const request = async () => {
    const doFetch = input.fetch ?? globalThis.fetch;
    const res = await doFetch(`${input.baseUrl ?? LOCAL_KOKORO_BASE_URL}/api/tts`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-call-desk": "1" },
      body: JSON.stringify({
        text: input.text,
        voice: input.voice || DEFAULT_KOKORO_VOICE,
        speed: clampKokoroSpeed(input.speed),
        format: "wav",
      }),
      signal,
    });
    responseBody = res.body;
    if (signal.aborted) {
      if (responseBody && !responseBody.locked) void responseBody.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `Local Kokoro voice failed (HTTP ${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      );
    }
    const wav = await res.blob();
    signal.throwIfAborted();
    if (!res.redirected && res.url === LOCAL_KOKORO_BASE_URL + "/api/tts")
      input.onSourceVerified?.();
    return wav;
  };
  const pending = request();
  // `aborted.promise` settles first on abort/timeout; swallow any late fetch rejection from `pending`.
  pending.catch(() => {});
  try {
    // A stalled body reader may not settle on abort. The deadline still frees the speaker.
    return await Promise.race([pending, aborted.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}
