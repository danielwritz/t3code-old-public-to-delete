import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import type { RuntimeRequestId, ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import { ChevronLeftIcon, ImageIcon, MinusIcon, PlusIcon } from "lucide-react";
import {
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { useAssetUrlState } from "~/assets/assetUrls";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import { ZoomableImage, type ZoomableImageHandle } from "../chat/ZoomableImage";
import { resolveProtocolRelativeMediaUrl } from "../media/mediaContent";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { Textarea } from "../ui/textarea";
import { notesAnswer, type Look, type LookNote } from "./pickALook.logic";
import { readLookNotes, updateLookNotes, useLookNotes } from "./pickALookNotes";

interface LookProps {
  readonly looks: ReadonlyArray<Look>;
  readonly question: string;
  /** The thread that asked: its machine serves the pictures. */
  readonly thread: ScopedThreadRef;
  readonly disabled: boolean;
  readonly requestId: RuntimeRequestId;
  readonly questionId: string;
  /** Answers the question with one look. Only the big view's Choose button calls it. */
  readonly onChoose: (value: string) => void;
  /** Answers with typed text that asks for another round; it never carries a look. */
  readonly onSendNotes: (text: string) => void;
}

/**
 * A question whose options are pictures: a small picture each, and a big view to choose in. The
 * next question starts fresh, so a big view still closing never reads the new question's looks.
 */
export function PickALookChoices(props: LookProps) {
  return <Looks key={props.questionId} {...props} />;
}

function Looks(props: LookProps) {
  const gt = useGT();
  const [open, setOpen] = useState<{ index: number; from: HTMLElement } | null>(null);
  const notes = useLookNotes(
    userInputDraftKey(props.thread.environmentId, props.thread.threadId, props.requestId),
    props.questionId,
  );
  return (
    <div className="px-3 pt-1 pb-3" data-pick-a-look>
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <ImageIcon aria-hidden className="size-3.5" />
        <T>Pick a look</T>
      </p>
      <p className="mt-1 mb-2 text-sm font-medium text-foreground">{props.question}</p>
      <ul className="grid grid-cols-3 gap-2">
        {props.looks.map((look, index) => (
          <li key={look.value} className="min-w-0">
            <button
              type="button"
              aria-label={gt`See ${{ name: look.name }} big`}
              className="relative block w-full cursor-zoom-in overflow-hidden rounded-md border border-border bg-muted/40 outline-none hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onClick={(event) => setOpen({ index, from: event.currentTarget })}
            >
              <LookPicture look={look} thread={props.thread} className="aspect-video" />
              <NoteCount look={look} notes={notes} />
            </button>
            <LookName look={look} />
          </li>
        ))}
      </ul>
      {open ? (
        <LookBigView
          key={open.index}
          {...props}
          start={open.index}
          from={open.from}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </div>
  );
}

const pinClass =
  "flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground tabular-nums";

const written = (notes: ReadonlyArray<LookNote>) => notes.filter((note) => note.text.trim());

/** How many notes wait on one look, shown on its picture. */
function NoteCount({ look, notes }: { look: Look; notes: ReadonlyArray<LookNote> }) {
  const gt = useGT();
  const count = written(notes).filter((note) => note.look === look.value).length;
  if (count === 0) return null;
  return (
    <span
      role="img"
      className={cn(pinClass, "absolute top-1 right-1")}
      aria-label={gt`${plural(
        { count },
        {
          one: part`${{ count }} note`,
          other: part`${{ count }} notes`,
        },
      )}`}
    >
      {count}
    </span>
  );
}

function LookName({ look }: { look: Look }) {
  return (
    <>
      <p className="mt-1 truncate text-xs font-medium text-foreground">{look.name}</p>
      {look.suggested ? (
        <p className="text-2xs text-muted-foreground">
          <T>Suggested</T>
        </p>
      ) : null}
    </>
  );
}

type Picture = Pick<Look, "alt" | "source">;

/** A local picture loads through the asking thread's machine, as chat pictures do. */
function LookSrc({
  look,
  thread,
  children,
}: {
  look: Picture;
  thread: ScopedThreadRef;
  children: (src: string | null) => ReactNode;
}) {
  return look.source._tag === "Direct" ? (
    children(resolveProtocolRelativeMediaUrl(look.source.uri))
  ) : (
    <HostLookSrc path={look.source.path} thread={thread}>
      {children}
    </HostLookSrc>
  );
}

function HostLookSrc({
  path,
  thread,
  children,
}: {
  path: string;
  thread: ScopedThreadRef;
  children: (src: string | null) => ReactNode;
}) {
  const state = useAssetUrlState(thread.environmentId, {
    _tag: "media-file",
    threadId: thread.threadId,
    path,
  });
  return children(state._tag === "Success" ? state.url : null);
}

export function LookPicture({
  look,
  thread,
  className,
}: {
  look: Picture;
  thread: ScopedThreadRef;
  className: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <LookSrc look={look} thread={thread}>
      {(src) =>
        src !== null && failed !== src ? (
          <img
            src={src}
            alt={look.alt}
            draggable={false}
            className={cn("block w-full object-contain", className)}
            onError={() => setFailed(src)}
          />
        ) : (
          <span
            role="img"
            aria-label={look.alt}
            className={cn("flex w-full items-center justify-center", className)}
          >
            <ImageIcon aria-hidden className="size-5 text-muted-foreground/60" />
          </span>
        )
      }
    </LookSrc>
  );
}

const PANEL = "[data-right-panel-surface-content]";

/**
 * The Tasks panel a Design Area sits beside. Without an opener (a voice or link open) it is the
 * panel on screen, if any; with neither, the area fills the main view.
 */
function panelFor(from: HTMLElement | null | undefined): Element | null {
  const own = from?.closest(PANEL) ?? null;
  if (own || typeof document === "undefined") return own;
  return (from?.ownerDocument ?? document).querySelector(PANEL);
}

/** The chat space beside the Tasks panel as `top,right`; zeros fill the window, as on a phone. */
function chatSpace(from: HTMLElement | null | undefined) {
  const view = from?.ownerDocument.defaultView ?? (typeof window === "undefined" ? null : window);
  const panel = panelFor(from)?.getBoundingClientRect();
  if (!view || !panel || view.innerWidth < 640 || panel.left < 320) return "0,0";
  return `${Math.round(panel.top)},${Math.round(view.innerWidth - panel.left)}`;
}

export function useChatSpace(from?: HTMLElement | null) {
  const space = useSyncExternalStore(
    (onChange) => {
      const view =
        from?.ownerDocument.defaultView ?? (typeof window === "undefined" ? null : window);
      const panel = panelFor(from);
      view?.addEventListener("resize", onChange);
      const stop = panel ? observeResize(panel, onChange) : undefined;
      return () => {
        view?.removeEventListener("resize", onChange);
        stop?.();
      };
    },
    () => chatSpace(from),
  );
  const [top, end] = space.split(",").map(Number);
  return { top: top ?? 0, end: end ?? 0 };
}

type Box = { readonly width: number; readonly height: number };

const ARROWS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

const clamp = (value: number) => Math.min(100, Math.max(0, value));

export function LookBigView({
  looks,
  question,
  thread,
  requestId,
  questionId,
  disabled,
  onChoose,
  onSendNotes,
  start,
  from,
  anchor = from,
  onClose,
}: LookProps & {
  start: number;
  /** Gets focus back when the view closes. */
  from: HTMLElement;
  /** Inside the Tasks panel, so the view fills the chat space beside it. */
  anchor?: HTMLElement;
  onClose: () => void;
}) {
  const gt = useGT();
  const container = usePortalContainer();
  const space = useChatSpace(anchor);
  const noteFieldId = useId();
  const draftKey = userInputDraftKey(thread.environmentId, thread.threadId, requestId);
  const notes = useLookNotes(draftKey, questionId);
  const [index, setIndex] = useState(start);
  const [side, setSide] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [box, setBox] = useState<Box | null>(null);
  const [open, setOpen] = useState(true);
  const [done, setDone] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const image = useRef<ZoomableImageHandle>(null);
  const popup = useRef<HTMLDivElement>(null);
  const look = looks[index]!;
  const editNote = editing === null ? undefined : notes[editing];
  const count = written(notes).length;
  const update = (change: (notes: ReadonlyArray<LookNote>) => ReadonlyArray<LookNote>) =>
    updateLookNotes(draftKey, questionId, change);

  const show = (next: number) => {
    setIndex((next + looks.length) % looks.length);
    setSide(false);
    setZoom(1);
  };
  const choose = () => {
    if (done || disabled || look.loose) return;
    setDone(true);
    onChoose(look.value);
    setOpen(false);
  };
  const sendNotes = () => {
    const text = notesAnswer(looks, notes);
    if (done || disabled || text === null) return;
    setDone(true);
    onSendNotes(text);
    setOpen(false);
  };
  // A note left without words is dropped; a kept one gets focus back on its pin.
  const closeNote = (focus: boolean) => {
    if (editing === null) return;
    const at = editing;
    const empty = !notes[at]?.text.trim();
    flushSync(() => {
      if (empty) update((current) => current.filter((_, other) => other !== at));
      setEditing(null);
    });
    if (focus && !empty) popup.current?.querySelector<HTMLElement>(`[data-pin="${at}"]`)?.focus();
  };
  const addNote = (x: number, y: number) => {
    closeNote(false);
    const next = readLookNotes(draftKey, questionId).length;
    update((current) => [
      ...current,
      { id: randomUUID(), look: look.value, x: clamp(x), y: clamp(y), text: "" },
    ]);
    setSide(false);
    setEditing(next);
  };
  const openNote = (at: number) => {
    const note = notes[at];
    if (!note || at === editing) return;
    // Dropping an empty note moves the ones after it.
    closeNote(false);
    if (note.look !== look.value || side) show(looks.findIndex((each) => each.value === note.look));
    setEditing(readLookNotes(draftKey, questionId).indexOf(note));
  };
  const measure = (node: HTMLDivElement | null) => {
    if (!node) return;
    return observeResize(node, ([entry]) => {
      if (!entry) return;
      const width = Math.floor(entry.contentRect.width);
      const height = Math.floor(entry.contentRect.height);
      if (box?.width === width && box.height === height) return;
      setBox({ width, height });
      setZoom(1);
    });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea")) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      if (!image.current?.pan(event.key)) show(index + (event.key === "ArrowLeft" ? -1 : 1));
    } else if (!side && (event.key === "+" || event.key === "=" || event.key === "-")) {
      event.preventDefault();
      image.current?.zoom(event.key === "-" ? "out" : "in");
    } else if ((event.key === "n" || event.key === "N") && !disabled && !done) {
      event.preventDefault();
      addNote(50, 50);
    }
  };

  const pins = notes.map((note, at) =>
    note.look === look.value ? (
      <button
        key={note.id}
        type="button"
        data-pin={at}
        aria-label={
          note.text.trim()
            ? gt`Note ${{ number: at + 1 }}: ${{ text: note.text.trim() }}. Arrow keys move it.`
            : gt`Note ${{ number: at + 1 }}. Arrow keys move it.`
        }
        className={cn(
          pinClass,
          "pointer-events-auto absolute size-6 -translate-x-1/2 -translate-y-1/2 cursor-pointer text-xs shadow-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          editing === at && "ring-2 ring-ring ring-inset",
        )}
        style={{ left: `${note.x}%`, top: `${note.y}%` }}
        // The picture under the pin would start a drag or pin a second note.
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          openNote(at);
        }}
        onKeyDown={(event) => {
          const arrow = ARROWS[event.key];
          if (arrow) {
            event.preventDefault();
            event.stopPropagation();
            update((current) =>
              current.map((each, other) =>
                other === at
                  ? { ...each, x: clamp(each.x + arrow[0]), y: clamp(each.y + arrow[1]) }
                  : each,
              ),
            );
          } else if (event.key === "Enter" || event.key === " ") {
            // The picture's own Enter would zoom instead of opening the note.
            event.stopPropagation();
          }
        }}
      >
        {at + 1}
      </button>
    ) : null,
  );

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next, details) => {
        // Esc closes the open note first, and the view only on the next press.
        if (!next && details.reason === "escape-key" && editing !== null) {
          details.cancel();
          closeNote(true);
          return;
        }
        if (!next) closeNote(false);
        setOpen(next);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPrimitive.Portal container={container}>
        <DialogPrimitive.Popup
          ref={popup}
          finalFocus={() => from}
          onKeyDown={onKeyDown}
          data-pick-a-look-view
          className={cn(
            "fixed bottom-0 left-0 z-50 flex flex-col bg-background pb-safe text-foreground outline-none",
            space.top === 0 && "pt-safe",
          )}
          style={{ top: space.top, right: space.end }}
        >
          <div className="flex h-10 shrink-0 items-center justify-between px-4">
            <DialogPrimitive.Close render={<Button variant="ghost-muted" size="sm" />}>
              <ChevronLeftIcon aria-hidden />
              {space.end === 0 ? <T>Tasks</T> : <T>Back to chat</T>}
            </DialogPrimitive.Close>
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <ImageIcon aria-hidden className="size-3.5" />
              <T>Pick a look</T>
            </span>
          </div>
          <DialogPrimitive.Title className="shrink-0 px-4 pb-3 text-base font-semibold">
            {question}
          </DialogPrimitive.Title>
          <div className="mx-4 flex min-h-0 flex-1 flex-col rounded-lg border border-border bg-muted/30 p-2">
            {side ? (
              <ul className="grid min-h-0 flex-1 auto-rows-min grid-cols-2 gap-3 overflow-auto sm:grid-cols-3">
                {looks.map((each, at) => (
                  <li key={each.value} className="min-w-0">
                    <button
                      type="button"
                      aria-label={gt`See ${{ name: each.name }} alone`}
                      className="relative block w-full cursor-zoom-in overflow-hidden rounded-md border border-border bg-background outline-none hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      onClick={() => show(at)}
                    >
                      <LookPicture look={each} thread={thread} className="aspect-video" />
                      <NoteCount look={each} notes={notes} />
                    </button>
                    <LookName look={each} />
                  </li>
                ))}
              </ul>
            ) : (
              <div
                ref={measure}
                className="flex min-h-0 flex-1 items-center justify-center overflow-hidden"
              >
                {box ? (
                  <LookSrc key={look.value} look={look} thread={thread}>
                    {(src) =>
                      src === null || broken === src ? (
                        <span role="img" aria-label={look.alt}>
                          <ImageIcon aria-hidden className="size-8 text-muted-foreground/60" />
                        </span>
                      ) : (
                        <div
                          className="contents"
                          style={{ "--media-width": `${box.width}px` } as CSSProperties}
                        >
                          <ZoomableImage
                            ref={image}
                            src={src}
                            name={look.alt}
                            box={box}
                            onZoomChange={setZoom}
                            onError={() => setBroken(src)}
                            layer={pins}
                            onPick={
                              disabled || done ? undefined : (x, y) => addNote(x * 100, y * 100)
                            }
                          />
                        </div>
                      )
                    }
                  </LookSrc>
                ) : null}
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-end gap-2 px-4 pt-3">
            <div
              role="group"
              aria-label={gt`Looks`}
              className="flex min-w-0 max-w-full gap-2 overflow-x-auto"
            >
              {looks.map((each, at) => (
                <button
                  key={each.value}
                  type="button"
                  aria-pressed={!side && at === index}
                  aria-label={each.name}
                  className={cn(
                    "relative w-20 shrink-0 rounded-md border p-0.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    !side && at === index
                      ? "border-primary"
                      : "border-border hover:border-foreground/30",
                  )}
                  onClick={() => show(at)}
                >
                  <LookPicture look={each} thread={thread} className="aspect-video rounded-sm" />
                  <NoteCount look={each} notes={notes} />
                  <span className="mt-0.5 block truncate px-0.5 text-center text-2xs font-medium">
                    {each.name}
                  </span>
                </button>
              ))}
            </div>
            <span className="hidden flex-1 sm:block" />
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                aria-pressed={side}
                onClick={() => {
                  setSide(!side);
                  setZoom(1);
                }}
              >
                {side ? <T>One at a time</T> : <T>Side by side</T>}
              </Button>
              {side ? null : (
                <>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label={gt`Zoom out`}
                    disabled={zoom <= 1}
                    onClick={() => image.current?.zoom("out")}
                  >
                    <MinusIcon aria-hidden />
                  </Button>
                  <span className="w-10 text-center text-xs text-muted-foreground tabular-nums">
                    <T>
                      <Var>{Math.round(zoom * 100)}</Var>%
                    </T>
                  </span>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label={gt`Zoom in`}
                    onClick={() => image.current?.zoom("in")}
                  >
                    <PlusIcon aria-hidden />
                  </Button>
                </>
              )}
            </div>
          </div>
          <div className="max-h-40 shrink-0 overflow-y-auto px-4 pt-3 text-sm">
            {editNote && editing !== null ? (
              <div>
                <label htmlFor={noteFieldId} className="text-xs font-medium">
                  {gt`Note ${{ number: editing + 1 }} on ${{
                    name: looks.find((each) => each.value === editNote.look)?.name ?? editNote.look,
                  }}`}
                </label>
                <Textarea
                  id={noteFieldId}
                  size="sm"
                  rows={2}
                  autoFocus
                  className="mt-1"
                  value={editNote.text}
                  placeholder={gt`What should change here?`}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    update((current) =>
                      current.map((each, other) => (other === editing ? { ...each, text } : each)),
                    );
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing)
                      return;
                    event.preventDefault();
                    closeNote(true);
                  }}
                />
                <div className="mt-2 flex gap-2">
                  <Button size="sm" onClick={() => closeNote(true)}>
                    <T>Save note</T>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const at = editing;
                      setEditing(null);
                      update((current) => current.filter((_, other) => other !== at));
                    }}
                  >
                    <T>Remove</T>
                  </Button>
                </div>
              </div>
            ) : notes.length > 0 ? (
              <ul className="flex flex-col gap-1">
                {notes.map((note, at) => (
                  <li key={note.id}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2.5 rounded-md bg-muted/40 px-2 py-1.5 text-start outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      onClick={() => openNote(at)}
                    >
                      <span className={pinClass}>{at + 1}</span>
                      <span className="min-w-0 flex-1 truncate font-medium">{note.text}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {looks.find((each) => each.value === note.look)?.name ?? note.look}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>
                  Click or tap a spot on the picture to pin a note. Keys: N adds a note, left and
                  right switch looks, + and - zoom.
                </T>
              </p>
            )}
          </div>
          <div className="mt-3 flex shrink-0 flex-col gap-2 border-t border-border px-4 py-3 sm:flex-row sm:items-center">
            {look.loose ? null : (
              <Button disabled={disabled || done} onClick={choose}>
                <T>
                  Choose <Var>{look.name}</Var>
                </T>
              </Button>
            )}
            <Button
              variant="outline"
              disabled={disabled || done || count === 0}
              onClick={sendNotes}
            >
              {count === 0
                ? gt`Send notes for another round`
                : gt`${plural(
                    { count },
                    {
                      one: part`Send ${{ count }} note for another round`,
                      other: part`Send ${{ count }} notes for another round`,
                    },
                  )}`}
            </Button>
            {count > 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>Sending notes does not choose a look.</T>
              </p>
            ) : null}
          </div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
