import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  arrowStep,
  classifyCardLink,
  designModel,
  designScreenSightOrigin,
  designViews,
  fileUrlHostPath,
  openCardFileLink,
  sameTurnEntries,
  turnBefore,
  turnBeforeAt,
} from "./designArea.logic";

const question = (labels: string[], header = "Lamp") => ({
  header,
  question: "Which lamp suits the garden path?",
  options: labels.map((label) => ({ label, description: `About ${label}` })),
});

const pictureNames = (texts: string[], labels: string[], header?: string, inSet = false) => {
  const model = designModel(question(labels, header), texts, inSet);
  return {
    options: model.options.map((option) => option.picture?.alt ?? null),
    shown: model.shown.map((picture) => picture.alt),
  };
};

describe("turnBefore", () => {
  const row = (item: {
    type: string;
    id: string;
    runId: string | null;
    status?: string;
    requestId?: string;
    toolName?: string;
    input?: unknown;
    output?: unknown;
  }) => ({ item });
  const sent = (id: string, runId: string, text: string) =>
    row({
      type: "dynamic_tool",
      id,
      runId,
      status: "completed",
      toolName: "t3-code.send_to_user",
      output: { sentMessage: text },
    });
  const reply = (id: string, runId: string) => row({ type: "assistant_message", id, runId });
  const asked = row({ type: "user_input_request", id: "q", runId: "run-2", requestId: "ask" });
  const texts: Record<string, string> = {
    old: "From the morning turn",
    early: "Looking at the lamps",
    late: "After the question",
  };
  const textOf = (id: string) => texts[id] ?? null;

  it("reads replies and send_to_user texts of the question's turn, oldest first", () => {
    expect(
      turnBefore(
        [
          reply("old", "run-1"),
          sent("old-sent", "run-1", "Yesterday's lamps"),
          reply("early", "run-2"),
          sent("shown", "run-2", "![Lamp A](https://example.com/a.png)"),
          asked,
          reply("late", "run-2"),
        ],
        "ask",
        textOf,
      ),
    ).toEqual([
      { kind: "text", text: "Looking at the lamps" },
      { kind: "text", text: "![Lamp A](https://example.com/a.png)" },
    ]);
  });

  it("finds a page shown inline or in the browser", () => {
    expect(
      turnBefore(
        [
          row({
            type: "dynamic_tool",
            id: "tab",
            runId: "run-2",
            status: "completed",
            toolName: "t3-code.preview_open",
            output: {},
          }),
          row({
            type: "dynamic_tool",
            id: "page",
            runId: "run-2",
            status: "completed",
            toolName: "t3-code.html_render",
            output: { htmlRender: { attachmentId: "lamps-page", title: "Lamps", height: 400 } },
          }),
          asked,
        ],
        "ask",
        textOf,
      ),
    ).toEqual([
      { kind: "browser", tabId: null },
      { kind: "page", page: { attachmentId: "lamps-page", title: "Lamps", height: 400 } },
    ]);
  });

  it("leaves out what an earlier question or a later browser step showed before", () => {
    const act = (id: string) =>
      row({
        type: "dynamic_tool",
        id,
        runId: "run-2",
        status: "completed",
        toolName: "mcp__t3-code__preview_act",
        input: { tabId: "tab_1", action: "click" },
        output: {},
      });
    const tab = { kind: "browser", tabId: "tab_1" };
    const earlier = row({ type: "user_input_request", id: "q0", runId: "run-2", requestId: "q0" });
    const arrow = sent("arrow", "run-2", "![Press Next](https://example.com/next.png)");
    expect(turnBefore([arrow, earlier, reply("late", "run-2"), asked], "ask", textOf)).toEqual([
      { kind: "text", text: "After the question" },
    ]);
    expect(turnBefore([arrow, act("click"), reply("late", "run-2"), asked], "ask", textOf)).toEqual(
      [tab, { kind: "text", text: "After the question" }],
    );
    expect(turnBefore([act("click"), arrow, asked], "ask", textOf)).toEqual([
      tab,
      { kind: "text", text: "![Press Next](https://example.com/next.png)" },
    ]);
    // A page from an earlier question must not open with this question, while a same-step page
    // survives browser actions until a newer html_render replaces it.
    const oldPage = row({
      type: "dynamic_tool",
      id: "old-page",
      runId: "run-2",
      status: "completed",
      toolName: "t3-code.html_render",
      output: { htmlRender: { attachmentId: "old-lamps", title: "Old lamps", height: 400 } },
    });
    const newPage = row({
      type: "dynamic_tool",
      id: "new-page",
      runId: "run-2",
      status: "completed",
      toolName: "t3-code.html_render",
      output: { htmlRender: { attachmentId: "new-lamps", title: "New lamps", height: 420 } },
    });
    expect(turnBefore([oldPage, earlier, asked], "ask", textOf)).toEqual([]);
    expect(turnBefore([oldPage, act("click"), asked], "ask", textOf)).toEqual([
      { kind: "page", page: { attachmentId: "old-lamps", title: "Old lamps", height: 400 } },
      tab,
    ]);
    expect(turnBefore([oldPage, act("click"), newPage, asked], "ask", textOf)).toEqual([
      tab,
      { kind: "page", page: { attachmentId: "new-lamps", title: "New lamps", height: 420 } },
    ]);
    // The tab stays open after an earlier question; its old pictures do not.
    expect(turnBefore([act("click"), arrow, earlier, asked], "ask", textOf)).toEqual([tab]);
  });

  it("keeps the open browser tab, once, after a click, a new page or an earlier question", () => {
    const tool = (id: string, name: string) =>
      row({
        type: "dynamic_tool",
        id,
        runId: "run-2",
        status: "completed",
        toolName: `t3-code.${name}`,
        output: {},
      });
    const arrow = sent("arrow", "run-2", "![Press Next](https://example.com/next.png)");
    expect(
      turnBefore(
        [tool("tab", "preview_open"), arrow, tool("click", "preview_act"), asked],
        "ask",
        textOf,
      ),
    ).toEqual([{ kind: "browser", tabId: null }]);
    const earlier = row({ type: "user_input_request", id: "q0", runId: "run-2", requestId: "q0" });
    expect(
      turnBefore(
        [tool("tab", "preview_open"), earlier, tool("next", "preview_navigate"), asked],
        "ask",
        textOf,
      ),
    ).toEqual([{ kind: "browser", tabId: null }]);
  });

  it("has nothing when the question is not in the thread", () => {
    expect(turnBefore([reply("early", "run-2")], "ask", textOf)).toEqual([]);
  });
});

describe("designViews", () => {
  const views = (input: Partial<Parameters<typeof designViews>[0]>) =>
    designViews({
      page: false,
      pictures: false,
      narrow: false,
      saved: "board",
      picked: null,
      ...input,
    });

  it("keeps a Page-only review on Page without offering Side by side or One big, and offers them when visuals or drafts exist", () => {
    expect(views({ page: true })).toEqual({ offered: ["page"], shown: "page" });
    expect(views({ page: true, narrow: true })).toEqual({ offered: ["page"], shown: "page" });
    expect(views({ page: true, pictures: true, saved: "big" })).toEqual({
      offered: ["page", "side", "big", "board"],
      shown: "page",
    });
    expect(views({ page: true, optionText: true })).toEqual({
      offered: ["page", "side", "big"],
      shown: "page",
    });
    expect(views({ page: true, received: true })).toEqual({
      offered: ["page", "side", "big"],
      shown: "page",
    });
    expect(views({ page: true, optionText: true, narrow: true })).toEqual({
      offered: ["page", "side"],
      shown: "page",
    });
    expect(views({ page: false, pictures: true, saved: "side" })).toEqual({
      offered: ["side", "big", "board"],
      shown: "side",
    });
  });

  it("keeps a view chosen by hand for the question on screen, if the switch offers it", () => {
    expect(views({ page: true, picked: "side" }).shown).toBe("page");
    expect(views({ page: true, optionText: true, picked: "side" }).shown).toBe("side");
    expect(views({ page: true, optionText: true, picked: "board" }).shown).toBe("page");
    expect(views({ pictures: true, picked: "big" }).shown).toBe("big");
  });

  it("shows a question with something to compare in the layout used last, as before", () => {
    expect(views({ pictures: true })).toEqual({
      offered: ["side", "big", "board"],
      shown: "board",
    });
    expect(views({ media: true })).toEqual({ offered: ["side", "big", "board"], shown: "board" });
    expect(views({ pictures: true, narrow: true })).toEqual({ offered: ["side"], shown: "side" });
  });

  it("offers no layout switch with nothing to compare, without forgetting the saved one", () => {
    expect(views({})).toEqual({ offered: ["side"], shown: "side" });
    expect(views({ saved: "big" })).toEqual({ offered: ["side"], shown: "side" });
    expect(views({ picked: "board" }).shown).toBe("side");
  });

  it("opens a browser-only question on the browser, and keeps page, pictures or mail first", () => {
    expect(views({ browser: true })).toEqual({ offered: ["side"], shown: "browser" });
    expect(views({ browser: true, narrow: true })).toEqual({
      offered: ["side"],
      shown: "browser",
    });
    expect(views({ browser: true, page: true })).toEqual({ offered: ["page"], shown: "page" });
    expect(views({ browser: true, page: true, picked: "browser" }).shown).toBe("browser");
    expect(views({ browser: true, pictures: true }).shown).toBe("board");
    expect(views({ browser: true, received: true }).shown).toBe("board");
    expect(views({ browser: true, pictures: true, picked: "browser" }).shown).toBe("browser");
    expect(views({ browser: false, picked: "browser" }).shown).toBe("side");
    expect(views({ browser: true, picked: "side" }).shown).toBe("side");
  });
});

describe("pictures for options", () => {
  const image = (alt: string, file: string) => `![${alt}](https://example.com/${file}.png)`;

  it.each([
    ["the alt text equals the label", [image("Lamp A", "a"), image("Lamp B", "b")]],
    [
      "the alt text ends with the label",
      [image("Brass garden Lamp A", "a"), image("Green garden Lamp B", "b")],
    ],
    [
      "a heading above starts with the label",
      [`## Lamp A, brass\n${image("brass", "a")}`, `**Lamp B** in green\n\n${image("green", "b")}`],
    ],
    [
      "the alt text repeats the recommended mark",
      [image("Lamp A (Recommended)", "a"), image("Lamp B", "b")],
    ],
  ])("pairs each option when %s", (_name, parts) => {
    const named = pictureNames([parts.join("\n\n")], ["Lamp A (Recommended)", "Lamp B"]);
    expect(named.options.every((alt) => alt !== null)).toBe(true);
    expect(named.shown).toEqual([]);
  });

  it("matches a one-letter label only as a whole word", () => {
    const alts = [image("Path lamp A", "a"), image("Path lamp B", "b"), image("Path lamp Ab", "c")];
    expect(pictureNames([alts.join("\n")], ["A", "B"])).toEqual({
      options: ["Path lamp A", "Path lamp B"],
      shown: ["Path lamp Ab"],
    });
    const headings = `### A: brass\n${image("one", "a")}\n### B: a green one\n${image("two", "b")}`;
    expect(pictureNames([headings], ["A", "B"])).toEqual({ options: ["one", "two"], shown: [] });
  });

  it.each([
    [
      "an option names two pictures",
      ["Lamp A", "Lamp B"],
      [image("Lamp A", "a"), image("Closer Lamp A", "a2"), image("Lamp B", "b")],
    ],
    [
      "two options share a name",
      ["Lamp A", "Lamp a"],
      [image("Garden Lamp A", "a"), image("Lamp B", "b")],
    ],
  ])("attaches none when %s", (_name, labels, parts) => {
    const named = pictureNames([parts.join("\n")], labels);
    expect(named.options).toEqual([null, null]);
    expect(named.shown).toHaveLength(parts.length);
  });

  it.each([
    ["a list of bold names", "- **Lamp A** — brass\n- **Lamp B** — green\n- **Lamp C** — blue"],
    ["bold paragraphs", "**Lamp A** is brass.\n\n**Lamp B** is green.\n\n**Lamp C** is blue."],
    ["headings without pictures", "### Lamp A\nBrass\n### Lamp B\nGreen\n### Lamp C\nBlue"],
    ["one name in the text above", "**Lamp C** is my pick."],
  ])("gives no option a picture that follows %s", (_name, text) => {
    const now = image("Current path at night", "now");
    expect(pictureNames([`${text}\n\n${now}`], ["Lamp A", "Lamp B", "Lamp C"])).toEqual({
      options: [null, null, null],
      shown: ["Current path at night"],
    });
  });

  it("gives a picture to the longer of two names, never to the shorter", () => {
    expect(pictureNames([image("Brass lamp", "a")], ["Lamp", "Brass lamp"])).toEqual({
      options: [null, "Brass lamp"],
      shown: [],
    });
  });

  it("pairs by alt text below a list of bold names, and leaves the extra picture out", () => {
    const list = "- **Lamp A** — brass\n- **Lamp B** — green";
    const pictures = [image("Lamp A", "a"), image("Lamp B", "b"), image("Path today", "now")];
    expect(pictureNames([[list, ...pictures].join("\n\n")], ["Lamp A", "Lamp B"])).toEqual({
      options: ["Lamp A", "Lamp B"],
      shown: ["Path today"],
    });
  });

  it.each([
    ["alt text", image("Lamp A next to Lamp B", "both"), ["Lamp A", "Lamp B"]],
    ["one-letter alt text", image("Lamps A and B", "both"), ["A", "B"]],
    [
      "heading",
      `## Lamp A vs Lamp B\n${image("Both", "both")}\n## Lamp C\n${image("Blue", "c")}`,
      ["Lamp A", "Lamp B", "Lamp C"],
    ],
  ])("gives no option a picture whose %s names two", (_name, text, labels) => {
    expect(pictureNames([text], labels).options.every((alt) => alt === null)).toBe(true);
  });

  it("pairs by heading beside an option that has no picture, such as a plain no", () => {
    const text = `**Lamp A**\n\n${image("brass", "a")}\n\n**Lamp B**\n\n${image("green", "b")}`;
    expect(pictureNames([text], ["Lamp A", "Lamp B", "Neither"])).toEqual({
      options: ["brass", "green", null],
      shown: [],
    });
  });

  it("keeps pictures that name no option together, with their alt texts", () => {
    const text = [image("Morning light", "m"), image("Evening light", "e")].join("\n");
    expect(pictureNames([text], ["Warm", "Cool"])).toEqual({
      options: [null, null],
      shown: ["Morning light", "Evening light"],
    });
  });

  it("reads pictures inside a fenced block as code, not pictures", () => {
    const text = ["```", image("Lamp A", "a"), "```"].join("\n");
    expect(pictureNames([text], ["Lamp A"]).shown).toEqual([]);
  });

  it("uses the option's own picture first", () => {
    const model = designModel(
      {
        ...question(["Lamp A"]),
        options: [
          { label: "Lamp A", description: "Brass", preview: image("Own lamp", "own") },
          { label: "Lamp B", description: "Green" },
        ],
      },
      [[image("Lamp A", "a"), image("Lamp B", "b")].join("\n")],
      false,
    );
    expect(model.options.map((option) => option.picture?.alt)).toEqual(["Own lamp", "Lamp B"]);
    expect(model.shown.map((picture) => picture.alt)).toEqual(["Lamp A"]);
  });

  it("in a set of questions, uses only the pictures under the matching heading", () => {
    const text = [
      `## Lamp`,
      image("Lamp A", "a"),
      image("Bench A", "x"),
      `## Bench`,
      image("Bench A", "bench-a"),
      image("Bench B", "bench-b"),
    ].join("\n");
    expect(pictureNames([text], ["Bench A", "Bench B"], "Bench", true)).toEqual({
      options: ["Bench A", "Bench B"],
      shown: [],
    });
    expect(pictureNames([text], ["Lamp A"], "Lamp", true)).toEqual({
      options: ["Lamp A"],
      shown: ["Bench A"],
    });
  });
});

describe("the text the model reads", () => {
  it("takes the newest text with pictures or a draft, else the newest text", () => {
    const withPicture = "![Lamp A](https://example.com/a.png)";
    expect(designModel(question(["Lamp A"]), [withPicture, "Pick one below."], false).message).toBe(
      withPicture,
    );
    expect(designModel(question(["Lamp A"]), ["First note", "Second note"], false).message).toBe(
      "Second note",
    );
    expect(designModel(question(["Lamp A"]), [], false).message).toBeNull();
  });

  it("reads the last quote followed by a plain fenced block as what came in and the draft", () => {
    const text = [
      "The library wrote:",
      "> Can the reading lamps stay on",
      "> until nine?",
      "",
      "My draft:",
      "```text",
      "Yes, they stay on until nine.",
      "```",
    ].join("\n");
    const model = designModel(question(["Send", "Hold"]), [text], false);
    expect(model.received).toBe("Can the reading lamps stay on\nuntil nine?");
    expect(model.draft).toBe("Yes, they stay on until nine.");
    expect(model.options.map((option) => option.text)).toEqual([null, null]);
  });

  it.each([
    ["a fence with a language", "> Weather today?\n```js\nsunny()\n```"],
    ["a quote with no fence after it", "```\nDraft first\n```\n> Then the quote"],
  ])("finds no draft in %s", (_name, text) => {
    const model = designModel(question(["Send"]), [text], false);
    expect([model.received, model.draft]).toEqual([null, null]);
    expect(model.message).toBe(text);
  });

  it("calls no draft the draft when two follow what came in", () => {
    const text = "> Lamps on until nine?\n\n```\nYes.\n```\n\n```\nNo.\n```";
    const model = designModel(question(["Yes", "No"]), [text], false);
    expect([model.received, model.draft]).toEqual(["Lamps on until nine?", null]);
  });

  it("never takes a quote beside options with their own text for a message that came in", () => {
    const options = [
      { label: "Yes", preview: "Yes, until nine." },
      { label: "No", preview: "Sorry, not this week." },
    ];
    const text = "The README says:\n\n> Lamps go off at eight.";
    const model = designModel({ ...question([]), options }, [text], false);
    expect([model.received, model.draft, model.message]).toEqual([null, null, text]);
  });

  it("keeps an option's text preview on that option, beside its picture", () => {
    const model = designModel(
      {
        ...question([]),
        options: [
          { label: "Short reply", description: "Short reply", preview: "Thanks, see you at nine." },
          {
            label: "Warm lamp",
            description: "Brass",
            preview: "![Brass lamp](https://example.com/a.png)\nSoft light.",
          },
        ],
      },
      [],
      false,
    );
    expect(model.options).toEqual([
      expect.objectContaining({
        description: null,
        picture: null,
        text: "Thanks, see you at nine.",
      }),
      expect.objectContaining({
        picture: expect.objectContaining({ alt: "Brass lamp" }),
        text: "Soft light.",
      }),
    ]);
  });
});

it("steps Left and Right through the shown items, wrapping, but not with a modifier held", () => {
  const key = (
    key: string,
    held: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {},
  ) => ({
    key,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...held,
  });
  expect(arrowStep(key("ArrowRight"), 0, 3)).toBe(1);
  expect(arrowStep(key("ArrowRight"), 2, 3)).toBe(0);
  expect(arrowStep(key("ArrowLeft"), 0, 3)).toBe(2);
  expect(arrowStep(key("ArrowUp"), 0, 3)).toBeNull();
  expect(arrowStep(key("ArrowRight"), 0, 1)).toBeNull();
  for (const held of ["ctrlKey", "altKey", "shiftKey", "metaKey"] as const) {
    expect(arrowStep(key("ArrowRight", { [held]: true }), 0, 3)).toBeNull();
  }
});

describe("turnBeforeAt", () => {
  const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 18, 12, minute));
  const reply = (id: string, runId: string, minute: number) => ({
    item: { type: "assistant_message", id, runId, startedAt: at(minute) },
  });
  const texts: Record<string, string> = {
    old: "From the morning turn",
    shown: "![Door A](https://example.com/a.png)",
    after: "A later chat",
  };
  const textOf = (id: string) => texts[id] ?? null;
  const asked = Date.UTC(2026, 11, 18, 12, 10);

  it("reads the last turn that started by the card, up to the card", () => {
    expect(
      turnBeforeAt(
        [reply("old", "run-1", 1), reply("shown", "run-2", 9), reply("after", "run-3", 20)],
        asked,
        textOf,
      ),
    ).toEqual([{ kind: "text", text: texts.shown }]);
  });

  it("finds nothing when every turn started after the card", () => {
    expect(turnBeforeAt([reply("after", "run-3", 20)], asked, textOf)).toEqual([]);
  });

  it("finds nothing in an empty thread", () => {
    expect(turnBeforeAt([], asked, textOf)).toEqual([]);
  });

  it("includes same-run html_render after askedAt and stops before a later question or later run", () => {
    const tool = (
      id: string,
      runId: string,
      minute: number,
      toolName: string,
      output: unknown,
    ) => ({
      item: {
        type: "dynamic_tool",
        id,
        runId,
        status: "completed",
        toolName,
        output,
        startedAt: at(minute),
      },
    });
    const report = { attachmentId: "porch-report", title: "Porch Lamp Growth Plan", height: 480 };
    const laterReport = { attachmentId: "later-report", title: "Later Turn Report", height: 480 };
    const afterQuestionReport = {
      attachmentId: "after-q",
      title: "After Later Question",
      height: 480,
    };

    // Post-askedAt html_render in the same runId is kept, while a subsequent run's html_render is excluded.
    expect(
      turnBeforeAt(
        [
          tool("tab", "run-2", 9, "t3-code.preview_open", {}),
          tool("page", "run-2", 11, "t3-code.html_render", { htmlRender: report }),
          tool("next-run-page", "run-3", 15, "t3-code.html_render", { htmlRender: laterReport }),
        ],
        asked,
        textOf,
      ),
    ).toEqual([
      { kind: "browser", tabId: null },
      { kind: "page", page: report },
    ]);

    // A later user_input_request in the same run stops collection so its page does not bleed back.
    expect(
      turnBeforeAt(
        [
          reply("shown", "run-2", 9),
          {
            item: {
              type: "user_input_request",
              id: "q-later",
              runId: "run-2",
              requestId: "q-later",
              startedAt: at(11),
            },
          },
          tool("after-q-page", "run-2", 12, "t3-code.html_render", {
            htmlRender: afterQuestionReport,
          }),
        ],
        asked,
        textOf,
      ),
    ).toEqual([{ kind: "text", text: texts.shown }]);
  });
});

describe("card links", () => {
  const thread = {
    environmentId: EnvironmentId.make("garden"),
    threadId: ThreadId.make("shed"),
  };

  it("classifies web links, file URLs, and blocks unsafe or malformed schemes", () => {
    expect(classifyCardLink("https://example.com/lamps")).toEqual({
      kind: "web",
      url: "https://example.com/lamps",
    });
    expect(classifyCardLink("file:///D:/garden/porch%20review.html")).toEqual({
      kind: "file",
      path: "D:/garden/porch review.html",
    });
    expect(fileUrlHostPath("file:///tmp/shed/review.html")).toBe("/tmp/shed/review.html");
    expect(fileUrlHostPath("https://example.com/review.html")).toBeNull();
    expect(classifyCardLink("javascript:alert(1)")).toEqual({ kind: "blocked" });
    expect(classifyCardLink("data:text/html,hello")).toEqual({ kind: "blocked" });
    expect(classifyCardLink("   ")).toEqual({ kind: "blocked" });
  });

  it("opens an allowed local HTML file via the existing asset endpoint in the browser", async () => {
    const opened: string[] = [];
    const requested: unknown[] = [];
    const outcome = await openCardFileLink("D:/garden/review.html", {
      httpBaseUrl: "http://127.0.0.1:5752",
      thread,
      createAssetUrl: async (resource) => {
        requested.push(resource);
        return { _tag: "Success", value: { relativeUrl: "/api/assets/tok/review.html" } };
      },
      openInBrowser: async (url) => {
        opened.push(url);
      },
      openInEditor: null,
    });
    expect(outcome).toBe("browser");
    expect(requested).toEqual([
      { _tag: "media-file", threadId: thread.threadId, path: "D:/garden/review.html" },
    ]);
    expect(opened).toEqual(["http://127.0.0.1:5752/api/assets/tok/review.html"]);
  });

  it("falls back to editor or returns unsupported when a file path is outside what the server allows", async () => {
    const editorOpened: string[] = [];
    const outsideEditor = await openCardFileLink("/outside/secret-notes.txt", {
      httpBaseUrl: "http://127.0.0.1:5752",
      thread,
      createAssetUrl: async () => ({ _tag: "Failure", cause: new Error("disallowed") }),
      openInBrowser: async () => undefined,
      openInEditor: async (path) => {
        editorOpened.push(path);
        return true;
      },
    });
    expect(outsideEditor).toBe("editor");
    expect(editorOpened).toEqual(["/outside/secret-notes.txt"]);

    const outsideNoEditor = await openCardFileLink("/outside/secret-notes.txt", {
      httpBaseUrl: "http://127.0.0.1:5752",
      thread,
      createAssetUrl: async () => ({ _tag: "Failure", cause: new Error("disallowed") }),
      openInBrowser: async () => undefined,
      openInEditor: null,
    });
    expect(outsideNoEditor).toBe("unsupported");

    const interrupted = await openCardFileLink("D:/garden/review.html", {
      httpBaseUrl: "http://127.0.0.1:5752",
      thread,
      createAssetUrl: async () => ({ _tag: "Interrupted" }),
      openInBrowser: async () => undefined,
      openInEditor: null,
    });
    expect(interrupted).toBe("interrupted");
  });

  it("skips the asset endpoint when a card has no owner thread", async () => {
    const requested: unknown[] = [];
    const editorOpened: string[] = [];
    const withEditor = await openCardFileLink("D:/garden/setup.exe", {
      httpBaseUrl: "http://127.0.0.1:5752",
      thread: null,
      createAssetUrl: async (resource) => {
        requested.push(resource);
        return { _tag: "Success", value: { relativeUrl: "/api/assets/tok/setup.exe" } };
      },
      openInBrowser: async () => undefined,
      openInEditor: async (path) => {
        editorOpened.push(path);
        return true;
      },
    });
    expect(withEditor).toBe("editor");
    expect(requested).toEqual([]);
    expect(editorOpened).toEqual(["D:/garden/setup.exe"]);

    const withoutEditor = await openCardFileLink("D:/garden/setup.exe", {
      httpBaseUrl: "http://127.0.0.1:5752",
      thread: null,
      createAssetUrl: async (resource) => {
        requested.push(resource);
        return { _tag: "Success", value: { relativeUrl: "/api/assets/tok/setup.exe" } };
      },
      openInBrowser: async () => undefined,
      openInEditor: null,
    });
    expect(withoutEditor).toBe("unsupported");
    expect(requested).toEqual([]);
  });
});

describe("Screen Sight origin in Design Area", () => {
  const note =
    'Clean up the timer card.\n\n[Screen Sight ref ss_20261218_163512_a3f1 | Window: "Garden Lamps — Porch Timer" (Left screen, 1280x720) | Trigger: tier0_local | Clip: 2.4s clip, 4 keyframes | Cursor focus: (412, 628) over "Save Schedule"]';

  it("preserves Screen Sight origin across sibling browser actions and earlier questions in the same run", () => {
    const rows = [
      {
        item: {
          type: "user_message",
          id: "u1",
          runId: "run-2",
          messageId: "msg-u1",
          text: note,
        },
      },
      {
        item: {
          type: "dynamic_tool",
          id: "t1",
          runId: "run-2",
          status: "completed",
          toolName: "mcp__t3-code__preview_open",
          input: { tabId: "tab-1" },
        },
      },
      {
        item: {
          type: "dynamic_tool",
          id: "t2",
          runId: "run-2",
          status: "completed",
          toolName: "mcp__t3-code__preview_act",
          input: { tabId: "tab-1" },
        },
      },
      { item: { type: "user_input_request", id: "q1", runId: "run-2", requestId: "q1" } },
      { item: { type: "user_input_request", id: "q2", runId: "run-2", requestId: "q2" } },
    ];

    const entries = turnBefore(rows, "q2", () => null);
    const origin = designScreenSightOrigin(entries);
    expect(origin?.refId).toBe("ss_20261218_163512_a3f1");
    expect(origin?.windowTitle).toBe("Garden Lamps — Porch Timer");
    expect(origin?.cursorLabel).toBe("Save Schedule");
    expect(entries.some((entry) => entry.kind === "browser")).toBe(true);
    expect(sameTurnEntries(entries, [...entries])).toBe(true);
  });

  it("falls back to card body refs and returns null when no Screen Sight ref is present", () => {
    expect(
      designScreenSightOrigin([{ kind: "text", text: "Pick a lamp." }], "Two lamp looks."),
    ).toBeNull();
    const fromBody = designScreenSightOrigin(
      [],
      "Updated layout from Screen Sight ref ss_20261218_164500_b4c2.",
    );
    expect(fromBody?.refId).toBe("ss_20261218_164500_b4c2");
    expect(fromBody?.windowTitle).toBeNull();
  });
});
