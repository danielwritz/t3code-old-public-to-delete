import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  createEnvironmentRpcSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canSnooze,
  isIndefiniteSnooze,
  snoozeWakeLabel,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  seedUserInputDraftAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  WS_METHODS,
  type EnvironmentId,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type UiNavigateEvent,
} from "@t3tools/contracts";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import { useNavigate } from "@tanstack/react-router";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  PlayIcon,
  SkipForwardIcon,
} from "lucide-react";
import { use, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useComposerDraftStore } from "~/composerDraftStore";
import { connectionAtomRuntime } from "~/connection/runtime";
import {
  selectActiveTriageItem,
  selectTriagePosition,
  useDesignAreaStore,
} from "~/designAreaStore";
import { cn } from "~/lib/utils";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useDuetWorkspace } from "~/duetWorkspace";
import {
  answerContextRecords,
  derivePendingUserInputProgress,
  projectPendingUserInputAnswer,
} from "~/pendingUserInput";
import {
  hasActiveVoiceInputForQuestionRequest,
  questionAttachmentDraftId,
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "~/questionAttachments";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  useAssistantMessageText,
  useQuietThreadShell,
  useQuietThreadVisibleTurnItems,
  useThreadStatus,
} from "~/state/entities";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "~/state/session";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { ApprovalText } from "../chat/ApprovalText";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { isRestoredQuestion } from "~/restoredQuestions/restoredQuestionRule";
import { pendingRequestsWithRestored } from "~/restoredQuestions/restoredQuestionRequests";
import { rememberDismissedQuestion } from "~/restoredQuestions/restoredQuestions";
import { useRestoredQuestionAnswer } from "~/restoredQuestions/useRestoredQuestion";
import { matchesEverything, useEverythingThread } from "../chat/duetEverything";
import { PushHooksApprovalDetails } from "../chat/PushHooksApprovalDetails";
import { ApprovalDesignArea, QuestionDesignArea } from "../design-area/DesignArea";
import { PickALookChoices } from "../pick-a-look/PickALook";
import { questionLooks } from "../pick-a-look/pickALook.logic";
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Textarea } from "../ui/textarea";
import {
  everythingRequestCards,
  everythingRequestNotices,
  everythingRequestThreads,
  everythingSnoozed,
  needsThreadCount,
  sameRequestCards,
  sameRequestNotices,
  sameSnoozedNeeds,
  tasksBadgeCount,
  type RequestCard,
  type RequestNotice,
  type SnoozedNeed,
} from "./everythingRequests.logic";
import { opensFromBody, type DesignHandle } from "./cardDesign";
import { nowMinuteAtom } from "./nowMinute";
import { SnoozePresetMenu } from "./SnoozePresetMenu";
import {
  blockingCounts,
  blockingKey,
  buildTriageQueue,
  findTriageItem,
  requestCardKey,
  requestNoticeKey,
  sameBlockingCounts,
  triageBadge,
  triageSteps,
  type DesignAreaTarget,
  type TriageItem,
  type TriageLabel,
} from "./triageQueue.logic";
import {
  SnoozedWorkflowCardRow,
  useWorkflowCardSnooze,
  useWorkflowDecisionCards,
  WorkflowDecisionCardList,
} from "./WorkflowDecisionCards";

const EMPTY_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};

const serverNowAt = (minute: string) => (environmentId: EnvironmentId) =>
  toServerClock(environmentId, Date.parse(`${minute}Z`));

// Without an Everything thread nothing is left out.
const NO_EVERYTHING = "";
const readEverything = (key: string) => (key === NO_EVERYTHING ? null : parseThreadKey(key));

const requestThreadsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    everythingRequestThreads(
      get(environmentThreadShells.quietThreadShellsAtom),
      readEverything(key),
      serverNowAt(get(nowMinuteAtom)),
    ),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`everything-request-threads:${key}`)),
);

const needsCardsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const threads = get(requestThreadsAtom(key)).filter((thread) => thread.snoozedUntil === null);
    return everythingRequestCards(
      threads,
      threads.map((thread) => pendingRequestsWithRestored(get, thread.ref)),
    );
  }).pipe(
    Atom.withEquality(sameRequestCards),
    Atom.setIdleTTL(0),
    Atom.withLabel(`everything-needs:${key}`),
  ),
);

const noticesAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    everythingRequestNotices(
      get(environmentThreadShells.quietThreadShellsAtom),
      readEverything(key),
      serverNowAt(get(nowMinuteAtom)),
    ),
  ).pipe(
    Atom.withEquality(sameRequestNotices),
    Atom.setIdleTTL(0),
    Atom.withLabel(`everything-notices:${key}`),
  ),
);

const snoozedAtom = Atom.family((key: string) =>
  Atom.make((get) => everythingSnoozed(get(requestThreadsAtom(key)), get(noticesAtom(key)))).pipe(
    Atom.withEquality(sameSnoozedNeeds),
    Atom.setIdleTTL(0),
    Atom.withLabel(`everything-snoozed:${key}`),
  ),
);

const blockingCountsAtom = Atom.make((get) =>
  blockingCounts(get(environmentThreadShells.quietThreadShellsAtom)),
).pipe(
  Atom.withEquality(sameBlockingCounts),
  Atom.setIdleTTL(0),
  Atom.withLabel("everything-blocking-counts"),
);

const uiNavigateEvents = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "everything:ui-navigate",
  tag: WS_METHODS.uiNavigate,
  transform: (stream) => stream.pipe(Stream.rechunk(1)),
});

const seenUiNavigateIds = new Set<string>();

/**
 * Listens for server-pushed `ui.navigate` events from `t3_ui_open`.
 * Only auto-navigates when the server's active-user-turn guard approved `mode: "navigate"` AND
 * this window is visible; all background/cue events show a non-intrusive "Open" toast instead.
 */
function useUiNavigateListener(everything: ScopedThreadRef | null) {
  const navigate = useNavigate();
  const m = useMessages();
  const primary = usePrimaryEnvironmentId();
  const environmentId = everything?.environmentId ?? primary;
  const live = useEnvironmentQuery(
    environmentId ? uiNavigateEvents({ environmentId, input: {} }) : null,
  );
  const event: UiNavigateEvent | null | undefined = live.data;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches imperative router/toast actions on server-pushed `ui.navigate` events
  useEffect(() => {
    if (!event || !environmentId) return;
    if (seenUiNavigateIds.has(event.id)) return;
    seenUiNavigateIds.add(event.id);
    if (seenUiNavigateIds.size > 128) {
      const oldest = seenUiNavigateIds.values().next().value;
      if (oldest !== undefined) seenUiNavigateIds.delete(oldest);
    }

    const execute = () => {
      if (event.target.kind === "thread") {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams({
            environmentId,
            threadId: event.target.threadId,
          }),
        });
        return;
      }
      const store = useDesignAreaStore.getState();
      if (event.target.kind === "task_card") {
        const match = findTriageItem(store.queue, event.target.cardKey);
        if (match && match !== "unclear" && match.target) {
          if (
            everything &&
            (typeof window === "undefined" || !window.location.pathname.startsWith("/tasks"))
          ) {
            useRightPanelStore.getState().open(everything, "tasks");
          }
          store.openTarget(match.target, null);
          return;
        }
        void navigate({ to: "/tasks", search: { card: event.target.cardKey } });
        return;
      }
      if (typeof window !== "undefined" && window.location.pathname.startsWith("/tasks")) {
        if (event.target.cardKey) {
          const match = findTriageItem(store.queue, event.target.cardKey);
          if (match && match !== "unclear" && match.target) {
            store.openTarget(match.target, null);
            return;
          }
        }
        store.startTriage();
        return;
      }
      void navigate({
        to: "/tasks",
        search: event.target.cardKey
          ? { card: event.target.cardKey, triage: true }
          : { triage: true },
      });
    };

    const windowVisible = typeof document === "undefined" || document.visibilityState === "visible";
    if (event.mode === "navigate" && windowVisible) {
      execute();
      return;
    }

    const label =
      event.target.title ??
      (event.target.kind === "tasks_triage"
        ? m(msg("Guided Triage is ready"))
        : event.target.kind === "task_card"
          ? m(msg("A task card is ready to review"))
          : m(msg("A thread is ready to view")));
    toastManager.add({
      type: "info",
      title: label,
      ...(event.reason ? { description: event.reason } : {}),
      actionProps: {
        children: m(msg("Open")),
        onClick: execute,
      },
    });
  }, [event, environmentId, everything, m, navigate]);
}

/** What waits for the user outside Everything: the quiet line, the Tasks count and Needs you. */
export function useEverythingNeeds(everything: ScopedThreadRef | null) {
  useUiNavigateListener(everything);
  const key = everything === null ? NO_EVERYTHING : threadKey(everything);
  const cards = useAtomValue(needsCardsAtom(key));
  const notices = useAtomValue(noticesAtom(key)).filter((notice) => notice.snoozedUntil === null);
  const snoozed = useAtomValue(snoozedAtom(key));
  const blocking = useAtomValue(blockingCountsAtom);
  const minute = useAtomValue(nowMinuteAtom);
  const workflowDecisions = useWorkflowDecisionCards(everything);
  const queue = buildTriageQueue({
    workflowDecisions,
    cards,
    notices,
    nowMs: Date.parse(`${minute}Z`),
    blocking: (ref) => blocking.get(blockingKey(ref)) ?? 0,
  });
  return {
    cards,
    notices,
    snoozed,
    workflowDecisions,
    queue,
    count: cards.length + notices.length + workflowDecisions.active.length,
    /** Threads and helpers, not cards: the number Needs you and its chip show. */
    threads: needsThreadCount([...cards, ...notices], workflowDecisions.active),
  };
}

/**
 * Keeps the global Design Area store in step with the live ranked queue and auto-advances
 * Guided Triage as soon as the open card is answered, dismissed, or snoozed.
 */
export function useTriageQueueSync(queue: ReadonlyArray<TriageItem>) {
  const target = useDesignAreaStore((state) => state.target);
  const seenOpenKey = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the live ranked queue to the external Zustand store for Call Helper and voice intents
  useEffect(() => {
    useDesignAreaStore.getState().publishQueue(queue);
  }, [queue]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances Guided Triage in the external Zustand store once a live card leaves the snapshot
  useEffect(() => {
    const key = target?.key ?? null;
    if (key === null) {
      seenOpenKey.current = null;
      return;
    }
    const stillWaiting = queue.some((item) => item.key === key);
    if (stillWaiting) {
      seenOpenKey.current = key;
      return;
    }
    // Only auto-advance once the card was seen in the live queue, so a deep link loading in
    // never closes before its snapshot arrives.
    if (seenOpenKey.current === key) {
      seenOpenKey.current = null;
      useDesignAreaStore.getState().completeAndAdvance(key, queue);
    }
  }, [queue, target?.key]);
}

function TriageBadgePill({ label }: { readonly label: TriageLabel }) {
  const tone =
    label === "Urgent" || label.startsWith("Blocks ")
      ? "bg-warning/20 text-warning-foreground border-warning/40"
      : label === "1-Way Click"
        ? "bg-warning/15 text-foreground border-warning/35"
        : "bg-accent/70 text-foreground/85 border-border";
  return (
    <span
      data-triage-badge={label}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-3xs font-medium leading-none",
        tone,
      )}
    >
      {label}
    </span>
  );
}

/**
 * Crisp 1-by-1 Guided Triage header bar shared by the Tasks panel and `/tasks`.
 * Shows `Guided Triage · 1 of N · [Badge] · [Prev] [Skip] [Snooze] [Next]` with auto-advance.
 */
export function GuidedTriageBar({
  queue,
  onSelectTarget,
  className,
}: {
  readonly queue: ReadonlyArray<TriageItem>;
  readonly onSelectTarget?: (target: DesignAreaTarget | null) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const steps = triageSteps(queue);
  const target = useDesignAreaStore((state) => state.target);
  const triage = useDesignAreaStore((state) => state.triage);
  const activeItem = selectActiveTriageItem({ target, queue });
  const position = selectTriagePosition({ target, queue });
  const { snooze: snoozeWorkflow } = useWorkflowCardSnooze();
  const { snoozeThread } = useThreadActions();

  if (steps.length === 0) return null;

  const isGuided = triage.active && activeItem !== null && position !== null;
  const topBadge = triageBadge(steps[0]!);
  const activeBadge = activeItem ? triageBadge(activeItem) : topBadge;

  const start = () => {
    const first = useDesignAreaStore.getState().startTriage(queue);
    onSelectTarget?.(first);
  };
  const prev = () => {
    const next = useDesignAreaStore.getState().prevInTriage(queue);
    onSelectTarget?.(next);
  };
  const skip = () => {
    const next = useDesignAreaStore.getState().skipCurrent(queue);
    onSelectTarget?.(next);
  };
  const next = () => {
    const nextTarget = useDesignAreaStore.getState().nextInTriage(queue);
    onSelectTarget?.(nextTarget);
  };
  const snoozeCurrent = async (until: string) => {
    if (!activeItem?.target) return;
    if (activeItem.target.kind === "workflow") {
      snoozeWorkflow(activeItem.target.key, until);
      const advanced = useDesignAreaStore
        .getState()
        .completeAndAdvance(activeItem.target.key, queue);
      onSelectTarget?.(advanced);
      return;
    }
    if (activeItem.thread) {
      const result = await snoozeThread(activeItem.thread, until);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
        toastManager.add({
          type: "error",
          title: m(msg("Failed to snooze thread")),
          ...(detail ? { description: detail } : {}),
        });
        return;
      }
      const advanced = useDesignAreaStore
        .getState()
        .completeAndAdvance(activeItem.target.key, queue);
      onSelectTarget?.(advanced);
    }
  };

  if (!isGuided) {
    return (
      <div
        data-guided-triage-bar="idle"
        className={cn(
          "flex flex-wrap items-center gap-1.5 rounded-lg border border-border/80 bg-card/60 px-2.5 py-1.5 text-xs",
          className,
        )}
      >
        <Button
          size="xs"
          variant="outline"
          data-triage-start
          data-triage-action="start"
          onClick={start}
        >
          <PlayIcon aria-hidden className="size-3" />
          <T>Guided Triage</T>
        </Button>
        <span className="text-muted-foreground tabular-nums">
          {gt`${plural(
            { count: steps.length },
            {
              one: part`${{ count: steps.length }} card`,
              other: part`${{ count: steps.length }} cards`,
            },
          )}`}
        </span>
        {topBadge ? <TriageBadgePill label={topBadge} /> : null}
      </div>
    );
  }

  return (
    <div
      data-guided-triage-bar="active"
      className={cn(
        "flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs",
        className,
      )}
    >
      <span data-triage-position className="font-medium text-foreground tabular-nums">
        {gt`Guided Triage · ${{ position: position.position }} of ${{ total: position.total }}`}
      </span>
      {activeBadge ? <TriageBadgePill label={activeBadge} /> : null}
      <div className="ms-auto flex flex-wrap items-center gap-1">
        <Button
          size="xs"
          variant="ghost"
          data-triage-prev
          data-triage-action="prev"
          disabled={position.position <= 1}
          onClick={prev}
        >
          <ChevronLeftIcon aria-hidden className="size-3.5" />
          <T>Prev</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          data-triage-skip
          data-triage-action="skip"
          disabled={position.total <= 1}
          onClick={skip}
        >
          <SkipForwardIcon aria-hidden className="size-3.5" />
          <T>Skip</T>
        </Button>
        {activeItem.target ? (
          <span data-triage-snooze data-triage-action="snooze">
            <SnoozePresetMenu
              environmentId={activeItem.target.environmentId as EnvironmentId}
              onSnooze={(until) => void snoozeCurrent(until)}
            />
          </span>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          data-triage-next
          data-triage-action="next"
          disabled={position.total <= 1}
          onClick={next}
        >
          <T>Next</T>
          <ChevronRightIcon aria-hidden className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

/** Needs the user snoozed: one quiet line in Tasks, each with when it comes back. */
export function EverythingSnoozed({
  needs,
}: {
  needs: Pick<ReturnType<typeof useEverythingNeeds>, "snoozed" | "workflowDecisions">;
}) {
  const [open, setOpen] = useState(false);
  const { wake } = useWorkflowCardSnooze();
  const cards = needs.workflowDecisions.batched;
  const count = needs.snoozed.length + cards.length;
  if (count === 0) return null;
  return (
    <div className="px-2 pt-1 text-xs" data-everything-snoozed>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
      >
        <ClockIcon aria-hidden className="size-3.5" />
        <T>Snoozed</T>
        <span aria-hidden>·</span>
        <span className="tabular-nums">{count}</span>
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>
      {open ? (
        <ul className="flex flex-col gap-1 pb-1">
          {cards.map((card) => (
            <SnoozedWorkflowCardRow key={card.key} card={card} onWake={() => wake(card.key)} />
          ))}
          {needs.snoozed.map((need) => (
            <SnoozedRow key={threadKey(need.thread)} need={need} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function SnoozedRow({ need }: { need: SnoozedNeed }) {
  const gt = useGT();
  const m = useMessages();
  const now = `${useAtomValue(nowMinuteAtom)}:00.000Z`;
  const { unsnoozeThread } = useThreadActions();
  const [waking, setWaking] = useState(false);
  const back = isIndefiniteSnooze(need.snoozedUntil)
    ? gt`Until you bring it back`
    : gt`Back in ${snoozeWakeLabel(need.snoozedUntil, { now }, m)}`;
  return (
    <li className="flex items-center gap-2 rounded-md px-1 py-1">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-foreground/85">
          {need.owner ? `${need.owner.title} · ${need.title}` : need.title}
        </span>
        <span className="block text-muted-foreground">{back}</span>
      </span>
      <InlineButton
        tone="muted"
        disabled={waking}
        onClick={async () => {
          setWaking(true);
          const result = await unsnoozeThread(need.thread);
          setWaking(false);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            toastManager.add({ type: "error", title: m(msg("Failed to wake thread")) });
          }
        }}
      >
        <T>Bring back now</T>
      </InlineButton>
    </li>
  );
}

/** The cards behind `useEverythingNeeds`, each answered in the thread that asked. */
export function EverythingNeeds({ needs }: { needs: ReturnType<typeof useEverythingNeeds> }) {
  // Global store holds the one card open big in the Design Area so Call Helper, `/tasks?card=`,
  // and Guided Triage stay in sync with manual clicks.
  const openTarget = useDesignAreaStore((state) => state.target);
  const fromElement = useDesignAreaStore((state) => state.fromElement);
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null);
  const { snooze } = useWorkflowCardSnooze();
  useTriageQueueSync(needs.queue);

  const workflowByKey = new Map(needs.workflowDecisions.active.map((card) => [card.key, card]));
  const requestByKey = new Map(needs.cards.map((card) => [requestCardKey(card), card]));
  const noticeByKey = new Map(needs.notices.map((notice) => [requestNoticeKey(notice), notice]));

  const openAnchor =
    fromElement ?? listElement ?? (typeof document !== "undefined" ? document.body : null);
  const designFor = (target: DesignAreaTarget): DesignHandle => ({
    open: openTarget?.key === target.key ? openAnchor : null,
    onOpen: (from) => useDesignAreaStore.getState().openTarget(target, from),
    onClose: () => useDesignAreaStore.getState().close(),
  });

  return (
    <BackgroundThreadContext value>
      <div ref={setListElement} className="flex flex-col gap-2 text-xs" data-everything-needs>
        <GuidedTriageBar queue={needs.queue} />
        {needs.queue.map((item, rank) => {
          if (item.source === "workflow" && item.target?.kind === "workflow") {
            const card = workflowByKey.get(item.key);
            if (!card) return null;
            return (
              <div
                key={item.key}
                data-triage-item={item.key}
                data-triage-rank={rank + 1}
                data-triage-score={item.score}
              >
                <WorkflowDecisionCardList
                  cards={[card]}
                  onSnooze={(snoozedCard, until) => {
                    snooze(snoozedCard.key, until);
                    if (useDesignAreaStore.getState().target?.key === snoozedCard.key) {
                      useDesignAreaStore
                        .getState()
                        .completeAndAdvance(snoozedCard.key, needs.queue);
                    }
                  }}
                  design={() => designFor(item.target!)}
                />
              </div>
            );
          }
          if ((item.source === "approval" || item.source === "question") && item.target) {
            const card = requestByKey.get(item.key);
            if (!card) return null;
            return (
              <div
                key={item.key}
                data-triage-item={item.key}
                data-triage-rank={rank + 1}
                data-triage-score={item.score}
              >
                <RequestCardView card={card} design={designFor(item.target)} />
              </div>
            );
          }
          const notice = noticeByKey.get(item.key);
          return notice ? (
            <div
              key={item.key}
              data-triage-item={item.key}
              data-triage-rank={rank + 1}
              data-triage-score={item.score}
            >
              <NoticeCard notice={notice} />
            </div>
          ) : null;
        })}
      </div>
    </BackgroundThreadContext>
  );
}

/** The header's Tasks count: threads and helpers, the same number as Needs you and its chip. */
export function EverythingNeedsCount({ everything }: { everything: ScopedThreadRef }) {
  const count = tasksBadgeCount(useEverythingNeeds(everything));
  if (count === null) return null;
  return (
    <span className="flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-warning px-1 text-3xs font-semibold text-black tabular-nums">
      {count}
    </span>
  );
}

/** One quiet line above Everything's chat box while something waits; the cards live in Tasks. */
export function EverythingRequests({
  threadRef,
  tasksOpen,
}: {
  threadRef: ScopedThreadRef | null;
  tasksOpen: boolean;
}) {
  const duet = useDuetWorkspace();
  const [saved] = useEverythingThread();
  const background = use(BackgroundThreadContext);
  if (!duet || background || tasksOpen || threadRef === null) return null;
  if (!matchesEverything(saved, threadRef)) return null;
  return <QuietLine everything={threadRef} />;
}

function QuietLine({ everything }: { everything: ScopedThreadRef }) {
  const gt = useGT();
  const { count } = useEverythingNeeds(everything);
  if (count === 0) return null;
  return (
    <button
      type="button"
      data-everything-requests
      onClick={() => useRightPanelStore.getState().open(everything, "tasks")}
      className="mb-1 flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 text-start text-sm text-muted-foreground outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
      <span className="min-w-0 flex-1 truncate">
        {gt`${plural(
          { count },
          {
            one: part`${{ count }} thing waits for you`,
            other: part`${{ count }} things wait for you`,
          },
        )}`}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <T>Open Tasks</T>
        <ChevronRightIcon aria-hidden className="size-3.5" />
      </span>
    </button>
  );
}

/** A wait with no card: the thread itself is where the user ends it. */
function NoticeCard({ notice }: { notice: RequestNotice }) {
  const gt = useGT();
  const text =
    notice.kind === "plan"
      ? gt`A plan is ready for you to approve.`
      : notice.kind === "guests"
        ? gt`Guest messages wait for you to send or dismiss.`
        : (notice.detail ?? gt`It waits for a step only you can do.`);
  return (
    <CardFrame card={notice} label={gt`Waiting on you in ${{ title: notice.title }}`}>
      <p className="px-3 pt-1 pb-2 text-foreground/85">{text}</p>
    </CardFrame>
  );
}

function RequestCardView({ card, design }: { card: RequestCard; design: DesignHandle }) {
  return card.kind === "approval" ? (
    <ApprovalCard card={card} design={design} />
  ) : (
    <QuestionCard card={card} design={design} />
  );
}

/** Connected inline Design Area for `/tasks` when a waiting task has a question or approval card. */
export function RequestCardInlineDesignAreaView({
  card,
  onClose,
}: {
  readonly card: RequestCard;
  readonly onClose: () => void;
}) {
  return card.kind === "approval" ? (
    <ApprovalCard card={card} inlineOnClose={onClose} />
  ) : (
    <QuestionCard card={card} inlineOnClose={onClose} />
  );
}

function CardFrame({
  card,
  label,
  design,
  children,
}: {
  card: Pick<RequestCard, "thread" | "title" | "owner">;
  label: string;
  design?: DesignHandle | undefined;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const title = useRef<HTMLButtonElement>(null);
  const name = card.owner ? `${card.owner.title} · ${card.title}` : card.title;
  const openFromBody = (event: MouseEvent<HTMLDivElement>) => {
    if (design && title.current && opensFromBody(event)) design.onOpen(title.current);
  };
  return (
    <section aria-label={label} className="rounded-lg border border-border bg-background">
      <div className="flex items-center gap-2 px-3 pt-2">
        {design ? (
          <button
            ref={title}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={design.open !== null}
            className="min-w-0 flex-1 cursor-pointer truncate rounded-sm text-start font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            onClick={(event) => design.onOpen(event.currentTarget)}
          >
            {name}
          </button>
        ) : (
          <p className="min-w-0 flex-1 truncate font-medium">{name}</p>
        )}
        <SnoozeMenu thread={card.thread} />
        <InlineButton
          tone="muted"
          onClick={() =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(card.thread),
            })
          }
        >
          <T>Open thread</T>
        </InlineButton>
      </div>
      {design ? (
        <div className="cursor-pointer" onClick={openFromBody}>
          {children}
        </div>
      ) : (
        children
      )}
    </section>
  );
}

/** T3's own snooze for the thread that asked; it never answers or dismisses the question. */
function SnoozeMenu({ thread }: { thread: ScopedThreadRef }) {
  const m = useMessages();
  const shell = useQuietThreadShell(thread);
  const now = `${useAtomValue(nowMinuteAtom)}:00.000Z`;
  // Snooze is triage, as in T3's thread menu: allowed unless operate is denied.
  const denied = useEnvironmentScopeDenied(thread.environmentId, AuthOrchestrationOperateScope);
  const { snoozeThread } = useThreadActions();
  if (!shell || denied || !canSnooze(shell, { now })) return null;
  const snooze = async (snoozedUntil: string) => {
    const result = await snoozeThread(thread, snoozedUntil);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      toastManager.add({
        type: "error",
        title: m(msg("Failed to snooze thread")),
        ...(detail ? { description: detail } : {}),
      });
    }
  };
  return (
    <SnoozePresetMenu
      environmentId={thread.environmentId}
      onSnooze={(until) => void snooze(until)}
    />
  );
}

function ApprovalCard({
  card,
  design,
  inlineOnClose,
}: {
  card: Extract<RequestCard, { kind: "approval" }>;
  design?: DesignHandle;
  inlineOnClose?: () => void;
}) {
  const canRespond = useEnvironmentScope(card.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = card;
  // The same body, and so the same buttons, in the card and in the design area.
  const body = (
    <div className="p-3 pt-1">
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={card.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding) return;
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: card.thread.environmentId,
              input: { threadId: card.thread.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            setResponding(false);
            return result;
          }}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
  if (inlineOnClose) {
    return (
      <ApprovalDesignArea
        inline
        thread={card.thread}
        onClose={inlineOnClose}
        title={card.owner ? `${card.owner.title} · ${card.title}` : card.title}
      >
        {body}
      </ApprovalDesignArea>
    );
  }
  return (
    <CardFrame card={card} label={gt`Approval from ${{ title: card.title }}`} design={design}>
      {body}
      {design?.open ? (
        <ApprovalDesignArea
          thread={card.thread}
          from={design.open}
          onClose={design.onClose}
          title={card.owner ? `${card.owner.title} · ${card.title}` : card.title}
        >
          {body}
        </ApprovalDesignArea>
      ) : null}
    </CardFrame>
  );
}

function QuestionCard({
  card,
  design,
  inlineOnClose,
}: {
  card: Extract<RequestCard, { kind: "question" }>;
  design?: DesignHandle;
  inlineOnClose?: () => void;
}) {
  const { thread, input } = card;
  const { environmentId, threadId } = thread;
  const gt = useGT();
  const m = useMessages();
  const canRespond = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const answerRestored = useRestoredQuestionAnswer();
  const inFlight = useRef(false);
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The owning thread's composer reads and writes the same drafts, so a half answer stays in step.
  const draftKey = userInputDraftKey(environmentId, threadId, input.requestId);
  const stored = usePendingUserInputAnswers((state) => state[draftKey] ?? EMPTY_ANSWERS);
  const storedIndex = usePendingUserInputQuestionIndex((state) => state[draftKey] ?? 0);
  const answers = seedUserInputDraftAnswers(input.questions, stored);
  const progress = derivePendingUserInputProgress(input.questions, answers, storedIndex);
  const hasAttachments = useComposerDraftStore((state) =>
    input.questions.some((question) => {
      const draft =
        state.draftsByThreadKey[
          questionAttachmentDraftId(environmentId, threadId, input.requestId, question.id)
        ];
      return draft !== undefined && draft.images.length + draft.files.length > 0;
    }),
  );
  // Files added to an answer are sent from the thread's own composer.
  const needsThread = hasAttachments;
  const question = progress.activeQuestion;

  const readProgress = () =>
    derivePendingUserInputProgress(
      input.questions,
      seedUserInputDraftAnswers(
        input.questions,
        usePendingUserInputAnswers.getState()[draftKey] ?? EMPTY_ANSWERS,
      ),
      usePendingUserInputQuestionIndex.getState()[draftKey] ?? 0,
    );

  const send = async () => {
    if (!canRespond || inFlight.current || input.responseCapability === "not_resumable") return;
    const resolved = buildPendingUserInputAnswers(
      input.questions,
      seedUserInputDraftAnswers(
        input.questions,
        usePendingUserInputAnswers.getState()[draftKey] ?? EMPTY_ANSWERS,
      ),
    );
    if (!resolved) return;
    inFlight.current = true;
    setResponding(true);
    setError(null);
    const store = useComposerDraftStore.getState();
    const threadDraft = store.getComposerDraft(thread);
    const answersForProvider = Object.fromEntries(
      Object.entries(resolved).map(([questionId, answer]) => [
        questionId,
        projectPendingUserInputAnswer(
          answer,
          answerContextRecords(
            store.getComposerDraft(
              questionAttachmentDraftId(environmentId, threadId, input.requestId, questionId),
            ),
            threadDraft,
          ),
        ),
      ]),
    );
    const result = isRestoredQuestion(input)
      ? await answerRestored(input, answersForProvider, thread, (_, error) => setError(error))
      : await respond({
          environmentId,
          input: { threadId, requestId: input.requestId, answers: answersForProvider },
        });
    if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Failed to submit user input.")),
      );
    }
    inFlight.current = false;
    setResponding(false);
  };

  // Same steps as the thread's own composer: the last question sends, others move on.
  const advance = () => {
    if (input.responseCapability === "not_resumable") return;
    const current = readProgress();
    if (current.isLastQuestion) {
      if (
        hasActiveVoiceInputForQuestionRequest(
          environmentId,
          threadId,
          input.requestId,
          input.questions,
        )
      ) {
        return;
      }
      void send();
      return;
    }
    if (!current.canAdvance) return;
    usePendingUserInputQuestionIndex.setState((existing) => ({
      ...existing,
      [draftKey]: current.questionIndex + 1,
    }));
  };

  const back = () =>
    usePendingUserInputQuestionIndex.setState((existing) => ({
      ...existing,
      [draftKey]: Math.max(readProgress().questionIndex - 1, 0),
    }));

  const toggleOption = (questionId: string, optionValue: string) => {
    const question = input.questions.find((entry) => entry.id === questionId);
    if (!question || inFlight.current) return false;
    usePendingUserInputAnswers.setState((existing) => ({
      ...existing,
      [draftKey]: {
        ...existing[draftKey],
        [questionId]: togglePendingUserInputOptionSelection(
          question,
          existing[draftKey]?.[questionId],
          optionValue,
        ),
      },
    }));
    return true;
  };

  // The same stored draft as the thread's own answer box, so either place can finish it.
  const typeAnswer = (text: string) => {
    if (!question || inFlight.current) return;
    usePendingUserInputAnswers.setState((existing) => ({
      ...existing,
      [draftKey]: {
        ...existing[draftKey],
        [question.id]: setPendingUserInputCustomAnswer(
          question,
          existing[draftKey]?.[question.id],
          text,
        ),
      },
    }));
  };

  const onDismiss = async (requestId: RuntimeRequestId) => {
    if (inFlight.current) return;
    rememberDismissedQuestion(requestId);
    if (isRestoredQuestion(input)) return;
    inFlight.current = true;
    setResponding(true);
    setError(null);
    const result = await dismiss({ environmentId, input: { threadId, requestId } });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Failed to dismiss the question.")),
      );
    }
    inFlight.current = false;
    setResponding(false);
  };

  const looks = needsThread ? null : questionLooks(question);
  const showSubmit = !needsThread && (question?.multiSelect === true || progress.usingCustomAnswer);
  const showStepButtons = showSubmit || (!needsThread && progress.questionIndex > 0);

  // One question request: its own viewer, so nothing from another card's view carries over.
  const questionDecisionKey = `${thread.environmentId}\u0000${thread.threadId}\u0000${input.requestId}`;
  const designAreaProps = {
    asker: card.owner ? `${card.owner.title} · ${card.title}` : card.title,
    thread,
    requestId: input.requestId,
    questions: input.questions,
    index: progress.questionIndex,
    selected: progress.usingCustomAnswer ? [] : progress.selectedOptionValues,
    typed: progress.customAnswer,
    canAdvance: progress.canAdvance,
    isLast: progress.isLastQuestion,
    disabled:
      needsThread || !canRespond || responding || input.responseCapability === "not_resumable",
    error: needsThread ? gt`Open the thread to send your answer with its files.` : error,
    onPick: (value: string) => {
      if (question && toggleOption(question.id, value) && !question.multiSelect) advance();
    },
    onNext: advance,
    onBack: back,
    onType: typeAnswer,
    onSendNotes: (text: string) => {
      typeAnswer(text);
      advance();
    },
    onDismiss: input.dismissible ? () => void onDismiss(input.requestId) : undefined,
  };

  if (inlineOnClose) {
    return question ? (
      <QuestionDesignArea
        key={questionDecisionKey}
        inline
        onClose={inlineOnClose}
        {...designAreaProps}
      />
    ) : null;
  }

  return (
    <CardFrame card={card} label={gt`Question from ${{ title: card.title }}`} design={design}>
      {needsThread ? (
        <p className="px-3 pt-1 pb-2 text-muted-foreground">
          {question?.question ? (
            <span className="mb-1 block text-foreground/85">{question.question}</span>
          ) : null}
          <T>Open thread to send your answer with its files</T>
        </p>
      ) : looks && question ? (
        <PickALookChoices
          looks={looks}
          requestId={input.requestId}
          questionId={question.id}
          question={question.question}
          thread={thread}
          disabled={!canRespond || responding || input.responseCapability === "not_resumable"}
          onChoose={(value) => {
            if (toggleOption(question.id, value)) advance();
          }}
          onSendNotes={(text) => {
            typeAnswer(text);
            advance();
          }}
        />
      ) : (
        <ComposerPendingUserInputPanel
          pendingUserInputs={[input]}
          cwd={undefined}
          threadRef={thread}
          disabled={!canRespond}
          respondingRequestIds={responding ? [input.requestId] : []}
          answers={answers}
          questionIndex={progress.questionIndex}
          onToggleOption={toggleOption}
          onAdvance={advance}
          onDismiss={(requestId) => void onDismiss(requestId)}
        />
      )}
      <MessageBefore thread={thread} requestId={input.requestId} />
      {!needsThread && question && question.allowCustomAnswer !== false ? (
        <div className="px-3 pb-2">
          <Textarea
            size="sm"
            rows={1}
            value={progress.customAnswer}
            placeholder={
              question.options.length > 0 ? gt`Or type your answer` : gt`Type your answer`
            }
            aria-label={gt`Your answer`}
            disabled={!canRespond || responding}
            onChange={(event) => typeAnswer(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              advance();
            }}
          />
        </div>
      ) : null}
      {showStepButtons ? (
        <div className="flex flex-wrap gap-2 px-3 pb-2">
          {progress.questionIndex > 0 ? (
            <Button size="xs" variant="outline" disabled={responding} onClick={back}>
              <T>Previous question</T>
            </Button>
          ) : null}
          {showSubmit ? (
            <Button
              size="xs"
              disabled={responding || !canRespond || !progress.canAdvance}
              onClick={advance}
            >
              {progress.isLastQuestion ? (
                progress.questionIndex > 0 ? (
                  <T>Submit answers</T>
                ) : (
                  <T>Submit answer</T>
                )
              ) : (
                <T>Next question</T>
              )}
            </Button>
          ) : null}
        </div>
      ) : null}
      {error !== null ? (
        <p role="alert" className="px-3 pb-2 text-destructive">
          {error}
        </p>
      ) : null}
      {design?.open && question ? (
        <QuestionDesignArea
          key={questionDecisionKey}
          from={design.open}
          onClose={design.onClose}
          {...designAreaProps}
        />
      ) : null}
    </CardFrame>
  );
}

/** The asking thread's last reply before its question, read only once the user opens it. */
function MessageBefore({
  thread,
  requestId,
}: {
  thread: ScopedThreadRef;
  requestId: RuntimeRequestId;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-3 pb-2">
      <InlineButton tone="muted" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <T>Hide the message</T> : <T>See the message</T>}
      </InlineButton>
      {open ? <LastReply thread={thread} requestId={requestId} /> : null}
    </div>
  );
}

function LastReply({
  thread,
  requestId,
}: {
  thread: ScopedThreadRef;
  requestId: RuntimeRequestId;
}) {
  const status = useThreadStatus(thread);
  const items = useQuietThreadVisibleTurnItems(thread);
  const asked = items.findIndex(
    ({ item }) => item.type === "user_input_request" && item.requestId === requestId,
  );
  // Text shown with send_to_user is a tool item, and often the message that matters.
  const reply = (asked === -1 ? items : items.slice(0, asked)).findLast(
    ({ item }) =>
      item.type === "assistant_message" ||
      (item.type === "dynamic_tool" &&
        item.status === "completed" &&
        sentMessageFromToolItem(item) !== undefined),
  )?.item;
  const replyText = useAssistantMessageText(
    thread,
    reply?.type === "assistant_message" ? reply.id : undefined,
  );
  const text =
    reply?.type === "dynamic_tool" ? (sentMessageFromToolItem(reply) ?? null) : replyText;
  if (!reply || !text?.trim()) {
    return (
      <p className="mt-1 text-muted-foreground">
        {status === "empty" || status === "synchronizing" ? (
          <T>Loading the message…</T>
        ) : (
          <T>No message before this question.</T>
        )}
      </p>
    );
  }
  return (
    <div className="mt-1 max-h-72 overflow-auto rounded-md border border-border px-2.5 py-2">
      <ChatMarkdown
        text={text}
        cwd={undefined}
        threadRef={thread}
        lineBreaks={shouldPreserveAssistantLineBreaks(text)}
        mediaSizes={reply.type === "assistant_message" ? reply.mediaSizes : undefined}
        className="text-foreground/85"
      />
    </div>
  );
}
