import { judgeEnvironmentVoiceReadout } from "@t3tools/client-runtime/voice-input";
import {
  READOUT_TIMEOUT_MS,
  canJudgeUnsure,
  readoutBriefLine,
  sanitizeReadoutGateState,
  type EnvironmentId,
  type VoiceReadoutRequest,
  type VoiceReadoutResult,
} from "@t3tools/contracts";

import { useScreenThreadStore } from "../../screenThread/screenThreadState";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { readEnvironment } from "../../state/environments";
import { readPreparedConnection } from "../../state/session";
import { useVoiceModeStore, type VoiceModeSettings } from "../voiceModeStore";
import { readoutTier0, type ReadoutJudge } from "./voiceReadoutGate";

type Send = (request: VoiceReadoutRequest, signal: AbortSignal) => Promise<VoiceReadoutResult>;

export function createReadoutJudge(
  mode: VoiceModeSettings["readoutGateMode"],
  capability: number | undefined,
  sourceThreadTitle: string,
  currentTopic: string,
  eyesFree: boolean,
  send: Send,
  news = false,
): ReadoutJudge | undefined {
  if (mode === "off" || capability !== 1) return undefined;
  const judge: ReadoutJudge = async (candidate, signal) => {
    const local = readoutTier0(candidate);
    if (
      !local?.escalate ||
      (candidate.origin !== "agent_message" && candidate.origin !== "scheduled_task")
    )
      return null;
    // A known routine reply already stays quiet. Only Call Helper needs to decide
    // whether to spend a news turn on a routine completion from another job.
    if (news ? local.decision !== "hold_silent" : local.decision !== "speak") return null;
    if (!news && !canJudgeUnsure(candidate.text, sourceThreadTitle)) return null;
    const payload = sanitizeReadoutGateState({
      origin: news ? "helper_news" : candidate.origin,
      sourceThreadTitle,
      currentTopic,
      eyesFree,
      textSnippet: candidate.text,
      routine: local.decision === "hold_silent",
    });
    if (mode === "shadow") {
      // The local verdict returns immediately. A shadow response can never play audio.
      void send(payload, AbortSignal.timeout(READOUT_TIMEOUT_MS)).catch(() => {});
      return null;
    }
    const result = await send(payload, signal);
    return result.tier === "tier1_jev" ? result.decision : null;
  };
  return Object.assign(judge, { shadow: mode === "shadow" });
}

export function appReadoutJudge(environmentId: EnvironmentId, title: string, newsFocus?: string) {
  const mode = useVoiceModeStore.getState().settings.readoutGateMode;
  if (mode === "off") return undefined;
  const capability =
    readEnvironment(environmentId)?.serverConfig?.environment.capabilities.voiceReadoutGate;
  const screen = useScreenThreadStore.getState().current;
  const prepared = readPreparedConnection(environmentId);
  if (!prepared) return undefined;
  return createReadoutJudge(
    mode,
    capability,
    title,
    newsFocus ?? (screen?.kind === "thread" ? screen.title : ""),
    screen?.visible === false,
    (payload, signal) =>
      runEnvironmentSpeech(
        judgeEnvironmentVoiceReadout(prepared, payload, () => !signal.aborted),
        { signal },
      ),
    newsFocus !== undefined,
  );
}

/** Check focus and mute at delivery, after the network wait. Unknown focus stays quiet. */
export function cueReadout(
  callKey: string,
  title: string,
  play: (tone: "ready") => void,
  say: (line: string) => void,
) {
  const store = useVoiceModeStore.getState();
  const session = store.sessions[callKey];
  if (!session || store.settings.readoutGateMode !== "active") return;
  const line = readoutBriefLine(title);
  store.recordHelperActionCue({ callKey, kind: "readout", title: line });
  if (store.speakerMuted || session.muted) return;
  if (store.settings.speakerChimes) play("ready");
  if (useScreenThreadStore.getState().current?.visible === false) say(line);
}
