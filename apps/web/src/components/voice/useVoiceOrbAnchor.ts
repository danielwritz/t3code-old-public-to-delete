// Fork-only: measures T3's composer stack and layout obstacles (`[data-design-area]`,
// `[data-right-panel-surface-content]`, `[data-chat-header]`, and left sidebar) so the Voice Orbs,
// unified status row, and captions stay inside unobstructed bounds.
import { useSyncExternalStore } from "react";

import { observeResize } from "~/lib/observeResize";

import {
  EMPTY_ORB_OBSTACLES,
  type OrbAnchor,
  type OrbObstacles,
  type ViewportRect,
} from "./voiceOrbPlacement";

const STACK_SELECTOR = '[data-chat-composer-stack="true"]';
/** Things T3 floats just above the stack without growing it. */
const FLOATING_ABOVE_SELECTORS = ["[data-chat-composer-dictation-pill]", "[data-scroll-to-end]"];
const DESIGN_AREA_SELECTOR = "[data-design-area]";
const RIGHT_PANEL_SELECTOR = "[data-right-panel-surface-content]";
const CHAT_HEADER_SELECTOR = "[data-chat-header]";
const LEFT_SIDEBAR_SELECTORS = [
  '[data-slot="sidebar"][data-side="left"] [data-slot="sidebar-gap"]',
  '[data-slot="sidebar"][data-side="left"] [data-slot="sidebar-container"]',
  '[data-slot="sidebar"][data-side="left"]',
  '[data-sidebar="sidebar"]',
];

export interface VoiceOrbLayoutSnapshot {
  readonly anchor: OrbAnchor | null;
  readonly obstacles: OrbObstacles;
}

const EMPTY_LAYOUT: VoiceOrbLayoutSnapshot = {
  anchor: null,
  obstacles: EMPTY_ORB_OBSTACLES,
};

function toViewportRect(rect: DOMRect): ViewportRect | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    left: Math.round(rect.left),
    top: Math.round(rect.top),
    right: Math.round(rect.right),
    bottom: Math.round(rect.bottom),
  };
}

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

function findLeftSidebarElement(root: ParentNode): HTMLElement | null {
  for (const selector of LEFT_SIDEBAR_SELECTORS) {
    const el = root.querySelector<HTMLElement>(selector);
    if (!el) continue;
    const wrapper = el.closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
    if (wrapper?.getAttribute("data-sidebar-state") === "collapsed") {
      // Offcanvas collapsed sidebar takes zero horizontal layout space.
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.right <= 0) continue;
    }
    const rect = el.getBoundingClientRect();
    // Only treat elements anchored on the left side as a left sidebar obstacle.
    if (rect.width > 0 && rect.height > 0 && rect.left <= 24 && rect.right > 0) {
      return el;
    }
  }
  return null;
}

export function measureVoiceOrbAnchor(root: ParentNode = document): OrbAnchor | null {
  const stack = root.querySelector<HTMLElement>(STACK_SELECTOR);
  if (!stack) return null;
  const stackRect = stack.getBoundingClientRect();
  if (stackRect.width === 0 && stackRect.height === 0) return null;
  const column = stack.closest<HTMLElement>("[data-chat-column]");
  let stackTop = stackRect.top;
  for (const selector of FLOATING_ABOVE_SELECTORS) {
    const floating = (column ?? root).querySelector<HTMLElement>(selector);
    if (!floating) continue;
    const rect = floating.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom <= stackRect.top + 1) {
      stackTop = Math.min(stackTop, rect.top);
    }
  }
  const header = column?.querySelector<HTMLElement>(CHAT_HEADER_SELECTOR);
  const paneTop =
    header?.getBoundingClientRect().bottom ?? column?.getBoundingClientRect().top ?? 0;
  return {
    stackTop: Math.round(stackTop),
    stackLeft: Math.round(stackRect.left),
    stackRight: Math.round(stackRect.right),
    paneTop: Math.round(paneTop),
  };
}

export function measureVoiceOrbObstacles(root: ParentNode = document): OrbObstacles {
  const designEl = root.querySelector<HTMLElement>(DESIGN_AREA_SELECTOR);
  let designArea: ViewportRect | null = null;
  let designAreaFooterTop: number | null = null;
  if (designEl) {
    const rawRect = designEl.getBoundingClientRect();
    designArea = toViewportRect(rawRect);
    if (designArea) {
      designAreaFooterTop = findDesignAreaFooterTop(designEl, rawRect);
    }
  }

  const rightPanelEl = root.querySelector<HTMLElement>(RIGHT_PANEL_SELECTOR);
  const rightPanel = rightPanelEl ? toViewportRect(rightPanelEl.getBoundingClientRect()) : null;

  const headerEl = root.querySelector<HTMLElement>(CHAT_HEADER_SELECTOR);
  const chatHeader = headerEl ? toViewportRect(headerEl.getBoundingClientRect()) : null;

  const leftSidebarEl = findLeftSidebarElement(root);
  const leftSidebar = leftSidebarEl ? toViewportRect(leftSidebarEl.getBoundingClientRect()) : null;

  return {
    designArea,
    designAreaFooterTop,
    rightPanel,
    chatHeader,
    leftSidebar,
  };
}

function measureLayout(): VoiceOrbLayoutSnapshot {
  if (typeof document === "undefined") return EMPTY_LAYOUT;
  return {
    anchor: measureVoiceOrbAnchor(document),
    obstacles: measureVoiceOrbObstacles(document),
  };
}

function isElement(element: Element | null | undefined): element is Element {
  return element != null;
}

function sameRect(a: ViewportRect | null, b: ViewportRect | null): boolean {
  if (a === null || b === null) return a === b;
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

function sameAnchor(a: OrbAnchor | null, b: OrbAnchor | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.stackTop === b.stackTop &&
    a.stackLeft === b.stackLeft &&
    a.stackRight === b.stackRight &&
    a.paneTop === b.paneTop
  );
}

function sameObstacles(a: OrbObstacles, b: OrbObstacles): boolean {
  return (
    sameRect(a.designArea, b.designArea) &&
    a.designAreaFooterTop === b.designAreaFooterTop &&
    sameRect(a.rightPanel, b.rightPanel) &&
    sameRect(a.chatHeader, b.chatHeader) &&
    sameRect(a.leftSidebar, b.leftSidebar)
  );
}

function sameLayout(a: VoiceOrbLayoutSnapshot, b: VoiceOrbLayoutSnapshot): boolean {
  return sameAnchor(a.anchor, b.anchor) && sameObstacles(a.obstacles, b.obstacles);
}

let current: VoiceOrbLayoutSnapshot = EMPTY_LAYOUT;
let subscribers = 0;

function remember(next: VoiceOrbLayoutSnapshot): boolean {
  if (sameLayout(current, next)) return false;
  current = next;
  return true;
}

function getLayoutSnapshot(): VoiceOrbLayoutSnapshot {
  // Before the first subscription, read the DOM once so the orbs open in place instead of gliding there.
  if (subscribers === 0) remember(measureLayout());
  return current;
}

function getAnchorSnapshot(): OrbAnchor | null {
  return getLayoutSnapshot().anchor;
}

function getDisabledLayoutSnapshot(): VoiceOrbLayoutSnapshot {
  return EMPTY_LAYOUT;
}

function getDisabledAnchorSnapshot(): null {
  return null;
}

function subscribeDisabled(): () => void {
  return () => {};
}

/**
 * Watches only the layout landmarks that affect dock placement: composer stack, chat column,
 * Design Area, right panel, chat header, left sidebar, and window resizes.
 */
function subscribe(onChange: () => void): () => void {
  if (typeof document === "undefined" || !document.body) return () => {};
  subscribers += 1;
  let frame = 0;
  let watched: readonly Element[] = [];
  let stopResize = () => {};
  const children = new MutationObserver(schedule);
  const discovery = new MutationObserver(schedule);

  const watch = () => {
    const stack = document.querySelector(STACK_SELECTOR);
    const area = stack?.closest("[data-chat-composer-overlay]")?.parentElement ?? null;
    const column = stack?.closest("[data-chat-column]") ?? null;
    const hosts = area ? Array.from(area.children) : [];
    const designArea = document.querySelector(DESIGN_AREA_SELECTOR);
    const rightPanel = document.querySelector(RIGHT_PANEL_SELECTOR);
    const chatHeader = document.querySelector(CHAT_HEADER_SELECTOR);
    const leftSidebar = findLeftSidebarElement(document);

    const next = [
      stack,
      area,
      column,
      designArea,
      rightPanel,
      chatHeader,
      leftSidebar,
      ...hosts,
    ].filter(isElement);

    if (next.length === watched.length && next.every((element, i) => element === watched[i])) {
      return;
    }
    watched = next;
    stopResize();
    children.disconnect();

    const resizeTargets = [
      stack,
      area,
      column,
      designArea,
      rightPanel,
      chatHeader,
      leftSidebar,
    ].filter(isElement);
    stopResize = resizeTargets.length > 0 ? observeResize(resizeTargets, schedule) : () => {};

    if (stack) children.observe(stack, { childList: true });
    if (area) children.observe(area, { childList: true });
    if (designArea) children.observe(designArea, { childList: true });
    for (const host of hosts) children.observe(host, { childList: true });
  };

  const run = () => {
    frame = 0;
    watch();
    if (remember(measureLayout())) onChange();
  };

  function schedule() {
    if (frame === 0) frame = requestAnimationFrame(run);
  }

  discovery.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-sidebar-state", "data-design-full-width"],
  });
  window.addEventListener("resize", schedule);
  run();
  return () => {
    subscribers -= 1;
    cancelAnimationFrame(frame);
    stopResize();
    children.disconnect();
    discovery.disconnect();
    window.removeEventListener("resize", schedule);
  };
}

/** The composer stack's position, kept current while `enabled`, re-measured at most once a frame. */
export function useVoiceOrbAnchor(enabled: boolean): OrbAnchor | null {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeDisabled,
    enabled ? getAnchorSnapshot : getDisabledAnchorSnapshot,
  );
}

/** Both composer anchor and layout obstacles, kept current while `enabled`. */
export function useVoiceOrbLayout(enabled: boolean): VoiceOrbLayoutSnapshot {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeDisabled,
    enabled ? getLayoutSnapshot : getDisabledLayoutSnapshot,
  );
}
