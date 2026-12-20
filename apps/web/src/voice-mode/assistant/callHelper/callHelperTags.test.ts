import { describe, expect, it } from "vite-plus/test";
import { isTaskReviewAsk, readReply, readTags } from "./callHelperTags";

describe("callHelperTags task-first navigation tags", () => {
  it("parses open-task, triage-start, next-task, skip-task, and card-note tags", () => {
    expect(
      readTags(
        '{open-task "Porch Lamp"} {triage-start} {next-task} {skip-task} {card-note "Try warm bronze finish"} Opening it now.',
      ),
    ).toEqual([
      { kind: "open-task", ref: "Porch Lamp" },
      { kind: "triage-start" },
      { kind: "next-task" },
      { kind: "skip-task" },
      { kind: "card-note", text: "Try warm bronze finish" },
    ]);

    expect(readTags("{open-task highest-leverage}")).toEqual([
      { kind: "open-task", ref: "highest-leverage" },
    ]);
  });

  it("keeps open-task when the user asks to review the highest-leverage or named waiting task", () => {
    const top = readReply(
      '{open-task "highest leverage"} Opening the top waiting card.',
      "Take me to the highest leverage one to review",
      { afterAsk: false, names: ["Porch Lamp"], canOpenTask: () => true },
    );
    expect(top.tags).toEqual([{ kind: "open-task", ref: "highest leverage" }]);
    expect(top.openDropped).toBeUndefined();

    const named = readReply(
      '{open-task "Porch Lamp"} Pulling up Porch Lamp.',
      "Show me the Porch Lamp card",
      { afterAsk: false, names: ["Porch Lamp"], canOpenTask: (n) => n === "Porch Lamp" },
    );
    expect(named.tags).toEqual([{ kind: "open-task", ref: "Porch Lamp" }]);
  });

  it("drops unasked or negated open-task tags (negative guards)", () => {
    const unasked = readReply(
      '{open-task "Porch Lamp"} Opening Porch Lamp.',
      "What is the weather forecast today?",
      { afterAsk: false, names: ["Porch Lamp"], canOpenTask: () => true },
    );
    expect(unasked.tags).toEqual([]);
    expect(unasked.openDropped?.name).toBe("Porch Lamp");

    const negated = readReply(
      '{open-task "Porch Lamp"} Opening Porch Lamp.',
      "Don't open Porch Lamp, just tell me about it",
      { afterAsk: false, names: ["Porch Lamp"], canOpenTask: () => true },
    );
    expect(negated.tags).toEqual([]);
    expect(negated.openDropped?.name).toBe("Porch Lamp");
    expect(isTaskReviewAsk("Don't review the waiting tasks")).toBe(false);
    expect(isTaskReviewAsk("Take me to the highest leverage one to review")).toBe(true);
  });

  it("guards triage-start, next-task, skip-task, and card-note with positive and negative cases", () => {
    // triage-start: positive vs 2 negatives
    expect(
      readReply("{triage-start} Starting Guided Triage.", "Let's walk through the waiting tasks", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([{ kind: "triage-start" }]);
    expect(
      readReply("{triage-start} Starting.", "Don't start triage right now", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([]);
    expect(
      readReply("{triage-start} Starting.", "How many porch lamps do we need?", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([]);

    // next-task: positive vs 2 negatives
    expect(
      readReply("{next-task} Moving to the next card.", "Next task please", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([{ kind: "next-task" }]);
    expect(
      readReply("{next-task} Moving on.", "Don't move to the next one yet", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([]);
    expect(
      readReply("{next-task} Moving on.", "Tell me more about Garden Fence", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([]);

    // skip-task: positive vs 2 negatives
    expect(
      readReply("{skip-task} Skipping this one.", "Skip this card for now", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([{ kind: "skip-task" }]);
    expect(
      readReply("{skip-task} Skipping.", "Don't skip this card", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([]);
    expect(
      readReply("{skip-task} Skipping.", "That rain chart looks good", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([]);

    // card-note: positive vs 2 negatives
    expect(
      readReply('{card-note "Use cedar posts"} Added that note.', "Add a note to use cedar posts", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([{ kind: "card-note", text: "Use cedar posts" }]);
    expect(
      readReply('{card-note "Use cedar posts"} Added.', "Don't add a note about cedar posts", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([]);
    expect(
      readReply('{card-note "   "} Added.', "Add a note", {
        afterAsk: false,
        names: [],
      }).tags,
    ).toEqual([]);
  });
});
