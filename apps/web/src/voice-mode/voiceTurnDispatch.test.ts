import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import {
  type EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import type { DraftFirstSend } from "../lib/draftFirstSend";
import { BRIEF_VOICE_TEXT_HINT, stripVoiceConciseHint } from "./voiceMessageFormat";
import type { TriageVoiceActions } from "./voiceCallIntents";
import type { CapturedVoiceUtterance } from "./voiceMicCapture";
import { dispatchVoiceUtterance, type VoiceDispatchContext } from "./voiceTurnDispatch";

const threadRef: ScopedThreadRef = {
  environmentId: "env-1" as EnvironmentId,
  threadId: "thread-garden" as ThreadId,
};
const utterance = { pcm16k: new Float32Array(160), sampleRate: 16_000, durationMs: 10 };
const CONTEXT = "[Voice call context: what was said before.\nUser: will it rain]";

function send(
  words: string,
  outcome: "answered" | "handoff" | "failed" | null,
  openThread?: (transcript: string) => boolean,
  localLab?: (transcript: string) => Promise<boolean>,
  triageActions?: TriageVoiceActions,
): Promise<{
  readonly sent: string[];
  readonly taken: string[];
  readonly asked: string[];
  readonly result: unknown;
}> {
  const sent: string[] = [];
  const taken: string[] = [];
  const asked: string[] = [];
  const context: VoiceDispatchContext = {
    threadRef,
    modelSelection: null,
    runtimeMode: null,
    threadRunning: false,
    providers: [],
    inputMode: "auto",
    replyStyle: "brief",
    conciseVoiceHint: true,
    liveStream: {
      finish: async () => ({ text: words, routeLabel: "Live Local STT" }),
      cancel: () => {},
    } as unknown as NonNullable<VoiceDispatchContext["liveStream"]>,
    ...(outcome === null
      ? {}
      : {
          converse: async (transcript: string) => {
            asked.push(transcript);
            return outcome;
          },
          handoffContext: (transcript: string) => {
            taken.push(transcript);
            return CONTEXT;
          },
        }),
    ...(triageActions ? { triageActions } : {}),
    ...(openThread ? { openThread } : {}),
    ...(localLab ? { localLab } : {}),
    drivers: {
      startTurn: async (input) => {
        sent.push(input.input.message.text);
      },
      newMessageId: (() => "message-1") as never,
    },
  };
  return dispatchVoiceUtterance(utterance as CapturedVoiceUtterance, context).then((result) => ({
    sent,
    taken,
    asked,
    result,
  }));
}

describe("voice turn dispatch with the fast helper", () => {
  it("sends handed-off feedback with the call's context; the bubble shows only the words", async () => {
    const { sent, taken, result } = await send("the porch lamp is hard to tell apart", "handoff");
    expect(taken).toEqual(["the porch lamp is hard to tell apart"]);
    expect(sent).toEqual([
      `the porch lamp is hard to tell apart\n\n${CONTEXT}\n\n${BRIEF_VOICE_TEXT_HINT}`,
    ]);
    expect(stripVoiceConciseHint(sent[0]!).text).toBe("the porch lamp is hard to tell apart");
    expect(result).toMatchObject({ handled: { to: "thread", fastFailed: false } });
  });

  it("keeps small talk in the call: nothing is sent and no context is taken", async () => {
    const { sent, taken, result } = await send("thanks, that helps", "answered");
    expect(sent).toEqual([]);
    expect(taken).toEqual([]);
    expect(result).toMatchObject({ route: "conversation", handled: { to: "call" } });
  });

  it("falls back to the thread with the same context when the fast reply fails", async () => {
    const { sent, result } = await send("list the new library books", "failed");
    expect(sent[0]).toContain(CONTEXT);
    expect(result).toMatchObject({ handled: { to: "thread", fastFailed: true } });
  });

  it("uses steer when the thread is already running and queue when idle", async () => {
    const modes: Array<string | undefined> = [];
    for (const threadRunning of [false, true]) {
      await dispatchVoiceUtterance(utterance as CapturedVoiceUtterance, {
        threadRef,
        modelSelection: null,
        runtimeMode: null,
        threadRunning,
        providers: [],
        inputMode: "stt",
        replyStyle: "brief",
        conciseVoiceHint: false,
        liveStream: {
          finish: async () => ({ text: "check the weather", routeLabel: "Live Local STT" }),
          cancel: () => {},
        } as unknown as NonNullable<VoiceDispatchContext["liveStream"]>,
        drivers: {
          startTurn: async ({ input }) => {
            modes.push(input.dispatchMode);
          },
          newMessageId: (() => "message-1") as never,
        },
      });
    }
    expect(modes).toEqual(["queue", "steer"]);
  });

  it("opens a named thread before the fast helper hears the words, and sends nothing", async () => {
    const opened: string[] = [];
    const open = (transcript: string) => {
      opened.push(transcript);
      return transcript.startsWith("take me to");
    };
    const shown = await send("take me to garden lamps", "handoff", open);
    expect(opened).toEqual(["take me to garden lamps"]);
    expect(shown).toMatchObject({ asked: [], sent: [], taken: [], result: null });

    const passed = await send("the porch lamp flickers", "handoff", open);
    expect(passed.asked).toEqual(["the porch lamp flickers"]);
    expect(passed.sent).toHaveLength(1);
  });

  it("lets a connected local lab take finished words before the fast helper, else passes them on", async () => {
    const heard: string[] = [];
    const lab = async (transcript: string) => {
      heard.push(transcript);
      return transcript.startsWith("give me");
    };
    const taken = await send("give me a long plank", "handoff", undefined, lab);
    expect(taken).toMatchObject({ asked: [], sent: [], taken: [], result: null });

    const passed = await send("the plank grip feels loose", "handoff", undefined, lab);
    expect(heard).toEqual(["give me a long plank", "the plank grip feels loose"]);
    expect(passed.asked).toEqual(["the plank grip feels loose"]);
    expect(passed.sent).toHaveLength(1);
  });

  it("falls back to audio once when a connected lab cannot get a transcript", async () => {
    const abort = new AbortController();
    const upload = vi.fn(async () => ({ id: "clip", name: "clip.wav", type: "file" }) as never);
    const startTurn = vi.fn(async () => {});
    const localLab = vi.fn(async () => true);
    const transcribeInBackground = vi.fn(async () => null);
    const transcribe = vi.fn(async () => {
      throw new Error("No speech model");
    });
    const context: VoiceDispatchContext = {
      threadRef,
      modelSelection: createModelSelection(ProviderInstanceId.make("bench"), "audio"),
      runtimeMode: null,
      threadRunning: false,
      providers: [
        { instanceId: "bench", models: [{ slug: "audio", supportsAudioInput: true }] },
      ] as never,
      inputMode: "auto",
      conciseVoiceHint: false,
      localLab,
      signal: abort.signal,
      drivers: {
        uploadWav: upload,
        startTurn,
        transcribe,
        transcribeInBackground,
        newMessageId: () => "audio-turn" as never,
      },
    };
    const speak = () => dispatchVoiceUtterance(utterance as CapturedVoiceUtterance, context);
    await expect(speak()).resolves.toMatchObject({ route: "direct-audio" });
    expect(transcribe).toHaveBeenCalledOnce();
    expect(transcribeInBackground).not.toHaveBeenCalled();
    expect(localLab).not.toHaveBeenCalled();
    transcribe.mockImplementationOnce(async () => {
      abort.abort();
      throw new Error("Call ended");
    });
    await expect(speak()).resolves.toBeNull();
    expect(upload).toHaveBeenCalledOnce();
    expect(startTurn).toHaveBeenCalledOnce();
  });

  it("sends a call without the fast helper exactly as before", async () => {
    const { sent, result } = await send("water the garden at six", null);
    expect(sent).toEqual([`water the garden at six\n\n${BRIEF_VOICE_TEXT_HINT}`]);
    expect(result).not.toHaveProperty("handled");
  });
});

describe("voice turn dispatch on a draft thread", () => {
  const draftId = DraftId.make("draft-garden-call");
  const draftRef = scopeThreadRef("env-1" as EnvironmentId, "thread-new-garden" as ThreadId);
  const draftFirst: DraftFirstSend = {
    modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6"),
    runtimeMode: "approval-required",
    blockedReason: null,
    bootstrap: (title) => ({
      createThread: {
        projectId: ProjectId.make("project-garden"),
        title,
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6"),
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        createdAt: "2026-12-18T15:00:00.000Z",
      },
      prepareWorktree: { projectCwd: "/work/garden", baseBranch: "main" },
      runSetupScript: true,
    }),
  };

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      backgroundSubmissionThreadKeys: {},
      promotedDraftRedirects: {},
    });
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(
        { environmentId: draftRef.environmentId, projectId: ProjectId.make("project-garden") },
        draftId,
        { threadId: draftRef.threadId },
      );
  });

  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);

  function speak(
    words: string,
    sent: StartThreadTurnInput[],
    options: {
      readonly outcome?: "answered" | "handoff";
      readonly hold?: Promise<void>;
    } = {},
  ) {
    const context: VoiceDispatchContext = {
      threadRef: draftRef,
      modelSelection: draftFirst.modelSelection,
      runtimeMode: draftFirst.runtimeMode,
      threadRunning: false,
      providers: [],
      inputMode: "auto",
      conciseVoiceHint: false,
      liveStream: {
        finish: async () => ({ text: words, routeLabel: "Live Local STT" }),
        cancel: () => {},
      } as unknown as NonNullable<VoiceDispatchContext["liveStream"]>,
      ...(options.outcome
        ? { converse: async () => options.outcome ?? "handoff", handoffContext: () => null }
        : {}),
      drivers: {
        startTurn: async (input) => {
          sent.push(input.input);
          if (sent.length === 1 && options.hold) await options.hold;
        },
        newMessageId: (() => `message-${sent.length + 1}`) as never,
        resolveDraft: () => draftFirst,
      },
    };
    return dispatchVoiceUtterance(utterance as CapturedVoiceUtterance, context);
  }

  it("creates the thread with the draft's model, mode and worktree on the first spoken send", async () => {
    const sent: StartThreadTurnInput[] = [];
    await speak("fix the porch lamp", sent);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      threadId: draftRef.threadId,
      titleSeed: "fix the porch lamp",
      modelSelection: { model: "gpt-5.6" },
      runtimeMode: "approval-required",
      bootstrap: {
        createThread: {
          title: "fix the porch lamp",
          modelSelection: { model: "gpt-5.6" },
          runtimeMode: "approval-required",
        },
        prepareWorktree: { baseBranch: "main" },
      },
    });
    // Handed to the typed send's promotion, which clears the draft once the thread shows.
    expect(draft()?.promotedTo).toEqual(draftRef);
  });

  it("makes no thread and leaves the draft when the call keeps the words or hears nothing", async () => {
    const sent: StartThreadTurnInput[] = [];
    const before = draft();
    await speak("thanks, that helps", sent, { outcome: "answered" });
    await speak("", sent);
    expect(sent).toEqual([]);
    expect(draft()).toEqual(before);
    expect(draft()?.promotedTo).toBeFalsy();
  });

  it("sends the next spoken message to the same thread with no second bootstrap", async () => {
    const sent: StartThreadTurnInput[] = [];
    await speak("fix the porch lamp", sent);
    await speak("and the gate light", sent);
    expect(sent.map((input) => input.threadId)).toEqual([draftRef.threadId, draftRef.threadId]);
    expect(sent[1]).not.toHaveProperty("bootstrap");
  });

  it("gives a racing second message no bootstrap of its own", async () => {
    const sent: StartThreadTurnInput[] = [];
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const one = speak("fix the porch lamp", sent, { hold });
    const two = speak("and the gate light", sent, { hold });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    release();
    await Promise.all([one, two]);
    expect(sent.filter((input) => input.bootstrap !== undefined)).toHaveLength(1);
    expect(sent.map((input) => input.threadId)).toEqual([draftRef.threadId, draftRef.threadId]);
  });
});

describe("voice turn dispatch with zero-LLM local triage intents", () => {
  const makeTriageActions = (overrides: Partial<TriageVoiceActions> = {}) => {
    const calls: string[] = [];
    const actions: TriageVoiceActions = {
      openTasks: () => {
        calls.push("openTasks");
        return true;
      },
      startTriage: () => {
        calls.push("startTriage");
        return true;
      },
      nextTask: () => {
        calls.push("nextTask");
        return true;
      },
      prevTask: () => {
        calls.push("prevTask");
        return true;
      },
      skipTask: () => {
        calls.push("skipTask");
        return true;
      },
      snoozeTask: (preset) => {
        calls.push(`snoozeTask:${preset}`);
        return true;
      },
      openProof: () => {
        calls.push("openProof");
        return true;
      },
      ...overrides,
    };
    return { actions, calls };
  };

  it("handles triage commands locally right after STT with zero LLM round-trip", async () => {
    const { actions, calls } = makeTriageActions();
    const openThread = vi.fn(() => true);

    for (const phrase of [
      "open tasks",
      "walk me through my tasks",
      "next approval",
      "snooze this for an hour",
      "show before and after",
    ]) {
      const { sent, asked, result } = await send(
        phrase,
        "answered",
        openThread,
        undefined,
        actions,
      );
      expect(result).toBeNull();
      expect(asked).toEqual([]);
      expect(sent).toEqual([]);
    }
    expect(calls).toEqual(["openTasks", "startTriage", "nextTask", "snoozeTask:1h", "openProof"]);
    expect(openThread).not.toHaveBeenCalled();
  });

  it("passes negated, question, multi-clause, or declined intents through to Call Helper", async () => {
    const { actions, calls } = makeTriageActions({
      nextTask: () => {
        calls.push("nextTask:declined");
        return false;
      },
    });
    const openThread = vi.fn(() => false);

    for (const phrase of [
      "don't skip",
      "not the next one",
      "what is the next task?",
      "skip this one and check Porch Lamp",
      "next task",
    ]) {
      const { asked, result } = await send(phrase, "answered", openThread, undefined, actions);
      expect(asked).toEqual([phrase]);
      expect(result).toMatchObject({ route: "conversation", handled: { to: "call" } });
    }
    expect(calls).toEqual(["nextTask:declined"]);
  });

  it("never intercepts triage phrases like 'skip it' or 'okay, next one' on a plain thread call", async () => {
    const { actions, calls } = makeTriageActions();
    const openThread = vi.fn(() => false);

    for (const phrase of ["skip it", "okay, next one", "pass", "next approval"]) {
      const { sent, result } = await send(phrase, null, openThread, undefined, actions);
      expect(sent).toEqual([`${phrase}\n\n${BRIEF_VOICE_TEXT_HINT}`]);
      expect(result).toMatchObject({ route: "local-stt", transcript: phrase });
    }
    expect(calls).toEqual([]);
  });
});
