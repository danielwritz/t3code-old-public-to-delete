// Fork-only: the floating Voice Orbs, mounted at the root `_chat` layout: one draggable orb per call, just above the
// composer (voiceOrbPlacement.ts), with a one-line caption. Clicking an orb mutes or unmutes that call; a muted orb
// turns grey. Hover raises a small card (Mute, Hang up); the … button pins the full card.
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CameraIcon,
  ClockIcon,
  EllipsisIcon,
  EyeIcon,
  EyeOffIcon,
  GripVerticalIcon,
  KeyboardIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SquareIcon,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { everythingDraftTarget, useEverythingThread } from "~/components/chat/duetEverything";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { cn } from "~/lib/utils";
import { readThreadShell, useThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  noteHumanCall,
  noteVisibleThread,
  pruneAtLaunch,
  useEvaluationStatus,
} from "../../voice-mode/recording/evaluation";
import { VoiceModeRuntime } from "../../voice-mode/VoiceModeRuntime";
import { controlScreenSight } from "../../voice-mode/screenSight/screenSightApp";
import type {
  ScreenSightV2ControlAction,
  ScreenSightV2ControlResponse,
  ScreenSightV2DebugResponse,
} from "../../voice-mode/screenSight/screenSightBridge";
import { useVoiceModeStore } from "../../voice-mode/voiceModeStore";
import { Badge } from "../ui/badge";
import { useThreadVoiceStatusLabel } from "./ThreadVoiceCallButton";
import { AssistantDebuggerWindowHost } from "./AssistantDebuggerWindowHost";
import { VoiceOrbGlyph } from "./VoiceOrbGlyph";
import {
  RecordingBadge,
  RecordingDot,
  useRecordedCall,
  useRecordingWords,
  useShownBadges,
  type RecordingStatus,
} from "./VoiceRecordingMark";
import {
  ORB_CARD_WIDTH,
  ORB_MINI_CARD_WIDTH,
  ThreadVoiceCard,
  ThreadVoiceMiniCard,
  VoiceOrbPopover,
} from "./VoiceOrbPopover";
import { VoiceSpeakerCaption } from "./VoiceSpeakerCaption";
import { VoiceSpeakerDot } from "./VoiceSpeakerDot";
import {
  CAPTION_EDGE_PX,
  computeBottomDockBottomPx,
  placeVoiceCaption,
  type VoiceCaptionSlot,
} from "./voiceCaptionStyle";
import {
  ORB_GAP_PX,
  ORB_NEUTRAL_TONE,
  ORB_PRESET,
  assignThreadOrbAppearance,
  clampDragDelta,
  rollingTail,
  threadOrbView,
  type VoiceOrbAppearance,
} from "./voiceOrbModel";
import { useVoiceOrbLayout } from "./useVoiceOrbAnchor";
import {
  ORB_SUBTITLE_ROOM_PX,
  VOICE_DOCK_SLOTS,
  computeMagneticSlotTargets,
  computeSafeBounds,
  edgeClampedLeftInBounds,
  loadPersistedVoiceDockPlacement,
  reclampFineOffsetOnResize,
  resolveDefaultDockSlot,
  resolveMagneticSnap,
  savePersistedVoiceDockPlacement,
  type MagneticSlotTarget,
  type PersistedVoiceDockPlacement,
  type VoiceDockOffset,
  type VoiceDockSlot,
} from "./voiceOrbPlacement";

/** Window custom event emitted when hands-free mic capture pauses (e.g., while typing/dictating). */
export const VOICE_MIC_PAUSED_EVENT = "t3:voice-mic-paused";
export type VoiceMicPausedReason = "typing" | null;

const HOVER_OPEN_MS = 220;
const HOVER_GRACE_MS = 220;
/** Height of the full orb row (h-14 orbs plus padding); the small row is measured instead. */
const ORB_ROW_PX = 60;
/** Room kept right of the orb row for the controls, join and reset buttons. */
const TRAILING_ROOM_PX = 100;
const DEFAULT_CLUSTER_WIDTH_PX = 104;
const CUE_SIDE_MIN_PX = 180;
const CUE_MAX_WIDTH_PX = 352;
const CUE_EDGE_PAD_PX = 8;
const BOTTOM_DOCK_WIDTH = "min(28rem, calc(100vw - 1.5rem))";

const SLOT_HINT_LABELS: Readonly<Record<VoiceDockSlot, string>> = {
  "composer-dock": "Composer",
  "bottom-right-rail": "Bottom right",
  "top-right-utility": "Top right",
  "bottom-left-rail": "Bottom left",
};

function useMicPausedReason(explicit?: VoiceMicPausedReason): VoiceMicPausedReason {
  const storeReason = useVoiceModeStore(
    (s) => (s as { readonly micPausedReason?: VoiceMicPausedReason }).micPausedReason ?? null,
  );
  const [eventReason, setEventReason] = useState<VoiceMicPausedReason>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to cross-module Wispr Flow / typing pause event on window
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPaused = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      setEventReason(detail === "typing" ? "typing" : null);
    };
    window.addEventListener(VOICE_MIC_PAUSED_EVENT, onPaused);
    return () => window.removeEventListener(VOICE_MIC_PAUSED_EVENT, onPaused);
  }, []);

  if (explicit !== undefined) return explicit;
  return storeReason ?? eventReason;
}

export type VoiceOrbCueSlot =
  | { readonly side: "above" }
  | { readonly side: "below" }
  | { readonly side: "left"; readonly maxWidthPx: number }
  | { readonly side: "right"; readonly maxWidthPx: number };

/**
 * Picks where the orb cue stack sits. Above the orb by default; when the orb is in the top half
 * (for example dragged into the header), prefer sitting beside it in the header strip so cues
 * never block clicks on the page below.
 */
export function placeOrbCues(input: {
  readonly placement: "above" | "below";
  readonly leftRoomPx: number;
  readonly rightRoomPx: number;
}): VoiceOrbCueSlot {
  if (input.placement === "above") return { side: "above" };
  const left = Math.floor(Math.max(0, input.leftRoomPx));
  const right = Math.floor(Math.max(0, input.rightRoomPx));
  if (left >= CUE_SIDE_MIN_PX && left >= right) {
    return { side: "left", maxWidthPx: Math.min(CUE_MAX_WIDTH_PX, left) };
  }
  if (right >= CUE_SIDE_MIN_PX) {
    return { side: "right", maxWidthPx: Math.min(CUE_MAX_WIDTH_PX, right) };
  }
  if (left >= CUE_SIDE_MIN_PX) {
    return { side: "left", maxWidthPx: Math.min(CUE_MAX_WIDTH_PX, left) };
  }
  return { side: "below" };
}

export interface GlobalVoiceDockProps {
  readonly hidden?: boolean;
  /** Optional pause reason override (e.g., `"typing"` when Wispr Flow / note editing pauses mic capture). */
  readonly micPausedReason?: VoiceMicPausedReason;
  /** Optional overrides for deterministic browser tests (default: live bridge). */
  readonly screenSightControl?: (
    action: ScreenSightV2ControlAction,
  ) => Promise<ScreenSightV2ControlResponse | null>;
  readonly screenSightDebug?: () => Promise<ScreenSightV2DebugResponse | null>;
}

export function GlobalVoiceDock(props: GlobalVoiceDockProps) {
  return (
    <>
      <VoiceModeRuntime {...(props.hidden !== undefined ? { paused: props.hidden } : {})} />
      {props.hidden ? null : (
        <VoiceOrbCluster
          {...(props.micPausedReason !== undefined
            ? { micPausedReason: props.micPausedReason }
            : {})}
          {...(props.screenSightControl ? { screenSightControl: props.screenSightControl } : {})}
          {...(props.screenSightDebug ? { screenSightDebug: props.screenSightDebug } : {})}
        />
      )}
      {/* The debugger's own window outlives the Voice Card, the orbs and the call. */}
      <AssistantDebuggerWindowHost
        {...(props.screenSightControl ? { screenSightControl: props.screenSightControl } : {})}
        {...(props.screenSightDebug ? { screenSightDebug: props.screenSightDebug } : {})}
      />
      {/* A recorded call keeps its mark while a page or dialog hides the rest of the dock. */}
      <VoiceEvaluationStatus overDialog={props.hidden === true} />
    </>
  );
}

/**
 * What a recorded call says to screen readers, and the lone dot when no orb badge is on screen.
 * The mark itself sits on the recorded call's orb (VoiceRecordingMark.tsx), clear of header controls.
 */
export function VoiceEvaluationStatus(props: { readonly overDialog?: boolean }) {
  const gt = useGT();
  const status = useEvaluationStatus((s) => s.status);
  const title = useVoiceModeStore((s) => s.micTargetKey && s.sessions[s.micTargetKey]?.title);
  const shownBadges = useShownBadges((s) => s.count);
  const words = useRecordingWords(status);
  const { shownTarget } = useShownThreadRouteTarget();
  const screen = shownTarget?.kind === "server" ? scopedThreadKey(shownTarget.threadRef) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes expired recordings once after launch
  useEffect(() => pruneAtLaunch(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mark navigation on the local audio clock
  useEffect(() => {
    if (status === "active") noteVisibleThread(screen);
  }, [screen, status]);
  if (status === "off") return null;
  return (
    <>
      {/* Visually hidden: never the recording mark, which must pass checkVisibility. */}
      <span role="status" className="sr-only">
        {status === "active"
          ? gt`Recording this call on this PC · ${{ name: title ?? "" }}`
          : words}
      </span>
      {props.overDialog || shownBadges === 0 ? <RecordingDot status={status} /> : null}
    </>
  );
}

interface DragStart {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly origin: VoiceDockOffset;
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
  readonly baseTarget: MagneticSlotTarget;
  didDrag: boolean;
  lastDx: number;
  lastDy: number;
}

export function VoiceOrbCluster(
  props: {
    readonly micPausedReason?: VoiceMicPausedReason;
    readonly screenSightControl?: (
      action: ScreenSightV2ControlAction,
    ) => Promise<ScreenSightV2ControlResponse | null>;
    readonly screenSightDebug?: () => Promise<ScreenSightV2DebugResponse | null>;
  } = {},
) {
  const gt = useGT();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { shownTarget } = useShownThreadRouteTarget();
  const shownThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const shownShell = useThreadShell(shownThreadRef);
  const shownThreadKey = shownThreadRef ? scopedThreadKey(shownThreadRef) : null;
  const [savedEverything] = useEverythingThread();
  const everythingTarget = savedEverything ? everythingDraftTarget(savedEverything) : null;
  const everythingRef =
    everythingTarget && !everythingTarget.draftId
      ? scopeThreadRef(everythingTarget.environmentId, everythingTarget.threadId)
      : null;
  const everythingShell = useThreadShell(everythingRef);

  const sessionOrder = useVoiceModeStore((s) => s.sessionOrder);
  const micTargetKey = useVoiceModeStore((s) => s.micTargetKey);
  const perThreadVoice = useVoiceModeStore((s) => s.settings.perThreadVoice);
  const threadOrbPalette = useVoiceModeStore((s) => s.settings.threadOrbPalette);
  const threadOrbShape = useVoiceModeStore((s) => s.settings.threadOrbShape);
  const perThreadOrb = useVoiceModeStore((s) => s.settings.perThreadOrb);
  // Each call's place in line, joined into a string so the selector stays stable between renders.
  const callOrder = useVoiceModeStore((s) =>
    s.sessionOrder.map((key) => s.sessions[key]?.look?.seq ?? "").join(","),
  );
  const joinThread = useVoiceModeStore((s) => s.joinThread);
  const micPausedReason = useMicPausedReason(props.micPausedReason);

  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [threadPin, setThreadPin] = useState<string | null>(null);
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 800,
  }));
  const [persistedPlacement, setPersistedPlacement] = useState<PersistedVoiceDockPlacement | null>(
    () => loadPersistedVoiceDockPlacement(),
  );
  const [dragOffset, setDragOffset] = useState<VoiceDockOffset | null>(null);
  /** Freezes the starting magnetic slot while a pointer drag is actively moving the bar. */
  const [heldTarget, setHeldTarget] = useState<MagneticSlotTarget | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    readonly nearestSlot: VoiceDockSlot;
    readonly snapped: boolean;
  } | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragStart = useRef<DragStart | null>(null);
  const clusterRef = useRef<HTMLDivElement>(null);
  const [clusterWidth, setClusterWidth] = useState<number>(DEFAULT_CLUSTER_WIDTH_PX);

  const layout = useVoiceOrbLayout(sessionOrder.length > 0);
  const { anchor, obstacles } = layout;

  // Keep a ref to latest layout + persisted placement so resize re-clamps cleanly without wiping user slot.
  const resizeContextRef = useRef({
    anchor,
    obstacles,
    persistedPlacement,
    clusterWidth,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors latest layout into ref after commit so the resize listener reads fresh values without re-subscribing
  useEffect(() => {
    resizeContextRef.current = { anchor, obstacles, persistedPlacement, clusterWidth };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks window resize to re-clamp persisted dock placement cleanly instead of wiping it
  useEffect(() => {
    let lastWidth = window.innerWidth;
    let lastHeight = window.innerHeight;
    const onResize = () => {
      const nextWidth = window.innerWidth;
      const nextHeight = window.innerHeight;
      if (nextWidth === lastWidth && nextHeight === lastHeight) return;
      lastWidth = nextWidth;
      lastHeight = nextHeight;
      const nextViewport = { width: nextWidth, height: nextHeight };
      setViewportSize(nextViewport);

      const ctx = resizeContextRef.current;
      if (ctx.persistedPlacement) {
        const targets = computeMagneticSlotTargets({
          viewport: nextViewport,
          anchor: ctx.anchor,
          obstacles: ctx.obstacles,
          rowHeight: ORB_ROW_PX,
          clusterHalfWidthPx: Math.round(ctx.clusterWidth / 2),
          trailingRoomPx: TRAILING_ROOM_PX,
        });
        const clamped = reclampFineOffsetOnResize({
          target: targets[ctx.persistedPlacement.slot],
          fineOffset: ctx.persistedPlacement.fineOffset,
          viewport: nextViewport,
          clusterWidthPx: ctx.clusterWidth,
          rowHeight: ORB_ROW_PX,
          trailingRoomPx: TRAILING_ROOM_PX,
        });
        const updated: PersistedVoiceDockPlacement = {
          slot: ctx.persistedPlacement.slot,
          fineOffset: clamped,
        };
        setPersistedPlacement(updated);
        savePersistedVoiceDockPlacement(updated);
      }
      if (!dragStart.current) {
        setHeldTarget(null);
      }
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      clearTimeout(hoverTimer.current);
    };
  }, []);

  const hasActiveCues = useVoiceModeStore(
    (s) =>
      (s.screenSightV2 !== null && s.screenSightV2.state !== "off") ||
      s.screenSightCapture !== null ||
      s.helperActionCues.length > 0,
  );
  const anyStatusRowVisible = hasActiveCues || micPausedReason === "typing";
  const recorded = useRecordedCall();

  if (sessionOrder.length === 0) return null;

  const liveViewport = {
    width: window.innerWidth || viewportSize.width,
    height: window.innerHeight || viewportSize.height,
  };
  const designAreaOpen = obstacles.designArea !== null;
  const designAreaCenterX = obstacles.designArea
    ? Math.round((obstacles.designArea.left + obstacles.designArea.right) / 2)
    : null;
  const safeBounds = computeSafeBounds({ viewport: liveViewport, obstacles });
  const defaultSlot = resolveDefaultDockSlot({
    pathname,
    designAreaOpen,
    hasComposerAnchor: anchor !== null,
  });
  const slotTargets = computeMagneticSlotTargets({
    viewport: liveViewport,
    anchor,
    obstacles,
    rowHeight: ORB_ROW_PX,
    clusterHalfWidthPx: Math.round(clusterWidth / 2),
    trailingRoomPx: TRAILING_ROOM_PX,
  });

  const activeSlot: VoiceDockSlot = persistedPlacement?.slot ?? defaultSlot;
  const baseTarget = heldTarget ?? slotTargets[activeSlot];
  const spot = baseTarget.placement;
  const compact = spot.mode === "compact";
  const fineOffset: VoiceDockOffset =
    dragOffset ??
    (persistedPlacement
      ? reclampFineOffsetOnResize({
          target: baseTarget,
          fineOffset: persistedPlacement.fineOffset,
          viewport: liveViewport,
          clusterWidthPx: clusterWidth,
          rowHeight: ORB_ROW_PX,
          trailingRoomPx: TRAILING_ROOM_PX,
        })
      : { x: 0, y: 0 });

  const spotLeft = spot.mode === "above" ? spot.centerX : spot.left;
  // The full row is centred on its `left` by a -50% translate; the small row starts there.
  const visualLeft = `${spotLeft + fineOffset.x}px${spot.mode === "above" ? " - 50%" : ""}`;
  // The small row's caption shrinks to what is left of the window, so the controls stay on screen.
  const compactMaxWidth = compact
    ? `calc(100vw - ${spotLeft + fineOffset.x + CAPTION_EDGE_PX}px)`
    : null;

  const appearances = assignThreadOrbAppearance(
    sessionOrder.map((key, index) => {
      const order = callOrder.split(",")[index];
      return {
        key,
        seed: perThreadVoice[key]?.voiceId ?? key,
        ...(order ? { order: Number(order) } : {}),
      };
    }),
    { palette: threadOrbPalette, shape: threadOrbShape, overrides: perThreadOrb },
  );
  const pinnedKey = threadPin !== null && sessionOrder.includes(threadPin) ? threadPin : null;
  const shownKey = hoverKey !== null && sessionOrder.includes(hoverKey) ? hoverKey : pinnedKey;
  // Hover alone shows the small card; once the … button opens the controls, every card is full.
  const miniCard = pinnedKey === null;
  const canAddShownThread =
    shownThreadRef !== null && shownThreadKey !== null && !sessionOrder.includes(shownThreadKey);

  // A call moves only to a known, live thread with no call of its own.
  const moveHere =
    canAddShownThread && shownThreadRef && shownShell && shownShell.archivedAt === null
      ? { threadRef: shownThreadRef, title: shownShell.title }
      : null;
  const everythingKey = everythingRef ? scopedThreadKey(everythingRef) : null;
  const backToEverything =
    everythingRef &&
    everythingKey &&
    everythingShell &&
    everythingShell.archivedAt === null &&
    !sessionOrder.includes(everythingKey) &&
    everythingKey !== shownThreadKey
      ? { threadRef: everythingRef, title: everythingShell.title }
      : null;

  const defaultCardKey =
    micTargetKey !== null && sessionOrder.includes(micTargetKey) ? micTargetKey : sessionOrder[0]!;

  const hoverIn = (key: string) => {
    clearTimeout(hoverTimer.current);
    if (hoverKey !== null) {
      setHoverKey(key);
      return;
    }
    hoverTimer.current = setTimeout(() => setHoverKey(key), HOVER_OPEN_MS);
  };
  const hoverOut = () => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHoverKey(null), HOVER_GRACE_MS);
  };
  const pin = (key: string) => setThreadPin(key);
  const unpin = (key: string) => {
    if (threadPin === key) setThreadPin(null);
  };
  const close = (key: string) => {
    clearTimeout(hoverTimer.current);
    setHoverKey(null);
    unpin(key);
  };
  const handleOrbClick = (key: string) => {
    clearTimeout(hoverTimer.current);
    useVoiceModeStore.getState().toggleThreadMic(key);
    if (pinnedKey !== key) setHoverKey(null);
  };

  const onGripDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !clusterRef.current) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic PointerEvents in browser tests may not have an active pointer id.
    }
    const rect = clusterRef.current.getBoundingClientRect();
    setClusterWidth(Math.max(64, Math.round(rect.width)));
    const currentTarget = slotTargets[activeSlot];
    setHeldTarget(currentTarget);
    setDragOffset(fineOffset);
    dragStart.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      origin: fineOffset,
      rect: {
        left: rect.left,
        top: rect.top,
        right: rect.right + TRAILING_ROOM_PX,
        bottom: rect.bottom + ORB_SUBTITLE_ROOM_PX,
      },
      baseTarget: currentTarget,
      didDrag: false,
      lastDx: 0,
      lastDy: 0,
    };
  };
  const onGripMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = dragStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const rawDx = event.clientX - start.x;
    const rawDy = event.clientY - start.y;
    if (!start.didDrag && Math.hypot(rawDx, rawDy) >= 3) {
      start.didDrag = true;
    }
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const { dx, dy } = clampDragDelta({
      rect: start.rect,
      dx: rawDx,
      dy: rawDy,
      viewport,
    });
    start.lastDx = dx;
    start.lastDy = dy;
    const nextOffset = { x: start.origin.x + dx, y: start.origin.y + dy };
    setDragOffset(nextOffset);
    if (start.didDrag) {
      const clusterW = start.rect.right - TRAILING_ROOM_PX - start.rect.left;
      const clusterH = start.rect.bottom - ORB_SUBTITLE_ROOM_PX - start.rect.top;
      const dropCenterX = start.rect.left + dx + clusterW / 2;
      const dropCenterY = start.rect.top + dy + clusterH / 2;
      const snap = resolveMagneticSnap({
        dropCenterX,
        dropCenterY,
        targets: slotTargets,
        obstacles,
      });
      setDragPreview({ nearestSlot: snap.slot, snapped: snap.snapped });
    }
  };
  const onGripUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = dragStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    dragStart.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic pointer release errors.
    }
    if (start.didDrag) {
      const clusterW = start.rect.right - TRAILING_ROOM_PX - start.rect.left;
      const clusterH = start.rect.bottom - ORB_SUBTITLE_ROOM_PX - start.rect.top;
      const dropCenterX = start.rect.left + start.lastDx + clusterW / 2;
      const dropCenterY = start.rect.top + start.lastDy + clusterH / 2;
      const snap = resolveMagneticSnap({
        dropCenterX,
        dropCenterY,
        targets: slotTargets,
        obstacles,
      });
      const nextPersisted: PersistedVoiceDockPlacement = {
        slot: snap.slot,
        fineOffset: snap.fineOffset,
      };
      setPersistedPlacement(nextPersisted);
      savePersistedVoiceDockPlacement(nextPersisted);
    }
    setDragOffset(null);
    setDragPreview(null);
    setHeldTarget(null);
  };
  const goHome = () => {
    setPersistedPlacement(null);
    savePersistedVoiceDockPlacement(null);
    setDragOffset(null);
    setDragPreview(null);
    setHeldTarget(null);
  };

  const homeTarget = slotTargets[defaultSlot];
  const moved =
    persistedPlacement !== null ||
    (dragOffset !== null && (dragOffset.x !== 0 || dragOffset.y !== 0));
  const reportedOffsetX = moved
    ? Math.round(baseTarget.centerX + fineOffset.x - homeTarget.centerX)
    : 0;
  const reportedOffsetY = moved
    ? Math.round(baseTarget.centerY + fineOffset.y - homeTarget.centerY)
    : 0;

  const estimatedClusterW = clusterWidth;
  const estimatedRowPx = compact ? 40 : ORB_ROW_PX;
  const actualLeftPx =
    (spot.mode === "above" ? spot.centerX - estimatedClusterW / 2 : spot.left) + fineOffset.x;
  const actualRightPx = actualLeftPx + estimatedClusterW + TRAILING_ROOM_PX;
  const orbTopPx = liveViewport.height - spot.bottom - estimatedRowPx + fineOffset.y;
  const orbBottomPx = orbTopPx + estimatedRowPx + ORB_SUBTITLE_ROOM_PX;

  const effectivePlacement: "above" | "below" =
    orbTopPx < liveViewport.height * 0.45 ? "below" : "above";
  const leftRoomPx = actualLeftPx - Math.max(CUE_EDGE_PAD_PX, safeBounds.left);
  const rightRoomPx =
    Math.min(liveViewport.width - CUE_EDGE_PAD_PX, safeBounds.right) - actualRightPx;
  const cueSlot = placeOrbCues({
    placement: effectivePlacement,
    leftRoomPx,
    rightRoomPx,
  });
  const cardMaxPx = Math.max(
    160,
    Math.round(
      effectivePlacement === "below" ? liveViewport.height - orbBottomPx - 16 : orbTopPx - 16,
    ),
  );
  const occupiedCueSide =
    anyStatusRowVisible && (cueSlot.side === "left" || cueSlot.side === "right")
      ? cueSlot.side
      : null;
  const bottomDockPx = computeBottomDockBottomPx({
    viewportHeight: liveViewport.height,
    designAreaOpen,
    designAreaFooterTop: obstacles.designAreaFooterTop,
    composerStackTop: anchor?.stackTop ?? null,
  });
  const safeRightInsetPx = Math.max(8, liveViewport.width - safeBounds.right);
  const unobstructedWidthPx = Math.max(180, safeBounds.right - safeBounds.left);
  const captionBoundsRightPx =
    designAreaOpen && obstacles.designArea
      ? Math.min(liveViewport.width - 8, obstacles.designArea.right - 8)
      : safeBounds.right;
  const captionSlot = placeVoiceCaption({
    compact,
    placement: effectivePlacement,
    designAreaOpen,
    leftRoomPx,
    rightRoomPx,
    occupiedSide: occupiedCueSide,
    viewportWidth: liveViewport.width,
    bottomPx: bottomDockPx,
    centerX: designAreaOpen ? designAreaCenterX : null,
    boundsLeftPx:
      designAreaOpen && obstacles.designArea
        ? Math.max(8, obstacles.designArea.left + 8)
        : safeBounds.left,
    boundsRightPx: captionBoundsRightPx,
  });

  return (
    <>
      {dragPreview !== null ? (
        <div aria-hidden className="pointer-events-none fixed inset-0 z-105">
          {VOICE_DOCK_SLOTS.map((slot) => {
            const target = slotTargets[slot];
            const isNearest = dragPreview.nearestSlot === slot;
            const isSnapped = isNearest && dragPreview.snapped;
            return (
              <div
                key={slot}
                data-voice-dock-dropzone={slot}
                data-voice-dock-dropzone-active={isSnapped ? "true" : undefined}
                style={{
                  left: `${target.centerX}px`,
                  top: `${target.centerY}px`,
                }}
                className={cn(
                  "fixed flex h-12 min-w-28 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-dashed px-3 text-2xs font-medium transition-all duration-150",
                  isSnapped
                    ? "scale-105 border-primary bg-primary/14 text-primary shadow-sm"
                    : isNearest
                      ? "border-border bg-background/70 text-foreground/80"
                      : "border-border/60 bg-background/45 text-muted-foreground/70",
                )}
              >
                {SLOT_HINT_LABELS[slot]}
              </div>
            );
          })}
        </div>
      ) : null}

      <div
        ref={clusterRef}
        role="group"
        aria-label={gt`Voice orbs`}
        data-voice-orbs
        data-voice-orbs-slot={activeSlot}
        data-voice-orbs-offset={`${reportedOffsetX},${reportedOffsetY}`}
        data-voice-orbs-fine-offset={`${Math.round(fineOffset.x)},${Math.round(fineOffset.y)}`}
        data-voice-orbs-placement={spot.mode}
        data-voice-orbs-held={
          persistedPlacement === null && dragOffset === null ? undefined : "true"
        }
        style={{
          bottom: `${spot.bottom}px`,
          left: `${spotLeft}px`,
          transform: `translate(${fineOffset.x}px, ${fineOffset.y}px)`,
          ...(compactMaxWidth ? { maxWidth: compactMaxWidth } : {}),
        }}
        className={cn(
          "group/orbs fixed z-110 [-webkit-app-region:no-drag]",
          spot.mode === "above" && "-translate-x-1/2",
          compact && "flex items-center",
          // Glides when the composer stack or snapped slot changes; a drag moves `transform`, so it follows the pointer.
          "transition-[left,bottom] duration-200 ease-out motion-reduce:transition-none",
        )}
      >
        {shownKey !== null ? (
          <VoiceOrbPopover
            key={shownKey}
            orbKey={shownKey}
            label={gt`Voice card`}
            placement={effectivePlacement}
            left={edgeClampedLeftInBounds(
              miniCard ? ORB_MINI_CARD_WIDTH : ORB_CARD_WIDTH,
              visualLeft,
              { leftPx: safeBounds.left, rightInsetPx: safeRightInsetPx },
            )}
            maxHeightPx={cardMaxPx}
            mini={miniCard}
            onPointerEnter={() => clearTimeout(hoverTimer.current)}
            onPointerLeave={hoverOut}
            onPress={
              miniCard
                ? undefined
                : () => {
                    if (pinnedKey !== shownKey) pin(shownKey);
                  }
            }
          >
            {miniCard ? (
              <ThreadVoiceMiniCard threadKey={shownKey} />
            ) : (
              <ThreadVoiceCard
                threadKey={shownKey}
                pinned={pinnedKey === shownKey}
                onTogglePin={() => (pinnedKey === shownKey ? unpin(shownKey) : pin(shownKey))}
                onClose={() => close(shownKey)}
                moveHere={moveHere}
                backToEverything={backToEverything}
                onMoved={(movedKey) => setThreadPin(movedKey)}
                {...(props.screenSightControl
                  ? { screenSightControl: props.screenSightControl }
                  : {})}
                {...(props.screenSightDebug ? { screenSightDebug: props.screenSightDebug } : {})}
              />
            )}
          </VoiceOrbPopover>
        ) : null}

        <VoiceOrbCueStack
          compact={compact}
          slot={cueSlot}
          micPausedReason={micPausedReason}
          visualLeft={visualLeft}
          safeLeftPx={safeBounds.left}
          safeRightInsetPx={safeRightInsetPx}
          unobstructedWidthPx={unobstructedWidthPx}
          {...(props.screenSightControl ? { screenSightControl: props.screenSightControl } : {})}
        />

        <div className="flex items-center gap-0.5 rounded-full bg-background/55 py-0.5 pr-1 pl-0.5 backdrop-blur-sm">
          <button
            type="button"
            data-voice-orbs-grip
            aria-label={gt`Move voice orbs (double-click to reset)`}
            onPointerDown={onGripDown}
            onPointerMove={onGripMove}
            onPointerUp={onGripUp}
            onPointerCancel={onGripUp}
            onDoubleClick={goHome}
            className="inline-flex h-8 w-4 cursor-grab touch-none items-center justify-center rounded-full text-muted-foreground opacity-40 transition-opacity group-hover/orbs:opacity-90 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
          >
            <GripVerticalIcon aria-hidden className="size-3.5" />
          </button>

          {/* Generous gaps so the mouth tails that reach past each shape never crowd the next orb. */}
          <div
            data-voice-orbs-row
            style={compact ? undefined : { gap: ORB_GAP_PX }}
            className={cn("flex items-center", compact ? "gap-3" : "max-sm:gap-4!")}
          >
            {sessionOrder.map((key) => (
              <ThreadOrb
                key={key}
                threadKey={key}
                appearance={appearances[key] ?? ORB_PRESET}
                crowded={sessionOrder.length > 1}
                compact={compact}
                expanded={shownKey === key}
                pinned={pinnedKey === key}
                recording={recorded?.key === key ? recorded.status : null}
                onHoverIn={() => hoverIn(key)}
                onHoverOut={hoverOut}
                onClick={() => handleOrbClick(key)}
              />
            ))}
          </div>
        </div>

        {/* Outside the row so they never change its width: the orbs stay centred while dragging. */}
        <div
          className={cn(
            "flex items-center gap-1",
            compact ? "ml-1" : "absolute top-1/2 left-full ml-1 -translate-y-1/2",
          )}
        >
          <button
            type="button"
            data-voice-orbs-controls
            aria-expanded={pinnedKey !== null}
            aria-label={pinnedKey !== null ? gt`Hide voice controls` : gt`Open voice controls`}
            onClick={() => (pinnedKey !== null ? close(pinnedKey) : pin(defaultCardKey))}
            className={cn(
              "inline-flex size-7 cursor-pointer items-center justify-center rounded-full text-muted-foreground opacity-0 ring-1 ring-border ring-inset transition-opacity group-hover/orbs:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring max-sm:opacity-70",
              pinnedKey !== null && "opacity-100 bg-accent/60 text-foreground",
            )}
          >
            <EllipsisIcon aria-hidden className="size-3.5" />
          </button>

          {canAddShownThread && shownThreadRef ? (
            <button
              type="button"
              data-voice-orbs-add
              aria-label={gt`Join voice on this thread`}
              onClick={(event) => {
                const key = joinThread({
                  threadRef: shownThreadRef,
                  title: shownShell?.title ?? gt`Untitled thread`,
                  focusMic: true,
                });
                noteHumanCall(event.nativeEvent, key);
              }}
              className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full text-muted-foreground opacity-0 ring-1 ring-border ring-inset transition-opacity group-hover/orbs:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring max-sm:opacity-70"
            >
              <PlusIcon aria-hidden className="size-3.5" />
            </button>
          ) : null}

          {moved ? (
            <button
              type="button"
              data-voice-orbs-reset
              aria-label={gt`Put voice orbs back above the composer`}
              onClick={goHome}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-muted-foreground opacity-0 transition-opacity group-hover/orbs:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-sm:opacity-70"
            >
              <RotateCcwIcon aria-hidden className="size-3" />
            </button>
          ) : null}
        </div>

        {captionSlot.mode !== "bottom-dock" ? (
          <VoiceSubtitle
            slot={captionSlot}
            {...(captionSlot.mode === "below-orb"
              ? {
                  left: edgeClampedLeftInBounds(
                    `min(28rem, ${unobstructedWidthPx}px)`,
                    visualLeft,
                    { leftPx: safeBounds.left, rightInsetPx: safeRightInsetPx },
                  ),
                  maxWidthPx: unobstructedWidthPx,
                }
              : {})}
            appearances={appearances}
          />
        ) : null}
      </div>
      {captionSlot.mode === "bottom-dock" ? (
        <VoiceSubtitle slot={captionSlot} appearances={appearances} />
      ) : null}
    </>
  );
}

/**
 * Unified compact status row near the voice orbs: combines `Paused · Typing`, minimal Screen Sight
 * status (zero FPS or telemetry numbers), the Screen captured chip, and Call Helper's confirmed
 * action cues onto one sleek horizontal row inside unobstructed pane bounds.
 */
function VoiceOrbCueStack(props: {
  readonly compact: boolean;
  readonly slot: VoiceOrbCueSlot;
  readonly micPausedReason: VoiceMicPausedReason;
  readonly visualLeft: string;
  readonly safeLeftPx: number;
  readonly safeRightInsetPx: number;
  readonly unobstructedWidthPx: number;
  readonly screenSightControl?: (
    action: ScreenSightV2ControlAction,
  ) => Promise<ScreenSightV2ControlResponse | null>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const sightV2 = useVoiceModeStore((s) => s.screenSightV2);
  const capture = useVoiceModeStore((s) => s.screenSightCapture);
  const helperCues = useVoiceModeStore((s) => s.helperActionCues);
  const clearHelperActionCue = useVoiceModeStore((s) => s.clearHelperActionCue);
  const sendSightControl = props.screenSightControl ?? controlScreenSight;
  const activeSight = sightV2 && sightV2.state !== "off" ? sightV2 : null;
  const typingPaused = props.micPausedReason === "typing";
  if (!typingPaused && !activeSight && !capture && helperCues.length === 0) return null;

  const sightLabel =
    activeSight?.state === "burst"
      ? gt`Sight · Capturing`
      : activeSight?.state === "paused_private"
        ? gt`Sight paused · Private`
        : activeSight?.state === "paused_user"
          ? gt`Sight paused`
          : gt`Sight`;
  const sightVariant =
    activeSight?.state === "burst"
      ? "info"
      : activeSight?.state === "paused_private"
        ? "warning"
        : "secondary";

  const count = capture?.markCount ?? 0;
  const captureLabel =
    count > 0
      ? gt`Screen captured · ${plural(
          { count },
          {
            one: part`${{ count }} mark`,
            other: part`${{ count }} marks`,
          },
        )}`
      : gt`Screen captured`;

  const side = props.slot.side;
  const rowMaxWidthPx = Math.min(672, Math.max(180, props.unobstructedWidthPx));
  const rowWidthCss = `min(${rowMaxWidthPx}px, calc(100vw - 1.5rem))`;
  const stackStyle =
    props.slot.side === "left"
      ? { maxWidth: `${props.slot.maxWidthPx}px` }
      : props.slot.side === "right"
        ? {
            left: `calc(100% + ${TRAILING_ROOM_PX}px)`,
            maxWidth: `${props.slot.maxWidthPx}px`,
          }
        : props.compact
          ? { maxWidth: `${rowMaxWidthPx}px` }
          : {
              left: edgeClampedLeftInBounds(rowWidthCss, props.visualLeft, {
                leftPx: props.safeLeftPx,
                rightInsetPx: props.safeRightInsetPx,
              }),
              width: rowWidthCss,
            };

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="false"
      data-voice-orb-cues
      data-voice-unified-status-row
      data-voice-orb-cues-side={side}
      style={stackStyle}
      className={cn(
        "pointer-events-none absolute z-0 flex flex-nowrap items-center gap-1 max-sm:flex-wrap",
        side === "above" && "bottom-full mb-1.5",
        side === "below" && "top-full mt-10",
        side === "left" && "top-1 right-full mr-2 justify-end",
        side === "right" && "top-1 justify-start",
        (side === "above" || side === "below") &&
          (props.compact ? "left-0 justify-start" : "justify-center"),
      )}
    >
      {typingPaused ? (
        <div
          data-voice-mic-paused="typing"
          className="pointer-events-none flex shrink-0 items-center overflow-hidden rounded-md bg-popover/95 shadow-sm ring-1 ring-border backdrop-blur-md"
        >
          <Badge variant="secondary" size="control" className="max-w-full">
            <KeyboardIcon aria-hidden />
            <span className="truncate">{gt`Paused · Typing`}</span>
          </Badge>
        </div>
      ) : null}
      {activeSight ? (
        <div
          data-screen-sight-sign={activeSight.state}
          className="pointer-events-auto flex shrink-0 items-center gap-0.5 overflow-hidden rounded-md bg-popover/95 pr-1 shadow-sm ring-1 ring-border backdrop-blur-md"
        >
          <Badge variant={sightVariant} size="control" className="max-w-full">
            {activeSight.state === "paused_private" ? (
              <ShieldAlertIcon aria-hidden />
            ) : activeSight.state === "paused_user" ? (
              <EyeOffIcon aria-hidden />
            ) : (
              <EyeIcon aria-hidden />
            )}
            <span className="truncate">{sightLabel}</span>
          </Badge>
          {activeSight.state === "paused_user" ? (
            <button
              type="button"
              data-screen-sight-control="resume"
              aria-label={gt`Resume Screen Sight`}
              onClick={() => void sendSightControl("resume")}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <PlayIcon aria-hidden className="size-2.5 fill-current" />
            </button>
          ) : activeSight.state !== "paused_private" ? (
            <button
              type="button"
              data-screen-sight-control="pause"
              aria-label={gt`Pause Screen Sight`}
              onClick={() => void sendSightControl("pause")}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <PauseIcon aria-hidden className="size-2.5" />
            </button>
          ) : null}
          <button
            type="button"
            data-screen-sight-control="stop"
            aria-label={gt`Stop Screen Sight`}
            onClick={() => void sendSightControl("stop")}
            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-destructive/15 hover:text-destructive focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <SquareIcon aria-hidden className="size-2.5 fill-current" />
          </button>
        </div>
      ) : null}
      {capture ? (
        <div
          key={`capture-${capture.id}`}
          data-screen-sight-captured={String(count)}
          className="pointer-events-none flex min-w-0 shrink-0 items-center overflow-hidden rounded-md bg-popover/95 shadow-sm ring-1 ring-border backdrop-blur-md"
        >
          <Badge variant="success" size="control" className="max-w-full">
            <CameraIcon aria-hidden />
            <span className="truncate">{captureLabel}</span>
          </Badge>
        </div>
      ) : null}
      {helperCues.map((cue) => {
        const verb =
          cue.kind === "started" ? gt`Started` : cue.kind === "queued" ? gt`Queued` : gt`Sent to`;
        const ref = cue.threadRef;
        const body =
          cue.kind === "readout" ? (
            <span className="min-w-0 truncate text-foreground">{cue.title}</span>
          ) : (
            <>
              {cue.kind === "started" ? (
                <PlusIcon aria-hidden />
              ) : cue.kind === "queued" ? (
                <ClockIcon aria-hidden />
              ) : (
                <ArrowUpRightIcon aria-hidden />
              )}
              <span className="shrink-0 font-semibold">{verb}</span>
              <span aria-hidden className="shrink-0 opacity-60">
                {" · "}
              </span>
              <span className="min-w-0 truncate text-foreground">{cue.title}</span>
            </>
          );
        return (
          <div
            key={`helper-${cue.id}`}
            data-voice-helper-cue={cue.kind}
            data-voice-helper-cue-fading={cue.fading ? "true" : undefined}
            className={cn(
              "flex min-w-0 shrink items-center overflow-hidden rounded-md bg-popover/95 shadow-sm ring-1 ring-border backdrop-blur-md",
              "animate-step-in transition-opacity duration-300 ease-out motion-reduce:animate-none",
              cue.fading ? "pointer-events-none opacity-0" : "opacity-100",
              ref && !cue.fading ? "pointer-events-auto" : "pointer-events-none",
            )}
          >
            {ref ? (
              <Badge
                variant="info"
                size="control"
                className="max-w-full transition-colors after:pointer-events-none hover:bg-info/15 dark:hover:bg-info/24"
                render={
                  <button
                    type="button"
                    aria-label={
                      cue.kind === "started"
                        ? gt`Started · ${{ title: cue.title }}, open thread`
                        : cue.kind === "queued"
                          ? gt`Queued · ${{ title: cue.title }}, open thread`
                          : gt`Sent to · ${{ title: cue.title }}, open thread`
                    }
                    onClick={() => {
                      clearHelperActionCue(cue.id);
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          resolveThreadOpenRoute(ref, readThreadShell(ref), false),
                        ),
                      });
                    }}
                  />
                }
              >
                {body}
              </Badge>
            ) : (
              <Badge variant="info" size="control" className="max-w-full">
                {body}
              </Badge>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface OrbButtonProps {
  /** The small row used when there is no room above the composer. */
  readonly compact?: boolean;
  /** Another orb is on screen, so the one holding the mic gets a ring. */
  readonly crowded: boolean;
  readonly expanded: boolean;
  readonly pinned: boolean;
  readonly onHoverIn: () => void;
  readonly onHoverOut: () => void;
  readonly onClick: () => void;
}

function OrbButton(
  props: OrbButtonProps & {
    readonly orbKey: string;
    readonly label: string;
    readonly micMuted?: boolean | undefined;
    readonly children: ReactNode;
  },
) {
  return (
    <button
      type="button"
      data-voice-orb-button={props.orbKey}
      data-orb-pinned={props.pinned ? "true" : "false"}
      data-orb-mic-muted={props.micMuted ? "true" : undefined}
      aria-label={props.label}
      aria-pressed={props.micMuted}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") props.onHoverIn();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") props.onHoverOut();
      }}
      onClick={props.onClick}
      className="relative inline-flex cursor-pointer items-center justify-center rounded-full transition-transform duration-200 hover:scale-105 active:scale-95 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
    >
      {props.children}
    </button>
  );
}

function ThreadOrb(
  props: OrbButtonProps & {
    readonly threadKey: string;
    readonly appearance: VoiceOrbAppearance;
    /** This orb carries the recording mark. */
    readonly recording: RecordingStatus | null;
  },
) {
  const gt = useGT();
  const session = useVoiceModeStore((s) => s.sessions[props.threadKey]);
  const micTarget = useVoiceModeStore((s) => s.micTargetKey === props.threadKey);
  const micMuted = useVoiceModeStore((s) => s.micMuted);
  const speakerMuted = useVoiceModeStore((s) => s.speakerMuted);
  const pttActive = useVoiceModeStore((s) => s.pttActive);
  const micPhase = useVoiceModeStore((s) => s.micPhase);
  const micLevel = useVoiceModeStore((s) => s.micLevel);
  const micError = useVoiceModeStore((s) => s.micError);
  const speaking = useVoiceModeStore((s) => s.speakingThreadKey === props.threadKey);
  const whisper = useVoiceModeStore((s) => s.speakingKind === "whisper");
  const helperSpeaking = useVoiceModeStore((s) => s.speakingHelper);
  const speakingLevel = useVoiceModeStore((s) => s.speakingLevel);
  const speakingTone = useVoiceModeStore((s) => s.speakingTone);
  const micTone = useVoiceModeStore((s) => s.micTone);
  const status = useThreadVoiceStatusLabel(props.threadKey);
  if (!session) return null;
  const micOff = !micTarget || micMuted;
  const view = threadOrbView({
    speaking,
    whisper,
    threadMuted: session.muted,
    speakerMuted,
    micTarget,
    micMuted,
    micPhase,
    pttActive,
    micLevel,
    phase: session.phase,
    hasError: Boolean(session.lastError || (micTarget && !micMuted && micError)),
  });
  return (
    <OrbButton
      {...props}
      orbKey={props.threadKey}
      micMuted={micOff}
      label={gt`${{ title: session.title }} voice: ${{ status }}`}
    >
      <VoiceOrbGlyph
        palette={props.appearance.palette}
        shape={props.appearance.shape}
        state={view.state}
        badge={view.badge}
        level={speaking ? speakingLevel : micTarget ? micLevel : 0}
        tone={speaking ? speakingTone : micTarget ? micTone : ORB_NEUTRAL_TONE}
        highlighted={props.crowded && !micOff}
        micOff={micOff}
        {...(props.compact ? { className: "h-9 w-11.5 max-sm:h-9 max-sm:w-11.5" } : {})}
      />
      {props.recording ? <RecordingBadge status={props.recording} /> : null}
      {speaking && helperSpeaking ? (
        <VoiceSpeakerDot
          helper
          className="absolute top-0.5 left-0.5 size-2 ring-2 ring-background"
        />
      ) : null}
    </OrbButton>
  );
}

type SubtitleKind = "speaking" | "whisper" | "live" | "status" | "error";

/** How long the caption says "Passed on to …" before it says who is working. */
const PASSED_ON_NOTE_MS = 2_500;

interface SubtitleSpeaker {
  readonly helper: boolean;
  readonly name: string;
}

function useVoiceSubtitle(
  speakingThreadKey: string | null,
  inline: boolean,
): {
  readonly kind: SubtitleKind;
  readonly text: string;
  readonly tentative?: string;
  /** On a call with the fast helper: who speaks, or who has the words. */
  readonly speaker?: SubtitleSpeaker;
  /** Status words that come before the speaker's name. */
  readonly lead?: string;
} | null {
  const gt = useGT();
  const speakingHelper = useVoiceModeStore((s) => s.speakingHelper);
  const speakingCall = useVoiceModeStore((s) =>
    speakingThreadKey === null ? undefined : s.sessions[speakingThreadKey],
  );
  const busyKey = useVoiceModeStore(
    (s) =>
      s.sessionOrder.find((key) => s.sessions[key]?.phase === "thinking") ??
      s.sessionOrder.find((key) => s.sessions[key]?.phase === "sending") ??
      null,
  );
  const busyCall = useVoiceModeStore((s) => (busyKey === null ? undefined : s.sessions[busyKey]));
  const handled = busyCall?.wordsHandled;
  const passedOnAt = handled?.to === "thread" ? (handled.atMs ?? null) : null;
  // The clock only moves when a hand-off note has to end; render stays pure.
  const [clock, setClock] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the short "Passed on" note once, at its time; nothing else re-renders the caption then
  useEffect(() => {
    if (passedOnAt === null) return;
    const left = passedOnAt + PASSED_ON_NOTE_MS - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => setClock(Date.now()), left);
    return () => clearTimeout(timer);
  }, [passedOnAt]);
  const speakingKind = useVoiceModeStore((s) => s.speakingKind);
  const speakingCaption = useVoiceModeStore((s) => s.speakingCaption);
  const micPhase = useVoiceModeStore((s) => s.micPhase);
  const pttActive = useVoiceModeStore((s) => s.pttActive);
  const micError = useVoiceModeStore((s) => s.micError);
  const liveTranscript = useVoiceModeStore((s) => s.liveTranscript);
  const liveTranscriptTentative = useVoiceModeStore((s) => s.liveTranscriptTentative);
  const hasSessions = useVoiceModeStore((s) => s.sessionOrder.length > 0);
  const stitchPending = useVoiceModeStore((s) => s.stitchPending);
  const threadWorking = useVoiceModeStore((s) =>
    s.sessionOrder.some((key) => s.sessions[key]?.phase === "thinking")
      ? "thinking"
      : s.sessionOrder.some((key) => s.sessions[key]?.phase === "sending")
        ? "sending"
        : null,
  );
  const threadError = useVoiceModeStore(
    (s) =>
      s.sessionOrder.map((key) => s.sessions[key]?.lastError).find((error) => Boolean(error)) ??
      null,
  );

  // A real spoken reply wins over a whisper of the agent's thinking.
  if (speakingThreadKey !== null && speakingCaption) {
    const named = speakingKind !== "whisper" && (speakingHelper || speakingCall?.wordsHandled);
    return {
      kind: speakingKind === "whisper" ? "whisper" : "speaking",
      text: speakingCaption,
      ...(named && speakingCall
        ? {
            speaker: speakingHelper
              ? { helper: true, name: gt`Fast helper` }
              : { helper: false, name: speakingCall.title },
          }
        : {}),
    };
  }
  const userTalking = micPhase === "speech-detected" || pttActive;
  if (busyCall && handled?.to === "helper" && !userTalking) {
    return {
      kind: "status",
      text: gt`is thinking…`,
      speaker: { helper: true, name: gt`Fast helper` },
    };
  }
  const liveWords = Boolean(liveTranscript.trim() || liveTranscriptTentative.trim());
  if (
    hasSessions &&
    liveWords &&
    (micPhase === "speech-detected" || micPhase === "processing" || pttActive || stitchPending)
  ) {
    return {
      kind: "live",
      text: rollingTail(liveTranscript, 110),
      tentative: rollingTail(liveTranscriptTentative, 60),
    };
  }
  // A pause mid-thought: the clip waits a moment in case the user keeps talking.
  if (hasSessions && stitchPending) return { kind: "status", text: gt`Holding pause…` };
  if (hasSessions && micPhase === "processing") return { kind: "status", text: gt`Sending…` };
  if (busyCall && handled?.to === "thread" && busyCall.phase === "thinking") {
    const thread = { helper: false, name: busyCall.title };
    if (passedOnAt !== null && clock < passedOnAt + PASSED_ON_NOTE_MS) {
      if (!handled.fastFailed) {
        return { kind: "status", lead: gt`Passed on to`, text: "", speaker: thread };
      }
      // The small row has no room for the title; the next line names the thread.
      return inline
        ? { kind: "status", text: gt`Could not answer · passed on` }
        : {
            kind: "status",
            lead: gt`Could not answer ·`,
            text: gt`has your words`,
            speaker: thread,
          };
    }
    return { kind: "status", text: gt`is working on it…`, speaker: thread };
  }
  if (threadWorking === "sending") return { kind: "status", text: gt`Sending…` };
  if (threadWorking === "thinking") return { kind: "status", text: gt`Working on it…` };
  const error = (hasSessions ? micError : null) || threadError;
  if (error) return { kind: "error", text: rollingTail(error, 90) };
  return null;
}

/** Live transcript inside the pill: stays crisp when short, and fades only the clipped left edge when overflowing. */
function RollingLiveText(props: { readonly text: string; readonly tentative?: string }) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- compares live text width against its container in layout so short captions render unmasked
  useLayoutEffect(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) return;
    const overflowing = content.scrollWidth > container.clientWidth + 1;
    if (overflowing) {
      const mask = "linear-gradient(90deg, transparent, black 12%, black 100%)";
      container.style.maskImage = mask;
      container.style.setProperty("-webkit-mask-image", mask);
    } else {
      container.style.maskImage = "";
      container.style.removeProperty("-webkit-mask-image");
    }
  });

  return (
    <span
      ref={containerRef}
      data-voice-live-rolling
      className="flex min-w-0 flex-row-reverse overflow-hidden"
    >
      <span ref={contentRef} className="shrink-0 whitespace-nowrap">
        {props.text}
        {props.tentative ? (
          <>
            {props.text ? " " : null}
            <span className="text-muted-foreground italic">{props.tentative}</span>
          </>
        ) : null}
      </span>
    </span>
  );
}

/** The single-line caption pill: rolling speech, spoken reply, or quiet status. */
function VoiceSubtitle(props: {
  readonly left?: string;
  readonly maxWidthPx?: number;
  readonly slot: VoiceCaptionSlot;
  readonly appearances: Readonly<Record<string, VoiceOrbAppearance>>;
}) {
  const speakerKey = useVoiceModeStore((s) => s.speakingThreadKey);
  const compactInline =
    props.slot.mode === "inline" ||
    props.slot.mode === "side-left" ||
    props.slot.mode === "side-right";
  const subtitle = useVoiceSubtitle(speakerKey, compactInline);
  if (!subtitle) return null;
  if (subtitle.kind === "speaking" || subtitle.kind === "whisper") {
    const palette = speakerKey ? props.appearances[speakerKey]?.palette : undefined;
    return (
      <VoiceSpeakerCaption
        kind={subtitle.kind}
        text={subtitle.text}
        speakerKey={speakerKey}
        palette={palette ?? ORB_PRESET.palette}
        slot={props.slot}
        trailingRoomPx={TRAILING_ROOM_PX}
        speaker={subtitle.speaker ?? null}
      />
    );
  }
  const rolling = subtitle.kind === "live";
  const bottomDockBounds =
    props.slot.mode === "bottom-dock" &&
    props.slot.boundsLeftPx !== undefined &&
    props.slot.boundsRightPx !== undefined
      ? {
          left: Math.max(8, Math.round(props.slot.boundsLeftPx)),
          right: Math.max(168, Math.round(props.slot.boundsRightPx)),
        }
      : null;
  const bottomDockWidthCss = bottomDockBounds
    ? `min(28rem, ${Math.max(160, bottomDockBounds.right - bottomDockBounds.left)}px)`
    : BOTTOM_DOCK_WIDTH;
  const slotStyle =
    props.slot.mode === "below-orb"
      ? {
          left: props.left,
          ...(props.maxWidthPx !== undefined
            ? { width: `min(28rem, ${Math.max(160, props.maxWidthPx)}px)` }
            : {}),
        }
      : props.slot.mode === "side-right"
        ? {
            left: `calc(100% + ${TRAILING_ROOM_PX}px)`,
            maxWidth: `${props.slot.maxWidthPx}px`,
          }
        : props.slot.mode === "side-left"
          ? { maxWidth: `${props.slot.maxWidthPx}px` }
          : props.slot.mode === "bottom-dock"
            ? {
                bottom: `calc(${props.slot.bottomPx}px + env(safe-area-inset-bottom, 0px))`,
                width: bottomDockWidthCss,
                ...(props.slot.centerX != null
                  ? {
                      left: bottomDockBounds
                        ? `clamp(calc(${bottomDockWidthCss} / 2 + ${bottomDockBounds.left}px), ${props.slot.centerX}px, calc(${bottomDockBounds.right}px - ${bottomDockWidthCss} / 2))`
                        : `clamp(calc(${BOTTOM_DOCK_WIDTH} / 2 + 0.75rem), ${props.slot.centerX}px, calc(100vw - ${BOTTOM_DOCK_WIDTH} / 2 - 0.75rem))`,
                    }
                  : bottomDockBounds
                    ? {
                        left: `${Math.round((bottomDockBounds.left + bottomDockBounds.right) / 2)}px`,
                      }
                    : {}),
              }
            : undefined;
  return (
    <p
      data-voice-subtitle={subtitle.kind}
      data-voice-caption-slot={props.slot.mode}
      data-voice-live-transcript={subtitle.kind === "live" ? "true" : undefined}
      style={slotStyle}
      className={cn(
        "pointer-events-none flex overflow-hidden text-sm leading-6",
        props.slot.mode === "below-orb" &&
          "absolute top-full mt-1 w-[min(28rem,calc(100vw-2rem))] justify-center",
        props.slot.mode === "inline" && "ml-1 w-80 min-w-0 shrink items-center",
        props.slot.mode === "side-right" && "absolute top-1/2 -translate-y-1/2 items-center",
        props.slot.mode === "side-left" &&
          "absolute top-1/2 right-full mr-2 -translate-y-1/2 items-center justify-end",
        props.slot.mode === "bottom-dock" &&
          "fixed left-1/2 z-110 w-[min(28rem,calc(100vw-1.5rem))] -translate-x-1/2 justify-center",
      )}
    >
      <span
        data-voice-caption-pill
        className={cn(
          "inline-flex h-7 max-w-full items-center gap-1 overflow-hidden rounded-full border border-border/70 bg-popover/95 px-2.5 py-0.5 whitespace-nowrap shadow-sm backdrop-blur-sm",
          subtitle.kind === "live" && "text-foreground",
          subtitle.kind === "status" && "text-muted-foreground",
          subtitle.kind === "error" && "text-destructive",
        )}
      >
        {subtitle.speaker ? (
          <>
            <VoiceSpeakerDot helper={subtitle.speaker.helper} className="shrink-0" />
            {/* The spaces are not laid out in the flex row; they keep the words apart for screen readers. */}
            {subtitle.lead ? (
              <>
                <span className="min-w-0 truncate">{subtitle.lead}</span>{" "}
              </>
            ) : null}
            {/* The title gives up its room first, so the failure and the action stay readable. */}
            <span className="max-w-32 min-w-10 shrink-[9999] truncate font-medium text-foreground">
              {subtitle.speaker.name}
            </span>
            {subtitle.text ? (
              <>
                {" "}
                <span className="min-w-0 truncate">{subtitle.text}</span>
              </>
            ) : null}
          </>
        ) : rolling ? (
          <RollingLiveText
            text={subtitle.text}
            {...(subtitle.tentative ? { tentative: subtitle.tentative } : {})}
          />
        ) : (
          <span className="min-w-0 truncate">{subtitle.text}</span>
        )}
      </span>
    </p>
  );
}
