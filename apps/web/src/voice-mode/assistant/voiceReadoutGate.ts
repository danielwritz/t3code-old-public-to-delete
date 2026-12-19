// Fork-only: the readout gate. Before a call hears something the user did not ask for, it
// decides whether that is spoken, signalled with a chime, or left on screen. Tier 0 is local
// rules; a Tier 1 judge may answer the cases Tier 0 marks `escalate`, with Tier 0 as fallback.

import { READOUT_GATE_VERSION, READOUT_TIMEOUT_MS, readoutProse } from "@t3tools/contracts";

export { READOUT_GATE_VERSION };

export type ReadoutDecision = "speak" | "brief_chime" | "hold_silent";

/**
 * Who started the run a reply belongs to. `thread_followup` is a turn T3's server started to carry
 * on the thread's own work (a helper's result, a restart or usage-limit resume, a watched PR).
 */
export type RunOrigin =
  | "user_solicited"
  | "thread_followup"
  | "agent_message"
  | "scheduled_task"
  | "second_look";

export type ReadoutCandidate =
  | {
      readonly kind: "reply";
      readonly origin: RunOrigin;
      /** The reply so far; `final` once it stopped streaming. */
      readonly text: string;
      readonly final: boolean;
    }
  | { readonly kind: "thinking"; readonly origin: RunOrigin }
  /** A question or approval waiting on the thread. */
  | { readonly kind: "pending_request"; readonly helperOwnsThread: boolean }
  | { readonly kind: "helper_done"; readonly failed: boolean; readonly helperOnCall: boolean };

export interface ReadoutVerdict {
  readonly version: typeof READOUT_GATE_VERSION;
  readonly decision: ReadoutDecision;
  readonly tier: "tier0" | "tier1";
  readonly reason: string;
  /**
   * Tier 0 is unsure: a Tier 1 judge may answer instead, and `decision` is its fallback. Never set
   * on a reply that asks the user something or reports trouble, so no judge can silence those.
   */
  readonly escalate: boolean;
}

/** Phase 2's hook: a fast model judging one unsolicited reply. A rejection keeps Tier 0. */
export type ReadoutJudge = ((
  candidate: Extract<ReadoutCandidate, { readonly kind: "reply" }>,
  signal: AbortSignal,
) => Promise<ReadoutDecision | null>) & { readonly shadow?: boolean };

interface OriginMessage {
  readonly id: string;
  readonly createdBy?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: unknown;
}

/**
 * The origin of the run `runId`, read from the message that started it. Anything unknown counts
 * as the user's own, so a missing record never silences a reply.
 */
export function runOrigin(
  thread: {
    readonly runs: ReadonlyArray<{ readonly id: string; readonly userMessageId: string }>;
    readonly messages: ReadonlyArray<OriginMessage>;
  },
  runId: string | null | undefined,
  lookRuns: ReadonlySet<string>,
  threadId?: string,
): RunOrigin {
  if (!runId) return "user_solicited";
  if (lookRuns.has(runId)) return "second_look";
  const messageId = thread.runs.find((run) => run.id === runId)?.userMessageId;
  const message = thread.messages.find((m) => m.id === messageId);
  if (!message) return "user_solicited";
  if (message.scheduledTaskId !== undefined) return "scheduled_task";
  // A worktree handoff names the thread itself as sender: that is its own work carrying on.
  const fromElsewhere =
    (message.senderThreadId !== undefined && message.senderThreadId !== threadId) ||
    message.linkedSender !== undefined;
  if (fromElsewhere) return "agent_message";
  return message.createdBy === "agent" || message.createdBy === "system"
    ? "thread_followup"
    : "user_solicited";
}

const verdict = (decision: ReadoutDecision, reason: string, escalate = false): ReadoutVerdict => ({
  version: READOUT_GATE_VERSION,
  decision,
  tier: "tier0",
  reason,
  escalate,
});

/**
 * Tier 0, local and synchronous. Null only for an unsolicited reply still streaming with nothing
 * yet that needs the user: it is held until it ends, so a question in its last line still speaks.
 */
export function readoutTier0(candidate: ReadoutCandidate): ReadoutVerdict | null {
  switch (candidate.kind) {
    case "pending_request":
      // The call helper relays questions and approvals on threads it works with.
      return candidate.helperOwnsThread
        ? verdict("hold_silent", "helper_relays_request")
        : verdict("speak", "pending_request");
    case "helper_done":
      if (candidate.failed) return verdict("speak", "helper_failed");
      return candidate.helperOnCall
        ? verdict("hold_silent", "helper_tells_news")
        : verdict("speak", "helper_done");
    case "thinking":
      return candidate.origin === "user_solicited" || candidate.origin === "thread_followup"
        ? verdict("speak", candidate.origin)
        : verdict("hold_silent", `unsolicited_thinking:${candidate.origin}`);
    case "reply": {
      if (candidate.origin === "user_solicited" || candidate.origin === "thread_followup") {
        return verdict("speak", candidate.origin);
      }
      if (candidate.origin === "second_look") return verdict("hold_silent", "second_look");
      const { need, routine } = readoutProse(candidate.text);
      if (need) return verdict("speak", `${need}:${candidate.origin}`);
      if (!candidate.final) return null;
      return routine
        ? verdict("hold_silent", `routine:${candidate.origin}`, true)
        : verdict("speak", `unsure:${candidate.origin}`, true);
    }
  }
}

/**
 * Decides once and hands the verdict to `apply`: at once from Tier 0, or from `judge` when Tier 0
 * escalates (only replies with no ask and no trouble). Returns false while the reply should be
 * held for more text, and then decides nothing.
 */
export function decideReadout(
  candidate: ReadoutCandidate,
  apply: (verdict: ReadoutVerdict) => void,
  judge?: ReadoutJudge,
  timeoutMs = READOUT_TIMEOUT_MS,
): boolean {
  const tier0 = readoutTier0(candidate);
  if (!tier0) return false;
  if (!tier0.escalate || !judge || candidate.kind !== "reply") {
    apply(tier0);
    return true;
  }
  const controller = new AbortController();
  let done = false;
  const settle = (next: ReadoutVerdict) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    controller.abort();
    apply(next);
  };
  const timer = setTimeout(() => settle(tier0), timeoutMs);
  judge(candidate, controller.signal).then(
    (decision) => settle(decision ? { ...tier0, tier: "tier1", escalate: false, decision } : tier0),
    () => settle(tier0),
  );
  return true;
}
