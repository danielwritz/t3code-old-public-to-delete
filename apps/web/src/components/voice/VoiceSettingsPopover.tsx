// Fork-only: inline Voice Mode settings popover (input route, VAD/PTT, TTS engine/model/voice,
// free local Kokoro voices, per-thread voice assignment, ElevenLabs key setup, and live voice
// audition).
import { getCloudSpeechKeys, getSpeechSynthesisModels } from "@t3tools/client-runtime/voice-input";
import {
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type EnvironmentId,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { KeyRoundIcon, PlayIcon, RefreshCwIcon, SlidersHorizontalIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { useServerConfigs } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { usePreparedConnection } from "../../state/session";
import {
  DEFAULT_ELEVENLABS_VOICE_MODEL,
  useVoiceModeStore,
  type VoiceCaptureMode,
  type VoiceInputMode,
  type VoiceReplyStyle,
  type VoiceTriageOrder,
  type VoiceTtsProvider,
  type VoiceVadSensitivity,
} from "../../voice-mode/voiceModeStore";
import {
  KOKORO_VOICES,
  probeLocalKokoroTts,
  type LocalKokoroStatus,
} from "../../voice-mode/localKokoroTts";
import {
  supportsCallHelper,
  supportsFastConversation,
} from "../../voice-mode/assistant/voiceFastSupport";
import { CallRecordingSetting } from "../../voice-mode/recording/CallRecordingSetting";
import { prefersLocalKokoro, voiceNarrationQueue } from "../../voice-mode/voiceNarrationQueue";
import { ReadAloudKeyDialog } from "../settings/ReadAloudKeyDialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { OrbPalettePicker, OrbShapePicker } from "./VoiceOrbPickers";

const SPEEDS = [0.75, 1, 1.05, 1.25, 1.5] as const;

export function VoiceSettingsPopover(props: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadKey: string | null;
  readonly activeThreadTitle: string | null;
  readonly directAudioSupported: boolean;
  readonly directAudioLabel: string | null;
  /** Optional probe override for deterministic tests without mocking modules. */
  readonly probeKokoro?: (options?: {
    readonly signal?: AbortSignal;
  }) => Promise<LocalKokoroStatus>;
}) {
  const gt = useGT();
  const silencePresets = [
    { ms: 1000, label: gt`Fast (1.0s)` },
    { ms: 1500, label: gt`Normal (1.5s)` },
    { ms: 2200, label: gt`Relaxed (2.2s)` },
    { ms: 3000, label: gt`Patient (3.0s)` },
  ] as const;
  const settings = useVoiceModeStore((s) => s.settings);
  const updateSettings = useVoiceModeStore((s) => s.updateSettings);
  const setThreadVoice = useVoiceModeStore((s) => s.setThreadVoice);

  const [open, setOpen] = useState(false);
  const [keyDialogOpen, setKeyDialogOpen] = useState(false);
  const [elevenLabsConfigured, setElevenLabsConfigured] = useState<boolean | null>(null);
  const [catalogState, setCatalogState] = useState<{
    readonly provider: "local" | "elevenlabs";
    readonly data: SpeechSynthesisCatalog;
  } | null>(null);
  const [systemVoices, setSystemVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [kokoroStatus, setKokoroStatus] = useState<LocalKokoroStatus>({
    available: false,
    loading: false,
  });
  const [kokoroProbing, setKokoroProbing] = useState(false);
  const [kokoroProbedOnce, setKokoroProbedOnce] = useState(false);
  const kokoroProbeAbortRef = useRef<AbortController | null>(null);
  const readAloudProvider = useClientSettings((s) => s.readAloud.provider);
  const kokoroAvailable = kokoroStatus.available;
  const probeKokoroFn = props.probeKokoro ?? probeLocalKokoroTts;

  const handleReprobeKokoro = () => {
    kokoroProbeAbortRef.current?.abort();
    const abort = new AbortController();
    kokoroProbeAbortRef.current = abort;
    setKokoroProbing(true);
    void probeKokoroFn({ signal: abort.signal }).then(
      (status) => {
        if (abort.signal.aborted) return;
        setKokoroStatus(status);
        setKokoroProbedOnce(true);
        setKokoroProbing(false);
        voiceNarrationQueue.setEnvironmentCapabilities({
          localKokoroAvailable: status.available,
        });
      },
      () => {
        if (abort.signal.aborted) return;
        setKokoroStatus({ available: false, loading: false });
        setKokoroProbedOnce(true);
        setKokoroProbing(false);
        voiceNarrationQueue.setEnvironmentCapabilities({ localKokoroAvailable: false });
      },
    );
  };

  const environment = useEnvironment(props.environmentId);
  const serverConfig = useServerConfigs().get(props.environmentId);
  const fastConversationSupported = supportsFastConversation(serverConfig);
  const callHelperSupported = supportsCallHelper(serverConfig);
  const prepared = Option.getOrNull(usePreparedConnection(props.environmentId));

  // The same choice the narration queue makes, so the voices shown are the ones that will speak.
  const kokoroActive = prefersLocalKokoro({
    preferredProvider: settings.ttsProvider,
    preferredModel: settings.ttsModel,
    localKokoroAvailable: kokoroAvailable,
    readAloudProvider,
  });

  const effectiveCatalogProvider = kokoroActive
    ? null
    : settings.ttsProvider === "elevenlabs" || settings.ttsProvider === "local"
      ? settings.ttsProvider
      : settings.ttsProvider === "auto" && elevenLabsConfigured
        ? "elevenlabs"
        : settings.ttsProvider === "auto"
          ? "local"
          : null;

  const catalog =
    effectiveCatalogProvider && catalogState?.provider === effectiveCatalogProvider
      ? catalogState.data
      : EMPTY_SPEECH_SYNTHESIS_CATALOG;

  // Load system voices when popover opens.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads browser speechSynthesis voices when settings popover opens
  useEffect(() => {
    if (!open || typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const refresh = () => setSystemVoices(window.speechSynthesis.getVoices());
    refresh();
    window.speechSynthesis.addEventListener("voiceschanged", refresh);
    return () => window.speechSynthesis.removeEventListener("voiceschanged", refresh);
  }, [open]);

  // Ask the local voice server whether free Kokoro is ready each time the popover opens.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes the local Kokoro voice server while the settings popover is open
  useEffect(() => {
    if (!open) {
      kokoroProbeAbortRef.current?.abort();
      kokoroProbeAbortRef.current = null;
      return;
    }
    kokoroProbeAbortRef.current?.abort();
    const abort = new AbortController();
    kokoroProbeAbortRef.current = abort;
    void probeKokoroFn({ signal: abort.signal }).then(
      (status) => {
        if (abort.signal.aborted) return;
        setKokoroStatus(status);
        setKokoroProbedOnce(true);
        setKokoroProbing(false);
        voiceNarrationQueue.setEnvironmentCapabilities({
          localKokoroAvailable: status.available,
        });
      },
      () => {
        if (abort.signal.aborted) return;
        setKokoroStatus({ available: false, loading: false });
        setKokoroProbedOnce(true);
        setKokoroProbing(false);
        voiceNarrationQueue.setEnvironmentCapabilities({ localKokoroAvailable: false });
      },
    );
    return () => {
      abort.abort();
      if (kokoroProbeAbortRef.current === abort) kokoroProbeAbortRef.current = null;
    };
  }, [open, probeKokoroFn]);

  // Check ElevenLabs key presence when popover opens.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches stock T3 speech key status while settings popover is open
  useEffect(() => {
    if (!open || !prepared) return;
    const abort = new AbortController();
    void runEnvironmentSpeech(getCloudSpeechKeys(prepared), { signal: abort.signal }).then(
      (keys) => {
        if (!abort.signal.aborted) {
          const configured = keys.elevenlabs === true;
          setElevenLabsConfigured(configured);
          voiceNarrationQueue.setEnvironmentCapabilities({ elevenLabsKeyAvailable: configured });
        }
      },
      () => {},
    );
    return () => abort.abort();
  }, [open, prepared]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads speech model and voice list from T3 server when provider changes
  useEffect(() => {
    if (!open || !prepared || !effectiveCatalogProvider) return;
    const abort = new AbortController();
    void runEnvironmentSpeech(getSpeechSynthesisModels(prepared, effectiveCatalogProvider), {
      signal: abort.signal,
    }).then(
      (result) => {
        if (!abort.signal.aborted) {
          setCatalogState({ provider: effectiveCatalogProvider, data: result });
          if (effectiveCatalogProvider === "local") {
            voiceNarrationQueue.setEnvironmentCapabilities({ localCatalog: result });
          } else {
            voiceNarrationQueue.setEnvironmentCapabilities({ elevenLabsCatalog: result });
          }
        }
      },
      () => {
        if (!abort.signal.aborted) {
          setCatalogState({
            provider: effectiveCatalogProvider,
            data: EMPTY_SPEECH_SYNTHESIS_CATALOG,
          });
        }
      },
    );
    return () => abort.abort();
  }, [open, prepared, effectiveCatalogProvider]);

  const activeModelId =
    settings.ttsModel ||
    (effectiveCatalogProvider === "elevenlabs"
      ? DEFAULT_ELEVENLABS_VOICE_MODEL
      : catalog.defaultModel);
  const activeModelEntry =
    catalog.models.find((entry) => entry.id === activeModelId) ?? catalog.models[0];

  const availableVoices: ReadonlyArray<{ readonly id: string; readonly name: string }> =
    kokoroActive
      ? KOKORO_VOICES
      : settings.ttsProvider === "system" || !effectiveCatalogProvider
        ? systemVoices.map((v) => ({ id: v.voiceURI, name: v.name }))
        : (activeModelEntry?.voices ?? []).map((id) => ({
            id,
            name: activeModelEntry?.voiceNames?.[id] ?? id,
          }));

  const currentThreadVoice = props.activeThreadKey
    ? (settings.perThreadVoice[props.activeThreadKey]?.voiceId ?? "__default__")
    : "__default__";

  const inputModeLabels: Record<VoiceInputMode, string> = {
    auto: gt`Auto (Direct on Neon/Astra, T3 STT else)`,
    "direct-audio": gt`Direct provider audio (Neon / Astra)`,
    stt: gt`Transcript (T3 Local / Cloud STT)`,
  };
  const captureModeLabels: Record<VoiceCaptureMode, string> = {
    "hands-free": gt`Hands-free`,
    "push-to-talk": gt`Push to talk`,
  };
  const sensitivityLabels: Record<VoiceVadSensitivity, string> = {
    high: gt`High (quiet room)`,
    normal: gt`Normal`,
    low: gt`Low (noisy room)`,
  };
  const ttsProviderLabels: Record<VoiceTtsProvider, string> = {
    auto: gt`Auto (best ready)`,
    local: gt`Local TTS (free)`,
    elevenlabs: gt`ElevenLabs`,
    system: gt`System voice`,
  };
  const replyStyleLabels: Record<VoiceReplyStyle, string> = {
    brief: gt`Brief (1–3 sentences)`,
    normal: gt`Normal (short paragraph)`,
    off: gt`Off (full replies)`,
  };
  const triageOrderLabels: Record<VoiceTriageOrder, string> = {
    leverage: gt`Leverage (highest impact)`,
    "quick-wins": gt`Quick wins (fastest first)`,
    oldest: gt`Oldest waiting first`,
  };
  const hasInstalledLocalModel =
    effectiveCatalogProvider === "local" &&
    catalog.models.some((model) => model.install?.state === "installed");
  const liveTtsEngine: {
    readonly id: "kokoro" | "elevenlabs" | "local-tts" | "system";
    readonly label: string;
    readonly variant: "success" | "info" | "warning";
  } = kokoroActive
    ? { id: "kokoro", label: gt`Kokoro Local`, variant: "success" }
    : settings.ttsProvider === "elevenlabs" ||
        (settings.ttsProvider === "auto" &&
          (readAloudProvider === "elevenlabs" ||
            (elevenLabsConfigured === true && readAloudProvider !== "local")))
      ? { id: "elevenlabs", label: gt`ElevenLabs`, variant: "info" }
      : hasInstalledLocalModel
        ? { id: "local-tts", label: gt`Local TTS`, variant: "success" }
        : { id: "system", label: gt`System Voice`, variant: "warning" };
  const kokoroReadyButBypassed = kokoroAvailable && !kokoroActive;
  const ttsStatusNote = kokoroStatus.loading
    ? gt`Kokoro Local is warming up on your GPU. Re-check in a moment.`
    : kokoroReadyButBypassed
      ? gt`Kokoro Local is ready, but current voice settings bypass it.`
      : kokoroProbedOnce && !kokoroAvailable && liveTtsEngine.id === "system"
        ? gt`Kokoro Local (:8879) not reached. Using System Voice.`
        : null;
  const silenceLabel =
    silencePresets.find((preset) => preset.ms === settings.silenceMs)?.label ??
    `${(settings.silenceMs / 1000).toFixed(2)}s`;
  const activeVoiceLabel = settings.ttsVoice
    ? (availableVoices.find((v) => v.id === settings.ttsVoice)?.name ?? settings.ttsVoice)
    : gt`Auto: a new voice for each call`;
  const currentThreadVoiceLabel =
    currentThreadVoice === "__default__"
      ? gt`Use default voice`
      : (availableVoices.find((v) => v.id === currentThreadVoice)?.name ??
        (props.activeThreadKey
          ? settings.perThreadVoice[props.activeThreadKey]?.voiceName
          : undefined) ??
        currentThreadVoice);

  const handleAudition = () => {
    if (!props.activeThreadKey) return;
    voiceNarrationQueue.enqueue({
      threadKey: props.activeThreadKey,
      threadTitle: props.activeThreadTitle ?? gt`Voice`,
      environmentId: props.environmentId,
      text: gt`Voice mode is connected and ready.`,
      priority: "high",
      announceSpeaker: false,
    });
  };

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Voice mode settings`}
                  data-voice-settings-trigger
                />
              }
            />
          }
          label={gt`Voice mode settings`}
        >
          <SlidersHorizontalIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>

        <PopoverPopup
          side="top"
          align="end"
          width="md"
          padding="compact"
          className="max-h-[75vh] overflow-y-auto"
        >
          <div className="grid gap-3 px-1 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-foreground">{gt`Voice mode settings`}</span>
              {props.activeThreadKey ? (
                <Button type="button" size="micro" variant="outline" onClick={handleAudition}>
                  <PlayIcon aria-hidden className="size-2.5 fill-current" />
                  {gt`Test voice`}
                </Button>
              ) : null}
            </div>

            {/* Voice Speed & Clarity */}
            <div
              data-voice-speed-clarity=""
              className="grid gap-2.5 rounded-md border border-border/60 bg-muted/25 p-2.5"
            >
              <span className="font-semibold text-foreground">{gt`Voice speed & clarity`}</span>

              {/* Live TTS engine status + 1-click re-probe */}
              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="text-muted-foreground">{gt`Active voice`}</span>
                    <Badge
                      variant={liveTtsEngine.variant}
                      size="sm"
                      data-voice-tts-status={liveTtsEngine.id}
                      {...(kokoroActive ? { "data-voice-kokoro-badge": "" } : {})}
                    >
                      {liveTtsEngine.label}
                    </Badge>
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {kokoroReadyButBypassed ? (
                      <Button
                        type="button"
                        size="micro"
                        variant="outline"
                        data-voice-use-kokoro=""
                        onClick={() =>
                          updateSettings({ ttsProvider: "local", ttsModel: "", ttsVoice: "" })
                        }
                      >
                        {gt`Use Kokoro`}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="micro"
                      variant="ghost-muted"
                      aria-label={gt`Re-check local Kokoro voice`}
                      data-voice-tts-reprobe=""
                      disabled={kokoroProbing}
                      onClick={handleReprobeKokoro}
                    >
                      <RefreshCwIcon
                        aria-hidden
                        className={`size-2.5${kokoroProbing ? " animate-spin" : ""}`}
                      />
                      {kokoroProbing ? gt`Checking…` : gt`Re-check`}
                    </Button>
                  </div>
                </div>
                {ttsStatusNote ? (
                  <p data-voice-tts-status-note="" className="leading-snug text-muted-foreground">
                    {ttsStatusNote}
                  </p>
                ) : null}
              </div>

              <ToggleRow
                label={gt`Voice loudness boost`}
                description={gt`Keeps speech clear and even over game or browser sound`}
                checked={settings.voiceLoudnessBoost}
                onCheckedChange={(checked) => updateSettings({ voiceLoudnessBoost: checked })}
              />

              <ToggleRow
                label={gt`Adaptive pause timing`}
                description={gt`Sends short commands faster (0.9 s) and waits longer mid-thought`}
                checked={settings.adaptiveEndpointing}
                onCheckedChange={(checked) => updateSettings({ adaptiveEndpointing: checked })}
              />

              <ToggleRow
                label={gt`Auto-pause while typing / Wispr Flow`}
                description={gt`Pauses voice mic while typing or dictating in a card note`}
                checked={settings.autoPauseForTyping}
                onCheckedChange={(checked) => updateSettings({ autoPauseForTyping: checked })}
              />

              <div className="grid gap-1">
                <span className="text-muted-foreground">{gt`Tasks triage order`}</span>
                <Select
                  value={settings.triageDefaultOrder}
                  onValueChange={(value) => {
                    if (value) updateSettings({ triageDefaultOrder: value as VoiceTriageOrder });
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={gt`Tasks triage order`}
                    data-voice-triage-order=""
                  >
                    <SelectValue>{triageOrderLabels[settings.triageDefaultOrder]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="leverage">{triageOrderLabels.leverage}</SelectItem>
                    <SelectItem value="quick-wins">{triageOrderLabels["quick-wins"]}</SelectItem>
                    <SelectItem value="oldest">{triageOrderLabels.oldest}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            </div>

            <Separator />

            {/* Voice input route */}
            <div className="grid gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">{gt`Voice input`}</span>
                {props.directAudioSupported ? (
                  <Badge variant="success" size="sm">
                    {props.directAudioLabel ?? gt`Direct audio`}
                  </Badge>
                ) : (
                  <Badge variant="secondary" size="sm">
                    {gt`T3 transcription`}
                  </Badge>
                )}
              </div>
              <Select
                value={settings.inputMode}
                onValueChange={(value) => {
                  if (value) updateSettings({ inputMode: value as VoiceInputMode });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Voice input route`}>
                  <SelectValue>{inputModeLabels[settings.inputMode]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="auto">{inputModeLabels.auto}</SelectItem>
                  <SelectItem value="direct-audio">{inputModeLabels["direct-audio"]}</SelectItem>
                  <SelectItem value="stt">{inputModeLabels.stt}</SelectItem>
                </SelectPopup>
              </Select>
              {props.directAudioSupported && settings.inputMode !== "stt" ? (
                <p data-voice-direct-audio-stt-note="" className="text-muted-foreground">
                  {gt`Each clip also gets one speech-to-text call for its transcript. With no local speech model, a saved cloud key is used and may be billed.`}
                </p>
              ) : null}
            </div>

            {/* Capture mode & VAD */}
            <div className="grid grid-cols-2 gap-2">
              <div className="grid min-w-0 gap-1">
                <span className="text-muted-foreground">{gt`Mic mode`}</span>
                <Select
                  value={settings.captureMode}
                  onValueChange={(value) => {
                    if (value) updateSettings({ captureMode: value as VoiceCaptureMode });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Mic capture mode`}>
                    <SelectValue>{captureModeLabels[settings.captureMode]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="hands-free">{captureModeLabels["hands-free"]}</SelectItem>
                    <SelectItem value="push-to-talk">
                      {captureModeLabels["push-to-talk"]}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
              <div className="grid min-w-0 gap-1">
                <span className="text-muted-foreground">{gt`Pause before send`}</span>
                <Select
                  value={String(settings.silenceMs)}
                  onValueChange={(value) => {
                    if (value) updateSettings({ silenceMs: Number(value) });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Pause before send`}>
                    <SelectValue>{silenceLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {silencePresets.map((preset) => (
                      <SelectItem key={preset.ms} value={String(preset.ms)}>
                        {preset.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </div>

            {settings.captureMode === "hands-free" ? (
              <ToggleRow
                label={gt`Stitch pauses`}
                description={gt`Combines back-to-back clips when you pause mid-thought`}
                checked={settings.stitchPauses}
                onCheckedChange={(checked) => updateSettings({ stitchPauses: checked })}
              />
            ) : null}

            {settings.captureMode === "hands-free" ? (
              <div className="grid gap-1">
                <span className="text-muted-foreground">{gt`Mic sensitivity`}</span>
                <Select
                  value={settings.vadSensitivity}
                  onValueChange={(value) => {
                    if (value) updateSettings({ vadSensitivity: value as VoiceVadSensitivity });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Mic sensitivity`}>
                    <SelectValue>{sensitivityLabels[settings.vadSensitivity]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="high">{sensitivityLabels.high}</SelectItem>
                    <SelectItem value="normal">{sensitivityLabels.normal}</SelectItem>
                    <SelectItem value="low">{sensitivityLabels.low}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            <Separator />

            {/* Narration TTS engine */}
            <div className="grid gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="font-medium text-foreground">{gt`Narration voice`}</span>
                  {kokoroActive ? (
                    <Badge variant="success" size="sm">
                      {gt`Local Kokoro (free)`}
                    </Badge>
                  ) : null}
                </span>
                {environment ? (
                  <Button
                    type="button"
                    size="micro"
                    variant="ghost-muted"
                    onClick={() => setKeyDialogOpen(true)}
                  >
                    <KeyRoundIcon aria-hidden className="size-3" />
                    {elevenLabsConfigured ? gt`ElevenLabs key` : gt`Add ElevenLabs key`}
                  </Button>
                ) : null}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <Select
                  value={settings.ttsProvider}
                  onValueChange={(value) => {
                    if (value) {
                      updateSettings({
                        ttsProvider: value as VoiceTtsProvider,
                        ttsModel: "",
                        ttsVoice: "",
                      });
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Narration engine`}>
                    <SelectValue>{ttsProviderLabels[settings.ttsProvider]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="auto">{ttsProviderLabels.auto}</SelectItem>
                    <SelectItem value="local">{ttsProviderLabels.local}</SelectItem>
                    <SelectItem value="elevenlabs">{ttsProviderLabels.elevenlabs}</SelectItem>
                    <SelectItem value="system">{ttsProviderLabels.system}</SelectItem>
                  </SelectPopup>
                </Select>

                <Select
                  value={String(settings.ttsSpeed)}
                  onValueChange={(value) => {
                    if (value) updateSettings({ ttsSpeed: Number(value) });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Narration speed`}>
                    <SelectValue>{settings.ttsSpeed}×</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {SPEEDS.map((speed) => (
                      <SelectItem key={speed} value={String(speed)}>
                        {speed}×
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              {catalog.models.length > 0 ? (
                <Select
                  value={activeModelId || catalog.models[0]!.id}
                  onValueChange={(value) => {
                    if (value) updateSettings({ ttsModel: value });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Narration model`}>
                    <SelectValue>{activeModelEntry?.name ?? activeModelId}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {catalog.models.map((entry) => (
                      <SelectItem key={entry.id} value={entry.id}>
                        {entry.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}

              {availableVoices.length > 0 ? (
                <Select
                  value={settings.ttsVoice || "__auto__"}
                  onValueChange={(value) => {
                    if (value) {
                      updateSettings({ ttsVoice: value === "__auto__" ? "" : value });
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Default voice`}>
                    <SelectValue>{activeVoiceLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="__auto__">{gt`Auto: a new voice for each call`}</SelectItem>
                    {availableVoices.slice(0, 40).map((voice) => (
                      <SelectItem key={voice.id} value={voice.id}>
                        {voice.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}

              {props.activeThreadKey && availableVoices.length > 0 ? (
                <div className="grid gap-1 pt-0.5">
                  <span className="truncate text-muted-foreground">
                    {gt`Voice for "${{ title: props.activeThreadTitle ?? gt`this thread` }}"`}
                  </span>
                  <Select
                    value={currentThreadVoice}
                    onValueChange={(value) => {
                      if (!props.activeThreadKey || !value) return;
                      if (value === "__default__") {
                        setThreadVoice(props.activeThreadKey, null);
                      } else {
                        const match = availableVoices.find((v) => v.id === value);
                        setThreadVoice(props.activeThreadKey, {
                          voiceId: value,
                          ...(match ? { voiceName: match.name } : {}),
                        });
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Voice for current thread`}>
                      <SelectValue>{currentThreadVoiceLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__default__">{gt`Use default voice`}</SelectItem>
                      {availableVoices.slice(0, 40).map((voice) => (
                        <SelectItem key={voice.id} value={voice.id}>
                          {voice.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>

            <Separator />

            <ThreadOrbAppearanceRow
              threadKey={props.activeThreadKey}
              threadTitle={props.activeThreadTitle}
            />

            <Separator />

            {/* Behavior toggles */}
            <div className="grid gap-2">
              <ToggleRow
                label={gt`Speak up when background work is ready`}
                checked={settings.proactiveAnnouncements}
                onCheckedChange={(checked) => updateSettings({ proactiveAnnouncements: checked })}
              />
              <ToggleRow
                label={gt`Whisper thinking aloud while agent thinks`}
                checked={settings.whisperThinking}
                onCheckedChange={(checked) => updateSettings({ whisperThinking: checked })}
              />
              <ToggleRow
                label={gt`Interrupt agent when I start talking`}
                checked={settings.bargeInEnabled}
                onCheckedChange={(checked) => updateSettings({ bargeInEnabled: checked })}
              />
              <div className="grid gap-1">
                <span className="text-muted-foreground">{gt`Spoken reply length`}</span>
                <Select
                  value={settings.replyStyle}
                  onValueChange={(value) => {
                    if (value) updateSettings({ replyStyle: value as VoiceReplyStyle });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Spoken reply length`}>
                    <SelectValue>{replyStyleLabels[settings.replyStyle]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="brief">{replyStyleLabels.brief}</SelectItem>
                    <SelectItem value="normal">{replyStyleLabels.normal}</SelectItem>
                    <SelectItem value="off">{replyStyleLabels.off}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
              {fastConversationSupported ? (
                <ToggleRow
                  label={gt`Fast conversation (beta)`}
                  description={gt`Claude Haiku answers in the call with your Claude sign-in. Work still goes to the thread.`}
                  checked={settings.fastConversation}
                  onCheckedChange={(checked) => updateSettings({ fastConversation: checked })}
                />
              ) : null}
              {callHelperSupported && settings.fastConversation ? (
                <ToggleRow
                  label={gt`Call helper`}
                  description={gt`Claude Sonnet starts and steers threads from the call and tells you their results. Off: Haiku passes work to the thread.`}
                  checked={settings.callHelper}
                  onCheckedChange={(checked) => updateSettings({ callHelper: checked })}
                />
              ) : null}
              {callHelperSupported && settings.fastConversation && settings.callHelper ? (
                <ToggleRow
                  label={gt`Second look`}
                  description={gt`On the Everything call, the main thread checks each job the helper hands out and fixes a wrong one.`}
                  checked={settings.secondLook}
                  onCheckedChange={(checked) => updateSettings({ secondLook: checked })}
                />
              ) : null}
              <ToggleRow
                label={gt`Screen sight`}
                description={
                  settings.screenSightAllowLocalGemini
                    ? gt`On a call, pictures and clips of your window go to Claude, Codex, and Gemini threads, which send them to Anthropic, OpenAI, and Google. Other models never get them.`
                    : gt`On a call, pictures and clips of your window go to Claude and Codex threads, which send them to Anthropic and OpenAI. Other models never get them.`
                }
                checked={settings.screenSight}
                onCheckedChange={(checked) => updateSettings({ screenSight: checked })}
              />
              {settings.screenSight &&
              callHelperSupported &&
              serverConfig?.environment.capabilities.voiceCallHelperVision === 1 ? (
                <ToggleRow
                  label={gt`Share frames with Call Helper`}
                  description={gt`For quick voice answers, send up to two frames from a Screen sight clip to Claude at Anthropic only. Never to Codex, OpenAI or JEV.`}
                  checked={settings.screenSightCallHelper}
                  onCheckedChange={(checked) => updateSettings({ screenSightCallHelper: checked })}
                />
              ) : null}
              {settings.screenSight ? (
                <ToggleRow
                  label={gt`Allow Gemini threads`}
                  description={gt`Gemini and Antigravity threads may get Screen sight clips too. They send them to Google's servers. Other models stay blocked.`}
                  checked={settings.screenSightAllowLocalGemini}
                  onCheckedChange={(checked) =>
                    updateSettings({ screenSightAllowLocalGemini: checked })
                  }
                />
              ) : null}
              <ToggleRow
                label={gt`Local voice control`}
                description={gt`On a call, short spoken commands can go to a lab page you turned on, on this PC only.`}
                checked={settings.localVoiceControlEnabled}
                onCheckedChange={(checked) => updateSettings({ localVoiceControlEnabled: checked })}
              />
              {fastConversationSupported &&
              settings.fastConversation &&
              availableVoices.length > 0 ? (
                <div className="grid gap-1">
                  <span className="truncate text-muted-foreground">{gt`Fast helper voice`}</span>
                  <Select
                    value={settings.fastHelperVoice || "__auto__"}
                    onValueChange={(value) => {
                      if (value) {
                        updateSettings({ fastHelperVoice: value === "__auto__" ? "" : value });
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Fast helper voice`}>
                      <SelectValue>
                        {settings.fastHelperVoice
                          ? (availableVoices.find((v) => v.id === settings.fastHelperVoice)?.name ??
                            settings.fastHelperVoice)
                          : gt`Auto: not the thread's voice`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="__auto__">{gt`Auto: not the thread's voice`}</SelectItem>
                      {availableVoices.slice(0, 40).map((voice) => (
                        <SelectItem key={voice.id} value={voice.id}>
                          {voice.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
              <ToggleRow
                label={gt`Spoken acknowledgments`}
                description={gt`Plays a quick "on it" before tasks run`}
                checked={settings.spokenAcknowledgments}
                onCheckedChange={(checked) => updateSettings({ spokenAcknowledgments: checked })}
              />
              <ToggleRow
                label={gt`Soft chimes on speaker switch`}
                checked={settings.speakerChimes}
                onCheckedChange={(checked) => updateSettings({ speakerChimes: checked })}
              />
              <CallRecordingSetting />
            </div>
          </div>
        </PopoverPopup>
      </Popover>

      {keyDialogOpen && environment ? (
        <ReadAloudKeyDialog
          environment={environment}
          provider="elevenlabs"
          active={elevenLabsConfigured === true}
          onEnable={() => {
            setElevenLabsConfigured(true);
            voiceNarrationQueue.setEnvironmentCapabilities({ elevenLabsKeyAvailable: true });
            updateSettings({ ttsProvider: "elevenlabs" });
          }}
          close={() => setKeyDialogOpen(false)}
        />
      ) : null}
    </>
  );
}

/** Orb shape and colour for the active thread, or the thread default when no thread is active. */
function ThreadOrbAppearanceRow(props: {
  readonly threadKey: string | null;
  readonly threadTitle: string | null;
}) {
  const gt = useGT();
  const threadOrbPalette = useVoiceModeStore((s) => s.settings.threadOrbPalette);
  const threadOrbShape = useVoiceModeStore((s) => s.settings.threadOrbShape);
  const override = useVoiceModeStore((s) =>
    props.threadKey ? s.settings.perThreadOrb[props.threadKey] : undefined,
  );
  const updateSettings = useVoiceModeStore((s) => s.updateSettings);
  const setThreadOrb = useVoiceModeStore((s) => s.setThreadOrb);
  const threadKey = props.threadKey;
  const shape = threadKey ? (override?.shape ?? "auto") : threadOrbShape;
  const palette = threadKey ? (override?.palette ?? "auto") : threadOrbPalette;
  return (
    <div className="grid gap-1.5" data-voice-orb-appearance-row>
      <span className="font-medium text-foreground">{gt`Orb shape & colour`}</span>
      <span className="truncate text-muted-foreground">
        {threadKey
          ? gt`For "${{ title: props.threadTitle ?? gt`this thread` }}". Auto follows the default.`
          : gt`Default for every thread orb.`}
      </span>
      <OrbShapePicker
        compact
        allowAuto
        label={gt`Orb shape`}
        value={shape}
        palette={palette === "auto" ? null : palette}
        onChange={(value) => {
          if (threadKey) setThreadOrb(threadKey, { shape: value === "auto" ? undefined : value });
          else updateSettings({ threadOrbShape: value });
        }}
      />
      <OrbPalettePicker
        compact
        allowAuto
        label={gt`Orb colour`}
        value={palette}
        shape={shape === "auto" ? null : shape}
        onChange={(value) => {
          if (threadKey) setThreadOrb(threadKey, { palette: value === "auto" ? undefined : value });
          else updateSettings({ threadOrbPalette: value });
        }}
      />
    </div>
  );
}

function ToggleRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-2 text-foreground">
      {props.description ? (
        <span className="grid min-w-0 gap-0.5 leading-snug">
          <span>{props.label}</span>
          <span className="text-muted-foreground">{props.description}</span>
        </span>
      ) : (
        <span className="min-w-0 leading-snug">{props.label}</span>
      )}
      <Switch checked={props.checked} onCheckedChange={props.onCheckedChange} />
    </label>
  );
}
