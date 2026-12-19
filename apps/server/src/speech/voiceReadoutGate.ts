import {
  READOUT_TIMEOUT_MS,
  jevReadoutBody,
  scoreReadout,
  type VoiceReadoutRequest,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    answers: Schema.Unknown,
    usage: Schema.optionalKey(
      Schema.Struct({
        input_tokens: Schema.optionalKey(Schema.Int),
        output_tokens: Schema.optionalKey(Schema.Int),
      }),
    ),
  }),
);

const encodeUsage = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const recordUsage = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  status: number,
  ms: number,
  usage: ReturnType<typeof decode>["usage"],
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const root = env.LOCALAPPDATA;
  const file = env.JEV_USAGE_LOG || (root && path.join(root, "Headroom", "jev-usage.ndjson"));
  if (!file) return;
  const row = {
    t: yield* Clock.currentTimeMillis,
    model: "jev-1.13.0",
    in: usage?.input_tokens,
    out: usage?.output_tokens,
    ms,
    status,
  };
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const line = yield* encodeUsage(row);
  yield* fs.writeFileString(file, line + "\n", { flag: "a" });
});

export const judgeVoiceReadout = Effect.fnUntraced(function* (
  input: VoiceReadoutRequest,
  env: NodeJS.ProcessEnv = process.env,
  transport: typeof fetch = fetch,
) {
  const body = jevReadoutBody(input);
  if (!body || env.T3_VOICE_ALLOW_JEV_READOUT_GATE !== "1") return scoreReadout(input, null, 0);
  const key = env.TYPESAFE_API_KEY?.trim();
  if (!key) return scoreReadout(input, null, 0);

  const start = yield* Clock.currentTimeMillis;
  let status = 0;
  // Effect owns the AbortController. Timeout and client disconnect both abort the fetch
  // and the response body read, even if the transport never settles.
  const result = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await transport("https://api.typesafe.ai/v1/systemone", {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body,
        signal,
      });
      status = response.status;
      return response.ok ? decode(await response.json()) : null;
    },
    catch: () => null,
  }).pipe(
    Effect.orElseSucceed(() => null),
    Effect.timeoutOrElse({
      duration: Duration.millis(READOUT_TIMEOUT_MS),
      orElse: () => Effect.succeed(null),
    }),
  );
  const ms = (yield* Clock.currentTimeMillis) - start;
  yield* recordUsage(env, status, ms, result?.usage).pipe(Effect.ignore, Effect.forkDetach);
  return scoreReadout(input, ms >= READOUT_TIMEOUT_MS ? null : result?.answers, ms);
});
