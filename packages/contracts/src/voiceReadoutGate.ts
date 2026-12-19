import * as Schema from "effect/Schema";

export const READOUT_GATE_VERSION = "readout-gate@1.4.0";
export const READOUT_TIMEOUT_MS = 350;

const request = Schema.Struct({
  origin: Schema.Literals(["agent_message", "scheduled_task", "helper_news"]),
  sourceThreadTitle: Schema.String.check(Schema.isMaxLength(80)),
  textSnippet: Schema.String.check(Schema.isMaxLength(320)),
  currentTopic: Schema.String.check(Schema.isMaxLength(100)),
  eyesFree: Schema.Boolean,
  routine: Schema.Boolean,
});
export const VoiceReadoutRequest = Schema.StructWithRest(request, [
  Schema.Record(Schema.String, Schema.Unknown),
]).check(
  Schema.makeFilter((value) =>
    Object.keys(value).every((key) => Object.hasOwn(request.fields, key)),
  ),
);
export type VoiceReadoutRequest = typeof VoiceReadoutRequest.Type;

export const ReadoutAction = Schema.Literals(["speak", "brief_chime", "hold_silent"]);
const probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const VoiceReadoutResult = Schema.Struct({
  version: Schema.Literal(READOUT_GATE_VERSION),
  tier: Schema.Literals(["tier0", "tier1_jev"]),
  decision: ReadoutAction,
  reason: Schema.Literals(["choice", "decision", "focus", "chatter", "fallback"]),
  briefLine: Schema.String,
  latencyMs: Schema.Int,
  confidence: Schema.NullOr(probability),
  scores: Schema.NullOr(
    Schema.Struct({
      needsDecision: probability,
      matchesFocus: probability,
      routineChatter: probability,
    }),
  ),
});
export type VoiceReadoutResult = typeof VoiceReadoutResult.Type;
