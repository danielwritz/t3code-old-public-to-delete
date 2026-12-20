// Fork-only: where the Voice Orbs sit. Pure maths over rectangles the dock measures from T3's chat pane
// plus magnetic snap zones, obstacle-aware safe bounds, persistence, and resize re-clamping.
import { CAPTION_BOX_PX } from "./voiceCaptionStyle";

/** What the dock measured from the chat pane, in viewport pixels. */
export interface OrbAnchor {
  /** Top of everything stacked on the composer: question box, approval cards, banners, scroll-to-end. */
  readonly stackTop: number;
  /** Left and right edges of the composer stack, which T3 centres in the chat pane. */
  readonly stackLeft: number;
  readonly stackRight: number;
  /** Top of the chat pane's free area (under its header). */
  readonly paneTop: number;
}

export interface ViewportRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** Measured layout obstacles so the voice dock, cues, and captions never cover sidebars or action bars. */
export interface OrbObstacles {
  readonly designArea: ViewportRect | null;
  readonly designAreaFooterTop: number | null;
  readonly rightPanel: ViewportRect | null;
  readonly chatHeader: ViewportRect | null;
  readonly leftSidebar: ViewportRect | null;
}

export const EMPTY_ORB_OBSTACLES: OrbObstacles = {
  designArea: null,
  designAreaFooterTop: null,
  rightPanel: null,
  chatHeader: null,
  leftSidebar: null,
};

/** Unobstructed viewport box (px) inside which the dock, status pill, and captions stay. */
export interface SafeBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export type OrbPlacement =
  | {
      /** Centred over the composer stack, subtitle under the orbs. */
      readonly mode: "above";
      readonly centerX: number;
      /** CSS `bottom` of the cluster box (the orb row), from the viewport's bottom edge. */
      readonly bottom: number;
    }
  | {
      /** No room above the stack: a small row on the stack's top-left edge. */
      readonly mode: "compact";
      readonly left: number;
      readonly bottom: number;
    };

/** Four clean magnetic snap slots around T3's layout. */
export type VoiceDockSlot =
  | "composer-dock"
  | "bottom-right-rail"
  | "top-right-utility"
  | "bottom-left-rail";

export const VOICE_DOCK_SLOTS: ReadonlyArray<VoiceDockSlot> = [
  "composer-dock",
  "bottom-right-rail",
  "top-right-utility",
  "bottom-left-rail",
];

export interface VoiceDockOffset {
  readonly x: number;
  readonly y: number;
}

export interface PersistedVoiceDockPlacement {
  readonly slot: VoiceDockSlot;
  readonly fineOffset: VoiceDockOffset;
}

export interface MagneticSlotTarget {
  readonly slot: VoiceDockSlot;
  readonly placement: OrbPlacement;
  /** Visual center of the orb row in viewport coordinates, used for snap distance and drop-zone hints. */
  readonly centerX: number;
  readonly centerY: number;
  /** Whether popovers/captions should open below the orbs in this slot. */
  readonly openDirection: "above" | "below";
}

export const VOICE_DOCK_STORAGE_KEY = "t3code:voice-dock-placement:v1";

/** Gap between the subtitle line and the top of the composer stack. */
export const ORB_STACK_GAP_PX = 8;
/** Room under the orb row for the speaker caption, the tallest line that hangs there. */
export const ORB_SUBTITLE_ROOM_PX = CAPTION_BOX_PX;
/** Free timeline the orbs leave above themselves before they give up and shrink. */
const ORB_MIN_TIMELINE_PX = 96;
/** Below this pane width the full cluster covers most of the timeline, so the small row is used. */
const ORB_COMPACT_BELOW_WIDTH_PX = 480;
/** Inset of the small row from the stack's left edge, past the composer's rounded corner. */
export const ORB_COMPACT_INSET_PX = 12;
/** Default distance (px) within which releasing a drag snaps dead-centre into a magnetic zone. */
export const MAGNETIC_SNAP_RADIUS_PX = 128;
/** Minimum inset from viewport/obstacle edges, px. */
export const SAFE_EDGE_MARGIN_PX = 12;
/** Default bottom breathing room for rail slots when no footer/composer sits underneath. */
const RAIL_BOTTOM_PAD_PX = 20;
/** Default half-width assumed for a single orb cluster when not yet measured. */
const DEFAULT_CLUSTER_HALF_WIDTH_PX = 52;
/** Default trailing room for the hover controls right of the orb row. */
const DEFAULT_TRAILING_ROOM_PX = 100;
/** Minimum top clearance under the window title bar when no chat header is mounted. */
const FALLBACK_HEADER_BOTTOM_PX = 48;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function isVoiceDockSlot(value: unknown): value is VoiceDockSlot {
  return (
    value === "composer-dock" ||
    value === "bottom-right-rail" ||
    value === "top-right-utility" ||
    value === "bottom-left-rail"
  );
}

/** Loads a previously persisted `{ slot, fineOffset }` from storage, ignoring malformed entries. */
export function loadPersistedVoiceDockPlacement(
  storage?: Pick<Storage, "getItem"> | null,
): PersistedVoiceDockPlacement | null {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (!store) return null;
    const raw = store.getItem(VOICE_DOCK_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (!isVoiceDockSlot(record.slot)) return null;
    const fine = record.fineOffset;
    if (!fine || typeof fine !== "object") return null;
    const x = Number((fine as Record<string, unknown>).x);
    const y = Number((fine as Record<string, unknown>).y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return {
      slot: record.slot,
      fineOffset: { x: Math.round(x), y: Math.round(y) },
    };
  } catch {
    return null;
  }
}

/** Persists `{ slot, fineOffset }` (or clears it when `null`). */
export function savePersistedVoiceDockPlacement(
  placement: PersistedVoiceDockPlacement | null,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (!store) return;
    if (placement === null) {
      store.removeItem(VOICE_DOCK_STORAGE_KEY);
      return;
    }
    store.setItem(
      VOICE_DOCK_STORAGE_KEY,
      JSON.stringify({
        slot: placement.slot,
        fineOffset: {
          x: Math.round(placement.fineOffset.x),
          y: Math.round(placement.fineOffset.y),
        },
      }),
    );
  } catch {
    // Storage quota or private browsing; keep placement in memory.
  }
}

/**
 * Computes unobstructed viewport bounds by trimming out the expanded left sidebar, open right
 * panel, and top chat header so the voice bar, unified status row, and captions never spill over them.
 */
export function computeSafeBounds(input: {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly obstacles?: OrbObstacles;
}): SafeBounds {
  const { viewport } = input;
  const obstacles = input.obstacles ?? EMPTY_ORB_OBSTACLES;
  const edge = viewport.width < 640 ? 8 : SAFE_EDGE_MARGIN_PX;

  let left = edge;
  if (
    obstacles.leftSidebar &&
    obstacles.leftSidebar.right > edge &&
    obstacles.leftSidebar.right < viewport.width - 180
  ) {
    left = Math.max(edge, Math.round(obstacles.leftSidebar.right) + edge);
  }

  let right = viewport.width - edge;
  if (
    obstacles.rightPanel &&
    obstacles.rightPanel.left > left + 180 &&
    obstacles.rightPanel.left < viewport.width - edge
  ) {
    right = Math.min(right, Math.round(obstacles.rightPanel.left) - edge);
  }

  let top = Math.max(edge, FALLBACK_HEADER_BOTTOM_PX + 8);
  if (
    obstacles.chatHeader &&
    obstacles.chatHeader.bottom > edge &&
    obstacles.chatHeader.bottom < viewport.height * 0.35
  ) {
    top = Math.max(edge, Math.round(obstacles.chatHeader.bottom) + 8);
  }

  const bottom = Math.max(top + 80, viewport.height - edge);
  if (right - left < 120) {
    return { left: edge, top, right: Math.max(edge + 120, viewport.width - edge), bottom };
  }
  return { left, top, right, bottom };
}

/** Picks the automatic home slot when the user has not dragged the voice bar manually. */
export function resolveDefaultDockSlot(input: {
  readonly pathname?: string | null;
  readonly designAreaOpen: boolean;
  readonly hasComposerAnchor: boolean;
}): VoiceDockSlot {
  if (input.designAreaOpen) return "bottom-right-rail";
  if (input.pathname && /^\/tasks(?:\/|$)/i.test(input.pathname)) {
    return "bottom-right-rail";
  }
  return "composer-dock";
}

export function placeOrbs(input: {
  readonly anchor: OrbAnchor;
  readonly viewportHeight: number;
  /** Height of the full orb row. */
  readonly rowHeight: number;
}): OrbPlacement {
  const { anchor, viewportHeight, rowHeight } = input;
  const bottom = viewportHeight - anchor.stackTop + ORB_STACK_GAP_PX;
  const needed = rowHeight + ORB_SUBTITLE_ROOM_PX + ORB_STACK_GAP_PX + ORB_MIN_TIMELINE_PX;
  const roomy =
    anchor.stackTop - anchor.paneTop >= needed &&
    anchor.stackRight - anchor.stackLeft >= ORB_COMPACT_BELOW_WIDTH_PX;
  if (roomy) {
    return {
      mode: "above",
      centerX: Math.round((anchor.stackLeft + anchor.stackRight) / 2),
      bottom: Math.round(bottom + ORB_SUBTITLE_ROOM_PX),
    };
  }
  return {
    mode: "compact",
    left: Math.round(anchor.stackLeft + ORB_COMPACT_INSET_PX),
    bottom: Math.round(bottom),
  };
}

/** The spot the orbs had before the dock could measure a composer (e.g. outside a thread). */
export function fallbackOrbPlacement(viewport: {
  readonly width: number;
  readonly height: number;
}): OrbPlacement {
  return { mode: "above", centerX: Math.round(viewport.width / 2), bottom: 160 };
}

function slotVisualCenter(
  placement: OrbPlacement,
  viewportHeight: number,
  rowHeight: number,
  clusterHalfWidth: number,
): { readonly centerX: number; readonly centerY: number } {
  const centerX =
    placement.mode === "above" ? placement.centerX : placement.left + clusterHalfWidth;
  const centerY = viewportHeight - placement.bottom - Math.round(rowHeight / 2);
  return { centerX: Math.round(centerX), centerY: Math.round(centerY) };
}

/**
 * Computes exact anchor coordinates for all 4 magnetic snap slots, avoiding sidebars, headers,
 * right panels, and Design Area footer/action buttons.
 */
export function computeMagneticSlotTargets(input: {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly anchor: OrbAnchor | null;
  readonly obstacles?: OrbObstacles;
  readonly rowHeight: number;
  readonly clusterHalfWidthPx?: number;
  readonly trailingRoomPx?: number;
}): Readonly<Record<VoiceDockSlot, MagneticSlotTarget>> {
  const { viewport, anchor, rowHeight } = input;
  const obstacles = input.obstacles ?? EMPTY_ORB_OBSTACLES;
  const safe = computeSafeBounds({ viewport, obstacles });
  const halfW = input.clusterHalfWidthPx ?? DEFAULT_CLUSTER_HALF_WIDTH_PX;
  const trailing = input.trailingRoomPx ?? DEFAULT_TRAILING_ROOM_PX;

  const minCenterX = Math.round(safe.left + halfW);
  const maxCenterX = Math.max(minCenterX, Math.round(safe.right - halfW - trailing));
  const fullViewportMaxCenterX = Math.max(
    SAFE_EDGE_MARGIN_PX + halfW,
    Math.round(viewport.width - SAFE_EDGE_MARGIN_PX - halfW - trailing),
  );

  // 1. composer-dock: above composer stack inside unobstructed chat column (or fallback centered).
  let composerPlacement: OrbPlacement;
  if (anchor !== null) {
    const raw = placeOrbs({ anchor, viewportHeight: viewport.height, rowHeight });
    composerPlacement =
      raw.mode === "above"
        ? {
            mode: "above",
            centerX: Math.round(clamp(raw.centerX, minCenterX, maxCenterX)),
            bottom: raw.bottom,
          }
        : {
            mode: "compact",
            left: Math.round(
              clamp(raw.left, safe.left, Math.max(safe.left, safe.right - halfW * 2)),
            ),
            bottom: raw.bottom,
          };
  } else {
    const fb = fallbackOrbPlacement(viewport);
    composerPlacement =
      fb.mode === "above"
        ? {
            mode: "above",
            centerX: Math.round(clamp(fb.centerX, minCenterX, maxCenterX)),
            bottom: fb.bottom,
          }
        : fb;
  }

  // Shared bottom clearance for bottom rail slots so they clear Design Area footer & composer.
  const designFooterClearBottom =
    obstacles.designArea && obstacles.designAreaFooterTop !== null
      ? Math.round(
          viewport.height - obstacles.designAreaFooterTop + ORB_STACK_GAP_PX + ORB_SUBTITLE_ROOM_PX,
        )
      : null;

  // 2. bottom-right-rail: avoids Design Area buttons and never floats mid-screen.
  let bottomRightCenterX = maxCenterX;
  let bottomRightBottom = RAIL_BOTTOM_PAD_PX + ORB_SUBTITLE_ROOM_PX;
  if (obstacles.designArea) {
    const roomRightOfDesign = viewport.width - obstacles.designArea.right;
    if (roomRightOfDesign >= halfW * 2 + trailing + 24) {
      // Side-by-side Design Area on desktop: dock cleanly in the unobstructed right rail beside it!
      const railMinX = Math.round(obstacles.designArea.right + SAFE_EDGE_MARGIN_PX + halfW);
      bottomRightCenterX = Math.round(
        clamp(fullViewportMaxCenterX, railMinX, Math.max(railMinX, fullViewportMaxCenterX)),
      );
      if (anchor !== null && anchor.stackRight > obstacles.designArea.right) {
        bottomRightBottom = Math.max(
          bottomRightBottom,
          Math.round(viewport.height - anchor.stackTop + ORB_STACK_GAP_PX + ORB_SUBTITLE_ROOM_PX),
        );
      }
    } else {
      // Full-width Design Area: dock neatly on the right above Design Area's footer action row.
      bottomRightCenterX = fullViewportMaxCenterX;
      if (designFooterClearBottom !== null) {
        bottomRightBottom = Math.max(bottomRightBottom, designFooterClearBottom);
      }
    }
  } else if (anchor !== null) {
    const overlapsComposerX =
      bottomRightCenterX + halfW > anchor.stackLeft &&
      bottomRightCenterX - halfW < anchor.stackRight;
    if (overlapsComposerX) {
      bottomRightBottom = Math.max(
        bottomRightBottom,
        Math.round(viewport.height - anchor.stackTop + ORB_STACK_GAP_PX + ORB_SUBTITLE_ROOM_PX),
      );
    }
  }
  const bottomRightPlacement: OrbPlacement = {
    mode: "above",
    centerX: Math.round(bottomRightCenterX),
    bottom: Math.round(
      clamp(bottomRightBottom, ORB_SUBTITLE_ROOM_PX + 8, viewport.height - rowHeight - safe.top),
    ),
  };

  // 3. top-right-utility: tucked cleanly below header controls without covering title bar.
  const topRightCenterX =
    obstacles.designArea && viewport.width - obstacles.designArea.right >= halfW * 2 + trailing + 24
      ? fullViewportMaxCenterX
      : maxCenterX;
  const topRightTop = Math.max(safe.top, FALLBACK_HEADER_BOTTOM_PX + 8);
  const topRightBottom = Math.round(
    clamp(
      viewport.height - topRightTop - rowHeight,
      ORB_SUBTITLE_ROOM_PX + 12,
      viewport.height - rowHeight - 8,
    ),
  );
  const topRightPlacement: OrbPlacement = {
    mode: "above",
    centerX: Math.round(topRightCenterX),
    bottom: topRightBottom,
  };

  // 4. bottom-left-rail: tucked cleanly in bottom-left safe area, clear of left sidebar & footer.
  let bottomLeftBottom = RAIL_BOTTOM_PAD_PX + ORB_SUBTITLE_ROOM_PX;
  if (designFooterClearBottom !== null) {
    bottomLeftBottom = Math.max(bottomLeftBottom, designFooterClearBottom);
  } else if (anchor !== null) {
    const overlapsComposerX =
      minCenterX + halfW > anchor.stackLeft && minCenterX - halfW < anchor.stackRight;
    if (overlapsComposerX) {
      bottomLeftBottom = Math.max(
        bottomLeftBottom,
        Math.round(viewport.height - anchor.stackTop + ORB_STACK_GAP_PX + ORB_SUBTITLE_ROOM_PX),
      );
    }
  }
  const bottomLeftPlacement: OrbPlacement = {
    mode: "above",
    centerX: minCenterX,
    bottom: Math.round(
      clamp(bottomLeftBottom, ORB_SUBTITLE_ROOM_PX + 8, viewport.height - rowHeight - safe.top),
    ),
  };

  const makeTarget = (slot: VoiceDockSlot, placement: OrbPlacement): MagneticSlotTarget => {
    const { centerX, centerY } = slotVisualCenter(placement, viewport.height, rowHeight, halfW);
    return {
      slot,
      placement,
      centerX,
      centerY,
      openDirection: centerY < viewport.height * 0.45 ? "below" : "above",
    };
  };

  return {
    "composer-dock": makeTarget("composer-dock", composerPlacement),
    "bottom-right-rail": makeTarget("bottom-right-rail", bottomRightPlacement),
    "top-right-utility": makeTarget("top-right-utility", topRightPlacement),
    "bottom-left-rail": makeTarget("bottom-left-rail", bottomLeftPlacement),
  };
}

/**
 * Resolves the nearest magnetic slot for a dragged center coordinate. When released within
 * `snapRadiusPx` of the nearest zone, snaps dead-centre (`fineOffset = { x: 0, y: 0 }`) unless
 * snapping would pull an orb dropped outside `[data-design-area]` onto Design Area controls.
 * Otherwise anchors to the nearest zone with the residual `fineOffset` so resizes stay relative.
 */
export function resolveMagneticSnap(input: {
  readonly dropCenterX: number;
  readonly dropCenterY: number;
  readonly targets: Readonly<Record<VoiceDockSlot, MagneticSlotTarget>>;
  readonly obstacles?: OrbObstacles;
  readonly snapRadiusPx?: number;
}): {
  readonly slot: VoiceDockSlot;
  readonly snapped: boolean;
  readonly fineOffset: VoiceDockOffset;
  readonly distancePx: number;
} {
  const snapRadius = input.snapRadiusPx ?? MAGNETIC_SNAP_RADIUS_PX;
  let bestSlot: VoiceDockSlot = VOICE_DOCK_SLOTS[0]!;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const slot of VOICE_DOCK_SLOTS) {
    const target = input.targets[slot];
    const dist = Math.hypot(input.dropCenterX - target.centerX, input.dropCenterY - target.centerY);
    if (dist < bestDist) {
      bestDist = dist;
      bestSlot = slot;
    }
  }

  const chosen = input.targets[bestSlot];
  const designArea = input.obstacles?.designArea ?? null;
  const pointInDesignArea = (x: number, y: number) =>
    designArea !== null &&
    x >= designArea.left &&
    x <= designArea.right &&
    y >= designArea.top &&
    y <= designArea.bottom;
  const wouldPullIntoDesignArea =
    designArea !== null &&
    !pointInDesignArea(input.dropCenterX, input.dropCenterY) &&
    pointInDesignArea(chosen.centerX, chosen.centerY);

  if (bestDist <= snapRadius && !wouldPullIntoDesignArea) {
    return {
      slot: bestSlot,
      snapped: true,
      fineOffset: { x: 0, y: 0 },
      distancePx: Math.round(bestDist),
    };
  }
  return {
    slot: bestSlot,
    snapped: false,
    fineOffset: {
      x: Math.round(input.dropCenterX - chosen.centerX),
      y: Math.round(input.dropCenterY - chosen.centerY),
    },
    distancePx: Math.round(bestDist),
  };
}

/**
 * Re-clamps a persisted `fineOffset` on `window.resize` so user placement stays intact and on-screen
 * instead of being wiped back to default.
 */
export function reclampFineOffsetOnResize(input: {
  readonly target: MagneticSlotTarget;
  readonly fineOffset: VoiceDockOffset;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly clusterWidthPx: number;
  readonly rowHeight: number;
  readonly trailingRoomPx?: number;
  readonly marginPx?: number;
}): VoiceDockOffset {
  const { target, fineOffset, viewport, clusterWidthPx, rowHeight } = input;
  const trailing = input.trailingRoomPx ?? DEFAULT_TRAILING_ROOM_PX;
  const margin = input.marginPx ?? 8;

  if (fineOffset.x === 0 && fineOffset.y === 0) {
    return { x: 0, y: 0 };
  }

  const baseLeft =
    target.placement.mode === "above"
      ? target.placement.centerX - clusterWidthPx / 2
      : target.placement.left;
  const baseRight = baseLeft + clusterWidthPx + trailing;
  const baseBottom = viewport.height - target.placement.bottom + ORB_SUBTITLE_ROOM_PX;
  const baseTop = viewport.height - target.placement.bottom - rowHeight;

  const minX = margin - baseLeft;
  const maxX = viewport.width - margin - baseRight;
  const minY = margin - baseTop;
  const maxY = viewport.height - margin - baseBottom;

  const clampedX = minX <= maxX ? clamp(fineOffset.x, minX, maxX) : (minX + maxX) / 2;
  const clampedY = minY <= maxY ? clamp(fineOffset.y, minY, maxY) : (minY + maxY) / 2;

  return {
    x: Math.round(clampedX),
    y: Math.round(clampedY),
  };
}

/**
 * Keeps a floating element `widthCss` wide fully on screen while it stays centred on the cluster, whose
 * on-screen left edge is the CSS length `clusterLeftCss` (`50%` there is half the cluster's width).
 * Returns a CSS `left` for an element inside the cluster.
 */
export function edgeClampedLeftAt(widthCss: string, clusterLeftCss: string): string {
  const left = `(${clusterLeftCss})`;
  return `calc(clamp(0.5rem, calc(${left} + 50% - ${widthCss} / 2), calc(100vw - ${widthCss} - 0.5rem)) - ${left})`;
}

/**
 * Same as `edgeClampedLeftAt`, but clamps inside unobstructed horizontal bounds (`leftPx` to
 * `viewportWidth - rightInsetPx`) so popovers, status pills, and captions never spill across a sidebar.
 */
export function edgeClampedLeftInBounds(
  widthCss: string,
  clusterLeftCss: string,
  bounds: { readonly leftPx: number; readonly rightInsetPx: number },
): string {
  const left = `(${clusterLeftCss})`;
  const minLeft = `${Math.max(8, Math.round(bounds.leftPx))}px`;
  const rightInset = `${Math.max(8, Math.round(bounds.rightInsetPx))}px`;
  return `calc(clamp(${minLeft}, calc(${left} + 50% - ${widthCss} / 2), calc(100vw - ${widthCss} - ${rightInset})) - ${left})`;
}
