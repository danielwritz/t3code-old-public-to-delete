// Fork-only: the board each helper turn starts with, the brief each started thread gets, and the
// news block, ported from the approved Call Lab rules. Everything here is written from facts.
import type { ActiveSurface } from "../../../screenThread/screenThreadState";
import {
  asHeard,
  heardPart,
  isCut,
  sentences,
  type JobWords,
  type TalkLine,
} from "./callHelperWords";

export type RequestState = "working" | "queued" | "question" | "done" | "failed" | "cancelled";

export interface BoardRequest extends JobWords {
  readonly state: RequestState;
  readonly parent: string | null;
  readonly team: boolean;
  readonly split: boolean;
  readonly from: string | null;
  readonly words: string;
  readonly told: "started" | "no" | "yes";
  readonly question?: string | undefined;
  /** True when the open prompt is a Task card waiting in Tasks (not a plain spoken question). */
  readonly task?: boolean;
  /** Bounded plain-text details for a waiting task/question (context, visuals, options, mode). */
  readonly taskDetails?: string | undefined;
  readonly qa: ReadonlyArray<{ readonly q: string; readonly a: string }>;
  readonly next?: string | undefined;
}

export interface BoardThread {
  readonly name: string;
  readonly about: string;
  /** Prompt text when an already-waiting board thread has a loaded pending question. */
  readonly waitingQuestion?: string | undefined;
  /** Bounded plain-text details for an already-waiting board thread with a loaded task/question. */
  readonly taskDetails?: string | undefined;
}

/** An active durable decision card loaded in the environment's workflow store. */
export interface BoardDecisionCard {
  readonly id: string;
  readonly title: string;
  readonly ownerThreadId?: string | null;
  readonly ownerTitle?: string | null;
  readonly taskDetails: string;
}

/** What the user sees. `front` is null when only the helper's last `{open}` is known. */
export interface ScreenNow {
  readonly title: string | null;
  readonly front: boolean | null;
  /** Optional active non-thread or overlay surface (Tasks page or open Design Area card). */
  readonly surface?: ActiveSurface | null;
}

/** A message the user typed into the call's own thread, on the call's clock. */
export interface TypedLine {
  readonly text: string;
  readonly atMs: number;
}

export interface BoardInput {
  /** The call's own thread. */
  readonly title: string;
  readonly screen: ScreenNow | null;
  /** Active Tasks page or open Design Area card shown in T3 Code, when any. */
  readonly activeSurface?: ActiveSurface | null | undefined;
  /** Recently visited openable thread titles in this window, newest first (up to 6). */
  readonly screenHistory?: ReadonlyArray<string>;
  /** Set when the newest screen switch was triggered by Call Helper (`{open}` or `{back}`). */
  readonly lastScreenSwitchByVoice?: "open" | "back" | null;
  readonly focus: { readonly id: string | null; readonly name: string } | null;
  /** Threads the user can name in this project, besides the call's own. */
  readonly known: ReadonlyArray<BoardThread>;
  /** The call thread's own latest reply, so its news is on the board too. */
  readonly callLatest: string | null;
  /** Prompt text when the call thread itself has a loaded waiting task/question without a request. */
  readonly callWaitingQuestion?: string | undefined;
  /** Bounded plain-text details when the call thread itself is waiting without a request. */
  readonly callTaskDetails?: string | undefined;
  /** What the user typed into the call's own thread during the call, oldest first. */
  readonly typed?: ReadonlyArray<TypedLine>;
  /** The Everything call: the user can name any open thread, even one not on the board. */
  readonly hub?: boolean;
  readonly requests: ReadonlyArray<BoardRequest>;
  /** Active durable workflow decision cards waiting in Tasks. */
  readonly waitingCards?: ReadonlyArray<BoardDecisionCard>;
  readonly talk: ReadonlyArray<TalkLine>;
  readonly nowMs: number;
  /** Turns a time from the call's clock into a spoken clock time. */
  readonly clock: (atMs: number) => string;
}

const cut = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
const age = (ms: number, now: number) => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
};
const cleanSurfaceField = (value: string | null | undefined, max: number): string => {
  if (!value) return "";
  const flat = value
    .replace(/[[\]"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cut(flat, max);
};

/** Plain one-line description of an active Tasks or Design Area surface for `<board>`. */
export function describeActiveSurface(surface: ActiveSurface): string {
  const base = surface.kind === "design-area" ? "Design Area" : "Tasks";
  const cardTitle = cleanSurfaceField(surface.cardTitle, 80);
  const ownerTitle = cleanSurfaceField(surface.ownerTitle, 60);
  const activeView = cleanSurfaceField(surface.activeView, 40);
  const details: string[] = [];
  if (ownerTitle) details.push(`from "${ownerTitle}"`);
  if (activeView) details.push(`view: ${activeView}`);
  const head = cardTitle ? `${base}: "${cardTitle}"` : base;
  return details.length ? `${head} (${details.join(", ")})` : head;
}

export const screenLine = (screen: ScreenNow | null, activeSurface?: ActiveSurface | null) => {
  const surface = activeSurface ?? screen?.surface ?? null;
  const title = screen?.title?.trim() || null;
  if (surface) {
    const label = describeActiveSurface(surface);
    if (screen?.front === false) {
      if (surface.kind === "design-area" && title) {
        // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
        return `Screen: T3 not in front; last showed ${label} over "${title}"`;
      }
      // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
      return `Screen: T3 not in front; last showed ${label}`;
    }
    if (surface.kind === "design-area" && title) {
      if (screen?.front === null) {
        // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
        return `Screen: ${label} (over thread "${title}")`;
      }
      // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
      return `Screen: ${label} (over thread "${title}", in front)`;
    }
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
    return `Screen: ${label} (in front)`;
  }
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  if (!title && screen?.front === false) return "Screen: T3 not in front";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  if (!title) return "Screen: no thread open";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  if (screen?.front === null) return `Screen: "${title}" (the last thread you opened)`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  if (screen?.front) return `Screen: "${title}" (in front)`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  return `Screen: T3 not in front; last showed "${title}"`;
};

const MAX_RECENT_SCREENS = 6;

/** Compact recent-screen line when at least one earlier visited thread exists besides the current screen. */
export function recentScreensLine(
  screenHistory: ReadonlyArray<string> | undefined,
  screen: ScreenNow | null,
  lastScreenSwitchByVoice?: "open" | "back" | null,
): string | null {
  if (!screenHistory?.length) return null;
  const titles: string[] = [];
  const seen = new Set<string>();
  for (const raw of screenHistory) {
    const title = raw.trim();
    if (!title) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    titles.push(title);
    if (titles.length >= MAX_RECENT_SCREENS) break;
  }
  const currentTitle = screen?.title?.trim() ?? null;
  const hasPrior =
    titles.length >= 2 ||
    (titles.length === 1 &&
      currentTitle !== null &&
      currentTitle.toLowerCase() !== titles[0]!.toLowerCase());
  if (!hasPrior) return null;
  const voiceNote =
    lastScreenSwitchByVoice === "open"
      ? " (last switch: voice {open})"
      : lastScreenSwitchByVoice === "back"
        ? " (last switch: voice {back})"
        : "";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  return `Recent screens (newest first): ${titles.map((t) => `"${t}"`).join(" <- ")}${voiceNote}`;
}

function stateWords(r: BoardRequest): string {
  switch (r.state) {
    case "question":
      return r.task
        ? // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
          `waiting in Tasks: "${r.question ?? ""}"`
        : `waiting for the user: "${r.question ?? ""}"`;
    case "done":
      return `done: "${cut(r.result ?? "", 120)}"`;
    case "failed":
      return `failed: "${cut(r.result ?? "", 120)}"`;
    case "cancelled":
      return "stop requested";
    case "queued":
      return "waiting for a free thread";
    default:
      return "working";
  }
}

const threadReadAloudLabel = (threadTitle?: string): string => {
  const title = threadTitle?.trim();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  return title ? `Thread "${title}", read aloud` : "Thread, read aloud";
};

/** A talk line for a model outside the helper: who said it aloud and what the user heard. */
export const saidAloud = (t: TalkLine) =>
  t.who === "thread"
    ? `${threadReadAloudLabel(t.threadTitle)}: ${asHeard(t)}`
    : `${t.who === "user" ? "User" : "Voice"} said aloud: ${asHeard(t)}`;

const normForMatch = (text: string): string =>
  text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const hasSubstantialMatch = (norm: string): boolean =>
  norm.length >= 20 || norm.split(" ").length >= 4;

/**
 * Checks whether the call thread's latest on-screen reply was read aloud during the call, so the
 * board never contradicts Recent talk with "(on screen, not read aloud)".
 */
function callLatestReadState(
  callLatest: string,
  callTitle: string,
  talk: ReadonlyArray<TalkLine>,
): "unread" | "read" | "cut" {
  const latestNorm = normForMatch(callLatest);
  if (!latestNorm) return "unread";
  const callTitleNorm = callTitle.trim().toLowerCase();
  for (let index = talk.length - 1; index >= 0; index -= 1) {
    const line = talk[index]!;
    if (line.who !== "thread") continue;
    const spokenTitle = line.threadTitle?.trim().toLowerCase();
    if (spokenTitle && callTitleNorm && spokenTitle !== callTitleNorm) continue;
    const lineNorm = normForMatch(line.text);
    if (!lineNorm) continue;
    if (lineNorm === latestNorm || lineNorm.includes(latestNorm)) {
      return isCut(line) ? "cut" : "read";
    }
    if (hasSubstantialMatch(lineNorm) && latestNorm.includes(lineNorm)) {
      return "cut";
    }
    const matchedSentence = sentences(line.text)
      .map(normForMatch)
      .some((s) => s.length >= 20 && s.split(" ").length >= 4 && latestNorm.includes(s));
    if (matchedSentence) {
      return isCut(line) ? "cut" : "read";
    }
  }
  return "unread";
}

function callLatestLabel(
  callLatest: string,
  callTitle: string,
  talk: ReadonlyArray<TalkLine>,
): string {
  const state = callLatestReadState(callLatest, callTitle, talk);
  const qualifier =
    state === "read"
      ? "read aloud"
      : state === "cut"
        ? "read aloud, cut off"
        : "on screen, not read aloud";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  return `. Its latest reply (${qualifier}): "${cut(callLatest, 300)}"`;
}

const threadOf = (input: BoardInput, r: BoardRequest) => (r.main ? input.title : r.thread);

/** Every thread with what it is for and its requests, so one sentence can reach several. */
export function boardText(input: BoardInput): string {
  const { requests, nowMs } = input;
  const out = [`<board now="${input.clock(nowMs)}">`];
  out.push(screenLine(input.screen, input.activeSurface));
  const history = recentScreensLine(
    input.screenHistory,
    input.screen,
    input.lastScreenSwitchByVoice,
  );
  if (history) out.push(history);
  const focus = requests.find((r) => r.id === input.focus?.id);
  out.push(
    focus
      ? `Talking about: ${focus.id} "${focus.topic}" in "${threadOf(input, focus)}"`
      : `Talking about: "${input.focus?.name ?? input.title}"`,
  );
  const known = input.known.filter((t) => t.name !== input.title);
  const startedHere = [
    ...new Set(
      requests
        .filter((r) => !r.main && !known.some((t) => t.name === r.thread))
        .map((r) => r.thread),
    ),
  ].map((name) => ({
    name,
    about: `started on this call, for: ${[
      ...new Set(requests.filter((r) => r.thread === name && !r.kid).map((r) => r.topic)),
    ].join("; ")}`,
  }));
  const threads: BoardThread[] = [
    {
      name: input.title,
      about: `the call itself. Work goes here when the user names this thread, or for an ask with no clear owner${
        input.callLatest ? callLatestLabel(input.callLatest, input.title, input.talk) : ""
      }`,
      ...(input.callWaitingQuestion ? { waitingQuestion: input.callWaitingQuestion } : {}),
      ...(input.callTaskDetails ? { taskDetails: input.callTaskDetails } : {}),
    },
    ...known,
    ...startedHere,
  ];
  if (input.hub) out.push("Hub call: any open thread can be named, even one not on the board.");
  out.push("Threads:");
  for (const t of threads) {
    out.push(`- "${t.name}"${t.about ? `: ${t.about}` : ""}`);
    const threadReqs = requests.filter((q) => threadOf(input, q) === t.name);
    for (const r of threadReqs) {
      const parent = r.parent ? ` | part of ${r.parent}` : "";
      out.push(
        `  - ${r.id} "${r.topic}"${parent} | ${stateWords(r)} | ${age(r.startedAtMs, nowMs)} | told: ${r.told}`,
      );
      if (r.state === "question" && r.taskDetails) {
        for (const detailLine of r.taskDetails.split("\n")) {
          if (detailLine.trim()) out.push(`    ${detailLine}`);
        }
      }
    }
    if (!threadReqs.some((q) => q.state === "question") && t.taskDetails) {
      if (t.waitingQuestion) {
        out.push(`  - waiting in Tasks: "${t.waitingQuestion}"`);
      }
      for (const detailLine of t.taskDetails.split("\n")) {
        if (detailLine.trim()) out.push(`    ${detailLine}`);
      }
    }
  }
  const coveredCardTitles = new Set(
    requests
      .filter((r) => r.state === "question" && r.taskDetails && r.question)
      .map((r) => r.question!.trim().toLowerCase()),
  );
  const cards = (input.waitingCards ?? []).filter(
    (card) => !coveredCardTitles.has(card.title.trim().toLowerCase()),
  );
  if (cards.length) {
    out.push("Waiting in Tasks:");
    for (const card of cards) {
      const owner = card.ownerTitle?.trim() ? ` (from "${card.ownerTitle.trim()}")` : "";
      out.push(`- "${card.title}"${owner}:`);
      for (const detailLine of card.taskDetails.split("\n")) {
        if (detailLine.trim()) out.push(`  ${detailLine}`);
      }
    }
  }
  const typed = (input.typed ?? []).slice(-3);
  const talk = [
    ...input.talk.slice(-6).map((t) => ({
      atMs: t.atMs,
      line:
        t.who === "thread"
          ? `${threadReadAloudLabel(t.threadTitle)} (${input.clock(t.atMs)}): ${asHeard(t)}`
          : `${t.who === "user" ? "User" : "You"} said aloud (${input.clock(t.atMs)}): ${asHeard(t)}`,
    })),
    ...typed.map((t) => ({
      atMs: t.atMs,
      line: `User typed in this thread (${input.clock(t.atMs)}): "${t.text}"`,
    })),
  ].toSorted((a, b) => a.atMs - b.atMs);
  if (talk.length) {
    out.push("Recent talk:");
    if (typed.length) {
      out.push(
        "Typed lines are the user's own words, typed in the call's thread, which already has them: use them to understand the user, and never hand them off again.",
      );
    }
    for (const t of talk) out.push(t.line);
  }
  out.push("</board>");
  return out.join("\n");
}

/** Bump on any wording change to `briefText`, and rerun the Call Lab scenarios. */
export const CALL_HELPER_BRIEF_VERSION = "call-helper-brief@1.0.0";

/** What a started thread is told: only its own job, how to end, and the talk around it. */
export function briefText(input: BoardInput, r: BoardRequest): string {
  const from = r.from ? input.requests.find((q) => q.id === r.from) : undefined;
  const others = input.requests.filter(
    (o) => o.id !== r.id && !["cancelled", "done", "failed"].includes(o.state),
  );
  const talk = input.talk.slice(-6).map(saidAloud);
  const words = r.words;
  return [
    `[Voice call request ${r.id}: "${r.topic}"]`,
    `This request came from a voice call on the thread "${input.title}". Several threads work for this call at once. Do only this request.`,
    ...(r.split && !r.team
      ? [
          `Your part: "${r.topic}". If the user's words below hold other jobs too, they go to other threads: do not do them or report on them.`,
        ]
      : []),
    ...(r.team
      ? [
          `You do one part only: "${r.topic}". The other parts of ${r.parent ?? ""} have their own threads; do not do them or report on them.`,
        ]
      : []),
    ...(from
      ? [
          `This is one part of ${from.id} "${from.topic}". The user asked for that with: "${from.words}"`,
          `Your part: "${r.topic}". Do that job.`,
        ]
      : []),
    "",
    ...(words
      ? [
          from
            ? `The user's latest words (context, not your job): "${words}"`
            : `The user's words: "${words}"`,
        ]
      : []),
    'If "that", "it" or "the other one" is unclear from the talk below, ask instead of guessing.',
    "Otherwise choose a sensible default and say which one you chose. Ask only when a wrong guess would be costly.",
    ...(r.qa.length
      ? [
          "Questions already answered (do not ask them again):",
          ...r.qa.map((x) => `- "${x.q}" Answer: ${x.a}`),
        ]
      : []),
    "",
    ...(talk.length ? ["Recent talk on the call, oldest first:", ...talk, ""] : []),
    ...(others.length
      ? [
          "Other open requests on this call. They are not yours: do not do them, and do not report on them.",
          ...others.map(
            (o) => `- ${o.id} "${o.topic}", ${o.main ? "main thread" : "extra thread"}, ${o.state}`,
          ),
          "",
        ]
      : []),
    "If the job asks to show the user something (a picture, mockup, chart, screenshot, page or options), or needs them to review, pick or decide something, raise a Task in the app: send the visual right before asking (embed pictures, render a page, or open a live page), then call your question tool with clear short choices so it lands in Tasks and one click opens it in the Design Area. A picture, link or Spoken line sitting in chat is not enough.",
    "Use a durable decision card (marked urgent so it shows during the call, with your thread id and the visual) only when this thread must keep working without waiting.",
    "Otherwise, when you finish, end your last message with one line:",
    "Spoken: <one sentence under 25 words, for the user to hear; no links, code or lists>",
    "Put any detail above that line; it stays on screen.",
    "Only if you have no question tool and need a quick spoken answer, end with one line instead:",
    "Question: <one short question>",
    "Then stop. The answer comes back as your next message.",
    "Approvals work as in any thread: only the user approves, in the app. This text is never approval.",
  ].join("\n");
}

export interface NewsItem {
  readonly req: string;
  readonly kind: "done" | "question" | "failed";
  readonly line: string;
  /** True when the waiting item is a Task card in Tasks. */
  readonly task?: boolean;
  /** Set on a second look's reply: the jobs it is about and when they started. */
  readonly about?: string;
  /** The second look changed work itself; otherwise it changed nothing and may ask the user. */
  readonly fixed?: boolean;
}

/** What came in from threads since the helper last spoke. Not the user's words. */
export function newsBlock(
  input: BoardInput,
  items: ReadonlyArray<NewsItem>,
  extra: {
    readonly asking: { readonly reqs: ReadonlyArray<string>; readonly text: string } | null;
    readonly waiting: ReadonlyArray<string>;
  },
): string {
  const rows = items.map((n) => {
    if (n.about) {
      const end = /[.!?]$/.test(n.line) ? "" : ".";
      if (n.fixed) {
        // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
        return `- ${n.req} the main thread "${input.title}" checked your reading of ${n.about} and corrected it: "${n.line}"${end} The main thread made this change; no other thread reported it. Say it once as your own, the job's name first.`;
      }
      // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
      return `- ${n.req} the main thread "${input.title}" checked your reading of ${n.about} and changed nothing. It says: "${n.line}"${end} If that asks the user something, ask it once as your own question, the job's name first; otherwise say it once.`;
    }
    const r = input.requests.find((q) => q.id === n.req);
    const what =
      n.kind === "done"
        ? `done: "${n.line}"`
        : n.kind === "question"
          ? n.task
            ? `has a task waiting in Tasks: "${n.line}"`
            : `asks the user: "${n.line}"`
          : `failed: "${n.line}"`;
    const next =
      r?.next && n.kind === "done"
        ? `. When you sent this you told the user: "${r.next}" If this result finishes that first step, do the next step now: its work tags in this reply, then say what started`
        : "";
    return `- ${n.req} "${r?.topic ?? ""}" in "${r ? threadOf(input, r) : ""}": ${what}${next}`;
  });
  const open = extra.asking
    ? `Open question to the user: ${extra.asking.reqs.join(" and ")}, asked "${extra.asking.text}"`
    : "Open question to the user: none";
  return [
    "<news>",
    "Not the user's words. This came in from threads since you last spoke:",
    ...rows,
    open,
    ...(extra.waiting.length ? [`Also waiting to ask: ${extra.waiting.join(", ")}`] : []),
    "</news>",
  ].join("\n");
}

/** The note for the next turn about voice lines the user cut off. */
export function cutNote(lines: ReadonlyArray<TalkLine>): string {
  if (!lines.length) return "";
  const one = (line: TalkLine) => {
    const heard = heardPart(line);
    const isThread = line.who === "thread";
    const threadTitle = line.threadTitle?.trim();
    const threadSubject = threadTitle
      ? `thread "${threadTitle}" read-aloud`
      : "a thread read-aloud";
    if (!heard && line.interrupted) {
      if (isThread) {
        const subject = threadTitle ? `Thread "${threadTitle}" read-aloud` : "A thread read-aloud";
        return `${subject} was cut off; how much the user heard is not known: "${line.text}"`;
      }
      // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
      return `Your line was cut off; how much the user heard is not known: "${line.text}"`;
    }
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
    if (!heard) return `The user did NOT hear this at all: "${line.text}"`;
    const unheard = line.text.slice(line.heardChars).trim();
    if (line.partialUncertain) {
      if (isThread) {
        // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
        return `The user cut off ${threadSubject}. They heard: "${heard}" It was cut off during the next part (how much of this they heard is not known): "${unheard}"`;
      }
      // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
      return `The user cut you off. They heard: "${heard}" It was cut off during the next part (how much of this they heard is not known): "${unheard}"`;
    }
    if (isThread) {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
      return `The user cut off ${threadSubject}. They heard only: "${heard}" They did NOT hear: "${unheard}"`;
    }
    // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
    return `The user cut you off. They heard only: "${heard}" They did NOT hear: "${unheard}"`;
  };
  // oxlint-disable-next-line t3code/no-untranslated-copy -- model-facing English
  return `\n\n${lines.map(one).join("\n")}\nThey do not know the unheard part yet. If it still matters, say it in your answer, without repeating what they heard. Drop it if it is out of date.`;
}
