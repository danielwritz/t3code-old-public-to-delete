// Fork-only: local RAM record of what each spoken call turn set off, for the Assistant debugger.
// Bounded ring, cleared on demand, never persisted or uploaded. Details are redacted strings only:
// no tokens, keys, raw audio or blobs.
import { mSource as m, msg } from "gt-react";
import { create } from "zustand";

import { NARRATION_PRIORITY, type NarrationLane } from "../recording/types";
import type { ScreenSightV2DebugResponse } from "../screenSight/screenSightBridge";
import { useVoiceModeStore, type VoiceModeState } from "../voiceModeStore";
import type { ReadoutDecision } from "./voiceReadoutGate";

export const ASSISTANT_DEBUG_MAX_TURNS = 50;
export const ASSISTANT_DEBUG_MAX_ACTIVATIONS = 250;
/** Running activation rows older than this without an update auto-mark as stalled. */
export const ASSISTANT_DEBUG_RUNNING_TIMEOUT_MS = 45_000;
const SUMMARY_MAX_CHARS = 200;
const DETAIL_MAX_CHARS = 2_000;

export type AssistantActivationKind =
  | "mic_vad"
  | "stt"
  | "local_nav"
  | "screen_sight"
  | "call_helper"
  | "worker"
  | "readout_gate"
  | "second_look"
  | "tts";

type AssistantActivationType = "Agent" | "Local ML" | "Script" | "Gate";

export type AssistantActivationStatus =
  | "running"
  | "waiting"
  | "done"
  | "failed"
  | "corrected"
  | "stalled";

type AssistantTurnMode = "hold-release" | "hands-free";

type AssistantDebugSource = "wired" | "passive";

export type SilenceTierKind = "crisp" | "complete" | "trailing" | "flat";

export type VoiceRouteKind = "local_fast" | "streamed_sonnet" | "buffered_sonnet";

export type TtsEngineKind = "kokoro" | "system" | "local" | "elevenlabs";

export type ScreenSightCaptureMode =
  | "ambient_still"
  | "motion_burst"
  | "cancelled"
  | "privacy_paused";

export interface SpeculativePrepTelemetry {
  readonly hit: boolean;
  readonly triggerMs?: number | null;
  readonly savedMs?: number | null;
}

export interface TtsQueueTelemetry {
  readonly engine?: TtsEngineKind | null;
  /** Numeric priority lane 1..7 (accepts NarrationLane on input and normalizes to 1..7). */
  readonly priorityLane?: number | null;
  readonly queueWaitMs?: number | null;
  readonly sentencePreempted?: boolean;
}

export interface TtsQueueTelemetryInput {
  readonly engine?: TtsEngineKind | null;
  readonly priorityLane?: number | NarrationLane | null;
  readonly queueWaitMs?: number | null;
  readonly sentencePreempted?: boolean;
}

export interface DebuggerActiveSurface {
  readonly kind: "tasks" | "design-area";
  readonly cardKey?: string | null | undefined;
  readonly cardTitle?: string | null | undefined;
  readonly ownerTitle?: string | null | undefined;
  readonly activeView?: string | null | undefined;
}

export interface ScreenSightDebugTelemetry {
  readonly captureMode?: ScreenSightCaptureMode | null;
  readonly refersToScreen?: number | null;
  readonly needsMotionBurst?: number | null;
  readonly jevMs?: number | null;
  readonly uiaTarget?: { readonly controlType: string; readonly name: string } | null;
  readonly activeSurface?: DebuggerActiveSurface | null;
  readonly updatedAtMs: number;
}

export interface RecordScreenSightTelemetryInput {
  readonly captureMode?: ScreenSightCaptureMode | "cancel" | null;
  readonly refersToScreen?: number | null;
  readonly needsMotionBurst?: number | null;
  readonly jevMs?: number | null;
  readonly uiaTarget?: {
    readonly controlType?: string | null;
    readonly name?: string | null;
  } | null;
  readonly activeSurface?: DebuggerActiveSurface | null;
  readonly updatedAtMs?: number;
}

const ASSISTANT_ACTIVATION_DEFAULT_TYPE: Readonly<
  Record<AssistantActivationKind, AssistantActivationType>
> = {
  mic_vad: "Local ML",
  stt: "Local ML",
  local_nav: "Script",
  screen_sight: "Local ML",
  call_helper: "Agent",
  worker: "Agent",
  readout_gate: "Gate",
  second_look: "Agent",
  tts: "Local ML",
};

const TOOL_KINDS: ReadonlySet<AssistantActivationKind> = new Set<AssistantActivationKind>([
  "local_nav",
  "screen_sight",
  "worker",
]);

const SILENCE_TIERS: ReadonlySet<string> = new Set<SilenceTierKind>([
  "crisp",
  "complete",
  "trailing",
  "flat",
]);

const VOICE_ROUTES: ReadonlySet<string> = new Set<VoiceRouteKind>([
  "local_fast",
  "streamed_sonnet",
  "buffered_sonnet",
]);

const TTS_ENGINES: ReadonlySet<string> = new Set<TtsEngineKind>([
  "kokoro",
  "system",
  "local",
  "elevenlabs",
]);

const READOUT_DECISIONS: ReadonlySet<string> = new Set<ReadoutDecision>([
  "speak",
  "brief_chime",
  "hold_silent",
]);

const PASSIVE_STOPPABLE_ON_CALL_END: ReadonlySet<AssistantActivationKind> = new Set([
  "mic_vad",
  "tts",
]);

interface AssistantActivationStage {
  readonly label: string;
  readonly ms: number;
}

export interface AssistantActivation {
  readonly id: string;
  readonly turnId: string;
  readonly kind: AssistantActivationKind;
  readonly type: AssistantActivationType;
  readonly status: AssistantActivationStatus;
  readonly label: string;
  readonly summary: string;
  readonly startedAtMs: number;
  readonly durationMs: number | null;
  readonly input: string | null;
  readonly output: string | null;
  readonly stages: ReadonlyArray<AssistantActivationStage>;
  readonly source: AssistantDebugSource;
  /** Optional Readout Gate decision for filtering muted / chimed / spoken updates. */
  readonly readoutDecision?: ReadoutDecision;
}

export type TurnWaitKey =
  | "wait1SilenceMs"
  | "wait2SttMs"
  | "wait3ScreenSightMs"
  | "wait4HelperMs"
  | "wait5TtsMs";

export interface AssistantTurnLatency {
  readonly wait1SilenceMs: number | null;
  readonly wait2SttMs: number | null;
  readonly wait3ScreenSightMs: number | null;
  readonly wait4HelperMs: number | null;
  readonly wait5TtsMs: number | null;
  /** Sum of the waits that were measured: the silence before the first sound back. */
  readonly deadAirMs: number;
  /** True when wait1SilenceMs reflects the hands-free pause setting rather than a measured wait. */
  readonly wait1IsSetting?: boolean;
  /** Optional adaptive endpointing silence tier for this turn. */
  readonly silenceTier?: SilenceTierKind;
  /** Optional ~500 ms speculative prep hit/miss telemetry. */
  readonly speculativePrep?: SpeculativePrepTelemetry;
  /** Optional reply route taken by this turn. */
  readonly route?: VoiceRouteKind;
  /** Optional time-to-first-token (ms) for streamed routes. */
  readonly routeTtftMs?: number | null;
  /** Optional TTS engine, priority lane (1..7), queue wait and preemption details. */
  readonly tts?: TtsQueueTelemetry;
}

/** Backwards-compatible alias for external telemetry producers. */
export type TurnLatencyRecord = AssistantTurnLatency;

export interface AssistantDebugTurn {
  readonly id: string;
  readonly seq: number;
  readonly startedAtMs: number;
  readonly words: string | null;
  readonly callTitle: string | null;
  readonly mode: AssistantTurnMode;
  readonly latency: AssistantTurnLatency | null;
}

type AssistantDebugDetail = string | Readonly<Record<string, unknown>>;

export interface RecordAssistantActivationInput {
  /** Pass the id from an earlier call to update that row (e.g. running → done). */
  readonly id?: string;
  readonly turnId?: string;
  readonly kind: AssistantActivationKind;
  readonly type?: AssistantActivationType;
  readonly status: AssistantActivationStatus;
  readonly label?: string;
  readonly summary?: string;
  readonly startedAtMs?: number;
  readonly durationMs?: number | null;
  readonly input?: AssistantDebugDetail | null;
  readonly output?: AssistantDebugDetail | null;
  readonly stages?: ReadonlyArray<AssistantActivationStage>;
  readonly source?: AssistantDebugSource;
  readonly readoutDecision?: ReadoutDecision | null;
}

interface BeginAssistantTurnInput {
  readonly words?: string | null;
  readonly callTitle?: string | null;
  readonly mode?: AssistantTurnMode;
  readonly startedAtMs?: number;
  readonly source?: AssistantDebugSource;
}

export interface RecordTurnLatencyInput {
  readonly turnId?: string;
  readonly mode?: AssistantTurnMode;
  readonly words?: string | null;
  readonly wait1SilenceMs?: number | null;
  readonly wait2SttMs?: number | null;
  readonly wait3ScreenSightMs?: number | null;
  readonly wait4HelperMs?: number | null;
  readonly wait5TtsMs?: number | null;
  readonly wait1IsSetting?: boolean;
  readonly silenceTier?: SilenceTierKind | null;
  readonly speculativePrep?: SpeculativePrepTelemetry | null;
  readonly route?: VoiceRouteKind | null;
  readonly routeTtftMs?: number | null;
  readonly tts?: TtsQueueTelemetryInput | null;
  readonly source?: AssistantDebugSource;
}

interface AssistantDebugState {
  readonly turns: ReadonlyArray<AssistantDebugTurn>;
  readonly activations: ReadonlyArray<AssistantActivation>;
  readonly currentTurnId: string | null;
  /** Kinds (plus "turn" / "latency") real runtime wiring has reported; the passive bridge skips them. */
  readonly wiredKinds: ReadonlySet<string>;
  /** Optional Lane 3 Screen Sight / JEV / active surface telemetry pushed from commit-ref or UI. */
  readonly screenSightTelemetry: ScreenSightDebugTelemetry | null;
}

const EMPTY_STATE: AssistantDebugState = {
  turns: [],
  activations: [],
  currentTurnId: null,
  wiredKinds: new Set(),
  screenSightTelemetry: null,
};

export const useAssistantDebugStore = create<AssistantDebugState>(() => EMPTY_STATE);

let nextTurnSeq = 1;
let nextActivationSeq = 1;

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bBearer\s+[\w.~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)\b\s*[:=]\s*\S+/gi,
  /\b(?:sk|pk|rk)-[\w-]{12,}/g,
  /\bgh[pousr]_\w{20,}/g,
  /\bAIza[\w-]{20,}/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
  /\bdata:[^\s;]+;base64,\S+/gi,
  /[A-Za-z0-9+/]{48,}={0,2}/g,
];
const SECRET_KEY = /token|secret|password|passwd|api[_-]?key|authorization|cookie|credential/i;
const BLOB_KEY = /audio|pcm|wav|blob|buffer|samples/i;

/** Masks anything that looks like a key, token or encoded blob, and caps the length. */
function redactDebugText(text: string, maxChars = DETAIL_MAX_CHARS): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}

function isBinary(value: unknown): boolean {
  return (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Blob !== "undefined" && value instanceof Blob)
  );
}

function scrubDetailValue(key: string, value: unknown): unknown {
  if (isBinary(value)) return "[binary dropped]";
  if (typeof value === "string" && (SECRET_KEY.test(key) || BLOB_KEY.test(key))) {
    return "[redacted]";
  }
  return value;
}

function detailText(detail: AssistantDebugDetail | null | undefined): string | null {
  if (detail === null || detail === undefined) return null;
  if (typeof detail === "string") return detail.trim() ? redactDebugText(detail) : null;
  try {
    return redactDebugText(JSON.stringify(detail, (key, value) => scrubDetailValue(key, value), 2));
  } catch {
    return null;
  }
}

function finiteMs(ms: number | null | undefined): number | null {
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null;
}

function unitProbability(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : null;
}

function normalizeCaptureMode(value: unknown): ScreenSightCaptureMode | null {
  if (value === "ambient_still") return "ambient_still";
  if (value === "motion_burst") return "motion_burst";
  if (value === "cancel" || value === "cancelled") return "cancelled";
  if (value === "privacy_paused") return "privacy_paused";
  return null;
}

function normalizeSilenceTier(value: unknown): SilenceTierKind | null {
  return typeof value === "string" && SILENCE_TIERS.has(value) ? (value as SilenceTierKind) : null;
}

function normalizeVoiceRoute(value: unknown): VoiceRouteKind | null {
  return typeof value === "string" && VOICE_ROUTES.has(value) ? (value as VoiceRouteKind) : null;
}

function normalizeTtsEngine(value: unknown): TtsEngineKind | null {
  return typeof value === "string" && TTS_ENGINES.has(value) ? (value as TtsEngineKind) : null;
}

function normalizePriorityLane(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= 7 ? value : null;
  }
  if (typeof value === "string" && Object.hasOwn(NARRATION_PRIORITY, value)) {
    return NARRATION_PRIORITY[value as NarrationLane];
  }
  return null;
}

function normalizeReadoutDecision(value: unknown): ReadoutDecision | null {
  return typeof value === "string" && READOUT_DECISIONS.has(value)
    ? (value as ReadoutDecision)
    : null;
}

function sanitizeSpeculativePrep(
  input: SpeculativePrepTelemetry | null | undefined,
): SpeculativePrepTelemetry | undefined {
  if (!input || typeof input.hit !== "boolean") return undefined;
  const triggerMs = finiteMs(input.triggerMs);
  const savedMs = finiteMs(input.savedMs);
  return {
    hit: input.hit,
    ...(triggerMs !== null ? { triggerMs } : {}),
    ...(savedMs !== null ? { savedMs } : {}),
  };
}

function mergeTtsTelemetry(
  prev: TtsQueueTelemetry | undefined,
  input: TtsQueueTelemetryInput | null | undefined,
): TtsQueueTelemetry | undefined {
  if (input === null) return undefined;
  if (input === undefined) return prev;
  const engine =
    input.engine !== undefined ? normalizeTtsEngine(input.engine) : (prev?.engine ?? null);
  const priorityLane =
    input.priorityLane !== undefined
      ? normalizePriorityLane(input.priorityLane)
      : (prev?.priorityLane ?? null);
  const queueWaitMs =
    input.queueWaitMs !== undefined ? finiteMs(input.queueWaitMs) : (prev?.queueWaitMs ?? null);
  const sentencePreempted =
    input.sentencePreempted !== undefined
      ? Boolean(input.sentencePreempted)
      : (prev?.sentencePreempted ?? false);
  if (engine === null && priorityLane === null && queueWaitMs === null && !sentencePreempted) {
    return undefined;
  }
  return {
    ...(engine !== null ? { engine } : {}),
    ...(priorityLane !== null ? { priorityLane } : {}),
    ...(queueWaitMs !== null ? { queueWaitMs } : {}),
    ...(sentencePreempted ? { sentencePreempted: true } : {}),
  };
}

function markWired(state: AssistantDebugState, key: string, source: AssistantDebugSource) {
  if (source !== "wired" || state.wiredKinds.has(key)) return state.wiredKinds;
  return new Set([...state.wiredKinds, key]);
}

function capTurns(state: AssistantDebugState): Pick<AssistantDebugState, "turns" | "activations"> {
  if (state.turns.length <= ASSISTANT_DEBUG_MAX_TURNS) {
    return {
      turns: state.turns,
      activations: state.activations.slice(-ASSISTANT_DEBUG_MAX_ACTIVATIONS),
    };
  }
  const turns = state.turns.slice(-ASSISTANT_DEBUG_MAX_TURNS);
  const kept = new Set(turns.map((turn) => turn.id));
  return {
    turns,
    activations: state.activations
      .filter((activation) => kept.has(activation.turnId))
      .slice(-ASSISTANT_DEBUG_MAX_ACTIVATIONS),
  };
}

/** Opens a new spoken turn; later activations without a turnId attach to it. */
export function beginAssistantTurn(input: BeginAssistantTurnInput = {}): string {
  const id = `turn-${nextTurnSeq}`;
  const turn: AssistantDebugTurn = {
    id,
    seq: nextTurnSeq,
    startedAtMs: input.startedAtMs ?? Date.now(),
    words: input.words?.trim() ? redactDebugText(input.words.trim(), SUMMARY_MAX_CHARS) : null,
    callTitle: input.callTitle ?? null,
    mode: input.mode ?? "hands-free",
    latency: null,
  };
  nextTurnSeq += 1;
  useAssistantDebugStore.setState((state) => ({
    ...capTurns({ ...state, turns: [...state.turns, turn] }),
    currentTurnId: id,
    wiredKinds: markWired(state, "turn", input.source ?? "wired"),
  }));
  return id;
}

function patchTurn(turnId: string, patch: (turn: AssistantDebugTurn) => AssistantDebugTurn) {
  useAssistantDebugStore.setState((state) => ({
    turns: state.turns.map((turn) => (turn.id === turnId ? patch(turn) : turn)),
  }));
}

function setAssistantTurnWords(turnId: string, words: string) {
  if (!words.trim()) return;
  patchTurn(turnId, (turn) => ({
    ...turn,
    words: redactDebugText(words.trim(), SUMMARY_MAX_CHARS),
  }));
}

function resolveTurnId(turnId: string | undefined): string {
  if (turnId && useAssistantDebugStore.getState().turns.some((turn) => turn.id === turnId)) {
    return turnId;
  }
  // An implicit turn does not claim "turn" wiring: the passive bridge may still open turns.
  return (
    useAssistantDebugStore.getState().currentTurnId ?? beginAssistantTurn({ source: "passive" })
  );
}

/** Adds one activation row, or updates the row with the same `id`. Returns the row id. */
export function recordAssistantActivation(input: RecordAssistantActivationInput): string {
  const source = input.source ?? "wired";
  const decision = normalizeReadoutDecision(input.readoutDecision);
  const existing = input.id
    ? useAssistantDebugStore.getState().activations.find((row) => row.id === input.id)
    : undefined;
  if (existing) {
    const updated: AssistantActivation = {
      ...existing,
      status: input.status,
      ...(input.type ? { type: input.type } : {}),
      ...(input.label !== undefined ? { label: redactDebugText(input.label, 80) } : {}),
      ...(input.summary !== undefined
        ? { summary: redactDebugText(input.summary, SUMMARY_MAX_CHARS) }
        : {}),
      ...(input.durationMs !== undefined ? { durationMs: finiteMs(input.durationMs) } : {}),
      ...(input.input !== undefined ? { input: detailText(input.input) } : {}),
      ...(input.output !== undefined ? { output: detailText(input.output) } : {}),
      ...(input.stages ? { stages: sanitizeStages(input.stages) } : {}),
      ...(decision ? { readoutDecision: decision } : {}),
    };
    useAssistantDebugStore.setState((state) => ({
      activations: state.activations.map((row) => (row.id === existing.id ? updated : row)),
      wiredKinds: markWired(state, input.kind, source),
    }));
    return existing.id;
  }
  const id = input.id ?? `act-${nextActivationSeq}`;
  nextActivationSeq += 1;
  const row: AssistantActivation = {
    id,
    turnId: resolveTurnId(input.turnId),
    kind: input.kind,
    type: input.type ?? ASSISTANT_ACTIVATION_DEFAULT_TYPE[input.kind],
    status: input.status,
    label: redactDebugText(input.label ?? input.kind, 80),
    summary: redactDebugText(input.summary ?? "", SUMMARY_MAX_CHARS),
    startedAtMs: input.startedAtMs ?? Date.now(),
    durationMs: finiteMs(input.durationMs),
    input: detailText(input.input),
    output: detailText(input.output),
    stages: sanitizeStages(input.stages ?? []),
    source,
    ...(decision ? { readoutDecision: decision } : {}),
  };
  useAssistantDebugStore.setState((state) => ({
    ...capTurns({ ...state, activations: [...state.activations, row] }),
    wiredKinds: markWired(state, input.kind, source),
  }));
  return id;
}

/** Resolves the Readout Gate verdict for an activation row, or null for unrelated rows. */
export function resolveReadoutDecision(row: AssistantActivation): ReadoutDecision | null {
  if (row.readoutDecision) return normalizeReadoutDecision(row.readoutDecision);
  if (row.kind !== "readout_gate") return null;
  const sources = [row.output, row.summary];
  for (const raw of sources) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && "decision" in parsed) {
        const direct = normalizeReadoutDecision((parsed as Record<string, unknown>).decision);
        if (direct) return direct;
      }
    } catch {
      // Plain text summary/output — check exact verdict tokens below.
    }
    const token = raw.match(/\b(hold_silent|brief_chime|speak)\b/);
    if (token) return normalizeReadoutDecision(token[1]);
  }
  return null;
}

function sanitizeStages(
  stages: ReadonlyArray<AssistantActivationStage>,
): ReadonlyArray<AssistantActivationStage> {
  return stages.slice(0, 12).flatMap((stage) => {
    const ms = finiteMs(stage.ms);
    return ms === null ? [] : [{ label: redactDebugText(stage.label, 60), ms }];
  });
}

function computeDeadAirMs(latency: Pick<AssistantTurnLatency, TurnWaitKey>): number {
  return (
    (latency.wait1SilenceMs ?? 0) +
    (latency.wait2SttMs ?? 0) +
    (latency.wait3ScreenSightMs ?? 0) +
    (latency.wait4HelperMs ?? 0) +
    (latency.wait5TtsMs ?? 0)
  );
}

/** True only when at least one wait stage has a recorded numeric duration (including 0 ms). */
export function hasRecordedLatency(latency: AssistantTurnLatency | null | undefined): boolean {
  if (!latency) return false;
  return (
    latency.wait1SilenceMs !== null ||
    latency.wait2SttMs !== null ||
    latency.wait3ScreenSightMs !== null ||
    latency.wait4HelperMs !== null ||
    latency.wait5TtsMs !== null
  );
}

export interface LatencyPercentiles {
  readonly sampleCount: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly speculativeHits: number;
  readonly speculativeTotal: number;
}

/** Computes rolling p50/p95 dead air across turns that actually reported at least one wait. */
export function computeLatencyPercentiles(
  turns: ReadonlyArray<AssistantDebugTurn>,
): LatencyPercentiles {
  const samples: number[] = [];
  let speculativeHits = 0;
  let speculativeTotal = 0;
  for (const turn of turns) {
    if (turn.latency?.speculativePrep) {
      speculativeTotal += 1;
      if (turn.latency.speculativePrep.hit) speculativeHits += 1;
    }
    if (hasRecordedLatency(turn.latency)) {
      samples.push(turn.latency!.deadAirMs);
    }
  }
  if (samples.length === 0) {
    return { sampleCount: 0, p50Ms: null, p95Ms: null, speculativeHits, speculativeTotal };
  }
  samples.sort((a, b) => a - b);
  const pickPercentile = (p: number) =>
    samples[Math.max(0, Math.min(samples.length - 1, Math.ceil(p * samples.length) - 1))]!;
  return {
    sampleCount: samples.length,
    p50Ms: pickPercentile(0.5),
    p95Ms: pickPercentile(0.95),
    speculativeHits,
    speculativeTotal,
  };
}

const EMPTY_LATENCY: AssistantTurnLatency = {
  wait1SilenceMs: null,
  wait2SttMs: null,
  wait3ScreenSightMs: null,
  wait4HelperMs: null,
  wait5TtsMs: null,
  deadAirMs: 0,
};

/** Merges the given waits and optional stage telemetry into a turn's waterfall. */
export function recordTurnLatency(input: RecordTurnLatencyInput): string {
  const source = input.source ?? "wired";
  const turnId = resolveTurnId(input.turnId);
  const pick = (key: TurnWaitKey, prev: AssistantTurnLatency) =>
    input[key] !== undefined ? finiteMs(input[key]) : prev[key];
  patchTurn(turnId, (turn) => {
    const prev = turn.latency ?? EMPTY_LATENCY;
    const waits = {
      wait1SilenceMs: pick("wait1SilenceMs", prev),
      wait2SttMs: pick("wait2SttMs", prev),
      wait3ScreenSightMs: pick("wait3ScreenSightMs", prev),
      wait4HelperMs: pick("wait4HelperMs", prev),
      wait5TtsMs: pick("wait5TtsMs", prev),
    };
    const nextWait1IsSetting =
      input.wait1IsSetting !== undefined
        ? Boolean(input.wait1IsSetting)
        : input.wait1SilenceMs !== undefined && source === "wired"
          ? false
          : Boolean(prev.wait1IsSetting);
    const nextSilenceTier =
      input.silenceTier !== undefined
        ? normalizeSilenceTier(input.silenceTier)
        : (prev.silenceTier ?? null);
    const nextSpecPrep =
      input.speculativePrep !== undefined
        ? sanitizeSpeculativePrep(input.speculativePrep)
        : prev.speculativePrep;
    const nextRoute =
      input.route !== undefined ? normalizeVoiceRoute(input.route) : (prev.route ?? null);
    const nextRouteTtftMs =
      input.routeTtftMs !== undefined ? finiteMs(input.routeTtftMs) : (prev.routeTtftMs ?? null);
    const nextTts = mergeTtsTelemetry(prev.tts, input.tts);
    const latency: AssistantTurnLatency = {
      ...waits,
      deadAirMs: computeDeadAirMs(waits),
      ...(nextWait1IsSetting ? { wait1IsSetting: true } : {}),
      ...(nextSilenceTier ? { silenceTier: nextSilenceTier } : {}),
      ...(nextSpecPrep ? { speculativePrep: nextSpecPrep } : {}),
      ...(nextRoute ? { route: nextRoute } : {}),
      ...(nextRouteTtftMs !== null ? { routeTtftMs: nextRouteTtftMs } : {}),
      ...(nextTts ? { tts: nextTts } : {}),
    };
    return {
      ...turn,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.words?.trim()
        ? { words: redactDebugText(input.words.trim(), SUMMARY_MAX_CHARS) }
        : {}),
      latency,
    };
  });
  useAssistantDebugStore.setState((state) => ({
    wiredKinds: markWired(state, "latency", source),
  }));
  return turnId;
}

/** Records optional Screen Sight / JEV / active surface telemetry pushed from commit-ref or UI. */
export function recordScreenSightTelemetry(input: RecordScreenSightTelemetryInput): void {
  const prev = useAssistantDebugStore.getState().screenSightTelemetry;
  const captureMode =
    input.captureMode !== undefined
      ? normalizeCaptureMode(input.captureMode)
      : (prev?.captureMode ?? null);
  const refersToScreen =
    input.refersToScreen !== undefined
      ? unitProbability(input.refersToScreen)
      : (prev?.refersToScreen ?? null);
  const needsMotionBurst =
    input.needsMotionBurst !== undefined
      ? unitProbability(input.needsMotionBurst)
      : (prev?.needsMotionBurst ?? null);
  const jevMs = input.jevMs !== undefined ? finiteMs(input.jevMs) : (prev?.jevMs ?? null);
  let uiaTarget = prev?.uiaTarget ?? null;
  if (input.uiaTarget !== undefined) {
    if (input.uiaTarget === null) {
      uiaTarget = null;
    } else {
      const controlType = input.uiaTarget.controlType?.trim()
        ? redactDebugText(input.uiaTarget.controlType.trim(), 60)
        : "";
      const name = input.uiaTarget.name?.trim()
        ? redactDebugText(input.uiaTarget.name.trim(), 120)
        : "";
      uiaTarget = controlType || name ? { controlType, name } : null;
    }
  }
  let activeSurface = prev?.activeSurface ?? null;
  if (input.activeSurface !== undefined) {
    if (input.activeSurface === null) {
      activeSurface = null;
    } else if (input.activeSurface.kind === "tasks" || input.activeSurface.kind === "design-area") {
      activeSurface = {
        kind: input.activeSurface.kind,
        cardKey: input.activeSurface.cardKey?.trim()
          ? redactDebugText(input.activeSurface.cardKey.trim(), 120)
          : null,
        cardTitle: input.activeSurface.cardTitle?.trim()
          ? redactDebugText(input.activeSurface.cardTitle.trim(), 120)
          : null,
        ownerTitle: input.activeSurface.ownerTitle?.trim()
          ? redactDebugText(input.activeSurface.ownerTitle.trim(), 120)
          : null,
        activeView: input.activeSurface.activeView?.trim()
          ? redactDebugText(input.activeSurface.activeView.trim(), 60)
          : null,
      };
    }
  }
  useAssistantDebugStore.setState({
    screenSightTelemetry: {
      captureMode,
      refersToScreen,
      needsMotionBurst,
      jevMs,
      uiaTarget,
      activeSurface,
      updatedAtMs: input.updatedAtMs ?? Date.now(),
    },
  });
}

function appendSummary(existing: string, note: string): string {
  const clean = redactDebugText(note, SUMMARY_MAX_CHARS);
  if (!existing.trim()) return clean;
  if (existing.includes(clean)) return existing;
  return redactDebugText(`${existing} · ${clean}`, SUMMARY_MAX_CHARS);
}

/**
 * Marks any activation rows stuck in `"running"` longer than `timeoutMs` as `"stalled"`.
 * Returns how many rows were expired.
 */
export function expireStaleActivations(
  nowMs: number = Date.now(),
  timeoutMs: number = ASSISTANT_DEBUG_RUNNING_TIMEOUT_MS,
): number {
  const limit = Math.max(0, timeoutMs);
  const rows = useAssistantDebugStore.getState().activations;
  let expired = 0;
  const next = rows.map((row) => {
    if (row.status !== "running") return row;
    const elapsed = nowMs - row.startedAtMs;
    if (!Number.isFinite(elapsed) || elapsed < limit) return row;
    expired += 1;
    return {
      ...row,
      status: "stalled" as const,
      durationMs: Math.max(0, Math.round(elapsed)),
      summary: appendSummary(row.summary, m(msg("Timed out"))),
    };
  });
  if (expired > 0) {
    useAssistantDebugStore.setState({ activations: next });
  }
  return expired;
}

/** Settles all `"running"` rows for one turn when that turn errors or aborts. */
export function abortAssistantTurn(
  input: {
    readonly turnId?: string;
    readonly reason?: string;
    readonly status?: "failed" | "stalled";
    readonly nowMs?: number;
  } = {},
): number {
  const state = useAssistantDebugStore.getState();
  const targetTurnId = input.turnId ?? state.currentTurnId;
  if (!targetTurnId) return 0;
  const nowMs = input.nowMs ?? Date.now();
  const status = input.status ?? "failed";
  const note = input.reason?.trim() || m(msg("Turn aborted"));
  let settled = 0;
  const next = state.activations.map((row) => {
    if (row.turnId !== targetTurnId || row.status !== "running") return row;
    settled += 1;
    return {
      ...row,
      status,
      durationMs: Math.max(0, Math.round(nowMs - row.startedAtMs)),
      summary: appendSummary(row.summary, note),
    };
  });
  if (settled > 0) {
    useAssistantDebugStore.setState({ activations: next });
  }
  return settled;
}

/** Settles any lingering `"running"` rows when all active voice calls end. */
export function finishAssistantCall(nowMs: number = Date.now()): number {
  const rows = useAssistantDebugStore.getState().activations;
  let settled = 0;
  const next = rows.map((row) => {
    if (row.status !== "running") return row;
    settled += 1;
    const cleanStop = PASSIVE_STOPPABLE_ON_CALL_END.has(row.kind);
    return {
      ...row,
      status: cleanStop ? ("done" as const) : ("failed" as const),
      durationMs: Math.max(0, Math.round(nowMs - row.startedAtMs)),
      summary: appendSummary(
        row.summary,
        cleanStop ? m(msg("Stopped when call ended")) : m(msg("Aborted · call ended")),
      ),
    };
  });
  if (settled > 0) {
    useAssistantDebugStore.setState({ activations: next });
  }
  return settled;
}

export function clearAssistantDebug() {
  passiveSttToSoundMsByTurn.clear();
  useAssistantDebugStore.setState({
    turns: [],
    activations: [],
    currentTurnId: null,
    screenSightTelemetry: null,
  });
}

interface AssistantDebugCounters {
  readonly toolsFired: number;
  readonly correctedCount: number;
  readonly stallCount: number;
}

export function assistantDebugCounters(
  activations: ReadonlyArray<AssistantActivation>,
): AssistantDebugCounters {
  let toolsFired = 0;
  let correctedCount = 0;
  let stallCount = 0;
  for (const row of activations) {
    if (TOOL_KINDS.has(row.kind)) toolsFired += 1;
    if (row.status === "corrected") correctedCount += 1;
    if (row.status === "stalled") stallCount += 1;
  }
  return { toolsFired, correctedCount, stallCount };
}

export interface AssistantDebugCounterTelemetry extends AssistantDebugCounters {
  /** Null until Second Look (or any correction row) is genuinely wired. */
  readonly correctedDisplay: number | null;
  /** Null until TTS/stall monitoring (or any stalled row) is genuinely wired. */
  readonly stalledDisplay: number | null;
}

export function assistantDebugCounterTelemetry(
  activations: ReadonlyArray<AssistantActivation>,
  wiredKinds: ReadonlySet<string>,
): AssistantDebugCounterTelemetry {
  const base = assistantDebugCounters(activations);
  const correctedWired = wiredKinds.has("second_look") || base.correctedCount > 0;
  const stalledWired = wiredKinds.has("tts") || wiredKinds.has("stall") || base.stallCount > 0;
  return {
    ...base,
    correctedDisplay: correctedWired ? base.correctedCount : null,
    stalledDisplay: stalledWired ? base.stallCount : null,
  };
}

export function resetAssistantDebugForTests() {
  stopAssistantDebugBridge();
  nextTurnSeq = 1;
  nextActivationSeq = 1;
  lastScreenSightTriggerKey = null;
  passiveSttToSoundMsByTurn.clear();
  useAssistantDebugStore.setState({ ...EMPTY_STATE, wiredKinds: new Set() });
}

let lastScreenSightTriggerKey: string | null = null;
const passiveSttToSoundMsByTurn = new Map<string, number>();

/** Feeds a Screen Sight v2 debug poll into the open turn: one row per new trigger, plus Wait #3. */
export function recordScreenSightDebugPoll(snapshot: ScreenSightV2DebugResponse) {
  const { trigger } = snapshot;
  if (trigger.lastTriggerTier === "none" || !trigger.lastUtterance) return;
  if (useVoiceModeStore.getState().sessionOrder.length === 0) return;
  const key = `${trigger.lastUtterance.callId}:${trigger.lastUtterance.generation}:${trigger.lastUtterance.revision}:${trigger.lastTriggerTier}`;
  if (key === lastScreenSightTriggerKey) return;
  lastScreenSightTriggerKey = key;
  if (!passiveAllowed("screen_sight")) return;
  const tier0 = finiteMs(trigger.tier0LatencyMs);
  const jev = finiteMs(trigger.lastJevMs);
  const hasDuration = tier0 !== null || jev !== null;
  const totalMs = hasDuration ? (tier0 ?? 0) + (jev ?? 0) : null;
  const parts = [
    trigger.lastTriggerTier === "tier1_jev" ? m(msg("Tier 1 JEV")) : m(msg("Tier 0")),
    tier0 !== null ? `${trigger.tier0LatencyMs?.toFixed(1)} ms` : null,
    jev !== null ? m(msg`JEV ${{ ms: jev }} ms`) : null,
    snapshot.state === "burst" ? "burst" : null,
  ].filter(Boolean);
  const rowId = recordAssistantActivation({
    kind: "screen_sight",
    status: "done",
    label: m(msg("Screen Sight trigger")),
    summary: parts.join(" · "),
    durationMs: totalMs,
    input: trigger.lastTriggerReason,
    output: trigger.lastJevScores,
    stages: [
      ...(tier0 !== null ? [{ label: m(msg("Tier 0 local")), ms: tier0 }] : []),
      ...(jev !== null ? [{ label: m(msg("Tier 1 JEV")), ms: jev }] : []),
    ],
    source: "passive",
  });
  const row = useAssistantDebugStore.getState().activations.find((item) => item.id === rowId);
  if (row && totalMs !== null && passiveAllowed("latency")) {
    // Re-adjust passive Wait #4 if first sound was already recorded, so Screen Sight is never double-counted.
    const rawSttToSound = passiveSttToSoundMsByTurn.get(row.turnId);
    recordTurnLatency({
      turnId: row.turnId,
      wait3ScreenSightMs: totalMs,
      ...(rawSttToSound !== undefined
        ? { wait4HelperMs: Math.max(0, rawSttToSound - totalMs) }
        : {}),
      source: "passive",
    });
  }
}

// The passive bridge reads voiceModeStore transitions only; it never writes to it.
// Real runtime wiring (recordAssistantActivation / recordTurnLatency with source "wired") replaces
// each passive kind it reports. Until then Wait #4 here also holds TTS synth time.

interface BridgeTurn {
  readonly turnId: string;
  readonly mode: AssistantTurnMode;
  micRowId: string | null;
  speechStartMs: number;
  speechEndMs: number | null;
  sttRowId: string | null;
  sttStartMs: number | null;
  sttEndMs: number | null;
  ttsRowId: string | null;
  ttsStartMs: number | null;
  replied: boolean;
}

export interface AssistantDebugBridgeOptions {
  readonly runningTimeoutMs?: number;
  readonly enableWatchdog?: boolean;
}

let bridgeGeneration = 0;
let bridgeUnsubscribe: (() => void) | null = null;
let watchdogStoreUnsubscribe: (() => void) | null = null;
let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

function clearWatchdogTimer() {
  if (watchdogTimer !== null) {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
  }
}

function passiveAllowed(key: string): boolean {
  return !useAssistantDebugStore.getState().wiredKinds.has(key);
}

function callTitleOf(state: VoiceModeState): string | null {
  const key = state.micTargetKey ?? state.sessionOrder[0] ?? null;
  return key ? (state.sessions[key]?.title ?? null) : null;
}

function settleRowIfRunning(
  rowId: string | null,
  kind: AssistantActivationKind,
  status: "done" | "failed",
  startedAtMs: number | null,
  nowMs: number,
  summary: string,
) {
  if (!rowId) return;
  const row = useAssistantDebugStore.getState().activations.find((item) => item.id === rowId);
  if (!row || row.status !== "running") return;
  recordAssistantActivation({
    id: rowId,
    kind,
    status,
    durationMs: startedAtMs !== null ? Math.max(0, nowMs - startedAtMs) : null,
    summary,
    source: "passive",
  });
}

/** Starts the read-only voiceModeStore listener. Idempotent; returns a scoped stop function. */
export function startAssistantDebugBridge(
  now: () => number = Date.now,
  options: AssistantDebugBridgeOptions = {},
): () => void {
  if (bridgeUnsubscribe) {
    const activeGen = bridgeGeneration;
    return () => {
      if (bridgeGeneration === activeGen) stopAssistantDebugBridge();
    };
  }
  bridgeGeneration += 1;
  const myGeneration = bridgeGeneration;
  const runningTimeoutMs = options.runningTimeoutMs ?? ASSISTANT_DEBUG_RUNNING_TIMEOUT_MS;
  const enableWatchdog = options.enableWatchdog ?? true;

  let turn: BridgeTurn | null = null;
  let pttReleasedAt: number | null = null;

  const armWatchdog = () => {
    if (!enableWatchdog || bridgeGeneration !== myGeneration) return;
    clearWatchdogTimer();
    let earliestRunningStart = Number.POSITIVE_INFINITY;
    for (const row of useAssistantDebugStore.getState().activations) {
      if (row.status === "running" && row.startedAtMs < earliestRunningStart) {
        earliestRunningStart = row.startedAtMs;
      }
    }
    if (!Number.isFinite(earliestRunningStart)) return;
    let currentMs: number;
    try {
      currentMs = now();
    } catch {
      return;
    }
    const delayMs = Math.max(0, earliestRunningStart + runningTimeoutMs - currentMs);
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (bridgeGeneration !== myGeneration) return;
      try {
        expireStaleActivations(now(), runningTimeoutMs);
        armWatchdog();
      } catch {
        // Never allow watchdog errors to escape into the host page.
      }
    }, delayMs);
  };

  const finishLatency = (bridge: BridgeTurn, firstSoundMs: number | null) => {
    if (!passiveAllowed("latency")) return;
    const sttEnd = bridge.sttEndMs;
    const rawSttToSound =
      sttEnd !== null && firstSoundMs !== null ? Math.max(0, firstSoundMs - sttEnd) : null;
    if (rawSttToSound !== null) {
      passiveSttToSoundMsByTurn.set(bridge.turnId, rawSttToSound);
    }
    const screenMs =
      useAssistantDebugStore.getState().turns.find((row) => row.id === bridge.turnId)?.latency
        ?.wait3ScreenSightMs ?? 0;
    recordTurnLatency({
      turnId: bridge.turnId,
      mode: bridge.mode,
      wait4HelperMs: rawSttToSound !== null ? Math.max(0, rawSttToSound - screenMs) : null,
      source: "passive",
    });
  };

  const closeLingeringPassiveRows = (bridge: BridgeTurn, t: number) => {
    settleRowIfRunning(
      bridge.micRowId,
      "mic_vad",
      "done",
      bridge.speechStartMs,
      t,
      m(msg("Replaced by next turn")),
    );
    bridge.micRowId = null;
    settleRowIfRunning(
      bridge.sttRowId,
      "stt",
      "failed",
      bridge.sttStartMs,
      t,
      m(msg("Aborted · next turn started")),
    );
    bridge.sttRowId = null;
    settleRowIfRunning(
      bridge.ttsRowId,
      "tts",
      "done",
      bridge.ttsStartMs,
      t,
      m(msg("Interrupted by next turn")),
    );
    bridge.ttsRowId = null;
  };

  const onChange = (state: VoiceModeState, prev: VoiceModeState) => {
    const t = now();
    if (state.sessionOrder.length === 0) {
      if (prev.sessionOrder.length > 0 || turn) {
        finishAssistantCall(t);
      }
      turn = null;
      pttReleasedAt = null;
      return;
    }
    const pushToTalk = state.settings.captureMode === "push-to-talk";

    if (prev.pttActive && !state.pttActive) pttReleasedAt = t;

    if (state.micPhase === "speech-detected" && prev.micPhase !== "speech-detected") {
      const continuing = turn && !turn.replied && turn.sttStartMs === null;
      if (!continuing) {
        if (turn) {
          if (!turn.replied) finishLatency(turn, null);
          closeLingeringPassiveRows(turn, t);
        }
        const mode: AssistantTurnMode = pushToTalk ? "hold-release" : "hands-free";
        const turnId = passiveAllowed("turn")
          ? beginAssistantTurn({
              mode,
              callTitle: callTitleOf(state),
              startedAtMs: t,
              source: "passive",
            })
          : (useAssistantDebugStore.getState().currentTurnId ??
            beginAssistantTurn({ mode, startedAtMs: t, source: "passive" }));
        turn = {
          turnId,
          mode,
          micRowId: passiveAllowed("mic_vad")
            ? recordAssistantActivation({
                turnId,
                kind: "mic_vad",
                status: "running",
                label: pushToTalk ? m(msg("Mic · hold to talk")) : m(msg("Mic · voice detected")),
                summary: pushToTalk
                  ? m(msg("Listening while the key is held"))
                  : m(msg("Listening for a pause")),
                startedAtMs: t,
                source: "passive",
              })
            : null,
          speechStartMs: t,
          speechEndMs: null,
          sttRowId: null,
          sttStartMs: null,
          sttEndMs: null,
          ttsRowId: null,
          ttsStartMs: null,
          replied: false,
        };
        pttReleasedAt = null;
      }
    }
    if (!turn) return;
    const bridge = turn;

    // Speech cancelled or errored before entering processing — never leave Mic stuck on Running.
    if (
      prev.micPhase === "speech-detected" &&
      state.micPhase !== "speech-detected" &&
      state.micPhase !== "processing" &&
      bridge.micRowId
    ) {
      const errored = state.micPhase === "error" || (Boolean(state.micError) && !prev.micError);
      settleRowIfRunning(
        bridge.micRowId,
        "mic_vad",
        errored ? "failed" : "done",
        bridge.speechStartMs,
        t,
        errored ? (state.micError ?? m(msg("Mic error"))) : m(msg("Stopped before sending")),
      );
      bridge.micRowId = null;
    }

    if (state.micPhase === "processing" && prev.micPhase !== "processing") {
      const releaseAt = pushToTalk && pttReleasedAt !== null ? pttReleasedAt : null;
      const silenceMs =
        releaseAt !== null ? t - releaseAt : pushToTalk ? 0 : state.settings.silenceMs;
      bridge.speechEndMs = releaseAt ?? t - silenceMs;
      if (bridge.micRowId) {
        recordAssistantActivation({
          id: bridge.micRowId,
          kind: "mic_vad",
          status: "done",
          summary: pushToTalk
            ? m(msg`Key released · ${{ ms: silenceMs }} ms to send`)
            : m(msg`Pause heard · silence wait ${{ ms: silenceMs }} ms (setting)`),
          durationMs: t - bridge.speechStartMs,
          stages: [
            {
              label: m(msg("Speaking")),
              ms: Math.max(0, bridge.speechEndMs - bridge.speechStartMs),
            },
            {
              label: pushToTalk ? m(msg("Release → send")) : m(msg("Silence wait")),
              ms: silenceMs,
            },
          ],
          source: "passive",
        });
        bridge.micRowId = null;
      }
      bridge.sttStartMs = t;
      if (passiveAllowed("stt")) {
        bridge.sttRowId = recordAssistantActivation({
          turnId: bridge.turnId,
          kind: "stt",
          status: "running",
          label: m(msg("Speech to text")),
          summary: m(msg("Turning words into text and sending")),
          startedAtMs: t,
          source: "passive",
        });
      }
      if (passiveAllowed("latency")) {
        recordTurnLatency({
          turnId: bridge.turnId,
          mode: bridge.mode,
          wait1SilenceMs: silenceMs,
          wait1IsSetting: !pushToTalk,
          source: "passive",
        });
      }
    }

    if (prev.micPhase === "processing" && state.micPhase !== "processing" && bridge.sttStartMs) {
      bridge.sttEndMs = t;
      const words = state.liveTranscript.trim();
      const failed = Boolean(state.micError) && !prev.micError;
      if (words && passiveAllowed("turn")) setAssistantTurnWords(bridge.turnId, words);
      const session = state.micTargetKey ? state.sessions[state.micTargetKey] : undefined;
      if (bridge.sttRowId) {
        recordAssistantActivation({
          id: bridge.sttRowId,
          kind: "stt",
          status: failed ? "failed" : "done",
          summary: failed
            ? (state.micError ?? m(msg("Send failed")))
            : session?.inputRouteLabel
              ? m(msg`Sent · ${{ route: session.inputRouteLabel }}`)
              : m(msg("Sent")),
          durationMs: t - bridge.sttStartMs,
          output: words || null,
          source: "passive",
        });
        bridge.sttRowId = null;
      }
      if (passiveAllowed("latency")) {
        recordTurnLatency({
          turnId: bridge.turnId,
          wait2SttMs: t - bridge.sttStartMs,
          source: "passive",
        });
      }
      if (session?.wordsHandled?.to === "helper" && passiveAllowed("call_helper")) {
        recordAssistantActivation({
          turnId: bridge.turnId,
          kind: "call_helper",
          status: "done",
          label: m(msg("Call Helper")),
          summary: session.fastUsage
            ? `${session.fastUsage.model} · ${session.fastUsage.coldTurns > 0 ? m(msg("had a cold start")) : m(msg("warm"))}`
            : m(msg("Answered by the call helper")),
          startedAtMs: t,
          source: "passive",
        });
      }
    }

    // Active session errored mid-turn — settle any stuck running rows on this turn.
    const activeSession = state.micTargetKey ? state.sessions[state.micTargetKey] : undefined;
    const prevSession = prev.micTargetKey ? prev.sessions[prev.micTargetKey] : undefined;
    if (
      activeSession &&
      ((activeSession.phase === "error" && prevSession?.phase !== "error") ||
        (Boolean(activeSession.lastError) && activeSession.lastError !== prevSession?.lastError))
    ) {
      abortAssistantTurn({
        turnId: bridge.turnId,
        reason: activeSession.lastError ?? m(msg("Turn error")),
        status: "failed",
        nowMs: t,
      });
      bridge.micRowId = null;
      bridge.sttRowId = null;
      bridge.ttsRowId = null;
    }

    if (
      state.screenSightCapture &&
      state.screenSightCapture.id !== prev.screenSightCapture?.id &&
      passiveAllowed("screen_sight")
    ) {
      recordAssistantActivation({
        turnId: bridge.turnId,
        kind: "screen_sight",
        status: "done",
        label: m(msg("Screen Sight")),
        summary: m(
          msg`Screen picture attached · ${{ marks: state.screenSightCapture.markCount }} marks`,
        ),
        startedAtMs: t,
        source: "passive",
      });
    }

    const prevCueIds = new Set(prev.helperActionCues.map((cue) => cue.id));
    for (const cue of state.helperActionCues) {
      if (prevCueIds.has(cue.id) || !passiveAllowed("worker")) continue;
      recordAssistantActivation({
        turnId: bridge.turnId,
        kind: "worker",
        status: cue.kind === "queued" ? "waiting" : "done",
        label:
          cue.kind === "started"
            ? m(msg("Started work"))
            : cue.kind === "sent"
              ? m(msg("Sent work"))
              : m(msg("Queued work")),
        summary: cue.title,
        startedAtMs: t,
        source: "passive",
      });
    }

    if (state.speakingThreadKey && !prev.speakingThreadKey && bridge.sttEndMs !== null) {
      if (!bridge.replied) {
        bridge.replied = true;
        finishLatency(bridge, t);
      }
      bridge.ttsStartMs = t;
      if (passiveAllowed("tts")) {
        bridge.ttsRowId = recordAssistantActivation({
          turnId: bridge.turnId,
          kind: "tts",
          status: "running",
          label:
            state.speakingKind === "whisper" ? m(msg("Voice · whisper")) : m(msg("Voice · reply")),
          summary: state.effectiveTtsLabel ?? m(msg("Speaking")),
          startedAtMs: t,
          output: state.speakingCaption,
          source: "passive",
        });
      }
    }
    if (!state.speakingThreadKey && prev.speakingThreadKey && bridge.ttsRowId) {
      recordAssistantActivation({
        id: bridge.ttsRowId,
        kind: "tts",
        status: "done",
        durationMs: bridge.ttsStartMs !== null ? t - bridge.ttsStartMs : null,
        source: "passive",
      });
      bridge.ttsRowId = null;
    }
  };

  // Guard the subscriber in try/catch so a debugger fault can never break live voice updates.
  const safeOnChange = (state: VoiceModeState, prev: VoiceModeState) => {
    try {
      onChange(state, prev);
    } catch {
      // Swallow debug listener errors so the voice store update always succeeds.
    }
  };

  bridgeUnsubscribe = useVoiceModeStore.subscribe(safeOnChange);
  if (enableWatchdog) {
    watchdogStoreUnsubscribe = useAssistantDebugStore.subscribe(() => {
      try {
        armWatchdog();
      } catch {
        // Never allow watchdog bookkeeping to throw inside a debug store update.
      }
    });
    armWatchdog();
  }
  return () => {
    if (bridgeGeneration === myGeneration) stopAssistantDebugBridge();
  };
}

export function stopAssistantDebugBridge() {
  bridgeGeneration += 1;
  bridgeUnsubscribe?.();
  bridgeUnsubscribe = null;
  watchdogStoreUnsubscribe?.();
  watchdogStoreUnsubscribe = null;
  clearWatchdogTimer();
}
