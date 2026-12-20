// Fork-only: client for the local screen-marker overlay's loopback bridge (127.0.0.1:5792), which
// only answers T3 desktop's origin. Supports v1 (/api/screen-mark/*) and v2 (/api/screen-sight/v2/*)
// additively. When the daemon is absent, refuses or is slow, calls degrade silently: no error, no
// retry loop. The session token lives in this closure only: never logged or stored.

export const SCREEN_SIGHT_BASE_URL = "http://127.0.0.1:5792";

const HANDSHAKE_TIMEOUT_MS = 100;
/** Shared total cap for status / fast-helper checks (handshake + status + 401 retry). */
export const SCREEN_SIGHT_STATUS_TIMEOUT_MS = 100;
/** Shared total cap to pull an already-captured picture over loopback. */
export const SCREEN_SIGHT_PULL_TIMEOUT_MS = 500;
/** Shared total cap for a voice snap (UI-thread marshal + password guard + PrintWindow + PNG). */
export const SCREEN_SIGHT_SNAP_TIMEOUT_MS = 1_200;
/** Shared total cap for v2 session arm/wipe calls. */
export const SCREEN_SIGHT_V2_SESSION_TIMEOUT_MS = 200;
/** Shared total cap for v2 mid-speech partial tap calls (fire-and-forget). */
export const SCREEN_SIGHT_V2_PARTIAL_TIMEOUT_MS = 120;
/** Shared total cap for v2 Call Helper text-only preview reference minting. */
export const SCREEN_SIGHT_V2_HELPER_PREVIEW_TIMEOUT_MS = 250;
/** Shared total cap for v2 working-thread reference & keyframe attachment. */
export const SCREEN_SIGHT_V2_THREAD_ATTACH_TIMEOUT_MS = 1_500;
/** Shared total cap for v2 Assistant Debugger telemetry polls. */
export const SCREEN_SIGHT_V2_DEBUG_TIMEOUT_MS = 200;
/** Shared total cap for v2 pause/resume/stop controls. */
export const SCREEN_SIGHT_V2_CONTROL_TIMEOUT_MS = 200;
/** Shared total cap for v2 ref manifest fetches (on-click timeline/Design Area preview). */
const SCREEN_SIGHT_V2_REF_TIMEOUT_MS = 1_500;
/** Shared total cap for v2 allowlisted ref asset blob fetches (keyframe JPEG or MP4 clip). */
const SCREEN_SIGHT_V2_ASSET_TIMEOUT_MS = 4_000;
/** Pictures older than this are stale: the user has moved on. */
export const SCREEN_SIGHT_MAX_AGE_MS = 15_000;
/** The overlay keeps its pictures under 7 MB; anything larger is dropped here too. */
export const SCREEN_SIGHT_MAX_IMAGE_BYTES = 7 * 1024 * 1024;
/** Upper bound for local MP4 clip blobs loaded into the timeline preview. */
const SCREEN_SIGHT_V2_MAX_VIDEO_BYTES = 25 * 1024 * 1024;
/** Hard cap for total raw bytes across all v2 keyframesBase64 entries (strictly < 7,000,000 B). */
export const SCREEN_SIGHT_V2_MAX_KEYFRAMES_BYTES = 7_000_000;
const MAX_BASE64_CHARS = Math.ceil(SCREEN_SIGHT_MAX_IMAGE_BYTES / 3) * 4;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const SAFE_REF_ID_RE = /^ss_[A-Za-z0-9_-]{4,64}$/;
const SAFE_KEYFRAME_ASSET_RE = /^kf_[A-Za-z0-9_-]{1,48}\.jpe?g$/i;

/** Checks that a Screen Sight v2 refId is safe for loopback path interpolation (no traversal). */
export function isSafeScreenSightRefId(refId: string): boolean {
  return SAFE_REF_ID_RE.test(refId);
}

/** Allowlists only visual assets for the on-click chip preview (`kf_*.jpg`, `contact_2x2.jpg`, `burst.mp4`). */
export function isAllowlistedScreenSightAsset(filename: string): boolean {
  return (
    filename === "contact_2x2.jpg" ||
    filename === "burst.mp4" ||
    SAFE_KEYFRAME_ASSET_RE.test(filename)
  );
}

/** Who would get the picture/reference. T3 and the overlay both enforce the destination guard. */
export interface ScreenSightDestination {
  readonly driverKind: string;
  readonly providerInstanceId: string;
  readonly modelId: string;
}

export type ScreenSightV2State = "off" | "ambient" | "burst" | "paused_private" | "paused_user";

export type ScreenSightTriggerTier =
  | "none"
  | "tier0_local"
  | "tier1_jev"
  | "v1_mark"
  | "explicit_ask"
  | "ambient_still";

/** How the daemon captured a committed ref: one crisp still, or a 24 FPS motion burst. */
export type ScreenSightV2CaptureMode = "ambient_still" | "motion_burst";

/** Tiers whose fresh ref may give Call Helper pixels for this exact spoken turn. */
const VISION_TRIGGER_TIERS = new Set<string>([
  "tier0_local",
  "tier1_jev",
  "explicit_ask",
  "ambient_still",
]);

/** The daemon's live session, snapshotted when it answered commit-ref (no `/v2/debug` round trip). */
export interface ScreenSightV2LiveState {
  readonly callId: string | null;
  readonly generation: number | null;
  readonly state: ScreenSightV2State;
  readonly pausedReason: string | null;
}

export type ScreenSightV2ControlAction = "pause" | "resume" | "stop" | "panic_stop";

export interface ScreenSightV2SessionRequest {
  readonly active: boolean;
  readonly callId: string | null;
  readonly threadTitle: string | null;
  readonly activeCallCount: number;
}

export interface ScreenSightV2SessionResponse {
  readonly ok: true;
  readonly protocolVersion: 2;
  readonly active: boolean;
  readonly callId: string | null;
  readonly state: ScreenSightV2State;
  readonly pausedReason: string | null;
  readonly flags: {
    readonly allowJevApi: boolean;
    readonly allowLocalGemini: boolean;
  };
}

export interface ScreenSightV2PartialRequest {
  readonly callId: string;
  readonly generation: number;
  readonly revision: number;
  readonly committed: string;
  readonly tentative: string;
  readonly speechMs: number;
  readonly cancelled: boolean;
  readonly muted: boolean;
}

export interface ScreenSightV2PartialResponse {
  readonly ok: true;
  readonly stale: boolean;
  readonly state: ScreenSightV2State;
  readonly burstActive: boolean;
  readonly burstId: string | null;
  readonly triggerTier: ScreenSightTriggerTier;
  readonly triggerReason: string | null;
  readonly jevQueued: boolean;
}

export interface ScreenSightV2CommitRefRequest {
  readonly mode: "helper_preview" | "thread_attach";
  readonly callId: string | null;
  readonly generation: number | null;
  readonly revision: number | null;
  readonly refId: string | null;
  readonly finalTranscript: string;
  readonly destination?: ScreenSightDestination | null;
  readonly includeKeyframesBase64: boolean;
  readonly maxKeyframes: number;
}

export interface ScreenSightV2KeyframeBase64 {
  readonly role: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly imageBase64: string;
}

export interface ScreenSightV2CommitRefResponse {
  readonly ok: boolean;
  readonly allowed: boolean;
  readonly forbidden: boolean;
  readonly hasRef: boolean;
  readonly error: string | null;
  readonly blockedReason: string | null;
  readonly refId: string | null;
  readonly helperLine: string | null;
  readonly threadNote: string | null;
  readonly windowTitle: string | null;
  readonly monitorLabel: string | null;
  readonly marksCount: number;
  readonly keyframesBase64: ReadonlyArray<ScreenSightV2KeyframeBase64>;
  /** Only a burst for this exact helper preview may supply visual input. */
  readonly burst?: ScreenSightV2RefManifest;
  /** The single best JPEG of that same ref (ambient still, or the burst's peak frame). */
  readonly still?: { readonly refId: string; readonly filename: string };
  /** Daemons from before the still-vs-motion gate omit these. */
  readonly captureMode?: ScreenSightV2CaptureMode | null;
  readonly privacyGuardsPassed?: boolean;
  readonly liveState?: ScreenSightV2LiveState | null;
}

export interface ScreenSightV2DebugResponse {
  readonly ok: true;
  readonly protocolVersion: 2;
  readonly state: ScreenSightV2State;
  readonly callId: string | null;
  readonly pausedReason: string | null;
  readonly capture: {
    readonly backend: string;
    readonly targetFps: number;
    readonly actualFps: number;
    readonly ambientFrames: number;
    readonly ambientBytes: number;
    readonly burstFrames: number;
    readonly burstBytes: number;
    readonly lastCaptureMs: number | null;
    readonly targetWindowTitle: string | null;
    readonly targetMonitor: string | null;
  };
  readonly cursor: {
    readonly sampleRateHz: number;
    readonly samplesInRing: number;
    readonly screenXY: readonly [number, number] | null;
    readonly windowXY: readonly [number, number] | null;
    readonly dwellMs: number;
    readonly velocityPxS: number;
    readonly circling: boolean;
    readonly uiaHint: { readonly name: string; readonly controlType: string } | null;
  };
  readonly trigger: {
    readonly lastUtterance: {
      readonly callId: string;
      readonly generation: number;
      readonly revision: number;
    } | null;
    readonly lastTriggerTier: ScreenSightTriggerTier;
    readonly lastTriggerReason: string | null;
    readonly tier0LatencyMs: number | null;
    readonly lastJevMs: number | null;
    readonly lastJevScores: Readonly<Record<string, unknown>> | null;
  };
  readonly privacy: {
    readonly allowJevApi: boolean;
    readonly allowLocalGemini: boolean;
    readonly winEventHookActive: boolean;
    readonly blockedCount: number;
    readonly lastBlockedBy: string | null;
  };
  readonly paperTrail: {
    readonly logDir: string | null;
    readonly retentionHours: number;
    readonly maxBytes: number;
    readonly usedBytes: number;
    readonly refCount: number;
    readonly lastCleanupIso: string | null;
  };
  readonly recentRefs: ReadonlyArray<{
    readonly refId: string;
    readonly createdAtIso: string | null;
    readonly windowTitle: string | null;
    readonly clipMp4Status: string | null;
  }>;
}

export interface ScreenSightV2ControlResponse {
  readonly ok: true;
  readonly state: ScreenSightV2State;
  readonly ramCleared: boolean;
}

export type ScreenSightV2ClipMp4Status = "ready" | "encoding" | "none" | "failed" | "unknown";

export interface ScreenSightV2ManifestKeyframe {
  readonly role: string;
  readonly tRelMs: number | null;
  readonly filename: string;
  readonly cursorXY: readonly [number, number] | null;
}

/** Sanitized ref manifest returned for on-click preview; strips raw local filesystem paths. */
export interface ScreenSightV2RefManifest {
  readonly refId: string;
  readonly createdAtIso: string | null;
  readonly expiresAtIso: string | null;
  readonly windowTitle: string | null;
  readonly monitorLabel: string | null;
  readonly durationMs: number | null;
  readonly cursorFocusLabel: string | null;
  readonly cursorFocusType: string | null;
  readonly keyframes: ReadonlyArray<ScreenSightV2ManifestKeyframe>;
  readonly contactSheet: string | null;
  readonly clipMp4: {
    readonly file: "burst.mp4";
    readonly status: ScreenSightV2ClipMp4Status;
    readonly bytes: number | null;
  } | null;
  /** Commit-ref previews only: how this ref was captured (absent on older daemons). */
  readonly captureMode?: ScreenSightV2CaptureMode;
  /** Commit-ref previews only: the single best keyframe for Call Helper vision. */
  readonly stillAssetFilename?: string;
  /** Commit-ref previews only: daemon session snapshot used to gate frame reads without /debug. */
  readonly liveState?: ScreenSightV2LiveState | null;
  /** Optional JEV classifier latency (ms) and scores when returned by commit-ref. */
  readonly jevMs?: number | null;
  readonly refersToScreen?: number | null;
  readonly needsMotionBurst?: number | null;
}

export type ScreenSightV2RefResult =
  | { readonly status: "ok"; readonly manifest: ScreenSightV2RefManifest }
  | { readonly status: "not_found" }
  | { readonly status: "offline" };

export type ScreenSightV2AssetResult =
  | { readonly status: "ok"; readonly blob: Blob; readonly contentType: string }
  | { readonly status: "not_found" }
  | { readonly status: "offline" };

/** Minimal authenticated reader surface used by timeline & Design Area preview components. */
export interface ScreenSightRefReader {
  readonly getRefManifest: (refId: string) => Promise<ScreenSightV2RefResult>;
  readonly getRefAssetBlob: (refId: string, filename: string) => Promise<ScreenSightV2AssetResult>;
}

export interface ScreenSightMark {
  readonly kind: string;
  readonly x: number | null;
  readonly y: number | null;
  readonly bbox: readonly [number, number, number, number] | null;
  readonly text: string;
}

export interface ScreenSightSnapshot {
  readonly snapshotId: string;
  readonly trigger: string;
  readonly tsMs: number;
  readonly windowTitle: string;
  readonly monitorLabel: string | null;
  readonly width: number;
  readonly height: number;
  readonly mediaType: string;
  readonly marks: ReadonlyArray<ScreenSightMark>;
  readonly imageBase64: string;
}

export interface ScreenSightStatus {
  readonly screenSightOn: boolean;
  readonly pendingCount: number;
  /** One text line about the newest waiting picture, or null. Never the picture itself. */
  readonly helperLine: string | null;
}

export interface ScreenSightPicture {
  readonly helperLine: string | null;
  readonly snapshot: ScreenSightSnapshot | null;
  /** Voice snaps only: false when the overlay took no picture, with its reason. */
  readonly captured?: boolean;
  readonly reason?: string | null;
}

export interface ScreenSightBridge {
  readonly status: () => Promise<ScreenSightStatus | null>;
  /** Takes the newest waiting picture for `destination`; the overlay marks it used. */
  readonly pull: (destination: ScreenSightDestination) => Promise<ScreenSightPicture | null>;
  /** Asks the overlay to capture the user's window now, for `destination`. */
  readonly voiceSnap: (destination: ScreenSightDestination) => Promise<ScreenSightPicture | null>;
  /** True after the overlay last answered, false after it last failed, null before any try. */
  readonly reachable: () => boolean | null;
  /** Negotiated bridge protocol version (`1` for v1, `2` for v2, `null` before first handshake). */
  readonly protocolVersion: () => number | null;
  /** True only when the bridge announced `protocolVersion === 2`. */
  readonly isV2: () => boolean;
  /** v2 call lifecycle hook: arm on `0 -> 1` active calls, wipe RAM on `1 -> 0`. */
  readonly session: (
    request: ScreenSightV2SessionRequest,
  ) => Promise<ScreenSightV2SessionResponse | null>;
  /** v2 mid-speech streaming partial tap (fire-and-forget, 120 ms timeout). */
  readonly partial: (
    request: ScreenSightV2PartialRequest,
  ) => Promise<ScreenSightV2PartialResponse | null>;
  /** v2 slice reference: `helper_preview` (text-only) or `thread_attach` (destination-guarded). */
  readonly commitRef: (
    request: ScreenSightV2CommitRefRequest,
  ) => Promise<ScreenSightV2CommitRefResponse | null>;
  /** Debugger telemetry and one-shot privacy checks around a helper frame read. */
  readonly debug: () => Promise<ScreenSightV2DebugResponse | null>;
  /** v2 pause / resume / stop / panic_stop control hook. */
  readonly control: (
    action: ScreenSightV2ControlAction,
  ) => Promise<ScreenSightV2ControlResponse | null>;
  /** v2 on-click ref manifest fetch (`GET /api/screen-sight/v2/ref/<refId>`). */
  readonly getRefManifest: (refId: string) => Promise<ScreenSightV2RefResult>;
  readonly getRefAssetBlob: (
    refId: string,
    filename: string,
    signal?: AbortSignal,
  ) => Promise<ScreenSightV2AssetResult>;
}

const text = (value: unknown, max: number): string =>
  typeof value === "string" ? value.slice(0, max) : "";
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const bool = (value: unknown, fallback = false): boolean =>
  typeof value === "boolean" ? value : fallback;

const V2_STATES = new Set<ScreenSightV2State>([
  "off",
  "ambient",
  "burst",
  "paused_private",
  "paused_user",
]);

function readV2State(value: unknown): ScreenSightV2State {
  return typeof value === "string" && V2_STATES.has(value as ScreenSightV2State)
    ? (value as ScreenSightV2State)
    : "off";
}

const TRIGGER_TIERS = new Set<ScreenSightTriggerTier>([
  "none",
  "tier0_local",
  "tier1_jev",
  "v1_mark",
  "explicit_ask",
  "ambient_still",
]);

function readCaptureMode(value: unknown): ScreenSightV2CaptureMode | null {
  return value === "ambient_still" || value === "motion_burst" ? value : null;
}

function readLiveState(raw: unknown): ScreenSightV2LiveState | null {
  if (!raw || typeof raw !== "object") return null;
  const live = raw as Record<string, unknown>;
  const generation = num(live.generation);
  return {
    callId: text(live.callId, 160) || null,
    generation: generation === null ? null : Math.max(0, Math.floor(generation)),
    state: readV2State(live.state),
    pausedReason: text(live.pausedReason, 240) || null,
  };
}

/** A live state that still allows pixels for this call and spoken generation. */
export function screenSightLiveStateAllows(
  live: ScreenSightV2LiveState | null | undefined,
  turn: { readonly callId: string | null; readonly generation: number | null },
): boolean {
  // Older daemons answer commit-ref only while the session is live, so absence is not a veto.
  if (live === undefined || live === null) return true;
  return (
    live.callId === turn.callId &&
    (live.generation === null || turn.generation === null || live.generation === turn.generation) &&
    !live.pausedReason &&
    (live.state === "ambient" || live.state === "burst")
  );
}

function readTriggerTier(value: unknown): ScreenSightTriggerTier {
  return typeof value === "string" && TRIGGER_TIERS.has(value as ScreenSightTriggerTier)
    ? (value as ScreenSightTriggerTier)
    : "none";
}

function readPair(raw: unknown): readonly [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const x = num(raw[0]);
  const y = num(raw[1]);
  return x !== null && y !== null ? [x, y] : null;
}

function decodedBase64Bytes(b64: string): number {
  if (!b64 || b64.length % 4 !== 0) return -1;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return -1;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - padding;
}

function readMark(raw: unknown): ScreenSightMark | null {
  if (!raw || typeof raw !== "object") return null;
  const mark = raw as Record<string, unknown>;
  const box = Array.isArray(mark.bbox) ? mark.bbox.map(num) : [];
  return {
    kind: text(mark.kind, 24) || "mark",
    x: num(mark.x),
    y: num(mark.y),
    bbox:
      box.length === 4 && box.every((n) => n !== null)
        ? (box as unknown as readonly [number, number, number, number])
        : null,
    text: text(mark.text, 200),
  };
}

/** A picture the overlay sent, checked; null when it is missing, malformed or too large. */
export function readSnapshot(raw: unknown): ScreenSightSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const snap = raw as Record<string, unknown>;
  const mediaType = text(snap.mediaType, 40).toLowerCase();
  const imageBase64 = typeof snap.imageBase64 === "string" ? snap.imageBase64 : "";
  if (!IMAGE_TYPES.has(mediaType)) return null;
  if (!imageBase64 || imageBase64.length > MAX_BASE64_CHARS) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64)) return null;
  const marks = Array.isArray(snap.marks) ? snap.marks : [];
  return {
    snapshotId: text(snap.snapshotId, 80) || "snapshot",
    trigger: text(snap.trigger, 40),
    tsMs: num(snap.tsMs) ?? 0,
    windowTitle: text(snap.windowTitle, 300),
    monitorLabel: text(snap.monitorLabel, 80) || null,
    width: num(snap.width) ?? 0,
    height: num(snap.height) ?? 0,
    mediaType,
    marks: marks.flatMap((m) => readMark(m) ?? []).slice(0, 20),
    imageBase64,
  };
}

function readPicture(body: unknown): ScreenSightPicture | null {
  if (!body || typeof body !== "object") return null;
  const data = body as Record<string, unknown>;
  if (data.allowed !== true) return null;
  return {
    helperLine: text(data.helperLine, 300) || null,
    snapshot: readSnapshot(data.snapshot),
    ...(typeof data.captured === "boolean" ? { captured: data.captured } : {}),
    ...(typeof data.reason === "string" ? { reason: text(data.reason, 200) } : {}),
  };
}

function readKeyframesBase64(raw: unknown): ReadonlyArray<ScreenSightV2KeyframeBase64> {
  if (!Array.isArray(raw)) return [];
  const out: ScreenSightV2KeyframeBase64[] = [];
  let totalBytes = 0;
  for (const item of raw.slice(0, 4)) {
    if (!item || typeof item !== "object") continue;
    const kf = item as Record<string, unknown>;
    const mediaType = text(kf.mediaType, 40).toLowerCase();
    const imageBase64 = typeof kf.imageBase64 === "string" ? kf.imageBase64 : "";
    if (!IMAGE_TYPES.has(mediaType)) continue;
    if (!imageBase64 || imageBase64.length > MAX_BASE64_CHARS) continue;
    const bytes = decodedBase64Bytes(imageBase64);
    if (bytes <= 0 || totalBytes + bytes >= SCREEN_SIGHT_V2_MAX_KEYFRAMES_BYTES) continue;
    totalBytes += bytes;
    out.push({
      role: text(kf.role, 32) || "keyframe",
      filename: text(kf.filename, 80) || `kf_${out.length + 1}.jpg`,
      mediaType,
      sizeBytes: bytes,
      imageBase64,
    });
  }
  return out;
}

function readV2Session(body: unknown): ScreenSightV2SessionResponse | null {
  if (!body || typeof body !== "object") return null;
  const data = body as Record<string, unknown>;
  if (data.ok !== true || data.protocolVersion !== 2) return null;
  const rawFlags =
    data.flags && typeof data.flags === "object" ? (data.flags as Record<string, unknown>) : {};
  return {
    ok: true,
    protocolVersion: 2,
    active: bool(data.active),
    callId: text(data.callId, 160) || null,
    state: readV2State(data.state),
    pausedReason: text(data.pausedReason, 200) || null,
    flags: {
      allowJevApi: bool(rawFlags.allowJevApi, true),
      allowLocalGemini: bool(rawFlags.allowLocalGemini, true),
    },
  };
}

function readV2Partial(body: unknown): ScreenSightV2PartialResponse | null {
  if (!body || typeof body !== "object") return null;
  const data = body as Record<string, unknown>;
  if (data.ok !== true) return null;
  return {
    ok: true,
    stale: bool(data.stale),
    state: readV2State(data.state),
    burstActive: bool(data.burstActive),
    burstId: text(data.burstId, 80) || null,
    triggerTier: readTriggerTier(data.triggerTier),
    triggerReason: text(data.triggerReason, 160) || null,
    jevQueued: bool(data.jevQueued),
  };
}

function readV2CommitRef(
  status: number,
  body: unknown,
  allowKeyframes: boolean,
  preview?: ScreenSightV2CommitRefRequest,
): ScreenSightV2CommitRefResponse | null {
  if (status === 403) {
    const data = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    return {
      ok: false,
      allowed: false,
      forbidden: true,
      hasRef: false,
      error: text(data.error, 240) || null,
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
  if (status < 200 || status >= 300 || !body || typeof body !== "object") return null;
  const data = body as Record<string, unknown>;
  const allowed = data.allowed === true;
  if (!allowed) {
    return {
      ok: false,
      allowed: false,
      forbidden: true,
      hasRef: false,
      error: text(data.error, 240) || null,
      blockedReason: text(data.blockedReason, 240) || null,
      refId: null,
      helperLine: null,
      threadNote: null,
      windowTitle: null,
      monitorLabel: null,
      marksCount: 0,
      keyframesBase64: [],
    };
  }
  const hasRef = data.hasRef === true;
  const rawRef =
    data.ref && typeof data.ref === "object" ? (data.ref as Record<string, unknown>) : null;
  const utterance = rawRef?.utterance;
  const captureMode = hasRef ? readCaptureMode(data.captureMode ?? rawRef?.captureMode) : null;
  const liveState = "liveState" in data ? readLiveState(data.liveState) : undefined;
  // Daemons that send the flag must say the guards passed; older daemons never mint otherwise.
  const guardsPassed = data.privacyGuardsPassed === undefined || data.privacyGuardsPassed === true;
  const tier = typeof rawRef?.triggerTier === "string" ? rawRef.triggerTier : "";
  // Match on the monotonic utterance generation only: a later revision of the same spoken turn
  // still owns its burst, and a new generation never inherits an older one.
  const burstManifest =
    hasRef &&
    guardsPassed &&
    preview?.callId &&
    rawRef &&
    rawRef.refId === data.refId &&
    rawRef.callId === preview.callId &&
    (VISION_TRIGGER_TIERS.has(tier) || captureMode !== null) &&
    utterance &&
    typeof utterance === "object" &&
    "generation" in utterance &&
    utterance.generation === preview.generation &&
    screenSightLiveStateAllows(liveState, preview)
      ? readV2RefManifest(rawRef, "")
      : null;
  const stillName = text(data.stillAssetFilename, 80);
  const stillFile = burstManifest && SAFE_KEYFRAME_ASSET_RE.test(stillName) ? stillName : null;
  const rawJevScores =
    data.jevScores && typeof data.jevScores === "object"
      ? (data.jevScores as Record<string, unknown>)
      : rawRef?.jevScores && typeof rawRef.jevScores === "object"
        ? (rawRef.jevScores as Record<string, unknown>)
        : null;
  const jevMs = num(data.jevMs ?? rawRef?.jevMs);
  const refersToScreen = num(
    rawJevScores?.refersToScreen ?? rawJevScores?.refers_to_screen_now ?? data.refersToScreen,
  );
  const needsMotionBurst = num(
    rawJevScores?.needsMotionBurst ?? rawJevScores?.needs_motion_burst ?? data.needsMotionBurst,
  );
  const burst: ScreenSightV2RefManifest | null = burstManifest
    ? {
        ...burstManifest,
        ...(captureMode ? { captureMode } : {}),
        ...(stillFile ? { stillAssetFilename: stillFile } : {}),
        ...(liveState !== undefined ? { liveState } : {}),
        ...(jevMs !== null ? { jevMs } : {}),
        ...(refersToScreen !== null ? { refersToScreen } : {}),
        ...(needsMotionBurst !== null ? { needsMotionBurst } : {}),
      }
    : null;
  return {
    ...(burst ? { burst } : {}),
    ...(burst && stillFile ? { still: { refId: burst.refId, filename: stillFile } } : {}),
    ...(hasRef && captureMode ? { captureMode } : {}),
    ...(typeof data.privacyGuardsPassed === "boolean"
      ? { privacyGuardsPassed: data.privacyGuardsPassed }
      : {}),
    ...(liveState !== undefined ? { liveState } : {}),
    ok: data.ok === true,
    allowed: true,
    forbidden: false,
    hasRef,
    error: text(data.error, 240) || null,
    blockedReason: text(data.blockedReason, 240) || null,
    refId: hasRef ? text(data.refId ?? rawRef?.refId, 100) || null : null,
    helperLine: hasRef ? text(data.helperLine, 320) || null : null,
    threadNote: hasRef ? text(data.threadNote, 1_200) || null : null,
    windowTitle: rawRef ? text(rawRef.windowTitle, 240) || null : null,
    monitorLabel: rawRef ? text(rawRef.monitorLabel, 80) || null : null,
    marksCount: rawRef ? Math.max(0, Math.floor(num(rawRef.marksCount) ?? 0)) : 0,
    keyframesBase64: hasRef && allowKeyframes ? readKeyframesBase64(data.keyframesBase64) : [],
  };
}

function readV2Debug(body: unknown): ScreenSightV2DebugResponse | null {
  if (!body || typeof body !== "object") return null;
  const data = body as Record<string, unknown>;
  if (data.ok !== true || data.protocolVersion !== 2) return null;
  const cap =
    data.capture && typeof data.capture === "object"
      ? (data.capture as Record<string, unknown>)
      : {};
  const cur =
    data.cursor && typeof data.cursor === "object" ? (data.cursor as Record<string, unknown>) : {};
  const trig =
    data.trigger && typeof data.trigger === "object"
      ? (data.trigger as Record<string, unknown>)
      : {};
  const priv =
    data.privacy && typeof data.privacy === "object"
      ? (data.privacy as Record<string, unknown>)
      : {};
  const trail =
    data.paperTrail && typeof data.paperTrail === "object"
      ? (data.paperTrail as Record<string, unknown>)
      : {};

  const uiaRaw =
    cur.uiaHint && typeof cur.uiaHint === "object"
      ? (cur.uiaHint as Record<string, unknown>)
      : null;
  const uttRaw =
    trig.lastUtterance && typeof trig.lastUtterance === "object"
      ? (trig.lastUtterance as Record<string, unknown>)
      : null;
  const scoresRaw =
    trig.lastJevScores &&
    typeof trig.lastJevScores === "object" &&
    !Array.isArray(trig.lastJevScores)
      ? (trig.lastJevScores as Readonly<Record<string, unknown>>)
      : null;
  const rawRecent = Array.isArray(data.recentRefs) ? data.recentRefs : [];

  return {
    ok: true,
    protocolVersion: 2,
    state: readV2State(data.state),
    callId: text(data.callId, 160) || null,
    pausedReason: text(data.pausedReason, 240) || null,
    capture: {
      backend: text(cap.backend, 40) || "unknown",
      targetFps: num(cap.targetFps) ?? 0,
      actualFps: num(cap.actualFps) ?? 0,
      ambientFrames: Math.max(0, Math.floor(num(cap.ambientFrames) ?? 0)),
      ambientBytes: Math.max(0, Math.floor(num(cap.ambientBytes) ?? 0)),
      burstFrames: Math.max(0, Math.floor(num(cap.burstFrames) ?? 0)),
      burstBytes: Math.max(0, Math.floor(num(cap.burstBytes) ?? 0)),
      lastCaptureMs: num(cap.lastCaptureMs),
      targetWindowTitle: text(cap.targetWindowTitle, 240) || null,
      targetMonitor: text(cap.targetMonitor, 80) || null,
    },
    cursor: {
      sampleRateHz: num(cur.sampleRateHz) ?? 0,
      samplesInRing: Math.max(0, Math.floor(num(cur.samplesInRing) ?? 0)),
      screenXY: readPair(cur.screenXY),
      windowXY: readPair(cur.windowXY),
      dwellMs: Math.max(0, Math.round(num(cur.dwellMs) ?? 0)),
      velocityPxS: Math.max(0, num(cur.velocityPxS) ?? 0),
      circling: bool(cur.circling),
      uiaHint: uiaRaw
        ? {
            name: text(uiaRaw.name, 120),
            controlType: text(uiaRaw.controlType, 60),
          }
        : null,
    },
    trigger: {
      lastUtterance:
        uttRaw && typeof uttRaw.callId === "string"
          ? {
              callId: text(uttRaw.callId, 160),
              generation: Math.max(0, Math.floor(num(uttRaw.generation) ?? 0)),
              revision: Math.max(0, Math.floor(num(uttRaw.revision) ?? 0)),
            }
          : null,
      lastTriggerTier: readTriggerTier(trig.lastTriggerTier),
      lastTriggerReason: text(trig.lastTriggerReason, 160) || null,
      tier0LatencyMs: num(trig.tier0LatencyMs),
      lastJevMs: num(trig.lastJevMs),
      lastJevScores: scoresRaw,
    },
    privacy: {
      allowJevApi: bool(priv.allowJevApi, true),
      allowLocalGemini: bool(priv.allowLocalGemini, true),
      winEventHookActive: bool(priv.winEventHookActive),
      blockedCount: Math.max(0, Math.floor(num(priv.blockedCount) ?? 0)),
      lastBlockedBy: text(priv.lastBlockedBy, 200) || null,
    },
    paperTrail: {
      logDir: text(trail.logDir, 260) || null,
      retentionHours: num(trail.retentionHours) ?? 72,
      maxBytes: Math.max(0, Math.floor(num(trail.maxBytes) ?? 0)),
      usedBytes: Math.max(0, Math.floor(num(trail.usedBytes) ?? 0)),
      refCount: Math.max(0, Math.floor(num(trail.refCount) ?? 0)),
      lastCleanupIso: text(trail.lastCleanupIso, 64) || null,
    },
    recentRefs: rawRecent.slice(0, 8).flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const ref = entry as Record<string, unknown>;
      const refId = text(ref.refId, 100);
      if (!refId) return [];
      return [
        {
          refId,
          createdAtIso: text(ref.createdAtIso, 64) || null,
          windowTitle: text(ref.windowTitle, 200) || null,
          clipMp4Status: text(ref.clipMp4Status, 40) || null,
        },
      ];
    }),
  };
}

function readV2Control(body: unknown): ScreenSightV2ControlResponse | null {
  if (!body || typeof body !== "object") return null;
  const data = body as Record<string, unknown>;
  if (data.ok !== true) return null;
  return {
    ok: true,
    state: readV2State(data.state),
    ramCleared: bool(data.ramCleared),
  };
}

const CLIP_MP4_STATUSES = new Set<ScreenSightV2ClipMp4Status>([
  "ready",
  "encoding",
  "none",
  "failed",
  "unknown",
]);

function readClipMp4Status(value: unknown): ScreenSightV2ClipMp4Status {
  return typeof value === "string" && CLIP_MP4_STATUSES.has(value as ScreenSightV2ClipMp4Status)
    ? (value as ScreenSightV2ClipMp4Status)
    : "unknown";
}

function readV2RefManifest(body: unknown, fallbackRefId: string): ScreenSightV2RefManifest | null {
  if (!body || typeof body !== "object") return null;
  const outer = body as Record<string, unknown>;
  const raw =
    outer.ok === true && outer.manifest && typeof outer.manifest === "object"
      ? (outer.manifest as Record<string, unknown>)
      : outer;
  const refId = text(raw.refId, 100) || fallbackRefId;
  if (!isSafeScreenSightRefId(refId)) return null;

  const target =
    raw.target && typeof raw.target === "object" ? (raw.target as Record<string, unknown>) : {};
  const capture =
    raw.capture && typeof raw.capture === "object" ? (raw.capture as Record<string, unknown>) : {};
  const cursor =
    raw.cursor && typeof raw.cursor === "object" ? (raw.cursor as Record<string, unknown>) : {};
  const cursorFocus =
    raw.cursorFocus && typeof raw.cursorFocus === "object"
      ? (raw.cursorFocus as Record<string, unknown>)
      : {};
  const uiaHint =
    cursor.uiaHint && typeof cursor.uiaHint === "object"
      ? (cursor.uiaHint as Record<string, unknown>)
      : {};
  const assets =
    raw.assets && typeof raw.assets === "object" ? (raw.assets as Record<string, unknown>) : {};

  const rawKeyframes = Array.isArray(assets.keyframes)
    ? assets.keyframes
    : Array.isArray(raw.keyframes)
      ? raw.keyframes
      : [];
  const keyframes: ScreenSightV2ManifestKeyframe[] = [];
  const seenFiles = new Set<string>();
  for (const item of rawKeyframes) {
    if (keyframes.length >= 4) break;
    if (!item || typeof item !== "object") continue;
    const kf = item as Record<string, unknown>;
    const filename = text(kf.filename, 80);
    if (!SAFE_KEYFRAME_ASSET_RE.test(filename) || seenFiles.has(filename)) continue;
    seenFiles.add(filename);
    keyframes.push({
      role: text(kf.role, 32) || "frame",
      tRelMs: num(kf.tRelMs),
      filename,
      cursorXY: readPair(kf.cursorXY),
    });
  }

  const rawContact = text(assets.contactSheet, 80);
  const contactSheet = rawContact === "contact_2x2.jpg" ? "contact_2x2.jpg" : null;

  const rawClip =
    assets.clipMp4 && typeof assets.clipMp4 === "object"
      ? (assets.clipMp4 as Record<string, unknown>)
      : null;
  const clipStatus = rawClip
    ? readClipMp4Status(rawClip.status)
    : typeof raw.clipMp4Status === "string"
      ? readClipMp4Status(raw.clipMp4Status)
      : null;
  const clipFile = rawClip ? text(rawClip.file, 80) : clipStatus ? "burst.mp4" : "";
  const clipMp4 =
    clipFile === "burst.mp4" && clipStatus !== null && clipStatus !== "none"
      ? {
          file: "burst.mp4" as const,
          status: clipStatus,
          bytes: rawClip ? num(rawClip.bytes) : null,
        }
      : null;

  const rawDuration = num(capture.durationMs) ?? num(raw.durationMs);
  return {
    refId,
    createdAtIso: text(raw.createdAtIso, 64) || null,
    expiresAtIso: text(raw.expiresAtIso, 64) || null,
    windowTitle: text(target.windowTitle ?? raw.windowTitle, 240) || null,
    monitorLabel: text(target.monitorLabel ?? raw.monitorLabel, 80) || null,
    durationMs: rawDuration !== null && rawDuration >= 0 ? Math.round(rawDuration) : null,
    cursorFocusLabel: text(uiaHint.name ?? cursorFocus.uiaName, 120) || null,
    cursorFocusType: text(uiaHint.controlType ?? cursorFocus.uiaType, 60) || null,
    keyframes,
    contactSheet,
    clipMp4,
  };
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
}

export function createScreenSightBridge(options?: {
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
}): ScreenSightBridge {
  const baseUrl = options?.baseUrl ?? SCREEN_SIGHT_BASE_URL;
  let token: string | null = null;
  let handshaking: Promise<string | null> | null = null;
  let reachable: boolean | null = null;
  let protocolVersion: number | null = null;
  let capabilities: ReadonlyArray<string> = [];

  /** One request bounded by `signal`; null on any network failure or timeout. */
  const request = async (
    path: string,
    init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
    signal: AbortSignal,
  ): Promise<Response | null> => {
    if (signal.aborted) {
      reachable = false;
      return null;
    }
    const doFetch = options?.fetch ?? globalThis.fetch;
    try {
      const response = await doFetch(`${baseUrl}${path}`, {
        ...init,
        signal,
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      reachable = true;
      return response;
    } catch {
      reachable = false;
      return null;
    }
  };

  const handshake = (): Promise<string | null> => {
    handshaking ??= (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HANDSHAKE_TIMEOUT_MS);
      try {
        const response = await request(
          "/api/screen-mark/handshake",
          { method: "POST", headers: { "X-T3-Screen-Sight": "1" } },
          controller.signal,
        );
        if (!response?.ok) return null;
        const body = (await raceAbort(response.json(), controller.signal)) as {
          ok?: unknown;
          token?: unknown;
          protocolVersion?: unknown;
          capabilities?: unknown;
        } | null;
        const next = body?.ok === true && typeof body.token === "string" ? body.token : null;
        token = next && next.length >= 16 && next.length <= 512 ? next : null;
        if (token) {
          const parsedVersion = num(body?.protocolVersion);
          protocolVersion =
            parsedVersion !== null && parsedVersion >= 1 ? Math.floor(parsedVersion) : 1;
          capabilities = Array.isArray(body?.capabilities)
            ? body.capabilities
                .filter((item): item is string => typeof item === "string")
                .slice(0, 32)
            : [];
        }
        return token;
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => {
      handshaking = null;
    });
    return handshaking;
  };

  /**
   * Executes one Bearer-authenticated request inside a caller-owned AbortController deadline,
   * performing handshake on cold start and at most one fresh handshake on HTTP 401.
   */
  const sendAuthorized = async (
    path: string,
    method: "GET" | "POST",
    body: unknown,
    controller: AbortController,
    requireV2 = false,
  ): Promise<Response | null> => {
    const send = (bearer: string) =>
      request(
        path,
        {
          method,
          headers: {
            Authorization: `Bearer ${bearer}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        controller.signal,
      );
    const first = token ?? (await raceAbort(handshake(), controller.signal));
    if (!first || controller.signal.aborted) {
      if (controller.signal.aborted) reachable = false;
      return null;
    }
    if (requireV2 && protocolVersion !== 2) {
      return null;
    }
    let response = await send(first);
    if (response?.status === 401 && !controller.signal.aborted) {
      token = null;
      const again = await raceAbort(handshake(), controller.signal);
      if (!again || controller.signal.aborted) {
        if (controller.signal.aborted) reachable = false;
        return null;
      }
      if (requireV2 && protocolVersion !== 2) {
        return null;
      }
      response = await send(again);
      if (response?.status === 401) token = null;
    }
    if (!response || controller.signal.aborted) {
      if (controller.signal.aborted) reachable = false;
      return null;
    }
    return response;
  };

  /**
   * A call with the token: one shared deadline covers handshake, 401 retry and JSON read.
   * When `requireV2` is true, skips the request and returns null if the daemon only speaks v1.
   */
  const authorizedRaw = async (
    path: string,
    method: "GET" | "POST",
    body: unknown,
    timeoutMs: number,
    options?: { readonly requireV2?: boolean; readonly allowStatuses?: ReadonlySet<number> },
  ): Promise<{ readonly status: number; readonly body: unknown } | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await sendAuthorized(path, method, body, controller, options?.requireV2);
      if (!response) return null;
      const statusAllowed = response.ok || (options?.allowStatuses?.has(response.status) ?? false);
      if (!statusAllowed) {
        return null;
      }
      const data = await raceAbort(response.json(), controller.signal);
      if (controller.signal.aborted) {
        reachable = false;
        return null;
      }
      return { status: response.status, body: data };
    } finally {
      clearTimeout(timer);
    }
  };

  const authorized = async (
    path: string,
    method: "GET" | "POST",
    body: unknown,
    timeoutMs: number,
    requireV2 = false,
  ): Promise<unknown> => {
    const res = await authorizedRaw(path, method, body, timeoutMs, { requireV2 });
    return res ? res.body : null;
  };

  const destinationBody = (destination: ScreenSightDestination) => ({
    driverKind: destination.driverKind,
    providerInstanceId: destination.providerInstanceId,
    modelId: destination.modelId,
    maxAgeMs: SCREEN_SIGHT_MAX_AGE_MS,
  });

  const ALLOW_403 = new Set([403]);
  const ALLOW_404 = new Set([404]);

  return {
    async status() {
      const body = (await authorized(
        "/api/screen-mark/status",
        "GET",
        undefined,
        SCREEN_SIGHT_STATUS_TIMEOUT_MS,
      )) as Record<string, unknown> | null;
      if (!body || body.ok !== true) return null;
      return {
        screenSightOn: body.screenSightOn === true,
        pendingCount: Math.max(0, Math.floor(num(body.pendingCount) ?? 0)),
        helperLine: text(body.helperLine, 300) || null,
      };
    },
    async pull(destination) {
      return readPicture(
        await authorized(
          "/api/screen-mark/pull",
          "POST",
          destinationBody(destination),
          SCREEN_SIGHT_PULL_TIMEOUT_MS,
        ),
      );
    },
    async voiceSnap(destination) {
      return readPicture(
        await authorized(
          "/api/screen-mark/voice-snap",
          "POST",
          destinationBody(destination),
          SCREEN_SIGHT_SNAP_TIMEOUT_MS,
        ),
      );
    },
    reachable: () => reachable,
    protocolVersion: () => protocolVersion,
    isV2: () =>
      protocolVersion === 2 && (capabilities.length === 0 || capabilities.includes("v2-session")),
    async session(req) {
      return readV2Session(
        await authorized(
          "/api/screen-sight/v2/session",
          "POST",
          req,
          SCREEN_SIGHT_V2_SESSION_TIMEOUT_MS,
          true,
        ),
      );
    },
    async partial(req) {
      return readV2Partial(
        await authorized(
          "/api/screen-sight/v2/partial",
          "POST",
          req,
          SCREEN_SIGHT_V2_PARTIAL_TIMEOUT_MS,
          true,
        ),
      );
    },
    async commitRef(req) {
      const isHelperPreview = req.mode === "helper_preview";
      const timeoutMs = isHelperPreview
        ? SCREEN_SIGHT_V2_HELPER_PREVIEW_TIMEOUT_MS
        : SCREEN_SIGHT_V2_THREAD_ATTACH_TIMEOUT_MS;
      const allowKeyframes = !isHelperPreview && req.includeKeyframesBase64;
      const payload = {
        ...req,
        includeKeyframesBase64: allowKeyframes,
        maxKeyframes: allowKeyframes ? Math.max(0, Math.min(4, Math.floor(req.maxKeyframes))) : 0,
      };
      const res = await authorizedRaw(
        "/api/screen-sight/v2/commit-ref",
        "POST",
        payload,
        timeoutMs,
        { requireV2: true, allowStatuses: ALLOW_403 },
      );
      if (!res) return null;
      return readV2CommitRef(
        res.status,
        res.body,
        allowKeyframes,
        isHelperPreview ? req : undefined,
      );
    },
    async debug() {
      return readV2Debug(
        await authorized(
          "/api/screen-sight/v2/debug",
          "GET",
          undefined,
          SCREEN_SIGHT_V2_DEBUG_TIMEOUT_MS,
          true,
        ),
      );
    },
    async control(action) {
      return readV2Control(
        await authorized(
          "/api/screen-sight/v2/control",
          "POST",
          { action },
          SCREEN_SIGHT_V2_CONTROL_TIMEOUT_MS,
          true,
        ),
      );
    },
    async getRefManifest(refId) {
      if (!isSafeScreenSightRefId(refId)) return { status: "not_found" };
      const res = await authorizedRaw(
        `/api/screen-sight/v2/ref/${encodeURIComponent(refId)}`,
        "GET",
        undefined,
        SCREEN_SIGHT_V2_REF_TIMEOUT_MS,
        { requireV2: true, allowStatuses: ALLOW_404 },
      );
      if (!res) return { status: "offline" };
      if (res.status === 404) return { status: "not_found" };
      const manifest = readV2RefManifest(res.body, refId);
      return manifest ? { status: "ok", manifest } : { status: "offline" };
    },
    async getRefAssetBlob(refId, filename, signal) {
      if (!isSafeScreenSightRefId(refId) || !isAllowlistedScreenSightAsset(filename)) {
        return { status: "not_found" };
      }
      const controller = new AbortController();
      if (signal?.aborted) return { status: "offline" };
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, SCREEN_SIGHT_V2_ASSET_TIMEOUT_MS);
      try {
        const response = await sendAuthorized(
          `/api/screen-sight/v2/ref/${encodeURIComponent(refId)}/asset/${encodeURIComponent(filename)}`,
          "GET",
          undefined,
          controller,
          true,
        );
        if (!response) return { status: "offline" };
        if (response.status === 404) return { status: "not_found" };
        if (!response.ok) return { status: "offline" };
        const blob = await raceAbort(response.blob(), controller.signal);
        if (!blob || controller.signal.aborted) {
          if (controller.signal.aborted) reachable = false;
          return { status: "offline" };
        }
        const maxBytes =
          filename === "burst.mp4" ? SCREEN_SIGHT_V2_MAX_VIDEO_BYTES : SCREEN_SIGHT_MAX_IMAGE_BYTES;
        if (blob.size <= 0 || blob.size > maxBytes) {
          return { status: "offline" };
        }
        const contentType =
          response.headers.get("content-type")?.split(";", 1)[0]?.trim() ||
          blob.type ||
          (filename === "burst.mp4" ? "video/mp4" : "image/jpeg");
        return { status: "ok", blob, contentType };
      } finally {
        signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
      }
    },
  };
}
