import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CALL_HELPER_MAX_THREADS,
  createCallHelper,
  readThreadReply,
  threadNamed,
  type CallHelperActions,
  type CallHelperThread,
  type LookSettled,
} from "./callHelper";
import { recentScreensLine } from "./callHelperBoard";
import { CALL_HELPER_VERSION, callHelperInstructions } from "./callHelperInstructions";
import { SECOND_LOOK_HEADER } from "./callHelperSecondLook";
import {
  isTaskReadoutAsk,
  readNewsTags,
  readReply,
  readTags,
  SPOKEN_WORD_LIMIT,
  TASK_READOUT_WORD_LIMIT,
  type HelperTag,
} from "./callHelperTags";
import { STT_WORDS_NOTE, type TalkLine } from "./callHelperWords";

/** A call on "Garden plan" whose helper replies come from `script`, by turn. */
function setup(
  script: Array<string | Error>,
  talk: TalkLine[] | (() => TalkLine[]) = [],
  listed: CallHelperThread[] = [
    { threadId: "garden", title: "Garden plan" },
    { threadId: "kites", title: "Kite club", state: "idle" },
  ],
  extra: {
    readonly callThread?: CallHelperThread;
    readonly look?: CallHelperActions["look"];
    readonly secondLook?: boolean;
    readonly findThread?: CallHelperActions["findThread"];
    readonly latestReply?: string;
    readonly typed?: CallHelperActions["typed"];
    readonly newsJudge?: CallHelperActions["newsJudge"];
    readonly newsCue?: CallHelperActions["newsCue"];
    readonly screen?: CallHelperActions["screen"];
    readonly screenHistory?: CallHelperActions["screenHistory"];
    readonly goBack?: CallHelperActions["goBack"];
    readonly openTask?: CallHelperActions["openTask"];
    readonly canOpenTask?: CallHelperActions["canOpenTask"];
    readonly startTriage?: CallHelperActions["startTriage"];
    readonly nextTask?: CallHelperActions["nextTask"];
    readonly skipTask?: CallHelperActions["skipTask"];
    readonly appendCardNote?: CallHelperActions["appendCardNote"];
    readonly activeTaskCard?: CallHelperActions["activeTaskCard"];
    readonly taskDetails?: CallHelperActions["taskDetails"];
    readonly decisionCards?: CallHelperActions["decisionCards"];
    readonly onActions?: (tags: ReadonlyArray<HelperTag>) => void;
  } = {},
) {
  const followed: string[] = [];
  const errors: string[] = [];
  const contexts: string[] = [];
  const started: Array<{ title: string; text: string }> = [];
  const sent: Array<Parameters<CallHelperActions["send"]>[0]> = [];
  const opened: string[] = [];
  const said: string[] = [];
  let threads = 0;
  const start = vi.fn<CallHelperActions["start"]>(async (input) => {
    started.push(input);
    return `thread-${++threads}`;
  });
  const send = vi.fn<CallHelperActions["send"]>(async (input) => {
    sent.push(input);
  });
  const helper = createCallHelper({
    callThread: extra.callThread ?? { threadId: "garden", title: "Garden plan" },
    converse: async ({ context }) => {
      contexts.push(context);
      const next = script.shift();
      if (next === undefined || next instanceof Error) throw next ?? new Error("no reply");
      return next;
    },
    actions: {
      start,
      send,
      open: (threadId) => opened.push(threadId),
      threads: () => listed,
      latestReply: () => extra.latestReply ?? null,
      ...(extra.typed ? { typed: extra.typed } : {}),
      ...(extra.newsJudge ? { newsJudge: extra.newsJudge } : {}),
      ...(extra.newsCue ? { newsCue: extra.newsCue } : {}),
      ...(extra.screen ? { screen: extra.screen } : {}),
      ...(extra.screenHistory ? { screenHistory: extra.screenHistory } : {}),
      ...(extra.goBack ? { goBack: extra.goBack } : {}),
      ...(extra.openTask ? { openTask: extra.openTask } : {}),
      ...(extra.canOpenTask ? { canOpenTask: extra.canOpenTask } : {}),
      ...(extra.startTriage ? { startTriage: extra.startTriage } : {}),
      ...(extra.nextTask ? { nextTask: extra.nextTask } : {}),
      ...(extra.skipTask ? { skipTask: extra.skipTask } : {}),
      ...(extra.appendCardNote ? { appendCardNote: extra.appendCardNote } : {}),
      ...(extra.activeTaskCard ? { activeTaskCard: extra.activeTaskCard } : {}),
      ...(extra.taskDetails ? { taskDetails: extra.taskDetails } : {}),
      ...(extra.decisionCards ? { decisionCards: extra.decisionCards } : {}),
      follow: (threadId) => followed.push(threadId),
      ...(extra.look ? { look: extra.look, link: (threadId: string) => `link:${threadId}` } : {}),
      ...(extra.findThread ? { findThread: extra.findThread } : {}),
    },
    announce: (text) => said.push(text),
    busy: () => false,
    talk: () => (typeof talk === "function" ? talk() : talk),
    now: () => vi.getMockedSystemTime()?.getTime() ?? 0,
    clock: () => "9:15 AM",
    onError: (message) => errors.push(message),
    ...(extra.onActions ? { onActions: extra.onActions } : {}),
    ...(extra.secondLook === undefined ? {} : { secondLook: () => extra.secondLook === true }),
  });
  const say = (words: string) => helper.respond(words, new AbortController().signal);
  return { helper, say, contexts, started, sent, start, send, opened, said, followed, errors };
}

/** A hub call on "Everything" with the second look on; each note's reply is held for the test. */
function hub(
  script: Array<string | Error>,
  options: {
    readonly secondLook?: boolean;
    readonly title?: string;
    readonly talk?: TalkLine[];
    readonly screen?: CallHelperActions["screen"];
  } = {},
) {
  const events: string[] = [];
  const notes: Array<{ text: string; reply: PromiseWithResolvers<LookSettled> }> = [];
  const look = vi.fn<NonNullable<CallHelperActions["look"]>>(async (text) => {
    events.push("look");
    const reply = Promise.withResolvers<LookSettled>();
    notes.push({ text, reply });
    return reply.promise;
  });
  const title = options.title ?? "Everything";
  const call = setup(
    script,
    options.talk ?? [],
    [
      { threadId: "hub", title },
      { threadId: "kites", title: "Kite club", state: "idle" },
    ],
    {
      callThread: { threadId: "hub", title },
      look,
      secondLook: options.secondLook ?? true,
      ...(options.screen ? { screen: options.screen } : {}),
    },
  );
  call.start.mockImplementation(async (input) => {
    events.push(`start:${input.title}`);
    call.started.push(input);
    return `thread-${call.started.length}`;
  });
  call.send.mockImplementation(async (input) => {
    events.push(`send:${input.threadId}`);
    call.sent.push(input);
  });
  return { ...call, events, notes, look };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-02T14:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("call helper", () => {
  it("starts five jobs at once, each with only its own part", async () => {
    const call = setup([
      '{work new "bird book"} {work new "tide table"} {work new "bus times"} {work new "sun hat"} {work new "picnic rug"} On it.',
    ]);
    const reply = await call.say("A bird book, the tides, the bus, a sun hat and a picnic rug");
    await vi.runAllTicks();
    expect(reply).toEqual({ speech: "On it.", hold: false, handoff: false });
    expect(call.started.map((s) => s.title)).toEqual([
      "Bird book",
      "Tide table",
      "Bus times",
      "Sun hat",
      "Picnic rug",
    ]);
    expect(call.started[1]?.text).toContain('Your part: "tide table"');
  });

  it("fills every free thread, says when work waits, and a stop frees a thread at once", async () => {
    const tags = Array.from(
      { length: CALL_HELPER_MAX_THREADS + 2 },
      (_, i) => `{work new "job ${i + 1}"}`,
    );
    const call = setup([
      `${tags.join(" ")} Started them.`,
      "{stop R7} Dropped it.",
      "{stop R1} Dropped it.",
    ]);
    const reply = await call.say("Eight small jobs, please");
    await vi.runAllTicks();
    expect(call.started).toHaveLength(CALL_HELPER_MAX_THREADS);
    expect(reply.speech).toMatch(/wait for a free thread\.$/);
    expect((await call.say("Forget the seventh one")).speech).toBe("Dropped it before it started.");
    expect(call.sent).toEqual([]);
    expect((await call.say("Forget the first one")).speech).toBe("I told it to stop.");
    await vi.runAllTicks();
    expect(call.sent).toEqual([
      {
        threadId: "thread-1",
        stop: true,
        text: 'The user cancelled this on the call: "job 1". Drop only that and go on with your other work.',
      },
    ]);
    expect(call.started).toHaveLength(CALL_HELPER_MAX_THREADS + 1);
    expect(call.started.at(-1)?.title).toBe("Job 8");
  });

  it("sends a job to a listed thread and opens a thread only when asked to see it", async () => {
    const call = setup([
      '{work in "Kite club" "Sunday wind"} {open "Kite club"} Asked the kite club.',
      '{open "Kite club"} Here it is.',
    ]);
    const first = await call.say("Ask the kite club about Sunday's wind");
    await vi.runAllTicks();
    expect(call.sent).toHaveLength(1);
    expect(call.sent[0]?.threadId).toBe("kites");
    expect(call.opened).toEqual([]);
    expect(first.speech).toBe('I stayed here. Say "open Kite club" to see it.');
    await call.say("Show me the kite club");
    expect(call.opened).toEqual(["kites"]);
  });

  it("opens an unlisted waiting card owner by its short spoken title", async () => {
    const ownerTitle = "💡 Porch Lamp Lead (Build)";
    const call = setup(['{open "Porch Lamp Lead"} Here it is.'], [], [], {
      decisionCards: () => [
        {
          id: "finish",
          title: "Choose a finish",
          taskDetails: "Brass or copper?",
          ownerThreadId: "lamp",
          ownerTitle,
        },
      ],
    });
    const reply = await call.say("Take me to whatever's blocking that fix");
    expect(call.contexts[0]).toContain(ownerTitle);
    expect(reply.speech).toBe("Here it is.");
    expect(call.opened).toEqual(["lamp"]);
  });

  it("opens a thread only the hub can find without a spoken title", async () => {
    const fence = { threadId: "fence", title: "Garden Fence" };
    const call = setup(['{open "Garden Fence"} Here it is.'], [], [], {
      findThread: (name) => (name === fence.title ? fence : undefined),
    });
    await call.say("Take me there");
    expect(call.opened).toEqual(["fence"]);
  });

  it("opens a unique decorated title and asks before choosing between two", async () => {
    const listed = [{ threadId: "lamp", title: "💡 Porch-Lamp Lead (Build)" }];
    const open = '{open "porch lamp lead"} Here it is.';
    const pick = '{open "Porch Lamp Lead (Paint Shop)"} Here it is.';
    const call = setup([open, open, pick], [], listed);
    await call.say("Open that thread");
    expect(call.opened).toEqual(["lamp"]);

    listed.push({ threadId: "paint", title: "Porch Lamp Lead (Paint Shop)" });
    expect(threadNamed(listed, "Porch Lamp Lead")).toBe("unclear");
    expect((await call.say("Show me that one")).speech).toContain("Which one");
    expect(call.opened).toEqual(["lamp"]);
    await call.say("The paint shop one");
    expect(call.opened).toEqual(["lamp", "paint"]);
  });

  it.each([
    "Paint Shop",
    "first",
    "second",
    "other",
    "the second one",
    "The paint shop one, please",
    "Paint shop please",
    "Uh, the paint shop one",
    "Paint Shop, yeah",
    "Go with paint shop",
    "That one please",
    "That's the one",
    "Number two",
    "Um, okay, I mean the paint shop one, please",
    "Paint shop, thanks",
    "The paint shop one, thanks",
    "The paint shop, I think",
    "Paint shop, I guess",
    "The paint shop lead",
    "The one for paint shop",
    "Porch lamp paint shop",
    "Paint shop, that one",
    "Paint shop for sure",
    "Paint shop now",
    "Two",
    "Option two",
    "The 2nd one",
    "The paint shop thread",
    "Paint shop thread please",
    "The thread for paint shop",
    "The one in paint shop",
    "The one that says paint shop",
  ])("accepts the choice '%s' only after the helper asks", (words) => {
    const title = "Porch Lamp Lead (Paint Shop)";
    const open = `{open "${title}"} Here it is.`;
    const names = ["Porch Lamp Lead (Build)", title];
    expect(readReply(open, words, { afterAsk: true, names }).tags).toHaveLength(1);
    expect(readReply(open, words, { afterAsk: false, names }).tags).toEqual([]);
  });

  it("keeps a choice across a pause without opening on the unfinished words", async () => {
    const paint = { threadId: "paint", title: "Porch Lamp Lead (Paint Shop)" };
    const call = setup(
      ["{ask} Which one?", "{quiet}", `{open "${paint.title}"} Here it is.`],
      [],
      [paint],
    );
    await call.say("Take me there");
    await call.say("Uh, the");
    expect(call.opened).toEqual([]);
    await call.say("paint shop one, please");
    expect(call.opened).toEqual(["paint"]);
  });

  it.each([
    "Not Paint Shop",
    "Paint Shop?",
    "Which one is Paint Shop",
    "No",
    "Not that one",
    "Wait",
    "Yes, but don't open it",
    "The second one is broken",
    "Do it?",
    "Um, yeah?",
    "Uh, um",
    "Just",
    "Please don't",
    "No thanks",
    "Uh, wait",
    "Do it later",
    "Do it tomorrow",
    "Go ahead and wait",
    "Sure later",
    "Sure, but not now",
    "Yeah no",
    "Um",
    "Uh",
    "Please?",
    "Yes?",
    "Hold on",
    "Not now",
    "Maybe",
    "Let me think",
    "Stay here",
    "Yes, but stay here",
    "Sure, after the meeting",
    "Yeah, in a bit",
    "Paint shop is broken",
    "Tell paint shop to stop",
    "Yes, tell garden fence to stop",
    "Yes, start a new task",
    "Okay so what's next",
    "Build",
    "The build one",
    "Uh, the",
    "Oh",
    "I think",
    "I guess",
    "So",
    "For me",
    "Option",
    "Number",
    "Not yet",
    "Why Paint Shop",
    "Can I think",
    "Is that the one",
    "Wait a second",
    "Wrong one",
    "That would be great, but not now",
    "Which one",
    "Do I want that",
    "Don't do it",
    "Never do it",
    "Paint shop? Thanks",
    "Yes, not Paint Shop",
    "Do that later",
    "Why not later",
    "Why not?",
    "Look, not now",
    "Check later",
    "I want to wait",
    "Take your time",
    "Have a think",
    "In a bit",
    "Got to go",
  ])("stays put after the helper asks and the caller says '%s'", (words) => {
    const names = ["Porch Lamp Lead (Build)", "Porch Lamp Lead (Paint Shop)"];
    const open = '{open "Porch Lamp Lead (Paint Shop)"} Here it is.';
    const reply = readReply(open, words, { afterAsk: true, names });
    expect(reply.tags).toEqual([]);
    expect(reply.openDropped).toBeDefined();
  });

  it("respects a refusal or delay even when a title contains the same word", () => {
    for (const title of [
      "Wait List",
      "Stop Button",
      "Later Queue",
      "Tomorrow Forecast",
      "Hold Music",
      "Stay Dates",
      "No Parking",
      "Never Painted",
      "Not Started",
    ]) {
      const word = title.split(" ")[0]!;
      const open = `{open "${title}"} Here it is.`;
      for (const words of [word, `Yes, ${word}`, `${word}, please`]) {
        const reply = readReply(open, words, { afterAsk: true, names: [title] });
        expect(reply.tags, words).toEqual([]);
      }
    }
  });

  it.each([
    "Yes",
    "Yeah, do it",
    "Do it",
    "Go for it",
    "Yeah sure",
    "Please do",
    "Please do it",
    "Absolutely",
    "Yup",
    "Ya",
    "Oh yeah",
    "Oh yes",
    "Thanks",
    "Thank you",
    "Yes thank you",
    "Yes thanks",
    "Okay thanks",
    "Sounds good",
    "Sure thing",
    "For sure",
    "Totally",
    "Definitely",
    "Of course",
    "Alright",
    "All right",
    "Cool",
    "Great",
    "Perfect",
    "Fine",
    "Good",
    "Let's do it",
    "Let's see it",
    "Go",
    "Go on",
    "Sure, go",
    "Do it now",
    "Go ahead now",
    "Yes, now",
    "Yes, right now",
    "Mhm",
    "Uh huh",
    "Right",
    "Correct",
    "Yep, that's right",
    "Yes I'd like that",
    "That would be great",
    "Works for me",
    "Sure why not",
    "Start it",
    "I want that",
    "Yes the garden fence thread",
    "Yeah that thread please",
    "Yeah I want to see it",
    "I'd like to see it",
    "Yes, I'd like to see it",
    "Yes I'd love to",
    "Yeah I'd love that",
    "Yeah, I wanna see it",
    "Let's have a look",
    "Let's take a look",
    "Yeah let's look",
    "Sure, let's have a look",
    "Looks good",
    "Yeah, looks good",
    "Yes, let's check it out",
    "Why not",
    "Do that",
  ])("opens a hub thread after the caller answers '%s' to an offer", async (answer) => {
    const fence = { threadId: "fence", title: "Garden Fence" };
    const ask = "{ask} Should I open Garden Fence?";
    const open = '{open "Garden Fence"} Here it is.';
    expect(readReply(open, answer, { afterAsk: false, names: [fence.title] }).tags).toEqual([]);
    expect(readReply(open, answer, { afterAsk: true, names: [] }).tags).toEqual([]);
    const call = setup([ask, open], [], [], {
      findThread: (name) => (name === fence.title ? fence : undefined),
    });
    await call.say("Where are we on Garden Fence?");
    expect(call.opened).toEqual([]);
    await call.say(answer);
    expect(call.opened).toEqual(["fence"]);
  });

  it("looks up the full screen and history titles when only those resolve", async () => {
    const lamp = { threadId: "lamp", title: "💡 Porch Lamp" };
    const paint = { threadId: "paint", title: "Paint Shop (Build)" };
    const call = setup(['{open "Porch Lamp"} Here.', '{open "Paint Shop"} Here.'], [], [], {
      screen: () => ({ title: lamp.title, front: true }),
      screenHistory: () => [paint.title],
      findThread: (name) => [lamp, paint].find((t) => t.title === name),
    });
    await call.say("Show me that one");
    await call.say("Open it");
    expect(call.opened).toEqual(["lamp", "paint"]);
  });

  it("refuses unsolicited, negated and invented opens even after a question", () => {
    const input = { afterAsk: true, names: ["Porch Lamp"] };
    const open = '{open "Porch Lamp"} Here it is.';
    for (const words of [
      "Don't take me there",
      "Don’t open Porch Lamp",
      "Never switch to Porch Lamp",
      "Do not open it",
      "Don't go there",
      "Never pull that one up",
      "What's happening there?",
      "There we go, thanks",
      "Where are we on Porch Lamp?",
    ]) {
      const reply = readReply(open, words, input);
      expect(reply.tags, words).toEqual([]);
      expect(reply.openDropped, words).toBeDefined();
    }
    expect(readReply(open, "Porch Lamp", input).tags).toHaveLength(1);
    const long = open + " More.".repeat(SPOKEN_WORD_LIMIT);
    expect(readReply(long, "Don't open it", input).tags).toEqual([]);
    const unknown = readReply('{open "Nonexistent Thread"} Here it is.', "Take me there", input);
    expect(unknown.openDropped?.name).toBe("Nonexistent Thread");
  });

  it("accepts contextual directions for a known title without repeating its decorations", () => {
    const input = { afterAsk: false, names: ["💡 Porch-Lamp Lead (Build)"] };
    const open = '{open "Porch Lamp Lead"} Here it is.';
    for (const words of [
      "Navigate to it",
      "Head to it",
      "Send us to it",
      "Put me on it",
      "Go there",
      "Can you go there?",
      "Let's go there",
      "Bring it up",
      "Pull that one up",
      "Switch over to it",
      "Jump over to that thread",
      "Why not open it?",
    ]) {
      expect(readReply(open, words, input).tags, words).toHaveLength(1);
    }
  });

  it("sends to and opens a busy thread in another project by its name", async () => {
    const listed: CallHelperThread[] = [
      { threadId: "garden", title: "Garden plan" },
      { threadId: "kites", title: "Kite club", state: "idle" },
      {
        threadId: "doors",
        title: "Door colours",
        state: 'working now · in project "Paint shop"',
        project: "Paint shop",
      },
    ];
    const call = setup(
      ['{work in "Door colours" "blue"} On it.', '{open "Door colours"} Here it is.'],
      [],
      listed,
    );
    await call.say("Tell the door colours thread to use blue");
    await vi.runAllTicks();
    expect(call.sent.map((s) => s.threadId)).toEqual(["doors"]);
    expect(call.started).toEqual([]);
    expect(call.contexts[0]).toContain('- "Door colours": working now · in project "Paint shop"');
    await call.say("Show me the door colours");
    expect(call.opened).toEqual(["doors"]);
  });

  it("a title shared with another project means the call project's thread", async () => {
    const lamps = (project?: string): CallHelperThread => ({
      threadId: project ? `lamps-${project}` : "lamps-here",
      title: "Lamp list",
      state: project ? `working now · in project "${project}"` : "idle",
      ...(project ? { project } : {}),
    });
    const call = setup(
      ['{work in "Lamp list" "brass"} On it.', '{work in "Lamp list (Garden lamps)" "tin"} On it.'],
      [],
      [{ threadId: "garden", title: "Garden plan" }, lamps(), lamps("Garden lamps")],
    );
    await call.say("Ask the lamp list about brass");
    await call.say("Ask the garden lamps lamp list about tin");
    await vi.runAllTicks();
    expect(call.sent.map((s) => s.threadId)).toEqual(["lamps-here", "lamps-Garden lamps"]);
    expect(call.contexts[0]).toContain('- "Lamp list (Garden lamps)": working now');
  });

  it("asks which one when two other projects share a title, and never guesses", async () => {
    const listed: CallHelperThread[] = [
      { threadId: "garden", title: "Garden plan" },
      { threadId: "a", title: "Lamp list", state: "working now", project: "Paint shop" },
      { threadId: "b", title: "Lamp list", state: "working now", project: "Garden lamps" },
    ];
    const call = setup(
      [
        '{work in "Lamp list" "brass"} On it.',
        '{open "Lamp list"} Here it is.',
        '{work in "Lamp list (Paint shop)" "brass"} On it.',
      ],
      [],
      listed,
    );
    const asked = await call.say("Ask the lamp list about brass");
    expect(asked.speech).toBe(
      'Which "Lamp list" do you mean: "Lamp list (Paint shop)" or "Lamp list (Garden lamps)"?',
    );
    await call.say("Open the lamp list");
    await vi.runAllTicks();
    expect(call.sent).toEqual([]);
    expect(call.started).toEqual([]);
    expect(call.opened).toEqual([]);
    await call.say("The paint shop one");
    await vi.runAllTicks();
    expect(call.sent.map((s) => s.threadId)).toEqual(["a"]);
  });

  it("a hub call sends to an open thread that is not on the board, by the name said", async () => {
    const asked: string[] = [];
    const findThread = (name: string) => {
      asked.push(name);
      return name === "Lamps lead" ? { threadId: "lead", title: "🌿 Lamps lead" } : undefined;
    };
    const call = setup(['{work in "Lamps lead" "brass lamps"} On it.'], [], undefined, {
      findThread,
    });
    await call.say("Send this to the lamps lead");
    await vi.runAllTicks();
    expect(call.sent.map((s) => s.threadId)).toEqual(["lead"]);
    expect(call.started).toEqual([]);
    expect(call.contexts[0]).toContain("Hub call: any open thread can be named");
    // A name on the board never asks the hub.
    const onBoard = setup(['{work in "Kite club" "wind"} On it.'], [], undefined, { findThread });
    await onBoard.say("Ask the kite club about wind");
    await vi.runAllTicks();
    expect(onBoard.sent.map((s) => s.threadId)).toEqual(["kites"]);
    expect(asked).toEqual(["Lamps lead"]);
  });

  it("a hub call asks when two open threads fit the name, and starts nothing", async () => {
    const call = setup(['{work in "Lamps lead" "brass lamps"} On it.'], [], undefined, {
      findThread: () => "unclear",
    });
    const reply = await call.say("Send this to the lamps lead");
    await vi.runAllTicks();
    expect(reply.speech).toBe('More than one thread fits "Lamps lead". Which one do you mean?');
    expect(call.sent).toEqual([]);
    expect(call.started).toEqual([]);
  });

  it("a normal call never reaches a thread off its board", async () => {
    const call = setup(['{work in "Lamps lead" "brass lamps"} On it.']);
    await call.say("Send this to the lamps lead");
    await vi.runAllTicks();
    expect(call.sent).toEqual([]);
    expect(call.started.map((s) => s.title)).toEqual(["Brass lamps"]);
    expect(call.contexts[0]).not.toContain("Hub call");
  });

  it("hands the words to the call's thread when the helper fails or cannot be read", async () => {
    const failed = setup([new Error("late")]);
    expect(await failed.say("Plan the shed")).toMatchObject({ handoff: true });
    const unreadable = setup(['work new "shed" is what I would do']);
    expect(await unreadable.say("Plan the shed")).toMatchObject({ handoff: true });
    expect(failed.started).toEqual([]);
  });

  it("keeps handed-off words on the board as working, so a later remark does not redo them", async () => {
    const call = setup([new Error("late"), "Still here."]);
    expect(await call.say("Plan the shed roof")).toMatchObject({ handoff: true });
    expect(await call.say("Are you still there?")).toMatchObject({ speech: "Still here." });
    expect(call.contexts[1]).toMatch(/R1 "shed roof" \| working/);
    expect(call.started).toEqual([]);
    expect(call.followed).toEqual(["garden"]);
    // The call thread's own reply is read out as today, and not told again by the helper.
    expect(call.helper.owns("garden")).toBe(false);
    call.helper.threadSettled("garden", { kind: "done", text: "Spoken: The roof needs felt." });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.helper.requests()[0]).toMatchObject({ state: "done" });
    expect(call.said).toEqual([]);
  });

  it("sends a stop note for handed-off words while the call thread waits for approval", async () => {
    const call = setup([new Error("late"), "{stop R1} Dropped the shed roof."]);
    await call.say("Plan the shed roof");
    call.helper.threadSettled("garden", { kind: "approval", text: "" });
    expect((await call.say("Forget the shed roof")).speech).toBe("I told it to stop.");
    expect(call.sent).toEqual([expect.objectContaining({ threadId: "garden", stop: true })]);
  });

  it("sends a quick stop once the new thread exists, without claiming success early", async () => {
    const call = setup([
      '{work new "porch lamp"} On it.',
      "{stop R1} Stopped.",
      "{stop R1} Dropped it.",
    ]);
    const opening = Promise.withResolvers<string>();
    call.start.mockReturnValueOnce(opening.promise);
    await call.say("Plan the porch lamp");
    const reply = call.say("Forget that");
    await vi.advanceTimersByTimeAsync(0);
    expect(call.sent).toEqual([]);
    opening.resolve("lamp");
    expect((await reply).speech).toBe("I told it to stop.");
    await call.say("Forget that");
    expect(call.sent).toEqual([expect.objectContaining({ threadId: "lamp", stop: true })]);
  });

  it("leaves finished work alone when another request uses the same thread", async () => {
    const call = setup([
      '{work in "Kite club" "wind"} On it.',
      '{work in "Kite club" "rain"} On it.',
      "{stop R1} Dropped it.",
    ]);
    await call.say("Check the wind");
    call.helper.threadSettled("kites", { kind: "done", text: "Spoken: Light wind." });
    await call.say("Check the rain");
    expect((await call.say("Forget the wind")).speech).toBe("That request already ended.");
    expect(call.sent).toHaveLength(2);
    expect(call.helper.requests()[1]?.state).toBe("working");
  });

  it("confirms two stops once and acknowledges work started in the same breath", async () => {
    const call = setup([
      '{work new "fence"} {work new "shed"} On it.',
      '{stop R1} {stop R2} {work new "lamps"} Dropped both. Starting the lamps.',
    ]);
    await call.say("Plan the fence and shed");
    const reply = await call.say("Forget the fence and shed, and plan the lamps");
    expect(call.sent.map((s) => s.threadId)).toEqual(["thread-1", "thread-2"]);
    expect(call.started.at(-1)?.title).toBe("Lamps");
    expect(reply.speech).toBe("I told it to stop. On it.");
  });

  it("reports a rejected stop through failure news without saying it was sent", async () => {
    const call = setup([
      '{work new "porch lamp"} On it.',
      "{stop R1} Dropped it.",
      new Error("late"),
    ]);
    await call.say("Plan the porch lamp");
    call.send.mockRejectedValueOnce(new Error("offline"));
    expect(await call.say("Forget that")).toMatchObject({ speech: "", handoff: false });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said).toEqual(["I couldn't reach the thread to tell it to stop."]);
  });

  it("hands off when the second try after a false claim is empty, unknown or cut off", async () => {
    for (const again of ["", "{handoff}", '{work in "Kite club"']) {
      const call = setup(["Started the shed plan.", again]);
      expect(await call.say("Plan the shed")).toMatchObject({ handoff: true });
      expect(call.started).toEqual([]);
    }
  });

  it("knows the call thread by its id after it is renamed", async () => {
    const call = setup(
      ['{work in "Garden plan, spring" "soil test"} On it.'],
      [],
      [{ threadId: "garden", title: "Garden plan, spring" }],
    );
    await call.say("Add a soil test to the garden plan");
    expect(call.helper.requests()[0]).toMatchObject({ main: true, threadId: "garden" });
  });

  it("hands off an empty, unknown or cut-off reply, but not a known quiet tag", async () => {
    for (const reply of ["", "{handoff}", '{work in "Kite club"']) {
      expect(await setup([reply]).say("Plan the shed")).toMatchObject({ handoff: true });
    }
    expect(await setup(["{quiet}"]).say("And the")).toMatchObject({ handoff: false });
  });

  it("hands a refusal of local work to the call's thread instead of speaking it", async () => {
    for (const [words, refusal] of [
      [
        "I copied the packing list, can you take it from my clipboard?",
        "I can't see what you copied from this call. Paste it into the message box and send it.",
      ],
      ["Look at my screen and tell me what the warning says", "I'm not able to see your screen."],
      ["Open the recipe file on my desktop", "I don't have access to your files from here."],
      [
        "Why is that button grey?",
        "{ask} I can't see your screen from this call. Which button is it?",
      ],
    ] as const) {
      const call = setup([refusal]);
      expect(await call.say(words)).toEqual({ speech: "", hold: false, handoff: true });
      expect(call.followed).toEqual(["garden"]);
      expect(call.helper.requests()[0]).toMatchObject({ main: true, state: "working", words });
    }
    const tagged = setup(['{work new "copy clipboard list"} On it.']);
    const reply = await tagged.say("Copy the list out of my clipboard");
    await vi.runAllTicks();
    expect(reply).toEqual({ speech: "On it.", hold: false, handoff: false });
    expect(tagged.started.map((s) => s.title)).toEqual(["Copy clipboard list"]);
    const asked = setup(["{ask} I can't tell which file you mean, the recipe or the list?"]);
    expect(await asked.say("Open that file")).toMatchObject({ handoff: false });
  });

  it("gives a different job its own thread, not a busy thread this call started", async () => {
    const listed = [{ threadId: "garden", title: "Garden plan" }];
    const call = setup(
      [
        '{work new "fence plan"} On it.',
        '{work in "Fence plan" "bus times"} On it.',
        "{told R1} The fence plan is ready.",
        '{work in "Fence plan" "fence paint"} On it.',
      ],
      [],
      listed,
    );
    await call.say("Plan the new fence");
    await vi.runAllTicks();
    listed.push({ threadId: "thread-1", title: "Fence plan" });
    await call.say("When is the last bus tonight?");
    await vi.runAllTicks();
    expect(call.contexts[1]).toContain('"Fence plan": started on this call, for: fence plan');
    expect(call.started.map((s) => s.title)).toEqual(["Fence plan", "Bus times"]);
    expect(call.sent).toEqual([]);
    // Once its own job is done, more work may go back to it.
    call.helper.threadSettled("thread-1", {
      kind: "done",
      text: "Spoken: The fence plan is ready.",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    await call.say("Ask the fence thread about paint colours too");
    await vi.runAllTicks();
    expect(call.sent.map((s) => s.threadId)).toEqual(["thread-1"]);
  });

  it("sends more words to a busy thread this call started when the user names it", async () => {
    const listed = [{ threadId: "garden", title: "Garden plan" }];
    const call = setup(
      [
        '{work new "fence plan"} On it.',
        '{work in "Fence plan" "gate price"} Asked the fence plan.',
      ],
      [],
      listed,
    );
    await call.say("Plan the new fence");
    await vi.runAllTicks();
    listed.push({ threadId: "thread-1", title: "Fence plan" });
    await call.say("Tell the fence thread to also price the gate");
    await vi.runAllTicks();
    expect(call.started.map((s) => s.title)).toEqual(["Fence plan"]);
    expect(call.sent.map((s) => s.threadId)).toEqual(["thread-1"]);
  });

  it.each(["hold_silent", "brief_chime"] as const)(
    "keeps off-topic progress on the board after %s without another turn",
    async (decision) => {
      const newsCue = vi.fn();
      const judge = vi.fn(async () => decision);
      const call = setup(
        ['{work new "porch lamp"} {work new "garden fence"} On it.'],
        [],
        undefined,
        {
          newsJudge: () => judge,
          newsCue,
        },
      );
      await call.say("Check the porch lamp and garden fence");
      call.helper.threadSettled("thread-1", {
        kind: "done",
        text: "Spoken: Porch lamp test passed.",
      });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(call.helper.requests()[0]).toMatchObject({ state: "done", told: "no" });
      expect(judge).toHaveBeenCalledOnce();
      expect(newsCue).toHaveBeenCalledTimes(decision === "brief_chime" ? 1 : 0);
      expect(call.contexts).toHaveLength(1);
      expect(call.said).toEqual([]);
    },
  );

  it("leaves questions, trouble and the current job with the helper", async () => {
    const newsJudge = vi.fn();
    const call = setup(
      [
        '{work new "porch lamp"} {work new "garden fence"} {work new "rain chart"} On it.',
        "{later}",
      ],
      [],
      undefined,
      { newsJudge },
    );
    await call.say("Check the porch lamp, garden fence and rain chart");
    call.helper.threadSettled("thread-1", {
      kind: "done",
      text: "Change it?\nSpoken: Lamp test passed.",
    });
    call.helper.threadSettled("thread-2", { kind: "failed", text: "Fence check failed." });
    call.helper.threadSettled("thread-3", { kind: "done", text: "Spoken: Rain chart updated." });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(newsJudge).not.toHaveBeenCalled();
    expect(call.contexts).toHaveLength(2);
  });

  it("tells a result once, in its own words, at a quiet moment", async () => {
    const call = setup([
      '{work new "tide table"} On it.',
      "{told R1} Low tide is at 6:12 tomorrow.",
      "Low tide is at 6:12 tomorrow.",
    ]);
    await call.say("Find the tide table");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", {
      kind: "done",
      text: "Details above.\nSpoken: Low tide is at 6:12 tomorrow.",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said).toEqual(["Low tide is at 6:12 tomorrow."]);
    expect(call.contexts.at(-1)).toContain(
      'R1 "tide table" in "Tide table": done: "Low tide is at 6:12 tomorrow."',
    );
    expect(call.helper.requests()[0]).toMatchObject({ told: "yes", state: "done" });
    // A bare reaction whose reply only repeats it says nothing and sends nothing.
    expect(await call.say("Useful.")).toEqual({ speech: "", hold: false, handoff: false });
  });

  it("says the thread's own line when the helper changes a number", async () => {
    const call = setup(['{work new "tide table"} On it.', "{told R1} Low tide is at 7:30."]);
    await call.say("Find the tide table");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "done", text: "Spoken: Low tide is at 6:12." });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said).toEqual(["Tide table: done."]);
  });

  it("asks a thread's question, and sends the short answer only to the thread that asked", async () => {
    const call = setup([
      '{work new "fence paint"} {work new "shed roof"} On it.',
      "{ask R1} The fence paint asks: green or blue?",
      '{work same R1 "green"} {work same R2} Green it is.',
    ]);
    await call.say("Paint the fence and fix the shed roof");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "done", text: "Question: Green or blue?" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said).toEqual(["The fence paint asks: green or blue?"]);
    const reply = await call.say("Green.");
    await vi.runAllTicks();
    expect(call.sent.map((s) => s.threadId)).toEqual(["thread-1"]);
    expect(call.sent[0]?.text).toBe('Your question was: "Green or blue?" The answer: green');
    expect(reply.speech).toBe("Green it is.");
  });

  it("an answer sent to the thread that asked is never also handed to the call thread", async () => {
    const call = setup([
      '{work new "fence paint"} On it.',
      "{ask R1} The fence paint asks: green or blue?",
      '{answer R1 "green"} The user picked green.',
    ]);
    await call.say("Paint the fence");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "done", text: "Question: Green or blue?" });
    await vi.advanceTimersByTimeAsync(3_000);
    const reply = await call.say("Green.");
    await vi.runAllTicks();
    expect(reply.handoff).toBe(false);
    expect(call.sent.map((x) => x.threadId)).toEqual(["thread-1"]);
  });

  it("sends a short answer to every part when the user says it is for all of them", async () => {
    const call = setup([
      '{work new "lamps"} On it.',
      '{work new "porch lamp" under R1} {work new "path lamp" under R1} Two lamp threads started.',
      "{ask R2} The porch lamp asks: warm or cool light?",
      '{work same R2 "warm"} {work same R3} Warm for both.',
    ]);
    await call.say("Sort the garden lamps");
    await call.say("One thread for the porch and one for the path");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-2", { kind: "done", text: "Question: Warm or cool light?" });
    await vi.advanceTimersByTimeAsync(3_000);
    await call.say("Warm, same for all");
    await vi.runAllTicks();
    const sentTo = call.sent.map((s) => s.threadId);
    expect(sentTo).toEqual(["thread-2", "thread-3"]);
    expect(call.sent[1]?.text).toContain("The answer is for your request too.");
  });

  it("keeps the promise of a next step: names first, then a thread for each", async () => {
    const call = setup([
      '{work new "kite shop names"} Names first, then one thread each.',
      '{told R1} {work new "Windy Days" under R1} {work new "Blue Tail" under R1} Two shops: Windy Days and Blue Tail.',
    ]);
    await call.say("Find two kite shops, then a thread for each");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", {
      kind: "done",
      text: "Spoken: Windy Days and Blue Tail.",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.contexts.at(-1)).toContain(
      'When you sent this you told the user: "Names first, then one thread each."',
    );
    expect(call.started.map((s) => s.title)).toEqual([
      "Kite shop names",
      "Windy Days",
      "Blue Tail",
    ]);
    expect(call.said).toEqual([
      "Two shops: Windy Days and Blue Tail. A thread for each has started.",
    ]);
  });

  it("asks again when the voice claims work it did not start, then says what is true", async () => {
    const call = setup(["Started the shed plan.", "Started the shed plan."]);
    const reply = await call.say("Plan the shed");
    expect(reply.speech).toBe("I have not started that yet. Say it again if you want it.");
    expect(call.started).toEqual([]);
  });

  /** A call where "paint shop note" was sent and its thread is done. */
  async function doneJob(script: string[]) {
    const call = setup([
      '{work new "paint shop note"} On it.',
      "{told R1} Your note reached the Paint shop thread. Both parts went through.",
      ...script,
    ]);
    await call.say("Send a note to the paint shop");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", {
      kind: "done",
      text: "Spoken: Both parts went through.",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    return call;
  }

  it("speaks a true line about a done job as is, without asking again", async () => {
    const call = await doneJob(["Yes, I sent it straight to the Paint shop thread."]);
    const asked = call.contexts.length;
    const reply = await call.say("Wait, so you did send it straight to that thread?");
    expect(reply.speech).toBe("Yes, I sent it straight to the Paint shop thread.");
    expect(call.contexts).toHaveLength(asked + 1);
  });

  it("never says a done job has not started: it says the job is done", async () => {
    const call = await doneJob([
      "I'll send it to the Paint shop thread.",
      "I'll send it to the Paint shop thread.",
    ]);
    const reply = await call.say("Did that go to the paint shop?");
    expect(reply.speech).toMatch(/^"[^"]+" was sent earlier and is done\.$/);
    expect(call.started).toHaveLength(1);
  });

  it("says nothing new started when the user asked to send done work again", async () => {
    const call = await doneJob([
      "I'll send it to the Paint shop thread.",
      "I'll send it to the Paint shop thread.",
    ]);
    const reply = await call.say("Send the paint shop note once more");
    expect(reply.speech).toMatch(/^Nothing new started\. "[^"]+" was sent earlier and is done\.$/);
    expect(call.started).toHaveLength(1);
  });

  it("starts the offered work on a yes, and the model's own tag wins", async () => {
    const call = setup([
      "Started the shed plan.",
      "Started the shed plan.",
      '{work new "shed plan"} On it.',
    ]);
    await call.say("Plan the shed");
    const reply = await call.say("Yes. Yes, I want that.");
    expect(call.contexts.at(-1)).toContain(
      'The user said yes to your offer to start: "Plan the shed".',
    );
    expect(reply.speech).toBe("On it.");
    expect(call.started.map((s) => s.title)).toEqual(["Shed plan"]);
  });

  it("starts the offered words itself when the reply to the yes still starts nothing", async () => {
    const call = setup(["Started the shed plan.", "Started the shed plan.", "Sure."]);
    await call.say("Plan the shed");
    const reply = await call.say("Do it");
    expect(reply.speech).toBe("Starting that now.");
    expect(call.started).toHaveLength(1);
    expect(call.started[0]?.text).toContain("Plan the shed");
  });

  it("starts nothing for a no, a yes with no offer, or a yes after the offer moved on", async () => {
    for (const words of [
      "No, leave it",
      "Okay, never mind.",
      "Okay, forget it.",
      "Please leave it.",
      "Okay, what is running now?",
      "Sure, but first tell me the time.",
    ]) {
      const no = setup(["Started the shed plan.", "Started the shed plan.", "Okay."]);
      await no.say("Plan the shed");
      expect((await no.say(words)).speech).toBe("Okay.");
      expect(no.started).toEqual([]);
    }

    const asked = setup(["Started the shed plan.", "Started the shed plan.", "Okay."]);
    await asked.say("Did you plan the shed?");
    await asked.say("Yes");
    expect(asked.started).toEqual([]);
    expect(asked.contexts.at(-1)).not.toContain("said yes to your offer");

    const plain = setup(["Sure thing."]);
    await plain.say("Yes");
    expect(plain.started).toEqual([]);
    expect(plain.contexts[0]).not.toContain("said yes to your offer");

    const later = setup(["Started the shed plan.", "Started the shed plan.", "Noon.", "Okay."]);
    await later.say("Plan the shed");
    await later.say("What time is it?");
    await later.say("Yes");
    expect(later.started).toEqual([]);
    expect(later.contexts.at(-1)).not.toContain("said yes to your offer");
  });

  it("hands the words to the call thread rather than say the same fallback twice", async () => {
    const call = setup(Array.from({ length: 4 }, () => "Started the shed plan."));
    const first = await call.say("Plan the shed");
    expect(first.speech).toBe("I have not started that yet. Say it again if you want it.");
    const second = await call.say("Wait, what about the shed?");
    expect(second).toEqual({ speech: "", hold: false, handoff: true });
    expect(call.followed).toEqual(["garden"]);
  });

  it("speaks a fallback again when another line came between, or the line differs", async () => {
    const between = setup([
      "Started the shed plan.",
      "Started the shed plan.",
      "Noon.",
      "Started the shed plan.",
      "Started the shed plan.",
    ]);
    await between.say("Plan the shed");
    await between.say("What time is it?");
    const again = await between.say("Plan the shed");
    expect(again.speech).toBe("I have not started that yet. Say it again if you want it.");

    const other = await doneJob([
      "Started the shed plan.",
      "Started the shed plan.",
      "I'll send it to the Paint shop thread.",
      "I'll send it to the Paint shop thread.",
    ]);
    expect((await other.say("Plan the shed")).speech).toBe(
      "I have not started that yet. Say it again if you want it.",
    );
    expect((await other.say("Did that go to the paint shop?")).handoff).toBe(false);
  });

  it("holds an unfinished thought, and says nothing for a bare reaction", async () => {
    const call = setup(["{quiet}", '{work new "lamp overlap"} On it.', "Glad it helps."]);
    expect(await call.say("Obviously, if we get the other")).toEqual({
      speech: "",
      hold: false,
      handoff: false,
    });
    expect(call.started).toEqual([]);
    await call.say("of the lamps working, that would overlap a lot");
    expect(call.started).toHaveLength(1);
    expect(await call.say("Useful")).toMatchObject({ speech: "Glad it helps.", handoff: false });
    expect(call.started).toHaveLength(1);
  });

  it("shows the helper what the user did not hear of a cut-off line", async () => {
    const call = setup(
      ["Sure."],
      [{ who: "helper", text: "The fence is green. The shed is done.", atMs: 1, heardChars: 19 }],
    );
    await call.say("Wait");
    expect(call.contexts[0]).toContain(
      'The fence is green. [CUT OFF. The user did not hear the rest: "The shed is done."]',
    );
    expect(call.contexts[0]).toContain('They did NOT hear: "The shed is done."');
  });

  it("says how much was heard is not known when a stopped line measured nothing", async () => {
    const call = setup(
      ["Sure."],
      [
        {
          who: "helper",
          text: "The fence is green. The shed is done.",
          atMs: 1,
          heardChars: 0,
          interrupted: true,
        },
        { who: "helper", text: "Lamps at 9.", atMs: 2, heardChars: 0 },
      ],
    );
    await call.say("Wait");
    const board = call.contexts[0] ?? "";
    expect(board).toContain(
      'You said aloud (9:15 AM): [CUT OFF; how much the user heard is not known: "The fence is green. The shed is done."]',
    );
    expect(board).toContain(
      'Your line was cut off; how much the user heard is not known: "The fence is green. The shed is done."',
    );
    expect(board).not.toContain('NOT HEARD by the user: "The fence');
    expect(board).not.toContain('did NOT hear this at all: "The fence');
    // A line that never started is still never heard.
    expect(board).toContain('[NOT HEARD by the user: "Lamps at 9."]');
    expect(board).toContain('The user did NOT hear this at all: "Lamps at 9."');
  });

  it("reports a cut-off line once, even when its call-clock time moves by 1 ms", async () => {
    let turn = 0;
    const call = setup(["Sure.", "Fine.", "Ok."], () => [
      // The same line each turn: `atMs` is rebuilt from two clocks, `key` is its own time.
      {
        who: "helper",
        text: "The fence is green. The shed is done.",
        atMs: 1000 + turn++,
        key: 7,
        heardChars: 19,
      },
      { who: "user", text: "Wait", atMs: 2000 },
    ]);
    await call.say("Wait");
    await call.say("Go on");
    await call.say("And then");
    const notes = call.contexts.map((c) => c.includes("They did NOT hear"));
    expect(notes).toEqual([true, false, false]);
    // A line cut off later is still reported.
    let laterTurn = 0;
    const later = setup(["Sure.", "Fine."], () =>
      laterTurn++ === 0
        ? []
        : [
            {
              who: "helper",
              text: "Lamps at 9. Shed at 10.",
              atMs: 3000 + turn,
              key: 9,
              heardChars: 11,
            },
          ],
    );
    await later.say("Hi");
    await later.say("Again");
    expect(later.contexts.map((c) => c.includes("They did NOT hear"))).toEqual([false, true]);
  });

  it("says how each board line reached the user: aloud, typed, cut off or on screen", async () => {
    const call = setup(
      ["Sure.", '{work new "lamp list"} On it.'],
      [
        { who: "user", text: "How is the shed?", atMs: Date.parse("2026-03-02T14:01:00Z") },
        {
          who: "helper",
          text: "The fence is green. The shed is done.",
          atMs: Date.parse("2026-03-02T14:02:00Z"),
          heardChars: 19,
        },
      ],
      undefined,
      {
        latestReply: "Shed painted, photos below.",
        typed: (since) => {
          expect(since).toBe(Date.parse("2026-03-02T14:00:00Z"));
          return [{ text: "Also the bird bath", atMs: Date.parse("2026-03-02T14:01:30Z") }];
        },
      },
    );
    await call.say("Wait");
    const board = call.contexts[0] ?? "";
    expect(board).toContain("User said aloud (9:15 AM): How is the shed?");
    expect(board).toContain('User typed in this thread (9:15 AM): "Also the bird bath"');
    expect(board).toContain(
      'You said aloud (9:15 AM): The fence is green. [CUT OFF. The user did not hear the rest: "The shed is done."]',
    );
    expect(board).toContain(
      'Its latest reply (on screen, not read aloud): "Shed painted, photos below."',
    );
    expect(board).toContain(
      "Typed lines are the user's own words, typed in the call's thread, which already has them: use them to understand the user, and never hand them off again.",
    );
    expect(board).not.toContain("use them like spoken words");
    // Oldest first, typed lines in their place.
    expect(board.indexOf("User said aloud")).toBeLessThan(board.indexOf("User typed"));
    expect(board.indexOf("User typed")).toBeLessThan(board.indexOf("You said aloud"));
    expect(board).not.toMatch(/^(User|You) \(/m);
    await call.say("Make a lamp list");
    const brief = call.started[0]?.text ?? "";
    expect(brief).toContain("User said aloud: How is the shed?");
    expect(brief).toContain("Voice said aloud: The fence is green. [CUT OFF.");
    expect(brief).not.toMatch(/^(User|Voice): /m);
  });

  it("says nothing about typing when the user typed nothing", async () => {
    const quiet = setup(["Sure."], [{ who: "user", text: "Hi", atMs: 1 }], undefined, {
      typed: () => [],
    });
    await quiet.say("Hi");
    expect(quiet.contexts[0]).not.toContain("typed");
    const none = setup(["Sure."]);
    await none.say("Hi");
    expect(none.contexts[0]).not.toContain("Recent talk");
    expect(none.contexts[0]).not.toContain("typed");
  });

  it("names the real screen: in front, behind another app, no thread, or the last one opened", async () => {
    const screenLine = async (screen?: CallHelperActions["screen"]) => {
      const call = setup(["Sure."], [], undefined, screen ? { screen } : {});
      await call.say("Hi");
      return call.contexts.map((c) => /^Screen: .*$/m.exec(c)?.[0]);
    };
    expect(await screenLine(() => ({ title: "Kite club", front: true }))).toEqual([
      'Screen: "Kite club" (in front)',
    ]);
    expect(await screenLine(() => ({ title: "Kite club", front: false }))).toEqual([
      'Screen: T3 not in front; last showed "Kite club"',
    ]);
    expect(await screenLine(() => ({ title: null, front: true }))).toEqual([
      "Screen: no thread open",
    ]);
    expect(await screenLine(() => ({ title: null, front: false }))).toEqual([
      "Screen: T3 not in front",
    ]);
    expect(await screenLine()).toEqual(["Screen: no thread open"]);
    // No live screen: the thread the helper opened, said as such.
    const opened = setup(['{open "Kite club"} Opening it.', "Sure."]);
    await opened.say("Show me the kite club");
    await opened.say("Thanks");
    expect(/^Screen: .*$/m.exec(opened.contexts[1] ?? "")?.[0]).toBe(
      'Screen: "Kite club" (the last thread you opened)',
    );
    // The live screen wins over the last {open}.
    const live = setup(['{open "Kite club"} Opening it.', "Sure."], [], undefined, {
      screen: () => ({ title: "Garden plan", front: true }),
    });
    await live.say("Show me the kite club");
    await live.say("Thanks");
    expect(/^Screen: .*$/m.exec(live.contexts[1] ?? "")?.[0]).toBe(
      'Screen: "Garden plan" (in front)',
    );
  });

  it("reads a thread's reply: its question, its spoken line, or its last words", () => {
    expect(readThreadReply({ kind: "done", text: "x\nQuestion: Which day?" })).toEqual({
      state: "question",
      line: "Which day?",
    });
    expect(readThreadReply({ kind: "done", text: "Plan below.\nIt rains at noon." })).toEqual({
      state: "done",
      line: "It rains at noon.",
    });
    expect(readThreadReply({ kind: "approval", text: "" }).state).toBe("question");
    expect(readThreadReply({ kind: "done", text: "" }).state).toBe("failed");
  });

  it("labels a question card as a question, never as an approval", async () => {
    expect(readThreadReply({ kind: "question", text: "" })).toEqual({
      state: "question",
      line: "Waiting for the user's answer to its question in the thread.",
    });
    expect(readThreadReply({ kind: "approval", text: "" }).line).toMatch(/to approve/);
    const call = setup([
      '{work new "bird feeder"} On it.',
      "{ask R1} The bird feeder waits for your answer.",
      '{work same R1 "the oak tree"} Sent.',
    ]);
    await call.say("Hang the bird feeder");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "question", text: "" });
    await vi.advanceTimersByTimeAsync(3_000);
    // The board shows a question to answer, so the spoken answer goes on to the thread.
    expect(call.contexts.at(-1)).toMatch(/answer to its question/);
    expect(call.contexts.at(-1)).not.toMatch(/to approve/);
    await call.say("On the oak tree.");
    await vi.runAllTicks();
    expect(call.sent.map((x) => x.threadId)).toEqual(["thread-1"]);
  });
});

describe("call helper second look", () => {
  it("sends one note per turn after its jobs, with the words, each thread's link and the time", async () => {
    const call = hub(['{work in "Kite club" "Sunday wind"} {work new "lamp list"} On it.']);
    const words = "Ask the kite club about Sunday's wind and make a lamp list";
    expect(await call.say(words)).toEqual({ speech: "On it.", hold: false, handoff: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(call.events).toEqual(["send:kites", "start:Lamp list", "look"]);
    const note = call.notes[0]?.text ?? "";
    expect(note.startsWith(SECOND_LOOK_HEADER)).toBe(true);
    expect(note).toContain(`Heard at 9:15 AM, exactly as transcribed: "${words}"`);
    expect(note).toContain(
      '- Gave the job to the existing thread "Kite club" (link:kites), topic "Sunday wind".',
    );
    expect(note).toContain(
      '- Started a new thread "Lamp list" (link:thread-1), topic "lamp list".',
    );
    expect(note).toContain("do not do the jobs yourself and do not start them again.");
    // A correction starts with the job, never a thread's name.
    expect(note).toContain(
      'never a thread\'s name, like: "Sunday wind: I moved it to the right thread."',
    );
    // The note carries no call note, so it must not read as the end of the call.
    expect(note).toContain("The voice call is still on.");
    expect(note).not.toContain("It got:");
    // The note is no request of the user's: nothing on the board, nothing said.
    expect(call.helper.requests().map((r) => r.topic)).toEqual(["Sunday wind", "lamp list"]);
    expect(call.said).toEqual([]);
  });

  it("shows the second look the screen and the last 2 talk lines, labelled as the board does", async () => {
    const words = "Make a lamp list";
    const call = hub(['{work new "lamp list"} On it.'], {
      talk: [
        { who: "user", text: "How is the shed?", atMs: 1 },
        { who: "helper", text: "The fence is green. The shed is done.", atMs: 2, heardChars: 19 },
        { who: "user", text: words, atMs: 3 },
      ],
      screen: () => ({ title: "Kite club", front: true }),
    });
    await call.say(words);
    await vi.advanceTimersByTimeAsync(0);
    const note = call.notes[0]?.text ?? "";
    expect(note).toContain('\nScreen: "Kite club" (in front)\n');
    expect(note).toContain(
      'Last talk on the call, oldest first:\nVoice said aloud: The fence is green. [CUT OFF. The user did not hear the rest: "The shed is done."]\nUser said aloud: Make a lamp list\n',
    );
    // Only the last 2 lines.
    expect(note).not.toContain("How is the shed?");
    expect(note.split(STT_WORDS_NOTE)).toHaveLength(2);
  });

  it("flattens and caps each second-look talk line, and says so when heard is not known", async () => {
    const words = "Make a lamp list";
    const call = hub(['{work new "lamp list"} On it.'], {
      talk: [
        {
          who: "helper",
          text: "The fence\nis green.",
          atMs: 1,
          heardChars: 0,
          interrupted: true,
        },
        { who: "user", text: `${"lamp ".repeat(100)}${words}`, atMs: 2 },
      ],
    });
    await call.say(words);
    await vi.advanceTimersByTimeAsync(0);
    const note = call.notes[0]?.text ?? "";
    expect(note).toContain(
      '\nVoice said aloud: [CUT OFF; how much the user heard is not known: "The fence is green."]\n',
    );
    const user = note.split("\n").find((line) => line.startsWith("User said aloud: lamp"));
    expect(user?.length).toBe(300);
    expect(user?.endsWith("…")).toBe(true);
  });

  it("falls back as the board does when the second look has no screen or talk", async () => {
    const call = hub(['{work new "lamp list"} On it.']);
    await call.say("Make a lamp list");
    await vi.advanceTimersByTimeAsync(0);
    const note = call.notes[0]?.text ?? "";
    expect(note).toContain("\nScreen: no thread open\n");
    expect(note).not.toContain("Last talk on the call");
    expect(note).not.toContain("said aloud");
    const behind = hub(['{work new "lamp list"} On it.'], {
      screen: () => ({ title: "Kite club", front: false }),
    });
    await behind.say("Make a lamp list");
    await vi.advanceTimersByTimeAsync(0);
    expect(behind.notes[0]?.text).toContain('\nScreen: T3 not in front; last showed "Kite club"\n');
  });

  it("names the words a thread got only when the turn was split between threads", async () => {
    const call = hub([
      '{work new "lamp list"} On it.',
      '{work same R1 "only brass lamps"} {work in "Kite club" "kite tails"} On it.',
    ]);
    await call.say("Make a lamp list");
    await vi.advanceTimersByTimeAsync(0);
    await call.say("Brass lamps only, and ask the kite club about tails");
    await vi.advanceTimersByTimeAsync(0);
    expect(call.notes).toHaveLength(2);
    expect(call.notes[1]?.text).toContain(
      '- Sent more words to its earlier request in "Lamp list" (link:thread-1), topic "lamp list".\n  It got: "only brass lamps"',
    );
  });

  it("sends an ask with no owner to the main thread as a real request, with no note", async () => {
    const call = hub([
      '{work in "Everything" "next priorities"} On it.',
      "Glad it helps.",
      "{quiet}",
    ]);
    await call.say("What should I do next?");
    await call.say("Thanks");
    await call.say("And the");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call.contexts[0]).toContain("or for an ask with no clear owner");
    expect(call.helper.requests()).toEqual([
      expect.objectContaining({ topic: "next priorities", main: true, state: "working" }),
    ]);
    expect(call.sent.map((s) => s.threadId)).toEqual(["hub"]);
    expect(call.look).not.toHaveBeenCalled();
  });

  it("says nothing and tells no news when the main thread answers with the fixed word", async () => {
    const call = hub([
      '{work new "lamp list"} On it.',
      '{work new "bird book"} On it.',
      '{work new "fern spray"} On it.',
    ]);
    await call.say("Make a lamp list");
    await call.say("Find a bird book");
    await call.say("Mix a fern spray");
    await vi.advanceTimersByTimeAsync(0);
    call.notes[0]?.reply.resolve({ kind: "done", text: "Fine.", acted: false });
    call.notes[1]?.reply.resolve({ kind: "done", text: " “fine!” ", acted: false });
    // A look the user's own words were steered into ends with nothing to tell.
    call.notes[2]?.reply.resolve({ kind: "done", text: "", acted: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call.said).toEqual([]);
    expect(call.contexts).toHaveLength(3);
  });

  it("treats a reply that only starts with the fixed word as a correction", async () => {
    const call = hub([
      '{work new "lamp list"} On it.',
      "{told S1} Lamp list: the name was wrong, it is the brass lamp list.",
    ]);
    await call.say("Make a lamp list");
    await vi.advanceTimersByTimeAsync(0);
    call.notes[0]?.reply.resolve({
      kind: "done",
      text: "Wrong name.\nFine, but the lamp list is the brass lamp list.",
      acted: true,
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.contexts.at(-1)).toContain(
      'and corrected it: "Fine, but the lamp list is the brass lamp list."',
    );
    expect(call.said).toEqual(["Lamp list: the name was wrong, it is the brass lamp list."]);
  });

  it("tells a correction once, as news that names the job, even after later turns", async () => {
    const call = hub([
      '{work new "weather check"} On it.',
      "Nothing else is open.",
      "Sure.",
      "{told S1} Weather check: moved to the garden thread.",
    ]);
    await call.say("Check tomorrow's weather");
    await vi.advanceTimersByTimeAsync(0);
    await call.say("What else is open?");
    await call.say("Good.");
    call.notes[0]?.reply.resolve({
      kind: "done",
      text: "Weather check: I moved it to the garden thread.",
      acted: true,
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.contexts.at(-1)).toContain(
      'S1 the main thread "Everything" checked your reading of "weather check" in "Weather check" (from 9:15 AM) and corrected it: "Weather check: I moved it to the garden thread." The main thread made this change; no other thread reported it.',
    );
    expect(call.said).toEqual(["Weather check: moved to the garden thread."]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.said).toHaveLength(1);
    expect(call.contexts).toHaveLength(4);
  });

  it("asks once when the second look changed nothing, and leaves the answer to the user", async () => {
    const call = hub([
      '{work new "lamp list"} On it.',
      "{told S1} Lamp list: which thread should do it?",
      "{told R1} The lamp list is ready.",
      "Sure.",
    ]);
    await call.say("Make a lamp list");
    await vi.advanceTimersByTimeAsync(0);
    call.notes[0]?.reply.resolve({
      kind: "done",
      text: "Lamp list: which thread should do it?",
      acted: false,
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.contexts.at(-1)).toContain(
      'and changed nothing. It says: "Lamp list: which thread should do it?" If that asks the user something',
    );
    expect(call.said).toEqual(["Lamp list: which thread should do it?"]);
    // The job's own result comes in before the user answers; the question stays the user's.
    call.helper.threadSettled("thread-1", {
      kind: "done",
      text: "Spoken: The lamp list is ready.",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.contexts.at(-1)).toContain(
      'Your last line asked the user: "Lamp list: which thread should do it?". They have not answered yet: never answer it yourself.',
    );
    await call.say("The garden one");
    expect(call.contexts.at(-1)).toContain(
      'Your last turn asked the user: "Lamp list: which thread should do it?"',
    );
  });

  it("leaves the job alone when a note fails, and logs no error for back-to-back notes", async () => {
    const call = hub(['{work new "lamp list"} On it.', '{work new "bird book"} On it.']);
    await call.say("Make a lamp list");
    await vi.advanceTimersByTimeAsync(0);
    await call.say("Find a bird book");
    await vi.advanceTimersByTimeAsync(0);
    // Two jobs in a row leave two notes open, the second queued behind the first: that is normal.
    expect(call.notes).toHaveLength(2);
    expect(call.errors).toEqual([]);
    call.notes[0]?.reply.reject(new Error("The call's thread is not loaded."));
    call.notes[1]?.reply.resolve({ kind: "failed", text: "", acted: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call.errors).toEqual([
      "The call's thread is not loaded.",
      "Second look: the turn failed.",
    ]);
    expect(call.helper.requests().map((r) => r.state)).toEqual(["working", "working"]);
    expect(call.said).toEqual([]);
    expect(call.events).toEqual(["start:Lamp list", "look", "start:Bird book", "look"]);
  });

  it("sends no note with the switch off or on a call that is not the hub", async () => {
    for (const options of [{ secondLook: false }, { title: "Garden plan" }]) {
      const call = hub(['{work in "Kite club" "Sunday wind"} On it.'], options);
      await call.say("Ask the kite club about Sunday's wind");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(call.look).not.toHaveBeenCalled();
    }
  });

  it("with the switch off, a call goes exactly as it does without the second look", async () => {
    const script = () => [
      '{work in "Kite club" "Sunday wind"} {work new "lamp list"} On it.',
      "{told R1} Light wind on Sunday.",
      "{stop R2} Dropped it.",
    ];
    const run = async (call: ReturnType<typeof setup>) => {
      // Both calls start at the same moment, so request times compare equal.
      vi.setSystemTime(new Date("2026-03-02T14:00:00Z"));
      const replies = [
        await call.say("Ask the kite club about Sunday's wind and make a lamp list"),
      ];
      await vi.advanceTimersByTimeAsync(0);
      call.helper.threadSettled("kites", { kind: "done", text: "Spoken: Light wind on Sunday." });
      await vi.advanceTimersByTimeAsync(3_000);
      replies.push(await call.say("Forget the lamp list"));
      await vi.advanceTimersByTimeAsync(5_000);
      const { contexts, started, sent, said, errors } = call;
      return { replies, contexts, started, sent, said, errors, requests: call.helper.requests() };
    };
    const listed = [
      { threadId: "hub", title: "Everything" },
      { threadId: "kites", title: "Kite club", state: "idle" },
    ];
    const callThread = { threadId: "hub", title: "Everything" };
    const today = await run(setup(script(), [], listed, { callThread }));
    const off = hub(script(), { secondLook: false });
    const second = await run(off);
    expect(second.replies).toEqual(today.replies);
    expect(second.contexts).toEqual(today.contexts);
    expect(second.started).toEqual(today.started);
    expect(second.sent).toEqual(today.sent);
    expect(second.said).toEqual(today.said);
    expect(second.errors).toEqual(today.errors);
    expect(second.requests).toEqual(today.requests);
    expect(off.look).not.toHaveBeenCalled();
  });
});

describe("thread names", () => {
  const here = (title: string, threadId = title): CallHelperThread => ({ threadId, title });
  const other = (title: string, project: string): CallHelperThread => ({
    threadId: `${title}@${project}`,
    title,
    project,
  });

  it("finds one other-project thread by its bare title, never calling it unclear", () => {
    expect(
      threadNamed([here("Seed order"), other("Door colours", "Paint shop")], "door colours"),
    ).toMatchObject({ threadId: "Door colours@Paint shop" });
    expect(threadNamed([other("Door colours", "")], "Door colours")).toMatchObject({
      threadId: "Door colours@",
    });
  });

  it("keeps the first of two call-project threads with one title, never calling it unclear", () => {
    expect(threadNamed([here("Seed order", "s1"), here("Seed order", "s2")], "Seed order")).toEqual(
      here("Seed order", "s1"),
    );
    expect(
      threadNamed(
        [here("Seed order", "s1"), other("Seed order", "Paint shop"), other("Seed order", "Shed")],
        "Seed order",
      ),
    ).toEqual(here("Seed order", "s1"));
  });

  it("is unclear only between other projects, and unknown names stay unknown", () => {
    const two = [other("Lamp list", "Paint shop"), other("Lamp list", "Garden lamps")];
    expect(threadNamed(two, "lamp list")).toBe("unclear");
    expect(
      threadNamed([other("Lamp list", ""), other("Lamp list", "")], "Lamp list (another project)"),
    ).toBe("unclear");
    expect(threadNamed(two, "Lamp list (Garden lamps)")).toMatchObject({
      threadId: "Lamp list@Garden lamps",
    });
    expect(threadNamed(two, "Rain gauge")).toBeUndefined();
  });
});

describe("hard and soft steer tags", () => {
  it("reads an optional last word hard or soft, and ignores any other word", () => {
    expect(readTags('{work in "Kite club" "Sunday wind" hard}')).toEqual([
      { kind: "work-in", thread: "Kite club", ref: "Sunday wind", steer: "hard" },
    ]);
    expect(readTags('{work in "Kite club" "Sunday wind" SOFT}')).toEqual([
      { kind: "work-in", thread: "Kite club", ref: "Sunday wind", steer: "soft" },
    ]);
    expect(readTags("{work same R2 hard}")).toEqual([
      { kind: "work-same", ref: "R2", steer: "hard" },
    ]);
    expect(readTags('{work same R2 "green paint" soft}')).toEqual([
      { kind: "work-same", ref: "R2", text: "green paint", steer: "soft" },
    ]);
    // Unknown words: the tag still works, with no steer.
    expect(readTags('{work in "Kite club" "Sunday wind" gently}')).toEqual([
      { kind: "work-in", thread: "Kite club", ref: "Sunday wind" },
    ]);
    expect(readTags("{work same R2 now}")).toEqual([{ kind: "work-same", ref: "R2" }]);
    // Without a word nothing changes.
    expect(readTags('{work same R2 "green paint"}')).toEqual([
      { kind: "work-same", ref: "R2", text: "green paint" },
    ]);
  });

  it("passes the spoken steer to the send, and sends none when the user said none", async () => {
    const call = setup([
      '{work in "Kite club" "Sunday wind" hard} Stopped it and sent.',
      "{work same R1 soft} Sent; it'll read it next.",
      '{work in "Kite club" "kite string"} On it.',
      "{work same R1 sideways} On it.",
    ]);
    await call.say("Hard steer the kite club about Sunday's wind");
    await vi.runAllTicks();
    await call.say("Soft steer: make it Saturday too");
    await vi.runAllTicks();
    await call.say("Ask the kite club about string");
    await vi.runAllTicks();
    await call.say("And Monday");
    await vi.runAllTicks();
    expect(call.sent.map((s) => [s.threadId, s.steer])).toEqual([
      ["kites", "hard"],
      ["kites", "soft"],
      ["kites", undefined],
      ["kites", undefined],
    ]);
    expect(call.sent.slice(2).every((s) => !("steer" in s))).toBe(true);
  });

  it("an answer to a thread's question carries the steer, and never a stop", async () => {
    const call = setup([
      '{work new "fence paint"} On it.',
      "{ask R1} The fence paint asks: green or blue?",
      '{work same R1 "green" hard} Stopped it and sent.',
    ]);
    await call.say("Paint the fence");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "done", text: "Question: Green or blue?" });
    await vi.advanceTimersByTimeAsync(3_000);
    await call.say("Hard steer, green.");
    await vi.runAllTicks();
    expect(call.sent).toEqual([
      {
        threadId: "thread-1",
        text: 'Your question was: "Green or blue?" The answer: green',
        steer: "hard",
      },
    ]);
  });

  it("never stops a thread on the model's word alone: only the user's words this turn", async () => {
    const call = setup([
      '{work in "Kite club" "Sunday wind" hard} Stopped it and sent.',
      "{work same R1 hard} Sent.",
      '{work same R1 "bring string" hard} Sent.',
    ]);
    await call.say("Hard steer the kite club about Sunday's wind");
    await vi.runAllTicks();
    // The earlier turn said hard; this one did not, so the tag's hard is dropped.
    await call.say("And Monday too");
    await vi.runAllTicks();
    await call.say("Tell them to bring string");
    await vi.runAllTicks();
    expect(call.sent.map((s) => s.steer)).toEqual(["hard", undefined, undefined]);
    expect(call.sent.slice(1).every((s) => !("steer" in s))).toBe(true);
  });

  it("a news turn has no user words, so its hard tag never stops the thread", async () => {
    const call = setup(['{work new "fence paint"} On it.', "{work same R1 hard} Sent it on."]);
    await call.say("Paint the fence");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "done", text: "Spoken: The fence is primed." });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.sent).toHaveLength(1);
    expect(call.sent[0]).toMatchObject({ threadId: "thread-1" });
    expect(call.sent[0]).not.toHaveProperty("steer");
  });

  it("a stop note stays a stop, with no steer word", async () => {
    const call = setup(['{work new "porch lamp"} On it.', "{stop R1} Stopped."]);
    await call.say("Plan the porch lamp");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "approval", text: "" });
    expect((await call.say("Forget the porch lamp")).speech).toBe("I told it to stop.");
    expect(call.sent).toEqual([
      {
        threadId: "thread-1",
        stop: true,
        text: 'The user cancelled this on the call: "porch lamp". Drop only that and go on with your other work.',
      },
    ]);
  });
});

describe("show, review and pick briefs", () => {
  it("tells new and existing worker threads to raise a Task holding the visual", async () => {
    const call = setup([
      '{work new "porch lamp mockup"} On it.',
      '{work in "Kite club" "pick sail colour"} On it.',
    ]);
    await call.say("Mock up a brass porch lamp and show it to me as an option");
    await call.say("Ask the kite club to show me two sail colours to pick from");
    await vi.runAllTicks();
    const briefs = [call.started[0]?.text ?? "", call.sent[0]?.text ?? ""];
    for (const brief of briefs) {
      expect(brief).toMatch(/^\[Voice call request R\d+:/);
      expect(brief).toContain("show the user something");
      expect(brief).toContain("review, pick or decide");
      expect(brief).toContain("raise a Task in the app");
      expect(brief).toContain("send the visual right before asking");
      expect(brief).toContain("call your question tool");
      expect(brief).toContain("Design Area");
      expect(brief).toContain("A picture, link or Spoken line sitting in chat is not enough.");
      expect(brief).toContain("durable decision card");
      expect(brief).toContain("only when this thread must keep working");
      expect(brief).toContain("Spoken: <one sentence under 25 words");
      expect(brief).not.toMatch(/[A-Z]:[/\\]|\/home\//);
    }
  });
});

describe("confirmed helper actions callback", () => {
  it("reports only tags that actually ran, omitting refused opens, re-ask discards, and failed stops", async () => {
    const logged: Array<ReadonlyArray<HelperTag>> = [];
    const call = setup(
      [
        // Turn 1: first reply promises work with no work tag; re-ask starts work instead.
        "{ask} Starting the porch lamp list now.",
        '{work new "porch lamp list"} On it.',
        // Turn 2: unasked open is refused; nothing runs.
        '{open "Kite club"} Opening Kite club.',
        // Turn 3: user asks to open Kite club -> open actually runs.
        '{open "Kite club"} Opening Kite club.',
        // Turn 4: stop R1 runs, stop R9 (unknown) does not.
        "{stop R1} {stop R9} Dropped.",
      ],
      [],
      [
        { threadId: "garden", title: "Garden plan" },
        { threadId: "kites", title: "Kite club", state: "idle" },
      ],
      { onActions: (tags) => logged.push(tags) },
    );

    await call.say("Make a porch lamp list");
    await call.say("How is the weather?");
    await call.say("Open Kite club");
    await call.say("Stop the porch lamp list");

    expect(logged).toEqual([
      [{ kind: "work-new", ref: "porch lamp list" }],
      [],
      [{ kind: "open", ref: "Kite club" }],
      [{ kind: "stop", ref: "R1" }],
    ]);
  });

  it("reports tags that ran on a news turn", async () => {
    const logged: Array<ReadonlyArray<HelperTag>> = [];
    const call = setup(
      [
        '{work new "fern check"} On it.',
        '{told R1} {work new "shed sweep"} Fern is done. Starting shed sweep.',
      ],
      [],
      [{ threadId: "garden", title: "Garden plan" }],
      { onActions: (tags) => logged.push(tags) },
    );

    await call.say("Check the ferns");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "done", text: "Spoken: Fern is fine." });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(logged).toEqual([
      [{ kind: "work-new", ref: "fern check" }],
      [{ kind: "work-new", ref: "shed sweep" }],
    ]);
  });
});

describe("waiting tasks, one at a time", () => {
  it("bumps the version, documents waiting Tasks and {later R#}, and parses the tag", () => {
    expect(CALL_HELPER_VERSION).toBe("voice-instructions@3.0.14");
    const instructions = callHelperInstructions("Garden plan");
    expect(instructions).toContain("Eyes-free task readout:");
    expect(instructions).toContain("Do not list all options unprompted.");
    expect(instructions).toContain('Never say "It didn\'t give specific options"');
    expect(instructions).toContain('Thread "<name>", read aloud');
    expect(instructions).toContain("usually addressing that speaking thread");
    expect(instructions).toContain("task waiting in Tasks");
    expect(instructions).toContain(
      "At most one waiting task or question is put to the user at a time.",
    );
    expect(instructions).toContain("{later R2}");
    expect(readTags("{later R2} Sure, I will leave it in Tasks.")).toEqual([
      { kind: "later", ref: "R2" },
    ]);
    // Bare {later} stays a news-only deferral tag, never a put-aside action tag.
    expect(readTags("{later} Keep going.")).toEqual([]);
    expect(readNewsTags("{later}").later).toBe(true);
    // Preserves empty-text fallback while forwarding real question prompts and durable Task lines.
    expect(readThreadReply({ kind: "question", text: "" })).toEqual({
      state: "question",
      line: "Waiting for the user's answer to its question in the thread.",
    });
    expect(readThreadReply({ kind: "question", text: "Pick a porch lamp finish" })).toEqual({
      state: "question",
      line: "Pick a porch lamp finish",
    });
    expect(readThreadReply({ kind: "done", text: "Task: Pick a sail colour" })).toEqual({
      state: "question",
      line: "Pick a sail colour",
    });
    expect(readThreadReply({ kind: "question-cleared", text: "working" })).toEqual({
      state: "done",
      line: "",
    });
  });

  it("announces one waiting Task in one short line, handles durable Task lines, and falls back cleanly", async () => {
    const call = setup([
      '{work new "porch lamp mockup"} On it.',
      "{ask R1} A task waits in Tasks for the porch lamp mockup.",
      "Still waiting on that lamp.",
      '{work new "sail cloth"} On it.',
      new Error("model offline"),
      '{work new "3 lamp options"} On it.',
      "{ask R3} A task waits in Tasks for the 3 lamp options.",
    ]);
    await call.say("Mock up a brass porch lamp");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", {
      kind: "question",
      text: "Pick a warm or brushed porch lamp finish",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.contexts[1]).toContain(
      'has a task waiting in Tasks: "Pick a warm or brushed porch lamp finish"',
    );
    expect(call.said).toEqual(["A task waits in Tasks for the porch lamp mockup."]);

    await call.say("What is waiting?");
    expect(call.contexts[2]).toContain(
      'waiting in Tasks: "Pick a warm or brushed porch lamp finish"',
    );
    // Clear R1 so R2 (durable card Task: line with offline model fallback) can come through.
    call.helper.threadSettled("thread-1", { kind: "question-cleared", text: "working" });
    await call.say("Show me sail cloth colours");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-2", {
      kind: "done",
      text: "Task: Pick a sail cloth colour in Tasks",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.contexts[4]).toContain(
      'has a task waiting in Tasks: "Pick a sail cloth colour in Tasks"',
    );
    expect(call.said.at(-1)).toBe("A task waits in Tasks for sail cloth.");

    // Clear R2 and confirm a number in the task topic passes newsTurn's number guard.
    call.helper.threadSettled("thread-2", { kind: "question-cleared", text: "working" });
    await call.say("Show me 3 lamp options");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-3", {
      kind: "question",
      text: "Pick your favourite porch lamp",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said.at(-1)).toBe("A task waits in Tasks for the 3 lamp options.");
  });

  it("announces three waiting Tasks one at a time, advancing only after answer, without blocking results", async () => {
    const call = setup([
      '{work new "porch lamp"} {work new "bench paint"} {work new "shed roof"} {work new "rain check"} On it.',
      "{ask R1} A task waits in Tasks for the porch lamp.",
      "Everything else is still running.",
      "{told R4} Dry skies all weekend.",
      "{ask R2} A task waits in Tasks for the bench paint.",
      '{work same R2 "cedar green"} Sent your pick.',
      "{ask R3} A task waits in Tasks for the shed roof.",
    ]);
    await call.say("Start porch lamp, bench paint, shed roof and rain check");
    await vi.runAllTicks();

    call.helper.threadSettled("thread-1", { kind: "question", text: "Warm or dark brass?" });
    call.helper.threadSettled("thread-2", { kind: "question", text: "Cedar or slate paint?" });
    call.helper.threadSettled("thread-3", { kind: "question", text: "Green or grey shingles?" });
    await vi.advanceTimersByTimeAsync(3_000);

    const newsOf = (context: string | undefined) => {
      const i = context?.indexOf("<news>") ?? -1;
      return i >= 0 ? (context?.slice(i) ?? "") : "";
    };
    // Only R1 is announced in <news>; R2 and R3 stay waiting on the board behind it.
    expect(call.said).toEqual(["A task waits in Tasks for the porch lamp."]);
    expect(newsOf(call.contexts[1])).toContain(
      'has a task waiting in Tasks: "Warm or dark brass?"',
    );
    expect(newsOf(call.contexts[1])).not.toContain("Cedar or slate paint?");
    expect(newsOf(call.contexts[1])).not.toContain("Green or grey shingles?");
    expect(newsOf(call.contexts[1])).toContain("Also waiting to ask: R2, R3");

    // Time passing and unrelated chat keep R1 open and never spill R2 or R3 into <news> early.
    await vi.advanceTimersByTimeAsync(10_000);
    await call.say("How are things going?");
    expect(newsOf(call.contexts[2])).toContain("Open question to the user: R1");
    expect(newsOf(call.contexts[2])).not.toContain("has a task waiting in Tasks");
    expect(call.said).toHaveLength(1);

    // A normal result (R4 done) is still announced while R1 waits.
    call.helper.threadSettled("thread-4", { kind: "done", text: "Spoken: Dry skies all weekend." });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said).toEqual([
      "A task waits in Tasks for the porch lamp.",
      "Dry skies all weekend.",
    ]);

    // Answering R1 in the UI unblocks R2, while R3 still waits.
    call.helper.threadSettled("thread-1", { kind: "question-cleared", text: "working" });
    expect(call.helper.requests().find((r) => r.id === "R1")?.state).toBe("working");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said.at(-1)).toBe("A task waits in Tasks for the bench paint.");
    expect(newsOf(call.contexts[4])).toContain("Also waiting to ask: R3");
    expect(newsOf(call.contexts[4])).not.toContain("Green or grey shingles?");

    // Answering R2 by voice sends the pick and unblocks R3.
    await call.say("Go with cedar green for the bench paint");
    await vi.runAllTicks();
    expect(call.sent.at(-1)).toEqual({
      threadId: "thread-2",
      text: 'Your question was: "Cedar or slate paint?" The answer: cedar green',
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said.at(-1)).toBe("A task waits in Tasks for the shed roof.");
  });

  it("advances to the next waiting Task when the first is put aside by voice, snoozed in UI, or stopped", async () => {
    const call = setup([
      '{work new "porch lamp"} {work new "bench paint"} {work new "shed roof"} On it.',
      "{ask R1} A task waits in Tasks for the porch lamp.",
      "{later R1} Left it in Tasks for later.",
      "{ask R2} A task waits in Tasks for the bench paint.",
      "{ask R3} A task waits in Tasks for the shed roof.",
      "{stop R3} Dropped.",
    ]);
    await call.say("Mock up porch lamp, bench paint and shed roof");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "question", text: "Pick a porch lamp" });
    call.helper.threadSettled("thread-2", { kind: "question", text: "Pick bench paint" });
    call.helper.threadSettled("thread-3", { kind: "question", text: "Pick roof tiles" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said).toEqual(["A task waits in Tasks for the porch lamp."]);

    // {later R1} leaves R1 waiting in Tasks without stopping its thread, and brings up R2.
    const laterReply = await call.say("Skip the porch lamp for now, I'll look later");
    expect(laterReply.speech).toBe("Left it in Tasks for later.");
    expect(call.sent).toEqual([]);
    expect(call.helper.requests().find((r) => r.id === "R1")?.state).toBe("question");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said.at(-1)).toBe("A task waits in Tasks for the bench paint.");
    expect(call.contexts[3]).toContain('waiting in Tasks: "Pick a porch lamp"');

    // UI snooze/dismiss on R2 keeps R2 on the board as waiting in Tasks and brings up R3.
    call.helper.threadSettled("thread-2", { kind: "question-cleared", text: "aside" });
    expect(call.helper.requests().find((r) => r.id === "R2")?.state).toBe("question");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said.at(-1)).toBe("A task waits in Tasks for the shed roof.");

    // Stopping R3 cancels it and sends the stop note.
    const stopReply = await call.say("Forget the shed roof");
    expect(stopReply.speech).toBe("I told it to stop.");
    expect(call.sent).toEqual([
      {
        threadId: "thread-3",
        stop: true,
        text: 'The user cancelled this on the call: "shed roof". Drop only that and go on with your other work.',
      },
    ]);
  });

  it("guards negative cases: invalid {later}, background UI clear, short unrelated turn, and {told} task", async () => {
    const call = setup([
      '{work new "porch lamp"} {work new "bench paint"} {work new "shed roof"} On it.',
      "{ask R1} A task waits in Tasks for the porch lamp.",
      "{later R3} Nothing to skip there.",
      '{work new "bird book"} On it.',
      "{ask R3} A task waits in Tasks for the shed roof.",
    ]);
    await call.say("Start porch lamp, bench paint and shed roof");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "question", text: "Pick a lamp finish" });
    call.helper.threadSettled("thread-2", { kind: "question", text: "Pick bench paint" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said).toEqual(["A task waits in Tasks for the porch lamp."]);

    // {later R3} while R3 is still working is a no-op and does not unblock R2.
    await call.say("Put the shed roof aside");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call.said).toHaveLength(1);

    // R3 now opens a Task, while R2 is answered directly in the UI behind R1.
    call.helper.threadSettled("thread-3", { kind: "question", text: "Pick shed shingles" });
    call.helper.threadSettled("thread-2", { kind: "question-cleared", text: "working" });
    await vi.advanceTimersByTimeAsync(5_000);
    // R1 is still open, so R3 does NOT jump the line.
    expect(call.said).toHaveLength(1);

    // A short unrelated command while visual Task R1 waits is not rewritten as an answer to R1.
    await call.say("Start a bird book");
    await vi.runAllTicks();
    expect(call.contexts[3]).not.toContain("You just asked them:");
    expect(call.started.map((s) => s.title)).toContain("Bird book");
    expect(call.sent).toEqual([]);

    // Once R1 clears, already-answered R2 is skipped and R3 comes next.
    call.helper.threadSettled("thread-1", { kind: "question-cleared", text: "working" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.said).toEqual([
      "A task waits in Tasks for the porch lamp.",
      "A task waits in Tasks for the shed roof.",
    ]);

    // A task folded into a user turn with {told} (without "?") still holds the queue.
    const fold = setup([
      '{work new "lamp stand"} {work new "garden gate"} On it.',
      "{told R1} Sure, and a task waits in Tasks for the lamp stand.",
      "{ask R2} A task waits in Tasks for the garden gate.",
    ]);
    await fold.say("Start lamp stand and garden gate");
    await vi.runAllTicks();
    fold.helper.threadSettled("thread-1", { kind: "question", text: "Pick a lamp stand" });
    fold.helper.threadSettled("thread-2", { kind: "question", text: "Pick a gate latch" });
    await fold.say("How is the garden?");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fold.said).toEqual([]);
    fold.helper.threadSettled("thread-1", { kind: "question-cleared", text: "working" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fold.said).toEqual(["A task waits in Tasks for the garden gate."]);
  });

  it("reports {later R#} through onActions only when it actually puts a waiting task aside", async () => {
    const logged: Array<ReadonlyArray<HelperTag>> = [];
    const call = setup(
      [
        '{work new "porch lamp"} {work new "shed roof"} On it.',
        "{ask R1} A task waits in Tasks for the porch lamp.",
        "{later R2} Nothing to skip there.",
        "{later R1} Left it in Tasks for later.",
      ],
      [],
      [{ threadId: "garden", title: "Garden plan" }],
      { onActions: (tags) => logged.push(tags) },
    );
    await call.say("Start porch lamp and shed roof");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", { kind: "question", text: "Pick a porch lamp" });
    await vi.advanceTimersByTimeAsync(3_000);
    // R2 is still working: {later R2} is a no-op and omitted from onActions.
    await call.say("Put the shed roof aside");
    // R1 is waiting in Tasks: {later R1} runs and is reported through onActions.
    await call.say("Skip the porch lamp for now");
    expect(logged).toEqual([
      [
        { kind: "work-new", ref: "porch lamp" },
        { kind: "work-new", ref: "shed roof" },
      ],
      [],
      [{ kind: "later", ref: "R1" }],
    ]);
  });
});

describe("thread read-aloud context on mid-narration barge-in", () => {
  it("shows thread title, heard/unheard split, one-time cut note, truthful callLatest, and briefText for an acronym follow-up", async () => {
    const lineText = "The GFC feeder task is scheduled for noon. Next I will check the porch lamp.";
    const call = setup(
      ['{work in "Garden plan" "explain GFC acronym"} Asking Garden plan.', "Sure."],
      [
        {
          who: "thread",
          threadTitle: "Garden plan",
          text: lineText,
          atMs: 1_000,
          key: 42,
          heardChars: "The GFC feeder task is scheduled for noon.".length,
          interrupted: true,
        },
      ],
      [{ threadId: "garden", title: "Garden plan", state: "idle" }],
      { latestReply: lineText },
    );

    await call.say("Wait, what does GFC stand for?");
    const firstContext = call.contexts[0] ?? "";
    expect(firstContext).toContain(
      'Thread "Garden plan", read aloud (9:15 AM): The GFC feeder task is scheduled for noon. [CUT OFF. The user did not hear the rest: "Next I will check the porch lamp."]',
    );
    expect(firstContext).toContain(
      'The user cut off thread "Garden plan" read-aloud. They heard only: "The GFC feeder task is scheduled for noon." They did NOT hear: "Next I will check the porch lamp."',
    );
    expect(firstContext).toContain(`Its latest reply (read aloud, cut off): "${lineText}"`);
    expect(firstContext).not.toContain("(on screen, not read aloud)");

    const brief = call.sent[0]?.text ?? "";
    expect(brief).toContain(
      'Thread "Garden plan", read aloud: The GFC feeder task is scheduled for noon. [CUT OFF. The user did not hear the rest: "Next I will check the porch lamp."]',
    );

    // Cut-off note is emitted once only (deduped via seenCuts on later turns).
    await call.say("Thanks");
    expect(call.contexts[1] ?? "").not.toContain(
      'The user cut off thread "Garden plan" read-aloud.',
    );
  });

  it("labels callLatest truthfully when read aloud in full, and keeps not-read-aloud for unread or other-thread replies", async () => {
    // 1. Call thread's own reply read aloud in full -> "(read aloud)".
    const readCall = setup(
      ["Sure."],
      [
        {
          who: "thread",
          threadTitle: "Garden plan",
          text: "The porch lamp is wired and tested.",
          atMs: 1_000,
        },
      ],
      undefined,
      { latestReply: "The **porch lamp** is wired and tested." },
    );
    await readCall.say("Got it");
    expect(readCall.contexts[0]).toContain(
      'Its latest reply (read aloud): "The **porch lamp** is wired and tested."',
    );

    // 2. Negative case A: unread latestReply (different from earlier thread line) keeps "(on screen, not read aloud)".
    const unreadCall = setup(
      ["Sure."],
      [
        {
          who: "thread",
          threadTitle: "Garden plan",
          text: "The porch lamp is wired.",
          atMs: 1_000,
        },
      ],
      undefined,
      { latestReply: "The paint shop primer is dry and ready for coats." },
    );
    await unreadCall.say("What is new?");
    expect(unreadCall.contexts[0]).toContain(
      'Its latest reply (on screen, not read aloud): "The paint shop primer is dry and ready for coats."',
    );

    // 3. Negative case B: read-aloud came from a different thread title -> call thread's latestReply stays "(on screen, not read aloud)".
    const otherThreadCall = setup(
      ["Sure."],
      [
        {
          who: "thread",
          threadTitle: "Paint shop",
          text: "The porch lamp is wired and tested.",
          atMs: 1_000,
        },
      ],
      undefined,
      { latestReply: "The porch lamp is wired and tested." },
    );
    await otherThreadCall.say("What is new?");
    expect(otherThreadCall.contexts[0]).toContain(
      'Its latest reply (on screen, not read aloud): "The porch lamp is wired and tested."',
    );
  });
});

describe("recent screens history and {back} navigation (#256)", () => {
  it("renders recent screens right under Screen when >= 2 threads exist, caps at 6, and omits empty/single", async () => {
    expect(recentScreensLine([], { title: "Porch Lamp", front: true })).toBeNull();
    expect(recentScreensLine(["Porch Lamp"], { title: "Porch Lamp", front: true })).toBeNull();
    expect(recentScreensLine(["Porch Lamp"], null)).toBeNull();
    expect(
      recentScreensLine(
        [
          "Porch Lamp",
          "Garden Fence",
          "Paint Shop",
          "Shed Roof",
          "Tool Bench",
          "Rain Gauge",
          "Extra",
        ],
        { title: "Porch Lamp", front: true },
      ),
    ).toBe(
      'Recent screens (newest first): "Porch Lamp" <- "Garden Fence" <- "Paint Shop" <- "Shed Roof" <- "Tool Bench" <- "Rain Gauge"',
    );

    const call = setup(["Sure."], [], undefined, {
      screen: () => ({ title: "Porch Lamp", front: true }),
      screenHistory: () => ["Porch Lamp", "Garden Fence", "Everything"],
    });
    await call.say("Where was I?");
    expect(call.contexts[0]).toContain(
      'Screen: "Porch Lamp" (in front)\nRecent screens (newest first): "Porch Lamp" <- "Garden Fence" <- "Everything"',
    );

    const single = setup(["Sure."], [], undefined, {
      screen: () => ({ title: "Porch Lamp", front: true }),
      screenHistory: () => ["Porch Lamp"],
    });
    await single.say("Hi");
    expect(single.contexts[0]).not.toContain("Recent screens");
  });

  it("parses {back}, documents it, and drops spurious {back} on negative phrases", () => {
    expect(callHelperInstructions("Everything")).toContain("{back}");
    expect(readTags("{back} Back to Garden Fence.")).toEqual([{ kind: "back" }]);
    expect(readTags("{ BACK }")).toEqual([{ kind: "back" }]);
    expect(readTags("{backup} Done.")).toEqual([]);
    expect(readTags("{back to Everything} Done.")).toEqual([]);
    expect(readTags("go back to Garden Fence")).toEqual([]);

    const ok = readReply(
      "{back} Back to Garden Fence.",
      "Take me back to the thread I was looking at",
      {
        afterAsk: false,
        names: ["Porch Lamp", "Garden Fence"],
      },
    );
    expect(ok.tags).toEqual([{ kind: "back" }]);
    expect(ok.backDropped).toBeUndefined();

    for (const negative of [
      "Push back on that",
      "Ask back tomorrow",
      "Roll back the deploy",
      "Back to Everything",
    ]) {
      const blocked = readReply("{back} Going back.", negative, {
        afterAsk: false,
        names: ["Porch Lamp", "Everything"],
      });
      expect(blocked.tags, negative).toEqual([]);
      expect(blocked.backDropped, negative).toBeDefined();
    }
  });

  it("runs actions.goBack on {back}, reports the previous thread, and handles no-history without opening Everything", async () => {
    const logged: Array<ReadonlyArray<HelperTag>> = [];
    const goBack = vi.fn(() => ({ ok: true as const, title: "Garden Fence" }));
    let current = "Porch Lamp";
    let history = ["Porch Lamp", "Garden Fence", "Paint Shop"];
    const call = setup(
      ["{back} Back to Everything.", "Still on Garden Fence."],
      [],
      [
        { threadId: "hub", title: "Everything" },
        { threadId: "porch", title: "Porch Lamp" },
        { threadId: "fence", title: "Garden Fence" },
      ],
      {
        callThread: { threadId: "hub", title: "Everything" },
        screen: () => ({ title: current, front: true }),
        screenHistory: () => history,
        goBack: () => {
          current = "Garden Fence";
          history = ["Garden Fence", "Porch Lamp", "Paint Shop"];
          return goBack();
        },
        onActions: (tags) => logged.push(tags),
      },
    );
    const reply = await call.say("Take me back to the thread I was looking at");
    expect(goBack).toHaveBeenCalledOnce();
    expect(call.opened).toEqual([]);
    expect(reply.speech).toBe("Back to Garden Fence.");
    expect(logged[0]).toEqual([{ kind: "back" }]);

    await call.say("Where am I now?");
    expect(call.contexts[1]).toContain(
      'Recent screens (newest first): "Garden Fence" <- "Porch Lamp" <- "Paint Shop" (last switch: voice {back})',
    );

    const noHistory = setup(
      ["{back} Going back to Everything."],
      [],
      [{ threadId: "hub", title: "Everything" }],
      {
        callThread: { threadId: "hub", title: "Everything" },
        goBack: () => ({ ok: false }),
      },
    );
    const emptyReply = await noHistory.say("Go back");
    expect(emptyReply.speech).toBe("There's no earlier thread in this window's history yet.");
    expect(noHistory.opened).toEqual([]);
  });
});

describe("eyes-free task details, readout word limit, and durable cards (#269)", () => {
  const sampleTaskDetails = [
    'Context: "Compared warm brass and brushed nickel porch sconces."',
    'Visuals: rendered page "Porch lamp comparison" and 2 pictures',
    "Options:",
    '- "Warm brass (Recommended)": "Soft amber glow for cedar trim"',
    '- "Brushed nickel": "Cool silver finish for painted trim"',
    "Answer mode: Answerable by voice or click",
  ].join("\n");

  it("surfaces taskDetails on the board, recovers from empty initial settle, supports {read R#}, keeps on {later R#}, and clears on answer", async () => {
    let liveReady = false;
    const call = setup(
      [
        '{work new "porch lamp"} On it.',
        "{ask R1} A task waits in Tasks for the porch lamp with 2 pictures.",
        "{read R1}",
        "{later R1} Left it in Tasks for later.",
        "Still waiting on that porch lamp.",
        '{work same R1 "Warm brass"} Sent your pick.',
        "All set.",
      ],
      [],
      [
        { threadId: "garden", title: "Garden plan" },
        { threadId: "fence-1", title: "Garden Fence", state: "waiting for the user" },
      ],
      {
        taskDetails: (threadId) => {
          if (threadId === "thread-1" && liveReady) {
            return { question: "Pick a porch lamp finish", taskDetails: sampleTaskDetails };
          }
          if (threadId === "fence-1") {
            return {
              question: "Pick a fence stain",
              taskDetails: [
                "Options:",
                '- "Cedar green (Recommended)": "Warm natural stain"',
                '- "Slate grey": "Cool weatherproof coat"',
                "Answer mode: Answerable by voice or click",
              ].join("\n"),
            };
          }
          return null;
        },
        decisionCards: () => [
          {
            id: "wf-paint",
            title: "Approve paint order",
            ownerThreadId: "paint-1",
            ownerTitle: "Paint Shop",
            taskDetails: [
              'Context: "4 gallons of cedar green stain ready to order."',
              "Options:",
              '- "Place order": "Submits the order now"',
              '- "Hold off": "Keep in draft"',
              "Answer mode: Click-only in Tasks (needs your click on the card)",
            ].join("\n"),
          },
        ],
      },
    );

    await call.say("Compare porch lamp finishes");
    await vi.runAllTicks();
    // Simulate timing race: settled fires before quietVisibleTurnItemsAtom populates.
    call.helper.threadSettled("thread-1", { kind: "question", text: "" });
    liveReady = true;
    await vi.advanceTimersByTimeAsync(3_000);

    // Initial <news> stays concise and upgrades from the generic fallback via live taskDetails,
    // while genuine numbers from taskDetails ("2 pictures") pass newsTurn's number guard.
    expect(call.contexts[1]).toContain('has a task waiting in Tasks: "Pick a porch lamp finish"');
    expect(call.contexts[1]).toContain(
      'Visuals: rendered page "Porch lamp comparison" and 2 pictures',
    );
    expect(call.contexts[1]).toContain(
      '- "Warm brass (Recommended)": "Soft amber glow for cedar trim"',
    );
    // Already-waiting board thread and active durable decision card also appear on <board>.
    expect(call.contexts[1]).toContain('waiting in Tasks: "Pick a fence stain"');
    expect(call.contexts[1]).toContain('- "Cedar green (Recommended)": "Warm natural stain"');
    expect(call.contexts[1]).toContain(
      'Waiting in Tasks:\n- "Approve paint order" (from "Paint Shop"):',
    );
    expect(call.said).toEqual(["A task waits in Tasks for the porch lamp with 2 pictures."]);

    // {read R1} speaks full context, visuals, question, and options instead of bare title.
    const readOut = await call.say("Read it out to me");
    expect(readOut.speech).toContain("Compared warm brass and brushed nickel porch sconces.");
    expect(readOut.speech).toContain(
      'Visuals: rendered page "Porch lamp comparison" and 2 pictures.',
    );
    expect(readOut.speech).toContain("Pick a porch lamp finish.");
    expect(readOut.speech).toContain("Warm brass (Recommended): Soft amber glow for cedar trim");

    // {later R1} preserves taskDetails on the board so the user can ask about it later.
    await call.say("Skip the porch lamp for now");
    await call.say("What are the porch lamp options again?");
    expect(call.contexts[4]).toContain(
      '- "Warm brass (Recommended)": "Soft amber glow for cedar trim"',
    );

    // Answering clears taskDetails (liveReady false once answered on host).
    liveReady = false;
    await call.say("Go with warm brass");
    await call.say("How are things going?");
    expect(call.helper.requests().find((r) => r.id === "R1")?.taskDetails).toBeUndefined();
    expect(call.contexts[6]).not.toContain("Porch lamp comparison");
  });

  it("allows eyes-free task readouts past 60 words while enforcing SPOKEN_WORD_LIMIT on normal turns and negative cases", async () => {
    const readout90Words = [
      "Porch Lamp compared warm brass and brushed nickel sconces for your cedar trim, and there is a rendered page called Porch lamp comparison plus two pictures.",
      "It is asking which porch lamp finish you want.",
      "Option one is Warm brass, marked recommended, which gives a soft amber glow that matches cedar trim.",
      "Option two is Brushed nickel, a cool silver finish suited to painted trim.",
      "Option three is Matte black, a bold modern frame for darker siding.",
      "Option four is Antique bronze, a muted dark finish that blends into brick.",
      "You can answer by voice right now.",
    ].join(" ");
    const wordCount = readout90Words.split(/\s+/).length;
    expect(wordCount).toBeGreaterThan(SPOKEN_WORD_LIMIT);
    expect(wordCount).toBeLessThan(TASK_READOUT_WORD_LIMIT);

    // Positive: waiting task exists and user asks for options/visuals/readout.
    for (const ask of [
      "What are the options?",
      "What is it asking and are there any visuals?",
      "Read it out to me",
    ]) {
      expect(isTaskReadoutAsk(ask), ask).toBe(true);
      const ok = readReply(readout90Words, ask, {
        afterAsk: false,
        names: ["Porch Lamp"],
        hasWaitingTask: true,
      });
      expect(ok.guard, ask).toBeUndefined();
      expect(ok.speech, ask).toBe(readout90Words);
    }

    // Negative 1: no waiting task on the board -> still capped at SPOKEN_WORD_LIMIT (60).
    const noTask = readReply(readout90Words, "What are the options?", {
      afterAsk: false,
      names: ["Porch Lamp"],
      hasWaitingTask: false,
    });
    expect(noTask.guard).toBe("too long");

    // Negative 2: waiting task exists, but user says normal non-readout speech -> still capped at 60.
    for (const normal of [
      "Go with warm brass",
      "Start a check on the garden fence",
      "Thanks, sounds good",
      "Open Porch Lamp",
    ]) {
      expect(isTaskReadoutAsk(normal), normal).toBe(false);
      const capped = readReply(readout90Words, normal, {
        afterAsk: false,
        names: ["Porch Lamp"],
        hasWaitingTask: true,
      });
      expect(capped.guard, normal).toBe("too long");
    }

    // Negative 3: replies with work tags stay capped at 60 words even while a task waits.
    expect(
      readReply(`{work new "garden fence"} ${readout90Words}`, "What are the options?", {
        afterAsk: false,
        names: ["Porch Lamp"],
        hasWaitingTask: true,
      }).guard,
    ).toBe("too long");

    // Negative 4: even a task readout past TASK_READOUT_WORD_LIMIT (150 words) is still guarded.
    const tooLong = `${readout90Words} ${"extra ".repeat(80)}`.trim();
    expect(
      readReply(tooLong, "What are the options?", {
        afterAsk: false,
        names: ["Porch Lamp"],
        hasWaitingTask: true,
      }).guard,
    ).toBe("too long");

    // End-to-end: full readout passes through userTurn without becoming LOST_LINE, while a normal turn still hits LOST_LINE.
    const call = setup([
      '{work new "porch lamp"} On it.',
      "{ask R1} A task waits in Tasks for the porch lamp.",
      readout90Words,
      readout90Words,
    ]);
    await call.say("Check porch lamp options");
    await vi.runAllTicks();
    call.helper.threadSettled("thread-1", {
      kind: "question",
      text: "Pick a porch lamp finish",
      taskDetails: sampleTaskDetails,
    });
    await vi.advanceTimersByTimeAsync(3_000);

    const spokenReadout = await call.say("What are the options and are there visuals?");
    expect(spokenReadout.speech).toBe(readout90Words);

    const normalTurn = await call.say("Thanks, sounds good");
    expect(normalTurn.speech).toBe("Sorry, I lost that. Could you say it again?");

    // Background durable decision card alone never raises the 60-word limit for unrelated turns,
    // but allows a full readout when the user asks about that card or Tasks.
    const bgCall = setup([readout90Words, readout90Words], [], undefined, {
      decisionCards: () => [
        {
          id: "wf-paint",
          title: "Approve paint order",
          ownerThreadId: "paint-1",
          ownerTitle: "Paint Shop",
          taskDetails:
            'Options:\n- "Place order"\nAnswer mode: Click-only in Tasks (needs your click on the card)',
        },
      ],
    });
    expect((await bgCall.say("What does the garden need?")).speech).toBe(
      "Sorry, I lost that. Could you say it again?",
    );
    expect((await bgCall.say("What does Paint Shop need?")).speech).toBe(readout90Words);
  });
});

describe("task-first Design Area navigation and Guided Triage", () => {
  it("routes upgraded {open} on review asks and {open-task} directly to Design Area instead of raw thread chat", async () => {
    const openedCards: string[] = [];
    const logged: Array<ReadonlyArray<HelperTag>> = [];
    const call = setup(
      [
        '{open "highest leverage"} Opening Porch Lamp in Design Area.',
        '{open-task "Garden Fence"} Opening Garden Fence card.',
        '{open "Garden Fence"} Opening Garden Fence thread.',
      ],
      [],
      [
        { threadId: "lamp-1", title: "Porch Lamp" },
        { threadId: "fence-1", title: "Garden Fence" },
      ],
      {
        canOpenTask: (name) => /highest|porch lamp|garden fence/i.test(name),
        openTask: (name) => {
          openedCards.push(name);
          return {
            ok: true,
            key: `card-${name}`,
            title: /highest/i.test(name) ? "Porch Lamp" : name,
            position: 1,
            total: 2,
            badge: "Urgent",
          };
        },
        onActions: (tags) => logged.push(tags),
      },
    );

    await call.say("Take me to the highest leverage one to review");
    expect(openedCards).toEqual(["highest leverage"]);
    expect(call.opened).toEqual([]);
    expect(logged[0]).toEqual([{ kind: "open", ref: "highest leverage" }]);

    await call.say("Show me the Garden Fence card");
    expect(openedCards).toEqual(["highest leverage", "Garden Fence"]);
    expect(call.opened).toEqual([]);
    expect(logged[1]).toEqual([{ kind: "open-task", ref: "Garden Fence" }]);

    // Explicit "open the thread" bypasses Design Area and opens raw thread chat
    await call.say("Open the thread for Garden Fence");
    expect(call.opened).toEqual(["fence-1"]);
  });

  it("handles {triage-start}, {next-task}, {skip-task}, {card-note}, and injects open Design Area card metadata into context", async () => {
    let active: {
      key: string;
      title: string;
      ownerTitle: string | null;
      badge: string | null;
      triageActive: boolean;
      position: number | null;
      total: number | null;
    } | null = null;
    const notes: string[] = [];
    const call = setup(
      [
        "{triage-start} Starting Guided Triage on Porch Lamp.",
        '{card-note "Try warm bronze sconce"} Added your note.',
        "{skip-task} Skipping to Garden Fence.",
        "{next-task} Moving to Rain Chart.",
      ],
      [],
      [],
      {
        startTriage: () => {
          active = {
            key: "card-lamp",
            title: "Porch Lamp",
            ownerTitle: "Porch Lighting",
            badge: "Urgent",
            triageActive: true,
            position: 1,
            total: 3,
          };
          return { ok: true, key: "card-lamp", title: "Porch Lamp", position: 1, total: 3 };
        },
        skipTask: () => {
          active = {
            key: "card-fence",
            title: "Garden Fence",
            ownerTitle: null,
            badge: "Quick pick",
            triageActive: true,
            position: 2,
            total: 3,
          };
          return { ok: true, key: "card-fence", title: "Garden Fence", position: 2, total: 3 };
        },
        nextTask: () => {
          active = {
            key: "card-rain",
            title: "Rain Chart",
            ownerTitle: null,
            badge: "1-Way Click",
            triageActive: true,
            position: 3,
            total: 3,
          };
          return { ok: true, key: "card-rain", title: "Rain Chart", position: 3, total: 3 };
        },
        appendCardNote: (text) => {
          if (!active) return { ok: false };
          notes.push(text);
          return { ok: true, title: active.title };
        },
        activeTaskCard: () => active,
      },
    );

    await call.say("Start guided triage");
    expect(call.helper.activeCard()?.title).toBe("Porch Lamp");

    await call.say("Add a note to try warm bronze sconce");
    expect(call.contexts[1]).toContain(
      'Open Design Area card: "Porch Lamp" [Urgent] (Guided Triage 1 of 3).',
    );
    expect(notes).toEqual(["Try warm bronze sconce"]);

    await call.say("Skip this card");
    expect(call.helper.activeCard()?.title).toBe("Garden Fence");

    await call.say("Next task");
    expect(call.helper.activeCard()?.title).toBe("Rain Chart");
  });
});
