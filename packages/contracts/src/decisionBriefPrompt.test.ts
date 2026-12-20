import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DECISION_BRIEF_LIMITS,
  DECISION_BRIEF_SELECTOR_INSTRUCTIONS,
  DECISION_BRIEF_VERSION,
  sanitizeSpanText,
  validateDecisionBrief,
  validateSelectorReply,
  type DecisionBriefSelectorSlots,
  type DecisionBriefV1,
} from "./decisionBriefPrompt.ts";
import { ExecutionEnvironmentCapabilities } from "./environment.ts";

const decodeCapabilities = Schema.decodeSync(ExecutionEnvironmentCapabilities);

function sailboatBrief(): DecisionBriefV1 {
  return {
    version: DECISION_BRIEF_VERSION,
    decisionKey: "envA\u0000threadA\u0000runA\u0000requestA\u0000q1",
    revision: "rev7",
    headline: "Choose how far to roll out the sailboat edit.",
    summary: "Both test clips are ready for review.",
    keyFacts: [
      { text: "2 pilots ready", source: "s2" },
      { text: "18 remaining", source: "s2" },
    ],
    media: [
      { artifactId: "v2", kind: "video", label: "Pilot 2", source: "s3" },
      { artifactId: "v3", kind: "video", label: "Pilot 3", source: "s4" },
      {
        artifactId: "p1",
        kind: "image",
        label: "Before",
        pair: "sail",
        role: "before",
        source: "s5",
      },
      {
        artifactId: "p2",
        kind: "image",
        label: "After",
        pair: "sail",
        role: "after",
        source: "s6",
      },
    ],
    optionStakes: [
      { index: 0, label: "All remaining", text: "Apply the edit to all 18 videos.", source: "s7" },
      {
        index: 1,
        label: "One more test",
        text: "Edit one video and pause for review.",
        source: "s8",
      },
    ],
    sourceTrace: {
      headline: ["s1"],
      summary: ["s2"],
      sources: {
        s1: { item: "ask1", field: "questions[0].question" },
        s2: { item: "job4", field: "output", lines: [3, 4] },
        s3: { item: "job4", field: "output", lines: [5, 5], file: "v2", revision: "r2" },
        s4: { item: "job4", field: "output", lines: [6, 6], file: "v3", revision: "r3" },
        s5: { item: "read1", field: "input.file_path", file: "p1", revision: "r4" },
        s6: { item: "read2", field: "input.file_path", file: "p2", revision: "r5" },
        s7: { item: "ask1", field: "questions[0].options[0].description" },
        s8: { item: "ask1", field: "questions[0].options[1].description" },
      },
    },
  };
}

describe("decisionBriefPrompt contract constants", () => {
  it("exports version decision-brief@1.0.0 and non-empty selector instructions", () => {
    expect(DECISION_BRIEF_VERSION).toBe("decision-brief@1.0.0");
    expect(DECISION_BRIEF_SELECTOR_INSTRUCTIONS).toContain("Return only allowed IDs as JSON");
    expect(DECISION_BRIEF_SELECTOR_INSTRUCTIONS).toContain("Never recommend or act");
  });

  it("decodes future integer versions of voiceConverseStream and decisionBrief capabilities", () => {
    const decoded = decodeCapabilities({
      repositoryIdentity: true,
      voiceConverseStream: 2,
      decisionBrief: 3,
    });
    expect(decoded.voiceConverseStream).toBe(2);
    expect(decoded.decisionBrief).toBe(3);
  });
});

describe("validateDecisionBrief", () => {
  it("accepts a valid DecisionBrief v1 including NUL-delimited keys and before/after pairs", () => {
    const result = validateDecisionBrief(sailboatBrief(), {
      expectedOptions: ["All remaining", "One more test"],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.brief.version).toBe(DECISION_BRIEF_VERSION);
      expect(result.brief.keyFacts).toHaveLength(2);
      expect(result.brief.media).toHaveLength(4);
      expect(result.brief.optionStakes).toHaveLength(2);
    }
  });

  it("allows null option stake text with no source and zero keyFacts", () => {
    const brief = sailboatBrief();
    const candidate = {
      ...brief,
      keyFacts: [],
      media: [{ artifactId: "rep1", kind: "report" as const, label: "Launch plan", source: "s2" }],
      optionStakes: [
        { index: 0, label: "All remaining", text: null },
        {
          index: 1,
          label: "One more test",
          text: "Edit one video and pause for review.",
          source: "s8",
        },
      ],
    };
    const result = validateDecisionBrief(candidate);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.brief.optionStakes[0]).toEqual({
        index: 0,
        label: "All remaining",
        text: null,
      });
    }
  });

  it("rejects extra fields at every level", () => {
    const base = sailboatBrief();

    const cases: ReadonlyArray<unknown> = [
      { ...base, recommendation: "All remaining" },
      { ...base, keyFacts: [{ text: "2 pilots ready", source: "s2", extra: true }] },
      {
        ...base,
        media: [
          { artifactId: "v2", kind: "video", label: "Pilot 2", source: "s3", url: "https://x" },
        ],
      },
      {
        ...base,
        optionStakes: [{ index: 0, label: "All remaining", text: null, recommended: true }],
      },
      { ...base, sourceTrace: { ...base.sourceTrace, extraTrace: [] } },
      {
        ...base,
        sourceTrace: {
          ...base.sourceTrace,
          sources: {
            ...base.sourceTrace.sources,
            s1: { item: "ask1", field: "q", rawPath: "/secret/file" },
          },
        },
      },
    ];

    for (const candidate of cases) {
      const result = validateDecisionBrief(candidate);
      expect(result.ok).toBe(false);
    }
  });

  it("rejects overlong headline/summary, >4 keyFacts, bad media kind, duplicate artifactIds, and broken pairs", () => {
    const base = sailboatBrief();

    expect(
      validateDecisionBrief({
        ...base,
        headline: "x".repeat(DECISION_BRIEF_LIMITS.maxHeadlineChars + 1),
      }).ok,
    ).toBe(false);
    expect(validateDecisionBrief({ ...base, summary: "Line 1\nLine 2" }).ok).toBe(false);
    expect(
      validateDecisionBrief({
        ...base,
        keyFacts: [
          { text: "a", source: "s2" },
          { text: "b", source: "s2" },
          { text: "c", source: "s2" },
          { text: "d", source: "s2" },
          { text: "e", source: "s2" },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateDecisionBrief({
        ...base,
        media: [{ artifactId: "x1", kind: "pdf", label: "Spec", source: "s2" }],
      }).ok,
    ).toBe(false);
    expect(
      validateDecisionBrief({
        ...base,
        media: [
          { artifactId: "v2", kind: "video", label: "Clip A", source: "s3" },
          { artifactId: "v2", kind: "audio", label: "Clip B", source: "s4" },
        ],
      }).ok,
    ).toBe(false);
    // Incomplete pair (only before, no after)
    expect(
      validateDecisionBrief({
        ...base,
        media: [
          {
            artifactId: "p1",
            kind: "image",
            label: "Before",
            pair: "porch",
            role: "before",
            source: "s5",
          },
        ],
      }).ok,
    ).toBe(false);
    // Duplicate role in pair
    expect(
      validateDecisionBrief({
        ...base,
        media: [
          {
            artifactId: "p1",
            kind: "image",
            label: "Before 1",
            pair: "porch",
            role: "before",
            source: "s5",
          },
          {
            artifactId: "p2",
            kind: "image",
            label: "Before 2",
            pair: "porch",
            role: "before",
            source: "s6",
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it("rejects out-of-order optionStakes, mismatched expectedOptions, and null text with source", () => {
    const base = sailboatBrief();

    expect(
      validateDecisionBrief({
        ...base,
        optionStakes: [
          { index: 1, label: "All remaining", text: null },
          { index: 0, label: "One more test", text: null },
        ],
      }).ok,
    ).toBe(false);

    expect(
      validateDecisionBrief(base, { expectedOptions: ["One more test", "All remaining"] }).ok,
    ).toBe(false);

    expect(
      validateDecisionBrief({
        ...base,
        optionStakes: [
          { index: 0, label: "All remaining", text: null, source: "s7" },
          { index: 1, label: "One more test", text: null },
        ],
      }).ok,
    ).toBe(false);
  });

  it("strips individual claims whose source does not resolve instead of rejecting the whole brief", () => {
    const base = sailboatBrief();
    const candidate = {
      ...base,
      keyFacts: [
        { text: "2 pilots ready", source: "s2" },
        { text: "Unverified count", source: "s_missing" },
      ],
      media: [
        { artifactId: "v2", kind: "video" as const, label: "Pilot 2", source: "s3" },
        { artifactId: "v_ghost", kind: "audio" as const, label: "Bell", source: "s_missing" },
        {
          artifactId: "p1",
          kind: "image" as const,
          label: "Before",
          pair: "sail",
          role: "before" as const,
          source: "s5",
        },
        {
          artifactId: "p2",
          kind: "image" as const,
          label: "After",
          pair: "sail",
          role: "after" as const,
          source: "s_missing",
        },
      ],
      optionStakes: [
        { index: 0, label: "All remaining", text: "Invented guarantee", source: "s_missing" },
        {
          index: 1,
          label: "One more test",
          text: "Edit one video and pause for review.",
          source: "s8",
        },
      ],
      sourceTrace: {
        ...base.sourceTrace,
        summary: ["s_missing"],
      },
    };

    const result = validateDecisionBrief(candidate);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Summary stripped because its trace did not resolve.
    expect(result.brief.summary).toBeUndefined();
    expect(result.brief.sourceTrace.summary).toBeUndefined();
    // Only grounded keyFact kept.
    expect(result.brief.keyFacts).toEqual([{ text: "2 pilots ready", source: "s2" }]);
    // Ungrounded audio AND orphaned half of broken pair stripped; grounded video kept.
    expect(result.brief.media).toEqual([
      { artifactId: "v2", kind: "video", label: "Pilot 2", source: "s3" },
    ]);
    // Ungrounded stake stripped to null while preserving option order and label.
    expect(result.brief.optionStakes).toEqual([
      { index: 0, label: "All remaining", text: null },
      {
        index: 1,
        label: "One more test",
        text: "Edit one video and pause for review.",
        source: "s8",
      },
    ]);
  });

  it("rejects the brief if headline has no resolving source", () => {
    const base = sailboatBrief();
    const result = validateDecisionBrief({
      ...base,
      sourceTrace: { ...base.sourceTrace, headline: ["s_missing"] },
    });
    expect(result.ok).toBe(false);
  });
});

describe("sanitizeSpanText", () => {
  it("redacts API keys, JWTs, bearer headers, PEM blocks, and credentialed/signed URLs", () => {
    const raw =
      "Use sk-proj-abcdefghijklmnop1234 with Bearer tok_9876543210abc and https://gardener:secretpw@pond.example.test/data?sig=xyz999 plus api_key=mySecretVal123";
    const clean = sanitizeSpanText(raw, { maxLength: 400 });
    expect(clean).not.toContain("sk-proj-");
    expect(clean).not.toContain("tok_9876543210abc");
    expect(clean).not.toContain("secretpw");
    expect(clean).not.toContain("mySecretVal123");
    expect(clean).toContain("[redacted]");
    expect(clean).toContain("[redacted-url]");
  });

  it("replaces Windows, UNC, POSIX, and home absolute paths with opaque tokens", () => {
    const raw =
      "Saved D:\\garden\\clips\\porch-lamp.mp4, /Users/alex/porch/plan.html, ~/notes/fence.md, and \\\\fileserver\\share\\bell.wav";
    const clean = sanitizeSpanText(raw, { maxLength: 400 });
    expect(clean).not.toContain("porch-lamp.mp4");
    expect(clean).not.toContain("/Users/alex");
    expect(clean).not.toContain("~/notes");
    expect(clean).not.toContain("fileserver");
    expect(clean).toBe("Saved [path], [path], [path], and [path]");
  });

  it("preserves safe ratios and caps overlong spans cleanly", () => {
    expect(sanitizeSpanText("2/4 clips ready before/after porch repaint")).toBe(
      "2/4 clips ready before/after porch repaint",
    );
    const capped = sanitizeSpanText("a".repeat(500), { maxLength: 40 });
    expect(capped.length).toBeLessThanOrEqual(40);
    expect(capped.endsWith("…")).toBe(true);
  });
});

describe("validateSelectorReply", () => {
  const slots: DecisionBriefSelectorSlots = {
    headlineIds: ["h1"],
    scopeIds: ["sc1", "sc2"],
    factIds: ["f1", "f2", "f3", "f4", "f5"],
    mediaIds: ["v2", "v3", "p1", "p2"],
    stakeOptionIds: [["o1a", "o1b"], ["o2a"]],
  };

  it("accepts a valid reply with nulls allowed in scopeId and stakeIds", () => {
    const res = validateSelectorReply(
      {
        headlineId: "h1",
        scopeId: null,
        factIds: ["f1", "f2"],
        mediaIds: ["v2", "p1", "p2"],
        stakeIds: ["o1a", null],
      },
      slots,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.reply.stakeIds).toEqual(["o1a", null]);
    }
  });

  it("rejects foreign IDs across slots, duplicate IDs, extra fields, and wrong stakeIds count", () => {
    // Foreign ID: scope ID placed into factIds
    expect(
      validateSelectorReply(
        {
          headlineId: "h1",
          scopeId: "sc1",
          factIds: ["sc2"],
          mediaIds: [],
          stakeIds: [null, null],
        },
        slots,
      ).ok,
    ).toBe(false);

    // Foreign stake ID: option 1 ID placed into option 0 slot
    expect(
      validateSelectorReply(
        { headlineId: "h1", scopeId: "sc1", factIds: [], mediaIds: [], stakeIds: ["o2a", null] },
        slots,
      ).ok,
    ).toBe(false);

    // Duplicate factId
    expect(
      validateSelectorReply(
        {
          headlineId: "h1",
          scopeId: "sc1",
          factIds: ["f1", "f1"],
          mediaIds: [],
          stakeIds: [null, null],
        },
        slots,
      ).ok,
    ).toBe(false);

    // Duplicate mediaId
    expect(
      validateSelectorReply(
        {
          headlineId: "h1",
          scopeId: "sc1",
          factIds: [],
          mediaIds: ["v2", "v2"],
          stakeIds: [null, null],
        },
        slots,
      ).ok,
    ).toBe(false);

    // Wrong stakeIds length
    expect(
      validateSelectorReply(
        { headlineId: "h1", scopeId: "sc1", factIds: [], mediaIds: [], stakeIds: ["o1a"] },
        slots,
      ).ok,
    ).toBe(false);

    // Extra field
    expect(
      validateSelectorReply(
        {
          headlineId: "h1",
          scopeId: "sc1",
          factIds: [],
          mediaIds: [],
          stakeIds: [null, null],
          extra: 1,
        },
        slots,
      ).ok,
    ).toBe(false);

    // More than 4 facts
    expect(
      validateSelectorReply(
        {
          headlineId: "h1",
          scopeId: "sc1",
          factIds: ["f1", "f2", "f3", "f4", "f5"],
          mediaIds: [],
          stakeIds: [null, null],
        },
        slots,
      ).ok,
    ).toBe(false);
  });
});
