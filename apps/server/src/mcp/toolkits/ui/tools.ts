import { OrchestratorMcpFailure, ThreadId, UiNavigateMode } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const UiOpenKind = Schema.Literals(["thread", "task_card", "tasks_triage"]);

const UiOpenTool = Tool.make("t3_ui_open", {
  description:
    "Ask T3 Code's UI to open a thread, a waiting task card in Design Area, or Guided Triage. Set `userInitiated: true` only when the user just asked to open it; background agents and non-user turns always emit a non-intrusive Open toast cue instead of stealing focus.",
  parameters: Schema.Struct({
    kind: UiOpenKind,
    threadId: Schema.optionalKey(ThreadId),
    cardKey: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
    userInitiated: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    delivered: Schema.Boolean,
    mode: UiNavigateMode,
    guardReason: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

export const UiToolkit = Toolkit.make(UiOpenTool);
