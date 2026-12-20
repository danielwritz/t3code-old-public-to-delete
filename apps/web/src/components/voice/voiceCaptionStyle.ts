// The caption and orb helpers share one preset. Replace VOICE_CAPTION_EXPORT to update both.
import {
  ORB_PALETTES,
  ORB_SHAPE_KINDS,
  type VoiceOrbPalette,
  type VoiceOrbShape,
} from "../../voice-mode/voiceOrbAppearance";

/** The Design Lab export, verbatim. */
export const VOICE_CAPTION_EXPORT = {
  anchor: "speaking-orb",
  springGlide: false,
  maxWidthPx: 210,
  fade: {
    curve: "sigmoid",
    inPointPct: 28,
    stops: [
      [0, 0],
      [7, 0.18],
      [14, 0.55],
      [21, 0.88],
      [28, 1],
    ],
    opticalBlurPx: 0,
  },
  reveal: "ticker",
  karaoke: false,
  glow: false,
  accent: { style: "tint", thicknessPx: 2, opacity: 0.85, gapPx: 6 },
  orbs: {
    preset: "Amber Hexagon · Cyan Squircle · Violet Diamond",
    sizePx: 48,
    spacingPx: 28,
    boil: "5 fps, 0.5×",
    waveStrokePx: 3,
  },
} as const;

/** Space kept between the caption and the window edge, px. */
export const CAPTION_EDGE_PX = 8;
/** Height of the caption box: a 22px line plus 22px padding (VoiceSpeakerCaption). */
export const CAPTION_BOX_PX = 44;

/** Opacity stops, [percent from the left, alpha], mirrored onto the right side. */
export function mirroredFadeStops(
  stops: ReadonlyArray<readonly [number, number]>,
): ReadonlyArray<readonly [number, number]> {
  const right = stops
    .slice()
    .reverse()
    .map(([at, alpha]) => [100 - at, alpha] as const);
  return [...stops, ...right];
}

function percent(value: number): string {
  return `${Number(value.toFixed(2))}%`;
}

/** The CSS mask for the caption: the Lab's sigmoid feather on both sides, no blur. */
export function captionMaskImage(
  stops: ReadonlyArray<readonly [number, number]> = VOICE_CAPTION_EXPORT.fade.stops,
): string {
  const parts = mirroredFadeStops(stops).map(([at, alpha]) => {
    if (alpha <= 0) return `transparent ${percent(at)}`;
    if (alpha >= 1) return `#000 ${percent(at)}`;
    return `rgba(0,0,0,${Number(alpha.toFixed(3))}) ${percent(at)}`;
  });
  return `linear-gradient(90deg, ${parts.join(", ")})`;
}

/** Reads the Lab's boil text, e.g. "5 fps, 0.5×", as frames per second and strength. */
export function parseBoil(text: string): { readonly fps: number; readonly strength: number } {
  const match = /([\d.]+)\s*fps\s*,\s*([\d.]+)\s*[×x]/i.exec(text);
  if (!match) throw new Error(`Unreadable boil setting: ${text}`);
  return { fps: Number(match[1]), strength: Number(match[2]) };
}

/** Reads the Lab's orb preset, e.g. "Amber Hexagon · Cyan Squircle", into colours and shapes. */
export function parseOrbPreset(
  text: string,
): ReadonlyArray<{ readonly palette: VoiceOrbPalette; readonly shape: VoiceOrbShape }> {
  return text.split("·").map((entry) => {
    const [palette, shape] = entry.trim().toLowerCase().split(/\s+/);
    if (!ORB_PALETTES.includes(palette as VoiceOrbPalette)) {
      throw new Error(`Unknown orb colour in preset: ${entry}`);
    }
    if (!ORB_SHAPE_KINDS.includes(shape as VoiceOrbShape)) {
      throw new Error(`Unknown orb shape in preset: ${entry}`);
    }
    return { palette: palette as VoiceOrbPalette, shape: shape as VoiceOrbShape };
  });
}

/** Orbs 1, 2, 3… on "auto" wear these looks in order. */
export const ORB_PRESET_ORDER = parseOrbPreset(VOICE_CAPTION_EXPORT.orbs.preset);
export const CAPTION_BOIL = parseBoil(VOICE_CAPTION_EXPORT.orbs.boil);

/**
 * Where the ticker wants the track's RIGHT edge, in px from the caption's left edge. Centred while
 * the text fits; once longer, the newest word sits just inside the right fade. Measuring from the
 * right edge means trimming old words from the front never moves what is on screen.
 */
export function tickerRightTarget(input: {
  readonly widthPx: number;
  readonly textPx: number;
  readonly fadePct?: number;
}): number {
  const { widthPx, textPx } = input;
  const zone = ((input.fadePct ?? VOICE_CAPTION_EXPORT.fade.inPointPct) / 100) * widthPx;
  return textPx <= widthPx - zone * 0.8 ? (widthPx + textPx) / 2 : widthPx - zone * 0.4;
}

/**
 * How many characters at the start of `next` were already on screen at the end of `prev`, or -1
 * when `next` is a new caption. A rolling caption drops words at the front and adds them at the
 * back; only the added words should glide in.
 */
export function captionKeptLength(prev: string, next: string): number {
  if (!prev) return -1;
  for (let start = 0; start < prev.length; start++) {
    const tail = prev.slice(start);
    if (tail.length < Math.min(prev.length, 12)) break;
    if (next.startsWith(tail)) return tail.length;
  }
  return -1;
}

/** One frame of the ticker's glide: at least 40 px/s, faster the further it has to go. */
export function tickerStep(current: number, target: number, dtMs: number): number {
  const diff = target - current;
  const step = Math.max(40, Math.abs(diff) * 2.2) * (dtMs / 1000);
  return current + Math.max(-step, Math.min(step, diff));
}

/** Caption's CSS left (inside the cluster) and width, centred under the speaking orb and clamped inside unobstructed bounds. */
export function captionPlacement(input: {
  readonly orbCenterX: number;
  readonly clusterLeft: number;
  readonly viewportWidth: number;
  readonly maxWidthPx?: number;
  readonly bounds?: { readonly left: number; readonly right: number };
}): { readonly left: number; readonly width: number } {
  const minLeft = Math.max(CAPTION_EDGE_PX, Math.round(input.bounds?.left ?? CAPTION_EDGE_PX));
  const maxRight = Math.min(
    input.viewportWidth - CAPTION_EDGE_PX,
    Math.round(input.bounds?.right ?? input.viewportWidth - CAPTION_EDGE_PX),
  );
  const available = Math.max(80, maxRight - minLeft);
  const width = Math.min(input.maxWidthPx ?? VOICE_CAPTION_EXPORT.maxWidthPx, available);
  const center = Math.max(minLeft + width / 2, Math.min(maxRight - width / 2, input.orbCenterX));
  return { left: center - width / 2 - input.clusterLeft, width };
}

/** Minimum horizontal space beside a top-bar orb to dock a single-line caption inline. */
const CAPTION_SIDE_MIN_PX = 160;
/** Maximum horizontal width for an inline side caption beside a top-bar orb. */
const CAPTION_SIDE_MAX_PX = 360;
/** Horizontal gap between the orb row and a left-side caption pill. */
const CAPTION_SIDE_GAP_PX = 8;
/** Minimum bottom clearance for a bottom-docked caption pill, px. */
export const BOTTOM_DOCK_MIN_PX = 12;
/** Vertical gap kept between a bottom-docked caption pill and the footer or composer below it, px. */
export const BOTTOM_DOCK_GAP_PX = 8;

export type VoiceCaptionSlot =
  | { readonly mode: "below-orb" }
  | { readonly mode: "inline" }
  | { readonly mode: "side-left"; readonly maxWidthPx: number }
  | { readonly mode: "side-right"; readonly maxWidthPx: number }
  | {
      readonly mode: "bottom-dock";
      readonly bottomPx: number;
      readonly centerX?: number | null;
      readonly boundsLeftPx?: number;
      readonly boundsRightPx?: number;
    };

/**
 * Computes the bottom clearance (px from viewport bottom, before safe-area inset) for a
 * bottom-docked caption pill so it sits cleanly above Design Area's footer or the chat composer.
 */
export function computeBottomDockBottomPx(input: {
  readonly viewportHeight: number;
  readonly designAreaOpen: boolean;
  readonly designAreaFooterTop: number | null;
  readonly composerStackTop: number | null;
}): number {
  const obstacleTop = input.designAreaOpen ? input.designAreaFooterTop : input.composerStackTop;
  if (obstacleTop === null || !Number.isFinite(obstacleTop)) {
    return BOTTOM_DOCK_MIN_PX;
  }
  const clearance = Math.round(input.viewportHeight - obstacleTop + BOTTOM_DOCK_GAP_PX);
  const maxClearance = Math.max(BOTTOM_DOCK_MIN_PX, Math.round(input.viewportHeight * 0.5));
  return Math.max(BOTTOM_DOCK_MIN_PX, Math.min(maxClearance, clearance));
}

/**
 * Picks where the voice caption sits so it never drops over Design Area's header/subtitle or
 * a thread header when the orb sits in the top bar.
 */
/** Minimum viewport width to dock a caption inline beside a top-bar orb (phones use bottom-dock). */
const CAPTION_SIDE_VIEWPORT_MIN_PX = 640;

export function placeVoiceCaption(input: {
  readonly compact: boolean;
  readonly placement: "above" | "below";
  readonly designAreaOpen: boolean;
  readonly leftRoomPx: number;
  readonly rightRoomPx: number;
  readonly occupiedSide?: "left" | "right" | null;
  readonly viewportWidth?: number;
  readonly bottomPx?: number;
  readonly centerX?: number | null;
  readonly boundsLeftPx?: number;
  readonly boundsRightPx?: number;
}): VoiceCaptionSlot {
  if (input.placement === "above") {
    return input.compact ? { mode: "inline" } : { mode: "below-orb" };
  }
  const bottomDock: VoiceCaptionSlot = {
    mode: "bottom-dock",
    bottomPx: input.bottomPx ?? BOTTOM_DOCK_MIN_PX,
    ...(input.centerX != null ? { centerX: input.centerX } : {}),
    ...(input.boundsLeftPx !== undefined ? { boundsLeftPx: input.boundsLeftPx } : {}),
    ...(input.boundsRightPx !== undefined ? { boundsRightPx: input.boundsRightPx } : {}),
  };
  if (
    input.designAreaOpen ||
    (input.viewportWidth !== undefined && input.viewportWidth < CAPTION_SIDE_VIEWPORT_MIN_PX)
  ) {
    return bottomDock;
  }
  const left = Math.floor(Math.max(0, input.leftRoomPx - CAPTION_SIDE_GAP_PX));
  const right = Math.floor(Math.max(0, input.rightRoomPx));
  const canRight = input.occupiedSide !== "right" && right >= CAPTION_SIDE_MIN_PX;
  const canLeft = input.occupiedSide !== "left" && left >= CAPTION_SIDE_MIN_PX;
  if (canRight) {
    return { mode: "side-right", maxWidthPx: Math.min(CAPTION_SIDE_MAX_PX, right) };
  }
  if (canLeft) {
    return { mode: "side-left", maxWidthPx: Math.min(CAPTION_SIDE_MAX_PX, left) };
  }
  return bottomDock;
}
