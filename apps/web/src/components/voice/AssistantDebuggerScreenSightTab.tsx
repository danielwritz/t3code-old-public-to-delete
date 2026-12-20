// Fork-only: Screen Sight v2 & JEV Inspector tab of the Assistant debugger.
import { useGT } from "gt-react";
import { PauseIcon, PlayIcon, SquareIcon } from "lucide-react";

import { useScreenThreadStore } from "../../screenThread/screenThreadState";
import {
  type DebuggerActiveSurface,
  type ScreenSightCaptureMode,
  type ScreenSightDebugTelemetry,
  useAssistantDebugStore,
} from "../../voice-mode/assistant/assistantDebugStore";
import type {
  ScreenSightV2ControlAction,
  ScreenSightV2DebugResponse,
} from "../../voice-mode/screenSight/screenSightBridge";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

type ResolvedCaptureMode = ScreenSightCaptureMode | "standby" | "paused_user" | "off";

function formatDebugBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1_024) return `${Math.round(bytes)} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
  if (bytes < 1_024 * 1_024 * 1_024) return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
  return `${(bytes / (1_024 * 1_024 * 1_024)).toFixed(2)} GB`;
}

function formatBackend(backend: string): string {
  if (backend === "wgc") return "WGC";
  if (backend === "print_window") return "PrintWindow";
  return backend;
}

function validUnitScore(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : null;
}

function readOptionalCaptureMode(
  snapshot: ScreenSightV2DebugResponse,
): ScreenSightCaptureMode | null {
  const rawSnap = snapshot as unknown as Record<string, unknown>;
  const rawCap = snapshot.capture as unknown as Record<string, unknown>;
  const rawTrig = snapshot.trigger as unknown as Record<string, unknown>;
  const candidate = rawSnap.captureMode ?? rawCap.captureMode ?? rawTrig.captureMode;
  if (candidate === "ambient_still") return "ambient_still";
  if (candidate === "motion_burst") return "motion_burst";
  if (candidate === "cancel" || candidate === "cancelled") return "cancelled";
  if (candidate === "privacy_paused") return "privacy_paused";
  return null;
}

function extractJevDetails(
  scores: Readonly<Record<string, unknown>> | null,
  lastJevMs: number | null,
  telemetry: ScreenSightDebugTelemetry | null,
): {
  readonly refersToScreen: number | null;
  readonly needsMotionBurst: number | null;
  readonly jevMs: number | null;
  readonly extraScores: string | null;
} {
  const refersToScreen =
    validUnitScore(scores?.refersToScreen ?? scores?.refers_to_screen) ??
    validUnitScore(telemetry?.refersToScreen);
  const needsMotionBurst =
    validUnitScore(scores?.needsMotionBurst ?? scores?.needs_motion_burst) ??
    validUnitScore(telemetry?.needsMotionBurst);
  const jevMs =
    typeof lastJevMs === "number" && Number.isFinite(lastJevMs) && lastJevMs >= 0
      ? Math.round(lastJevMs)
      : (telemetry?.jevMs ?? null);

  const extraParts: string[] = [];
  if (scores) {
    const reserved = new Set([
      "refersToScreen",
      "refers_to_screen",
      "needsMotionBurst",
      "needs_motion_burst",
    ]);
    for (const [key, value] of Object.entries(scores)) {
      if (reserved.has(key) || extraParts.length >= 4) continue;
      if (typeof value === "number" && Number.isFinite(value)) {
        extraParts.push(`${key}=${value.toFixed(2)}`);
      } else if (typeof value === "string" || typeof value === "boolean") {
        extraParts.push(`${key}=${String(value)}`);
      }
    }
  }
  return {
    refersToScreen,
    needsMotionBurst,
    jevMs,
    extraScores: extraParts.length > 0 ? extraParts.join(" · ") : null,
  };
}

function resolveCaptureMode(
  snapshot: ScreenSightV2DebugResponse,
  jev: { readonly refersToScreen: number | null; readonly needsMotionBurst: number | null },
  telemetry: ScreenSightDebugTelemetry | null,
): ResolvedCaptureMode {
  if (snapshot.state === "paused_private") return "privacy_paused";
  if (snapshot.state === "off") return "off";
  if (snapshot.state === "paused_user") return "paused_user";
  const explicit = readOptionalCaptureMode(snapshot) ?? telemetry?.captureMode ?? null;
  if (explicit) return explicit;
  if (
    snapshot.state === "burst" ||
    (jev.needsMotionBurst !== null && jev.needsMotionBurst >= 0.45)
  ) {
    return "motion_burst";
  }
  if (jev.refersToScreen !== null && jev.refersToScreen < 0.3) return "cancelled";
  if (
    (jev.refersToScreen !== null && jev.refersToScreen >= 0.3) ||
    snapshot.trigger.lastTriggerTier !== "none"
  ) {
    return "ambient_still";
  }
  return "standby";
}

function normalizeUiaHint(
  hint: { readonly controlType: string; readonly name: string } | null | undefined,
): { readonly controlType: string; readonly name: string } | null {
  if (!hint) return null;
  const controlType = hint.controlType.trim();
  const name = hint.name.trim();
  return controlType || name ? { controlType, name } : null;
}

function captureModeVariant(
  mode: ResolvedCaptureMode,
): "success" | "info" | "warning" | "secondary" {
  if (mode === "ambient_still") return "success";
  if (mode === "motion_burst") return "info";
  if (mode === "privacy_paused") return "warning";
  return "secondary";
}

export function AssistantDebuggerScreenSightTab(props: {
  readonly snapshot: ScreenSightV2DebugResponse | null;
  readonly status: "loading" | "online" | "offline";
  readonly busyAction: ScreenSightV2ControlAction | null;
  readonly localGeminiAllowed: boolean;
  readonly onControl: (action: ScreenSightV2ControlAction) => Promise<void>;
}) {
  const gt = useGT();
  const { snapshot, status, busyAction, localGeminiAllowed } = props;
  const handleControl = props.onControl;
  const storeTelemetry = useAssistantDebugStore((s) => s.screenSightTelemetry);
  const screenCurrent = useScreenThreadStore((s) => s.current);
  const screenActiveSurface = useScreenThreadStore(
    (s) => (s as { activeSurface?: DebuggerActiveSurface | null }).activeSurface ?? null,
  );
  const activeSurface = screenActiveSurface ?? storeTelemetry?.activeSurface ?? null;

  const captureModeLabel = (mode: ResolvedCaptureMode): string => {
    if (mode === "ambient_still") return gt`1-Frame Still (<40ms)`;
    if (mode === "motion_burst") return gt`24 FPS Motion Burst`;
    if (mode === "cancelled") return gt`Cancelled (No Visual)`;
    if (mode === "privacy_paused") return gt`Privacy Paused`;
    if (mode === "paused_user") return gt`Paused`;
    if (mode === "off") return gt`Off`;
    return gt`Standby (Ambient)`;
  };

  const boardContextSection = (
    <DebugSection title={gt`Board context`}>
      {activeSurface ? (
        <>
          <div
            data-assistant-debugger-field="board-surface"
            className="col-span-2 flex min-w-0 items-center justify-between gap-2"
          >
            <span className="shrink-0 text-muted-foreground">{gt`Active view`}</span>
            <Badge
              size="sm"
              variant={activeSurface.kind === "design-area" ? "info" : "secondary"}
              data-board-surface-kind={activeSurface.kind}
            >
              {activeSurface.kind === "design-area" ? gt`Design Area` : gt`Tasks`}
            </Badge>
          </div>
          <DebugRow
            label={gt`Card`}
            value={
              activeSurface.cardTitle?.trim() ||
              (activeSurface.kind === "tasks" ? gt`Tasks queue` : gt`Untitled card`)
            }
            wide
            testId="board-card-title"
          />
          {activeSurface.ownerTitle?.trim() ? (
            <DebugRow
              label={gt`Owner`}
              value={activeSurface.ownerTitle.trim()}
              wide
              testId="board-card-owner"
            />
          ) : null}
          {activeSurface.activeView?.trim() ? (
            <DebugRow
              label={gt`Mode`}
              value={activeSurface.activeView.trim()}
              wide
              testId="board-card-view"
            />
          ) : null}
        </>
      ) : screenCurrent?.kind === "thread" ? (
        <DebugRow
          label={gt`Thread`}
          value={screenCurrent.title || gt`Untitled`}
          wide
          testId="board-surface"
        />
      ) : (
        <DebugRow
          label={gt`Surface`}
          value={gt`No Design Area card open`}
          wide
          muted
          testId="board-surface"
        />
      )}
    </DebugSection>
  );

  if (status === "loading" && !snapshot) {
    return (
      <div className="grid gap-2.5 tabular-nums">
        <p data-assistant-debugger-empty className="text-muted-foreground">
          {gt`Checking local Screen Sight v2 bridge…`}
        </p>
        {activeSurface ? boardContextSection : null}
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="grid gap-2.5 tabular-nums">
        <p data-assistant-debugger-empty className="text-muted-foreground">
          {gt`Screen Sight v2 offline or running v1 bridge.`}
        </p>
        {activeSurface ? boardContextSection : null}
      </div>
    );
  }

  const jev = extractJevDetails(
    snapshot.trigger.lastJevScores,
    snapshot.trigger.lastJevMs,
    storeTelemetry,
  );
  const captureMode = resolveCaptureMode(snapshot, jev, storeTelemetry);
  const uiaHint = normalizeUiaHint(snapshot.cursor.uiaHint ?? storeTelemetry?.uiaTarget);
  const uiaTarget = uiaHint
    ? uiaHint.controlType && uiaHint.name
      ? gt`Cursor over ${{ controlType: uiaHint.controlType }} "${{ name: uiaHint.name }}"`
      : uiaHint.name
        ? gt`Cursor over "${{ name: uiaHint.name }}"`
        : gt`Cursor over ${{ controlType: uiaHint.controlType }}`
    : null;

  return (
    <div className="grid gap-2.5 tabular-nums">
      {/* Capture mode pill + quick pause/resume/stop controls */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge
          size="sm"
          variant={captureModeVariant(captureMode)}
          data-screensight-capture-mode={captureMode}
        >
          {captureModeLabel(captureMode)}
        </Badge>
        {snapshot.state !== "off" ? (
          <span className="ml-auto flex flex-wrap items-center gap-1.5">
            {snapshot.state === "paused_user" ? (
              <Button
                type="button"
                size="micro"
                variant="outline"
                disabled={busyAction !== null}
                data-assistant-debugger-control="resume"
                onClick={() => void handleControl("resume")}
              >
                <PlayIcon aria-hidden className="size-2.5 fill-current" />
                {gt`Resume`}
              </Button>
            ) : snapshot.state !== "paused_private" ? (
              <Button
                type="button"
                size="micro"
                variant="outline"
                disabled={busyAction !== null}
                data-assistant-debugger-control="pause"
                onClick={() => void handleControl("pause")}
              >
                <PauseIcon aria-hidden className="size-2.5" />
                {gt`Pause`}
              </Button>
            ) : null}
            <Button
              type="button"
              size="micro"
              variant="destructive-outline"
              disabled={busyAction !== null}
              data-assistant-debugger-control="stop"
              onClick={() => void handleControl("stop")}
            >
              <SquareIcon aria-hidden className="size-2.5 fill-current" />
              {gt`Stop & wipe`}
            </Button>
          </span>
        ) : null}
      </div>

      {/* Active Design Area card / <board> context */}
      {boardContextSection}

      {/* Capture & RAM ring */}
      <DebugSection title={gt`Capture & RAM ring`}>
        <DebugRow
          label={gt`FPS`}
          value={gt`${{ actual: snapshot.capture.actualFps.toFixed(1) }} / ${{ target: snapshot.capture.targetFps.toFixed(1) }} fps`}
          testId="fps"
        />
        <DebugRow
          label={gt`Backend`}
          value={
            snapshot.capture.lastCaptureMs !== null
              ? `${formatBackend(snapshot.capture.backend)} · ${snapshot.capture.lastCaptureMs.toFixed(1)} ms`
              : formatBackend(snapshot.capture.backend)
          }
          testId="backend"
        />
        <DebugRow
          label={gt`Ambient ring`}
          value={`${snapshot.capture.ambientFrames} · ${formatDebugBytes(snapshot.capture.ambientBytes)}`}
          testId="ambient-ring"
        />
        <DebugRow
          label={gt`Burst ring`}
          value={`${snapshot.capture.burstFrames} · ${formatDebugBytes(snapshot.capture.burstBytes)}`}
          testId="burst-ring"
        />
        {snapshot.capture.targetWindowTitle ? (
          <DebugRow
            label={gt`Window`}
            value={
              snapshot.capture.targetMonitor
                ? `${snapshot.capture.targetWindowTitle} (${snapshot.capture.targetMonitor})`
                : snapshot.capture.targetWindowTitle
            }
            wide
            testId="window"
          />
        ) : null}
      </DebugSection>

      {/* Cursor & live Windows UIA target */}
      <DebugSection title={gt`Cursor & UIA target`}>
        <DebugRow
          label={gt`UIA target`}
          value={uiaTarget ?? gt`No UIA target`}
          wide
          muted={uiaTarget === null}
          testId="cursor-uia"
        />
        <DebugRow
          label={gt`Ring`}
          value={`${snapshot.cursor.sampleRateHz} Hz · ${snapshot.cursor.samplesInRing}`}
          testId="cursor-ring"
        />
        <DebugRow
          label={gt`Window XY`}
          value={
            snapshot.cursor.windowXY
              ? `(${Math.round(snapshot.cursor.windowXY[0])}, ${Math.round(snapshot.cursor.windowXY[1])})`
              : "-"
          }
          testId="cursor-xy"
        />
        <DebugRow
          label={gt`Dwell / speed`}
          value={`${snapshot.cursor.dwellMs} ms · ${snapshot.cursor.velocityPxS.toFixed(1)} px/s${snapshot.cursor.circling ? " · circling" : ""}`}
          wide
          testId="cursor-motion"
        />
      </DebugSection>

      {/* Trigger & JEV scores */}
      <DebugSection title={gt`Trigger & JEV`}>
        <DebugRow label={gt`Tier`} value={snapshot.trigger.lastTriggerTier} testId="trigger-tier" />
        <DebugRow
          label={gt`Tier 0 / JEV`}
          value={`${snapshot.trigger.tier0LatencyMs !== null ? `${snapshot.trigger.tier0LatencyMs.toFixed(1)} ms` : gt`not recorded`} / ${jev.jevMs !== null ? `${jev.jevMs} ms` : gt`not recorded`}`}
          testId="trigger-latency"
        />
        <JevScoreRow
          label="refersToScreen"
          score={jev.refersToScreen}
          emptyLabel={gt`not recorded`}
          testId="jev-refers-to-screen"
        />
        <JevScoreRow
          label="needsMotionBurst"
          score={jev.needsMotionBurst}
          emptyLabel={gt`not recorded`}
          testId="jev-needs-motion"
        />
        <DebugRow
          label={gt`JEV ms`}
          value={jev.jevMs !== null ? `${jev.jevMs} ms` : gt`not recorded`}
          muted={jev.jevMs === null}
          testId="jev-ms"
        />
        {snapshot.trigger.lastTriggerReason ? (
          <DebugRow
            label={gt`Reason`}
            value={snapshot.trigger.lastTriggerReason}
            wide
            testId="trigger-reason"
          />
        ) : null}
        {jev.extraScores ? (
          <DebugRow label={gt`Other scores`} value={jev.extraScores} wide testId="jev-scores" />
        ) : null}
        {snapshot.trigger.lastUtterance ? (
          <DebugRow
            label={gt`Utterance`}
            value={`gen ${snapshot.trigger.lastUtterance.generation} · rev ${snapshot.trigger.lastUtterance.revision}`}
            wide
            testId="utterance"
          />
        ) : null}
      </DebugSection>

      {/* Privacy & guards */}
      <DebugSection title={gt`Privacy & guards`}>
        <DebugRow
          label={gt`JEV API (daemon)`}
          value={snapshot.privacy.allowJevApi ? gt`On` : gt`Off`}
          testId="privacy-jev"
        />
        <DebugRow
          label={gt`Gemini threads`}
          value={
            snapshot.privacy.allowLocalGemini && localGeminiAllowed
              ? gt`On`
              : !localGeminiAllowed
                ? gt`Off (client)`
                : gt`Off (daemon)`
          }
          testId="privacy-gemini"
        />
        <DebugRow
          label={gt`Password hook`}
          value={snapshot.privacy.winEventHookActive ? gt`Active` : gt`Off`}
          testId="privacy-hook"
        />
        <DebugRow
          label={gt`Blocked`}
          value={String(snapshot.privacy.blockedCount)}
          testId="privacy-blocked"
        />
        {snapshot.pausedReason || snapshot.privacy.lastBlockedBy ? (
          <DebugRow
            label={gt`Last block`}
            value={snapshot.pausedReason ?? snapshot.privacy.lastBlockedBy ?? ""}
            wide
            testId="privacy-reason"
          />
        ) : null}
      </DebugSection>

      {/* Paper trail */}
      <DebugSection title={gt`Paper trail`}>
        <DebugRow
          label={gt`Refs`}
          value={`${snapshot.paperTrail.refCount} · ${snapshot.paperTrail.retentionHours} h`}
          testId="trail-refs"
        />
        <DebugRow
          label={gt`Disk`}
          value={`${formatDebugBytes(snapshot.paperTrail.usedBytes)} / ${formatDebugBytes(snapshot.paperTrail.maxBytes)}`}
          testId="trail-disk"
        />
        {snapshot.recentRefs.length > 0 ? (
          <div className="col-span-2 grid gap-0.5 pt-0.5" data-assistant-debugger-recent-refs>
            {snapshot.recentRefs.slice(0, 3).map((ref) => (
              <div
                key={ref.refId}
                className="flex items-center justify-between gap-2 text-muted-foreground"
              >
                <span className="min-w-0 truncate">{ref.windowTitle ?? ref.refId}</span>
                <span className="shrink-0 font-mono text-3xs">{ref.clipMp4Status ?? "-"}</span>
              </div>
            ))}
          </div>
        ) : null}
      </DebugSection>
    </div>
  );
}

function JevScoreRow(props: {
  readonly label: string;
  readonly score: number | null;
  readonly emptyLabel: string;
  readonly testId: string;
}) {
  const pct = props.score !== null ? Math.round(props.score * 100) : 0;
  return (
    <div
      data-assistant-debugger-field={props.testId}
      className="col-span-2 flex min-w-0 items-center justify-between gap-2"
    >
      <span className="shrink-0 font-mono text-3xs text-muted-foreground">{props.label}</span>
      {props.score !== null ? (
        <span className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className="h-1.5 w-16 overflow-hidden rounded-full bg-input/60">
            <span className="block h-full rounded-full bg-success" style={{ width: `${pct}%` }} />
          </span>
          <span className="w-8 text-right font-mono font-medium text-foreground">
            {props.score.toFixed(2)}
          </span>
        </span>
      ) : (
        <span className="font-mono text-3xs text-muted-foreground">{props.emptyLabel}</span>
      )}
    </div>
  );
}

function DebugSection(props: { readonly title: string; readonly children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-1 border-t border-border/60 pt-1.5">
      <div className="col-span-2 text-3xs font-semibold uppercase tracking-wide text-muted-foreground">
        {props.title}
      </div>
      {props.children}
    </div>
  );
}

function DebugRow(props: {
  readonly label: string;
  readonly value: string;
  readonly wide?: boolean;
  readonly muted?: boolean;
  readonly testId: string;
}) {
  return (
    <div
      data-assistant-debugger-field={props.testId}
      className={
        props.wide
          ? "col-span-2 flex min-w-0 items-baseline justify-between gap-2"
          : "flex min-w-0 items-baseline justify-between gap-1.5"
      }
    >
      <span className="shrink-0 text-muted-foreground">{props.label}</span>
      <span
        className={
          props.muted
            ? "min-w-0 truncate text-muted-foreground"
            : "min-w-0 truncate font-medium text-foreground"
        }
      >
        {props.value}
      </span>
    </div>
  );
}
