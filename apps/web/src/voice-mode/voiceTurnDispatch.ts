// Fork-only: turns captured 16 kHz voice audio into a live T3 thread turn via either
// Direct Provider Audio (Neon / Astra native audio attachments) or T3's built-in STT
// (Local streaming Whisper/Parakeet/Moonshine or Cloud ElevenLabs/OpenAI/OpenRouter/xAI).
import {
  getCloudSpeechKeys,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
} from "@t3tools/client-runtime/voice-input";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_RUNTIME_MODE,
  type CloudSpeechProvider,
  type EnvironmentId,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { encodeSpeechPcm16 } from "@t3tools/shared/speech";

import { mSource as m, msg } from "gt-react";

import { newMessageId } from "../lib/utils";
import { resolveDraftFirstSend, sendToThreadOrDraft } from "../lib/draftFirstSend";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import { readPreparedConnection } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { DEFAULT_INTERACTION_MODE } from "../types";
import {
  encodePcmFloat32ToWavBlob,
  resolveThreadAudioCapability,
  uploadVoiceWavAttachment,
} from "./voiceDirectAudio";
import {
  buildVoiceTranscriptionOptions,
  getCachedSpeechStatus,
  invalidateCachedSpeechStatus,
  type LiveSpeechStreamHandle,
} from "./voiceLiveTranscriber";
import { currentScreenThreadNote, withScreenThreadNote } from "../screenThread/screenThreadState";
import { withScreenSightStartTurn } from "./screenSight/screenSightApp";
import { noteVoiceSentMessage, traceHandoff, traceWindowAction } from "./recording/evaluation";
import { runVoiceTriageBySpeech, type TriageVoiceActions } from "./voiceCallIntents";
import { directAudioPromptForStyle, voiceTextHintForStyle } from "./voiceMessageFormat";
import type { CapturedVoiceUtterance } from "./voiceMicCapture";
import type { VoiceInputMode, VoiceReplyStyle, VoiceWordsHandled } from "./voiceModeStore";
import { useVoiceTranscriptStore, type VoiceTranscriptKeys } from "./voiceTranscriptStore";

interface StartTurnInput {
  readonly environmentId: EnvironmentId;
  readonly input: StartThreadTurnInput;
}

/** Writes what a Direct Provider Audio clip said, without ever holding up the turn itself. */
export type VoiceBackgroundTranscriber = (input: {
  readonly utterance: CapturedVoiceUtterance;
  readonly environmentId: EnvironmentId;
  readonly liveStream: LiveSpeechStreamHandle | null;
  readonly cloudSpeechProvider?: CloudSpeechProvider;
  readonly cloudSpeechModel?: string;
  readonly signal: AbortSignal;
}) => Promise<string | null>;

export interface VoiceDispatchDrivers {
  readonly transcribe: typeof transcribeViaT3;
  readonly uploadWav: typeof uploadVoiceWavAttachment;
  readonly startTurn: (input: StartTurnInput, fallbackMessage: string) => Promise<void>;
  readonly transcribeInBackground: VoiceBackgroundTranscriber;
  readonly newMessageId: typeof newMessageId;
  /** A draft's first-send settings, when the call's thread is still an unsent draft. */
  readonly resolveDraft: typeof resolveDraftFirstSend;
}

export interface VoiceDispatchContext {
  readonly threadRef: ScopedThreadRef;
  readonly modelSelection: ModelSelection | null | undefined;
  readonly runtimeMode: RuntimeMode | null | undefined;
  readonly threadRunning: boolean;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly inputMode: VoiceInputMode;
  readonly replyStyle?: VoiceReplyStyle;
  readonly conciseVoiceHint: boolean;
  readonly cloudSpeechProvider?: CloudSpeechProvider;
  readonly cloudSpeechModel?: string;
  /** Optional real-time WebSocket stream already fed with this utterance's audio. */
  readonly liveStream?: LiveSpeechStreamHandle | null;
  readonly onStatus?: (status: string) => void;
  /**
   * The call's fast conversation model, when it is on. It hears the transcript first; anything
   * it hands back (work, a failure, an old server) goes to the thread as today.
   */
  readonly converse?: (transcript: string) => Promise<"answered" | "handoff" | "failed">;
  /**
   * When the conversation model passes words on: the call's earlier lines the thread has not seen,
   * as a note to send with them. Taking it marks those lines as sent.
   */
  readonly handoffContext?: (transcript: string) => string | null;
  /** A spoken "move this call…": true when the app acted on it, so no thread gets the words. */
  readonly moveCall?: (transcript: string) => boolean;
  /** Instant zero-LLM local navigation and guided triage actions (`true` = handled locally). */
  readonly triageActions?: TriageVoiceActions;
  /**
   * Whether local triage speech commands may intercept this call. Defaults to `true` only when a
   * Call Helper / fast conversation (`converse`) is active on this call so ordinary thread calls
   * never swallow replies like "skip it" or "okay, next one".
   */
  readonly triageAllowed?: boolean;
  /** A spoken "take me to / open <thread>": true when the app opened it or asked which one. */
  readonly openThread?: (transcript: string) => boolean;
  /**
   * Set only while a local lab is connected: true when the lab took the finished words (or
   * said why not), so no thread gets them. Direct audio remains available if STT fails.
   */
  readonly localLab?: (transcript: string) => Promise<boolean>;
  readonly signal?: AbortSignal;
  /** Tests swap the upload, the turn and the background transcriber here. */
  readonly drivers?: Partial<VoiceDispatchDrivers>;
}

export interface VoiceDispatchResult {
  readonly route: "direct-audio" | "local-stt" | "cloud-stt" | "conversation";
  readonly transcript: string | null;
  readonly routeLabel: string;
  /** Set when the conversation model heard the words first: where they ended up. */
  readonly handled?: VoiceWordsHandled;
}

const BATCH_TRANSCRIBE_TIMEOUT_MS = 45_000;

function combineTimeoutSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
  readonly didTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Voice transcription timed out."));
  }, timeoutMs);
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
    didTimeout: () => timedOut,
  };
}

export async function transcribeViaT3(input: {
  readonly environmentId: EnvironmentId;
  readonly pcm16k: Float32Array<ArrayBuffer>;
  readonly preferredCloud?: CloudSpeechProvider;
  readonly preferredCloudModel?: string;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly text: string;
  readonly route: "local-stt" | "cloud-stt";
  readonly label: string;
}> {
  const prepared = readPreparedConnection(input.environmentId);
  if (!prepared) {
    throw new Error("Environment is disconnected.");
  }
  const options = buildVoiceTranscriptionOptions();
  // Send compact 16-bit PCM (half the payload size of Float32); older servers auto-widen.
  const pcm16 = { s16le: encodeSpeechPcm16(input.pcm16k) };
  const guard = combineTimeoutSignal(input.signal, BATCH_TRANSCRIBE_TIMEOUT_MS);
  const canSend = () => !guard.signal.aborted;

  try {
    // 1. If user explicitly configured a cloud STT destination in T3 settings, honor it first.
    if (input.preferredCloud) {
      const { text } = await runEnvironmentSpeech(
        transcribeCloudPcm(
          prepared,
          input.preferredCloud,
          pcm16,
          options,
          canSend,
          input.preferredCloudModel as never,
        ),
        { signal: guard.signal },
      );
      return {
        text: text.trim(),
        route: "cloud-stt",
        label:
          input.preferredCloud === "elevenlabs"
            ? m(msg("ElevenLabs STT"))
            : `${input.preferredCloud} STT`,
      };
    }

    // 2. Prefer T3's local environment STT if a model is installed (fast & $0).
    const status = await getCachedSpeechStatus(prepared, { signal: guard.signal }).catch(
      () => null,
    );

    if (status && status.supported && status.state !== "missing-model") {
      try {
        const { text } = await runEnvironmentSpeech(
          transcribeEnvironmentPcm(prepared, pcm16, options, canSend),
          { signal: guard.signal },
        );
        return { text: text.trim(), route: "local-stt", label: m(msg("Local STT")) };
      } catch (error) {
        if (guard.didTimeout()) {
          throw new Error("Voice transcription timed out.", { cause: error });
        }
        invalidateCachedSpeechStatus(prepared);
        throw error;
      }
    }

    // 3. Otherwise check if ElevenLabs (or another cloud STT key) is already configured on the server.
    const keys = await runEnvironmentSpeech(getCloudSpeechKeys(prepared), {
      signal: guard.signal,
    }).catch(() => null);

    const cloudCandidates: ReadonlyArray<CloudSpeechProvider> = [
      "elevenlabs",
      "openai",
      "xai",
      "openrouter",
    ];
    const availableCloud = cloudCandidates.find((provider) => keys?.[provider] === true);
    if (availableCloud) {
      const { text } = await runEnvironmentSpeech(
        transcribeCloudPcm(prepared, availableCloud, pcm16, options, canSend),
        { signal: guard.signal },
      );
      return {
        text: text.trim(),
        route: "cloud-stt",
        label: availableCloud === "elevenlabs" ? m(msg("ElevenLabs STT")) : `${availableCloud} STT`,
      };
    }

    throw new Error(
      "No speech-to-text model is ready for this text-only model. Download a local speech model or add an ElevenLabs key in Settings → Voice, or switch this thread to Gemini 4 Neon / GPT-6.3 Astra for direct audio.",
    );
  } catch (error) {
    if (guard.didTimeout()) {
      throw new Error("Voice transcription timed out.", { cause: error });
    }
    throw error;
  } finally {
    guard.cleanup();
  }
}

async function startTurnViaAtom(input: StartTurnInput, fallbackMessage: string): Promise<void> {
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, input, {
    reportFailure: false,
  });
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    throw error instanceof Error ? error : new Error(fallbackMessage);
  }
}

/**
 * Default background transcriber: the live stream fed during capture if it finishes with words,
 * otherwise one batch request through T3's own speech-to-text.
 */
const transcribeVoiceClipInBackground: VoiceBackgroundTranscriber = async (input) => {
  if (input.liveStream) {
    const streamed = await input.liveStream.finish(input.signal).catch(() => null);
    if (streamed?.text) return streamed.text;
  }
  if (input.signal.aborted) return null;
  const batch = await transcribeViaT3({
    environmentId: input.environmentId,
    pcm16k: input.utterance.pcm16k,
    ...(input.cloudSpeechProvider ? { preferredCloud: input.cloudSpeechProvider } : {}),
    ...(input.cloudSpeechModel ? { preferredCloudModel: input.cloudSpeechModel } : {}),
    signal: input.signal,
  });
  return batch.text;
};

const DEFAULT_DISPATCH_DRIVERS: VoiceDispatchDrivers = {
  transcribe: transcribeViaT3,
  uploadWav: uploadVoiceWavAttachment,
  startTurn: withScreenSightStartTurn(startTurnViaAtom),
  transcribeInBackground: transcribeVoiceClipInBackground,
  newMessageId,
  resolveDraft: (threadRef) => resolveDraftFirstSend(threadRef),
};

/**
 * Marks the clip "pending", then quietly fills in its words. Any failure only marks it
 * "unavailable": the call itself never sees an error from here.
 */
function startBackgroundTranscript(input: {
  readonly drivers: VoiceDispatchDrivers;
  readonly keys: VoiceTranscriptKeys;
  readonly utterance: CapturedVoiceUtterance;
  readonly context: VoiceDispatchContext;
}): AbortController {
  const abort = new AbortController();
  const transcripts = useVoiceTranscriptStore.getState();
  transcripts.setPendingTranscript(input.keys);
  let task: Promise<string | null>;
  try {
    task = input.drivers.transcribeInBackground({
      utterance: input.utterance,
      environmentId: input.context.threadRef.environmentId,
      liveStream: input.context.liveStream ?? null,
      ...(input.context.cloudSpeechProvider
        ? { cloudSpeechProvider: input.context.cloudSpeechProvider }
        : {}),
      ...(input.context.cloudSpeechModel
        ? { cloudSpeechModel: input.context.cloudSpeechModel }
        : {}),
      signal: abort.signal,
    });
  } catch {
    task = Promise.resolve(null);
  }
  void task.then(
    (text) => {
      if (abort.signal.aborted || !text?.trim()) {
        useVoiceTranscriptStore.getState().setUnavailableTranscript(input.keys);
        return;
      }
      useVoiceTranscriptStore.getState().setReadyTranscript(input.keys, text);
    },
    () => useVoiceTranscriptStore.getState().setUnavailableTranscript(input.keys),
  );
  abort.signal.addEventListener("abort", () => input.context.liveStream?.cancel(), {
    once: true,
  });
  return abort;
}

/**
 * Dispatches one captured voice utterance to `context.threadRef`.
 * Automatically picks Direct Provider Audio (Neon/Astra) when configured & supported, or
 * transcribes via T3's local/cloud STT and sends a clean text turn.
 */
export async function dispatchVoiceUtterance(
  utterance: CapturedVoiceUtterance,
  context: VoiceDispatchContext,
): Promise<VoiceDispatchResult | null> {
  const capability = resolveThreadAudioCapability({
    modelSelection: context.modelSelection,
    providers: context.providers,
  });

  // The conversation model reads words, so a call using it always transcribes.
  const canUseDirectAudio =
    !context.converse &&
    capability.supported &&
    (context.inputMode === "direct-audio" || context.inputMode === "auto");

  const drivers: VoiceDispatchDrivers = context.drivers
    ? { ...DEFAULT_DISPATCH_DRIVERS, ...context.drivers }
    : DEFAULT_DISPATCH_DRIVERS;
  const replyStyle: VoiceReplyStyle =
    context.replyStyle ?? (context.conciseVoiceHint ? "brief" : "off");
  const dispatchMode = context.threadRunning ? "steer" : "queue";
  const runtimeMode = context.runtimeMode ?? DEFAULT_RUNTIME_MODE;

  let transcribed: Awaited<ReturnType<typeof transcribeViaT3>> | null = null;
  if (!canUseDirectAudio || context.localLab) {
    const streamed = await context.liveStream?.finish(context.signal);
    if (streamed) {
      transcribed = { text: streamed.text, route: "local-stt", label: streamed.routeLabel };
    } else {
      context.onStatus?.("Transcribing…");
      try {
        transcribed = await drivers.transcribe({
          environmentId: context.threadRef.environmentId,
          pcm16k: utterance.pcm16k,
          ...(context.cloudSpeechProvider ? { preferredCloud: context.cloudSpeechProvider } : {}),
          ...(context.cloudSpeechModel ? { preferredCloudModel: context.cloudSpeechModel } : {}),
          ...(context.signal ? { signal: context.signal } : {}),
        });
      } catch (error) {
        if (!canUseDirectAudio) throw error;
      }
    }
  }
  if (context.signal?.aborted) return null;
  if (!transcribed) {
    context.onStatus?.(`Uploading audio to ${capability.providerLabel}…`);
    const messageId = drivers.newMessageId();
    noteVoiceSentMessage(scopedThreadKey(context.threadRef), messageId);
    const wavBlob = encodePcmFloat32ToWavBlob(utterance.pcm16k, utterance.sampleRate);
    let attachment: Awaited<ReturnType<typeof uploadVoiceWavAttachment>>;
    try {
      attachment = await drivers.uploadWav({
        environmentId: context.threadRef.environmentId,
        wavBlob,
        ...(context.signal ? { signal: context.signal } : {}),
      });
    } catch (error) {
      context.liveStream?.cancel();
      throw error;
    }
    const transcriptKeys: VoiceTranscriptKeys = {
      messageId,
      attachmentId: attachment.id,
      attachmentName: attachment.name,
    };
    // A connected lab already tried both live and batch transcription.
    const background = context.localLab
      ? null
      : startBackgroundTranscript({ drivers, keys: transcriptKeys, utterance, context });
    if (!background) useVoiceTranscriptStore.getState().setUnavailableTranscript(transcriptKeys);
    const text = withScreenThreadNote(
      directAudioPromptForStyle(replyStyle),
      currentScreenThreadNote(context.threadRef),
    );
    const threadId = context.threadRef.threadId;
    traceHandoff({ threadId, route: "direct-audio", request: "", history: null, content: text });
    try {
      await sendToThreadOrDraft({
        threadRef: context.threadRef,
        titleSeed: deriveThreadTitleSeed({ text: "", attachments: [attachment] }),
        turn: (draft) => ({
          threadId: context.threadRef.threadId,
          message: {
            messageId,
            role: "user",
            text,
            attachments: [attachment],
          },
          ...(context.modelSelection ? { modelSelection: context.modelSelection } : {}),
          runtimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
          dispatchMode,
          ...(draft
            ? { modelSelection: draft.modelSelection, runtimeMode: draft.runtimeMode }
            : {}),
        }),
        send: (target) => drivers.startTurn(target, "Could not send voice clip to thread."),
        resolve: drivers.resolveDraft,
      });
    } catch (error) {
      background?.abort();
      throw error;
    }
    return {
      route: "direct-audio",
      transcript: `Voice clip (${(utterance.durationMs / 1000).toFixed(1)}s)`,
      routeLabel: capability.providerLabel,
    };
  }

  if (!transcribed.text) {
    return null;
  }

  context.onStatus?.(transcribed.text);
  // Nothing was sent, so no call waits for a reply.
  const moved = context.moveCall?.(transcribed.text) ? "moved the call" : null;
  const allowLocalTriage = context.triageAllowed ?? context.converse !== undefined;
  const triage =
    !moved && allowLocalTriage && context.triageActions
      ? runVoiceTriageBySpeech(transcribed.text, context.triageActions)
      : null;
  const acted =
    moved ??
    (triage ? `triage:${triage}` : null) ??
    (context.openThread?.(transcribed.text) ? "opened a thread" : null);
  if (acted) {
    traceWindowAction(acted);
    return null;
  }
  if (context.localLab && (await context.localLab(transcribed.text))) {
    traceWindowAction("ran a local lab command");
    return null;
  }
  if (context.signal?.aborted) return null;
  const conversation = context.converse ? await context.converse(transcribed.text) : null;
  if (conversation === "answered") {
    return {
      route: "conversation",
      transcript: transcribed.text,
      routeLabel: transcribed.label,
      handled: { to: "call" },
    };
  }
  if (context.signal?.aborted) return null;
  const textHint = voiceTextHintForStyle(replyStyle);
  const callContext = conversation === null ? null : context.handoffContext?.(transcribed.text);
  const outgoingText = withScreenThreadNote(
    [transcribed.text, callContext, textHint].filter(Boolean).join("\n\n"),
    currentScreenThreadNote(context.threadRef),
  );
  const { threadId } = context.threadRef;
  const request = transcribed.text;
  const history = callContext ?? null;
  traceHandoff({ threadId, route: transcribed.route, request, history, content: outgoingText });

  const messageId = drivers.newMessageId();
  noteVoiceSentMessage(scopedThreadKey(context.threadRef), messageId);
  await sendToThreadOrDraft({
    threadRef: context.threadRef,
    titleSeed: deriveThreadTitleSeed({ text: transcribed.text, attachments: [] }),
    turn: (draft) => ({
      threadId: context.threadRef.threadId,
      message: {
        messageId,
        role: "user",
        text: outgoingText,
        attachments: [],
      },
      ...(context.modelSelection ? { modelSelection: context.modelSelection } : {}),
      runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
      dispatchMode,
      ...(draft ? { modelSelection: draft.modelSelection, runtimeMode: draft.runtimeMode } : {}),
    }),
    send: (target) => drivers.startTurn(target, "Could not send voice message to thread."),
    resolve: drivers.resolveDraft,
  });

  return {
    route: transcribed.route,
    transcript: transcribed.text,
    routeLabel: transcribed.label,
    // Visible, so a fast reply that failed is never silent: the thread answers instead.
    ...(conversation === null
      ? {}
      : { handled: { to: "thread", fastFailed: conversation === "failed" } as const }),
  };
}
