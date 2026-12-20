// Fork-only: the call helper's real thread actions, through T3's own client commands. A new thread
// starts in the call thread's project with that project's normal model and permission mode. Each
// thread the helper used is watched until its turn ends; its reply then goes back to the helper.
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type MessageId,
  isListedThreadLineage,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
  ThreadId,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { newMessageId, newThreadId } from "../../../lib/utils";
import { useComposerDraftStore } from "../../../composerDraftStore";
import {
  selectActiveTriageItem,
  selectTriagePosition,
  useDesignAreaStore,
  type DesignAreaState,
} from "../../../designAreaStore";
import { useRightPanelStore } from "../../../rightPanelStore";
import { sendToThreadOrDraft } from "../../../lib/draftFirstSend";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { resolveProjectDefaultProviderModelSelection } from "../../../providerInstances";
import { appAtomRegistry, subscribeAtomChanges } from "../../../rpc/atomRegistry";
import {
  readProject,
  readThreadShell,
  readThreadShells,
  readVisibleThreadShells,
} from "../../../state/entities";
import { readThreadVisits } from "../../../components/recentThreads/recentThreadVisitsStore";
import { readEnvironment, readEnvironmentProviders } from "../../../state/environments";
import { serverEnvironment } from "../../../state/server";
import {
  environmentThreadDetails,
  environmentThreadShells,
  environmentThreadStateAtom,
  threadEnvironment,
} from "../../../state/threads";
import {
  workflowDecisionCards,
  type WorkflowDecisionCard,
} from "../../../components/everything-requests/workflowDecisionCards.logic";
import {
  blockingCounts,
  blockingKey,
  buildTriageQueue,
  findTriageItem,
  triageBadge,
  triageSteps,
  type TriageItem,
} from "../../../components/everything-requests/triageQueue.logic";
import {
  type ScreenThreadState,
  useScreenThreadStore,
} from "../../../screenThread/screenThreadState";
import { DEFAULT_INTERACTION_MODE } from "../../../types";
import { trackVoiceSentMessages } from "../../recording/evaluation";
import { typedMessageInfo, type TypedMessageSource } from "../../voiceCallTypedNote";
import type { CallHelperHost } from "../voiceFastConversation";
import { appReadoutJudge, cueReadout } from "../voiceReadoutGateClient";
import { playSoftVoiceChime } from "../../voiceNarrationQueue";
import { withScreenSight } from "../../screenSight/screenSightApp";
import type { ScreenSightTurn } from "../../screenSight/screenSightTurn";
import { matchThreadName, readVoiceEverythingRef } from "../../voiceCallIntents";
import type {
  CallHelperActiveCard,
  CallHelperGoBackResult,
  CallHelperTaskNavResult,
  CallHelperThread,
  LiveTaskDetails,
  LookSettled,
  ThreadSettled,
} from "./callHelper";
import type { BoardDecisionCard, ScreenNow, TypedLine } from "./callHelperBoard";
import type { Steer } from "./callHelperTags";
import { buildThreadAliasIndex, resolveSpokenTarget } from "./threadAliasIndex";
import {
  changesWork,
  forgetSecondLookRun,
  markSecondLookRun,
  probeSecondLookRun,
  secondLookRuns,
  takesOtherWords,
} from "./callHelperSecondLook";

/** A finished turn's reply may still be loading; past this the helper hears what is there. */
const REPLY_WAIT_MS = 10_000;
/** Hard cap on watching an open question card waiting to be answered or put aside. */
export const TASK_WAIT_LIMIT_MS = 30 * 60_000;
const BUSY = new Set(["preparing", "queued", "starting", "running"]);
const stateOf = (
  shell: Pick<EnvironmentThreadShell, "runtime" | "hasPendingApprovals" | "hasPendingUserInput">,
) =>
  shell.hasPendingApprovals || shell.hasPendingUserInput
    ? "waiting"
    : (shell.runtime?.status ?? "idle");
type CardShell = Pick<EnvironmentThreadShell, "hasPendingApprovals" | "hasPendingUserInput"> & {
  readonly source: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
};
/**
 * The turn stops on a question only the user's answer moves on. A Codex async question lets the
 * run keep working, and a secret or link card needs the user's own entry: neither counts.
 */
const blockedOnQuestion = (shell: CardShell) => {
  const request = shell.source.pendingRuntimeRequest;
  return request?.kind === "user_input" && request.blocking !== false && request.userOnly !== true;
};
/** What the thread waits for: an answer it can take as words, or the user's own click or entry. */
export const waitKind = (shell: CardShell) => {
  const request = shell.source.pendingRuntimeRequest;
  return !shell.hasPendingApprovals && request?.kind === "user_input" && request.userOnly !== true
    ? ("question" as const)
    : ("approval" as const);
};
/**
 * After a hard steer, the card it dropped is not news. Nor is the run's `waiting` just after the
 * card goes: the run moves on a moment later. A card with another id is a new wait.
 */
export const isDroppedWait = (
  shell: Pick<EnvironmentThreadShell, "runtime"> & Pick<CardShell, "source">,
  droppedCard: string | null,
) => {
  const card = shell.source.pendingRuntimeRequest?.id ?? null;
  return card === null ? shell.runtime?.status === "waiting" : card === droppedCard;
};
/** Thread text reaches the helper without braces, so it can never read as one of its tags. */
const plain = (text: string) => text.replace(/[{}]/g, "");
/** The board names this many of the call project's threads. */
const BOARD_THREADS = 15;
const STATE_WORDS: Readonly<Record<string, string>> = {
  idle: "idle",
  preparing: "working now",
  queued: "working now",
  starting: "working now",
  running: "working now",
  waiting: "waiting for the user",
  completed: "finished its last work",
  failed: "stopped with an error",
  interrupted: "was stopped",
  cancelled: "was stopped",
  rolled_back: "was stopped",
};

const run = async <W, A, E>(command: AtomCommand<W, A, E>, input: W): Promise<void> => {
  const result = await runAtomCommand(appAtomRegistry, command, input, {
    reportFailure: false,
  });
  if (result._tag === "Failure") {
    throw squashAtomCommandFailure(result);
  }
};

/** The model and permission mode a new thread in this project starts with. */
function newThreadDefaults(
  environmentId: EnvironmentId,
  callShell: EnvironmentThreadShell | null,
): { readonly modelSelection: ModelSelection; readonly runtimeMode: RuntimeMode } | null {
  if (!callShell) return null;
  const projectRef = { environmentId, projectId: callShell.projectId };
  const project = readProject(projectRef) ?? undefined;
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  if (!settings) {
    return { modelSelection: callShell.modelSelection, runtimeMode: callShell.runtimeMode };
  }
  const providers = readEnvironmentProviders(environmentId) ?? [];
  const resolved = resolveProjectSettings(settings, callShell.projectId, project).settings;
  const configured = resolved.defaultModelSelection ?? null;
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      configured ??
      resolveProjectDefaultProviderModelSelection(providers, settings, callShell.projectId),
    fallbackSelection: settings.fallbackModelSelection ?? null,
    providers,
    settings,
    projectId: callShell.projectId,
    now: Date.now(),
  });
  const modelSelection =
    (resolution.fallback ? resolution.selection : configured) ?? callShell.modelSelection;
  return { modelSelection, runtimeMode: resolved.defaultRuntimeMode };
}

/** The board names this many busy threads from the environment's other projects. */
const OTHER_PROJECT_THREADS = 8;
/** Waiting for the user first, then working now, then the rest. */
const rank = (shell: EnvironmentThreadShell) => {
  const state = stateOf(shell);
  return state === "waiting" ? 0 : BUSY.has(state) ? 1 : 2;
};

const isSettled = (shell: EnvironmentThreadShell) =>
  shell.settledAt !== null || shell.settledOverride === "settled";
const listedIn = (shells: ReadonlyArray<EnvironmentThreadShell>, environmentId: EnvironmentId) =>
  shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        shell.archivedAt === null &&
        isListedThreadLineage(shell.lineage),
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));

/** The Everything call is the hub: it sees and names threads of every project. */
export const isHubCall = (call: ScopedThreadRef, everything: ScopedThreadRef | null) =>
  everything !== null &&
  everything.environmentId === call.environmentId &&
  everything.threadId === call.threadId;

/**
 * The board's threads: the call project's, waiting and working ones first, then the newest. A hub
 * call adds the busy ones from the environment's other projects, sorted the same way, each with
 * its project's name.
 */
export function boardThreads(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId,
  projectId: EnvironmentThreadShell["projectId"],
  options: {
    readonly crossProject?: boolean;
    readonly projectTitle?: (projectId: EnvironmentThreadShell["projectId"]) => string | null;
  } = {},
): CallHelperThread[] {
  const listed = listedIn(shells, environmentId);
  const here = listed
    .filter((shell) => shell.projectId === projectId)
    .toSorted((a, b) => rank(a) - rank(b))
    .slice(0, BOARD_THREADS)
    .map((shell) => ({
      threadId: shell.id,
      title: plain(shell.title),
      state: STATE_WORDS[stateOf(shell)] ?? stateOf(shell),
    }));
  if (!options.crossProject) return here;
  const elsewhere = listed
    .filter((shell) => shell.projectId !== projectId && !isSettled(shell) && rank(shell) < 2)
    .toSorted((a, b) => rank(a) - rank(b))
    .slice(0, OTHER_PROJECT_THREADS)
    .map((shell) => {
      const project = plain(options.projectTitle?.(shell.projectId)?.trim() ?? "");
      const where = project ? `in project "${project}"` : "in another project";
      return {
        threadId: shell.id,
        title: plain(shell.title),
        state: `${STATE_WORDS[stateOf(shell)] ?? stateOf(shell)} · ${where}`,
        project,
      };
    });
  return [...here, ...elsewhere];
}

/**
 * A hub call's thread for a name the user said, in any project of the environment: whole title
 * first, then title words. Two that fit are "unclear"; settled threads are never found.
 */
export function hubThreadNamed(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId,
  name: string,
): CallHelperThread | "unclear" | undefined {
  const open = listedIn(shells, environmentId).filter((shell) => !isSettled(shell));
  const match = matchThreadName(
    name,
    open.map((shell) => ({
      threadRef: scopeThreadRef(environmentId, shell.id),
      title: shell.title,
    })),
    true,
  );
  if (match.kind === "two") return "unclear";
  if (match.kind === "one") {
    const found = match.thread;
    return { threadId: found.threadRef.threadId, title: plain(found.title) };
  }
  const index = buildThreadAliasIndex({
    threads: open.map((shell) => ({
      threadId: shell.id,
      title: plain(shell.title),
      state: STATE_WORDS[stateOf(shell)] ?? stateOf(shell),
    })),
  });
  const resolved = resolveSpokenTarget(name, index, {
    filterKind: "thread",
    minConfidence: 0.78,
  });
  if (resolved.kind === "ambiguous") return "unclear";
  if (resolved.kind === "match" && resolved.threadId) {
    return { threadId: resolved.threadId, title: plain(resolved.entry.title) };
  }
  return undefined;
}

/**
 * Hard steer stops the turn and sends the words as its new input; an open card is dropped, never
 * answered. Soft steer joins a working turn or waits behind a card. Unspoken: a turn blocked on a
 * question gets hard; any other card keeps it. A stop note goes straight to the turn.
 */
export function sendPlan(
  shell: Pick<EnvironmentThreadShell, "runtime" | "latestRun"> & CardShell,
  stop = false,
  steer?: Steer,
) {
  const state = stateOf(shell);
  const busy = BUSY.has(state);
  const active = busy || state === "waiting";
  const how = steer ?? (blockedOnQuestion(shell) ? "hard" : busy ? "soft" : null);
  const runLive = [shell.runtime?.status, shell.latestRun?.status].some(
    (status) => status !== undefined && (BUSY.has(status) || status === "waiting"),
  );
  const dispatchMode = stop
    ? ("steer" as const)
    : active && how === "hard"
      ? ("restart" as const)
      : busy
        ? ("steer" as const)
        : ("queue" as const);
  return {
    dispatchMode,
    // A restart goes on in the same run, so the watch follows that run, not the next one. With no
    // live run the server starts a new one, so the old run's reply is never this send's answer.
    baselineRunId:
      busy || (dispatchMode === "restart" && runLive) ? null : (shell.latestRun?.runId ?? null),
  };
}

/** Words the helper sends to an existing thread keep that thread's own model and modes. */
export function sendTurnInput(
  shell: Pick<EnvironmentThreadShell, "id" | "modelSelection" | "runtimeMode" | "interactionMode">,
  text: string,
  messageId: MessageId,
  createdAt: string,
) {
  return {
    threadId: shell.id,
    message: { messageId, role: "user" as const, text, attachments: [] },
    modelSelection: shell.modelSelection,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    dispatchMode: "queue" as const,
    createdAt,
  };
}

/** The reply text of run `runId`, once it is there. */
function readReply(ref: ScopedThreadRef, runId: string): string | null {
  const reply = appAtomRegistry
    .get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref))
    .findLast(
      ({ item }) =>
        item.type === "assistant_message" && item.runId === runId && item.delivery !== "async",
    );
  if (!reply) return null;
  return appAtomRegistry.get(environmentThreadDetails.assistantMessageTextAtom(ref, reply.item.id));
}

const MAX_TASK_DETAILS_CHARS = 1_200;
const MAX_TASK_CONTEXT_CHARS = 280;
const MAX_SINGLE_OPTION_DESC_CHARS = 220;
const MAX_QUESTION_LINE_CHARS = 180;
const MAX_WORKFLOW_CARDS_ON_BOARD = 6;
const CLICK_ONLY_ANSWER_MODE = "Answer mode: Click-only in Tasks (needs your click on the card)";
const VOICE_OR_CLICK_ANSWER_MODE = "Answer mode: Answerable by voice or click";
const RECOMMENDED_MARKER_RE = /\s*\(\s*recommended\s*\)\s*/gi;
const DONE_ITEM_STATUSES = new Set([
  "completed",
  "cancelled",
  "failed",
  "interrupted",
  "rolled_back",
]);
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(\s*(?:<[^>\n]+>|[^\s)]+)(?:\s+"[^"\n]*")?\s*\)/g;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(\s*(?:<[^>\n]+>|[^\s)]+)(?:\s+"[^"\n]*")?\s*\)/g;
const IMAGE_PATH_RE = /\.(?:png|jpe?g|gif|webp|avif)(?:[?#].*)?$/i;

export interface PendingQuestionSummary {
  /** Concise first question title (keeps `<news>`, `qa`, and `answerThread` crisp). */
  readonly question: string;
  /** Bounded plain-text details for `<board>` (context, visuals, options, answer mode). */
  readonly taskDetails: string;
}

interface PendingTurnRow {
  readonly item: {
    readonly type: string;
    readonly id: string;
    readonly runId: string | null;
    readonly delivery?: string | undefined;
    readonly status?: string | undefined;
    readonly requestId?: string | undefined;
    readonly questionAnswer?: unknown;
    readonly toolName?: string | null | undefined;
    readonly output?: unknown;
    readonly questions?: ReadonlyArray<{
      readonly question: string;
      readonly header?: string | undefined;
      readonly multiSelect?: boolean | undefined;
      readonly options: ReadonlyArray<{
        readonly label: string;
        readonly description?: string | undefined;
        readonly preview?: string | undefined;
      }>;
    }>;
  };
}

interface FormattedQuestionSpec {
  readonly question: string;
  readonly multiSelect?: boolean;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description: string;
  }>;
}

const trimAt = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…` : text;

const countMarkdownImages = (text: string) => {
  let count = 0;
  for (const _ of text.matchAll(MARKDOWN_IMAGE_RE)) count += 1;
  return count;
};

/** Plain one-line summary text with markdown links/images/formatting and `{}` braces removed. */
function cleanPlain(text: string): string {
  return plain(text)
    .replace(MARKDOWN_IMAGE_RE, " ")
    .replace(MARKDOWN_LINK_RE, "$1")
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/^[ \t]*(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatVisualsNote(pageTitles: ReadonlyArray<string>, imageCount: number): string | null {
  const pages = [...new Set(pageTitles.map((t) => cleanPlain(t)).filter(Boolean))];
  const parts: string[] = [];
  if (pages.length === 1) {
    parts.push(`rendered page "${trimAt(pages[0]!, 80)}"`);
  } else if (pages.length > 1) {
    parts.push(
      `rendered pages ${pages
        .slice(0, 3)
        .map((t) => `"${trimAt(t, 60)}"`)
        .join(", ")}`,
    );
  }
  if (imageCount === 1) {
    parts.push("1 picture");
  } else if (imageCount > 1) {
    parts.push(`${imageCount} pictures`);
  }
  if (!parts.length) return null;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  return `Visuals: ${parts.join(" and ")}`;
}

const stripRecommended = (text: string) =>
  text.replace(RECOMMENDED_MARKER_RE, " ").replace(/\s+/g, " ").trim();

const isPendingQuestionRow = (row: PendingTurnRow): boolean =>
  row.item.type === "user_input_request" &&
  row.item.questionAnswer === undefined &&
  (row.item.status === undefined || !DONE_ITEM_STATUSES.has(row.item.status));

/**
 * Formats bounded task details (`<= MAX_TASK_DETAILS_CHARS`) while preserving every option label
 * by trimming long descriptions first. Click-only cards never carry `(Recommended)` markers.
 */
function buildBoundedTaskDetails(input: {
  readonly context: string | null;
  readonly visuals: string | null;
  readonly questions: ReadonlyArray<FormattedQuestionSpec>;
  readonly clickOnly: boolean;
}): string {
  const answerMode = input.clickOnly ? CLICK_ONLY_ANSWER_MODE : VOICE_OR_CLICK_ANSWER_MODE;
  const sanitizedQuestions = input.clickOnly
    ? input.questions.map((q) => ({
        ...q,
        options: q.options.map((opt) => ({
          label: stripRecommended(opt.label) || opt.label,
          description: stripRecommended(opt.description),
        })),
      }))
    : input.questions;
  const multiQuestion = sanitizedQuestions.length > 1;
  const render = (contextLimit: number, descLimits: ReadonlyArray<number> | null): string => {
    const lines: string[] = [];
    if (input.context && contextLimit > 0) {
      lines.push(`Context: "${trimAt(input.context, contextLimit)}"`);
    }
    if (input.visuals) lines.push(input.visuals);
    let descIndex = 0;
    for (const [qIdx, q] of sanitizedQuestions.entries()) {
      const multiNote = q.multiSelect ? " (pick one or more)" : "";
      if (multiQuestion) {
        lines.push(
          `Question ${qIdx + 1}${multiNote}: "${trimAt(q.question, MAX_QUESTION_LINE_CHARS)}"`,
        );
      } else if (q.options.length > 0) {
        lines.push(`Options${multiNote}:`);
      }
      for (const opt of q.options) {
        const rawDesc = opt.description;
        let desc = "";
        if (rawDesc && descLimits !== null) {
          const cap = descLimits[descIndex] ?? 0;
          if (cap >= 12) desc = trimAt(rawDesc, cap);
        }
        if (rawDesc) descIndex += 1;
        lines.push(desc ? `- "${opt.label}": "${desc}"` : `- "${opt.label}"`);
      }
    }
    lines.push(answerMode);
    return plain(lines.join("\n"));
  };

  const descriptions = sanitizedQuestions.flatMap((q) =>
    q.options.map((opt) => trimAt(opt.description, MAX_SINGLE_OPTION_DESC_CHARS)).filter(Boolean),
  );
  const fullCaps = descriptions.map((d) => d.length);
  const full = render(MAX_TASK_CONTEXT_CHARS, fullCaps);
  if (full.length <= MAX_TASK_DETAILS_CHARS) return full;

  // Trim long descriptions first so every option label stays intact.
  const scaffold = render(MAX_TASK_CONTEXT_CHARS, null);
  const contextLimit = scaffold.length > MAX_TASK_DETAILS_CHARS - 80 ? 120 : MAX_TASK_CONTEXT_CHARS;
  const baseScaffold = render(contextLimit, null);
  const descBudget = MAX_TASK_DETAILS_CHARS - baseScaffold.length;
  if (descriptions.length > 0 && descBudget >= descriptions.length * 16) {
    // Water-filling allocation: shorter descriptions keep full length, longer ones share the rest.
    const allocated = descriptions.map(() => 0);
    const remaining = new Set(descriptions.map((_, idx) => idx));
    let budgetLeft = descBudget - descriptions.length * 4; // ': ""' per description
    while (remaining.size > 0) {
      const share = Math.floor(budgetLeft / remaining.size);
      let settledAny = false;
      for (const idx of remaining) {
        const len = descriptions[idx]!.length;
        if (len <= share) {
          allocated[idx] = len;
          budgetLeft -= len;
          remaining.delete(idx);
          settledAny = true;
        }
      }
      if (!settledAny) {
        for (const idx of remaining) allocated[idx] = Math.max(0, share);
        break;
      }
    }
    const candidate = render(contextLimit, allocated);
    if (candidate.length <= MAX_TASK_DETAILS_CHARS) return candidate;
  }

  // Descriptions omitted; preserve every option label cleanly.
  if (baseScaffold.length <= MAX_TASK_DETAILS_CHARS) return baseScaffold;
  const minimal = render(0, null);
  return minimal.length <= MAX_TASK_DETAILS_CHARS
    ? minimal
    : trimAt(minimal, MAX_TASK_DETAILS_CHARS);
}

/**
 * Pure extractor for a waiting `user_input_request` and its same-run context, visuals, options,
 * and click-only state. Strips `{}` so thread content can never parse as Call Helper tags.
 * Never falls back to earlier answered questions when waiting on an approval or when `requestId`
 * matches no pending `user_input_request`.
 */
export function extractPendingQuestionDetails(
  rows: ReadonlyArray<PendingTurnRow>,
  options: {
    readonly runId?: string | null;
    readonly requestId?: string | null;
    readonly clickOnly?: boolean;
    readonly approval?: boolean;
    readonly textOf: (itemId: string) => string | null;
  },
): PendingQuestionSummary {
  const { runId = null, requestId = null, clickOnly = false, approval = false, textOf } = options;
  if (approval) {
    return { question: "", taskDetails: CLICK_ONLY_ANSWER_MODE };
  }
  let askedIndex = -1;
  if (requestId) {
    askedIndex = rows.findLastIndex(
      (row) => isPendingQuestionRow(row) && row.item.requestId === requestId,
    );
  } else if (runId) {
    askedIndex = rows.findLastIndex((row) => isPendingQuestionRow(row) && row.item.runId === runId);
  } else {
    askedIndex = rows.findLastIndex(isPendingQuestionRow);
  }
  if (askedIndex < 0) {
    return { question: "", taskDetails: clickOnly ? CLICK_ONLY_ANSWER_MODE : "" };
  }
  const asked = rows[askedIndex]!.item;
  const rawQuestions = asked.questions ?? [];
  const question = plain(rawQuestions[0]?.question?.trim() ?? "");
  const targetRunId = asked.runId;

  const precedingTexts: string[] = [];
  let pageTitles: string[] = [];
  let imageCount = 0;

  if (targetRunId !== null) {
    for (const { item } of rows.slice(0, askedIndex)) {
      if (item.runId !== targetRunId) continue;
      if (item.type === "user_input_request") {
        // Earlier answered question in the same run: start fresh for this step.
        precedingTexts.length = 0;
        pageTitles = [];
        imageCount = 0;
        continue;
      }
      if (item.type === "assistant_message" && item.delivery !== "async") {
        const text = textOf(item.id);
        if (text) {
          imageCount += countMarkdownImages(text);
          const cleaned = cleanPlain(text);
          if (cleaned) precedingTexts.push(cleaned);
        }
        continue;
      }
      if (item.type === "dynamic_tool" && item.status === "completed") {
        const tool = { toolName: item.toolName, output: item.output };
        const sent = sentMessageFromToolItem(tool);
        if (sent !== undefined) {
          imageCount += countMarkdownImages(sent);
          const cleaned = cleanPlain(sent);
          if (cleaned) precedingTexts.push(cleaned);
          continue;
        }
        const page = htmlRenderFromToolItem(tool);
        if (page !== undefined) {
          // Match Design Area: a newer rendered page in the same step replaces the earlier one.
          pageTitles = page.title.trim() ? [page.title.trim()] : [];
        }
      }
    }
  }

  const formattedQuestions: FormattedQuestionSpec[] = rawQuestions.map((q) => ({
    question: cleanPlain(q.question),
    ...(q.multiSelect ? { multiSelect: true } : {}),
    options: q.options.map((opt) => {
      if (opt.preview) imageCount += countMarkdownImages(opt.preview);
      return {
        label: cleanPlain(opt.label),
        description: cleanPlain(opt.description ?? ""),
      };
    }),
  }));

  const rawContext = precedingTexts.join(" ").trim();
  const context =
    rawContext && rawContext.toLowerCase() !== question.toLowerCase() ? rawContext : null;
  const visuals = formatVisualsNote(pageTitles, imageCount);
  const hasDetails =
    Boolean(context) ||
    Boolean(visuals) ||
    formattedQuestions.length > 1 ||
    formattedQuestions.some((q) => q.options.length > 0) ||
    clickOnly;
  const taskDetails = hasDetails
    ? buildBoundedTaskDetails({
        context,
        visuals,
        questions: formattedQuestions,
        clickOnly,
      })
    : "";
  return { question, taskDetails };
}

/** Formats a live durable workflow decision card for Call Helper's `<board>`. */
export function formatWorkflowDecisionCard(card: WorkflowDecisionCard): BoardDecisionCard {
  const title = cleanPlain(card.title);
  const body = card.body ?? "";
  const bodyImages = countMarkdownImages(body);
  const previewImages =
    card.looks !== null
      ? card.looks.length
      : card.choices.reduce((sum, choice) => {
          if (!choice.preview) return sum;
          const md = countMarkdownImages(choice.preview);
          if (md > 0) return sum + md;
          return IMAGE_PATH_RE.test(choice.preview.trim()) ? sum + 1 : sum;
        }, 0);
  const cleanedBody = cleanPlain(body);
  const context =
    cleanedBody && cleanedBody.toLowerCase() !== title.toLowerCase() ? cleanedBody : null;
  const visuals = formatVisualsNote([], bodyImages + previewImages);
  const options = card.choices.map((choice) => {
    const baseLabel = cleanPlain(choice.value);
    const recommended =
      !card.clickOnly && choice.recommended && !/\(recommended\)\s*$/i.test(baseLabel);
    return {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
      label: recommended ? `${baseLabel} (Recommended)` : baseLabel,
      description: cleanPlain(choice.description ?? ""),
    };
  });
  const taskDetails = buildBoundedTaskDetails({
    context,
    visuals,
    questions: [{ question: title, options }],
    clickOnly: card.clickOnly,
  });
  return {
    id: card.key,
    title,
    ownerThreadId: card.ownerThread?.threadId ?? null,
    ownerTitle: card.ownerTitle ? cleanPlain(card.ownerTitle) : null,
    taskDetails,
  };
}

const isPendingApprovalShell = (shell: CardShell | null | undefined): boolean =>
  Boolean(
    shell &&
    (shell.hasPendingApprovals ||
      (shell.source.pendingRuntimeRequest != null &&
        shell.source.pendingRuntimeRequest.kind !== "user_input")),
  );

const isClickOnlyShell = (shell: CardShell | null | undefined): boolean =>
  Boolean(isPendingApprovalShell(shell) || shell?.source.pendingRuntimeRequest?.userOnly === true);

/** Reads turn items passively only when already loaded in `appAtomRegistry` (no new subscription). */
function readLoadedTurnItems(ref: ScopedThreadRef) {
  const nodes = appAtomRegistry.getNodes();
  const itemsAtom = environmentThreadDetails.quietVisibleTurnItemsAtom(ref);
  const stateAtom = environmentThreadStateAtom(ref.environmentId, ref.threadId);
  if (!nodes.has(itemsAtom) && !nodes.has(stateAtom)) return null;
  return appAtomRegistry.get(itemsAtom);
}

/** Reads the pending question's title and bounded details for `runId` (or latest pending card). */
function readPendingQuestionDetails(
  ref: ScopedThreadRef,
  runId: string | null,
  options: {
    readonly clickOnly?: boolean;
    readonly approval?: boolean;
    readonly requestId?: string | null;
    readonly passive?: boolean;
  } = {},
): PendingQuestionSummary {
  if (options.approval) {
    return { question: "", taskDetails: CLICK_ONLY_ANSWER_MODE };
  }
  const items = options.passive
    ? readLoadedTurnItems(ref)
    : appAtomRegistry.get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref));
  if (!items || !items.length) {
    return { question: "", taskDetails: options.clickOnly ? CLICK_ONLY_ANSWER_MODE : "" };
  }
  return extractPendingQuestionDetails(items as ReadonlyArray<PendingTurnRow>, {
    runId,
    requestId: options.requestId ?? null,
    clickOnly: options.clickOnly ?? false,
    approval: false,
    textOf: (itemId) =>
      appAtomRegistry.get(environmentThreadDetails.assistantMessageTextAtom(ref, itemId)),
  });
}

/** Reads active durable workflow decision cards passively from `appAtomRegistry` (no new polling). */
function readLoadedWorkflowDecisionCardsSnapshot(
  environmentId: EnvironmentId,
): ReadonlyArray<WorkflowDecisionCard> {
  const atom = serverEnvironment.workflowsLive({ environmentId, input: {} });
  const node = appAtomRegistry.getNodes().get(atom);
  if (!node) return [];
  const result = Option.getOrUndefined(node.valueOption());
  if (!result) return [];
  const snapshot: WorkflowRunsSnapshot | undefined = Option.getOrUndefined(
    AsyncResult.value(result),
  );
  if (!snapshot) return [];
  return workflowDecisionCards(environmentId, snapshot).active;
}

function readLoadedWorkflowDecisionCards(environmentId: EnvironmentId): BoardDecisionCard[] {
  return readLoadedWorkflowDecisionCardsSnapshot(environmentId)
    .slice(0, MAX_WORKFLOW_CARDS_ON_BOARD)
    .map(formatWorkflowDecisionCard);
}

/**
 * Task-first Design Area navigation actions for Call Helper (`{open-task}`, `{triage-start}`,
 * `{next-task}`, `{skip-task}`, `{card-note}`, and upgraded `{open}`).
 */
export function createCallHelperTaskNav(deps: {
  readonly getQueue: () => ReadonlyArray<TriageItem>;
  readonly ensureTasksPanelOpen: () => void;
  readonly getStore?: () => DesignAreaState;
}) {
  const store = () => deps.getStore?.() ?? useDesignAreaStore.getState();

  const describeTarget = (
    key: string,
    queue: ReadonlyArray<TriageItem>,
  ): CallHelperTaskNavResult => {
    const item = queue.find((entry) => entry.key === key);
    if (!item) return { ok: false, reason: "not_found" };
    const steps = triageSteps(queue);
    const index = steps.findIndex((entry) => entry.key === key);
    return {
      ok: true,
      key: item.key,
      title: item.title,
      position: index === -1 ? null : index + 1,
      total: steps.length,
      badge: triageBadge(item),
    };
  };

  const resolveTriageItem = (
    queue: ReadonlyArray<TriageItem>,
    nameOrKey: string,
  ): TriageItem | "unclear" | null => {
    const direct = findTriageItem(queue, nameOrKey);
    if (direct !== null && direct !== undefined) return direct;
    const openable = queue.filter((item) => item.target !== null);
    if (openable.length === 0) return null;
    const index = buildThreadAliasIndex({
      cards: openable.map((item) => ({
        cardKey: item.key,
        title: item.title,
        ownerThreadId: item.ownerThread?.threadId ?? item.thread?.threadId ?? null,
        ownerTitle: item.ownerTitle,
        clickOnly: item.clickOnly,
        urgent: item.urgent,
        blockingCount: item.blocks,
      })),
    });
    const resolved = resolveSpokenTarget(nameOrKey, index, {
      filterKind: "task",
      preferTasks: true,
    });
    if (resolved.kind === "ambiguous") return "unclear";
    if (resolved.kind === "match" && resolved.cardKey) {
      return openable.find((item) => item.key === resolved.cardKey) ?? null;
    }
    return null;
  };

  return {
    canOpenTask(nameOrKey: string): boolean {
      const match = resolveTriageItem(deps.getQueue(), nameOrKey);
      return match === "unclear" || Boolean(match && match.target !== null);
    },
    openTask(nameOrKey: string): CallHelperTaskNavResult {
      const queue = deps.getQueue();
      if (triageSteps(queue).length === 0) return { ok: false, reason: "empty" };
      const match = resolveTriageItem(queue, nameOrKey);
      if (match === "unclear") return { ok: false, reason: "unclear" };
      if (!match || !match.target) return { ok: false, reason: "not_found" };
      const s = store();
      s.publishQueue(queue);
      deps.ensureTasksPanelOpen();
      s.openTarget(match.target, null);
      return describeTarget(match.key, queue);
    },
    startTriage(): CallHelperTaskNavResult {
      const queue = deps.getQueue();
      const s = store();
      s.publishQueue(queue);
      const first = s.startTriage(queue);
      if (!first) return { ok: false, reason: "empty" };
      deps.ensureTasksPanelOpen();
      return describeTarget(first.key, queue);
    },
    nextTask(): CallHelperTaskNavResult {
      const queue = deps.getQueue();
      const s = store();
      s.publishQueue(queue);
      const next = s.nextInTriage(queue);
      if (!next) return { ok: false, reason: "empty" };
      deps.ensureTasksPanelOpen();
      return describeTarget(next.key, queue);
    },
    skipTask(): CallHelperTaskNavResult {
      const queue = deps.getQueue();
      const s = store();
      s.publishQueue(queue);
      const next = s.skipCurrent(queue);
      if (!next) return { ok: false, reason: "empty" };
      deps.ensureTasksPanelOpen();
      return describeTarget(next.key, queue);
    },
    appendCardNote(text: string): { readonly ok: boolean; readonly title?: string | null } {
      const s = store();
      const active = selectActiveTriageItem(s);
      const ok = s.appendCardNote(null, text);
      return { ok, title: active?.title ?? null };
    },
    activeTaskCard(): CallHelperActiveCard | null {
      const s = store();
      const item = selectActiveTriageItem(s);
      if (!item) return null;
      const pos = selectTriagePosition(s);
      return {
        key: item.key,
        title: item.title,
        ownerTitle: item.ownerTitle,
        badge: triageBadge(item),
        triageActive: s.triage.active,
        position: pos?.position ?? null,
        total: pos?.total ?? null,
      };
    },
  };
}

type QuestionStepShell = Pick<
  EnvironmentThreadShell,
  "runtime" | "latestRun" | "hasPendingApprovals" | "hasPendingUserInput" | "snoozedUntil"
> &
  CardShell;

const isSnoozed = (snoozedUntil: string | null | undefined, nowMs: number) =>
  snoozedUntil != null && Date.parse(snoozedUntil) > nowMs;

/**
 * How an open question card changed since the helper announced it: still waiting, put aside
 * (snoozed/dismissed/cancelled), resumed working (or replaced by a new card), or already ended.
 */
export function questionWaitStep(
  shell: QuestionStepShell,
  cardId: string | null,
  nowMs = Date.now(),
): "waiting" | "aside" | "working" | "ended" {
  if (isSnoozed(shell.snoozedUntil, nowMs)) return "aside";
  const currentCard = shell.source.pendingRuntimeRequest?.id ?? null;
  const sameQuestion =
    waitKind(shell) === "question" &&
    (cardId === null
      ? blockedOnQuestion(shell) || shell.hasPendingUserInput
      : currentCard === cardId);
  if (sameQuestion) return "waiting";
  const status = shell.latestRun?.status ?? "completed";
  if (
    shell.hasPendingApprovals ||
    waitKind(shell) === "question" ||
    BUSY.has(status) ||
    BUSY.has(stateOf(shell))
  ) {
    return "working";
  }
  return status === "completed" || status === "failed" ? "ended" : "aside";
}

export interface WatchTurnDeps {
  readonly readShell: () => EnvironmentThreadShell | null;
  readonly subscribeShell: (onChange: (shell: EnvironmentThreadShell | null) => void) => () => void;
  readonly readReply: (runId: string) => string | null;
  readonly readQuestion: (runId: string) => string;
  readonly readQuestionDetails?: (runId: string) => PendingQuestionSummary;
  readonly subscribeItems: (onChange: () => void) => () => void;
  readonly now?: () => number;
  readonly onStop?: () => void;
}

export interface WatchHandle {
  readonly stop: () => void;
  /** True while this watcher is parked waiting for an open question card to clear. */
  readonly parkedOnQuestion: () => boolean;
}

/**
 * Tracks live turn watchers per call. Starting a new watch on the same thread stops any earlier
 * watcher only while it is parked on an open question card (so a voice answer never emits a stale
 * `question-cleared`); running watchers stay alive so concurrent requests on one thread each
 * settle when the run finishes.
 */
export function createThreadWatchers() {
  const all = new Set<() => void>();
  const byThread = new Map<string, Set<WatchHandle>>();
  const remove = (threadId: string, handle: WatchHandle) => {
    all.delete(handle.stop);
    const list = byThread.get(threadId);
    if (!list) return;
    list.delete(handle);
    if (!list.size) byThread.delete(threadId);
  };
  return {
    track(stop: () => void) {
      all.add(stop);
    },
    untrack(stop: () => void) {
      all.delete(stop);
    },
    add(threadId: string, start: (onStop: () => void) => WatchHandle): WatchHandle {
      const existing = byThread.get(threadId);
      if (existing) {
        for (const handle of existing) {
          if (handle.parkedOnQuestion()) handle.stop();
        }
      }
      let stopped = false;
      let handle: WatchHandle | null = null;
      handle = start(() => {
        stopped = true;
        if (handle) remove(threadId, handle);
      });
      if (!stopped) {
        all.add(handle.stop);
        let list = byThread.get(threadId);
        if (!list) {
          list = new Set();
          byThread.set(threadId, list);
        }
        list.add(handle);
      }
      return handle;
    },
    close() {
      for (const stop of all) stop();
      all.clear();
      byThread.clear();
    },
  };
}

/**
 * Watches one thread turn through completion. An open question card stays watched (until answered,
 * dismissed, snoozed, replaced, call end, or `TASK_WAIT_LIMIT_MS`) so clearing it unblocks the
 * next waiting task on the call.
 */
export function watchTurnWith(
  deps: WatchTurnDeps,
  baselineRunId: string | null,
  settled: (outcome: ThreadSettled) => void,
  /** A hard steer: the card it drops is not the new turn's own wait. */
  pastOpenCard = false,
): WatchHandle {
  const now = deps.now ?? Date.now;
  let done = false;
  let cardGone = !pastOpenCard;
  const droppedCard = pastOpenCard
    ? (deps.readShell()?.source.pendingRuntimeRequest?.id ?? null)
    : null;
  let openQuestion: { readonly cardId: string | null } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let waitCap: ReturnType<typeof setTimeout> | null = null;
  const stops: Array<() => void> = [];
  const clearWaitCap = () => {
    if (waitCap) {
      clearTimeout(waitCap);
      waitCap = null;
    }
  };
  const stop = () => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    clearWaitCap();
    for (const s of stops.splice(0)) s();
    deps.onStop?.();
  };
  const finish = (outcome: ThreadSettled) => {
    if (done) return;
    stop();
    settled({
      ...outcome,
      text: plain(outcome.text),
      ...(outcome.taskDetails ? { taskDetails: plain(outcome.taskDetails) } : {}),
    });
  };
  const emitQuestion = (runId: string) => {
    const details = deps.readQuestionDetails?.(runId);
    const text = plain(details?.question || deps.readQuestion(runId));
    const taskDetails = details?.taskDetails ? plain(details.taskDetails) : undefined;
    settled({ kind: "question", text, ...(taskDetails ? { taskDetails } : {}) });
  };
  const finishApproval = (runId: string, shell: CardShell) => {
    if (!deps.readQuestionDetails) return finish({ kind: "approval", text: "" });
    if (isPendingApprovalShell(shell)) {
      return finish({ kind: "approval", text: "", taskDetails: CLICK_ONLY_ANSWER_MODE });
    }
    const details = deps.readQuestionDetails(runId);
    const taskDetails = details.taskDetails ? plain(details.taskDetails) : CLICK_ONLY_ANSWER_MODE;
    return finish({ kind: "approval", text: "", taskDetails });
  };
  const waitForText = (runId: string, failed: boolean, error: string) => {
    const check = () => {
      const text = deps.readReply(runId);
      if (text?.trim()) finish({ kind: failed ? "failed" : "done", text });
    };
    stops.push(deps.subscribeItems(check));
    timer = setTimeout(
      () => finish({ kind: failed ? "failed" : "done", text: deps.readReply(runId) ?? error }),
      REPLY_WAIT_MS,
    );
    check();
  };
  const onShell = (shell: EnvironmentThreadShell | null) => {
    const runId = shell?.latestRun?.runId;
    if (done || timer || !shell || !runId || runId === baselineRunId) return;
    if (!cardGone) {
      if (isDroppedWait(shell, droppedCard)) return;
      cardGone = true;
    }
    if (openQuestion !== null) {
      const step = questionWaitStep(shell, openQuestion.cardId, now());
      if (step === "waiting") return;
      openQuestion = null;
      clearWaitCap();
      if (step === "aside") {
        finish({ kind: "question-cleared", text: "aside" });
        return;
      }
      settled({ kind: "question-cleared", text: "working" });
      if (done) return;
      if (shell.hasPendingApprovals) return finishApproval(runId, shell);
      if (waitKind(shell) === "question") {
        openQuestion = { cardId: shell.source.pendingRuntimeRequest?.id ?? null };
        waitCap = setTimeout(stop, TASK_WAIT_LIMIT_MS);
        emitQuestion(runId);
        return;
      }
      if (step === "working") return;
      const status = shell.latestRun?.status ?? "completed";
      waitForText(runId, status === "failed", shell.runtime?.lastError ?? "");
      return;
    }
    if (shell.hasPendingApprovals || shell.hasPendingUserInput || stateOf(shell) === "waiting") {
      const kind = waitKind(shell);
      if (kind === "approval") return finishApproval(runId, shell);
      if (isSnoozed(shell.snoozedUntil, now())) {
        waitCap ??= setTimeout(stop, TASK_WAIT_LIMIT_MS);
        return;
      }
      clearWaitCap();
      openQuestion = { cardId: shell.source.pendingRuntimeRequest?.id ?? null };
      waitCap = setTimeout(stop, TASK_WAIT_LIMIT_MS);
      emitQuestion(runId);
      return;
    }
    clearWaitCap();
    const status = shell.latestRun?.status ?? "completed";
    if (BUSY.has(status) || BUSY.has(stateOf(shell))) return;
    waitForText(runId, status === "failed", shell.runtime?.lastError ?? "");
  };
  // Keeps the detail stream open from the start, so the reply arrives with the run.
  stops.push(deps.subscribeItems(() => {}));
  stops.push(deps.subscribeShell(onShell));
  onShell(deps.readShell());
  return { stop, parkedOnQuestion: () => !done && openQuestion !== null };
}

/**
 * Calls `settled` once, when the thread's newest run after `baselineRunId` ends (or as a waiting
 * question opens and clears). The thread's detail stays subscribed meanwhile.
 */
function watchTurn(
  ref: ScopedThreadRef,
  baselineRunId: string | null,
  settled: (outcome: ThreadSettled) => void,
  pastOpenCard = false,
  onStop?: () => void,
): WatchHandle {
  return watchTurnWith(
    {
      readShell: () => readThreadShell(ref) ?? null,
      subscribeShell: (onChange) =>
        subscribeAtomChanges(environmentThreadShells.quietThreadShellAtom(ref), (shell) =>
          onChange(shell ?? null),
        ),
      readReply: (runId) => readReply(ref, runId),
      readQuestion: (runId) => readPendingQuestionDetails(ref, runId).question,
      readQuestionDetails: (runId) => {
        const shell = readThreadShell(ref);
        return readPendingQuestionDetails(ref, runId, {
          approval: isPendingApprovalShell(shell),
          clickOnly: isClickOnlyShell(shell),
          requestId: shell?.source.pendingRuntimeRequest?.id ?? null,
        });
      },
      subscribeItems: (onChange) =>
        appAtomRegistry.subscribe(
          environmentThreadDetails.quietVisibleTurnItemsAtom(ref),
          onChange,
          {
            immediate: true,
          },
        ),
      ...(onStop ? { onStop } : {}),
    },
    baselineRunId,
    settled,
    pastOpenCard,
  );
}

/**
 * Where the run that note `messageId` started stands: not there yet (null), still going, or how
 * it ended. A run that also took the user's own words is theirs, and the look ends with nothing.
 */
export function lookRunOutcome(
  thread: {
    readonly runs: ReadonlyArray<{
      readonly id: string;
      readonly userMessageId: string;
      readonly status: string;
    }>;
    readonly messages: Parameters<typeof takesOtherWords>[0];
  },
  messageId: string,
) {
  const run = thread.runs.find((r) => r.userMessageId === messageId);
  if (!run) return null;
  const state = takesOtherWords(thread.messages, run.id, messageId)
    ? ("steered" as const)
    : run.status === "waiting"
      ? ("waiting" as const)
      : BUSY.has(run.status)
        ? ("busy" as const)
        : run.status === "completed"
          ? ("completed" as const)
          : ("failed" as const);
  return { runId: run.id, state };
}

/**
 * Calls `settled` once, when the run that message `messageId` started has ended. A queued note
 * waits behind a busy turn, so it is found by its own message, never by "the next run".
 */
function watchMessageRun(
  ref: ScopedThreadRef,
  messageId: MessageId,
  settled: (outcome: LookSettled) => void,
): () => void {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stops: Array<() => void> = [];
  const stop = () => {
    done = true;
    if (timer) clearTimeout(timer);
    for (const s of stops.splice(0)) s();
  };
  let runId: string | null = null;
  /** The note's run sent, started or stopped work; reading threads does not count. */
  const acted = () =>
    appAtomRegistry
      .get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref))
      .some(({ item }) => item.runId === runId && changesWork(item));
  const finish = (outcome: ThreadSettled) => {
    if (done) return;
    const used = acted();
    stop();
    settled({ ...outcome, text: plain(outcome.text), acted: used });
  };
  const check = () => {
    if (done) return;
    const projection = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref))?.projection;
    const run = projection ? lookRunOutcome(projection, messageId) : null;
    if (!run) return;
    runId = run.runId;
    if (run.state === "steered") {
      forgetSecondLookRun(run.runId);
      return finish({ kind: "done", text: "" });
    }
    markSecondLookRun(run.runId);
    if (run.state === "waiting") {
      const shell = readThreadShell(ref);
      if (shell?.hasPendingApprovals || shell?.hasPendingUserInput)
        finish({ kind: waitKind(shell), text: "" });
      return;
    }
    if (run.state === "busy") return;
    const text = readReply(ref, run.runId);
    if (run.state === "failed") return finish({ kind: "failed", text: text ?? "" });
    if (text?.trim()) return finish({ kind: "done", text });
    timer ??= setTimeout(
      () => finish({ kind: "done", text: readReply(ref, run.runId) ?? "" }),
      REPLY_WAIT_MS,
    );
  };
  stops.push(
    appAtomRegistry.subscribe(environmentThreadDetails.quietVisibleTurnItemsAtom(ref), check, {
      immediate: true,
    }),
  );
  stops.push(subscribeAtomChanges(environmentThreadDetails.threadAtom(ref), check));
  // A look can end before the first update reaches `check`: a toast asks first.
  stops.push(probeSecondLookRun(check));
  return stop;
}

const TYPED_LINES = 3;
const TYPED_CHARS = 300;

/**
 * What the user typed into the call's thread since `sinceMs`: never the helper's own briefs,
 * second looks or relayed words (`ours`), never spoken turns, agents or scheduled tasks.
 */
export function typedSince(
  messages: ReadonlyArray<TypedMessageSource>,
  sinceMs: number,
  ours: ReadonlySet<string>,
): TypedLine[] {
  return messages
    .flatMap((m): TypedLine[] => {
      const info = typedMessageInfo(m, sinceMs, (id) => ours.has(id));
      if (!info) return [];
      const text = plain(info.text).replace(/\s+/g, " ").trim();
      if (!text) return [];
      const cut = text.length > TYPED_CHARS ? `${text.slice(0, TYPED_CHARS - 1)}…` : text;
      return [{ text: cut, atMs: info.atMs }];
    })
    .slice(-TYPED_LINES);
}

/** The screen as the helper's board names it: titles only, never message text. */
export const screenNow = (state: ScreenThreadState | null): ScreenNow | null =>
  state
    ? { title: state.kind === "thread" ? plain(state.title) : null, front: state.visible }
    : null;

/** Maximum distinct recent visited thread titles surfaced on Call Helper's `<board>`. */
const SCREEN_HISTORY_LIMIT = 6;

export interface VisitedThreadEntry {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly title: string;
}

/**
 * Resolves `readThreadVisits()` (newest first) to live, non-archived, non-moved thread entries,
 * deduplicated by scoped key. Matches `RecentThreadSwitcher`'s openable-thread rule.
 */
export function resolveVisitedThreads(
  visits: ReadonlyArray<string>,
  shells: ReadonlyArray<EnvironmentThreadShell>,
  limit = SCREEN_HISTORY_LIMIT,
): VisitedThreadEntry[] {
  const active = shells.filter((shell) => shell.archivedAt === null);
  const moved = movedThreadCopyKeys(active);
  const byKey = new Map<string, EnvironmentThreadShell>();
  for (const shell of active) {
    const ref = scopeThreadRef(shell.environmentId, shell.id);
    if (moved.has(threadKey(ref))) continue;
    byKey.set(scopedThreadKey(ref), shell);
  }
  const seen = new Set<string>();
  const out: VisitedThreadEntry[] = [];
  for (const key of visits) {
    if (out.length >= limit) break;
    if (seen.has(key)) continue;
    const shell = byKey.get(key);
    if (!shell) continue;
    const ref = parseScopedThreadKey(key);
    if (!ref) continue;
    seen.add(key);
    out.push({ key, ref, title: plain(shell.title) });
  }
  return out;
}

/**
 * Picks the most recent openable visited thread that is not the currently shown thread (and whose
 * resolved route does not land back on the current thread).
 */
function resolvePreviousVisitedThread(
  visits: ReadonlyArray<string>,
  shells: ReadonlyArray<EnvironmentThreadShell>,
  currentThreadKey: string | null,
  resolveOpenKey?: (ref: ScopedThreadRef) => string,
): VisitedThreadEntry | null {
  const visited = resolveVisitedThreads(visits, shells, Number.POSITIVE_INFINITY);
  for (const entry of visited) {
    if (currentThreadKey !== null) {
      if (entry.key === currentThreadKey) continue;
      if (resolveOpenKey && resolveOpenKey(entry.ref) === currentThreadKey) continue;
    }
    return entry;
  }
  return null;
}

export interface VoiceGoBackDeps {
  readonly visits: ReadonlyArray<string>;
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly currentThreadKey: string | null;
  readonly resolveOpenRef?: (ref: ScopedThreadRef) => ScopedThreadRef;
  readonly openThread: (ref: ScopedThreadRef) => void;
  readonly canHistoryBack: () => boolean;
  readonly historyBack: () => void;
}

/**
 * Navigates back using T3's recent-thread visit history first, falling back to router history back
 * when no earlier visited thread exists, or returning `{ ok: false }` when there is no history.
 */
export function performVoiceGoBack(deps: VoiceGoBackDeps): CallHelperGoBackResult {
  const prior = resolvePreviousVisitedThread(
    deps.visits,
    deps.shells,
    deps.currentThreadKey,
    deps.resolveOpenRef ? (ref) => scopedThreadKey(deps.resolveOpenRef!(ref)) : undefined,
  );
  if (prior) {
    deps.openThread(prior.ref);
    return { ok: true, title: prior.title };
  }
  if (deps.canHistoryBack()) {
    deps.historyBack();
    return { ok: true, title: null };
  }
  return { ok: false };
}

/** The real host: one per call, closed with it. */
export const appCallHelperHost =
  (open: (ref: ScopedThreadRef) => void, goBack?: () => CallHelperGoBackResult): CallHelperHost =>
  (call, settled) => {
    const environmentId = call.environmentId as EnvironmentId;
    const callRef = scopeThreadRef(environmentId, ThreadId.make(call.threadId));
    const hub = isHubCall(callRef, readVoiceEverythingRef());
    const watchers = createThreadWatchers();
    /** Messages this host sent itself: never shown back as typed by the user. */
    const ours = new Set<string>();
    watchers.track(trackVoiceSentMessages(call.callId, ours));
    const watch = (ref: ScopedThreadRef, baseline: string | null, pastOpenCard = false) => {
      watchers.add(ref.threadId, (onStop) =>
        watchTurn(ref, baseline, (outcome) => settled(ref.threadId, outcome), pastOpenCard, onStop),
      );
    };
    /** A turn the helper sends for the user, with Screen sight's picture when it may go. */
    const runTurn = async (stop: boolean | undefined, turn: ScreenSightTurn) =>
      run(threadEnvironment.startTurn, await withScreenSight(turn, call.callId, stop === true));
    const taskNav = createCallHelperTaskNav({
      getQueue: () => {
        const stored = useDesignAreaStore.getState().queue;
        if (stored.length > 0) return stored;
        const active = readLoadedWorkflowDecisionCardsSnapshot(environmentId);
        if (active.length === 0) return [];
        const blocks = blockingCounts(readThreadShells());
        return buildTriageQueue({
          workflowDecisions: { active },
          cards: [],
          notices: [],
          nowMs: Date.now(),
          blocking: (ref) => blocks.get(blockingKey(ref)) ?? 0,
        });
      },
      ensureTasksPanelOpen: () => {
        if (typeof window !== "undefined" && window.location.pathname.startsWith("/tasks")) {
          return;
        }
        useRightPanelStore.getState().open(readVoiceEverythingRef() ?? callRef, "tasks");
      },
    });
    return {
      async start({ title, text }) {
        const defaults = newThreadDefaults(environmentId, readThreadShell(callRef) ?? null);
        if (!defaults) throw new Error("The call's thread is not loaded.");
        const shell = readThreadShell(callRef);
        if (!shell) throw new Error("The call's thread is not loaded.");
        const threadId = newThreadId();
        const createdAt = new Date().toISOString();
        const ref = scopeThreadRef(environmentId, threadId);
        watch(ref, null);
        await runTurn(false, {
          environmentId,
          input: {
            threadId,
            message: { messageId: newMessageId(), role: "user", text, attachments: [] },
            modelSelection: defaults.modelSelection,
            runtimeMode: defaults.runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
            bootstrap: {
              createThread: {
                projectId: shell.projectId,
                title,
                modelSelection: defaults.modelSelection,
                runtimeMode: defaults.runtimeMode,
                interactionMode: DEFAULT_INTERACTION_MODE,
                branch: null,
                worktreePath: null,
                createdAt,
              },
            },
            createdAt,
          },
        });
        return threadId;
      },
      async send({ threadId, text, stop, steer }) {
        const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
        const shell = readThreadShell(ref);
        if (!shell && useComposerDraftStore.getState().getDraftSessionByRef(ref) !== null) {
          // The call's own new thread is still a draft: this send creates it.
          const messageId = newMessageId();
          ours.add(messageId);
          watch(ref, null);
          await sendToThreadOrDraft({
            threadRef: ref,
            titleSeed: deriveThreadTitleSeed({ text, attachments: [] }),
            turn: (draft) => {
              const createdAt = new Date().toISOString();
              if (draft) {
                return {
                  threadId: ref.threadId,
                  message: { messageId, role: "user" as const, text, attachments: [] },
                  modelSelection: draft.modelSelection,
                  runtimeMode: draft.runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  dispatchMode: "queue" as const,
                  createdAt,
                };
              }
              const created = readThreadShell(ref);
              if (!created) throw new Error("That thread is not loaded.");
              return sendTurnInput(created, text, messageId, createdAt);
            },
            send: (target) => run(threadEnvironment.startTurn, target),
          });
          return;
        }
        if (!shell) throw new Error("That thread is not loaded.");
        const plan = sendPlan(shell, stop, steer);
        if (!stop) watch(ref, plan.baselineRunId, plan.dispatchMode === "restart");
        const messageId = newMessageId();
        ours.add(messageId);
        await runTurn(stop, {
          environmentId,
          input: {
            ...sendTurnInput(shell, text, messageId, new Date().toISOString()),
            dispatchMode: plan.dispatchMode,
          },
        });
      },
      async look(text) {
        const shell = readThreadShell(callRef);
        if (!shell) throw new Error("The call's thread is not loaded.");
        const messageId = newMessageId();
        ours.add(messageId);
        let stop: () => void = () => {};
        const settledTurn = new Promise<LookSettled>((resolve) => {
          stop = watchMessageRun(callRef, messageId, (outcome) => {
            watchers.untrack(stop);
            resolve(outcome);
          });
          watchers.track(stop);
        });
        try {
          // Queued, never steered: the note waits for a running turn and leaves it alone.
          await run(threadEnvironment.startTurn, {
            environmentId,
            input: sendTurnInput(shell, text, messageId, new Date().toISOString()),
          });
        } catch (error) {
          stop();
          watchers.untrack(stop);
          throw error;
        }
        return settledTurn;
      },
      link: (threadId) => `t3-thread://v2/${environmentId}/${threadId}`,
      follow(threadId) {
        const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
        const shell = readThreadShell(ref);
        // Following sends nothing, so it never stops the turn: it waits for the next one.
        watch(ref, shell ? sendPlan(shell, false, "soft").baselineRunId : null);
      },
      open(threadId) {
        open(scopeThreadRef(environmentId, ThreadId.make(threadId)));
      },
      ...taskNav,
      threads() {
        const projectId = readThreadShell(callRef)?.projectId;
        return projectId
          ? boardThreads(readThreadShells(), environmentId, projectId, {
              crossProject: hub,
              projectTitle: (id) => readProject({ environmentId, projectId: id })?.title ?? null,
            })
          : [];
      },
      ...(hub
        ? {
            findThread: (name: string) => hubThreadNamed(readThreadShells(), environmentId, name),
          }
        : {}),
      latestReply() {
        const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(callRef));
        // A second look's reply is not news of the thread's own work.
        const looks = thread ? secondLookRuns(thread.projection) : new Set<string>();
        const reply = appAtomRegistry
          .get(environmentThreadDetails.quietVisibleTurnItemsAtom(callRef))
          .findLast(
            ({ item }) =>
              item.type === "assistant_message" &&
              item.delivery !== "async" &&
              !looks.has(item.runId ?? ""),
          );
        if (!reply) return null;
        const text = appAtomRegistry.get(
          environmentThreadDetails.assistantMessageTextAtom(callRef, reply.item.id),
        );
        return text?.trim() ? plain(text.trim()) : null;
      },
      typed(sinceMs) {
        const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(callRef));
        return thread ? typedSince(thread.projection.messages, sinceMs, ours) : [];
      },
      newsJudge: (title, focus) => appReadoutJudge(environmentId, title, focus),
      newsCue: (title, say) => cueReadout(call.callId, title, playSoftVoiceChime, say),
      screen: () => {
        const { current, activeSurface } = useScreenThreadStore.getState();
        const base = screenNow(current);
        if (!activeSurface) return base;
        return base
          ? { ...base, surface: activeSurface }
          : { title: null, front: true, surface: activeSurface };
      },
      screenHistory: () =>
        resolveVisitedThreads(
          readThreadVisits(),
          readVisibleThreadShells(),
          SCREEN_HISTORY_LIMIT,
        ).map((entry) => entry.title),
      taskDetails(threadId): LiveTaskDetails | null {
        const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
        const shell = readThreadShell(ref);
        if (
          !shell ||
          (!shell.hasPendingUserInput && !shell.hasPendingApprovals && stateOf(shell) !== "waiting")
        ) {
          return null;
        }
        const summary = readPendingQuestionDetails(ref, shell.latestRun?.runId ?? null, {
          approval: isPendingApprovalShell(shell),
          clickOnly: isClickOnlyShell(shell),
          requestId: shell.source.pendingRuntimeRequest?.id ?? null,
          passive: true,
        });
        if (!summary.taskDetails) return null;
        return {
          ...(summary.question ? { question: summary.question } : {}),
          taskDetails: summary.taskDetails,
        };
      },
      decisionCards: () => readLoadedWorkflowDecisionCards(environmentId),
      ...(goBack ? { goBack } : {}),
      close() {
        watchers.close();
      },
    };
  };
