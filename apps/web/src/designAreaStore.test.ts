import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  CARD_NOTE_APPEND_EVENT,
  activeSurfaceOf,
  pickNextTarget,
  readActiveCard,
  selectActiveTriageItem,
  selectTriagePosition,
  useDesignAreaStore,
  type CardNoteAppendDetail,
  type DesignAreaTarget,
  type TriageItem,
} from "./designAreaStore";

function makeItem(key: string, title: string, score: number): TriageItem {
  const target: DesignAreaTarget = {
    kind: "workflow",
    environmentId: "env-home",
    runId: `run-${key}`,
    waitName: "decision",
    key,
  };
  return {
    key,
    source: "workflow",
    title,
    name: title,
    ownerTitle: null,
    ownerThread: null,
    thread: null,
    target,
    askedAt: "2026-06-15T10:00:00.000Z",
    clickOnly: false,
    urgent: score >= 60,
    blocks: 0,
    score,
    labels: score >= 60 ? ["Urgent", "Quick pick"] : ["Quick pick"],
  };
}

const ITEMS = [
  makeItem("card-lamp", "Porch Lamp", 70),
  makeItem("card-fence", "Garden Fence", 35),
  makeItem("card-rain", "Rain Chart", 28),
];

afterEach(() => {
  useDesignAreaStore.getState().close();
  useDesignAreaStore.getState().publishQueue([]);
});

describe("useDesignAreaStore", () => {
  it("opens, navigates prev/next, skips to the back, and auto-advances on completion", () => {
    const store = useDesignAreaStore.getState();
    store.publishQueue(ITEMS);

    const first = store.startTriage(ITEMS);
    expect(first?.key).toBe("card-lamp");
    expect(useDesignAreaStore.getState().triage.active).toBe(true);
    expect(selectTriagePosition(useDesignAreaStore.getState())).toEqual({
      position: 1,
      total: 3,
    });

    // Skip Porch Lamp -> moves to Garden Fence and remembers Porch Lamp as skipped
    const afterSkip = useDesignAreaStore.getState().skipCurrent(ITEMS);
    expect(afterSkip?.key).toBe("card-fence");
    expect(useDesignAreaStore.getState().triage.skippedKeys).toEqual(["card-lamp"]);

    // Next -> Rain Chart (unskipped before skipped)
    const next = useDesignAreaStore.getState().nextInTriage(ITEMS);
    expect(next?.key).toBe("card-rain");

    // Prev -> Garden Fence
    const prev = useDesignAreaStore.getState().prevInTriage(ITEMS);
    expect(prev?.key).toBe("card-fence");

    // Complete Garden Fence -> auto-advances to Rain Chart (still unskipped), increments completedCount
    const remainingAfterFence = [ITEMS[0]!, ITEMS[2]!];
    const afterCompleteFence = useDesignAreaStore
      .getState()
      .completeAndAdvance("card-fence", remainingAfterFence);
    expect(afterCompleteFence?.key).toBe("card-rain");
    expect(useDesignAreaStore.getState().triage.completedCount).toBe(1);

    // Complete Rain Chart -> cycles back to skipped Porch Lamp
    const remainingAfterRain = [ITEMS[0]!];
    const afterCompleteRain = useDesignAreaStore
      .getState()
      .completeAndAdvance("card-rain", remainingAfterRain);
    expect(afterCompleteRain?.key).toBe("card-lamp");

    // Complete final card -> cleanly exits Guided Triage
    const afterFinal = useDesignAreaStore.getState().completeAndAdvance("card-lamp", []);
    expect(afterFinal).toBeNull();
    expect(useDesignAreaStore.getState().target).toBeNull();
    expect(useDesignAreaStore.getState().triage.active).toBe(false);
  });

  it("closes cleanly without advancing when a single non-triage card is completed", () => {
    const store = useDesignAreaStore.getState();
    store.publishQueue(ITEMS);
    store.openTarget(ITEMS[1]!.target!, null);
    expect(useDesignAreaStore.getState().triage.active).toBe(false);

    const next = useDesignAreaStore
      .getState()
      .completeAndAdvance("card-fence", [ITEMS[0]!, ITEMS[2]!]);
    expect(next).toBeNull();
    expect(useDesignAreaStore.getState().target).toBeNull();
  });

  it("refuses nextInTriage and skipCurrent when triage is idle and no card is open", () => {
    const store = useDesignAreaStore.getState();
    store.publishQueue(ITEMS);
    expect(store.nextInTriage()).toBeNull();
    expect(store.skipCurrent()).toBeNull();
    expect(useDesignAreaStore.getState().target).toBeNull();
    expect(useDesignAreaStore.getState().triage.active).toBe(false);
  });

  it("exposes active card metadata and ActiveSurfaceSnapshot for Call Helper and Screen sight", () => {
    const store = useDesignAreaStore.getState();
    store.publishQueue(ITEMS);
    expect(readActiveCard()).toBeNull();
    expect(activeSurfaceOf(useDesignAreaStore.getState())).toBeNull();

    store.startTriage(ITEMS);
    const active = readActiveCard();
    expect(active?.item.title).toBe("Porch Lamp");
    expect(active?.position).toEqual({ position: 1, total: 3 });
    expect(selectActiveTriageItem(useDesignAreaStore.getState())?.key).toBe("card-lamp");
    expect(activeSurfaceOf(useDesignAreaStore.getState())).toEqual({
      kind: "design-area",
      cardKey: "card-lamp",
      cardTitle: "Porch Lamp",
      ownerTitle: null,
      activeView: "guided-triage",
    });
  });

  it("dispatches CARD_NOTE_APPEND_EVENT for the open card and refuses empty or closed-card notes", () => {
    const received: CardNoteAppendDetail[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<CardNoteAppendDetail>).detail);
    };
    const fakeWindow = new EventTarget();
    vi.stubGlobal("window", fakeWindow);
    fakeWindow.addEventListener(CARD_NOTE_APPEND_EVENT, listener);

    try {
      const store = useDesignAreaStore.getState();
      // Negative: no card open
      expect(store.appendCardNote(null, "Try warm brass")).toBe(false);
      // Open a card
      store.publishQueue(ITEMS);
      store.openTarget(ITEMS[0]!.target!, null);
      // Negative: blank note
      expect(useDesignAreaStore.getState().appendCardNote(null, "   ")).toBe(false);
      // Positive: dispatches event with open card key
      expect(useDesignAreaStore.getState().appendCardNote(null, "Try warm brass")).toBe(true);
      expect(received).toEqual([{ cardKey: "card-lamp", text: "Try warm brass" }]);
    } finally {
      fakeWindow.removeEventListener(CARD_NOTE_APPEND_EVENT, listener);
      vi.unstubAllGlobals();
    }
  });

  it("pickNextTarget skips notice-only items with null targets", () => {
    const noticeItem: TriageItem = {
      ...ITEMS[0]!,
      key: "notice-patio",
      source: "notice",
      target: null,
    };
    expect(pickNextTarget([noticeItem, ITEMS[1]!], null, [])?.key).toBe("card-fence");
    expect(pickNextTarget([noticeItem], null, [])).toBeNull();
  });
});
