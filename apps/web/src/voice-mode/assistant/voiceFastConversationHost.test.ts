import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createSpokenVisionGate,
  createStreamingSentenceBridge,
  matchStreamedPrefixEnd,
  SPOKEN_VISION_FRESHNESS_MS,
} from "./voiceFastConversationHost";
import { createNarrationSpeaker } from "./voiceNarrationSpeaker";
import type { NarrationItem } from "../voiceNarrationQueue";

describe("createSpokenVisionGate", () => {
  it("allows a fresh live spoken turn even when utterance text was merged or normalized", () => {
    let perfMs = 1_000;
    const gate = createSpokenVisionGate(() => perfMs);

    const ticket = gate.begin("env-garden:porch-lamp");
    // Merged/normalized utterance text does not match the raw transcript string, yet still passes.
    expect(gate.allows("env-garden:porch-lamp", "actually look at this porch lamp now")).toBe(true);

    perfMs += SPOKEN_VISION_FRESHNESS_MS;
    expect(gate.allows("env-garden:porch-lamp", "porch lamp")).toBe(true);

    gate.end(ticket);
    expect(gate.allows("env-garden:porch-lamp", "porch lamp")).toBe(false);
  });

  it("rejects empty news utterances, other calls, expired turns, and superseded generations", () => {
    let perfMs = 2_000;
    const gate = createSpokenVisionGate(() => perfMs);

    // No active spoken turn -> never allows.
    expect(gate.allows("env-garden:porch-lamp", "look at this")).toBe(false);

    const first = gate.begin("env-garden:porch-lamp");
    // Empty / whitespace utterance (helper <news> turns) -> rejected.
    expect(gate.allows("env-garden:porch-lamp", "")).toBe(false);
    expect(gate.allows("env-garden:porch-lamp", "   ")).toBe(false);
    // Different callId -> rejected.
    expect(gate.allows("env-garden:garden-fence", "look at this")).toBe(false);

    // Older than 10 s freshness window -> rejected.
    perfMs += SPOKEN_VISION_FRESHNESS_MS + 1;
    expect(gate.allows("env-garden:porch-lamp", "look at this")).toBe(false);

    // Superseding turn advances generation; ending the older ticket does not clear the newer turn.
    const second = gate.begin("env-garden:garden-fence");
    expect(second.generation).toBeGreaterThan(first.generation);
    gate.end(first);
    expect(gate.allows("env-garden:garden-fence", "check the fence spacing")).toBe(true);
    expect(gate.allows("env-garden:porch-lamp", "check the lamp")).toBe(false);

    gate.end(second);
    expect(gate.allows("env-garden:garden-fence", "check the fence spacing")).toBe(false);
  });
});

describe("createStreamingSentenceBridge", () => {
  const envId = "env-garden" as EnvironmentId;
  const callRef = scopeThreadRef(envId, "porch-lamp" as ThreadId);
  const callId = "env-garden:porch-lamp";

  function makeQueue() {
    const enqueued: Array<Omit<NarrationItem, "id">> = [];
    const stopped: string[] = [];
    const stopListeners = new Set<(threadKey: string | null) => void>();
    const queue = {
      enqueue: vi.fn((item: Omit<NarrationItem, "id">) => {
        enqueued.push(item);
        queueMicrotask(() => item.onSettled?.(false, item.text.length));
        return true;
      }),
      stopThread: vi.fn((threadKey: string) => {
        stopped.push(threadKey);
        for (const listener of stopListeners) listener(threadKey);
      }),
      onStop: (listener: (threadKey: string | null) => void) => {
        stopListeners.add(listener);
        return () => stopListeners.delete(listener);
      },
      onLineEnd: () => () => {},
    };
    const resolveCall = (id: string) =>
      id === callId
        ? { threadKey: callId, threadTitle: "Porch Lamp", environmentId: callRef.environmentId }
        : null;
    const bridge = createStreamingSentenceBridge(queue, resolveCall);
    const speaker = bridge.wrapSpeaker(createNarrationSpeaker({ queue, resolveCall }));
    return { queue, enqueued, stopped, bridge, speaker };
  }

  it("streams sentence 1 immediately and speaks only the un-streamed tail without double-speaking", async () => {
    const { enqueued, stopped, bridge, speaker } = makeQueue();
    const turn = bridge.beginTurn(callId);

    turn.onSpokenDelta("Starting Porch Lamp. ");
    turn.onSpokenDelta("Checking the warm bulb");
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      text: "Starting Porch Lamp.",
      priority: "helper_reply",
      yieldAfterSentence: true,
      speaker: "helper",
    });

    await speaker.speak(
      callId,
      "Starting Porch Lamp. Checking the warm bulb now.",
      new AbortController().signal,
    );
    turn.finishTurn();

    expect(stopped).toEqual([]);
    expect(enqueued.map((item) => item.text)).toEqual([
      "Starting Porch Lamp.",
      "Checking the warm bulb now.",
    ]);
  });

  it("cancels speculative streamed audio and speaks the safe replacement if post-turn guards rewrite it", async () => {
    const { enqueued, stopped, bridge, speaker } = makeQueue();
    const turn = bridge.beginTurn(callId);

    turn.onSpokenDelta("Starting Porch Lamp. ");
    turn.onSpokenDelta("Checking now");
    expect(enqueued.map((item) => item.text)).toEqual(["Starting Porch Lamp."]);

    await speaker.speak(callId, "I have not started that yet.", new AbortController().signal);
    turn.finishTurn();

    expect(stopped).toEqual([callId]);
    expect(enqueued.map((item) => item.text)).toEqual([
      "Starting Porch Lamp.",
      "I have not started that yet.",
    ]);
  });

  it("matches streamed prefixes across minor whitespace differences", () => {
    expect(
      matchStreamedPrefixEnd("Porch Lamp is ready.  Rain Chart next.", ["Porch Lamp is ready."]),
    ).toBe("Porch Lamp is ready.".length);
    expect(matchStreamedPrefixEnd("Nothing started.", ["Porch Lamp is ready."])).toBe(-1);
  });
});
