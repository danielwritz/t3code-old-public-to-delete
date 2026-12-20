// Fork-only: keeps useScreenThreadStore on the thread the user is looking at, and tells the
// local voice server (port 8879) each time it changes, so a call always knows the screen.
import { useLocation } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { randomUUID } from "../lib/utils";
import { useQuietThreadShell } from "../state/entities";
import { LOCAL_KOKORO_BASE_URL } from "../voice-mode/localKokoroTts";
import {
  isTasksPathname,
  nextScreenThreadState,
  screenThreadReport,
  type ScreenThreadState,
  useScreenThreadStore,
} from "./screenThreadState";

/** While visible, a beat this often keeps the voice server's copy from going stale. */
const HEARTBEAT_MS = 20_000;
/** After the server fails to answer, wait this long before the next unprompted try. */
const OFFLINE_RETRY_MS = 60_000;
const POST_TIMEOUT_MS = 2_500;
const WINDOW_ID_KEY = "t3mods.screenThread.windowId";

let offlineUntil = 0;
let queue: Promise<void> = Promise.resolve();

async function sendScreenReport(state: ScreenThreadState, windowId: string, keepalive: boolean) {
  try {
    const res = await fetch(`${LOCAL_KOKORO_BASE_URL}/api/screen`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-call-desk": "1" },
      body: JSON.stringify(screenThreadReport(state, windowId, document.hasFocus())),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      keepalive,
    });
    offlineUntil = res.ok ? 0 : Date.now() + OFFLINE_RETRY_MS;
  } catch {
    offlineUntil = Date.now() + OFFLINE_RETRY_MS;
  }
}

/** One report at a time, so a quick A → B → C move can never land as B last. */
function postScreenReport(state: ScreenThreadState, windowId: string, force: boolean) {
  if (!force && Date.now() < offlineUntil) return;
  queue = queue.then(() => sendScreenReport(state, windowId, false));
}

/** Kept per window across reloads, so a reload replaces its old report instead of adding one. */
function readWindowId(): string {
  try {
    const saved = sessionStorage.getItem(WINDOW_ID_KEY);
    if (saved) return saved;
    const fresh = randomUUID();
    sessionStorage.setItem(WINDOW_ID_KEY, fresh);
    return fresh;
  } catch {
    return randomUUID();
  }
}

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the browser's page visibility
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

export function ScreenThreadReporter() {
  const { shownTarget } = useShownThreadRouteTarget();
  const onTasksPage = useLocation({ select: (location) => isTasksPathname(location.pathname) });
  const activeSurfaceKind = useScreenThreadStore((state) => state.activeSurface?.kind ?? null);
  const threadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const shell = useQuietThreadShell(threadRef);
  const visible = usePageVisible();
  const [windowId] = useState(readWindowId);

  const title = shell?.title ?? "";
  const helper = !!shell && (shell.lineage.parentThreadId != null || shell.delegatedFrom != null);
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps /tasks on activeSurface without clobbering an open Design Area card
  useEffect(() => {
    const store = useScreenThreadStore.getState();
    if (onTasksPage) {
      if (activeSurfaceKind === null) {
        store.setActiveSurface({ kind: "tasks" });
      }
      return;
    }
    if (activeSurfaceKind === "tasks") {
      store.clearActiveSurface("tasks");
    }
  }, [onTasksPage, activeSurfaceKind]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the /tasks surface if the reporter unmounts
  useEffect(() => {
    return () => {
      useScreenThreadStore.getState().clearActiveSurface("tasks");
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the shown thread into the store Voice Mode reads and to the local voice server
  useEffect(() => {
    const store = useScreenThreadStore.getState();
    const ref = environmentId && threadId ? { environmentId, threadId } : null;
    const next = nextScreenThreadState(
      store.current,
      { threadRef: ref, title, helper, visible },
      Date.now(),
    );
    store.setCurrent(next);
    void postScreenReport(next, windowId, true);
  }, [environmentId, threadId, title, helper, visible, windowId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- heartbeat to the local voice server while the window is on screen
  useEffect(() => {
    if (!visible) return;
    const beat = () => {
      const current = useScreenThreadStore.getState().current;
      if (current) void postScreenReport(current, windowId, false);
    };
    const timer = window.setInterval(beat, HEARTBEAT_MS);
    window.addEventListener("focus", beat);
    window.addEventListener("blur", beat);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", beat);
      window.removeEventListener("blur", beat);
    };
  }, [visible, windowId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a closing or reloading window says it is gone, so its last report cannot outrank a live window
  useEffect(() => {
    const leave = () => {
      const current = useScreenThreadStore.getState().current;
      if (current) void sendScreenReport({ ...current, visible: false }, windowId, true);
    };
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, [windowId]);

  return null;
}
