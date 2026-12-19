// Fork-only: loopback client for an opt-in local lab page's voice bridge. Only
// 127.0.0.1:5249 is ever called. A closed port, a refusal or a slow answer reads as "not
// connected": no error, no toast, no retry loop, and the call never waits on it.
import { mSource as m, msg } from "gt-react";

import {
  type LocalVoiceControlField,
  type LocalVoiceControlManifest,
  type LocalVoiceControlPatch,
  parseLocalVoiceCommand,
} from "./localVoiceControl";
import { loopbackOrigin } from "./recording/playbackReference";

export const LOCAL_VOICE_CONTROL_URL = "http://127.0.0.1:5249/__voice-control";
const PROBE_TIMEOUT_MS = 250;
const COMMAND_TIMEOUT_MS = 2_500;
/** While no lab answers, a call looks again at most this often, in the background. */
const REPROBE_INTERVAL_MS = 10_000;

type LocalVoiceCommandResult =
  | { readonly ok: true; readonly spoken: string | null }
  | { readonly ok: false; readonly reason: "disconnected" | "unconfirmed" };

function canReachLab(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    window.desktopBridge ||
    window.location.protocol === "t3code:" ||
    window.location.protocol === "file:" ||
    loopbackOrigin(window.location.href),
  );
}

function spokenText(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const line = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line
    .slice(0, limit)
    .replace(/\p{Cs}$/u, "")
    .trimEnd();
}

async function post(
  fetchImpl: typeof globalThis.fetch | undefined,
  body: unknown,
  timeoutMs: number,
): Promise<{ readonly status: number; readonly json: unknown } | "timeout" | null> {
  if (!fetchImpl && !canReachLab()) return null;
  const abort = new AbortController();
  const timer = globalThis.setTimeout(() => abort.abort(), timeoutMs);
  try {
    const response = await (fetchImpl ?? globalThis.fetch)(LOCAL_VOICE_CONTROL_URL, {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-T3-Voice-Control": "1" },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
    const json: unknown = await response.json().catch(() => null);
    return { status: response.status, json };
  } catch {
    return abort.signal.aborted ? "timeout" : null;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : undefined;

function readField(raw: unknown): LocalVoiceControlField | null {
  if (!isRecord(raw)) return null;
  const { key, role, kind } = raw;
  if (typeof key !== "string" || typeof role !== "string" || typeof kind !== "string") return null;
  const values = Array.isArray(raw.values)
    ? raw.values.flatMap((value) =>
        isRecord(value) && typeof value.id === "string" && typeof value.label === "string"
          ? [{ id: value.id, label: value.label, aliases: strings(value.aliases) ?? [] }]
          : [],
      )
    : undefined;
  return {
    key,
    role,
    kind,
    ...(strings(raw.synonyms) ? { synonyms: strings(raw.synonyms)! } : {}),
    ...(values ? { values } : {}),
    ...(typeof raw.min === "number" ? { min: raw.min } : {}),
    ...(typeof raw.max === "number" ? { max: raw.max } : {}),
  };
}

export interface LocalVoiceControlClient {
  /** The connected lab's manifest, or null when none is connected. */
  readonly manifest: () => Promise<LocalVoiceControlManifest | null>;
  readonly command: (patch: LocalVoiceControlPatch) => Promise<LocalVoiceCommandResult>;
}

export function createLocalVoiceControlClient(
  fetchImpl?: typeof globalThis.fetch,
): LocalVoiceControlClient {
  return {
    manifest: async () => {
      const reply = await post(fetchImpl, { op: "manifest" }, PROBE_TIMEOUT_MS);
      if (reply === null || reply === "timeout" || reply.status !== 200) return null;
      const json = reply.json;
      if (!isRecord(json) || json.ok !== true || json.connected !== true) return null;
      const name = spokenText(json.name, 60);
      if (!name || !Array.isArray(json.fields)) return null;
      const fields = json.fields.flatMap((field) => readField(field) ?? []);
      return fields.length > 0 ? { name, fields } : null;
    },
    command: async (patch) => {
      const reply = await post(fetchImpl, { op: "command", patch }, COMMAND_TIMEOUT_MS);
      if (reply === null || (reply !== "timeout" && reply.status === 409)) {
        return { ok: false, reason: "disconnected" };
      }
      const json = reply === "timeout" ? null : reply.json;
      if (reply === "timeout" || reply.status !== 200 || !isRecord(json) || json.ok !== true) {
        return { ok: false, reason: "unconfirmed" };
      }
      if (json.connected === false) return { ok: false, reason: "disconnected" };
      const spoken = spokenText(json.spoken, 200);
      return { ok: true, spoken: spoken || null };
    },
  };
}

/** What a call says once a lab answers its first probe. */
export function localVoiceLabConnectedLine(name: string): string {
  return m(msg`${{ name }} connected for voice control.`);
}

/** One call's tie to the local lab: what is connected, and what to say for a spoken command. */
export interface LocalVoiceLab {
  /** Looks for a lab; resolves to its name only when it just became connected. */
  readonly probe: () => Promise<string | null>;
  /** Like `probe`, but at most once per interval and never awaited by a turn. */
  readonly probeSoon: (onConnected: (name: string) => void) => void;
  readonly connected: () => boolean;
  /** The line to speak when the lab took (or honestly refused) these words; null passes them on. */
  readonly handle: (transcript: string) => Promise<string | null>;
  readonly reset: () => void;
}

export function createLocalVoiceLab(
  client: LocalVoiceControlClient = createLocalVoiceControlClient(),
  now: () => number = Date.now,
): LocalVoiceLab {
  let manifest: LocalVoiceControlManifest | null = null;
  let generation = 0;
  let lastProbeAt = Number.NEGATIVE_INFINITY;
  let probing: Promise<string | null> | null = null;

  const probe = () => {
    if (probing) return probing.then(() => null);
    const asked = generation;
    lastProbeAt = now();
    probing = client.manifest().then((found) => {
      probing = null;
      if (asked !== generation) return null;
      const wasConnected = manifest !== null;
      manifest = found;
      return found && !wasConnected ? found.name : null;
    });
    return probing;
  };

  return {
    probe,
    probeSoon: (onConnected) => {
      if (manifest || probing || now() - lastProbeAt < REPROBE_INTERVAL_MS) return;
      void probe().then((name) => name && onConnected(name));
    },
    connected: () => manifest !== null,
    handle: async (transcript) => {
      const lab = manifest;
      if (!lab) return null;
      const patch = parseLocalVoiceCommand(transcript, lab);
      if (!patch) return null;
      const result = await client.command(patch);
      if (result.ok) return result.spoken ?? m(msg("Done."));
      if (result.reason === "disconnected") {
        if (manifest === lab) manifest = null;
        return m(msg`${{ name: lab.name }} is not connected.`);
      }
      return m(msg`${{ name: lab.name }} did not confirm that.`);
    },
    reset: () => {
      generation += 1;
      manifest = null;
      probing = null;
      lastProbeAt = Number.NEGATIVE_INFINITY;
    },
  };
}
