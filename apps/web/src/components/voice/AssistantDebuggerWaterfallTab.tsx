// Fork-only: Latency Waterfall tab: one stacked bar per recent turn, Wait #1 → #5 of dead air,
// plus collapsed-latency stage telemetry (Silence Tier, Speculative Prep, Route, TTS Queue)
// and a rolling p50/p95 dead-air strip.
// Bars share one scale (the slowest shown turn) so a faster turn reads as a shorter bar.
import { useGT } from "gt-react";

import {
  type AssistantDebugTurn,
  type AssistantTurnLatency,
  type SilenceTierKind,
  type TtsEngineKind,
  type TurnWaitKey,
  type VoiceRouteKind,
  computeLatencyPercentiles,
  hasRecordedLatency,
  useAssistantDebugStore,
} from "../../voice-mode/assistant/assistantDebugStore";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { formatDebugMs } from "./AssistantDebuggerActivationsTab";

const WATERFALL_TURN_LIMIT = 10;

// Categorical slots 1–5 of the validated data-viz palette, light / dark steps.
const WAITS: ReadonlyArray<{
  readonly key: TurnWaitKey;
  readonly n: number;
  readonly color: string;
}> = [
  { key: "wait1SilenceMs", n: 1, color: "bg-[#257de0] dark:bg-[#338ced]" },
  { key: "wait2SttMs", n: 2, color: "bg-[#f47230] dark:bg-[#e76624]" },
  { key: "wait3ScreenSightMs", n: 3, color: "bg-[#00b894] dark:bg-[#00a888]" },
  { key: "wait4HelperMs", n: 4, color: "bg-[#f2a600] dark:bg-[#d28e05]" },
  { key: "wait5TtsMs", n: 5, color: "bg-[#ee7fac] dark:bg-[#e24d8b]" },
];

const SETTING_STRIPE_STYLE = {
  backgroundImage:
    "repeating-linear-gradient(135deg, transparent, transparent 3px, rgba(255,255,255,0.28) 3px, rgba(255,255,255,0.28) 6px)",
} as const;

export function AssistantDebuggerWaterfallTab() {
  const gt = useGT();
  const turns = useAssistantDebugStore((s) => s.turns);
  const latencyWired = useAssistantDebugStore((s) => s.wiredKinds.has("latency"));
  const percentiles = computeLatencyPercentiles(turns);

  const timed = turns
    .filter(
      (turn): turn is AssistantDebugTurn & { latency: AssistantTurnLatency } =>
        turn.latency !== null,
    )
    .slice(-WATERFALL_TURN_LIMIT)
    .reverse();

  const scaleMs = Math.max(
    1,
    ...timed.map((turn) => (hasRecordedLatency(turn.latency) ? turn.latency.deadAirMs : 0)),
  );

  const waitName = (key: TurnWaitKey): string => {
    if (key === "wait1SilenceMs") return gt`Silence / hold`;
    if (key === "wait2SttMs") return gt`Speech to text`;
    if (key === "wait3ScreenSightMs") return gt`Screen Sight`;
    if (key === "wait4HelperMs") return gt`Call Helper`;
    return gt`Voice queue`;
  };

  const silenceTierLabel = (tier: SilenceTierKind): string => {
    if (tier === "crisp") return gt`Crisp (0.9s)`;
    if (tier === "complete") return gt`Complete (1.45s)`;
    if (tier === "trailing") return gt`Trailing (2.8s)`;
    return gt`Flat`;
  };

  const routeLabel = (route: VoiceRouteKind, ttftMs: number | null | undefined): string => {
    if (route === "local_fast") return gt`Local Fast (<0.2s)`;
    if (route === "streamed_sonnet") {
      return ttftMs !== null && ttftMs !== undefined
        ? gt`Streamed Sonnet (${{ ttft: formatDebugMs(ttftMs) }} TTFT)`
        : gt`Streamed Sonnet`;
    }
    return gt`Buffered Sonnet`;
  };

  const routeVariant = (route: VoiceRouteKind): "success" | "info" | "warning" => {
    if (route === "local_fast") return "success";
    if (route === "streamed_sonnet") return "info";
    return "warning";
  };

  const ttsEngineLabel = (engine: TtsEngineKind): string => {
    if (engine === "kokoro") return gt`Kokoro`;
    if (engine === "system") return gt`System Voice`;
    if (engine === "local") return gt`Local TTS`;
    return gt`ElevenLabs`;
  };

  return (
    <div className="grid gap-2" data-assistant-waterfall>
      {/* Rolling p50 / p95 dead-air summary strip */}
      <div
        data-assistant-waterfall-summary
        className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border/60 bg-background/50 px-2 py-1.5 tabular-nums"
      >
        <div className="flex items-baseline gap-1">
          <span className="text-3xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`p50`}
          </span>
          <span className="font-mono font-semibold text-foreground" data-waterfall-p50>
            {percentiles.p50Ms !== null ? formatDebugMs(percentiles.p50Ms) : "-"}
          </span>
        </div>
        <div className="flex items-baseline gap-1">
          <span className="text-3xs font-medium uppercase tracking-wide text-muted-foreground">
            {gt`p95`}
          </span>
          <span className="font-mono font-semibold text-foreground" data-waterfall-p95>
            {percentiles.p95Ms !== null ? formatDebugMs(percentiles.p95Ms) : "-"}
          </span>
        </div>
        <div className="flex items-baseline gap-1">
          <span className="text-3xs text-muted-foreground">{gt`Turns`}</span>
          <span className="font-mono text-foreground" data-waterfall-sample-count>
            {percentiles.sampleCount}
          </span>
        </div>
        {percentiles.speculativeTotal > 0 ? (
          <div className="ml-auto flex items-baseline gap-1">
            <span className="text-3xs text-muted-foreground">{gt`Prep hits`}</span>
            <span className="font-mono font-medium text-foreground" data-waterfall-prep-rate>
              {percentiles.speculativeHits}/{percentiles.speculativeTotal}
            </span>
          </div>
        ) : null}
      </div>

      <ul className="flex flex-wrap gap-x-2.5 gap-y-0.5" data-assistant-waterfall-legend>
        {WAITS.map((wait) => (
          <li key={wait.key} className="flex items-center gap-1 text-muted-foreground">
            <span aria-hidden className={`size-2 shrink-0 rounded-xs ${wait.color}`} />
            <span>
              #{wait.n} {waitName(wait.key)}
            </span>
          </li>
        ))}
      </ul>

      {timed.length === 0 ? (
        <p data-assistant-waterfall-empty className="text-muted-foreground">
          {gt`No timed turns yet. Each call turn adds one bar here, from Wait #1 to Wait #5.`}
        </p>
      ) : (
        timed.map((turn) => {
          const { latency } = turn;
          const recorded = hasRecordedLatency(latency);
          const reportedParts = WAITS.flatMap((wait) => {
            const ms = latency[wait.key];
            return ms !== null ? [{ ...wait, ms }] : [];
          });
          const barParts = reportedParts.filter((part) => part.ms > 0);
          const breakdown = reportedParts
            .map((part) => {
              const suffix =
                part.key === "wait1SilenceMs" && latency.wait1IsSetting ? ` ${gt`(setting)`}` : "";
              return `#${part.n} ${formatDebugMs(part.ms)}${suffix}`;
            })
            .join(" · ");

          const ttsParts: string[] = [];
          if (latency.tts?.engine) ttsParts.push(ttsEngineLabel(latency.tts.engine));
          if (latency.tts?.priorityLane !== null && latency.tts?.priorityLane !== undefined) {
            ttsParts.push(gt`Lane ${{ lane: latency.tts.priorityLane }}`);
          }
          if (latency.tts?.queueWaitMs !== null && latency.tts?.queueWaitMs !== undefined) {
            ttsParts.push(gt`${{ wait: formatDebugMs(latency.tts.queueWaitMs) }} queue`);
          }
          const hasStageChips = Boolean(
            latency.silenceTier ||
            latency.speculativePrep ||
            latency.route ||
            ttsParts.length > 0 ||
            latency.tts?.sentencePreempted,
          );

          return (
            <div
              key={turn.id}
              data-assistant-waterfall-turn={turn.id}
              className="grid gap-1 border-t border-border/60 pt-1.5"
            >
              <div className="flex min-w-0 items-baseline gap-1.5">
                <span className="min-w-0 flex-1 truncate text-foreground">
                  {turn.words ? `“${turn.words}”` : gt`Turn ${{ seq: turn.seq }}`}
                </span>
                <span className="shrink-0 text-3xs text-muted-foreground">
                  {turn.mode === "hold-release" ? gt`Hold to talk` : gt`Hands-free`}
                </span>
                <span
                  className="shrink-0 font-semibold tabular-nums text-foreground"
                  data-assistant-waterfall-total
                >
                  {recorded
                    ? gt`Dead air ${{ total: formatDebugMs(latency.deadAirMs) }}`
                    : gt`Dead air not recorded`}
                </span>
              </div>

              {!recorded ? (
                <div
                  role="img"
                  aria-label={gt`Dead air not recorded`}
                  data-waterfall-unrecorded
                  className="h-2.5 w-full rounded-sm border border-dashed border-border/70 bg-muted/40"
                />
              ) : barParts.length === 0 ? (
                <div
                  role="img"
                  aria-label={`${gt`Dead air ${{ total: formatDebugMs(0) }}`}: ${breakdown}`}
                  data-waterfall-zero-bar
                  className="h-2.5 w-1.5 rounded-sm bg-success"
                />
              ) : (
                <div
                  role="img"
                  aria-label={`${gt`Dead air ${{ total: formatDebugMs(latency.deadAirMs) }}`}: ${breakdown}`}
                  className="flex h-2.5 gap-0.5 overflow-hidden rounded-sm"
                  style={{ width: `${(latency.deadAirMs / scaleMs) * 100}%` }}
                >
                  {barParts.map((part) => {
                    const isSetting =
                      part.key === "wait1SilenceMs" && Boolean(latency.wait1IsSetting);
                    return (
                      <SharedTooltipTrigger
                        key={part.key}
                        label={`#${part.n} ${waitName(part.key)}${isSetting ? ` ${gt`(setting)`}` : ""} · ${formatDebugMs(part.ms)}`}
                        render={
                          <span
                            data-waterfall-wait={part.n}
                            data-waterfall-wait-setting={isSetting ? "true" : undefined}
                            className={`h-full min-w-0.5 ${part.color}${isSetting ? " opacity-80" : ""}`}
                            style={{
                              flexGrow: part.ms,
                              flexBasis: 0,
                              ...(isSetting ? SETTING_STRIPE_STYLE : {}),
                            }}
                          />
                        }
                      />
                    );
                  })}
                </div>
              )}

              <p
                data-waterfall-breakdown
                className="font-mono text-3xs tabular-nums text-muted-foreground"
              >
                {recorded ? breakdown : gt`Stage timings not recorded`}
              </p>

              {hasStageChips ? (
                <div
                  data-waterfall-stages
                  className="flex flex-wrap items-center gap-1 pt-0.5 tabular-nums"
                >
                  {latency.silenceTier ? (
                    <Badge
                      size="sm"
                      variant="outline"
                      data-waterfall-silence-tier={latency.silenceTier}
                    >
                      {latency.wait1SilenceMs !== null
                        ? `${silenceTierLabel(latency.silenceTier)} · ${formatDebugMs(latency.wait1SilenceMs)}${latency.wait1IsSetting ? ` ${gt`(setting)`}` : ""}`
                        : silenceTierLabel(latency.silenceTier)}
                    </Badge>
                  ) : null}

                  {latency.speculativePrep ? (
                    <Badge
                      size="sm"
                      variant={latency.speculativePrep.hit ? "success" : "secondary"}
                      data-waterfall-spec-prep={latency.speculativePrep.hit ? "hit" : "miss"}
                    >
                      {latency.speculativePrep.hit
                        ? latency.speculativePrep.savedMs !== null &&
                          latency.speculativePrep.savedMs !== undefined
                          ? gt`Prep ${{ trigger: formatDebugMs(latency.speculativePrep.triggerMs ?? 500) }} hit · saved ${{ saved: formatDebugMs(latency.speculativePrep.savedMs) }}`
                          : gt`Prep ${{ trigger: formatDebugMs(latency.speculativePrep.triggerMs ?? 500) }} hit`
                        : gt`Prep ${{ trigger: formatDebugMs(latency.speculativePrep.triggerMs ?? 500) }} miss`}
                    </Badge>
                  ) : null}

                  {latency.route ? (
                    <Badge
                      size="sm"
                      variant={routeVariant(latency.route)}
                      data-waterfall-route={latency.route}
                    >
                      {routeLabel(latency.route, latency.routeTtftMs)}
                    </Badge>
                  ) : null}

                  {ttsParts.length > 0 ? (
                    <Badge
                      size="sm"
                      variant="outline"
                      data-waterfall-tts={latency.tts?.engine ?? "queue"}
                    >
                      {ttsParts.join(" · ")}
                    </Badge>
                  ) : null}

                  {latency.tts?.sentencePreempted ? (
                    <Badge size="sm" variant="warning" data-waterfall-tts-preempted="true">
                      {gt`Preempted`}
                    </Badge>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })
      )}

      {!latencyWired && timed.length > 0 ? (
        <p className="text-3xs text-muted-foreground">
          {gt`Read from the voice state for now: Wait #4 also holds voice synth time, and Wait #1 shows the pause setting on hands-free turns.`}
        </p>
      ) : null}
    </div>
  );
}
