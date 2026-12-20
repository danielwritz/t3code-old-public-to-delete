import type { ScopedThreadRef } from "@t3tools/contracts";
import type { RequestCard, RequestNotice } from "./everythingRequests.logic";
import type { WorkflowDecisionCard } from "./workflowDecisionCards.logic";

/**
 * A card the Design Area can open on its own, from anywhere in T3: Tasks, Call Helper, a
 * `/tasks?card=` link or a `ui.navigate` push. `key` is the card's stable decision key.
 */
export type DesignAreaTarget =
  | {
      readonly kind: "workflow";
      readonly environmentId: string;
      readonly runId: string;
      readonly waitName: string;
      readonly key: string;
    }
  | {
      readonly kind: "request";
      readonly environmentId: string;
      readonly threadId: string;
      readonly requestId: string;
      readonly key: string;
    };

export type TriageSource = "workflow" | "approval" | "question" | "notice";

/** Why a card ranks where it does, shortest first. */
export type TriageLabel = "Urgent" | `Blocks ${number}` | "Quick pick" | "1-Way Click";

/** One thing that waits for the user, in the order Guided Triage walks them. */
export interface TriageItem {
  /** Stable decision key: the same key the card uses for its open Design Area. */
  readonly key: string;
  readonly source: TriageSource;
  /** The card's own title. */
  readonly title: string;
  /** "Owner · Title" when a listed thread owns it, else the title. */
  readonly name: string;
  readonly ownerTitle: string | null;
  /** The listed thread the card works for; null for an ownerless workflow card. */
  readonly ownerThread: ScopedThreadRef | null;
  /** The thread that asked; null for an ownerless workflow card. */
  readonly thread: ScopedThreadRef | null;
  /** What the Design Area opens. Null for a notice: its thread is where the user ends it. */
  readonly target: DesignAreaTarget | null;
  readonly askedAt: string | null;
  readonly clickOnly: boolean;
  readonly urgent: boolean;
  /** Threads that wait on this answer before they can go on. */
  readonly blocks: number;
  /** Leverage + kind + wait-age points; for display and debugging. Order uses tiers first. */
  readonly score: number;
  readonly labels: ReadonlyArray<TriageLabel>;
}

export const TRIAGE_WEIGHTS = {
  leverage: 40,
  quickPick: 25,
  oneWay: 15,
  /** Most points wait age can add. */
  ageMax: 15,
  /** A wait this old earns all of `ageMax`. */
  ageFullMs: 24 * 60 * 60_000,
} as const;

/** The stable key a question or approval card uses for its Design Area. */
export const requestCardKey = (card: RequestCard) =>
  JSON.stringify([
    card.thread.environmentId,
    card.thread.threadId,
    card.kind === "approval" ? card.approval.requestId : card.input.requestId,
  ]);

export const requestNoticeKey = (notice: RequestNotice) =>
  JSON.stringify([notice.thread.environmentId, notice.thread.threadId, notice.kind]);

const threadAt = (ref: ScopedThreadRef) => `${ref.environmentId}\u0000${ref.threadId}`;

/** Shells as far as blocking goes: who each thread's parent is and whether it waits on a child. */
export interface BlockingShell {
  readonly environmentId: string;
  readonly id: string;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly lineage: { readonly parentThreadId: string | null };
}

/**
 * How many threads wait on `ref`: each parent up the chain that is blocked on its child's wait.
 * The chain stops at the first parent that is not waiting, so a busy coordinator never counts.
 */
export function blockedThreadCounter(
  shells: ReadonlyArray<BlockingShell>,
): (ref: ScopedThreadRef) => number {
  const byId = new Map<string, BlockingShell>();
  for (const shell of shells) {
    if (shell.archivedAt || shell.deletedAt) continue;
    byId.set(`${shell.environmentId}\u0000${shell.id}`, shell);
  }
  const memo = new Map<string, number>();
  return (ref) => {
    const start = threadAt(ref);
    const known = memo.get(start);
    if (known !== undefined) return known;
    let count = 0;
    const seen = new Set([start]);
    let shell = byId.get(start);
    while (shell?.lineage.parentThreadId) {
      const parentAt = `${shell.environmentId}\u0000${shell.lineage.parentThreadId}`;
      if (seen.has(parentAt)) break;
      seen.add(parentAt);
      const parent = byId.get(parentAt);
      if (!parent || parent.blockedOnThreadWait !== true) break;
      count += 1;
      shell = parent;
    }
    memo.set(start, count);
    return count;
  };
}

export const blockingKey = (ref: ScopedThreadRef) => threadAt(ref);

/**
 * Every thread that some blocked parent waits on, with how many wait: a small map that only
 * changes when a wait starts or ends, so Tasks does not redraw on every shell update.
 */
export function blockingCounts(shells: ReadonlyArray<BlockingShell>): ReadonlyMap<string, number> {
  const count = blockedThreadCounter(shells);
  const out = new Map<string, number>();
  for (const shell of shells) {
    if (shell.archivedAt || shell.deletedAt || !shell.lineage.parentThreadId) continue;
    const ref = { environmentId: shell.environmentId, threadId: shell.id } as ScopedThreadRef;
    const n = count(ref);
    if (n > 0) out.set(threadAt(ref), n);
  }
  return out;
}

export const sameBlockingCounts = (
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
) => a.size === b.size && [...a].every(([key, n]) => b.get(key) === n);

export interface TriageQueueInput {
  readonly workflowDecisions: { readonly active: ReadonlyArray<WorkflowDecisionCard> };
  readonly cards: ReadonlyArray<RequestCard>;
  readonly notices: ReadonlyArray<RequestNotice>;
  /** The clock wait age is read on, in ms. */
  readonly nowMs: number;
  /** Threads that wait on this thread's answer; see `blockedThreadCounter`. */
  readonly blocking?: ((thread: ScopedThreadRef) => number) | undefined;
}

interface Draft {
  readonly item: Omit<TriageItem, "score" | "labels" | "blocks" | "urgent">;
  readonly urgent: boolean;
  readonly kindTier: 2 | 1 | 0;
}

const ageMsOf = (askedAt: string | null, nowMs: number) => {
  if (askedAt === null) return 0;
  const at = Date.parse(askedAt);
  return Number.isFinite(at) ? Math.max(0, nowMs - at) : 0;
};

const ageScore = (ageMs: number) =>
  Math.round(Math.min(1, ageMs / TRIAGE_WEIGHTS.ageFullMs) * TRIAGE_WEIGHTS.ageMax * 100) / 100;

const ownerName = (title: string, owner: string | null) => (owner ? `${owner} · ${title}` : title);

function drafts(input: TriageQueueInput): Draft[] {
  const out: Draft[] = [];
  for (const card of input.workflowDecisions.active) {
    out.push({
      urgent: card.batching?.urgent === true,
      kindTier: card.clickOnly ? 1 : 2,
      item: {
        key: card.key,
        source: "workflow",
        title: card.title,
        name: ownerName(card.title, card.ownerTitle),
        ownerTitle: card.ownerTitle,
        ownerThread: card.ownerThread,
        thread: card.ownerThread,
        target: {
          kind: "workflow",
          environmentId: card.environmentId,
          runId: card.runId,
          waitName: card.waitName,
          key: card.key,
        },
        askedAt: card.askedAt,
        clickOnly: card.clickOnly,
      },
    });
  }
  for (const card of input.cards) {
    const key = requestCardKey(card);
    const approval = card.kind === "approval";
    const request = approval ? card.approval : card.input;
    out.push({
      urgent: false,
      kindTier: approval ? 1 : 2,
      item: {
        key,
        source: approval ? "approval" : "question",
        title: card.title,
        name: ownerName(card.title, card.owner?.title ?? null),
        ownerTitle: card.owner?.title ?? null,
        ownerThread: card.owner?.ref ?? card.thread,
        thread: card.thread,
        target: {
          kind: "request",
          environmentId: card.thread.environmentId,
          threadId: card.thread.threadId,
          requestId: request.requestId,
          key,
        },
        askedAt: request.createdAt ?? null,
        clickOnly: approval,
      },
    });
  }
  for (const notice of input.notices) {
    out.push({
      urgent: false,
      kindTier: 0,
      item: {
        key: requestNoticeKey(notice),
        source: "notice",
        title: notice.title,
        name: ownerName(notice.title, notice.owner?.title ?? null),
        ownerTitle: notice.owner?.title ?? null,
        ownerThread: notice.owner?.ref ?? notice.thread,
        thread: notice.thread,
        target: null,
        askedAt: null,
        clickOnly: false,
      },
    });
  }
  return out;
}

/**
 * Everything that waits for the user as one queue, in the default leverage order: urgent or
 * blocking work first, then quick reversible picks, then one-way clicks, then the oldest wait.
 * Pure and deterministic: the same input always gives the same order.
 */
export function buildTriageQueue(input: TriageQueueInput): TriageItem[] {
  const seen = new Set<string>();
  const ranked = drafts(input).flatMap((draft) => {
    if (seen.has(draft.item.key)) return [];
    seen.add(draft.item.key);
    const blocks = draft.item.thread ? Math.max(0, input.blocking?.(draft.item.thread) ?? 0) : 0;
    const leverage = draft.urgent || blocks > 0;
    const ageMs = ageMsOf(draft.item.askedAt, input.nowMs);
    const labels: TriageLabel[] = [];
    if (draft.urgent) labels.push("Urgent");
    if (blocks > 0) labels.push(`Blocks ${blocks}`);
    if (draft.kindTier === 2) labels.push("Quick pick");
    if (draft.kindTier === 1) labels.push("1-Way Click");
    const score =
      (leverage ? TRIAGE_WEIGHTS.leverage : 0) +
      (draft.kindTier === 2 ? TRIAGE_WEIGHTS.quickPick : 0) +
      (draft.kindTier === 1 ? TRIAGE_WEIGHTS.oneWay : 0) +
      ageScore(ageMs);
    const item: TriageItem = { ...draft.item, urgent: draft.urgent, blocks, score, labels };
    return [{ item, leverage, kindTier: draft.kindTier, blocks, ageMs }];
  });
  return ranked
    .toSorted(
      (a, b) =>
        Number(b.leverage) - Number(a.leverage) ||
        Number(b.item.urgent) - Number(a.item.urgent) ||
        b.blocks - a.blocks ||
        b.kindTier - a.kindTier ||
        b.ageMs - a.ageMs ||
        (a.item.key < b.item.key ? -1 : a.item.key > b.item.key ? 1 : 0),
    )
    .map((entry) => entry.item);
}

/** The items Guided Triage steps through: those with a card the Design Area can open. */
export const triageSteps = (items: ReadonlyArray<TriageItem>) =>
  items.filter((item): item is TriageItem & { readonly target: DesignAreaTarget } =>
    Boolean(item.target),
  );

/** The one badge a header shows: the strongest reason first. */
export const triageBadge = (item: TriageItem): TriageLabel | null => item.labels[0] ?? null;

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const TOP_ASK =
  /\b(?:highest|most|top|biggest|first|next|best|urgent|important|leverage|priority|blocking)\b/i;

/**
 * The waiting card a spoken name or key means. An exact key wins; then the full name or title;
 * then every word of the name inside one card's name. "the highest leverage one" means the top
 * card. Two cards that fit equally are "unclear" and are asked about, never guessed.
 */
export function findTriageItem(
  items: ReadonlyArray<TriageItem>,
  nameOrKey: string,
): TriageItem | "unclear" | undefined {
  const raw = nameOrKey.trim();
  if (!raw) return undefined;
  const steps = triageSteps(items);
  const byKey = items.find((item) => item.key === raw);
  if (byKey) return byKey;
  const key = words(raw).join(" ");
  if (!key) return undefined;
  const exact = items.filter(
    (item) => words(item.name).join(" ") === key || words(item.title).join(" ") === key,
  );
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return "unclear";
  const said = new Set(words(raw).filter((w) => w.length > 2));
  const contains = items.filter((item) => {
    const own = new Set(words(item.name));
    return said.size > 0 && [...said].every((w) => own.has(w));
  });
  if (contains.length === 1) return contains[0];
  if (contains.length > 1) return "unclear";
  if (TOP_ASK.test(raw)) return steps[0] ?? items[0];
  return undefined;
}
