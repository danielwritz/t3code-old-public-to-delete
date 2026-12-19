import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, vi } from "vite-plus/test";
import { judgeVoiceReadout } from "./voiceReadoutGate.ts";

const input = {
  origin: "scheduled_task",
  sourceThreadTitle: "Rain Chart",
  currentTopic: "Porch Lamp",
  textSnippet: "Rain chart job completed",
  eyesFree: true,
  routine: true,
} as const;
const env = { TYPESAFE_API_KEY: "synthetic", T3_VOICE_ALLOW_JEV_READOUT_GATE: "1" };

describe("readout System One adapter", () => {
  it.effect.each([
    ["hold_silent", 0.65, 0, 1, 0.3, "speak", "decision"],
    ["hold_silent", 0.64, 0.65, 1, 0.8, "speak", "focus"],
    ["speak", 0.1, 0.2, 0.7, 0.9, "hold_silent", "chatter"],
    ["brief_chime", 0.1, 0.1, 0.69, 0.55, "brief_chime", "choice"],
    ["speak", 0.1, 0, 0, 0.54, "hold_silent", "fallback"],
    ["speak", 0.1, 0, 2, 0.9, "hold_silent", "fallback"],
    ["hold_silent", 0.65, 0, 2, 0.9, "speak", "decision"],
  ] as const)(
    "scores the four answers in case %#",
    ([choice, need, focus, routine, confidence, decision, reason]) =>
      Effect.gen(function* () {
        const transport = vi.fn(async () =>
          Response.json({
            answers: {
              readout_action: { choice, confidence },
              needs_user_decision_or_action: { noul: need },
              matches_current_focus: { noul: focus },
              is_routine_status_chatter: { noul: routine },
            },
          }),
        );
        const result = yield* judgeVoiceReadout(input, env, transport);
        expect(result).toMatchObject({ decision, reason, briefLine: "Rain Chart update ready." });
        expect(transport).toHaveBeenCalledTimes(1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sends one bounded four-question pass without private words or attachments", () =>
    Effect.gen(function* () {
      let sent = "";
      const text =
        "https://rain.test/chart?q=private X:\\private\\lamp /private/light a@private.test `hidden` " +
        "updated ".repeat(30);
      yield* judgeVoiceReadout(
        {
          ...input,
          textSnippet: text,
          sourceThreadTitle: "private",
          currentTopic: "secret: hidden",
        },
        env,
        async (_, options) => {
          sent = String(options?.body);
          return Response.json({});
        },
      );
      expect(Buffer.byteLength(sent)).toBeLessThanOrEqual(1200);
      expect(sent).not.toMatch(/private|hidden|https|\\\\|@|synthetic/);
      const { model, questions } = JSON.parse(sent);
      expect(model).toBe("jev-1.13.0");
      expect(Object.keys(questions)).toEqual([
        "readout_action",
        "needs_user_decision_or_action",
        "matches_current_focus",
        "is_routine_status_chatter",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips missing keys, rollback, and sensitive text", () =>
    Effect.gen(function* () {
      const transport = vi.fn(async () => Response.json({}));
      for (const options of [
        { TYPESAFE_API_KEY: "synthetic" },
        { T3_VOICE_ALLOW_JEV_READOUT_GATE: "1" },
        { ...env, T3_VOICE_ALLOW_JEV_READOUT_GATE: "0" },
      ]) {
        expect((yield* judgeVoiceReadout(input, options, transport)).decision).toBe("hold_silent");
        expect(
          (yield* judgeVoiceReadout({ ...input, textSnippet: "Approve?" }, options, transport))
            .decision,
        ).toBe("speak");
      }
      yield* judgeVoiceReadout({ ...input, textSnippet: "Bearer synthetic saved" }, env, transport);
      for (const textSnippet of [
        "Test passed. Change it?",
        "Build crashed.",
        "Please pick a lamp.",
      ]) {
        const result = yield* judgeVoiceReadout({ ...input, textSnippet }, env, transport);
        expect(result.decision).toBe("speak");
      }
      expect(transport).not.toHaveBeenCalled();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps eyes-free news audible on provider failure and on-screen news quiet", () =>
    Effect.gen(function* () {
      for (const eyesFree of [true, false]) {
        const answer = yield* judgeVoiceReadout(
          { ...input, origin: "helper_news", eyesFree },
          env,
          async () => new Response(null, { status: 503 }),
        );
        expect(answer.decision).toBe(eyesFree ? "brief_chime" : "hold_silent");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("aborts at 350ms even if transport ignores cancellation", () =>
    Effect.gen(function* () {
      const abort = vi.fn();
      const pending = yield* judgeVoiceReadout(input, env, async (_, options) => {
        options?.signal?.addEventListener("abort", abort);
        return new Promise<Response>(() => {});
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(349));
      expect(abort).not.toHaveBeenCalled();
      yield* TestClock.adjust(Duration.millis(1));
      expect(abort).toHaveBeenCalledOnce();
      expect(yield* Fiber.join(pending)).toMatchObject({ decision: "hold_silent", tier: "tier0" });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
