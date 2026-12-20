// Fork-only: one call's helper, ported from the approved Call Lab. It reads the user's words with
// the board, starts and steers threads through the host's actions, and tells their results once,
// in one voice. Anything it cannot use goes to the call's own thread, as before.
import {
  decideReadout,
  readoutTier0,
  type ReadoutJudge,
  type ReadoutVerdict,
} from "../voiceReadoutGate";
import {
  buildCuratedBoardDigest,
  DEFAULT_BOARD_TOKEN_BUDGET,
  estimateBoardTokens,
  type BoardDigestState,
} from "./curatedBoardDigest";
import { buildThreadAliasIndex, resolveSpokenTarget } from "./threadAliasIndex";
import {
  boardText,
  briefText,
  cutNote,
  newsBlock,
  type BoardDecisionCard,
  type BoardInput,
  type BoardRequest,
  type BoardThread,
  type NewsItem,
  type RequestState,
  type ScreenNow,
  type TypedLine,
} from "./callHelperBoard";
import {
  isFineReply,
  secondLookNote,
  SECOND_LOOK_THREAD,
  type LookJob,
} from "./callHelperSecondLook";
import {
  isTaskReviewAsk,
  matchesOpenTitle,
  readNewsTags,
  readReply,
  readTags,
  SAYS_YES,
  spokenPart,
  type HelperTag,
  type Steer,
} from "./callHelperTags";
import {
  dropNotes,
  dropRepeats,
  heardJobs,
  isCut,
  isSummaryAsk,
  isQuestion,
  isVague,
  names,
  nounPhraseFromWords,
  numbersIn,
  sentences,
  shortAnswerNote,
  shortName,
  workClaims,
  type TalkLine,
} from "./callHelperWords";

/** At most this many threads work for one call at once; the rest wait their turn. */
export const CALL_HELPER_MAX_THREADS = 6;
/** News waits for this much quiet after the user or the voice. */
const NEWS_QUIET_MS = 1_000;
const NEWS_RETRY_MS = 300;

export interface CallHelperThread {
  readonly threadId: string;
  readonly title: string;
  /** Its state in plain words, like "working now" or "finished its last work". */
  readonly state?: string;
  /** Set only for a thread in another project: that project's name, or "" when unknown. */
  readonly project?: string;
}

/**
 * The threads as the helper names them. An other-project thread whose title another listed thread
 * shares is named "Title (Project)", so the call project's thread keeps the bare title.
 */
function namedThreads(threads: ReadonlyArray<CallHelperThread>): CallHelperThread[] {
  const count = new Map<string, number>();
  for (const t of threads)
    count.set(t.title.toLowerCase(), (count.get(t.title.toLowerCase()) ?? 0) + 1);
  return threads.map((t) =>
    t.project !== undefined && (count.get(t.title.toLowerCase()) ?? 0) > 1
      ? { ...t, title: `${t.title} (${t.project || "another project"})` }
      : t,
  );
}

/**
 * The listed thread a name means. The call project's thread wins a shared title; a name that
 * fits two or more threads of other projects is "unclear" and is asked about, never guessed.
 */
export function threadNamed(
  threads: ReadonlyArray<CallHelperThread>,
  name: string,
  action: "open" | "work" = "open",
): CallHelperThread | "unclear" | undefined {
  const key = name.toLowerCase();
  const named = namedThreads(threads);
  const exact = named.filter((t) => t.title.toLowerCase() === key);
  const here = exact.find((t) => t.project === undefined);
  if (here || exact.length === 1) return here ?? exact[0];
  if (exact.length > 1) return "unclear";
  if (threads.some((t) => t.project !== undefined && t.title.toLowerCase() === key)) {
    return "unclear";
  }
  if (action === "work") return undefined;
  return uniqueThread(named.filter((t) => matchesOpenTitle(t.title, name)));
}

function uniqueThread(matches: ReadonlyArray<CallHelperThread>) {
  const first = matches[0];
  return matches.some((t) => t.threadId !== first?.threadId) ? "unclear" : first;
}

export type CallHelperGoBackResult =
  | { readonly ok: true; readonly title: string | null }
  | { readonly ok: false };

/** Result of opening or stepping through a waiting card in Design Area. */
export type CallHelperTaskNavResult =
  | {
      readonly ok: true;
      readonly key: string;
      readonly title: string;
      readonly position?: number | null;
      readonly total?: number | null;
      readonly badge?: string | null;
    }
  | { readonly ok: false; readonly reason?: "empty" | "not_found" | "unclear" };

/** Snapshot of the currently open Design Area card and Guided Triage state. */
export interface CallHelperActiveCard {
  readonly key: string;
  readonly title: string;
  readonly ownerTitle: string | null;
  readonly badge: string | null;
  readonly triageActive: boolean;
  readonly position: number | null;
  readonly total: number | null;
}

/** Live task/question details read from a waiting thread's loaded turn items. */
export interface LiveTaskDetails {
  readonly question?: string;
  readonly taskDetails: string;
}

/** What the host does for the helper. Nothing here deletes, archives, approves or pays. */
export interface CallHelperActions {
  readonly newsJudge?: (title: string, focus: string) => ReadoutJudge | undefined;
  readonly newsCue?: (title: string, say: (line: string) => void) => void;
  /** Starts a thread in the call thread's project, with that project's normal model and mode. */
  readonly start: (input: { readonly title: string; readonly text: string }) => Promise<string>;
  readonly send: (input: {
    readonly threadId: string;
    readonly text: string;
    readonly stop?: boolean;
    /** A spoken "hard steer" or "soft steer"; without one the host picks by the thread's state. */
    readonly steer?: Steer;
  }) => Promise<void>;
  readonly open: (threadId: string) => void;
  /** Opens a waiting task or decision card directly in Design Area by name, key, or top priority. */
  readonly openTask?: (nameOrKey: string) => CallHelperTaskNavResult;
  /** True when `nameOrKey` matches an openable waiting card in the triage queue. */
  readonly canOpenTask?: (nameOrKey: string) => boolean;
  /** Starts Guided Triage on the #1 highest-leverage waiting card in Design Area. */
  readonly startTriage?: () => CallHelperTaskNavResult;
  /** Advances Guided Triage to the next waiting card in Design Area. */
  readonly nextTask?: () => CallHelperTaskNavResult;
  /** Skips the current card in Guided Triage and moves to the next waiting card. */
  readonly skipTask?: () => CallHelperTaskNavResult;
  /** Appends draft feedback text to the open Design Area card's Ask back field (never sends). */
  readonly appendCardNote?: (text: string) => {
    readonly ok: boolean;
    readonly title?: string | null;
  };
  /** Snapshot of the currently open Design Area card for `<board>` context. */
  readonly activeTaskCard?: () => CallHelperActiveCard | null;
  /** Navigates back to the previous visited thread or router history entry. */
  readonly goBack?: () => CallHelperGoBackResult;
  /** The threads the user can name in this project, the call's own included. */
  readonly threads: () => ReadonlyArray<CallHelperThread>;
  /** Hub calls only: any open thread of the environment, by a name the user said. */
  readonly findThread?: (name: string) => CallHelperThread | "unclear" | undefined;
  /** The call thread's own latest reply, or null. */
  readonly latestReply: () => string | null;
  /** What the user typed into the call's own thread since `sinceMs`, oldest first. */
  readonly typed?: (sinceMs: number) => ReadonlyArray<TypedLine>;
  /** What is on the user's screen now; null when nothing has been reported yet. */
  readonly screen?: () => ScreenNow | null;
  /** Recently visited openable thread titles in this window, newest first (up to 6). */
  readonly screenHistory?: () => ReadonlyArray<string>;
  /** Live task/question details for a waiting thread, when its items are loaded. */
  readonly taskDetails?: (threadId: string) => LiveTaskDetails | null;
  /** Active durable decision cards already loaded for this environment. */
  readonly decisionCards?: () => ReadonlyArray<BoardDecisionCard>;
  /** Watches the thread's next turn to its end; it settles like a thread the helper sent to. */
  readonly follow?: (threadId: string) => void;
  /** Queues a second-look note on the call's own thread; resolves when that turn ends. */
  readonly look?: (text: string) => Promise<LookSettled>;
  /** A link to a thread that an agent can follow. */
  readonly link?: (threadId: string) => string;
}

export interface CallHelperDeps {
  readonly callThread: CallHelperThread;
  /** One helper turn; resolves with the model's own text, rejects when it fails or is late. */
  readonly converse: (
    input: { readonly context: string; readonly utterance: string },
    signal: AbortSignal,
  ) => Promise<string>;
  readonly actions: CallHelperActions;
  /** Says a line nobody asked for; the call holds it while the user cannot hear it. */
  readonly announce: (text: string) => void;
  /** True while the user's words are being handled or the voice is speaking. */
  readonly busy: () => boolean;
  /** The call's talk as the user heard it, oldest first. */
  readonly talk: () => ReadonlyArray<TalkLine>;
  readonly now: () => number;
  readonly clock: (atMs: number) => string;
  readonly onError?: (message: string) => void;
  /** The "Second look" setting, read at each turn. */
  readonly secondLook?: () => boolean;
  /** Called with the tags the helper actually ran in a turn (never refused or discarded ones). */
  readonly onActions?: (
    tags: ReadonlyArray<HelperTag>,
    work: ReadonlyArray<CallHelperWorkAction>,
  ) => void;
  /**
   * When true, renders `<board>` with `buildCuratedBoardDigest` + per-call delta state.
   * When omitted, uses the curated digest automatically once the raw board exceeds the token budget.
   */
  readonly useCuratedDigest?: boolean;
}

/** One confirmed start, send, or queued action run by the call helper, with its resolved thread title. */
export interface CallHelperWorkAction {
  readonly kind: "started" | "sent" | "queued";
  readonly title: string;
  readonly threadId: string | null;
  /** Resolves with the new thread's id once `actions.start` finishes (including after dequeuing). */
  readonly threadIdReady?: Promise<string>;
}

/**
 * A thread's turn ended: what it said, as the host read it from the thread. "question" waits for
 * an answer the user can speak; "approval" for the user's own click or entry in the thread;
 * "question-cleared" means a previously reported question card was answered, dismissed or snoozed.
 */
export interface ThreadSettled {
  readonly kind: "done" | "failed" | "approval" | "question" | "question-cleared";
  readonly text: string;
  /** Bounded plain-text details for a waiting task/question (context, visuals, options, mode). */
  readonly taskDetails?: string | undefined;
}

/** A second look's turn ended: its reply, and whether the main thread used a tool to fix work. */
export interface LookSettled extends ThreadSettled {
  readonly acted: boolean;
}

export interface CallHelperReply {
  readonly speech: string;
  readonly hold: boolean;
  /** The words go to the call's own thread as before: the helper failed or could not be read. */
  readonly handoff: boolean;
}

interface Request extends BoardRequest {
  topic: string;
  short: string;
  thread: string;
  threadId: string | null;
  starting?: Promise<string>;
  /** Resolves when a started or queued new thread gets its id, or rejects if starting fails. */
  ready?: Promise<string>;
  state: RequestState;
  told: "started" | "no" | "yes";
  startedAtMs: number;
  result?: string | undefined;
  toldResult?: string | undefined;
  question?: string | undefined;
  task?: boolean;
  taskDetails?: string | undefined;
  qa: Array<{ readonly q: string; readonly a: string }>;
  next?: string | undefined;
  askedUser: boolean;
  /** Set while it waits for a free thread: what to do when one frees. */
  waiting: (() => void) | null;
  /** Words handed to the call's own thread as today: its reply answers the user, not the helper. */
  handed?: boolean;
  /** This call started its thread, so the thread is for this request's job only. */
  made?: boolean;
  /** Each send gets a number; only the newest one's result counts. */
  run: number;
  /** The newest start or send, so a second look goes out after it. */
  sending?: Promise<unknown>;
}

interface News extends NewsItem {
  readonly needsUser?: boolean;
  line: string;
  state: "waiting" | "told" | "answered" | "held";
}

/** What one user turn did in a thread, for the second look. */
interface Did {
  readonly r: Request;
  readonly how: LookJob["how"];
  readonly got?: string | undefined;
  /** True when this action started a new thread rather than sending to an existing one. */
  readonly started?: boolean;
}

const workActionsOf = (items: ReadonlyArray<Did>): CallHelperWorkAction[] =>
  items
    .filter((d) => d.how !== "stop" && d.r.state !== "failed")
    .map((d) => ({
      kind: d.r.state === "queued" ? "queued" : d.started ? "started" : "sent",
      title: d.r.thread,
      threadId: d.r.threadId,
      ...(!d.r.threadId && d.r.ready ? { threadIdReady: d.r.ready } : {}),
    }));

const NEW_TASK =
  /^\s*(?:(?:ok(?:ay)?|and|also|now)[,\s]+)?(?:(?:a|one\s+more)\s+)?(?:new\s+(?:task|job|request)|start\s+(?:a\s+)?new\s+(?:task|job|one)|another\s+(?:task|job))\s*(?:[:,.-]|please\b)[\s:,.-]*/i;
const NEXT_STEP = /\b(then|after that|once (it|that|they|those|the)|next)\b/i;
const STARTED_SAID =
  /\b(start(s|ed|ing)?|began|begun|on it|working on|under way|underway|running|sent)\b/i;
const FOR_ALL = /\b(all|every|everyone|each|both|same for|the rest|them too|for them)\b/i;
const NEWS_WORK = new Set(["work-new", "work-in", "work-same", "resume"]);
const DOES = new Set([...NEWS_WORK, "stop"]);
const UI_ACTION_TAGS = new Set([
  "open-task",
  "triage-start",
  "next-task",
  "skip-task",
  "card-note",
]);
const NOT_STARTED = "I have not started that yet. Say it again if you want it.";
const ENDED_SAID: Readonly<Partial<Record<string, string>>> = {
  done: "was sent earlier and is done.",
  failed: "failed earlier.",
  cancelled: "was cancelled earlier.",
};
const STOP_REPEAT = "That's already off my list.";
const STOP_ENDED = "That request already ended.";
const STOP_QUEUED = "Dropped it before it started.";
const STOP_FAILED = "I couldn't reach the thread to tell it to stop.";
const NO_BACK_HISTORY = "There's no earlier thread in this window's history yet.";
const NO_WAITING_CARDS = "Nothing waits in Tasks right now.";
const NO_MATCHING_CARD = "I could not find a waiting card by that name.";
const NO_OPEN_CARD_FOR_NOTE = "Open a card first so I can add a note to it.";
const WANTS_RAW_THREAD =
  /\b(?:raw\s+thread|thread\s+chat|open\s+(?:the\s+)?thread|chat\s+history)\b/i;
const LOST_LINE = "Sorry, I lost that. Could you say it again?";
const GENERIC_QUESTION_FALLBACK = "Waiting for the user's answer to its question in the thread.";
/** "I can't read your clipboard", "paste it into the message box": things a thread can do. */
const REFUSES = new RegExp(
  String.raw`\b(?:(?:i\s+(?:can[’']?t|cannot|can\s+not|am\s+(?:not\s+able|unable)\s+to)|i[’']?m\s+(?:not\s+able|unable)\s+to)\s+(?:see|read|open|access|reach|look|view|check|copy|grab|get|touch|use|do)|i\s+(?:have\s+no|don[’']?t\s+have)\s+(?:access|a\s+way))\b[^.!?]*\b(?:clipboard|screens?|screenshots?|files?|folders?|computer|desktop|browser|apps?|terminal|windows?|tabs?|from\s+(?:this|the|a)\s+call|from\s+here)\b|\b(?:paste|type|copy|drop|send)\b[^.!?]*\b(?:message|text|chat|input)\s+box\b`,
  "i",
);

const wordsOf = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9' ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
const sameQuestion = (a: string, b: string) => {
  const wa = new Set(wordsOf(a));
  const wb = wordsOf(b);
  return wb.length > 0 && wb.filter((w) => wa.has(w)).length / Math.max(wa.size, wb.length) >= 0.8;
};
const capital = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
const endSentence = (s: string) => {
  const trimmed = s.trim();
  return !trimmed ? "" : /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};
const unquote = (s: string) => {
  const trimmed = s.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
};
const unquoteOptionLine = (line: string) => {
  const match = /^"([^"]+)"\s*:\s*"(.*)"$/.exec(line);
  if (match) return `${match[1]}: ${match[2]}`;
  return unquote(line);
};

const EXPLICIT_WAITING_READOUT_RE =
  /\b(?:tasks?|cards?|waiting|read\s+(?:it|that|this|them|the\s+(?:task|card|question|options?|choices?))|walk\s+me\s+through|give\s+me\s+the\s+details)\b/i;
const READOUT_STOP_WORDS = new Set([
  "what",
  "that",
  "this",
  "they",
  "them",
  "with",
  "from",
  "have",
  "need",
  "needs",
  "does",
  "about",
  "there",
  "waiting",
  "options",
  "option",
  "choices",
  "choice",
  "visuals",
  "visual",
  "pictures",
  "picture",
  "pick",
  "choose",
  "approve",
]);

/**
 * True when an open waiting task matches the user's words: always when a request on this call
 * waits, or when a background waiting thread/decision card is explicitly asked about or named.
 */
function waitingTaskMatchesUtterance(currentBoard: BoardInput, utterance: string): boolean {
  if (
    currentBoard.requests.some((r) => r.state === "question") ||
    Boolean(currentBoard.callTaskDetails)
  ) {
    return true;
  }
  const background = [
    ...currentBoard.known
      .filter((t) => Boolean(t.taskDetails))
      .map((t) => `${t.name} ${t.waitingQuestion ?? ""}`),
    ...(currentBoard.waitingCards ?? []).map((c) => `${c.title} ${c.ownerTitle ?? ""}`),
  ];
  if (!background.length) return false;
  if (EXPLICIT_WAITING_READOUT_RE.test(utterance)) return true;
  const said = new Set(
    wordsOf(utterance).filter((w) => w.length >= 4 && !READOUT_STOP_WORDS.has(w)),
  );
  if (!said.size) return false;
  return background.some((text) =>
    wordsOf(text).some((w) => w.length >= 4 && !READOUT_STOP_WORDS.has(w) && said.has(w)),
  );
}

/** Converts bounded `<board>` task details into crisp spoken prose for `{read R#}`. */
function spokenTaskReadout(question: string | undefined, taskDetails: string | undefined): string {
  const q = question?.trim() ?? "";
  const raw = taskDetails?.trim() ?? "";
  if (!raw) return q;
  const parts: string[] = [];
  let hasMultiQuestion = false;
  let pendingQuestionInserted = false;
  let optionBuffer: string[] = [];
  let clickOnlyNote = "";

  const flushOptions = () => {
    if (!optionBuffer.length) return;
    if (!hasMultiQuestion && !pendingQuestionInserted && q) {
      parts.push(endSentence(q));
      pendingQuestionInserted = true;
    }
    parts.push(`Options: ${optionBuffer.join("; ")}.`);
    optionBuffer = [];
  };

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("- ")) {
      optionBuffer.push(unquoteOptionLine(trimmed.slice(2).trim()));
      continue;
    }
    flushOptions();
    if (trimmed.startsWith("Context:")) {
      const ctx = unquote(trimmed.slice("Context:".length));
      if (ctx) parts.push(endSentence(ctx));
    } else if (trimmed.startsWith("Visuals:")) {
      parts.push(endSentence(trimmed));
    } else if (/^Question\s+\d+/i.test(trimmed)) {
      hasMultiQuestion = true;
      const colon = trimmed.indexOf(":");
      const formatted =
        colon >= 0
          ? `${trimmed.slice(0, colon + 1)} ${unquote(trimmed.slice(colon + 1))}`
          : trimmed;
      parts.push(endSentence(formatted));
    } else if (/^Options/i.test(trimmed)) {
      if (!hasMultiQuestion && !pendingQuestionInserted && q) {
        parts.push(endSentence(q));
        pendingQuestionInserted = true;
      }
    } else if (trimmed.startsWith("Answer mode:")) {
      if (/click-only/i.test(trimmed)) {
        clickOnlyNote = "This is click-only in Tasks and needs your click on the card.";
      }
    }
  }
  flushOptions();
  if (!hasMultiQuestion && !pendingQuestionInserted && q) parts.push(endSentence(q));
  if (clickOnlyNote) parts.push(clickOnlyNote);
  return parts.join(" ").trim() || q;
}

/** Reads a finished thread turn: its `Question:` line, its `Spoken:` line, or its last words. */
export function readThreadReply(settled: ThreadSettled): {
  readonly state: "done" | "question" | "failed";
  readonly line: string;
} {
  if (settled.kind === "failed")
    return {
      state: "failed",
      line: settled.text.trim().slice(0, 200) || "It stopped with an error.",
    };
  if (settled.kind === "approval")
    return { state: "question", line: "Waiting for the user to approve in the thread." };
  if (settled.kind === "question")
    return {
      state: "question",
      line: settled.text.trim().slice(0, 200) || GENERIC_QUESTION_FALLBACK,
    };
  if (settled.kind === "question-cleared") return { state: "done", line: "" };
  const task = /^Task:\s*(.+)$/im.exec(settled.text)?.[1]?.trim();
  if (task) return { state: "question", line: task };
  const question = /^Question:\s*(.+)$/im.exec(settled.text)?.[1]?.trim();
  if (question) return { state: "question", line: question };
  const spoken = /^Spoken:\s*(.+)$/im.exec(settled.text)?.[1]?.trim();
  if (spoken) return { state: "done", line: spoken };
  const last = settled.text.trim().split(/\n+/).at(-1)?.trim() ?? "";
  return last
    ? { state: "done", line: last.slice(0, 200) }
    : { state: "failed", line: "The thread gave no answer." };
}

export function createCallHelper(deps: CallHelperDeps) {
  const { actions, callThread } = deps;
  const requests: Request[] = [];
  const news: News[] = [];
  const callStartedMs = deps.now();
  /** The thread the helper last opened: the screen when the host cannot say. */
  let screen: string | null = null;
  /** Set when Call Helper itself triggered the current screen switch (`{open}` or `{back}`). */
  let lastVoiceNav: { readonly kind: "open" | "back"; readonly title: string } | null = null;
  let focus: { id: string | null; name: string } | null = null;
  let asking: { reqs: string[]; text: string } | null = null;
  /** `start`: the words a fallback offered to start, for one following "yes". */
  let ownAsk: { text: string; start?: string } | null = null;
  /** The fallback line the last turn spoke, so it is never spoken twice in a row. */
  let lastFallback: string | null = null;
  let lastVague: { words: string; did: string } | null = null;
  let lastQuiet: string | null = null;
  /** A second look's question the helper put to the user, until the user speaks again. */
  let lookAsk: string | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let newsTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let looks = 0;
  let previousDigestState: BoardDigestState | null = null;
  /** Voice lines already checked for a cut-off, by their time. */
  const seenCuts = new Set<number>();
  /** Which requests each spoken line told, by its text. */
  const lineJobs = new Map<string, string[]>();

  const find = (id: string | undefined) => requests.find((r) => r.id === id);
  const listed = () => namedThreads(actions.threads());
  /** The board's thread first; on a hub call, then any open thread that fits the name. */
  const resolve = (name: string, action: "open" | "work") =>
    threadNamed(actions.threads(), name, action) ?? actions.findThread?.(name);
  /** Names the helper used this turn that fit more than one thread. */
  let unclear: string[] = [];
  const refreshQuestionDetails = (r: Request) => {
    if (r.state !== "question" || !r.threadId) return;
    const live = actions.taskDetails?.(r.threadId);
    if (!live) return;
    if (live.taskDetails) r.taskDetails = live.taskDetails;
    if (live.question && (!r.question || r.question === GENERIC_QUESTION_FALLBACK)) {
      r.question = live.question;
      for (const n of news) {
        if (n.req === r.id && n.kind === "question" && n.line === GENERIC_QUESTION_FALLBACK) {
          n.line = live.question;
        }
      }
    }
  };
  const known = (): BoardThread[] =>
    listed()
      .filter(
        (t) =>
          t.threadId !== callThread.threadId &&
          !requests.some((r) => r.made && r.threadId === t.threadId),
      )
      .map((t): BoardThread => {
        const hasWaitingReq = requests.some(
          (r) => r.threadId === t.threadId && r.state === "question",
        );
        const live = hasWaitingReq ? null : (actions.taskDetails?.(t.threadId) ?? null);
        return {
          name: t.title,
          about: t.state ?? "",
          ...(live?.question ? { waitingQuestion: live.question } : {}),
          ...(live?.taskDetails ? { taskDetails: live.taskDetails } : {}),
        };
      });
  const screenTitles = () =>
    [...(actions.screenHistory?.() ?? []), actions.screen?.()?.title].filter(
      (title): title is string => Boolean(title),
    );
  const openable = () => {
    const cards = actions.decisionCards?.() ?? [];
    return [
      callThread.title,
      ...listed().map((t) => t.title),
      ...requests.filter((r) => !r.main).map((r) => r.thread),
      ...cards.map((c) => c.ownerTitle?.trim()),
      ...screenTitles(),
    ].filter((title): title is string => Boolean(title));
  };
  const openTarget = (name: string) => {
    const pick = resolve(name, "open");
    if (pick === "unclear") return pick;
    const matches: CallHelperThread[] = pick ? [pick] : [];
    if (matchesOpenTitle(callThread.title, name)) matches.push(callThread);
    for (const r of requests) {
      if (r.threadId && matchesOpenTitle(r.thread, name)) {
        matches.push({ threadId: r.threadId, title: r.thread });
      }
    }
    for (const card of actions.decisionCards?.() ?? []) {
      const title = card.ownerTitle?.trim();
      if (card.ownerThreadId && title && matchesOpenTitle(title, name)) {
        matches.push({ threadId: card.ownerThreadId, title });
      }
    }
    if (!matches.length && actions.findThread) {
      for (const title of new Set(screenTitles())) {
        if (title === name || !matchesOpenTitle(title, name)) continue;
        const visited = actions.findThread(title);
        if (visited === "unclear") return visited;
        if (visited) matches.push(visited);
      }
    }
    if (!matches.length) {
      const candidates = new Map<string, CallHelperThread>();
      const addCandidate = (t: CallHelperThread) => {
        if (!candidates.has(t.threadId)) candidates.set(t.threadId, t);
      };
      addCandidate(callThread);
      for (const t of listed()) addCandidate(t);
      for (const r of requests) {
        if (r.threadId) addCandidate({ threadId: r.threadId, title: r.thread });
      }
      for (const card of actions.decisionCards?.() ?? []) {
        const title = card.ownerTitle?.trim();
        if (card.ownerThreadId && title) {
          addCandidate({ threadId: card.ownerThreadId, title });
        }
      }
      if (candidates.size > 0) {
        const index = buildThreadAliasIndex({
          threads: [...candidates.values()].map((t) => ({
            threadId: t.threadId,
            title: t.title,
            ...(t.project ? { project: t.project } : {}),
            ...(t.state ? { state: t.state } : {}),
          })),
        });
        const resolved = resolveSpokenTarget(name, index, {
          filterKind: "thread",
          minConfidence: 0.78,
        });
        if (resolved.kind === "ambiguous") return "unclear";
        if (resolved.kind === "match" && resolved.threadId) {
          const found = candidates.get(resolved.threadId);
          if (found) matches.push(found);
        }
      }
    }
    return uniqueThread(matches);
  };
  const formatBoard = (snapshot: BoardInput, currentUtterance?: string): string => {
    if (deps.useCuratedDigest === false) return boardText(snapshot);
    const raw = deps.useCuratedDigest === true ? null : boardText(snapshot);
    if (raw !== null && estimateBoardTokens(raw) <= DEFAULT_BOARD_TOKEN_BUDGET) {
      return raw;
    }
    const digest = buildCuratedBoardDigest({
      ...snapshot,
      previousDigestState,
      ...(currentUtterance ? { currentUtterance } : {}),
    });
    previousDigestState = digest.state;
    return digest.text;
  };
  const board = (): BoardInput => {
    for (const r of requests) refreshQuestionDetails(r);
    const currentScreen = actions.screen?.() ?? (screen ? { title: screen, front: null } : null);
    const screenHistory = actions.screenHistory?.() ?? [];
    const newestTitle = currentScreen?.title ?? screenHistory[0] ?? null;
    if (
      lastVoiceNav &&
      newestTitle &&
      newestTitle.toLowerCase() !== lastVoiceNav.title.toLowerCase()
    ) {
      lastVoiceNav = null;
    }
    const callWaiting = requests.some((r) => r.main && r.state === "question")
      ? null
      : (actions.taskDetails?.(callThread.threadId) ?? null);
    const waitingCards = actions.decisionCards?.() ?? [];
    const activeCard = actions.activeTaskCard?.() ?? null;
    const base: BoardInput = {
      title: callThread.title,
      screen: currentScreen,
      ...(screenHistory.length ? { screenHistory } : {}),
      ...(lastVoiceNav ? { lastScreenSwitchByVoice: lastVoiceNav.kind } : {}),
      focus,
      known: known(),
      hub: actions.findThread !== undefined,
      callLatest: actions.latestReply(),
      ...(callWaiting?.question ? { callWaitingQuestion: callWaiting.question } : {}),
      ...(callWaiting?.taskDetails ? { callTaskDetails: callWaiting.taskDetails } : {}),
      typed: actions.typed?.(callStartedMs) ?? [],
      requests,
      ...(waitingCards.length ? { waitingCards } : {}),
      talk: deps.talk(),
      nowMs: deps.now(),
      clock: deps.clock,
    };
    if (!activeCard) return base;
    // Attached for Lane 3's `<board>` formatter (optional `activeSurface` on `BoardInput`).
    return Object.assign({}, base, {
      activeSurface: {
        kind: "design-area" as const,
        cardKey: activeCard.key,
        cardTitle: activeCard.title,
        ownerTitle: activeCard.ownerTitle,
        activeView: activeCard.triageActive ? "guided-triage" : "card",
      },
    });
  };
  const running = (except?: Request) =>
    requests.filter((r) => r !== except && !r.handed && r.state === "working").length;
  const serial = <A>(run: () => Promise<A>): Promise<A> => {
    const next = chain.then(run);
    chain = next.catch(() => {});
    return next;
  };
  const report = (error: unknown) =>
    deps.onError?.(error instanceof Error ? error.message : String(error));

  /** Runs `go` now, or when a thread frees. A free thread always starts the next one waiting. */
  const whenFree = (r: Request, go: () => void) => {
    if (running(r) >= CALL_HELPER_MAX_THREADS) {
      r.state = "queued";
      r.waiting = go;
      return;
    }
    r.state = "working";
    r.waiting = null;
    go();
  };
  const pump = () => {
    for (let next = requests.find((q) => q.state === "queued"); next;) {
      if (running() >= CALL_HELPER_MAX_THREADS) return;
      const go = next.waiting;
      next.state = "working";
      next.waiting = null;
      go?.();
      next = requests.find((q) => q.state === "queued");
    }
  };
  const fail = (
    r: Request,
    run: number,
    error: unknown,
    result = "The app could not reach that thread.",
  ) => {
    if (r.run !== run) return;
    r.state = "failed";
    r.result = result;
    report(error);
    newsIn(r);
    pump();
  };
  const startThread = (r: Request) => {
    const run = ++r.run;
    r.made = true;
    const text = briefText(board(), r);
    let resolveReady!: (threadId: string) => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<string>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Avoid unhandled rejection when no caller observes `onActions`.
    void ready.catch(() => {});
    r.ready = ready;
    whenFree(r, () => {
      r.starting = actions.start({ title: r.thread, text });
      r.sending = r.starting;
      void r.starting.then(
        (threadId) => {
          r.threadId = threadId;
          resolveReady(threadId);
        },
        (error: unknown) => {
          rejectReady(error);
          fail(r, run, error);
        },
      );
    });
  };
  const sendThread = (r: Request, text: string, steer?: Steer) => {
    const run = ++r.run;
    whenFree(r, () => {
      const threadId = r.threadId;
      if (!threadId) return fail(r, run, new Error("The thread has not started yet."));
      r.sending = actions.send({ threadId, text, ...(steer ? { steer } : {}) });
      void r.sending.catch((error: unknown) => fail(r, run, error));
    });
  };

  const newRequest = (input: {
    readonly topic: string;
    readonly words: string;
    readonly main: boolean;
    readonly thread: CallHelperThread | null;
    readonly parent: string | null;
    readonly split: boolean;
  }): Request => {
    const topic =
      input.topic ||
      nounPhraseFromWords(input.words) ||
      (input.thread ? `${input.thread.title} job` : "new job");
    const own = wordsOf(topic).filter((w) => w.length > 3);
    const said = new Set(wordsOf(input.words));
    // A job whose name is not in the user's words came from the board: the request that named it.
    const source =
      input.parent ??
      (own.length && !own.some((w) => said.has(w))
        ? (requests
            .filter(
              (q) =>
                !q.kid &&
                q.result &&
                own.filter((w) => wordsOf(q.result ?? "").includes(w)).length * 2 >= own.length,
            )
            .at(-1)?.id ?? null)
        : null);
    const r: Request = {
      id: `R${requests.length + 1}`,
      topic,
      short: shortName(topic),
      main: input.main,
      thread: input.main ? callThread.title : (input.thread?.title ?? capital(topic)),
      threadId: input.main ? callThread.threadId : (input.thread?.threadId ?? null),
      parent: input.parent,
      team: Boolean(input.parent),
      split: input.split,
      from: source,
      words: input.words,
      state: "working",
      told: "started",
      startedAtMs: deps.now(),
      qa: [],
      askedUser: false,
      waiting: null,
      run: 0,
    };
    requests.push(r);
    return r;
  };

  /** Parts of one request are named by what sets them apart from each other. */
  const nameParts = (parentId: string) => {
    const parent = find(parentId);
    const kids = requests.filter((q) => q.parent === parentId && q.team);
    const split = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^\w\s']/g, "")
        .split(/\s+/)
        .filter(Boolean);
    const first = kids[0];
    const shared =
      kids.length > 1 && first
        ? split(first.topic).filter((w) => kids.every((k) => split(k.topic).includes(w)))
        : split(parent?.topic ?? "");
    for (const k of kids) {
      const own = split(k.topic)
        .filter((w) => !shared.includes(w))
        .join(" ");
      k.short = own ? shortName(own) : shortName(k.topic);
    }
  };

  const clearQuestion = (r: Request, aside = false) => {
    if (!aside) {
      r.question = undefined;
      r.task = false;
      r.taskDetails = undefined;
    }
    r.askedUser = false;
    if (asking) {
      asking.reqs = asking.reqs.filter((id) => id !== r.id);
      if (!asking.reqs.length) asking = null;
    }
    for (const n of news)
      if (n.req === r.id && n.kind === "question" && n.state !== "answered") n.state = "answered";
    if (!asking && pending().length) scheduleNews(600);
  };

  /** Leaves a waiting task or question on the board for later and unblocks the next one. */
  const putAside = (id: string): boolean => {
    const r = find(id);
    if (!r || r.state !== "question") return false;
    clearQuestion(r, true);
    return true;
  };

  const answerThread = (r: Request, text: string, steer?: Steer) => {
    const q = r.question ?? r.qa.at(-1)?.q ?? "";
    if (q) r.qa.push({ q, a: text });
    clearQuestion(r);
    sendThread(r, q ? `Your question was: "${q}" The answer: ${text}` : text, steer);
  };

  const stopRequest = async (id: string) => {
    const r = find(id);
    if (!r) return "I couldn't find that request.";
    if (r.state === "cancelled") return STOP_REPEAT;
    if (r.state === "done" || r.state === "failed") return STOP_ENDED;
    const queued = r.state === "queued";
    const run = ++r.run;
    r.state = "cancelled";
    r.waiting = null;
    clearQuestion(r);
    if (queued) return STOP_QUEUED;
    try {
      const threadId = r.threadId ?? (await r.starting);
      if (!threadId) throw new Error("The thread has not started yet.");
      await actions.send({
        threadId,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
        text: `The user cancelled this on the call: "${r.topic}". Drop only that and go on with your other work.`,
        stop: true,
      });
      return "I told it to stop.";
    } catch (error) {
      fail(r, run, error, STOP_FAILED);
      return "";
    }
  };

  /** Only the user's own words this turn can stop a thread: the model's tag alone never does. */
  const spokenSteer = (steer: Steer | undefined, words: string) =>
    steer === "hard" && !/\bhard\b/i.test(words) ? undefined : steer;

  /** One action from the helper's tags. `words` is "" on a news turn. */
  const doWork = (
    tag: HelperTag,
    words: string,
    split: boolean,
    started: Request[],
    did: Did[] = [],
    opened?: HelperTag[],
  ): void => {
    if (tag.kind === "work-new" || tag.kind === "work-in") {
      const under = tag.kind === "work-new" && tag.under ? find(tag.under) : undefined;
      const pick = tag.kind === "work-in" ? resolve(tag.thread, "work") : undefined;
      if (pick === "unclear" && tag.kind === "work-in") {
        unclear.push(tag.thread);
        return;
      }
      const named = pick === "unclear" ? undefined : pick;
      const main =
        tag.kind === "work-in" &&
        (tag.thread.toLowerCase() === callThread.title.toLowerCase() ||
          named?.threadId === callThread.threadId);
      const startedHere =
        tag.kind === "work-in" && !named && !main
          ? requests.find((q) => !q.main && q.thread.toLowerCase() === tag.thread.toLowerCase())
          : undefined;
      const found =
        named ??
        (startedHere?.threadId
          ? { threadId: startedHere.threadId, title: startedHere.thread }
          : null);
      // A thread this call started is busy with its own job: other work gets its own thread,
      // unless the user's words name that job.
      const busy = requests.some(
        (q) =>
          q.made &&
          q.threadId === found?.threadId &&
          (q.state === "working" || q.state === "queued") &&
          !names(words, q),
      );
      const thread = busy ? null : found;
      const r = newRequest({
        topic: tag.ref,
        words,
        main,
        thread: main ? null : thread,
        parent: under?.id ?? null,
        split,
      });
      if (under) nameParts(under.id);
      did.push({ r, how: r.threadId ? "existing" : "new", started: !r.threadId });
      const steer = spokenSteer(tag.kind === "work-in" ? tag.steer : undefined, words);
      if (r.threadId) sendThread(r, briefText(board(), r), steer);
      else startThread(r);
      started.push(r);
      focus = { id: r.id, name: r.short };
      return;
    }
    if (tag.kind === "open") {
      if (actions.openTask && !WANTS_RAW_THREAD.test(words)) {
        const shouldPreferCard = isTaskReviewAsk(words) || Boolean(actions.canOpenTask?.(tag.ref));
        if (shouldPreferCard) {
          const cardNav = actions.openTask(tag.ref);
          if (cardNav.ok) {
            screen = cardNav.title;
            lastVoiceNav = { kind: "open", title: cardNav.title };
            focus = { id: null, name: cardNav.title };
            opened?.push(tag);
            return;
          }
          if (cardNav.reason === "unclear") {
            unclear.push(tag.ref);
            return;
          }
        }
      }
      const thread = openTarget(tag.ref);
      if (thread === "unclear") {
        unclear.push(tag.ref);
        return;
      }
      if (!thread) return;
      screen = thread.title;
      lastVoiceNav = { kind: "open", title: thread.title };
      const r = requests.find((q) => q.threadId === thread.threadId);
      focus = r ? { id: r.id, name: r.short } : { id: null, name: thread.title };
      actions.open(thread.threadId);
      opened?.push(tag);
      return;
    }
    if (!("ref" in tag)) return;
    const r = find(tag.ref);
    if (!r) return;
    focus = { id: r.id, name: r.short };
    if (tag.kind === "resume") {
      did.push({ r, how: "resume", started: !r.threadId });
      r.question = undefined;
      r.taskDetails = undefined;
      if (r.threadId) sendThread(r, words || `Go on with your request: ${r.topic}`);
      else startThread(r);
      started.push(r);
      return;
    }
    // work-same: each thread gets only its part; a news turn has no user words.
    const tagText = tag.kind === "work-same" ? tag.text : undefined;
    const steer = spokenSteer(tag.kind === "work-same" ? tag.steer : undefined, words);
    const text = tagText ?? (words || `Go on with your request: ${r.topic}`);
    did.push({ r, how: "more", got: tagText, started: r.state !== "question" && !r.threadId });
    if (r.state === "question") return answerThread(r, text, steer);
    r.question = undefined;
    r.taskDetails = undefined;
    const part =
      tagText ??
      (split
        ? `${words}\n(Only the part about "${r.topic}" is for you. The rest goes to other threads: do not do it or report on it.)`
        : text);
    if (r.threadId) sendThread(r, part, steer);
    else startThread(r);
    started.push(r);
  };

  /** "X waits for a free thread." when work had to wait, so the user knows. */
  const waitLine = (started: ReadonlyArray<Request>) => {
    const queued = started.filter((r) => r.state === "queued").map((r) => r.short);
    if (!queued.length) return "";
    return queued.length === 1
      ? ` ${capital(queued[0] ?? "")} waits for a free thread.`
      : ` ${capital(queued.slice(0, -1).join(", "))} and ${queued.at(-1)} wait for a free thread.`;
  };

  /** Jobs told in a line the user cut off before hearing them are not told. */
  const checkCuts = (talk: ReadonlyArray<TalkLine>): TalkLine[] => {
    const cut: TalkLine[] = [];
    for (const line of talk) {
      const key = line.key ?? line.atMs;
      if ((line.who !== "helper" && line.who !== "thread") || !isCut(line) || seenCuts.has(key)) {
        continue;
      }
      seenCuts.add(key);
      cut.push(line);
      if (line.who === "helper") {
        const told = (lineJobs.get(line.text) ?? []).flatMap((id) => find(id) ?? []);
        const heard = heardJobs(line, told);
        for (const r of told) if (!heard.includes(r) && r.told === "yes") r.told = "no";
      }
    }
    return cut;
  };

  const noRepeat = (speech: string, words: string, fresh: ReadonlyArray<string>) =>
    dropRepeats(speech, { words, jobs: requests, fresh }).speech;

  /** News the user did not ask about is one fact: a sentence about it stops at ";". */
  const oneFact = (speech: string, words: string, ids: ReadonlyArray<string>) => {
    if (!speech || !ids.length || isSummaryAsk(words)) return speech;
    const told = ids.flatMap((id) => find(id) ?? []).filter((r) => !names(words, r));
    return sentences(speech)
      .map((s) => {
        const i = s.indexOf(";");
        if (i < 0 || !told.some((r) => names(s, r))) return s;
        return `${s.slice(0, i).trim().replace(/[,:]$/, "")}.`;
      })
      .join(" ");
  };

  const markTold = (n: News) => {
    n.state = "told";
    const r = find(n.req);
    if (!r) return;
    r.told = "yes";
    r.toldResult = r.result;
  };

  const pending = () => news.filter((n) => n.state === "waiting");

  /**
   * Picks waiting news for the next turn: at most one waiting task at a time so several cards
   * never pile onto one call. Results (`done`/`failed`) are never held behind a task.
   */
  const selectPendingNews = (includeSecondLook: boolean): News[] => {
    const out: News[] = [];
    let hasTask = false;
    let hasQuestion = false;
    for (const n of pending()) {
      if (!includeSecondLook && n.about) continue;
      if (n.kind === "question") {
        if (asking !== null) continue;
        if (n.task) {
          if (hasTask || hasQuestion) continue;
          hasTask = true;
        } else {
          if (hasTask) continue;
          hasQuestion = true;
        }
      }
      out.push(n);
    }
    return out;
  };

  const pendingBlock = (items: ReadonlyArray<News>, snapshot = board()) =>
    newsBlock(snapshot, items, {
      asking,
      waiting: news
        .filter((n) => n.kind === "question" && n.state === "waiting" && !items.includes(n))
        .map((n) => n.req),
    });

  /** News folded into an answer to the user: told, asked, answered from the talk, read aloud. */
  const newsInTurn = (raw: string, spoken: string, items: ReadonlyArray<News>) => {
    const tags = readNewsTags(raw);
    for (const a of tags.answers) {
      const r = find(a.req);
      if (r?.state === "question") answerThread(r, a.text);
    }
    const reads = tags.reads.flatMap((id) => {
      const r = find(id);
      if (!r) return [];
      if (r.state === "question") {
        refreshQuestionDetails(r);
        const line = spokenTaskReadout(r.question, r.taskDetails);
        return line ? [line] : [];
      }
      const line = r.result ?? r.question;
      return line ? [line] : [];
    });
    const said = spoken.toLowerCase();
    for (const n of items) {
      const r = find(n.req);
      if (!r || n.state !== "waiting") continue;
      const named = r.short
        .toLowerCase()
        .split(/\s+/)
        .some((w) => w.length > 3 && said.includes(w));
      const asked =
        tags.asks.includes(n.req) ||
        (n.kind === "question" &&
          !asking &&
          ((named && said.includes("?")) ||
            (n.task === true && (tags.told.includes(n.req) || named))));
      if (!tags.told.includes(n.req) && !asked && (n.kind === "question" || !named)) continue;
      markTold(n);
      if (n.kind === "question") {
        asking = { reqs: [...(asking?.reqs ?? []), n.req], text: spoken };
        r.askedUser = true;
      }
    }
    return reads;
  };

  /** Words that go to the call thread as today stay on the board, so no later turn redoes them. */
  const handOff = (words: string): CallHelperReply => {
    if (words.trim()) {
      const r = newRequest({
        topic: "",
        words,
        main: true,
        thread: null,
        parent: null,
        split: false,
      });
      // The call thread answers for itself. Keep the request open until its turn ends.
      r.handed = true;
      r.told = "yes";
      actions.follow?.(callThread.threadId);
    }
    return { speech: "", hold: false, handoff: true };
  };

  /**
   * One note to the call's main thread per user turn that put work in other threads, sent once
   * that work has started or sent. Its reply comes back here and never delays, repeats or fails
   * a job: "Fine." is dropped, anything else is told once as news.
   */
  const secondLook = (words: string, atMs: number, did: ReadonlyArray<Did>) => {
    const look = actions.look;
    const jobs = did.filter((d) => !d.r.main);
    if (!look || !jobs.length || !deps.secondLook?.() || callThread.title !== SECOND_LOOK_THREAD)
      return;
    void Promise.allSettled(jobs.map((d) => d.r.sending)).then(async () => {
      const kept = jobs.filter((d) => d.r.state !== "failed");
      if (closed || !kept.length) return;
      const now = board();
      const text = secondLookNote({
        heard: words,
        at: deps.clock(atMs),
        screen: now.screen,
        talk: now.talk,
        jobs: kept.map(({ r, how, got }) => ({
          how,
          thread: r.thread,
          link: r.threadId ? (actions.link?.(r.threadId) ?? null) : null,
          topic: r.topic,
          got: got && got.trim() !== words.trim() ? got : null,
          waiting: r.state === "queued",
        })),
      });
      let settled: LookSettled;
      try {
        settled = await look(text);
      } catch (error) {
        report(error);
        return;
      }
      if (closed) return;
      if (settled.kind === "failed") return report(new Error("Second look: the turn failed."));
      const line =
        settled.kind === "approval"
          ? "The main thread's second look waits for your approval in the thread."
          : settled.kind === "question"
            ? "The main thread's second look waits for your answer to its question in the thread."
            : readThreadReply(settled).line;
      if (settled.kind === "done" && (!settled.text.trim() || isFineReply(settled.text))) return;
      const where = kept.map((d) => `"${d.r.short}" in "${d.r.thread}"`);
      const names = [...new Set(where)].join(", ");
      news.push({
        req: `S${++looks}`,
        kind: "done",
        line,
        about: `${names} (from ${deps.clock(atMs)})`,
        fixed: settled.acted,
        state: "waiting",
      });
      scheduleNews(600);
    });
  };

  const userTurn = async (
    words: string,
    signal: AbortSignal,
    ran: HelperTag[],
    did: Did[],
    onConversed: () => void,
  ): Promise<CallHelperReply> => {
    lookAsk = null;
    const atMs = deps.now();
    const talk = deps.talk();
    const cuts = checkCuts(talk);
    // A second look's correction waits for a quiet moment, so it is told once and on its own.
    const items = selectPendingNews(false);
    const askers = (asking?.reqs ?? [])
      .flatMap((id) => find(id) ?? [])
      .filter((r) => r.state === "question" && !r.task);
    const threadAsk =
      askers.length && asking
        ? {
            ids: askers.map((r) => r.id),
            names: askers.map((r) => `${r.id} (${r.short})`).join(", "),
            text: asking.text,
          }
        : null;
    const offered = ownAsk?.start && SAYS_YES.test(words.trim()) ? ownAsk.start : null;
    if (ownAsk?.start) ownAsk = { text: ownAsk.text };
    const currentBoard = board();
    const activeCard = actions.activeTaskCard?.() ?? null;
    const checkWords = lastQuiet ? `${lastQuiet} ${words}` : words;
    const hasWaitingTask = waitingTaskMatchesUtterance(currentBoard, checkWords);
    const activeCardNote = activeCard
      ? `\n\nOpen Design Area card: "${activeCard.title}"${activeCard.badge ? ` [${activeCard.badge}]` : ""}${activeCard.triageActive && activeCard.position && activeCard.total ? ` (Guided Triage ${activeCard.position} of ${activeCard.total})` : ""}.`
      : "";
    const notes =
      (ownAsk
        ? `\n\nYour last turn asked the user: "${ownAsk.text}". If these words answer it, act on that answer too, also when they hold other jobs.`
        : "") +
      (offered
        ? `\n\nThe user said yes to your offer to start: "${offered}". Do it now with the right work tag.`
        : "") +
      activeCardNote +
      shortAnswerNote({ words, ownAsk: Boolean(ownAsk), lastVague, threadAsk }) +
      cutNote(cuts) +
      (items.length || asking ? `\n\n${pendingBlock(items, currentBoard)}` : "");
    const context = `${formatBoard(currentBoard, words)}${notes}`;
    let raw: string;
    try {
      raw = await deps.converse({ context, utterance: words }, signal);
    } catch (error) {
      if (signal.aborted) return { speech: "", hold: false, handoff: true };
      report(error);
      return handOff(words);
    }
    onConversed();
    const readResponse = (reply: string) =>
      readReply(reply, checkWords, {
        afterAsk: Boolean(ownAsk),
        names: openable(),
        canOpen: (name) => openTarget(name) !== undefined,
        canOpenTask: (name) => actions.canOpenTask?.(name) ?? false,
        hasWaitingTask,
      });
    let read = readResponse(raw);
    let tags = read.tags;
    let speech = read.speech;
    // No words and no known tag (empty, unknown or cut off): the call thread gets the words.
    // An answer or {read R#} news tag is work done, even with nothing else to say.
    const hasNewsAction = () => {
      const nt = readNewsTags(raw);
      return nt.answers.length > 0 || nt.reads.length > 0;
    };
    if (
      read.guard === "tag spoken as words" ||
      (!read.tags.length && !read.speech.trim() && !hasNewsAction())
    )
      return handOff(words);
    if (read.guard === "too long") {
      if (!tags.length) return { speech: LOST_LINE, hold: false, handoff: false };
      speech = sentences(speech)[0] ?? speech.split(/\s+/).slice(0, 15).join(" ");
    }
    // A clear "new task" from the user wins over sending the words to an old request.
    const newTask = NEW_TASK.exec(words);
    if (newTask && !tags.some((t) => t.kind === "work-new")) {
      const rest =
        words
          .slice(newTask[0].length)
          .replace(/[.!?]+$/, "")
          .trim() || words;
      tags = [
        { kind: "work-new", ref: rest },
        ...tags.filter((t) => t.kind === "stop" || t.kind === "open" || t.kind === "back"),
      ];
      speech = "Starting that as a new task.";
    }
    // A yes to the fallback's offer starts the offered words, if the reply still started nothing.
    if (offered && !tags.some((t) => DOES.has(t.kind))) {
      tags = [{ kind: "work-new", ref: offered.replace(/[.!?]+$/, "").trim() }, ...tags];
      speech = "Starting that now.";
    }
    speech = dropNotes(speech).speech;
    // A refusal of something a thread could do: the call's own thread has the tools, so it does it.
    if (!tags.some((t) => DOES.has(t.kind)) && REFUSES.test(speech)) return handOff(words);
    // A spoken promise of work with no work in the turn: ask once more, then say what is true.
    const promised = tags.some((t) => DOES.has(t.kind) || UI_ACTION_TAGS.has(t.kind))
      ? []
      : workClaims(speech, { jobs: requests, atMs, words });
    let fallback: string | null = null;
    if (promised.length && !signal.aborted) {
      let again: string | null = null;
      try {
        again = await deps.converse(
          {
            context: `Your reply said "${promised.join(" ")}" but had no tag that starts or sends that work. Reply again in full: the tags for that work, then what you say. If no work should start, say plainly that it has not started.`,
            utterance: words,
          },
          signal,
        );
      } catch {
        again = null;
      }
      const read2 = again === null ? null : readResponse(again);
      if (read2?.guard === "tag spoken as words") return handOff(words);
      if (
        read2 &&
        !read2.guard &&
        (read2.tags.some((t) => DOES.has(t.kind)) ||
          !workClaims(read2.speech, { jobs: requests, atMs, words }).length)
      ) {
        read = read2;
        tags = read2.tags;
        speech = read2.speech;
        raw = again ?? raw;
      } else {
        // Say what is true: a job the words name that already ended is told as ended.
        const ended = requests.filter(
          (q) =>
            !q.kid && ENDED_SAID[q.state] && (names(words, q) || promised.some((s) => names(s, q))),
        );
        const runningNow = requests.filter((q) => q.state === "working" && !q.kid && !q.main);
        fallback = ended.length
          ? [
              ...(isQuestion(words) ? [] : ["Nothing new started."]),
              ...ended.map((q) => `"${q.short}" ${ENDED_SAID[q.state]}`),
            ].join(" ")
          : runningNow.length
            ? `Nothing new started. Running now: ${runningNow.map((q) => q.short).join(", ")}.`
            : NOT_STARTED;
        if (fallback === lastFallback) {
          lastFallback = null;
          return handOff(words);
        }
        speech = fallback;
      }
    }
    lastFallback = fallback;
    if (signal.aborted) return { speech: "", hold: false, handoff: false };
    ({ tags, speech } = keepShortAnswer(tags, speech, words));
    const quietOnly =
      tags.length > 0 && tags.every((t) => t.kind === "quiet" || t.kind === "silent");
    if (!quietOnly) {
      ownAsk = tags.some((t) => t.kind === "ask")
        ? { text: speech }
        : fallback === NOT_STARTED
          ? { text: speech, ...(isQuestion(words) ? {} : { start: words }) }
          : null;
      lastVague =
        isVague(words) &&
        !ownAsk &&
        tags.some((t) => ["open", "work-same", "work-in"].includes(t.kind))
          ? { words, did: tags.map((t) => t.kind).join(" + ") }
          : null;
    }
    lastQuiet = tags.some((t) => t.kind === "quiet") ? checkWords : null;
    const split =
      tags.filter((t) => ["work-new", "work-in", "work-same"].includes(t.kind)).length > 1;
    const started: Request[] = [];
    const stops: Promise<string>[] = [];
    const stopped: Array<Request | undefined> = [];
    const stopTags: HelperTag[] = [];
    let backResult: CallHelperGoBackResult | null = null;
    let taskFeedback: string | null = null;
    unclear = [];
    const applyTaskNav = (tag: HelperTag, result: CallHelperTaskNavResult, emptyLine: string) => {
      if (result.ok) {
        screen = result.title;
        lastVoiceNav = { kind: "open", title: result.title };
        focus = { id: null, name: result.title };
        ran.push(tag);
        return;
      }
      if (result.reason === "unclear" && "ref" in tag) {
        unclear.push(tag.ref);
        return;
      }
      taskFeedback = result.reason === "not_found" ? NO_MATCHING_CARD : emptyLine;
    };
    for (const tag of tags) {
      if (tag.kind === "later") {
        if (putAside(tag.ref)) ran.push(tag);
      } else if (tag.kind === "open-task") {
        const result = actions.openTask?.(tag.ref) ?? { ok: false, reason: "empty" };
        applyTaskNav(tag, result, NO_WAITING_CARDS);
      } else if (tag.kind === "triage-start") {
        const result = actions.startTriage?.() ?? { ok: false, reason: "empty" };
        applyTaskNav(tag, result, NO_WAITING_CARDS);
      } else if (tag.kind === "next-task") {
        const result = actions.nextTask?.() ?? { ok: false, reason: "empty" };
        applyTaskNav(tag, result, NO_WAITING_CARDS);
      } else if (tag.kind === "skip-task") {
        const result = actions.skipTask?.() ?? { ok: false, reason: "empty" };
        applyTaskNav(tag, result, NO_WAITING_CARDS);
      } else if (tag.kind === "card-note") {
        const result = actions.appendCardNote?.(tag.text) ?? { ok: false };
        if (result.ok) {
          ran.push(tag);
        } else {
          taskFeedback = NO_OPEN_CARD_FOR_NOTE;
        }
      } else if (tag.kind === "back") {
        const result = actions.goBack?.() ?? { ok: false };
        backResult = result;
        if (result.ok) {
          if (result.title) {
            screen = result.title;
            lastVoiceNav = { kind: "back", title: result.title };
            const r = requests.find((q) => q.thread.toLowerCase() === result.title!.toLowerCase());
            focus = r ? { id: r.id, name: r.short } : { id: null, name: result.title };
          } else {
            lastVoiceNav = null;
          }
          ran.push(tag);
        }
      } else if (tag.kind === "stop") {
        stopTags.push(tag);
        stopped.push(find(tag.ref));
        stops.push(stopRequest(tag.ref));
      } else {
        const before = did.length;
        doWork(tag, words, split, started, did, ran);
        if (did.length > before) ran.push(tag);
      }
    }
    if (taskFeedback !== null && ran.length === 0 && started.length === 0 && stops.length === 0) {
      speech = taskFeedback;
    }
    if (backResult !== null) {
      const hasOtherActions =
        started.length > 0 || stops.length > 0 || tags.some((t) => t.kind !== "back");
      if (!backResult.ok) {
        speech = hasOtherActions
          ? [speech, NO_BACK_HISTORY].filter(Boolean).join(" ")
          : NO_BACK_HISTORY;
      } else if (backResult.title) {
        if (
          !hasOtherActions &&
          (!speech.trim() || !speech.toLowerCase().includes(backResult.title.toLowerCase()))
        ) {
          speech = `Back to ${backResult.title}.`;
        }
      } else if (!hasOtherActions) {
        speech = "Going back.";
      }
    }
    const unclearName = unclear[0];
    if (unclearName !== undefined) {
      const choices = listed()
        .filter(
          (t) =>
            t.project !== undefined &&
            t.title.toLowerCase().startsWith(`${unclearName.toLowerCase()} (`),
        )
        .map((t) => `"${t.title}"`);
      speech = choices.length
        ? `Which "${unclearName}" do you mean: ${choices.join(" or ")}?`
        : `More than one thread fits "${unclearName}". Which one do you mean?`;
      ownAsk = { text: speech };
    }
    if (stops.length) {
      pump();
      const said = await Promise.all(stops);
      for (const [i, r] of stopped.entries())
        if (r && (said[i] === "I told it to stop." || said[i] === STOP_QUEUED)) {
          did.push({ r, how: "stop" });
          const stopTag = stopTags[i];
          if (stopTag) ran.push(stopTag);
        }
      const lines = new Set(said);
      if (started.some((r) => r.state === "working")) lines.add("On it.");
      speech = [...lines].filter(Boolean).join(" ");
    }
    if (tags.some((t) => t.kind === "quiet" || t.kind === "silent" || t.kind === "hold"))
      return { speech: "", hold: tags.some((t) => t.kind === "hold"), handoff: false };
    secondLook(words, atMs, did);
    const ids = items.map((n) => n.req);
    const unfiltered = speech;
    speech = oneFact(noRepeat(speech, words, ids), words, ids) || (started.length ? "On it." : "");
    const next = sentences(speech).find((s) => NEXT_STEP.test(s));
    if (next) for (const r of started) r.next = next;
    const reads = newsInTurn(raw, speech, items);
    speech = `${speech}${waitLine(started)}`.trim();
    const told = items.filter((n) => n.state === "told").map((n) => n.req);
    const line = [speech, ...reads].filter(Boolean).join(" ");
    // Nothing to say and nothing done hands off, unless the repeat filter emptied it on purpose.
    if (!line && !tags.length && !unfiltered.trim() && !hasNewsAction()) return handOff(words);
    if (line) lineJobs.set(line, told);
    return { speech: line, hold: false, handoff: false };
  };

  /**
   * A short answer while a question is open belongs to the thread that asked, unless the words
   * name another, say it is for all of them, or the others are parts of the same job.
   */
  const keepShortAnswer = (tags: HelperTag[], speech: string, words: string) => {
    const askerIds =
      asking?.reqs ?? requests.filter((q) => q.state === "question").map((q) => q.id);
    if (!askerIds.length || words.trim().split(/\s+/).length > 10) return { tags, speech };
    const low = ` ${words.toLowerCase().replace(/[^a-z0-9 ]+/g, " ")} `;
    const named = (r: Request) =>
      r.short
        .toLowerCase()
        .split(/\s+/)
        .some((w) => w.length > 3 && low.includes(` ${w.replace(/s$/, "")}`));
    const askers = askerIds.flatMap((id) => find(id) ?? []).filter((r) => !r.task);
    if (!askers.length) return { tags, speech };
    const kin = (r: Request) =>
      askers.some((a) => (a.parent && a.parent === r.parent) || (a.from && a.from === r.from));
    const question = asking?.text ?? askers[0]?.question ?? "";
    const asked = askers.map((r) => r.short).join(", ");
    const dropped: Request[] = [];
    const kept = tags.map((tag): HelperTag | null => {
      if (tag.kind !== "work-same" || askerIds.includes(tag.ref)) return tag;
      const r = find(tag.ref);
      if (!r || named(r)) return tag;
      if (FOR_ALL.test(words) || kin(r))
        return tag.text
          ? tag
          : {
              ...tag,
              // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
              text: `The user answered a question from ${asked} ("${question}"): "${words}". The answer is for your request too.`,
            };
      dropped.push(r);
      return null;
    });
    const keptTags = kept.filter((t): t is HelperTag => t !== null);
    if (!dropped.length) return { tags: keptTags, speech };
    const claimsAll =
      FOR_ALL.test(speech) ||
      /\b(two|three|four|five|six|seven|eight|nine|ten|\d+)\b/i.test(speech) ||
      dropped.some((r) => speech.toLowerCase().includes(r.short.toLowerCase()));
    return { tags: keptTags, speech: claimsAll ? `Sent that to ${asked}.` : speech };
  };

  const newsIn = (r: Request, needsUser = false) => {
    if (closed) return;
    const kind = r.state === "done" ? "done" : r.state === "question" ? "question" : "failed";
    const line = (kind === "question" ? r.question : r.result) ?? "";
    r.told = "no";
    // Never ask again what was answered: the earlier answer goes back to the thread.
    const before =
      kind === "question" && !r.task ? r.qa.find((x) => sameQuestion(x.q, line)) : undefined;
    if (before) {
      r.question = undefined;
      r.taskDetails = undefined;
      sendThread(
        r,
        `Your question was already answered. Question: "${before.q}" Answer: "${before.a}"`,
      );
      return;
    }
    news.push({
      req: r.id,
      kind,
      line,
      needsUser,
      ...(r.task ? { task: true } : {}),
      state: "waiting",
    });
    scheduleNews(600);
  };

  const scheduleNews = (ms: number) => {
    if (newsTimer) clearTimeout(newsTimer);
    if (closed) return;
    newsTimer = setTimeout(tryNews, ms);
  };
  let quietSince: number | null = null;
  const tryNews = () => {
    newsTimer = null;
    const items = selectPendingNews(true);
    if (!items.length || closed) return;
    if (deps.busy()) {
      quietSince = null;
      return scheduleNews(NEWS_RETRY_MS);
    }
    quietSince ??= deps.now();
    if (deps.now() - quietSince < NEWS_QUIET_MS) return scheduleNews(NEWS_RETRY_MS);
    quietSince = null;
    void serial(async () => {
      // Leave questions, failures, requested follow-ups and the current job with the helper.
      const ready = await Promise.all(
        items.map(async (n) => {
          const r = find(n.req);
          if (
            !actions.newsJudge ||
            !r ||
            n.state !== "waiting" ||
            n.kind !== "done" ||
            n.needsUser ||
            n.about ||
            n.task ||
            r.next ||
            r.main ||
            !focus ||
            focus.id === r.id ||
            focus.name === r.thread ||
            focus.name === r.short
          )
            return n;
          const candidate = {
            kind: "reply",
            origin: "agent_message",
            text: n.line,
            final: true,
          } as const;
          const local = readoutTier0(candidate);
          if (!local?.escalate || local.decision !== "hold_silent") return n;
          const judge = actions.newsJudge(r.thread, focus.name);
          if (!judge) return n;
          const verdict = await new Promise<ReadoutVerdict>((resolve) => {
            decideReadout(candidate, resolve, judge);
          });
          if (closed || n.state !== "waiting") return null;
          if (verdict.decision === "speak" || (verdict.tier === "tier0" && judge.shadow)) return n;
          if (
            verdict.decision === "brief_chime" ||
            (verdict.tier === "tier0" && actions.screen?.()?.front === false)
          ) {
            actions.newsCue?.(r.thread, deps.announce);
          }
          // The board still says "not told". Do not pay for a retry at every quiet moment.
          n.state = "held";
          return null;
        }),
      );
      const admitted = ready.filter((n): n is News => n !== null && n.state === "waiting");
      if (admitted.length) await newsTurn(admitted);
    })
      .catch(report)
      .finally(() => {
        if (pending().length) scheduleNews(NEWS_QUIET_MS);
      });
  };

  const plainNews = (items: ReadonlyArray<News>) =>
    items
      .map((n) => {
        const r = find(n.req);
        const name = capital(r?.short ?? "");
        if (n.about) return n.line;
        if (n.kind === "failed" && n.line === STOP_FAILED) return STOP_FAILED;
        if (n.kind === "done") return `${name}: done.`;
        if (n.kind === "failed") return `${name}: failed.`;
        return n.task
          ? // oxlint-disable-next-line t3code/no-untranslated-copy -- English voice fallback
            `A task waits in Tasks for ${r?.short ?? "that"}.`
          : `${name} asks: ${n.line}`;
      })
      .join(" ");

  const newsTurn = async (items: ReadonlyArray<News>) => {
    if (closed || items.every((n) => n.state !== "waiting")) return;
    checkCuts(deps.talk());
    const open = lookAsk
      ? `\n\nYour last line asked the user: "${lookAsk}". They have not answered yet: never answer it yourself.`
      : "";
    const currentBoard = board();
    const context = `${formatBoard(currentBoard)}\n\n${pendingBlock(items, currentBoard)}${open}`;
    const abort = new AbortController();
    let raw: string | null = null;
    try {
      raw = await deps.converse({ context, utterance: "" }, abort.signal);
    } catch (error) {
      report(error);
    }
    if (closed) return;
    let speech = raw === null ? "" : spokenPart(raw);
    let tags = readNewsTags(raw ?? "");
    let work = readTags(raw ?? "").filter((t) => NEWS_WORK.has(t.kind));
    const claims =
      raw !== null && !work.length ? workClaims(speech, { jobs: requests, atMs: deps.now() }) : [];
    if (claims.length) {
      let again: string | null = null;
      try {
        again = await deps.converse(
          {
            context: `Your reply said "${claims.join(" ")}" but had no tag that starts or sends that work. Reply again in full: the news tags, the work tags, then what you say. If no work should start now, give only the news.`,
            utterance: "",
          },
          abort.signal,
        );
      } catch {
        again = null;
      }
      const speech2 = again === null ? "" : spokenPart(again);
      const work2 = readTags(again ?? "").filter((t) => NEWS_WORK.has(t.kind));
      if (
        again !== null &&
        (work2.length ||
          (speech2 && !workClaims(speech2, { jobs: requests, atMs: deps.now() }).length))
      ) {
        [work, speech, tags] = [work2, speech2, readNewsTags(again)];
      } else {
        speech = speech
          .split(/(?<=[.!?])\s+/)
          .filter((s) => !claims.includes(s.trim()))
          .join(" ");
      }
    }
    if (closed) return;
    if (tags.later && !work.length && items.every((n) => n.kind === "done" && !n.about)) return;
    for (const a of tags.answers) {
      const n = items.find((x) => x.req === a.req && x.kind === "question");
      const r = find(a.req);
      if (!n || !r) continue;
      n.state = "answered";
      answerThread(r, a.text);
    }
    const left = items.filter((n) => n.state !== "answered");
    const started: Request[] = [];
    const newsDid: Did[] = [];
    const newsRan: HelperTag[] = [];
    for (const tag of work) {
      const before = newsDid.length;
      doWork(tag, "", work.length > 1, started, newsDid, newsRan);
      if (newsDid.length > before) newsRan.push(tag);
    }
    if (newsRan.length) deps.onActions?.(newsRan, workActionsOf(newsDid));
    if (work.length)
      for (const n of items) {
        const r = find(n.req);
        if (r) r.next = undefined;
      }
    if (raw === null || !speech) speech = left.length ? plainNews(left) : "";
    if (started.length && !speech) speech = `Started: ${started.map((r) => r.short).join(", ")}.`;
    const semi = speech.indexOf(";");
    if (raw !== null && semi > 0 && left.every((n) => n.kind === "done"))
      speech = `${speech.slice(0, semi).trim().replace(/[,:]$/, "")}.`;
    // Each number said must be in a thread's own words; otherwise say the thread's own line.
    const allowed = new Set([
      ...left.flatMap((n) => {
        const r = find(n.req);
        return [
          ...numbersIn(n.line),
          ...numbersIn(r?.topic ?? ""),
          ...numbersIn(r?.taskDetails ?? ""),
        ];
      }),
      String(started.length),
      ...work.flatMap((t) => ("ref" in t ? [...numbersIn(t.ref)] : [])),
    ]);
    if ([...numbersIn(speech)].some((x) => !allowed.has(x)) && left.length)
      speech = left.map((n) => plainNews([n])).join(" ");
    const questions = left.filter((n) => n.kind === "question");
    const asked = tags.asks.length
      ? questions.filter((n) => tags.asks.includes(n.req))
      : questions.slice(0, asking ? 0 : questions.length);
    for (const n of left) {
      if (n.kind === "question" && !asked.includes(n)) continue;
      // A second look is told once, whatever the tags say.
      if (
        !n.about &&
        tags.told.length &&
        n.kind !== "question" &&
        !tags.told.includes(n.req) &&
        raw !== null
      )
        continue;
      markTold(n);
    }
    if (asked.length) {
      asking = { reqs: asked.map((n) => n.req), text: speech };
      for (const n of asked) {
        const r = find(n.req);
        if (r) r.askedUser = true;
      }
    }
    speech = noRepeat(
      speech,
      "",
      left.map((n) => n.req),
    );
    if (started.length && speech && !STARTED_SAID.test(speech))
      speech = `${speech.trim()} ${started.length > 1 ? "A thread for each has started." : "A thread for it has started."}`;
    speech = `${speech}${waitLine(started)}`.trim();
    if (!speech) return;
    lineJobs.set(
      speech,
      left.filter((n) => n.state === "told").map((n) => n.req),
    );
    // A second look that changed nothing may leave a question with the user: the answer is theirs.
    if (speech.includes("?") && left.some((n) => n.about && !n.fixed && n.state === "told")) {
      lookAsk = speech;
      ownAsk = { text: speech };
    }
    deps.announce(speech);
  };

  const runUserTurn = async (words: string, signal: AbortSignal): Promise<CallHelperReply> => {
    const ran: HelperTag[] = [];
    const did: Did[] = [];
    let conversed = false;
    try {
      return await userTurn(words, signal, ran, did, () => {
        conversed = true;
      });
    } finally {
      if (conversed) deps.onActions?.(ran, workActionsOf(did));
    }
  };

  return {
    /** One user turn, after the earlier ones. */
    respond: (words: string, signal: AbortSignal) => serial(() => runUserTurn(words, signal)),

    /** A thread's turn ended. Only the newest send to it counts. */
    threadSettled(threadId: string, settled: ThreadSettled): void {
      const r = requests
        .filter((q) => q.threadId === threadId && (q.state === "working" || q.state === "question"))
        .at(-1);
      if (!r || closed) return;
      if (settled.kind === "question-cleared") {
        const working = settled.text === "working";
        clearQuestion(r, !working);
        if (working) r.state = "working";
        return;
      }
      // The call thread already answered the user as today: the helper only records the end.
      if (r.handed) {
        if (settled.kind === "approval" || settled.kind === "question") {
          r.state = "question";
          r.question = readThreadReply(settled).line;
          r.task = settled.kind === "question";
          r.taskDetails = settled.taskDetails?.trim() || undefined;
        } else {
          r.state = settled.kind === "failed" ? "failed" : "done";
          r.task = false;
          r.taskDetails = undefined;
        }
        pump();
        return;
      }
      const reply = readThreadReply(settled);
      r.state = reply.state;
      r.task =
        reply.state === "question" &&
        (settled.kind === "question" ||
          (settled.kind === "done" && /^Task:\s*.+$/im.test(settled.text)));
      if (reply.state === "question") {
        r.question = reply.line;
        r.taskDetails = settled.taskDetails?.trim() || undefined;
      } else {
        r.result = reply.line;
        r.taskDetails = undefined;
      }
      // A shortened Spoken line must never hide a question or failure elsewhere in the result.
      const full = readoutTier0({
        kind: "reply",
        origin: "agent_message",
        text: settled.text,
        final: true,
      });
      newsIn(r, full?.decision === "speak");
      pump();
    },

    /** Threads whose replies come back through the helper, never read out by the thread itself. */
    owns(threadId: string): boolean {
      return requests.some(
        (q) =>
          q.threadId === threadId &&
          !q.handed &&
          (!q.main || q.state === "working" || q.state === "question" || q.state === "queued"),
      );
    },

    /** Threads to watch for finished turns. */
    watched(): string[] {
      return [
        ...new Set(
          requests.flatMap((q) => (q.threadId && q.state === "working" ? [q.threadId] : [])),
        ),
      ];
    },

    requests: (): ReadonlyArray<BoardRequest> => requests,

    /** Snapshot of the open Design Area card and Guided Triage state, if any. */
    activeCard: (): CallHelperActiveCard | null => actions.activeTaskCard?.() ?? null,

    close(): void {
      closed = true;
      if (newsTimer) clearTimeout(newsTimer);
    },
  };
}

export type CallHelper = ReturnType<typeof createCallHelper>;
