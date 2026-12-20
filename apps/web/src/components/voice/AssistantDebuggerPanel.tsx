// Fork-only: Assistant debugger panel: Live Activations, Screen Sight v2 telemetry, Latency Waterfall.
// Polls GET /api/screen-sight/v2/debug ONLY while open/mounted and cleans up immediately on close.
// Every number lives here, in local memory — never on the live screen or Voice Orb.
import { useGT } from "gt-react";
import {
  ActivityIcon,
  PanelBottomIcon,
  RefreshCwIcon,
  SquareArrowOutUpRightIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";

import {
  recordScreenSightDebugPoll,
  startAssistantDebugBridge,
} from "../../voice-mode/assistant/assistantDebugStore";
import {
  controlScreenSight,
  fetchScreenSightDebug,
} from "../../voice-mode/screenSight/screenSightApp";
import type {
  ScreenSightV2ControlAction,
  ScreenSightV2ControlResponse,
  ScreenSightV2DebugResponse,
  ScreenSightV2State,
} from "../../voice-mode/screenSight/screenSightBridge";
import { useVoiceModeStore } from "../../voice-mode/voiceModeStore";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  AssistantDebuggerActivationsTab,
  AssistantDebuggerActivationsToolbar,
  type ReadoutGateFilter,
} from "./AssistantDebuggerActivationsTab";
import { AssistantDebuggerScreenSightTab } from "./AssistantDebuggerScreenSightTab";
import { AssistantDebuggerWaterfallTab } from "./AssistantDebuggerWaterfallTab";

export const ASSISTANT_DEBUGGER_POLL_MS = 1_000;

// Starts with the app (read-only) so call turns before the debugger opens still show in it.
startAssistantDebugBridge();

type DebuggerTab = "activations" | "screen-sight" | "waterfall";
const TABS: ReadonlyArray<DebuggerTab> = ["activations", "screen-sight", "waterfall"];

function stateBadgeVariant(
  state: ScreenSightV2State | null,
): "info" | "warning" | "secondary" | "success" {
  if (state === "burst") return "info";
  if (state === "paused_private") return "warning";
  if (state === "ambient") return "success";
  return "secondary";
}

export interface AssistantDebuggerPanelProps {
  readonly onClose: () => void;
  /** "window" fills its own pop-out window; "inline" (default) sits inside the Voice Card. */
  readonly mode?: "inline" | "window";
  /** In its own window: closes the window and shows the debugger inside the Voice Card. */
  readonly onDock?: () => void;
  /** Inside the Voice Card: moves the debugger to its own window. */
  readonly onPopOut?: () => void;
  /** Override for deterministic browser tests (defaults to live bridge). */
  readonly fetchDebug?: () => Promise<ScreenSightV2DebugResponse | null>;
  /** Override for deterministic browser tests (defaults to live bridge). */
  readonly sendControl?: (
    action: ScreenSightV2ControlAction,
  ) => Promise<ScreenSightV2ControlResponse | null>;
  readonly pollIntervalMs?: number;
}

export function AssistantDebuggerPanel(props: AssistantDebuggerPanelProps) {
  const gt = useGT();
  const fetchDebug = props.fetchDebug ?? fetchScreenSightDebug;
  const sendControl = props.sendControl ?? controlScreenSight;
  const pollIntervalMs = props.pollIntervalMs ?? ASSISTANT_DEBUGGER_POLL_MS;
  const localGeminiAllowed = useVoiceModeStore((s) => s.settings.screenSightAllowLocalGemini);
  const idBase = useId();

  const [tab, setTab] = useState<DebuggerTab>("activations");
  const [readoutFilter, setReadoutFilter] = useState<ReadoutGateFilter>("all");
  const [snapshot, setSnapshot] = useState<ScreenSightV2DebugResponse | null>(null);
  const [status, setStatus] = useState<"loading" | "online" | "offline">("loading");
  const [busyAction, setBusyAction] = useState<ScreenSightV2ControlAction | null>(null);
  const mountedRef = useRef(true);
  const pollingRef = useRef(false);
  const tabRefs = useRef<Partial<Record<DebuggerTab, HTMLButtonElement | null>>>({});
  const scrollRef = useRef<HTMLElement | null>(null);

  const pollOnce = useStableCallback(async () => {
    if (pollingRef.current || !mountedRef.current) return;
    pollingRef.current = true;
    try {
      const next = await fetchDebug();
      if (!mountedRef.current) return;
      if (next) {
        setSnapshot(next);
        setStatus("online");
        recordScreenSightDebugPoll(next);
      } else {
        setSnapshot(null);
        setStatus("offline");
      }
    } finally {
      pollingRef.current = false;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls /api/screen-sight/v2/debug strictly while the debugger panel is mounted
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (cancelled) return;
      await pollOnce();
      if (cancelled || !mountedRef.current) return;
      timer = setTimeout(() => {
        timer = undefined;
        void tick();
      }, pollIntervalMs);
    };
    void tick();
    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
  }, [pollIntervalMs, pollOnce]);

  const handleControl = async (action: ScreenSightV2ControlAction) => {
    setBusyAction(action);
    try {
      await sendControl(action);
      await pollOnce();
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const stateLabel = (state: ScreenSightV2State | null): string => {
    if (state === "ambient") return gt`Ambient`;
    if (state === "burst") return gt`Burst`;
    if (state === "paused_private") return gt`Paused · Private`;
    if (state === "paused_user") return gt`Paused`;
    if (state === "off") return gt`Off`;
    return status === "loading" ? gt`Checking…` : gt`Offline`;
  };

  const tabLabel = (value: DebuggerTab): string => {
    if (value === "activations") return gt`Activations`;
    if (value === "screen-sight") return gt`Screen Sight`;
    return gt`Waterfall`;
  };

  const selectTab = (value: DebuggerTab, focus: boolean) => {
    if (value !== tab) scrollRef.current?.scrollTo({ top: 0 });
    setTab(value);
    if (focus) tabRefs.current[value]?.focus();
  };

  const windowed = props.mode === "window";

  const titleRow = (
    <div
      data-assistant-debugger-titlebar={windowed ? "" : undefined}
      className={cn(
        "flex items-center gap-1.5",
        // The bar moves the window. Its buttons stay clear of the native window buttons.
        windowed && [
          "drag-region h-10 shrink-0 px-3 wco:h-(--workspace-topbar-height) wco:pr-(--workspace-native-controls-inset)",
          COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        ],
      )}
    >
      <ActivityIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="font-semibold text-foreground">{gt`Assistant debugger`}</span>
      <Badge
        size="sm"
        variant={stateBadgeVariant(snapshot?.state ?? null)}
        data-assistant-debugger-state={snapshot?.state ?? status}
      >
        {stateLabel(snapshot?.state ?? null)}
      </Badge>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          data-assistant-debugger-refresh
          aria-label={gt`Refresh Screen Sight telemetry`}
          onClick={() => void pollOnce()}
        >
          <RefreshCwIcon aria-hidden className="size-3" />
        </Button>
        {windowed && props.onDock ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-assistant-debugger-dock
            onClick={props.onDock}
          >
            <PanelBottomIcon aria-hidden className="size-3" />
            {gt`Dock inside card`}
          </Button>
        ) : null}
        {!windowed && props.onPopOut ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            data-assistant-debugger-popout
            aria-label={gt`Pop out to window`}
            onClick={props.onPopOut}
          >
            <SquareArrowOutUpRightIcon aria-hidden className="size-3" />
          </Button>
        ) : null}
        {windowed ? null : (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            data-assistant-debugger-close
            aria-label={gt`Close assistant debugger`}
            onClick={props.onClose}
          >
            <XIcon aria-hidden className="size-3" />
          </Button>
        )}
      </span>
    </div>
  );

  const tabsAndToolbar = (
    <>
      <div
        role="tablist"
        aria-label={gt`Debugger views`}
        className="flex gap-0.5 rounded-md bg-input/40 p-0.5"
        onKeyDown={(event) => {
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          event.preventDefault();
          const step = event.key === "ArrowRight" ? 1 : -1;
          const next = TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length]!;
          selectTab(next, true);
        }}
      >
        {TABS.map((value) => (
          <button
            key={value}
            ref={(element) => {
              tabRefs.current[value] = element;
            }}
            type="button"
            role="tab"
            id={`${idBase}-tab-${value}`}
            aria-controls={`${idBase}-panel-${value}`}
            aria-selected={tab === value}
            tabIndex={tab === value ? 0 : -1}
            data-assistant-debugger-tab-button={value}
            onClick={() => selectTab(value, false)}
            className={cn(
              "min-w-0 flex-1 truncate rounded-sm px-1.5 py-0.5 font-medium focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              tab === value
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {tabLabel(value)}
          </button>
        ))}
      </div>
      {tab === "activations" ? (
        <AssistantDebuggerActivationsToolbar
          readoutFilter={readoutFilter}
          onReadoutFilterChange={setReadoutFilter}
        />
      ) : null}
    </>
  );

  // Every tab stays mounted (hidden when not shown) so open rows and polling survive a switch.
  const tabPanels = (
    <>
      <div
        role="tabpanel"
        id={`${idBase}-panel-activations`}
        aria-labelledby={`${idBase}-tab-activations`}
        hidden={tab !== "activations"}
      >
        <AssistantDebuggerActivationsTab
          readoutFilter={readoutFilter}
          onResetReadoutFilter={() => setReadoutFilter("all")}
        />
      </div>
      <div
        role="tabpanel"
        id={`${idBase}-panel-screen-sight`}
        aria-labelledby={`${idBase}-tab-screen-sight`}
        hidden={tab !== "screen-sight"}
      >
        <AssistantDebuggerScreenSightTab
          snapshot={snapshot}
          status={status}
          busyAction={busyAction}
          localGeminiAllowed={localGeminiAllowed}
          onControl={handleControl}
        />
      </div>
      <div
        role="tabpanel"
        id={`${idBase}-panel-waterfall`}
        aria-labelledby={`${idBase}-tab-waterfall`}
        hidden={tab !== "waterfall"}
      >
        <AssistantDebuggerWaterfallTab />
      </div>
    </>
  );

  if (windowed) {
    return (
      <section
        tabIndex={-1}
        role="region"
        aria-label={gt`Assistant debugger`}
        data-assistant-debugger="window"
        data-assistant-debugger-tab={tab}
        className="flex h-screen w-screen flex-col overflow-hidden bg-background text-xs leading-snug text-foreground focus-visible:outline-hidden"
      >
        <div data-assistant-debugger-pinned className="shrink-0 border-b border-border bg-muted/25">
          {titleRow}
          <div className="grid gap-2 px-3 pb-2">{tabsAndToolbar}</div>
        </div>
        <div
          ref={(element) => {
            scrollRef.current = element;
          }}
          className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5"
        >
          {tabPanels}
        </div>
      </section>
    );
  }

  return (
    <section
      ref={scrollRef}
      tabIndex={-1}
      role="region"
      aria-label={gt`Assistant debugger`}
      data-assistant-debugger
      data-assistant-debugger-tab={tab}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          props.onClose();
        }
      }}
      className="min-h-0 flex-1 overflow-y-auto border-t border-border bg-muted/25 px-3 py-2.5 text-2xs leading-snug focus-visible:outline-hidden"
    >
      {/* Header, tabs and the feed's count stay pinned while the tab below scrolls. */}
      <div
        data-assistant-debugger-pinned
        className="sticky -top-2.5 z-10 -mx-3 -mt-2.5 mb-2 bg-popover/95 backdrop-blur-md"
      >
        <div className="grid gap-2 bg-muted/25 px-3 pt-2.5 pb-2">
          {titleRow}
          {tabsAndToolbar}
        </div>
      </div>
      {tabPanels}
    </section>
  );
}
