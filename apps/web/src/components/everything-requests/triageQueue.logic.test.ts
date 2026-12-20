import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { RequestCard, RequestNotice } from "./everythingRequests.logic";
import type { WorkflowDecisionCard } from "./workflowDecisionCards.logic";
import {
  blockedThreadCounter,
  blockingCounts,
  blockingKey,
  buildTriageQueue,
  findTriageItem,
  requestCardKey,
  triageBadge,
  triageSteps,
  type BlockingShell,
} from "./triageQueue.logic";

const ENV = EnvironmentId.make("env-home");
const NOW = Date.parse("2026-06-15T12:00:00.000Z");

const ref = (id: string): ScopedThreadRef => ({
  environmentId: ENV,
  threadId: ThreadId.make(id),
});

function makeWorkflowCard(
  overrides: Partial<WorkflowDecisionCard> & { key: string; title: string },
): WorkflowDecisionCard {
  return {
    environmentId: ENV,
    runId: `run-${overrides.key}`,
    waitName: "decision",
    workflow: "home-projects",
    body: null,
    kind: "pick",
    clickOnly: false,
    topicKey: null,
    ownerThread: null,
    ownerTitle: null,
    askedAt: "2026-06-15T11:30:00.000Z",
    choices: [],
    links: [],
    looks: null,
    batching: null,
    hold: null,
    rejectedAttempts: 0,
    ...overrides,
  };
}

function makeQuestionCard(
  threadId: string,
  requestId: string,
  title: string,
  createdAt: string,
  owner?: { ref: ScopedThreadRef; title: string },
): RequestCard {
  return {
    kind: "question",
    thread: ref(threadId),
    title,
    owner: owner ?? null,
    input: {
      requestId: RuntimeRequestId.make(requestId),
      createdAt,
      questions: [],
      responseCapability: "live",
    } as unknown as Extract<RequestCard, { kind: "question" }>["input"],
  };
}

function makeApprovalCard(
  threadId: string,
  requestId: string,
  title: string,
  createdAt: string,
): RequestCard {
  return {
    kind: "approval",
    thread: ref(threadId),
    title,
    owner: null,
    approval: {
      requestId: RuntimeRequestId.make(requestId),
      requestKind: "command",
      createdAt,
      responseCapability: "live",
      options: [],
    } as unknown as Extract<RequestCard, { kind: "approval" }>["approval"],
  };
}

describe("triageQueue.logic", () => {
  it("ranks Urgent / Blocks N -> Quick pick -> 1-Way Click -> Wait age deterministically", () => {
    const urgentOneWay = makeWorkflowCard({
      key: "wf-urgent",
      title: "Storm Shutter Release",
      clickOnly: true,
      askedAt: "2026-06-15T11:55:00.000Z",
      batching: {
        quietHours: false,
        duringVoiceCall: false,
        urgent: true,
        queuedUntil: null,
        reason: "Rain arriving",
      },
    });
    const blockingPick = makeWorkflowCard({
      key: "wf-blocking",
      title: "Porch Lamp Finish",
      ownerThread: ref("thread-porch-helper"),
      ownerTitle: "Porch Lighting",
      clickOnly: false,
      askedAt: "2026-06-15T11:50:00.000Z",
    });
    const olderQuickPick = makeQuestionCard(
      "thread-fence",
      "req-fence-1",
      "Garden Fence Paint",
      "2026-06-15T06:00:00.000Z",
    );
    const newerQuickPick = makeQuestionCard(
      "thread-rain",
      "req-rain-1",
      "Rain Chart Labels",
      "2026-06-15T11:00:00.000Z",
    );
    const oneWayApproval = makeApprovalCard(
      "thread-shed",
      "req-shed-1",
      "Order Shed Lumber",
      "2026-06-14T12:00:00.000Z",
    );
    const notice: RequestNotice = {
      kind: "plan",
      thread: ref("thread-patio"),
      title: "Patio Layout Plan",
      owner: null,
      detail: null,
      snoozedUntil: null,
    };

    const shells: BlockingShell[] = [
      {
        environmentId: ENV,
        id: "thread-porch-root",
        blockedOnThreadWait: true,
        lineage: { parentThreadId: null },
      },
      {
        environmentId: ENV,
        id: "thread-porch-lead",
        blockedOnThreadWait: true,
        lineage: { parentThreadId: "thread-porch-root" },
      },
      {
        environmentId: ENV,
        id: "thread-porch-helper",
        blockedOnThreadWait: false,
        lineage: { parentThreadId: "thread-porch-lead" },
      },
    ];
    const counts = blockingCounts(shells);

    const queue = buildTriageQueue({
      workflowDecisions: { active: [blockingPick, urgentOneWay] },
      cards: [oneWayApproval, newerQuickPick, olderQuickPick],
      notices: [notice],
      nowMs: NOW,
      blocking: (r) => counts.get(blockingKey(r)) ?? 0,
    });

    expect(queue.map((item) => item.title)).toEqual([
      "Storm Shutter Release",
      "Porch Lamp Finish",
      "Garden Fence Paint",
      "Rain Chart Labels",
      "Order Shed Lumber",
      "Patio Layout Plan",
    ]);

    expect(triageBadge(queue[0]!)).toBe("Urgent");
    expect(triageBadge(queue[1]!)).toBe("Blocks 2");
    expect(queue[1]!.blocks).toBe(2);
    expect(triageBadge(queue[2]!)).toBe("Quick pick");
    expect(triageBadge(queue[4]!)).toBe("1-Way Click");
    expect(triageSteps(queue).map((item) => item.title)).not.toContain("Patio Layout Plan");
  });

  it("keeps multiple cards from the same coordinator thread AND ownerless workflow cards distinct", () => {
    const ownerless = makeWorkflowCard({
      key: "wf-ownerless",
      title: "Greenhouse Roof Vent",
      ownerThread: null,
      ownerTitle: null,
      askedAt: "2026-06-15T10:00:00.000Z",
    });
    const firstOnCoordinator = makeQuestionCard(
      "thread-coord",
      "req-1",
      "Porch Lamp Bulbs",
      "2026-06-15T09:00:00.000Z",
    );
    const secondOnCoordinator = makeApprovalCard(
      "thread-coord",
      "req-2",
      "Porch Lamp Purchase",
      "2026-06-15T08:00:00.000Z",
    );

    const queue = buildTriageQueue({
      workflowDecisions: { active: [ownerless] },
      cards: [firstOnCoordinator, secondOnCoordinator],
      notices: [],
      nowMs: NOW,
    });

    expect(queue).toHaveLength(3);
    expect(new Set(queue.map((item) => item.key)).size).toBe(3);
    expect(queue.find((item) => item.key === "wf-ownerless")?.ownerThread).toBeNull();
    expect(queue.find((item) => item.key === requestCardKey(firstOnCoordinator))?.source).toBe(
      "question",
    );
    expect(queue.find((item) => item.key === requestCardKey(secondOnCoordinator))?.source).toBe(
      "approval",
    );
  });

  it("stops counting blocked ancestors at the first unblocked or archived parent", () => {
    const shells: BlockingShell[] = [
      {
        environmentId: ENV,
        id: "grandparent",
        blockedOnThreadWait: true,
        lineage: { parentThreadId: null },
      },
      {
        environmentId: ENV,
        id: "parent",
        blockedOnThreadWait: false,
        lineage: { parentThreadId: "grandparent" },
      },
      {
        environmentId: ENV,
        id: "child",
        lineage: { parentThreadId: "parent" },
      },
    ];
    const count = blockedThreadCounter(shells);
    expect(count(ref("child"))).toBe(0);
  });

  it("resolves cards by exact key, title, highest-leverage phrase, and flags ambiguous names", () => {
    const lampWarm = makeWorkflowCard({
      key: "env-home\u0000run-1\u0000decision",
      title: "Porch Lamp Warmth",
      askedAt: "2026-06-15T10:00:00.000Z",
    });
    const lampMount = makeWorkflowCard({
      key: "env-home\u0000run-2\u0000decision",
      title: "Porch Lamp Mount",
      askedAt: "2026-06-15T11:00:00.000Z",
    });
    const rainChart = makeWorkflowCard({
      key: "env-home\u0000run-3\u0000decision",
      title: "Rain Chart Colors",
      batching: {
        quietHours: false,
        duringVoiceCall: false,
        urgent: true,
        queuedUntil: null,
        reason: null,
      },
      askedAt: "2026-06-15T11:30:00.000Z",
    });

    const queue = buildTriageQueue({
      workflowDecisions: { active: [lampWarm, lampMount, rainChart] },
      cards: [],
      notices: [],
      nowMs: NOW,
    });

    expect(findTriageItem(queue, lampMount.key)).toMatchObject({ title: "Porch Lamp Mount" });
    expect(findTriageItem(queue, "rain chart")).toMatchObject({ title: "Rain Chart Colors" });
    expect(findTriageItem(queue, "highest leverage one")).toMatchObject({
      title: "Rain Chart Colors",
    });
    expect(findTriageItem(queue, "Porch Lamp")).toBe("unclear");
    expect(findTriageItem(queue, "Solar Panel")).toBeUndefined();
    expect(findTriageItem(queue, "   ")).toBeUndefined();
  });
});
