import { describe, expect, it, vi } from "vite-plus/test";

import type { CallOrigin, VoiceActionReceipt, VoiceActionRequest } from "./actionContract";
import {
  createVoiceCallRuntime,
  type VoiceConversationModel,
  type VoiceModelReply,
  type VoiceSpeakerPort,
  type VoiceTimingEvent,
} from "./voiceCallRuntime";

const origin = (callId: string): CallOrigin => ({
  callId,
  environmentId: "env-1",
  anchorThreadId: `anchor-${callId}`,
  groupId: null,
  scope: "local",
});

const status = (threadId: string, reference: "named" | "deictic"): VoiceModelReply => ({
  speech: `Checking ${threadId}.`,
  intent: { action: { kind: "status", threadId }, reference },
});

/** Rule-based stand-in for the model: "status of X" names a target, "that" points back to one. */
const syntheticModel: VoiceConversationModel = {
  respond: ({ utterance }) => {
    const named = /status of ([\w-]+)/i.exec(utterance)?.[1];
    if (named) return Promise.resolve(status(named, "named"));
    // A model may wrongly guess the latest event's subject; the runtime must not trust it.
    if (/\bkeep an eye on that\b/i.test(utterance)) {
      return Promise.resolve(status("backup", "deictic"));
    }
    if (/\bread through\b/i.test(utterance)) {
      return Promise.resolve({ speech: "", intent: null, hold: true });
    }
    return Promise.resolve({ speech: `Noted: ${utterance}`, intent: null });
  },
};

/** One fake port per call, like the real call-bound status port. Submits stay `accepted` until told. */
function fakePorts() {
  const listeners = new Map<string, Set<(receipt: VoiceActionReceipt) => void>>();
  const closed: string[] = [];
  const submitted: Array<{
    readonly request: VoiceActionRequest;
    readonly signal: AbortSignal;
    readonly accept: () => void;
  }> = [];
  const createPort = (origin: CallOrigin) => {
    const own = new Set<(receipt: VoiceActionReceipt) => void>();
    listeners.set(origin.callId, own);
    return {
      submit: (request: VoiceActionRequest, signal: AbortSignal) =>
        new Promise<VoiceActionReceipt>((resolve) => {
          const { requestId } = request;
          const accept = () => resolve({ requestId, callId: origin.callId, state: "accepted" });
          submitted.push({ request, signal, accept });
        }),
      subscribe: (listener: (receipt: VoiceActionReceipt) => void) => {
        own.add(listener);
        return () => {
          own.delete(listener);
        };
      },
      close: () => {
        closed.push(origin.callId);
      },
    };
  };
  const at = (index: number) => {
    const entry = submitted[index];
    if (!entry) throw new Error(`no request #${index}`);
    return entry;
  };
  const emit = (portCallId: string, receipt: VoiceActionReceipt) => {
    for (const listener of listeners.get(portCallId) ?? []) listener(receipt);
  };
  const terminal = (index: number) => {
    const { requestId, origin } = at(index).request;
    emit(origin.callId, { requestId, callId: origin.callId, state: "complete" });
  };
  return { createPort, submitted, closed, at, emit, terminal };
}

/** Each line "plays" until the runtime aborts it or the test calls `finish`. */
function fakeSpeaker() {
  const spoken: Array<readonly [string, string]> = [];
  const lanes: Array<readonly [string, string, string | undefined]> = [];
  const playing: Array<{ readonly resolve: () => void; readonly progress?: (n: number) => void }> =
    [];
  const failures = { next: false };
  const speaker: VoiceSpeakerPort = {
    speak: (callId, text, signal, progress, priority) => {
      if (failures.next) {
        failures.next = false;
        return Promise.reject(new Error("tts down"));
      }
      spoken.push([callId, text]);
      lanes.push([callId, text, priority]);
      return new Promise((resolve) => {
        playing.push({ resolve, ...(progress ? { progress } : {}) });
        signal.addEventListener("abort", () => resolve());
      });
    },
    stop: () => {},
  };
  const said = (callId: string) =>
    spoken.filter(([owner]) => owner === callId).map(([, text]) => text);
  /** Ends every playing line and lets the runtime's settle handlers run. */
  const finish = () => {
    for (const { resolve } of playing.splice(0)) resolve();
    return Promise.resolve()
      .then(() => undefined)
      .then(() => undefined);
  };
  const progress = (chars: number) => playing.at(-1)?.progress?.(chars);
  return { speaker, spoken, lanes, said, failures, finish, progress };
}

function setup(model: VoiceConversationModel = syntheticModel) {
  const port = fakePorts();
  const speech = fakeSpeaker();
  const timing: VoiceTimingEvent[] = [];
  const errors: Array<readonly [string, string]> = [];
  const badges: Array<readonly [string, number]> = [];
  let ids = 0;
  let clock = 0;
  const runtime = createVoiceCallRuntime({
    createPort: port.createPort,
    model,
    speaker: speech.speaker,
    newId: () => `id-${++ids}`,
    now: () => ++clock,
    describeReceipt: (receipt, topic) => `${topic}: ${receipt.state}`,
    hooks: {
      onTiming: (event) => timing.push(event),
      onError: (callId, message) => errors.push([callId, message]),
      onBadge: (callId, count) => badges.push([callId, count]),
    },
  });
  const say = async (text: string) => {
    const token = runtime.beginCapture();
    if (!token) throw new Error("mic refused");
    await runtime.finalizeCapture(token, text);
    return token;
  };
  const lines = (callId: string) =>
    runtime
      .memory(callId)
      ?.transcript.map(({ role, text, spokenChars }) =>
        spokenChars === undefined ? `${role}: ${text}` : `${role} (${spokenChars}): ${text}`,
      );
  return { runtime, port, speech, timing, errors, badges, say, lines };
}

/** A model whose replies wait until the test opens each gate, in call order. */
function gatedModel(inner: VoiceConversationModel = syntheticModel) {
  const gates: Array<{ readonly signal: AbortSignal; readonly open: () => void }> = [];
  const model: VoiceConversationModel = {
    respond: (input) =>
      new Promise((resolve) => {
        gates.push({ signal: input.signal, open: () => resolve(inner.respond(input)) });
      }),
  };
  return { model, gates };
}

describe("createVoiceCallRuntime", () => {
  it("answers a second topic while a slow lookup is still pending", async () => {
    const t = setup();
    t.runtime.openCall(origin("a"));

    await t.say("status of build-7");
    expect(t.port.at(0).request).toEqual({
      requestId: "id-2",
      origin: origin("a"),
      action: { kind: "status", threadId: "build-7" },
    });
    await t.say("what is for lunch");
    expect(t.speech.said("a")).toEqual(["Checking build-7.", "Noted: what is for lunch"]);

    t.port.terminal(0);
    expect(t.speech.said("a").at(-1)).toBe("status of build-7: complete");
    expect(t.timing.map(({ kind }) => kind)).toEqual([
      "capture-start",
      "utterance-final",
      "action-submitted",
      "speech-start",
      "first-phrase",
      "call-free",
      "speech-end",
      "interrupted",
      "capture-start",
      "utterance-final",
      "speech-start",
      "first-phrase",
      "call-free",
      "receipt",
      "result-spoken",
      "first-phrase",
    ]);
    expect(t.timing.filter(({ requestId }) => requestId === "id-2")).toHaveLength(3);
  });

  it("holds a result for its own call only and speaks it once when focus returns", async () => {
    const t = setup();
    t.runtime.openCall(origin("a"));
    t.runtime.openCall(origin("b"));
    t.runtime.rebindMic("b");

    await t.say("status of deploy");
    const { requestId } = t.port.at(0).request;
    t.port.emit("a", { requestId, callId: "a", state: "complete" });
    t.port.emit("b", { requestId, callId: "a", state: "complete" });
    t.port.emit("b", { requestId: "unknown", callId: "b", state: "complete" });
    // The terminal receipt may beat the submit promise's own `accepted`.
    t.port.terminal(0);
    t.port.at(0).accept();
    await Promise.resolve();
    expect(t.speech.spoken).toEqual([]);
    expect(t.badges).toEqual([["b", 1]]);

    t.runtime.setFocusedCall("b");
    t.port.terminal(0);
    await t.speech.finish();
    t.runtime.setFocusedCall("a");
    t.runtime.setFocusedCall("b");
    expect(t.speech.spoken).toEqual([["b", "status of deploy: complete"]]);
    expect(t.badges).toEqual([
      ["b", 1],
      ["b", 0],
    ]);
    expect(t.runtime.memory("a")?.transcript).toEqual([]);

    // Losing focus mid-result stops it at once and holds it for its own call, never another.
    await t.say("status of cache");
    await t.speech.finish();
    t.port.terminal(1);
    t.runtime.setFocusedCall("a");
    expect(t.badges.at(-1)).toEqual(["b", 1]);
    t.runtime.setFocusedCall("b");
    await t.speech.finish();
    expect(t.speech.said("a")).toEqual([]);
    expect(t.speech.said("b").filter((text) => text.startsWith("status of cache"))).toEqual([
      "status of cache: complete",
      "status of cache: complete",
    ]);

    t.runtime.setCallMuted("b", true);
    await t.say("status of db");
    t.port.terminal(2);
    expect(t.badges.at(-1)).toEqual(["b", 1]);
    t.runtime.setCallMuted("b", false);
    t.port.terminal(2);
    expect(t.speech.said("b").at(-1)).toBe("status of db: complete");
    expect(t.speech.said("b").filter((text) => text === "status of db: complete")).toHaveLength(1);
  });

  it("keeps each call's history separate, through an interruption, and starts new calls empty", async () => {
    const respond = vi.fn<VoiceConversationModel["respond"]>((input) =>
      syntheticModel.respond(input),
    );
    const t = setup({ respond });
    t.runtime.openCall(origin("a"));
    t.runtime.openCall(origin("b"));

    await t.say("hello from a");
    t.runtime.rebindMic("b");
    t.runtime.setFocusedCall("b");
    await t.say("first words then the rest");

    expect(t.lines("a")).toEqual(["user: hello from a", "assistant (0): Noted: hello from a"]);
    expect(t.lines("b")).toEqual([
      "user: first words then the rest",
      "assistant: Noted: first words then the rest",
    ]);
    expect(respond.mock.calls[1]?.[0].memory).toMatchObject({ recap: "", jobs: [] });
    expect(respond.mock.calls[1]?.[0].memory.transcript).toHaveLength(1);

    t.runtime.openCall(origin("c"));
    expect(t.runtime.memory("c")).toMatchObject({
      transcript: [],
      recap: "",
      jobs: [],
      subject: null,
      unresolvedReferences: [],
    });
    t.runtime.rebindMic("c");
    t.runtime.setFocusedCall("c");
    for (const word of ["one", "two", "three", "four"]) {
      await t.say(word);
      await t.speech.finish();
    }
    expect(t.runtime.memory("c")?.recap).toBe("user: one | assistant: Noted: one");
    expect(t.runtime.memory("c")?.recent).toHaveLength(6);
  });

  it("routes a capture to the call that had the mic when it began", async () => {
    const t = setup();
    t.runtime.openCall(origin("a"));
    t.runtime.openCall(origin("b"));

    const token = t.runtime.beginCapture();
    if (!token) throw new Error("mic refused");
    t.runtime.setFocusedCall("b");
    t.runtime.rebindMic("b");
    await t.runtime.finalizeCapture({ ...token, callId: "b" }, "status of api");
    await t.runtime.finalizeCapture(token, "status of api");

    expect(t.port.submitted.map(({ request }) => request.origin.callId)).toEqual(["a"]);
    expect(t.runtime.memory("a")?.subject).toEqual({
      kind: "job",
      requestId: t.port.at(0).request.requestId,
    });
    expect(t.runtime.memory("b")?.transcript).toEqual([]);
    expect(t.speech.spoken).toEqual([]);
    expect(t.port.closed).toEqual([]);
  });

  it("stays silent after cancel or close and keeps abandoned lookups for review", async () => {
    const { model, gates } = gatedModel();
    const t = setup(model);
    t.runtime.openCall(origin("a"));

    const cancelled = t.runtime.beginCapture();
    if (!cancelled) throw new Error("mic refused");
    const turn = t.runtime.finalizeCapture(cancelled, "status of old");
    await t.runtime.finalizeCapture(cancelled, "status of old");
    t.runtime.cancelCapture(cancelled);
    expect(gates[0]?.signal.aborted).toBe(true);
    gates[0]?.open();
    await turn;
    expect(t.port.submitted).toEqual([]);

    const dropped = t.say("status of gone");
    gates[1]?.open();
    await dropped;
    const { requestId: goneId } = t.port.at(0).request;
    t.port.emit("a", { requestId: goneId, callId: "a", state: "cancelled" });

    const pending = t.say("status of new");
    gates[2]?.open();
    await pending;
    t.runtime.closeCall("a");
    expect(t.port.at(1).signal.aborted).toBe(true);
    expect(t.port.closed).toEqual(["a"]);
    t.port.terminal(1);

    expect(t.speech.said("a")).toEqual(["Checking gone.", "Checking new."]);
    expect(t.runtime.abandonedRequests()).toEqual([
      { callId: "a", requestId: t.port.at(1).request.requestId, topic: "status of new" },
    ]);
    expect(t.errors).toEqual([]);
  });

  it("refuses capture while muted, never replays a dropped clip, and survives adapter failures", async () => {
    const failures = { model: true };
    const t = setup({
      respond: (input) =>
        failures.model ? Promise.reject(new Error("model down")) : syntheticModel.respond(input),
    });
    t.runtime.openCall(origin("a"));

    t.runtime.setMicMuted(true);
    expect(t.runtime.beginCapture()).toBeNull();
    t.runtime.setMicMuted(false);
    const stale = t.runtime.beginCapture();
    if (!stale) throw new Error("mic refused");
    t.runtime.setMicMuted(true);
    await t.runtime.finalizeCapture(stale, "stale words");
    t.runtime.setMicMuted(false);
    expect(t.runtime.memory("a")?.transcript).toEqual([]);

    await t.say("first try");
    failures.model = false;
    t.speech.failures.next = true;
    await t.say("second try");
    await Promise.resolve();
    await t.say("third try");

    expect(t.errors).toEqual([
      ["a", "model down"],
      ["a", "tts down"],
    ]);
    expect(t.speech.said("a")).toEqual(["Noted: third try"]);
  });
});

/** voice-reference/1 cases owned by call memory and runtime transitions. */
describe("createVoiceCallRuntime reference cases", () => {
  const twoJobs = async (t: ReturnType<typeof setup>) => {
    t.runtime.openCall(origin("a"));
    await t.say("status of backup");
    await t.say("status of export");
    await t.speech.finish();
  };

  it("silent-result: a held update never becomes what 'that' means", async () => {
    const t = setup();
    await twoJobs(t);
    t.runtime.setCallMuted("a", true);
    t.port.terminal(0);

    await t.say("Keep an eye on that and let me know when it is ready.");
    expect(t.port.at(2).request.action).toEqual({ kind: "status", threadId: "export" });
    expect(t.lines("a")?.at(-1)).toBe("assistant (0): Checking status of export.");
    expect(t.runtime.memory("a")?.jobs[0]).toMatchObject({
      label: "status of backup",
      delivery: "held",
    });
  });

  it("heard-result: a played update is only a candidate until the user names it", async () => {
    const t = setup();
    await twoJobs(t);
    t.port.terminal(0);
    await t.speech.finish();

    await t.say("Keep an eye on that and let me know when it is ready.");
    expect(t.port.submitted).toHaveLength(2);
    expect(t.speech.said("a").at(-1)).toBe(
      "Which one do you mean: status of export or status of backup?",
    );
    expect(t.runtime.memory("a")?.unresolvedReferences).toEqual([
      {
        phrase: "Keep an eye on that and let me know when",
        candidates: ["status of export", "status of backup"],
      },
    ]);

    await t.say("What is the status of backup timing?");
    await t.say("Keep an eye on that and let me know when it is ready.");
    expect(t.port.submitted.slice(2).map(({ request }) => request.action.threadId)).toEqual([
      "backup",
      "backup",
    ]);
    expect(t.runtime.memory("a")?.unresolvedReferences).toEqual([]);
  });

  it("interrupted-result: a cut-off announcement does not redirect 'that'", async () => {
    const t = setup();
    await twoJobs(t);
    t.port.terminal(0);
    t.speech.progress(4);

    await t.say("Keep an eye on that and let me know when it is ready.");
    expect(t.port.at(2).request.action).toEqual({ kind: "status", threadId: "export" });
    const memory = t.runtime.memory("a");
    expect(memory?.jobs[0]).toMatchObject({ label: "status of backup", delivery: "cut-off" });
    expect(
      memory?.transcript.find(({ text }) => text.startsWith("status of backup:")),
    ).toMatchObject({
      spokenChars: 4,
    });
  });

  it("reading: holds results as badges until the next request, then speaks them at the pause", async () => {
    const t = setup();
    t.runtime.openCall(origin("a"));
    await t.say("status of export");
    await t.say("Uh, let me read through this a second.");
    t.port.terminal(0);
    expect(t.speech.said("a")).toEqual(["Checking export."]);
    expect(t.badges).toEqual([["a", 1]]);

    await t.say("Okay, what else?");
    expect(t.speech.said("a").slice(1)).toEqual([
      "Noted: Okay, what else?",
      "status of export: complete",
    ]);
  });

  it("fragment: clauses that land before the reply join one turn and act once", async () => {
    const { model, gates } = gatedModel();
    const t = setup(model);
    t.runtime.openCall(origin("a"));
    const turns = ["It should be easy to mute a call.", "Just that one.", "With one click."].map(
      (fragment) => {
        const token = t.runtime.beginCapture();
        if (!token) throw new Error("mic refused");
        return t.runtime.finalizeCapture(token, fragment);
      },
    );
    for (const gate of gates) gate.open();
    await Promise.all(turns);

    const joined = "It should be easy to mute a call. Just that one. With one click.";
    expect(gates.map(({ signal }) => signal.aborted)).toEqual([true, true, false]);
    expect(t.lines("a")).toEqual([`user: ${joined}`, `assistant: Noted: ${joined}`]);
    expect(t.port.submitted).toEqual([]);
    expect(t.timing.filter(({ kind }) => kind === "utterance-merged")).toHaveLength(2);
  });

  it("brief-reaction and interruption-report: short turns count and link to what was cut off", async () => {
    const respond = vi.fn<VoiceConversationModel["respond"]>((input) =>
      syntheticModel.respond(input),
    );
    const { model, gates } = gatedModel({ respond });
    const t = setup(model);
    t.runtime.openCall(origin("a"));

    const why = t.say("Why?");
    gates[0]?.open();
    await why;
    expect(respond.mock.calls[0]?.[0].utterance).toBe("Why?");
    t.speech.progress(3);

    const cut = t.say("Wait, you just cut me off.");
    const log = t.say("Log that as a regression.");
    for (const gate of gates.slice(1)) gate.open();
    await Promise.all([cut, log]);
    const transcript = t.runtime.memory("a")?.transcript ?? [];
    expect(transcript.map(({ role, spokenChars }) => [role, spokenChars])).toEqual([
      ["user", undefined],
      ["assistant", 3],
      ["user", undefined],
      ["assistant", undefined],
    ]);
    expect(transcript[2]?.text).toBe("Wait, you just cut me off. Log that as a regression.");
    expect(transcript[2]?.interruptionId).toBe(transcript[1]?.interruptionId);
    expect(transcript[1]?.interruptionId).toBeDefined();
  });

  it("clarify-capability: a status question starts no work and stays in its call", async () => {
    const t = setup();
    t.runtime.openCall(origin("a"));
    t.runtime.openCall(origin("b"));
    await t.say("Can we move a call to this thread yet? Is anyone working on that one?");
    expect(t.port.submitted).toHaveLength(0);
    expect(t.runtime.memory("b")?.transcript).toEqual([]);
    expect(t.speech.said("a")).toHaveLength(1);
  });

  it("passes explicit TTS priority lanes for direct replies, requested readouts, and unprompted announcements", async () => {
    const model: VoiceConversationModel = {
      respond: async ({ utterance }) => {
        if (utterance.includes("readout")) {
          return {
            speech: "Porch Lamp checklist is clear.",
            intent: null,
            priority: "requested_readout",
          };
        }
        return {
          speech: "Checking Garden Fence now.",
          intent: { action: { kind: "status", threadId: "garden-fence" }, reference: "named" },
        };
      },
    };
    const t = setup(model);
    t.runtime.openCall(origin("a"));
    t.runtime.openCall(origin("b"));

    // 1. Direct reply -> helper_reply; receipt of requested lookup -> requested_readout.
    await t.say("Check Garden Fence");
    t.port.emit("a", {
      requestId: t.port.at(0).request.requestId,
      callId: "a",
      state: "complete",
      summary: "Posts set",
    });

    // 2. Model-tagged {read R#} readout -> requested_readout.
    await t.say("Give me the readout");

    // 3. Unprompted <news> announce -> worker_summary (preserved even when held & flushed).
    t.runtime.setFocusedCall("b");
    t.runtime.announce("a", "Rain Chart finished updating.");
    t.runtime.setFocusedCall("a");
    t.runtime.announce("a", "Urgent alert on Porch Lamp.", "urgent_question");

    expect(t.speech.lanes).toEqual([
      ["a", "Checking Garden Fence now.", "helper_reply"],
      ["a", "status of garden-fence: complete", "requested_readout"],
      ["a", "Porch Lamp checklist is clear.", "requested_readout"],
      ["a", "Rain Chart finished updating.", "worker_summary"],
      ["a", "Urgent alert on Porch Lamp.", "urgent_question"],
    ]);
  });
});
