// Fork-only: Screen sight wired to the real app: the voice settings, the thread's provider, the
// local screen-marker bridge (v1 + v2), live orb state, Assistant Debugger telemetry, and one
// short spoken line on the call when a picture or clip cannot go.
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentVoiceConverseRequest } from "@t3tools/contracts";

import { readThreadShell } from "../../state/entities";
import { readEnvironmentProviders } from "../../state/environments";
import { useScreenThreadStore } from "../../screenThread/screenThreadState";
import { recordScreenSightTelemetry } from "../assistant/assistantDebugStore";
import { useVoiceModeStore } from "../voiceModeStore";
import { voiceNarrationQueue } from "../voiceNarrationQueue";
import {
  createScreenSightBridge,
  type ScreenSightRefReader,
  type ScreenSightV2ControlAction,
  type ScreenSightV2ControlResponse,
  type ScreenSightV2DebugResponse,
  type ScreenSightV2PartialRequest,
  type ScreenSightV2SessionRequest,
  type ScreenSightV2SessionResponse,
} from "./screenSightBridge";
import {
  createScreenSightPartialTap,
  createScreenSightTurns,
  screenSightDestination,
  type ScreenSightTurn,
  type ScreenSightUtteranceRef,
} from "./screenSightTurn";
import { screenSightImages } from "./screenSightVision";

const bridge = createScreenSightBridge();
let daemonAllowLocalGemini: boolean | null = null;
let hadLiveV2Session = false;

const turns = createScreenSightTurns({
  enabled: () => useVoiceModeStore.getState().settings.screenSight,
  allowLocalGemini: () =>
    useVoiceModeStore.getState().settings.screenSightAllowLocalGemini &&
    daemonAllowLocalGemini !== false,
  bridge,
  target: ({ environmentId, input }) =>
    screenSightDestination(
      input.modelSelection ??
        readThreadShell(scopeThreadRef(environmentId, input.threadId))?.modelSelection,
      readEnvironmentProviders(environmentId),
    ),
  now: () => Date.now(),
  onV2State: (status) => useVoiceModeStore.getState().setScreenSightV2(status),
});

const partialTap = createScreenSightPartialTap({
  enabled: () => useVoiceModeStore.getState().settings.screenSight && bridge.isV2(),
  send: (req) => bridge.partial(req),
  onState: (status) => useVoiceModeStore.getState().setScreenSightV2(status),
});

/** Arms or wipes Screen Sight v2 when active voice calls transition 0→1, switch, or 1→0. */
export async function syncScreenSightSession(
  request: ScreenSightV2SessionRequest,
): Promise<ScreenSightV2SessionResponse | null> {
  if (!request.active || request.activeCallCount <= 0) {
    partialTap.resetCall();
    turns.clearCallState();
    daemonAllowLocalGemini = null;
    hadLiveV2Session = false;
    useVoiceModeStore.getState().setScreenSightV2(null);
    if (!bridge.isV2()) return null;
    return bridge.session(request).catch(() => null);
  }
  if (!useVoiceModeStore.getState().settings.screenSight) return null;
  const response = await bridge.session(request).catch(() => null);
  if (!response) {
    if (hadLiveV2Session) {
      hadLiveV2Session = false;
      useVoiceModeStore.getState().setScreenSightV2(null);
    }
    return null;
  }
  hadLiveV2Session = true;
  daemonAllowLocalGemini = response.flags.allowLocalGemini;
  useVoiceModeStore.getState().setScreenSightV2({
    state: response.state,
    pausedReason: response.pausedReason,
    callId: response.callId,
  });
  return response;
}

/** Records the latest monotonic utterance identity for v2 commit-ref matching. */
export function noteScreenSightUtterance(ref: ScreenSightUtteranceRef): void {
  turns.noteUtterance(ref);
}

/** Debounced mid-speech partial tap to `/api/screen-sight/v2/partial` (fire-and-forget). */
export function tapScreenSightPartial(
  request: Omit<ScreenSightV2PartialRequest, "cancelled" | "muted">,
): void {
  turns.noteUtterance({
    callId: request.callId,
    generation: request.generation,
    revision: request.revision,
  });
  partialTap.push(request);
}

/** Immediately cancels any speculative burst on speech cancel or mic mute. */
export function cancelScreenSightPartial(input: {
  readonly callId: string;
  readonly generation: number;
  readonly revision: number;
  readonly muted?: boolean;
}): void {
  partialTap.cancel(input);
}

/** Drops any queued debounced partial timer (e.g. once an utterance commits or runtime unmounts). */
export function clearPendingScreenSightPartial(): void {
  partialTap.clear();
}

/** Sends pause / resume / stop / panic_stop to `/api/screen-sight/v2/control` and syncs orb state. */
export async function controlScreenSight(
  action: ScreenSightV2ControlAction,
): Promise<ScreenSightV2ControlResponse | null> {
  const response = await bridge.control(action).catch(() => null);
  if (!response) return null;
  const current = useVoiceModeStore.getState().screenSightV2;
  useVoiceModeStore.getState().setScreenSightV2(
    response.state === "off"
      ? null
      : {
          state: response.state,
          pausedReason:
            response.state === "paused_private" ? (current?.pausedReason ?? null) : null,
          callId: current?.callId ?? useVoiceModeStore.getState().micTargetKey,
        },
  );
  return response;
}

/** Fetches one Assistant Debugger telemetry snapshot (`GET /api/screen-sight/v2/debug`). */
export function fetchScreenSightDebug(): Promise<ScreenSightV2DebugResponse | null> {
  return bridge
    .debug()
    .then((snapshot) => {
      if (snapshot) {
        const scores = snapshot.trigger.lastJevScores;
        const readScore = (...keys: ReadonlyArray<string>): number | null => {
          if (!scores) return null;
          for (const key of keys) {
            const value = scores[key];
            if (typeof value === "number" && Number.isFinite(value)) return value;
          }
          return null;
        };
        const refersToScreen = readScore("refersToScreen", "refers_to_screen_now");
        const needsMotionBurst = readScore("needsMotionBurst", "needs_motion_burst");
        const captureMode =
          snapshot.state === "paused_private"
            ? "privacy_paused"
            : snapshot.state === "burst"
              ? "motion_burst"
              : snapshot.state === "ambient"
                ? "ambient_still"
                : null;
        recordScreenSightTelemetry({
          ...(captureMode ? { captureMode } : {}),
          ...(refersToScreen !== null ? { refersToScreen } : {}),
          ...(needsMotionBurst !== null ? { needsMotionBurst } : {}),
          ...(snapshot.trigger.lastJevMs !== null ? { jevMs: snapshot.trigger.lastJevMs } : {}),
          uiaTarget: snapshot.cursor.uiaHint,
          activeSurface: useScreenThreadStore.getState().activeSurface,
        });
      }
      return snapshot;
    })
    .catch(() => null);
}

/** Default authenticated ref/asset reader for timeline chips and Design Area origin previews. */
export const appScreenSightRefReader: ScreenSightRefReader = {
  getRefManifest: (refId) => bridge.getRefManifest(refId).catch(() => ({ status: "offline" })),
  getRefAssetBlob: (refId, filename) =>
    bridge.getRefAssetBlob(refId, filename).catch(() => ({ status: "offline" })),
};

export const appScreenSightDriver = {
  syncSession: syncScreenSightSession,
  tapPartial: tapScreenSightPartial,
  cancelPartial: cancelScreenSightPartial,
  clearPendingPartial: clearPendingScreenSightPartial,
  noteUtterance: noteScreenSightUtterance,
} as const;

/** One short line on the call that sent the turn, or on the call for that thread. */
function speakOnCall(callId: string | undefined, turn: ScreenSightTurn, text: string) {
  const { sessions } = useVoiceModeStore.getState();
  const key =
    (callId && sessions[callId] ? callId : undefined) ??
    Object.keys(sessions).find((k) => {
      const ref = sessions[k]?.threadRef;
      return ref?.environmentId === turn.environmentId && ref.threadId === turn.input.threadId;
    });
  const session = key ? sessions[key] : undefined;
  if (!key || !session) return;
  voiceNarrationQueue.enqueue({
    threadKey: key,
    threadTitle: session.title,
    environmentId: session.threadRef.environmentId,
    text,
    priority: "high",
    announceSpeaker: false,
    speaker: "window",
  });
}

/** A voice turn with the user's Screen Sight reference/picture added when allowed. Never throws. */
export function withScreenSight<T extends ScreenSightTurn>(
  turn: T,
  callId?: string,
  skip = false,
): Promise<T> {
  if (skip) return Promise.resolve(turn);
  return turns.withPicture(
    turn,
    (text) => speakOnCall(callId, turn, text),
    (captured) => useVoiceModeStore.getState().recordScreenSightCapture(captured),
    ...(callId ? [{ callId }] : []),
  );
}

/** Voice dispatch's `startTurn`, with Screen sight in front of it. */
export function withScreenSightStartTurn<T extends ScreenSightTurn, R>(
  startTurn: (input: T, fallbackMessage: string) => Promise<R>,
) {
  return async (input: T, fallbackMessage: string): Promise<R> =>
    startTurn(await withScreenSight(input), fallbackMessage);
}

const CONTEXT_LIMIT = 20_000;
/** Explicit context marker telling Call Helper live screen pixels are attached to this turn. */
export const SCREEN_SIGHT_IMAGE_ATTACHED_MARKER = "[Screen Sight image attached]";

/** Keep the text reference independent of the optional, short-lived visual preview. */
export function withScreenSightConverse<R>(
  converse: (
    environmentId: string,
    payload: EnvironmentVoiceConverseRequest,
    signal: AbortSignal,
  ) => Promise<R>,
  supportsVision: (environmentId: string, callId: string, utterance: string) => boolean,
) {
  return async (
    environmentId: string,
    request: EnvironmentVoiceConverseRequest,
    signal: AbortSignal,
  ): Promise<R> => {
    // Never accept pre-attached frames on this port. Only a live preview can supply them.
    const { images: _images, ...payload } = request;
    if (payload.helper !== "call") {
      turns.noteAsk(payload.utterance);
      return converse(environmentId, payload, signal);
    }
    const store = useVoiceModeStore.getState();
    const activeCallId = store.micTargetKey ?? store.sessionOrder[0] ?? undefined;
    const started = performance.now();
    let frames: Promise<EnvironmentVoiceConverseRequest["images"]> | undefined;
    const enabled = () => {
      const { settings, micTargetKey, micMuted, screenSightV2, sessions } =
        useVoiceModeStore.getState();
      return Boolean(
        activeCallId &&
        micTargetKey === activeCallId &&
        !micMuted &&
        sessions[activeCallId]?.threadRef.environmentId === environmentId &&
        settings.screenSight &&
        settings.screenSightCallHelper &&
        screenSightV2?.callId === activeCallId &&
        (screenSightV2.state === "ambient" || screenSightV2.state === "burst") &&
        !screenSightV2.pausedReason &&
        supportsVision(environmentId, activeCallId, payload.utterance),
      );
    };
    const line = await turns.helperLine(payload.utterance, activeCallId, (burst, turn, current) => {
      if (!activeCallId || !enabled()) return false;
      frames = screenSightImages({
        bridge,
        burst,
        turn,
        enabled: () => current() && enabled(),
        signal,
        started,
      });
      return true;
    });
    const images = await frames;
    const attachImages = Boolean(images?.length && enabled() && !signal.aborted);
    const noteParts = [line, attachImages ? SCREEN_SIGHT_IMAGE_ATTACHED_MARKER : null].filter(
      (part): part is string => Boolean(part),
    );
    const note = noteParts.length ? noteParts.join("\n") : null;
    const fits = note !== null && payload.context.length + note.length + 2 <= CONTEXT_LIMIT;
    const fallbackLineFits =
      !fits && line !== null && payload.context.length + line.length + 2 <= CONTEXT_LIMIT;
    const nextContext = fits
      ? `${payload.context}\n\n${note}`
      : fallbackLineFits
        ? `${payload.context}\n\n${line}`
        : payload.context;
    return converse(
      environmentId,
      {
        ...payload,
        context: nextContext,
        ...(attachImages && images ? { images } : {}),
      },
      signal,
    );
  };
}
