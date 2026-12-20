import { describe, expect, it } from "vite-plus/test";

import { CAPTION_BOX_PX } from "./voiceCaptionStyle";
import {
  EMPTY_ORB_OBSTACLES,
  MAGNETIC_SNAP_RADIUS_PX,
  ORB_COMPACT_INSET_PX,
  ORB_STACK_GAP_PX,
  ORB_SUBTITLE_ROOM_PX,
  VOICE_DOCK_SLOTS,
  VOICE_DOCK_STORAGE_KEY,
  computeMagneticSlotTargets,
  computeSafeBounds,
  edgeClampedLeftInBounds,
  loadPersistedVoiceDockPlacement,
  placeOrbs,
  reclampFineOffsetOnResize,
  resolveDefaultDockSlot,
  resolveMagneticSnap,
  savePersistedVoiceDockPlacement,
} from "./voiceOrbPlacement";

const viewportHeight = 900;
const rowHeight = 60;

describe("placeOrbs", () => {
  it("sits just above the composer stack, subtitle included, centred on the stack", () => {
    const placement = placeOrbs({
      anchor: { stackTop: 700, stackLeft: 300, stackRight: 1100, paneTop: 50 },
      viewportHeight,
      rowHeight,
    });
    expect(placement).toEqual({
      mode: "above",
      centerX: 700,
      bottom: viewportHeight - 700 + ORB_STACK_GAP_PX + ORB_SUBTITLE_ROOM_PX,
    });
    // The speaker caption hanging under the row ends above the stack, never over a request card.
    expect(placement.bottom - CAPTION_BOX_PX).toBeGreaterThanOrEqual(
      viewportHeight - 700 + ORB_STACK_GAP_PX,
    );
  });

  it("follows the stack up when a question box makes it taller", () => {
    const short = placeOrbs({
      anchor: { stackTop: 700, stackLeft: 0, stackRight: 800, paneTop: 50 },
      viewportHeight,
      rowHeight,
    });
    const tall = placeOrbs({
      anchor: { stackTop: 420, stackLeft: 0, stackRight: 800, paneTop: 50 },
      viewportHeight,
      rowHeight,
    });
    expect(tall.mode).toBe("above");
    expect(tall.bottom - short.bottom).toBe(280);
  });

  it("shrinks to a small row on the stack's left edge when there is no room above it", () => {
    expect(
      placeOrbs({
        anchor: { stackTop: 200, stackLeft: 40, stackRight: 840, paneTop: 50 },
        viewportHeight,
        rowHeight,
      }),
    ).toEqual({
      mode: "compact",
      left: 40 + ORB_COMPACT_INSET_PX,
      bottom: viewportHeight - 200 + ORB_STACK_GAP_PX,
    });
  });

  it("uses the small row when the chat pane is phone-narrow", () => {
    expect(
      placeOrbs({
        anchor: { stackTop: 700, stackLeft: 0, stackRight: 390, paneTop: 50 },
        viewportHeight,
        rowHeight,
      }).mode,
    ).toBe("compact");
  });
});

describe("magnetic dock slots & obstacle avoidance", () => {
  it("picks bottom-right-rail on /tasks and when Design Area is open, and composer-dock in chat", () => {
    expect(
      resolveDefaultDockSlot({
        pathname: "/tasks",
        designAreaOpen: false,
        hasComposerAnchor: false,
      }),
    ).toBe("bottom-right-rail");
    expect(
      resolveDefaultDockSlot({
        pathname: "/tasks/triage",
        designAreaOpen: false,
        hasComposerAnchor: false,
      }),
    ).toBe("bottom-right-rail");
    expect(
      resolveDefaultDockSlot({
        pathname: "/env-garden/thread-porch-lamp",
        designAreaOpen: true,
        hasComposerAnchor: true,
      }),
    ).toBe("bottom-right-rail");
    // Negative cases: normal chat route without Design Area stays on composer-dock
    expect(
      resolveDefaultDockSlot({
        pathname: "/env-garden/thread-porch-lamp",
        designAreaOpen: false,
        hasComposerAnchor: true,
      }),
    ).toBe("composer-dock");
    expect(
      resolveDefaultDockSlot({
        pathname: "/settings",
        designAreaOpen: false,
        hasComposerAnchor: false,
      }),
    ).toBe("composer-dock");
  });

  it("trims left sidebar, right panel, and chat header out of safe bounds", () => {
    const bounds = computeSafeBounds({
      viewport: { width: 1440, height: 900 },
      obstacles: {
        ...EMPTY_ORB_OBSTACLES,
        leftSidebar: { left: 0, top: 0, right: 260, bottom: 900 },
        rightPanel: { left: 1080, top: 48, right: 1440, bottom: 900 },
        chatHeader: { left: 260, top: 0, right: 1080, bottom: 52 },
      },
    });
    expect(bounds.left).toBe(272);
    expect(bounds.right).toBe(1068);
    expect(bounds.top).toBe(60);
    expect(bounds.bottom).toBe(888);
  });

  it("places all 4 magnetic slots inside unobstructed bounds and clears Design Area footer buttons", () => {
    const viewport = { width: 1280, height: 800 };
    const obstacles = {
      designArea: { left: 0, top: 48, right: 920, bottom: 800 },
      designAreaFooterTop: 736,
      rightPanel: { left: 920, top: 48, right: 1280, bottom: 800 },
      chatHeader: { left: 0, top: 0, right: 1280, bottom: 48 },
      leftSidebar: null,
    };
    const targets = computeMagneticSlotTargets({
      viewport,
      anchor: null,
      obstacles,
      rowHeight,
    });

    expect(Object.keys(targets).sort()).toEqual([...VOICE_DOCK_SLOTS].sort());
    // Side-by-side Design Area: bottom-right-rail sits in the unobstructed right rail (x > 920), never over Design Area!
    expect(targets["bottom-right-rail"].centerX).toBeGreaterThan(obstacles.designArea.right);
    // top-right-utility sits cleanly below the 48px header bar
    expect(targets["top-right-utility"].centerY - rowHeight / 2).toBeGreaterThanOrEqual(56);
    expect(targets["top-right-utility"].openDirection).toBe("below");
    // bottom-left-rail clears Design Area's footer top (736px)
    expect(
      targets["bottom-left-rail"].placement.bottom - ORB_SUBTITLE_ROOM_PX,
    ).toBeGreaterThanOrEqual(viewport.height - obstacles.designAreaFooterTop + ORB_STACK_GAP_PX);
  });

  it("places bottom-right-rail above full-width Design Area footer so Submit/Dismiss stay clear", () => {
    const viewport = { width: 900, height: 800 };
    const targets = computeMagneticSlotTargets({
      viewport,
      anchor: null,
      obstacles: {
        designArea: { left: 0, top: 48, right: 900, bottom: 800 },
        designAreaFooterTop: 740,
        rightPanel: null,
        chatHeader: { left: 0, top: 0, right: 900, bottom: 48 },
        leftSidebar: null,
      },
      rowHeight,
    });
    const bottomRight = targets["bottom-right-rail"];
    expect(bottomRight.placement.bottom - ORB_SUBTITLE_ROOM_PX).toBeGreaterThanOrEqual(
      viewport.height - 740 + ORB_STACK_GAP_PX,
    );
  });

  it("snaps cleanly into the nearest magnetic zone within radius and retains fineOffset outside radius", () => {
    const targets = computeMagneticSlotTargets({
      viewport: { width: 1280, height: 800 },
      anchor: { stackTop: 680, stackLeft: 320, stackRight: 960, paneTop: 52 },
      obstacles: {
        ...EMPTY_ORB_OBSTACLES,
        leftSidebar: { left: 0, top: 0, right: 240, bottom: 800 },
        chatHeader: { left: 240, top: 0, right: 1280, bottom: 52 },
      },
      rowHeight,
    });

    // Release 40px from top-right-utility -> snaps dead-center onto top-right-utility
    const topRight = targets["top-right-utility"];
    const snapped = resolveMagneticSnap({
      dropCenterX: topRight.centerX - 30,
      dropCenterY: topRight.centerY + 25,
      targets,
    });
    expect(snapped.slot).toBe("top-right-utility");
    expect(snapped.snapped).toBe(true);
    expect(snapped.fineOffset).toEqual({ x: 0, y: 0 });
    expect(snapped.distancePx).toBeLessThanOrEqual(MAGNETIC_SNAP_RADIUS_PX);

    // Release far away from all 4 zones (mid top-left) -> keeps nearest slot + residual fineOffset
    const custom = resolveMagneticSnap({
      dropCenterX: 380,
      dropCenterY: 110,
      targets,
    });
    expect(custom.snapped).toBe(false);
    expect(custom.distancePx).toBeGreaterThan(MAGNETIC_SNAP_RADIUS_PX);
    expect(custom.fineOffset.x !== 0 || custom.fineOffset.y !== 0).toBe(true);
    // Negative case: orb dropped in app title bar above full-width Design Area is NOT pulled down into Design Area
    const phoneDesignObstacles = {
      ...EMPTY_ORB_OBSTACLES,
      designArea: { left: 0, top: 48, right: 390, bottom: 844 },
      designAreaFooterTop: 780,
    };
    const phoneTargets = computeMagneticSlotTargets({
      viewport: { width: 390, height: 844 },
      anchor: null,
      obstacles: phoneDesignObstacles,
      rowHeight,
    });
    const aboveDesign = resolveMagneticSnap({
      dropCenterX: 195,
      dropCenterY: 28,
      targets: phoneTargets,
      obstacles: phoneDesignObstacles,
    });
    expect(aboveDesign.snapped).toBe(false);
  });

  it("re-clamps persisted fineOffset cleanly on window.resize instead of wiping user placement", () => {
    const smallViewport = { width: 760, height: 540 };
    const targets = computeMagneticSlotTargets({
      viewport: smallViewport,
      anchor: null,
      obstacles: EMPTY_ORB_OBSTACLES,
      rowHeight,
    });

    // Snapped slot (0,0) stays (0,0) cleanly on resize
    expect(
      reclampFineOffsetOnResize({
        target: targets["top-right-utility"],
        fineOffset: { x: 0, y: 0 },
        viewport: smallViewport,
        clusterWidthPx: 104,
        rowHeight,
      }),
    ).toEqual({ x: 0, y: 0 });

    // Large custom fineOffset from a wider screen clamps cleanly inside the smaller viewport
    const clamped = reclampFineOffsetOnResize({
      target: targets["bottom-left-rail"],
      fineOffset: { x: 900, y: -700 },
      viewport: smallViewport,
      clusterWidthPx: 104,
      rowHeight,
    });
    const baseLeft =
      targets["bottom-left-rail"].placement.mode === "above"
        ? targets["bottom-left-rail"].placement.centerX - 52
        : targets["bottom-left-rail"].placement.left;
    const baseTop = smallViewport.height - targets["bottom-left-rail"].placement.bottom - rowHeight;
    expect(baseLeft + clamped.x).toBeGreaterThanOrEqual(8);
    expect(baseLeft + clamped.x + 104 + 100).toBeLessThanOrEqual(smallViewport.width - 8);
    expect(baseTop + clamped.y).toBeGreaterThanOrEqual(8);
  });

  it("persists { slot, fineOffset } to storage and rejects malformed entries", () => {
    const bag = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => bag.get(key) ?? null,
      setItem: (key: string, value: string) => {
        bag.set(key, value);
      },
      removeItem: (key: string) => {
        bag.delete(key);
      },
    };

    expect(loadPersistedVoiceDockPlacement(fakeStorage)).toBeNull();
    savePersistedVoiceDockPlacement(
      { slot: "top-right-utility", fineOffset: { x: -12.4, y: 8.6 } },
      fakeStorage,
    );
    expect(loadPersistedVoiceDockPlacement(fakeStorage)).toEqual({
      slot: "top-right-utility",
      fineOffset: { x: -12, y: 9 },
    });

    // Negative cases: unknown slot name or non-finite offset rejected cleanly
    bag.set(
      VOICE_DOCK_STORAGE_KEY,
      JSON.stringify({ slot: "floating-moon", fineOffset: { x: 0, y: 0 } }),
    );
    expect(loadPersistedVoiceDockPlacement(fakeStorage)).toBeNull();
    bag.set(
      VOICE_DOCK_STORAGE_KEY,
      JSON.stringify({ slot: "bottom-left-rail", fineOffset: { x: "bad", y: 0 } }),
    );
    expect(loadPersistedVoiceDockPlacement(fakeStorage)).toBeNull();

    savePersistedVoiceDockPlacement(null, fakeStorage);
    expect(bag.has(VOICE_DOCK_STORAGE_KEY)).toBe(false);
  });

  it("builds obstacle-aware CSS clamp expressions via edgeClampedLeftInBounds", () => {
    const css = edgeClampedLeftInBounds("24rem", "500px - 50%", {
      leftPx: 272,
      rightInsetPx: 360,
    });
    expect(css).toContain("clamp(272px");
    expect(css).toContain("- 360px");
  });
});
