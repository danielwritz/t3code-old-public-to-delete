import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, MessageId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";

import { everythingRefOf } from "../../voiceCallIntents";
import { createCallHelper, type ThreadSettled } from "./callHelper";
import {
  boardThreads,
  createCallHelperTaskNav,
  createThreadWatchers,
  extractPendingQuestionDetails,
  formatWorkflowDecisionCard,
  hubThreadNamed,
  isDroppedWait,
  isHubCall,
  lookRunOutcome,
  performVoiceGoBack,
  questionWaitStep,
  resolveVisitedThreads,
  screenNow,
  sendPlan,
  sendTurnInput,
  TASK_WAIT_LIMIT_MS,
  typedSince,
  waitKind,
  watchTurnWith,
} from "./callHelperHost";
import { workflowDecisionCards } from "../../../components/everything-requests/workflowDecisionCards.logic";
import type { TriageItem } from "../../../components/everything-requests/triageQueue.logic";
import { useDesignAreaStore } from "../../../designAreaStore";
import { BRIEF_VOICE_TEXT_HINT } from "../../voiceMessageFormat";
import { SECOND_LOOK_HEADER, secondLookRuns } from "./callHelperSecondLook";

it("sends the helper's words in the target thread's own mode", () => {
  const shell = {
    id: ThreadId.make("seed-packets"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-5-5",
    },
    runtimeMode: "approval-required",
    interactionMode: "plan",
  } as const;
  const input = sendTurnInput(
    shell,
    "Sort the seed packets by month.",
    MessageId.make("m1"),
    "2026-03-02T14:00:00.000Z",
  );
  expect(input).toMatchObject({
    threadId: shell.id,
    modelSelection: shell.modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "plan",
    dispatchMode: "queue",
  });
});

const env = EnvironmentId.make("garden-server");
const shell = (
  title: string,
  updatedAt: string,
  extra: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell =>
  ({
    id: ThreadId.make(title),
    environmentId: env,
    projectId: "garden",
    title,
    updatedAt,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    lineage: { parentThreadId: null, relationshipToParent: null },
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    ...extra,
  }) as unknown as EnvironmentThreadShell;
const running = { status: "running" } as EnvironmentThreadShell["runtime"];
const garden = "garden" as EnvironmentThreadShell["projectId"];
const inProject = (projectId: string) => projectId as EnvironmentThreadShell["projectId"];
const titles = (projectId: EnvironmentThreadShell["projectId"]) =>
  ({ paint: "Paint shop", lamps: "Garden lamps" })[projectId as string] ?? null;
const hubOptions = { crossProject: true, projectTitle: titles };

it("puts waiting threads first, then working ones, then the newest, past the oldest ones", () => {
  const old = Array.from({ length: 20 }, (_, i) =>
    shell(`Old note ${i}`, `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`),
  );
  const shells = [
    ...old,
    shell("Seed order", "2026-03-02T10:00:00Z"),
    shell("Rain gauge", "2025-11-01T09:00:00Z", { hasPendingApprovals: true }),
    shell("Bird bath", "2025-10-01T09:00:00Z", { hasPendingUserInput: true }),
    shell("Lamp timer", "2025-12-01T00:00:00Z", { runtime: running }),
  ];
  const board = boardThreads(shells, env, garden);
  expect(board).toHaveLength(15);
  expect(boardThreads(shells, env, garden, hubOptions)).toEqual(board);
  expect(board.slice(0, 4)).toEqual([
    { threadId: "Rain gauge", title: "Rain gauge", state: "waiting for the user" },
    { threadId: "Bird bath", title: "Bird bath", state: "waiting for the user" },
    { threadId: "Lamp timer", title: "Lamp timer", state: "working now" },
    { threadId: "Seed order", title: "Seed order", state: "idle" },
  ]);
  expect(board.map((t) => t.title)).not.toContain("Old note 0");
});

it("adds busy threads from other projects with their project's name on the hub call", () => {
  const board = boardThreads(
    [
      shell("Seed order", "2026-03-02T10:00:00Z"),
      shell("Door colours", "2026-03-02T09:00:00Z", {
        projectId: inProject("paint"),
        runtime: running,
      }),
      shell("Lamp shades", "2026-03-02T08:00:00Z", {
        projectId: inProject("lamps"),
        hasPendingUserInput: true,
      }),
      shell("Fence stain", "2026-03-02T07:00:00Z", {
        projectId: inProject("gone"),
        runtime: running,
      }),
    ],
    env,
    garden,
    hubOptions,
  );
  expect(board).toEqual([
    { threadId: "Seed order", title: "Seed order", state: "idle" },
    {
      threadId: "Lamp shades",
      title: "Lamp shades",
      state: 'waiting for the user · in project "Garden lamps"',
      project: "Garden lamps",
    },
    {
      threadId: "Door colours",
      title: "Door colours",
      state: 'working now · in project "Paint shop"',
      project: "Paint shop",
    },
    {
      threadId: "Fence stain",
      title: "Fence stain",
      state: "working now · in another project",
      project: "",
    },
  ]);
});

it("leaves out other projects' idle, finished, settled, archived, unlisted and far threads", () => {
  const paint = inProject("paint");
  const board = boardThreads(
    [
      shell("Idle brush", "2026-03-02T09:00:00Z", { projectId: paint }),
      shell("Done brush", "2026-03-02T09:00:00Z", {
        projectId: paint,
        runtime: { status: "completed" } as EnvironmentThreadShell["runtime"],
      }),
      shell("Settled brush", "2026-03-02T09:00:00Z", {
        projectId: paint,
        runtime: running,
        settledAt: "2026-03-02T09:30:00Z",
      }),
      shell("Override brush", "2026-03-02T09:00:00Z", {
        projectId: paint,
        runtime: running,
        settledOverride: "settled",
      }),
      shell("Archived brush", "2026-03-02T09:00:00Z", {
        projectId: paint,
        runtime: running,
        archivedAt: "2026-03-02T09:30:00Z",
      }),
      shell("Helper brush", "2026-03-02T09:00:00Z", {
        projectId: paint,
        runtime: running,
        lineage: {
          parentThreadId: ThreadId.make("Idle brush"),
          relationshipToParent: "subagent",
        } as EnvironmentThreadShell["lineage"],
      }),
      shell("Far brush", "2026-03-02T09:00:00Z", {
        projectId: paint,
        runtime: running,
        environmentId: EnvironmentId.make("shed-server"),
      }),
    ],
    env,
    garden,
    hubOptions,
  );
  expect(board).toEqual([]);
});

it("caps the board at 15 project threads and 8 from other projects, newest first", () => {
  const board = boardThreads(
    [
      ...Array.from({ length: 20 }, (_, i) =>
        shell(`Bed ${i}`, `2026-03-01T00:00:${String(i).padStart(2, "0")}Z`),
      ),
      ...Array.from({ length: 12 }, (_, i) =>
        shell(`Brush ${i}`, `2026-03-02T00:00:${String(i).padStart(2, "0")}Z`, {
          projectId: inProject("paint"),
          runtime: running,
        }),
      ),
    ],
    env,
    garden,
    hubOptions,
  );
  expect(board).toHaveLength(23);
  expect(board.filter((t) => t.project === undefined)).toHaveLength(15);
  expect(board.filter((t) => t.project !== undefined).map((t) => t.title)).toEqual(
    Array.from({ length: 8 }, (_, i) => `Brush ${11 - i}`),
  );
});

it("keeps an older waiting thread from another project when 9 are working", () => {
  const paint = inProject("paint");
  const working = Array.from({ length: 9 }, (_, i) =>
    shell(`Brush ${i}`, `2026-03-02T00:00:${String(i).padStart(2, "0")}Z`, {
      projectId: paint,
      runtime: running,
    }),
  );
  const waiting = shell("Old ladder", "2026-01-01T00:00:00Z", {
    projectId: inProject("lamps"),
    hasPendingApprovals: true,
  });
  const titlesOf = (shells: EnvironmentThreadShell[]) =>
    boardThreads(shells, env, garden, hubOptions).map((t) => t.title);
  expect(titlesOf([...working, waiting])).toEqual([
    "Old ladder",
    ...Array.from({ length: 7 }, (_, i) => `Brush ${8 - i}`),
  ]);
  // Not waiting: the older thread is the one cut, and an idle one is never added.
  expect(
    titlesOf([...working, { ...waiting, hasPendingApprovals: false, runtime: running }]),
  ).toEqual(Array.from({ length: 8 }, (_, i) => `Brush ${8 - i}`));
  expect(titlesOf([...working.slice(0, 3), { ...waiting, hasPendingApprovals: false }])).toEqual([
    "Brush 2",
    "Brush 1",
    "Brush 0",
  ]);
});

it("a normal call shows only its own project, even when another project is busy", () => {
  const shells = [
    shell("Seed order", "2026-03-02T10:00:00Z"),
    shell("Rain gauge", "2026-03-02T08:00:00Z", { runtime: running }),
    shell("Bird bath", "2026-03-02T07:00:00Z", { hasPendingUserInput: true }),
    shell("Door colours", "2026-03-02T09:00:00Z", {
      projectId: inProject("paint"),
      runtime: running,
    }),
    shell("Lamp shades", "2026-03-02T09:00:00Z", {
      projectId: inProject("lamps"),
      hasPendingApprovals: true,
    }),
  ];
  for (const options of [{}, { crossProject: false, projectTitle: titles }]) {
    expect(boardThreads(shells, env, garden, options).map((t) => t.title)).toEqual([
      "Bird bath",
      "Rain gauge",
      "Seed order",
    ]);
  }
  expect(boardThreads(shells, env, garden, hubOptions).map((t) => t.title)).toEqual([
    "Bird bath",
    "Rain gauge",
    "Seed order",
    "Lamp shades",
    "Door colours",
  ]);
});

it("only the saved, sent Everything thread makes a hub call", () => {
  const call = scopeThreadRef(env, ThreadId.make("hub"));
  const saved = { environmentId: env, threadId: ThreadId.make("hub") };
  expect(isHubCall(call, everythingRefOf(saved))).toBe(true);
  // Nothing saved, a draft not sent yet, or another thread: a normal call.
  expect(everythingRefOf(null)).toBeNull();
  expect(
    everythingRefOf({ ...saved, draftId: "draft-hub" } as Parameters<typeof everythingRefOf>[0]),
  ).toBeNull();
  expect(isHubCall(call, null)).toBe(false);
  expect(isHubCall(call, scopeThreadRef(env, ThreadId.make("shed")))).toBe(false);
  expect(isHubCall(call, scopeThreadRef(EnvironmentId.make("shed-server"), call.threadId))).toBe(
    false,
  );
});

it("a hub call names any open thread by part of its title, never a settled one", () => {
  const paint = inProject("paint");
  const lead = shell("🌿 Garden lamps lead", "2026-03-01T09:00:00Z", { projectId: paint });
  const shells = [
    shell("Seed order", "2026-03-02T10:00:00Z"),
    lead,
    shell("Fence stain", "2026-03-01T09:00:00Z", {
      projectId: paint,
      settledAt: "2026-03-01T10:00:00Z",
    }),
    shell("Shed paint", "2026-03-01T09:00:00Z", { projectId: paint, settledOverride: "settled" }),
    shell("Roof tiles", "2026-03-01T09:00:00Z", {
      projectId: paint,
      archivedAt: "2026-03-01T10:00:00Z",
    }),
  ];
  expect(hubThreadNamed(shells, env, "Garden lamps lead")).toEqual({
    threadId: lead.id,
    title: "🌿 Garden lamps lead",
  });
  expect(hubThreadNamed(shells, env, "Fence stain")).toBeUndefined();
  expect(hubThreadNamed(shells, env, "Shed paint")).toBeUndefined();
  expect(hubThreadNamed(shells, env, "Roof tiles")).toBeUndefined();
  expect(hubThreadNamed(shells, EnvironmentId.make("shed-server"), "Garden lamps lead")).toBe(
    undefined,
  );
  const twin = shell("Garden lamps lead", "2026-03-01T08:00:00Z", {
    projectId: inProject("lamps"),
  });
  expect(hubThreadNamed([...shells, twin], env, "lamps lead")).toBe("unclear");
});

type Card = NonNullable<EnvironmentThreadShell["source"]["pendingRuntimeRequest"]>;
/** A thread's open card as the server sends it: a blocking question unless told otherwise. */
const card = (over: Partial<Omit<Card, "id">> & { readonly id?: string } = {}) => ({
  pendingRuntimeRequest: {
    kind: "user_input",
    createdAt: DateTime.makeUnsafe("2026-03-02T07:00:00Z"),
    blocking: true,
    ...over,
    id: over.id ?? "request-1",
  } as Card,
});
const noCard = { pendingRuntimeRequest: null };

it("steers a stop note even while the thread waits for approval or input", () => {
  const busy = {
    runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    source: noCard,
  };
  for (const shell of [
    busy,
    { ...busy, hasPendingApprovals: true, source: card({ kind: "permission" }) },
    { ...busy, hasPendingUserInput: true, source: card() },
  ]) {
    expect(sendPlan(shell, true).dispatchMode).toBe("steer");
  }
});

describe("hard and soft steer", () => {
  const run = (status: string) =>
    ({ runId: "run-3", status }) as EnvironmentThreadShell["latestRun"];
  const latestRun = run("completed");
  const running = { status: "running" } as EnvironmentThreadShell["runtime"];
  const waiting = { status: "waiting" } as EnvironmentThreadShell["runtime"];
  const idle = {
    runtime: null,
    latestRun,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    source: noCard,
  };
  const busy = { ...idle, runtime: running, latestRun: run("running") };
  // A turn blocked on a question: its run waits, with a blocking card open.
  const question = {
    ...idle,
    runtime: waiting,
    latestRun: run("waiting"),
    hasPendingUserInput: true,
    source: card(),
  } as const;
  const approval = {
    ...question,
    hasPendingApprovals: true,
    hasPendingUserInput: false,
    source: card({ kind: "permission" }),
  };

  it("stops a thread blocked on a question and sends the words as its new input", () => {
    // The same run goes on after a restart, so the watch never waits for a later run.
    expect(sendPlan(question)).toEqual({ dispatchMode: "restart", baselineRunId: null });
    // A server that predates the flag: an open question still counts as blocking.
    expect(sendPlan({ ...question, source: card({ blocking: undefined }) }).dispatchMode).toBe(
      "restart",
    );
  });

  it("never stops a thread for a card that does not block its turn", () => {
    // A Codex async question: the run keeps working, so the words queue behind it, as before.
    const asyncAsk = { ...busy, hasPendingUserInput: true, source: card({ blocking: false }) };
    expect(sendPlan(asyncAsk)).toEqual({ dispatchMode: "queue", baselineRunId: "run-3" });
    // An async card left by a finished run: a plain send, watched past the old run.
    const leftOver = { ...idle, hasPendingUserInput: true, source: card({ blocking: false }) };
    expect(sendPlan(leftOver)).toEqual({ dispatchMode: "queue", baselineRunId: "run-3" });
    // A background wait only the user can finish has no card to drop.
    const userWait = { ...idle, hasPendingUserInput: true };
    expect(sendPlan(userWait)).toEqual({ dispatchMode: "queue", baselineRunId: "run-3" });
    // A secret or link card waits for the user's own entry: it is kept, never dropped.
    const secret = { ...question, source: card({ userOnly: true }) };
    expect(sendPlan(secret)).toEqual({ dispatchMode: "queue", baselineRunId: "run-3" });
  });

  it("leaves an approval card alone unless the user said hard steer", () => {
    expect(sendPlan(approval)).toEqual({ dispatchMode: "queue", baselineRunId: "run-3" });
    expect(sendPlan(approval, false, "soft").dispatchMode).toBe("queue");
    expect(sendPlan(approval, false, "hard")).toEqual({
      dispatchMode: "restart",
      baselineRunId: null,
    });
  });

  it("soft steers a running thread and sends normally to an idle one", () => {
    expect(sendPlan(busy).dispatchMode).toBe("steer");
    expect(sendPlan(idle)).toEqual({ dispatchMode: "queue", baselineRunId: "run-3" });
    // Nothing runs, so a spoken word has nothing to stop or join.
    expect(sendPlan(idle, false, "hard").dispatchMode).toBe("queue");
    expect(sendPlan(idle, false, "soft").dispatchMode).toBe("queue");
  });

  it("lets the spoken word win over the thread's state", () => {
    expect(sendPlan(busy, false, "hard")).toEqual({ dispatchMode: "restart", baselineRunId: null });
    // Soft on a question: the words wait behind it, as before this change.
    expect(sendPlan(question, false, "soft")).toEqual({
      dispatchMode: "queue",
      baselineRunId: "run-3",
    });
    // Hard with no live run: the server starts a new run, so the old run's reply is not news.
    const leftOver = { ...idle, hasPendingUserInput: true, source: card({ blocking: false }) };
    expect(sendPlan(leftOver, false, "hard")).toEqual({
      dispatchMode: "restart",
      baselineRunId: "run-3",
    });
  });

  it("keeps a stop note a plain steer, whatever word or card", () => {
    for (const shell of [busy, question, approval]) {
      expect(sendPlan(shell, true).dispatchMode).toBe("steer");
      expect(sendPlan(shell, true, "hard").dispatchMode).toBe("steer");
      expect(sendPlan(shell, true, "soft").dispatchMode).toBe("steer");
    }
  });
});

it("after a hard steer, waits out the dropped card and the run's last waiting moment", () => {
  const at = (status: string, source: ReturnType<typeof card> | typeof noCard) => ({
    runtime: { status } as EnvironmentThreadShell["runtime"],
    source,
  });
  // The dropped card is still open, or just went while the run still says waiting.
  expect(isDroppedWait(at("waiting", card()), "request-1")).toBe(true);
  expect(isDroppedWait(at("waiting", noCard), "request-1")).toBe(true);
  // The run moved on, or the new words brought a new card: that is the new turn's own news.
  expect(isDroppedWait(at("running", noCard), "request-1")).toBe(false);
  expect(isDroppedWait(at("waiting", card({ id: "request-2" })), "request-1")).toBe(false);
  // A hard steer into a running turn had no card: its first wait is new.
  expect(isDroppedWait(at("waiting", card()), null)).toBe(false);
});

it("names a question card a question, and every other card a wait for the user's click", () => {
  const plain = { hasPendingApprovals: false, hasPendingUserInput: true };
  expect(waitKind({ ...plain, source: card() })).toBe("question");
  expect(waitKind({ ...plain, source: card({ blocking: false }) })).toBe("question");
  expect(waitKind({ ...plain, source: card({ userOnly: true }) })).toBe("approval");
  expect(waitKind({ ...plain, source: noCard })).toBe("approval");
  expect(
    waitKind({
      hasPendingApprovals: true,
      hasPendingUserInput: false,
      source: card({ kind: "permission" }),
    }),
  ).toBe("approval");
});

it("steers words into a busy thread's running turn and queues them in an idle one", () => {
  const latestRun = { runId: "run-7" } as EnvironmentThreadShell["latestRun"];
  const idle = {
    runtime: null,
    latestRun,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    source: noCard,
  };
  const busy = { ...idle, runtime: { status: "running" } as EnvironmentThreadShell["runtime"] };
  expect(sendPlan(busy)).toEqual({
    dispatchMode: "steer",
    baselineRunId: null,
  });
  expect(sendPlan(idle)).toEqual({
    dispatchMode: "queue",
    baselineRunId: "run-7",
  });
});

it("a second look that took the user's own words is their turn, not a look", () => {
  type Message = { id: string; role: string; text: string; runId: string };
  const note: Message = {
    id: "note",
    role: "user",
    text: `${SECOND_LOOK_HEADER}\nHeard: "Water the ferns"`,
    runId: "look",
  };
  const reply: Message = { id: "reply", role: "assistant", text: "Fine.", runId: "look" };
  const steer: Message = { id: "words", role: "user", text: "And the roses?", runId: "look" };
  const thread = (status: string, ...steered: Message[]) => ({
    runs: [{ id: "look", userMessageId: "note", status }],
    messages: [note, ...steered, reply],
  });
  expect(lookRunOutcome(thread("running"), "note")).toEqual({ runId: "look", state: "busy" });
  expect(lookRunOutcome(thread("completed"), "note")).toEqual({
    runId: "look",
    state: "completed",
  });
  expect(secondLookRuns(thread("completed"))).toEqual(new Set(["look"]));
  // Steered in while the look runs: its answer is read aloud as usual and the look says nothing.
  expect(lookRunOutcome(thread("running", steer), "note")).toEqual({
    runId: "look",
    state: "steered",
  });
  expect(secondLookRuns(thread("completed", steer))).toEqual(new Set());
  expect(lookRunOutcome(thread("running"), "other")).toBeNull();
});

const CALL_START = Date.parse("2026-03-02T14:00:00Z");
const msg = (
  id: string,
  text: string,
  minute: number,
  extra: Partial<Parameters<typeof typedSince>[0][number]> = {},
) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  createdBy: "user" as const,
  createdAt: DateTime.makeUnsafe(CALL_START + minute * 60_000),
  ...extra,
});

it("shows what the user typed in the call's thread during the call, as plain text", () => {
  const typed = typedSince(
    [
      msg("before", "Water the ferns", -1),
      msg("during", `Move the {open "Kite club"} lamps\n\n${BRIEF_VOICE_TEXT_HINT}`, 2),
    ],
    CALL_START,
    new Set(),
  );
  // Typed before the call: left out. Braces and the call's own note: stripped.
  expect(typed).toEqual([{ text: 'Move the open "Kite club" lamps', atMs: CALL_START + 120_000 }]);
});

it("never shows the helper's own messages, spoken turns, agents or tasks as typed", () => {
  const typed = typedSince(
    [
      msg("brief", '[Voice call request R1: "lamp list"]\nDo only this request.', 1),
      msg("look", `${SECOND_LOOK_HEADER}\nHeard at 9:15 AM`, 2),
      msg("relayed", "Ask the kite club about the wind", 3),
      msg("spoken", "Paint the shed\n\n[Voice call context: what was said.\nUser: hi]", 4),
      msg("agent", "Report from the weather thread", 5, { createdBy: "agent" }),
      msg("sent", "Note from another thread", 6, { senderThreadId: ThreadId.make("weather") }),
      msg("assistant", "The lamps are on.", 7, { role: "assistant" }),
      msg("typed", "Also the bird bath", 8),
    ],
    CALL_START,
    new Set(["relayed"]),
  );
  expect(typed.map((t) => t.text)).toEqual(["Also the bird bath"]);
});

it("keeps the last 3 typed messages, each cut to 300 characters", () => {
  const typed = typedSince(
    [
      msg("a", "First note", 1),
      msg("b", "Second note", 2),
      msg("c", "Third note", 3),
      msg("d", "lamp ".repeat(100), 4),
    ],
    CALL_START,
    new Set(),
  );
  expect(typed.map((t) => t.text.slice(0, 11))).toEqual([
    "Second note",
    "Third note",
    "lamp lamp l",
  ]);
  expect(typed.at(-1)?.text).toHaveLength(300);
  expect(typed.at(-1)?.text.endsWith("…")).toBe(true);
  expect(typedSince([msg("e", "Short", 1)], CALL_START, new Set())[0]?.text).toBe("Short");
});

it("names the screen by title only, and whether T3 is in front", () => {
  const threadRef = scopeThreadRef(env, ThreadId.make("kites"));
  expect(
    screenNow({
      kind: "thread",
      threadRef,
      title: "Kite {club}",
      helper: false,
      since: 1,
      visible: true,
    }),
  ).toEqual({ title: "Kite club", front: true });
  expect(
    screenNow({
      kind: "thread",
      threadRef,
      title: "Kite club",
      helper: false,
      since: 1,
      visible: false,
    }),
  ).toEqual({ title: "Kite club", front: false });
  expect(screenNow({ kind: "none", since: 1, visible: true })).toEqual({
    title: null,
    front: true,
  });
  expect(screenNow(null)).toBeNull();
});

describe("waiting task watcher", () => {
  const NOW = Date.parse("2026-03-02T14:00:00Z");
  const makeShell = (
    status: string,
    extra: Partial<Omit<EnvironmentThreadShell, "source">> & {
      readonly source?: ReturnType<typeof card> | typeof noCard;
    } = {},
  ): EnvironmentThreadShell =>
    ({
      ...shell("Porch lamp", "2026-03-02T14:00:00Z"),
      snoozedUntil: null,
      runtime: { status, lastError: null } as EnvironmentThreadShell["runtime"],
      latestRun: { runId: "run-2", status } as EnvironmentThreadShell["latestRun"],
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      source: noCard,
      ...extra,
    }) as EnvironmentThreadShell;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("classifies every open question card transition cleanly", () => {
    const waiting = makeShell("waiting", {
      hasPendingUserInput: true,
      source: card({ id: "q-1" }),
    });
    expect(questionWaitStep(waiting, "q-1", NOW)).toBe("waiting");
    // Snoozed into the future or indefinitely puts the card aside; expired snooze stays waiting.
    expect(questionWaitStep({ ...waiting, snoozedUntil: "2026-03-02T15:00:00Z" }, "q-1", NOW)).toBe(
      "aside",
    );
    expect(questionWaitStep({ ...waiting, snoozedUntil: "2999-01-01T00:00:00Z" }, "q-1", NOW)).toBe(
      "aside",
    );
    expect(questionWaitStep({ ...waiting, snoozedUntil: "2026-03-02T13:00:00Z" }, "q-1", NOW)).toBe(
      "waiting",
    );
    // Answered & resumed, replaced by a new question card, or moved to approval: working.
    expect(questionWaitStep(makeShell("running"), "q-1", NOW)).toBe("working");
    expect(
      questionWaitStep(
        makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-2" }) }),
        "q-1",
        NOW,
      ),
    ).toBe("working");
    expect(
      questionWaitStep(
        makeShell("waiting", {
          hasPendingApprovals: true,
          source: card({ id: "a-1", kind: "permission" }),
        }),
        "q-1",
        NOW,
      ),
    ).toBe("working");
    // Finished turn ends; cancelled/interrupted/dismissed turns put it aside.
    expect(questionWaitStep(makeShell("completed"), "q-1", NOW)).toBe("ended");
    expect(questionWaitStep(makeShell("failed"), "q-1", NOW)).toBe("ended");
    expect(questionWaitStep(makeShell("cancelled"), "q-1", NOW)).toBe("aside");
    expect(questionWaitStep(makeShell("interrupted"), "q-1", NOW)).toBe("aside");
    // Null cardId fallback still tracks a blocking question card and clears when gone.
    expect(questionWaitStep(waiting, null, NOW)).toBe("waiting");
    expect(questionWaitStep(makeShell("cancelled"), null, NOW)).toBe("aside");
  });

  function makeWatchHarness(initial: EnvironmentThreadShell | null) {
    let current = initial;
    let shellListener: ((s: EnvironmentThreadShell | null) => void) | null = null;
    const itemListeners = new Set<() => void>();
    const unsubShell = vi.fn(() => {
      shellListener = null;
    });
    const unsubItems = vi.fn();
    const onStop = vi.fn();
    const outcomes: ThreadSettled[] = [];
    let replyText: string | null = null;
    let questionText = "";

    const push = (next: EnvironmentThreadShell | null) => {
      current = next;
      shellListener?.(next);
    };
    const pushItems = () => {
      for (const listener of itemListeners) listener();
    };
    const start = (baselineRunId: string | null = "run-1", pastOpenCard = false) =>
      watchTurnWith(
        {
          readShell: () => current,
          subscribeShell: (cb) => {
            shellListener = cb;
            return unsubShell;
          },
          readReply: () => replyText,
          readQuestion: () => questionText,
          subscribeItems: (cb) => {
            itemListeners.add(cb);
            return () => {
              itemListeners.delete(cb);
              unsubItems();
            };
          },
          now: () => vi.getMockedSystemTime()?.getTime() ?? NOW,
          onStop,
        },
        baselineRunId,
        (outcome) => outcomes.push(outcome),
        pastOpenCard,
      );

    return {
      start,
      push,
      pushItems,
      outcomes,
      unsubShell,
      unsubItems,
      onStop,
      setReply: (text: string | null) => {
        replyText = text;
      },
      setQuestion: (text: string) => {
        questionText = text;
      },
    };
  }

  it("watches an open question card until answered and then delivers the finished reply", () => {
    const h = makeWatchHarness(makeShell("running"));
    h.setQuestion("Pick a warm or brushed brass finish");
    h.start("run-1");
    expect(h.outcomes).toEqual([]);

    h.push(makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-1" }) }));
    expect(h.outcomes).toEqual([{ kind: "question", text: "Pick a warm or brushed brass finish" }]);
    expect(h.onStop).not.toHaveBeenCalled();

    // Answering resumes the turn and emits question-cleared: working.
    h.push(makeShell("running"));
    expect(h.outcomes).toEqual([
      { kind: "question", text: "Pick a warm or brushed brass finish" },
      { kind: "question-cleared", text: "working" },
    ]);
    expect(h.onStop).not.toHaveBeenCalled();

    // Finishing reads the reply, emits done, and cleans up every subscription.
    h.setReply("Spoken: Saved the warm brass porch lamp.");
    h.push(makeShell("completed"));
    expect(h.outcomes).toEqual([
      { kind: "question", text: "Pick a warm or brushed brass finish" },
      { kind: "question-cleared", text: "working" },
      { kind: "done", text: "Spoken: Saved the warm brass porch lamp." },
    ]);
    expect(h.unsubShell).toHaveBeenCalledTimes(1);
    expect(h.unsubItems).toHaveBeenCalled();
    expect(h.onStop).toHaveBeenCalledTimes(1);
  });

  it("emits aside and stops when a waiting question card is snoozed or dismissed", () => {
    for (const next of [
      makeShell("waiting", {
        hasPendingUserInput: true,
        source: card({ id: "q-1" }),
        snoozedUntil: "2026-03-02T16:00:00Z",
      }),
      makeShell("cancelled"),
    ]) {
      const h = makeWatchHarness(makeShell("running"));
      h.setQuestion("Pick a porch lamp");
      h.start("run-1");
      h.push(makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-1" }) }));
      h.push(next);
      expect(h.outcomes).toEqual([
        { kind: "question", text: "Pick a porch lamp" },
        { kind: "question-cleared", text: "aside" },
      ]);
      expect(h.unsubShell).toHaveBeenCalledTimes(1);
      expect(h.onStop).toHaveBeenCalledTimes(1);
      // Later updates do nothing once stopped.
      h.push(makeShell("completed"));
      expect(h.outcomes).toHaveLength(2);
    }
  });

  it("stops watching and clears the cap timer when the call ends", () => {
    const h = makeWatchHarness(makeShell("running"));
    h.setQuestion("Pick a porch lamp");
    const handle = h.start("run-1");
    expect(handle.parkedOnQuestion()).toBe(false);
    h.push(makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-1" }) }));
    expect(handle.parkedOnQuestion()).toBe(true);
    expect(h.outcomes).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    handle.stop();
    expect(handle.parkedOnQuestion()).toBe(false);
    expect(h.unsubShell).toHaveBeenCalledTimes(1);
    expect(h.unsubItems).toHaveBeenCalledTimes(1);
    expect(h.onStop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Neither advancing past the cap nor later shell changes emit anything.
    vi.advanceTimersByTime(TASK_WAIT_LIMIT_MS + 60_000);
    h.push(makeShell("running"));
    expect(h.outcomes).toHaveLength(1);
    expect(h.onStop).toHaveBeenCalledTimes(1);
  });

  it("auto-stops when an open question card hits the 30-minute hard cap", () => {
    expect(TASK_WAIT_LIMIT_MS).toBe(30 * 60_000);
    const h = makeWatchHarness(makeShell("running"));
    h.setQuestion("Pick a porch lamp");
    h.start("run-1");
    h.push(makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-1" }) }));
    expect(h.onStop).not.toHaveBeenCalled();

    // Still alive just before the 30-minute cap.
    vi.advanceTimersByTime(TASK_WAIT_LIMIT_MS - 1_000);
    expect(h.onStop).not.toHaveBeenCalled();

    // Hits the cap: unsubscribes and cleans up.
    vi.advanceTimersByTime(1_000);
    expect(h.unsubShell).toHaveBeenCalledTimes(1);
    expect(h.unsubItems).toHaveBeenCalledTimes(1);
    expect(h.onStop).toHaveBeenCalledTimes(1);

    // Late answer after the cap emits nothing.
    h.push(makeShell("running"));
    expect(h.outcomes).toHaveLength(1);
  });

  it("handles a replaced question card, a hard steer past a dropped card, and immediate approvals", () => {
    // Question card replaced directly by a second question card resets the watch cleanly.
    const replaced = makeWatchHarness(makeShell("running"));
    replaced.setQuestion("First choice");
    replaced.start("run-1");
    replaced.push(makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-1" }) }));
    replaced.setQuestion("Second choice");
    replaced.push(makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-2" }) }));
    expect(replaced.outcomes).toEqual([
      { kind: "question", text: "First choice" },
      { kind: "question-cleared", text: "working" },
      { kind: "question", text: "Second choice" },
    ]);

    // Hard steer (pastOpenCard: true) ignores the dropped card id and catches a new card id.
    const steered = makeWatchHarness(
      makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-old" }) }),
    );
    steered.setQuestion("New question after steer");
    steered.start(null, true);
    expect(steered.outcomes).toEqual([]);
    steered.push(
      makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-new" }) }),
    );
    expect(steered.outcomes).toEqual([{ kind: "question", text: "New question after steer" }]);

    // Tool approval finishes immediately and cleans up.
    const approval = makeWatchHarness(makeShell("running"));
    approval.start("run-1");
    approval.push(
      makeShell("waiting", {
        hasPendingApprovals: true,
        source: card({ id: "perm-1", kind: "permission" }),
      }),
    );
    expect(approval.outcomes).toEqual([{ kind: "approval", text: "" }]);
    expect(approval.onStop).toHaveBeenCalledTimes(1);

    // A thread already snoozed when a question card opens stays silent and stops at the 30-min cap.
    const snoozed = makeWatchHarness(makeShell("running"));
    snoozed.setQuestion("Pick a porch lamp");
    snoozed.start("run-1");
    snoozed.push(
      makeShell("waiting", {
        hasPendingUserInput: true,
        source: card({ id: "q-snoozed" }),
        snoozedUntil: "2026-03-02T16:00:00Z",
      }),
    );
    expect(snoozed.outcomes).toEqual([]);
    expect(snoozed.onStop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TASK_WAIT_LIMIT_MS);
    expect(snoozed.onStop).toHaveBeenCalledTimes(1);
    expect(snoozed.unsubShell).toHaveBeenCalledTimes(1);
  });

  function makeThreadStream(initial: EnvironmentThreadShell) {
    let current = initial;
    const shellListeners = new Set<(s: EnvironmentThreadShell | null) => void>();
    const itemListeners = new Set<() => void>();
    let replyText: string | null = null;
    let questionText = "";
    const push = (next: EnvironmentThreadShell) => {
      current = next;
      for (const listener of shellListeners) listener(next);
    };
    const watch = (
      watchers: ReturnType<typeof createThreadWatchers>,
      threadId: string,
      settled: (outcome: ThreadSettled) => void,
      baselineRunId: string | null = "run-1",
      pastOpenCard = false,
    ) =>
      watchers.add(threadId, (onStop) =>
        watchTurnWith(
          {
            readShell: () => current,
            subscribeShell: (cb) => {
              shellListeners.add(cb);
              return () => shellListeners.delete(cb);
            },
            readReply: () => replyText,
            readQuestion: () => questionText,
            subscribeItems: (cb) => {
              itemListeners.add(cb);
              return () => itemListeners.delete(cb);
            },
            now: () => vi.getMockedSystemTime()?.getTime() ?? NOW,
            onStop,
          },
          baselineRunId,
          settled,
          pastOpenCard,
        ),
      );
    return {
      watch,
      push,
      listenerCount: () => shellListeners.size,
      setReply: (text: string | null) => {
        replyText = text;
      },
      setQuestion: (text: string) => {
        questionText = text;
      },
    };
  }

  it("keeps an earlier running watcher alive when a second job goes to the same thread, settling both", async () => {
    const watchers = createThreadWatchers();
    const kites = makeThreadStream(makeShell("running"));
    const script = [
      '{work in "Kite club" "Sunday wind"} On it.',
      '{work in "Kite club" "kite tails"} Sent; it will read it next.',
      "{told R2} {told R1} Both kite notes are saved.",
    ];
    const helper = createCallHelper({
      callThread: { threadId: "garden", title: "Garden plan" },
      converse: async () => script.shift() ?? "",
      actions: {
        start: async () => "thread-1",
        send: async ({ threadId }) => {
          kites.watch(watchers, threadId, (outcome) => helper.threadSettled(threadId, outcome));
        },
        open: () => {},
        threads: () => [
          { threadId: "garden", title: "Garden plan" },
          { threadId: "kites", title: "Kite club", state: "working now" },
        ],
        latestReply: () => null,
      },
      announce: () => {},
      busy: () => false,
      talk: () => [],
      now: () => vi.getMockedSystemTime()?.getTime() ?? NOW,
      clock: () => "9:15 AM",
    });

    await helper.respond("Ask the kite club about Sunday wind", new AbortController().signal);
    await helper.respond("Also ask the kite club about kite tails", new AbortController().signal);
    await vi.runAllTicks();
    expect(helper.requests().map((r) => r.state)).toEqual(["working", "working"]);
    expect(kites.listenerCount()).toBe(2);

    kites.setReply("Spoken: Both kite notes are saved.");
    kites.push(makeShell("completed"));
    expect(helper.requests().map((r) => r.state)).toEqual(["done", "done"]);
    expect(kites.listenerCount()).toBe(0);
  });

  it("keeps the call thread's replies read aloud after a second job or handoff on the call thread", async () => {
    const watchers = createThreadWatchers();
    const garden = makeThreadStream(makeShell("running"));
    const script = [
      '{work in "Garden plan" "seed list"} On it.',
      // Unreadable reply triggers handOff(), which calls follow("garden") while R1 is running.
      "",
      "{told R1} Seed list is ready.",
    ];
    const helper = createCallHelper({
      callThread: { threadId: "garden", title: "Garden plan" },
      converse: async () => script.shift() ?? "",
      actions: {
        start: async () => "thread-1",
        send: async ({ threadId }) => {
          garden.watch(watchers, threadId, (outcome) => helper.threadSettled(threadId, outcome));
        },
        follow: (threadId) => {
          garden.watch(watchers, threadId, (outcome) => helper.threadSettled(threadId, outcome));
        },
        open: () => {},
        threads: () => [{ threadId: "garden", title: "Garden plan" }],
        latestReply: () => null,
      },
      announce: () => {},
      busy: () => false,
      talk: () => [],
      now: () => vi.getMockedSystemTime()?.getTime() ?? NOW,
      clock: () => "9:15 AM",
    });

    await helper.respond("Check the seed list here", new AbortController().signal);
    await vi.runAllTicks();
    expect(helper.owns("garden")).toBe(true);

    // Second job / handoff on the call thread while R1 is still running.
    const handed = await helper.respond("Also check the compost bin", new AbortController().signal);
    expect(handed.handoff).toBe(true);
    expect(garden.listenerCount()).toBe(2);

    // When the run finishes, both watchers report so owns("garden") clears and replies play aloud.
    garden.setReply("Spoken: Seed list is ready.");
    garden.push(makeShell("completed"));
    expect(helper.requests().map((r) => r.state)).toEqual(["done", "done"]);
    expect(helper.owns("garden")).toBe(false);
    expect(garden.listenerCount()).toBe(0);
  });

  it("replaces an earlier watcher only when it is parked on an open question card", () => {
    const watchers = createThreadWatchers();
    const stream = makeThreadStream(makeShell("running"));
    const outcomes: ThreadSettled[] = [];
    stream.setQuestion("Pick a porch lamp");

    const first = stream.watch(watchers, "thread-1", (o) => outcomes.push(o), "run-1");
    stream.push(makeShell("waiting", { hasPendingUserInput: true, source: card({ id: "q-1" }) }));
    expect(first.parkedOnQuestion()).toBe(true);
    expect(outcomes).toEqual([{ kind: "question", text: "Pick a porch lamp" }]);

    // Voice answer starts a new watcher with pastOpenCard: the parked watcher stops immediately
    // so dropping q-1 emits no stale question-cleared, and the new watcher reports the final reply.
    stream.watch(watchers, "thread-1", (o) => outcomes.push(o), null, true);
    expect(first.parkedOnQuestion()).toBe(false);
    expect(stream.listenerCount()).toBe(1);

    stream.push(makeShell("running"));
    stream.setReply("Spoken: Warm brass porch lamp saved.");
    stream.push(makeShell("completed"));
    expect(outcomes).toEqual([
      { kind: "question", text: "Pick a porch lamp" },
      { kind: "done", text: "Spoken: Warm brass porch lamp saved." },
    ]);
    expect(stream.listenerCount()).toBe(0);
  });
});

describe("recent visited threads and voice goBack (#256)", () => {
  const keyOf = (title: string) => scopedThreadKey(scopeThreadRef(env, ThreadId.make(title)));

  it("resolves live non-archived visits newest-first and caps at 6", () => {
    const shells = [
      shell("Porch Lamp", "2026-03-02T10:00:00Z"),
      shell("Garden Fence", "2026-03-02T09:50:00Z"),
      shell("Archived Paint", "2026-03-02T09:40:00Z", { archivedAt: "2026-03-02T09:45:00Z" }),
      shell("Paint Shop", "2026-03-02T09:30:00Z"),
      shell("Shed Roof", "2026-03-02T09:20:00Z"),
      shell("Tool Bench", "2026-03-02T09:10:00Z"),
      shell("Rain Gauge", "2026-03-02T09:00:00Z"),
      shell("Extra Note", "2026-03-02T08:50:00Z"),
    ];
    const visits = [
      keyOf("Porch Lamp"),
      keyOf("Archived Paint"),
      keyOf("Missing Thread"),
      keyOf("Porch Lamp"),
      keyOf("Garden Fence"),
      keyOf("Paint Shop"),
      keyOf("Shed Roof"),
      keyOf("Tool Bench"),
      keyOf("Rain Gauge"),
      keyOf("Extra Note"),
    ];
    expect(resolveVisitedThreads(visits, shells).map((entry) => entry.title)).toEqual([
      "Porch Lamp",
      "Garden Fence",
      "Paint Shop",
      "Shed Roof",
      "Tool Bench",
      "Rain Gauge",
    ]);
  });

  it("skips current and archived threads, never loops to the same thread, and falls back to router history", () => {
    const shells = [
      shell("Porch Lamp", "2026-03-02T10:00:00Z"),
      shell("Archived Fence", "2026-03-02T09:50:00Z", { archivedAt: "2026-03-02T09:55:00Z" }),
      shell("Paint Shop", "2026-03-02T09:40:00Z"),
    ];
    const opened: string[] = [];
    const historyBack = vi.fn();

    // Skips current (Porch Lamp) and archived (Archived Fence), opens Paint Shop.
    expect(
      performVoiceGoBack({
        visits: [keyOf("Porch Lamp"), keyOf("Archived Fence"), keyOf("Paint Shop")],
        shells,
        currentThreadKey: keyOf("Porch Lamp"),
        openThread: (ref) => opened.push(ref.threadId),
        canHistoryBack: () => true,
        historyBack,
      }),
    ).toEqual({ ok: true, title: "Paint Shop" });
    expect(opened).toEqual(["Paint Shop"]);
    expect(historyBack).not.toHaveBeenCalled();

    // Never loops when only current thread (or a route alias resolving to current) is visited; falls back to router history.
    expect(
      performVoiceGoBack({
        visits: [keyOf("Porch Lamp"), keyOf("Paint Shop")],
        shells,
        currentThreadKey: keyOf("Porch Lamp"),
        resolveOpenRef: () => scopeThreadRef(env, ThreadId.make("Porch Lamp")),
        openThread: (ref) => opened.push(ref.threadId),
        canHistoryBack: () => true,
        historyBack,
      }),
    ).toEqual({ ok: true, title: null });
    expect(historyBack).toHaveBeenCalledOnce();
    expect(opened).toEqual(["Paint Shop"]);

    // Returns { ok: false } when no prior thread and no router history exist.
    expect(
      performVoiceGoBack({
        visits: [keyOf("Porch Lamp")],
        shells,
        currentThreadKey: keyOf("Porch Lamp"),
        openThread: (ref) => opened.push(ref.threadId),
        canHistoryBack: () => false,
        historyBack,
      }),
    ).toEqual({ ok: false });
    expect(historyBack).toHaveBeenCalledOnce();
  });
});

describe("pending task details and durable decision cards (#269)", () => {
  it("extracts multi-question options, preceding context, html_render + image visuals, and click-only mode", () => {
    const rows = [
      {
        item: {
          type: "assistant_message",
          id: "earlier-step",
          runId: "run-1",
        },
      },
      {
        item: {
          type: "user_input_request",
          id: "q-old",
          runId: "run-1",
          requestId: "req-old",
          questions: [{ question: "Old step?", options: [{ label: "Old", description: "" }] }],
        },
      },
      {
        item: {
          type: "assistant_message",
          id: "msg-1",
          runId: "run-1",
        },
      },
      {
        item: {
          type: "dynamic_tool",
          id: "tool-send",
          runId: "run-1",
          status: "completed",
          toolName: "t3-code.send_to_user",
          output: {
            sentMessage:
              "Side-by-side lamp pictures:\n![Warm brass](porch-warm.png)\n![Brushed nickel](porch-nickel.png)",
          },
        },
      },
      {
        item: {
          type: "dynamic_tool",
          id: "tool-html",
          runId: "run-1",
          status: "completed",
          toolName: "t3-code.html_render",
          output: {
            htmlRender: {
              attachmentId: "att-1",
              title: "Porch lamp comparison",
              height: 600,
            },
          },
        },
      },
      {
        item: {
          type: "user_input_request",
          id: "q-now",
          runId: "run-1",
          requestId: "req-now",
          questions: [
            {
              question: "Pick a porch lamp finish",
              options: [
                {
                  label: "Warm brass (Recommended)",
                  description: "Matches cedar trim with a soft amber glow",
                },
                {
                  label: "Brushed nickel",
                  description: "Cool silver finish for painted shutters",
                },
              ],
            },
            {
              question: "Pick a mounting height",
              options: [
                { label: "Eye level", description: "Best for wide porch steps" },
                { label: "High mount", description: "Clears tall storm doors" },
              ],
            },
          ],
        },
      },
    ];
    const texts: Record<string, string> = {
      "earlier-step": "Stale earlier step text that should not bleed forward.",
      "msg-1": "Compared two finishes in [Paint Shop](https://example.test/paint) for the porch.",
    };
    const voiceSummary = extractPendingQuestionDetails(rows, {
      runId: "run-1",
      requestId: "req-now",
      clickOnly: false,
      textOf: (id) => texts[id] ?? null,
    });
    expect(voiceSummary.question).toBe("Pick a porch lamp finish");
    expect(voiceSummary.taskDetails).toContain(
      'Context: "Compared two finishes in Paint Shop for the porch. Side-by-side lamp pictures:"',
    );
    expect(voiceSummary.taskDetails).not.toContain("Stale earlier step");
    expect(voiceSummary.taskDetails).toContain(
      'Visuals: rendered page "Porch lamp comparison" and 2 pictures',
    );
    expect(voiceSummary.taskDetails).toContain('Question 1: "Pick a porch lamp finish"');
    expect(voiceSummary.taskDetails).toContain(
      '- "Warm brass (Recommended)": "Matches cedar trim with a soft amber glow"',
    );
    expect(voiceSummary.taskDetails).toContain('Question 2: "Pick a mounting height"');
    expect(voiceSummary.taskDetails).toContain('- "High mount": "Clears tall storm doors"');
    expect(voiceSummary.taskDetails).toContain("Answer mode: Answerable by voice or click");

    const clickOnlySummary = extractPendingQuestionDetails(rows, {
      runId: "run-1",
      requestId: "req-now",
      clickOnly: true,
      textOf: (id) => texts[id] ?? null,
    });
    expect(clickOnlySummary.taskDetails).not.toContain("(Recommended)");
    expect(clickOnlySummary.taskDetails).toContain(
      '- "Warm brass": "Matches cedar trim with a soft amber glow"',
    );
    expect(clickOnlySummary.taskDetails).toContain(
      "Answer mode: Click-only in Tasks (needs your click on the card)",
    );
  });

  it("never attaches stale options from an earlier answered question to a later approval", () => {
    const rows = [
      {
        item: {
          type: "user_input_request",
          id: "q-answered",
          runId: "run-9",
          requestId: "req-question-1",
          questionAnswer: { answers: { finish: "Warm brass" } },
          questions: [
            {
              question: "Pick a porch lamp finish",
              options: [
                { label: "Warm brass (Recommended)", description: "Soft amber glow" },
                { label: "Brushed nickel", description: "Cool silver finish" },
              ],
            },
          ],
        },
      },
      {
        item: {
          type: "approval_request",
          id: "app-1",
          runId: "run-9",
          requestId: "req-approval-2",
        },
      },
    ];
    // 1. Explicit approval wait returns only the click-only line, never stale options.
    expect(
      extractPendingQuestionDetails(rows, {
        runId: "run-9",
        requestId: "req-approval-2",
        clickOnly: true,
        approval: true,
        textOf: () => null,
      }),
    ).toEqual({
      question: "",
      taskDetails: "Answer mode: Click-only in Tasks (needs your click on the card)",
    });

    // 2. Mismatched requestId (even without approval=true) never falls back to runId options.
    expect(
      extractPendingQuestionDetails(rows, {
        runId: "run-9",
        requestId: "req-approval-2",
        clickOnly: true,
        textOf: () => null,
      }),
    ).toEqual({
      question: "",
      taskDetails: "Answer mode: Click-only in Tasks (needs your click on the card)",
    });

    // 3. Even without requestId, an answered user_input_request is skipped (no stale options).
    expect(
      extractPendingQuestionDetails(rows, {
        runId: "run-9",
        textOf: () => null,
      }),
    ).toEqual({ question: "", taskDetails: "" });

    // 4. watchTurnWith: answered question followed by a same-run approval emits only Click-only.
    let current = shell("Porch Lamp", "2026-03-02T10:00:00Z", {
      latestRun: { runId: "run-9", status: "waiting" } as EnvironmentThreadShell["latestRun"],
      hasPendingUserInput: true,
      source: {
        pendingRuntimeRequest: { id: "req-question-1", kind: "user_input", blocking: true },
      } as unknown as EnvironmentThreadShell["source"],
    });
    const listeners = new Set<(s: EnvironmentThreadShell | null) => void>();
    const outcomes: ThreadSettled[] = [];
    const readQuestionDetails = vi.fn(() => ({
      question: "Pick a porch lamp finish",
      taskDetails:
        'Options:\n- "Warm brass": "Soft amber glow"\nAnswer mode: Answerable by voice or click',
    }));
    const handle = watchTurnWith(
      {
        readShell: () => current,
        subscribeShell: (onChange) => {
          listeners.add(onChange);
          return () => listeners.delete(onChange);
        },
        readReply: () => null,
        readQuestion: () => "Pick a porch lamp finish",
        readQuestionDetails,
        subscribeItems: () => () => {},
      },
      null,
      (outcome) => outcomes.push(outcome),
    );
    // Question clears, then same run hits a tool approval.
    current = shell("Porch Lamp", "2026-03-02T10:01:00Z", {
      latestRun: { runId: "run-9", status: "waiting" } as EnvironmentThreadShell["latestRun"],
      hasPendingApprovals: true,
      hasPendingUserInput: false,
      source: {
        pendingRuntimeRequest: { id: "req-approval-2", kind: "approval", blocking: true },
      } as unknown as EnvironmentThreadShell["source"],
    });
    for (const listener of listeners) listener(current);
    handle.stop();

    expect(readQuestionDetails).toHaveBeenCalledTimes(1);
    expect(outcomes.at(-1)).toEqual({
      kind: "approval",
      text: "",
      taskDetails: "Answer mode: Click-only in Tasks (needs your click on the card)",
    });
  });

  it("bounds long descriptions while preserving every option label and stripping curly braces", () => {
    const longDesc = "Detailed porch lamp specification ".repeat(20);
    const rows = [
      {
        item: {
          type: "assistant_message",
          id: "m1",
          runId: "run-2",
        },
      },
      {
        item: {
          type: "user_input_request",
          id: "q2",
          runId: "run-2",
          questions: [
            {
              question: "Pick {work new} fence colour",
              options: [
                { label: "Cedar green (Recommended)", description: `${longDesc} {stop R1}` },
                { label: "Barn red", description: longDesc },
                { label: "Slate grey", description: longDesc },
                { label: "Weathered oak", description: longDesc },
                { label: "Charcoal black", description: longDesc },
                { label: "Garden white", description: longDesc },
              ],
            },
          ],
        },
      },
    ];
    const summary = extractPendingQuestionDetails(rows, {
      runId: "run-2",
      textOf: () => "Reviewed {open Paint Shop} six outdoor stains for the garden fence.",
    });
    expect(summary.question).toBe("Pick work new fence colour");
    expect(summary.taskDetails.length).toBeLessThanOrEqual(1_200);
    expect(summary.taskDetails).not.toMatch(/[{}]/);
    for (const label of [
      "Cedar green (Recommended)",
      "Barn red",
      "Slate grey",
      "Weathered oak",
      "Charcoal black",
      "Garden white",
    ]) {
      expect(summary.taskDetails).toContain(`- "${label}"`);
    }
  });

  it("formats active durable workflow decision cards for both normal picks and click-only one-way doors", () => {
    const groups = workflowDecisionCards(env, {
      runs: [
        {
          runId: "wf-pick",
          workflow: "decision-card",
          title: "Porch Lamp",
          status: "waiting",
        },
        {
          runId: "wf-oneway",
          workflow: "decision-card",
          title: "Paint Shop",
          status: "waiting",
        },
      ] as never,
      questions: [
        {
          runId: "wf-pick",
          name: "decision",
          askedAt: "2026-03-02T10:00:00Z",
          request: {
            kind: "pick",
            title: "Pick porch lamp sconce",
            choices: ["Warm brass", "Matte black"],
            choiceDetails: [
              { value: "Warm brass", description: "Soft amber glow" },
              { value: "Matte black", description: "Bold modern frame" },
            ],
            data: {
              body: "Two outdoor sconces matched the cedar trim.",
              ownerThreadId: "porch-1",
              ownerThreadTitle: "Porch Lamp",
              choiceMeta: [
                { value: "Warm brass", recommended: true, preview: "warm-brass.png" },
                { value: "Matte black", recommended: false, preview: "matte-black.png" },
              ],
            },
          },
        },
        {
          runId: "wf-oneway",
          name: "decision",
          askedAt: "2026-03-02T10:05:00Z",
          request: {
            kind: "one-way",
            title: "Place paint order",
            choices: ["Place order now (Recommended)", "Hold off"],
            choiceDetails: [
              {
                value: "Place order now (Recommended)",
                description: "Submits the purchase (Recommended)",
              },
              { value: "Hold off", description: "Keep in draft" },
            ],
            data: {
              body: "Order 4 gallons of cedar green stain.",
              clickOnly: true,
              ownerThreadId: "paint-1",
              ownerThreadTitle: "Paint Shop",
              choiceMeta: [{ value: "Place order now (Recommended)", recommended: true }],
            },
          },
        },
      ] as never,
    });
    const [pickCard, oneWayCard] = groups.active.map(formatWorkflowDecisionCard);
    expect(pickCard).toMatchObject({
      title: "Pick porch lamp sconce",
      ownerThreadId: "porch-1",
      ownerTitle: "Porch Lamp",
    });
    expect(pickCard?.taskDetails).toContain(
      'Context: "Two outdoor sconces matched the cedar trim."',
    );
    expect(pickCard?.taskDetails).toContain("Visuals: 2 pictures");
    expect(pickCard?.taskDetails).toContain('- "Warm brass (Recommended)": "Soft amber glow"');
    expect(pickCard?.taskDetails).toContain("Answer mode: Answerable by voice or click");

    expect(oneWayCard).toMatchObject({
      title: "Place paint order",
      ownerThreadId: "paint-1",
      ownerTitle: "Paint Shop",
    });
    expect(oneWayCard?.taskDetails).not.toContain("(Recommended)");
    expect(oneWayCard?.taskDetails).toContain('- "Place order now": "Submits the purchase"');
    expect(oneWayCard?.taskDetails).toContain(
      "Answer mode: Click-only in Tasks (needs your click on the card)",
    );
  });

  it("createCallHelperTaskNav opens tasks in Design Area, runs Guided Triage, and reports active card state", () => {
    useDesignAreaStore.getState().close();
    useDesignAreaStore.getState().publishQueue([]);
    const queue: TriageItem[] = [
      {
        key: "env\u0000run-lamp\u0000decision",
        source: "workflow",
        title: "Porch Lamp",
        name: "Porch Lamp",
        ownerTitle: null,
        ownerThread: null,
        thread: null,
        target: {
          kind: "workflow",
          environmentId: "env",
          runId: "run-lamp",
          waitName: "decision",
          key: "env\u0000run-lamp\u0000decision",
        },
        askedAt: "2026-06-15T10:00:00.000Z",
        clickOnly: false,
        urgent: true,
        blocks: 0,
        score: 70,
        labels: ["Urgent", "Quick pick"],
      },
      {
        key: "env\u0000run-fence\u0000decision",
        source: "workflow",
        title: "Garden Fence",
        name: "Garden Fence",
        ownerTitle: null,
        ownerThread: null,
        thread: null,
        target: {
          kind: "workflow",
          environmentId: "env",
          runId: "run-fence",
          waitName: "decision",
          key: "env\u0000run-fence\u0000decision",
        },
        askedAt: "2026-06-15T11:00:00.000Z",
        clickOnly: false,
        urgent: false,
        blocks: 0,
        score: 30,
        labels: ["Quick pick"],
      },
    ];
    let panelOpens = 0;
    const nav = createCallHelperTaskNav({
      getQueue: () => queue,
      ensureTasksPanelOpen: () => {
        panelOpens += 1;
      },
    });

    expect(nav.canOpenTask("highest leverage")).toBe(true);
    expect(nav.canOpenTask("Solar Roof")).toBe(false);

    const opened = nav.openTask("highest leverage");
    expect(opened).toMatchObject({ ok: true, title: "Porch Lamp", badge: "Urgent" });
    expect(panelOpens).toBe(1);
    expect(useDesignAreaStore.getState().target?.key).toBe("env\u0000run-lamp\u0000decision");

    const started = nav.startTriage();
    expect(started).toMatchObject({ ok: true, title: "Porch Lamp", position: 1, total: 2 });
    expect(nav.activeTaskCard()).toMatchObject({
      title: "Porch Lamp",
      triageActive: true,
      position: 1,
      total: 2,
      badge: "Urgent",
    });

    const next = nav.nextTask();
    expect(next).toMatchObject({ ok: true, title: "Garden Fence", position: 2, total: 2 });
    useDesignAreaStore.getState().close();
    useDesignAreaStore.getState().publishQueue([]);
  });
});
