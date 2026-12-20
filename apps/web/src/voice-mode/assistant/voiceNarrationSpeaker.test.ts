import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { type NarrationItem, VoiceNarrationQueue } from "../voiceNarrationQueue";
import { useVoiceModeStore } from "../voiceModeStore";
import { createVoiceCallRuntime } from "./voiceCallRuntime";
import { createNarrationSpeaker } from "./voiceNarrationSpeaker";

const voice = { threadKey: "t-a", threadTitle: "A", environmentId: "env-1" as EnvironmentId };

function setup(accepts = true) {
  useVoiceModeStore.getState().resetAllForTests();
  const speaker = createNarrationSpeaker({
    queue: { enqueue: () => accepts, stopThread: () => {}, onStop: () => () => {} },
    resolveCall: (callId) => (callId === "a" ? voice : null),
  });
  const store = useVoiceModeStore.getState();
  const speaking = (threadKey: string | null) =>
    store.setSpeakingState({ speakingThreadKey: threadKey });
  return { speaker, store, speaking };
}

describe("createNarrationSpeaker", () => {
  afterEach(() => {
    vi.useRealTimers();
    useVoiceModeStore.getState().resetAllForTests();
  });

  function playback(mode: "playing" | "no-start" | "error" = "playing") {
    vi.useFakeTimers();
    const store = useVoiceModeStore.getState();
    store.updateSettings({ ttsProvider: "system" });
    const threadKey = store.joinThread({
      threadRef: scopeThreadRef(voice.environmentId, "lamp" as ThreadId),
      title: "Porch Lamp",
    });
    const spoken: string[] = [];
    const queue = new VoiceNarrationQueue({
      resolveConnection: () => null,
      playbackStartMs: 10,
      playbackCompletionMs: 20,
      createSystemPlayer: (text) => ({
        kind: "system",
        reportsStart: true,
        play: async (_level, events) => {
          if (mode === "error") throw new Error("Porch Lamp");
          if (mode !== "no-start") events.started();
          spoken.push(text);
          if (spoken.length === 1) await new Promise<void>(() => {});
        },
        playedChars: () => 6,
        stop: () => {},
      }),
    });
    const speaker = createNarrationSpeaker({
      queue,
      resolveCall: () => ({ ...voice, threadKey, threadTitle: "Porch Lamp" }),
    });
    return { queue, speaker, spoken, threadKey };
  }

  it.each(["barge-in", "Escape"])(
    "drops a stopped result on %s without a helper error or replay",
    async (stop) => {
      const { queue, speaker, spoken, threadKey } = playback();
      // The host writes a helper-error journal row for each onError call.
      const onError = vi.fn();
      const onBadge = vi.fn();
      let id = 0;
      const runtime = createVoiceCallRuntime({
        speaker,
        model: { respond: async () => ({ speech: "Porch Lamp", intent: null }) },
        createPort: () => ({
          submit: async () => {
            throw new Error("Garden Fence");
          },
          subscribe: () => () => {},
        }),
        hooks: { onError, onBadge },
        newId: () => String(++id),
      });
      runtime.openCall({
        callId: threadKey,
        environmentId: voice.environmentId,
        anchorThreadId: "lamp",
        groupId: null,
        scope: "local",
      });
      runtime.announce(threadKey, "Garden Fence");
      await vi.advanceTimersByTimeAsync(0);
      expect(queue.isSpeaking()).toBe(true);
      // Both handlers stop the queue before the runtime begins the next capture.
      queue.stopAll();
      const store = useVoiceModeStore.getState();
      if (stop === "barge-in") store.setMicState({ micPhase: "speech-detected" });
      await vi.advanceTimersByTimeAsync(0);
      store.setMicState({ micPhase: "processing" });
      await runtime.finalizeCapture(runtime.beginCapture()!, "Porch Lamp?");
      await vi.advanceTimersByTimeAsync(0);
      expect(spoken).toEqual(["Garden Fence", "Porch Lamp"]);
      expect(onError).not.toHaveBeenCalled();
      expect(onBadge).not.toHaveBeenCalled();
      runtime.dispose();
    },
  );

  it.each(["no-start", "playing", "error"] as const)(
    "rejects an actual playback failure (%s)",
    async (mode) => {
      const { speaker } = playback(mode);
      const line = speaker.speak("lamp", "Porch Lamp", new AbortController().signal);
      const failed = expect(line).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(20);
      await failed;
    },
  );

  it("waits out a line the queue requeued while the user talked, then settles when it ends", async () => {
    const t = setup();
    let settled = false;
    const line = t.speaker.speak("a", "hello", new AbortController().signal).then(() => {
      settled = true;
    });

    t.speaking("t-a");
    t.store.setMicState({ micPhase: "speech-detected" });
    t.speaking(null);
    t.store.setMicState({ micPhase: "processing" });
    await Promise.resolve();
    expect(settled).toBe(false);

    t.speaking("t-a");
    t.speaking(null);
    await line;
    expect(settled).toBe(true);
  });

  it("keeps a requested readout separate from a direct answer on the same call", async () => {
    const lines: Omit<NarrationItem, "id">[] = [];
    const speaker = createNarrationSpeaker({
      queue: {
        enqueue: (item) => !!lines.push(item),
        stopThread: () => {},
        onStop: () => () => {},
        onLineEnd: () => () => {},
      },
      resolveCall: () => voice,
    });
    const signal = new AbortController().signal;
    const heard: number[] = [];
    const readout = speaker.speak(
      "a",
      "Garden Fence",
      signal,
      (n) => heard.push(n),
      "requested_readout",
    );
    const reply = speaker.speak("a", "Porch Lamp", signal);
    expect(lines.map((item) => item.priority)).toEqual(["requested_readout", "helper_reply"]);
    lines[0]!.onSettled?.(true, 6);
    await expect(readout).resolves.toBeUndefined();
    expect(heard).toEqual([6]);
    lines[1]!.onSettled?.(false);
    await reply;
  });

  it("rejects when the queue refuses the line or the call has no voice", async () => {
    const signal = new AbortController().signal;
    await expect(setup(false).speaker.speak("a", "hi", signal)).rejects.toThrow();
    await expect(setup().speaker.speak("unknown", "hi", signal)).rejects.toThrow();
  });

  it("chunks multi-sentence Call Helper replies via StreamingSentenceExtractor and marks sentence 1 to yield", async () => {
    const lines: Omit<NarrationItem, "id">[] = [];
    const speaker = createNarrationSpeaker({
      queue: {
        enqueue: (item) => !!lines.push(item),
        stopThread: () => {},
        onStop: () => () => {},
        onLineEnd: () => () => {},
      },
      resolveCall: () => voice,
    });
    const signal = new AbortController().signal;
    const progress: number[] = [];
    const reply = speaker.speak(
      "a",
      "The porch lamp is ready. The garden fence is clear.",
      signal,
      (chars) => progress.push(chars),
      "helper_reply",
    );

    expect(lines.map((item) => item.text)).toEqual([
      "The porch lamp is ready.",
      "The garden fence is clear.",
    ]);
    expect(lines.map((item) => item.priority)).toEqual(["helper_reply", "helper_reply"]);
    expect(lines.map((item) => item.yieldAfterSentence ?? false)).toEqual([true, false]);

    // First sentence settles -> speak() stays pending until sentence 2 finishes, with cumulative progress.
    let settled = false;
    void reply.then(() => {
      settled = true;
    });
    lines[0]!.onProgress?.(10);
    lines[0]!.onSettled?.(false, 24);
    await Promise.resolve();
    expect(settled).toBe(false);

    lines[1]!.onProgress?.(12);
    lines[1]!.onSettled?.(false, 26);
    await reply;
    expect(settled).toBe(true);
    expect(progress).toEqual([10, 24, 37, 51]);

    // Negative case: unprompted worker_summary news does not set yieldAfterSentence.
    const newsStart = lines.length;
    const news = speaker.speak("a", "Rain Chart updated.", signal, undefined, "worker_summary");
    expect(lines[newsStart]!.priority).toBe("worker_summary");
    expect(lines[newsStart]!.yieldAfterSentence).toBeUndefined();
    lines[newsStart]!.onSettled?.(false);
    await news;
  });
});
