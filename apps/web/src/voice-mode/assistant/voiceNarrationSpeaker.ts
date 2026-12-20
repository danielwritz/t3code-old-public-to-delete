import type { NarrationLane } from "../recording/types";
import type { NarrationItem, VoiceNarrationQueue } from "../voiceNarrationQueue";
import { useVoiceModeStore } from "../voiceModeStore";
import { StreamingSentenceExtractor } from "../voiceTextFormatter";
import type { VoiceSpeakerPort } from "./voiceCallRuntime";

type CallVoice = Pick<NarrationItem, "threadKey" | "threadTitle" | "environmentId">;

interface NarrationSpeaker extends VoiceSpeakerPort {
  speak(
    callId: string,
    text: string,
    signal: AbortSignal,
    onProgress?: (spokenChars: number) => void,
    priority?: NarrationLane,
  ): Promise<void>;
}

function splitHelperSentences(
  text: string,
): ReadonlyArray<{ readonly text: string; readonly offset: number }> {
  const extractor = new StreamingSentenceExtractor({
    skipCodeBlocks: true,
    mentionSkippedCode: false,
    mentionSkippedTables: false,
    spokenWordBudget: null,
  });
  const extracted = extractor.flush(text).filter((piece) => piece.trim().length > 0);
  const rawPieces = extracted.length > 0 ? extracted : [text];
  const chunks: Array<{ readonly text: string; readonly offset: number }> = [];
  let cursor = 0;
  for (const piece of rawPieces) {
    const found = text.indexOf(piece, cursor);
    const offset = found >= 0 ? found : cursor;
    chunks.push({ text: piece, offset });
    cursor = offset + piece.length;
  }
  return chunks;
}

/**
 * Maps the call runtime's speaker port onto the existing narration queue, which stays the single
 * playback owner. `resolveCall` is the trusted host's callId → voice session mapping.
 * Multi-sentence replies are split via `StreamingSentenceExtractor` so sentence 1 plays immediately
 * while sentence 2 synthesizes in lookahead.
 */
export function createNarrationSpeaker(input: {
  readonly queue: Pick<VoiceNarrationQueue, "enqueue" | "stopThread" | "onStop"> &
    Partial<Pick<VoiceNarrationQueue, "onLineEnd">>;
  readonly resolveCall: (callId: string) => CallVoice | null;
}): NarrationSpeaker {
  return {
    speak: (callId, text, signal, onProgress, priority = "helper_reply") =>
      new Promise<void>((resolve, reject) => {
        const voice = input.resolveCall(callId);
        if (signal.aborted) {
          resolve();
          return;
        }
        if (!voice) {
          reject(new Error("Voice playback is unavailable for this call."));
          return;
        }
        const chunks = splitHelperSentences(text);
        let started = false;
        let done = false;
        let remaining = 0;
        let maxReported = 0;
        let offStore: (() => void) | undefined;
        const finish = () => {
          if (done) return;
          done = true;
          offStop();
          offStore?.();
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const fail = (error: Error) => {
          if (done) return;
          done = true;
          offStop();
          offStore?.();
          signal.removeEventListener("abort", finish);
          reject(error);
        };
        const reportProgress = (chars: number) => {
          const clamped = Math.min(text.length, Math.max(0, chars));
          if (clamped > maxReported) {
            maxReported = clamped;
            onProgress?.(clamped);
          }
        };
        const offStop = input.queue.onStop((stopped) => {
          if (stopped === null || stopped === voice.threadKey) finish();
        });
        signal.addEventListener("abort", finish, { once: true });

        const shouldYield =
          priority === "helper_reply" ||
          priority === "requested_readout" ||
          priority === "urgent_question";

        for (let index = 0; index < chunks.length; index++) {
          const chunk = chunks[index]!;
          const accepted = input.queue.enqueue({
            ...voice,
            text: chunk.text,
            kind: "reply",
            speaker: "helper",
            priority,
            ...(index === 0 && shouldYield ? { yieldAfterSentence: true } : {}),
            ...(onProgress
              ? { onProgress: (chars: number) => reportProgress(chunk.offset + chars) }
              : {}),
            onSettled: (interrupted, chars, failure) => {
              if (chars !== undefined) {
                reportProgress(chunk.offset + chars);
              } else if (!interrupted && !failure && chunks.length > 1) {
                reportProgress(chunk.offset + chunk.text.length);
              }
              // The mic and Escape can stop the queue before the runtime aborts its turn.
              // Rejecting a normal stop would hold the result for replay on the next turn.
              if (failure && !signal.aborted) {
                fail(failure);
                return;
              }
              remaining -= 1;
              if (remaining <= 0) finish();
            },
          });
          if (accepted) {
            remaining += 1;
          } else if (index === 0) {
            fail(new Error("Voice playback is unavailable for this call."));
            return;
          }
        }
        if (remaining === 0) {
          finish();
          return;
        }
        // Older ports only expose speaking state. The real queue settles each line
        // separately, even when two consecutive lines belong to the same call.
        if (!input.queue.onLineEnd) {
          offStore = useVoiceModeStore.subscribe((state) => {
            if (state.speakingThreadKey === voice.threadKey) {
              started = true;
            } else if (started) {
              started = false;
              if (state.micPhase !== "speech-detected" && !state.stitchPending) finish();
            }
          });
        }
      }),
    stop: (callId) => {
      const voice = input.resolveCall(callId);
      if (voice) input.queue.stopThread(voice.threadKey);
    },
  };
}
