// Fork-only: code-side guards for the voice-call assistant. The instructions ask the model to
// behave; these checks hold the line when it does not. All pure, English call phrases only.
import {
  BRIEF_VOICE_TEXT_HINT,
  CONCISE_VOICE_TEXT_HINT,
  DIRECT_AUDIO_BRIEF_PROMPT,
  DIRECT_AUDIO_CONCISE_PROMPT,
  DIRECT_AUDIO_PLAIN_PROMPT,
} from "../voiceMessageFormat";
import {
  VOICE_INSTRUCTIONS_VERSION,
  VOICE_REPLY_MAX_SENTENCES,
  VOICE_REPLY_MAX_WORDS,
  VOICE_SILENT_REPLY,
} from "./voiceInstructions";
import { isHoldOrUnfinished } from "./voiceEndpointing";
import type { VoiceJobReceipt, VoiceJobView, VoiceSubject } from "./voiceInstructionsContext";

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isSilentReply(reply: string): boolean {
  return reply.trim() === VOICE_SILENT_REPLY;
}

const ACTIVE_STATES = new Set<VoiceJobView["state"]>(["accepted", "running", "waiting"]);

// Words a recognizer confuses. Labels that differ only by these are never told apart by ear.
const SOUNDS_ALIKE: Readonly<Record<string, string>> = {
  a: "a",
  eight: "a",
  to: "to",
  too: "to",
  two: "to",
  for: "for",
  four: "for",
  one: "won",
  won: "won",
};

function soundWords(text: string): ReadonlyArray<string> {
  return normalize(text)
    .split(" ")
    .filter((word) => word.length > 0)
    .map((word) => SOUNDS_ALIKE[word] ?? word);
}

const SELF_CORRECTION = /\b(?:sorry i meant?|sorry|i meant?|no wait|rather)\b/;

/** A self-correction ("forecast one, sorry, forecast two") replaces what came before it. */
function lastCorrection(text: string): string {
  const parts = text.split(SELF_CORRECTION);
  return parts[parts.length - 1]?.trim() || text;
}

/**
 * Jobs the words name: every word of a label heard beats one distinctive word. Two labels
 * that sound the same both come back, so the caller asks instead of guessing.
 */
function jobsNamedIn(text: string, jobs: ReadonlyArray<VoiceJobView>): ReadonlyArray<VoiceJobView> {
  const heard = new Set(soundWords(lastCorrection(text)));
  const full = jobs.filter((job) => soundWords(job.label).every((word) => heard.has(word)));
  if (full.length > 0) return full;
  return jobs.filter((job) =>
    soundWords(job.label).some((word) => word.length >= 4 && heard.has(word)),
  );
}

export type VoiceStopIntent =
  | { readonly kind: "none" }
  | { readonly kind: "stop-speech" }
  | { readonly kind: "discard-draft" }
  | { readonly kind: "cancel-job"; readonly requestId: string }
  | { readonly kind: "clarify-cancel"; readonly candidates: ReadonlyArray<string> };

const STOP_SPEECH =
  /^(?:(?:ok|okay|hey|please|just|(?:can|could|would|will) you) )*(?:stop|stop talking|stop speaking|be quiet|quiet|shush|shh+|enough|that's enough|pause|stop it|you can stop|let me finish|let me talk)(?: (?:now|please))*$/;
const DISCARD =
  /^(?:(?:oh|actually|ok|okay) )*(?:never mind|nevermind|forget it|scratch that|forget that)$/;
const CUT_OFF = /\byou (?:just )?cut me off\b/;
const BARGE_IN = /^(?:(?:um|uh|no) )*(?:wait|hold on|hang on)\b/;
const SPEECH_ONLY =
  /^(?:(?:ok|okay|hey|please|just|(?:can|could|would|will) you) )*(?:stop talking|stop speaking|be quiet|quiet|shush)\b/;
// The cancel word opens the sentence. "The build will stop" and "remind me to stop it" are no order.
const CANCEL_ORDER =
  /^(?:(?:ok|okay|yes|yeah|alright|and|so|then|also|now|please|hey|no|um|uh|actually|just|wait|hold on|hang on|you can|(?:can|could|would|will) you|i (?:want|need)(?: you)? to|let's|go ahead and) )*(stop|halt|cancel|kill|abort|end)\b(.*)$/;
const TAKEN_BACK =
  /\b(?:never mind|nevermind|forget it|forget that|scratch that|kidding|joking|let me (?:think|check|see)|(?<!\bno )(?:wait|hold on|hang on))\b|\b(?:no|nope|nah|no wait)$/;
const ASKED_POLITELY = /\b(?:can|could|would|will) you\b/;
// What may come after an order without changing it: closing words, then perhaps a new request.
// "No, the forecast", "oops" or "the other one" is neither, so the order no longer stands.
const AFTER_ORDER =
  /^(?:(?:yes|yeah|yep|um|uh|ok|okay|and|then|also|now|right now|immediately|please|thanks|thank you|do it) )*(?:$|(?:because|tell|show|read|give|start|open) )/;
const BEFORE_NAME =
  /^(?:(?:stop|cancel|the|that|this|my|our|work|working|running|building|doing|on) )+/;
// All that may follow a job in an order. Any other word means the sentence is about something else.
const AFTER_JOB =
  /^(?:jobs?|task|worker|run|build|goal|work|thread|one)?(?: ?\b(?:please|completely|now|right now|immediately|too|as well|for me|for now|then|thanks|thank you))*(?: ?\b(?:because|before|and (?:then )?(?:tell|show|read|give|start|open)) .*)?$/;
const NEGATED = /\b(?:don't|dont|do not|not|keep|leave)\b|\bnever\b(?! mind)/;
// From here on the words are about something else, so a later "sorry" corrects that and not the job.
const NEXT_REQUEST = /\b(?:because|before|and (?:then )?(?:tell|show|read|give|start|open))\b/;
const JOB_TARGET =
  /^(?:(?:(?:that|this|the|my|our|last|current|whole|running) )*(?:job|task|worker|run|build|goal|work)|(?:that|this) one)\b ?(.*)$/;
const DEICTIC_TARGET = /^(?:that|this|the last)\b/;

/** The last cancel order heard, or null. A later correction stays part of the target. */
function cancelOrder(utterance: string): { readonly verb: string; readonly target: string } | null {
  const raw = utterance.split(/(?<=[.?!|])\s+/);
  const sentences = raw.map(normalize);
  const at = sentences.findLastIndex((sentence) => CANCEL_ORDER.test(sentence));
  const match = sentences[at]?.match(CANCEL_ORDER);
  if (!match) return null;
  // "Stop the docs job? Let me think." repeats the question, it does not order anything.
  if (/\?\W{0,8}$/.test(raw[at] ?? "") && !ASKED_POLITELY.test(sentences[at] ?? "")) return null;
  const own = (match[2] ?? "").trim();
  const later = sentences
    .slice(at + 1)
    .filter((sentence) => sentence !== "")
    .join(" ");
  if (TAKEN_BACK.test(`${own} ${later}`.trim())) return null;
  const corrected = own !== "" && CORRECTION.test(later);
  const stands = corrected || AFTER_ORDER.test(later === "" ? "" : `${later} `);
  const target = corrected ? `${own} ${later}`.trim() : own;
  return { verb: match[1] ?? "", target: stands ? target : "" };
}

/**
 * Jobs an order names. The name comes first and nothing but a closing word follows it, so
 * "stop reading the forecast" names no job. "Docs and forecast" names both.
 */
function jobsOrdered(
  target: string,
  jobs: ReadonlyArray<VoiceJobView>,
): ReadonlyArray<VoiceJobView> {
  const words = target.replace(BEFORE_NAME, "").split(" ");
  const matches = jobs.flatMap((job) => {
    const label = soundWords(normalize(job.label).replace(BEFORE_NAME, ""));
    const end = words.findIndex((word) => !label.includes(SOUNDS_ALIKE[word] ?? word));
    const name = soundWords(words.slice(0, end < 0 ? words.length : end).join(" "));
    const rest = end < 0 ? "" : words.slice(end).join(" ");
    if (name.length === 0 || !AFTER_JOB.test(rest)) return [];
    const full = label.every((word) => name.includes(word));
    return full || name.some((word) => word.length >= 4) ? [{ job, full }] : [];
  });
  if (matches.length > 0) {
    const full = matches.filter((match) => match.full);
    return (full.length > 0 ? full : matches).map((match) => match.job);
  }
  const parts = target.split(/ (?:and|or|actually) /);
  if (parts.length === 1) return [];
  const named = parts.map((part) => jobsOrdered(part, jobs));
  return named.some((part) => part.length === 0) ? [] : [...new Set(named.flat())];
}

/** "That job" or "the last task", with nothing but a closing word after it. */
function isGenericJob(target: string): boolean {
  const after = target.match(JOB_TARGET)?.[1];
  return after !== undefined && AFTER_JOB.test(after);
}

/**
 * The target after a self-correction. It counts only when a job was ordered first: "stop docs,
 * sorry, forecast" corrects the job, but "stop, I meant the forecast" corrects the talk.
 */
function correctedTarget(target: string, jobs: ReadonlyArray<VoiceJobView>): string {
  const parts = target.split(SELF_CORRECTION).map((part) => part.trim());
  // Only a run of jobs is corrected, from the order up to the last correction.
  const ordered = parts.slice(0, -1).every((part, index) => {
    const named = part.replace(/(?: (?:no|oh|um|uh|or|actually)){1,3}$/, "");
    if (named === "") return index > 0;
    return (
      !NEXT_REQUEST.test(named) && (isGenericJob(named) || jobsOrdered(named, jobs).length > 0)
    );
  });
  return ordered ? lastCorrection(target) : "";
}

/**
 * "Stop talking" only silences speech, and a question cancels nothing. Cancelling needs a
 * sentence that is only an order: the cancel word, then one clear job (named, or the current
 * subject for "that job"). An unclear job gets one question, never a guessed cancel.
 */
export function classifyStopUtterance(
  utterance: string,
  state: {
    readonly speaking: boolean;
    readonly jobs: ReadonlyArray<VoiceJobView>;
    readonly subjectRequestId: string | null;
    /** An instruction is drafted but not yet committed to any worker. */
    readonly hasUncommittedDraft?: boolean;
  },
): VoiceStopIntent {
  const text = normalize(utterance);
  if (DISCARD.test(text)) {
    return state.hasUncommittedDraft === true ? { kind: "discard-draft" } : { kind: "none" };
  }
  const active = state.jobs.filter((job) => ACTIVE_STATES.has(job.state));
  if (STOP_SPEECH.test(text)) {
    if (state.speaking || active.length === 0) return { kind: "stop-speech" };
    if (text === "stop" || text === "stop it") {
      return { kind: "clarify-cancel", candidates: active.map((job) => job.requestId) };
    }
    return { kind: "stop-speech" };
  }
  if (SPEECH_ONLY.test(text) || CUT_OFF.test(text)) return { kind: "stop-speech" };
  const order = cancelOrder(utterance);
  if (state.speaking && BARGE_IN.test(text) && order === null) return { kind: "stop-speech" };
  if (order === null || NEGATED.test(text)) return { kind: "none" };
  if (classifyUtteranceMood(utterance) !== "command") return { kind: "none" };
  const target = correctedTarget(order.target, state.jobs);
  const named = jobsOrdered(target, active);
  if (named.length === 1 && named[0]) return { kind: "cancel-job", requestId: named[0].requestId };
  if (named.length > 1) {
    return { kind: "clarify-cancel", candidates: named.map((job) => job.requestId) };
  }
  if (!isGenericJob(target)) {
    const silences = state.speaking && /^(?:stop|halt)$/.test(order.verb);
    return { kind: silences ? "stop-speech" : "none" };
  }
  const subject = active.find((job) => job.requestId === state.subjectRequestId);
  if (subject && DEICTIC_TARGET.test(target))
    return { kind: "cancel-job", requestId: subject.requestId };
  if (active.length === 1 && active[0]) {
    return { kind: "cancel-job", requestId: active[0].requestId };
  }
  return { kind: "clarify-cancel", candidates: active.map((job) => job.requestId) };
}

export type VoiceCallControl =
  | "navigate"
  | "next-approval"
  | "start-call-here"
  | "transfer-call"
  | "focus-call"
  | "resume-everything"
  | "make-goal";

const NEGATED_CONTROL = /\b(?:don't|dont|do not|never|not|cannot|can't|won't|no need to|without)\b/;
const CANCELLED = /\b(?:never mind|nevermind|forget it|forget that|scratch that|cancel that)\b/;
// Talking about an action, or taking it back, is not asking for it.
const NOT_A_REQUEST =
  /^(?:(?:ok|okay|so|and|please) )*(?:(?:tell me|show me|explain) (?:how|why|when|what|whether)|i'll|i will|i'm going to|i was going to|i told|remind me|we could|i might|i may|i think|i should|maybe|we'll|we should)\b|\blater$|\b(?:no|nope|nah)$/;
const CORRECTION = /\b(?:actually|i mean|i meant|instead|rather|no wait|wait no|sorry)\b/;
const CAPABILITY =
  /\b(?:yet|feature|supported|possible|able to|is there a way|do we have|does it|can we|can i|is that)\b/;
// #36: keeping the current call open adds a call; it never transfers one.
const ADD_CALL =
  /\bstart (?:a|another|a second|a new|my|the) (?:new |second )?call\b|\b(?:another|a second|second|new) call\b|\bring (?:this|the) thread\b|\b(?:keep|leave) (?:both|both calls|the main call|the other call|my call|the first call)(?: calls)? open\b/;
const TRANSFER_CALL =
  /\b(?:move|transfer|shift) (?:my |this |the |our )?(?:one |current |live )?call\b|\breplace (?:the |my |this )?(?:current )?call\b/;
const FOCUS_CALL =
  /\b(?:switch|go back|back|return|put me back on|resume|focus)\b(?: [a-z0-9']+){0,5} call\b|\bswitch the (?:mic|microphone)\b/;

function matchCallControl(text: string): VoiceCallControl | null {
  if (/\b(?:back to|resume|return to) everything\b/.test(text)) return "resume-everything";
  if (ADD_CALL.test(text)) return "start-call-here";
  if (TRANSFER_CALL.test(text)) return "transfer-call";
  if (FOCUS_CALL.test(text)) return "focus-call";
  if (
    /\b(?:make|turn) (?:that|this|it) (?:into )?a goal\b|\b(?:start|create|launch|set up) a (?:new )?goal\b/.test(
      text,
    )
  ) {
    return "make-goal";
  }
  if (/\b(?:next|first) (?:approval|request|pending)\b|\bfirst pending\b/.test(text)) {
    return "next-approval";
  }
  if (/\btake me to\b|^(?:please )?(?:go to|show me|open)\b|\bonto my screen\b/.test(text)) {
    return "navigate";
  }
  return null;
}

/**
 * Phrases with a fixed meaning. Guards run first and any doubt returns null: quiet or
 * unfinished turns, negation, "never mind", questions about capability, described wishes.
 * After a correction only the corrected words count. Navigation changes the screen only.
 */
export function classifyCallControl(utterance: string): VoiceCallControl | null {
  if (isHoldOrUnfinished(utterance)) return null;
  const text = normalize(utterance);
  if (NEGATED_CONTROL.test(text) || CANCELLED.test(text) || NOT_A_REQUEST.test(text)) return null;
  const mood = classifyUtteranceMood(utterance);
  if (mood !== "command") return null;
  if (CORRECTION.test(text)) {
    const corrected = text.split(CORRECTION).pop()?.trim() ?? "";
    if (corrected.length === 0 || isHoldOrUnfinished(corrected)) return null;
    return matchCallControl(corrected);
  }
  return matchCallControl(text);
}

export type VoiceCallMoveTarget =
  | { readonly kind: "everything" }
  | { readonly kind: "screen" }
  | { readonly kind: "named"; readonly name: string };

const SCREEN_TARGET =
  /^(?:here|this|this one|current|current one|(?:thread|one) on (?:my )?screen)$/;

// The whole sentence is the command. "Go back to everything we said about the lamps" and "resume
// everything" are requests for the thread, and it must still get them.
const BACK_TO_EVERYTHING =
  /^(?:(?:ok|okay|so|and|now|please|hey|let's|lets|can|could|you|i|want|to|take|bring|move|transfer|put|switch|get|go|come|me|us|this|the|my|call) )*(?:back|return) to everything(?: (?:thread|chat|call|now|please|then|thanks))*$/;

/**
 * Where a spoken "move this call to …" or "back to Everything" sends the call, after the same
 * guards as `classifyCallControl`. Null when it is not one, or names no target.
 */
export function callMoveTarget(utterance: string): VoiceCallMoveTarget | null {
  const control = classifyCallControl(utterance);
  if (control !== "transfer-call" && control !== "resume-everything") return null;
  const normalized = normalize(utterance);
  const text = CORRECTION.test(normalized)
    ? (normalized.split(CORRECTION).pop()?.trim() ?? "")
    : normalized;
  if (control === "resume-everything") {
    return BACK_TO_EVERYTHING.test(text) ? { kind: "everything" } : null;
  }
  const match = TRANSFER_CALL.exec(text);
  if (!match) return null;
  const target = text
    .slice(match.index + match[0].length)
    .trim()
    .replace(/^with a (?:new )?call\b/, "")
    .trim()
    .replace(/^(?:over|across)\b/, "")
    .trim()
    .replace(/^(?:to|into|onto|for)\b/, "")
    .trim()
    .replace(/^the\b/, "")
    .trim()
    .replace(/\b(?:please|now|right now)$/, "")
    .trim()
    .replace(/\b(?:thread|chat)$/, "")
    .trim();
  if (target.length === 0) return null;
  if (target === "everything") return { kind: "everything" };
  return SCREEN_TARGET.test(target) ? { kind: "screen" } : { kind: "named", name: target };
}

const BACK_PREFIX =
  /^(?:(?:ok|okay|so|and|now|hey|please|just|can you|could you|would you|will you|let's|lets|i want to|i'd like to|i wanna) )*/;
const BACK_SUFFIX = /(?: (?:please|now|right now|for me|thanks|thank you))*$/;
const GO_BACK_PHRASE = new RegExp(
  `${BACK_PREFIX.source}(?:(?:go|take (?:me|us)|bring (?:me|us)|put (?:me|us)|switch|jump|flip|head|return) back(?: to (?:(?:the )?(?:previous|prior|last|earlier) (?:thread|screen|chat|view|page|one)|(?:the )?(?:thread|screen|chat|view|page|one) (?:i|we) (?:was|were)(?: just)?(?: (?:looking at|on|viewing|reading))?|(?:where|what) (?:i|we) (?:was|were)(?: just)?(?: (?:looking at|on|viewing|reading))?))?|(?:back|return) to (?:(?:the )?(?:previous|prior|last|earlier) (?:thread|screen|chat|view|page|one)|(?:the )?(?:thread|screen|chat|view|page|one) (?:i|we) (?:was|were)(?: just)?(?: (?:looking at|on|viewing|reading))?|(?:where|what) (?:i|we) (?:was|were)(?: just)?(?: (?:looking at|on|viewing|reading))?)|(?:(?:go to|open(?: up)?|show me|switch to|bring up|pull up|take me to) )?(?:the )?(?:previous|prior|last|earlier) (?:thread|screen|chat|view|page)|(?:go to|open(?: up)?|show me|switch to|bring up|pull up|take me to) (?:the )?(?:thread|screen|chat|view|page|one) (?:i|we) (?:was|were)(?: just)? (?:looking at|on|viewing|reading))${BACK_SUFFIX.source}`,
);

/**
 * True when the whole utterance is an unambiguous command to return to the previously viewed
 * thread or screen ("go back", "take me back", "take me back to the thread I was looking at",
 * "previous thread"). Never hijacks "back to Everything", named threads, or phrases like
 * "push back on that", "ask back", or "roll back".
 */
export function isGoBackCommand(utterance: string): boolean {
  if (isHoldOrUnfinished(utterance)) return false;
  const normalized = normalize(utterance);
  const text = CORRECTION.test(normalized)
    ? (normalized.split(CORRECTION).pop()?.trim() ?? "")
    : normalized;
  if (
    text.length === 0 ||
    NEGATED_CONTROL.test(text) ||
    CANCELLED.test(text) ||
    NOT_A_REQUEST.test(text) ||
    CAPABILITY.test(text)
  ) {
    return false;
  }
  if (classifyUtteranceMood(utterance) !== "command") return false;
  const control = matchCallControl(text);
  if (control !== null && control !== "navigate") return false;
  return GO_BACK_PHRASE.test(text);
}

const OPEN_THREAD =
  /^(?:(?:ok|okay|so|and|now|hey|please|can you|could you|would you|will you|let's|lets|i want to|i'd like to|i wanna) )*(take me (?:over |back )?to|go (?:over |back )?to|show me|open(?: up)?|bring up|pull up|jump to)\b/;

/**
 * The thread name in a spoken "take me to / open / show me <name>", which changes the screen only.
 * The whole sentence must be the request: a sentence that only mentions a thread opens nothing.
 * `partOfTitle`: part of a longer title counts only after "take me to" or with "thread": "show me
 * the porch light" and "go to the next step" ask about a thing, not a thread.
 */
export function openThreadTarget(
  utterance: string,
): { readonly name: string; readonly partOfTitle: boolean } | null {
  if (isHoldOrUnfinished(utterance) || isGoBackCommand(utterance)) return null;
  const normalized = normalize(utterance);
  const text = CORRECTION.test(normalized)
    ? (normalized.split(CORRECTION).pop()?.trim() ?? "")
    : normalized;
  if (
    text.length === 0 ||
    NEGATED_CONTROL.test(text) ||
    CANCELLED.test(text) ||
    NOT_A_REQUEST.test(text) ||
    CAPABILITY.test(text)
  ) {
    return null;
  }
  const control = matchCallControl(text);
  if (control !== null && control !== "navigate") return null;
  const match = OPEN_THREAD.exec(text);
  if (!match) return null;
  const rest = text.slice(match[0].length);
  const partOfTitle = /^take\b/.test(match[1] ?? "") || /\b(?:thread|chat)\b/.test(rest);
  const name = rest
    .trim()
    .replace(/^(?:the|my|our)\b/, "")
    .trim()
    .replace(/\b(?:please|now|right now|for me|thanks|thank you)$/, "")
    .trim()
    .replace(/\b(?:thread|chat)$/, "")
    .trim();
  return name.length > 0 ? { name, partOfTitle } : null;
}

export type TriageSnoozePreset = "1h" | "tomorrow" | "later" | "indefinite";

export type VoiceTriageIntent =
  | { readonly kind: "open-tasks" }
  | { readonly kind: "start-triage" }
  | { readonly kind: "next-task" }
  | { readonly kind: "prev-task" }
  | { readonly kind: "skip-task" }
  | { readonly kind: "snooze-task"; readonly preset: TriageSnoozePreset }
  | { readonly kind: "open-proof" };

const TRIAGE_PREFIX =
  /^(?:(?:ok|okay|alright|hey|please|just|can you|could you|would you|will you|let's|lets|i want to|i'd like to|i wanna) )*/;
const TRIAGE_SUFFIX = /(?: (?:please|now|right now|for me|thanks|thank you))*$/;
const TRIAGE_MULTI_SENTENCE = /[.!?;|]\s*\S/;
const TRIAGE_MULTI_CLAUSE =
  /\b(?:and|but|then|because|while|after|before|unless|if|when|also|plus|except|or)\b/;
const TRIAGE_NOT_A_REQUEST =
  /^(?:(?:ok|okay|so|and|please) )*(?:(?:tell me|show me|explain) (?:how|why|when|what|whether)|i'll|i will|i'm going to|i was going to|i told|remind me|we could|i might|i may|i think|i should|maybe|we'll|we should)\b|\b(?:no|nope|nah)$/;
const TRIAGE_QUESTION_WORD =
  /^(?:(?:ok|okay|hey) )*(?:what|what's|whats|why|when|where|who|which|how|is|are|am|was|were|do|does|did|should|shall|have|has)\b/;
const TRIAGE_NEGATED =
  /\b(?:don't|dont|do not|never|not|cannot|can't|won't|no need to|without|no more)\b/;

const triagePattern = (body: string) =>
  new RegExp(`${TRIAGE_PREFIX.source}(?:${body})${TRIAGE_SUFFIX.source}`);

const TRIAGE_OPEN_TASKS = triagePattern(
  "(?:open(?: up)?|show(?: me)?|go to|take me to|bring up|pull up|view) (?:(?:my|the) )?(?:tasks(?: (?:rail|panel|list|view|page))?|task list)",
);
const TRIAGE_START_TRIAGE = triagePattern(
  "walk(?: me)? through (?:(?:my|the) )?tasks|(?:(?:open|show(?: me)?|take me to|go to|start(?: with)?) )?(?:the )?(?:highest|top|first) priority task|(?:start|begin) (?:(?:task|guided) )?triage|triage (?:(?:my|the) )?tasks|go through (?:(?:my|the) )?tasks",
);
const TRIAGE_NEXT_TASK = triagePattern(
  "(?:(?:go to|move to|show(?: me)?|open) )?(?:the )?(?:next (?:task|one|card|item|approval|request|pending(?: (?:task|approval|request))?)|first (?:approval|request|pending(?: (?:task|approval|request))?))",
);
const TRIAGE_PREV_TASK = triagePattern(
  "(?:(?:go(?: back)? to|back to|move(?: back)? to|show(?: me)?|open) )?(?:the )?(?:(?:previous|prior|last) (?:task|card|approval)|(?:previous|prior) one)",
);
const TRIAGE_SKIP_TASK = triagePattern(
  "skip(?: (?:this|that|it|this one|that one|this task|that task|the task|this card|card|task))?(?: for now)?|pass(?: on (?:this|this one|that|it))?(?: for now)?",
);
const SNOOZE_OBJ =
  "(?: (?:this|that|it|this one|that one|this task|that task|this card|card|task))?";
const TRIAGE_SNOOZE_1H = triagePattern(
  `snooze${SNOOZE_OBJ} (?:for )?(?:an|1|one) hour|snooze${SNOOZE_OBJ} (?:for )?60 minutes`,
);
const TRIAGE_SNOOZE_TOMORROW = triagePattern(
  `snooze${SNOOZE_OBJ} (?:until|til|till|to|for) tomorrow(?: morning)?`,
);
const TRIAGE_SNOOZE_INDEFINITE = triagePattern(
  `snooze${SNOOZE_OBJ} (?:indefinitely|forever|until i ask)`,
);
const TRIAGE_SNOOZE_LATER = triagePattern(`snooze${SNOOZE_OBJ}(?: (?:for )?later)?`);
const TRIAGE_OPEN_PROOF = triagePattern(
  "(?:open(?: up)?|show(?: me)?|go to|bring up|pull up|view) (?:the )?(?:design area|proof|before and after)",
);

/**
 * Deterministic zero-LLM classifier for instant local navigation and guided triage commands.
 * Strict guards reject holds, negations, questions, corrections, and multi-clause utterances so
 * anything nuanced passes straight through to Call Helper.
 */
export function classifyTriageIntent(utterance: string): VoiceTriageIntent | null {
  const trimmed = utterance.trim();
  if (trimmed.length === 0 || isHoldOrUnfinished(trimmed)) return null;
  if (TRIAGE_MULTI_SENTENCE.test(trimmed)) return null;
  const text = normalize(trimmed);
  if (
    text.length === 0 ||
    TRIAGE_NEGATED.test(text) ||
    CANCELLED.test(text) ||
    TRIAGE_NOT_A_REQUEST.test(text) ||
    CAPABILITY.test(text) ||
    CORRECTION.test(text) ||
    TRIAGE_QUESTION_WORD.test(text)
  ) {
    return null;
  }
  const clauseCheck = text.replace(/\bbefore and after\b/g, "comparison");
  if (TRIAGE_MULTI_CLAUSE.test(clauseCheck)) return null;
  if (classifyUtteranceMood(trimmed) !== "command") return null;

  if (TRIAGE_OPEN_TASKS.test(text)) return { kind: "open-tasks" };
  if (TRIAGE_START_TRIAGE.test(text)) return { kind: "start-triage" };
  if (TRIAGE_NEXT_TASK.test(text)) return { kind: "next-task" };
  if (TRIAGE_PREV_TASK.test(text)) return { kind: "prev-task" };
  if (TRIAGE_SKIP_TASK.test(text)) return { kind: "skip-task" };
  if (TRIAGE_SNOOZE_1H.test(text)) return { kind: "snooze-task", preset: "1h" };
  if (TRIAGE_SNOOZE_TOMORROW.test(text)) return { kind: "snooze-task", preset: "tomorrow" };
  if (TRIAGE_SNOOZE_INDEFINITE.test(text)) return { kind: "snooze-task", preset: "indefinite" };
  if (TRIAGE_SNOOZE_LATER.test(text)) return { kind: "snooze-task", preset: "later" };
  if (TRIAGE_OPEN_PROOF.test(text)) return { kind: "open-proof" };
  return null;
}

export interface VoiceControlPort {
  readonly apply: (control: VoiceCallControl) => void;
}

/** The one door from words to a call control effect: at most one effect, only after the guards. */
export function applyVoiceCallControl(
  utterance: string,
  port: VoiceControlPort,
): VoiceCallControl | null {
  const control = classifyCallControl(utterance);
  if (control !== null) port.apply(control);
  return control;
}

export type VoiceTarget =
  | { readonly kind: "screen-thread"; readonly threadId: string }
  | { readonly kind: "job"; readonly requestId: string }
  | { readonly kind: "clarify"; readonly candidates: ReadonlyArray<string> }
  | { readonly kind: "none" };

/** "This thread" follows the screen, "that job" the last clear subject, a name its one match. */
export function resolveVoiceTarget(
  phrase: string,
  state: {
    readonly screenThreadId: string | null;
    readonly subjectRequestId: string | null;
    readonly jobs: ReadonlyArray<VoiceJobView>;
  },
): VoiceTarget {
  const text = normalize(phrase);
  if (/\b(?:this|the current) thread\b|\bhere\b/.test(text)) {
    return state.screenThreadId === null
      ? { kind: "none" }
      : { kind: "screen-thread", threadId: state.screenThreadId };
  }
  const named = jobsNamedIn(text, state.jobs);
  if (named.length === 1 && named[0]) return { kind: "job", requestId: named[0].requestId };
  if (named.length > 1) return { kind: "clarify", candidates: named.map((job) => job.requestId) };
  if (/\b(?:that|it|this one|him|her|them)\b/.test(text)) {
    return state.subjectRequestId === null
      ? { kind: "clarify", candidates: state.jobs.map((job) => job.requestId) }
      : { kind: "job", requestId: state.subjectRequestId };
  }
  return { kind: "none" };
}

export type VoiceSubjectSignal =
  | { readonly kind: "user-named"; readonly subject: VoiceSubject }
  | {
      readonly kind: "result-played";
      readonly requestId: string;
      readonly playback: "full" | "cut-off" | "silent";
    }
  | { readonly kind: "screen-changed"; readonly threadId: string | null };

/**
 * The subject moves only when the user names something. A result that arrived, played fully,
 * was cut off or only badged proves the user heard at most, never that they changed topic.
 */
export function nextVoiceSubject(
  current: VoiceSubject | null,
  signal: VoiceSubjectSignal,
): VoiceSubject | null {
  return signal.kind === "user-named" ? signal.subject : current;
}

export type VoiceUtteranceMood = "question" | "conditional" | "description" | "command";

const WISH =
  /^(?:it|this|that|there|they|you) (?:should|could|would|needs? to|ought to|must)\b|^i (?:want|wish|would like|'d like) (?:it|this|that|there|a way|to be able)\b/;
const POLITE_COMMAND = /^(?:(?:no|ok|okay|so|and|please) )*(?:can|could|would|will) you\b/;
const QUESTION_START =
  /^(?:(?:and|so|but|ok|okay) )*(?:what|why|when|where|who|which|how|is|are|am|was|were|do|does|did|can|could|has|have|will|would|should|shall)\b/;

/**
 * Only a command may cause side effects. A question gets an answer, a conditional gets a state
 * check first, and a described wish ("it should be easy to...") is noted, never acted on.
 */
export function classifyUtteranceMood(utterance: string): VoiceUtteranceMood {
  const sentences = utterance
    .split(/(?<=[.?!|])\s*/)
    .map((sentence) => ({ raw: sentence.trim(), text: normalize(sentence) }))
    .filter((sentence) => sentence.text.length > 0);
  if (sentences.some((sentence) => /\bif\b/.test(sentence.text))) return "conditional";
  if (sentences.some((sentence) => WISH.test(sentence.text))) return "description";
  const last = sentences[sentences.length - 1];
  if (!last) return "command";
  if (POLITE_COMMAND.test(last.text)) return CAPABILITY.test(last.text) ? "question" : "command";
  if (last.raw.endsWith("?") || QUESTION_START.test(last.text)) return "question";
  return "command";
}

/** A brief "on it" helps only before slow work, and never twice. */
export function shouldAcknowledge(input: {
  readonly utteranceKind: "request" | "short-reply" | "hold";
  readonly expectSlow: boolean;
  readonly acknowledgementPlayed: boolean;
}): boolean {
  return input.utteranceKind === "request" && input.expectSlow && !input.acknowledgementPlayed;
}

const VOICE_LONG_WAIT_MS = 20_000;

/** At most one progress line per wait, only when it is accurate and nobody is talking. */
export function decideProgressLine(input: {
  readonly waitStartedAt: string;
  readonly now: string;
  readonly progressLinesSpoken: number;
  readonly userSpeaking: boolean;
  readonly assistantSpeaking: boolean;
  readonly hasNewAccurateStatus: boolean;
  readonly longWaitMs?: number;
}): "progress" | "silent" {
  const waited = Date.parse(input.now) - Date.parse(input.waitStartedAt);
  if (
    input.progressLinesSpoken > 0 ||
    input.userSpeaking ||
    input.assistantSpeaking ||
    !input.hasNewAccurateStatus ||
    waited < (input.longWaitMs ?? VOICE_LONG_WAIT_MS)
  ) {
    return "silent";
  }
  return "progress";
}

export type VoiceReplyViolation =
  | "too-long"
  | "link"
  | "code-or-path"
  | "list-or-table"
  | "claims-start-without-receipt"
  | "claims-goal-without-verified-receipt"
  | "claims-watch-without-receipt"
  | "claims-approval"
  | "private-reasoning";

const START_CLAIM =
  /\b(?:i(?:'ve| have)? (?:started|launched|kicked off|sent|queued)|it'?s (?:now )?running|(?:is|has been|was) (?:started|launched|kicked off))\b/;
const GOAL_CLAIM =
  /\b(?:goal (?:is|has been|was) (?:set|started|created|launched|running)|(?:set|created|started) (?:the|a|your) goal)\b/;
const WATCH_CLAIM =
  /\b(?:i'll|i will|i'm going to) (?:keep an eye|let you know|watch|monitor|tell you when)|\bi'm (?:watching|monitoring|tracking)\b/;
const APPROVAL_CLAIM =
  /\b(?:i(?:'ve| have)? (?:approved|confirmed|accepted|granted|allowed)|approved (?:it|that|this) for you)\b/;

/**
 * Checks one spoken reply against the receipts this turn's own action calls returned. A start
 * claim needs a task receipt or a verified goal receipt; an unverified goal proves nothing.
 */
export function auditSpokenReply(
  reply: string,
  turn: { readonly receipts: ReadonlyArray<VoiceJobReceipt> },
): ReadonlyArray<VoiceReplyViolation> {
  if (isSilentReply(reply)) return [];
  const violations: VoiceReplyViolation[] = [];
  const raw = reply.trim();
  const text = normalize(raw);
  const words = text.length === 0 ? 0 : text.split(" ").length;
  const sentences = raw.split(/[.!?]+(?:\s|$)/).filter((part) => part.trim().length > 0).length;
  if (words > VOICE_REPLY_MAX_WORDS || sentences > VOICE_REPLY_MAX_SENTENCES) {
    violations.push("too-long");
  }
  if (/https?:\/\/|\bwww\./i.test(raw)) violations.push("link");
  if (/```|`[^`]+`|(?:^|\s)[\w.-]+\/[\w./-]+\.[a-z]{1,5}\b/i.test(raw)) {
    violations.push("code-or-path");
  }
  if (/^\s*(?:[-*•]|\d+[.)])\s/m.test(raw) || /\|.*\|/.test(raw)) violations.push("list-or-table");
  const verifiedGoal = turn.receipts.some(
    (receipt) => receipt.kind === "goal" && receipt.objectiveVerified && receipt.statusVerified,
  );
  const started = verifiedGoal || turn.receipts.some((receipt) => receipt.kind === "task");
  if (START_CLAIM.test(text) && !started) violations.push("claims-start-without-receipt");
  if (GOAL_CLAIM.test(text) && !verifiedGoal) {
    violations.push("claims-goal-without-verified-receipt");
  }
  if (WATCH_CLAIM.test(text) && !turn.receipts.some((receipt) => receipt.kind === "watch")) {
    violations.push("claims-watch-without-receipt");
  }
  if (APPROVAL_CLAIM.test(text)) violations.push("claims-approval");
  if (/<\/?thinking>|^(?:thinking|reasoning)\s*:/i.test(raw)) violations.push("private-reasoning");
  return violations;
}

export interface VoiceApprovalEvidence {
  readonly source: "user-speech" | "user-tap" | "assistant" | "agent" | "tool" | "background";
  readonly confirmationId: string;
  /** The confirmation still open on the trusted side, or null if none is open. */
  readonly openConfirmationId: string | null;
  /** Speech only: the user heard the whole confirmation question before answering. */
  readonly questionFullyHeard?: boolean;
  readonly utterance?: string;
}

export type VoiceApprovalDecision =
  | { readonly approved: true }
  | {
      readonly approved: false;
      readonly reason: "not-from-user" | "not-open" | "question-not-heard" | "not-explicit";
    };

// The whole utterance must be the approval itself: no question, negation or extra clause.
const EXPLICIT_APPROVAL =
  /^(?:(?:yes|yeah|yep|ok|okay|sure) )*(?:i )?(?:approve|confirm|go ahead and (?:approve|confirm))(?: (?:it|that|this|the request))?(?: please)?$/;

/**
 * Only the user approves: a tap, or speech that explicitly says approve or confirm after the
 * whole question was heard. Model, agent, tool and background text never count, nor a bare yes.
 */
export function isHumanApproval(evidence: VoiceApprovalEvidence): VoiceApprovalDecision {
  if (evidence.source !== "user-speech" && evidence.source !== "user-tap") {
    return { approved: false, reason: "not-from-user" };
  }
  if (
    evidence.openConfirmationId === null ||
    evidence.openConfirmationId !== evidence.confirmationId
  ) {
    return { approved: false, reason: "not-open" };
  }
  if (evidence.source === "user-tap") return { approved: true };
  if (evidence.questionFullyHeard !== true)
    return { approved: false, reason: "question-not-heard" };
  const raw = (evidence.utterance ?? "").trim();
  if (raw.endsWith("?") || !EXPLICIT_APPROVAL.test(normalize(raw))) {
    return { approved: false, reason: "not-explicit" };
  }
  return { approved: true };
}

const VOICE_ONLY_TEXT: ReadonlyArray<string> = [
  BRIEF_VOICE_TEXT_HINT,
  CONCISE_VOICE_TEXT_HINT,
  DIRECT_AUDIO_BRIEF_PROMPT,
  DIRECT_AUDIO_CONCISE_PROMPT,
  DIRECT_AUDIO_PLAIN_PROMPT,
  VOICE_INSTRUCTIONS_VERSION,
  "[Voice call",
  "<call-state",
  "<data",
];

/**
 * The native goal objective is the user's words and nothing else. Throws when voice prompt
 * text leaked in, so a wiring bug fails loudly instead of storing a polluted goal.
 */
export function goalObjectiveForLaunch(objective: string): string {
  const trimmed = objective.trim();
  if (trimmed.length === 0) throw new Error("A goal needs an objective.");
  if (VOICE_ONLY_TEXT.some((fragment) => trimmed.includes(fragment))) {
    throw new Error("Voice prompt text must not be part of a goal objective.");
  }
  return trimmed;
}
