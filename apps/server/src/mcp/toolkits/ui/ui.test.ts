import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { createUiNavigationBroker, UiNavigationBroker } from "./broker.ts";
import { decideUiNavigateMode, type UiNavigateGuardShell } from "./guard.ts";

const ENV = EnvironmentId.make("env-home");
const USER_THREAD = ThreadId.make("thread-porch-lamp");
const TARGET_THREAD = ThreadId.make("thread-garden-fence");
const NOW_MS = Date.parse("2026-06-15T12:00:00.000Z");

const dt = (ms: number) => DateTime.makeUnsafe(ms);

function makeGuardShell(overrides: Partial<UiNavigateGuardShell> = {}): UiNavigateGuardShell {
  return {
    createdBy: "user",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: USER_THREAD,
    },
    delegatedFrom: undefined,
    workflowRun: undefined,
    latestRunId: RunId.make("run-live-1"),
    latestRunRequestedAt: dt(NOW_MS - 3_000),
    latestRunCompletedAt: null,
    latestRunBackgroundWake: false,
    latestRunQuiet: false,
    latestUserAuthoredMessageAt: dt(NOW_MS - 4_000),
    ...overrides,
  };
}

function makeFullShell(
  id: ThreadId,
  title: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id,
    projectId: ProjectId.make("project-home"),
    title,
    providerInstanceId: ProviderInstanceId.make("provider-1"),
    modelSelection: { provider: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    createdByProviderInstanceId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    activeRunId: RunId.make("run-live-1"),
    latestRunId: RunId.make("run-live-1"),
    latestRunRequestedAt: dt(NOW_MS - 3_000),
    latestRunStartedAt: dt(NOW_MS - 2_500),
    latestRunCompletedAt: null,
    latestRunStopRequested: false,
    latestRunBackgroundWake: false,
    latestRunQuiet: false,
    latestUserMessageAt: dt(NOW_MS - 4_000),
    latestUserAuthoredMessageAt: dt(NOW_MS - 4_000),
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: dt(NOW_MS - 60_000),
    updatedAt: dt(NOW_MS - 2_000),
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    snoozedUntil: null,
    lastActivityAt: dt(NOW_MS - 2_000),
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

const activeScope = {
  thread: {
    threadId: USER_THREAD,
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("provider-1"),
    subagent: false,
  },
  client: undefined,
};

it("allows navigate only for an active opt-in user-authored turn and downgrades every background caller to cue", () => {
  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: activeScope,
      caller: makeGuardShell(),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "navigate", reason: "active_user_turn" });

  // Negative cases: every non-opt-in or background caller emits "cue" instead of hijacking focus.
  expect(
    decideUiNavigateMode({
      userInitiated: false,
      scope: activeScope,
      caller: makeGuardShell(),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "opt_in_not_requested" });

  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: { ...activeScope, thread: { ...activeScope.thread, subagent: true } },
      caller: makeGuardShell(),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "subagent_caller" });

  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: activeScope,
      caller: makeGuardShell({
        lineage: {
          parentThreadId: ThreadId.make("parent-1"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("parent-1"),
        },
      }),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "child_thread_caller" });

  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: activeScope,
      caller: makeGuardShell({ createdBy: "agent" }),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "agent_created_thread" });

  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: activeScope,
      caller: makeGuardShell({ latestRunBackgroundWake: true }),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "background_wake_run" });

  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: activeScope,
      caller: makeGuardShell({ latestRunQuiet: true }),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "quiet_run" });

  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: activeScope,
      caller: makeGuardShell({ latestRunCompletedAt: dt(NOW_MS - 500) }),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "no_active_run" });

  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: activeScope,
      caller: makeGuardShell({ latestUserAuthoredMessageAt: dt(NOW_MS - 120_000) }),
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "run_not_triggered_by_user_message" });

  expect(
    decideUiNavigateMode({
      userInitiated: true,
      scope: { thread: undefined, client: undefined },
      caller: undefined,
      nowMs: NOW_MS,
    }),
  ).toEqual({ mode: "cue", reason: "no_live_user_thread" });
});

it.effect("t3_ui_open publishes navigate for live user turns and cue for background agents", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const broker = createUiNavigationBroker();
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [USER_THREAD, makeFullShell(USER_THREAD, "Porch Lamp")],
      [TARGET_THREAD, makeFullShell(TARGET_THREAD, "Garden Fence")],
      [
        ThreadId.make("thread-bg-worker"),
        makeFullShell(ThreadId.make("thread-bg-worker"), "Rain Chart Worker", {
          createdBy: "agent",
          latestRunBackgroundWake: true,
        }),
      ],
    ]);

    const threadsLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
      getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]);

    const serverLayer = McpHttpServer.layerUiToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(threadsLayer),
      Layer.provide(Layer.succeed(UiNavigationBroker, broker)),
    );

    const sub = yield* broker.subscribe;

    const mcpClient = McpSchema.McpServerClient.of({
      clientId: 1,
      clientCapabilities: {},
      clientInfo: { name: "mcp-test", version: "1.0.0" },
      protocolVersion: "2025-06-18",
      initializePayload: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mcp-test", version: "1.0.0" },
      },
      getClient: Effect.die("unused"),
    });

    const callTool = (threadId: ThreadId, args: Record<string, unknown>) =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const result = yield* mcp.callTool({ name: "t3_ui_open", arguments: args });
        const text = result.content.find((c) => c.type === "text")?.text ?? "{}";
        return { isError: result.isError === true, payload: JSON.parse(text) };
      }).pipe(
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: ENV,
          capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
          issuedAt: 1,
          requestNamespace: "t3",
          client: undefined,
          thread: {
            threadId,
            providerSessionId: "session-1",
            providerInstanceId: ProviderInstanceId.make("provider-1"),
          },
        }),
      );

    yield* Effect.gen(function* () {
      // 1. Live user turn with userInitiated: true -> mode "navigate"
      const navRes = yield* callTool(USER_THREAD, {
        kind: "task_card",
        cardKey: "env-home\u0000run-1\u0000decision",
        title: "Porch Lamp Finish",
        userInitiated: true,
      });
      expect(navRes.isError).toBe(false);
      expect(navRes.payload).toMatchObject({
        delivered: true,
        mode: "navigate",
        guardReason: "active_user_turn",
      });

      // 2. Background worker claiming userInitiated: true -> downgraded to "cue"
      const cueRes = yield* callTool(ThreadId.make("thread-bg-worker"), {
        kind: "thread",
        threadId: TARGET_THREAD,
        reason: "Rain Chart finished rendering",
        userInitiated: true,
      });
      expect(cueRes.isError).toBe(false);
      expect(cueRes.payload).toMatchObject({
        delivered: true,
        mode: "cue",
        guardReason: "agent_created_thread",
      });

      // 3. Invalid request: task_card without cardKey fails cleanly
      const badRes = yield* callTool(USER_THREAD, { kind: "task_card" });
      expect(badRes.isError).toBe(true);

      const events = yield* PubSub.takeUpTo(sub, 10);
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        mode: "navigate",
        target: {
          kind: "task_card",
          cardKey: "env-home\u0000run-1\u0000decision",
          title: "Porch Lamp Finish",
        },
      });
      expect(events[1]).toMatchObject({
        mode: "cue",
        target: {
          kind: "thread",
          threadId: TARGET_THREAD,
          title: "Garden Fence",
        },
        reason: "Rain Chart finished rendering",
      });
    }).pipe(Effect.provide(serverLayer));
  }).pipe(Effect.scoped),
);
