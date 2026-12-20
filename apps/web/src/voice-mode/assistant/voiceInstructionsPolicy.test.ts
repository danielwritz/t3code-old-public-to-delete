import { describe, expect, it } from "vite-plus/test";

import { isHoldOrUnfinished } from "./voiceEndpointing";
import { VOICE_SILENT_REPLY } from "./voiceInstructions";
import {
  callMoveTarget,
  classifyTriageIntent,
  isGoBackCommand,
  isSilentReply,
  openThreadTarget,
} from "./voiceInstructionsPolicy";

describe("isHoldOrUnfinished", () => {
  it.each([
    ["Ask forecast to… actually, wait.", true],
    ["Let me finish.", true],
    ["Hold on.", true],
    ["Um, give me a second", true],
    ["Tell forecast to include weekend forecast and", true],
    ["Ask forecast to…", true],
    ["", true],
    ["Uh, let me read through this a second.", true],
    ["Did the library reply?", false],
    ["Wait for the build to finish, then tell me.", false],
    ["When does it rain?", false],
    ["Why?", false],
  ])("%j -> %s", (utterance, expected) => {
    expect(isHoldOrUnfinished(utterance)).toBe(expected);
  });

  it("holds every quiet or unfinished synthetic turn", () => {
    for (const utterance of [
      "Open the garden thread actually I meant",
      "Please just listen while I work this out",
      "I'd like to start a call in",
      "Stay quiet for now",
      "Tell the garden team to",
      "I need a second to think",
      "Hold on while I look",
      "Don't respond yet",
      "Wait I'm still reading this",
      "Let me finish",
      "Hang on a moment",
      "Can you move the call to the",
      "Did the librarian reply about",
      "Take me to the next one unless",
      "Switch back to",
      "What I was going to ask is",
    ]) {
      expect(isHoldOrUnfinished(utterance), utterance).toBe(true);
    }
  });
});

describe("isSilentReply", () => {
  it("treats only the exact silent token as deliberate silence", () => {
    expect(isSilentReply(` ${VOICE_SILENT_REPLY}\n`)).toBe(true);
    expect(isSilentReply(`${VOICE_SILENT_REPLY} Okay.`)).toBe(false);
  });
});

describe("isGoBackCommand", () => {
  it.each([
    "Go back",
    "Take me back",
    "Take me back to the thread I was looking at",
    "Previous thread",
    "Open the previous thread",
    "Go back to where I was",
  ])("matches %j and keeps openThreadTarget null", (utterance) => {
    expect(isGoBackCommand(utterance)).toBe(true);
    expect(openThreadTarget(utterance)).toBeNull();
  });

  it.each([
    "Back to Everything",
    "Take me back to Everything",
    "Push back on that",
    "Ask back",
    "Roll back",
    "Go back to Porch Lamp",
    "Don't go back",
    "Go back and fix the porch lamp",
  ])("rejects negative case %j", (utterance) => {
    expect(isGoBackCommand(utterance)).toBe(false);
  });

  it("keeps 'back to Everything' targeting Everything via callMoveTarget", () => {
    expect(callMoveTarget("Back to Everything")).toEqual({ kind: "everything" });
    expect(callMoveTarget("Take me back to Everything")).toEqual({ kind: "everything" });
  });
});

describe("classifyTriageIntent", () => {
  it.each([
    ["open tasks", { kind: "open-tasks" }],
    ["Show my tasks, please", { kind: "open-tasks" }],
    ["Can you open the tasks panel?", { kind: "open-tasks" }],
    ["walk me through my tasks", { kind: "start-triage" }],
    ["highest priority task", { kind: "start-triage" }],
    ["Start task triage", { kind: "start-triage" }],
    ["next task", { kind: "next-task" }],
    ["Okay, next one", { kind: "next-task" }],
    ["next approval", { kind: "next-task" }],
    ["first pending", { kind: "next-task" }],
    ["previous task", { kind: "prev-task" }],
    ["last task", { kind: "prev-task" }],
    ["skip this one", { kind: "skip-task" }],
    ["skip for now", { kind: "skip-task" }],
    ["snooze this for an hour", { kind: "snooze-task", preset: "1h" }],
    ["snooze until tomorrow", { kind: "snooze-task", preset: "tomorrow" }],
    ["snooze this indefinitely", { kind: "snooze-task", preset: "indefinite" }],
    ["snooze this for later", { kind: "snooze-task", preset: "later" }],
    ["open design area", { kind: "open-proof" }],
    ["show the proof", { kind: "open-proof" }],
    ["show before and after", { kind: "open-proof" }],
  ] as const)("matches %j -> %j", (utterance, expected) => {
    expect(classifyTriageIntent(utterance)).toEqual(expected);
  });

  it.each([
    // Negated commands
    "don't skip",
    "don't skip this one",
    "not the next one",
    "do not open tasks",
    "never snooze until tomorrow",
    // Questions and capability checks
    "what is the next task?",
    "what's the next approval?",
    "which is the highest priority task?",
    "is there a previous task?",
    "should I skip this one?",
    "can we snooze this for an hour?",
    "open tasks?",
    // Multi-clause / multi-sentence utterances
    "skip this one and check Porch Lamp",
    "open tasks, then summarize Garden Fence",
    "Open tasks. Check Rain Chart.",
    "show before and after and tell me what changed",
    "snooze this for an hour because I'm busy",
    // Unrelated or nuanced utterances that belong to Call Helper / thread nav
    "walk me through the Porch Lamp options",
    "snooze this for three days",
    "skip the Garden Fence test",
    "previous thread",
    "open Garden Fence",
    "show the proof for Porch Lamp",
    "I think we should skip this one",
    "skip this one, actually never mind",
    "hold on, next task",
  ])("rejects %j so Call Helper handles it", (utterance) => {
    expect(classifyTriageIntent(utterance)).toBeNull();
  });
});
