import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_VOICE_MODE_SETTINGS,
  SCREEN_SIGHT_CAPTURE_PILL_MS,
  loadStoredVoiceModeSettings,
  useVoiceModeStore,
  voiceDeliveryRef,
} from "./voiceModeStore";

const envId = "env-local" as EnvironmentId;
const refA = scopeThreadRef(envId, "thread-a" as ThreadId);
const refB = scopeThreadRef(envId, "thread-b" as ThreadId);
const refC = scopeThreadRef(envId, "thread-c" as ThreadId);
const refD = scopeThreadRef(envId, "thread-d" as ThreadId);
const keyC = scopedThreadKey(refC);
const keyD = scopedThreadKey(refD);
const STORAGE_KEY = "t3code:voice-mode-settings:v1";

/** Unit tests run without a DOM: a small in-memory localStorage stands in for the browser's. */
const memory = new Map<string, string>();
vi.stubGlobal("window", {
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    removeItem: (key: string) => void memory.delete(key),
  },
});

describe("useVoiceModeStore", () => {
  beforeEach(() => {
    window.localStorage.removeItem(STORAGE_KEY);
    useVoiceModeStore.getState().resetAllForTests();
  });

  it("gives each new call the next look, and a moved call keeps its own", () => {
    const store = () => useVoiceModeStore.getState();
    const keyA = store().joinThread({ threadRef: refA, title: "Garden lamps" });
    const keyB = store().joinThread({ threadRef: refB, title: "Library" });
    expect(store().sessions[keyA]?.look).toEqual({ seq: 0 });
    expect(store().sessions[keyB]?.look).toEqual({ seq: 1 });
    store().patchSession(keyA, { look: { seq: 0, voice: { engine: "kokoro", id: "am_eric" } } });
    // Joining again keeps the call; leaving and opening it again makes a new one.
    store().joinThread({ threadRef: refA, title: "Garden lamps" });
    expect(store().sessions[keyA]?.look?.seq).toBe(0);
    const keyC = scopedThreadKey(refC);
    store().transferCall(keyA, { threadRef: refC, title: "Weather" });
    expect(store().sessions[keyC]?.look).toEqual({
      seq: 0,
      voice: { engine: "kokoro", id: "am_eric" },
    });
    store().leaveThread(keyB);
    store().joinThread({ threadRef: refB, title: "Library" });
    expect(store().sessions[keyB]?.look).toEqual({ seq: 2 });
  });

  it("supports multiple concurrent voice threads and cleanly shifts mic target", () => {
    const store = useVoiceModeStore.getState();
    const keyA = store.joinThread({ threadRef: refA, title: "Everything Hub" });
    expect(useVoiceModeStore.getState().sessionOrder).toEqual([keyA]);
    expect(useVoiceModeStore.getState().micTargetKey).toBe(keyA);
    expect(useVoiceModeStore.getState().sessions[keyA]?.phase).toBe("listening");

    const keyB = useVoiceModeStore.getState().joinThread({ threadRef: refB, title: "Library" });
    expect(useVoiceModeStore.getState().sessionOrder).toEqual([keyA, keyB]);
    expect(useVoiceModeStore.getState().micTargetKey).toBe(keyB);
    expect(useVoiceModeStore.getState().sessions[keyA]?.phase).toBe("watching");
    expect(useVoiceModeStore.getState().sessions[keyB]?.phase).toBe("listening");

    // Switch mic back to A without leaving B.
    useVoiceModeStore.getState().setMicTarget(keyA);
    expect(useVoiceModeStore.getState().micTargetKey).toBe(keyA);
    expect(useVoiceModeStore.getState().sessions[keyA]?.phase).toBe("listening");
    expect(useVoiceModeStore.getState().sessions[keyB]?.phase).toBe("watching");

    // Leave A -> mic falls back cleanly to B.
    useVoiceModeStore.getState().leaveThread(keyA);
    expect(useVoiceModeStore.getState().sessionOrder).toEqual([keyB]);
    expect(useVoiceModeStore.getState().micTargetKey).toBe(keyB);
    expect(useVoiceModeStore.getState().sessions[keyB]?.phase).toBe("listening");
  });

  /** True when the call with this key hears the user. */
  const hears = (key: string) => {
    const state = useVoiceModeStore.getState();
    return state.micTargetKey === key && !state.micMuted;
  };
  const startOrders = [
    { name: "A then B", first: refA, second: refB },
    { name: "B then A", first: refB, second: refA },
  ] as const;

  it.each(startOrders)(
    "a second call takes the mic from the open one, even a muted one ($name)",
    (order) => {
      const first = useVoiceModeStore.getState().joinThread({ threadRef: order.first, title: "1" });
      expect(hears(first)).toBe(true);

      const second = useVoiceModeStore
        .getState()
        .joinThread({ threadRef: order.second, title: "2" });
      expect(hears(second)).toBe(true);
      expect(hears(first)).toBe(false);

      // Muting the second call, leaving it, then starting it again: the new call hears.
      useVoiceModeStore.getState().setMicMuted(true);
      expect(hears(second)).toBe(false);
      useVoiceModeStore.getState().leaveThread(second);
      useVoiceModeStore.getState().joinThread({ threadRef: order.second, title: "2" });
      expect(hears(second)).toBe(true);
      expect(hears(first)).toBe(false);
    },
  );

  it.each(startOrders)(
    "an orb's mic switch changes that call only, whichever call is newest ($name)",
    (order) => {
      const first = useVoiceModeStore.getState().joinThread({ threadRef: order.first, title: "1" });
      const second = useVoiceModeStore
        .getState()
        .joinThread({ threadRef: order.second, title: "2" });

      // The older call: one click gives it the mic, the newest call goes quiet.
      useVoiceModeStore.getState().toggleThreadMic(first);
      expect(hears(first)).toBe(true);
      expect(hears(second)).toBe(false);

      // Again: the older call mutes, the newest call stays muted.
      useVoiceModeStore.getState().toggleThreadMic(first);
      expect(hears(first)).toBe(false);
      expect(hears(second)).toBe(false);

      // The newest call: it alone hears, then it alone mutes.
      useVoiceModeStore.getState().toggleThreadMic(second);
      expect(hears(second)).toBe(true);
      expect(hears(first)).toBe(false);
      useVoiceModeStore.getState().toggleThreadMic(second);
      expect(hears(second)).toBe(false);
      expect(hears(first)).toBe(false);
      expect(useVoiceModeStore.getState().sessionOrder).toEqual([first, second]);
    },
  );

  const hangUpCases = startOrders.flatMap((order) => [
    { ...order, mutedFirst: false, before: "a live" },
    { ...order, mutedFirst: true, before: "a muted" },
  ]);
  it.each(hangUpCases)(
    "hanging up the call that hears you leaves $before open call muted ($name)",
    (order) => {
      const first = useVoiceModeStore.getState().joinThread({ threadRef: order.first, title: "1" });
      if (order.mutedFirst) useVoiceModeStore.getState().toggleThreadMic(first);
      const second = useVoiceModeStore
        .getState()
        .joinThread({ threadRef: order.second, title: "2" });
      expect(hears(second)).toBe(true);

      useVoiceModeStore.getState().leaveThread(second);
      expect(useVoiceModeStore.getState().micTargetKey).toBe(first);
      expect(useVoiceModeStore.getState().micMuted).toBe(true);
      expect(hears(first)).toBe(false);

      // One click on the remaining call and it hears again.
      useVoiceModeStore.getState().toggleThreadMic(first);
      expect(hears(first)).toBe(true);
    },
  );

  it.each(startOrders)(
    "hanging up a call without the mic leaves the call that hears you live ($name)",
    (order) => {
      const first = useVoiceModeStore.getState().joinThread({ threadRef: order.first, title: "1" });
      const second = useVoiceModeStore
        .getState()
        .joinThread({ threadRef: order.second, title: "2" });
      useVoiceModeStore.getState().leaveThread(first);
      expect(hears(second)).toBe(true);
    },
  );

  it("moves one call to another thread: same slot, mute and mic, other calls untouched", () => {
    const store = () => useVoiceModeStore.getState();
    const keyA = store().joinThread({ threadRef: refA, title: "Hub" });
    const keyB = store().joinThread({ threadRef: refB, title: "Game" });
    store().setThreadMuted(keyA, true);
    store().setThreadVoice(keyA, { voiceId: "voice-a" });
    store().toggleSpeakerMuted();
    store().setMicMuted(true);
    store().patchSession(keyA, {
      fastUsage: {
        model: "fast",
        turns: 2,
        coldTurns: 0,
        inputTokens: 10,
        outputTokens: 5,
        costUsd: null,
      },
    });
    const settingsBefore = store().settings;
    const otherCall = store().sessions[keyB];

    // A watches while B holds the mic: the moved call keeps watching and B keeps the mic.
    expect(store().transferCall(keyA, { threadRef: refC, title: "Docs" })).toEqual({
      ok: true,
      threadKey: keyC,
    });
    expect(store().sessionOrder).toEqual([keyC, keyB]);
    expect(store().sessions[keyA]).toBeUndefined();
    expect(store().sessions[keyC]).toMatchObject({ title: "Docs", muted: true, phase: "watching" });
    // The fast conversation's usage belongs to the old thread's call, not the moved one.
    expect(store().sessions[keyC]?.fastUsage).toBeUndefined();
    expect(store().sessions[keyB]).toBe(otherCall);
    expect(store().micTargetKey).toBe(keyB);
    expect(store().settings).toBe(settingsBefore);
    expect(store().speakerMuted).toBe(true);
    expect(store().micMuted).toBe(true);
    expect(store().transferredFrom).toEqual({ [keyA]: { threadRef: refA, toKey: keyC } });
    expect(voiceDeliveryRef(store(), keyA)).toEqual(refA);

    // The mic moves with the call that held it, and a chained move re-points the leftovers.
    store().transferCall(keyB, { threadRef: refD, title: "Notes" });
    expect(store().micTargetKey).toBe(keyD);
    expect(store().micMuted).toBe(true);
    expect(store().sessions[keyD]?.phase).toBe("listening");
    store().transferCall(keyC, { threadRef: refA, title: "Hub" });
    expect(store().sessionOrder).toEqual([keyA, keyD]);
    expect(store().transferredFrom).toEqual({
      [keyB]: { threadRef: refB, toKey: keyD },
      [keyC]: { threadRef: refC, toKey: keyA },
    });

    expect(store().transferCall("missing", { threadRef: refC, title: "Docs" })).toEqual({
      ok: false,
      reason: "no-call",
    });
    expect(store().transferCall(keyA, { threadRef: refA, title: "Hub" })).toEqual({
      ok: false,
      reason: "same-thread",
    });
    expect(store().transferCall(keyA, { threadRef: refD, title: "Notes" })).toEqual({
      ok: false,
      reason: "target-open",
    });
    expect(store().sessionOrder).toEqual([keyA, keyD]);
  });

  it("ends a moved call everywhere on hang up, and forgets its leftovers then or on rejoin", () => {
    const store = () => useVoiceModeStore.getState();
    const keyA = store().joinThread({ threadRef: refA, title: "Hub" });
    const keyB = store().joinThread({ threadRef: refB, title: "Game" });
    store().transferCall(keyA, { threadRef: refC, title: "Docs" });
    store().transferCall(keyB, { threadRef: refD, title: "Notes" });

    store().joinThread({ threadRef: refA, title: "Hub" });
    expect(Object.keys(store().transferredFrom)).toEqual([keyB]);
    store().leaveThread(keyD);
    expect(store().transferredFrom).toEqual({});
    expect(voiceDeliveryRef(store(), keyB)).toBeNull();

    store().transferCall(keyC, { threadRef: refB, title: "Game" });
    expect(Object.keys(store().transferredFrom)).toEqual([keyC]);
    store().leaveThread(keyA);
    store().leaveThread(keyB);
    expect(store().sessionOrder).toEqual([]);
    expect(store().transferredFrom).toEqual({});

    store().joinThread({ threadRef: refA, title: "Hub" });
    store().transferCall(keyA, { threadRef: refB, title: "Game" });
    store().leaveThread(keyB);
    expect(store().sessions).toEqual({});
    expect(store().micTargetKey).toBeNull();
    expect(voiceDeliveryRef(store(), keyA)).toBeNull();

    store().joinThread({ threadRef: refA, title: "Hub" });
    store().transferCall(keyA, { threadRef: refB, title: "Game" });
    store().leaveAll();
    expect(store().transferredFrom).toEqual({});
  });

  it("handles global mic mute, global speaker mute, and per-thread mute independently", () => {
    const keyA = useVoiceModeStore.getState().joinThread({ threadRef: refA, title: "Hub" });
    const keyB = useVoiceModeStore.getState().joinThread({ threadRef: refB, title: "Game" });

    useVoiceModeStore.getState().toggleMicMuted();
    expect(useVoiceModeStore.getState().micMuted).toBe(true);
    expect(useVoiceModeStore.getState().speakerMuted).toBe(false);

    useVoiceModeStore.getState().toggleThreadMuted(keyA);
    expect(useVoiceModeStore.getState().sessions[keyA]?.muted).toBe(true);
    expect(useVoiceModeStore.getState().sessions[keyB]?.muted).toBe(false);

    useVoiceModeStore.getState().toggleSpeakerMuted();
    expect(useVoiceModeStore.getState().speakerMuted).toBe(true);

    useVoiceModeStore
      .getState()
      .setThreadVoice(keyB, { voiceId: "voice-sarah", voiceName: "Sarah" });
    expect(useVoiceModeStore.getState().settings.perThreadVoice[keyB]?.voiceId).toBe("voice-sarah");

    useVoiceModeStore.getState().leaveAll();
    expect(useVoiceModeStore.getState().sessionOrder).toEqual([]);
    expect(useVoiceModeStore.getState().micTargetKey).toBeNull();
  });

  it("clamps speed and silenceMs settings safely", () => {
    useVoiceModeStore.getState().updateSettings({ ttsSpeed: 5, silenceMs: 50 });
    expect(useVoiceModeStore.getState().settings.ttsSpeed).toBe(1.5);
    expect(useVoiceModeStore.getState().settings.silenceMs).toBe(400);
  });

  it("defaults thread orbs to auto, which dresses the first orb in the amber hexagon", () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS.threadOrbPalette).toBe("auto");
    expect(DEFAULT_VOICE_MODE_SETTINGS.threadOrbShape).toBe("auto");
    expect(DEFAULT_VOICE_MODE_SETTINGS.perThreadOrb).toEqual({});
  });

  it("saves orb colour and shape picks and drops invalid ones", () => {
    const store = () => useVoiceModeStore.getState();
    store().updateSettings({
      threadOrbPalette: "violet",
      threadOrbShape: "clover",
    });
    expect(store().settings).toMatchObject({
      threadOrbPalette: "violet",
      threadOrbShape: "clover",
    });
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    expect(saved.threadOrbShape).toBe("clover");
    expect(saved.threadOrbPalette).toBe("violet");

    // Unknown values fall back to the defaults instead of breaking the orbs.
    store().updateSettings({
      threadOrbPalette: "neon" as never,
      threadOrbShape: 7 as never,
      perThreadOrb: {
        good: { palette: "mint" },
        both: { palette: "rose", shape: "triangle" },
        bad: { palette: "plaid", shape: "star" },
        partly: { palette: "plaid", shape: "diamond" },
        junk: "nope",
      } as never,
    });
    expect(store().settings.threadOrbPalette).toBe("auto");
    expect(store().settings.threadOrbShape).toBe("auto");
    expect(store().settings.perThreadOrb).toEqual({
      good: { palette: "mint" },
      both: { palette: "rose", shape: "triangle" },
      partly: { shape: "diamond" },
    });
  });

  it("sets and clears one thread's own orb look", () => {
    const store = () => useVoiceModeStore.getState();
    store().setThreadOrb("thread-x", { shape: "hexagon" });
    store().setThreadOrb("thread-x", { palette: "cyan" });
    expect(store().settings.perThreadOrb["thread-x"]).toEqual({
      shape: "hexagon",
      palette: "cyan",
    });
    store().setThreadOrb("thread-x", { shape: undefined });
    expect(store().settings.perThreadOrb["thread-x"]).toEqual({ palette: "cyan" });
    store().setThreadOrb("thread-x", null);
    expect(store().settings.perThreadOrb["thread-x"]).toBeUndefined();
  });

  it("loads settings saved before orb looks existed", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ttsSpeed: 1.25, perThreadVoice: { k: { voiceId: "v" } } }),
    );
    const settings = loadStoredVoiceModeSettings();
    expect(settings.ttsSpeed).toBe(1.25);
    expect(settings.threadOrbPalette).toBe("auto");
    expect(settings.perThreadOrb).toEqual({});
  });

  it("still loads settings saved with the retired Call Desk orb look, and drops those keys", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ttsSpeed: 1.25,
        callDeskOrbPalette: "rose",
        callDeskOrbShape: "clover",
        threadOrbPalette: "mint",
      }),
    );
    const settings = loadStoredVoiceModeSettings();
    expect(settings.ttsSpeed).toBe(1.25);
    expect(settings.threadOrbPalette).toBe("mint");
    expect(settings).not.toHaveProperty("callDeskOrbPalette");
    expect(settings).not.toHaveProperty("callDeskOrbShape");
  });

  it("has Screen sight on by default, also for saved settings from before it, and off stays off", () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS.screenSight).toBe(true);
    useVoiceModeStore.getState().updateSettings({ screenSight: false });
    expect(useVoiceModeStore.getState().settings.screenSight).toBe(false);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ttsSpeed: 1.1 }));
    expect(loadStoredVoiceModeSettings().screenSight).toBe(true);
  });

  it("has Local voice control on by default, also for older saved settings, and off stays off", () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS.localVoiceControlEnabled).toBe(true);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ttsSpeed: 1.1 }));
    expect(loadStoredVoiceModeSettings().localVoiceControlEnabled).toBe(true);
    useVoiceModeStore.getState().updateSettings({ localVoiceControlEnabled: false });
    expect(loadStoredVoiceModeSettings().localVoiceControlEnabled).toBe(false);
  });

  it("waits 1.5s of silence by default and moves both old defaults up", () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS.silenceMs).toBe(1_500);
    const store = () => useVoiceModeStore.getState();
    store().updateSettings({ silenceMs: 650 });
    expect(store().settings.silenceMs).toBe(1_500);
    store().updateSettings({ silenceMs: 1_150 });
    expect(store().settings.silenceMs).toBe(1_500);
    // Any other choice is the user's own and stays, within 0.4s to 4s.
    store().updateSettings({ silenceMs: 700 });
    expect(store().settings.silenceMs).toBe(700);
    store().updateSettings({ silenceMs: 3_000 });
    expect(store().settings.silenceMs).toBe(3_000);
    store().updateSettings({ silenceMs: 9_000 });
    expect(store().settings.silenceMs).toBe(4_000);
  });

  it("loads a saved active readout check as shadow, which never changes speech", () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ readoutGateMode: "active" }));
    expect(loadStoredVoiceModeSettings().readoutGateMode).toBe("shadow");
  });

  it("moves a saved 1.15s pause up on load and keeps a custom one", () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ silenceMs: 1_150 }));
    expect(loadStoredVoiceModeSettings().silenceMs).toBe(1_500);

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ silenceMs: 2_200 }));
    expect(loadStoredVoiceModeSettings().silenceMs).toBe(2_200);
  });

  it("never records calls on a fresh install and keeps the switch on this device only", () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS.recordCalls).toBe(false);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ recordCalls: "yes" }));
    expect(loadStoredVoiceModeSettings().recordCalls).toBe(false);
    useVoiceModeStore.getState().updateSettings({ recordCalls: true });
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}").recordCalls).toBe(true);
    expect(loadStoredVoiceModeSettings().recordCalls).toBe(true);
  });

  it("stitches pauses by default and remembers turning it off", () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS.stitchPauses).toBe(true);
    useVoiceModeStore.getState().updateSettings({ stitchPauses: false });
    expect(useVoiceModeStore.getState().settings.stitchPauses).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}").stitchPauses).toBe(false);
    expect(loadStoredVoiceModeSettings().stitchPauses).toBe(false);

    // A held clip can be sent now; with nothing held the request does nothing.
    const store = () => useVoiceModeStore.getState();
    store().flushPendingStitch();
    expect(store().stitchFlushRequest).toBe(0);
    store().setStitchPending(true);
    store().flushPendingStitch();
    expect(store().stitchFlushRequest).toBe(1);
  });

  it("defaults spoken reply style to brief, migrates legacy concise off, and persists picks", () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS.replyStyle).toBe("brief");
    const store = () => useVoiceModeStore.getState();
    store().updateSettings({ replyStyle: "normal" });
    expect(store().settings.replyStyle).toBe("normal");
    expect(store().settings.conciseVoiceHint).toBe(true);
    store().updateSettings({ replyStyle: "off" });
    expect(store().settings.replyStyle).toBe("off");
    expect(store().settings.conciseVoiceHint).toBe(false);

    // Legacy saved settings without `replyStyle` honor `conciseVoiceHint: false` -> "off".
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ conciseVoiceHint: false }));
    const offLoaded = loadStoredVoiceModeSettings();
    expect(offLoaded.replyStyle).toBe("off");
    expect(offLoaded.conciseVoiceHint).toBe(false);

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ conciseVoiceHint: true }));
    expect(loadStoredVoiceModeSettings().replyStyle).toBe("brief");
  });

  it("tracks Screen Sight capture pill for 5 s, dedupes by snapshotId, and clears on hangup", () => {
    vi.useFakeTimers();
    try {
      const store = () => useVoiceModeStore.getState();
      const keyA = store().joinThread({ threadRef: refA, title: "Garden Lamps" });
      expect(store().screenSightCapture).toBeNull();

      store().recordScreenSightCapture({ snapshotId: "snap-1", markCount: 1 });
      const first = store().screenSightCapture;
      expect(first).toMatchObject({ snapshotId: "snap-1", markCount: 1 });

      // Duplicate snapshotId is ignored (shown once per picture).
      store().recordScreenSightCapture({ snapshotId: "snap-1", markCount: 1 });
      expect(store().screenSightCapture?.id).toBe(first?.id);

      // A newer picture refreshes the 5 s window.
      vi.advanceTimersByTime(3_000);
      store().recordScreenSightCapture({ snapshotId: "snap-2", markCount: 2 });
      expect(store().screenSightCapture).toMatchObject({ snapshotId: "snap-2", markCount: 2 });
      vi.advanceTimersByTime(3_000);
      expect(store().screenSightCapture?.snapshotId).toBe("snap-2");
      vi.advanceTimersByTime(SCREEN_SIGHT_CAPTURE_PILL_MS - 3_000);
      expect(store().screenSightCapture).toBeNull();

      // Leaving the last active call clears the pill immediately.
      store().recordScreenSightCapture({ snapshotId: "snap-3", markCount: 0 });
      expect(store().screenSightCapture).not.toBeNull();
      store().leaveThread(keyA);
      expect(store().screenSightCapture).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults screenSightAllowLocalGemini on, persists it, and clears screenSightV2 on off or hangup", () => {
    const store = () => useVoiceModeStore.getState();
    expect(store().settings.screenSightCallHelper).toBe(false);
    store().updateSettings({ screenSightCallHelper: true });
    expect(loadStoredVoiceModeSettings().screenSightCallHelper).toBe(true);
    expect(store().settings.screenSightAllowLocalGemini).toBe(true);
    store().updateSettings({ screenSightAllowLocalGemini: false });
    expect(loadStoredVoiceModeSettings().screenSightAllowLocalGemini).toBe(false);

    const keyA = store().joinThread({ threadRef: refA, title: "Garden Lamps" });
    store().setScreenSightV2({ state: "ambient", pausedReason: null, callId: keyA });
    expect(store().screenSightV2?.state).toBe("ambient");

    store().setScreenSightV2({ state: "off", pausedReason: null, callId: null });
    expect(store().screenSightV2).toBeNull();

    store().setScreenSightV2({ state: "burst", pausedReason: null, callId: keyA });
    store().leaveThread(keyA);
    expect(store().screenSightV2).toBeNull();
  });

  it("defaults speed, clarity, Wispr pause, and triage order cleanly and migrates legacy storage", () => {
    expect(DEFAULT_VOICE_MODE_SETTINGS.voiceLoudnessBoost).toBe(true);
    expect(DEFAULT_VOICE_MODE_SETTINGS.adaptiveEndpointing).toBe(true);
    expect(DEFAULT_VOICE_MODE_SETTINGS.autoPauseForTyping).toBe(true);
    expect(DEFAULT_VOICE_MODE_SETTINGS.triageDefaultOrder).toBe("leverage");

    // Legacy saved settings without these keys migrate to safe defaults.
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ttsSpeed: 1.15 }));
    const migrated = loadStoredVoiceModeSettings();
    expect(migrated.voiceLoudnessBoost).toBe(true);
    expect(migrated.adaptiveEndpointing).toBe(true);
    expect(migrated.autoPauseForTyping).toBe(true);
    expect(migrated.triageDefaultOrder).toBe("leverage");

    // Explicit false and valid triage orders persist cleanly.
    const store = () => useVoiceModeStore.getState();
    store().updateSettings({
      voiceLoudnessBoost: false,
      adaptiveEndpointing: false,
      autoPauseForTyping: false,
      triageDefaultOrder: "quick-wins",
    });
    expect(store().settings).toMatchObject({
      voiceLoudnessBoost: false,
      adaptiveEndpointing: false,
      autoPauseForTyping: false,
      triageDefaultOrder: "quick-wins",
    });
    expect(loadStoredVoiceModeSettings()).toMatchObject({
      voiceLoudnessBoost: false,
      adaptiveEndpointing: false,
      autoPauseForTyping: false,
      triageDefaultOrder: "quick-wins",
    });

    store().updateSettings({ triageDefaultOrder: "oldest" });
    expect(loadStoredVoiceModeSettings().triageDefaultOrder).toBe("oldest");

    // Invalid persisted values fall back safely to defaults (negative sanitization cases).
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        voiceLoudnessBoost: "off",
        adaptiveEndpointing: 0,
        autoPauseForTyping: null,
        triageDefaultOrder: "alphabetical",
      }),
    );
    expect(loadStoredVoiceModeSettings()).toMatchObject({
      voiceLoudnessBoost: true,
      adaptiveEndpointing: true,
      autoPauseForTyping: true,
      triageDefaultOrder: "leverage",
    });
  });

  it("tracks micPausedReason for typing/Wispr coexistence and clears on hangup", () => {
    const store = () => useVoiceModeStore.getState();
    const keyA = store().joinThread({ threadRef: refA, title: "Porch Lamp" });
    expect(store().micPausedReason).toBeNull();

    store().setMicPausedReason("typing");
    expect(store().micPausedReason).toBe("typing");

    // Unknown reason normalizes to null instead of storing garbage.
    store().setMicPausedReason("other" as never);
    expect(store().micPausedReason).toBeNull();

    store().setMicPausedReason("typing");
    store().leaveThread(keyA);
    expect(store().micPausedReason).toBeNull();

    store().joinThread({ threadRef: refB, title: "Garden Fence" });
    store().setMicPausedReason("typing");
    store().leaveAll();
    expect(store().micPausedReason).toBeNull();
  });
});
