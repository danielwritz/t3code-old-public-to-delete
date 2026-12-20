import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { asksToBeTaken } from "../threadFocus/threadFocusRequest";
import { withLiveCallNote } from "../voice-mode/voiceCallTypedNote";
import {
  BRIEF_VOICE_TEXT_HINT,
  DIRECT_AUDIO_BRIEF_PROMPT,
  isDirectAudioBoilerplateText,
  stripVoiceConciseHint,
  withoutVoiceCallNotes,
} from "../voice-mode/voiceMessageFormat";
import { useVoiceModeStore } from "../voice-mode/voiceModeStore";
import {
  clearActiveSurface,
  formatActiveSurface,
  isTasksPathname,
  nextScreenThreadState,
  screenThreadNote,
  screenThreadReport,
  setActiveSurface,
  type ScreenThreadState,
  useScreenThreadStore,
  withScreenThreadNote,
} from "./screenThreadState";

const env = EnvironmentId.make("env-1");
const ref = (id: string) => ({ environmentId: env, threadId: ThreadId.make(id) });
const call = { threadRef: ref("thread-a"), title: "Alpha" };
const at = new Date(2026, 11, 15, 15, 41).getTime();

const shownThread = (id: string, title: string, extra: Partial<ScreenThreadState> = {}) =>
  ({
    kind: "thread",
    threadRef: ref(id),
    title,
    helper: false,
    since: at,
    visible: true,
    ...extra,
  }) as ScreenThreadState;

describe("screenThreadNote", () => {
  it("names the call's own thread when it is on screen", () => {
    expect(screenThreadNote(shownThread("thread-a", "Alpha"), call)).toBe(
      '[On screen: this thread, "Alpha" (thread_id thread-a), since 3:41 PM.]',
    );
  });

  it("names the thread on screen and the call's thread when they differ", () => {
    const note = screenThreadNote(
      shownThread("thread:delegated-task:c%3A1", "Gamma", { helper: true }),
      call,
    );
    expect(note).toBe(
      '[On screen: "Gamma" (thread_id thread:delegated-task:c%3A1, a helper thread), since 3:41 PM. "This thread" and "this one" mean that thread. The call stays on "Alpha" (thread_id thread-a).]',
    );
  });

  it("says so when the window is hidden or shows no thread, and nothing before a report", () => {
    expect(screenThreadNote(shownThread("thread-b", "Beta", { visible: false }), call)).toMatch(
      /^\[On screen: T3 Code is not in front\. Last shown: "Beta"/,
    );
    expect(screenThreadNote({ kind: "none", since: at, visible: true }, call)).toMatch(
      /^\[On screen: no thread is open in T3 Code\./,
    );
    expect(screenThreadNote(null, call)).toBeNull();
  });

  it("keeps a title from breaking the note", () => {
    const note = screenThreadNote(shownThread("thread-b", 'Fix "the" [bug]\nnow'), call);
    expect(note).toContain('"Fix the bug now"');
    expect(note?.indexOf("]")).toBe(note!.length - 1);
  });

  it("never reads as a request to move the screen", () => {
    const note = screenThreadNote(shownThread("thread-b", "Beta"), call)!;
    expect(asksToBeTaken(note)).toBe(false);
  });
});

describe("the note in a spoken turn", () => {
  const note = screenThreadNote(shownThread("thread-b", "Beta"), call);

  it("is removed with the reply hint, so the timeline shows only the spoken words", () => {
    const sent = withScreenThreadNote(`where am I\n\n${BRIEF_VOICE_TEXT_HINT}`, note);
    expect(stripVoiceConciseHint(sent)).toEqual({ stripped: true, text: "where am I" });
    expect(stripVoiceConciseHint(withScreenThreadNote("where am I", note)).text).toBe("where am I");
  });

  it("still marks a voice clip's prompt as boilerplate", () => {
    expect(
      isDirectAudioBoilerplateText(withScreenThreadNote(DIRECT_AUDIO_BRIEF_PROMPT, note)),
    ).toBe(true);
  });
});

describe("nextScreenThreadState", () => {
  it("keeps the on-screen time while the same thread stays, and resets it on a move", () => {
    const first = nextScreenThreadState(
      null,
      { threadRef: ref("thread-b"), title: "", helper: false, visible: true },
      at,
    );
    const titled = nextScreenThreadState(
      first,
      { threadRef: ref("thread-b"), title: "Beta", helper: false, visible: false },
      at + 5_000,
    );
    expect(titled).toMatchObject({ title: "Beta", since: at, visible: false });
    const moved = nextScreenThreadState(
      titled,
      { threadRef: ref("thread-a"), title: "Alpha", helper: false, visible: true },
      at + 9_000,
    );
    expect(moved.since).toBe(at + 9_000);
  });
});

describe("screenThreadReport", () => {
  it("carries only ids, title and times", () => {
    expect(screenThreadReport(shownThread("thread-b", "Beta"), "window-1", true)).toEqual({
      windowId: "window-1",
      environmentId: "env-1",
      threadId: "thread-b",
      title: "Beta",
      helper: false,
      since: new Date(at).toISOString(),
      visible: true,
      focused: true,
    });
  });
});

describe("a typed message on a call", () => {
  afterEach(() => {
    useVoiceModeStore.getState().leaveAll();
    useScreenThreadStore.getState().setCurrent(null);
    useScreenThreadStore.getState().setActiveSurface(null);
  });

  it("carries the call note and the screen note once each, and shows neither", () => {
    useVoiceModeStore.getState().joinThread({ threadRef: call.threadRef, title: "Alpha" });
    useScreenThreadStore.getState().setCurrent(shownThread("thread-b", "Beta"));
    const send = (text: string) =>
      withLiveCallNote(call.threadRef.environmentId, call.threadRef.threadId, text);
    const sent = send("Check the build");
    expect(sent.split(BRIEF_VOICE_TEXT_HINT)).toHaveLength(2);
    expect(sent.split("[On screen: ")).toHaveLength(2);
    expect(sent.endsWith('The call stays on "Alpha" (thread_id thread-a).]')).toBe(true);
    // A recalled or edited message gets fresh notes, never a second copy.
    useScreenThreadStore.getState().setCurrent(shownThread("thread-a", "Alpha"));
    const again = send(sent);
    expect(again.split("[On screen: ")).toHaveLength(2);
    expect(again).toContain("[On screen: this thread");
    expect(withoutVoiceCallNotes(sent)).toBe("Check the build");
    expect(withoutVoiceCallNotes(again)).toBe("Check the build");
  });

  it("adds no screen note when the thread is not on a call", () => {
    useScreenThreadStore.getState().setCurrent(shownThread("thread-b", "Beta"));
    expect(withLiveCallNote(call.threadRef.environmentId, call.threadRef.threadId, "Hi")).toBe(
      "Hi",
    );
  });
});

describe("activeSurface store and formatting", () => {
  afterEach(() => {
    clearActiveSurface();
    useScreenThreadStore.getState().setCurrent(null);
  });

  it("publishes and clears Tasks and Design Area surfaces selectively by kind", () => {
    expect(useScreenThreadStore.getState().activeSurface).toBeNull();

    setActiveSurface({ kind: "tasks" });
    expect(useScreenThreadStore.getState().activeSurface).toEqual({ kind: "tasks" });

    // Clearing design-area must not erase an active tasks surface.
    clearActiveSurface("design-area");
    expect(useScreenThreadStore.getState().activeSurface).toEqual({ kind: "tasks" });

    // Publishing a Design Area card replaces tasks; clearing tasks must not erase it.
    setActiveSurface({
      kind: "design-area",
      cardKey: "env-1\u0000run-1\u0000pick-lamp",
      cardTitle: "Porch Lamp Finish",
      ownerTitle: "Garden Plan",
      activeView: "Before / After",
    });
    clearActiveSurface("tasks");
    expect(useScreenThreadStore.getState().activeSurface?.kind).toBe("design-area");

    clearActiveSurface("design-area");
    expect(useScreenThreadStore.getState().activeSurface).toBeNull();
  });

  it("matches only /tasks routes and formats clean labels without leaking raw keys", () => {
    expect(isTasksPathname("/tasks")).toBe(true);
    expect(isTasksPathname("/tasks/triage")).toBe(true);
    expect(isTasksPathname("/tasks-archive")).toBe(false);
    expect(isTasksPathname("/")).toBe(false);
    expect(isTasksPathname(null)).toBe(false);

    expect(formatActiveSurface({ kind: "tasks" })).toBe("Tasks");
    expect(
      formatActiveSurface({
        kind: "design-area",
        cardKey: "env-1\u0000run-1\u0000pick-lamp",
        cardTitle: 'Porch "Lamp" [Mockup]',
        ownerTitle: "Garden Plan",
        activeView: "Overview",
      }),
    ).toBe('Design Area: "Porch Lamp Mockup" (from "Garden Plan", view: Overview)');

    const tasksNote = screenThreadNote({ kind: "none", since: at, visible: true }, call, {
      kind: "tasks",
    });
    expect(tasksNote).toBe(
      '[On screen: Tasks in T3 Code. The call stays on "Alpha" (thread_id thread-a).]',
    );
  });
});
