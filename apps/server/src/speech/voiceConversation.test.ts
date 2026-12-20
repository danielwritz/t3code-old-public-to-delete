import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeVoiceSession } from "../textGeneration/ClaudeVoiceSession.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  layer as voiceConversationLayer,
  parseVoiceReply,
  VOICE_CALL_HELPER_MODEL,
  VOICE_SESSION_MAX_TURNS,
  VoiceConversation,
  voiceConversationModelSelection,
} from "./voiceConversation.ts";

const claude = (availability: "available" | "unavailable"): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: availability === "available" ? "ready" : "error",
  auth: { status: "authenticated" },
  checkedAt: "2026-07-27T00:00:00.000Z",
  availability,
  models: [],
  slashCommands: [],
  skills: [],
});

describe("voiceConversationModelSelection", () => {
  it("answers on Claude Haiku whenever Claude can answer, whatever cleanup is set to", () => {
    const haiku = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };
    // The default text model is Codex; a call still answers on Claude when it is signed in.
    expect(voiceConversationModelSelection(DEFAULT_SERVER_SETTINGS, [claude("available")])).toEqual(
      haiku,
    );
    // Cleanup pinned to a slower Claude model: the call still uses Haiku on that instance.
    const pinned = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5-5",
    };
    expect(
      voiceConversationModelSelection(
        { ...DEFAULT_SERVER_SETTINGS, speechPostProcessingModelSelection: pinned },
        [claude("available")],
      ),
    ).toEqual(haiku);
    // Without Claude, the call uses cleanup's model as before.
    expect(voiceConversationModelSelection(DEFAULT_SERVER_SETTINGS, [claude("unavailable")])).toBe(
      DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
    );
  });

  it("answers the call helper on Sonnet, on the same Claude instance", () => {
    expect(
      voiceConversationModelSelection(DEFAULT_SERVER_SETTINGS, [claude("available")], "call"),
    ).toEqual({ instanceId: "claudeAgent", model: VOICE_CALL_HELPER_MODEL });
    expect(
      voiceConversationModelSelection(DEFAULT_SERVER_SETTINGS, [claude("unavailable")], "call"),
    ).toBe(DEFAULT_SERVER_SETTINGS.textGenerationModelSelection);
  });
});

describe("parseVoiceReply", () => {
  const handoff = { speech: "", action: "handoff", hold: false };

  it("speaks plain answers and never speaks a tag", () => {
    expect(parseVoiceReply("The lamps switch on at dusk.")).toEqual({
      speech: "The lamps switch on at dusk.",
      action: "none",
      hold: false,
    });
    expect(parseVoiceReply(" [STATUS] Checking the lamp job.")).toEqual({
      speech: "Checking the lamp job.",
      action: "status",
      hold: false,
    });
    expect(parseVoiceReply("It rained. [status] Then it cleared.")).toEqual({
      speech: "It rained. Then it cleared.",
      action: "status",
      hold: false,
    });
    expect(parseVoiceReply("[hold]")).toEqual({ speech: "", action: "none", hold: true });
    expect(parseVoiceReply("[silent]")).toEqual({ speech: "", action: "none", hold: false });
    // An unknown word in brackets is dropped from speech and acts on nothing.
    expect(parseVoiceReply("[aside] The porch lamp is on.")).toEqual({
      speech: "The porch lamp is on.",
      action: "none",
      hold: false,
    });
  });

  it("hands the words off for a handoff tag anywhere, in any case or spacing", () => {
    for (const reply of [
      "[handoff]",
      "[handoff] I'll look into the lamps.",
      "Sure. [handoff]",
      "Sure.[handoff]",
      "Sure. [handoff] I'll pass that on.",
      "Okay. [ HandOff ]",
      "Okay. [hand-off]",
      "Okay. [hand off]",
      "Okay. [HAND_OFF]",
      "[status] [handoff]",
      "[handoff] [hold]",
      "Sure.\n[handoff]",
    ]) {
      expect(parseVoiceReply(reply), reply).toEqual(handoff);
    }
  });

  it("hands the words off when the reply is cut off inside a tag or says nothing", () => {
    for (const reply of [
      "Sure. [handoff",
      "Sure. [hand",
      "Sure. [",
      "[handoff The lamps need new bulbs.",
      "",
      "   ",
      "[aside]",
    ]) {
      expect(parseVoiceReply(reply), JSON.stringify(reply)).toEqual(handoff);
    }
  });
});

interface FakeSessions {
  readonly events: Array<string>;
  failNext: boolean;
  failAfterFirstDelta?: boolean;
  hangNext?: boolean;
  readonly streamChunks?: ReadonlyArray<string>;
  readonly models?: Array<string>;
  readonly frames?: Array<number>;
}

/** Each opened session answers with its own number, so a crossed reply would show. */
function fakeTextGeneration(fake: FakeSessions) {
  let opened = 0;
  return TextGeneration.TextGeneration.of({
    ...TextGenerationOperations.fromRunner("Test", (request) =>
      Effect.fail(new TextGenerationError({ operation: request.operation, detail: "unused" })),
    ),
    openVoiceSession: ({ instructions, modelSelection, scope }) =>
      Effect.gen(function* () {
        const id = ++opened;
        let alive = true;
        fake.events.push(`open ${id} ${instructions}`);
        fake.models?.push(modelSelection.model);
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            alive = false;
            fake.events.push(`close ${id}`);
          }),
        );
        const reply = (message: string) =>
          Effect.suspend(() => {
            if (fake.hangNext) {
              fake.hangNext = false;
              return Effect.never.pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    alive = false;
                    fake.events.push(`interrupt ${id}`);
                  }),
                ),
              );
            }
            if (fake.failNext) {
              fake.failNext = false;
              return Effect.fail(
                new TextGenerationError({ operation: "openVoiceSession", detail: "died" }),
              );
            }
            const words = /<utterance>\n(.*)\n<\/utterance>/.exec(message)?.[1] ?? "";
            return Effect.succeed({ text: `session ${id}: ${words}`, usage: undefined });
          });
        const replyStream: ClaudeVoiceSession["replyStream"] = (message, onDelta) =>
          Effect.gen(function* () {
            if (fake.hangNext) {
              fake.hangNext = false;
              yield* onDelta("partial ");
              return yield* Effect.never.pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    alive = false;
                    fake.events.push(`interrupt ${id}`);
                  }),
                ),
              );
            }
            if (fake.failNext) {
              fake.failNext = false;
              return yield* new TextGenerationError({
                operation: "openVoiceSession",
                detail: "died",
              });
            }
            if (fake.failAfterFirstDelta) {
              fake.failAfterFirstDelta = false;
              yield* onDelta("Porch ");
              return yield* new TextGenerationError({
                operation: "openVoiceSession",
                detail: "mid-stream-cut",
              });
            }
            const chunks = fake.streamChunks ?? ["session ", `${id}: `, "streamed"];
            for (const chunk of chunks) {
              yield* onDelta(chunk);
            }
            const words = /<utterance>\n(.*)\n<\/utterance>/.exec(message)?.[1] ?? "";
            return { text: `session ${id}: ${words}`, usage: undefined };
          });
        if (!fake.frames && !fake.streamChunks && !fake.failAfterFirstDelta && !fake.hangNext) {
          return { reply };
        }
        return new ClaudeVoiceSession(
          reply,
          (message, images) => {
            fake.frames?.push(images.length);
            return reply(message);
          },
          {
            replyStream,
            replyStreamWithImages: (message, images, onDelta) => {
              fake.frames?.push(images.length);
              return replyStream(message, onDelta);
            },
            isAlive: () => alive,
          },
        );
      }),
  });
}

const registryWith = (providers: ReadonlyArray<ServerProvider>) =>
  Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.gen(function* () {
      const empty = yield* ProviderRegistry.ProviderRegistry;
      return { ...empty, getProviders: Effect.succeed(providers) };
    }),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));

function withVoiceConversation<A, E>(
  fake: FakeSessions,
  body: (service: VoiceConversation["Service"]) => Effect.Effect<A, E>,
  providers?: ReadonlyArray<ServerProvider>,
) {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(
      voiceConversationLayer.pipe(
        Layer.provide(Layer.succeed(TextGeneration.TextGeneration, fakeTextGeneration(fake))),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(providers ? registryWith(providers) : ProviderRegistry.layerEmpty),
      ),
      scope,
    );
    return yield* body(Context.get(context, VoiceConversation)).pipe(
      Effect.ensuring(Scope.close(scope, Exit.void)),
    );
  });
}

const turn = (sessionId: string, utterance: string) => ({
  sessionId,
  instructions: `call ${sessionId}`,
  context: "<call-state></call-state>",
  utterance,
});

describe("VoiceConversation", () => {
  it.effect("only sends verified Call Helper images on a Claude route and retries as text", () =>
    Effect.gen(function* () {
      const frames: number[] = [];
      const fake = { events: [], frames, failNext: false };
      const image = {
        mimeType: "image/png" as const,
        dataBase64:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      };
      const request = {
        ...turn("porch", "Porch Lamp"),
        helper: "call" as const,
        images: [image, image],
      };
      yield* withVoiceConversation(fake, (voice) => voice.converse(request));
      expect(frames).toEqual([]);
      yield* withVoiceConversation(
        fake,
        (voice) =>
          Effect.gen(function* () {
            yield* voice.converse({ ...turn("porch", "Garden Fence"), images: [image] });
            for (const images of [
              [image, image, image],
              [{ ...image, dataBase64: "!!!!" }],
              [{ ...image, mimeType: "image/jpeg" as const }],
              [{ ...image, dataBase64: Buffer.alloc(250_001).toString("base64") }],
            ]) {
              yield* voice.converse({ ...request, images });
            }
            expect(frames).toEqual([]);
            fake.failNext = true;
            expect((yield* voice.converse(request)).text).toContain("Porch Lamp");
            expect(frames).toEqual([2]);
          }),
        [claude("available")],
      );
    }),
  );

  it.effect("keeps each call on its own session and closes it with the call", () =>
    Effect.gen(function* () {
      const fake: FakeSessions = { events: [], failNext: false };
      yield* withVoiceConversation(fake, (voice) =>
        Effect.gen(function* () {
          yield* voice.session({ sessionId: "a", instructions: "call a" });
          const a = yield* voice.converse(turn("a", "what is on the reading list"));
          const b = yield* voice.converse(turn("b", "will it rain"));
          const a2 = yield* voice.converse(turn("a", "and the atlas"));
          expect([a.speech, a.warm, b.speech, b.warm, a2.speech, a2.warm]).toEqual([
            "session 1: what is on the reading list",
            true,
            "session 2: will it rain",
            false,
            "session 1: and the atlas",
            true,
          ]);
          yield* voice.session({ sessionId: "a", instructions: null });
          expect(fake.events).toEqual(["open 1 call a", "open 2 call b", "close 1"]);
        }),
      );
      // Stopping the server closes every session still open.
      expect(fake.events.at(-1)).toBe("close 2");
    }),
  );

  it.effect("closes a session nobody uses and replaces a long one before its next turn", () =>
    Effect.gen(function* () {
      const fake: FakeSessions = { events: [], failNext: false };
      yield* withVoiceConversation(fake, (voice) =>
        Effect.gen(function* () {
          for (let index = 0; index < VOICE_SESSION_MAX_TURNS; index++) {
            yield* voice.converse(turn("a", `question ${index}`));
          }
          yield* Effect.yieldNow;
          // The history limit swapped in a fresh session in the background.
          expect(fake.events).toEqual(["open 1 call a", "close 1", "open 2 call a"]);
          expect((yield* voice.converse(turn("a", "next"))).warm).toBe(true);
          yield* TestClock.adjust("4 minutes");
          expect(fake.events.at(-1)).toBe("close 2");
        }),
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("starts a dead session once more and says the reply was slower", () =>
    Effect.gen(function* () {
      const fake: FakeSessions = { events: [], failNext: false };
      yield* withVoiceConversation(fake, (voice) =>
        Effect.gen(function* () {
          yield* voice.converse(turn("a", "first"));
          fake.failNext = true;
          const reply = yield* voice.converse(turn("a", "second"));
          expect(reply).toMatchObject({ speech: "session 2: second", warm: false });
          expect(fake.events).toEqual(["open 1 call a", "close 1", "open 2 call a"]);
        }),
      );
    }),
  );

  it.effect("gives the call helper its own model and hands back the reply's own text", () =>
    Effect.gen(function* () {
      const fake: FakeSessions = { events: [], failNext: false, models: [] };
      yield* withVoiceConversation(
        fake,
        (voice) =>
          Effect.gen(function* () {
            yield* voice.session({ sessionId: "a", instructions: "call a", helper: "call" });
            const helper = yield* voice.converse({
              ...turn("a", "[handoff] {start: kites}"),
              helper: "call",
            });
            // Tags stay in the text for the client; nothing is spoken or handed off here.
            expect(helper).toMatchObject({
              speech: "",
              action: "none",
              hold: false,
              text: "session 1: [handoff] {start: kites}",
              warm: true,
            });
            // The same call without the helper is a different session on the fast model.
            const fast = yield* voice.converse(turn("a", "[handoff]"));
            expect(fast).toMatchObject({ speech: "", action: "handoff", warm: false });
            expect(fast).not.toHaveProperty("text");
            expect(fake.events).toEqual(["open 1 call a", "close 1", "open 2 call a"]);
          }),
        [claude("available")],
      );
      expect(fake.models).toEqual([VOICE_CALL_HELPER_MODEL, "claude-haiku-5-5"]);
    }),
  );

  it.effect(
    "streams deltas and final result, retries rejected images before delta, and never retries after a delta",
    () =>
      Effect.gen(function* () {
        const frames: number[] = [];
        const fake: FakeSessions = {
          events: [],
          failNext: false,
          frames,
          streamChunks: ['{open "Porch Lamp"} ', "Opening ", "Porch Lamp."],
        };
        const image = {
          mimeType: "image/png" as const,
          dataBase64:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        };
        yield* withVoiceConversation(
          fake,
          (voice) =>
            Effect.gen(function* () {
              yield* voice.session({
                sessionId: "porch",
                instructions: "call porch",
                helper: "call",
              });
              const firstEvents = yield* Stream.runCollect(
                voice.converseStream({
                  ...turn("porch", "Open Porch Lamp"),
                  helper: "call",
                  images: [image],
                }),
              );
              expect([...firstEvents]).toEqual([
                { type: "delta", text: '{open "Porch Lamp"} ' },
                { type: "delta", text: "Opening " },
                { type: "delta", text: "Porch Lamp." },
                {
                  type: "done",
                  result: {
                    speech: "",
                    action: "none",
                    hold: false,
                    text: "session 1: Open Porch Lamp",
                    usage: null,
                    warm: true,
                  },
                },
              ]);
              expect(frames).toEqual([1]);

              // Failure BEFORE any delta retries once on a fresh text-only session.
              fake.failNext = true;
              const retryEvents = yield* Stream.runCollect(
                voice.converseStream({
                  ...turn("porch", "Check Garden Fence"),
                  helper: "call",
                  images: [image],
                }),
              );
              expect([...retryEvents].at(-1)).toMatchObject({
                type: "done",
                result: { text: "session 2: Check Garden Fence", warm: false },
              });

              // Failure AFTER a delta does not retry (avoids concatenating two replies).
              fake.failAfterFirstDelta = true;
              const cutEvents = yield* Stream.runCollect(
                voice.converseStream({
                  ...turn("porch", "Rain Chart"),
                  helper: "call",
                }),
              );
              expect([...cutEvents]).toEqual([
                { type: "delta", text: "Porch " },
                { type: "error", detail: "mid-stream-cut" },
              ]);
            }),
          [claude("available")],
        );
      }),
  );

  it.effect("recovers warmly after a client cancel/barge-in without poisoning the next turn", () =>
    Effect.gen(function* () {
      const fake: FakeSessions = {
        events: [],
        failNext: false,
        hangNext: true,
        streamChunks: ["Garden ", "Fence."],
      };
      yield* withVoiceConversation(
        fake,
        (voice) =>
          Effect.gen(function* () {
            yield* voice.session({
              sessionId: "garden",
              instructions: "call garden",
              helper: "call",
            });
            const fiber = yield* Stream.runCollect(
              voice.converseStream({
                ...turn("garden", "Tell me about the fence"),
                helper: "call",
              }),
            ).pipe(Effect.forkChild);
            // Let the stream start and hit the hanging turn, then simulate barge-in cancel.
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(fiber);
            // Let the background re-warm fiber finish before the next utterance arrives.
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            const nextEvents = yield* Stream.runCollect(
              voice.converseStream({
                ...turn("garden", "Check Porch Lamp"),
                helper: "call",
              }),
            );
            expect([...nextEvents].at(-1)).toMatchObject({
              type: "done",
              result: { text: "session 2: Check Porch Lamp", warm: true },
            });
            expect(fake.events).toEqual([
              "open 1 call garden",
              "interrupt 1",
              "close 1",
              "open 2 call garden",
            ]);
          }),
        [claude("available")],
      );
    }),
  );
});
