import { useDuetWorkspace } from "~/duetWorkspace";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ChevronLeftIcon, ChevronRightIcon, MessageSquareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useDesignAreaStore, type ActiveSurfaceSnapshot } from "~/designAreaStore";
import { isElectron } from "~/env";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useScreenThreadStore } from "~/screenThread/screenThreadState";
import { useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { buildThreadRouteParams } from "~/threadRoutes";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useEverythingThread } from "../chat/duetEverything";
import { useEverythingQueue } from "../chat/DuetEverythingTasks";
import { EverythingFrame, QuickAdd } from "../chat/DuetTasksPanel";
import { DuetTasksContext } from "../chat/DuetTasksContext";
import { DuetScheduledTasks } from "../chat/DuetScheduledTasks";
import { useDuetRowAction } from "../chat/DuetRowActions";
import type { DuetTask } from "../chat/duetTasksPanel.logic";
import SideThreadPane from "../chat/SideThreadPane";
import { useSideChat } from "../chat/useSideChat";
import { DuetStartEverything } from "../sidebar/DuetSidebar";
import {
  GuidedTriageBar,
  RequestCardInlineDesignAreaView,
  useEverythingNeeds,
  useTriageQueueSync,
} from "../everything-requests/EverythingRequests";
import {
  waitingCardForTask,
  type WaitingTaskCard,
} from "../everything-requests/everythingRequests.logic";
import {
  findTriageItem,
  requestCardKey,
  triageSteps,
  type DesignAreaTarget,
} from "../everything-requests/triageQueue.logic";
import { WorkflowCardInlineDesignAreaView } from "../everything-requests/WorkflowDecisionCards";
import type { WorkflowDecisionCard } from "../everything-requests/workflowDecisionCards.logic";
import { Button, InlineButton } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";

function GlobalAdd({ saved }: { saved: ScopedThreadRef | null }) {
  const gt = useGT();
  const shell = useQuietThreadShell(saved);
  const configs = useServerConfigs();
  const config = saved && configs.get(saved.environmentId);
  const operate = useEnvironmentScope(saved?.environmentId ?? null, AuthOrchestrationOperateScope);
  const available = !!shell && !shell.archivedAt && !shell.deletedAt;
  const reason = !available
    ? gt`Start Everything to add tasks here.`
    : !config
      ? gt`Side chats are not ready yet. Try again in a moment.`
      : !config.environment.capabilities.sideChats
        ? gt`Update this environment's T3 Code server to use side chats.`
        : !operate
          ? gt`You don't have permission to start side chats.`
          : null;
  const sideChat = useSideChat({
    threadRef: reason ? null : saved,
    readSettings: () => ({ runtimeMode: shell!.runtimeMode, modelSelection: undefined }),
    onError: (message) => toastManager.add({ type: "error", title: message }),
  });
  return (
    <DuetTasksContext
      value={{
        threadRef: saved,
        isServerThread: available,
        sideChat,
        sideChatDisabledReason: reason,
      }}
    >
      <QuickAdd />
      {!available && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          {reason}
          <DuetStartEverything />
        </div>
      )}
    </DuetTasksContext>
  );
}

export function TaskInspector({
  task,
  items,
  waitingCard = null,
  select,
  close,
}: {
  task: DuetTask;
  items: DuetTask[];
  waitingCard?: WaitingTaskCard<WorkflowDecisionCard> | null | undefined;
  select: (task: DuetTask) => void;
  close: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { ref, owner, remote } = task.context!;
  const action = useDuetRowAction(ref.environmentId);
  const index = Math.max(0, items.indexOf(task));
  const open = () => {
    const target = remote ? ref : owner;
    if (!remote) useRightPanelStore.getState().openThread(owner, ref.threadId);
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) });
  };
  const showHost = () => {
    open();
    toastManager.add({ type: "info", title: gt`Continue in the thread to use this action.` });
  };
  return (
    <>
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-1 border-b border-border/65 px-3 py-1 text-xs">
        <div className="me-auto hidden items-center gap-1 text-muted-foreground tabular-nums @min-[48rem]/workspace:flex">
          {gt`${{ position: index + 1 }} of ${{ count: items.length }}`}
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Previous task`}
            disabled={!index}
            onClick={() => select(items[index - 1]!)}
          >
            <ChevronLeftIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Next task`}
            disabled={index === items.length - 1}
            onClick={() => select(items[index + 1]!)}
          >
            <ChevronRightIcon />
          </Button>
        </div>
        <div className="me-auto @min-[48rem]/workspace:hidden">
          <InlineButton tone="muted" onClick={close}>
            <ArrowLeftIcon className="size-3.5" />
            <T>Tasks</T>
          </InlineButton>
        </div>
        <Button size="xs" variant="ghost" onClick={open}>
          <MessageSquareIcon className="size-3.5" />
          <T>Open thread</T>
        </Button>
        {action(task, true)}
      </div>
      {waitingCard !== null ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {waitingCard.kind === "workflow" ? (
            <WorkflowCardInlineDesignAreaView card={waitingCard.card} onClose={close} />
          ) : (
            <RequestCardInlineDesignAreaView card={waitingCard.card} onClose={close} />
          )}
        </div>
      ) : remote ? (
        <div className="p-6">
          <h2 className="text-sm font-medium">{task.title}</h2>
          <p className="mt-2 text-xs text-muted-foreground">
            <T>Open this task on its own machine to reply.</T>
          </p>
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <SideThreadPane
            parentRef={owner}
            surface={{ id: `thread:${ref.threadId}`, kind: "thread", threadId: ref.threadId }}
            parentPanel={{ hostRef: owner, openToolDiff: showHost, runShellCommand: showHost }}
            onClose={close}
          />
        </div>
      )}
    </>
  );
}

export function DuetTasksPage() {
  const enabled = useDuetWorkspace();
  const navigate = useNavigate();
  if (enabled) return <EnabledTasksPage />;
  return (
    <SidebarInset className="h-dvh min-h-0 min-w-0">
      <WorkspacePageHeader electron={isElectron} />
      <div className="grid flex-1 place-items-center p-4">
        <section className="flex flex-col items-center gap-5 rounded-xl border border-border bg-card p-6 text-center shadow-sm">
          <h1 className="text-base font-medium">
            <T>Tasks view is turned off</T>
          </h1>
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="outline" onClick={() => void navigate({ to: "/" })}>
              <T>Go home</T>
            </Button>
            <Button onClick={() => void navigate({ to: "/settings/general" })}>
              <T>Open Settings</T>
            </Button>
          </div>
        </section>
      </div>
    </SidebarInset>
  );
}

function ActiveDesignCardInspector({
  waitingCard,
  close,
}: {
  readonly waitingCard: WaitingTaskCard<WorkflowDecisionCard>;
  readonly close: () => void;
}) {
  const navigate = useNavigate();
  const threadRef =
    waitingCard.kind === "workflow" ? waitingCard.card.ownerThread : waitingCard.card.thread;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b border-border/65 px-3 py-1 text-xs">
        <div className="me-auto @min-[48rem]/workspace:hidden">
          <InlineButton tone="muted" onClick={close}>
            <ArrowLeftIcon className="size-3.5" />
            <T>Tasks</T>
          </InlineButton>
        </div>
        {threadRef ? (
          <Button
            size="xs"
            variant="ghost"
            className="ms-auto"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              })
            }
          >
            <MessageSquareIcon className="size-3.5" />
            <T>Open thread</T>
          </Button>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {waitingCard.kind === "workflow" ? (
          <WorkflowCardInlineDesignAreaView card={waitingCard.card} onClose={close} />
        ) : (
          <RequestCardInlineDesignAreaView card={waitingCard.card} onClose={close} />
        )}
      </div>
    </div>
  );
}

function EnabledTasksPage() {
  const navigate = useNavigate();
  const { task, card: cardParam, triage: triageParam } = useSearch({ from: "/_chat/tasks" });
  const [saved] = useEverythingThread();
  const primary = usePrimaryEnvironmentId();
  const env = saved?.environmentId ?? primary;
  const [query, setQuery] = useState<string | null>(null);
  const queue = useEverythingQueue(saved, query ?? "");
  const needs = useEverythingNeeds(saved);
  useTriageQueueSync(needs.queue);

  const designTarget = useDesignAreaStore((state) => state.target);
  const appliedCardParam = useRef<string | null>(null);
  const appliedTriageParam = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the card named in the `/tasks?card=` URL search param once its snapshot loads
  useEffect(() => {
    if (!cardParam) {
      appliedCardParam.current = null;
      return;
    }
    if (appliedCardParam.current === cardParam) return;
    const match = findTriageItem(needs.queue, cardParam);
    if (match && match !== "unclear" && match.target) {
      appliedCardParam.current = cardParam;
      useDesignAreaStore.getState().openTarget(match.target);
    }
  }, [cardParam, needs.queue]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts Guided Triage from the `/tasks?triage=1` URL search param once waiting cards load
  useEffect(() => {
    if (!triageParam) {
      appliedTriageParam.current = false;
      return;
    }
    if (appliedTriageParam.current) return;
    if (triageSteps(needs.queue).length > 0) {
      appliedTriageParam.current = true;
      useDesignAreaStore.getState().startTriage(needs.queue);
    }
  }, [triageParam, needs.queue]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the mounted `/tasks` surface in the external Screen sight store and clears on unmount
  useEffect(() => {
    const setSurface = (
      useScreenThreadStore.getState() as {
        setActiveSurface?: (next: ActiveSurfaceSnapshot | null) => void;
      }
    ).setActiveSurface;
    if (!setSurface) return;
    if (designTarget === null) {
      setSurface({
        kind: "tasks",
        cardKey: null,
        cardTitle: null,
        ownerTitle: null,
        activeView: "list",
      });
    }
    return () => {
      if (useDesignAreaStore.getState().target === null) {
        setSurface(null);
      }
    };
  }, [designTarget]);

  const { important, resolved, tiles } = queue.tasks;
  const tileTasks = tiles.flatMap((tile) => [tile.task, ...tile.helpers]);
  const [wide, setWide] = useState(false);
  const [dismissed, dismiss] = useState(false);
  const current = task
    ? (important.find((t) => t.key === task) ??
      resolved.find((t) => t.key === task) ??
      tileTasks.find((t) => t.key === task) ??
      important[0])
    : wide && !dismissed
      ? important[0]
      : undefined;
  const currentItems = current
    ? resolved.includes(current)
      ? resolved
      : important.includes(current)
        ? important
        : [current]
    : important;

  const activeDesignCard: WaitingTaskCard<WorkflowDecisionCard> | null = (() => {
    if (!designTarget) return null;
    if (designTarget.kind === "workflow") {
      const match = needs.workflowDecisions.active.find((card) => card.key === designTarget.key);
      return match ? { kind: "workflow", card: match } : null;
    }
    const match = needs.cards.find((card) => requestCardKey(card) === designTarget.key);
    return match ? { kind: "request", card: match } : null;
  })();

  const waitingCard = current?.context ? waitingCardForTask(current.context.ref, needs) : null;
  const select = (row?: DuetTask) => {
    dismiss(!row);
    if (useDesignAreaStore.getState().target !== null) {
      useDesignAreaStore.getState().close();
    }
    void navigate({ to: "/tasks", search: row ? { task: row.key } : {}, replace: true });
  };
  const closeDesignCard = () => {
    useDesignAreaStore.getState().close();
    if (cardParam || triageParam) {
      void navigate({ to: "/tasks", search: task ? { task } : {}, replace: true });
    }
  };
  const syncUrlForTarget = (next: DesignAreaTarget | null) => {
    void navigate({
      to: "/tasks",
      search: next ? { card: next.key } : task ? { task } : {},
      replace: true,
    });
  };
  // Do not subscribe to an invisible inspector on narrow screens.
  const measure = (node: HTMLDivElement | null) => {
    if (!node) return;
    return observeResize(node, () => setWide(node.clientWidth >= 768));
  };
  const hasTriageSteps = triageSteps(needs.queue).length > 0;
  const detail = activeDesignCard !== null || (!!task && !!current);
  return (
    <SidebarInset className="h-dvh min-h-0 min-w-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/65">
        <h1 className="text-sm font-medium">
          <T>Tasks</T>
        </h1>
      </WorkspacePageHeader>
      {hasTriageSteps ? (
        <div className="shrink-0 border-b border-border/65 px-3 py-1.5">
          <GuidedTriageBar queue={needs.queue} onSelectTarget={syncUrlForTarget} />
        </div>
      ) : null}
      <div ref={measure} className="@container/workspace flex min-h-0 flex-1">
        <section
          className={cn(
            "min-w-0 flex-1 @min-[48rem]/workspace:block @min-[48rem]/workspace:w-[clamp(19rem,38cqw,26rem)] @min-[48rem]/workspace:flex-none @min-[48rem]/workspace:border-e @min-[48rem]/workspace:border-border",
            detail && "hidden",
          )}
        >
          <EverythingFrame
            queue={queue}
            everything={saved}
            select={select}
            selected={current?.key}
            query={query}
            setQuery={setQuery}
            add={<GlobalAdd saved={saved} />}
            schedules={
              env ? (
                <DuetScheduledTasks
                  global
                  threadRef={saved ?? { environmentId: env }}
                  query={query ?? ""}
                />
              ) : null
            }
          />
        </section>
        <section
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden @min-[48rem]/workspace:flex",
            detail ? "flex" : "hidden",
          )}
        >
          {activeDesignCard ? (
            <ActiveDesignCardInspector
              key={designTarget!.key}
              waitingCard={activeDesignCard}
              close={closeDesignCard}
            />
          ) : current ? (
            <TaskInspector
              key={current.key}
              task={current}
              items={currentItems}
              waitingCard={waitingCard}
              select={select}
              close={() => select()}
            />
          ) : (
            <p className="m-auto text-sm text-muted-foreground">
              <T>Select a task to view its thread.</T>
            </p>
          )}
        </section>
      </div>
    </SidebarInset>
  );
}
