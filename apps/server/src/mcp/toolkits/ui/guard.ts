import type { OrchestrationV2ThreadShell, UiNavigateMode } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";

/**
 * Maximum gap between a user-authored message and the active run's request time for that run
 * to count as triggered by the user rather than a later timer or agent message.
 */
export const USER_TURN_MATCH_WINDOW_MS = 15_000;
/** Fallback freshness window when `latestRunRequestedAt` is absent on the shell snapshot. */
export const USER_TURN_FALLBACK_FRESHNESS_MS = 5 * 60_000;

export type UiNavigateGuardShell = Pick<
  OrchestrationV2ThreadShell,
  | "createdBy"
  | "lineage"
  | "delegatedFrom"
  | "workflowRun"
  | "latestRunId"
  | "latestRunRequestedAt"
  | "latestRunCompletedAt"
  | "latestRunBackgroundWake"
  | "latestRunQuiet"
  | "latestUserAuthoredMessageAt"
>;

export interface UiNavigateGuardInput {
  readonly userInitiated: boolean;
  readonly scope: Pick<McpInvocationScope, "thread" | "client">;
  readonly caller: UiNavigateGuardShell | undefined;
  readonly nowMs: number;
}

export interface UiNavigateGuardDecision {
  readonly mode: UiNavigateMode;
  readonly reason: string;
}

const toMillis = (dt: DateTime.Utc | null | undefined): number | null =>
  dt == null ? null : DateTime.toEpochMillis(dt);

/**
 * Only a live, non-background, user-authored turn on a top-level user thread with
 * `userInitiated: true` may emit `"navigate"`; all other callers downgrade to `"cue"`.
 */
export function decideUiNavigateMode(input: UiNavigateGuardInput): UiNavigateGuardDecision {
  if (!input.userInitiated) {
    return { mode: "cue", reason: "opt_in_not_requested" };
  }
  if (input.scope.client?.linked === true) {
    return { mode: "cue", reason: "linked_remote_caller" };
  }
  if (input.scope.thread === undefined || input.caller === undefined) {
    return { mode: "cue", reason: "no_live_user_thread" };
  }
  if (input.scope.thread.subagent === true) {
    return { mode: "cue", reason: "subagent_caller" };
  }
  const { caller } = input;
  if (caller.lineage.parentThreadId !== null) {
    return { mode: "cue", reason: "child_thread_caller" };
  }
  if (caller.delegatedFrom != null) {
    return { mode: "cue", reason: "delegated_thread_caller" };
  }
  if (caller.workflowRun != null) {
    return { mode: "cue", reason: "workflow_step_caller" };
  }
  if (caller.createdBy !== "user") {
    return { mode: "cue", reason: "agent_created_thread" };
  }
  if (caller.latestRunId === null || caller.latestRunCompletedAt != null) {
    return { mode: "cue", reason: "no_active_run" };
  }
  if (caller.latestRunBackgroundWake === true) {
    return { mode: "cue", reason: "background_wake_run" };
  }
  if (caller.latestRunQuiet === true) {
    return { mode: "cue", reason: "quiet_run" };
  }
  const userAt = toMillis(caller.latestUserAuthoredMessageAt);
  if (userAt === null) {
    return { mode: "cue", reason: "no_user_authored_message" };
  }
  const runAt = toMillis(caller.latestRunRequestedAt);
  if (runAt !== null) {
    if (runAt - userAt > USER_TURN_MATCH_WINDOW_MS) {
      return { mode: "cue", reason: "run_not_triggered_by_user_message" };
    }
  } else if (input.nowMs - userAt > USER_TURN_FALLBACK_FRESHNESS_MS) {
    return { mode: "cue", reason: "stale_user_message" };
  }
  return { mode: "navigate", reason: "active_user_turn" };
}
