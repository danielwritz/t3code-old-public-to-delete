// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- pure Promise service with injectable clock and bounded abort timeout outside the Effect runtime.
import type { DecisionBriefV1 } from "@t3tools/contracts";

import { buildDeterministicBrief, renderBriefFromSelection } from "./decisionBriefCollector.ts";
import {
  SERVICE_IDLE_TTL_MS,
  SERVICE_MAX_CACHE_ENTRIES_PER_ENV,
  SERVICE_MAX_CONCURRENT_PER_ENV,
  SERVICE_TIMEOUT_MS,
  type CollectedDecisionBundle,
  type DecisionBriefRequest,
  type DecisionBriefResponse,
} from "./decisionBriefSchema.ts";

export interface DecisionBriefServiceOptions {
  readonly collect: (
    request: DecisionBriefRequest,
    signal: AbortSignal,
  ) => Promise<CollectedDecisionBundle | null> | CollectedDecisionBundle | null;
  /** Optional model selector; when omitted, builds a deterministic brief from card fields ($0, no model call). */
  readonly select?: (
    bundle: CollectedDecisionBundle,
    signal: AbortSignal,
  ) => Promise<unknown> | unknown;
  /** Optional authorization guard rechecked before lookup, inference, and delivery. */
  readonly authorize?: (request: DecisionBriefRequest) => Promise<boolean> | boolean;
  readonly now?: () => number;
  readonly maxEntriesPerEnv?: number;
  readonly idleTtlMs?: number;
  readonly maxConcurrentPerEnv?: number;
  readonly timeoutMs?: number;
}

export interface DecisionBriefService {
  readonly getOrPrepare: (request: DecisionBriefRequest) => Promise<DecisionBriefResponse>;
  /** Non-blocking cache/in-flight peek without starting new work. */
  readonly getStatus: (request: DecisionBriefRequest) => DecisionBriefResponse;
  /** Evict cached/in-flight state for one decision key (in one env or across all envs). */
  readonly evict: (decisionKey: string, environmentId?: string) => void;
  readonly evictEnvironment: (environmentId: string) => void;
  readonly stats: (environmentId?: string) => {
    readonly cachedEntries: number;
    readonly inFlight: number;
  };
}

type CacheRecord =
  | {
      readonly kind: "ready";
      readonly revision: string;
      readonly brief: DecisionBriefV1;
      lastAccessedAt: number;
    }
  | {
      readonly kind: "failed";
      readonly revision: string;
      lastAccessedAt: number;
    };

interface InFlightJob {
  readonly decisionKey: string;
  readonly revision: string;
  readonly controller: AbortController;
  readonly promise: Promise<DecisionBriefResponse>;
  cancelled: boolean;
}

interface RevisionTracker {
  latestRevision: string;
  readonly superseded: Set<string>;
}

interface EnvState {
  readonly cache: Map<string, CacheRecord>;
  readonly inFlight: Map<string, InFlightJob>;
  readonly revisions: Map<string, RevisionTracker>;
}

const ORDERED_REVISION_RE = /^([A-Za-z_-]*)(\d+)$/;
const MAX_SUPERSEDED_HISTORY = 32;

function isStrictlyOlderOrderedRevision(candidate: string, current: string): boolean {
  if (candidate === current) return false;
  const candMatch = ORDERED_REVISION_RE.exec(candidate);
  const currMatch = ORDERED_REVISION_RE.exec(current);
  if (candMatch === null || currMatch === null) return false;
  if (candMatch[1] !== currMatch[1]) return false;
  return Number(candMatch[2]) < Number(currMatch[2]);
}

function inFlightKey(decisionKey: string, revision: string): string {
  return `${decisionKey}\u0000${revision}`;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createDecisionBriefService(
  options: DecisionBriefServiceOptions,
): DecisionBriefService {
  const now = options.now ?? (() => Date.now());
  const maxEntriesPerEnv = Math.max(
    1,
    options.maxEntriesPerEnv ?? SERVICE_MAX_CACHE_ENTRIES_PER_ENV,
  );
  const idleTtlMs = Math.max(1, options.idleTtlMs ?? SERVICE_IDLE_TTL_MS);
  const maxConcurrentPerEnv = Math.max(
    1,
    options.maxConcurrentPerEnv ?? SERVICE_MAX_CONCURRENT_PER_ENV,
  );
  const timeoutMs = Math.max(1, options.timeoutMs ?? SERVICE_TIMEOUT_MS);

  const envs = new Map<string, EnvState>();

  const getEnv = (environmentId: string): EnvState => {
    let state = envs.get(environmentId);
    if (state === undefined) {
      state = {
        cache: new Map(),
        inFlight: new Map(),
        revisions: new Map(),
      };
      envs.set(environmentId, state);
    }
    return state;
  };

  const pruneExpired = (env: EnvState, currentTime: number): void => {
    for (const [key, record] of env.cache) {
      if (currentTime - record.lastAccessedAt >= idleTtlMs) {
        env.cache.delete(key);
      }
    }
  };

  const isOlderRevision = (env: EnvState, decisionKey: string, revision: string): boolean => {
    const tracker = env.revisions.get(decisionKey);
    if (tracker === undefined) return false;
    if (tracker.superseded.has(revision)) return true;
    return isStrictlyOlderOrderedRevision(revision, tracker.latestRevision);
  };

  const abortOtherRevisions = (env: EnvState, decisionKey: string, keepRevision?: string): void => {
    for (const [jobKey, job] of env.inFlight) {
      if (job.decisionKey !== decisionKey) continue;
      if (keepRevision !== undefined && job.revision === keepRevision) continue;
      job.cancelled = true;
      job.controller.abort(new Error("decision brief superseded or evicted"));
      env.inFlight.delete(jobKey);
    }
  };

  const setCacheRecord = (env: EnvState, decisionKey: string, record: CacheRecord): void => {
    pruneExpired(env, record.lastAccessedAt);
    env.cache.delete(decisionKey);
    while (env.cache.size >= maxEntriesPerEnv) {
      const oldestKey = env.cache.keys().next().value;
      if (oldestKey === undefined) break;
      env.cache.delete(oldestKey);
    }
    env.cache.set(decisionKey, record);
  };

  const recordActiveRevision = (env: EnvState, decisionKey: string, revision: string): void => {
    const tracker = env.revisions.get(decisionKey);
    if (tracker === undefined) {
      env.revisions.set(decisionKey, {
        latestRevision: revision,
        superseded: new Set(),
      });
      return;
    }
    if (tracker.latestRevision !== revision) {
      if (tracker.superseded.size >= MAX_SUPERSEDED_HISTORY) {
        const oldest = tracker.superseded.values().next().value;
        if (oldest !== undefined) tracker.superseded.delete(oldest);
      }
      tracker.superseded.add(tracker.latestRevision);
      tracker.latestRevision = revision;
      // Clear cached value from the older revision and cancel any older in-flight work.
      const existing = env.cache.get(decisionKey);
      if (existing !== undefined && existing.revision !== revision) {
        env.cache.delete(decisionKey);
      }
      abortOtherRevisions(env, decisionKey, revision);
    }
  };

  const checkAuthorized = async (request: DecisionBriefRequest): Promise<boolean> => {
    if (options.authorize === undefined) return true;
    try {
      return (await options.authorize(request)) === true;
    } catch {
      return false;
    }
  };

  const getStatus: DecisionBriefService["getStatus"] = (request) => {
    const env = envs.get(request.environmentId);
    if (env === undefined) return { status: "raw" };
    if (isOlderRevision(env, request.decisionKey, request.revision)) {
      return { status: "raw" };
    }
    const currentTime = now();
    const cached = env.cache.get(request.decisionKey);
    if (cached !== undefined) {
      if (currentTime - cached.lastAccessedAt >= idleTtlMs) {
        env.cache.delete(request.decisionKey);
      } else if (cached.revision === request.revision) {
        return cached.kind === "ready"
          ? { status: "ready", brief: cached.brief }
          : { status: "unavailable" };
      }
    }
    if (env.inFlight.has(inFlightKey(request.decisionKey, request.revision))) {
      return { status: "preparing" };
    }
    return { status: "raw" };
  };

  const getOrPrepare: DecisionBriefService["getOrPrepare"] = async (request) => {
    if (options.authorize !== undefined && !(await checkAuthorized(request))) {
      return { status: "raw" };
    }

    const env = getEnv(request.environmentId);
    const currentTime = now();
    pruneExpired(env, currentTime);

    // Reject older revisions immediately without disturbing newer state.
    if (isOlderRevision(env, request.decisionKey, request.revision)) {
      return { status: "raw" };
    }

    recordActiveRevision(env, request.decisionKey, request.revision);

    // Cache hit (ready or cached failure for this exact revision).
    const cached = env.cache.get(request.decisionKey);
    if (cached !== undefined && cached.revision === request.revision) {
      cached.lastAccessedAt = currentTime;
      // Refresh LRU position.
      env.cache.delete(request.decisionKey);
      env.cache.set(request.decisionKey, cached);
      return cached.kind === "ready"
        ? { status: "ready", brief: cached.brief }
        : { status: "unavailable" };
    }

    // Coalesce to the single in-flight job for this key + revision.
    const jobKey = inFlightKey(request.decisionKey, request.revision);
    const existingJob = env.inFlight.get(jobKey);
    if (existingJob !== undefined) {
      return existingJob.promise;
    }

    // Enforce max concurrent jobs per environment: drop excess work cleanly to raw.
    if (env.inFlight.size >= maxConcurrentPerEnv) {
      return { status: "raw" };
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("decision brief timeout"));
    }, timeoutMs);

    interface MutableInFlightJob {
      readonly decisionKey: string;
      readonly revision: string;
      readonly controller: AbortController;
      cancelled: boolean;
      promise: Promise<DecisionBriefResponse>;
    }

    let resolvePromise!: (value: DecisionBriefResponse) => void;
    const outerPromise = new Promise<DecisionBriefResponse>((resolve) => {
      resolvePromise = resolve;
    });

    const job: MutableInFlightJob = {
      decisionKey: request.decisionKey,
      revision: request.revision,
      controller,
      cancelled: false,
      promise: outerPromise,
    };
    env.inFlight.set(jobKey, job);

    const isStillCurrent = (): boolean => {
      if (job.cancelled) return false;
      const tracker = env.revisions.get(request.decisionKey);
      return tracker !== undefined && tracker.latestRevision === request.revision;
    };

    const run = async (): Promise<DecisionBriefResponse> => {
      try {
        const bundle = await raceWithAbort(
          Promise.resolve(options.collect(request, controller.signal)),
          controller.signal,
        );
        if (!isStillCurrent()) {
          return { status: "raw" };
        }
        if (bundle === null) {
          return { status: "raw" };
        }

        let validated;
        if (options.select !== undefined) {
          if (!(await checkAuthorized(request))) {
            return { status: "raw" };
          }
          const rawSelection = await raceWithAbort(
            Promise.resolve(options.select(bundle, controller.signal)),
            controller.signal,
          );
          if (!isStillCurrent()) {
            return { status: "raw" };
          }
          validated = renderBriefFromSelection(bundle, rawSelection);
        } else {
          // Default selector = none -> deterministic brief from card fields only ($0, no model call).
          validated = buildDeterministicBrief(bundle);
        }

        if (!isStillCurrent()) {
          return { status: "raw" };
        }
        if (!(await checkAuthorized(request))) {
          return { status: "raw" };
        }

        const finishTime = now();
        if (!validated.ok) {
          setCacheRecord(env, request.decisionKey, {
            kind: "failed",
            revision: request.revision,
            lastAccessedAt: finishTime,
          });
          return { status: "unavailable" };
        }

        setCacheRecord(env, request.decisionKey, {
          kind: "ready",
          revision: request.revision,
          brief: validated.brief,
          lastAccessedAt: finishTime,
        });
        return { status: "ready", brief: validated.brief };
      } catch {
        if (!isStillCurrent()) {
          return { status: "raw" };
        }
        // Cache failure (or 3 s abort timeout) for this exact revision to avoid retries on reopen.
        if (timedOut || !controller.signal.aborted) {
          setCacheRecord(env, request.decisionKey, {
            kind: "failed",
            revision: request.revision,
            lastAccessedAt: now(),
          });
          return { status: "unavailable" };
        }
        return { status: "raw" };
      } finally {
        clearTimeout(timer);
        if (env.inFlight.get(jobKey) === job) {
          env.inFlight.delete(jobKey);
        }
      }
    };

    void run().then(resolvePromise);
    return outerPromise;
  };

  const evictInEnv = (env: EnvState, decisionKey: string): void => {
    env.cache.delete(decisionKey);
    env.revisions.delete(decisionKey);
    abortOtherRevisions(env, decisionKey);
  };

  const evict: DecisionBriefService["evict"] = (decisionKey, environmentId) => {
    if (environmentId !== undefined) {
      const env = envs.get(environmentId);
      if (env !== undefined) evictInEnv(env, decisionKey);
      return;
    }
    for (const env of envs.values()) {
      evictInEnv(env, decisionKey);
    }
  };

  const evictEnvironment: DecisionBriefService["evictEnvironment"] = (environmentId) => {
    const env = envs.get(environmentId);
    if (env === undefined) return;
    for (const job of env.inFlight.values()) {
      job.cancelled = true;
      job.controller.abort(new Error("environment evicted"));
    }
    env.inFlight.clear();
    env.cache.clear();
    env.revisions.clear();
    envs.delete(environmentId);
  };

  const stats: DecisionBriefService["stats"] = (environmentId) => {
    const currentTime = now();
    if (environmentId !== undefined) {
      const env = envs.get(environmentId);
      if (env === undefined) return { cachedEntries: 0, inFlight: 0 };
      pruneExpired(env, currentTime);
      return { cachedEntries: env.cache.size, inFlight: env.inFlight.size };
    }
    let cachedEntries = 0;
    let inFlight = 0;
    for (const env of envs.values()) {
      pruneExpired(env, currentTime);
      cachedEntries += env.cache.size;
      inFlight += env.inFlight.size;
    }
    return { cachedEntries, inFlight };
  };

  return {
    getOrPrepare,
    getStatus,
    evict,
    evictEnvironment,
    stats,
  };
}
