import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isIndefiniteSnooze, snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { RuntimeRequestId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, msg, part, plural, useGT, useMessages } from "gt-react";
import * as Schema from "effect/Schema";
import { ShieldAlertIcon } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps, type MouseEvent } from "react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn, newMessageId } from "~/lib/utils";
import { readThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useVoiceModeStore } from "~/voice-mode/voiceModeStore";
import ChatMarkdown from "../ChatMarkdown";
import { CardLinks } from "../design-area/CardLinks";
import { CardNote, joinCardNote, useCardNoteInbox } from "../design-area/CardNote";
import type { DesignCardNoteDraft } from "../design-area/DesignArea";
import { WorkflowCardDesignArea } from "../design-area/WorkflowCardDesignArea";
import { PickALookChoices } from "../pick-a-look/PickALook";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { INTERACTIVE, opensFromBody, type DesignHandle } from "./cardDesign";
import { nowMinuteAtom } from "./nowMinute";
import { SnoozePresetMenu } from "./SnoozePresetMenu";
import {
  ASK_BACK_CANCEL_REASON,
  cardDesignQuestion,
  cardHeading,
  clearsOnAskBack,
  formatAskBackMessage,
  pruneWorkflowCardOverrides,
  reviseChoiceForNotes,
  WORKFLOW_CARD_AWAKE,
  workflowDecisionCards,
  type WorkflowCardOverrides,
  type WorkflowDecisionCard,
  type WorkflowDecisionChoice,
  type WorkflowDecisionGroups,
} from "./workflowDecisionCards.logic";

const EMPTY_GROUPS: WorkflowDecisionGroups = { active: [], batched: [], all: [] };
const EMPTY_OVERRIDES: WorkflowCardOverrides = {};
const OVERRIDES_KEY = "t3code:workflow-card-snooze:v1";
const OverridesSchema = Schema.Record(Schema.String, Schema.String);
// The confirm row and the note box keep their own jobs, plain text in them included.
const CARD_CONTROLS = `${INTERACTIVE}, [data-card-controls]`;

const failureText = (result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}) => {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as { problem?: unknown; message?: unknown };
    if (typeof problem === "string" && problem !== "") return problem;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(failure);
};

export interface WorkflowAnswerPayload {
  readonly runId: string;
  readonly name: string;
  readonly choice: string;
  readonly reason?: string;
}

export type WorkflowAnswerHandler = (input: WorkflowAnswerPayload) => Promise<string | null>;

export interface WorkflowCancelPayload {
  readonly runId: string;
  readonly reason: string;
}

/** Cancels a standalone decision-card run after Ask back; resolves an error or null. */
export type WorkflowCancelCardHandler = (input: WorkflowCancelPayload) => Promise<string | null>;

/** Sends `text` to the card's owning thread as a plain user message; resolves an error or null. */
export type WorkflowAskBackHandler = (
  owner: ScopedThreadRef,
  text: string,
) => Promise<string | null>;

/** Ask back never answers the card: it starts a normal turn in the owning thread. */
function useAskOwnerThread(): WorkflowAskBackHandler {
  const m = useMessages();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  return async (owner, text) => {
    const shell = readThreadShell(owner);
    if (shell === null)
      return m(msg("The asking thread is not loaded here. Open it to ask there."));
    const result = await startTurn({
      environmentId: owner.environmentId,
      input: {
        threadId: owner.threadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        // "auto" can restart a busy owner's turn on some providers; a question must only wait.
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
    return (
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
      m(msg("Could not send the question."))
    );
  };
}

/**
 * The user's own Snooze and Bring back now for decision cards, kept on this device by card key.
 * Neither answers nor cancels the workflow run: the card only moves between Needs you and Snoozed.
 */
export function useWorkflowCardSnooze() {
  const [overrides, setOverrides] = useLocalStorage(
    OVERRIDES_KEY,
    EMPTY_OVERRIDES,
    OverridesSchema,
  );
  return {
    overrides,
    setOverrides,
    wake: (key: string) => setOverrides((current) => ({ ...current, [key]: WORKFLOW_CARD_AWAKE })),
    snooze: (key: string, snoozedUntil: string) =>
      setOverrides((current) => ({ ...current, [key]: snoozedUntil })),
  };
}

/** Live durable workflow decision cards for the active workflow-enabled environment. */
export function useWorkflowDecisionCards(
  everything: ScopedThreadRef | null,
): WorkflowDecisionGroups {
  const workflowEnvIds = useWorkflowEnvironmentIds();
  const targetEnvId =
    everything !== null && workflowEnvIds.includes(everything.environmentId)
      ? everything.environmentId
      : (workflowEnvIds[0] ?? null);
  const live = useEnvironmentQuery(
    targetEnvId ? serverEnvironment.workflowsLive({ environmentId: targetEnvId, input: {} }) : null,
  );
  const minute = useAtomValue(nowMinuteAtom);
  const voiceCallActive = useVoiceModeStore((state) => state.sessionOrder.length > 0);
  const { overrides, setOverrides } = useWorkflowCardSnooze();
  const groups = targetEnvId
    ? workflowDecisionCards(targetEnvId, live.data, {
        nowMs: toServerClock(targetEnvId, Date.parse(`${minute}Z`)),
        voiceCallActive,
        overrides,
      })
    : EMPTY_GROUPS;
  const kept =
    // Only a settled snapshot proves a card left; a reconnect gap must not drop stored choices.
    targetEnvId !== null && live.data && live.isSuccess && !live.isPending
      ? pruneWorkflowCardOverrides(overrides, targetEnvId, new Set(groups.all.map((c) => c.key)))
      : overrides;
  const stale = kept !== overrides;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes back to localStorage once a card leaves workflowsLive
  useEffect(() => {
    if (stale) setOverrides(kept);
  }, [stale, kept, setOverrides]);
  return groups;
}

/** Active durable decision cards shown in Needs you. */
export function WorkflowDecisionCardList({
  cards,
  canAnswer,
  canCancel,
  onAnswer,
  onAskBack,
  onCancelCard,
  onSnooze,
  design,
}: {
  readonly cards: ReadonlyArray<WorkflowDecisionCard>;
  readonly canAnswer?: boolean;
  readonly canCancel?: boolean;
  readonly onAnswer?: WorkflowAnswerHandler;
  readonly onAskBack?: WorkflowAskBackHandler;
  readonly onCancelCard?: WorkflowCancelCardHandler;
  /** Moves the card into Snoozed until `snoozedUntil`; the run keeps waiting. */
  readonly onSnooze?: (card: WorkflowDecisionCard, snoozedUntil: string) => void;
  /** Shares one open Design Area with the other Needs you cards. */
  readonly design?: (key: string) => DesignHandle;
}) {
  if (cards.length === 0) return null;
  return (
    <>
      {cards.map((card) => {
        const handle = {
          ...(design ? { design: design(card.key) } : {}),
          ...(onSnooze ? { onSnooze: (until: string) => onSnooze(card, until) } : {}),
        };
        return onAnswer ? (
          <WorkflowDecisionCardSurface
            key={card.key}
            card={card}
            canAnswer={canAnswer ?? true}
            {...(canCancel === undefined ? {} : { canCancel })}
            onAnswer={onAnswer}
            {...(onAskBack ? { onAskBack } : {})}
            {...(onCancelCard ? { onCancelCard } : {})}
            {...handle}
          />
        ) : (
          <WorkflowDecisionCardView key={card.key} card={card} {...handle} />
        );
      })}
    </>
  );
}

/** A decision card waiting in Snoozed: when it comes back, Bring back now, and the card on open. */
export function SnoozedWorkflowCardRow({
  card,
  onWake,
}: {
  readonly card: WorkflowDecisionCard;
  readonly onWake: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = `${useAtomValue(nowMinuteAtom)}:00.000Z`;
  const [open, setOpen] = useState(false);
  const heading = cardHeading(card);
  const until = card.hold?.until ?? null;
  const back =
    until === null
      ? gt`After this call`
      : isIndefiniteSnooze(until)
        ? gt`Until you bring it back`
        : gt`Back in ${snoozeWakeLabel(until, { now }, m)}`;
  return (
    <li className="flex flex-col rounded-md px-1 py-1" data-snoozed-workflow-card={card.runId}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="min-w-0 flex-1 cursor-pointer rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
        >
          <span className="block truncate text-foreground/85 hover:underline">
            {heading.owner ? `${heading.owner} · ${heading.title}` : heading.title}
          </span>
          <span className="block text-muted-foreground">{back}</span>
        </button>
        <InlineButton tone="muted" onClick={onWake}>
          <T>Bring back now</T>
        </InlineButton>
      </div>
      {open ? (
        <div className="pt-1">
          <WorkflowDecisionCardView card={card} />
        </div>
      ) : null}
    </li>
  );
}

/** Connected card that submits answers via T3's server-stamped `answerWorkflowQuestion` RPC. */
export function WorkflowDecisionCardView({
  card,
  design,
  onSnooze,
}: {
  readonly card: WorkflowDecisionCard;
  readonly design?: DesignHandle;
  readonly onSnooze?: (snoozedUntil: string) => void;
}) {
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(card.environmentId),
  );
  const canCancel = useAtomValue(
    serverEnvironment.cancelWorkflowRun.permissionAtom(card.environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow decision answer",
    reportFailure: false,
  });
  const cancel = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "workflow decision cancel",
    reportFailure: false,
  });
  const askOwnerThread = useAskOwnerThread();
  return (
    <WorkflowDecisionCardSurface
      card={card}
      canAnswer={canAnswer}
      canCancel={canCancel}
      onAskBack={askOwnerThread}
      onCancelCard={async (input) => {
        const result = await cancel({ environmentId: card.environmentId, input });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          return failureText(result);
        }
        return null;
      }}
      {...(design ? { design } : {})}
      {...(onSnooze ? { onSnooze } : {})}
      onAnswer={async (input) => {
        const result = await answer({ environmentId: card.environmentId, input });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          return failureText(result);
        }
        return null;
      }}
    />
  );
}

/** One durable workflow decision card: supports 2x PNG picture picks and anti-reflex one-way doors. */
export function WorkflowDecisionCardSurface({
  card,
  canAnswer,
  canCancel = true,
  onAnswer,
  onAskBack,
  onCancelCard,
  onSnooze,
  design: shared,
}: {
  readonly card: WorkflowDecisionCard;
  readonly canAnswer: boolean;
  readonly canCancel?: boolean;
  readonly onAnswer: WorkflowAnswerHandler;
  readonly onAskBack?: WorkflowAskBackHandler;
  readonly onCancelCard?: WorkflowCancelCardHandler;
  readonly onSnooze?: (snoozedUntil: string) => void;
  readonly design?: DesignHandle;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const inFlight = useRef(false);
  const [pendingChoice, setPendingChoice] = useState<string | null>(null);
  const [armedChoice, setArmedChoice] = useState<WorkflowDecisionChoice | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  // Outside Needs you, such as in Snoozed, the card keeps its own open state.
  const [ownOpen, setOwnOpen] = useState<HTMLElement | null>(null);
  const [showFullWhileOpen, setShowFullWhileOpen] = useState(false);
  const titleButton = useRef<HTMLButtonElement>(null);

  const askTarget = onAskBack ? card.ownerThread : null;
  const busy = pendingChoice !== null || asking;
  const choicesLocked = !canAnswer || busy;
  const noteDisabled = pendingChoice !== null || (askTarget === null && !canAnswer);
  const heading = cardHeading(card);
  // The viewer needs the owning thread: its pictures, pages and Open thread all come from it.
  const design: DesignHandle | null =
    card.ownerThread === null
      ? null
      : (shared ?? { open: ownOpen, onOpen: setOwnOpen, onClose: () => setOwnOpen(null) });
  const isDesignOpen = design !== null && design.open !== null;
  // Collapse ALL open cards (regular and one-way) to a 2-line active tile while Design Area is open.
  const sidebarCollapsed = isDesignOpen && !showFullWhileOpen;

  useCardNoteInbox(
    card.key,
    (text) => {
      setReason((current) => joinCardNote(current, text));
      setSentTo(null);
    },
    { open: isDesignOpen },
  );

  const openDesign = (from: HTMLElement) => {
    if (!design) return;
    setShowFullWhileOpen(false);
    design.onOpen(from);
  };
  const closeDesign = () => {
    setShowFullWhileOpen(false);
    design?.onClose();
  };

  const openFromBody = (event: MouseEvent<HTMLDivElement>) => {
    if (design && titleButton.current && opensFromBody(event, CARD_CONTROLS)) {
      openDesign(titleButton.current);
    }
  };

  const submit = async (choice: WorkflowDecisionChoice, reasonOverride?: string) => {
    if (choicesLocked || inFlight.current) return;
    const note = (reasonOverride ?? reason).trim();
    if (choice.requireReason && note === "") {
      setError(gt`Add a short reason before choosing ${{ choice: choice.value }}.`);
      return;
    }
    inFlight.current = true;
    setPendingChoice(choice.value);
    setArmedChoice(null);
    setError(null);
    try {
      const failure = await onAnswer({
        runId: card.runId,
        name: card.waitName,
        choice: choice.value,
        ...(note === "" ? {} : { reason: note }),
      });
      if (failure !== null) {
        setError(failure);
      }
    } finally {
      inFlight.current = false;
      setPendingChoice(null);
    }
  };

  const askBack = async () => {
    const note = reason.trim();
    if (askTarget === null || !onAskBack || note === "" || busy || inFlight.current) return;
    const shouldCancel = clearsOnAskBack(card) && onCancelCard !== undefined;
    const canClearCard = shouldCancel && canCancel;
    const ownerLabel = card.ownerTitle ?? gt`the asking thread`;
    inFlight.current = true;
    setAsking(true);
    setError(null);
    setSentTo(null);
    try {
      const askFailure = await onAskBack(
        askTarget,
        formatAskBackMessage(card.title, note, canClearCard),
      );
      if (askFailure !== null) {
        setError(askFailure);
        return;
      }
      setReason("");
      if (!shouldCancel) {
        setSentTo(ownerLabel);
        return;
      }
      if (!canClearCard) {
        setError(
          gt`Sent to ${{ target: ownerLabel }}, but could not clear the card because cancel permission is unavailable.`,
        );
        return;
      }
      const cancelFailure = await onCancelCard({
        runId: card.runId,
        reason: ASK_BACK_CANCEL_REASON,
      });
      if (cancelFailure !== null) {
        setError(
          gt`Sent to ${{ target: ownerLabel }}, but could not clear the card: ${{ error: cancelFailure }}`,
        );
        return;
      }
      setArmedChoice(null);
      setSentTo(ownerLabel);
    } finally {
      inFlight.current = false;
      setAsking(false);
    }
  };

  const handleChoiceClick = (choice: WorkflowDecisionChoice) => {
    if (choicesLocked || inFlight.current) return;
    setError(null);
    // Anti-reflex wall: one-way / click-only cards always require a second explicit Confirm click.
    if (card.clickOnly) {
      setArmedChoice(choice);
      return;
    }
    void submit(choice);
  };

  const canRenderPickALook =
    card.looks !== null &&
    (card.ownerThread !== null || card.looks.every((look) => look.source._tag === "Direct"));
  const lookThread: ScopedThreadRef = card.ownerThread ?? {
    environmentId: card.environmentId,
    threadId: ThreadId.make(`workflow:${card.runId}`),
  };

  return (
    <section
      aria-label={gt`Decision card: ${{ title: card.title }}`}
      data-workflow-decision-card={card.runId}
      data-click-only={card.clickOnly ? "true" : "false"}
      data-design-collapsed={sidebarCollapsed ? "true" : "false"}
      className={cn(
        "rounded-lg border",
        isDesignOpen
          ? card.clickOnly
            ? "border-warning/70 bg-background ring-1 ring-primary/40"
            : "border-primary/60 bg-primary/5"
          : card.clickOnly
            ? "border-warning/60 bg-background"
            : "border-border bg-background",
      )}
    >
      <div className={cn("flex items-start gap-2 px-3 pt-2", sidebarCollapsed && "pb-1")}>
        <div className="min-w-0 flex-1">
          {heading.owner !== null ? (
            <p className="truncate text-2xs text-muted-foreground">{heading.owner}</p>
          ) : null}
          {design ? (
            <button
              ref={titleButton}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={isDesignOpen}
              className="cursor-pointer rounded-sm text-start font-medium break-words outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              onClick={(event) => openDesign(event.currentTarget)}
            >
              {heading.title}
            </button>
          ) : (
            <p className="font-medium break-words">{heading.title}</p>
          )}
        </div>
        {onSnooze && !sidebarCollapsed ? (
          <SnoozePresetMenu
            environmentId={card.environmentId}
            onSnooze={(until) => {
              if (isDesignOpen) closeDesign();
              onSnooze(until);
            }}
          />
        ) : null}
        {card.ownerThread && !sidebarCollapsed ? (
          <InlineButton
            tone="muted"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(card.ownerThread!),
              })
            }
          >
            <T>Open thread</T>
          </InlineButton>
        ) : null}
      </div>

      {isDesignOpen ? (
        <div
          data-design-active-bar
          className={cn(
            "flex flex-wrap items-center gap-x-2 gap-y-1 px-3 text-2xs",
            sidebarCollapsed ? "pb-2" : "pt-1",
          )}
        >
          <span className="font-medium text-primary">
            <T>Reviewing in Design Area</T>
          </span>
          <span className="flex-1" />
          <InlineButton tone="muted" onClick={() => setShowFullWhileOpen((current) => !current)}>
            {sidebarCollapsed ? <T>Show card</T> : <T>Hide card</T>}
          </InlineButton>
          <InlineButton
            tone="muted"
            onClick={() => {
              closeDesign();
              titleButton.current?.focus();
            }}
          >
            <T>Close</T>
          </InlineButton>
        </div>
      ) : null}

      {!sidebarCollapsed ? (
        <div className={design ? "cursor-pointer" : undefined} onClick={openFromBody}>
          {card.clickOnly ? (
            <div className="mt-1.5 flex items-center gap-1.5 px-3 text-2xs font-medium text-warning-foreground">
              <ShieldAlertIcon aria-hidden className="size-3.5 shrink-0" />
              <T>One-way action · click to confirm in T3</T>
            </div>
          ) : null}

          {card.rejectedAttempts > 0 ? (
            <p className="mt-1 px-3 text-2xs text-destructive">
              {gt`${plural(
                { count: card.rejectedAttempts },
                {
                  one: part`Blocked ${{ count: card.rejectedAttempts }} unauthorized agent answer attempt.`,
                  other: part`Blocked ${{ count: card.rejectedAttempts }} unauthorized agent answer attempts.`,
                },
              )}`}
            </p>
          ) : null}

          {card.body ? (
            <div className="px-3 pt-1.5 text-foreground/85">
              <CardNote
                body={card.body}
                oneWay={card.clickOnly}
                briefClassName="text-xs"
                renderFull={(text) => (
                  <ChatMarkdown
                    text={text}
                    cwd={undefined}
                    threadRef={card.ownerThread ?? undefined}
                    className="text-xs"
                  />
                )}
                renderLinks={(markdown) => (
                  <ChatMarkdown
                    text={markdown}
                    cwd={undefined}
                    threadRef={card.ownerThread ?? undefined}
                    className="text-xs"
                  />
                )}
              />
            </div>
          ) : null}

          <CardLinks
            links={card.links}
            environmentId={card.environmentId}
            thread={card.ownerThread}
            className="mt-1.5 px-3"
            linkClassName="text-2xs"
          />

          {canRenderPickALook && card.looks ? (
            <PickALookChoices
              looks={card.looks}
              requestId={RuntimeRequestId.make(`workflow:${card.runId}:${card.waitName}`)}
              questionId={card.waitName}
              question={card.title}
              thread={lookThread}
              disabled={choicesLocked}
              onChoose={(value) => {
                const match = card.choices.find((choice) => choice.value === value);
                if (match) handleChoiceClick(match);
              }}
              onSendNotes={(notesText) => {
                // One-way cards never auto-submit from picture notes; fill the note box only.
                const revise = card.clickOnly ? null : reviseChoiceForNotes(card.choices);
                if (revise) {
                  void submit(revise, notesText);
                } else {
                  setReason(notesText);
                }
              }}
            />
          ) : (
            <div data-card-choices="" className="flex flex-col gap-1.5 px-3 pt-2 pb-2">
              {card.choices.map((choice) => {
                const isArmed = armedChoice?.value === choice.value;
                const isPending = pendingChoice === choice.value;
                // Never pre-highlight a recommended choice on one-way / click-only cards.
                const showRecommended = !card.clickOnly && choice.recommended;
                return (
                  <Button
                    key={choice.value}
                    size="xs-multiline"
                    variant={isArmed ? "warning-outline" : showRecommended ? "default" : "outline"}
                    aria-pressed={isArmed}
                    disabled={choicesLocked}
                    className="w-full flex-col items-start justify-start text-start"
                    onClick={() => handleChoiceClick(choice)}
                  >
                    <span className="flex w-full flex-col gap-0.5">
                      <span className="flex w-full flex-wrap items-center gap-1.5">
                        {isPending ? <Spinner className="size-3" /> : null}
                        <span className="font-medium">{choice.value}</span>
                        {showRecommended ? (
                          <Badge variant="outline" size="sm">
                            <T>Recommended</T>
                          </Badge>
                        ) : null}
                      </span>
                      {choice.description !== null ? (
                        <span
                          className={cn(
                            "line-clamp-2 text-2xs font-normal",
                            showRecommended && !isArmed
                              ? "text-primary-foreground/85"
                              : "text-muted-foreground",
                          )}
                        >
                          {choice.description}
                        </span>
                      ) : null}
                    </span>
                  </Button>
                );
              })}
            </div>
          )}

          {armedChoice !== null ? (
            <div
              role="group"
              data-card-controls
              aria-label={gt`Confirm one-way choice`}
              className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-md border border-warning/60 bg-warning/10 px-2.5 py-2"
            >
              <span className="min-w-0 flex-1 text-xs font-medium text-foreground">
                <T>
                  Confirm <Var>{armedChoice.value}</Var>?
                </T>
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={choicesLocked}
                onClick={() => setArmedChoice(null)}
              >
                <T>Cancel</T>
              </Button>
              <Button size="xs" disabled={choicesLocked} onClick={() => void submit(armedChoice)}>
                <T>Confirm</T>
              </Button>
            </div>
          ) : null}

          <div className="px-3 pb-2" data-card-controls>
            <Textarea
              size="sm"
              rows={1}
              data-card-note-input="true"
              value={reason}
              placeholder={
                askTarget === null
                  ? gt`Optional note · goes with your choice`
                  : gt`Optional note, or a question for the thread`
              }
              aria-label={gt`Note for ${{ title: card.title }}`}
              disabled={noteDisabled}
              readOnly={asking}
              onChange={(event) => {
                setReason(event.currentTarget.value);
                setSentTo(null);
              }}
              onKeyDown={(event) => {
                if (askTarget === null || event.key !== "Enter") return;
                if (event.shiftKey || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void askBack();
              }}
            />
            {askTarget !== null ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || reason.trim() === ""}
                  onClick={() => void askBack()}
                >
                  {asking ? <Spinner className="size-3" /> : null}
                  <T>Ask back</T>
                </Button>
                {sentTo !== null ? (
                  <span role="status" className="text-2xs text-muted-foreground">
                    <T>
                      Sent to <Var>{sentTo}</Var>
                    </T>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>

          {error !== null ? (
            <p role="alert" className="px-3 pb-2 text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}

      {design?.open && card.ownerThread ? (
        <OwnedCardDesignArea
          key={workflowDecisionKey(card)}
          card={card}
          thread={card.ownerThread}
          from={design.open}
          onClose={closeDesign}
          askedAt={card.askedAt}
          body={card.body}
          links={card.links}
          oneWay={card.clickOnly}
          onConfirmOneWay={
            card.clickOnly
              ? (value, confirmReason) => {
                  const match = card.choices.find((choice) => choice.value === value);
                  if (match) void submit(match, confirmReason || reason);
                }
              : undefined
          }
          reasonRequired={card.choices.filter((c) => c.requireReason).map((c) => c.value)}
          note={{
            value: reason,
            onChange: (text) => {
              setReason(text);
              setSentTo(null);
            },
            onAskBack: askTarget !== null ? () => void askBack() : undefined,
            busy: asking,
            disabled: noteDisabled,
            sentTo,
          }}
          decision={{
            key: workflowDecisionKey(card),
            revision: workflowDecisionRevision(card),
          }}
          asker={heading.owner ?? card.ownerTitle ?? heading.title}
          requestId={RuntimeRequestId.make(`workflow:${card.runId}:${card.waitName}`)}
          questions={[cardDesignQuestion(card, gt`Decision`)]}
          index={0}
          selected={pendingChoice === null ? [] : [pendingChoice]}
          typed=""
          canAdvance={false}
          isLast
          // One-way cards use the 2-step Select -> Confirm bar inside Design Area (never auto-submit).
          disabled={choicesLocked}
          error={error}
          onPick={(value) => {
            const match = card.choices.find((choice) => choice.value === value);
            if (match && !card.clickOnly) handleChoiceClick(match);
          }}
          onNext={() => {}}
          onBack={() => {}}
          onType={() => {}}
          onSendNotes={(notesText) => {
            const revise = card.clickOnly ? null : reviseChoiceForNotes(card.choices);
            if (revise) void submit(revise, notesText);
            else setReason(notesText);
          }}
        />
      ) : null}
    </section>
  );
}

/** One durable wait: a retry or a re-ask is a new wait, so it gets a fresh viewer. */
const workflowDecisionKey = (card: WorkflowDecisionCard) => `${card.key}\u0000${card.askedAt}`;

/** Stable revision fingerprint for a durable decision card's canonical fields. */
function workflowDecisionRevision(card: WorkflowDecisionCard): string {
  const payload = JSON.stringify([
    card.ownerThread?.environmentId ?? null,
    card.ownerThread?.threadId ?? null,
    card.askedAt,
    card.title,
    card.body,
    card.clickOnly,
    card.links.map((link) => [link.label, link.url]),
    card.choices.map((c) => [c.value, c.description, c.requireReason, c.preview]),
  ]);
  // Lightweight FNV-1a 32-bit hash for client revision tagging (never cryptographic).
  let hash = 0x811c9dc5;
  for (let i = 0; i < payload.length; i += 1) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `rev-${(hash >>> 0).toString(16)}`;
}

/** When the owner's other open cards were asked, so a step they share binds to none of them. */
function useOwnerSiblingAskedAt(card: WorkflowDecisionCard): ReadonlyArray<string> {
  const live = useEnvironmentQuery(
    serverEnvironment.workflowsLive({ environmentId: card.environmentId, input: {} }),
  );
  const owner = card.ownerThread;
  if (owner === null) return [];
  return workflowDecisionCards(card.environmentId, live.data).all.flatMap((other) =>
    other.key !== card.key &&
    other.ownerThread?.environmentId === owner.environmentId &&
    other.ownerThread.threadId === owner.threadId
      ? [other.askedAt]
      : [],
  );
}

function OwnedCardDesignArea({
  card,
  ...props
}: { readonly card: WorkflowDecisionCard } & ComponentProps<typeof WorkflowCardDesignArea>) {
  const siblingAskedAt = useOwnerSiblingAskedAt(card);
  return <WorkflowCardDesignArea {...props} siblingAskedAt={siblingAskedAt} />;
}

/** Connected inline Design Area for `/tasks` when a waiting task owns a durable decision card. */
export function WorkflowCardInlineDesignAreaView({
  card,
  onClose,
  canAnswer,
  canCancel,
  onAnswer,
  onAskBack,
  onCancelCard,
}: {
  readonly card: WorkflowDecisionCard;
  readonly onClose: () => void;
  readonly canAnswer?: boolean | undefined;
  readonly canCancel?: boolean | undefined;
  readonly onAnswer?: WorkflowAnswerHandler | undefined;
  readonly onAskBack?: WorkflowAskBackHandler | undefined;
  readonly onCancelCard?: WorkflowCancelCardHandler | undefined;
}) {
  const gt = useGT();
  const serverCanAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(card.environmentId),
  );
  const serverCanCancel = useAtomValue(
    serverEnvironment.cancelWorkflowRun.permissionAtom(card.environmentId),
  );
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow decision answer",
    reportFailure: false,
  });
  const cancel = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "workflow decision cancel",
    reportFailure: false,
  });
  const askOwnerThread = useAskOwnerThread();
  const inFlight = useRef(false);
  const [pendingChoice, setPendingChoice] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [asking, setAsking] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useCardNoteInbox(
    card.key,
    (text) => {
      setReason((current) => joinCardNote(current, text));
      setSentTo(null);
    },
    { open: card.ownerThread !== null },
  );

  if (card.ownerThread === null) return null;

  const ownerThread = card.ownerThread;
  const effectiveCanAnswer = canAnswer ?? serverCanAnswer;
  const effectiveCanCancel = canCancel ?? serverCanCancel;
  const effectiveAskBack = onAskBack ?? askOwnerThread;
  const heading = cardHeading(card);
  const busy = pendingChoice !== null || asking;
  const locked = !effectiveCanAnswer || busy;

  const submit = async (
    choice: WorkflowDecisionChoice,
    reasonText?: string,
    confirmedOneWay = false,
  ) => {
    if (locked || inFlight.current) return;
    if (card.clickOnly && !confirmedOneWay) return;
    const noteText = (reasonText ?? reason).trim();
    if (choice.requireReason && noteText === "") {
      setError(gt`Add a short reason before choosing ${{ choice: choice.value }}.`);
      return;
    }
    inFlight.current = true;
    setPendingChoice(choice.value);
    setError(null);
    const payload: WorkflowAnswerPayload = {
      runId: card.runId,
      name: card.waitName,
      choice: choice.value,
      ...(noteText === "" ? {} : { reason: noteText }),
    };
    try {
      if (onAnswer) {
        const failure = await onAnswer(payload);
        if (failure !== null) setError(failure);
      } else {
        const result = await answer({ environmentId: card.environmentId, input: payload });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          setError(failureText(result));
        }
      }
    } finally {
      inFlight.current = false;
      setPendingChoice(null);
    }
  };

  const askBack = async () => {
    const noteText = reason.trim();
    if (noteText === "" || busy || inFlight.current) return;
    const shouldCancel = clearsOnAskBack(card);
    const canClearCard = shouldCancel && effectiveCanCancel;
    const ownerLabel = card.ownerTitle ?? gt`the asking thread`;
    inFlight.current = true;
    setAsking(true);
    setError(null);
    setSentTo(null);
    try {
      const askFailure = await effectiveAskBack(
        ownerThread,
        formatAskBackMessage(card.title, noteText, canClearCard),
      );
      if (askFailure !== null) {
        setError(askFailure);
        return;
      }
      setReason("");
      if (!shouldCancel) {
        setSentTo(ownerLabel);
        return;
      }
      if (!canClearCard) {
        setError(
          gt`Sent to ${{ target: ownerLabel }}, but could not clear the card because cancel permission is unavailable.`,
        );
        return;
      }
      const cancelFailure = onCancelCard
        ? await onCancelCard({ runId: card.runId, reason: ASK_BACK_CANCEL_REASON })
        : await cancel({
            environmentId: card.environmentId,
            input: { runId: card.runId, reason: ASK_BACK_CANCEL_REASON },
          }).then((result) =>
            result._tag === "Failure" && !isAtomCommandInterrupted(result)
              ? failureText(result)
              : null,
          );
      if (cancelFailure !== null) {
        setError(
          gt`Sent to ${{ target: ownerLabel }}, but could not clear the card: ${{ error: cancelFailure }}`,
        );
        return;
      }
      setSentTo(ownerLabel);
    } finally {
      inFlight.current = false;
      setAsking(false);
    }
  };

  const noteDraft: DesignCardNoteDraft = {
    value: reason,
    onChange: (text) => {
      setReason(text);
      setSentTo(null);
    },
    onAskBack: () => void askBack(),
    busy: asking,
    disabled: pendingChoice !== null,
    sentTo,
  };

  return (
    <OwnedCardDesignArea
      key={workflowDecisionKey(card)}
      card={card}
      inline
      thread={ownerThread}
      onClose={onClose}
      askedAt={card.askedAt}
      body={card.body}
      links={card.links}
      oneWay={card.clickOnly}
      onConfirmOneWay={
        card.clickOnly
          ? (value, confirmReason) => {
              const match = card.choices.find((choice) => choice.value === value);
              if (match) void submit(match, confirmReason || reason, true);
            }
          : undefined
      }
      reasonRequired={card.choices.filter((c) => c.requireReason).map((c) => c.value)}
      note={noteDraft}
      decision={{
        key: workflowDecisionKey(card),
        revision: workflowDecisionRevision(card),
      }}
      asker={heading.owner ?? card.ownerTitle ?? heading.title}
      requestId={RuntimeRequestId.make(`workflow:${card.runId}:${card.waitName}`)}
      questions={[cardDesignQuestion(card, gt`Decision`)]}
      index={0}
      selected={pendingChoice === null ? [] : [pendingChoice]}
      typed=""
      canAdvance={false}
      isLast
      disabled={locked}
      error={error}
      onPick={(value) => {
        const match = card.choices.find((choice) => choice.value === value);
        if (match && !card.clickOnly) void submit(match);
      }}
      onNext={() => {}}
      onBack={() => {}}
      onType={() => {}}
      onSendNotes={(notesText) => {
        const revise = card.clickOnly ? null : reviseChoiceForNotes(card.choices);
        if (revise) void submit(revise, notesText);
        else setReason(notesText);
      }}
    />
  );
}
