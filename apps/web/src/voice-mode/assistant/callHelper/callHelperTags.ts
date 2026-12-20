// Fork-only: reads the call helper's curly tags, as the Call Lab does. The server hands back the
// model's own text, so a later change to these rules needs no new server.
import { isQuestion } from "./callHelperWords";

/** "hard": stop the thread now, then send. "soft": send; it reads the words at its next chance. */
export type Steer = "hard" | "soft";

export type HelperTag =
  | {
      readonly kind: "work-in";
      readonly thread: string;
      readonly ref: string;
      readonly steer?: Steer;
    }
  | { readonly kind: "work-new"; readonly ref: string; readonly under?: string }
  | {
      readonly kind: "work-same";
      readonly ref: string;
      readonly text?: string;
      readonly steer?: Steer;
    }
  | {
      readonly kind: "stop" | "resume" | "open" | "open-task" | "later";
      readonly ref: string;
    }
  | { readonly kind: "card-note"; readonly text: string }
  | {
      readonly kind:
        | "ask"
        | "hold"
        | "silent"
        | "quiet"
        | "back"
        | "triage-start"
        | "next-task"
        | "skip-task";
    };

const Q = String.raw`["“]([^"”]*)["”]`;
const id = (s: string | undefined) => (s ?? "").toUpperCase();
const text = (s: string | undefined) => (s ?? "").trim();
/** An optional last word: "hard" or "soft" steer. Any other word is read and ignored. */
const LAST = String.raw`(?:\s+([a-z]+))?`;
const steerOf = (s: string | undefined): { readonly steer?: Steer } => {
  const word = (s ?? "").toLowerCase();
  return word === "hard" || word === "soft" ? { steer: word } : {};
};

const FORMS: ReadonlyArray<readonly [RegExp, (m: RegExpExecArray) => HelperTag]> = [
  [
    new RegExp(String.raw`^work\s+in\s+${Q}\s+${Q}${LAST}$`, "i"),
    (m) => ({ kind: "work-in", thread: text(m[1]), ref: text(m[2]), ...steerOf(m[3]) }),
  ],
  [
    new RegExp(String.raw`^work\s+new\s+${Q}(?:\s+under\s+(R\d+))?$`, "i"),
    (m) => ({ kind: "work-new", ref: text(m[1]), ...(m[2] ? { under: id(m[2]) } : {}) }),
  ],
  [/^work\s+new\s+([^"“”{}]+?)$/i, (m) => ({ kind: "work-new", ref: text(m[1]) })],
  [
    new RegExp(String.raw`^work\s+same\s+(R\d+)\s+${Q}${LAST}$`, "i"),
    (m) => ({ kind: "work-same", ref: id(m[1]), text: text(m[2]), ...steerOf(m[3]) }),
  ],
  [
    new RegExp(String.raw`^work\s+same\s+(R\d+)${LAST}$`, "i"),
    (m) => ({ kind: "work-same", ref: id(m[1]), ...steerOf(m[2]) }),
  ],
  [/^stop\s+(R\d+)$/i, (m) => ({ kind: "stop", ref: id(m[1]) })],
  [/^resume\s+(R\d+)$/i, (m) => ({ kind: "resume", ref: id(m[1]) })],
  [/^later\s+(R\d+)$/i, (m) => ({ kind: "later", ref: id(m[1]) })],
  [
    new RegExp(String.raw`^open-task\s+${Q}$`, "i"),
    (m) => ({ kind: "open-task", ref: text(m[1]) }),
  ],
  [/^open-task\s+([^"“”{}]+?)$/i, (m) => ({ kind: "open-task", ref: text(m[1]) })],
  [
    new RegExp(String.raw`^card-note\s+${Q}$`, "i"),
    (m) => ({ kind: "card-note", text: text(m[1]) }),
  ],
  [new RegExp(String.raw`^open\s+${Q}$`, "i"), (m) => ({ kind: "open", ref: text(m[1]) })],
  [/^open\s+([^"“”{}]+?)$/i, (m) => ({ kind: "open", ref: text(m[1]) })],
  [
    /^(ask|hold|silent|quiet|back|triage-start|next-task|skip-task)$/i,
    (m) => ({
      kind: (m[1] ?? "").toLowerCase() as
        | "ask"
        | "hold"
        | "silent"
        | "quiet"
        | "back"
        | "triage-start"
        | "next-task"
        | "skip-task",
    }),
  ],
];

/** Every action tag in `raw`, in order. News tags are read by `readNewsTags`. */
export function readTags(raw: string): HelperTag[] {
  const tags: HelperTag[] = [];
  for (const m of raw.matchAll(/\{\s*([^{}]*?)\s*\}/g)) {
    for (const [re, make] of FORMS) {
      const hit = re.exec(m[1] ?? "");
      if (hit) {
        tags.push(make(hit));
        break;
      }
    }
  }
  return tags;
}

export interface NewsTags {
  readonly told: string[];
  readonly asks: string[];
  readonly answers: Array<{ readonly req: string; readonly text: string }>;
  readonly reads: string[];
  later: boolean;
}

const ids = (s: string | undefined) => (s?.match(/R\d+/gi) ?? []).map(id);

/** `{told R2}`, `{ask R2 R3}`, `{answer R2 "…"}`, `{read R2}` and `{later}`. */
export function readNewsTags(raw: string): NewsTags {
  const out: NewsTags = { told: [], asks: [], answers: [], reads: [], later: false };
  for (const m of raw.matchAll(/\{\s*([^{}]*?)\s*\}/g)) {
    const t = m[1] ?? "";
    let x: RegExpExecArray | null;
    if ((x = /^told\s+((?:R\d+[\s,]*)+)$/i.exec(t))) out.told.push(...ids(x[1]));
    else if ((x = /^ask\s+((?:R\d+[\s,]*)+)$/i.exec(t))) out.asks.push(...ids(x[1]));
    else if ((x = /^answer\s+(R\d+)\s+["“]([^"”]*)["”]$/i.exec(t)))
      out.answers.push({ req: id(x[1]), text: x[2] ?? "" });
    else if ((x = /^read\s+(R\d+)$/i.exec(t))) out.reads.push(id(x[1]));
    else if (/^later$/i.test(t)) out.later = true;
  }
  return out;
}

/** The words to say: the reply without its tags. */
export const spokenPart = (raw: string) =>
  raw
    .replace(/\{[^}]*\}/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Past this many words a reply is not speech: it keeps its tags and says its first sentence. */
export const SPOKEN_WORD_LIMIT = 60;
/** Higher limit when the user asks for an eyes-free readout of a waiting task or its options. */
export const TASK_READOUT_WORD_LIMIT = 150;

const TASK_READOUT_ASK =
  /\b(?:options?|choices?|alternatives?|visuals?|pictures?|images?|screenshots?|mockups?|rendered\s+pages?|what(?:'s|\s+is|\s+are|\s+does|\s+do)\s+(?:it|that|this|they|the\s+(?:task|card|thread|question|one)|[a-z]+(?:\s+[a-z]+){0,2})\s+(?:asking|need(?:ing)?|want(?:ing)?|saying|waiting\s+(?:on|for))|what(?:'s|\s+is)\s+(?:waiting|in\s+tasks|the\s+(?:task|question|card|choice|decision))|read\s+(?:it|that|this|them|the\s+(?:task|card|question|options?|choices?))(?:\s+(?:out|aloud|to\s+me))?|walk\s+me\s+through|tell\s+me\s+(?:about\s+the\s+(?:task|card|question)|what\s+it(?:'s|\s+is)\s+asking|what\s+it\s+needs)|give\s+me\s+the\s+details|explain\s+the\s+(?:task|card|question|options?|choices?)|any\s+(?:visuals?|pictures?|images?|screenshots?|mockups?)|does\s+it\s+have\s+(?:any\s+)?(?:visuals?|pictures?|images?|screenshots?|mockups?|a\s+page|pages?))\b/i;

/** True when the user's words ask what a waiting task needs, what its options/visuals are, or to read it out. */
export function isTaskReadoutAsk(utterance: string): boolean {
  const normalized = utterance
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 && TASK_READOUT_ASK.test(normalized);
}

const ASK_TO_SEE =
  /\b(?:open|show|take (?:me|us)|bring (?:me|us)|(?:bring|pull) (?:(?:it|that(?: one)?) )?up|go (?:back to|(?:over )?there)|(?:go|switch|jump) (?:over )?to|let me see|can i see|look at|navigate to|head to|send (?:me|us) to|put (?:me|us) (?:on|in))\b/i;
const NEGATED_OPEN_GUARD = new RegExp(
  String.raw`\b(?:don['’]?t|never|(?<!why )not)(?: (?:please|just|ever|want to))? (?:${ASK_TO_SEE.source}|review|triage)\b`,
  "i",
);
const TASK_REVIEW_ASK =
  /\b(?:review|triage|highest[- ]leverage|most urgent|top priority|blocking|waiting (?:task|card|decision|one)|decision card|tasks? queue)\b/i;
const TOP_TASK_REF =
  /\b(?:highest|most|top|biggest|first|next|best|urgent|important|leverage|priority|blocking)\b/i;
const ASK_TRIAGE_START =
  /\b(?:start|begin|run|open|do|enter)\s+(?:guided\s+)?triage\b|\b(?:triage|walk\s+(?:(?:me|us)\s+)?through|go\s+through|work\s+through)\s+(?:the\s+|my\s+)?(?:waiting\s+)?(?:tasks?|cards?|decisions?|queue|inbox|items?)\b|\bguided\s+triage\b/i;
const NEGATED_TRIAGE_GUARD =
  /\b(?:don['’]?t|never|not|stop|exit|cancel|no)\s+(?:start\s+|run\s+|do\s+)?(?:guided\s+)?triage\b|\b(?:don['’]?t|never)\s+(?:go|walk)\s+through\b/i;
const ASK_NEXT_TASK =
  /^(?:(?:ok|okay|so|and|now|please|just|all right|alright)\s+)*next(?:\s+(?:task|card|one|decision|item|please|now))?$|(?:\b(?:go|move|jump|advance|head|skip)\s+(?:on\s+)?to\s+the\s+next\b|\bnext\s+(?:task|card|one|decision|item)\b|\bmove\s+on(?:\s+to\s+the\s+next)?\b)/i;
const NEGATED_NEXT_GUARD =
  /\b(?:don['’]?t|never|not|wait)\s+(?:go|move|jump|advance)\s+(?:on|to\s+the\s+next)\b|\bnot\s+next\b/i;
const ASK_SKIP_TASK =
  /^(?:(?:ok|okay|so|and|now|please|just)\s+)*(?:skip|pass)(?:\s+(?:this|that|it|this one|that one|task|card|for now|please))?$|\b(?:skip\s+(?:this|that|it|the\s+(?:current\s+)?(?:task|card|one))|pass\s+on\s+(?:this|that)(?:\s+one)?|come\s+back\s+to\s+(?:this|that|it)\s+later)\b/i;
const NEGATED_SKIP_GUARD = /\b(?:don['’]?t|never|not)\s+(?:skip|pass)\b/i;
const NEGATED_NOTE_GUARD =
  /\b(?:don['’]?t|never|not|no)\s+(?:add|leave|write|put|append|save|type)\s+(?:a\s+|any\s+|that\s+)?(?:note|comment|feedback)\b/i;

/** True when the user's words ask to review a waiting task/card rather than raw thread chat. */
export function isTaskReviewAsk(utterance: string): boolean {
  const words = utterance.replace(/\s+/g, " ").trim();
  if (!words || NEGATED_OPEN_GUARD.test(words)) return false;
  return TASK_REVIEW_ASK.test(words);
}

function normalizeControlUtterance(utterance: string): string {
  return utterance
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' -]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function askedToStartTriage(utterance: string, afterAsk: boolean): boolean {
  const normalized = normalizeControlUtterance(utterance);
  if (!normalized || NEGATED_TRIAGE_GUARD.test(normalized)) return false;
  if (ASK_TRIAGE_START.test(normalized)) return true;
  return afterAsk && SAYS_YES.test(normalized);
}

function askedForNextTask(utterance: string): boolean {
  const normalized = normalizeControlUtterance(utterance);
  if (!normalized || NEGATED_NEXT_GUARD.test(normalized)) return false;
  return ASK_NEXT_TASK.test(normalized);
}

function askedToSkipTask(utterance: string): boolean {
  const normalized = normalizeControlUtterance(utterance);
  if (!normalized || NEGATED_SKIP_GUARD.test(normalized)) return false;
  return ASK_SKIP_TASK.test(normalized);
}

function allowsCardNote(utterance: string, noteText: string): boolean {
  const normalized = normalizeControlUtterance(utterance);
  if (!noteText.trim() || !normalized) return false;
  return !NEGATED_NOTE_GUARD.test(normalized);
}
/** A plain yes to an offer, with nothing else asked. */
const YES_WORD = String.raw`(yes|yeah|yep|sure|ok(ay)?|please|do it|go ahead|go for it|start it|i want (it|that))`;
export const SAYS_YES = new RegExp(String.raw`^\W*${YES_WORD}(\W+${YES_WORD})*[\s.!,]*$`, "i");

const OPEN_YES = new Set(
  (
    "yes yeah yep yup ya yah sure ok okay k alright right correct absolutely definitely totally " +
    "cool great perfect nice good fine thanks thank please mhm mm hmm huh course go see works " +
    "look looks check"
  ).split(" "),
);
const OPEN_PICK = new Set(
  "first second third other last one two three 1 2 3 1st 2nd 3rd".split(" "),
);
const OPEN_FILLER = new Set(
  (
    "uh um oh so just well i id think guess mean the a that thats this now then for ones number " +
    "option you sounds thing of all do it ahead on lets start want would like thatd be me with " +
    "thread to out have take in says love wanna"
  ).split(" "),
);
const BACK_TO_EVERYTHING_GUARD = /\b(?:back|return)\s+to\s+everything\b/i;
const NEGATED_BACK_GUARD =
  /\b(?:don't|dont|do\s+not|never|not)\s+(?:go|take\s+(?:me|us)|bring\s+(?:me|us)|put\s+(?:me|us)|switch|jump|flip|head|return)\s+back\b/i;
const ASK_TO_GO_BACK =
  /^(?:(?:ok|okay|so|and|now|hey|please|just) )*back(?: please| now)?$|\b(?:go|take\s+(?:me|us)|bring\s+(?:me|us)|put\s+(?:me|us)|switch|jump|flip|head|return)\s+back\b|\b(?:previous|prior|last|earlier)\s+(?:thread|screen|chat|view|page|one)\b|\b(?:back|return)\s+to\s+(?:(?:the\s+)?(?:previous|prior|last|earlier)\s+(?:thread|screen|chat|view|page|one)|(?:the\s+)?(?:thread|screen|chat|view|page|one)\s+(?:i|we)\s+(?:was|were)|(?:where|what)\s+(?:i|we)\s+(?:was|were))\b|\b(?:the\s+)?(?:thread|screen|chat|view|page|one)\s+(?:i|we)\s+(?:was|were)\s+(?:just\s+)?(?:looking\s+at|on|viewing|reading)\b/i;

/** True when the user's words ask to return to a previous thread or screen (never "back to Everything"). */
function askedToGoBack(utterance: string): boolean {
  const normalized = utterance
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (
    !normalized ||
    BACK_TO_EVERYTHING_GUARD.test(normalized) ||
    NEGATED_BACK_GUARD.test(normalized)
  ) {
    return false;
  }
  return ASK_TO_GO_BACK.test(normalized);
}
const wordsOf = (t: string) => t.toLowerCase().match(/[a-z]{3,}/g) ?? [];
const near = (a: string, b: string) => {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    a.slice(i + 1) === b.slice(i) ||
    a.slice(i) === b.slice(i + 1)
  );
};
const soundsNamed = (name: string, utterance: string) => {
  const said = wordsOf(utterance);
  return wordsOf(name)
    .filter((w) => w !== "thread")
    .some((w) => said.some((u) => near(w, u)));
};

const titleWords = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");

/** A spoken title may omit decorations and a trailing project label. */
export function matchesOpenTitle(title: string, name: string): boolean {
  if (title.toLowerCase() === name.toLowerCase()) return true;
  const key = titleWords(name);
  return (
    key !== "" &&
    (titleWords(title) === key || titleWords(title.replace(/\s*\([^()]*\)\s*$/, "")) === key)
  );
}

function answerWords(text: string) {
  const joined = text.toLowerCase().replace(/['’]/g, "");
  return joined.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Every word must fit the choice, but filler alone never counts as a choice. */
function answersOpen(name: string, words: string): boolean {
  if (words.includes("?")) return false;
  // A leading "do" or "why" normally signals a question. "Do it", "do that" and "why not" accept.
  const answer = words.replace(/\bdo (?:it|that)\b/gi, "yes").replace(/\bwhy not\b/gi, "yes");
  if (isQuestion(answer)) return false;
  if (/\b(?:no|nope|never|not|don['’]?t|wait|later|stop|stay|hold|tomorrow)\b/i.test(answer)) {
    return false;
  }
  const title = new Set(answerWords(name));
  let picked = SAYS_YES.test(words);
  for (const word of answerWords(answer)) {
    if (OPEN_FILLER.has(word)) continue;
    if (!OPEN_YES.has(word) && !OPEN_PICK.has(word) && !title.has(word)) return false;
    picked = true;
  }
  return picked;
}

export interface HelperRead {
  readonly tags: HelperTag[];
  readonly speech: string;
  /** Set when the reply cannot be used as it is; the caller decides what happens instead. */
  readonly guard?: "tag spoken as words" | "too long";
  /** An open the words did not ask for was dropped; the line says so instead of the claim. */
  readonly openDropped?: { readonly claimed: string; readonly name: string };
  /** A back navigation the words did not ask for was dropped; the line says so instead. */
  readonly backDropped?: { readonly claimed: string };
}

/**
 * The reply as the call uses it. An open stands only when the words ask to see something and it
 * names a thread that exists, or one word of the name sounds like the user's. After the helper's
 * own question, a short name, choice or confirmation can open a known thread.
 * `{back}` stands only when the words ask to go back.
 */
const WORK_TAG_KINDS = new Set(["work-new", "work-in", "work-same", "resume", "stop"]);

export function readReply(
  raw: string,
  utterance: string,
  input: {
    readonly afterAsk: boolean;
    readonly names: ReadonlyArray<string>;
    readonly canOpen?: (name: string) => boolean;
    readonly canOpenTask?: (name: string) => boolean;
    readonly hasWaitingTask?: boolean;
  },
): HelperRead {
  const all = readTags(raw);
  const speech = spokenPart(raw);
  if (
    /^\W*(work (new|same|in)|new "|in "|same R\d|stop R\d|open "|open-task |triage-start\b|next-task\b|skip-task\b|card-note ")/i.test(
      speech,
    )
  )
    return { tags: all, speech: "", guard: "tag spoken as words" };
  const wordLimit =
    input.hasWaitingTask &&
    !all.some((tag) => WORK_TAG_KINDS.has(tag.kind)) &&
    isTaskReadoutAsk(utterance)
      ? TASK_READOUT_WORD_LIMIT
      : SPOKEN_WORD_LIMIT;
  const words = utterance.replace(/\s+/g, " ").trim();
  const asked = (name: string) => {
    if (!name || NEGATED_OPEN_GUARD.test(words)) return false;
    const explicit = ASK_TO_SEE.test(words);
    if (!explicit && !(input.afterAsk && answersOpen(name, words))) return false;
    return (
      input.names.some((title) => matchesOpenTitle(title, name)) ||
      input.canOpen?.(name) ||
      input.canOpenTask?.(name) ||
      (explicit && soundsNamed(name, words))
    );
  };
  const askedTask = (name: string) => {
    if (!name || NEGATED_OPEN_GUARD.test(words)) return false;
    const explicit = ASK_TO_SEE.test(words) || isTaskReviewAsk(words);
    if (!explicit && !(input.afterAsk && answersOpen(name, words))) return false;
    return (
      input.canOpenTask?.(name) ||
      input.canOpen?.(name) ||
      input.names.some((title) => matchesOpenTitle(title, name)) ||
      (explicit && (soundsNamed(name, words) || TOP_TASK_REF.test(name)))
    );
  };
  const wantsBack = askedToGoBack(utterance);
  const wantsTriage = askedToStartTriage(utterance, input.afterAsk);
  const wantsNext = askedForNextTask(utterance);
  const wantsSkip = askedToSkipTask(utterance);
  const tags = all.filter((tag) => {
    if (tag.kind === "open") return asked(tag.ref);
    if (tag.kind === "open-task") return askedTask(tag.ref);
    if (tag.kind === "back") return wantsBack;
    if (tag.kind === "triage-start") return wantsTriage;
    if (tag.kind === "next-task") return wantsNext;
    if (tag.kind === "skip-task") return wantsSkip;
    if (tag.kind === "card-note") return allowsCardNote(utterance, tag.text);
    return true;
  });
  const dropped = all.find(
    (tag) => (tag.kind === "open" || tag.kind === "open-task") && !tags.includes(tag),
  );
  if (dropped && (dropped.kind === "open" || dropped.kind === "open-task")) {
    return {
      tags,
      speech: `I stayed here. Say "open ${dropped.ref}" to see it.`,
      openDropped: { claimed: speech, name: dropped.ref },
    };
  }
  const droppedBack = all.find((tag) => tag.kind === "back" && !tags.includes(tag));
  if (droppedBack) {
    return {
      tags,
      speech: 'I stayed here. Say "go back" to return to your previous thread.',
      backDropped: { claimed: speech },
    };
  }
  if (speech.split(/\s+/).length > wordLimit) return { tags, speech, guard: "too long" };
  return { tags, speech };
}
