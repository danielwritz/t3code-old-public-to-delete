import {
  DECISION_BRIEF_LIMITS,
  type DecisionBriefMediaKind,
  type DecisionBriefPairRole,
  type DecisionBriefSelectorSlots,
  type DecisionBriefSourceRef,
  type DecisionBriefV1,
} from "@t3tools/contracts";

export const DECISION_BRIEF_ROUTE_PATH = "/api/decision-brief" as const;
export const DECISION_BRIEF_CAPABILITY_VERSION = 1 as const;
export const DECISION_BRIEF_MAX_REQUEST_BYTES = 8 * 1024;

export const COLLECTOR_MAX_ITEMS = 32;
export const COLLECTOR_MAX_MESSAGES = 8;
export const COLLECTOR_MAX_FILES = 12;
export const COLLECTOR_MAX_TEXT_BYTES = 16 * 1024;
export const COLLECTOR_MAX_REPORT_FILE_BYTES = 2 * 1024;
export const COLLECTOR_MAX_CHILD_HOPS = 1;

export const SERVICE_MAX_CACHE_ENTRIES_PER_ENV = 128;
export const SERVICE_IDLE_TTL_MS = 15 * 60 * 1000;
export const SERVICE_MAX_CONCURRENT_PER_ENV = 2;
export const SERVICE_TIMEOUT_MS = 3_000;

export interface DecisionBriefRequest {
  readonly environmentId: string;
  readonly decisionKey: string;
  readonly revision: string;
}

export type DecisionBriefResponse =
  | { readonly status: "raw" }
  | { readonly status: "preparing" }
  | { readonly status: "ready"; readonly brief: DecisionBriefV1 }
  | { readonly status: "unavailable" };

export type ParseDecisionBriefRequestResult =
  | { readonly ok: true; readonly request: DecisionBriefRequest }
  | { readonly ok: false; readonly reason: string };

const REQUEST_KEYS = new Set(["environmentId", "decisionKey", "revision"]);
const STRICT_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const KEY_CONTROL_RE = /[\u0001-\u001f\u007f]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function parseDecisionBriefRequest(raw: unknown): ParseDecisionBriefRequestResult {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "request body must be a JSON object" };
  }
  for (const key of Object.keys(raw)) {
    if (!REQUEST_KEYS.has(key)) {
      return { ok: false, reason: `unexpected request field: ${key}` };
    }
  }

  const { environmentId, decisionKey, revision } = raw;
  if (
    typeof environmentId !== "string" ||
    environmentId.trim().length === 0 ||
    environmentId.length > DECISION_BRIEF_LIMITS.maxIdChars ||
    STRICT_CONTROL_RE.test(environmentId)
  ) {
    return { ok: false, reason: "environmentId must be a non-empty string" };
  }
  // T3 card keys use NUL (\u0000) as a composite delimiter, so allow \u0000 inside decisionKey.
  if (
    typeof decisionKey !== "string" ||
    decisionKey.trim().length === 0 ||
    decisionKey.length > DECISION_BRIEF_LIMITS.maxDecisionKeyChars ||
    KEY_CONTROL_RE.test(decisionKey)
  ) {
    return { ok: false, reason: "decisionKey must be a non-empty string" };
  }
  if (
    typeof revision !== "string" ||
    revision.trim().length === 0 ||
    revision.length > DECISION_BRIEF_LIMITS.maxRevisionChars ||
    STRICT_CONTROL_RE.test(revision)
  ) {
    return { ok: false, reason: "revision must be a non-empty string" };
  }

  return {
    ok: true,
    request: { environmentId, decisionKey, revision },
  };
}

export interface DecisionBriefCardOption {
  readonly label: string;
  readonly description?: string;
  readonly value?: string;
  readonly preview?: string;
}

export interface DecisionBriefCardLink {
  readonly path: string;
  readonly label?: string;
  readonly pair?: string;
  readonly role?: DecisionBriefPairRole;
  readonly revision?: string;
}

export interface DecisionBriefCandidateMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt?: number;
  readonly isDraft?: boolean;
}

export interface DecisionBriefCandidateItem {
  readonly id: string;
  readonly type: string;
  readonly status?: "completed" | "failed" | "running" | "pending" | "cancelled";
  readonly path?: string;
  readonly label?: string;
  readonly summary?: string;
  readonly outputLines?: ReadonlyArray<{ readonly line: number; readonly text: string }>;
  /** Excluded from collector input by policy (kept on type so tests can verify stripping). */
  readonly command?: string;
  /** Excluded from collector input by policy. */
  readonly diff?: string;
  /** Excluded from collector input by policy. */
  readonly reasoning?: string;
  readonly outputOmitted?: boolean;
  readonly pair?: string;
  readonly role?: DecisionBriefPairRole;
  readonly revision?: string;
}

export interface DecisionBriefChildThreadRef {
  readonly threadId: string;
  readonly environmentId: string;
  readonly sameProject: boolean;
  readonly readerAuthorized: boolean;
  readonly parentAuthorized: boolean;
  readonly namedArtifactPath?: string;
  readonly namedArtifactLabel?: string;
  readonly namedArtifactRevision?: string;
  readonly publishedResult?: {
    readonly id: string;
    readonly text?: string;
    readonly path?: string;
    readonly label?: string;
    readonly revision?: string;
    readonly createdAt?: number;
  };
  readonly items?: ReadonlyArray<DecisionBriefCandidateItem>;
  readonly messages?: ReadonlyArray<DecisionBriefCandidateMessage>;
  /** Nested grandchildren are always ignored (strict 1-hop limit). */
  readonly childLinks?: ReadonlyArray<DecisionBriefChildThreadRef>;
}

export interface DecisionBriefFileStat {
  readonly isFile: boolean;
  readonly nlink?: number;
  readonly revision?: string;
}

export interface DecisionBriefSnapshot {
  readonly environmentId: string;
  readonly decisionKey: string;
  readonly revision: string;
  readonly authorized: boolean;
  readonly askedAt?: number;
  readonly clickOnly?: boolean;
  readonly approvedRoots: ReadonlyArray<string>;
  readonly card: {
    readonly itemId: string;
    readonly question: string;
    readonly body?: string;
    readonly options: ReadonlyArray<DecisionBriefCardOption>;
    readonly links?: ReadonlyArray<DecisionBriefCardLink>;
  };
  readonly items?: ReadonlyArray<DecisionBriefCandidateItem>;
  readonly messages?: ReadonlyArray<DecisionBriefCandidateMessage>;
  readonly namedChild?: DecisionBriefChildThreadRef | null;
}

export interface CollectedSpan {
  readonly id: string;
  readonly text: string;
  readonly sourceId: string;
}

export interface VerifiedManifestMedia {
  readonly artifactId: string;
  readonly kind: DecisionBriefMediaKind;
  readonly label: string;
  readonly sourceId: string;
  /** Pinned canonical path stays server-private in the manifest and never enters model prompts. */
  readonly canonicalPath: string;
  readonly revision: string;
  readonly pair?: string;
  readonly role?: DecisionBriefPairRole;
}

export interface CollectedOptionSlot {
  readonly index: number;
  readonly label: string;
  readonly spans: ReadonlyArray<CollectedSpan>;
}

export interface CollectedDecisionBundle {
  readonly environmentId: string;
  readonly decisionKey: string;
  readonly revision: string;
  readonly clickOnly: boolean;
  readonly headlineSpans: ReadonlyArray<CollectedSpan>;
  readonly scopeSpans: ReadonlyArray<CollectedSpan>;
  readonly factSpans: ReadonlyArray<CollectedSpan>;
  readonly mediaManifest: ReadonlyArray<VerifiedManifestMedia>;
  readonly optionSlots: ReadonlyArray<CollectedOptionSlot>;
  readonly sources: Readonly<Record<string, DecisionBriefSourceRef>>;
  readonly slots: DecisionBriefSelectorSlots;
  readonly stats: {
    readonly itemCount: number;
    readonly messageCount: number;
    readonly fileCount: number;
    readonly textBytes: number;
    readonly truncated: boolean;
    readonly rejectedPaths: number;
    readonly childHopFollowed: boolean;
  };
}
