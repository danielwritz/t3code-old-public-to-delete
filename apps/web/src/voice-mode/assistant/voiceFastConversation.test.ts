import type { EnvironmentVoiceConverseResult } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createFastConversation,
  createTagPrefixStreamParser,
  fastConversationInstructions,
  HANDOFF_LINE,
  HELPER_REPLY_LIMIT_MS,
  readVoiceConverseEventStream,
  VoiceConverseStreamUnsupportedError,
} from "./voiceFastConversation";
import type { HelperTag } from "./callHelper/callHelperTags";
import { createAppFastConversation } from "./voiceFastConversationHost";
import { voiceCallContextNote } from "../voiceMessageFormat";
import type { NarrationLineEnd } from "../voiceNarrationQueue";

const usage = {
  model: "claude-haiku-5-5",
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 2_000,
  cacheCreationTokens: 0,
  costUsd: 0.001,
  durationMs: 900,
};

function setup(
  replies: Record<string, EnvironmentVoiceConverseResult | Error | "no answer">,
  status: "running" | null = "running",
) {
  const spoken: Array<readonly [string, string]> = [];
  const contexts: Array<readonly [string, string]> = [];
  const lookups: string[] = [];
  const totals: Array<readonly [string, number, number, number | null]> = [];
  const sessions: Array<readonly [string, string | null]> = [];
  const asked: string[] = [];
  const instructions: string[] = [];
  let ids = 0;
  let clock = 0;
  const fast = createFastConversation({
    converse: (_environmentId, payload) => {
      contexts.push([payload.utterance, payload.context]);
      asked.push(payload.sessionId);
      instructions.push(payload.instructions);
      const reply = replies[payload.utterance];
      if (!reply) return Promise.reject(new Error("no reply"));
      if (reply === "no answer") return new Promise<never>(() => {});
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
    },
    setSession: (_environmentId, payload) => {
      sessions.push([payload.sessionId, payload.instructions === null ? null : "open"]);
      if (payload.instructions !== null) instructions.push(payload.instructions);
      return Promise.resolve();
    },
    bindStatus: () => async (request) => {
      lookups.push(`${request.origin.callId}:${request.action.threadId}`);
      return (
        status && {
          requestId: request.requestId,
          origin: request.origin,
          threadId: request.action.threadId,
          status,
        }
      );
    },
    speaker: {
      speak: (callId, text) => {
        spoken.push([callId, text]);
        return Promise.resolve();
      },
      stop: () => {},
    },
    newId: () => `id-${++ids}`,
    now: () => ++clock,
    wallClock: () => Date.parse("2026-12-15T21:14:00.000Z"),
    timeZone: "America/New_York",
    onUsage: (callId, total) => totals.push([callId, total.turns, total.coldTurns, total.costUsd]),
  });
  const call = (callId: string) => ({
    callId,
    environmentId: "env-1",
    threadId: `thread-${callId}`,
    title: callId === "forecast" ? "Forecast job" : "Library catalog",
    muted: false,
  });
  fast.sync({ calls: [call("forecast"), call("catalog")], micCallId: "forecast" });
  return { fast, spoken, contexts, lookups, totals, call, sessions, asked, instructions };
}

const answer = (
  speech: string,
  action: EnvironmentVoiceConverseResult["action"] = "none",
  warm = true,
) => ({
  speech,
  action,
  hold: false,
  usage,
  warm,
});

describe("fast conversation", () => {
  it("answers in the call, hands work to the thread and falls back when the model fails", async () => {
    const { fast, spoken, totals } = setup({
      "will it rain": answer("Rain after 9 PM.", "none", false),
      "start a docs build": answer("", "handoff"),
      "what is on the reading list": new Error("model down"),
    });

    expect(await fast.converse("forecast", "will it rain")).toBe("answered");
    expect(await fast.converse("forecast", "start a docs build")).toBe("handoff");
    expect(await fast.converse("forecast", "what is on the reading list")).toBe("failed");
    expect(await fast.converse("closed-call", "will it rain")).toBe("handoff");

    // A hand-off and a failure each say one short line, so passing words on is never silent.
    expect(spoken).toEqual([
      ["forecast", "Rain after 9 PM."],
      ["forecast", HANDOFF_LINE],
      ["forecast", HANDOFF_LINE],
    ]);
    expect(totals).toEqual([
      ["forecast", 1, 1, 0.001],
      ["forecast", 2, 1, 0.002],
    ]);
  });

  it("keeps each call's memory apart and reads status only for the call's own thread", async () => {
    const { fast, contexts, lookups, spoken, call } = setup({
      "how is it going": answer("Checking.", "status"),
      "which shelf holds the atlas": answer("Shelf four."),
    });

    await fast.converse("forecast", "how is it going");
    fast.sync({ calls: [call("forecast"), call("catalog")], micCallId: "catalog" });
    await fast.converse("catalog", "which shelf holds the atlas");
    await Promise.resolve();

    expect(lookups).toEqual(["forecast:thread-forecast"]);
    expect(contexts.at(-1)?.[1]).not.toMatch(/how is it going/);
    expect(spoken.filter(([callId]) => callId === "catalog")).toEqual([["catalog", "Shelf four."]]);

    fast.sync({ calls: [call("catalog")], micCallId: "catalog" });
    expect(fast.memory("forecast")).toBeNull();
    expect(fast.memory("catalog")?.transcript.map(({ text }) => text)).toEqual([
      "which shelf holds the atlas",
      "Shelf four.",
    ]);
  });

  it.each([
    ["running", "Forecast job is working right now."],
    [
      null,
      "I could not check on Forecast job just now. Ask me again, or open the thread to see it.",
    ],
  ] as const)("says a %s status with the thread's name, never its id", async (status, line) => {
    const { fast, spoken, contexts } = setup(
      { "how is it going": answer("", "status"), "will it rain": answer("Rain after 9 PM.") },
      status,
    );
    await fast.converse("forecast", "how is it going");
    await vi.waitFor(() => expect(spoken).toEqual([["forecast", line]]));
    await fast.converse("forecast", "will it rain");
    expect(contexts.at(-1)?.[1]).toContain("status of Forecast job");
    expect(contexts.at(-1)?.[1]).not.toContain("thread-forecast");
  });

  it("gives each call its own model session and ends it with the call", async () => {
    const { fast, sessions, asked, call } = setup({
      "will it rain": answer("Rain after 9 PM."),
      "which shelf holds the atlas": answer("Shelf four."),
    });
    const [forecast, catalog] = sessions.map(([sessionId]) => sessionId);
    expect(sessions).toEqual([
      [forecast, "open"],
      [catalog, "open"],
    ]);
    expect(forecast).not.toBe(catalog);
    expect(fast.has("forecast")).toBe(true);
    expect(fast.has("closed-call")).toBe(false);

    await fast.converse("forecast", "will it rain");
    await fast.converse("catalog", "which shelf holds the atlas");
    expect(asked).toEqual([forecast, catalog]);

    fast.sync({ calls: [call("catalog")], micCallId: "catalog" });
    expect(fast.has("forecast")).toBe(false);
    fast.sync({ calls: [call("forecast"), call("catalog")], micCallId: "forecast" });
    const reopened = sessions.at(-1)?.[0];
    expect(sessions.slice(2)).toEqual([
      [forecast, null],
      [reopened, "open"],
    ]);
    expect(reopened).not.toBe(forecast);

    fast.dispose();
    expect(sessions.slice(4)).toEqual([
      [catalog, null],
      [reopened, null],
    ]);
  });

  it("does not send an answered turn to the thread when the thread is renamed meanwhile", async () => {
    const { fast, spoken, call } = setup({ "lovely sky today": answer("It is.") });
    const turn = fast.converse("forecast", "lovely sky today");
    fast.sync({
      calls: [{ ...call("forecast"), title: "Weekend forecast" }, call("catalog")],
      micCallId: "forecast",
    });
    expect(await turn).toBe("answered");
    expect(spoken).toEqual([["forecast", "It is."]]);
  });

  it("keeps a call's instructions, and so its warm session, when the thread is renamed", async () => {
    const { fast, sessions, asked, instructions, call } = setup({
      "will it rain": answer("Rain after 9 PM."),
    });
    const forecastSession = sessions[0]?.[0];
    const opened = instructions[0];
    expect(opened).toMatch(/Forecast job/);

    fast.sync({
      calls: [{ ...call("forecast"), title: "Weekend forecast" }, call("catalog")],
      micCallId: "forecast",
    });
    await fast.converse("forecast", "will it rain");

    expect(sessions).toHaveLength(2);
    expect(asked).toEqual([forecastSession]);
    expect(instructions.at(-1)).toBe(opened);
  });

  it("says it is passing words on when the helper is too slow, and only once", async () => {
    vi.useFakeTimers();
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    const { fast, spoken } = setup({ "is the greenhouse warm": "no answer" });

    const outcome = fast.converse("forecast", "is the greenhouse warm");
    await vi.advanceTimersByTimeAsync(HELPER_REPLY_LIMIT_MS - 1);
    expect(spoken).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe("failed");
    expect(spoken).toEqual([["forecast", HANDOFF_LINE]]);
  });

  it("passes the call's recent talk, both sides, with every hand-off, earlier requests included", async () => {
    const { fast } = setup({
      "will it rain": answer("Rain after 9 PM."),
      "the porch lamp feels too bright": answer("", "handoff"),
      "say that again": answer("Rain after 9 PM."),
      "keep the garden lamp on a timer": answer("", "handoff"),
    });
    const take = (request: string) => fast.takeHandoffContext("forecast", request);

    await fast.converse("forecast", "will it rain");
    expect(await fast.converse("forecast", "the porch lamp feels too bright")).toBe("handoff");
    expect(take("the porch lamp feels too bright")).toEqual({
      lines: [
        { speaker: "user", text: "will it rain" },
        { speaker: "helper", text: "Rain after 9 PM." },
      ],
    });

    await fast.converse("forecast", "say that again");
    await fast.converse("forecast", "keep the garden lamp on a timer");
    expect(take("keep the garden lamp on a timer")).toEqual({
      lines: [
        { speaker: "user", text: "will it rain" },
        { speaker: "helper", text: "Rain after 9 PM." },
        { speaker: "user", text: "the porch lamp feels too bright", sent: true },
        { speaker: "helper", text: HANDOFF_LINE },
        { speaker: "user", text: "say that again" },
        { speaker: "helper", text: "Rain after 9 PM." },
      ],
    });
  });

  it("says when the helper missed the call's start or has no record of the call", async () => {
    const { fast, call } = setup({ "dim the lamps": answer("", "handoff") });
    const begun = Date.parse("2026-12-15T21:14:00.000Z");
    fast.sync({
      calls: [{ ...call("forecast"), callId: "garden", joinedAt: begun - 60_000 }],
      micCallId: "garden",
    });
    await fast.converse("garden", "dim the lamps");
    expect(fast.takeHandoffContext("garden", "dim the lamps")).toEqual({
      lines: [],
      helperSince: begun,
    });
    expect(fast.takeHandoffContext("closed-call", "will it rain")).toEqual({
      lines: [],
      helperSince: null,
    });
  });

  it("sends the same context when the fast reply fails and the thread answers instead", async () => {
    const { fast } = setup({
      "which shelf holds the atlas": answer("Shelf four."),
      "list the new library books": new Error("model down"),
    });
    await fast.converse("forecast", "which shelf holds the atlas");
    expect(await fast.converse("forecast", "list the new library books")).toBe("failed");
    expect(fast.takeHandoffContext("forecast", "list the new library books")).toEqual({
      lines: [
        { speaker: "user", text: "which shelf holds the atlas" },
        { speaker: "helper", text: "Shelf four." },
      ],
    });
  });

  it("keeps helper lines the user never heard, marked as never played", async () => {
    const { fast, call } = setup({
      "will it rain": answer("Rain after 9 PM."),
      "move the lamp job to Friday": answer("", "handoff"),
    });
    fast.sync({
      calls: [{ ...call("forecast"), muted: true }, call("catalog")],
      micCallId: "forecast",
    });
    await fast.converse("forecast", "will it rain");
    await fast.converse("forecast", "move the lamp job to Friday");
    const context = fast.takeHandoffContext("forecast", "move the lamp job to Friday");
    expect(context).toEqual({
      lines: [
        { speaker: "user", text: "will it rain" },
        { speaker: "helper", text: "Rain after 9 PM.", heardChars: 0 },
      ],
    });
    expect(voiceCallContextNote(context)).toContain(
      'Voice line, never played (the user heard none of it): "Rain after 9 PM."',
    );
  });

  it("marks a line the user spoke over as cut off with how much was heard not known", async () => {
    let ids = 0;
    const replies: Record<string, EnvironmentVoiceConverseResult> = {
      "will it rain": answer("Rain after 9 PM, so bring the lamps in."),
      "dim the lamps": answer("", "handoff"),
    };
    const fast = createFastConversation({
      converse: (_environmentId, payload) => Promise.resolve(replies[payload.utterance]!),
      setSession: () => Promise.resolve(),
      bindStatus: () => async () => null,
      // Like the real speaker: it never reports progress, and a line plays until stopped.
      speaker: { speak: () => new Promise<void>(() => {}), stop: () => {} },
      newId: () => `id-${++ids}`,
      now: () => ids,
      wallClock: () => Date.parse("2026-12-15T21:14:00.000Z"),
    });
    fast.sync({
      calls: [
        {
          callId: "garden",
          environmentId: "env-1",
          threadId: "thread-garden",
          title: "Garden plan",
          muted: false,
        },
      ],
      micCallId: "garden",
    });
    await fast.converse("garden", "will it rain");
    await fast.converse("garden", "dim the lamps");
    const context = fast.takeHandoffContext("garden", "dim the lamps");
    expect(context.lines).toEqual([
      { speaker: "user", text: "will it rain" },
      {
        speaker: "helper",
        text: "Rain after 9 PM, so bring the lamps in.",
        heardChars: 0,
        interrupted: true,
      },
    ]);
    const note = voiceCallContextNote(context);
    expect(note).toContain(
      'Voice line, cut off (how much the user heard is not known): "Rain after 9 PM, so bring the lamps in."',
    );
    expect(note).not.toContain("never played");
  });

  it("gives the call helper each talk line under a fixed key, so an unheard line is told once", async () => {
    const contexts: string[] = [];
    const replies: Record<string, string> = {
      "will it rain": "Rain after 9 PM.",
      "and tomorrow": "Sun tomorrow.",
      thanks: "Any time.",
    };
    let clock = 0;
    const fast = createFastConversation({
      converse: (_environmentId, payload) => {
        contexts.push(payload.context);
        return Promise.resolve({ ...answer(""), text: replies[payload.utterance] ?? "" });
      },
      setSession: () => Promise.resolve(),
      bindStatus: () => async () => null,
      speaker: { speak: () => Promise.resolve(), stop: () => {} },
      newId: () => `id-${++clock}`,
      // Moves on every read, so a line's call-clock time differs on every turn.
      now: () => ++clock,
      wallClock: () => Date.parse("2026-12-15T21:14:00.000Z"),
      timeZone: "America/New_York",
      callHelper: () => ({
        start: () => Promise.resolve("thread-new"),
        send: () => Promise.resolve(),
        open: () => {},
        threads: () => [],
        latestReply: () => null,
        close: () => {},
      }),
    });
    fast.sync({
      calls: [
        {
          callId: "garden",
          environmentId: "env-1",
          threadId: "thread-garden",
          title: "Garden plan",
          muted: true,
          helper: true,
        },
      ],
      micCallId: "garden",
    });
    await fast.converse("garden", "will it rain");
    await fast.converse("garden", "and tomorrow");
    await fast.converse("garden", "thanks");
    const told = (line: string) =>
      contexts.map((c) => c.includes(`The user did NOT hear this at all: "${line}"`));
    expect(told("Rain after 9 PM.")).toEqual([false, true, false]);
    // A line missed later is still told, once.
    expect(told("Sun tomorrow.")).toEqual([false, false, true]);
  });

  it("tells the model to pass on feedback, decisions and doubt, and keep only small talk", () => {
    const text = fastConversationInstructions({
      kind: "thread",
      threadId: "thread-forecast",
      threadTitle: "Forecast job",
      groupId: null,
    });
    for (const kind of ["decisions", "corrections", "preferences", "feedback", "observation"]) {
      expect(text).toContain(kind);
    }
    expect(text).toContain('The user never has to say "tell the thread"');
    expect(text).toContain("When unsure, use [handoff]");
    expect(text).toMatch(/only for small talk, greetings and thanks, "say that again"/);
  });

  it("includes thread-narrated lines in handoff context and unsubscribes onLineEnd on dispose", () => {
    const { fast } = setup({});
    fast.recordThreadSpeech("forecast", {
      threadTitle: "Forecast job",
      text: "The porch lamp is wired.",
      interrupted: false,
    });
    fast.recordThreadSpeech("forecast", {
      threadTitle: "Forecast job",
      text: "The garden shed roof is next.",
      interrupted: true,
      playedChars: 15,
    });
    const handoff = voiceCallContextNote(
      fast.takeHandoffContext("forecast", "what about the shed"),
    );
    expect(handoff).toContain(
      'Thread "Forecast job", read aloud (cut off; heard: "The porch lamp is wired. The garden shed" / not heard: "roof is next.")',
    );

    const listeners = new Set<(event: NarrationLineEnd) => void>();
    const unsubscribe = vi.fn((fn: (event: NarrationLineEnd) => void) => {
      listeners.delete(fn);
    });
    const appFast = createAppFastConversation({
      enqueue: () => true,
      stopThread: () => {},
      onStop: () => () => {},
      onLineEnd: (listener) => {
        listeners.add(listener);
        return () => unsubscribe(listener);
      },
    });
    expect(listeners.size).toBe(1);
    appFast.sync({
      calls: [
        {
          callId: "garden",
          environmentId: "env-1",
          threadId: "thread-garden",
          title: "Garden plan",
          muted: false,
        },
      ],
      micCallId: "garden",
    });
    for (const listener of listeners) {
      listener({
        threadKey: "garden",
        threadTitle: "Garden plan",
        speaker: "thread",
        text: "Porch lamp check finished.",
        interrupted: false,
        playedChars: 26,
      });
      // Helper lines are ignored by the thread-narration listener.
      listener({
        threadKey: "garden",
        threadTitle: "Garden plan",
        speaker: "helper",
        text: "On it.",
        interrupted: false,
        playedChars: 6,
      });
    }
    expect(appFast.memory("garden")?.recent).toHaveLength(1);
    expect(appFast.memory("garden")?.recent[0]).toMatchObject({
      role: "thread",
      threadTitle: "Garden plan",
      text: "Porch lamp check finished.",
    });

    appFast.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });
});

describe("createTagPrefixStreamParser", () => {
  it("buffers split leading tags, emits parsed tags on the first spoken char, and streams spoken deltas", () => {
    const events: string[] = [];
    const receivedTags: Array<ReadonlyArray<HelperTag>> = [];
    const deltas: string[] = [];
    const parser = createTagPrefixStreamParser({
      onTagsReady: (tags) => {
        receivedTags.push(tags);
        events.push(`tags:${tags.length}`);
      },
      onSpokenDelta: (delta) => {
        deltas.push(delta);
        events.push(`delta:${delta}`);
      },
    });

    parser.push('{open "Gar');
    parser.push('den Fence"}\n  {work in "Garden Fence" "Check hinges"} ');
    expect(events).toEqual([]);

    parser.push("Opening ");
    expect(events).toEqual(["tags:2", "delta:Opening "]);

    parser.push("Garden Fence now.");
    const result = parser.finish();
    // Idempotent finish does not double-fire onTagsReady.
    expect(parser.finish()).toEqual(result);

    expect(receivedTags).toEqual([
      [
        { kind: "open", ref: "Garden Fence" },
        { kind: "work-in", thread: "Garden Fence", ref: "Check hinges" },
      ],
    ]);
    expect(deltas).toEqual(["Opening ", "Garden Fence now."]);
    expect(result.spoken).toBe("Opening Garden Fence now.");
    expect(result.raw).toBe(
      '{open "Garden Fence"}\n  {work in "Garden Fence" "Check hinges"} Opening Garden Fence now.',
    );
  });

  it("streams plain replies with no tags immediately and handles tag-only / unclosed / trailing-tag replies", () => {
    const plainDeltas: string[] = [];
    let plainTagCount = -1;
    const plain = createTagPrefixStreamParser({
      onTagsReady: (tags) => {
        plainTagCount = tags.length;
      },
      onSpokenDelta: (delta) => plainDeltas.push(delta),
    });
    plain.push("  Rain Chart ");
    expect(plainTagCount).toBe(0);
    expect(plainDeltas).toEqual(["Rain Chart "]);
    plain.push("looks dry.");
    expect(plain.finish()).toMatchObject({
      tags: [],
      spoken: "Rain Chart looks dry.",
      raw: "  Rain Chart looks dry.",
    });

    // Tag-only reply ({hold}) emits tags on finish() and never emits spoken deltas.
    const holdDeltas: string[] = [];
    const holdTags: Array<ReadonlyArray<HelperTag>> = [];
    const hold = createTagPrefixStreamParser({
      onTagsReady: (tags) => holdTags.push(tags),
      onSpokenDelta: (delta) => holdDeltas.push(delta),
    });
    hold.push("{hold}");
    expect(holdTags).toEqual([]);
    const holdResult = hold.finish();
    expect(holdTags).toEqual([[{ kind: "hold" }]]);
    expect(holdDeltas).toEqual([]);
    expect(holdResult).toEqual({ raw: "{hold}", tags: [{ kind: "hold" }], spoken: "" });

    // Truncated unclosed tag never leaks into spoken deltas, while raw is kept for post-turn guards.
    const cutDeltas: string[] = [];
    const cut = createTagPrefixStreamParser({
      onSpokenDelta: (delta) => cutDeltas.push(delta),
    });
    cut.push('{work new "Porch');
    expect(cutDeltas).toEqual([]);
    expect(cut.finish()).toEqual({ raw: '{work new "Porch', tags: [], spoken: "" });

    // Trailing or mid-speech tags are suppressed from spoken deltas without losing full raw text.
    const midDeltas: string[] = [];
    const mid = createTagPrefixStreamParser({
      onSpokenDelta: (delta) => midDeltas.push(delta),
    });
    mid.push("Porch Lamp");
    mid.push("{told R1}");
    mid.push("is ready.");
    mid.push(" {ask R2}");
    expect(mid.finish()).toEqual({
      raw: "Porch Lamp{told R1}is ready. {ask R2}",
      tags: [],
      spoken: "Porch Lamp is ready.",
    });
    expect(midDeltas.join("")).toBe("Porch Lamp is ready.");
  });
});

describe("readVoiceConverseEventStream & capability-gated streaming", () => {
  const streamFromChunks = (chunks: ReadonlyArray<string>, status = 200) => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      }),
      { status, headers: { "content-type": "text/event-stream" } },
    );
  };

  it("parses chunked SSE frames with heartbeats and raw NDJSON frames", async () => {
    const doneResult = { ...answer(""), text: "Porch Lamp is bright." };
    const deltas: string[] = [];
    const sse = streamFromChunks([
      ": ping\n\n",
      `data: {"type":"delta","text":"Porch "}\n\n`,
      `data: {"type":"del`,
      `ta","text":"Lamp is bright."}\n\n`,
      `data: ${JSON.stringify({ type: "done", result: doneResult })}\n\n`,
    ]);
    expect(await readVoiceConverseEventStream(sse, { onDelta: (d) => deltas.push(d) })).toEqual(
      doneResult,
    );
    expect(deltas).toEqual(["Porch ", "Lamp is bright."]);

    const ndjsonDeltas: string[] = [];
    const ndjson = streamFromChunks([
      `{"type":"delta","text":"Rain Chart."}\n`,
      `${JSON.stringify({ type: "done", result: doneResult })}\n`,
    ]);
    expect(
      await readVoiceConverseEventStream(ndjson, { onDelta: (d) => ndjsonDeltas.push(d) }),
    ).toEqual(doneResult);
    expect(ndjsonDeltas).toEqual(["Rain Chart."]);

    await expect(readVoiceConverseEventStream(streamFromChunks([], 404))).rejects.toMatchObject({
      _tag: "VoiceConverseStreamUnsupportedError",
      status: 404,
    });
    await expect(
      readVoiceConverseEventStream(
        streamFromChunks([`data: {"type":"error","detail":"session closed"}\n\n`]),
      ),
    ).rejects.toThrow("session closed");
  });

  it("uses converseStream only when voiceConverseStream === 1 and falls back transparently otherwise", async () => {
    const streamed: string[] = [];
    const buffered: string[] = [];
    const tagsReady: Array<readonly [string, ReadonlyArray<HelperTag>]> = [];
    const spokenDeltas: Array<readonly [string, string]> = [];
    const perTurnDeltas: string[] = [];
    const started: string[] = [];
    let clock = 0;

    const capabilitiesByEnv: Record<string, { readonly voiceConverseStream?: number }> = {
      "env-stream": { voiceConverseStream: 2 },
      "env-legacy": {},
      "env-404": { voiceConverseStream: 1 },
    };

    const fast = createFastConversation({
      capabilities: (envId) => capabilitiesByEnv[envId],
      converse: (envId, payload) => {
        buffered.push(`${envId}:${payload.utterance}`);
        return Promise.resolve({ ...answer(""), text: "Buffered rain chart reply." });
      },
      converseStream: async (envId, payload, _signal, { onDelta }) => {
        streamed.push(`${envId}:${payload.utterance}`);
        if (envId === "env-404") {
          throw new VoiceConverseStreamUnsupportedError({ status: 404 });
        }
        onDelta('{work new "Porch');
        onDelta(' Lamp"} Starting ');
        onDelta("Porch Lamp.");
        return {
          ...answer(""),
          text: '{work new "Porch Lamp"} Starting Porch Lamp.',
        };
      },
      setSession: () => Promise.resolve(),
      bindStatus: () => async () => null,
      speaker: { speak: () => Promise.resolve(), stop: () => {} },
      newId: () => `id-${++clock}`,
      now: () => ++clock,
      wallClock: () => Date.parse("2026-12-15T21:14:00.000Z"),
      timeZone: "America/New_York",
      onTagsReady: (callId, tags) => tagsReady.push([callId, tags]),
      onSpokenDelta: (callId, delta) => spokenDeltas.push([callId, delta]),
      callHelper: () => ({
        start: (input) => {
          started.push(input.text);
          return Promise.resolve("thread-porch");
        },
        send: () => Promise.resolve(),
        open: () => {},
        threads: () => [],
        latestReply: () => null,
        close: () => {},
      }),
    });

    fast.sync({
      calls: [
        {
          callId: "c-stream",
          environmentId: "env-stream",
          threadId: "thread-1",
          title: "Garden plan",
          muted: false,
          helper: true,
        },
        {
          callId: "c-legacy",
          environmentId: "env-legacy",
          threadId: "thread-2",
          title: "Rain Chart",
          muted: false,
          helper: true,
        },
        {
          callId: "c-404",
          environmentId: "env-404",
          threadId: "thread-3",
          title: "Porch Lamp",
          muted: false,
          helper: true,
        },
      ],
      micCallId: "c-stream",
    });

    expect(
      await fast.converse("c-stream", "Start a Porch Lamp check", {
        onSpokenDelta: (delta) => perTurnDeltas.push(delta),
      }),
    ).toBe("answered");
    expect(streamed).toEqual(["env-stream:Start a Porch Lamp check"]);
    expect(buffered).toEqual([]);
    expect(tagsReady).toEqual([["c-stream", [{ kind: "work-new", ref: "Porch Lamp" }]]]);
    expect(spokenDeltas).toEqual([
      ["c-stream", "Starting "],
      ["c-stream", "Porch Lamp."],
    ]);
    expect(perTurnDeltas).toEqual(["Starting ", "Porch Lamp."]);
    expect(started).toHaveLength(1);

    // Older server without voiceConverseStream === 1 skips stream endpoint entirely.
    expect(await fast.converse("c-legacy", "Will it rain")).toBe("answered");
    expect(streamed).toEqual(["env-stream:Start a Porch Lamp check"]);
    expect(buffered).toEqual(["env-legacy:Will it rain"]);

    // Server returning 404 before any delta falls back transparently to buffered converse.
    expect(await fast.converse("c-404", "Check the bulb")).toBe("answered");
    expect(streamed).toEqual(["env-stream:Start a Porch Lamp check", "env-404:Check the bulb"]);
    expect(buffered).toEqual(["env-legacy:Will it rain", "env-404:Check the bulb"]);
  });
});
