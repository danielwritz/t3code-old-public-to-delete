// Fork-only: the floating Voice Orbs, mounted at the root `_chat` layout: one draggable orb per call, just above the
// composer (voiceOrbPlacement.ts), with a one-line caption. Clicking an orb mutes or unmutes that call; a muted orb
// turns grey. Hover raises a small card (Mute, Hang up); the … button pins the full card.
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CameraIcon,
  ClockIcon,
  EllipsisIcon,
  EyeIcon,
  EyeOffIcon,
  GripVerticalIcon,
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
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { everythingDraftTarget, useEverythingThread } from "~/components/chat/duetEverything";
import { observeResize } from "~/lib/observeResize";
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
import { useVoiceOrbAnchor } from "./useVoiceOrbAnchor";
import {
  ORB_SUBTITLE_ROOM_PX,
  edgeClampedLeftAt,
  fallbackOrbPlacement,
  placeOrbs,
  type OrbPlacement,
} from "./voiceOrbPlacement";

const HOVER_OPEN_MS = 220;
const HOVER_GRACE_MS = 220;
const SUBTITLE_WIDTH = "min(28rem, calc(100vw - 2rem))";
/** Height of the full orb row (h-14 orbs plus padding); the small row is measured instead. */
const ORB_ROW_PX = 60;
/** Room kept right of the orb row for the controls, join and reset buttons. */
const TRAILING_ROOM_PX = 100;
const CUE_SIDE_MIN_PX = 180;
const CUE_MAX_WIDTH_PX = 352;
const CUE_EDGE_PAD_PX = 8;
const DESIGN_AREA_SELECTOR = "[data-design-area]";
const BOTTOM_DOCK_WIDTH = "min(28rem, calc(100vw - 1.5rem))";

interface DesignAreaLayout {
  readonly open: boolean;
  readonly footerTop: number | null;
  readonly centerX: number | null;
}

const CLOSED_DESIGN_AREA: DesignAreaLayout = {
  open: false,
  footerTop: null,
  centerX: null,
};

function findDesignAreaFooterTop(area: HTMLElement, areaRect: DOMRect): number | null {
  const explicit = area.querySelector<HTMLElement>("[data-design-area-footer], footer");
  if (explicit) {
    const rect = explicit.getBoundingClientRect();
    if (rect.height > 0) return Math.round(rect.top);
  }
  // Real DesignArea renders its optional footer (Previous / Next / Submit answer / Dismiss)
  // as the last non-fixed direct child (`shrink-0`, bottom-aligned inside `<section data-design-area>`).
  for (let i = area.children.length - 1; i >= 0; i -= 1) {
    const child = area.children[i];
    if (!(child instanceof HTMLElement)) continue;
    const style = getComputedStyle(child);
    if (style.position === "fixed" || style.display === "none") continue;
    const rect = child.getBoundingClientRect();
    if (rect.height <= 0) continue;
    const isFooterRow =
      style.flexGrow === "0" &&
      rect.top > areaRect.top + areaRect.height * 0.45 &&
      rect.bottom >= areaRect.bottom - 48;
    return isFooterRow ? Math.round(rect.top) : null;
  }
  return null;
}

function measureDesignAreaLayout(): DesignAreaLayout {
  if (typeof document === "undefined") return CLOSED_DESIGN_AREA;
  const area = document.querySelector<HTMLElement>(DESIGN_AREA_SELECTOR);
  if (!area) return CLOSED_DESIGN_AREA;
  const rect = area.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return { open: true, footerTop: null, centerX: null };
  }
  return {
    open: true,
    footerTop: findDesignAreaFooterTop(area, rect),
    centerX: Math.round((rect.left + rect.right) / 2),
  };
}

function sameDesignAreaLayout(a: DesignAreaLayout, b: DesignAreaLayout): boolean {
  return a.open === b.open && a.footerTop === b.footerTop && a.centerX === b.centerX;
}

let designAreaSnapshot: DesignAreaLayout = CLOSED_DESIGN_AREA;
let designAreaSubscribers = 0;

function rememberDesignArea(next: DesignAreaLayout): boolean {
  if (sameDesignAreaLayout(designAreaSnapshot, next)) return false;
  designAreaSnapshot = next;
  return true;
}

function getDesignAreaSnapshot(): DesignAreaLayout {
  if (designAreaSubscribers === 0) rememberDesignArea(measureDesignAreaLayout());
  return designAreaSnapshot;
}

function subscribeDesignArea(onChange: () => void): () => void {
  if (typeof document === "undefined" || !document.body) return () => {};
  designAreaSubscribers += 1;
  let frame = 0;
  let watchedArea: HTMLElement | null = null;
  let stopResize = () => {};
  const areaChildren = new MutationObserver(schedule);

  const watch = () => {
    const area = document.querySelector<HTMLElement>(DESIGN_AREA_SELECTOR);
    if (area === watchedArea) return;
    watchedArea = area;
    stopResize();
    areaChildren.disconnect();
    if (area) {
      stopResize = observeResize([area], schedule);
      areaChildren.observe(area, { childList: true });
    } else {
      stopResize = () => {};
    }
  };

  const run = () => {
    frame = 0;
    watch();
    if (rememberDesignArea(measureDesignAreaLayout())) onChange();
  };

  function schedule() {
    if (frame === 0) frame = requestAnimationFrame(run);
  }

  const discovery = new MutationObserver(schedule);
  discovery.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("resize", schedule);
  run();

  return () => {
    designAreaSubscribers -= 1;
    cancelAnimationFrame(frame);
    stopResize();
    areaChildren.disconnect();
    discovery.disconnect();
    window.removeEventListener("resize", schedule);
  };
}

function getDisabledDesignAreaSnapshot(): DesignAreaLayout {
  return CLOSED_DESIGN_AREA;
}

function subscribeDisabledDesignArea(): () => void {
  return () => {};
}

function useDesignAreaLayout(enabled: boolean): DesignAreaLayout {
  return useSyncExternalStore(
    enabled ? subscribeDesignArea : subscribeDisabledDesignArea,
    enabled ? getDesignAreaSnapshot : getDisabledDesignAreaSnapshot,
  );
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
  readonly origin: { readonly x: number; readonly y: number };
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
}

export function VoiceOrbCluster(
  props: {
    readonly screenSightControl?: (
      action: ScreenSightV2ControlAction,
    ) => Promise<ScreenSightV2ControlResponse | null>;
    readonly screenSightDebug?: () => Promise<ScreenSightV2DebugResponse | null>;
  } = {},
) {
  const gt = useGT();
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

  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [threadPin, setThreadPin] = useState<string | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  /** Where the cluster was when a drag began; a dragged cluster stays there whatever the composer does. */
  const [heldPlacement, setHeldPlacement] = useState<OrbPlacement | null>(null);
  const [placement, setPlacement] = useState<"above" | "below">("above");
  const [cueSlot, setCueSlot] = useState<VoiceOrbCueSlot>({ side: "above" });
  const [sideRoom, setSideRoom] = useState<{
    readonly leftRoomPx: number;
    readonly rightRoomPx: number;
  } | null>(null);
  const [cardMaxPx, setCardMaxPx] = useState<number | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragStart = useRef<DragStart | null>(null);
  const clusterRef = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window resize listener and hover timer held while mounted; a resize could strand a dragged cluster off screen
  useEffect(() => {
    let lastWidth = window.innerWidth;
    let lastHeight = window.innerHeight;
    const onResize = () => {
      if (window.innerWidth === lastWidth && window.innerHeight === lastHeight) return;
      lastWidth = window.innerWidth;
      lastHeight = window.innerHeight;
      setOffset({ x: 0, y: 0 });
      setHeldPlacement(null);
      setPlacement("above");
      setCueSlot({ side: "above" });
      setSideRoom(null);
      setCardMaxPx(null);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      clearTimeout(hoverTimer.current);
    };
  }, []);

  const anchor = useVoiceOrbAnchor(sessionOrder.length > 0);
  const designArea = useDesignAreaLayout(sessionOrder.length > 0);
  const hasActiveCues = useVoiceModeStore(
    (s) =>
      (s.screenSightV2 !== null && s.screenSightV2.state !== "off") ||
      s.screenSightCapture !== null ||
      s.helperActionCues.length > 0,
  );
  const recorded = useRecordedCall();

  if (sessionOrder.length === 0) return null;

  const autoPlacement =
    anchor === null
      ? fallbackOrbPlacement({ width: window.innerWidth, height: window.innerHeight })
      : placeOrbs({ anchor, viewportHeight: window.innerHeight, rowHeight: ORB_ROW_PX });
  const spot = heldPlacement ?? autoPlacement;
  const compact = spot.mode === "compact";
  const spotLeft = spot.mode === "above" ? spot.centerX : spot.left;
  // The full row is centred on its `left` by a -50% translate; the small row starts there.
  const visualLeft = `${spotLeft + offset.x}px${spot.mode === "above" ? " - 50%" : ""}`;
  // The small row's caption shrinks to what is left of the window, so the controls stay on screen.
  const compactMaxWidth = compact
    ? `calc(100vw - ${spotLeft + offset.x + CAPTION_EDGE_PX}px)`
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
    event.currentTarget.setPointerCapture(event.pointerId);
    if (heldPlacement === null) setHeldPlacement(autoPlacement);
    const rect = clusterRef.current.getBoundingClientRect();
    dragStart.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      origin: offset,
      rect: {
        left: rect.left,
        top: rect.top,
        right: rect.right + TRAILING_ROOM_PX,
        bottom: rect.bottom + ORB_SUBTITLE_ROOM_PX,
      },
    };
  };
  const onGripMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = dragStart.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const { dx, dy } = clampDragDelta({
      rect: start.rect,
      dx: event.clientX - start.x,
      dy: event.clientY - start.y,
      viewport,
    });
    const top = start.rect.top + dy;
    const bottom = start.rect.bottom + dy;
    const below = top < viewport.height * 0.45;
    const nextPlacement = below ? "below" : "above";
    const leftRoomPx = start.rect.left + dx - CUE_EDGE_PAD_PX;
    const rightRoomPx = viewport.width - (start.rect.right + dx) - CUE_EDGE_PAD_PX;
    setOffset({ x: start.origin.x + dx, y: start.origin.y + dy });
    setPlacement(nextPlacement);
    setSideRoom({ leftRoomPx, rightRoomPx });
    setCueSlot(
      placeOrbCues({
        placement: nextPlacement,
        leftRoomPx,
        rightRoomPx,
      }),
    );
    setCardMaxPx(Math.max(160, Math.round(below ? viewport.height - bottom - 16 : top - 16)));
  };
  const onGripUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (dragStart.current?.pointerId !== event.pointerId) return;
    dragStart.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };
  const goHome = () => {
    setOffset({ x: 0, y: 0 });
    setHeldPlacement(null);
    setPlacement("above");
    setCueSlot({ side: "above" });
    setSideRoom(null);
    setCardMaxPx(null);
  };
  const moved = offset.x !== 0 || offset.y !== 0;
  // Keeps a card that opens above the orbs on screen when they sit high over a tall question box.
  const autoCardMaxPx = Math.max(160, window.innerHeight - spot.bottom - ORB_ROW_PX - 16);
  const estimatedRowPx = compact ? 40 : ORB_ROW_PX;
  const orbTopPx = window.innerHeight - spot.bottom - estimatedRowPx + offset.y;
  const effectivePlacement: "above" | "below" =
    placement === "below" || (designArea.open && orbTopPx < window.innerHeight * 0.45)
      ? "below"
      : "above";
  const occupiedCueSide =
    hasActiveCues && (cueSlot.side === "left" || cueSlot.side === "right") ? cueSlot.side : null;
  const bottomDockPx = computeBottomDockBottomPx({
    viewportHeight: window.innerHeight,
    designAreaOpen: designArea.open,
    designAreaFooterTop: designArea.footerTop,
    composerStackTop: anchor?.stackTop ?? null,
  });
  const captionSlot = placeVoiceCaption({
    compact,
    placement: effectivePlacement,
    designAreaOpen: designArea.open,
    leftRoomPx: sideRoom?.leftRoomPx ?? 0,
    rightRoomPx: sideRoom?.rightRoomPx ?? 0,
    occupiedSide: occupiedCueSide,
    viewportWidth: window.innerWidth,
    bottomPx: bottomDockPx,
    centerX: designArea.open ? designArea.centerX : null,
  });

  return (
    <>
      <div
        ref={clusterRef}
        role="group"
        aria-label={gt`Voice orbs`}
        data-voice-orbs
        data-voice-orbs-offset={`${Math.round(offset.x)},${Math.round(offset.y)}`}
        data-voice-orbs-placement={spot.mode}
        data-voice-orbs-held={heldPlacement === null ? undefined : "true"}
        style={{
          bottom: `${spot.bottom}px`,
          left: `${spotLeft}px`,
          transform: `translate(${offset.x}px, ${offset.y}px)`,
          ...(compactMaxWidth ? { maxWidth: compactMaxWidth } : {}),
        }}
        className={cn(
          "group/orbs fixed z-110 [-webkit-app-region:no-drag]",
          spot.mode === "above" && "-translate-x-1/2",
          compact && "flex items-center",
          // Glides when the composer stack changes height; a drag moves `transform`, so it follows the pointer.
          "transition-[left,bottom] duration-200 ease-out motion-reduce:transition-none",
        )}
      >
        {shownKey !== null ? (
          <VoiceOrbPopover
            key={shownKey}
            orbKey={shownKey}
            label={gt`Voice card`}
            placement={placement}
            left={edgeClampedLeftAt(miniCard ? ORB_MINI_CARD_WIDTH : ORB_CARD_WIDTH, visualLeft)}
            maxHeightPx={cardMaxPx ?? (heldPlacement === null ? autoCardMaxPx : null)}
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
              ? { left: edgeClampedLeftAt(SUBTITLE_WIDTH, visualLeft) }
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
 * Shared short-lived confirmation and quiet Sight state area near the voice orbs: houses the
 * minimal Screen Sight sign (zero FPS or telemetry numbers), the Screen captured pill, and
 * Call Helper's confirmed start/send cues in one stack so they never overlap each other or
 * header/composer controls.
 */
function VoiceOrbCueStack(props: {
  readonly compact: boolean;
  readonly slot: VoiceOrbCueSlot;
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
  if (!activeSight && !capture && helperCues.length === 0) return null;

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
  const stackStyle =
    props.slot.side === "left"
      ? { maxWidth: `${props.slot.maxWidthPx}px` }
      : props.slot.side === "right"
        ? {
            left: `calc(100% + ${TRAILING_ROOM_PX}px)`,
            maxWidth: `${props.slot.maxWidthPx}px`,
          }
        : undefined;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="false"
      data-voice-orb-cues
      data-voice-orb-cues-side={side}
      style={stackStyle}
      className={cn(
        "pointer-events-none absolute z-0 flex flex-col gap-1",
        side === "above" && "bottom-full mb-1.5 max-w-[min(22rem,calc(100vw-1.5rem))]",
        side === "below" && "top-full mt-10 max-w-[min(22rem,calc(100vw-1.5rem))]",
        side === "left" && "top-1 right-full mr-2 items-end",
        side === "right" && "top-1 items-start",
        (side === "above" || side === "below") &&
          (props.compact ? "left-0 items-start" : "left-1/2 -translate-x-1/2 items-center"),
      )}
    >
      {activeSight ? (
        <div
          data-screen-sight-sign={activeSight.state}
          className="pointer-events-auto flex max-w-full items-center gap-0.5 overflow-hidden rounded-md bg-popover/95 pr-1 shadow-sm ring-1 ring-border backdrop-blur-md"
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
          className="pointer-events-none flex max-w-full items-center overflow-hidden rounded-md bg-popover/95 shadow-sm ring-1 ring-border backdrop-blur-md"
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
              "flex max-w-full items-center overflow-hidden rounded-md bg-popover/95 shadow-sm ring-1 ring-border backdrop-blur-md",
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
  const slotStyle =
    props.slot.mode === "below-orb"
      ? { left: props.left }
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
                ...(props.slot.centerX != null
                  ? {
                      left: `clamp(calc(${BOTTOM_DOCK_WIDTH} / 2 + 0.75rem), ${props.slot.centerX}px, calc(100vw - ${BOTTOM_DOCK_WIDTH} / 2 - 0.75rem))`,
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
