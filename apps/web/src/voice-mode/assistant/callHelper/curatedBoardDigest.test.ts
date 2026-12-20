import { describe, expect, it } from "vite-plus/test";

import {
  boardText,
  type BoardDecisionCard,
  type BoardInput,
  type BoardRequest,
  type BoardThread,
} from "./callHelperBoard";
import {
  buildCuratedBoardDigest,
  estimateBoardTokens,
  measureBoardDigestSavings,
  parseTaskDetails,
} from "./curatedBoardDigest";
import type { TalkLine } from "./callHelperWords";

const BASE_MS = 1_760_000_000_000;
const clock = (ms: number) => {
  const mins = Math.floor((ms - BASE_MS) / 60_000);
  return `9:${String(15 + Math.max(0, mins)).padStart(2, "0")} AM`;
};

function makeVerboseTaskDetails(input: {
  readonly context: string;
  readonly visuals?: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly desc: string }>;
  readonly clickOnly?: boolean;
}): string {
  const lines = [`Context: "${input.context}"`];
  if (input.visuals) lines.push(`Visuals: ${input.visuals}`);
  lines.push("Options:");
  for (const opt of input.options) {
    lines.push(`- "${opt.label}": "${opt.desc}"`);
  }
  lines.push(
    input.clickOnly
      ? "Answer mode: Click-only in Tasks (needs your click on the card)"
      : "Answer mode: Answerable by voice or click",
  );
  return lines.join("\n");
}

function makeRealistic20ThreadFixture(): BoardInput {
  const idleThreads: BoardThread[] = [
    { name: "Garden Fence", about: 'finished its last work · in project "Backyard"' },
    { name: "Rain Chart", about: 'finished its last work · in project "Weather"' },
    { name: "Bike Route", about: 'idle · in project "Outdoors"' },
    { name: "Library Shelf", about: 'finished its last work · in project "Home"' },
    { name: "Bakery Menu", about: 'idle · in project "Kitchen"' },
    { name: "Seed Order", about: 'finished its last work · in project "Garden"' },
    { name: "Bird Bath", about: 'idle · in project "Garden"' },
    { name: "Kite Club", about: 'finished its last work · in project "Outdoors"' },
    { name: "Tool Shed", about: 'idle · in project "Backyard"' },
    { name: "Herb Box", about: 'finished its last work · in project "Kitchen"' },
    { name: "Patio Rug", about: 'idle · in project "Backyard"' },
    { name: "Front Gate", about: 'finished its last work · in project "Backyard"' },
    { name: "Compost Bin", about: 'idle · in project "Garden"' },
    { name: "Window Box", about: 'finished its last work · in project "Garden"' },
    { name: "Gravel Path", about: 'idle · in project "Backyard"' },
    { name: "Rain Barrel", about: 'finished its last work · in project "Weather"' },
  ];

  const porchDetails = makeVerboseTaskDetails({
    context:
      "Compared two weatherproof porch sconces for the front steps. Warm White keeps glare low at dusk while Cool White brightens the walkway numbers.",
    visuals: 'rendered page "Porch Lamp Comparison" and 2 pictures',
    options: [
      { label: "Warm White (Recommended)", desc: "Warm White (Recommended)" },
      { label: "Cool White", desc: "Apply this choice and continue." },
      { label: "Keep current fixture", desc: "Apply this choice and continue." },
    ],
  });

  const paintDetails = makeVerboseTaskDetails({
    context:
      "Ready to submit the exterior trim paint order for six gallons of satin cedar finish. This places a live store order so it requires your direct click.",
    visuals: "1 picture",
    options: [
      { label: "Submit paint order (Recommended)", desc: "Submit paint order" },
      { label: "Hold order for now", desc: "Hold order for now" },
    ],
    clickOnly: true,
  });

  const greenhouseDetails = makeVerboseTaskDetails({
    context:
      "The greenhouse fan controller can trigger at 78 F or 82 F depending on whether you keep seedlings on the upper bench.",
    options: [
      {
        label: "78 F threshold",
        desc: "Starts airflow earlier for tender seedlings on the top shelf.",
      },
      { label: "82 F threshold", desc: "Saves battery draw and runs quieter on mild afternoons." },
    ],
  });

  const mapleDetails = makeVerboseTaskDetails({
    context:
      "Arborist note lists two pruning windows for the maple tree before summer leaf growth thickens.",
    options: [
      { label: "Thursday morning", desc: "Thursday morning" },
      { label: "Saturday afternoon", desc: "Saturday afternoon" },
    ],
  });

  const gutterDetails = makeVerboseTaskDetails({
    context:
      "Leaf guard estimate came back for the south roof gutter section with aluminum mesh clips.",
    options: [
      { label: "Approve roof gutter work", desc: "Approve roof gutter work" },
      { label: "Request another quote", desc: "Request another quote" },
    ],
    clickOnly: true,
  });

  const activeThreads: BoardThread[] = [
    {
      name: "Porch Lamp",
      about: 'waiting for the user · in project "Garden lamps"',
      waitingQuestion: "Pick the porch lamp bulb color",
      taskDetails: porchDetails,
    },
    {
      name: "Paint Shop",
      about: 'waiting for the user · in project "Paint shop"',
      waitingQuestion: "Confirm the exterior paint order",
      taskDetails: paintDetails,
    },
    {
      name: "Greenhouse Fan",
      about: 'working now · in project "Garden"',
    },
  ];

  const requests: BoardRequest[] = [
    {
      id: "R1",
      short: "porch lamp",
      topic: "compare porch lamp bulbs",
      thread: "Porch Lamp",
      main: false,
      state: "question",
      parent: null,
      team: false,
      split: false,
      from: null,
      words: "compare porch lamp bulbs",
      startedAtMs: BASE_MS - 4 * 60_000,
      told: "yes",
      question: "Pick the porch lamp bulb color",
      task: true,
      taskDetails: porchDetails,
      qa: [],
    },
    {
      id: "R2",
      short: "greenhouse fan",
      topic: "check greenhouse thermostat curve",
      thread: "Greenhouse Fan",
      main: false,
      state: "working",
      parent: null,
      team: false,
      split: false,
      from: null,
      words: "check greenhouse fan curve",
      startedAtMs: BASE_MS - 90_000,
      told: "started",
      qa: [],
    },
    {
      id: "R3",
      short: "rain chart",
      topic: "export weekly rain totals",
      thread: "Rain Chart",
      main: false,
      state: "done",
      parent: null,
      team: false,
      split: false,
      from: null,
      words: "export weekly rain totals",
      startedAtMs: BASE_MS - 8 * 60_000,
      result: "Exported April rainfall totals showing 42 mm across six wet mornings.",
      toldResult: "Exported April rainfall totals showing 42 mm across six wet mornings.",
      told: "yes",
      qa: [],
    },
  ];

  const waitingCards: BoardDecisionCard[] = [
    {
      id: "env\u0000run-paint\u0000order",
      title: "Confirm the exterior paint order",
      ownerTitle: "Paint Shop",
      taskDetails: paintDetails,
    },
    {
      id: "env\u0000run-fan\u0000temp",
      title: "Pick greenhouse fan trigger temperature",
      ownerTitle: "Greenhouse Fan",
      taskDetails: greenhouseDetails,
    },
    {
      id: "env\u0000run-maple\u0000prune",
      title: "Choose maple tree pruning slot",
      ownerTitle: "Maple Tree",
      taskDetails: mapleDetails,
    },
    {
      id: "env\u0000run-gutter\u0000guard",
      title: "Approve south roof gutter mesh",
      ownerTitle: "Roof Gutter",
      taskDetails: gutterDetails,
    },
  ];

  const talk: TalkLine[] = [
    {
      who: "user",
      text: "Check the porch lamp bulbs and also kick off the greenhouse fan curve.",
      atMs: BASE_MS - 3 * 60_000,
    },
    {
      who: "helper",
      text: "On it. Checking porch lamp bulbs and greenhouse fan curve.",
      atMs: BASE_MS - 2 * 60_000 - 50_000,
    },
    {
      who: "thread",
      threadTitle: "Porch Lamp",
      text: "The warm white sconce cuts dusk glare by half. The cool white unit lights the house numbers.",
      atMs: BASE_MS - 90_000,
      heardChars: 48,
    },
    {
      who: "helper",
      text: "Paint Shop also has an order confirmation waiting.",
      atMs: BASE_MS - 45_000,
      heardChars: 0,
    },
  ];

  return {
    title: "Everything",
    hub: true,
    screen: { title: "Porch Lamp", front: true },
    screenHistory: ["Porch Lamp", "Garden Fence", "Rain Chart"],
    lastScreenSwitchByVoice: "open",
    focus: { id: "R1", name: "Porch Lamp" },
    known: [...activeThreads, ...idleThreads],
    callLatest:
      "Checked all backyard work items for the afternoon. Porch Lamp and Paint Shop are waiting on your pick, while Greenhouse Fan is still checking temperatures.",
    typed: [{ text: "Keep warm bulbs under 12 watts", atMs: BASE_MS - 60_000 }],
    requests,
    waitingCards,
    talk,
    nowMs: BASE_MS,
    clock,
  };
}

describe("buildCuratedBoardDigest token reduction and compression", () => {
  it("cuts redundant board token count by >=45% on a realistic 20-thread fixture while preserving all exact names and choices", () => {
    const fixture = makeRealistic20ThreadFixture();
    const baseline = boardText(fixture);
    const savings = measureBoardDigestSavings(fixture, {
      taskLeverage: {
        "req:R1": { blockingCount: 2, askedAtMs: BASE_MS - 4 * 60_000 },
        "env\u0000run-paint\u0000order": {
          urgent: true,
          clickOnly: true,
          askedAtMs: BASE_MS - 5 * 60_000,
        },
      },
    });

    expect(savings.baselineChars).toBe(baseline.length);
    expect(savings.baselineTokens).toBeGreaterThan(1_000);
    expect(savings.tokenReductionPct).toBeGreaterThanOrEqual(45);
    expect(savings.curatedTokens).toBeLessThanOrEqual(900);

    const out = savings.digest.text;
    // Compresses idle/finished threads into a compact 1-line index preserving every exact name.
    expect(savings.digest.stats.compressedIdleCount).toBeGreaterThanOrEqual(14);
    expect(out).toContain("Idle/done threads (");
    expect(out).toContain('"Garden Fence"');
    expect(out).toContain('"Bike Route"');
    expect(out).toContain('"Rain Barrel"');

    // Dedupes identical option label/description strings and shared boilerplate descriptions.
    expect(savings.digest.stats.dedupedOptionDescriptions).toBeGreaterThanOrEqual(5);

    // Highlights Top 3 waiting tasks with leverage badges and summarizes overflow cleanly.
    expect(savings.digest.stats.waitingTaskCount).toBe(5);
    expect(savings.digest.stats.highlightedTaskCount).toBe(3);
    expect(out).toContain("[Blocks 2]");
    expect(out).toContain("[Urgent, click-only]");
    expect(out).toContain("[Quick pick]");
    expect(out).toContain("More in Tasks (2):");
    expect(out).toContain('"Approve south roof gutter mesh" [1-Way Click, click-only]');

    // Preserves every exact choice label of Top-3 tasks and keeps overflow tasks visible.
    expect(out).toContain('"Warm White (Recommended)"');
    expect(out).toContain('"Cool White"');
    expect(out).toContain('"Keep current fixture"');
    expect(out).toContain('"Submit paint order"');
    expect(out).toContain('"Hold order for now"');
    expect(out).toContain('"Thursday morning"');
    expect(out).toContain('"Saturday afternoon"');
    expect(out).toContain('"Pick greenhouse fan trigger temperature" [Quick pick]');
  });

  it("enforces click-only trust invariants: keeps click-only marker and strips accidental (Recommended)", () => {
    const fixture = makeRealistic20ThreadFixture();
    const res = buildCuratedBoardDigest({
      ...fixture,
      taskLeverage: {
        "env\u0000run-paint\u0000order": {
          urgent: true,
          clickOnly: true,
          askedAtMs: BASE_MS - 5 * 60_000,
        },
      },
    });
    expect(res.text).toContain("click-only");
    expect(res.text).toContain("Click-only in Tasks (needs your click on the card)");
    // Click-only option had "(Recommended)" in raw input; digest must strip it.
    expect(res.text).toContain('"Submit paint order"');
    expect(res.text).not.toContain('"Submit paint order (Recommended)"');
    // Overflow click-only card still retains its explicit click-only marker.
    expect(res.text).toContain('"Approve south roof gutter mesh" [1-Way Click, click-only]');

    const parsed = parseTaskDetails(
      'Options:\n- "Ship now (Recommended)": "Ship now"\nAnswer mode: Click-only in Tasks',
    );
    expect(parsed.clickOnly).toBe(true);
    expect(parsed.options[0]?.label).toBe("Ship now");
    expect(parsed.options[0]?.recommended).toBe(false);
  });

  it("preserves exact modality labels: spoke, typed, cut off, and not heard", () => {
    const fixture = makeRealistic20ThreadFixture();
    const res = buildCuratedBoardDigest(fixture);
    expect(res.text).toContain("[spoke ");
    expect(res.text).toContain("[typed ");
    expect(res.text).toContain("cut off");
    expect(res.text).toContain("[not heard");
    expect(res.text).toContain("Typed lines are already in this thread; never re-send.");
  });

  it("renders active Design Area and Tasks surfaces so /tasks never reports 'no thread open'", () => {
    const fixture: BoardInput = {
      ...makeRealistic20ThreadFixture(),
      screen: { title: null, front: true },
    };

    const designArea = buildCuratedBoardDigest({
      ...fixture,
      activeSurface: {
        kind: "design-area",
        cardKey: "env\u0000run-gutter\u0000guard",
        cardTitle: "Approve south roof gutter mesh",
        ownerTitle: "Roof Gutter",
        activeView: "before-after",
      },
    });
    expect(designArea.text).toContain(
      'Screen: Design Area "Approve south roof gutter mesh" (from "Roof Gutter", view: before-after)',
    );
    expect(designArea.text).not.toContain("Screen: no thread open");
    // Open Design Area card ranked #5 gets promoted into expanded Waiting in Tasks with full choices!
    expect(designArea.text).toContain('"Approve roof gutter work"');

    const tasksView = buildCuratedBoardDigest({
      ...fixture,
      activeSurface: { kind: "tasks" },
    });
    expect(tasksView.text).toContain("Screen: Tasks view");
    expect(tasksView.text).not.toContain("Screen: no thread open");
  });

  it("surfaces what changed since the previous turn in a tiny <delta> block and expands referenced idle threads", () => {
    const turn1Fixture = makeRealistic20ThreadFixture();
    const turn1 = buildCuratedBoardDigest(turn1Fixture);
    expect(turn1.delta.items).toHaveLength(0);
    expect(turn1.text).not.toContain("<delta");

    // Turn 2: R2 finishes, screen switches to Garden Fence, and one waiting card clears.
    const turn2Fixture: BoardInput = {
      ...turn1Fixture,
      nowMs: BASE_MS + 2 * 60_000,
      screen: { title: "Garden Fence", front: true },
      requests: turn1Fixture.requests.map((r) =>
        r.id === "R2"
          ? { ...r, state: "done" as const, result: "Fan curve stays below 34 dB at 78 F." }
          : r,
      ),
      waitingCards: (turn1Fixture.waitingCards ?? []).filter(
        (c) => c.id !== "env\u0000run-maple\u0000prune",
      ),
    };

    const turn2 = buildCuratedBoardDigest({
      ...turn2Fixture,
      previousDigestState: turn1.state,
      currentUtterance: "What changed on bike route?",
      curatedSummaries: {
        "Bike Route": {
          title: "Bike Route",
          summary: "Bike Route has three loop drafts ready along the river trail.",
          tags: ["river trail", "loop"],
        },
      },
    });

    expect(turn2.text).toContain('<delta since="9:15 AM">');
    expect(turn2.text).toContain('R2 "check greenhouse thermostat curve": working -> done');
    expect(turn2.text).toContain('-Task cleared: "Choose maple tree pruning slot"');
    // Referenced idle thread "Bike Route" is expanded with its curated summary instead of compressed!
    expect(turn2.text).toContain(
      '- "Bike Route" | Bike Route has three loop drafts ready along the river trail. [river trail, loop]',
    );
  });

  it("respects a tight maxTokens budget without dropping click-only flags or Top-3 choice labels", () => {
    const fixture = makeRealistic20ThreadFixture();
    const tight = buildCuratedBoardDigest({
      ...fixture,
      taskLeverage: {
        "env\u0000run-paint\u0000order": {
          urgent: true,
          clickOnly: true,
          askedAtMs: BASE_MS - 5 * 60_000,
        },
      },
      maxTokens: 450,
    });
    expect(tight.stats.truncatedToBudget).toBe(true);
    expect(tight.stats.estimatedTokens).toBeLessThan(
      estimateBoardTokens(boardText(fixture)) * 0.55,
    );
    expect(tight.text).toContain("click-only");
    expect(tight.text).toContain('"Warm White (Recommended)"');
    expect(tight.text).toContain('"Submit paint order"');
  });
});
