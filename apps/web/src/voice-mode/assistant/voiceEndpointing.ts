// Opt-in end-of-thought decisions from local transcript text. Off by default: the existing
// silence plus stitch-hold path stays in charge, and no silence threshold is shortened here.

/** Bump on any change to the hold, quiet or end-of-thought rules in this file. */
export const ENDPOINTING_POLICY_VERSION = "endpointing@1.0.0";

/** One utterance as the mic coordinator sees it. Every hint and commit is bound to all three. */
export interface VoiceUtteranceRef {
  readonly callId: string;
  /** Bumps when the user starts a new utterance or resumes speaking after a pause. */
  readonly generation: number;
  /** Bumps whenever the transcript text for this generation is revised. */
  readonly revision: number;
}

/**
 * Calibrated silence limits grounded in measured pause data (p50 = 350 ms, p90 = 1,200 ms,
 * p95 = 1,550 ms): short complete commands snap at 900 ms with no stitch hold, multi-clause
 * thoughts wait 1,450 ms, and trailing thoughts or Hold-to-Continue wait 2,800 ms.
 */
export const ADAPTIVE_SILENCE_CRISP_MS = 900;
export const ADAPTIVE_SILENCE_COMPLETE_MS = 1_450;
export const ADAPTIVE_SILENCE_TRAILING_MS = 2_800;
export const ADAPTIVE_CRISP_MAX_WORDS = 12;

export type AdaptiveSilenceTier = "crisp" | "complete" | "trailing" | "fallback";

export interface AdaptiveSilenceInput {
  readonly text: string;
  /** True when the live recognizer has no unstable tentative tail. */
  readonly stable: boolean;
  /** Hold-to-Continue is active, so the user wants extra room to keep thinking. */
  readonly holdToContinue?: boolean;
  /** Flat silence preset used when adaptive endpointing is off or before any words arrive. */
  readonly fallbackMs: number;
  /** Defaults to true; when false returns `fallbackMs`. */
  readonly enabled?: boolean;
}

export interface AdaptiveSilenceDecision {
  readonly silenceLimitMs: number;
  /** `0` for crisp complete commands (skip stitch hold); `null` keeps the normal stitch rule. */
  readonly stitchGraceMs: number | null;
  readonly tier: AdaptiveSilenceTier;
}

/**
 * Speculative preparation only (warm the model, prefetch context). It carries no action and no
 * target, so nothing downstream can treat a hint as permission to act or speak.
 */
export interface VoiceEndpointHint extends VoiceUtteranceRef {
  readonly kind: "prepare";
  readonly route: "reply" | "status";
  readonly source: "local" | "predictor";
  /** Predictor only: what to warm up for. Never a target and never a permission. */
  readonly predictedIntent?: VoiceTurnIntent;
  /** Transcript snapshot at prepare time (advisory warmup context only, never permission to act). */
  readonly text?: string;
}

/** An external turn predictor's output, after parsing. Untrusted and advisory. */
export type VoiceTurnIntent = "view" | "focus" | "add" | "move" | "read" | "other";
export interface VoiceTurnPrediction {
  readonly turn: "ready" | "fragment" | "quiet";
  readonly intent: VoiceTurnIntent;
  readonly turnP: number;
  readonly intentP: number;
}

const TURNS: ReadonlySet<string> = new Set(["ready", "fragment", "quiet"]);
const INTENTS: ReadonlySet<string> = new Set(["view", "focus", "add", "move", "read", "other"]);
const isTurn = (value: unknown): value is VoiceTurnPrediction["turn"] =>
  typeof value === "string" && TURNS.has(value);
const isIntent = (value: unknown): value is VoiceTurnIntent =>
  typeof value === "string" && INTENTS.has(value);
const isProbability = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 1;

/** Strict: anything malformed is no prediction at all, never a default. */
export function parseVoiceTurnPrediction(raw: unknown): VoiceTurnPrediction | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { turn, intent, turnP, intentP } = raw as Record<string, unknown>;
  if (!isTurn(turn) || !isIntent(intent) || !isProbability(turnP) || !isProbability(intentP)) {
    return null;
  }
  return { turn, intent, turnP, intentP };
}

export interface VoiceFinalUtterance extends VoiceUtteranceRef {
  readonly text: string;
}

/**
 * - `commit`: the thought is complete; send it now instead of waiting out the stitch hold.
 * - `stitch`: keep today's behavior (hold and join with what follows).
 * - `hold`: the user asked for a pause; keep listening, send nothing.
 * - `discard`: muted or cancelled; the clip is dropped and never replayed.
 */
export type VoiceEndpointVerdict = "commit" | "stitch" | "hold" | "discard";

export interface VoiceEndpointInput {
  readonly text: string;
  /** The recognizer will not revise this text further. */
  readonly stable: boolean;
  readonly muted: boolean;
  readonly cancelled: boolean;
  /** Host-owned protection (#22): this clip must keep the existing send path untouched. */
  readonly protectedTurn: boolean;
}

export type VoiceThoughtShape = "complete" | "unfinished" | "pause" | "correction";

const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const TRAILING_MARK = /(?:\.\.\.|…|-|—|,)$/;
// Clips that end on these are unfinished. Over-holding only keeps today's stitch behavior.
const TRAILING_WORD = new RegExp(
  `\\b(?:${[
    "and|or|but|so|because|if|unless|until|whether|than|as",
    "the|a|an|my|your|our|their",
    "to|of|for|with|about|in|on|at|from|into|onto|by|between",
    "is|are|was|were",
    "um|uh|er|like|actually|i mean|i meant",
  ].join("|")})$`,
);
// The one table of hold and quiet rules. `isHoldOrUnfinished` silences a helper reply;
// `classifyThought` only holds the endpoint, so it adds the wider `QUIET_IN_CLIP` rules on top.
const HOLD_PHRASE =
  /^(?:(?:um|uh|ok|okay|so|and) )*(?:hold on|hang on|wait|(?:wait|hang on|hold on) a (?:sec|second|moment|minute)|one sec|one second|just a (?:sec|second|moment)|give me a (?:sec|second|moment|minute)|let me think|let me see|let me finish|let me (?:read|look)(?: (?:through|at|over) (?:this|that|it))?(?: (?:a|for a) (?:sec|second|moment|minute))?|hmm+)$/;
const TRAILING_HOLD = /\b(?:actually|no|um|uh|ok|okay) (?:wait|hold on|hang on)$/;
const DANGLING_END =
  /\b(?:and|but|so|or|because|um|uh|like|the|a|an|to|with|then|if|about|of|for|is|my|in|on|at|from|into|unless|until|than|actually)$|\b(?:actually|i) (?:meant|mean)$/;
// Relative clauses like "the thread I was looking at" or "the one I was on" are complete.
const COMPLETE_RELATIVE_END =
  /\b(?:thread|screen|chat|view|page|one|what) (?:i|we) (?:was|were)(?: just)? (?:looking at|on)$/;
// Asking for quiet or time, anywhere in a short turn: "stay quiet for now", "don't respond yet".
const QUIET_TURN =
  /^(?:(?:please|ok|okay|um|uh) )*(?:just )?(?:listen|stay quiet|be quiet|keep quiet|don't (?:respond|reply|answer|talk|say anything)|do not (?:respond|reply|answer))\b|\bi need a (?:sec|second|moment|minute)\b|^(?:hold on|hang on|wait)\b.*\b(?:while|still|i'm|i am)\b|\bi'm still (?:reading|thinking|looking|working)\b/;

/** True when the user asked for time or stopped mid-sentence: the reply is silence. */
export function isHoldOrUnfinished(utterance: string): boolean {
  const raw = utterance.trim();
  if (raw.length === 0) return true;
  if (/(?:\.\.\.|…|-|—)$/.test(raw)) return true;
  const text = normalize(raw);
  return (
    HOLD_PHRASE.test(text) ||
    TRAILING_HOLD.test(text) ||
    QUIET_TURN.test(text) ||
    (!raw.endsWith("?") && DANGLING_END.test(text) && !COMPLETE_RELATIVE_END.test(text))
  );
}

// Requests for quiet or time, anywhere in the clip: wider than `QUIET_TURN`, endpoint only.
const QUIET_IN_CLIP = [
  /^(?:(?:um|uh|ok|okay|so|and) )*(?:hold on|hang on|one sec|one second|just a (?:sec|second|moment))\b/,
  /^(?:(?:um|uh|ok|okay|so) )*wait\b.*\b(?:still|a (?:sec|second|moment|minute)|until|for me)\b/,
  /\b(?:don't|dont|do not) (?:respond|reply|answer|talk|speak|say anything|interrupt)\b/,
  /\b(?:stay|be|keep) (?:quiet|silent)\b/,
  /\bjust listen\b|\blisten while\b|\bwhile i (?:work|think|look|read|check|finish)\b/,
  /\b(?:need|give me|want) a (?:sec|second|moment|minute)\b/,
  /\bstill (?:reading|thinking|looking|talking|going|working)\b/,
  /^let me (?:finish|think|read|look|see)\b/,
];
const CORRECTION = /^(?:no |i mean\b|actually |sorry |wait no\b|not that\b)/;
const MULTI_SENTENCE = /[.!?]\s+\S/;
const CLAUSE_BREAK = /[;:]\s+\S/;
// Two full clauses (3+ words on each side of a comma); short openers like "Yes, go ahead." stay crisp.
const TWO_LONG_CLAUSES =
  /\b[a-z0-9']+\s+[a-z0-9']+\s+[a-z0-9']+\s*,\s*[a-z0-9']+\s+[a-z0-9']+\s+[a-z0-9']+/i;

/**
 * Picks the end-of-turn silence limit for the live transcript: 900 ms crisp (0 ms stitch),
 * 1,450 ms multi-clause or unstable, 2,800 ms trailing/pause/Hold-to-Continue, or `fallbackMs`.
 */
export function decideAdaptiveSilence(
  input: AdaptiveSilenceInput,
  classify: (text: string) => VoiceThoughtShape = classifyThought,
): AdaptiveSilenceDecision {
  if (input.enabled === false) {
    return { silenceLimitMs: input.fallbackMs, stitchGraceMs: null, tier: "fallback" };
  }
  if (input.holdToContinue === true) {
    return { silenceLimitMs: ADAPTIVE_SILENCE_TRAILING_MS, stitchGraceMs: null, tier: "trailing" };
  }
  const raw = input.text.trim();
  if (raw.length === 0) {
    return { silenceLimitMs: input.fallbackMs, stitchGraceMs: null, tier: "fallback" };
  }
  if (classify(raw) !== "complete") {
    return { silenceLimitMs: ADAPTIVE_SILENCE_TRAILING_MS, stitchGraceMs: null, tier: "trailing" };
  }
  if (!input.stable) {
    return { silenceLimitMs: ADAPTIVE_SILENCE_COMPLETE_MS, stitchGraceMs: null, tier: "complete" };
  }
  const words = normalize(raw);
  const wordCount = words ? words.split(" ").length : 0;
  const multiClause =
    wordCount > ADAPTIVE_CRISP_MAX_WORDS ||
    MULTI_SENTENCE.test(raw) ||
    CLAUSE_BREAK.test(raw) ||
    TWO_LONG_CLAUSES.test(raw);
  if (!multiClause) {
    return { silenceLimitMs: ADAPTIVE_SILENCE_CRISP_MS, stitchGraceMs: 0, tier: "crisp" };
  }
  return { silenceLimitMs: ADAPTIVE_SILENCE_COMPLETE_MS, stitchGraceMs: null, tier: "complete" };
}

export function adaptiveSilenceLimitMs(
  input: AdaptiveSilenceInput,
  classify: (text: string) => VoiceThoughtShape = classifyThought,
): number {
  return decideAdaptiveSilence(input, classify).silenceLimitMs;
}

/**
 * Local text only. Anything not clearly a finished request is held back: a confident predictor
 * cannot turn a fragment or a request for quiet into a commit.
 */
export function classifyThought(text: string): VoiceThoughtShape {
  const raw = text.trim();
  const words = normalize(raw);
  if (words.length === 0 || TRAILING_MARK.test(raw) || TRAILING_WORD.test(words))
    return "unfinished";
  if (QUIET_IN_CLIP.some((pattern) => pattern.test(words)) || isHoldOrUnfinished(raw))
    return "pause";
  if (CORRECTION.test(words)) return "correction";
  return "complete";
}

export function decideEndpoint(
  input: VoiceEndpointInput,
  classify: (text: string) => VoiceThoughtShape = classifyThought,
): VoiceEndpointVerdict {
  if (input.muted || input.cancelled) return "discard";
  if (input.protectedTurn || !input.stable) return "stitch";
  switch (classify(input.text)) {
    case "complete":
      return "commit";
    case "pause":
      return "hold";
    // A correction joins the clip it corrects, so the model sees both and the old one never acts alone.
    case "correction":
    case "unfinished":
      return "stitch";
  }
}

export type VoiceHintInvalidation =
  | "correction"
  | "resumed-speech"
  | "transfer"
  | "mute"
  | "cancel";

export interface VoiceEndpointCoordinatorDeps {
  /** Off in the matched control arm: decisions and commits are identical, only `prepare` is skipped. */
  readonly hints: boolean;
  /**
   * When true, `partial()` records readiness without starting `prepare()` immediately; the caller
   * invokes `prepareIfReady(callId)` once silence reaches the speculative-prep window (~500 ms).
   */
  readonly deferPrepare?: boolean;
  readonly prepare: (hint: VoiceEndpointHint, signal: AbortSignal) => void;
  /** The only way an utterance leaves the coordinator; runs at most once per call generation. */
  readonly commit: (utterance: VoiceFinalUtterance) => void;
  readonly classify?: (text: string) => VoiceThoughtShape;
  /** Predictions below this confidence prepare nothing. */
  readonly minPredictionP?: number;
}

/** Intents that move the mic or the call. They act only if focus never moved during the utterance. */
const MIC_CHANGING: ReadonlySet<VoiceTurnIntent> = new Set(["focus", "move", "add"]);

/**
 * - `act`: run it, once.
 * - `confirm-focus`: focus moved after the user began (even away and back), or the start was
 *   never recorded; ask before moving the mic. The transcript stays bound to its call and other work is untouched.
 * - `refuse`: stale revision, muted or cancelled generation, or already acted.
 */
export type VoiceIntentDecision = "act" | "confirm-focus" | "refuse";

const sameRef = (a: VoiceUtteranceRef, b: VoiceUtteranceRef) =>
  a.callId === b.callId && a.generation === b.generation && a.revision === b.revision;
const older = (a: VoiceUtteranceRef, b: VoiceUtteranceRef) =>
  a.generation < b.generation || (a.generation === b.generation && a.revision < b.revision);

/** One per mic. Tracks the newest utterance of each call and kills anything older. */
export function createVoiceEndpointCoordinator(deps: VoiceEndpointCoordinatorDeps) {
  const classify = deps.classify ?? classifyThought;
  const latest = new Map<string, VoiceUtteranceRef>();
  const hints = new Map<
    string,
    { readonly hint: VoiceEndpointHint; readonly abort: AbortController }
  >();
  const committed = new Map<string, VoiceUtteranceRef>();
  const acted = new Set<string>();
  const minP = deps.minPredictionP ?? 0.9;
  /** Bumps on every focus change; `speechStart` records the value when an utterance began. */
  let focusEpoch = 0;
  const startEpoch = new Map<string, number>();
  const localReady = new Map<
    string,
    { readonly ref: VoiceUtteranceRef; readonly route: "reply" | "status"; readonly text: string }
  >();
  const genKey = (ref: VoiceUtteranceRef) => `${ref.callId}:${ref.generation}`;
  const blocked = new Map<string, number>();

  const dropHint = (callId: string) => {
    hints.get(callId)?.abort.abort();
    hints.delete(callId);
  };

  const isCommitted = (ref: VoiceUtteranceRef) =>
    committed.get(ref.callId)?.generation === ref.generation;
  const startHint = (
    ref: VoiceUtteranceRef,
    hint: Omit<VoiceEndpointHint, keyof VoiceUtteranceRef>,
  ) => {
    dropHint(ref.callId);
    const abort = new AbortController();
    const full: VoiceEndpointHint = { ...ref, ...hint };
    hints.set(ref.callId, { hint: full, abort });
    deps.prepare(full, abort.signal);
  };

  /** False for a stale ref. A newer one replaces the call's hint, which then dies. */
  const advance = (ref: VoiceUtteranceRef): boolean => {
    const seen = latest.get(ref.callId);
    if (seen && older(ref, seen)) return false;
    latest.set(ref.callId, ref);
    const hint = hints.get(ref.callId);
    if (hint && !sameRef(hint.hint, ref)) dropHint(ref.callId);
    const ready = localReady.get(ref.callId);
    if (ready && !sameRef(ready.ref, ref)) localReady.delete(ref.callId);
    return blocked.get(ref.callId) !== ref.generation;
  };

  const startLocalHintIfReady = (callId: string): boolean => {
    if (!deps.hints) return false;
    const ready = localReady.get(callId);
    const seen = latest.get(callId);
    if (!ready || !seen || !sameRef(ready.ref, seen)) return false;
    if (blocked.get(callId) === ready.ref.generation || isCommitted(ready.ref)) return false;
    const active = hints.get(callId);
    if (active && sameRef(active.hint, ready.ref)) return false;
    startHint(ready.ref, {
      kind: "prepare",
      route: ready.route,
      source: "local",
      text: ready.text,
    });
    return true;
  };

  return {
    /**
     * Mic onset, before any partial. Only this records the utterance's focus generation; a repeat
     * keeps the first, and a start that arrives after the utterance's text is ignored.
     */
    speechStart(ref: VoiceUtteranceRef): void {
      const key = genKey(ref);
      if (startEpoch.has(key) || latest.get(ref.callId)?.generation === ref.generation) return;
      if (!advance(ref)) return;
      startEpoch.set(key, focusEpoch);
    },

    /** A stable, complete partial may start preparation, never more. */
    partial(ref: VoiceUtteranceRef, input: VoiceEndpointInput): void {
      if (!advance(ref) || isCommitted(ref) || decideEndpoint(input, classify) !== "commit") return;
      const route = /\bstatus\b/i.test(input.text) ? "status" : "reply";
      localReady.set(ref.callId, { ref, route, text: input.text.trim() });
      if (deps.deferPrepare) return;
      startLocalHintIfReady(ref.callId);
    },

    /** Fires speculative preparation once silence reaches the prep window (~500 ms) for ready text. */
    prepareIfReady(callId: string): boolean {
      return startLocalHintIfReady(callId);
    },

    /**
     * A predictor may only warm up work for the newest text of a call that the local check already
     * found finished, before its commit. Late, stale, unsure, fragment and quiet predictions do
     * nothing; none changes what gets committed or said.
     */
    predict(ref: VoiceUtteranceRef, raw: unknown): void {
      const prediction = parseVoiceTurnPrediction(raw);
      const seen = latest.get(ref.callId);
      if (!deps.hints || !prediction || !seen || !sameRef(seen, ref)) return;
      // Confidence alone never prepares: the local check must already call this text finished.
      const ready = localReady.get(ref.callId);
      if (!ready || !sameRef(ready.ref, ref)) return;
      if (blocked.get(ref.callId) === ref.generation || isCommitted(ref)) return;
      if (hints.get(ref.callId)?.hint.source === "predictor") return;
      if (prediction.turn !== "ready" || prediction.turnP < minP || prediction.intentP < minP)
        return;
      const route =
        prediction.intent === "view" || prediction.intent === "read" ? "status" : "reply";
      startHint(ref, {
        kind: "prepare",
        route,
        source: "predictor",
        predictedIntent: prediction.intent,
        text: ready.text,
      });
    },

    /** Returns the verdict; on `commit` the utterance is handed to `commit` exactly once. */
    final(ref: VoiceUtteranceRef, input: VoiceEndpointInput): VoiceEndpointVerdict {
      if (!advance(ref)) return "discard";
      const verdict = decideEndpoint(input, classify);
      if (verdict === "discard" || verdict === "hold") dropHint(ref.callId);
      if (verdict !== "commit") return verdict;
      if (isCommitted(ref)) return "discard";
      committed.set(ref.callId, ref);
      // The matching hint's preparation is kept for this commit; it is not aborted.
      hints.delete(ref.callId);
      localReady.delete(ref.callId);
      deps.commit({ ...ref, text: input.text.trim() });
      return verdict;
    },

    /**
     * The strong path: the model's intent for exactly the committed text may act, once. An intent
     * for an older revision, a muted generation or a repeat is refused.
     */
    acceptIntent(ref: VoiceUtteranceRef, intent: VoiceTurnIntent): VoiceIntentDecision {
      const commit = committed.get(ref.callId);
      const key = genKey(ref);
      if (!commit || !sameRef(commit, ref) || acted.has(key)) return "refuse";
      if (blocked.get(ref.callId) === ref.generation) return "refuse";
      // No recorded start means the focus history is unknown, so a mic change must be confirmed.
      if (MIC_CHANGING.has(intent) && startEpoch.get(key) !== focusEpoch) return "confirm-focus";
      acted.add(key);
      return "act";
    },

    /** Any focus change, including a return to the same call. Kills every pending hint. */
    focusChanged(): void {
      focusEpoch += 1;
      localReady.clear();
      for (const callId of hints.keys()) dropHint(callId);
    },

    /** Kills the call's hint. Mute and cancel also refuse any later commit of that generation. */
    invalidate(callId: string, reason: VoiceHintInvalidation): void {
      dropHint(callId);
      localReady.delete(callId);
      const seen = latest.get(callId);
      if ((reason === "mute" || reason === "cancel") && seen) blocked.set(callId, seen.generation);
    },
  };
}
