import { describe, expect, it } from "vite-plus/test";

import { boardText, describeActiveSurface, screenLine, type BoardInput } from "./callHelperBoard";
import { CALL_HELPER_VERSION, callHelperInstructions } from "./callHelperInstructions";

function makeBoard(overrides: Partial<BoardInput> = {}): BoardInput {
  return {
    title: "Everything",
    screen: { title: null, front: true },
    focus: null,
    known: [],
    callLatest: null,
    requests: [],
    talk: [],
    nowMs: 10_000,
    clock: () => "3:15 PM",
    ...overrides,
  };
}

describe("callHelperBoard activeSurface awareness", () => {
  it("renders Tasks on <board> instead of 'Screen: no thread open'", () => {
    const board = boardText(
      makeBoard({
        screen: { title: null, front: true },
        activeSurface: { kind: "tasks" },
      }),
    );
    expect(board).toContain("\nScreen: Tasks (in front)\n");
    expect(board).not.toContain("Screen: no thread open");
  });

  it("renders an open Design Area card with title, owner, and view without leaking raw cardKey", () => {
    const surface = {
      kind: "design-area" as const,
      cardKey: "env-garden\u0000run-9\u0000lamp-pick",
      cardTitle: "Porch Lamp Warmth",
      ownerTitle: "Garden Plan",
      activeView: "Before / After",
    };
    expect(describeActiveSurface(surface)).toBe(
      'Design Area: "Porch Lamp Warmth" (from "Garden Plan", view: Before / After)',
    );

    // Over /tasks (no thread open)
    const onTasks = boardText(
      makeBoard({
        screen: { title: null, front: true },
        activeSurface: surface,
      }),
    );
    expect(onTasks).toContain(
      '\nScreen: Design Area: "Porch Lamp Warmth" (from "Garden Plan", view: Before / After) (in front)\n',
    );
    expect(onTasks).not.toContain("run-9");
    expect(onTasks).not.toContain("\u0000");

    // Over an open thread
    expect(screenLine({ title: "Garden Plan", front: true }, surface)).toBe(
      'Screen: Design Area: "Porch Lamp Warmth" (from "Garden Plan", view: Before / After) (over thread "Garden Plan", in front)',
    );

    // When T3 is behind another window
    expect(screenLine({ title: "Garden Plan", front: false }, surface)).toBe(
      'Screen: T3 not in front; last showed Design Area: "Porch Lamp Warmth" (from "Garden Plan", view: Before / After) over "Garden Plan"',
    );
  });

  it("keeps 'Screen: no thread open' when no thread and no activeSurface are open", () => {
    expect(screenLine({ title: null, front: true }, null)).toBe("Screen: no thread open");
    expect(screenLine({ title: null, front: false }, null)).toBe("Screen: T3 not in front");
    expect(screenLine({ title: "Rain Chart", front: true }, null)).toBe(
      'Screen: "Rain Chart" (in front)',
    );
  });
});

describe("callHelperInstructions live Screen Sight vision guidance", () => {
  it("bumps CALL_HELPER_VERSION and instructs direct answers when [Screen Sight image attached]", () => {
    expect(CALL_HELPER_VERSION).toBe("voice-instructions@3.0.14");
    const instructions = callHelperInstructions("Everything");
    expect(instructions).toContain("[Screen Sight image attached]");
    expect(instructions).toContain("Answer visual questions directly from that image");
    expect(instructions).toContain("Only delegate to a working thread");
    expect(instructions).toContain('Without "[Screen Sight image attached]"');
  });
});
