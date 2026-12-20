import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  moveVoiceCall,
  moveVoiceCallBySpeech,
  openVoiceThreadBySpeech,
  runVoiceTriageBySpeech,
  type SpokenMoveDeps,
  type SpokenOpenDeps,
  type TriageSnoozePreset,
  type TriageVoiceActions,
} from "./voiceCallIntents";
import { useVoiceModeStore } from "./voiceModeStore";

const envId = "env-local" as EnvironmentId;
const thread = (id: string, title: string) => ({
  threadRef: scopeThreadRef(envId, id as ThreadId),
  title,
});
const notes = thread("thread-notes", "Notes");
const hub = thread("thread-hub", "Everything");
const garden = thread("thread-garden", "Garden");
const gardenLamps = thread("thread-garden-lamps", "Garden lamps");
const kitchenLamps = thread("thread-kitchen-lamps", "Kitchen lamps on a timer");
const hallLamps = thread("thread-hall-lamps", "Hall lamps on a timer");
const library = thread("thread-library", "Library");
const key = (target: { readonly threadRef: ScopedThreadRef }) => scopedThreadKey(target.threadRef);

function setup(everything: typeof hub | null = hub) {
  useVoiceModeStore.getState().resetAllForTests();
  const announce = vi.fn<SpokenMoveDeps["announce"]>();
  const deps: SpokenMoveDeps = {
    threads: () => [notes, hub, garden, gardenLamps, kitchenLamps, hallLamps, library],
    everything: () => everything,
    screenThread: () => library,
    announce,
  };
  const fromKey = useVoiceModeStore.getState().joinThread(notes);
  return { announce, deps, fromKey, store: () => useVoiceModeStore.getState() };
}

describe("moveVoiceCall", () => {
  it("moves the call, says so once on the moved call, and never moves onto itself", () => {
    const { announce, fromKey, store } = setup();
    expect(moveVoiceCall(fromKey, garden, announce)).toBe(key(garden));
    expect(store().sessionOrder).toEqual([key(garden)]);
    expect(store().micTargetKey).toBe(key(garden));
    expect(announce).toHaveBeenCalledExactlyOnceWith(key(garden), "You’re now talking to Garden.");

    expect(moveVoiceCall(fromKey, library, announce)).toBeNull();
    expect(moveVoiceCall(key(garden), garden, announce)).toBeNull();
    expect(store().sessionOrder).toEqual([key(garden)]);
    expect(announce).toHaveBeenCalledOnce();
  });

  it("gives the mic to a target that already has its own call, keeping both calls", () => {
    const { announce, fromKey, store } = setup();
    store().joinThread({ ...library, focusMic: false });
    store().setMicMuted(true);
    expect(moveVoiceCall(fromKey, library, announce)).toBe(key(library));
    expect(store().sessionOrder).toEqual([fromKey, key(library)]);
    expect(store().micTargetKey).toBe(key(library));
    expect(store().micMuted).toBe(true);
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      key(library),
      "You’re now talking to Library.",
    );
  });
});

describe("moveVoiceCallBySpeech", () => {
  it.each([
    { words: "Move this call to the garden thread.", movedTo: garden },
    { words: "Move this call to Garden lamps, please", movedTo: gardenLamps },
    { words: "Move this call to kitchen lamps", movedTo: kitchenLamps },
    { words: "Back to Everything.", movedTo: hub },
    { words: "Okay, take me back to everything please", movedTo: hub },
    { words: "Move this call to Everything", movedTo: hub },
    { words: "Transfer my call over here", movedTo: library },
    { words: "Move the one call to this chat", movedTo: library },
    { words: "Replace the current call with a call to the library", movedTo: library },
  ])("moves the call for '$words'", ({ words, movedTo }) => {
    const { announce, deps, fromKey, store } = setup();
    expect(moveVoiceCallBySpeech(fromKey, words, deps)).toBe(true);
    expect(store().sessionOrder).toEqual([key(movedTo)]);
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      key(movedTo),
      `You’re now talking to ${movedTo.title}.`,
    );
  });

  it.each([
    "Move this call to the weather thread",
    "Move this call to notes",
    "Move the call to the timer",
    "Do we have a way to move this call yet?",
    "Don't move this call to Garden",
    "Move this call to Garden later",
    "The garden needs water",
    "Go back to everything we said about the lamps",
    "Resume everything",
    "Put the labels back to everything",
  ])("leaves '%s' to the thread and keeps the call", (words) => {
    const { announce, deps, fromKey, store } = setup();
    expect(moveVoiceCallBySpeech(fromKey, words, deps)).toBe(false);
    expect(store().sessionOrder).toEqual([fromKey]);
    expect(announce).not.toHaveBeenCalled();
  });

  it("never guesses between threads that share the name, and asks for the full name", () => {
    const { announce, deps, fromKey, store } = setup();
    expect(moveVoiceCallBySpeech(fromKey, "Move this call to lamps on a timer", deps)).toBe(true);
    expect(store().sessionOrder).toEqual([fromKey]);
    expect(store().transferredFrom).toEqual({});
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      fromKey,
      "More than one thread matches lamps on a timer. Say its full name.",
    );
  });

  it("leaves 'back to Everything' to the thread when no Everything thread is set", () => {
    const { announce, deps, fromKey, store } = setup(null);
    expect(moveVoiceCallBySpeech(fromKey, "Back to Everything", deps)).toBe(false);
    expect(store().sessionOrder).toEqual([fromKey]);
    expect(announce).not.toHaveBeenCalled();
  });

  it("does nothing for words spoken to a call that already moved away", () => {
    const { announce, deps, fromKey, store } = setup();
    moveVoiceCall(fromKey, garden, announce);
    announce.mockClear();
    expect(moveVoiceCallBySpeech(fromKey, "Move this call to Library", deps)).toBe(false);
    expect(store().sessionOrder).toEqual([key(garden)]);
    expect(announce).not.toHaveBeenCalled();
  });
});

describe("openVoiceThreadBySpeech", () => {
  const hallPlural = thread("thread-hall-lamps-2", "Hall lamps");
  const hallLamp = thread("thread-hall-lamp", "Hall lamp");
  const shelf = thread("thread-shelf", "Library shelf");
  const porch = thread("thread-porch", "Make the porch light warm white");
  const steps = thread("thread-steps", "Porch planters next steps");
  const station = {
    threadRef: scopeThreadRef("env-remote" as EnvironmentId, "thread-station" as ThreadId),
    title: "Weather station",
  };

  function openSetup(
    options: {
      readonly opens?: boolean;
      readonly shown?: typeof notes;
      readonly goBack?: SpokenOpenDeps["goBack"];
    } = {},
  ) {
    useVoiceModeStore.getState().resetAllForTests();
    const callKey = useVoiceModeStore.getState().joinThread(hub);
    const announce = vi.fn<SpokenOpenDeps["announce"]>();
    const opened: string[] = [];
    let clock = Date.parse("2026-12-16T18:25:00.000Z");
    const deps: SpokenOpenDeps = {
      threads: () => [
        notes,
        hub,
        garden,
        gardenLamps,
        kitchenLamps,
        hallPlural,
        hallLamp,
        porch,
        steps,
        station,
      ],
      archived: () => [shelf],
      everything: () => hub,
      screenThread: () => options.shown ?? notes,
      open: async (ref) => {
        opened.push(ref.threadId);
        return options.opens ?? true;
      },
      ...(options.goBack ? { goBack: options.goBack } : {}),
      announce,
      now: () => clock,
    };
    const say = (words: string) => openVoiceThreadBySpeech(callKey, words, deps);
    const wait = (ms: number) => {
      clock += ms;
    };
    return { announce, opened, say, wait, callKey, store: () => useVoiceModeStore.getState() };
  }

  it("opens a misheard name that sounds like one thread, at once, and keeps the call where it is", async () => {
    const { announce, opened, say, callKey, store } = openSetup();
    expect(say("Take me to the Garden lambs thread.")).toBe(true);
    expect(announce).toHaveBeenCalledExactlyOnceWith(callKey, "Opening Garden lamps.");
    await vi.waitFor(() => expect(opened).toEqual(["thread-garden-lamps"]));
    expect(store().sessionOrder).toEqual([callKey]);
  });

  it.each([
    { words: "Open Garden lamps", to: "thread-garden-lamps" },
    { words: "Can you show me the kitchen lamps thread?", to: "thread-kitchen-lamps" },
    { words: "Take me to kitchen lamps", to: "thread-kitchen-lamps" },
    { words: "Okay, go to the garden thread please", to: "thread-garden" },
    { words: "Take me to the weather station", to: "thread-station" },
    { words: "Take me to Everything", to: "thread-hub" },
  ])("opens '$words'", async ({ words, to }) => {
    const { opened, say } = openSetup();
    expect(say(words)).toBe(true);
    await vi.waitFor(() => expect(opened).toEqual([to]));
  });

  it("asks once between two names that both fit, then opens the one the user names", async () => {
    const { announce, opened, say, callKey } = openSetup();
    expect(say("Open hall lams")).toBe(true);
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      callKey,
      "Did you mean Hall lamps or Hall lamp?",
    );
    expect(opened).toEqual([]);
    expect(say("Hall lamps")).toBe(true);
    await vi.waitFor(() => expect(opened).toEqual(["thread-hall-lamps-2"]));

    expect(say("Show me hall lams")).toBe(true);
    expect(say("The second one")).toBe(true);
    await vi.waitFor(() => expect(opened).toEqual(["thread-hall-lamps-2", "thread-hall-lamp"]));
  });

  it("forgets the question after a while, and after any other answer", () => {
    const { announce, opened, say, wait } = openSetup();
    say("Open hall lams");
    wait(31_000);
    expect(say("The first one")).toBe(false);
    say("Open hall lams");
    expect(say("Will it rain tonight?")).toBe(false);
    expect(say("The first one")).toBe(false);
    expect(opened).toEqual([]);
    expect(announce).toHaveBeenCalledTimes(2);
  });

  it("says plainly when the thread is archived, already open, or will not open", async () => {
    const archived = openSetup();
    expect(archived.say("Take me to the library shelf")).toBe(true);
    expect(archived.announce).toHaveBeenCalledExactlyOnceWith(
      archived.callKey,
      "Library shelf is archived, so I can't open it.",
    );
    expect(archived.opened).toEqual([]);

    const shown = openSetup({ shown: gardenLamps });
    expect(shown.say("Open garden lamps")).toBe(true);
    expect(shown.announce).toHaveBeenCalledExactlyOnceWith(
      shown.callKey,
      "Garden lamps is already open.",
    );
    expect(shown.opened).toEqual([]);

    const broken = openSetup({ opens: false });
    expect(broken.say("Open garden lamps")).toBe(true);
    await vi.waitFor(() =>
      expect(broken.announce).toHaveBeenLastCalledWith(
        broken.callKey,
        "I couldn't open Garden lamps.",
      ),
    );
    expect(broken.announce.mock.calls.map(([, text]) => text)).toEqual([
      "Opening Garden lamps.",
      "I couldn't open Garden lamps.",
    ]);
  });

  it.each([
    "Take me to the tulip bulbs",
    "Show me the porch light",
    "Can you show me kitchen lamps?",
    "Show me the lamps on a timer",
    "The garden lamps thread is done.",
    "I'll open garden lamps later",
    "Don't open garden lamps",
    "Is it possible to open garden lamps?",
    "Go to sleep",
    "Go to the next step",
    "Move this call to Garden lamps",
    "Open garden lamps and make the porch light warm white",
  ])("leaves '%s' to the call", (words) => {
    const { announce, opened, say } = openSetup();
    expect(say(words)).toBe(false);
    expect(announce).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it("handles voice go-back phrases without hijacking 'back to Everything' or unrelated 'back' phrases", () => {
    const goBack = vi.fn<NonNullable<SpokenOpenDeps["goBack"]>>(() => ({
      ok: true,
      title: "Garden Fence",
    }));
    const { announce, opened, say, callKey } = openSetup({ goBack });

    for (const phrase of [
      "Go back",
      "Take me back",
      "Take me back to the thread I was looking at",
      "Previous thread",
    ]) {
      expect(say(phrase), phrase).toBe(true);
    }
    expect(goBack).toHaveBeenCalledTimes(4);
    expect(announce).toHaveBeenLastCalledWith(callKey, "Back to Garden Fence.");
    expect(opened).toEqual([]);

    // Negative cases: never trigger generic goBack.
    goBack.mockClear();
    announce.mockClear();
    for (const negative of ["Back to Everything", "Push back on that", "Ask back", "Roll back"]) {
      expect(say(negative), negative).toBe(false);
    }
    expect(goBack).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();

    // No history reports plainly instead of opening Everything.
    const empty = openSetup({ goBack: () => ({ ok: false }) });
    expect(empty.say("Go back")).toBe(true);
    expect(empty.announce).toHaveBeenCalledExactlyOnceWith(
      empty.callKey,
      "There's no earlier thread in this window's history yet.",
    );
    expect(empty.opened).toEqual([]);
  });

  it("resolves PR numbers and emoji-decorated titles via semantic alias fallback", async () => {
    useVoiceModeStore.getState().resetAllForTests();
    const callKey = useVoiceModeStore.getState().joinThread(hub);
    const announce = vi.fn<SpokenOpenDeps["announce"]>();
    const opened: string[] = [];
    const prThread = thread("thread-pr-306", "PR #306 Porch Lamp review");
    const emojiThread = thread("thread-fence", "🌿 Garden Fence");
    const deps: SpokenOpenDeps = {
      threads: () => [hub, prThread, emojiThread],
      archived: () => [],
      everything: () => hub,
      screenThread: () => hub,
      open: async (ref) => {
        opened.push(ref.threadId);
        return true;
      },
      announce,
    };

    expect(openVoiceThreadBySpeech(callKey, "Open PR 306", deps)).toBe(true);
    expect(openVoiceThreadBySpeech(callKey, "Open Garden Fence", deps)).toBe(true);
    await vi.waitFor(() => expect(opened).toEqual(["thread-pr-306", "thread-fence"]));
  });
});

describe("runVoiceTriageBySpeech", () => {
  function makeActions(accept = true) {
    const calls: string[] = [];
    const actions: TriageVoiceActions = {
      openTasks: () => {
        calls.push("openTasks");
        return accept;
      },
      startTriage: () => {
        calls.push("startTriage");
        return accept;
      },
      nextTask: () => {
        calls.push("nextTask");
        return accept;
      },
      prevTask: () => {
        calls.push("prevTask");
        return accept;
      },
      skipTask: () => {
        calls.push("skipTask");
        return accept;
      },
      snoozeTask: (preset: TriageSnoozePreset) => {
        calls.push(`snoozeTask:${preset}`);
        return accept;
      },
      openProof: () => {
        calls.push("openProof");
        return accept;
      },
    };
    return { actions, calls };
  }

  it.each([
    ["open tasks", "open-tasks", "openTasks"],
    ["show my tasks", "open-tasks", "openTasks"],
    ["walk me through my tasks", "start-triage", "startTriage"],
    ["highest priority task", "start-triage", "startTriage"],
    ["start task triage", "start-triage", "startTriage"],
    ["next task", "next-task", "nextTask"],
    ["next one", "next-task", "nextTask"],
    ["next approval", "next-task", "nextTask"],
    ["previous task", "prev-task", "prevTask"],
    ["last task", "prev-task", "prevTask"],
    ["skip this one", "skip-task", "skipTask"],
    ["skip for now", "skip-task", "skipTask"],
    ["snooze this for an hour", "snooze-task", "snoozeTask:1h"],
    ["snooze until tomorrow", "snooze-task", "snoozeTask:tomorrow"],
    ["open design area", "open-proof", "openProof"],
    ["show the proof", "open-proof", "openProof"],
    ["show before and after", "open-proof", "openProof"],
  ] as const)("executes %j -> %s (%s)", (phrase, kind, expectedCall) => {
    const { actions, calls } = makeActions(true);
    expect(runVoiceTriageBySpeech(phrase, actions)).toBe(kind);
    expect(calls).toEqual([expectedCall]);
  });

  it("falls through (returns null) when the action callback declines or when guards reject the phrase", () => {
    const declined = makeActions(false);
    expect(runVoiceTriageBySpeech("next task", declined.actions)).toBeNull();
    expect(declined.calls).toEqual(["nextTask"]);

    const guarded = makeActions(true);
    for (const phrase of [
      "don't skip",
      "not the next one",
      "what is the next task?",
      "skip this one and check Porch Lamp",
    ]) {
      expect(runVoiceTriageBySpeech(phrase, guarded.actions), phrase).toBeNull();
    }
    expect(guarded.calls).toEqual([]);
  });
});
