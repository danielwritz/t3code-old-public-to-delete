import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { describe, expect } from "vite-plus/test";

import { extractClaudeStreamDelta, openClaudeVoiceSession } from "./ClaudeVoiceSession.ts";

// Answers each stream-json user line like `claude -p --input-format stream-json --include-partial-messages`
// does, and exits when stdin closes. "slow" holds the answer back; "die" exits mid-turn.
const FAKE_CLAUDE = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = (line) => appendFileSync(process.env.T3_FAKE_VOICE_LOG, line + "\\n");
log("start");
let turn = 0;
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (!line.trim()) return;
  const content = JSON.parse(line).message.content;
  const n = ++turn;
  log("turn " + n);
  if (content === "die") process.exit(1);
  const full = Array.isArray(content) ? JSON.stringify(content) : "answer " + n + ": " + content;
  const answer = () => {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
    if (content === "stream-porch" || Array.isArray(content)) {
      process.stdout.write(JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "ignored" } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Porch " } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Lamp." } },
      }) + "\\n");
    }
    process.stdout.write(JSON.stringify({
      type: "result",
      is_error: false,
      result: full,
      usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 },
      total_cost_usd: 0.0001,
    }) + "\\n");
  };
  if (content === "slow") setTimeout(answer, 5000);
  else answer();
});
input.on("close", () => {
  log("exit");
  process.exit(0);
});
`;

const makeSession = (launchEnv?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-voice-" });
    const script = path.join(dir, "fake-claude.mjs");
    const logPath = path.join(dir, "log.txt");
    yield* fs.writeFileString(script, FAKE_CLAUDE);
    yield* fs.writeFileString(logPath, "");
    const scope = yield* Scope.make();
    const session = yield* openClaudeVoiceSession({
      command: yield* HostProcess.ExecutablePath,
      args: [script],
      shell: false,
      cwd: dir,
      launchEnv,
      env: { ...(yield* HostProcess.Environment), T3_FAKE_VOICE_LOG: logPath },
      scope,
    });
    const log = fs.readFileString(logPath).pipe(Effect.map((text) => text.trim().split("\n")));
    return { session, scope, log };
  });

const withSession = makeSession();

describe("openClaudeVoiceSession", () => {
  it.live("keeps alternate Claude endpoints text-only", () =>
    Effect.gen(function* () {
      for (const launchEnv of [
        { ANTHROPIC_BASE_URL: "https://porch.example" },
        { CLAUDE_CODE_USE_VERTEX: "1" },
      ]) {
        const { session, scope } = yield* makeSession(launchEnv);
        expect(session.replyWithImages).toBeUndefined();
        yield* Scope.close(scope, Exit.void);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("writes Anthropic image blocks followed by the spoken turn", () =>
    Effect.gen(function* () {
      const { session, scope } = yield* withSession;
      const data =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const answer = yield* session.replyWithImages!("Porch Lamp", [
        { mimeType: "image/png", dataBase64: data },
      ]);
      expect(JSON.parse(answer.text)).toEqual([
        { type: "image", source: { type: "base64", media_type: "image/png", data } },
        { type: "text", text: "Porch Lamp" },
      ]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("answers turns in order in one process and exits when its call ends", () =>
    Effect.gen(function* () {
      const { session, scope, log } = yield* withSession;
      const first = yield* session.reply("one");
      const second = yield* session.reply("two");
      expect(first.text).toBe("answer 1: one");
      expect(second.text).toBe("answer 2: two");
      expect(second.usage).toEqual({
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 5,
        cacheCreationTokens: 0,
        costUsd: 0.0001,
      });
      yield* Scope.close(scope, Exit.void);
      expect(yield* log).toEqual(["start", "turn 1", "turn 2", "exit"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends the process when a turn is interrupted, so its late answer is never read", () =>
    Effect.gen(function* () {
      const { session, scope, log } = yield* withSession;
      const interrupted = yield* session.reply("slow").pipe(Effect.timeoutOption("300 millis"));
      expect(Option.isNone(interrupted)).toBe(true);
      expect(yield* log).toEqual(["start", "turn 1", "exit"]);
      const next = yield* Effect.flip(session.reply("next"));
      expect(next.detail).toBe("The voice session has ended.");
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails the turn when the process dies", () =>
    Effect.gen(function* () {
      const { session, scope } = yield* withSession;
      const error = yield* Effect.flip(session.reply("die"));
      expect(error.detail).toBe("The voice session ended during a turn.");
      expect(session.isAlive()).toBe(false);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("streams text_delta chunks in order while keeping the warm session alive", () =>
    Effect.gen(function* () {
      const { session, scope, log } = yield* withSession;
      const deltas: string[] = [];
      const first = yield* session.replyStream("stream-porch", (delta) =>
        Effect.sync(() => {
          deltas.push(delta);
        }),
      );
      expect(deltas).toEqual(["Porch ", "Lamp."]);
      expect(first.text).toBe("answer 1: stream-porch");
      expect(first.usage?.outputTokens).toBe(2);
      expect(session.isAlive()).toBe(true);

      // Streaming with images still writes Anthropic image blocks and emits deltas.
      const imageDeltas: string[] = [];
      const data =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const visual = yield* session.replyStreamWithImages!(
        "Garden Fence",
        [{ mimeType: "image/png", dataBase64: data }],
        (delta) =>
          Effect.sync(() => {
            imageDeltas.push(delta);
          }),
      );
      expect(imageDeltas).toEqual(["Porch ", "Lamp."]);
      expect(JSON.parse(visual.text)).toEqual([
        { type: "image", source: { type: "base64", media_type: "image/png", data } },
        { type: "text", text: "Garden Fence" },
      ]);
      yield* Scope.close(scope, Exit.void);
      expect(yield* log).toEqual(["start", "turn 1", "turn 2", "exit"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("extractClaudeStreamDelta", () => {
  it("extracts wrapped and direct text_delta chunks and ignores other frames", () => {
    expect(
      extractClaudeStreamDelta({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Rain Chart" },
        },
      }),
    ).toBe("Rain Chart");
    expect(
      extractClaudeStreamDelta({
        type: "content_block_delta",
        delta: { type: "text_delta", text: " ready." },
      }),
    ).toBe(" ready.");
    expect(
      extractClaudeStreamDelta({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "thinking_delta", thinking: "internal" },
        },
      }),
    ).toBeUndefined();
    expect(
      extractClaudeStreamDelta({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "" },
        },
      }),
    ).toBeUndefined();
    expect(extractClaudeStreamDelta({ type: "assistant", message: {} })).toBeUndefined();
  });
});
