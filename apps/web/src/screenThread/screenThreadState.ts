// Fork-only: which thread is on the user's screen right now, kept by ScreenThreadReporter.
// Voice Mode adds one line about it to every spoken turn, and the local voice server
// (port 8879) gets the same facts so a call can check where the screen is between turns.
// Only ids, titles and times: never message text.
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { useVoiceModeStore } from "../voice-mode/voiceModeStore";

export type ScreenThreadState =
  | {
      readonly kind: "thread";
      readonly threadRef: ScopedThreadRef;
      readonly title: string;
      /** A helper thread: a subagent or a delegated task. */
      readonly helper: boolean;
      /** When this thread came on screen (epoch ms). */
      readonly since: number;
      /** False while the T3 window is minimised or behind another tab. */
      readonly visible: boolean;
    }
  | {
      /** No thread open: a new-thread draft, or a page with no thread behind it. */
      readonly kind: "none";
      readonly since: number;
      readonly visible: boolean;
    };

/** Active non-thread or overlay UI surface shown in T3 Code (Tasks page or open Design Area card). */
export interface ActiveSurface {
  readonly kind: "tasks" | "design-area";
  readonly cardKey?: string | null | undefined;
  readonly cardTitle?: string | null | undefined;
  readonly ownerTitle?: string | null | undefined;
  readonly activeView?: string | null | undefined;
}

interface ScreenThreadStore {
  readonly current: ScreenThreadState | null;
  readonly setCurrent: (next: ScreenThreadState | null) => void;
  readonly activeSurface: ActiveSurface | null;
  readonly setActiveSurface: (next: ActiveSurface | null) => void;
  readonly clearActiveSurface: (kind?: ActiveSurface["kind"]) => void;
}

export const useScreenThreadStore = create<ScreenThreadStore>((set) => ({
  current: null,
  setCurrent: (current) => set({ current }),
  activeSurface: null,
  setActiveSurface: (activeSurface) => set({ activeSurface }),
  clearActiveSurface: (kind) =>
    set((state) => (!kind || state.activeSurface?.kind === kind ? { activeSurface: null } : state)),
}));

/** Publishes the active Tasks or Design Area surface into `useScreenThreadStore`. */
export function setActiveSurface(next: ActiveSurface | null): void {
  useScreenThreadStore.getState().setActiveSurface(next);
}

/** Clears the active surface (or only clears when its `kind` matches). */
export function clearActiveSurface(kind?: ActiveSurface["kind"]): void {
  useScreenThreadStore.getState().clearActiveSurface(kind);
}

/** True when the router pathname is the `/tasks` page (exact or nested). */
export function isTasksPathname(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === "/tasks" || pathname.startsWith("/tasks/");
}

/** The next state, keeping `since` while the same thread stays on screen. */
export function nextScreenThreadState(
  previous: ScreenThreadState | null,
  shown: {
    readonly threadRef: ScopedThreadRef | null;
    readonly title: string;
    readonly helper: boolean;
    readonly visible: boolean;
  },
  now: number,
): ScreenThreadState {
  if (!shown.threadRef) {
    const since = previous?.kind === "none" ? previous.since : now;
    return { kind: "none", since, visible: shown.visible };
  }
  const same =
    previous?.kind === "thread" &&
    previous.threadRef.environmentId === shown.threadRef.environmentId &&
    previous.threadRef.threadId === shown.threadRef.threadId;
  return {
    kind: "thread",
    threadRef: shown.threadRef,
    title: shown.title,
    helper: shown.helper,
    since: same ? previous.since : now,
    visible: shown.visible,
  };
}

/** What the window posts to the voice server's `POST /api/screen`. */
export interface ScreenThreadReport {
  readonly windowId: string;
  readonly environmentId: string | null;
  readonly threadId: string | null;
  readonly title: string;
  readonly helper: boolean;
  readonly since: string;
  readonly visible: boolean;
  readonly focused: boolean;
}

export function screenThreadReport(
  state: ScreenThreadState,
  windowId: string,
  focused: boolean,
): ScreenThreadReport {
  return {
    windowId,
    environmentId: state.kind === "thread" ? state.threadRef.environmentId : null,
    threadId: state.kind === "thread" ? state.threadRef.threadId : null,
    title: state.kind === "thread" ? cleanTitle(state.title) : "",
    helper: state.kind === "thread" && state.helper,
    since: new Date(state.since).toISOString(),
    visible: state.visible,
    focused,
  };
}

const NOTE_START = "[On screen: ";

/** A title fit to sit inside the note: one line, no brackets or double quotes, not too long. */
function cleanTitle(title: string): string {
  const flat = title
    .replace(/[[\]"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const short = flat.length > 80 ? `${flat.slice(0, 79).trimEnd()}…` : flat;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- note sent to the agent with a spoken turn, never shown in the UI
  return short || "Untitled";
}

function clockTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function cleanField(value: string | null | undefined, max: number): string {
  if (!value) return "";
  const flat = value
    .replace(/[[\]"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Formats an active Tasks or Design Area surface as a plain human label (never raw internal keys). */
export function formatActiveSurface(surface: ActiveSurface | null | undefined): string | null {
  if (!surface) return null;
  const base = surface.kind === "design-area" ? "Design Area" : "Tasks";
  const cardTitle = cleanField(surface.cardTitle, 80);
  const ownerTitle = cleanField(surface.ownerTitle, 60);
  const activeView = cleanField(surface.activeView, 40);
  const details: string[] = [];
  if (ownerTitle) details.push(`from "${ownerTitle}"`);
  if (activeView) details.push(`view: ${activeView}`);
  const head = cardTitle ? `${base}: "${cardTitle}"` : base;
  return details.length ? `${head} (${details.join(", ")})` : head;
}

/**
 * One line telling the thread on a call what is on the user's screen. Null when the window has
 * not reported yet. "This thread" then means the thread on screen, and the call's own thread is
 * named so the agent can send the user back to it.
 */
export function screenThreadNote(
  state: ScreenThreadState | null,
  call: { readonly threadRef: ScopedThreadRef; readonly title: string },
  activeSurface?: ActiveSurface | null,
): string | null {
  if (!state) return null;
  const callTitle = cleanTitle(call.title);
  const callPart = `The call stays on "${callTitle}" (thread_id ${call.threadRef.threadId}).`;
  const surfaceLabel = formatActiveSurface(activeSurface);
  if (state.kind === "none") {
    if (surfaceLabel) {
      if (!state.visible) {
        // oxlint-disable-next-line t3code/no-untranslated-copy -- note sent to the agent with a spoken turn, never shown in the UI
        return `${NOTE_START}T3 Code is not in front. Last shown: ${surfaceLabel}. ${callPart}]`;
      }
      // oxlint-disable-next-line t3code/no-untranslated-copy -- note sent to the agent with a spoken turn, never shown in the UI
      return `${NOTE_START}${surfaceLabel} in T3 Code. ${callPart}]`;
    }
    // oxlint-disable-next-line t3code/no-untranslated-copy -- note sent to the agent with a spoken turn, never shown in the UI
    return `${NOTE_START}no thread is open in T3 Code. ${callPart}]`;
  }
  const title = cleanTitle(state.title);
  const id = state.threadRef.threadId;
  const kind = state.helper ? ", a helper thread" : "";
  const surfacePrefix =
    activeSurface?.kind === "design-area" && surfaceLabel ? `${surfaceLabel} over ` : "";
  if (!state.visible) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- note sent to the agent with a spoken turn, never shown in the UI
    return `${NOTE_START}T3 Code is not in front. Last shown: ${surfacePrefix}"${title}" (thread_id ${id}${kind}) since ${clockTime(state.since)}. ${callPart}]`;
  }
  const onCall =
    state.threadRef.environmentId === call.threadRef.environmentId &&
    state.threadRef.threadId === call.threadRef.threadId;
  if (onCall) {
    return `${NOTE_START}${surfacePrefix}this thread, "${title}" (thread_id ${id}), since ${clockTime(state.since)}.]`;
  }
  return `${NOTE_START}${surfacePrefix}"${title}" (thread_id ${id}${kind}), since ${clockTime(state.since)}. "This thread" and "this one" mean that thread. ${callPart}]`;
}

/** Removes a trailing screen note, so the timeline shows only the words the user said. */
export function stripScreenThreadNote(text: string): {
  readonly stripped: boolean;
  readonly text: string;
} {
  const trimmedEnd = text.trimEnd();
  if (!trimmedEnd.endsWith("]")) return { stripped: false, text };
  const start = trimmedEnd.lastIndexOf(NOTE_START);
  if (start < 0 || trimmedEnd.indexOf("]", start) !== trimmedEnd.length - 1) {
    return { stripped: false, text };
  }
  return { stripped: true, text: trimmedEnd.slice(0, start).trimEnd() };
}

/** Appends the note to a turn's text, on its own paragraph. */
export function withScreenThreadNote(text: string, note: string | null): string {
  if (!note) return text;
  return text ? `${text}\n\n${note}` : note;
}

/** The note for a turn spoken on the call with `callRef`, from what the window last reported. */
export function currentScreenThreadNote(callRef: ScopedThreadRef): string | null {
  const session = useVoiceModeStore.getState().sessions[scopedThreadKey(callRef)];
  const { current, activeSurface } = useScreenThreadStore.getState();
  return screenThreadNote(
    current,
    {
      threadRef: callRef,
      title: session?.title ?? "",
    },
    activeSurface,
  );
}
