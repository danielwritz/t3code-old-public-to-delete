import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadAliasIndex,
  extractReferenceNumbers,
  formatAmbiguityPrompt,
  resolveSpokenTarget,
  stripDecorativeEmoji,
} from "./threadAliasIndex";

function sampleIndex() {
  return buildThreadAliasIndex({
    threads: [
      {
        threadId: "t-porch",
        title: "🔦 Porch Lamp",
        project: "Garden lamps",
        state: "waiting for the user",
        waiting: true,
        tags: ["warm bulb", "porch timer"],
        summary: "Comparing warm white and cool white porch fixture mockups.",
      },
      {
        threadId: "t-fence",
        title: "Garden Fence - PR #293",
        project: "Backyard",
        state: "working now",
        tags: ["cedar posts", "gate latch"],
        summary: "Drafting cedar post spacing and gate hardware notes.",
      },
      {
        threadId: "t-video",
        title: "Bakery Menu Promo (Issue #279)",
        project: "Bakery",
        state: "working now",
        tags: ["video rollout", "short clip"],
        summary: "Coordinating video rollout clips for the seasonal bakery menu.",
      },
      {
        threadId: "t-paint-notes",
        title: "Paint Shop Inventory",
        project: "Paint shop",
        state: "idle",
        summary: "Tracking satin and matte exterior paint cans.",
      },
      {
        threadId: "t-paint-trim",
        title: "Paint Shop Trim Order",
        project: "Paint shop",
        state: "waiting for the user",
        waiting: true,
        summary: "Waiting on trim gloss pick before ordering cans.",
      },
      {
        threadId: "t-rain",
        title: "Rain Chart",
        project: "Weather",
        state: "finished its last work",
        summary: "Weekly rainfall bar chart for April.",
      },
      {
        threadId: "t-archived",
        title: "Old Shed Roof",
        project: "Backyard",
        state: "idle",
        archived: true,
      },
      {
        threadId: "t-settled",
        title: "Spring Compost Bin",
        project: "Backyard",
        state: "finished its last work",
        settled: true,
      },
    ],
    cards: [
      {
        cardKey: "env\u0000run-porch\u0000pick",
        title: "Porch Lamp bulb tone",
        ownerThreadId: "t-porch",
        ownerTitle: "Porch Lamp",
        project: "Garden lamps",
        tags: ["bulb mockup"],
      },
      {
        cardKey: "env\u0000run-paint\u0000gloss",
        title: "Paint Shop exterior trim sheen",
        ownerThreadId: "t-paint-trim",
        ownerTitle: "Paint Shop Trim Order",
        project: "Paint shop",
        clickOnly: true,
        urgent: true,
      },
    ],
  });
}

describe("stripDecorativeEmoji and extractReferenceNumbers", () => {
  it("strips leading emojis and symbols cleanly while keeping readable text", () => {
    expect(stripDecorativeEmoji("🛠️ Porch Lamp ★")).toBe("Porch Lamp");
    expect(stripDecorativeEmoji("• 🔦 Garden Fence #293")).toBe("Garden Fence #293");
  });

  it("extracts PR, issue, and hash reference numbers", () => {
    expect(extractReferenceNumbers("Review PR #293 and issue 279 (#404)")).toEqual([
      { kind: "pr", value: "293" },
      { kind: "issue", value: "279" },
      { kind: "number", value: "404" },
    ]);
  });
});

describe("resolveSpokenTarget positive matches", () => {
  it("resolves short spoken references like 'the porch one' and strips emojis", () => {
    const index = sampleIndex();
    const res = resolveSpokenTarget("take me to the porch one", index);
    expect(res.kind).toBe("match");
    if (res.kind === "match") {
      expect(res.threadId).toBe("t-porch");
      expect(res.cardKey).toBe("env\u0000run-porch\u0000pick");
      expect(res.confidence).toBeGreaterThanOrEqual(0.84);
    }

    const exact = index.resolve("open porch lamp");
    expect(exact.kind).toBe("match");
    if (exact.kind === "match") {
      expect(exact.threadId).toBe("t-porch");
      expect(exact.confidence).toBe(1);
    }
  });

  it("resolves semantic alias tags like 'the video rollout'", () => {
    const index = sampleIndex();
    const res = index.resolve("open the video rollout");
    expect(res.kind).toBe("match");
    if (res.kind === "match") {
      expect(res.threadId).toBe("t-video");
      expect(res.confidence).toBeGreaterThanOrEqual(0.9);
    }
  });

  it("resolves blocker queries like 'whatever's blocking paint shop' strictly to the waiting card", () => {
    const index = sampleIndex();
    const res = index.resolve("whatever's blocking paint shop");
    expect(res.kind).toBe("match");
    if (res.kind === "match") {
      expect(res.entry.kind).toBe("task");
      expect(res.threadId).toBe("t-paint-trim");
      expect(res.cardKey).toBe("env\u0000run-paint\u0000gloss");
      expect(res.confidence).toBeGreaterThanOrEqual(0.9);
    }
  });

  it("resolves PR numbers (#293) and issue numbers (#279)", () => {
    const index = sampleIndex();

    const pr = index.resolve("show me PR 293");
    expect(pr.kind).toBe("match");
    if (pr.kind === "match") {
      expect(pr.threadId).toBe("t-fence");
      expect(pr.matchedBy).toBe("ref-number");
      expect(pr.confidence).toBeGreaterThanOrEqual(0.97);
    }

    const issue = index.resolve("open issue #279");
    expect(issue.kind).toBe("match");
    if (issue.kind === "match") {
      expect(issue.threadId).toBe("t-video");
      expect(issue.matchedBy).toBe("ref-number");
      expect(issue.confidence).toBeGreaterThanOrEqual(0.97);
    }
  });

  it("tolerates common STT sound-alike slips such as 'porch lamb' for 'Porch Lamp'", () => {
    const index = sampleIndex();
    const res = index.resolve("take me to porch lamb");
    expect(res.kind).toBe("match");
    if (res.kind === "match") {
      expect(res.threadId).toBe("t-porch");
      expect(res.confidence).toBeGreaterThanOrEqual(0.8);
    }
  });
});

describe("resolveSpokenTarget strict ambiguity and negative guards", () => {
  it("returns ambiguous instead of guessing when two threads match equally well", () => {
    const index = buildThreadAliasIndex({
      threads: [
        { threadId: "t-porch-lamp", title: "Porch Lamp Wiring", state: "working now" },
        { threadId: "t-porch-steps", title: "Porch Steps Stain", state: "working now" },
      ],
    });
    const res = index.resolve("take me to the porch one");
    expect(res.kind).toBe("ambiguous");
    if (res.kind === "ambiguous") {
      expect(res.candidates).toHaveLength(2);
      expect(res.candidates.map((c) => c.threadId).sort()).toEqual([
        "t-porch-lamp",
        "t-porch-steps",
      ]);
      expect(formatAmbiguityPrompt(res.candidates.map((c) => c.entry))).toContain(
        "Porch Lamp Wiring",
      );
    }
  });

  it("returns ambiguous when a project has two separate waiting blocker cards", () => {
    const index = buildThreadAliasIndex({
      threads: [{ threadId: "t-paint", title: "Paint Shop Hub", project: "Paint shop" }],
      cards: [
        {
          cardKey: "env\u0000r1\u0000color",
          title: "Choose wall shade",
          ownerThreadId: "t-paint",
          project: "Paint shop",
        },
        {
          cardKey: "env\u0000r2\u0000primer",
          title: "Approve primer coat",
          ownerThreadId: "t-paint",
          project: "Paint shop",
          clickOnly: true,
        },
      ],
    });
    const res = index.resolve("what's blocking paint shop");
    expect(res.kind).toBe("ambiguous");
    if (res.kind === "ambiguous") {
      expect(res.candidates).toHaveLength(2);
      expect(res.candidates.map((c) => c.cardKey).sort()).toEqual([
        "env\u0000r1\u0000color",
        "env\u0000r2\u0000primer",
      ]);
    }
  });

  it("returns none when blocker query targets a project with zero waiting items", () => {
    const index = sampleIndex();
    const res = index.resolve("what's blocking weather");
    expect(res.kind).toBe("none");
  });

  it("rejects negated commands so 'don't open porch lamp' never navigates", () => {
    const index = sampleIndex();
    expect(index.resolve("don't open porch lamp").kind).toBe("none");
    expect(index.resolve("not the porch one").kind).toBe("none");
    expect(index.resolve("never mind rain chart").kind).toBe("none");
  });

  it("rejects vague filler, generic single words, and excluded archived/settled threads", () => {
    const index = sampleIndex();
    expect(index.resolve("the one").kind).toBe("none");
    expect(index.resolve("open it").kind).toBe("none");
    expect(index.resolve("go to sleep").kind).toBe("none");
    expect(index.resolve("open old shed roof").kind).toBe("none");
    expect(index.resolve("open spring compost bin").kind).toBe("none");
  });

  it("rejects explicit PR vs Issue reference mismatch on the same number", () => {
    const index = buildThreadAliasIndex({
      threads: [{ threadId: "t-issue", title: "Garden Fence Issue #293", state: "working now" }],
    });
    expect(index.resolve("open PR 293").kind).toBe("none");
    expect(index.resolve("open #293").kind).toBe("match");
  });
});
