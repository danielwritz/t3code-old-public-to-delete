import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { VoiceReadoutRequest } from "./voiceReadoutGate.ts";

it("accepts only bounded text and unsolicited origins", () => {
  const request = {
    origin: "agent_message",
    sourceThreadTitle: "Porch Lamp",
    currentTopic: "Garden Fence",
    textSnippet: "Done",
    eyesFree: false,
    routine: true,
  };
  const decode = Schema.decodeUnknownSync(VoiceReadoutRequest);
  expect(decode(request)).toEqual(request);
  for (const invalid of [
    { origin: "user_solicited" },
    { audio: "sample" },
    { pixels: [1] },
    { textSnippet: "a".repeat(321) },
    { currentTopic: "a".repeat(101) },
  ])
    expect(() => decode({ ...request, ...invalid })).toThrow();
});
