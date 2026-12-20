// Fork-only (#36): moves a live call to another thread, from the orb card or by voice. The call
// keeps its orb slot, mute and mic; words already spoken to the old thread still reach it once.
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isListedThreadLineage, type ScopedThreadRef } from "@t3tools/contracts";
import { mSource as m, msg } from "gt-react";

import {
  everythingDraftTarget,
  everythingKey,
  everythingSchema,
  type EverythingPointer,
} from "~/components/chat/duetEverything";
import { getLocalStorageItem } from "~/hooks/useLocalStorage";
import { useScreenThreadStore } from "~/screenThread/screenThreadState";
import { readThreadShell, readThreadShells } from "~/state/entities";
import type { CallHelperGoBackResult } from "./assistant/callHelper/callHelper";
import {
  buildThreadAliasIndex,
  extractReferenceNumbers,
  resolveSpokenTarget,
} from "./assistant/callHelper/threadAliasIndex";
import {
  callMoveTarget,
  classifyTriageIntent,
  isGoBackCommand,
  openThreadTarget,
  type TriageSnoozePreset,
  type VoiceTriageIntent,
} from "./assistant/voiceInstructionsPolicy";

export type { TriageSnoozePreset, VoiceTriageIntent };

/**
 * Injectable zero-LLM local navigation and guided triage actions (`true` = handled locally,
 * `false` = fall through to thread navigation / Call Helper).
 */
export interface TriageVoiceActions {
  openTasks(): boolean;
  startTriage(): boolean;
  nextTask(): boolean;
  prevTask(): boolean;
  skipTask(): boolean;
  snoozeTask(preset: TriageSnoozePreset): boolean;
  openProof(): boolean;
}

/**
 * Runs an unambiguous local navigation or guided triage intent immediately after STT finalizes,
 * without an LLM round-trip. Returns the handled intent kind, or `null` to fall through.
 */
export function runVoiceTriageBySpeech(
  words: string,
  actions: TriageVoiceActions,
): VoiceTriageIntent["kind"] | null {
  const intent = classifyTriageIntent(words);
  if (!intent) return null;
  let handled: boolean;
  switch (intent.kind) {
    case "open-tasks":
      handled = actions.openTasks();
      break;
    case "start-triage":
      handled = actions.startTriage();
      break;
    case "next-task":
      handled = actions.nextTask();
      break;
    case "prev-task":
      handled = actions.prevTask();
      break;
    case "skip-task":
      handled = actions.skipTask();
      break;
    case "snooze-task":
      handled = actions.snoozeTask(intent.preset);
      break;
    case "open-proof":
      handled = actions.openProof();
      break;
  }
  return handled ? intent.kind : null;
}
import { useVoiceModeStore } from "./voiceModeStore";
import { voiceNarrationQueue } from "./voiceNarrationQueue";

export interface VoiceCallTarget {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
}

type Announce = (threadKey: string, text: string) => void;

/** One short line on a call, in that call's voice. Muted calls only show it as the caption. */
function announceOnCall(threadKey: string, text: string): void {
  const session = useVoiceModeStore.getState().sessions[threadKey];
  if (!session) return;
  voiceNarrationQueue.enqueue({
    threadKey,
    threadTitle: session.title,
    environmentId: session.threadRef.environmentId,
    text,
    priority: "high",
    announceSpeaker: false,
    speaker: "window",
  });
}

/**
 * Moves the call `fromKey` to `to` and says so on the moved call. When `to` already has its own
 * call, the mic moves there instead and both calls stay open. Returns the call now talking.
 */
export function moveVoiceCall(
  fromKey: string,
  to: VoiceCallTarget,
  announce: Announce = announceOnCall,
): string | null {
  const store = useVoiceModeStore.getState();
  const toKey = scopedThreadKey(to.threadRef);
  if (!(fromKey in store.sessions) || toKey === fromKey) return null;
  if (toKey in store.sessions) {
    store.setMicTarget(toKey);
  } else if (!store.transferCall(fromKey, to).ok) {
    return null;
  }
  announce(toKey, m(msg`You’re now talking to ${{ title: to.title }}.`));
  return toKey;
}

/** The Everything thread `saved` points at, unless it is still an unsent draft. */
export function everythingRefOf(saved: EverythingPointer | null): ScopedThreadRef | null {
  const target = saved ? everythingDraftTarget(saved) : null;
  if (!target || target.draftId) return null;
  return scopeThreadRef(target.environmentId, target.threadId);
}

/** The saved Everything thread, unless it is still an unsent draft. */
export function readVoiceEverythingRef(): ScopedThreadRef | null {
  return everythingRefOf(getLocalStorageItem(everythingKey, everythingSchema));
}

export interface SpokenMoveDeps {
  /** Threads a spoken name can mean: open ones from the sidebar, not settled work or helpers. */
  readonly threads: () => ReadonlyArray<VoiceCallTarget>;
  readonly everything: () => VoiceCallTarget | null;
  readonly screenThread: () => VoiceCallTarget | null;
  readonly announce: Announce;
}

function readLiveTarget(ref: ScopedThreadRef | null): VoiceCallTarget | null {
  if (ref === null) return null;
  const shell = readThreadShell(ref);
  return shell?.archivedAt === null ? { threadRef: ref, title: shell.title } : null;
}

const appSpokenMoveDeps: SpokenMoveDeps = {
  threads: () =>
    readThreadShells().flatMap((shell) =>
      shell.archivedAt === null &&
      !shell.settledAt &&
      shell.settledOverride !== "settled" &&
      isListedThreadLineage(shell.lineage)
        ? [{ threadRef: scopeThreadRef(shell.environmentId, shell.id), title: shell.title }]
        : [],
    ),
  everything: () => readLiveTarget(readVoiceEverythingRef()),
  screenThread: () => {
    const current = useScreenThreadStore.getState().current;
    return readLiveTarget(current?.kind === "thread" ? current.threadRef : null);
  },
  announce: announceOnCall,
};

const titleWords = (text: string) =>
  ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;

/**
 * Threads whose whole title is the name; failing that, whose title holds the name as words. One
 * word must be the whole title: "move the call to the top" is about code, not a thread.
 */
function threadsNamed(
  name: string,
  threads: ReadonlyArray<VoiceCallTarget>,
): ReadonlyArray<VoiceCallTarget> {
  const wanted = titleWords(name);
  if (wanted.trim().length === 0) return [];
  const exact = threads.filter((thread) => titleWords(thread.title) === wanted);
  if (exact.length > 0 || !wanted.trim().includes(" ")) return exact;
  return threads.filter((thread) => titleWords(thread.title).includes(wanted));
}

/**
 * A spoken "move this call to …" or "back to Everything" on the call `fromKey`. True when the
 * app acted on the words, so no thread gets them. A name that fits more than one thread moves
 * nothing and asks for the full name; a name that fits none is left for the thread to answer.
 */
export function moveVoiceCallBySpeech(
  fromKey: string,
  words: string,
  deps: SpokenMoveDeps = appSpokenMoveDeps,
): boolean {
  if (!(fromKey in useVoiceModeStore.getState().sessions)) return false;
  const target = callMoveTarget(words);
  if (!target) return false;
  if (target.kind !== "named") {
    const to = target.kind === "everything" ? deps.everything() : deps.screenThread();
    return to !== null && moveVoiceCall(fromKey, to, deps.announce) !== null;
  }
  const [to, ...others] = threadsNamed(target.name, deps.threads());
  if (others.length > 0) {
    deps.announce(
      fromKey,
      m(msg`More than one thread matches ${{ name: target.name }}. Say its full name.`),
    );
    return true;
  }
  return to !== undefined && moveVoiceCall(fromKey, to, deps.announce) !== null;
}

export interface SpokenOpenDeps {
  /** Threads the user can open from a list: not archived, not a subagent or side chat. */
  readonly threads: () => ReadonlyArray<VoiceCallTarget>;
  readonly archived: () => ReadonlyArray<VoiceCallTarget>;
  readonly everything: () => VoiceCallTarget | null;
  readonly screenThread: () => VoiceCallTarget | null;
  /** Shows the thread on the main screen; false when it could not. */
  readonly open: (threadRef: ScopedThreadRef) => Promise<boolean>;
  /** Navigates back to the previous visited thread or router history entry. */
  readonly goBack?: () => CallHelperGoBackResult;
  readonly announce: Announce;
  readonly now?: () => number;
}

/** How alike a spoken name and a title must be to count, and how close two may be before asking. */
const NAME_MATCH = 0.8;
const NAME_TIE = 0.05;
const CHOICE_WAIT_MS = 30_000;

const NAME_FILLER = new Set(["the", "a", "an", "thread", "chat", "please"]);
const nameWords = (text: string) =>
  titleWords(text)
    .trim()
    .split(" ")
    .filter((word) => word.length > 0 && !NAME_FILLER.has(word));

// Speech-to-text often swaps a voiced sound for its unvoiced twin: "lambs" for "lamps".
const SOUND_ALIKE: ReadonlyArray<readonly [RegExp, string]> = [
  [/ph/g, "f"],
  [/ck/g, "k"],
  [/c(?=[eiy])/g, "s"],
  [/[cgq]/g, "k"],
  [/b/g, "p"],
  [/d/g, "t"],
  [/v/g, "f"],
  [/z/g, "s"],
  [/(.)\1+/g, "$1"],
];
const soundAlike = (text: string) =>
  SOUND_ALIKE.reduce((folded, [pattern, to]) => folded.replace(pattern, to), text);

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

/**
 * 1 for the exact title, a little less for a name that sounds like it or like a run of its words.
 * A one-word name must be the whole title, as for moving a call: "go to sleep" opens nothing.
 */
function nameLikeness(
  name: ReadonlyArray<string>,
  title: ReadonlyArray<string>,
  partOfTitle: boolean,
): number {
  if (name.length === 0 || title.length < name.length) return 0;
  const wanted = name.join(" ");
  if (title.join(" ") === wanted) return 1;
  if (name.length === 1 || (!partOfTitle && title.length > name.length)) return 0;
  let best = 0;
  for (let start = 0; start + name.length <= title.length; start++) {
    const spoken = soundAlike(wanted);
    const written = soundAlike(title.slice(start, start + name.length).join(" "));
    const alike = 1 - editDistance(spoken, written) / Math.max(spoken.length, written.length);
    best = Math.max(best, alike * (title.length === name.length ? 0.98 : 0.95));
  }
  return best;
}

type NameMatch =
  | { readonly kind: "one"; readonly thread: VoiceCallTarget }
  | { readonly kind: "two"; readonly threads: readonly [VoiceCallTarget, VoiceCallTarget] }
  | { readonly kind: "none" };

export function matchThreadName(
  name: string,
  threads: ReadonlyArray<VoiceCallTarget>,
  partOfTitle: boolean,
): NameMatch {
  const words = nameWords(name);
  const ranked = threads
    .map((thread) => ({ thread, score: nameLikeness(words, nameWords(thread.title), partOfTitle) }))
    .filter((entry) => entry.score >= NAME_MATCH)
    .toSorted((a, b) => b.score - a.score);
  const [first, second] = ranked;
  if (!first) return { kind: "none" };
  if (!second || (first.score === 1 && second.score < 1) || second.score < first.score - NAME_TIE) {
    return { kind: "one", thread: first.thread };
  }
  return { kind: "two", threads: [first.thread, second.thread] };
}

const pendingChoices = new Map<
  string,
  { readonly threads: readonly [VoiceCallTarget, VoiceCallTarget]; readonly until: number }
>();

function openOnScreen(callKey: string, to: VoiceCallTarget, deps: SpokenOpenDeps): true {
  const shown = deps.screenThread();
  if (shown && scopedThreadKey(shown.threadRef) === scopedThreadKey(to.threadRef)) {
    deps.announce(callKey, m(msg`${{ title: to.title }} is already open.`));
    return true;
  }
  deps.announce(callKey, m(msg`Opening ${{ title: to.title }}.`));
  void deps
    .open(to.threadRef)
    .catch(() => false)
    .then((opened) => {
      if (!opened) deps.announce(callKey, m(msg`I couldn't open ${{ title: to.title }}.`));
    });
  return true;
}

/** The answer to "Did you mean A or B?": one of the two names, or "the first / second one". */
function chosenThread(
  words: string,
  threads: readonly [VoiceCallTarget, VoiceCallTarget],
): VoiceCallTarget | null {
  const text = titleWords(words).trim();
  if (/^(?:(?:the|i meant|i mean) )*first(?: one)?$/.test(text)) return threads[0];
  if (/^(?:(?:the|i meant|i mean) )*(?:second|other|last)(?: one)?$/.test(text)) return threads[1];
  const named = matchThreadName(openThreadTarget(words)?.name ?? text, threads, true);
  return named.kind === "one" ? named.thread : null;
}

const appSpokenOpenDeps: Omit<SpokenOpenDeps, "open"> = {
  threads: () =>
    readThreadShells().flatMap((shell) =>
      shell.archivedAt === null && isListedThreadLineage(shell.lineage)
        ? [{ threadRef: scopeThreadRef(shell.environmentId, shell.id), title: shell.title }]
        : [],
    ),
  archived: () =>
    readThreadShells().flatMap((shell) =>
      shell.archivedAt !== null && isListedThreadLineage(shell.lineage)
        ? [{ threadRef: scopeThreadRef(shell.environmentId, shell.id), title: shell.title }]
        : [],
    ),
  everything: appSpokenMoveDeps.everything,
  screenThread: appSpokenMoveDeps.screenThread,
  announce: announceOnCall,
};

/**
 * A spoken "take me to / open / show me <thread>" on the call `callKey`: opens it on screen at once
 * and leaves the call where it is. True when the app acted on the words, so nobody else gets them.
 * Two names that both fit are asked about once; a name that fits none is left for the call.
 */
export function openVoiceThreadBySpeech(
  callKey: string,
  words: string,
  deps: SpokenOpenDeps,
): boolean {
  const now = deps.now?.() ?? Date.now();
  const pending = pendingChoices.get(callKey);
  pendingChoices.delete(callKey);
  if (pending && pending.until > now) {
    const chosen = chosenThread(words, pending.threads);
    if (chosen) return openOnScreen(callKey, chosen, deps);
  }
  if (deps.goBack && isGoBackCommand(words)) {
    const result = deps.goBack();
    if (!result.ok) {
      deps.announce(callKey, m(msg`There's no earlier thread in this window's history yet.`));
    } else if (result.title) {
      deps.announce(callKey, m(msg`Back to ${{ title: result.title }}.`));
    } else {
      deps.announce(callKey, m(msg`Going back.`));
    }
    return true;
  }
  const target = openThreadTarget(words);
  if (!target) return false;
  const everything = target.name === "everything" ? deps.everything() : null;
  if (everything) return openOnScreen(callKey, everything, deps);
  const liveThreads = deps.threads();
  const match = matchThreadName(target.name, liveThreads, target.partOfTitle);
  if (match.kind === "one") return openOnScreen(callKey, match.thread, deps);
  if (match.kind === "two") {
    const [first, second] = match.threads;
    pendingChoices.set(callKey, { threads: match.threads, until: now + CHOICE_WAIT_MS });
    deps.announce(
      callKey,
      m(msg`Did you mean ${{ first: first.title }} or ${{ second: second.title }}?`),
    );
    return true;
  }
  const archived = matchThreadName(target.name, deps.archived(), target.partOfTitle);
  if (archived.kind === "one") {
    deps.announce(
      callKey,
      m(msg`${{ title: archived.thread.title }} is archived, so I can't open it.`),
    );
    return true;
  }
  if (liveThreads.length > 0) {
    const aliasIndex = buildThreadAliasIndex({
      threads: liveThreads.map((thread) => ({
        threadId: scopedThreadKey(thread.threadRef),
        title: thread.title,
      })),
    });
    const hasRef = extractReferenceNumbers(target.name).length > 0;
    const resolved = resolveSpokenTarget(target.name, aliasIndex, {
      filterKind: "thread",
    });
    if (resolved.kind === "match" && resolved.threadId) {
      if (target.partOfTitle || hasRef || resolved.matchedBy === "exact-title") {
        const found = liveThreads.find(
          (thread) => scopedThreadKey(thread.threadRef) === resolved.threadId,
        );
        if (found) return openOnScreen(callKey, found, deps);
      }
    } else if (resolved.kind === "ambiguous" && (target.partOfTitle || hasRef)) {
      const [firstCandidate, secondCandidate] = resolved.candidates;
      const first = firstCandidate?.threadId
        ? liveThreads.find(
            (thread) => scopedThreadKey(thread.threadRef) === firstCandidate.threadId,
          )
        : undefined;
      const second = secondCandidate?.threadId
        ? liveThreads.find(
            (thread) => scopedThreadKey(thread.threadRef) === secondCandidate.threadId,
          )
        : undefined;
      if (first && second) {
        pendingChoices.set(callKey, {
          threads: [first, second],
          until: now + CHOICE_WAIT_MS,
        });
        deps.announce(
          callKey,
          m(msg`Did you mean ${{ first: first.title }} or ${{ second: second.title }}?`),
        );
        return true;
      }
    }
  }
  return false;
}

/** The app's own threads and screen, with `open` (and optional `goBack`) from the window's router. */
export function openAppVoiceThreadBySpeech(
  callKey: string,
  words: string,
  open: SpokenOpenDeps["open"],
  goBack?: SpokenOpenDeps["goBack"],
): boolean {
  return openVoiceThreadBySpeech(callKey, words, {
    ...appSpokenOpenDeps,
    open,
    ...(goBack ? { goBack } : {}),
  });
}
