import { describe, expect, it } from "vite-plus/test";

import {
  ADAPTIVE_SILENCE_COMPLETE_MS,
  ADAPTIVE_SILENCE_CRISP_MS,
  ADAPTIVE_SILENCE_TRAILING_MS,
  adaptiveSilenceLimitMs,
  createVoiceEndpointCoordinator,
  decideAdaptiveSilence,
  decideEndpoint,
  type VoiceEndpointHint,
  type VoiceEndpointInput,
  type VoiceFinalUtterance,
} from "./voiceEndpointing";

const input = (text: string, patch: Partial<VoiceEndpointInput> = {}): VoiceEndpointInput => ({
  text,
  stable: true,
  muted: false,
  cancelled: false,
  protectedTurn: false,
  ...patch,
});

describe("decideEndpoint", () => {
  it.each([
    ["Check the export status.", {}, "commit"],
    ["Why?", {}, "commit"],
    ["Wait, you just cut me off.", {}, "commit"],
    ["I want the export and", {}, "stitch"],
    ["Open the garden thread actually I meant", {}, "stitch"],
    ["I'd like to start a call in", {}, "stitch"],
    ["Tell the delivery team to", {}, "stitch"],
    ["Can you move the call to the", {}, "stitch"],
    ["Did the librarian reply about", {}, "stitch"],
    ["Take me to the next one unless", {}, "stitch"],
    ["Switch back to", {}, "stitch"],
    ["What I was going to ask is", {}, "stitch"],
    ["Please just listen while I work this out", {}, "hold"],
    ["Stay quiet for now", {}, "hold"],
    ["I need a second to think", {}, "hold"],
    ["Hold on while I look", {}, "hold"],
    ["Don't respond yet", {}, "hold"],
    ["Wait I'm still reading this", {}, "hold"],
    ["Let me finish", {}, "hold"],
    ["Hang on a moment", {}, "hold"],
    ["Back to Everything", {}, "commit"],
    ["Start a second call here", {}, "commit"],
    ["Can we transfer calls yet", {}, "commit"],
    ["Send it to the...", {}, "stitch"],
    ["No, the other one.", {}, "stitch"],
    ["Uh, let me read through this a second.", {}, "hold"],
    ["Check the export status.", { stable: false }, "stitch"],
    ["Check the export status.", { protectedTurn: true }, "stitch"],
    ["Check the export status.", { muted: true }, "discard"],
    ["Check the export status.", { cancelled: true }, "discard"],
  ] as const)("%s %o → %s", (text, patch, verdict) => {
    expect(decideEndpoint(input(text, patch))).toBe(verdict);
  });
});

describe("decideAdaptiveSilence", () => {
  it("uses 900 ms (0 ms stitch) for crisp complete commands and short questions", () => {
    expect(
      decideAdaptiveSilence({
        text: "Check the porch lamp status.",
        stable: true,
        fallbackMs: 1_500,
      }),
    ).toEqual({
      silenceLimitMs: ADAPTIVE_SILENCE_CRISP_MS,
      stitchGraceMs: 0,
      tier: "crisp",
    });

    expect(
      adaptiveSilenceLimitMs({
        text: "What did the rain chart report?",
        stable: true,
        fallbackMs: 1_500,
      }),
    ).toBe(900);
  });

  it("uses 1,450 ms for multi-clause thoughts or unstable tentative partials", () => {
    expect(
      decideAdaptiveSilence({
        text: "Check the porch lamp first, then read the garden fence summary.",
        stable: true,
        fallbackMs: 1_500,
      }),
    ).toEqual({
      silenceLimitMs: ADAPTIVE_SILENCE_COMPLETE_MS,
      stitchGraceMs: null,
      tier: "complete",
    });

    expect(
      adaptiveSilenceLimitMs({
        text: "Check the porch lamp status and let me know if the garden fence sensor reported rain today.",
        stable: true,
        fallbackMs: 1_500,
      }),
    ).toBe(1_450);

    // Unstable tentative tail waits 1,450 ms rather than snapping early at 900 ms.
    expect(
      adaptiveSilenceLimitMs({
        text: "Check the porch lamp",
        stable: false,
        fallbackMs: 1_500,
      }),
    ).toBe(1_450);
  });

  it("uses 2,800 ms for trailing thoughts, pause requests, and Hold-to-Continue (#283)", () => {
    for (const trailing of [
      "I checked the porch lamp and",
      "Look at the rain chart because",
      "Move the garden fence so",
      "It looked like",
      "Check the lamp um",
      "Send the note to the...",
      "Hold on while I look",
    ]) {
      expect(
        adaptiveSilenceLimitMs({ text: trailing, stable: true, fallbackMs: 1_500 }),
        trailing,
      ).toBe(ADAPTIVE_SILENCE_TRAILING_MS);
    }

    expect(
      adaptiveSilenceLimitMs({
        text: "Check the porch lamp.",
        stable: true,
        holdToContinue: true,
        fallbackMs: 1_500,
      }),
    ).toBe(2_800);
  });

  it("falls back to the flat silence preset when disabled or before live words arrive", () => {
    expect(
      decideAdaptiveSilence({
        text: "",
        stable: true,
        fallbackMs: 1_500,
      }),
    ).toEqual({ silenceLimitMs: 1_500, stitchGraceMs: null, tier: "fallback" });

    expect(
      decideAdaptiveSilence({
        text: "Open the porch lamp.",
        stable: true,
        enabled: false,
        fallbackMs: 1_800,
      }),
    ).toEqual({ silenceLimitMs: 1_800, stitchGraceMs: null, tier: "fallback" });
  });
});

describe("createVoiceEndpointCoordinator", () => {
  it("commits each final utterance once, deduplicates repeats, and drops invalidated turns", () => {
    const commits: VoiceFinalUtterance[] = [];
    const coordinator = createVoiceEndpointCoordinator({
      hints: false,
      prepare: () => {},
      commit: (utterance) => commits.push(utterance),
    });

    const first = { callId: "a", generation: 1, revision: 0 };
    expect(coordinator.final(first, input("Check the export status."))).toBe("commit");
    expect(coordinator.final(first, input("Check the export status."))).toBe("discard");

    expect(
      coordinator.final({ callId: "a", generation: 2, revision: 0 }, input("Hold on while I look")),
    ).toBe("hold");
    expect(
      coordinator.final(
        { callId: "a", generation: 3, revision: 0 },
        input("Check the export status.", { muted: true }),
      ),
    ).toBe("discard");

    coordinator.invalidate("a", "mute");
    expect(commits.map((entry) => entry.text)).toEqual(["Check the export status."]);
  });

  it("defers speculative prep until prepareIfReady, aborts on resumed speech, and skips hold/fragment turns", () => {
    const preps: Array<{ readonly hint: VoiceEndpointHint; readonly signal: AbortSignal }> = [];
    const commits: VoiceFinalUtterance[] = [];
    const coordinator = createVoiceEndpointCoordinator({
      hints: true,
      deferPrepare: true,
      prepare: (hint, signal) => preps.push({ hint, signal }),
      commit: (utterance) => commits.push(utterance),
    });

    const ref1 = { callId: "lamp", generation: 1, revision: 1 };
    coordinator.speechStart({ callId: "lamp", generation: 1, revision: 0 });
    coordinator.partial(ref1, input("Check the porch lamp status."));
    // Deferred: does not prepare until the ~500 ms quiet trigger fires.
    expect(preps).toHaveLength(0);

    expect(coordinator.prepareIfReady("lamp")).toBe(true);
    expect(preps).toHaveLength(1);
    expect(preps[0]!.hint).toMatchObject({
      callId: "lamp",
      route: "status",
      source: "local",
      text: "Check the porch lamp status.",
    });
    expect(preps[0]!.signal.aborted).toBe(false);

    // Resuming speech aborts the speculative hint and clears readiness.
    coordinator.invalidate("lamp", "resumed-speech");
    expect(preps[0]!.signal.aborted).toBe(true);
    expect(coordinator.prepareIfReady("lamp")).toBe(false);

    // Negative cases: unfinished fragments and pause/hold phrases never trigger speculative prep.
    coordinator.partial(
      { callId: "lamp", generation: 1, revision: 2 },
      input("Check the porch lamp and"),
    );
    expect(coordinator.prepareIfReady("lamp")).toBe(false);
    coordinator.partial(
      { callId: "lamp", generation: 1, revision: 3 },
      input("Hold on while I look"),
    );
    expect(coordinator.prepareIfReady("lamp")).toBe(false);
    expect(
      coordinator.final(
        { callId: "lamp", generation: 1, revision: 3 },
        input("Hold on while I look"),
      ),
    ).toBe("hold");
    expect(commits).toEqual([]);
  });
});
