// Fork-only: Live Activations tab of the Assistant debugger, after Call Lab's Actions view.
// Turns newest first; rows in each turn in the order they fired. Click a row for its local detail.
import { useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";

import {
  type AssistantActivation,
  type AssistantActivationStatus,
  type AssistantDebugTurn,
  assistantDebugCounterTelemetry,
  clearAssistantDebug,
  resolveReadoutDecision,
  useAssistantDebugStore,
} from "../../voice-mode/assistant/assistantDebugStore";
import type { ReadoutDecision } from "../../voice-mode/assistant/voiceReadoutGate";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export type ReadoutGateFilter = "all" | ReadoutDecision;

const READOUT_FILTERS: ReadonlyArray<ReadoutGateFilter> = [
  "all",
  "speak",
  "brief_chime",
  "hold_silent",
];

export function formatDebugMs(ms: number | null): string {
  if (ms === null) return "…";
  if (ms === 0) return "0 ms";
  if (ms < 1) return "<1 ms";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  return `${(ms / 1_000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

const STATUS_VARIANT: Readonly<
  Record<AssistantActivationStatus, "info" | "warning" | "success" | "error">
> = {
  running: "info",
  waiting: "warning",
  done: "success",
  failed: "error",
  corrected: "error",
  stalled: "error",
};

const READOUT_BADGE_VARIANT: Readonly<
  Record<ReadoutDecision, "success" | "warning" | "secondary">
> = {
  speak: "success",
  brief_chime: "warning",
  hold_silent: "secondary",
};

function isFlagged(status: AssistantActivationStatus): boolean {
  return status === "corrected" || status === "stalled";
}

function countReadoutDecisions(
  activations: ReadonlyArray<AssistantActivation>,
): Readonly<Record<ReadoutDecision, number>> {
  let speak = 0;
  let brief_chime = 0;
  let hold_silent = 0;
  for (const row of activations) {
    const decision = resolveReadoutDecision(row);
    if (decision === "speak") speak += 1;
    else if (decision === "brief_chime") brief_chime += 1;
    else if (decision === "hold_silent") hold_silent += 1;
  }
  return { speak, brief_chime, hold_silent };
}

/** Count, Readout Gate filters and Clear: pinned with the debugger header over a long feed. */
export function AssistantDebuggerActivationsToolbar(props: {
  readonly readoutFilter?: ReadoutGateFilter;
  readonly onReadoutFilterChange?: (next: ReadoutGateFilter) => void;
}) {
  const gt = useGT();
  const hasTurns = useAssistantDebugStore((s) => s.turns.length > 0);
  const activations = useAssistantDebugStore((s) => s.activations);
  const wiredKinds = useAssistantDebugStore((s) => s.wiredKinds);
  const counters = assistantDebugCounterTelemetry(activations, wiredKinds);
  const readoutCounts = countReadoutDecisions(activations);
  const activeFilter = props.readoutFilter ?? "all";

  const correctedText =
    counters.correctedDisplay === null ? "-" : String(counters.correctedDisplay);
  const stalledText = counters.stalledDisplay === null ? "-" : String(counters.stalledDisplay);

  const filterLabel = (value: ReadoutGateFilter): string => {
    if (value === "all") return gt`All`;
    if (value === "speak") return gt`Speak`;
    if (value === "brief_chime") return gt`Brief chime`;
    return gt`Hold silent`;
  };

  return (
    <div className="grid gap-1.5">
      <div className="flex items-center gap-2">
        <p
          data-assistant-activations-count
          className="min-w-0 truncate font-semibold text-foreground"
        >
          {gt`Tools fired ${{ tools: counters.toolsFired }} · corrected ${{ fixes: correctedText }}`}
          {" · "}
          <span
            data-assistant-activations-stalled
            className={counters.stallCount > 0 ? "text-destructive-foreground" : undefined}
          >
            {gt`stalled ${{ stalls: stalledText }}`}
          </span>
        </p>
        <span className="ml-auto shrink-0">
          <Button
            type="button"
            size="micro"
            variant="outline"
            disabled={!hasTurns}
            data-assistant-activations-clear
            onClick={clearAssistantDebug}
          >
            {gt`Clear`}
          </Button>
        </span>
      </div>
      {props.onReadoutFilterChange ? (
        <div
          role="group"
          aria-label={gt`Readout Gate filter`}
          data-assistant-readout-filters
          className="flex flex-wrap items-center gap-1"
        >
          <span className="text-3xs font-medium text-muted-foreground">{gt`Readout Gate:`}</span>
          {READOUT_FILTERS.map((value) => {
            const active = activeFilter === value;
            const count = value === "all" ? null : readoutCounts[value];
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                data-readout-filter={value}
                onClick={() =>
                  props.onReadoutFilterChange?.(value !== "all" && active ? "all" : value)
                }
                className={cn(
                  "inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-3xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "border-foreground/30 bg-background text-foreground shadow-xs"
                    : "border-transparent bg-input/40 text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{filterLabel(value)}</span>
                {count !== null && count > 0 ? (
                  <span className="font-mono tabular-nums opacity-75">{count}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function AssistantDebuggerActivationsTab(props: {
  readonly readoutFilter?: ReadoutGateFilter;
  readonly onResetReadoutFilter?: () => void;
}) {
  const gt = useGT();
  const turns = useAssistantDebugStore((s) => s.turns);
  const activations = useAssistantDebugStore((s) => s.activations);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  const activeFilter = props.readoutFilter ?? "all";

  const rowsByTurn = new Map<string, AssistantActivation[]>();
  for (const row of activations) {
    if (activeFilter !== "all" && resolveReadoutDecision(row) !== activeFilter) continue;
    const list = rowsByTurn.get(row.turnId);
    if (list) list.push(row);
    else rowsByTurn.set(row.turnId, [row]);
  }
  const newestFirst = [...turns]
    .reverse()
    .filter((turn) => activeFilter === "all" || (rowsByTurn.get(turn.id)?.length ?? 0) > 0);

  const toggle = (id: string) =>
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const activeFilterLabel = (): string => {
    if (activeFilter === "speak") return gt`Speak`;
    if (activeFilter === "brief_chime") return gt`Brief chime`;
    return gt`Hold silent`;
  };

  return (
    <div
      className="grid gap-2"
      data-assistant-activations
      data-readout-filter-active={activeFilter}
    >
      {turns.length === 0 ? (
        <div data-assistant-activations-empty className="grid gap-1 text-muted-foreground">
          <p>{gt`No call turns yet. Each thing you say on a call shows up here with what it set off.`}</p>
          <p className="text-3xs">{gt`Kept in this PC's memory only. Never uploaded.`}</p>
        </div>
      ) : newestFirst.length === 0 && activeFilter !== "all" ? (
        <div
          data-assistant-readout-filter-empty
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/40 px-2 py-2 text-muted-foreground"
        >
          <span>{gt`No “${{ filter: activeFilterLabel() }}” Readout Gate updates yet.`}</span>
          {props.onResetReadoutFilter ? (
            <Button
              type="button"
              size="micro"
              variant="outline"
              onClick={props.onResetReadoutFilter}
            >
              {gt`Show all`}
            </Button>
          ) : null}
        </div>
      ) : (
        newestFirst.map((turn) => (
          <TurnGroup
            key={turn.id}
            turn={turn}
            rows={rowsByTurn.get(turn.id) ?? []}
            openIds={openIds}
            onToggle={toggle}
          />
        ))
      )}
    </div>
  );
}

function TurnGroup(props: {
  readonly turn: AssistantDebugTurn;
  readonly rows: ReadonlyArray<AssistantActivation>;
  readonly openIds: ReadonlySet<string>;
  readonly onToggle: (id: string) => void;
}) {
  const gt = useGT();
  const { turn } = props;
  return (
    <div data-assistant-turn={turn.id} className="grid gap-1 border-t border-border/60 pt-1.5">
      <div className="flex min-w-0 items-baseline gap-1.5">
        <p className="min-w-0 flex-1 truncate font-semibold text-foreground">
          {turn.words ? gt`You: “${{ words: turn.words }}”` : gt`You: (words not in yet)`}
        </p>
        <span className="shrink-0 text-3xs text-muted-foreground">
          {turn.mode === "hold-release" ? gt`Hold to talk` : gt`Hands-free`}
          {turn.callTitle ? ` · ${turn.callTitle}` : ""}
        </span>
      </div>
      {props.rows.length === 0 ? (
        <p className="text-muted-foreground">{gt`No action yet.`}</p>
      ) : (
        props.rows.map((row) => (
          <ActivationRow
            key={row.id}
            row={row}
            open={props.openIds.has(row.id)}
            onToggle={() => props.onToggle(row.id)}
          />
        ))
      )}
    </div>
  );
}

function ActivationRow(props: {
  readonly row: AssistantActivation;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { row } = props;
  const flagged = isFlagged(row.status);
  const readoutDecision = resolveReadoutDecision(row);
  const statusLabel = (status: AssistantActivationStatus): string => {
    if (status === "running") return gt`Running`;
    if (status === "waiting") return gt`Waiting`;
    if (status === "done") return gt`Done`;
    if (status === "failed") return gt`Failed`;
    if (status === "corrected") return gt`Corrected`;
    return gt`Stalled`;
  };
  const readoutLabel = (decision: ReadoutDecision): string => {
    if (decision === "speak") return gt`Speak`;
    if (decision === "brief_chime") return gt`Brief chime`;
    return gt`Hold silent`;
  };
  const durationLabel =
    row.durationMs !== null
      ? formatDebugMs(row.durationMs)
      : row.status === "running" || row.status === "waiting"
        ? "…"
        : gt`not recorded`;

  return (
    <div
      className={cn(
        "rounded-md border",
        flagged ? "border-destructive bg-destructive/6" : "border-transparent",
      )}
      data-assistant-activation-flagged={flagged || undefined}
      data-readout-decision={readoutDecision ?? undefined}
    >
      <button
        type="button"
        data-assistant-activation={row.id}
        data-activation-kind={row.kind}
        data-activation-status={row.status}
        aria-expanded={props.open}
        onClick={props.onToggle}
        className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-1.5 rounded-md px-1.5 py-1 text-left hover:bg-accent/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Badge size="sm" variant="outline" data-activation-type={row.type}>
          {row.type}
        </Badge>
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate font-medium text-foreground">{row.label}</span>
            {readoutDecision ? (
              <Badge size="sm" variant={READOUT_BADGE_VARIANT[readoutDecision]}>
                {readoutLabel(readoutDecision)}
              </Badge>
            ) : null}
          </span>
          {row.summary ? (
            <span className="block truncate text-muted-foreground">{row.summary}</span>
          ) : null}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-0.5">
          <Badge size="sm" variant={STATUS_VARIANT[row.status]}>
            {statusLabel(row.status)}
          </Badge>
          <span
            data-activation-duration
            className="font-mono text-3xs tabular-nums text-muted-foreground"
          >
            {durationLabel}
          </span>
        </span>
      </button>
      {props.open ? (
        <div
          data-assistant-activation-detail={row.id}
          className="grid gap-1 border-t border-border/60 px-1.5 pt-1 pb-1.5"
        >
          {row.input ? <DetailBlock title={gt`Input`} text={row.input} /> : null}
          {row.output ? <DetailBlock title={gt`Output`} text={row.output} /> : null}
          {row.stages.length > 0 ? (
            <div className="grid gap-0.5">
              <p className="text-3xs font-semibold uppercase tracking-wide text-muted-foreground">
                {gt`Stages`}
              </p>
              {row.stages.map((stage) => (
                <div key={stage.label} className="flex justify-between gap-2 tabular-nums">
                  <span className="text-muted-foreground">{stage.label}</span>
                  <span className="font-mono text-3xs">{formatDebugMs(stage.ms)}</span>
                </div>
              ))}
            </div>
          ) : null}
          {!row.input && !row.output && row.stages.length === 0 ? (
            <p className="text-muted-foreground">{gt`No more detail.`}</p>
          ) : null}
          <p className="text-3xs text-muted-foreground">{gt`Local memory only.`}</p>
        </div>
      ) : null}
    </div>
  );
}

function DetailBlock(props: { readonly title: string; readonly text: string }) {
  return (
    <div className="grid gap-0.5">
      <p className="text-3xs font-semibold uppercase tracking-wide text-muted-foreground">
        {props.title}
      </p>
      <pre className="max-h-32 overflow-auto rounded-sm bg-background/70 px-1.5 py-1 font-mono text-3xs whitespace-pre-wrap break-words text-foreground">
        {props.text}
      </pre>
    </div>
  );
}
