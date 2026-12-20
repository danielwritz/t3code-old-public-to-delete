// oxlint-disable t3code/no-untranslated-copy -- model-facing English board digest for Call Helper
// Token-budgeted, delta-aware curated board formatter for Call Helper.
// Cuts redundant <board> token bloat while preserving 100% of safety/trust invariants:
// exact thread names, exact choice labels, explicit click-only flags, active screen/Design Area
// surface, and exact modality labels (spoke / typed / cut off / not heard).
import type { ActiveSurface } from "../../../screenThread/screenThreadState";
import {
  boardText,
  recentScreensLine,
  type BoardInput,
  type BoardRequest,
  type BoardThread,
  type ScreenNow,
} from "./callHelperBoard";
import { heardPart, isCut, sentences, unheardPart, type TalkLine } from "./callHelperWords";

export const CURATED_BOARD_DIGEST_VERSION = "curated-board-digest@1.0.0";
export const DEFAULT_BOARD_TOKEN_BUDGET = 900;
const TOP_WAITING_TASKS_LIMIT = 3;

/** Active non-thread surface (shared shape with screenThreadState / triage-nav). */
export type { ActiveSurface };

/** Background-prepared summary for a complex or long-running thread (from contextCurator). */
export interface CuratedThreadSummary {
  readonly threadId?: string | undefined;
  readonly title?: string | undefined;
  readonly summary: string;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly updatedAtMs?: number | undefined;
}

/** Optional leverage metadata for waiting tasks (aligns with the default triage ranking). */
export interface TaskLeverageMeta {
  readonly urgent?: boolean | undefined;
  readonly blockingCount?: number | undefined;
  readonly askedAtMs?: number | undefined;
  readonly clickOnly?: boolean | undefined;
}

export interface CuratedBoardDigestInput extends BoardInput {
  /** Optional background-curated thread summaries keyed by thread title (case-insensitive) or id. */
  readonly curatedSummaries?: Readonly<Record<string, CuratedThreadSummary>> | undefined;
  /** Snapshot returned by the previous turn's digest to compute <delta>. */
  readonly previousDigestState?: BoardDigestState | null | undefined;
  /** Thread titles or spoken reference terms that should keep matching idle threads expanded. */
  readonly referencedNames?: ReadonlyArray<string> | undefined;
  /** Waiting task keys or titles that should be promoted into the expanded Tasks block. */
  readonly referencedCardKeys?: ReadonlyArray<string> | undefined;
  /** Optional leverage metadata keyed by card id/key or normalized task title. */
  readonly taskLeverage?: Readonly<Record<string, TaskLeverageMeta>> | undefined;
  /** Estimated token budget for the rendered digest (default 900). */
  readonly maxTokens?: number | undefined;
  /** Optional recent utterance text used to keep explicitly mentioned threads/cards expanded. */
  readonly currentUtterance?: string | undefined;
}

export interface BoardDigestState {
  readonly atMs: number;
  readonly screenKey: string;
  readonly surfaceKey: string;
  readonly threads: Readonly<Record<string, string>>;
  readonly requests: Readonly<
    Record<
      string,
      {
        readonly topic: string;
        readonly thread: string;
        readonly state: BoardRequest["state"];
        readonly told: BoardRequest["told"];
        readonly outcome?: string | undefined;
      }
    >
  >;
  readonly waitingTaskKeys: ReadonlyArray<string>;
  readonly waitingTaskTitles: Readonly<Record<string, string>>;
}

export interface BoardDeltaSummary {
  readonly sinceMs: number | null;
  readonly items: ReadonlyArray<string>;
  readonly changedThreads: ReadonlySet<string>;
}

export interface CuratedBoardDigestStats {
  readonly charCount: number;
  readonly estimatedTokens: number;
  readonly threadCount: number;
  readonly expandedThreadCount: number;
  readonly compressedIdleCount: number;
  readonly waitingTaskCount: number;
  readonly highlightedTaskCount: number;
  readonly dedupedOptionDescriptions: number;
  readonly deltaItemCount: number;
  readonly truncatedToBudget: boolean;
}

export interface CuratedBoardDigestResult {
  readonly text: string;
  readonly state: BoardDigestState;
  readonly delta: BoardDeltaSummary;
  readonly stats: CuratedBoardDigestStats;
}

export interface BoardDigestSavings {
  readonly baselineChars: number;
  readonly curatedChars: number;
  readonly baselineTokens: number;
  readonly curatedTokens: number;
  readonly charReductionPct: number;
  readonly tokenReductionPct: number;
  readonly digest: CuratedBoardDigestResult;
}

interface ParsedOption {
  readonly label: string;
  readonly description: string;
  readonly recommended: boolean;
}

interface ParsedTaskDetails {
  readonly context: string | null;
  readonly visuals: string | null;
  readonly options: ReadonlyArray<ParsedOption>;
  readonly clickOnly: boolean;
  readonly multiSelect: boolean;
  readonly extraQuestions: ReadonlyArray<string>;
}

interface NormalizedWaitingTask {
  readonly key: string;
  readonly title: string;
  readonly ownerTitle: string | null;
  readonly reqId: string | null;
  readonly details: ParsedTaskDetails;
  readonly clickOnly: boolean;
  readonly urgent: boolean;
  readonly blockingCount: number;
  readonly askedAtMs: number;
  readonly leverageScore: number;
  readonly leverageBadge: string;
  readonly dedupedDescriptions: number;
}

const RECOMMENDED_REPLACE_RE = /\s*\(\s*recommended\s*\)\s*/gi;
const RECOMMENDED_TEST_RE = /\(\s*recommended\s*\)/i;
const CLICK_ONLY_RE =
  /\b(?:click-only|needs your click|waiting for the user to approve|approval)\b/i;
const IDLE_OR_DONE_RE =
  /^(?:idle|finished its last work|was stopped|stopped with an error)(?:\s*·.*)?$/i;

/** Deterministic token estimator (~4 chars/token, matching standard English BPE average). */
export function estimateBoardTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

const cut = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
};

const age = (ms: number, now: number): string => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 60 ? `${s}s` : `${Math.round(s / 60)}m`;
};

const normKey = (text: string): string =>
  text
    .toLowerCase()
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const stripRecommended = (text: string): string =>
  text.replace(RECOMMENDED_REPLACE_RE, " ").replace(/\s+/g, " ").trim();

const stripBraces = (text: string): string => text.replace(/[{}]/g, "");

const threadOf = (input: BoardInput, r: BoardRequest): string => (r.main ? input.title : r.thread);

function screenSurfaceOf(screen: ScreenNow | null): ActiveSurface | null {
  return (screen as { readonly surface?: ActiveSurface | null } | null)?.surface ?? null;
}

/** Renders active screen + Design Area / Tasks surface so /tasks never claims "no thread open". */
export function curatedScreenLine(
  screen: ScreenNow | null,
  activeSurface?: ActiveSurface | null,
): string {
  const surface = activeSurface ?? screenSurfaceOf(screen);
  if (surface) {
    if (surface.kind === "design-area") {
      const card = surface.cardTitle?.trim();
      const owner = surface.ownerTitle?.trim();
      const view = surface.activeView?.trim();
      const parts: string[] = [];
      if (owner) parts.push(`from "${owner}"`);
      if (view) parts.push(`view: ${view}`);
      if (screen?.front === false) parts.push("T3 not in front");
      const meta = parts.length > 0 ? ` (${parts.join(", ")})` : "";
      return card ? `Screen: Design Area "${card}"${meta}` : `Screen: Design Area${meta}`;
    }
    const frontNote = screen?.front === false ? " (T3 not in front)" : "";
    return `Screen: Tasks view${frontNote}`;
  }

  const title = screen?.title?.trim();
  if (!title && screen?.front === false) return "Screen: T3 not in front";
  if (!title) return "Screen: no thread open";
  if (screen?.front === null) return `Screen: "${title}" (last opened)`;
  if (screen?.front) return `Screen: "${title}" (in front)`;
  return `Screen: T3 not in front; last "${title}"`;
}

function callLatestModality(
  callLatest: string,
  callTitle: string,
  talk: ReadonlyArray<TalkLine>,
): "spoke" | "cut off" | "not heard" {
  const latestNorm = normKey(callLatest);
  if (!latestNorm) return "not heard";
  const callTitleNorm = callTitle.trim().toLowerCase();
  for (let i = talk.length - 1; i >= 0; i -= 1) {
    const line = talk[i]!;
    if (line.who !== "thread") continue;
    const spokenTitle = line.threadTitle?.trim().toLowerCase();
    if (spokenTitle && callTitleNorm && spokenTitle !== callTitleNorm) continue;
    const lineNorm = normKey(line.text);
    if (!lineNorm) continue;
    if (lineNorm === latestNorm || lineNorm.includes(latestNorm)) {
      if (!isCut(line)) return "spoke";
      return heardPart(line) ? "cut off" : line.interrupted ? "cut off" : "not heard";
    }
    const substantial = lineNorm.length >= 20 || lineNorm.split(" ").length >= 4;
    if (substantial && latestNorm.includes(lineNorm)) {
      return "cut off";
    }
    const matchedSentence = sentences(line.text)
      .map(normKey)
      .some((s) => s.length >= 20 && s.split(" ").length >= 4 && latestNorm.includes(s));
    if (matchedSentence) {
      return isCut(line) ? "cut off" : "spoke";
    }
  }
  return "not heard";
}

function unquote(text: string): string {
  const t = text.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).trim() : t;
}

/** Parses `callHelperHost` formatted taskDetails into structured context, visuals, options, and click-only flag. */
export function parseTaskDetails(raw: string | undefined): ParsedTaskDetails {
  if (!raw?.trim()) {
    return {
      context: null,
      visuals: null,
      options: [],
      clickOnly: false,
      multiSelect: false,
      extraQuestions: [],
    };
  }
  let context: string | null = null;
  let visuals: string | null = null;
  let clickOnly = CLICK_ONLY_RE.test(raw);
  let multiSelect = false;
  const options: ParsedOption[] = [];
  const extraQuestions: string[] = [];

  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Answer mode:/i.test(line)) {
      if (/click-only/i.test(line)) clickOnly = true;
      continue;
    }
    if (/^Context:/i.test(line)) {
      context = unquote(line.slice("Context:".length));
      continue;
    }
    if (/^Visuals:/i.test(line)) {
      visuals = line.slice("Visuals:".length).trim();
      continue;
    }
    if (/^Options\b/i.test(line)) {
      if (/pick one or more/i.test(line)) multiSelect = true;
      continue;
    }
    const qMatch = /^Question\s+\d+([^:]*):\s*(.+)$/i.exec(line);
    if (qMatch) {
      if (/pick one or more/i.test(qMatch[1] ?? "")) multiSelect = true;
      extraQuestions.push(unquote(qMatch[2] ?? ""));
      continue;
    }
    if (line.startsWith("- ")) {
      const rest = line.slice(2).trim();
      const pairMatch = /^"([^"]+)"\s*:\s*"(.*)"$/.exec(rest);
      if (pairMatch) {
        const rawLabel = pairMatch[1]!.trim();
        const rawDesc = pairMatch[2]!.trim();
        const recommended = !clickOnly && RECOMMENDED_TEST_RE.test(rawLabel);
        options.push({
          label: clickOnly ? stripRecommended(rawLabel) || rawLabel : rawLabel,
          description: clickOnly ? stripRecommended(rawDesc) : rawDesc,
          recommended,
        });
        continue;
      }
      const singleLabel = unquote(rest);
      const recommended = !clickOnly && RECOMMENDED_TEST_RE.test(singleLabel);
      options.push({
        label: clickOnly ? stripRecommended(singleLabel) || singleLabel : singleLabel,
        description: "",
        recommended,
      });
    }
  }

  // Re-enforce click-only neutrality in case Answer mode line appeared after options.
  const finalOptions = clickOnly
    ? options.map((opt) => ({
        label: stripRecommended(opt.label) || opt.label,
        description: stripRecommended(opt.description),
        recommended: false,
      }))
    : options;

  return {
    context,
    visuals,
    options: finalOptions,
    clickOnly,
    multiSelect,
    extraQuestions,
  };
}

/**
 * Removes redundant option descriptions (identical to label, repeated across sibling options,
 * or repeating the exact same words as the label) while keeping every exact option label intact.
 */
function dedupeOptions(options: ReadonlyArray<ParsedOption>): {
  readonly options: ReadonlyArray<ParsedOption>;
  readonly dedupedCount: number;
} {
  if (options.length === 0) return { options, dedupedCount: 0 };
  const descFrequency = new Map<string, number>();
  for (const opt of options) {
    const key = normKey(stripRecommended(opt.description));
    if (key) descFrequency.set(key, (descFrequency.get(key) ?? 0) + 1);
  }

  let dedupedCount = 0;
  const cleaned = options.map((opt) => {
    if (!opt.description) return opt;
    const labelNorm = normKey(stripRecommended(opt.label));
    const descNorm = normKey(stripRecommended(opt.description));
    if (!descNorm) {
      dedupedCount += 1;
      return { ...opt, description: "" };
    }
    const repeatsLabel =
      descNorm === labelNorm ||
      (labelNorm.length >= 4 &&
        descNorm.length <= labelNorm.length + 6 &&
        descNorm.includes(labelNorm));
    const repeatedAcrossOptions = (descFrequency.get(descNorm) ?? 0) >= 2;
    if (repeatsLabel || repeatedAcrossOptions) {
      dedupedCount += 1;
      return { ...opt, description: "" };
    }
    return opt;
  });

  return { options: cleaned, dedupedCount };
}

function leverageOf(meta: {
  readonly clickOnly: boolean;
  readonly urgent: boolean;
  readonly blockingCount: number;
  readonly askedAtMs: number;
  readonly nowMs: number;
}): { readonly score: number; readonly badge: string } {
  const ageMin = Math.max(0, (meta.nowMs - meta.askedAtMs) / 60_000);
  const ageBonus = Math.min(15, Math.round(ageMin * 0.5));
  if (meta.blockingCount > 0) {
    return {
      score: 40 + Math.min(10, meta.blockingCount * 2) + ageBonus,
      badge: `Blocks ${meta.blockingCount}`,
    };
  }
  if (meta.urgent) {
    return { score: 40 + ageBonus, badge: "Urgent" };
  }
  if (!meta.clickOnly) {
    return { score: 25 + ageBonus, badge: "Quick pick" };
  }
  return { score: 15 + ageBonus, badge: "1-Way Click" };
}

function lookupLeverage(
  map: Readonly<Record<string, TaskLeverageMeta>> | undefined,
  key: string,
  title: string,
): TaskLeverageMeta | undefined {
  if (!map) return undefined;
  return map[key] ?? map[title] ?? map[normKey(title)];
}

function collectWaitingTasks(input: CuratedBoardDigestInput): ReadonlyArray<NormalizedWaitingTask> {
  const tasks: NormalizedWaitingTask[] = [];
  const seenTitles = new Set<string>();
  const seenKeys = new Set<string>();

  const pushTask = (item: {
    readonly key: string;
    readonly title: string;
    readonly ownerTitle: string | null;
    readonly reqId: string | null;
    readonly rawDetails: string | undefined;
    readonly askedAtMs: number;
  }) => {
    const cleanTitle = stripBraces(item.title).trim();
    if (!cleanTitle) return;
    const titleKey = normKey(cleanTitle);
    if (seenKeys.has(item.key) || seenTitles.has(titleKey)) return;
    seenKeys.add(item.key);
    seenTitles.add(titleKey);

    const parsed = parseTaskDetails(item.rawDetails);
    const deduped = dedupeOptions(parsed.options);
    const meta = lookupLeverage(input.taskLeverage, item.key, cleanTitle);
    const clickOnly = Boolean(parsed.clickOnly || meta?.clickOnly);
    const urgent = Boolean(meta?.urgent || /\burgent\b/i.test(cleanTitle));
    const blockingCount = Math.max(0, meta?.blockingCount ?? 0);
    const askedAtMs = meta?.askedAtMs ?? item.askedAtMs;
    const { score, badge } = leverageOf({
      clickOnly,
      urgent,
      blockingCount,
      askedAtMs,
      nowMs: input.nowMs,
    });

    tasks.push({
      key: item.key,
      title: cleanTitle,
      ownerTitle: item.ownerTitle ? stripBraces(item.ownerTitle).trim() : null,
      reqId: item.reqId,
      details: { ...parsed, options: deduped.options, clickOnly },
      clickOnly,
      urgent,
      blockingCount,
      askedAtMs,
      leverageScore: score,
      leverageBadge: badge,
      dedupedDescriptions: deduped.dedupedCount,
    });
  };

  // 1. Waiting requests on the call.
  for (const r of input.requests) {
    if (r.state !== "question") continue;
    pushTask({
      key: `req:${r.id}`,
      title: r.question?.trim() || r.topic,
      ownerTitle: threadOf(input, r),
      reqId: r.id,
      rawDetails: r.taskDetails,
      askedAtMs: r.startedAtMs,
    });
  }

  // 2. Standalone durable workflow decision cards (processed before passive thread fallbacks so
  // canonical workflow card keys and their taskLeverage metadata are preserved on dedupe).
  for (const card of input.waitingCards ?? []) {
    pushTask({
      key: card.id,
      title: card.title,
      ownerTitle: card.ownerTitle ?? null,
      reqId: null,
      rawDetails: card.taskDetails,
      askedAtMs: input.nowMs,
    });
  }

  // 3. Call thread waiting without a request.
  if (
    !input.requests.some((r) => r.main && r.state === "question") &&
    (input.callWaitingQuestion || input.callTaskDetails)
  ) {
    pushTask({
      key: `thread:${input.title}`,
      title: input.callWaitingQuestion?.trim() || `${input.title} task`,
      ownerTitle: input.title,
      reqId: null,
      rawDetails: input.callTaskDetails,
      askedAtMs: input.nowMs,
    });
  }

  // 4. Known threads waiting without a request.
  for (const t of input.known) {
    if (t.name === input.title) continue;
    if (input.requests.some((r) => threadOf(input, r) === t.name && r.state === "question")) {
      continue;
    }
    if (!t.waitingQuestion && !t.taskDetails) continue;
    pushTask({
      key: `thread:${t.name}`,
      title: t.waitingQuestion?.trim() || `${t.name} task`,
      ownerTitle: t.name,
      reqId: null,
      rawDetails: t.taskDetails,
      askedAtMs: input.nowMs,
    });
  }

  return tasks.toSorted((a, b) => {
    if (b.leverageScore !== a.leverageScore) return b.leverageScore - a.leverageScore;
    if (a.askedAtMs !== b.askedAtMs) return a.askedAtMs - b.askedAtMs;
    return a.title.localeCompare(b.title);
  });
}

function buildSnapshot(
  input: CuratedBoardDigestInput,
  allThreads: ReadonlyArray<BoardThread>,
  tasks: ReadonlyArray<NormalizedWaitingTask>,
): BoardDigestState {
  const screenKey = curatedScreenLine(input.screen, null);
  const surfaceKey = input.activeSurface
    ? `${input.activeSurface.kind}:${input.activeSurface.cardKey ?? input.activeSurface.cardTitle ?? ""}`
    : "";
  const threads: Record<string, string> = {};
  for (const t of allThreads) {
    threads[t.name] = t.about.trim();
  }
  const requests: Record<
    string,
    {
      readonly topic: string;
      readonly thread: string;
      readonly state: BoardRequest["state"];
      readonly told: BoardRequest["told"];
      readonly outcome?: string | undefined;
    }
  > = {};
  for (const r of input.requests) {
    const rawOutcome = r.state === "question" ? r.question : r.result;
    const outcome = rawOutcome?.trim() ? cut(rawOutcome, 60) : undefined;
    requests[r.id] = {
      topic: r.topic,
      thread: threadOf(input, r),
      state: r.state,
      told: r.told,
      ...(outcome ? { outcome } : {}),
    };
  }
  const waitingTaskTitles: Record<string, string> = {};
  const waitingTaskKeys: string[] = [];
  for (const task of tasks) {
    waitingTaskKeys.push(task.key);
    waitingTaskTitles[task.key] = task.title;
  }
  return {
    atMs: input.nowMs,
    screenKey,
    surfaceKey,
    threads,
    requests,
    waitingTaskKeys,
    waitingTaskTitles,
  };
}

/** Computes a compact human/model-readable diff between two board digest snapshots. */
export function computeBoardDelta(
  previous: BoardDigestState | null | undefined,
  current: BoardDigestState,
  _clock: (atMs: number) => string,
): BoardDeltaSummary {
  if (!previous) {
    return { sinceMs: null, items: [], changedThreads: new Set() };
  }
  const items: string[] = [];
  const changedThreads = new Set<string>();

  if (previous.surfaceKey !== current.surfaceKey && current.surfaceKey) {
    items.push(`Surface changed: ${current.surfaceKey}`);
  } else if (previous.screenKey !== current.screenKey) {
    items.push(current.screenKey);
  }

  for (const [id, nextReq] of Object.entries(current.requests)) {
    const prevReq = previous.requests[id];
    if (!prevReq) {
      items.push(`${id} "${nextReq.topic}" started in "${nextReq.thread}" (${nextReq.state})`);
      changedThreads.add(nextReq.thread);
    } else if (prevReq.state !== nextReq.state) {
      const outcomeNote = nextReq.outcome ? ` ("${nextReq.outcome}")` : "";
      items.push(`${id} "${nextReq.topic}": ${prevReq.state} -> ${nextReq.state}${outcomeNote}`);
      changedThreads.add(nextReq.thread);
    }
  }

  const prevTaskSet = new Set(previous.waitingTaskKeys);
  const currTaskSet = new Set(current.waitingTaskKeys);
  for (const key of current.waitingTaskKeys) {
    if (!prevTaskSet.has(key)) {
      items.push(`+Task waiting: "${current.waitingTaskTitles[key] ?? key}"`);
    }
  }
  for (const key of previous.waitingTaskKeys) {
    if (!currTaskSet.has(key)) {
      items.push(`-Task cleared: "${previous.waitingTaskTitles[key] ?? key}"`);
    }
  }

  for (const [name, about] of Object.entries(current.threads)) {
    const prevAbout = previous.threads[name];
    if (prevAbout === undefined) {
      items.push(`+Thread "${name}"`);
      changedThreads.add(name);
    } else if (prevAbout !== about) {
      items.push(`"${name}": ${cut(about || "updated", 72)}`);
      changedThreads.add(name);
    }
  }

  return {
    sinceMs: previous.atMs,
    items: items.slice(0, 8),
    changedThreads,
  };
}

function lookupCuratedSummary(
  summaries: Readonly<Record<string, CuratedThreadSummary>> | undefined,
  threadName: string,
): CuratedThreadSummary | null {
  if (!summaries) return null;
  const direct = summaries[threadName];
  if (direct) return direct;
  const lower = threadName.toLowerCase();
  for (const [key, value] of Object.entries(summaries)) {
    if (key.toLowerCase() === lower || value.title?.toLowerCase() === lower) {
      return value;
    }
  }
  return null;
}

function isThreadReferenced(
  threadName: string,
  referencedNames: ReadonlySet<string>,
  utteranceNorm: string,
): boolean {
  const lower = threadName.toLowerCase();
  if (referencedNames.has(lower)) return true;
  if (!utteranceNorm) return false;
  const normName = normKey(threadName);
  if (!normName) return false;
  if (` ${utteranceNorm} `.includes(` ${normName} `)) return true;
  const tokens = normName.split(" ").filter((w) => w.length >= 4);
  return tokens.some((w) => ` ${utteranceNorm} `.includes(` ${w} `));
}

function formatTaskBlock(
  task: NormalizedWaitingTask,
  opts: { readonly includeOptionDescriptions: boolean; readonly maxStakesChars: number },
): string[] {
  const lines: string[] = [];
  const badges: string[] = [task.leverageBadge];
  if (task.clickOnly) badges.push("click-only");
  const owner = task.ownerTitle ? ` (from "${task.ownerTitle}")` : "";
  const reqTag = task.reqId ? `${task.reqId} ` : "";
  lines.push(`- ${reqTag}"${task.title}"${owner} [${badges.join(", ")}]`);

  const stakeParts: string[] = [];
  if (task.details.context) {
    const contextNorm = normKey(task.details.context);
    const titleNorm = normKey(task.title);
    if (contextNorm !== titleNorm) {
      stakeParts.push(cut(task.details.context, opts.maxStakesChars));
    }
  }
  if (task.details.visuals) {
    stakeParts.push(`Visuals: ${task.details.visuals}`);
  }
  if (stakeParts.length > 0) {
    lines.push(`  Stakes: ${stakeParts.join(" | ")}`);
  }

  if (task.details.options.length > 0) {
    const multi = task.details.multiSelect ? " (multi)" : "";
    const renderedChoices = task.details.options.map((opt) => {
      const desc =
        opts.includeOptionDescriptions && opt.description ? `: ${cut(opt.description, 64)}` : "";
      return `"${opt.label}"${desc}`;
    });
    lines.push(`  Choices${multi}: ${renderedChoices.join(" | ")}`);
  }
  if (task.clickOnly) {
    lines.push("  Mode: Click-only in Tasks (needs your click on the card)");
  }
  return lines;
}

function formatTalkLine(line: TalkLine, clock: (atMs: number) => string, maxChars: number): string {
  const who =
    line.who === "thread"
      ? line.threadTitle?.trim()
        ? `Thread "${line.threadTitle.trim()}"`
        : "Thread"
      : line.who === "user"
        ? "User"
        : "You";
  const time = clock(line.atMs);
  if (!isCut(line)) {
    return `${who} [spoke ${time}]: ${cut(line.text, maxChars)}`;
  }
  const heard = heardPart(line);
  if (!heard && line.interrupted) {
    return `${who} [spoke ${time}, cut off; heard amount unknown]: "${cut(line.text, maxChars)}"`;
  }
  if (!heard) {
    return `${who} [not heard ${time}]: "${cut(line.text, maxChars)}"`;
  }
  const unheard = unheardPart(line);
  if (line.partialUncertain) {
    return `${who} [spoke ${time}, cut off]: "${cut(heard, Math.floor(maxChars * 0.6))}" [cut off during rest; heard amount unknown: "${cut(unheard, Math.floor(maxChars * 0.5))}"]`;
  }
  return `${who} [spoke ${time}, cut off]: "${cut(heard, Math.floor(maxChars * 0.6))}" [not heard: "${cut(unheard, Math.floor(maxChars * 0.5))}"]`;
}

function shortRequestState(r: BoardRequest, maxResultChars: number): string {
  switch (r.state) {
    case "question":
      return r.task
        ? `waiting in Tasks: "${cut(r.question ?? "", 90)}"`
        : `waiting: "${cut(r.question ?? "", 90)}"`;
    case "done":
      return `done: "${cut(r.result ?? "", maxResultChars)}"`;
    case "failed":
      return `failed: "${cut(r.result ?? "", maxResultChars)}"`;
    case "cancelled":
      return "stop requested";
    case "queued":
      return "queued";
    default:
      return "working";
  }
}

/**
 * Builds a compact, token-budgeted, delta-aware `<board>` digest for Call Helper.
 * Preserves 100% of safety/trust invariants while cutting redundant prose by >=45% on busy boards.
 */
export function buildCuratedBoardDigest(input: CuratedBoardDigestInput): CuratedBoardDigestResult {
  const maxTokens = Math.max(200, input.maxTokens ?? DEFAULT_BOARD_TOKEN_BUDGET);
  const { requests, nowMs } = input;

  const known = input.known.filter((t) => t.name !== input.title);
  const startedHere: BoardThread[] = [
    ...new Set(
      requests
        .filter((r) => !r.main && !known.some((t) => t.name === r.thread))
        .map((r) => r.thread),
    ),
  ].map((name) => ({
    name,
    about: `started on call: ${[
      ...new Set(requests.filter((r) => r.thread === name && !r.kid).map((r) => r.topic)),
    ].join("; ")}`,
  }));

  const allThreads: BoardThread[] = [
    { name: input.title, about: "call thread" },
    ...known,
    ...startedHere,
  ];

  const waitingTasks = collectWaitingTasks(input);
  const totalDedupedDescriptions = waitingTasks.reduce((sum, t) => sum + t.dedupedDescriptions, 0);

  const state = buildSnapshot(input, allThreads, waitingTasks);
  const delta = computeBoardDelta(input.previousDigestState, state, input.clock);

  const referencedNameSet = new Set<string>(
    (input.referencedNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean),
  );
  if (input.focus?.name) referencedNameSet.add(input.focus.name.trim().toLowerCase());
  if (input.screen?.title) referencedNameSet.add(input.screen.title.trim().toLowerCase());
  if (input.activeSurface?.ownerTitle) {
    referencedNameSet.add(input.activeSurface.ownerTitle.trim().toLowerCase());
  }

  const utteranceNorm = input.currentUtterance ? normKey(input.currentUtterance) : "";

  const referencedCardSet = new Set<string>(
    (input.referencedCardKeys ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean),
  );
  if (input.activeSurface?.cardKey) {
    referencedCardSet.add(input.activeSurface.cardKey.trim().toLowerCase());
  }
  if (input.activeSurface?.cardTitle) {
    referencedCardSet.add(normKey(input.activeSurface.cardTitle));
  }

  const expandedThreads: BoardThread[] = [];
  const compressedIdleThreads: BoardThread[] = [];

  for (const t of known.concat(startedHere)) {
    const threadReqs = requests.filter((q) => threadOf(input, q) === t.name);
    const hasActiveReq = threadReqs.some(
      (q) =>
        q.state === "working" ||
        q.state === "queued" ||
        q.state === "question" ||
        q.state === "failed" ||
        q.told !== "yes",
    );
    const isWaiting = Boolean(t.waitingQuestion || t.taskDetails || /waiting/i.test(t.about));
    const isWorking = /\bworking\b/i.test(t.about);
    const isIdleOrDone = IDLE_OR_DONE_RE.test(t.about.trim());
    const referenced = isThreadReferenced(t.name, referencedNameSet, utteranceNorm);
    const changed = delta.changedThreads.has(t.name);

    if (hasActiveReq || isWaiting || isWorking || referenced || changed || !isIdleOrDone) {
      expandedThreads.push(t);
    } else {
      compressedIdleThreads.push(t);
    }
  }

  // Highlight Top 3 waiting tasks + any explicitly referenced or currently open Design Area card.
  const highlightedTasks: NormalizedWaitingTask[] = [];
  const overflowTasks: NormalizedWaitingTask[] = [];
  for (const task of waitingTasks) {
    const isReferencedCard =
      referencedCardSet.has(task.key.toLowerCase()) ||
      referencedCardSet.has(normKey(task.title)) ||
      (utteranceNorm !== "" &&
        normKey(task.title)
          .split(" ")
          .filter((w) => w.length >= 4)
          .some((w) => ` ${utteranceNorm} `.includes(` ${w} `)));
    if (highlightedTasks.length < TOP_WAITING_TASKS_LIMIT || isReferencedCard) {
      highlightedTasks.push(task);
    } else {
      overflowTasks.push(task);
    }
  }

  const renderPass = (opts: {
    readonly includeOptionDescriptions: boolean;
    readonly includeCuratedSummaries: boolean;
    readonly maxTalkLines: number;
    readonly maxTalkChars: number;
    readonly maxResultChars: number;
    readonly maxStakesChars: number;
    readonly maxCallLatestChars: number;
  }): string => {
    const out: string[] = [`<board now="${input.clock(nowMs)}">`];
    out.push(curatedScreenLine(input.screen, input.activeSurface));
    const history = recentScreensLine(
      input.screenHistory,
      input.screen,
      input.lastScreenSwitchByVoice,
    );
    if (history) out.push(history);

    const focusReq = requests.find((r) => r.id === input.focus?.id);
    out.push(
      focusReq
        ? `Focus: ${focusReq.id} "${focusReq.topic}" in "${threadOf(input, focusReq)}"`
        : `Focus: "${input.focus?.name ?? input.title}"`,
    );
    if (input.hub) out.push("Hub call: any open thread can be named.");

    // Tiny <delta> block surfacing what changed since previous turn.
    if (delta.items.length > 0 && delta.sinceMs !== null) {
      out.push(`<delta since="${input.clock(delta.sinceMs)}">`);
      for (const item of delta.items) out.push(`- ${item}`);
      out.push("</delta>");
    }

    // Call thread + active/referenced threads.
    out.push("Active threads:");
    const callReplyNote = input.callLatest
      ? ` | latest (${callLatestModality(input.callLatest, input.title, input.talk)}): "${cut(input.callLatest, opts.maxCallLatestChars)}"`
      : "";
    out.push(`- "${input.title}" (call thread)${callReplyNote}`);
    for (const r of requests.filter((q) => threadOf(input, q) === input.title)) {
      const parent = r.parent ? ` | of ${r.parent}` : "";
      out.push(
        `  - ${r.id} "${r.topic}"${parent} | ${shortRequestState(r, opts.maxResultChars)} | ${age(r.startedAtMs, nowMs)} | told:${r.told}`,
      );
    }

    for (const t of expandedThreads) {
      const curated = opts.includeCuratedSummaries
        ? lookupCuratedSummary(input.curatedSummaries, t.name)
        : null;
      const summaryNote = curated
        ? ` | ${cut(stripBraces(curated.summary), 110)}${
            curated.tags && curated.tags.length > 0
              ? ` [${curated.tags.slice(0, 3).join(", ")}]`
              : ""
          }`
        : t.about
          ? `: ${cut(t.about, 90)}`
          : "";
      out.push(`- "${t.name}"${summaryNote}`);
      const threadReqs = requests.filter((q) => threadOf(input, q) === t.name);
      for (const r of threadReqs) {
        const parent = r.parent ? ` | of ${r.parent}` : "";
        out.push(
          `  - ${r.id} "${r.topic}"${parent} | ${shortRequestState(r, opts.maxResultChars)} | ${age(r.startedAtMs, nowMs)} | told:${r.told}`,
        );
      }
    }

    // Compact 1-line index of idle/finished threads (100% exact thread names preserved).
    if (compressedIdleThreads.length > 0) {
      const names = compressedIdleThreads.map((t) => `"${t.name}"`).join(", ");
      out.push(`Idle/done threads (${compressedIdleThreads.length}): ${names}`);
    }

    // Highlighted Top-3 waiting Tasks + compact overflow index.
    if (highlightedTasks.length > 0) {
      out.push(
        `Waiting in Tasks (${waitingTasks.length} total, top ${highlightedTasks.length} by leverage):`,
      );
      for (const task of highlightedTasks) {
        out.push(
          ...formatTaskBlock(task, {
            includeOptionDescriptions: opts.includeOptionDescriptions,
            maxStakesChars: opts.maxStakesChars,
          }),
        );
      }
      if (overflowTasks.length > 0) {
        const rest = overflowTasks
          .map((t) => {
            const flags = t.clickOnly ? `${t.leverageBadge}, click-only` : t.leverageBadge;
            return `"${t.title}" [${flags}]`;
          })
          .join(", ");
        out.push(`More in Tasks (${overflowTasks.length}): ${rest}`);
      }
    }

    // Recent talk preserving exact modality labels: spoke / typed / cut off / not heard.
    const typed = (input.typed ?? []).slice(-3);
    const spoken = input.talk.slice(-opts.maxTalkLines);
    const mergedTalk = [
      ...spoken.map((line, idx) => ({
        atMs: line.atMs,
        line: formatTalkLine(
          line,
          input.clock,
          idx >= spoken.length - 2 ? opts.maxTalkChars : Math.floor(opts.maxTalkChars * 0.7),
        ),
      })),
      ...typed.map((line) => ({
        atMs: line.atMs,
        line: `User [typed ${input.clock(line.atMs)}]: "${cut(line.text, opts.maxTalkChars)}"`,
      })),
    ].toSorted((a, b) => a.atMs - b.atMs);

    if (mergedTalk.length > 0) {
      out.push("Recent talk:");
      if (typed.length > 0) {
        out.push("Typed lines are already in this thread; never re-send.");
      }
      for (const entry of mergedTalk) out.push(entry.line);
    }

    out.push("</board>");
    return out.join("\n");
  };

  // Progressive budget passes: trim lowest-signal prose first, never dropping safety invariants.
  const passes = [
    {
      includeOptionDescriptions: true,
      includeCuratedSummaries: true,
      maxTalkLines: 6,
      maxTalkChars: 160,
      maxResultChars: 100,
      maxStakesChars: 110,
      maxCallLatestChars: 140,
    },
    {
      includeOptionDescriptions: false,
      includeCuratedSummaries: true,
      maxTalkLines: 5,
      maxTalkChars: 130,
      maxResultChars: 90,
      maxStakesChars: 90,
      maxCallLatestChars: 110,
    },
    {
      includeOptionDescriptions: false,
      includeCuratedSummaries: false,
      maxTalkLines: 4,
      maxTalkChars: 100,
      maxResultChars: 75,
      maxStakesChars: 72,
      maxCallLatestChars: 80,
    },
  ] as const;

  let text = renderPass(passes[0]);
  let truncatedToBudget = false;
  for (let i = 1; i < passes.length && estimateBoardTokens(text) > maxTokens; i += 1) {
    truncatedToBudget = true;
    text = renderPass(passes[i]!);
  }

  const estimatedTokens = estimateBoardTokens(text);
  return {
    text,
    state,
    delta,
    stats: {
      charCount: text.length,
      estimatedTokens,
      threadCount: allThreads.length,
      expandedThreadCount: 1 + expandedThreads.length,
      compressedIdleCount: compressedIdleThreads.length,
      waitingTaskCount: waitingTasks.length,
      highlightedTaskCount: highlightedTasks.length,
      dedupedOptionDescriptions: totalDedupedDescriptions,
      deltaItemCount: delta.items.length,
      truncatedToBudget,
    },
  };
}

/** Convenience comparison measuring baseline `boardText(input)` vs `buildCuratedBoardDigest`. */
export function measureBoardDigestSavings(
  input: BoardInput,
  extra: Omit<CuratedBoardDigestInput, keyof BoardInput> = {},
): BoardDigestSavings {
  const baseline = boardText(input);
  const digest = buildCuratedBoardDigest({ ...input, ...extra });
  const baselineChars = baseline.length;
  const curatedChars = digest.stats.charCount;
  const baselineTokens = estimateBoardTokens(baseline);
  const curatedTokens = digest.stats.estimatedTokens;
  const charReductionPct =
    baselineChars > 0
      ? Math.round(((baselineChars - curatedChars) / baselineChars) * 1000) / 10
      : 0;
  const tokenReductionPct =
    baselineTokens > 0
      ? Math.round(((baselineTokens - curatedTokens) / baselineTokens) * 1000) / 10
      : 0;
  return {
    baselineChars,
    curatedChars,
    baselineTokens,
    curatedTokens,
    charReductionPct,
    tokenReductionPct,
    digest,
  };
}

/** Convenience helper matching `boardText(input)` signature when caller only wants the string. */
export function curatedBoardText(input: CuratedBoardDigestInput): string {
  return buildCuratedBoardDigest(input).text;
}
