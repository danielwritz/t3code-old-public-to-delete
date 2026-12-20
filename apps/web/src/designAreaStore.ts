import { create } from "zustand";
import { useScreenThreadStore } from "./screenThread/screenThreadState";
import {
  triageSteps,
  type DesignAreaTarget,
  type TriageItem,
} from "./components/everything-requests/triageQueue.logic";

export type {
  DesignAreaTarget,
  TriageItem,
} from "./components/everything-requests/triageQueue.logic";

export interface TriageState {
  readonly active: boolean;
  /** Cards skipped in this run: they come back only after every other card. */
  readonly skippedKeys: ReadonlyArray<string>;
  readonly completedCount: number;
  readonly startedAt: number | null;
}

export interface DesignAreaState {
  /** The one card open big in the Design Area, or null. */
  readonly target: DesignAreaTarget | null;
  /** The element that opened it: focus goes back here. Null when opened by voice or a link. */
  readonly fromElement: HTMLElement | null;
  readonly triage: TriageState;
  /** The ranked queue Tasks last showed, so Call Helper and pushes can resolve names. */
  readonly queue: ReadonlyArray<TriageItem>;
  /** Where the open card sat in its queue, so the next card is found after it leaves. */
  readonly lastIndex: number;
  readonly openTarget: (target: DesignAreaTarget, from?: HTMLElement | null) => void;
  readonly close: () => void;
  readonly publishQueue: (items: ReadonlyArray<TriageItem>) => void;
  readonly startTriage: (orderedItems?: ReadonlyArray<TriageItem>) => DesignAreaTarget | null;
  readonly nextInTriage: (orderedItems?: ReadonlyArray<TriageItem>) => DesignAreaTarget | null;
  readonly prevInTriage: (orderedItems?: ReadonlyArray<TriageItem>) => DesignAreaTarget | null;
  readonly skipCurrent: (orderedItems?: ReadonlyArray<TriageItem>) => DesignAreaTarget | null;
  readonly completeAndAdvance: (
    completedKey: string,
    orderedItems?: ReadonlyArray<TriageItem>,
  ) => DesignAreaTarget | null;
  /**
   * Adds spoken words to a card's Ask back draft (`null`: the open card). Never sends or answers:
   * the Design Area listens for `CARD_NOTE_APPEND_EVENT` and the user still presses Send.
   */
  readonly appendCardNote: (cardKey: string | null, text: string) => boolean;
}

/** Window event the Design Area listens to for a spoken card note. */
export const CARD_NOTE_APPEND_EVENT = "t3:design-area-append-card-note";
export interface CardNoteAppendDetail {
  readonly cardKey: string | null;
  readonly text: string;
}

const IDLE_TRIAGE: TriageState = {
  active: false,
  skippedKeys: [],
  completedCount: 0,
  startedAt: null,
};

const sameTarget = (a: DesignAreaTarget | null, b: DesignAreaTarget | null) =>
  a === b || (a !== null && b !== null && a.key === b.key && a.kind === b.kind);

const sameQueue = (a: ReadonlyArray<TriageItem>, b: ReadonlyArray<TriageItem>) =>
  a.length === b.length &&
  a.every((item, index) => {
    const other = b[index]!;
    return (
      item.key === other.key &&
      item.name === other.name &&
      item.score === other.score &&
      item.labels.join() === other.labels.join()
    );
  });

/**
 * The card after `currentKey` in queue order, wrapping round. Unskipped cards come first; skipped
 * ones only when nothing else is left. When the current card already left the queue, the search
 * starts at `fromIndex`, where the card behind it slid up to.
 */
export function pickNextTarget(
  items: ReadonlyArray<TriageItem>,
  currentKey: string | null,
  skippedKeys: ReadonlyArray<string>,
  fromIndex = 0,
): DesignAreaTarget | null {
  const steps = triageSteps(items);
  if (steps.length === 0) return null;
  const at = currentKey === null ? -1 : steps.findIndex((item) => item.key === currentKey);
  const start = at === -1 ? Math.min(Math.max(fromIndex, 0), steps.length) : at + 1;
  const order = [...steps.slice(start), ...steps.slice(0, start)].filter(
    (item) => item.key !== currentKey,
  );
  const skipped = new Set(skippedKeys);
  const fresh = order.find((item) => !skipped.has(item.key));
  return (fresh ?? order[0])?.target ?? null;
}

const indexOf = (items: ReadonlyArray<TriageItem>, key: string | undefined) =>
  key === undefined ? -1 : triageSteps(items).findIndex((item) => item.key === key);

export const useDesignAreaStore = create<DesignAreaState>()((set, get) => {
  const go = (target: DesignAreaTarget | null, items: ReadonlyArray<TriageItem>) => {
    if (target === null) {
      set({ target: null, fromElement: null, triage: IDLE_TRIAGE });
      return null;
    }
    set({ target, fromElement: null, lastIndex: Math.max(0, indexOf(items, target.key)) });
    return target;
  };
  const itemsOr = (items?: ReadonlyArray<TriageItem>) => items ?? get().queue;
  return {
    target: null,
    fromElement: null,
    triage: IDLE_TRIAGE,
    queue: [],
    lastIndex: 0,
    openTarget: (target, from = null) => {
      const state = get();
      if (sameTarget(state.target, target) && state.fromElement === from) return;
      set({
        target,
        fromElement: from,
        lastIndex: Math.max(0, indexOf(state.queue, target.key)),
      });
    },
    close: () => set({ target: null, fromElement: null, triage: IDLE_TRIAGE }),
    publishQueue: (items) => {
      if (!sameQueue(get().queue, items)) set({ queue: items });
    },
    startTriage: (orderedItems) => {
      const items = itemsOr(orderedItems);
      const first = triageSteps(items)[0]?.target ?? null;
      if (first === null) return null;
      set({
        triage: { active: true, skippedKeys: [], completedCount: 0, startedAt: Date.now() },
      });
      return go(first, items);
    },
    nextInTriage: (orderedItems) => {
      const items = itemsOr(orderedItems);
      const state = get();
      if (!state.triage.active && state.target === null) return null;
      const next = pickNextTarget(
        items,
        state.target?.key ?? null,
        state.triage.skippedKeys,
        state.lastIndex,
      );
      if (next === null) return state.target;
      if (!state.triage.active) {
        set({ triage: { ...IDLE_TRIAGE, active: true, startedAt: Date.now() } });
      }
      return go(next, items);
    },
    prevInTriage: (orderedItems) => {
      const items = itemsOr(orderedItems);
      const state = get();
      const steps = triageSteps(items);
      const at = indexOf(items, state.target?.key);
      const prev = steps[(at === -1 ? state.lastIndex : at) - 1]?.target ?? null;
      return prev === null ? state.target : go(prev, items);
    },
    skipCurrent: (orderedItems) => {
      const items = itemsOr(orderedItems);
      const state = get();
      if (!state.triage.active && state.target === null) return null;
      const current = state.target?.key ?? null;
      const skippedKeys =
        current === null || state.triage.skippedKeys.includes(current)
          ? state.triage.skippedKeys
          : [...state.triage.skippedKeys, current];
      set({
        triage: {
          ...state.triage,
          active: true,
          startedAt: state.triage.startedAt ?? Date.now(),
          skippedKeys,
        },
      });
      const next = pickNextTarget(items, current, skippedKeys, state.lastIndex);
      return next === null ? state.target : go(next, items);
    },
    completeAndAdvance: (completedKey, orderedItems) => {
      const items = itemsOr(orderedItems).filter((item) => item.key !== completedKey);
      const state = get();
      const wasOpen = state.target?.key === completedKey;
      const triage: TriageState = {
        ...state.triage,
        completedCount: state.triage.completedCount + 1,
        skippedKeys: state.triage.skippedKeys.filter((key) => key !== completedKey),
      };
      set({ triage });
      if (!wasOpen) return state.target;
      if (!triage.active) {
        set({ target: null, fromElement: null });
        return null;
      }
      const next = pickNextTarget(items, completedKey, triage.skippedKeys, state.lastIndex);
      if (next === null) {
        set({ target: null, fromElement: null, triage: IDLE_TRIAGE });
        return null;
      }
      set({ target: next, fromElement: null, lastIndex: Math.max(0, indexOf(items, next.key)) });
      return next;
    },
    appendCardNote: (cardKey, text) => {
      const words = text.trim();
      const key = cardKey ?? get().target?.key ?? null;
      if (!words || key === null || typeof window === "undefined") return false;
      window.dispatchEvent(
        new CustomEvent<CardNoteAppendDetail>(CARD_NOTE_APPEND_EVENT, {
          detail: { cardKey: key, text: words },
        }),
      );
      return true;
    },
  };
});

/** What Screen sight and Call Helper's board call the open card (Lane 3 adds the store field). */
export interface ActiveSurfaceSnapshot {
  readonly kind: "tasks" | "design-area";
  readonly cardKey?: string | null;
  readonly cardTitle?: string | null;
  readonly ownerTitle?: string | null;
  readonly activeView?: string | null;
}

export function activeSurfaceOf(
  state: Pick<DesignAreaState, "target" | "queue" | "triage">,
): ActiveSurfaceSnapshot | null {
  if (state.target === null) return null;
  const item = selectActiveTriageItem(state);
  return {
    kind: "design-area",
    cardKey: state.target.key,
    cardTitle: item?.title ?? null,
    ownerTitle: item?.ownerTitle ?? null,
    activeView: state.triage.active ? "guided-triage" : "card",
  };
}

const sameSurface = (a: ActiveSurfaceSnapshot | null, b: ActiveSurfaceSnapshot | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.cardKey === b.cardKey &&
    a.cardTitle === b.cardTitle &&
    a.ownerTitle === b.ownerTitle &&
    a.activeView === b.activeView);

// Tells Screen sight what is open. The setter lands with Lane 3, so it is optional until then.
let lastSurface: ActiveSurfaceSnapshot | null = null;
useDesignAreaStore.subscribe((state) => {
  const next = activeSurfaceOf(state);
  if (sameSurface(lastSurface, next)) return;
  lastSurface = next;
  (
    useScreenThreadStore.getState() as {
      setActiveSurface?: (next: ActiveSurfaceSnapshot | null) => void;
    }
  ).setActiveSurface?.(next);
});

/** The queue item for the open card, for Call Helper's `<board>` and Design Area chrome. */
export function selectActiveTriageItem(state: Pick<DesignAreaState, "target" | "queue">) {
  const key = state.target?.key;
  return key === undefined ? null : (state.queue.find((item) => item.key === key) ?? null);
}

/** "2 of 5" for the open card among the cards triage can open; null when it is not in the queue. */
export function selectTriagePosition(state: Pick<DesignAreaState, "target" | "queue">) {
  const steps = triageSteps(state.queue);
  const at = state.target ? steps.findIndex((item) => item.key === state.target!.key) : -1;
  return at === -1 ? null : { position: at + 1, total: steps.length };
}

/** A plain snapshot of what is open, for Call Helper and other non-React readers. */
export function readActiveCard() {
  const state = useDesignAreaStore.getState();
  const item = selectActiveTriageItem(state);
  if (!item) return null;
  return {
    item,
    triage: state.triage,
    position: selectTriagePosition(state),
  };
}
