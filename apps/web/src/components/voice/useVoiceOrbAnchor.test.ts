import { describe, expect, it } from "vite-plus/test";

import { measureVoiceOrbAnchor, measureVoiceOrbObstacles } from "./useVoiceOrbAnchor";

function mockElement(
  rect: { left: number; top: number; right: number; bottom: number },
  options: {
    readonly attributes?: Readonly<Record<string, string>>;
    readonly children?: ReadonlyArray<HTMLElement>;
    readonly closestMap?: Readonly<Record<string, HTMLElement | null>>;
    readonly queryMap?: Readonly<Record<string, HTMLElement | null>>;
  } = {},
): HTMLElement {
  const domRect = {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: Math.max(0, rect.right - rect.left),
    height: Math.max(0, rect.bottom - rect.top),
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  } as DOMRect;
  const attrs = options.attributes ?? {};
  const el = {
    getBoundingClientRect: () => domRect,
    getAttribute: (name: string) => attrs[name] ?? null,
    children: options.children ?? [],
    closest: (selector: string) => options.closestMap?.[selector] ?? null,
    querySelector: (selector: string) => options.queryMap?.[selector] ?? null,
  } as unknown as HTMLElement;
  return el;
}

function mockRoot(map: Readonly<Record<string, HTMLElement | null>>): ParentNode {
  return {
    querySelector: (selector: string) => map[selector] ?? null,
  } as unknown as ParentNode;
}

describe("useVoiceOrbAnchor DOM obstacle & composer measurements", () => {
  it("measures Design Area + footer, right panel, chat header, and expanded left sidebar", () => {
    const designFooter = mockElement({ left: 0, top: 740, right: 860, bottom: 800 });
    const designArea = mockElement(
      { left: 0, top: 48, right: 860, bottom: 800 },
      { queryMap: { "[data-design-area-footer], footer": designFooter } },
    );
    const rightPanel = mockElement({ left: 860, top: 48, right: 1280, bottom: 800 });
    const chatHeader = mockElement({ left: 260, top: 0, right: 860, bottom: 48 });
    const sidebarWrapper = mockElement(
      { left: 0, top: 0, right: 1280, bottom: 800 },
      { attributes: { "data-sidebar-state": "expanded" } },
    );
    const leftSidebarGap = mockElement(
      { left: 0, top: 0, right: 260, bottom: 800 },
      { closestMap: { '[data-slot="sidebar-wrapper"]': sidebarWrapper } },
    );

    const root = mockRoot({
      "[data-design-area]": designArea,
      "[data-right-panel-surface-content]": rightPanel,
      "[data-chat-header]": chatHeader,
      '[data-slot="sidebar"][data-side="left"] [data-slot="sidebar-gap"]': leftSidebarGap,
    });

    const obstacles = measureVoiceOrbObstacles(root);
    expect(obstacles).toEqual({
      designArea: { left: 0, top: 48, right: 860, bottom: 800 },
      designAreaFooterTop: 740,
      rightPanel: { left: 860, top: 48, right: 1280, bottom: 800 },
      chatHeader: { left: 260, top: 0, right: 860, bottom: 48 },
      leftSidebar: { left: 0, top: 0, right: 260, bottom: 800 },
    });
  });

  it("ignores collapsed zero-width left sidebar and hidden/offscreen obstacles (negative cases)", () => {
    const collapsedWrapper = mockElement(
      { left: 0, top: 0, right: 1280, bottom: 800 },
      { attributes: { "data-sidebar-state": "collapsed" } },
    );
    const collapsedGap = mockElement(
      { left: 0, top: 0, right: 0, bottom: 800 },
      { closestMap: { '[data-slot="sidebar-wrapper"]': collapsedWrapper } },
    );
    const zeroDesignArea = mockElement({ left: 0, top: 0, right: 0, bottom: 0 });
    const rightAnchoredSidebar = mockElement({ left: 960, top: 0, right: 1280, bottom: 800 });

    const root = mockRoot({
      "[data-design-area]": zeroDesignArea,
      '[data-slot="sidebar"][data-side="left"] [data-slot="sidebar-gap"]': collapsedGap,
      '[data-sidebar="sidebar"]': rightAnchoredSidebar,
    });

    const obstacles = measureVoiceOrbObstacles(root);
    expect(obstacles.designArea).toBeNull();
    expect(obstacles.designAreaFooterTop).toBeNull();
    expect(obstacles.leftSidebar).toBeNull();
    expect(obstacles.rightPanel).toBeNull();
    expect(obstacles.chatHeader).toBeNull();
  });

  it("measures composer stack including floating scroll-to-end above it and returns null when absent", () => {
    expect(measureVoiceOrbAnchor(mockRoot({}))).toBeNull();

    const header = mockElement({ left: 260, top: 0, right: 1020, bottom: 52 });
    const scrollToEnd = mockElement({ left: 600, top: 644, right: 680, bottom: 676 });
    const column = mockElement(
      { left: 260, top: 0, right: 1020, bottom: 800 },
      {
        queryMap: {
          "[data-chat-header]": header,
          "[data-scroll-to-end]": scrollToEnd,
        },
      },
    );
    const stack = mockElement(
      { left: 300, top: 680, right: 980, bottom: 780 },
      { closestMap: { "[data-chat-column]": column } },
    );

    expect(measureVoiceOrbAnchor(mockRoot({ '[data-chat-composer-stack="true"]': stack }))).toEqual(
      {
        stackTop: 644,
        stackLeft: 300,
        stackRight: 980,
        paneTop: 52,
      },
    );
  });
});
