// Fork-only: Screen sight's rules for one turn (v1 Claude/Codex snapshot + v2 text-only helperLine
// and destination-guarded working-thread ref/keyframes). Everything takes its bridge, target and
// clock as inputs, so tests use made-up windows.
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type EnvironmentId,
  type ModelSelection,
  type ServerProvider,
  type UploadChatImageAttachment,
} from "@t3tools/contracts";

import {
  SCREEN_SIGHT_MAX_IMAGE_BYTES,
  SCREEN_SIGHT_STATUS_TIMEOUT_MS,
  SCREEN_SIGHT_V2_HELPER_PREVIEW_TIMEOUT_MS,
  SCREEN_SIGHT_V2_MAX_KEYFRAMES_BYTES,
  type ScreenSightBridge,
  type ScreenSightDestination,
  type ScreenSightMark,
  type ScreenSightSnapshot,
  type ScreenSightStatus,
  type ScreenSightV2KeyframeBase64,
  type ScreenSightV2PartialRequest,
  type ScreenSightV2PartialResponse,
  type ScreenSightV2State,
  type ScreenSightV2RefManifest,
} from "./screenSightBridge";

/** Providers blocked regardless of flags (matches daemon `ALWAYS_BLOCKED_PROVIDERS`). */
const ALWAYS_BLOCKED_PROVIDERS = ["jev", "openai", "openrouter", "xai", "cursor", "opencode"];

/** Same list the v1 overlay refuses: a model name alone never makes a thread Claude or Codex. */
const NOT_V1 = ["antigravity", "gemini", ...ALWAYS_BLOCKED_PROVIDERS];

/** Driver kinds always allowed; a name match elsewhere never counts. */
const ALLOWED_DRIVERS = new Set(["claudeagent", "codex"]);

/** Local Gemini/Antigravity driver kinds permitted only when `allowLocalGemini` is true. */
const LOCAL_GEMINI_DRIVERS = new Set(["antigravity", "gemini"]);

/** Where a turn would go, and whether a v1 Claude/Codex picture may go with it. */
export function screenSightDestination(
  modelSelection: Pick<ModelSelection, "instanceId" | "model"> | null | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">> | undefined,
): { readonly destination: ScreenSightDestination | null; readonly allowed: boolean } {
  if (!modelSelection) return { destination: null, allowed: false };
  const provider = providers?.find((entry) => entry.instanceId === modelSelection.instanceId);
  const destination: ScreenSightDestination = {
    driverKind: provider ? String(provider.driver) : "",
    providerInstanceId: String(modelSelection.instanceId),
    modelId: modelSelection.model,
  };
  const names = [destination.driverKind, destination.providerInstanceId, destination.modelId].map(
    (name) => name.toLowerCase(),
  );
  const blocked = names.some((name) => NOT_V1.some((word) => name.includes(word)));
  return { destination, allowed: !blocked && ALLOWED_DRIVERS.has(names[0] ?? "") };
}

/**
 * Flag-driven v2 destination guard (fail-closed): Claude and Codex are always allowed, local
 * Antigravity/Gemini is allowed only when `allowLocalGemini` is true, and all else is blocked.
 */
export function isScreenSightDestinationAllowed(
  destination: ScreenSightDestination | null | undefined,
  options?: { readonly allowLocalGemini?: boolean },
): boolean {
  if (!destination) return false;
  const allowLocalGemini = options?.allowLocalGemini ?? true;
  const drv = destination.driverKind.trim().toLowerCase();
  const inst = destination.providerInstanceId.trim().toLowerCase();
  const mdl = destination.modelId.trim().toLowerCase();
  if (!drv) return false;
  const names = [drv, inst, mdl];
  if (names.some((name) => ALWAYS_BLOCKED_PROVIDERS.some((word) => name.includes(word)))) {
    return false;
  }
  const isLocalGeminiDriver = LOCAL_GEMINI_DRIVERS.has(drv);
  const mentionsGeminiFamily =
    isLocalGeminiDriver ||
    names.some((name) => name.includes("antigravity") || name.includes("gemini"));
  if (mentionsGeminiFamily) {
    return allowLocalGemini && isLocalGeminiDriver;
  }
  return ALLOWED_DRIVERS.has(drv);
}

const SCREEN_ASK =
  /\b(?:look(?:ing)? at (?:this|that|it|my screen|the screen|my window|what i'?m (?:looking at|pointing at|showing you))|take (?:a |another )?(?:screen ?shot|screen ?grab|snapshot|picture of (?:my|the|this) (?:screen|window))|screen ?shot (?:this|that|it)|see (?:my|the) screen|(?:can|could) you see (?:this|that|my screen|what i'?m pointing at)|grab (?:this|that|(?:the|my) screen)|capture (?:the|my) screen|(?:grab|capture) my (?:drawings?|annotations?|marks?))\b/i;
const NOT_AN_ASK =
  /\b(?:don'?t|do not|no need to|never|i'?ll|i will|i'?m going to|let me|we'?ll)\s+(?:\w+\s+){0,2}(?:look|take|screen ?shot|see|grab|capture)\b/i;

/** The user asked T3 to look at their screen: "look at this", "take a screenshot". */
export function asksToSeeScreen(words: string): boolean {
  return SCREEN_ASK.test(words) && !NOT_AN_ASK.test(words);
}

const plainName = (value: string, max: number) =>
  value
    .replace(/[\r\n\t"[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const MARK_NAMES: Readonly<Record<string, string>> = {
  circle: "red circle",
  highlight: "yellow highlight",
  pin: "pin",
};

function describeMark(mark: ScreenSightMark): string {
  const name = MARK_NAMES[mark.kind] ?? plainName(mark.kind, 24);
  const at = mark.x !== null && mark.y !== null ? ` at (${mark.x}, ${mark.y})` : "";
  const box = mark.bbox
    ? `, box ${mark.bbox[0]},${mark.bbox[1]} to ${mark.bbox[2]},${mark.bbox[3]}`
    : "";
  const label = mark.text ? `, labelled "${plainName(mark.text, 80)}"` : "";
  return `${name}${at}${box}${label}`;
}

const MAX_MARKS_IN_NOTE = 8;

/** The text that goes with the picture: which window, the marks, how old it is. */
export function screenSightNote(snapshot: ScreenSightSnapshot, nowMs: number): string {
  const title = plainName(snapshot.windowTitle, 120) || "untitled window";
  const where = snapshot.monitorLabel ? ` on the ${plainName(snapshot.monitorLabel, 40)}` : "";
  const size = snapshot.width && snapshot.height ? `, ${snapshot.width}×${snapshot.height} px` : "";
  const ageSeconds = Math.max(0, (nowMs - snapshot.tsMs) / 1000);
  const shown = snapshot.marks.slice(0, MAX_MARKS_IN_NOTE).map(describeMark);
  const more = snapshot.marks.length - shown.length;
  const marks = shown.length
    ? `${snapshot.marks.length} mark${snapshot.marks.length === 1 ? "" : "s"}: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}. Mark spots are picture pixels.`
    : "No marks.";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  return `[Screen sight: the attached picture is the user's window "${title}"${where}${size}. ${marks} Taken ${ageSeconds.toFixed(1)} s before this message.]`;
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** The picture as an image attachment through T3's usual inline-image path; null when too big. */
export function snapshotAttachment(
  snapshot: ScreenSightSnapshot,
): UploadChatImageAttachment | null {
  const b64 = snapshot.imageBase64;
  const extension = EXTENSIONS[snapshot.mediaType];
  if (!extension || !b64 || b64.length % 4 !== 0) return null;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const sizeBytes = (b64.length / 4) * 3 - padding;
  // The overlay's 7 MB cap sits under the send-turn image cap (10 MB); keep to the lower one.
  const cap = Math.min(SCREEN_SIGHT_MAX_IMAGE_BYTES, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
  if (sizeBytes <= 0 || sizeBytes > cap) return null;
  const id = snapshot.snapshotId.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 40) || "snapshot";
  return {
    type: "image",
    name: `screen-sight-${id}.${extension}`,
    mimeType: snapshot.mediaType,
    sizeBytes,
    dataUrl: `data:${snapshot.mediaType};base64,${b64}`,
  };
}

/** Converts curated v2 keyframes into inline image attachments strictly under T3's caps. */
export function keyframeAttachments(
  refId: string,
  keyframes: ReadonlyArray<ScreenSightV2KeyframeBase64>,
  existing: ReadonlyArray<StartThreadTurnInput["message"]["attachments"][number]>,
): ReadonlyArray<UploadChatImageAttachment> {
  const cap = Math.min(SCREEN_SIGHT_V2_MAX_KEYFRAMES_BYTES, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
  const safeRef = refId.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 36) || "ref";
  const accepted: UploadChatImageAttachment[] = [];
  let totalBytes = 0;

  for (let index = 0; index < keyframes.length; index += 1) {
    const kf = keyframes[index]!;
    const extension = EXTENSIONS[kf.mediaType];
    const b64 = kf.imageBase64;
    if (!extension || !b64 || b64.length % 4 !== 0) continue;
    const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    const sizeBytes = (b64.length / 4) * 3 - padding;
    if (sizeBytes <= 0 || totalBytes + sizeBytes >= cap) continue;
    const safeRole = kf.role.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 16) || `kf${index + 1}`;
    const candidate: UploadChatImageAttachment = {
      type: "image",
      name: `screen-sight-${safeRef}-${index + 1}-${safeRole}.${extension}`,
      mimeType: kf.mediaType,
      sizeBytes,
      dataUrl: `data:${kf.mediaType};base64,${b64}`,
    };
    if (getProviderAttachmentLimitError([...existing, ...accepted, candidate])) break;
    accepted.push(candidate);
    totalBytes += sizeBytes;
  }
  return accepted;
}

/** Spoken when the picture would have gone to a thread that is not Claude or Codex. */
export const SCREEN_SIGHT_NOT_CLAUDE_OR_CODEX_LINE =
  "No picture went to that thread. Screen sight only sends pictures to Claude or Codex threads, so ask in one of those.";

/** Spoken when v2 blocks a destination while Gemini is also allowed. */
export const SCREEN_SIGHT_NOT_ALLOWED_LINE =
  "No clip went to that thread. Screen sight only sends clips to Claude, Codex, or Gemini threads.";

const SCREEN_SIGHT_REF_BRACKET = /\[Screen\s+Sight\s+ref\b[^\]]*\]/gi;

/** Removes copied `[Screen Sight ref ...]` brackets so blocked providers get no screen text. */
function stripScreenSightRefBrackets(value: string): string {
  if (!SCREEN_SIGHT_REF_BRACKET.test(value)) return value;
  SCREEN_SIGHT_REF_BRACKET.lastIndex = 0;
  return value
    .replace(SCREEN_SIGHT_REF_BRACKET, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function withoutScreenSightRef<T extends ScreenSightTurn>(turn: T): T {
  const original = turn.input.message.text;
  const cleaned = stripScreenSightRefBrackets(original);
  if (cleaned === original) return turn;
  return {
    ...turn,
    input: {
      ...turn.input,
      message: {
        ...turn.input.message,
        text: cleaned,
      },
    },
  };
}

const SENT_TO_THREAD =
  "It goes with the next job you send to a Claude or Codex thread. You never see the picture.";

/** Sanitizes a v2 text-only helperLine: guarantees compact text and zero image/data-URL bytes. */
export function sanitizeV2HelperLine(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (/data:image\/|;base64,/i.test(cleaned)) return null;
  return cleaned.slice(0, 280);
}

/** The fast helper's one text line about the screen, or null. Never the picture. */
export function screenSightHelperLine(input: {
  readonly status: ScreenSightStatus | null;
  readonly asked: boolean;
}): string | null {
  const { status, asked } = input;
  if (!status) return null;
  if (asked && !status.screenSightOn) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
    return "[Screen sight is off on the screen marker. If the user wants their screen seen, tell them to press Alt+Shift+M or tap the right-edge tab.]";
  }
  if (asked) {
    return `[Screen sight: the user asks you to look at their screen. A picture of their window is taken when you send the job. ${SENT_TO_THREAD}]`;
  }
  if (status.pendingCount > 0) {
    const ready = status.helperLine
      ? plainName(status.helperLine, 200)
      : `Screen snapshot ready: ${status.pendingCount} waiting`;
    return `[${ready.replace(/^\[|\]$/g, "")}. ${SENT_TO_THREAD}]`;
  }
  return null;
}

export interface ScreenSightTurn {
  readonly environmentId: EnvironmentId;
  readonly input: StartThreadTurnInput;
}

/** Reported once when a window picture or v2 ref is attached to a turn, for the visible pill. */
export interface ScreenSightCaptureEvent {
  readonly snapshotId: string;
  readonly markCount: number;
}

export interface ScreenSightUtteranceRef {
  readonly callId: string;
  readonly generation: number;
  readonly revision: number;
}

export interface ScreenSightV2LiveState {
  readonly state: ScreenSightV2State;
  readonly pausedReason: string | null;
  readonly callId: string | null;
}

export interface ScreenSightTurnDeps {
  /** The "Screen sight" voice setting. Off means no bridge call at all. */
  readonly enabled: () => boolean;
  /** Whether local Antigravity / Gemini threads may receive v2 refs (default true). */
  readonly allowLocalGemini?: () => boolean;
  readonly bridge: Pick<ScreenSightBridge, "status" | "pull" | "voiceSnap" | "reachable"> &
    Partial<Pick<ScreenSightBridge, "isV2" | "protocolVersion" | "commitRef">>;
  readonly target: (turn: ScreenSightTurn) => ReturnType<typeof screenSightDestination>;
  readonly now: () => number;
  readonly onV2State?: (status: ScreenSightV2LiveState | null) => void;
}

/** Default debounce window for mid-speech streaming partial taps (150-250 ms per contract). */
export const SCREEN_SIGHT_PARTIAL_DEBOUNCE_MS = 180;

/**
 * Debounced, monotonic mid-speech partial tap to `POST /api/screen-sight/v2/partial`.
 * Coalesces partials at ~180 ms and flushes `cancelled`/`muted` immediately with zero disk writes.
 */
export function createScreenSightPartialTap(deps: {
  readonly enabled: () => boolean;
  readonly send: (
    request: ScreenSightV2PartialRequest,
  ) => Promise<ScreenSightV2PartialResponse | null>;
  readonly onState?: (status: ScreenSightV2LiveState) => void;
  readonly debounceMs?: number;
}) {
  const debounceMs = deps.debounceMs ?? SCREEN_SIGHT_PARTIAL_DEBOUNCE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: ScreenSightV2PartialRequest | null = null;
  const highestByCall = new Map<string, { generation: number; revision: number }>();

  const isMonotonic = (callId: string, generation: number, revision: number): boolean => {
    const prev = highestByCall.get(callId);
    if (!prev) return true;
    if (generation < prev.generation) return false;
    if (generation === prev.generation && revision <= prev.revision) return false;
    return true;
  };

  const recordHigh = (callId: string, generation: number, revision: number) => {
    highestByCall.set(callId, { generation, revision });
  };

  const dispatch = (req: ScreenSightV2PartialRequest) => {
    void deps
      .send(req)
      .then((res) => {
        if (res && !res.stale) {
          deps.onState?.({
            state: res.state,
            pausedReason: null,
            callId: req.callId,
          });
        }
      })
      .catch(() => {});
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending = null;
  };

  return {
    push(req: Omit<ScreenSightV2PartialRequest, "cancelled" | "muted">) {
      if (!deps.enabled()) return;
      if (!isMonotonic(req.callId, req.generation, req.revision)) return;
      recordHigh(req.callId, req.generation, req.revision);
      pending = { ...req, cancelled: false, muted: false };
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const next = pending;
        pending = null;
        if (next && deps.enabled()) dispatch(next);
      }, debounceMs);
    },
    cancel(input: {
      readonly callId: string;
      readonly generation: number;
      readonly revision: number;
      readonly muted?: boolean;
    }) {
      clearTimer();
      if (!deps.enabled()) return;
      const prev = highestByCall.get(input.callId);
      const revision =
        prev && prev.generation === input.generation && input.revision <= prev.revision
          ? prev.revision + 1
          : input.revision;
      recordHigh(input.callId, input.generation, revision);
      dispatch({
        callId: input.callId,
        generation: input.generation,
        revision,
        committed: "",
        tentative: "",
        speechMs: 0,
        cancelled: !input.muted,
        muted: input.muted === true,
      });
    },
    clear() {
      clearTimer();
    },
    resetCall(callId?: string) {
      if (callId === undefined) {
        clearTimer();
        highestByCall.clear();
        return;
      }
      if (pending?.callId === callId) clearTimer();
      highestByCall.delete(callId);
    },
  };
}

/** A spoken ask counts for this long: the helper sends its job a few seconds later. */
const ASK_WINDOW_MS = 30_000;
/** A second job from the same breath never takes a second picture. */
const SAME_BREATH_MS = 8_000;

function withTimeout<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function looksPrivateBlock(reason: string): boolean {
  return /\b(?:password|private|sensitive|1password|bitwarden|keepass)\b/i.test(reason);
}

/** A Call Helper burst must be this fresh (either clock direction) to send its pixels. */
export const SCREEN_SIGHT_VISION_FRESH_MS = 10_000;

interface PendingV2Ref {
  readonly refId: string;
  readonly callId: string | null;
  readonly generation: number | null;
  readonly revision: number | null;
  readonly atMs: number;
}

export function createScreenSightTurns(deps: ScreenSightTurnDeps) {
  let askedAtMs: number | null = null;
  let pictureAtMs: number | null = null;
  let lastCapturedSnapshotId: string | null = null;
  let latestUtterance: ScreenSightUtteranceRef | null = null;
  const utteranceByCall = new Map<string, ScreenSightUtteranceRef>();
  const pendingRefs = new Map<string, PendingV2Ref>();
  let latestPendingRef: PendingV2Ref | null = null;
  /** Refs whose pixels already went to Call Helper once; a retry never resends them. */
  const visionSentRefs = new Set<string>();
  /** Highest utterance generation whose pixels already went to Call Helper per call. */
  const visionSentGenByCall = new Map<string, number>();
  /** One turn at a time, so the first eligible job in a breath is the one that gets the clip. */
  let queue: Promise<unknown> = Promise.resolve();

  const within = (atMs: number | null, windowMs: number) =>
    atMs !== null && deps.now() - atMs <= windowMs;

  const noteAsk = (words: string) => {
    if (asksToSeeScreen(words)) askedAtMs = deps.now();
  };

  const noteUtterance = (ref: ScreenSightUtteranceRef) => {
    latestUtterance = ref;
    utteranceByCall.set(ref.callId, ref);
  };

  const clearCallState = (callId?: string) => {
    if (callId === undefined) {
      latestUtterance = null;
      utteranceByCall.clear();
      pendingRefs.clear();
      latestPendingRef = null;
      visionSentRefs.clear();
      visionSentGenByCall.clear();
      return;
    }
    utteranceByCall.delete(callId);
    if (latestUtterance?.callId === callId) latestUtterance = null;
    pendingRefs.delete(callId);
    if (latestPendingRef?.callId === callId) latestPendingRef = null;
    visionSentGenByCall.delete(callId);
  };

  const peekPendingRef = (callId?: string): PendingV2Ref | null => {
    const candidate = (callId ? pendingRefs.get(callId) : undefined) ?? latestPendingRef;
    if (!candidate || !within(candidate.atMs, ASK_WINDOW_MS)) return null;
    return candidate;
  };

  const consumePendingRef = (ref: PendingV2Ref | null) => {
    if (!ref) return;
    if (ref.callId && pendingRefs.get(ref.callId)?.refId === ref.refId) {
      pendingRefs.delete(ref.callId);
    }
    if (latestPendingRef?.refId === ref.refId) {
      latestPendingRef = null;
    }
  };

  /** Did the user ask for a look? `take` uses the ask up, so it captures once. */
  const asked = (text: string, take: boolean) => {
    const hit =
      within(askedAtMs, ASK_WINDOW_MS) ||
      (!within(pictureAtMs, SAME_BREATH_MS) && asksToSeeScreen(text));
    if (hit && take) askedAtMs = null;
    return hit;
  };

  const reportCaptured = (
    snapshotId: string,
    markCount: number,
    onCaptured: (event: ScreenSightCaptureEvent) => void,
  ) => {
    const repeated = snapshotId !== "snapshot" && snapshotId === lastCapturedSnapshotId;
    if (repeated) return;
    lastCapturedSnapshotId = snapshotId;
    try {
      onCaptured({ snapshotId, markCount });
    } catch {
      // UI feedback must never delay or drop an attached turn.
    }
  };

  const attachV2 = async <T extends ScreenSightTurn>(
    turn: T,
    notice: (text: string) => void,
    onCaptured: (event: ScreenSightCaptureEvent) => void,
    callId?: string,
  ): Promise<T> => {
    const commitRef = deps.bridge.commitRef;
    if (!commitRef) return turn;
    const { destination } = deps.target(turn);
    const allowLocalGemini = deps.allowLocalGemini ? deps.allowLocalGemini() : true;
    const allowed = isScreenSightDestinationAllowed(destination, { allowLocalGemini });
    const text = turn.input.message.text;
    const pending = peekPendingRef(callId);
    const utt = (callId ? utteranceByCall.get(callId) : undefined) ?? latestUtterance;

    if (!allowed || !destination) {
      const wanted = pending !== null || asked(text, false);
      if (wanted) {
        notice(
          allowLocalGemini ? SCREEN_SIGHT_NOT_ALLOWED_LINE : SCREEN_SIGHT_NOT_CLAUDE_OR_CODEX_LINE,
        );
      }
      return withoutScreenSightRef(turn);
    }

    const hadAsk = pending !== null || asked(text, true);
    const res = await commitRef({
      mode: "thread_attach",
      callId: pending?.callId ?? callId ?? utt?.callId ?? null,
      generation: pending?.generation ?? utt?.generation ?? null,
      revision: pending?.revision ?? utt?.revision ?? null,
      refId: pending?.refId ?? null,
      finalTranscript: text,
      destination,
      includeKeyframesBase64: true,
      maxKeyframes: 4,
    });
    if (!res) return turn;

    if (res.forbidden || !res.allowed) {
      if (hadAsk && res.error) notice(res.error);
      return withoutScreenSightRef(turn);
    }

    if (!res.hasRef) {
      consumePendingRef(pending);
      if (res.blockedReason) {
        if (looksPrivateBlock(res.blockedReason)) {
          deps.onV2State?.({
            state: "paused_private",
            pausedReason: res.blockedReason,
            callId: callId ?? utt?.callId ?? null,
          });
        }
        if (hadAsk) notice(res.blockedReason);
      }
      return turn;
    }

    consumePendingRef(pending);
    askedAtMs = null;
    pictureAtMs = deps.now();

    const refId = res.refId ?? pending?.refId ?? "ref";
    const fitted = keyframeAttachments(refId, res.keyframesBase64, turn.input.message.attachments);
    const attachments = [...turn.input.message.attachments, ...fitted];
    const fallbackNote = `[Screen Sight ref ${refId}${res.windowTitle ? ` | Window: "${plainName(res.windowTitle, 120)}"` : ""}]`;
    const note = res.threadNote ? res.threadNote.trim() : fallbackNote;

    reportCaptured(refId, res.marksCount, onCaptured);

    return {
      ...turn,
      input: {
        ...turn.input,
        message: {
          ...turn.input.message,
          text: `${text}\n\n${note}`,
          attachments,
        },
      },
    };
  };

  const attachV1 = async <T extends ScreenSightTurn>(
    turn: T,
    notice: (text: string) => void,
    onCaptured: (event: ScreenSightCaptureEvent) => void,
  ): Promise<T> => {
    const { destination, allowed } = deps.target(turn);
    const text = turn.input.message.text;
    if (!allowed || !destination) {
      const wanted = asked(text, false);
      // Never holds the turn up: only tells the user when the marker is there and has something.
      void deps.bridge.status().then(
        (status) => {
          if (status && (wanted || status.pendingCount > 0)) {
            notice(SCREEN_SIGHT_NOT_CLAUDE_OR_CODEX_LINE);
          }
        },
        () => {},
      );
      return turn;
    }
    const snap = asked(text, true);
    const picture = snap
      ? await deps.bridge.voiceSnap(destination)
      : await deps.bridge.pull(destination);
    if (snap && picture?.captured === false && picture.reason) notice(picture.reason);
    const snapshot = picture?.snapshot;
    if (!snapshot) return turn;
    const attachment = snapshotAttachment(snapshot);
    if (!attachment) return turn;
    const attachments = [...turn.input.message.attachments, attachment];
    // The turn already at its attachment limits: send it as it was, never a refused turn.
    if (getProviderAttachmentLimitError(attachments)) return turn;
    pictureAtMs = deps.now();
    reportCaptured(snapshot.snapshotId, snapshot.marks.length, onCaptured);
    return {
      ...turn,
      input: {
        ...turn.input,
        message: {
          ...turn.input.message,
          text: `${text}\n\n${screenSightNote(snapshot, deps.now())}`,
          attachments,
        },
      },
    };
  };

  return {
    noteAsk,
    noteUtterance,
    clearCallState,
    /**
     * The turn with the user's Screen Sight reference/picture added when Screen sight is on,
     * the target passes the destination guard, and the bridge has one. Never throws.
     */
    withPicture<T extends ScreenSightTurn>(
      turn: T,
      notice: (text: string) => void = () => {},
      onCaptured: (event: ScreenSightCaptureEvent) => void = () => {},
      options?: { readonly callId?: string },
    ): Promise<T> {
      if (!deps.enabled()) return Promise.resolve(turn);
      const run = queue.then(() =>
        deps.bridge.isV2?.() && deps.bridge.commitRef
          ? attachV2(turn, notice, onCaptured, options?.callId)
          : attachV1(turn, notice, onCaptured),
      );
      queue = run.catch(() => undefined);
      return run.catch(() => turn);
    },
    /**
     * The fast helper's text line for this utterance.
     * - In v2: calls `commit-ref` (`mode: "helper_preview"`, 250 ms cap, zero image bytes) and
     *   caches the minted `refId` for the immediate working-thread dispatch.
     * - In v1: waits at most 100 ms on a reachable marker's `status`.
     */
    async helperLine(
      utterance: string,
      callId?: string,
      onBurst?: (
        burst: ScreenSightV2RefManifest,
        turn: ScreenSightUtteranceRef,
        current: () => boolean,
      ) => boolean | void,
    ): Promise<string | null> {
      if (!deps.enabled()) return null;
      noteAsk(utterance);
      if (deps.bridge.isV2?.() && deps.bridge.commitRef) {
        const utt = (callId ? utteranceByCall.get(callId) : undefined) ?? latestUtterance;
        const resolvedCallId = callId ?? utt?.callId ?? null;
        const res = await withTimeout(
          deps.bridge
            .commitRef({
              mode: "helper_preview",
              callId: resolvedCallId,
              generation: utt?.generation ?? null,
              revision: utt?.revision ?? null,
              refId: null,
              finalTranscript: utterance,
              includeKeyframesBase64: false,
              maxKeyframes: 0,
            })
            .catch(() => null),
          SCREEN_SIGHT_V2_HELPER_PREVIEW_TIMEOUT_MS,
        );
        if (!res) return null;
        if (res.ok && res.allowed && res.hasRef && res.refId) {
          const entry: PendingV2Ref = {
            refId: res.refId,
            callId: resolvedCallId,
            generation: utt?.generation ?? null,
            revision: utt?.revision ?? null,
            atMs: deps.now(),
          };
          if (resolvedCallId) pendingRefs.set(resolvedCallId, entry);
          latestPendingRef = entry;
          // A retry or a background update can get a cached ref for this generation.
          // Leave it available to working threads, but never resend its pixels. Freshness is a
          // 10 s window rather than exact clock order so daemon/browser clock skew never drops a
          // live burst; monotonic generation guards prevent replays and stale turns.
          const createdMs = res.burst?.createdAtIso ? Date.parse(res.burst.createdAtIso) : NaN;
          const lastSentGen = callId ? visionSentGenByCall.get(callId) : undefined;
          if (
            onBurst &&
            callId &&
            utt?.callId === callId &&
            utterance.trim() &&
            !res.blockedReason &&
            res.burst?.refId === res.refId &&
            Number.isFinite(createdMs) &&
            Math.abs(deps.now() - createdMs) <= SCREEN_SIGHT_VISION_FRESH_MS &&
            !visionSentRefs.has(res.refId) &&
            (lastSentGen === undefined || utt.generation > lastSentGen)
          ) {
            const generation = utt.generation;
            const accepted = onBurst(
              res.burst,
              utt,
              () => utteranceByCall.get(callId)?.generation === generation,
            );
            if (accepted !== false) {
              visionSentRefs.add(res.refId);
              if (visionSentRefs.size > 32) {
                visionSentRefs.delete(visionSentRefs.values().next().value as string);
              }
              visionSentGenByCall.set(callId, generation);
            }
          }
          return sanitizeV2HelperLine(res.helperLine);
        }
        if (res.blockedReason) {
          if (looksPrivateBlock(res.blockedReason)) {
            deps.onV2State?.({
              state: "paused_private",
              pausedReason: res.blockedReason,
              callId: resolvedCallId,
            });
          }
          if (asksToSeeScreen(utterance)) {
            // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
            return `[Screen Sight: ${plainName(res.blockedReason, 180)}]`;
          }
        }
        return null;
      }

      if (deps.bridge.reachable() !== true) {
        void deps.bridge.status().catch(() => null);
        return null;
      }
      const status = await withTimeout(
        deps.bridge.status().catch(() => null),
        SCREEN_SIGHT_STATUS_TIMEOUT_MS,
      );
      return screenSightHelperLine({ status, asked: asksToSeeScreen(utterance) });
    },
  };
}
