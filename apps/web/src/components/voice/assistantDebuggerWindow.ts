// Fork-only: the Assistant debugger in its own window, drawn by this page like a thread pop-out.
import { create } from "zustand";

import {
  createPopoutContainer,
  makeNodesWithThisDocument,
  mirrorDocumentStyles,
  stylesLoaded,
  trackWindowButtons,
} from "../../threadPopoutStore";

export interface AssistantDebuggerWindow {
  readonly name: string;
  readonly window: Window;
  readonly content: HTMLElement;
  readonly popups: HTMLElement;
}

/** Where the debugger shows: in its own window, inside the Voice Card, or neither. */
export const useAssistantDebuggerStore = create<{
  readonly popout: AssistantDebuggerWindow | null;
  readonly inline: boolean;
}>(() => ({ popout: null, inline: false }));

/**
 * Desktop only, like thread pop-outs: a browser freezes a covered page's timers and frames, which
 * would freeze the window it draws.
 */
export function assistantDebuggerPopoutSupported(): boolean {
  return typeof window.desktopBridge?.allowThreadPopout === "function";
}

export function setAssistantDebuggerInline(inline: boolean): void {
  useAssistantDebuggerStore.setState({ inline });
}

// A closing window keeps its name for a moment, so each window gets a fresh one.
let openedWindows = 0;
let opening = false;
// The window from the moment it opens, so a close while its styles load still ends it.
let live: { readonly window: Window; readonly stop: () => void } | null = null;

/** Opens the debugger's window, or raises it if it is open. False when no window could be made. */
export async function openAssistantDebuggerWindow(title: string): Promise<boolean> {
  const open = useAssistantDebuggerStore.getState().popout;
  if (open) {
    void window.desktopBridge?.revealThreadPopout(open.name);
    open.window.focus();
    return true;
  }
  if (opening) return true;
  if (!assistantDebuggerPopoutSupported()) return false;
  opening = true;
  try {
    openedWindows += 1;
    const name = `t3-assistant-debugger:${openedWindows}`;
    await window.desktopBridge?.allowThreadPopout(name);
    const child = window.open("about:blank", name, "popup,width=560,height=720");
    if (child === null) return false;
    let stopStyles: (() => void) | null = null;
    let stopButtons: (() => void) | null = null;
    let cleanedUp = false;
    const closeHere = () => {
      if (live?.window === child) closeAssistantDebuggerWindow();
    };
    const cleanupChild = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      stopStyles?.();
      stopButtons?.();
      child.removeEventListener("pagehide", closeHere);
      window.removeEventListener("pagehide", closeHere);
    };
    try {
      makeNodesWithThisDocument(child.document);
      stopStyles = mirrorDocumentStyles(child.document);
      stopButtons = trackWindowButtons(child.document, name);
      child.document.title = title;
      live = {
        window: child,
        stop: cleanupChild,
      };
      // The user closing the window, or this page going away, ends the pop-out.
      child.addEventListener("pagehide", closeHere);
      window.addEventListener("pagehide", closeHere);
      await stylesLoaded(child.document);
    } catch {
      if (live?.window === child) closeAssistantDebuggerWindow();
      else {
        cleanupChild();
        if (!child.closed) child.close();
      }
      return false;
    }
    if (live?.window !== child) return true;
    if (child.closed) {
      closeAssistantDebuggerWindow();
      return true;
    }
    useAssistantDebuggerStore.setState({
      popout: {
        name,
        window: child,
        content: createPopoutContainer(child.document),
        popups: createPopoutContainer(child.document),
      },
      inline: false,
    });
    return true;
  } finally {
    opening = false;
  }
}

export function closeAssistantDebuggerWindow(): void {
  const closing = live;
  live = null;
  closing?.stop();
  if (useAssistantDebuggerStore.getState().popout) {
    useAssistantDebuggerStore.setState({ popout: null });
  }
  if (closing && !closing.window.closed) closing.window.close();
}
