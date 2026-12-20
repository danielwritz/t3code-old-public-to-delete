import {
  OrchestratorMcpFailure,
  type UiNavigateEvent,
  type UiNavigateTarget,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { UiNavigationBroker } from "./broker.ts";
import { decideUiNavigateMode } from "./guard.ts";
import { UiToolkit } from "./tools.ts";

let nextEventCounter = 0;

function trimOptional(value: string | undefined, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

export const layer = McpToolAccess.toLayer(UiToolkit, {
  t3_ui_open: McpToolAccess.writes(
    (params) =>
      Effect.gen(function* () {
        const title = trimOptional(params.title, 120);
        const reason = trimOptional(params.reason, 200);
        const callerState = yield* readCaller();
        let target: UiNavigateTarget;
        if (params.kind === "thread") {
          if (params.threadId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: '`threadId` is required when `kind` is `"thread"`.',
            });
          }
          const shell = yield* callerState.threads
            .getThreadShell(params.threadId)
            .pipe(Effect.mapError(unavailable));
          if (shell === null || shell.deletedAt !== null) {
            return yield* new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: `Thread "${params.threadId}" was not found.`,
            });
          }
          target = {
            kind: "thread",
            threadId: params.threadId,
            title: title ?? shell.title,
          };
        } else if (params.kind === "task_card") {
          const cardKey = trimOptional(params.cardKey, 400);
          if (cardKey === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: '`cardKey` is required when `kind` is `"task_card"`.',
            });
          }
          target = {
            kind: "task_card",
            cardKey,
            ...(title === undefined ? {} : { title }),
          };
        } else {
          const cardKey = trimOptional(params.cardKey, 400);
          target = {
            kind: "tasks_triage",
            ...(cardKey === undefined ? {} : { cardKey }),
            ...(title === undefined ? {} : { title }),
          };
        }

        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const decision = decideUiNavigateMode({
          userInitiated: params.userInitiated === true,
          scope: callerState.scope,
          caller: callerState.caller,
          nowMs,
        });
        const broker = yield* UiNavigationBroker;
        nextEventCounter += 1;
        const event: UiNavigateEvent = {
          id: `ui-nav-${nowMs}-${nextEventCounter}`,
          mode: decision.mode,
          target,
          ...(reason === undefined ? {} : { reason }),
          ...(callerState.scope.thread === undefined
            ? {}
            : { requestedByThreadId: callerState.scope.thread.threadId }),
          createdAt: DateTime.formatIso(now),
        };
        const delivered = yield* broker.publish(event);
        return {
          delivered,
          mode: decision.mode,
          guardReason: decision.reason,
        };
      }),
    { linkedCallers: { refused: "navigate T3's UI on this machine" } },
  ),
});
