import { describe, expect, it } from "vite-plus/test";

import {
  BOTTOM_DOCK_GAP_PX,
  BOTTOM_DOCK_MIN_PX,
  captionKeptLength,
  captionPlacement,
  computeBottomDockBottomPx,
  placeVoiceCaption,
  tickerRightTarget,
  tickerStep,
} from "./voiceCaptionStyle";

describe("caption ticker", () => {
  it("centres short text and parks long text's newest word inside the right fade", () => {
    // 210 px wide, fade zone 28% = 58.8 px.
    expect(tickerRightTarget({ widthPx: 210, textPx: 100 })).toBe(155);
    expect(tickerRightTarget({ widthPx: 210, textPx: 400 })).toBeCloseTo(210 - 58.8 * 0.4, 6);
    // The long target does not depend on the text, so trimming old words never moves it.
    expect(tickerRightTarget({ widthPx: 210, textPx: 600 })).toBe(
      tickerRightTarget({ widthPx: 210, textPx: 400 }),
    );
  });

  it("finds the words already shown when a caption grows or rolls", () => {
    expect(captionKeptLength("Hello there", "Hello there, friend")).toBe(11);
    expect(captionKeptLength("quotes and the Monday", "and the Monday carrier")).toBe(14);
    expect(captionKeptLength("Hello there", "Something else entirely")).toBe(-1);
    expect(captionKeptLength("", "Hello")).toBe(-1);
  });

  it("glides at least 40 px/s and faster for a bigger gap, never overshooting", () => {
    expect(tickerStep(0, 1, 1000)).toBe(1);
    expect(tickerStep(0, 10, 100)).toBeCloseTo(4, 6);
    expect(tickerStep(0, 100, 100)).toBeCloseTo(22, 6);
    expect(tickerStep(100, 0, 100)).toBeCloseTo(78, 6);
  });

  it("centres the caption under the orb and keeps it 8 px inside the window", () => {
    expect(captionPlacement({ orbCenterX: 640, clusterLeft: 500, viewportWidth: 1280 })).toEqual({
      left: 35,
      width: 210,
    });
    expect(captionPlacement({ orbCenterX: 20, clusterLeft: 0, viewportWidth: 390 }).left).toBe(8);
    expect(captionPlacement({ orbCenterX: 385, clusterLeft: 0, viewportWidth: 390 }).left).toBe(
      390 - 8 - 210,
    );
    expect(captionPlacement({ orbCenterX: 100, clusterLeft: 0, viewportWidth: 200 }).width).toBe(
      184,
    );
    // Respects unobstructed bounds (e.g., expanded 260px left sidebar & 360px right panel)
    const bounded = captionPlacement({
      orbCenterX: 290,
      clusterLeft: 260,
      viewportWidth: 1280,
      bounds: { left: 272, right: 908 },
    });
    expect(bounded.left + 260).toBeGreaterThanOrEqual(272);
    expect(bounded.left + 260 + bounded.width).toBeLessThanOrEqual(908);
    // Negative case: orb near right panel boundary is clamped left so caption never spills over panel
    const rightClamped = captionPlacement({
      orbCenterX: 900,
      clusterLeft: 800,
      viewportWidth: 1280,
      bounds: { left: 272, right: 908 },
    });
    expect(rightClamped.left + 800 + rightClamped.width).toBeLessThanOrEqual(908);
  });
});

describe("placeVoiceCaption", () => {
  it("keeps below-orb and compact inline placement when the orb sits in the lower half", () => {
    expect(
      placeVoiceCaption({
        compact: false,
        placement: "above",
        designAreaOpen: false,
        leftRoomPx: 500,
        rightRoomPx: 500,
      }),
    ).toEqual({ mode: "below-orb" });

    expect(
      placeVoiceCaption({
        compact: true,
        placement: "above",
        designAreaOpen: true,
        leftRoomPx: 500,
        rightRoomPx: 500,
      }),
    ).toEqual({ mode: "inline" });
  });

  it("docks inline beside a top-bar orb with room, avoids occupied cue sides, and uses bottom-dock when tight or over Design Area", () => {
    // Wide top bar without Design Area: docks beside the orb on the right.
    expect(
      placeVoiceCaption({
        compact: false,
        placement: "below",
        designAreaOpen: false,
        leftRoomPx: 420,
        rightRoomPx: 300,
        occupiedSide: "left",
      }),
    ).toEqual({ mode: "side-right", maxWidthPx: 300 });

    // Right side occupied or tight -> falls back to left side.
    expect(
      placeVoiceCaption({
        compact: false,
        placement: "below",
        designAreaOpen: false,
        leftRoomPx: 320,
        rightRoomPx: 120,
      }),
    ).toEqual({ mode: "side-left", maxWidthPx: 312 });

    // Open Design Area -> always bottom-dock even with plenty of horizontal room.
    expect(
      placeVoiceCaption({
        compact: false,
        placement: "below",
        designAreaOpen: true,
        leftRoomPx: 500,
        rightRoomPx: 500,
        bottomPx: 76,
        centerX: 430,
      }),
    ).toEqual({ mode: "bottom-dock", bottomPx: 76, centerX: 430 });

    // Phone viewport (< 640px) -> bottom-dock above composer even if one side has 180px.
    expect(
      placeVoiceCaption({
        compact: true,
        placement: "below",
        designAreaOpen: false,
        leftRoomPx: 180,
        rightRoomPx: 80,
        viewportWidth: 390,
        bottomPx: 132,
      }),
    ).toEqual({ mode: "bottom-dock", bottomPx: 132 });
  });
});

describe("computeBottomDockBottomPx", () => {
  it("clears Design Area footer on desktop and phone and ignores hidden composer behind Design Area", () => {
    expect(
      computeBottomDockBottomPx({
        viewportHeight: 844,
        designAreaOpen: true,
        designAreaFooterTop: 776,
        composerStackTop: 650,
      }),
    ).toBe(844 - 776 + BOTTOM_DOCK_GAP_PX);

    expect(
      computeBottomDockBottomPx({
        viewportHeight: 800,
        designAreaOpen: true,
        designAreaFooterTop: null,
        composerStackTop: 660,
      }),
    ).toBe(BOTTOM_DOCK_MIN_PX);
  });

  it("clears the chat composer when Design Area is closed and caps degenerate obstacles", () => {
    expect(
      computeBottomDockBottomPx({
        viewportHeight: 844,
        designAreaOpen: false,
        designAreaFooterTop: null,
        composerStackTop: 720,
      }),
    ).toBe(844 - 720 + BOTTOM_DOCK_GAP_PX);

    expect(
      computeBottomDockBottomPx({
        viewportHeight: 844,
        designAreaOpen: false,
        designAreaFooterTop: null,
        composerStackTop: null,
      }),
    ).toBe(BOTTOM_DOCK_MIN_PX);

    // Extremely tall obstacle cannot push the bottom-dock pill back into the top header bar.
    expect(
      computeBottomDockBottomPx({
        viewportHeight: 800,
        designAreaOpen: false,
        designAreaFooterTop: null,
        composerStackTop: 100,
      }),
    ).toBe(400);
  });
});
