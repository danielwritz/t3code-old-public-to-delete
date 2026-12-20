import { T } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { InlineButton } from "../ui/button";
import { noteBrief } from "./designEvidence.logic";

/**
 * A dense decision note opens as its first two whole sentences and its warnings, with the full
 * note one click away. Short notes and one-way notes render as written. Only one copy is ever on screen.
 */
export function CardNote({
  body,
  className,
  briefClassName,
  toggleClassName,
  renderFull,
  renderLinks,
  oneWay = false,
  composedBrief,
}: {
  body: string;
  className?: string | undefined;
  briefClassName?: string | undefined;
  toggleClassName?: string | undefined;
  /** `opened` is true when a dense note was opened from its brief. */
  renderFull: (body: string, opened: boolean) => ReactNode;
  /** Renders the note's own links, joined as one markdown line. */
  renderLinks: (markdown: string) => ReactNode;
  /** A one-way card's warnings and drafts take many shapes, so its note is never shortened. */
  oneWay?: boolean | undefined;
  /**
   * A verified two-line brief composed for this exact card revision. It stands in for the lead,
   * keeps the note's own warnings, and always tucks the raw note behind Show full note.
   */
  composedBrief?: ReactNode | undefined;
}) {
  const [expandedBody, setExpandedBody] = useState<string | null>(null);
  const found = oneWay ? null : noteBrief(body);
  const composed = !oneWay && composedBrief !== undefined && composedBrief !== null;
  const brief = found ?? (composed ? { lead: null, warnings: [], links: [] } : null);
  if (brief === null) return <>{renderFull(body, false)}</>;
  const expanded = expandedBody === body;
  return (
    <div data-design-card-note className={cn("flex min-w-0 flex-col gap-1", className)}>
      {expanded ? (
        renderFull(body, true)
      ) : composed ? (
        <div data-design-card-brief className={cn("flex min-w-0 flex-col gap-1", briefClassName)}>
          {composedBrief}
          {brief.warnings.map((warning) => (
            <p
              key={warning}
              className="inline-flex items-start gap-1.5 font-medium text-warning-foreground"
            >
              <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>{warning}</span>
            </p>
          ))}
          {brief.links.length > 0 ? renderLinks(brief.links.join(" · ")) : null}
        </div>
      ) : brief.lead === null && brief.warnings.length === 0 && brief.links.length === 0 ? null : (
        <div data-design-card-brief className={cn("flex min-w-0 flex-col gap-1", briefClassName)}>
          {brief.lead !== null ? <p className="text-foreground/90">{brief.lead}</p> : null}
          {brief.warnings.map((warning) => (
            <p
              key={warning}
              className="inline-flex items-start gap-1.5 font-medium text-warning-foreground"
            >
              <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>{warning}</span>
            </p>
          ))}
          {brief.links.length > 0 ? renderLinks(brief.links.join(" · ")) : null}
        </div>
      )}
      <div className={cn("flex items-center text-xs", toggleClassName)}>
        <InlineButton
          tone="muted"
          aria-expanded={expanded}
          data-design-card-body-toggle=""
          onClick={(event) => {
            event.stopPropagation();
            setExpandedBody(expanded ? null : body);
          }}
        >
          {expanded ? <T>Show less</T> : <T>Show full note</T>}
        </InlineButton>
      </div>
    </div>
  );
}

/**
 * Window event for callers that cannot import this module (Call Helper's `{card-note ...}`):
 * `detail: { cardKey: string | null, text: string }`, where a null key means the open card.
 * Notes only ever fill the Ask back draft; they never answer, arm or confirm a card.
 */
export const CARD_NOTE_EVENT = "t3:design-area-append-card-note";
/** Alias matching the cross-lane voice-note contract name. */
export const CARD_NOTE_APPEND_EVENT = CARD_NOTE_EVENT;
/** Targets whichever card is open in the Design Area right now. */
export const OPEN_CARD_NOTE_KEY = "open";

type CardNoteListener = (text: string) => void;

const cardNoteListeners = new Map<string, Set<CardNoteListener>>();
// Most recently opened last, so closing the top card falls back to the one beneath it.
const openCardKeys: string[] = [];

/** The key of the card open in the Design Area, or null. */
export function openCardNoteKey(): string | null {
  return openCardKeys.at(-1) ?? null;
}

/** Joins a spoken or typed note onto an existing draft with one space, never replacing it. */
export function joinCardNote(draft: string, text: string): string {
  const addition = text.trim();
  if (addition === "") return draft;
  const current = draft.trimEnd();
  return current === "" ? addition : `${current} ${addition}`;
}

/**
 * Appends `text` to the Ask back draft of card `cardKey` (or the open card for `"open"`/null).
 * Returns false when no such card is listening, so the caller can say the note did not land.
 */
export function appendCardNote(cardKey: string | null, text: string): boolean {
  if (text.trim() === "") return false;
  const key = cardKey === null || cardKey === OPEN_CARD_NOTE_KEY ? openCardNoteKey() : cardKey;
  if (key === null) return false;
  const listeners = cardNoteListeners.get(key);
  if (!listeners || listeners.size === 0) return false;
  // One draft per card: the newest listener owns it.
  [...listeners].at(-1)?.(text);
  return true;
}

if (typeof window !== "undefined") {
  const onCardNoteEvent = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (detail === null || typeof detail !== "object") return;
    const { cardKey, text } = detail as { cardKey?: unknown; text?: unknown };
    if (typeof text !== "string") return;
    appendCardNote(typeof cardKey === "string" ? cardKey : null, text);
  };
  // A hot reload loads this module again; keep exactly one window listener.
  const slot = window as unknown as Record<string, unknown>;
  const previous = slot.__t3CardNoteListener;
  if (typeof previous === "function") {
    window.removeEventListener(CARD_NOTE_EVENT, previous as EventListener);
  }
  slot.__t3CardNoteListener = onCardNoteEvent;
  window.addEventListener(CARD_NOTE_EVENT, onCardNoteEvent);
}

/**
 * Receives notes sent to `cardKey` while mounted. `open` marks this card as the one in the Design
 * Area, so `appendCardNote("open", …)` reaches it.
 */
export function useCardNoteInbox(
  cardKey: string,
  onNote: (text: string) => void,
  { open = false }: { open?: boolean } = {},
) {
  const deliver = useEffectEvent(onNote);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the module-level card note bus
  useEffect(() => {
    const listener: CardNoteListener = (text) => deliver(text);
    const set = cardNoteListeners.get(cardKey) ?? new Set<CardNoteListener>();
    set.add(listener);
    cardNoteListeners.set(cardKey, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) cardNoteListeners.delete(cardKey);
    };
  }, [cardKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks which card the Design Area shows
  useEffect(() => {
    if (!open) return;
    openCardKeys.push(cardKey);
    return () => {
      const at = openCardKeys.lastIndexOf(cardKey);
      if (at !== -1) openCardKeys.splice(at, 1);
    };
  }, [cardKey, open]);
}
