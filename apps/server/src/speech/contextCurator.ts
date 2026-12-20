// Background, event-driven thread context curator for Call Helper.
// Prepares crisp 1-sentence plain-English state summaries + semantic topic tags off the hot
// voice turn path (0 ms added to live turns), with 5 s debounce, max 1 in-flight run per
// environment, bounded TTL cache, strict secret/path sanitization, and deterministic fallback.
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

export const CONTEXT_CURATOR_VERSION = "context-curator@1.0.0";
export const CONTEXT_DIGEST_PATH = "/api/voice/context-digest";
export const DEFAULT_CURATOR_DEBOUNCE_MS = 5_000;
export const DEFAULT_CURATOR_TTL_MS = 15 * 60_000;
export const DEFAULT_CURATOR_MAX_ENTRIES_PER_ENV = 128;
export const DEFAULT_CURATOR_MAX_BATCH_PER_RUN = 12;
export const DEFAULT_CURATOR_TIMEOUT_MS = 4_000;
export const MAX_CURATED_SUMMARY_CHARS = 160;
export const MAX_CURATED_TAGS = 6;
const MAX_DIGEST_REQUEST_THREADS = 64;
const MAX_DIGEST_BODY_BYTES = 128 * 1024;
const MAX_INPUT_RECENT_TEXT_CHARS = 1_200;

export interface ThreadCurationInput {
  readonly threadId: string;
  readonly title: string;
  readonly project?: string | null | undefined;
  readonly state?: string | undefined;
  readonly waitingQuestion?: string | null | undefined;
  readonly recentText?: string | null | undefined;
  readonly messageCount?: number | undefined;
  readonly updatedAtMs?: number | undefined;
}

export interface SanitizedThreadCurationInput {
  readonly threadId: string;
  readonly title: string;
  readonly project: string | null;
  readonly state: string;
  readonly waitingQuestion: string | null;
  readonly recentText: string;
  readonly messageCount: number;
  readonly updatedAtMs: number;
  readonly contentHash: string;
}

export interface CuratedThreadDigest {
  readonly threadId: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: ReadonlyArray<string>;
  readonly state: string;
  readonly source: "curated" | "deterministic";
  readonly updatedAtMs: number;
  readonly expiresAtMs: number;
  readonly contentHash: string;
}

export interface ContextCuratorChangeEvent {
  readonly environmentId: string;
  readonly thread: ThreadCurationInput;
}

export interface ContextCuratorTimerHandle {
  readonly cancel: () => void;
}

export interface ContextCuratorScheduler {
  readonly schedule: (delayMs: number, run: () => void) => ContextCuratorTimerHandle;
}

export interface ContextCuratorSummarizer {
  readonly summarize: (
    input: SanitizedThreadCurationInput,
    signal: AbortSignal,
  ) => Promise<{
    readonly summary: string;
    readonly tags?: ReadonlyArray<string> | undefined;
  } | null>;
}

export interface ContextCuratorServiceOptions {
  /** Set false to bypass background LLM calls and always use deterministic summaries. */
  readonly enabled?: boolean | undefined;
  /** Per-environment debounce window before launching a background curation pass (default 5000 ms). */
  readonly debounceMs?: number | undefined;
  /** Cache entry TTL (default 15 minutes). */
  readonly ttlMs?: number | undefined;
  /** Maximum cached thread digests stored per environment (default 128). */
  readonly maxEntriesPerEnv?: number | undefined;
  /** Maximum threads curated in a single background pass per environment (default 12). */
  readonly maxBatchPerRun?: number | undefined;
  /** Per-thread abort timeout for the optional background summarizer (default 4000 ms). */
  readonly timeoutMs?: number | undefined;
  /** Optional off-path summarizer; when omitted or failing, deterministic fallback runs. */
  readonly summarizer?: ContextCuratorSummarizer | null | undefined;
  /** Clock function (injectable for deterministic unit tests). */
  readonly now?: (() => number) | undefined;
  /** Timer scheduler (injectable for deterministic unit tests). */
  readonly scheduler?: ContextCuratorScheduler | undefined;
}

export interface ContextCuratorStats {
  readonly cachedCount: number;
  readonly inFlightEnvs: number;
  readonly pendingCount: number;
  readonly runsCompleted: number;
  readonly curatedCount: number;
  readonly fallbackCount: number;
  readonly skippedUnchangedCount: number;
  readonly debounceMs: number;
  readonly ttlMs: number;
}

export interface ContextCuratorService {
  /** Records a thread/workflow change and schedules a debounced background refresh (0 ms hot path). */
  readonly notifyChange: (event: ContextCuratorChangeEvent) => void;
  /** Synchronous O(1) cache read for a single thread digest (returns null if missing or expired). */
  readonly getDigest: (environmentId: string, threadId: string) => CuratedThreadDigest | null;
  /** Synchronous cache read for an environment's live digests (0 ms hot path). */
  readonly getEnvironmentDigests: (
    environmentId: string,
    threadIds?: ReadonlyArray<string>,
  ) => ReadonlyArray<CuratedThreadDigest>;
  /**
   * Synchronous read returning a fresh cached digest when available, or an instant deterministic
   * digest while optionally scheduling a background refresh off the hot turn path.
   */
  readonly getOrFallbackDigest: (
    environmentId: string,
    thread: ThreadCurationInput,
    options?: { readonly triggerRefresh?: boolean | undefined },
  ) => CuratedThreadDigest;
  /** Drains debounced/pending background passes immediately (primarily for tests and shutdown). */
  readonly flush: (environmentId?: string) => Promise<void>;
  /** Evicts one thread or an entire environment from the cache and pending queue. */
  readonly invalidate: (environmentId: string, threadId?: string) => void;
  /** Returns bounded service telemetry counters. */
  readonly stats: (environmentId?: string) => ContextCuratorStats;
  /** Cancels pending timers and aborts any in-flight background work. */
  readonly dispose: () => void;
}

export interface ContextDigestRequestBody {
  readonly environmentId: string;
  readonly threads?: ReadonlyArray<ThreadCurationInput> | undefined;
  readonly threadIds?: ReadonlyArray<string> | undefined;
  readonly triggerRefresh?: boolean | undefined;
}

export interface ContextDigestResponseBody {
  readonly version: typeof CONTEXT_CURATOR_VERSION;
  readonly environmentId: string;
  readonly generatedAt: string;
  readonly digests: ReadonlyArray<CuratedThreadDigest>;
  readonly pendingRefreshCount: number;
}

export type ContextDigestHttpResult =
  | { readonly status: 200; readonly body: ContextDigestResponseBody }
  | { readonly status: 400; readonly body: { readonly error: string } };

// Strict secret and host-path stripping patterns.
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
const CODE_FENCE_RE = /```[\s\S]*?```/g;
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\([^)]*\)/g;
const URL_WITH_CREDS_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@[^\s"'`,;)}\]]+/gi;
const URL_WITH_SECRET_QUERY_RE =
  /\bhttps?:\/\/[^\s"'`,;)}\]]*[?&](?:token|key|api[_-]?key|secret|auth|password|sig|signature|access_token)=[^\s"'`,;)}\]]+/gi;
const KNOWN_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const AUTH_HEADER_VALUE_RE = /\b(?:Bearer|Basic|DPoP)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const KV_SECRET_RE =
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|secret[_-]?key|password|passwd|private[_-]?key|cookie|session[_-]?id)\s*[:=]\s*["']?[^\s"',;)}\]]+["']?/gi;
const WINDOWS_PATH_RE = /((?:^|[\s([{"']))(?:[A-Za-z]:\\|\\\\[A-Za-z0-9._-]+\\)[^\s"'`,;)}\]]+/g;
const WINDOWS_FORWARD_PATH_RE = /((?:^|[\s([{"']))[A-Za-z]:\/[^\s"'`,;)}\]]+/g;
const UNIX_HOST_PATH_RE =
  /((?:^|[\s([{"']))(?:~\/|\/(?:Users|home|etc|var|opt|tmp|root|mnt|srv|private|Volumes|proc|sys)\/)[^\s"'`,;)}\]]+/g;
const EMOJI_RE = /[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D\u20E3]+/gu;

const TAG_STOPWORDS = new Set(
  (
    "the a an and or but for with from into onto about over under after before " +
    "this that these those here there have has had been being will would could should " +
    "thread threads task tasks work working done finished idle waiting user call " +
    "last latest update updated status check checking note notes item items more " +
    "just also still very some any each every other another"
  ).split(" "),
);

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Strips secrets, credentials, host filesystem paths, code blocks, and `{}` tag braces so
 * curated summaries can never leak sensitive data or inject Call Helper control tags.
 */
export function sanitizeCuratorText(text: string, maxChars = MAX_INPUT_RECENT_TEXT_CHARS): string {
  if (!text) return "";
  const cleaned = text
    .replace(PEM_BLOCK_RE, " [redacted] ")
    .replace(CODE_FENCE_RE, " [code] ")
    .replace(MARKDOWN_IMAGE_RE, " ")
    .replace(MARKDOWN_LINK_RE, "$1")
    .replace(URL_WITH_CREDS_RE, " [redacted-url] ")
    .replace(URL_WITH_SECRET_QUERY_RE, " [redacted-url] ")
    .replace(KNOWN_TOKEN_RE, "[redacted]")
    .replace(AUTH_HEADER_VALUE_RE, "[redacted]")
    .replace(KV_SECRET_RE, "[redacted]")
    .replace(WINDOWS_PATH_RE, "$1[path]")
    .replace(WINDOWS_FORWARD_PATH_RE, "$1[path]")
    .replace(UNIX_HOST_PATH_RE, "$1[path]")
    .replace(/[{}]/g, "")
    .replace(/^[ \t]*(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Enforces a single plain-English sentence bounded to `maxChars` without tag braces. */
export function toOneSentence(text: string, maxChars = MAX_CURATED_SUMMARY_CHARS): string {
  const safe = sanitizeCuratorText(text, maxChars * 2);
  if (!safe) return "";
  const firstBreak = safe.search(/[.!?](?:\s+|$)/);
  let sentence = firstBreak >= 0 ? safe.slice(0, firstBreak + 1).trim() : safe;
  if (sentence.length > maxChars) {
    sentence = `${sentence.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  if (!/[.!?…]$/.test(sentence)) {
    sentence =
      sentence.length + 1 <= maxChars ? `${sentence}.` : `${sentence.slice(0, maxChars - 1)}…`;
  }
  return sentence;
}

/** Extracts up to 6 clean, lowercase semantic topic tags (project, title terms, #refs, key nouns). */
export function extractSemanticTags(input: {
  readonly title: string;
  readonly project?: string | null | undefined;
  readonly recentText?: string | null | undefined;
  readonly state?: string | undefined;
}): ReadonlyArray<string> {
  const tags: string[] = [];
  const seen = new Set<string>();
  const addTag = (raw: string) => {
    const clean = sanitizeCuratorText(raw, 40)
      .replace(EMOJI_RE, " ")
      .toLowerCase()
      .replace(/\[(?:redacted|redacted-url|path|code)\]/g, " ")
      .replace(/[^a-z0-9# -]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean || clean.length < 2 || seen.has(clean)) return;
    if (TAG_STOPWORDS.has(clean)) return;
    if (tags.length >= MAX_CURATED_TAGS) return;
    seen.add(clean);
    tags.push(clean);
  };

  const titleClean = sanitizeCuratorText(input.title, 100);
  const recentClean = input.recentText ? sanitizeCuratorText(input.recentText, 400) : "";

  // 1. Preserve pull-request and issue reference tokens.
  for (const match of `${titleClean} ${recentClean}`.matchAll(/(?:^|[\s(])#(\d{1,6})\b/g)) {
    if (match[1]) addTag(`#${match[1]}`);
  }

  // 2. Project tag.
  if (input.project?.trim()) {
    addTag(input.project);
  }

  // 3. Core title phrase + distinctive title words.
  const strippedTitle = titleClean
    .replace(EMOJI_RE, " ")
    .replace(/\s*\([^()]*\)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const titleWords = strippedTitle
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !TAG_STOPWORDS.has(w));
  if (titleWords.length >= 2 && titleWords.length <= 3) {
    addTag(titleWords.join(" "));
  }
  for (const w of titleWords) {
    addTag(w);
  }

  // 4. Waiting/blocker semantic signal.
  if (input.state && /\b(?:waiting|blocked|approval|question)\b/i.test(input.state)) {
    addTag("waiting");
  }

  // 5. Frequent distinctive terms from recent text.
  if (recentClean && tags.length < MAX_CURATED_TAGS) {
    const freq = new Map<string, number>();
    const words = recentClean
      .toLowerCase()
      .replace(/\[(?:redacted|redacted-url|path|code)\]/g, " ")
      .replace(/[^a-z0-9 ]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !TAG_STOPWORDS.has(w));
    for (const w of words) {
      freq.set(w, (freq.get(w) ?? 0) + 1);
    }
    const ranked = [...freq.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [word] of ranked) {
      if (tags.length >= MAX_CURATED_TAGS) break;
      addTag(word);
    }
  }

  return tags;
}

export function sanitizeThreadCurationInput(
  input: ThreadCurationInput,
  fallbackNowMs = 0,
): SanitizedThreadCurationInput {
  const threadId = input.threadId.trim();
  const title = sanitizeCuratorText(input.title, 120) || "Untitled thread";
  const project = input.project?.trim() ? sanitizeCuratorText(input.project, 60) : null;
  const state = sanitizeCuratorText(input.state ?? "idle", 40) || "idle";
  const waitingQuestion = input.waitingQuestion?.trim()
    ? sanitizeCuratorText(input.waitingQuestion, 140)
    : null;
  const recentText = input.recentText
    ? sanitizeCuratorText(input.recentText, MAX_INPUT_RECENT_TEXT_CHARS)
    : "";
  const messageCount = Math.max(0, Math.floor(input.messageCount ?? 0));
  const updatedAtMs = Number.isFinite(input.updatedAtMs)
    ? (input.updatedAtMs as number)
    : fallbackNowMs;
  const contentHash = fnv1aHex(
    `${threadId}\u0000${title}\u0000${project ?? ""}\u0000${state}\u0000${waitingQuestion ?? ""}\u0000${recentText}`,
  );
  return {
    threadId,
    title,
    project,
    state,
    waitingQuestion,
    recentText,
    messageCount,
    updatedAtMs,
    contentHash,
  };
}

/** Pure deterministic 1-sentence digest builder used as zero-cost fallback and cold-cache answer. */
export function buildDeterministicThreadDigest(
  input: ThreadCurationInput,
  nowMs: number,
  ttlMs = DEFAULT_CURATOR_TTL_MS,
): CuratedThreadDigest {
  const clean = sanitizeThreadCurationInput(input, nowMs);
  const tags = extractSemanticTags({
    title: clean.title,
    project: clean.project,
    recentText: clean.waitingQuestion
      ? `${clean.waitingQuestion} ${clean.recentText}`
      : clean.recentText,
    state: clean.state,
  });

  let rawSummary: string;
  if (clean.waitingQuestion) {
    rawSummary = `${clean.title} is waiting on you: ${clean.waitingQuestion}`;
  } else if (clean.recentText) {
    const firstSentence = toOneSentence(clean.recentText, 120);
    if (firstSentence.toLowerCase().startsWith(clean.title.toLowerCase())) {
      rawSummary = firstSentence;
    } else {
      rawSummary = `${clean.title} (${clean.state}): ${firstSentence}`;
    }
  } else if (clean.project) {
    rawSummary = `${clean.title} in ${clean.project} is ${clean.state}.`;
  } else {
    rawSummary = `${clean.title} is ${clean.state}.`;
  }

  return {
    threadId: clean.threadId,
    title: clean.title,
    summary: toOneSentence(rawSummary, MAX_CURATED_SUMMARY_CHARS),
    tags,
    state: clean.state,
    source: "deterministic",
    updatedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
    contentHash: clean.contentHash,
  };
}

const defaultScheduler: ContextCuratorScheduler = {
  schedule(delayMs, run) {
    // oxlint-disable-next-line effecttsgo/global-timers -- fallback timer adapter for standalone non-Effect callers; tests inject fake scheduler
    const timer = setTimeout(run, delayMs);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    return {
      cancel: () => clearTimeout(timer),
    };
  },
};

function defaultClock(): number {
  return DateTime.toEpochMillis(DateTime.nowUnsafe());
}

/** Event-driven background curator: 5 s debounce, max 1 in-flight per env, bounded TTL cache, deterministic fallback. */
export function createContextCuratorService(
  options: ContextCuratorServiceOptions = {},
): ContextCuratorService {
  const enabled = options.enabled ?? true;
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_CURATOR_DEBOUNCE_MS);
  const ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_CURATOR_TTL_MS);
  const maxEntriesPerEnv = Math.max(
    1,
    options.maxEntriesPerEnv ?? DEFAULT_CURATOR_MAX_ENTRIES_PER_ENV,
  );
  const maxBatchPerRun = Math.max(1, options.maxBatchPerRun ?? DEFAULT_CURATOR_MAX_BATCH_PER_RUN);
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_CURATOR_TIMEOUT_MS);
  const summarizer = options.summarizer ?? null;
  const now = options.now ?? defaultClock;
  const scheduler = options.scheduler ?? defaultScheduler;

  let disposed = false;
  const cacheByEnv = new Map<string, Map<string, CuratedThreadDigest>>();
  const pendingByEnv = new Map<string, Map<string, ThreadCurationInput>>();
  const timersByEnv = new Map<string, ContextCuratorTimerHandle>();
  const inFlightByEnv = new Map<string, Promise<void>>();
  const activeControllers = new Set<AbortController>();
  const dirtyWhileInFlight = new Set<string>();

  let runsCompleted = 0;
  let curatedCount = 0;
  let fallbackCount = 0;
  let skippedUnchangedCount = 0;

  const getEnvCache = (envId: string) => {
    let map = cacheByEnv.get(envId);
    if (!map) {
      map = new Map<string, CuratedThreadDigest>();
      cacheByEnv.set(envId, map);
    }
    return map;
  };

  const getEnvPending = (envId: string) => {
    let map = pendingByEnv.get(envId);
    if (!map) {
      map = new Map<string, ThreadCurationInput>();
      pendingByEnv.set(envId, map);
    }
    return map;
  };

  const writeCache = (envId: string, digest: CuratedThreadDigest) => {
    const map = getEnvCache(envId);
    // Refresh insertion order for LRU eviction.
    map.delete(digest.threadId);
    map.set(digest.threadId, digest);
    while (map.size > maxEntriesPerEnv) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  };

  const readValidCache = (envId: string, threadId: string): CuratedThreadDigest | null => {
    const map = cacheByEnv.get(envId);
    if (!map) return null;
    const entry = map.get(threadId);
    if (!entry) return null;
    if (now() >= entry.expiresAtMs) {
      map.delete(threadId);
      return null;
    }
    return entry;
  };

  const curateOne = async (
    envId: string,
    raw: ThreadCurationInput,
  ): Promise<CuratedThreadDigest> => {
    const timestamp = now();
    const sanitized = sanitizeThreadCurationInput(raw, timestamp);
    const existing = readValidCache(envId, sanitized.threadId);
    const wantsSummarizer = Boolean(enabled && summarizer);
    if (
      existing &&
      existing.contentHash === sanitized.contentHash &&
      (!wantsSummarizer || existing.source === "curated")
    ) {
      skippedUnchangedCount += 1;
      return existing;
    }

    const deterministic = buildDeterministicThreadDigest(raw, timestamp, ttlMs);
    if (!wantsSummarizer || !summarizer) {
      fallbackCount += 1;
      writeCache(envId, deterministic);
      return deterministic;
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    const timeoutHandle = scheduler.schedule(timeoutMs, () => controller.abort());
    try {
      const result = await summarizer.summarize(sanitized, controller.signal);
      if (disposed || controller.signal.aborted || !result?.summary?.trim()) {
        fallbackCount += 1;
        writeCache(envId, deterministic);
        return deterministic;
      }
      const safeSummary = toOneSentence(result.summary, MAX_CURATED_SUMMARY_CHARS);
      if (!safeSummary) {
        fallbackCount += 1;
        writeCache(envId, deterministic);
        return deterministic;
      }
      const rawTags = result.tags?.length ? result.tags : deterministic.tags;
      const cleanTags: string[] = [];
      const seenTags = new Set<string>();
      for (const tag of rawTags) {
        const t = sanitizeCuratorText(tag, 36).toLowerCase().trim();
        if (!t || seenTags.has(t) || t.includes("[redacted]") || t.includes("[path]")) continue;
        seenTags.add(t);
        cleanTags.push(t);
        if (cleanTags.length >= MAX_CURATED_TAGS) break;
      }
      const finishMs = now();
      const digest: CuratedThreadDigest = {
        threadId: sanitized.threadId,
        title: sanitized.title,
        summary: safeSummary,
        tags: cleanTags.length > 0 ? cleanTags : deterministic.tags,
        state: sanitized.state,
        source: "curated",
        updatedAtMs: finishMs,
        expiresAtMs: finishMs + ttlMs,
        contentHash: sanitized.contentHash,
      };
      curatedCount += 1;
      writeCache(envId, digest);
      return digest;
    } catch {
      fallbackCount += 1;
      writeCache(envId, deterministic);
      return deterministic;
    } finally {
      timeoutHandle.cancel();
      activeControllers.delete(controller);
    }
  };

  const scheduleEnv = (envId: string) => {
    if (disposed) return;
    timersByEnv.get(envId)?.cancel();
    const handle = scheduler.schedule(debounceMs, () => {
      timersByEnv.delete(envId);
      void startRun(envId);
    });
    timersByEnv.set(envId, handle);
  };

  const startRun = (envId: string): Promise<void> => {
    if (disposed) return Promise.resolve();
    const existingFlight = inFlightByEnv.get(envId);
    if (existingFlight) {
      dirtyWhileInFlight.add(envId);
      return existingFlight;
    }
    const pending = pendingByEnv.get(envId);
    if (!pending || pending.size === 0) return Promise.resolve();

    const batch = [...pending.values()].slice(0, maxBatchPerRun);
    for (const item of batch) {
      pending.delete(item.threadId);
    }
    if (pending.size === 0) pendingByEnv.delete(envId);

    const runPromise = (async () => {
      try {
        for (const item of batch) {
          if (disposed) break;
          await curateOne(envId, item);
        }
        runsCompleted += 1;
      } finally {
        inFlightByEnv.delete(envId);
        const stillPending = (pendingByEnv.get(envId)?.size ?? 0) > 0;
        const wasDirty = dirtyWhileInFlight.delete(envId);
        if (!disposed && (stillPending || wasDirty) && (pendingByEnv.get(envId)?.size ?? 0) > 0) {
          scheduleEnv(envId);
        }
      }
    })();

    inFlightByEnv.set(envId, runPromise);
    return runPromise;
  };

  return {
    notifyChange(event) {
      if (disposed) return;
      const envId = event.environmentId.trim();
      const threadId = event.thread.threadId.trim();
      if (!envId || !threadId) return;
      getEnvPending(envId).set(threadId, event.thread);
      if (inFlightByEnv.has(envId)) {
        // Max 1 in-flight per env: coalesce into one follow-up pass after current run completes.
        dirtyWhileInFlight.add(envId);
        return;
      }
      scheduleEnv(envId);
    },

    getDigest(environmentId, threadId) {
      return readValidCache(environmentId.trim(), threadId.trim());
    },

    getEnvironmentDigests(environmentId, threadIds) {
      const envId = environmentId.trim();
      const map = cacheByEnv.get(envId);
      if (!map || map.size === 0) return [];
      const currentMs = now();
      const filter = threadIds ? new Set(threadIds.map((id) => id.trim())) : null;
      const out: CuratedThreadDigest[] = [];
      for (const [id, entry] of map) {
        if (currentMs >= entry.expiresAtMs) {
          map.delete(id);
          continue;
        }
        if (filter && !filter.has(id)) continue;
        out.push(entry);
      }
      return out;
    },

    getOrFallbackDigest(environmentId, thread, opts) {
      const envId = environmentId.trim();
      const timestamp = now();
      const sanitized = sanitizeThreadCurationInput(thread, timestamp);
      const cached = readValidCache(envId, sanitized.threadId);
      if (cached && cached.contentHash === sanitized.contentHash) {
        return cached;
      }
      if (opts?.triggerRefresh !== false) {
        this.notifyChange({ environmentId: envId, thread });
      }
      return cached ?? buildDeterministicThreadDigest(thread, timestamp, ttlMs);
    },

    async flush(environmentId) {
      if (disposed) return;
      const targetEnvs = environmentId
        ? [environmentId.trim()]
        : [...new Set([...timersByEnv.keys(), ...pendingByEnv.keys(), ...inFlightByEnv.keys()])];
      for (const envId of targetEnvs) {
        if (!envId) continue;
        // Loop until both active flight and any coalesced pending items finish.
        while (!disposed) {
          timersByEnv.get(envId)?.cancel();
          timersByEnv.delete(envId);
          const inFlight = inFlightByEnv.get(envId);
          if (inFlight) {
            await inFlight;
            continue;
          }
          if ((pendingByEnv.get(envId)?.size ?? 0) > 0) {
            await startRun(envId);
            continue;
          }
          break;
        }
      }
    },

    invalidate(environmentId, threadId) {
      const envId = environmentId.trim();
      if (!threadId) {
        cacheByEnv.delete(envId);
        pendingByEnv.delete(envId);
        timersByEnv.get(envId)?.cancel();
        timersByEnv.delete(envId);
        dirtyWhileInFlight.delete(envId);
        return;
      }
      cacheByEnv.get(envId)?.delete(threadId.trim());
      pendingByEnv.get(envId)?.delete(threadId.trim());
    },

    stats(environmentId) {
      if (environmentId) {
        const envId = environmentId.trim();
        return {
          cachedCount: cacheByEnv.get(envId)?.size ?? 0,
          inFlightEnvs: inFlightByEnv.has(envId) ? 1 : 0,
          pendingCount: pendingByEnv.get(envId)?.size ?? 0,
          runsCompleted,
          curatedCount,
          fallbackCount,
          skippedUnchangedCount,
          debounceMs,
          ttlMs,
        };
      }
      let cachedCount = 0;
      for (const map of cacheByEnv.values()) cachedCount += map.size;
      let pendingCount = 0;
      for (const map of pendingByEnv.values()) pendingCount += map.size;
      return {
        cachedCount,
        inFlightEnvs: inFlightByEnv.size,
        pendingCount,
        runsCompleted,
        curatedCount,
        fallbackCount,
        skippedUnchangedCount,
        debounceMs,
        ttlMs,
      };
    },

    dispose() {
      disposed = true;
      for (const timer of timersByEnv.values()) timer.cancel();
      timersByEnv.clear();
      for (const controller of activeControllers) controller.abort();
      activeControllers.clear();
      pendingByEnv.clear();
      dirtyWhileInFlight.clear();
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseThreadInput(raw: unknown): ThreadCurationInput | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.threadId !== "string" || raw.threadId.trim() === "") return null;
  if (typeof raw.title !== "string" || raw.title.trim() === "") return null;
  return {
    threadId: raw.threadId.trim(),
    title: raw.title,
    ...(typeof raw.project === "string" || raw.project === null ? { project: raw.project } : {}),
    ...(typeof raw.state === "string" ? { state: raw.state } : {}),
    ...(typeof raw.waitingQuestion === "string" || raw.waitingQuestion === null
      ? { waitingQuestion: raw.waitingQuestion }
      : {}),
    ...(typeof raw.recentText === "string" || raw.recentText === null
      ? { recentText: raw.recentText }
      : {}),
    ...(typeof raw.messageCount === "number" && Number.isFinite(raw.messageCount)
      ? { messageCount: raw.messageCount }
      : {}),
    ...(typeof raw.updatedAtMs === "number" && Number.isFinite(raw.updatedAtMs)
      ? { updatedAtMs: raw.updatedAtMs }
      : {}),
  };
}

/**
 * Pure zero-wait handler for `POST /api/voice/context-digest`.
 * Always responds immediately from cache + deterministic fallback and schedules any background
 * curation asynchronously off the hot voice turn path.
 */
export function handleContextDigestRequest(
  service: ContextCuratorService,
  rawBody: unknown,
  nowMs: number = defaultClock(),
): ContextDigestHttpResult {
  if (!isRecord(rawBody)) {
    return { status: 400, body: { error: "invalid_request_body" } };
  }
  const environmentId =
    typeof rawBody.environmentId === "string" ? rawBody.environmentId.trim() : "";
  if (!environmentId) {
    return { status: 400, body: { error: "missing_environment_id" } };
  }

  const triggerRefresh = rawBody.triggerRefresh !== false;

  if (rawBody.threads !== undefined) {
    if (!Array.isArray(rawBody.threads) || rawBody.threads.length > MAX_DIGEST_REQUEST_THREADS) {
      return { status: 400, body: { error: "invalid_threads_array" } };
    }
    const digests: CuratedThreadDigest[] = [];
    for (const rawThread of rawBody.threads) {
      const parsed = parseThreadInput(rawThread);
      if (!parsed) {
        return { status: 400, body: { error: "invalid_thread_entry" } };
      }
      digests.push(service.getOrFallbackDigest(environmentId, parsed, { triggerRefresh }));
    }
    return {
      status: 200,
      body: {
        version: CONTEXT_CURATOR_VERSION,
        environmentId,
        generatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        digests,
        pendingRefreshCount: service.stats(environmentId).pendingCount,
      },
    };
  }

  let threadIds: ReadonlyArray<string> | undefined;
  if (rawBody.threadIds !== undefined) {
    if (
      !Array.isArray(rawBody.threadIds) ||
      rawBody.threadIds.length > MAX_DIGEST_REQUEST_THREADS ||
      !rawBody.threadIds.every((id) => typeof id === "string" && id.trim() !== "")
    ) {
      return { status: 400, body: { error: "invalid_thread_ids" } };
    }
    threadIds = rawBody.threadIds as ReadonlyArray<string>;
  }

  const digests = service.getEnvironmentDigests(environmentId, threadIds);
  return {
    status: 200,
    body: {
      version: CONTEXT_CURATOR_VERSION,
      environmentId,
      generatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      digests,
      pendingRefreshCount: service.stats(environmentId).pendingCount,
    },
  };
}

/** Effect Context.Service wrapper for wiring into `apps/server/src/server.ts`. */
export class ContextCurator extends Context.Service<ContextCurator, ContextCuratorService>()(
  "t3/speech/contextCurator",
) {}

export const layer = Layer.effect(
  ContextCurator,
  Effect.acquireRelease(
    Effect.sync(() => createContextCuratorService()),
    (service) => Effect.sync(() => service.dispose()),
  ),
);

/**
 * Modular Effect HttpRouter route layer for `POST /api/voice/context-digest`.
 * Mount directly inside `layerMakeRoutes` in `apps/server/src/server.ts`.
 */
export const contextCuratorRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const curator = yield* ContextCurator;
    return HttpRouter.add(
      "POST",
      CONTEXT_DIGEST_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope)) {
          return HttpServerResponse.empty({ status: 403 });
        }
        const contentLength = Number(request.headers["content-length"] ?? 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_DIGEST_BODY_BYTES) {
          return HttpServerResponse.jsonUnsafe(
            { error: "payload_too_large" },
            { status: 400, headers: { "cache-control": "no-store" } },
          );
        }
        const parsedBody = yield* request.json.pipe(Effect.result);
        if (parsedBody._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_json" },
            { status: 400, headers: { "cache-control": "no-store" } },
          );
        }
        const result = handleContextDigestRequest(curator, parsedBody.success);
        return HttpServerResponse.jsonUnsafe(result.body, {
          status: result.status,
          headers: { "cache-control": "no-store" },
        });
      }),
    );
  }),
);
