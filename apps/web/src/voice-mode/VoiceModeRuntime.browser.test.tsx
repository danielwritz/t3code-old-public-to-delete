import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { useScreenThreadStore } from "../screenThread/screenThreadState";
import { moveVoiceCallBySpeech } from "./voiceCallIntents";
import { createLocalVoiceLab, type LocalVoiceControlClient } from "./localVoiceControlClient";
import { SECOND_LOOK_HEADER } from "./assistant/callHelper/callHelperSecondLook";
import { DIRECT_AUDIO_BRIEF_PROMPT } from "./voiceMessageFormat";
import type { VoiceMicCaptureConfig } from "./voiceMicCapture";
import { VoiceModeRuntime, type VoiceRuntimeDrivers } from "./VoiceModeRuntime";
import { useVoiceModeStore } from "./voiceModeStore";
import { VoiceNarrationQueue } from "./voiceNarrationQueue";
import { lookupVoiceTranscript, useVoiceTranscriptStore } from "./voiceTranscriptStore";
import { dispatchVoiceUtterance } from "./voiceTurnDispatch";

const envId = "env-local" as EnvironmentId;
const refA = scopeThreadRef(envId, "thread-a" as ThreadId);
const refB = scopeThreadRef(envId, "thread-b" as ThreadId);
const keyA = scopedThreadKey(refA);

function makeUtterance(labelValue: number) {
  const pcm16k = new Float32Array(new ArrayBuffer(1600 * 4));
  pcm16k[0] = labelValue;
  return { pcm16k, sampleRate: 16_000, durationMs: 500 };
}

function makeProjection(input: {
  readonly turnItems: ReadonlyArray<{
    readonly id: string;
    readonly type: "assistant_message" | "reasoning";
    readonly ordinal: number;
    readonly text: string;
    readonly streaming: boolean;
    readonly startedAt?: string;
    readonly completedAt?: string | null;
    readonly updatedAt?: string;
    readonly runId?: string;
  }>;
  readonly runs?: ReadonlyArray<{
    readonly id: string;
    readonly userMessageId: string;
    readonly status: string;
  }>;
  readonly messages?: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly text: string;
    readonly createdBy?: string;
    readonly senderThreadId?: string;
    readonly scheduledTaskId?: string;
  }>;
}) {
  return {
    thread: { title: "Voice Thread", modelSelection: null },
    runs: input.runs ?? [],
    messages: input.messages ?? [],
    runtimeRequests: [],
    subagents: [],
    turnItems: input.turnItems,
  };
}

function createTestHarness() {
  useVoiceModeStore.getState().resetAllForTests();
  let micConfig: VoiceMicCaptureConfig | null = null;
  let micStopCount = 0;
  let currentProjection: unknown = null;
  let speaking = false;
  const stopListeners = new Set<(threadKey: string | null) => void>();
  const enqueueSpy = vi.fn();
  const stopWhispersSpy = vi.fn();
  const dispatchSpy = vi.fn();

  const drivers: Partial<VoiceRuntimeDrivers> = {
    readThreadProjection: () => currentProjection as never,
    readShell: () =>
      ({
        title: "Voice Thread",
        modelSelection: null,
        runtimeMode: "full-access",
        runtime: null,
      }) as never,
    getShell: () => null,
    readProviders: () => undefined,
    // These cases send each clip at once; the stitching cases below turn the hold on.
    stitchGraceMs: 0,
    readConnection: () => null,
    readTranscriptionDestination: () => ({}),
    playChime: () => {},
    // Never reach the real local voice server or local lab bridge from a test.
    probeLocalKokoro: async () => ({ available: false, loading: false }),
    localVoiceLab: createLocalVoiceLab({
      manifest: async () => null,
      command: async () => ({ ok: false, reason: "disconnected" }),
    }),
    createMicCapture: (config) => {
      micConfig = config;
      return {
        start: () => {
          config.onReady();
          return Promise.resolve();
        },
        flushPushToTalk: () => {},
        stop: () => {
          micStopCount++;
        },
      };
    },
    dispatchUtterance: (...args) => dispatchSpy(...args) as never,
    narrationQueue: {
      setEnvironmentCapabilities: () => {},
      isSpeaking: () => speaking,
      enqueue: (item) => {
        enqueueSpy(item);
        speaking = true;
        return true;
      },
      onStop: (listener) => {
        stopListeners.add(listener);
        return () => stopListeners.delete(listener);
      },
      stopAll: () => {
        speaking = false;
        for (const listener of stopListeners) listener(null);
      },
      stopThread: (threadKey) => {
        speaking = false;
        for (const listener of stopListeners) listener(threadKey);
      },
      stopWhispersForThread: (threadKey) => {
        stopWhispersSpy(threadKey);
      },
    },
  };

  return {
    drivers,
    enqueueSpy,
    stopWhispersSpy,
    dispatchSpy,
    getMicConfig: () => micConfig,
    getMicStopCount: () => micStopCount,
    setProjection: (next: unknown) => {
      currentProjection = next;
    },
    [Symbol.dispose]() {
      useVoiceModeStore.getState().resetAllForTests();
      stopListeners.clear();
    },
  };
}

describe("VoiceModeRuntime regressions", () => {
  it("sends consecutive utterances in FIFO order without aborting on new speech or Mute, and aborts only on leaving the call", async () => {
    using harness = createTestHarness();

    const resolvers: Array<() => void> = [];
    const dispatchEvents: string[] = [];

    harness.dispatchSpy.mockImplementation(
      (
        utterance: { readonly pcm16k: Float32Array },
        context: {
          readonly threadRef: { readonly threadId: string };
          readonly signal?: AbortSignal;
        },
      ) =>
        new Promise((resolve) => {
          const id = Math.round(utterance.pcm16k[0] ?? 0);
          dispatchEvents.push(`start:${id}:${context.threadRef.threadId}`);
          context.signal?.addEventListener(
            "abort",
            () => {
              dispatchEvents.push(`abort:${id}`);
              resolve(null);
            },
            { once: true },
          );
          resolvers.push(() => {
            dispatchEvents.push(`done:${id}`);
            resolve({ route: "local-stt", transcript: `msg-${id}`, routeLabel: "Local STT" });
          });
        }),
    );

    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    expect(harness.getMicConfig()).not.toBeNull();

    // Utterance 1 starts on Thread A, then finishes while Utterance 2 arrives before #1 resolves.
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(false);
      harness.getMicConfig()!.onUtterance(makeUtterance(1));
      harness.getMicConfig()!.onSpeechStart(false);
      harness.getMicConfig()!.onUtterance(makeUtterance(2));
    });

    // Only #1 should have started; #2 is queued behind it and #1 was NOT aborted.
    expect(dispatchEvents).toEqual(["start:1:thread-a"]);

    // Press Mic Mute while #1 is still uploading/transcribing and #2 is queued.
    await act(async () => {
      useVoiceModeStore.getState().setMicMuted(true);
    });

    // Mute stops capture ONLY, never aborts #1 or drops #2.
    expect(harness.getMicStopCount()).toBeGreaterThanOrEqual(1);
    expect(dispatchEvents).toEqual(["start:1:thread-a"]);

    // Resolve #1 -> #2 starts next in order.
    await act(async () => {
      resolvers[0]!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatchEvents).toEqual(["start:1:thread-a", "done:1", "start:2:thread-a"]);

    // Resolve #2 -> session exits `sending` cleanly to `thinking` even while muted.
    await act(async () => {
      resolvers[1]!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatchEvents).toEqual(["start:1:thread-a", "done:1", "start:2:thread-a", "done:2"]);
    expect(useVoiceModeStore.getState().sessions[keyA]?.phase).toBe("thinking");
    expect(useVoiceModeStore.getState().micPhase).toBe("idle");

    // Leaving the thread DOES abort an active in-flight dispatch for that thread.
    await act(async () => {
      useVoiceModeStore.getState().setMicMuted(false);
    });
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(false);
      harness.getMicConfig()!.onUtterance(makeUtterance(3));
    });
    expect(dispatchEvents).toContain("start:3:thread-a");
    await act(async () => {
      useVoiceModeStore.getState().leaveThread(keyA);
    });
    expect(dispatchEvents).toContain("abort:3");

    // Switching mic target mid-sentence still delivers to the thread targeted at speech start.
    // Rejoining restarts the mic; speech comes from that new capture.
    await act(async () => {
      useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
      useVoiceModeStore
        .getState()
        .joinThread({ threadRef: refB, title: "Thread B", focusMic: false });
    });
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(false);
      useVoiceModeStore.getState().setMicTarget(scopedThreadKey(refB));
      harness.getMicConfig()!.onUtterance(makeUtterance(4));
    });
    expect(dispatchEvents).toContain("start:4:thread-a");
  });

  it("ignores older history pages loaded on scroll-up while speaking genuinely new replies", async () => {
    using harness = createTestHarness();

    harness.setProjection(
      makeProjection({
        turnItems: [
          {
            id: "msg-join",
            type: "assistant_message",
            ordinal: 10,
            text: "Existing reply before joining voice mode.",
            streaming: false,
            updatedAt: "2026-12-14T18:00:00.000Z",
          },
        ],
      }),
    );

    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    useVoiceModeStore.getState().setMicMuted(true);
    await using screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    expect(harness.enqueueSpy).not.toHaveBeenCalled();

    // User scrolls up and older history pages merge into projection.turnItems (lower ordinals).
    harness.setProjection(
      makeProjection({
        turnItems: [
          {
            id: "msg-old-1",
            type: "assistant_message",
            ordinal: 2,
            text: "Old reply from last week.",
            streaming: false,
            updatedAt: "2026-12-07T18:00:00.000Z",
          },
          {
            id: "msg-old-2",
            type: "assistant_message",
            ordinal: 4,
            text: "Another old reply.",
            streaming: false,
            updatedAt: "2026-12-08T18:00:00.000Z",
          },
          {
            id: "msg-join",
            type: "assistant_message",
            ordinal: 10,
            text: "Existing reply before joining voice mode.",
            streaming: false,
            updatedAt: "2026-12-14T18:00:00.000Z",
          },
        ],
      }),
    );
    await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    expect(harness.enqueueSpy).not.toHaveBeenCalled();

    // A genuinely new reply arrives after join (higher ordinal) -> MUST speak.
    harness.setProjection(
      makeProjection({
        turnItems: [
          {
            id: "msg-old-1",
            type: "assistant_message",
            ordinal: 2,
            text: "Old reply from last week.",
            streaming: false,
            updatedAt: "2026-12-07T18:00:00.000Z",
          },
          {
            id: "msg-join",
            type: "assistant_message",
            ordinal: 10,
            text: "Existing reply before joining voice mode.",
            streaming: false,
            updatedAt: "2026-12-14T18:00:00.000Z",
          },
          {
            id: "msg-new",
            type: "assistant_message",
            ordinal: 12,
            text: "The build finished cleanly.",
            streaming: false,
            updatedAt: "2026-12-14T18:05:00.000Z",
          },
        ],
      }),
    );
    await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(1);
    expect(harness.enqueueSpy).toHaveBeenCalledWith(
      expect.objectContaining({ text: "The build finished cleanly." }),
    );
  });

  it("suppresses the rest of a streaming reply after barge-in while allowing the next reply to speak", async () => {
    using harness = createTestHarness();

    harness.setProjection(makeProjection({ turnItems: [] }));
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    // First sentence arrives while streaming.
    harness.setProjection(
      makeProjection({
        turnItems: [
          {
            id: "msg-stream-1",
            type: "assistant_message",
            ordinal: 2,
            text: "First spoken sentence is already ready. And the second sentence is still",
            streaming: true,
          },
        ],
      }),
    );
    await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(1);
    expect(harness.enqueueSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "First spoken sentence is already ready." }),
    );

    // User barges in mid-stream!
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(true);
    });

    // Later chunks of the SAME streaming message arrive and finish -> MUST stay silent.
    harness.setProjection(
      makeProjection({
        turnItems: [
          {
            id: "msg-stream-1",
            type: "assistant_message",
            ordinal: 2,
            text: "First spoken sentence is already ready. And the second sentence is still streaming after interruption.",
            streaming: false,
          },
        ],
      }),
    );
    await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(1);

    // The NEXT reply (new message ID) arrives -> MUST speak normally.
    harness.setProjection(
      makeProjection({
        turnItems: [
          {
            id: "msg-stream-1",
            type: "assistant_message",
            ordinal: 2,
            text: "First spoken sentence is already ready. And the second sentence is still streaming after interruption.",
            streaming: false,
          },
          {
            id: "msg-stream-2",
            type: "assistant_message",
            ordinal: 4,
            text: "Got it, switching gears right away.",
            streaming: false,
          },
        ],
      }),
    );
    await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(2);
    expect(harness.enqueueSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "Got it, switching gears right away." }),
    );
  });

  it("tells a helper's finish plainly and never reads an agent report that lands mid-turn (#19)", async () => {
    using harness = createTestHarness();
    const helperTitle = "Garden fix 1: water the tomatoes";
    const report = [
      "Garden fix 1 memo: tomatoes watered.",
      "",
      "| Bed | Before | Now |",
      "| --- | --- | --- |",
      "| north | 4 L | 2 L |",
      "| south | 3 L | 2 L |",
      "",
      "**Water per day** stays the same.",
      "",
      "| Plant | Count |",
      "| --- | --- |",
      "| basil | 6 |",
      "",
      "x".repeat(3_000),
    ].join("\n");
    const reply = [
      "The tomatoes are watered.",
      "The roses come next.",
      "The hose needs one more fix.",
      "The north bed is still drying.",
    ];
    const projectionWith = (helperStatus: string, turnItems: ReadonlyArray<unknown>) => ({
      ...makeProjection({ turnItems: [] }),
      subagents: [{ id: "subagent-garden-fix", title: helperTitle, status: helperStatus }],
      turnItems,
    });

    harness.setProjection(projectionWith("running", []));
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    // The helper finishes, its report arrives as an agent message, then the thread answers.
    harness.setProjection(
      projectionWith("completed", [
        { id: "agent-report", type: "user_message", ordinal: 2, text: report, streaming: false },
        {
          id: "reply-after-report",
          type: "assistant_message",
          ordinal: 3,
          text: reply.join(" "),
          streaming: false,
        },
      ]),
    );
    await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);

    const spoken = harness.enqueueSpy.mock.calls.map(([item]) => (item as { text: string }).text);
    expect(spoken.filter((text) => text === "A helper finished.")).toHaveLength(1);
    expect(spoken.filter((text) => text !== "A helper finished.")).toEqual(reply);
    for (const text of spoken) {
      expect(text).not.toContain("Garden fix");
      expect(text).not.toContain("|");
      expect(text).not.toContain("memo");
      expect(text).not.toContain("Water per day");
    }
  });

  it("never reads out or whispers the call helper's second look, even once its turn ends", async () => {
    using harness = createTestHarness();
    harness.setProjection(makeProjection({ turnItems: [] }));
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);
    const messages = [
      { id: "note-1", role: "user", text: `${SECOND_LOOK_HEADER}\nHeard: "Water the garden"` },
    ];
    const show = async (
      status: string,
      ...turnItems: Parameters<typeof makeProjection>[0]["turnItems"][number][]
    ) => {
      const runs = [{ id: "run-look", userMessageId: "note-1", status }];
      harness.setProjection(makeProjection({ turnItems, runs, messages }));
      await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    };
    const thought = {
      id: "think-look",
      type: "reasoning",
      ordinal: 5,
      text: "Checking the garden job. It looks right. Done",
      streaming: true,
      runId: "run-look",
    } as const;
    await show("running", thought);
    // The reply settles after the run: the last sentence is where a one-word reply would leak.
    await show(
      "completed",
      { ...thought, streaming: false },
      {
        id: "look-reply",
        type: "assistant_message",
        ordinal: 6,
        text: "Fine.",
        streaming: false,
        runId: "run-look",
      },
    );
    expect(harness.enqueueSpy).not.toHaveBeenCalled();

    await show("completed", {
      id: "reply-2",
      type: "assistant_message",
      ordinal: 7,
      text: "The lamps are on.",
      streaming: false,
      runId: "run-2",
    });
    expect(harness.enqueueSpy.mock.calls.map(([item]) => item.text)).toEqual(["The lamps are on."]);
  });

  it("delivers one chime per result and only the teaser when T3 is behind", async () => {
    using harness = createTestHarness();
    const playChime = vi.fn();
    const judge = vi.fn(async () => "brief_chime" as const);
    const drivers = { ...harness.drivers, playChime, readoutJudge: () => judge };
    const store = useVoiceModeStore.getState();
    store.updateSettings({ speakerChimes: true });
    store.joinThread({ threadRef: refA, title: "Porch Lamp" });
    harness.setProjection(makeProjection({ turnItems: [] }));
    await using screen = await render(<VoiceModeRuntime drivers={drivers} />);
    const show = async (visible: boolean, ordinal: number) => {
      useScreenThreadStore.getState().setCurrent({ kind: "none", since: 1, visible });
      harness.setProjection({
        ...makeProjection({
          messages: [{ id: "job", role: "user", text: "Check", scheduledTaskId: "lamp" }],
          runs: [{ id: "run", status: "completed", userMessageId: "job" }],
          turnItems: [
            {
              id: String(ordinal),
              ordinal,
              runId: "run",
              type: "assistant_message",
              text: "Porch Lamp result available.",
              streaming: false,
            },
          ],
        }),
        thread: { title: "Porch Lamp", modelSelection: null },
      });
      await screen.rerender(<VoiceModeRuntime drivers={drivers} />);
    };
    try {
      await show(true, 2);
      expect(harness.enqueueSpy).not.toHaveBeenCalled();
      expect(useVoiceModeStore.getState().helperActionCues[0]?.title).toBe(
        "Porch Lamp update ready.",
      );
      await show(false, 3);
      await show(false, 3);
      expect(judge).toHaveBeenCalledTimes(2);
      expect(playChime).toHaveBeenCalledTimes(2);
      expect(harness.enqueueSpy.mock.calls.map(([item]) => item.text)).toEqual([
        "Porch Lamp update ready.",
      ]);
    } finally {
      useScreenThreadStore.getState().setCurrent(null);
    }
  });

  it("holds routine replies to agent messages and scheduled tasks, and speaks asks and trouble", async () => {
    using harness = createTestHarness();
    harness.setProjection(makeProjection({ turnItems: [] }));
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);
    const messages = [
      { id: "m-agent", role: "user", text: "Status", createdBy: "agent", senderThreadId: "porch" },
      { id: "m-task", role: "user", text: "Daily check", scheduledTaskId: "rain-daily" },
      { id: "m-user", role: "user", text: "Is the fence done?", createdBy: "user" },
    ];
    const runs = [
      { id: "run-agent", userMessageId: "m-agent", status: "running" },
      { id: "run-task", userMessageId: "m-task", status: "running" },
      { id: "run-user", userMessageId: "m-user", status: "running" },
    ];
    const reply = (id: string, runId: string, ordinal: number, text: string, streaming: boolean) =>
      ({ id, type: "assistant_message", ordinal, text, streaming, runId }) as const;
    const show = async (
      ...turnItems: Parameters<typeof makeProjection>[0]["turnItems"][number][]
    ) => {
      harness.setProjection(makeProjection({ turnItems, runs, messages }));
      await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    };
    const spoken = () => harness.enqueueSpy.mock.calls.map(([item]) => item.text);

    // Its first sentence is complete, but nothing plays while the gate waits for the rest.
    await show(reply("a1", "run-agent", 2, "Filed the porch lamp checklist. Tests are", true));
    expect(spoken()).toEqual([]);
    await show(
      reply("a1", "run-agent", 2, "Filed the porch lamp checklist. Tests are running.", false),
    );
    await show(reply("t1", "run-task", 3, "Nightly rain chart backup finished.", false));
    expect(spoken()).toEqual([]);

    await show(reply("t2", "run-task", 4, "The rain chart export fails on the last step.", false));
    await show(reply("a2", "run-agent", 5, "Cedar posts are out. Switch to redwood?", false));
    await show(reply("u1", "run-user", 6, "Yes, the fence is done.", false));
    expect(spoken()).toEqual([
      "The rain chart export fails on the last step.",
      "Cedar posts are out.",
      "Switch to redwood?",
      "Yes, the fence is done.",
    ]);
  });

  it("stops narration when the user starts talking, even without the barge-in flag (#22)", async () => {
    using harness = createTestHarness();
    harness.setProjection(makeProjection({ turnItems: [] }));
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    harness.setProjection(
      makeProjection({
        turnItems: [
          {
            id: "msg-progress",
            type: "assistant_message",
            ordinal: 2,
            text: "Now running the slow tests. And then",
            streaming: true,
          },
        ],
      }),
    );
    await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(1);
    expect(harness.drivers.narrationQueue!.isSpeaking()).toBe(true);

    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(false);
    });
    expect(harness.drivers.narrationQueue!.isSpeaking()).toBe(false);
    expect(useVoiceModeStore.getState().micPhase).toBe("speech-detected");
  });

  it("prewarms local speech on join, streams live partial transcripts while speaking, and cancels on short-click abort", async () => {
    using harness = createTestHarness();
    const prewarmSpy = vi.fn();
    const feedSpy = vi.fn();
    const cancelSpy = vi.fn();
    let partialCallback:
      | ((text: { readonly committed: string; readonly tentative: string }) => void)
      | null = null;
    const fakeHandle = {
      feed: (pcm: Float32Array) => feedSpy(pcm[0]),
      finish: async () => ({ text: "deploy the fix", routeLabel: "Live Local STT" }),
      cancel: () => cancelSpy(),
      closed: Promise.resolve(),
    };

    const streamingDrivers: Partial<VoiceRuntimeDrivers> = {
      ...harness.drivers,
      readConnection: () => ({ httpBaseUrl: "http://127.0.0.1:3773" }) as never,
      prewarmSpeech: prewarmSpy,
      createLiveSpeechStream: (input) => {
        partialCallback = input.onPartial;
        return fakeHandle;
      },
    };

    harness.dispatchSpy.mockImplementation(
      async (
        _utterance: unknown,
        context: { readonly liveStream?: { readonly finish: () => Promise<unknown> } },
      ) => {
        expect(context.liveStream).toBe(fakeHandle);
        return { route: "local-stt", transcript: "deploy the fix", routeLabel: "Live Local STT" };
      },
    );

    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={streamingDrivers} />);

    // Prewarm runs immediately on join so the local GPU model is loaded before first speech.
    expect(prewarmSpy).toHaveBeenCalledTimes(1);

    // Speech starts with pre-roll chunks -> live stream opens and receives pre-roll + live chunks.
    const preRoll = new Float32Array([7]);
    const liveChunk = new Float32Array([8]);
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(false, [preRoll]);
      harness.getMicConfig()!.onSpeechChunk?.(liveChunk);
      partialCallback?.({ committed: "deploy", tentative: "the" });
    });
    expect(feedSpy).toHaveBeenNthCalledWith(1, 7);
    expect(feedSpy).toHaveBeenNthCalledWith(2, 8);
    expect(useVoiceModeStore.getState().liveTranscript).toBe("deploy");
    expect(useVoiceModeStore.getState().liveTranscriptTentative).toBe("the");

    // End of speech hands the live stream to dispatchUtterance.
    await act(async () => {
      harness.getMicConfig()!.onUtterance(makeUtterance(9));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harness.dispatchSpy).toHaveBeenCalledTimes(1);
    expect(useVoiceModeStore.getState().liveTranscript).toBe("deploy the fix");
    expect(useVoiceModeStore.getState().liveTranscriptTentative).toBe("");

    // Short false trigger cancels cleanly and closes the server stream without leaking.
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(false, [preRoll]);
      harness.getMicConfig()!.onSpeechCancel?.();
    });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(useVoiceModeStore.getState().liveTranscript).toBe("");
  });

  it("drops an in-progress utterance when leaving its thread in a multi-thread call instead of redirecting it to another thread", async () => {
    using harness = createTestHarness();
    const cancelSpy = vi.fn();
    const dispatchedTargets: string[] = [];

    const streamingDrivers: Partial<VoiceRuntimeDrivers> = {
      ...harness.drivers,
      readConnection: () => ({ httpBaseUrl: "http://127.0.0.1:3773" }) as never,
      prewarmSpeech: () => {},
      createLiveSpeechStream: () => ({
        feed: () => {},
        finish: async () => ({ text: "next message", routeLabel: "Live Local STT" }),
        cancel: () => cancelSpy(),
        closed: Promise.resolve(),
      }),
    };

    harness.dispatchSpy.mockImplementation(
      async (
        _utterance: unknown,
        context: { readonly threadRef: { readonly threadId: string } },
      ) => {
        dispatchedTargets.push(context.threadRef.threadId);
        return { route: "local-stt", transcript: "next message", routeLabel: "Live Local STT" };
      },
    );

    // Two threads active: Thread B joined first, then Thread A focused for mic.
    useVoiceModeStore.getState().joinThread({ threadRef: refB, title: "Thread B" });
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A", focusMic: true });
    await using _screen = await render(<VoiceModeRuntime drivers={streamingDrivers} />);

    // User starts speaking to Thread A, then clicks Leave on Thread A mid-utterance.
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(false, [new Float32Array([1])]);
      harness.getMicConfig()!.onSpeechChunk?.(new Float32Array([2]));
    });
    await act(async () => {
      useVoiceModeStore.getState().leaveThread(keyA);
    });
    // Live stream for Thread A is cancelled immediately, and micTarget shifts to Thread B, muted.
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(useVoiceModeStore.getState().micTargetKey).toBe(scopedThreadKey(refB));
    expect(useVoiceModeStore.getState().micMuted).toBe(true);

    // When the abandoned utterance ends (after silence hang-time or extra speech), it MUST NOT go to Thread B.
    await act(async () => {
      harness.getMicConfig()!.onUtterance(makeUtterance(10));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatchedTargets).toEqual([]);
    expect(useVoiceModeStore.getState().micPhase).toBe("idle");

    // After a click unmutes Thread B, a brand-new utterance goes to Thread B cleanly.
    await act(async () => {
      useVoiceModeStore.getState().toggleThreadMic(scopedThreadKey(refB));
    });
    expect(useVoiceModeStore.getState().micMuted).toBe(false);
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(false, [new Float32Array([3])]);
      harness.getMicConfig()!.onUtterance(makeUtterance(11));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatchedTargets).toEqual(["thread-b"]);
  });

  it("whispers live thinking but never old thinking, cuts over to the reply, and respects barge-in and the toggle", async () => {
    using harness = createTestHarness();
    const enqueued = () =>
      harness.enqueueSpy.mock.calls.map(([item]) => ({ kind: item.kind, text: item.text }));
    const thinking = (id: string, ordinal: number, text: string, streaming: boolean) =>
      ({ id, type: "reasoning", ordinal, text, streaming }) as const;

    harness.setProjection(
      makeProjection({
        turnItems: [
          thinking("think-join", 10, "Started before the call. Still going on", true),
          thinking("think-done", 9, "Finished before the call began.", false),
        ],
      }),
    );
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);
    const show = async (
      ...turnItems: Parameters<typeof makeProjection>[0]["turnItems"][number][]
    ) => {
      harness.setProjection(makeProjection({ turnItems }));
      await screen.rerender(<VoiceModeRuntime drivers={harness.drivers} />);
    };

    // Scrolling up pages in old thinking, even a trace left marked as streaming: stay silent.
    const old = thinking("think-old", 3, "An old settled thought from last week.", false);
    const oldStuck = thinking("think-stuck", 4, "An old thought that never settled. Ever", true);
    const joined = thinking("think-join", 10, "Started before the call. Still going on", true);
    await show(old, oldStuck, joined);
    expect(harness.enqueueSpy).not.toHaveBeenCalled();

    // Thinking in progress at join whispers only what is new since then.
    await show(
      old,
      oldStuck,
      thinking("think-join", 10, "Started before the call. Still going on now. Next", true),
    );
    expect(enqueued()).toEqual([{ kind: "whisper", text: "Still going on now." }]);
    expect(harness.enqueueSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadKey: keyA, announceSpeaker: false }),
    );

    // The real reply cuts the whisper before its first sentence is queued, and blocks new ones.
    harness.enqueueSpy.mockClear();
    const thought = thinking("think-2", 12, "Let me look at the failing test. Then", true);
    await show(thought);
    expect(enqueued()).toEqual([{ kind: "whisper", text: "Let me look at the failing test." }]);
    expect(harness.stopWhispersSpy).not.toHaveBeenCalled();
    await show(thinking("think-2", 12, "Let me look at the failing test. Then fix it.", true), {
      id: "reply-1",
      type: "assistant_message",
      ordinal: 13,
      text: "The test was failing on a typo. I fixed",
      streaming: true,
    });
    expect(enqueued().slice(1)).toEqual([
      { kind: undefined, text: "The test was failing on a typo." },
    ]);
    expect(harness.stopWhispersSpy).toHaveBeenCalledWith(keyA);
    expect(harness.stopWhispersSpy.mock.invocationCallOrder[0]).toBeLessThan(
      harness.enqueueSpy.mock.invocationCallOrder[1]!,
    );

    // Barge-in silences the rest of the current thought, but not the next one.
    harness.enqueueSpy.mockClear();
    await show(thinking("think-3", 20, "First part of this thought is here. Second", true));
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      harness.getMicConfig()!.onSpeechStart(true);
      harness.getMicConfig()!.onSpeechCancel?.();
    });
    const interrupted = "First part of this thought is here. Second part stays silent. ";
    await show(thinking("think-3", 20, interrupted, true));
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(1);
    await show(thinking("think-4", 21, "A fresh thought speaks again. And", true));
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(2);

    // Turning the setting off stops the whisper at once and keeps later thinking silent.
    harness.stopWhispersSpy.mockClear();
    await act(async () => {
      useVoiceModeStore.getState().updateSettings({ whisperThinking: false });
    });
    expect(harness.stopWhispersSpy).toHaveBeenCalledWith(keyA);
    await show(thinking("think-5", 22, "This one is not whispered. Nor", true));
    expect(harness.enqueueSpy).toHaveBeenCalledTimes(2);
  });
});

/** A live speech stream that records what it was fed and whether it was cancelled. */
function makeFakeLiveStream() {
  const fed: number[] = [];
  let cancelled = 0;
  let onPartial:
    | ((text: { readonly committed: string; readonly tentative: string }) => void)
    | null = null;
  const handle = {
    feed: (pcm: Float32Array) => fed.push(pcm.length),
    finish: async () => ({ text: "streamed words", routeLabel: "Live Local STT" }),
    cancel: () => {
      cancelled++;
    },
    closed: Promise.resolve(),
  };
  return {
    handle,
    fed,
    cancelCount: () => cancelled,
    partial: (committed: string) => onPartial?.({ committed, tentative: "" }),
    bind: (callback: typeof onPartial) => {
      onPartial = callback;
    },
  };
}

function stitchHarness(options: { readonly graceMs?: number } = {}) {
  const harness = createTestHarness();
  const streams: Array<ReturnType<typeof makeFakeLiveStream>> = [];
  const dispatched: Array<{
    readonly samples: number;
    readonly firstSample: number;
    readonly thread: string;
    readonly liveStream: unknown;
  }> = [];
  harness.dispatchSpy.mockImplementation(
    async (
      utterance: { readonly pcm16k: Float32Array },
      context: { readonly threadRef: { readonly threadId: string }; readonly liveStream?: unknown },
    ) => {
      dispatched.push({
        samples: utterance.pcm16k.length,
        firstSample: Math.round(utterance.pcm16k[0] ?? 0),
        thread: context.threadRef.threadId,
        liveStream: context.liveStream ?? null,
      });
      return { route: "local-stt", transcript: "sent", routeLabel: "Local STT" };
    },
  );
  const drivers: Partial<VoiceRuntimeDrivers> = {
    ...harness.drivers,
    stitchGraceMs: options.graceMs ?? 850,
    readConnection: () => ({ httpBaseUrl: "http://127.0.0.1:3773" }) as never,
    prewarmSpeech: () => {},
    createLiveSpeechStream: (input) => {
      const stream = makeFakeLiveStream();
      stream.bind(input.onPartial);
      streams.push(stream);
      return stream.handle;
    },
  };
  return Object.assign(harness, {
    drivers,
    streams,
    dispatched,
    mic: () => harness.getMicConfig()!,
  });
}

const advance = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });

describe("Voice clip stitching", () => {
  it("joins a pause and a resume into one clip on one live stream, sent once after the hold", async () => {
    using harness = stitchHarness();
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);
    using _timers = fakeTimers();

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.streams[0]!.partial("so I was thinking");
      harness.mic().onUtterance(makeUtterance(1));
    });
    expect(harness.dispatched).toEqual([]);
    expect(useVoiceModeStore.getState().stitchPending).toBe(true);
    await advance(500);
    expect(harness.dispatched).toEqual([]);

    // Talking again before the hold ends continues the same clip and keeps the words on screen.
    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
    });
    expect(harness.streams).toHaveLength(1);
    expect(harness.streams[0]!.fed).toEqual([1_600, 2_880, 1_600]);
    expect(useVoiceModeStore.getState().liveTranscript).toBe("so I was thinking");
    await advance(5_000);
    expect(harness.dispatched).toEqual([]);

    await act(async () => {
      harness.mic().onUtterance(makeUtterance(2));
    });
    await advance(849);
    expect(harness.dispatched).toEqual([]);
    await advance(1);
    expect(harness.dispatched).toEqual([
      {
        samples: 1_600 + 2_880 + 1_600,
        firstSample: 1,
        thread: "thread-a",
        liveStream: harness.streams[0]!.handle,
      },
    ]);
    expect(harness.streams[0]!.cancelCount()).toBe(0);
    expect(useVoiceModeStore.getState().stitchPending).toBe(false);
  });

  it("a progress line in the pause waits, so resuming joins the clip instead of sending half (#22)", async () => {
    using harness = stitchHarness();
    const plays: Array<{ text: string; finish: () => void }> = [];
    const narrationQueue = new VoiceNarrationQueue({
      playChime: () => {},
      createSystemPlayer: (text) => {
        let finish: () => void = () => {};
        const done = new Promise<void>((resolve) => {
          finish = resolve;
        });
        return {
          kind: "system",
          play: () => {
            plays.push({ text, finish });
            return done;
          },
          stop: () => finish(),
        };
      },
    });
    const drivers = { ...harness.drivers, narrationQueue };
    harness.setProjection(makeProjection({ turnItems: [] }));
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    useVoiceModeStore.getState().updateSettings({ ttsProvider: "system" });
    await using screen = await render(<VoiceModeRuntime drivers={drivers} />);
    using _timers = fakeTimers();

    // The user pauses mid-sentence: the clip is held.
    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(1));
    });
    expect(useVoiceModeStore.getState().stitchPending).toBe(true);

    // The busy agent posts a progress line in that pause. It must wait.
    harness.setProjection(
      makeProjection({
        turnItems: [
          {
            id: "msg-progress",
            type: "assistant_message",
            ordinal: 2,
            text: "Now running the slow tests.",
            streaming: false,
          },
        ],
      }),
    );
    await screen.rerender(<VoiceModeRuntime drivers={drivers} />);
    await act(async () => {});
    expect(plays).toEqual([]);
    // The mic keeps its normal threshold, so it hears the user go on.
    expect(harness.mic().isAgentSpeaking()).toBe(false);

    await advance(500);
    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
    });
    await advance(5_000);
    expect(harness.dispatched).toEqual([]);
    expect(plays).toEqual([]);

    await act(async () => {
      harness.mic().onUtterance(makeUtterance(2));
    });
    await advance(850);
    expect(harness.dispatched).toHaveLength(1);
    expect(harness.dispatched[0]).toMatchObject({ samples: 1_600 + 2_880 + 1_600 });
    // Only now, with the user done, does the line play.
    await act(async () => {});
    expect(plays.map((p) => p.text)).toEqual(["Now running the slow tests."]);
    narrationQueue.stopAll();
  });

  it("keeps a held clip through a noise blip and sends it when the hold ends", async () => {
    using harness = stitchHarness();
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);
    using _timers = fakeTimers();

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(1));
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onSpeechCancel?.();
    });
    expect(harness.streams[0]!.cancelCount()).toBe(0);
    expect(useVoiceModeStore.getState().stitchPending).toBe(true);
    await advance(850);
    expect(harness.dispatched).toEqual([
      {
        samples: 1_600,
        firstSample: 1,
        thread: "thread-a",
        liveStream: harness.streams[0]!.handle,
      },
    ]);
  });

  it("sends a held clip at once on Mic Mute, and to its own thread when the mic moves", async () => {
    using harness = stitchHarness();
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    useVoiceModeStore
      .getState()
      .joinThread({ threadRef: refB, title: "Thread B", focusMic: false });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);
    using _timers = fakeTimers();

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(1));
    });
    await act(async () => {
      useVoiceModeStore.getState().setMicMuted(true);
    });
    expect(harness.dispatched.map((entry) => [entry.firstSample, entry.thread])).toEqual([
      [1, "thread-a"],
    ]);

    await act(async () => {
      useVoiceModeStore.getState().setMicMuted(false);
    });
    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(2));
    });
    await act(async () => {
      useVoiceModeStore.getState().setMicTarget(scopedThreadKey(refB));
    });
    expect(harness.dispatched.map((entry) => [entry.firstSample, entry.thread])).toEqual([
      [1, "thread-a"],
      [2, "thread-a"],
    ]);
    expect(useVoiceModeStore.getState().stitchPending).toBe(false);
  });

  it("drops a held clip when its thread is left", async () => {
    using harness = stitchHarness();
    useVoiceModeStore.getState().joinThread({ threadRef: refB, title: "Thread B" });
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);
    using _timers = fakeTimers();

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(1));
    });
    await act(async () => {
      useVoiceModeStore.getState().leaveThread(keyA);
    });
    expect(harness.streams[0]!.cancelCount()).toBe(1);
    await advance(5_000);
    expect(harness.dispatched).toEqual([]);
    expect(useVoiceModeStore.getState().stitchPending).toBe(false);
  });

  it("still sends speech spoken to a thread whose call moved away, and cancels it when the moved call ends", async () => {
    using harness = stitchHarness({ graceMs: 0 });
    const sent: Array<{ readonly firstSample: number; readonly thread: string }> = [];
    const signals: AbortSignal[] = [];
    const releases: Array<() => void> = [];
    harness.dispatchSpy.mockImplementation(
      (
        utterance: { readonly pcm16k: Float32Array },
        context: {
          readonly threadRef: { readonly threadId: string };
          readonly signal: AbortSignal;
        },
      ) => {
        sent.push({
          firstSample: Math.round(utterance.pcm16k[0] ?? 0),
          thread: context.threadRef.threadId,
        });
        signals.push(context.signal);
        return new Promise((resolve) =>
          releases.push(() =>
            resolve({ route: "local-stt", transcript: "sent", routeLabel: "Local STT" }),
          ),
        );
      },
    );
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    await act(async () => {
      for (const id of [1, 2]) {
        harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
        harness.mic().onUtterance(makeUtterance(id));
      }
    });
    await act(async () => {
      useVoiceModeStore.getState().transferCall(keyA, { threadRef: refB, title: "Thread B" });
    });
    expect(useVoiceModeStore.getState().sessionOrder).toEqual([scopedThreadKey(refB)]);
    expect(signals[0]!.aborted).toBe(false);

    await act(async () => {
      releases[0]!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sent).toEqual([
      { firstSample: 1, thread: "thread-a" },
      { firstSample: 2, thread: "thread-a" },
    ]);

    await act(async () => {
      useVoiceModeStore.getState().leaveThread(scopedThreadKey(refB));
    });
    expect(useVoiceModeStore.getState().sessionOrder).toEqual([]);
    expect(signals[1]!.aborted).toBe(true);
    expect(sent.map((entry) => entry.thread)).not.toContain("thread-b");
  });

  it("moves the call when the user says so, and sends those words to no thread", async () => {
    using harness = stitchHarness({ graceMs: 0 });
    const heard = ["Move this call to Garden.", "Plant the tulips."];
    const sent: string[] = [];
    const announce = vi.fn();
    harness.dispatchSpy.mockImplementation((utterance, context) =>
      dispatchVoiceUtterance(utterance, {
        ...context,
        drivers: {
          startTurn: async (input) => {
            sent.push(`${input.input.threadId}: ${input.input.message.text}`);
          },
        },
      }),
    );
    const drivers: Partial<VoiceRuntimeDrivers> = {
      ...harness.drivers,
      createLiveSpeechStream: () => {
        const text = heard.shift() ?? "";
        return {
          feed: () => {},
          finish: async () => ({ text, routeLabel: "Live Local STT" }),
          cancel: () => {},
          closed: Promise.resolve(),
        } as never;
      },
      moveCallBySpeech: (fromKey, words) =>
        moveVoiceCallBySpeech(fromKey, words, {
          threads: () => [{ threadRef: refB, title: "Garden" }],
          everything: () => null,
          screenThread: () => null,
          announce,
        }),
    };
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Notes" });
    await using _screen = await render(<VoiceModeRuntime drivers={drivers} />);

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(1));
    });
    await vi.waitFor(() =>
      expect(useVoiceModeStore.getState().sessionOrder).toEqual([scopedThreadKey(refB)]),
    );
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      scopedThreadKey(refB),
      "You’re now talking to Garden.",
    );

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(2));
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatch(/^thread-b: Plant the tulips\./);
    expect(sent.join("\n")).not.toMatch(/Move this call/);
  });

  it("announces a connected local lab once, lets it take a command, and sends other words on", async () => {
    using harness = stitchHarness({ graceMs: 0 });
    const heard = ["Give me a long plank.", "The plank grip feels loose.", "Give me a plank."];
    const lateReply = Promise.withResolvers<string>();
    const sent: string[] = [];
    const commands: unknown[] = [];
    harness.dispatchSpy.mockImplementation((utterance, context) =>
      dispatchVoiceUtterance(utterance, {
        ...context,
        drivers: {
          startTurn: async (input) => {
            sent.push(input.input.message.text);
          },
        },
      }),
    );
    const bench: LocalVoiceControlClient = {
      manifest: async () => ({
        name: "Workshop Sandbox",
        fields: [
          {
            key: "playerTool",
            role: "self",
            kind: "tool",
            values: [{ id: "long-plank", label: "Long plank", aliases: ["plank"] }],
          },
        ],
      }),
      command: async (patch) => {
        commands.push(patch);
        if (commands.length === 2) return { ok: true, spoken: await lateReply.promise };
        return { ok: true, spoken: "Long plank ready." };
      },
    };
    const drivers: Partial<VoiceRuntimeDrivers> = {
      ...harness.drivers,
      localVoiceLab: createLocalVoiceLab(bench),
      createLiveSpeechStream: () => {
        const text = heard.shift() ?? "";
        return {
          feed: () => {},
          finish: async () => ({ text, routeLabel: "Live Local STT" }),
          cancel: () => {},
          closed: Promise.resolve(),
        } as never;
      },
    };
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Workshop notes" });
    await using _screen = await render(<VoiceModeRuntime drivers={drivers} />);
    const spoken = () =>
      harness.enqueueSpy.mock.calls.map(([item]) => (item as { readonly text: string }).text);
    await vi.waitFor(() =>
      expect(spoken()).toContain("Workshop Sandbox connected for voice control."),
    );

    for (const label of [1, 2]) {
      await act(async () => {
        harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
        harness.mic().onUtterance(makeUtterance(label));
      });
    }
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(commands).toEqual([{ playerTool: "long-plank" }]);
    expect(sent[0]).toMatch(/^The plank grip feels loose\./);
    expect(spoken().filter((line) => line.includes("connected for voice control"))).toHaveLength(1);
    expect(spoken()).toContain("Long plank ready.");

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(3));
    });
    await vi.waitFor(() => expect(commands).toHaveLength(2));
    await act(async () => {
      useVoiceModeStore.getState().leaveThread(keyA);
    });
    await act(async () => {
      lateReply.resolve("Late reply.");
      await harness.dispatchSpy.mock.results.at(-1)?.value;
    });
    expect(spoken()).not.toContain("Late reply.");
    expect(sent).toHaveLength(1);
  });

  it("sends at once in push-to-talk or with Stitch pauses off", async () => {
    using harness = stitchHarness();
    useVoiceModeStore.getState().updateSettings({ captureMode: "push-to-talk" });
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(1));
    });
    expect(harness.dispatched.map((entry) => entry.firstSample)).toEqual([1]);

    await act(async () => {
      useVoiceModeStore
        .getState()
        .updateSettings({ captureMode: "hands-free", stitchPauses: false });
    });
    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(2));
    });
    expect(harness.dispatched.map((entry) => entry.firstSample)).toEqual([1, 2]);
    expect(useVoiceModeStore.getState().stitchPending).toBe(false);
  });

  it("joins clips for the same thread that queue up behind a turn still sending", async () => {
    using harness = stitchHarness({ graceMs: 0 });
    const releases: Array<() => void> = [];
    harness.dispatchSpy.mockImplementation(
      (
        utterance: { readonly pcm16k: Float32Array },
        context: {
          readonly threadRef: { readonly threadId: string };
          readonly liveStream?: unknown;
        },
      ) => {
        harness.dispatched.push({
          samples: utterance.pcm16k.length,
          firstSample: Math.round(utterance.pcm16k[0] ?? 0),
          thread: context.threadRef.threadId,
          liveStream: context.liveStream ?? null,
        });
        return new Promise((resolve) =>
          releases.push(() =>
            resolve({ route: "local-stt", transcript: "sent", routeLabel: "Local STT" }),
          ),
        );
      },
    );
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    await act(async () => {
      for (const id of [1, 2, 3]) {
        harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
        harness.mic().onUtterance(makeUtterance(id));
      }
    });
    // #1 is sending; #2 and #3 wait as one joined clip, transcribed whole.
    expect(harness.dispatched.map((entry) => entry.firstSample)).toEqual([1]);
    expect(harness.streams[1]!.cancelCount()).toBe(1);
    expect(harness.streams[2]!.cancelCount()).toBe(1);

    await act(async () => {
      releases[0]!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harness.dispatched.slice(1)).toEqual([
      { samples: 1_600 + 2_880 + 1_600, firstSample: 2, thread: "thread-a", liveStream: null },
    ]);
  });

  it("starts a Direct Provider Audio turn without waiting for its transcript, then fills it in", async () => {
    using harness = stitchHarness({ graceMs: 0 });
    useVoiceTranscriptStore.getState().resetForTests();
    const events: string[] = [];
    const transcript = Promise.withResolvers<string | null>();
    let backgroundStream: unknown = null;
    let sentText = "";
    harness.dispatchSpy.mockImplementation((utterance, context) =>
      dispatchVoiceUtterance(utterance, {
        ...context,
        modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" } as never,
        providers: [{ instanceId: "antigravity", driver: "antigravity", models: [] }] as never,
        drivers: {
          newMessageId: () => "message-voice-1" as never,
          uploadWav: async () => {
            events.push("upload");
            return {
              type: "file",
              id: "attachment-voice-1",
              name: "voice-mxo377rn.wav",
              mimeType: "audio/wav",
              sizeBytes: 44 + 64_000,
            } as never;
          },
          transcribeInBackground: (input) => {
            events.push("transcribe");
            backgroundStream = input.liveStream;
            return transcript.promise;
          },
          startTurn: async (input) => {
            events.push("startTurn");
            sentText = input.input.message.text;
          },
        },
      }),
    );
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={harness.drivers} />);

    await act(async () => {
      harness.mic().onSpeechStart(false, [new Float32Array(1_600)]);
      harness.mic().onUtterance(makeUtterance(1));
    });
    await vi.waitFor(() => expect(events).toContain("startTurn"));
    expect(events).toEqual(["upload", "transcribe", "startTurn"]);
    expect(sentText).toBe(DIRECT_AUDIO_BRIEF_PROMPT);
    // The live stream opened while speaking feeds the transcript, never the turn.
    expect(backgroundStream).toBe(harness.streams[0]!.handle);
    const lookup = () =>
      lookupVoiceTranscript(useVoiceTranscriptStore.getState(), {
        attachmentName: "voice-mxo377rn.wav",
      });
    expect(lookup()?.status).toBe("pending");

    await act(async () => {
      transcript.resolve("Ship the build tonight");
      await transcript.promise;
    });
    expect(
      lookupVoiceTranscript(useVoiceTranscriptStore.getState(), { messageId: "message-voice-1" }),
    ).toMatchObject({ status: "ready", text: "Ship the build tonight" });
    useVoiceTranscriptStore.getState().resetForTests();
  });
});

describe("Local Kokoro probe", () => {
  it("probes free local Kokoro with no T3 connection, looks once more while it loads, and stops on leave", async () => {
    using harness = createTestHarness();
    type Status = { readonly available: boolean; readonly loading: boolean };
    const capabilities: unknown[] = [];
    const probes: Array<{
      readonly signal: AbortSignal | undefined;
      resolve: (s: Status) => void;
    }> = [];
    const drivers: Partial<VoiceRuntimeDrivers> = {
      ...harness.drivers,
      narrationQueue: {
        ...harness.drivers.narrationQueue!,
        setEnvironmentCapabilities: (caps) => {
          capabilities.push(caps);
        },
      },
      probeLocalKokoro: (options) =>
        new Promise<Status>((resolve) => {
          probes.push({ signal: options?.signal, resolve });
        }),
    };
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={drivers} />);
    using _timers = fakeTimers();

    // `readConnection` gives no T3 connection here, yet Kokoro is still asked.
    expect(probes).toHaveLength(1);
    await act(async () => probes[0]!.resolve({ available: false, loading: true }));
    expect(capabilities).toEqual([{ localKokoroAvailable: false }]);

    await advance(3_999);
    expect(probes).toHaveLength(1);
    await advance(1);
    expect(probes).toHaveLength(2);
    await act(async () => probes[1]!.resolve({ available: true, loading: false }));
    expect(capabilities).toEqual([{ localKokoroAvailable: false }, { localKokoroAvailable: true }]);

    // Kokoro is ready now, so no more looks are scheduled.
    await advance(10_000);
    expect(probes).toHaveLength(2);

    await act(async () => {
      useVoiceModeStore.getState().leaveThread(keyA);
    });
    expect(probes[1]!.signal?.aborted).toBe(true);
  });

  it("narrates a delayed assistant result only once even when the thread view re-renders twice", async () => {
    using harness = createTestHarness();
    let messages: Array<{
      readonly id: string;
      readonly ordinal: number;
      readonly type: "assistant_message";
      readonly streaming: boolean;
      readonly text: string;
    }> = [];
    const drivers: Partial<VoiceRuntimeDrivers> = {
      ...harness.drivers,
      readThreadProjection: () =>
        ({
          thread: { title: "Thread A", modelSelection: null, runtimeMode: null, runtime: null },
          runs: [],
          messages: [],
          runtimeRequests: [],
          subagents: [],
          turnItems: messages,
        }) as never,
    };
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using screen = await render(<VoiceModeRuntime drivers={drivers} />);

    messages = [
      {
        id: "delayed-catalog",
        ordinal: 1,
        type: "assistant_message",
        streaming: false,
        text: "Catalog rebuilt.",
      },
    ];
    await screen.rerender(<VoiceModeRuntime drivers={drivers} />);
    await screen.rerender(<VoiceModeRuntime drivers={drivers} />);

    expect(
      harness.enqueueSpy.mock.calls.filter(
        ([item]) => (item as { readonly text?: string }).text === "Catalog rebuilt.",
      ),
    ).toHaveLength(1);
  });

  it("passes threadRunning from the thread shell runtime into dispatch", async () => {
    using harness = createTestHarness();
    let running = false;
    const seenRunning: boolean[] = [];
    harness.dispatchSpy.mockImplementation(
      async (_utterance: unknown, context: { readonly threadRunning: boolean }) => {
        seenRunning.push(context.threadRunning);
        return { route: "local-stt", transcript: "ok", routeLabel: "Local STT" };
      },
    );
    const shell = () =>
      ({
        title: "Thread A",
        modelSelection: null,
        runtimeMode: null,
        runtime: running ? { status: "running" } : null,
      }) as never;
    const drivers: Partial<VoiceRuntimeDrivers> = {
      ...harness.drivers,
      readShell: shell,
      getShell: shell,
    };
    useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Thread A" });
    await using _screen = await render(<VoiceModeRuntime drivers={drivers} />);

    await act(async () => {
      harness.getMicConfig()!.onUtterance(makeUtterance(1));
    });
    await vi.waitFor(() => expect(seenRunning).toEqual([false]));

    running = true;
    await act(async () => {
      harness.getMicConfig()!.onUtterance(makeUtterance(2));
    });
    await vi.waitFor(() => expect(seenRunning).toEqual([false, true]));
  });
});
