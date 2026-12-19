import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { sharesStep, turnBefore, turnBeforeAt } from "./designArea.logic";
import {
  bindCardTurn,
  cardThreadLinks,
  designEvidence,
  evidenceView,
  isSafeRelativePath,
  noteBrief,
  samePath,
  toolFileEntries,
  type DesignEvidence,
} from "./designEvidence.logic";

const done = { status: "completed" } as const;

describe("toolFileEntries", () => {
  it("reads typed paths of completed, successful tools only", () => {
    expect(
      toolFileEntries({
        ...done,
        type: "dynamic_tool",
        id: "read-1",
        toolName: "Read",
        input: { file_path: "shots/sail-before.png" },
      }),
    ).toEqual([
      {
        kind: "file",
        itemId: "read-1",
        source: "shots/sail-before.png",
        revision: null,
        role: "read",
      },
    ]);
    expect(
      toolFileEntries({
        ...done,
        type: "dynamic_tool",
        id: "view-1",
        toolName: "Read",
        viewedImagePath: "/garden/fence.png",
        input: { file_path: "/garden/fence.png" },
      }).map((entry) => entry.role),
    ).toEqual(["viewed"]);
    expect(
      toolFileEntries({
        ...done,
        type: "file_change",
        id: "write-1",
        fileName: "clips/garden.mp4",
        changes: [
          { operation: "create", path: "clips/garden.mp4" },
          { operation: "delete", path: "clips/old.mp4" },
          { operation: "update", path: "src/fence.ts" },
        ],
      }).map((entry) => entry.source),
    ).toEqual(["clips/garden.mp4"]);
    expect(
      toolFileEntries({
        ...done,
        type: "command_execution",
        id: "cmd-1",
        input: "render --out clips/bell.wav",
        exitCode: 0,
        output:
          "Rendering 18 clips\nSaved: clips/garden.mp4\nsee clips/notes.mp4 later\nWrote: run.log",
      }).map((entry) => [entry.source, entry.role]),
    ).toEqual([["clips/garden.mp4", "output"]]);
  });

  it("ignores running, failed, withheld and unrelated tools", () => {
    const command = {
      type: "command_execution",
      id: "cmd",
      input: "echo Saved: clips/garden.mp4",
      output: "Saved: clips/garden.mp4",
    };
    expect(toolFileEntries({ ...command, status: "running" })).toEqual([]);
    expect(toolFileEntries({ ...command, ...done, exitCode: 1 })).toEqual([]);
    expect(toolFileEntries({ ...command, ...done, outputOmitted: true })).toEqual([]);
    expect(toolFileEntries({ ...command, ...done, outputIndicatesFailure: true })).toEqual([]);
    // The command text names a file, but only its output may.
    expect(toolFileEntries({ ...command, ...done, output: "" })).toEqual([]);
    expect(
      toolFileEntries({
        ...done,
        type: "dynamic_tool",
        id: "grep",
        toolName: "Grep",
        input: { path: "clips/garden.mp4" },
      }),
    ).toEqual([]);
  });

  it("keeps a step's files until an earlier question, beside its text", () => {
    const rows = [
      {
        item: {
          ...done,
          type: "dynamic_tool",
          id: "r0",
          runId: "run",
          toolName: "Read",
          input: { file_path: "old.png" },
        },
      },
      { item: { type: "user_input_request", id: "q0", runId: "run", requestId: "earlier" } },
      {
        item: {
          ...done,
          type: "dynamic_tool",
          id: "r1",
          runId: "run",
          toolName: "Read",
          input: { file_path: "sail-before.png" },
        },
      },
      {
        item: {
          ...done,
          type: "command_execution",
          id: "c1",
          runId: "run",
          input: "x",
          exitCode: 0,
          output: "Saved: sail-after.png",
        },
      },
      { item: { type: "user_input_request", id: "q1", runId: "run", requestId: "ask" } },
    ];
    expect(
      turnBefore(rows, "ask", () => null).map((entry) =>
        entry.kind === "file" ? entry.source : entry.kind,
      ),
    ).toEqual(["sail-before.png", "sail-after.png"]);
  });
});

describe("paths", () => {
  it("matches a relative path to the end of another, never two different absolute paths", () => {
    expect(samePath("launch-plan.html", "/home/spring/launch-plan.html")).toBe(true);
    expect(samePath("clips\\garden.mp4", "/home/spring/clips/garden.mp4")).toBe(true);
    expect(samePath("/a/launch-plan.html", "/b/launch-plan.html")).toBe(false);
    expect(samePath("plan.html", "/home/spring/launch-plan.html")).toBe(false);
  });

  it("allows only project-relative paths with no way out", () => {
    expect(isSafeRelativePath("clips/garden.mp4")).toBe(true);
    expect(isSafeRelativePath("../garden.mp4")).toBe(false);
    expect(isSafeRelativePath("/home/garden.mp4")).toBe(false);
    expect(isSafeRelativePath("C:\\garden.mp4")).toBe(false);
    expect(isSafeRelativePath("~/garden.mp4")).toBe(false);
  });
});

describe("four cards from one coordinator step", () => {
  const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 18, 12, 0, second));
  const askedAt = (second: number) => Date.UTC(2026, 11, 18, 12, 0, second);
  const plan = { attachmentId: "plan-1", title: "Spring launch plan", height: 600 };
  const rows = [
    { item: { type: "assistant_message", id: "progress", runId: "launch", startedAt: at(1) } },
    {
      item: {
        ...done,
        type: "dynamic_tool",
        id: "render",
        runId: "launch",
        toolName: "t3-code.html_render",
        input: { path: "launch-plan.html" },
        output: { htmlRender: plan },
        startedAt: at(2),
      },
    },
  ];
  const textOf = (id: string) => (id === "progress" ? "Checked the spring launch plan." : null);
  const cards = [
    {
      name: "Launch scope",
      second: 10,
      body: "Pick how wide the spring launch goes.",
      links: [{ label: "Launch plan", url: "file:///home/spring/launch-plan.html" }],
    },
    {
      name: "Porch lamp website",
      second: 12,
      body: "Ship the porch lamp website change? Compare porch-site-before-after.html first.",
      links: [],
    },
    {
      name: "Sound",
      second: 14,
      body: "Keep the bell sound from [the sound thread](t3-thread://v2/local/sound-child)?",
      links: [{ label: "Bell", url: "file:///home/spring/sound/bell.wav" }],
    },
    {
      name: "Film",
      second: 16,
      body: "Use this garden film for the launch?",
      links: [{ label: "Garden film", url: "file:///home/spring/clips/garden.mp4" }],
    },
  ];

  const open = (card: (typeof cards)[number]) => {
    const others = cards.filter((other) => other !== card).map((other) => askedAt(other.second));
    const entries = turnBeforeAt(rows, askedAt(card.second), textOf);
    const bound = bindCardTurn(entries, {
      body: card.body,
      links: card.links,
      sharedStep: sharesStep(rows, askedAt(card.second), others),
    });
    return {
      bound,
      pages: bound.entries.flatMap((entry) =>
        entry.kind === "page" ? [entry.page.attachmentId] : [],
      ),
      media: designEvidence(bound.entries, card).map((each) => [each.kind, each.name]),
    };
  };

  it("shows each card only its own proof, opened in any order", () => {
    const [scope, porch, sound, film] = cards;
    const opened = [porch!, film!, scope!, sound!].map((card) => [card.name, open(card)] as const);
    const by = Object.fromEntries(opened);
    expect(by["Launch scope"]!.pages).toEqual(["plan-1"]);
    expect(by["Porch lamp website"]!.pages).toEqual([]);
    expect(by["Porch lamp website"]!.bound.proofMissing).toBe(true);
    expect(by["Sound"]!.pages).toEqual([]);
    expect(by["Sound"]!.media).toEqual([["audio", "bell.wav"]]);
    expect(by["Film"]!.pages).toEqual([]);
    expect(by["Film"]!.media).toEqual([["video", "garden.mp4"]]);
    for (const [, result] of opened) {
      expect(result.bound.context).toEqual(["Checked the spring launch plan."]);
    }
    expect(cardThreadLinks(sound!.body, EnvironmentId.make("local"))).toEqual([
      { environmentId: "local", threadId: "sound-child" },
    ]);
  });

  it("keeps the step for a card alone in it that names no proof, and binds nothing across runs", () => {
    const alone = turnBeforeAt(rows, askedAt(10), textOf);
    expect(bindCardTurn(alone, { body: "Go ahead?", links: [], sharedStep: false })).toEqual({
      entries: alone,
      context: [],
      proofMissing: false,
    });
    const later = [
      ...rows,
      { item: { type: "assistant_message", id: "next", runId: "garden", startedAt: at(30) } },
    ];
    expect(sharesStep(later, askedAt(10), [askedAt(40)])).toBe(false);
    expect(sharesStep([], askedAt(10), [askedAt(12)])).toBe(false);
  });

  it("keeps the step's page for a card alone in it whose only link is a web page", () => {
    const alone = turnBeforeAt(rows, askedAt(10), textOf);
    const links = [{ label: "PR #1", url: "https://github.com/example/repo/pull/1" }];
    const card = { body: "Merge the fence fix?", links };
    expect(bindCardTurn(alone, { ...card, sharedStep: false })).toEqual({
      entries: alone,
      context: [],
      proofMissing: false,
    });
    // Beside other open cards, a web page is no proof of its own.
    expect(bindCardTurn(alone, { ...card, sharedStep: true })).toMatchObject({
      entries: [],
      proofMissing: true,
    });
  });
});

describe("evidenceView", () => {
  const clip = (name: string, trust: DesignEvidence["trust"] = "shared"): DesignEvidence => ({
    key: name,
    kind: name.endsWith(".png") ? "image" : "video",
    name,
    label: name,
    role: /before/.test(name) ? "before" : /after/.test(name) ? "after" : null,
    source: { _tag: "path", path: name },
    trust,
  });

  it("keeps two lead players and one matched pair in view, the rest behind More evidence", () => {
    const view = evidenceView([
      clip("pilot-2.mp4"),
      clip("pilot-3.mp4"),
      clip("pilot-4.mp4"),
      clip("sail-before.png"),
      clip("sail-after.png"),
      clip("draft.mp4", "candidate"),
    ]);
    expect(view.lead.map((each) => each.name)).toEqual(["pilot-2.mp4", "pilot-3.mp4"]);
    expect(view.pair?.map((each) => each.name)).toEqual(["sail-before.png", "sail-after.png"]);
    expect(view.more.map((each) => each.name)).toEqual(["pilot-4.mp4", "draft.mp4"]);
  });

  it("pairs only the same subject and kind", () => {
    expect(evidenceView([clip("sail-before.png"), clip("fence-after.png")]).pair).toBeNull();
    expect(evidenceView([clip("sail-before.png"), clip("sail-after.mp4")]).pair).toBeNull();
  });
});

describe("noteBrief", () => {
  it("leaves a short note whole, and drafts or quotes never make it long", () => {
    expect(noteBrief("Paint the fence green? It dries by Friday.")).toBeNull();
    const draft = Array.from({ length: 20 }, (_, at) => `Line ${at} of the reply to the library.`);
    expect(noteBrief(`Send this reply?\n\n\`\`\`\n${draft.join("\n")}\n\`\`\``)).toBeNull();
    expect(
      noteBrief(`Send this reply?\n\n${draft.map((line) => `> ${line}`).join("\n")}`),
    ).toBeNull();
  });

  it("opens a dense note on two whole sentences, its warnings and its links", () => {
    const body = [
      "## Sailboat edit",
      "Choose how far to roll out the sailboat edit. Both test clips in clips/pilot-2.mp4 are ready.",
      "The edit trims the first four seconds and adds the bell at the end of each clip.",
      "Warning: the old clips are replaced, not copied.",
      "Plan: [rollout.html](https://example.com/rollout)",
    ].join("\n\n");
    expect(noteBrief(body)).toEqual({
      lead: "Choose how far to roll out the sailboat edit. Both test clips in clips/pilot-2.mp4 are ready.",
      warnings: ["Warning: the old clips are replaced, not copied."],
      links: ["[rollout.html](https://example.com/rollout)"],
    });
  });

  it("never cuts a sentence: a note whose first sentence will not fit stays whole", () => {
    const long = `${"The garden fence runs along the north side past the shed and the old apple tree ".repeat(5)}end.`;
    expect(noteBrief(`${long}\n\nSecond.\n\nThird.`)).toBeNull();
    const oneWay = [
      long,
      "This does not paint the fence yet; it only orders the stain.",
      "Rollback: cancel the stain order from the paint shop page.",
    ].join("\n\n");
    expect(noteBrief(oneWay)).toBeNull();
  });

  it("keeps a rollback line in view beside the brief", () => {
    const body = [
      "Order the cedar stain for the garden fence. It arrives on Tuesday.",
      "The shop holds the colour for a week.",
      "Rollback: cancel the order from the paint shop page.",
    ].join("\n\n");
    const rollback = "Rollback: cancel the order from the paint shop page.";
    expect(noteBrief(body)?.warnings).toEqual([rollback]);
  });

  it("keeps a rollback that ends a paragraph without a full stop", () => {
    const body = [
      "Paint the garden fence green today. The crew starts at the gate.",
      "The shop holds the colour for a week.",
      "Both sides get two coats. Rollback: repaint the panel from the spare can",
    ].join("\n\n");
    expect(noteBrief(body)).toMatchObject({
      lead: "Paint the garden fence green today. The crew starts at the gate.",
      warnings: ["Rollback: repaint the panel from the spare can"],
    });
  });

  it("keeps a rollback list item whole, with its wrapped line", () => {
    const body = [
      "Swap the porch lamp website to the new page. Visitors see it at once.",
      "The old page stays saved.",
      "- **Instant rollback:** Stop the new lamp page.\n  Then run lamp-off.cmd.",
    ].join("\n\n");
    const brief = noteBrief(body);
    expect(brief?.warnings).toEqual([
      "Instant rollback: Stop the new lamp page. Then run lamp-off.cmd.",
    ]);
    expect(brief?.lead).toBe(
      "Swap the porch lamp website to the new page. Visitors see it at once.",
    );
  });

  it("keeps the whole sentence that holds a rollback in brackets, once", () => {
    const sentence = "Swap the lamp server now (rollback anytime via lamp-off.cmd).";
    const body = [
      `${sentence} The bell rings when it is done.`,
      "The old server stays saved.",
      "Check the porch page after.",
    ].join("\n\n");
    expect(noteBrief(body)).toMatchObject({
      lead: "The bell rings when it is done. The old server stays saved.",
      warnings: [sentence],
    });
  });

  it("puts rollbacks first inside the warning cap and never twice", () => {
    const body = [
      "Paint the garden fence green today. The crew starts at the gate.",
      "Warning: the paint needs a dry day.",
      "Do not lean the ladder on the shed.",
      "**Important:** rollback with the spare can.",
    ].join("\n\n");
    expect(noteBrief(body)?.warnings).toEqual([
      "Important: rollback with the spare can.",
      "Warning: the paint needs a dry day.",
      "Do not lean the ladder on the shed.",
    ]);
  });

  it("shows the whole note when a rollback cannot be kept whole in the brief", () => {
    const lead = "Paint the garden fence green today. The crew starts at the gate.";
    const notes = [
      [lead, "The shop holds the colour.", "Rollback:\n\n```\nrepaint.cmd\n```"],
      [lead, "The shop holds the colour.", "Undo steps:\n\n> Roll back with repaint.cmd."],
      [lead, "## Rollback", "Repaint the panel from the spare can."],
      [lead, "Rollback: see [the plan](https://example.com/fence).", "Done."],
      [lead, ...["first", "second", "third", "fourth"].map((at) => `Rollback ${at}: repaint.`)],
    ];
    for (const note of notes) expect(noteBrief(note.join("\n\n"))).toBeNull();
  });
});
