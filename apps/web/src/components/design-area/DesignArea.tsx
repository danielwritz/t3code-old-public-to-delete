import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { DecisionBriefV1, RuntimeRequestId, ScopedThreadRef } from "@t3tools/contracts";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import {
  ChevronLeftIcon,
  CircleHelpIcon,
  ImageIcon,
  MailIcon,
  Maximize2Icon,
  MicIcon,
  Minimize2Icon,
  MinusIcon,
  PlusIcon,
  ScanEyeIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { isEditableFocused } from "~/lib/editableFocus";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useThreadStatus } from "~/state/entities";
import { environmentThreadDetails } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { CardLinks } from "./CardLinks";
import {
  appendCardNote,
  CARD_NOTE_APPEND_EVENT,
  CardNote,
  joinCardNote,
  useCardNoteInbox,
} from "./CardNote";
import { DesignEvidenceBlock } from "./DesignMedia";
import { useDecisionBrief } from "./useDecisionBrief";
import { LiveBrowserTab } from "./DesignAreaBrowser";
import { HtmlRenderFrame } from "../chat/HtmlRenderFrame";
import { ScreenSightRefPreviewPanel } from "../chat/ScreenSightRefChip";
import type { ScreenSightRefReader } from "../../voice-mode/screenSight/screenSightBridge";
import { LookBigView, LookPicture, useChatSpace } from "../pick-a-look/PickALook";
import type { Look } from "../pick-a-look/pickALook.logic";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { usePortalContainer } from "../ui/portal-container";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  arrowStep,
  designModel,
  designScreenSightOrigin,
  designViews,
  sameTurnEntries,
  turnBefore,
  type DesignCardLink,
  type DesignModel,
  type DesignOption,
  type DesignView,
  type TurnEntry,
} from "./designArea.logic";
import {
  cardThreadLinks,
  designEvidence,
  evidenceKind,
  type DesignEvidence,
} from "./designEvidence.logic";

export { appendCardNote, CARD_NOTE_APPEND_EVENT };

const LAYOUTS = ["side", "big", "board"] as const;
type Layout = (typeof LAYOUTS)[number];
const LayoutSchema = Schema.Literals(LAYOUTS);
const LAYOUT_KEY = "t3code:design-area-layout:v1";

const NO_ENTRIES: ReadonlyArray<TurnEntry> = [];

// Read only while the area is open: it subscribes to the asking thread without visiting it.
const turnAtom = Atom.family((key: string) => {
  const split = key.lastIndexOf("\u0000");
  const ref = parseScopedThreadKey(key.slice(0, split));
  const requestId = key.slice(split + 1);
  return Atom.make((get): ReadonlyArray<TurnEntry> =>
    ref === null
      ? NO_ENTRIES
      : turnBefore(get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref)), requestId, (id) =>
          get(environmentThreadDetails.assistantMessageTextAtom(ref, id)),
        ),
  ).pipe(
    Atom.withEquality(sameTurnEntries),
    Atom.setIdleTTL(0),
    Atom.withLabel(`design-area-turn:${key}`),
  );
});

interface AreaProps {
  readonly thread: ScopedThreadRef;
  /** The card's title in the Tasks panel: the area fills the chat space beside it. */
  readonly from?: HTMLElement | undefined;
  /** Renders directly inside its parent pane (as on `/tasks`) instead of portaling over chat. */
  readonly inline?: boolean | undefined;
  readonly onClose: () => void;
}

type Kind = "question" | "look" | "message" | "approval";

function KindLabel({ kind }: { kind: Kind }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      {kind === "look" ? (
        <>
          <ImageIcon aria-hidden className="size-3.5" />
          <T>Pick a look</T>
        </>
      ) : kind === "message" ? (
        <>
          <MailIcon aria-hidden className="size-3.5" />
          <T>Message</T>
        </>
      ) : kind === "approval" ? (
        <>
          <ShieldCheckIcon aria-hidden className="size-3.5" />
          <T>Approval</T>
        </>
      ) : (
        <>
          <CircleHelpIcon aria-hidden className="size-3.5" />
          <T>Question</T>
        </>
      )}
    </span>
  );
}

type AreaFrameProps = AreaProps & {
  kind: Kind;
  title: string;
  header?: ReactNode;
  subheader?: ReactNode;
  tools?: ReactNode;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
};

/** The chat space beside Tasks, holding one waiting task. It never answers by opening. */
function AreaFrame(props: AreaFrameProps) {
  if (props.inline || !props.from) {
    return <AreaFrameSection {...props} inline />;
  }
  return <PortalAreaFrame {...props} from={props.from} />;
}

function PortalAreaFrame(props: AreaFrameProps & { from: HTMLElement }) {
  const container = usePortalContainer();
  const space = useChatSpace(props.from);
  return createPortal(
    <AreaFrameSection {...props} inline={false} space={space} />,
    container ?? props.from.ownerDocument.body,
  );
}

function AreaFrameSection({
  thread,
  from,
  inline,
  space,
  onClose,
  kind,
  title,
  header,
  subheader,
  tools,
  onKeyDown,
  children,
}: AreaFrameProps & {
  inline: boolean;
  space?: { readonly top: number; readonly end: number };
}) {
  const navigate = useNavigate();
  const titleId = useId();
  const area = useRef<HTMLElement>(null);
  const [fullWidth, setFullWidth] = useState(false);
  const canExpandWidth = !inline && space !== undefined && space.end > 0;
  const isFullWidth = canExpandWidth && fullWidth;
  const close = () => {
    onClose();
    if (from?.isConnected) from.focus();
  };
  return (
    <section
      ref={area}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      data-design-area
      data-design-full-width={isFullWidth ? "true" : "false"}
      // A click on plain text or a drag on the board keeps the focus here, so its keys stay here.
      tabIndex={-1}
      className={cn(
        inline
          ? "flex min-h-0 flex-1 flex-col bg-background text-foreground outline-none"
          : "fixed bottom-0 left-0 z-50 flex flex-col bg-background pb-safe text-foreground outline-none",
        !inline && space?.top === 0 && "pt-safe",
      )}
      style={!inline && space ? { top: space.top, right: isFullWidth ? 0 : space.end } : undefined}
      onKeyDown={(event) => {
        // The full-size view is a child in React but lives outside this element.
        if (event.defaultPrevented || !area.current?.contains(event.target as Node)) return;
        // Keys typed in the live browser belong to the website.
        if ((event.target as Element).closest?.("[data-live-browser]")) return;
        if (event.key === "Escape") {
          event.preventDefault();
          close();
          return;
        }
        onKeyDown?.(event);
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 pt-2">
        {!inline ? (
          <Button variant="ghost-muted" size="sm-touch" autoFocus onClick={close}>
            <ChevronLeftIcon aria-hidden />
            {space?.end === 0 ? <T>Tasks</T> : <T>Back to chat</T>}
          </Button>
        ) : null}
        <span className="flex-1" />
        {tools}
        {canExpandWidth ? (
          <Button
            variant="outline"
            size="sm-touch"
            aria-pressed={isFullWidth}
            data-design-full-width-toggle=""
            onClick={() => setFullWidth((current) => !current)}
          >
            {isFullWidth ? (
              <>
                <Minimize2Icon aria-hidden className="size-3.5" />
                <T>Split</T>
              </>
            ) : (
              <>
                <Maximize2Icon aria-hidden className="size-3.5" />
                <T>Full width</T>
              </>
            )}
          </Button>
        ) : null}
        {!inline ? (
          <Button
            variant="outline"
            size="sm-touch"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(thread),
              })
            }
          >
            <T>Open thread</T>
          </Button>
        ) : null}
        <KindLabel kind={kind} />
      </div>
      <div className="shrink-0 px-4 pt-3 pb-3">
        {header}
        <h2 id={titleId} className="text-base font-semibold">
          {title}
        </h2>
        {subheader}
      </div>
      {children}
    </section>
  );
}

export function ApprovalDesignArea({
  title,
  children,
  ...props
}: AreaProps & { title: string; children: ReactNode }) {
  return (
    <AreaFrame {...props} kind="approval" title={title}>
      <div className="min-h-0 flex-1 overflow-auto px-4 pb-4 text-sm">{children}</div>
    </AreaFrame>
  );
}

interface DesignAreaQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly multiSelect: boolean;
  readonly allowCustomAnswer?: boolean | undefined;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description: string;
    readonly value?: string | undefined;
    readonly preview?: string | undefined;
  }>;
}

interface QuestionDesignProps {
  /** Who asks, as the card names them. */
  readonly asker: string;
  readonly requestId: RuntimeRequestId;
  readonly questions: ReadonlyArray<DesignAreaQuestion>;
  readonly index: number;
  readonly selected: ReadonlyArray<string>;
  readonly typed: string;
  readonly canAdvance: boolean;
  readonly isLast: boolean;
  readonly disabled: boolean;
  readonly error: string | null;
  /** Picks one option; a single choice also answers, as the card does. */
  readonly onPick: (value: string) => void;
  readonly onNext: () => void;
  readonly onBack: () => void;
  readonly onType: (text: string) => void;
  readonly onSendNotes: (text: string) => void;
  readonly onDismiss?: (() => void) | undefined;
  /** The decision card's own stakes summary, always shown above thread pictures or quotes. */
  readonly body?: string | null | undefined;
  /** Clickable links from the decision card, shown under the question. */
  readonly links?: ReadonlyArray<DesignCardLink> | undefined;
  /** One-way card: choices stay locked here and are confirmed on the card in Tasks. */
  readonly oneWay?: boolean | undefined;
  /**
   * One-way card answered right here, in two explicit clicks: a choice arms it, then Confirm
   * sends it. Number keys never arm or confirm. Without it, one-way choices stay locked here.
   */
  readonly onConfirmOneWay?: ((value: string, reason: string) => void) | undefined;
  /** Choices whose Confirm needs a short reason first. */
  readonly reasonRequired?: ReadonlyArray<string> | undefined;
  /** The card's own Ask back draft, shared with its sidebar card and filled by spoken notes. */
  readonly note?: DesignCardNoteDraft | undefined;
  /** Identity and revision of this exact decision, for a verified review brief when offered. */
  readonly decision?: { readonly key: string; readonly revision: string } | undefined;
  /** Inline Tasks view: opens the real card's Choose + Confirm controls in place. */
  readonly onShowCard?: (() => void) | undefined;
  /** Test seam for `file:` link activation without `vi.mock`. */
  readonly onOpenFileLink?: ((path: string) => Promise<boolean>) | undefined;
  /** Test seam for Screen Sight origin preview without `vi.mock`. */
  readonly screenSightReader?: ScreenSightRefReader | undefined;
  /** Optional handler to jump back to the owning thread turn from the Screen Sight origin chip. */
  readonly onJumpToOriginThread?: (() => void) | undefined;
}

/** A card's Ask back draft as the Design Area shows it. Notes go to the thread; they never answer. */
export interface DesignCardNoteDraft {
  readonly value: string;
  readonly onChange: (text: string) => void;
  /** Sends the draft to the asking thread; absent when the card has no thread to ask. */
  readonly onAskBack?: (() => void) | undefined;
  readonly busy: boolean;
  readonly disabled: boolean;
  /** Where the last note went, once sent. */
  readonly sentTo: string | null;
}

/** What every layout reads. */
interface Design {
  readonly model: DesignModel;
  readonly body: string | null;
  readonly oneWay: boolean;
  /** The one-way choice waiting for Confirm, if any. */
  readonly armed: string | null;
  /** A verified two-line brief and its fact chips, when the server composed one. */
  readonly brief: ReactNode | null;
  /** True while the optional server brief is still composing; never blocks answering. */
  readonly preparingBrief: boolean;
  readonly thread: ScopedThreadRef;
  readonly looks: ReadonlyArray<Look>;
  readonly selected: ReadonlyArray<string>;
  readonly multi: boolean;
  readonly disabled: boolean;
  readonly narrow: boolean;
  readonly typed: string;
  readonly allowTyped: boolean;
  readonly loading: boolean;
  readonly onChoose: (value: string, clicks: number) => void;
  readonly onPicture: (value: string, from: HTMLElement) => void;
  readonly onType: (text: string) => void;
  readonly onSend: () => void;
  /** Shows the page the turn showed, when it has one. */
  readonly onOpenPage: (() => void) | null;
  /** Clips, sounds, pictures and files this decision is judged by. */
  readonly evidence: ReadonlyArray<DesignEvidence>;
  /** Earlier text of the owner's step the card did not claim. */
  readonly context: ReadonlyArray<string>;
}

export function QuestionDesignArea(props: AreaProps & QuestionDesignProps) {
  const entries = useAtomValue(
    turnAtom(`${scopedThreadKey(props.thread)}\u0000${props.requestId}`),
  );
  const status = useThreadStatus(props.thread);
  return (
    <QuestionDesign
      {...props}
      entries={entries}
      loading={entries.length === 0 && (status === "empty" || status === "synchronizing")}
    />
  );
}

interface QuestionDesignInput extends AreaProps, QuestionDesignProps {
  /** What the question's turn showed before it. */
  readonly entries: ReadonlyArray<TurnEntry>;
  readonly loading: boolean;
  /** Earlier text of the owner's step the card did not claim, kept under Original context. */
  readonly context?: ReadonlyArray<string> | undefined;
  /** The card shares its step or names proof, yet none of it is bound to this card. */
  readonly proofMissing?: boolean | undefined;
}

const NO_CONTEXT: ReadonlyArray<string> = [];

// Seeking or changing the volume in a player must never answer the card.
const MEDIA_KEYS = "video, audio, [data-design-media]";

/** A question in the design area. */
export function QuestionDesign({
  thread,
  from,
  inline,
  onClose,
  entries,
  loading,
  body,
  links,
  oneWay = false,
  onShowCard,
  onConfirmOneWay,
  reasonRequired,
  note,
  decision,
  onOpenFileLink,
  screenSightReader,
  onJumpToOriginThread,
  context = NO_CONTEXT,
  proofMissing = false,
  ...props
}: QuestionDesignInput) {
  const gt = useGT();
  const navigate = useNavigate();
  const [layout, setLayout] = useLocalStorage<Layout, Layout>(LAYOUT_KEY, "side", LayoutSchema);
  const narrow = useMediaQuery("max-sm");
  const [picked, setPicked] = useState<{ id: string; view: DesignView } | null>(null);
  const [full, setFull] = useState<{ value: string; from: HTMLElement } | null>(null);
  const [big, setBig] = useState({ question: "", at: 0 });
  const [originOpenFor, setOriginOpenFor] = useState<string | null>(null);
  const [armed, setArmed] = useState<{ question: string; value: string } | null>(null);
  const [confirmReason, setConfirmReason] = useState("");
  const briefState = useDecisionBrief(
    oneWay ? null : (decision?.key ?? null),
    oneWay ? null : (decision?.revision ?? null),
    oneWay ? null : decision ? thread.environmentId : null,
  );
  const question = props.questions[props.index];
  // For thread questions (no workflow Ask back bar), spoken card-notes append to the typed answer
  // draft and never submit or answer the question.
  const requestCardKey = JSON.stringify([thread.environmentId, thread.threadId, props.requestId]);
  useCardNoteInbox(
    requestCardKey,
    (text) => {
      if (note !== undefined || question?.allowCustomAnswer === false) return;
      props.onType(joinCardNote(props.typed, text));
    },
    { open: note === undefined },
  );
  if (!question) return null;

  const canConfirm = oneWay && onConfirmOneWay !== undefined;
  // A one-way card with no Confirm step here stays locked: it is answered on its card.
  const locked = props.disabled || (oneWay && !canConfirm);
  const armedValue = canConfirm && armed?.question === question.id ? armed.value : null;
  const ready = briefState.status === "ready" ? briefState.brief : null;

  const rawModel = designModel(
    question,
    entries.flatMap((entry) => (entry.kind === "text" ? [entry.text] : [])),
    props.questions.length > 1,
  );
  const model: DesignModel = {
    ...rawModel,
    options: rawModel.options.map((option, at) => {
      // A verified consequence fills only a missing description, for that exact option.
      const stake = ready?.optionStakes.find(
        (each) => each.index === at && (each.label === option.value || each.label === option.name),
      );
      const description =
        option.description || stake?.text == null ? option.description : stake.text;
      // One-way choices stay neutral: no suggested styling, whatever the label says.
      return { ...option, description, suggested: oneWay ? false : option.suggested };
    }),
  };
  const page = entries.findLast(
    (entry): entry is Extract<TurnEntry, { kind: "page" }> => entry.kind === "page",
  );
  const browser = entries.findLast(
    (entry): entry is Extract<TurnEntry, { kind: "browser" }> => entry.kind === "browser",
  );
  const looks: Look[] = [
    ...model.options.flatMap((option): Look[] =>
      option.picture
        ? [
            {
              value: option.value,
              name: option.name,
              suggested: option.suggested,
              alt: option.picture.alt || option.name,
              source: option.picture.source,
            },
          ]
        : [],
    ),
    ...model.shown.map((picture, at): Look => ({
      value: `shown:${at}`,
      name: picture.alt || gt`Picture ${{ number: at + 1 }}`,
      suggested: false,
      alt: picture.alt || gt`Picture ${{ number: at + 1 }}`,
      source: picture.source,
      loose: true,
    })),
  ];
  const cardBody = body?.trim() ? body : null;
  const evidence = designEvidence(entries, { body: cardBody, links: links ?? [] });
  const threadLinks = cardThreadLinks(cardBody, thread.environmentId);
  // Linked clips, sounds and pictures play in place, so their links are not listed twice.
  const listedLinks = (links ?? []).filter((link) => {
    const linkKind = evidenceKind(link.url);
    return linkKind !== "image" && linkKind !== "video" && linkKind !== "audio";
  });
  const armedOption =
    armedValue === null ? null : (model.options.find((each) => each.value === armedValue) ?? null);
  const design: Design = {
    model,
    body: cardBody,
    oneWay,
    armed: armedValue,
    brief: ready ? <ComposedBrief brief={ready} /> : null,
    preparingBrief: briefState.status === "preparing",
    thread,
    looks,
    selected: props.selected,
    multi: question.multiSelect,
    disabled: locked,
    narrow,
    typed: props.typed,
    allowTyped: question.allowCustomAnswer !== false,
    loading,
    // The second click of a double click lands on whatever the first one showed next.
    onChoose: (value, clicks) => {
      if (locked || clicks > 1) return;
      if (canConfirm) {
        // Step one of two: arm the choice. Only the Confirm button sends it.
        setArmed({ question: question.id, value });
        setConfirmReason("");
        return;
      }
      props.onPick(value);
    },
    onPicture: (value, picture) => setFull({ value, from: picture }),
    onType: props.onType,
    onSend: props.onNext,
    onOpenPage: page ? () => setPicked({ id: question.id, view: "page" }) : null,
    evidence,
    context,
  };
  const bigItems = oneBigItems(design);
  const bigAt = big.question === question.id ? Math.min(big.at, bigItems.length - 1) : 0;
  const showBig = (at: number) => setBig({ question: question.id, at });
  const kind: Kind = model.received !== null ? "message" : looks.length > 0 ? "look" : "question";
  const hasOptionText = model.options.some((option) => option.text !== null);
  const { offered, shown } = designViews({
    page: page !== undefined,
    browser: browser !== undefined,
    pictures: looks.length > 0,
    received: model.received !== null,
    optionText: hasOptionText,
    media: evidence.length > 0,
    narrow,
    saved: layout,
    picked: picked?.id === question.id ? picked.view : null,
  });
  const fallbackView: DesignView = offered.includes(layout)
    ? layout
    : offered.includes("side")
      ? "side"
      : (offered[0] ?? "side");
  const count = props.questions.length;
  const showNext = question.multiSelect || (!props.isLast && props.canAdvance);
  const showFooter = props.index > 0 || showNext || props.error !== null || props.onDismiss;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isEditableFocused(event.target)) return;
    if ((event.target as Element).closest?.(MEDIA_KEYS)) return;
    // Only One big has a current item; a message that came in opens its pictures instead.
    const next =
      shown === "big" && model.received === null ? arrowStep(event, bigAt, bigItems.length) : null;
    if (next !== null) {
      event.preventDefault();
      showBig(next);
      const row = event.currentTarget.querySelector<HTMLElement>("[data-big-row]");
      const thumb = row?.querySelector<HTMLElement>(`[data-big-item="${next}"]`);
      thumb?.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (row?.contains(event.target as Node)) thumb?.focus();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || !/^[1-9]$/.test(event.key)) return;
    // A one-way card is chosen and confirmed by two real clicks only, never by a key.
    if (oneWay) return;
    const option = model.options[Number(event.key) - 1];
    if (!option) return;
    event.preventDefault();
    if (!event.repeat) design.onChoose(option.value, 1);
  };

  const hasLinks = listedLinks.length > 0;
  const screenSightOrigin = designScreenSightOrigin(entries, body);
  const originPreviewOpen = screenSightOrigin !== null && originOpenFor === screenSightOrigin.refId;
  const jumpToOriginThread = () => {
    if (onJumpToOriginThread) {
      onJumpToOriginThread();
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(thread),
    });
  };
  const subheader =
    screenSightOrigin !== null || hasLinks || oneWay || proofMissing || threadLinks.length > 0 ? (
      <>
        {screenSightOrigin !== null ? (
          <div
            data-design-screen-sight-origin={screenSightOrigin.refId}
            className="mt-1.5 flex flex-col overflow-hidden rounded-lg border border-border/75 bg-muted/35 text-xs"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5">
              <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground">
                <ScanEyeIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                <span className="truncate">
                  <span className="font-medium text-foreground">{gt`From Screen Sight`}</span>
                  {screenSightOrigin.windowTitle ? (
                    <>
                      <span aria-hidden>{" · "}</span>
                      <span className="text-foreground/90">“{screenSightOrigin.windowTitle}”</span>
                    </>
                  ) : null}
                  {screenSightOrigin.cursorLabel ? (
                    <>
                      <span aria-hidden>{" · "}</span>
                      <span>{screenSightOrigin.cursorLabel}</span>
                    </>
                  ) : null}
                </span>
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-expanded={originPreviewOpen}
                  data-design-screen-sight-preview=""
                  onClick={() =>
                    setOriginOpenFor((open) =>
                      open === screenSightOrigin.refId ? null : screenSightOrigin.refId,
                    )
                  }
                >
                  {originPreviewOpen ? gt`Hide spot` : gt`Preview spot`}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  data-design-screen-sight-thread=""
                  onClick={jumpToOriginThread}
                >
                  {gt`View in thread`}
                </Button>
              </div>
            </div>
            {originPreviewOpen ? (
              <ScreenSightRefPreviewPanel
                parsed={screenSightOrigin}
                reader={screenSightReader}
                className="bg-background/90"
              />
            ) : null}
          </div>
        ) : null}
        {hasLinks ? (
          <CardLinks
            links={listedLinks}
            environmentId={thread.environmentId}
            thread={thread}
            className="mt-1.5"
            onOpenFileLink={onOpenFileLink}
          />
        ) : null}
        {proofMissing || threadLinks.length > 0 ? (
          <div
            data-design-proof
            className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
          >
            {proofMissing ? (
              <p role="note" data-design-proof-missing="">
                <T>Proof not linked. This card names no page or file from its thread.</T>
              </p>
            ) : null}
            {threadLinks.map((ref) => (
              <Button
                key={`${ref.environmentId}/${ref.threadId}`}
                size="xs"
                variant="outline"
                data-design-linked-thread=""
                onClick={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(ref),
                  })
                }
              >
                <T>Open linked thread</T>
              </Button>
            ))}
          </div>
        ) : null}
        {oneWay ? (
          <div
            data-design-one-way
            className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-warning-foreground"
          >
            <p role="note" className="inline-flex min-w-0 items-start gap-1.5">
              <ShieldAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {canConfirm ? (
                  <T>One-way action: pick a choice, then click Confirm. Keys never answer.</T>
                ) : onShowCard ? (
                  <T>
                    One-way action: buttons stay locked here. Open the card to pick and confirm.
                  </T>
                ) : inline ? (
                  <T>
                    One-way action: buttons stay locked here. Open Needs you in Tasks to pick and
                    confirm.
                  </T>
                ) : (
                  <T>
                    One-way action: buttons stay locked here. Pick your choice on the card in Tasks,
                    then click Confirm.
                  </T>
                )}
              </span>
            </p>
            {onShowCard && !canConfirm ? (
              <Button
                size="xs"
                variant="outline"
                data-design-show-card
                className="shrink-0"
                onClick={onShowCard}
              >
                <T>Show card</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </>
    ) : undefined;

  return (
    <AreaFrame
      thread={thread}
      from={from}
      inline={inline}
      onClose={onClose}
      kind={kind}
      title={question.question}
      subheader={subheader}
      onKeyDown={onKeyDown}
      header={
        <p className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate">{props.asker}</span>
          <span aria-hidden>·</span>
          <span className="shrink-0">{question.header}</span>
          {count > 1 ? (
            <span className="tabular-nums">
              <T>
                <Var>{props.index + 1}</Var> of <Var>{count}</Var>
              </T>
            </span>
          ) : null}
        </p>
      }
      tools={
        <>
          {/* A phone has room for one layout only, beside the page. */}
          {offered.length > 1 ? (
            <ToggleGroup
              aria-label={gt`Layout`}
              value={shown === "browser" ? [] : [shown]}
              // A mouse click gives focus to the page, so Left and Right still swap the pictures.
              onMouseDown={(event) => {
                event.preventDefault();
                event.currentTarget.closest<HTMLElement>("[data-design-area]")?.focus();
              }}
              onValueChange={(next) => {
                const value = offered.find((view) => view === next[0]);
                if (value === undefined) return;
                setPicked({ id: question.id, view: value });
                if (value !== "page" && value !== "browser") setLayout(value);
              }}
            >
              {offered.includes("page") ? (
                <Toggle value="page">
                  <T>Page</T>
                </Toggle>
              ) : null}
              {offered.includes("side") ? (
                <Toggle value="side">
                  <T>Side by side</T>
                </Toggle>
              ) : null}
              {offered.includes("big") ? (
                <Toggle value="big">
                  <T>One big</T>
                </Toggle>
              ) : null}
              {offered.includes("board") ? (
                <Toggle value="board">
                  <T>Board</T>
                </Toggle>
              ) : null}
            </ToggleGroup>
          ) : null}
          {browser ? (
            <Button
              variant="outline"
              size="sm-touch"
              aria-pressed={shown === "browser"}
              onClick={() =>
                setPicked({
                  id: question.id,
                  view: shown === "browser" ? fallbackView : "browser",
                })
              }
            >
              {shown === "browser" ? (
                fallbackView === "page" ? (
                  <T>Back to the page</T>
                ) : (
                  <T>Back to the options</T>
                )
              ) : (
                <T>Show the browser</T>
              )}
            </Button>
          ) : null}
        </>
      }
    >
      {shown === "browser" && browser ? (
        <div
          className={cn("flex min-h-0 flex-1 flex-col gap-3 px-4 pb-3", narrow && "overflow-auto")}
        >
          <div
            data-live-browser
            className={cn(
              "relative min-h-64 flex-1 overflow-hidden rounded-xl border border-border bg-background",
              narrow && "shrink-0",
            )}
          >
            <LiveBrowserTab thread={thread} tabId={browser.tabId} />
          </div>
          <CardBody design={design} compact />
          <OptionBar design={design} />
        </div>
      ) : shown === "page" && page ? (
        // On a phone the page and the choices scroll together; wider, the choices stay in view.
        <div
          className={cn("flex min-h-0 flex-1 flex-col gap-3 px-4 pb-3", narrow && "overflow-auto")}
        >
          <section
            aria-label={page.page.title}
            className={cn(
              "rounded-xl border border-border",
              narrow ? "shrink-0" : "min-h-0 overflow-auto",
            )}
          >
            <HtmlRenderFrame
              environmentId={thread.environmentId}
              htmlRender={page.page}
              threadRef={thread}
            />
          </section>
          <CardBody design={design} compact />
          <OptionBar design={design} />
        </div>
      ) : shown === "side" ? (
        <SideBySide design={design} />
      ) : shown === "big" ? (
        <OneBig design={design} items={bigItems} at={bigAt} onShow={showBig} />
      ) : (
        <Board key={question.id} design={design} />
      )}
      {canConfirm && armedValue !== null ? (
        <OneWayConfirmBar
          label={armedOption?.name ?? armedValue}
          reason={confirmReason}
          reasonRequired={reasonRequired?.includes(armedValue) ?? false}
          disabled={props.disabled}
          onReason={setConfirmReason}
          onCancel={() => setArmed(null)}
          onConfirm={() => {
            if (props.disabled) return;
            setArmed(null);
            onConfirmOneWay?.(armedValue, confirmReason.trim());
          }}
        />
      ) : null}
      {note ? <CardNoteBar note={note} /> : null}
      {showFooter ? (
        <div
          data-design-area-footer=""
          className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3"
        >
          {props.index > 0 ? (
            <Button
              variant="outline"
              size="sm-touch"
              disabled={props.disabled}
              onClick={props.onBack}
            >
              <T>Previous</T>
            </Button>
          ) : null}
          {showNext ? (
            <Button
              size="sm-touch"
              disabled={props.disabled || !props.canAdvance}
              onClick={props.onNext}
            >
              {props.isLast ? <T>Submit answer</T> : <T>Next</T>}
            </Button>
          ) : null}
          <span className="flex-1" />
          {props.error !== null ? (
            <p role="alert" className="text-sm text-destructive">
              {props.error}
            </p>
          ) : null}
          {props.onDismiss ? (
            <Button
              variant="ghost-muted"
              size="sm-touch"
              disabled={props.disabled}
              onClick={props.onDismiss}
            >
              <T>Dismiss</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      {full ? (
        <LookBigView
          looks={looks}
          question={question.question}
          thread={thread}
          requestId={props.requestId}
          questionId={question.id}
          disabled={locked}
          onChoose={(value) => {
            design.onChoose(value, 1);
            setFull(null);
          }}
          onSendNotes={props.onSendNotes}
          start={Math.max(
            0,
            looks.findIndex((look) => look.value === full.value),
          )}
          from={full.from}
          anchor={from ?? full.from}
          onClose={() => setFull(null)}
        />
      ) : null}
    </AreaFrame>
  );
}

function Markdown({ text, thread }: { text: string; thread: ScopedThreadRef }) {
  return (
    <ChatMarkdown
      text={text}
      previewMarkdownFences
      cwd={undefined}
      threadRef={thread}
      lineBreaks={shouldPreserveAssistantLineBreaks(text)}
      className="text-foreground/85"
    />
  );
}

function PictureButton({
  design,
  look,
  className,
  fill = false,
}: {
  design: Design;
  look: Look;
  className: string;
  /** Takes the parent's whole height. */
  fill?: boolean;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      aria-label={gt`See ${{ name: look.name }} full size`}
      className={cn(
        "block w-full cursor-zoom-in overflow-hidden rounded-md bg-muted/40 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        fill && "h-full",
      )}
      onClick={(event) => design.onPicture(look.value, event.currentTarget)}
    >
      <LookPicture look={look} thread={design.thread} className={className} />
    </button>
  );
}

function ComposedBrief({ brief }: { brief: DecisionBriefV1 }) {
  return (
    <div data-design-composed-brief="" className="flex min-w-0 flex-col gap-1.5">
      <p className="text-sm font-medium text-foreground">{brief.headline}</p>
      {brief.summary ? <p className="text-xs text-foreground/85">{brief.summary}</p> : null}
      {brief.keyFacts.length > 0 ? (
        <ul data-design-key-facts="" className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {brief.keyFacts.map((fact) => (
            <li key={`${fact.source}:${fact.text}`}>
              <Badge variant="outline" size="sm" data-design-key-fact="">
                {fact.text}
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function OneWayConfirmBar({
  label,
  reason,
  reasonRequired,
  disabled,
  onReason,
  onCancel,
  onConfirm,
}: {
  label: string;
  reason: string;
  reasonRequired: boolean;
  disabled: boolean;
  onReason: (text: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <div
      role="group"
      data-design-one-way-confirm=""
      aria-label={gt`Confirm one-way choice`}
      className="flex shrink-0 flex-col gap-2 border-t border-warning/60 bg-warning/10 px-4 py-3"
    >
      <div className="flex flex-col gap-2">
        <span
          data-design-one-way-confirm-question=""
          className="inline-flex min-w-0 items-start gap-1.5 text-sm font-medium leading-snug text-foreground"
        >
          <ShieldAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
          <span className="min-w-0 break-words">
            <T>
              Confirm “<Var>{label}</Var>”?
            </T>
          </span>
        </span>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            size="sm-touch"
            variant="outline"
            data-design-one-way-cancel=""
            disabled={disabled}
            onClick={onCancel}
          >
            <T>Cancel</T>
          </Button>
          <Button
            size="sm-touch"
            data-design-one-way-confirm-submit=""
            disabled={disabled}
            onClick={onConfirm}
          >
            <T>
              Confirm "<Var>{label}</Var>"
            </T>
          </Button>
        </div>
      </div>
      <Textarea
        size="sm"
        rows={1}
        data-card-note-input="true"
        data-design-one-way-reason=""
        value={reason}
        disabled={disabled}
        aria-label={gt`Reason for ${{ choice: label }}`}
        placeholder={
          reasonRequired
            ? gt`Reason required before confirming`
            : gt`Optional reason for this action`
        }
        onChange={(event) => onReason(event.currentTarget.value)}
        onKeyDown={(event) => {
          // One-way actions submit ONLY on an explicit click of Confirm, never via Enter.
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
          }
        }}
      />
    </div>
  );
}

function CardNoteBar({ note }: { note: DesignCardNoteDraft }) {
  const gt = useGT();
  return (
    <div
      data-design-card-note-bar=""
      className="flex shrink-0 flex-col gap-1.5 border-t border-border bg-muted/20 px-4 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <MicIcon aria-hidden className="size-3.5 shrink-0" />
          <T>Speak note to card</T>
        </span>
        {note.sentTo !== null ? (
          <span role="status" className="text-2xs text-muted-foreground">
            <T>
              Sent to <Var>{note.sentTo}</Var>
            </T>
          </span>
        ) : null}
      </div>
      <div className="flex items-start gap-2">
        <Textarea
          size="sm"
          rows={1}
          data-card-note-input="true"
          value={note.value}
          placeholder={
            note.onAskBack
              ? gt`Speak or type a note to ask back · never answers the card`
              : gt`Speak or type an optional note · goes with your choice`
          }
          aria-label={gt`Speak note to card`}
          disabled={note.disabled}
          readOnly={note.busy}
          className="min-w-0 flex-1"
          onChange={(event) => note.onChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (!note.onAskBack || event.key !== "Enter") return;
            if (event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            note.onAskBack();
          }}
        />
        {note.onAskBack ? (
          <Button
            size="sm-touch"
            variant="outline"
            data-design-ask-back=""
            disabled={note.busy || note.value.trim() === ""}
            onClick={note.onAskBack}
          >
            {note.busy ? <Spinner className="size-3" /> : null}
            <T>Ask back</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function OptionButton({
  design,
  option,
  index,
}: {
  design: Design;
  option: DesignOption;
  index: number;
}) {
  const gt = useGT();
  const selected = design.selected.includes(option.value);
  const isArmed = design.armed === option.value;
  const showSuggested = !design.oneWay && option.suggested;
  return (
    <Button
      size="sm-touch"
      variant={isArmed ? "warning-outline" : showSuggested ? "default" : "outline"}
      aria-pressed={selected || isArmed}
      aria-label={
        design.multi ? gt`Pick ${{ name: option.name }}` : gt`Choose ${{ name: option.name }}`
      }
      disabled={design.disabled}
      onClick={(event) => design.onChoose(option.value, event.detail)}
    >
      {design.multi ? (
        selected ? (
          <T>Picked</T>
        ) : (
          <T>Pick</T>
        )
      ) : isArmed ? (
        <T>Selected</T>
      ) : (
        <T>Choose</T>
      )}
      {index < 9 && !design.narrow && !design.oneWay ? (
        <Kbd variant={showSuggested ? "primary" : "default"}>{index + 1}</Kbd>
      ) : null}
    </Button>
  );
}

function OptionText({ option, oneWay = false }: { option: DesignOption; oneWay?: boolean }) {
  return (
    <>
      <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
        {option.name}
        {!oneWay && option.suggested ? (
          <Badge variant="info" size="sm">
            <T>Suggested</T>
          </Badge>
        ) : null}
      </p>
      {option.description ? (
        <p className="text-xs text-muted-foreground">{option.description}</p>
      ) : null}
    </>
  );
}

function OptionCard({
  design,
  option,
  index,
}: {
  design: Design;
  option: DesignOption;
  index: number;
}) {
  const look = design.looks.find((each) => each.value === option.value && !each.loose);
  const selected = design.selected.includes(option.value);
  const isArmed = design.armed === option.value;
  return (
    <div
      data-design-option-card=""
      className={cn(
        "flex h-full min-w-0 flex-col overflow-hidden rounded-xl border bg-card",
        isArmed
          ? "border-warning/70 ring-1 ring-warning/40"
          : selected
            ? "border-primary"
            : "border-border",
      )}
    >
      {look ? <PictureButton design={design} look={look} className="aspect-video" /> : null}
      {option.text ? (
        <div className="max-h-72 overflow-auto border-b border-border px-3 py-2 text-sm">
          <Markdown text={option.text} thread={design.thread} />
        </div>
      ) : null}
      <div className="flex flex-1 flex-col gap-1 p-3">
        <OptionText option={option} oneWay={design.oneWay} />
        <div className="mt-auto flex pt-2">
          <OptionButton design={design} option={option} index={index} />
        </div>
      </div>
    </div>
  );
}

function ShownCard({ design }: { design: Design }) {
  const loose = design.looks.filter((look) => look.loose);
  if (loose.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3">
      <p className="text-sm font-medium">
        <T>Also shown</T>
      </p>
      <ul className={cn("grid gap-2", loose.length > 1 && "grid-cols-2")}>
        {loose.map((look) => (
          <li key={look.value} className="min-w-0">
            <PictureButton design={design} look={look} className="aspect-video" />
            <p className="mt-1 text-xs text-muted-foreground">{look.alt}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Pictures shown before the question with no per-option images: show them big above the choices. */
function ShownHero({ design }: { design: Design }) {
  const loose = design.looks.filter((look) => look.loose);
  if (loose.length === 0) return null;
  const single = loose.length === 1;
  return (
    <div
      data-design-shown-hero
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3"
    >
      <ul className={cn("grid gap-3", !single && !design.narrow && "grid-cols-2")}>
        {loose.map((look) => (
          <li key={look.value} className="min-w-0">
            <PictureButton
              design={design}
              look={look}
              className={single ? "max-h-[52vh] min-h-48" : "aspect-video"}
            />
            <p className="mt-1.5 text-xs text-muted-foreground">{look.alt}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AnswerField({ design }: { design: Design }) {
  const gt = useGT();
  const hasOptions = design.model.options.length > 0;
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        size="sm"
        rows={2}
        data-card-note-input="true"
        value={design.typed}
        aria-label={hasOptions ? gt`Change something` : gt`Your answer`}
        placeholder={hasOptions ? gt`Or type your answer` : gt`Type your answer`}
        disabled={design.disabled}
        onChange={(event) => design.onType(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          design.onSend();
        }}
      />
      <div className="flex">
        <Button
          size="sm-touch"
          variant={hasOptions ? "outline" : "default"}
          disabled={design.disabled || !design.typed.trim()}
          onClick={design.onSend}
        >
          <T>Send</T>
        </Button>
      </div>
    </div>
  );
}

function AnswerCard({ design }: { design: Design }) {
  if (!design.allowTyped) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3">
      <p className="text-sm font-medium">
        {design.model.options.length > 0 ? <T>Change something</T> : <T>Your answer</T>}
      </p>
      <AnswerField design={design} />
    </div>
  );
}

function CameIn({ design, stacked = false }: { design: Design; stacked?: boolean }) {
  const { received, draft } = design.model;
  if (received === null) return null;
  return (
    <div className={cn("grid gap-3", !stacked && draft !== null && "sm:grid-cols-2")}>
      <div className="min-w-0 rounded-xl border border-border bg-card p-3">
        <p className="mb-1 text-xs font-medium text-muted-foreground">
          <T>They wrote</T>
        </p>
        <div className="max-h-80 overflow-auto text-sm">
          <Markdown text={received} thread={design.thread} />
        </div>
      </div>
      {draft !== null ? (
        <div className="min-w-0 rounded-xl border border-border bg-card p-3">
          <p className="mb-1 text-xs font-medium text-muted-foreground">
            <T>The draft</T>
          </p>
          <p className="max-h-80 overflow-auto text-sm whitespace-pre-wrap">{draft}</p>
        </div>
      ) : null}
    </div>
  );
}

/** The message before the question: shown when it is all there is, else one click away. */
function MessageBefore({ design }: { design: Design }) {
  const [open, setOpen] = useState(false);
  const { message, received } = design.model;
  if (message === null) {
    return design.loading ? (
      <p className="text-sm text-muted-foreground">
        <T>Loading what came before…</T>
      </p>
    ) : null;
  }
  const alone = received === null && design.looks.length === 0 && design.evidence.length === 0;
  return (
    <div className="flex flex-col gap-1">
      {alone ? (
        <p className="text-xs font-medium text-muted-foreground">
          <T>Before this question</T>
        </p>
      ) : (
        <div className="text-sm">
          <InlineButton tone="muted" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? <T>Hide the whole message</T> : <T>See the whole message</T>}
          </InlineButton>
        </div>
      )}
      {alone || open ? (
        <div className="max-h-96 overflow-auto rounded-xl border border-border bg-card px-3 py-2 text-sm">
          <Markdown text={message} thread={design.thread} />
        </div>
      ) : null}
    </div>
  );
}

function NothingBefore({ design }: { design: Design }) {
  if (design.onOpenPage) {
    return (
      <div className="text-sm">
        <InlineButton tone="muted" onClick={design.onOpenPage}>
          <T>Open page</T>
        </InlineButton>
      </div>
    );
  }
  return (
    <p className="text-sm text-muted-foreground">
      <T>Nothing else was shown before this question.</T>
    </p>
  );
}

function columnsFor(design: Design) {
  const options = design.model.options;
  if (design.narrow || options.length === 0) return "minmax(0, 1fr)";
  const count = options.length === 4 ? 2 : Math.min(3, Math.max(2, options.length));
  // One option holding the draft gets the wider column.
  const drafts = options.filter((option) => option.text !== null);
  const wide =
    drafts.length === 1 && options.length <= 3
      ? options.findIndex((option) => option.text !== null)
      : -1;
  return Array.from({ length: count }, (_, column) =>
    column === wide ? "minmax(0, 1.45fr)" : "minmax(0, 1fr)",
  ).join(" ");
}

/** The decision card's own stakes summary (or verified brief + keyFacts), below visual proof. */
function CardBody({ design, compact = false }: { design: Design; compact?: boolean }) {
  const body = design.body;
  if (body === null && design.brief === null && !design.preparingBrief) return null;
  return (
    <div data-design-card-body className="flex shrink-0 flex-col gap-1">
      {design.preparingBrief ? (
        <p
          role="status"
          data-design-brief-preparing=""
          className="px-1 text-2xs text-muted-foreground"
        >
          <T>Preparing review brief…</T>
        </p>
      ) : null}
      {body === null ? (
        design.brief !== null ? (
          <div
            data-design-card-brief
            className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-card px-3 py-2 text-sm"
          >
            {design.brief}
          </div>
        ) : null
      ) : (
        <CardNote
          body={body}
          oneWay={design.oneWay}
          composedBrief={design.oneWay ? undefined : (design.brief ?? undefined)}
          briefClassName="rounded-xl border border-border bg-card px-3 py-2 text-sm"
          toggleClassName="px-1"
          renderFull={(text, opened) => (
            <CardBodyFull design={design} body={text} compact={compact} opened={opened} />
          )}
          renderLinks={(markdown) => <Markdown text={markdown} thread={design.thread} />}
        />
      )}
    </div>
  );
}

/** A short note, or a dense one opened in full: capped, with its own Show full note when long. */
function CardBodyFull({
  design,
  body,
  compact,
  opened,
}: {
  design: Design;
  body: string;
  compact: boolean;
  /** Opened from its brief, which owns the toggle. */
  opened: boolean;
}) {
  const [expandedBody, setExpandedBody] = useState<string | null>(null);
  const [overflows, setOverflows] = useState(false);
  const expanded = opened || expandedBody === body;

  const measure = (node: HTMLDivElement | null) => {
    if (!node) return;
    const inner = node.firstElementChild;
    const targets: Element[] = inner ? [node, inner] : [node];
    const check = () => {
      if (node.dataset.expanded === "true") return;
      const next = node.scrollHeight > node.clientHeight + 2;
      setOverflows((current) => (current === next ? current : next));
    };
    check();
    return observeResize(targets, check);
  };

  const showToggle = !opened && (expanded || overflows);
  return (
    <>
      <div
        ref={measure}
        data-design-card-body-content
        data-expanded={expanded ? "true" : "false"}
        className={cn(
          "overflow-auto rounded-xl border border-border bg-card px-3 py-2 text-sm",
          expanded ? (compact ? "max-h-[55vh]" : "max-h-none") : compact ? "max-h-52" : "max-h-64",
        )}
      >
        <div className="min-w-0">
          <Markdown text={body} thread={design.thread} />
        </div>
      </div>
      {showToggle ? (
        <div className="flex items-center px-1 text-xs">
          <InlineButton
            tone="muted"
            aria-expanded={expanded}
            data-design-card-body-toggle=""
            onClick={() => setExpandedBody(expanded ? null : body)}
          >
            {expanded ? <T>Show less</T> : <T>Show full note</T>}
          </InlineButton>
        </div>
      ) : null}
    </>
  );
}

/** Text of the owner's step that belongs to no card in particular, one click away. */
function OriginalContext({ design }: { design: Design }) {
  const [open, setOpen] = useState(false);
  const text = design.context.at(-1);
  if (text === undefined) return null;
  return (
    <div data-design-original-context className="flex shrink-0 flex-col gap-1">
      <div className="text-xs">
        <InlineButton tone="muted" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <T>Hide original context</T> : <T>Original context</T>}
        </InlineButton>
      </div>
      {open ? (
        <div className="max-h-72 overflow-auto rounded-xl border border-border bg-card px-3 py-2 text-sm">
          <Markdown text={text} thread={design.thread} />
        </div>
      ) : null}
    </div>
  );
}

function Evidence({ design }: { design: Design }) {
  return (
    <DesignEvidenceBlock evidence={design.evidence} thread={design.thread} narrow={design.narrow} />
  );
}

function SideBySide({ design }: { design: Design }) {
  const shownOnly = design.looks.length > 0 && design.looks.every((look) => look.loose);
  const compactChoices = shownOnly && design.model.options.every((option) => option.text === null);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-4 pb-4">
      <Evidence design={design} />
      {shownOnly ? <ShownHero design={design} /> : null}
      <CardBody design={design} />
      <CameIn design={design} />
      <MessageBefore design={design} />
      <OriginalContext design={design} />
      {design.onOpenPage && design.model.message === null && !design.loading ? (
        <NothingBefore design={design} />
      ) : null}
      {compactChoices ? (
        <OptionBar design={design} />
      ) : (
        <div className="grid gap-3" style={{ gridTemplateColumns: columnsFor(design) }}>
          {design.model.options.map((option, index) => (
            <OptionCard key={option.value} design={design} option={option} index={index} />
          ))}
          {shownOnly ? null : <ShownCard design={design} />}
          <AnswerCard design={design} />
        </div>
      )}
    </div>
  );
}

/** One button per option with its description, for layouts where the options are not cards. */
function OptionBar({ design }: { design: Design }) {
  const options = design.model.options;
  const columns = design.narrow ? 1 : Math.min(3, options.length);
  return (
    <div data-design-option-bar="" className="flex shrink-0 flex-col gap-3">
      {options.length > 0 ? (
        <ul
          className="grid gap-3"
          style={{
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          }}
        >
          {options.map((option, index) => (
            <li key={option.value} className="flex min-w-0 flex-col gap-1">
              <OptionText option={option} oneWay={design.oneWay} />
              <div className="flex pt-1">
                <OptionButton design={design} option={option} index={index} />
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {design.allowTyped ? <AnswerField design={design} /> : null}
    </div>
  );
}

function oneBigItems(design: Design) {
  return [
    ...design.model.options.flatMap((option) => {
      const look = design.looks.find((each) => each.value === option.value && !each.loose);
      return look || option.text
        ? [{ key: option.value, name: option.name, look, text: option.text }]
        : [];
    }),
    ...design.looks
      .filter((look) => look.loose)
      .map((look) => ({ key: look.value, name: look.name, look, text: null })),
  ];
}

function OneBig({
  design,
  items,
  at,
  onShow,
}: {
  design: Design;
  items: ReturnType<typeof oneBigItems>;
  at: number;
  onShow: (at: number) => void;
}) {
  const gt = useGT();
  const item = items[at];
  const received = design.model.received !== null;
  // Without pictures, an option's own text stands beside what came before, such as a mail.
  const beside = !received && design.looks.length === 0 && design.model.message !== null;
  const evidenceBig = !received && !item && design.evidence.length > 0;
  const hasBigFrame =
    !evidenceBig &&
    (received ||
      Boolean(item?.look) ||
      Boolean(item?.text) ||
      design.model.message !== null ||
      design.loading ||
      design.onOpenPage !== null ||
      design.body === null);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-3">
      {evidenceBig ? <Evidence design={design} /> : null}
      {hasBigFrame ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-auto rounded-xl border border-border bg-muted/30 p-2">
          {received ? (
            <CameIn design={design} />
          ) : item?.look ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <div className="min-h-48 flex-1">
                <PictureButton design={design} look={item.look} className="h-full" fill />
              </div>
              {item.text ? <Markdown text={item.text} thread={design.thread} /> : null}
            </div>
          ) : item?.text ? (
            <div className={cn("grid gap-3", beside && "sm:grid-cols-2")}>
              {beside ? <MessageBefore design={design} /> : null}
              <div className="flex min-w-0 flex-col gap-1">
                {beside ? (
                  <p className="text-xs font-medium text-muted-foreground">{item.name}</p>
                ) : null}
                <div className="rounded-lg bg-background p-3 text-sm">
                  <Markdown text={item.text} thread={design.thread} />
                </div>
              </div>
            </div>
          ) : design.model.message !== null || design.loading ? (
            <MessageBefore design={design} />
          ) : (
            <NothingBefore design={design} />
          )}
        </div>
      ) : null}
      {items.length > 1 || (received && items.length > 0) ? (
        <div
          role="group"
          aria-label={gt`Pictures and drafts`}
          data-big-row
          className="flex shrink-0 gap-2 overflow-x-auto"
        >
          {items.map((each, index) => (
            <button
              key={each.key}
              type="button"
              data-big-item={index}
              aria-pressed={!received && each === item}
              aria-label={each.name}
              className={cn(
                "w-24 shrink-0 rounded-md border p-0.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                !received && each === item
                  ? "border-primary"
                  : "border-border hover:border-foreground/30",
              )}
              onClick={(event) => {
                if (received && each.look) design.onPicture(each.look.value, event.currentTarget);
                else onShow(index);
              }}
            >
              {each.look ? (
                <LookPicture look={each.look} thread={design.thread} className="aspect-video" />
              ) : null}
              <span className="block truncate px-0.5 text-center text-2xs font-medium">
                {each.name}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {evidenceBig ? null : <Evidence design={design} />}
      <CardBody design={design} compact />
      {received || beside || !item ? null : <MessageBefore design={design} />}
      <OriginalContext design={design} />
      <OptionBar design={design} />
    </div>
  );
}

interface BoardView {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

interface BoardGeometry {
  readonly width: number;
  readonly height: number;
  readonly from: { readonly x: number; readonly y: number };
  readonly to: ReadonlyArray<{ readonly x: number; readonly y: number }>;
}

const sameGeometry = (left: BoardGeometry, right: BoardGeometry) =>
  JSON.stringify(left) === JSON.stringify(right);

const MIN_SCALE = 0.2;
const MAX_SCALE = 2;
const PAD = 24;
const clampScale = (scale: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));

function fitBoard(geometry: BoardGeometry, size: { width: number; height: number }): BoardView {
  const scale = clampScale(
    Math.min(1, (size.width - PAD * 2) / geometry.width, (size.height - PAD * 2) / geometry.height),
  );
  return {
    scale,
    x: (size.width - geometry.width * scale) / 2,
    y: Math.max(PAD, (size.height - geometry.height * scale) / 2),
  };
}

const INTERACTIVE = "button, a, input, textarea, select, [role=button], [contenteditable=true]";

function Board({ design }: { design: Design }) {
  const gt = useGT();
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [geometry, setGeometry] = useState<BoardGeometry | null>(null);
  const [manual, setManual] = useState<BoardView | null>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number; origin: BoardView } | null>(null);
  const view = manual ?? (geometry && size ? fitBoard(geometry, size) : null);

  const zoom = (factor: number, anchor?: { x: number; y: number }) => {
    if (!view || !size) return;
    const scale = clampScale(view.scale * factor);
    const at = anchor ?? { x: size.width / 2, y: size.height / 2 };
    setManual({
      scale,
      x: at.x - (at.x - view.x) * (scale / view.scale),
      y: at.y - (at.y - view.y) * (scale / view.scale),
    });
  };
  const onWheel = useEffectEvent((event: WheelEvent) => {
    event.preventDefault();
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    zoom(Math.exp(-event.deltaY * 0.002), {
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the board with ResizeObserver, and React's wheel listener is passive so it cannot stop the page scrolling
  useEffect(() => {
    if (viewport === null) return;
    const stop = observeResize(viewport, ([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stop();
      viewport.removeEventListener("wheel", onWheel);
    };
  }, [viewport]);

  // Pictures sit in a row below what came before. Beside it, they only fit when too small to read.
  const pictured = design.looks.some((look) => !look.loose);
  const count = design.model.options.length;
  const columns = count === 4 ? 2 : Math.min(3, count);
  const measure = (node: HTMLDivElement | null) => {
    if (!node) return;
    return observeResize(node, () => {
      const left = node.querySelector<HTMLElement>("[data-board-left]");
      if (!left) return;
      const next: BoardGeometry = {
        width: node.offsetWidth,
        height: node.offsetHeight,
        from: pictured
          ? { x: left.offsetLeft + left.offsetWidth / 2, y: left.offsetTop + left.offsetHeight }
          : { x: left.offsetLeft + left.offsetWidth, y: left.offsetTop + left.offsetHeight / 2 },
        to: Array.from(node.querySelectorAll<HTMLElement>("[data-board-card]"), (card) => ({
          x: card.offsetLeft + (pictured ? card.offsetWidth / 2 : 0),
          y: card.offsetTop + (pictured ? 0 : card.offsetHeight / 2),
        })),
      };
      setGeometry((current) => (current && sameGeometry(current, next) ? current : next));
    });
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !view || drag.current !== null) return;
    if ((event.target as Element).closest(INTERACTIVE)) return;
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, origin: view };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || current.pointerId !== event.pointerId) return;
    setManual({
      ...current.origin,
      x: current.origin.x + event.clientX - current.x,
      y: current.origin.y + event.clientY - current.y,
    });
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  };
  // Tab can reach a card the view has moved away from.
  const reveal = (target: HTMLElement) => {
    if (!view || !viewport) return;
    const box = viewport.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const dx =
      rect.left < box.left
        ? box.left - rect.left + PAD
        : rect.right > box.right
          ? box.right - rect.right - PAD
          : 0;
    const dy =
      rect.top < box.top
        ? box.top - rect.top + PAD
        : rect.bottom > box.bottom
          ? box.bottom - rect.bottom - PAD
          : 0;
    if (dx !== 0 || dy !== 0) setManual({ ...view, x: view.x + dx, y: view.y + dy });
  };

  const left = (
    <>
      <CardBody design={design} />
      <Evidence design={design} />
      {design.model.received !== null || design.looks.some((look) => look.loose) ? (
        <>
          <CameIn design={design} stacked />
          <ShownCard design={design} />
          <MessageBefore design={design} />
        </>
      ) : design.model.message !== null || design.loading ? (
        <MessageBefore design={design} />
      ) : (design.body === null || design.onOpenPage) && design.evidence.length === 0 ? (
        <NothingBefore design={design} />
      ) : null}
      <OriginalContext design={design} />
    </>
  );
  const dots: CSSProperties = {
    backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
    backgroundSize: `${24 * (view?.scale ?? 1)}px ${24 * (view?.scale ?? 1)}px`,
    backgroundPosition: `${view?.x ?? 0}px ${view?.y ?? 0}px`,
  };

  return (
    <div
      ref={setViewport}
      data-board
      className="relative mx-4 mb-3 min-h-0 flex-1 cursor-grab touch-none overflow-clip rounded-xl border border-border bg-background"
      style={dots}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
    >
      <div
        ref={measure}
        className={cn(
          "absolute top-0 left-0 flex w-max items-center p-6",
          pictured ? "flex-col gap-12" : "gap-24",
          !view && "invisible",
        )}
        style={
          view
            ? {
                transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
                transformOrigin: "0 0",
              }
            : undefined
        }
        onFocus={(event) => reveal(event.target)}
      >
        {geometry ? (
          <svg
            aria-hidden
            className="pointer-events-none absolute top-0 left-0 overflow-visible"
            width={geometry.width}
            height={geometry.height}
          >
            {geometry.to.map((point) => {
              const { from } = geometry;
              const bend = pictured ? (point.y - from.y) / 2 : (point.x - from.x) / 2;
              const curve = pictured
                ? `${from.x} ${from.y + bend}, ${point.x} ${point.y - bend}`
                : `${from.x + bend} ${from.y}, ${point.x - bend} ${point.y}`;
              return (
                <path
                  key={`${point.x}:${point.y}`}
                  d={`M ${from.x} ${from.y} C ${curve}, ${point.x} ${point.y}`}
                  fill="none"
                  className="stroke-border"
                  strokeWidth={2}
                />
              );
            })}
          </svg>
        ) : null}
        <div
          data-board-left
          className={cn(
            "relative flex shrink-0 flex-col gap-3 rounded-xl border border-border bg-card p-4",
            pictured ? "w-144" : "w-97.5",
          )}
        >
          {left}
        </div>
        {/* Not positioned, so each card measures its place from the board itself. */}
        <div className={cn("flex shrink-0 flex-col gap-6", pictured && "items-center")}>
          {pictured ? (
            <div
              className="grid gap-4"
              style={{ gridTemplateColumns: `repeat(${columns}, 22.5rem)` }}
            >
              {design.model.options.map((option, index) => (
                <div key={option.value} data-board-card className="relative">
                  <OptionCard design={design} option={option} index={index} />
                </div>
              ))}
            </div>
          ) : (
            design.model.options.map((option, index) => (
              <div key={option.value} data-board-card className="relative w-144">
                <OptionCard design={design} option={option} index={index} />
              </div>
            ))
          )}
          {design.allowTyped ? (
            <div data-board-card={pictured ? undefined : true} className="relative w-144">
              <AnswerCard design={design} />
            </div>
          ) : null}
        </div>
      </div>
      <div className="absolute end-3 bottom-3 flex items-center gap-1 rounded-lg border border-border bg-background p-1">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`Zoom out`}
          disabled={!view || view.scale <= MIN_SCALE}
          onClick={() => zoom(1 / 1.2)}
        >
          <MinusIcon aria-hidden />
        </Button>
        <span className="w-10 text-center text-xs text-muted-foreground tabular-nums">
          <T>
            <Var>{Math.round((view?.scale ?? 1) * 100)}</Var>%
          </T>
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`Zoom in`}
          disabled={!view || view.scale >= MAX_SCALE}
          onClick={() => zoom(1.2)}
        >
          <PlusIcon aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={manual === null}
          onClick={() => setManual(null)}
        >
          <T>Fit all</T>
        </Button>
      </div>
    </div>
  );
}
