import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import type { AssetResource, ScopedThreadRef } from "@t3tools/contracts";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import {
  classifyMarkdownImageSource,
  markdownDestinationHostPath,
  type MarkdownImageSource,
} from "@t3tools/shared/markdownLinks";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import {
  extractScreenSightRefs,
  findScreenSightRefInTexts,
  type ParsedScreenSightRef,
} from "../chat/screenSightRef.logic";
import { capFileEntries, toolFileEntries } from "./designEvidence.logic";

type PictureSource = Exclude<MarkdownImageSource, { readonly _tag: "Blocked" }>;

export interface DesignPicture {
  readonly alt: string;
  readonly source: PictureSource;
}

export interface DesignOption {
  /** What answering with this option sends, as the option list would. */
  readonly value: string;
  readonly name: string;
  readonly suggested: boolean;
  readonly description: string | null;
  readonly picture: DesignPicture | null;
  /** Text from the option's own preview, such as a draft. Markdown. */
  readonly text: string | null;
}

/** What every layout of the design area shows for one question. */
export interface DesignModel {
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<DesignOption>;
  /** The message that came in, from a block quote in the text before the question. */
  readonly received: string | null;
  /** The only plain fenced block that follows that quote. */
  readonly draft: string | null;
  /** Pictures that belong to no option. */
  readonly shown: ReadonlyArray<DesignPicture>;
  /** The whole text the model was read from. */
  readonly message: string | null;
}

interface DesignQuestion {
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description?: string | undefined;
    readonly value?: string | undefined;
    readonly preview?: string | undefined;
  }>;
}

/** What the thread showed in the question's turn, before the question. */
export type TurnEntry =
  | { readonly kind: "text"; readonly text: string }
  /** `source` is the file the page was rendered from, when the tool named one. */
  | { readonly kind: "page"; readonly page: HtmlRenderReference; readonly source?: string }
  /** A file a completed tool of the step read, wrote or reported, by its typed fields only. */
  | {
      readonly kind: "file";
      readonly itemId: string;
      readonly source: string;
      readonly revision: string | null;
      readonly role: "viewed" | "read" | "write" | "output" | "image";
    }
  /** The turn worked in this browser tab; null names the thread's active tab. */
  | { readonly kind: "browser"; readonly tabId: string | null }
  /** The turn originated from a Screen Sight v2 capture in the owning thread. */
  | {
      readonly kind: "screen-sight";
      readonly ref: ParsedScreenSightRef;
      readonly messageId: string | null;
    };

interface TurnRow {
  readonly item: {
    readonly type: string;
    readonly id: string;
    readonly runId: string | null;
    readonly status?: string | undefined;
    readonly requestId?: string | undefined;
    readonly messageId?: string | undefined;
    readonly text?: string | undefined;
    readonly toolName?: string | null | undefined;
    readonly input?: unknown;
    readonly output?: unknown;
    readonly outputOmitted?: boolean | undefined;
    readonly viewedImagePath?: string | undefined;
    readonly fileName?: string | undefined;
    readonly operation?: string | undefined;
    readonly changes?:
      | ReadonlyArray<{ readonly operation: string; readonly path: string }>
      | undefined;
    readonly exitCode?: number | undefined;
    readonly outputIndicatesFailure?: boolean | undefined;
  };
}

/** Tools that change what the browser shows, so pictures shown before them are out of date. */
const PAGE_CHANGES = new Set(["preview_open", "preview_navigate", "preview_act", "preview_dialog"]);
const BROWSER_TOOLS = new Set([...PAGE_CHANGES, "preview_snapshot", "preview_evaluate"]);

const pathOf = (input: unknown) =>
  typeof input === "object" &&
  input !== null &&
  "path" in input &&
  typeof input.path === "string" &&
  input.path.trim() !== ""
    ? input.path.trim()
    : undefined;

const tabIdOf = (input: unknown) =>
  typeof input === "object" &&
  input !== null &&
  "tabId" in input &&
  typeof input.tabId === "string" &&
  input.tabId.trim() !== ""
    ? input.tabId
    : null;

/**
 * The question's step up to the question, oldest first: its turn since the last earlier question
 * there and the last change to the browser. What came before those belongs to a finished step,
 * except the browser tab the turn last worked in, which stays open across steps.
 */
export function turnBefore(
  rows: ReadonlyArray<TurnRow>,
  requestId: string,
  textOf: (itemId: string) => string | null,
): TurnEntry[] {
  const asked = rows.findIndex(
    ({ item }) => item.type === "user_input_request" && item.requestId === requestId,
  );
  const runId = rows[asked]?.item.runId ?? null;
  if (runId === null) return [];
  let entries: TurnEntry[] = [];
  for (const { item } of rows.slice(0, asked)) {
    if (item.runId !== runId) continue;
    if (item.type === "user_input_request") {
      entries = entries.filter(
        (entry) => entry.kind === "browser" || entry.kind === "screen-sight",
      );
      continue;
    }
    if (item.type === "user_message") {
      if (item.text) {
        const extracted = extractScreenSightRefs(item.text);
        const latestRef = extracted.refs.at(-1);
        if (latestRef) {
          entries = entries.filter((entry) => entry.kind !== "screen-sight");
          entries.push({
            kind: "screen-sight",
            ref: latestRef,
            messageId: item.messageId ?? null,
          });
        }
      }
      continue;
    }
    if (item.type === "assistant_message") {
      const text = textOf(item.id);
      if (text?.trim()) entries.push({ kind: "text", text });
      continue;
    }
    if (item.type === "file_change" || item.type === "command_execution") {
      entries.push(...toolFileEntries(item));
      continue;
    }
    if (item.type !== "dynamic_tool") continue;
    const toolId = resolveT3McpToolId(item.toolName) ?? "";
    if (PAGE_CHANGES.has(toolId)) {
      entries = entries.filter(
        (entry) => entry.kind === "screen-sight" || entry.kind === "page" || entry.kind === "file",
      );
    }
    if (BROWSER_TOOLS.has(toolId)) {
      entries = entries.filter((entry) => entry.kind !== "browser");
      entries.push({ kind: "browser", tabId: tabIdOf(item.input) });
    }
    if (item.status !== "completed") continue;
    const tool = { toolName: item.toolName, output: item.output };
    const sent = sentMessageFromToolItem(tool);
    const page = sent === undefined ? htmlRenderFromToolItem(tool) : undefined;
    if (sent !== undefined) entries.push({ kind: "text", text: sent });
    else if (page !== undefined) {
      entries = entries.filter((entry) => entry.kind !== "page");
      const source = pathOf(item.input);
      entries.push(source === undefined ? { kind: "page", page } : { kind: "page", page, source });
    } else entries.push(...toolFileEntries(item));
  }
  return capFileEntries(entries);
}

export function sameTurnEntries(left: ReadonlyArray<TurnEntry>, right: ReadonlyArray<TurnEntry>) {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index];
      if (entry.kind === "text") return other?.kind === "text" && other.text === entry.text;
      if (entry.kind === "page") {
        return (
          other?.kind === "page" &&
          other.page.attachmentId === entry.page.attachmentId &&
          other.source === entry.source
        );
      }
      if (entry.kind === "file") {
        return (
          other?.kind === "file" &&
          other.itemId === entry.itemId &&
          other.source === entry.source &&
          other.revision === entry.revision &&
          other.role === entry.role
        );
      }
      if (entry.kind === "screen-sight") {
        return (
          other?.kind === "screen-sight" &&
          other.messageId === entry.messageId &&
          other.ref.refId === entry.ref.refId &&
          other.ref.windowTitle === entry.ref.windowTitle &&
          other.ref.cursorLabel === entry.ref.cursorLabel &&
          other.ref.durationLabel === entry.ref.durationLabel &&
          other.ref.keyframeCount === entry.ref.keyframeCount
        );
      }
      return other?.kind === "browser" && other.tabId === entry.tabId;
    })
  );
}

/**
 * Resolves the Screen Sight origin for a Design Area question or decision card from the owning
 * turn's user message, assistant text, or card body; returns null when none is referenced.
 */
export function designScreenSightOrigin(
  entries: ReadonlyArray<TurnEntry>,
  body?: string | null,
): ParsedScreenSightRef | null {
  const fromTurn = entries.findLast(
    (entry): entry is Extract<TurnEntry, { kind: "screen-sight" }> => entry.kind === "screen-sight",
  )?.ref;
  const fromBody = body ? findScreenSightRefInTexts([body]) : null;
  if (fromBody) {
    if (fromTurn && fromTurn.refId === fromBody.refId) {
      return {
        refId: fromBody.refId,
        windowTitle: fromBody.windowTitle ?? fromTurn.windowTitle,
        monitorLabel: fromBody.monitorLabel ?? fromTurn.monitorLabel,
        durationLabel: fromBody.durationLabel ?? fromTurn.durationLabel,
        keyframeCount: fromBody.keyframeCount ?? fromTurn.keyframeCount,
        hasClipHint: fromBody.hasClipHint || fromTurn.hasClipHint,
        cursorLabel: fromBody.cursorLabel ?? fromTurn.cursorLabel,
      };
    }
    return fromBody;
  }
  if (fromTurn) return fromTurn;
  return findScreenSightRefInTexts(
    entries.flatMap((entry) => (entry.kind === "text" ? [entry.text] : [])),
  );
}

interface ArrowKey {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
}

/** Where Left or Right moves among the shown items, wrapping as the full-size view does. */
export function arrowStep(event: ArrowKey, at: number, count: number): number | null {
  if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || count < 2) return null;
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  return step === 0 ? null : (at + step + count) % count;
}

// Claude marks its pick with "(Recommended)" at the end of the label.
const RECOMMENDED = /\s*\(recommended\)\s*$/i;
const IMAGE = /!\[([^\]]*)\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+"[^"\n]*")?\s*\)/g;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const ATX = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const BOLD_LINE = /^ {0,3}(?:[-*+]\s+|\d+[.)]\s+)?(\*\*|__)(.+?)\1(.*)$/;
const PLAIN_FENCES = new Set(["", "text", "txt", "email", "markdown", "md"]);

interface Heading {
  readonly words: ReadonlyArray<string>;
  /** 1–6 for `#` headings; a bold line ranks below all of them. */
  readonly level: number;
}

interface FoundPicture extends DesignPicture {
  /** The nearest heading or bold line above, as an index into the message's headings. */
  readonly heading: number;
}

interface ReadMessage {
  readonly headings: ReadonlyArray<Heading>;
  readonly pictures: ReadonlyArray<FoundPicture>;
  readonly received: string | null;
  readonly draft: string | null;
}

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);

const startsWith = (whole: ReadonlyArray<string>, part: ReadonlyArray<string>) =>
  part.length > 0 && part.length <= whole.length && part.every((word, at) => whole[at] === word);

const endsWith = (whole: ReadonlyArray<string>, part: ReadonlyArray<string>) =>
  startsWith(whole.slice(whole.length - part.length), part);

const withoutCode = (line: string) => line.replace(/`[^`]*`/g, "");

function picturesIn(line: string, heading: number): FoundPicture[] {
  return Array.from(withoutCode(line).matchAll(IMAGE)).flatMap((match) => {
    const source = classifyMarkdownImageSource(match[2]);
    return source._tag === "Blocked" ? [] : [{ alt: match[1]!.trim(), source, heading }];
  });
}

type Block =
  | { readonly kind: "quote"; readonly text: string }
  | { readonly kind: "fence"; readonly plain: boolean; readonly text: string };

/** Headings, pictures and the last quote followed by a plain fenced block, read from structure. */
function readMessage(text: string): ReadMessage {
  const headings: Heading[] = [];
  const pictures: FoundPicture[] = [];
  const blocks: Block[] = [];
  let fence: { mark: string; plain: boolean; lines: string[] } | null = null;
  let quote: string[] = [];
  const endQuote = () => {
    if (quote.length > 0) blocks.push({ kind: "quote", text: quote.join("\n").trim() });
    quote = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const close = FENCE_OPEN.exec(line);
      if (close && close[2]!.trim() === "" && close[1]!.startsWith(fence.mark)) {
        blocks.push({ kind: "fence", plain: fence.plain, text: fence.lines.join("\n") });
        fence = null;
      } else {
        fence.lines.push(line);
      }
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      endQuote();
      const info = open[2]!.trim().split(/\s+/)[0]!.toLowerCase();
      fence = { mark: open[1]!, plain: PLAIN_FENCES.has(info), lines: [] };
      continue;
    }
    const quoted = QUOTE.exec(line);
    if (quoted) {
      quote.push(quoted[1]!);
      pictures.push(...picturesIn(quoted[1]!, headings.length - 1));
      continue;
    }
    endQuote();
    const atx = ATX.exec(line);
    const bold = atx ? null : BOLD_LINE.exec(withoutCode(line));
    if (atx) {
      headings.push({ words: words(atx[2]!), level: atx[1]!.length });
    } else if (bold) {
      headings.push({ words: words(`${bold[2]} ${bold[3]}`), level: 7 });
    }
    pictures.push(...picturesIn(line, headings.length - 1));
  }
  endQuote();
  if (fence) blocks.push({ kind: "fence", plain: fence.plain, text: fence.lines.join("\n") });

  let received: string | null = null;
  let draft: string | null = null;
  for (const [at, block] of blocks.entries()) {
    if (block.kind !== "quote" || !block.text) continue;
    const fences = blocks.slice(at + 1).filter((later) => later.kind === "fence");
    if (fences[0]?.plain && fences[0].text.trim()) {
      received = block.text;
      // With several drafts, none of them is the draft.
      draft = fences.filter((later) => later.plain).length === 1 ? fences[0].text : null;
    }
  }
  return { headings, pictures, received, draft };
}

/** An option's own preview: one picture, text, or both. */
function readPreview(preview: string | undefined) {
  const text = preview?.trim();
  if (!text) return { picture: null, text: null };
  const found = picturesIn(text, -1);
  const matches = Array.from(withoutCode(text).matchAll(IMAGE));
  if (found.length !== 1 || matches.length !== 1) return { picture: null, text };
  const rest = text.replace(matches[0]![0], "").trim();
  return { picture: { alt: found[0]!.alt, source: found[0]!.source }, text: rest || null };
}

const sourceKey = (source: PictureSource) =>
  source._tag === "Direct" ? source.uri : `file:${source.path}`;

/** In a set of questions, the pictures under the heading named for this one, if there is one. */
function scopeFor(read: ReadMessage, header: string, inSet: boolean) {
  const name = words(header);
  const start = inSet ? read.headings.findIndex((heading) => startsWith(heading.words, name)) : -1;
  if (start === -1) return read.pictures;
  const level = read.headings[start]!.level;
  const after = read.headings.findIndex((heading, at) => at > start && heading.level <= level);
  const end = after === -1 ? read.headings.length : after;
  return read.pictures.filter((picture) => picture.heading >= start && picture.heading < end);
}

const contains = (whole: ReadonlyArray<string>, part: ReadonlyArray<string>) =>
  whole.some((_, at) => startsWith(whole.slice(at), part));

const JOINS = new Set(["and", "or", "vs", "versus", "beside", "with", "next", "to", "option"]);

/** Whether a text about one option also names another, such as "Lamp A next to Lamp B". */
function namesAnother(
  text: ReadonlyArray<string>,
  label: ReadonlyArray<string>,
  others: ReadonlyArray<ReadonlyArray<string>>,
) {
  return others.some((other) => {
    if (other.length === 0 || contains(label, other)) return false;
    // "a" is also a word, so a one-letter name counts only when it is joined to this one.
    if (other.length > 1 || other[0]!.length > 1) return contains(text, other);
    const joined = text.filter((word) => !JOINS.has(word));
    return (
      joined.length < text.length &&
      (contains(joined, [...label, ...other]) || contains(joined, [...other, ...label]))
    );
  });
}

/**
 * The pictures each option names, or null when any pairing is unclear: an option that names
 * more than one picture, or a picture that more than one option names. An alt text names its own
 * picture. A heading only stands above one, and a last picture may be about all options, so
 * headings count only when each option with a heading has a picture, and at least two do.
 */
function pairPictures(
  options: ReadonlyArray<{ readonly name: string; readonly picture: DesignPicture | null }>,
  pictures: ReadonlyArray<FoundPicture>,
  read: ReadMessage,
): Map<number, number> | null {
  const labels = options.map((option) => words(option.name));
  const about = (text: ReadonlyArray<string>, at: number) =>
    !namesAnother(
      text,
      labels[at]!,
      labels.filter((_, other) => other !== at),
    );
  const alts = pictures.map((picture) => words(picture.alt.replace(RECOMMENDED, "")));
  const byAlt = options.map((_, at) =>
    alts.flatMap((alt, index) => (endsWith(alt, labels[at]!) && about(alt, at) ? [index] : [])),
  );
  const headed = options.map((_, at) =>
    read.headings.flatMap((heading, index) =>
      startsWith(heading.words, labels[at]!) && about(heading.words, at) ? [index] : [],
    ),
  );
  const claimed = new Set(byAlt.flat());
  const either = options.map((_, at) =>
    byAlt[at]!.length > 0
      ? byAlt[at]!
      : pictures.flatMap((picture, index) =>
          headed[at]!.includes(picture.heading) && !claimed.has(index) ? [index] : [],
        ),
  );
  const headingsCount =
    either.filter((named) => named.length > 0).length > 1 &&
    options.every((option, at) => option.picture || !headed[at]!.length || either[at]!.length > 0);

  const pairs = new Map<number, number>();
  const taken = new Set<number>();
  for (const [at, option] of options.entries()) {
    if (option.picture) continue;
    const named = (headingsCount ? either : byAlt)[at]!;
    if (named.length === 0) continue;
    if (named.length > 1 || taken.has(named[0]!)) return null;
    taken.add(named[0]!);
    pairs.set(at, named[0]!);
  }
  return pairs;
}

/**
 * One question with what it needs to be judged. Each option's own preview comes first. Otherwise
 * the newest text of the turn that has pictures or a draft, else the newest text, fills in the
 * rest, by structure and exact names only.
 */
export function designModel(
  question: DesignQuestion,
  texts: ReadonlyArray<string>,
  inSet: boolean,
): DesignModel {
  const base = question.options.map((option) => {
    const preview = readPreview(option.preview);
    const description = option.description?.trim();
    return {
      value: option.value ?? option.label,
      name: option.label.replace(RECOMMENDED, "") || option.label,
      suggested: RECOMMENDED.test(option.label),
      description: description && description !== option.label ? description : null,
      picture: preview.picture,
      text: preview.text,
    };
  });
  const reads = texts.map((text) => ({ text, read: readMessage(text) }));
  const chosen =
    reads.findLast(({ read }) => read.pictures.length > 0 || read.received !== null) ??
    reads.at(-1);
  if (!chosen) {
    return {
      header: question.header,
      question: question.question,
      options: base,
      received: null,
      draft: null,
      shown: [],
      message: null,
    };
  }
  const { read } = chosen;
  const own = new Set(
    base.flatMap((option) => (option.picture ? [sourceKey(option.picture.source)] : [])),
  );
  const seen = new Set<string>();
  const pictures = scopeFor(read, question.header, inSet).filter((picture) => {
    const key = sourceKey(picture.source);
    if (own.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const pairs = pairPictures(base, pictures, read) ?? new Map<number, number>();
  const paired = new Set(pairs.values());
  const picture = (index: number) => {
    const { alt, source } = pictures[index]!;
    return { alt, source };
  };
  return {
    header: question.header,
    question: question.question,
    options: base.map((option, at) => {
      const index = pairs.get(at);
      return index === undefined ? option : { ...option, picture: picture(index) };
    }),
    received: read.received,
    draft: read.draft,
    shown: pictures.flatMap((_, index) => (paired.has(index) ? [] : [picture(index)])),
    message: chosen.text,
  };
}

type DesignLayout = "side" | "big" | "board";
/** What fills the design area: a layout of the options, the page, or the asking thread's browser. */
export type DesignView = DesignLayout | "page" | "browser";

/**
 * Views the switch offers and the one shown. Page-only reviews (no pictures, mail quote, or option
 * drafts) offer only `page` so the switch stays hidden; Board requires separate pictures beside a page.
 */
export function designViews(input: {
  readonly page: boolean;
  readonly browser?: boolean;
  readonly pictures: boolean;
  readonly received?: boolean;
  readonly optionText?: boolean;
  /** Playable clips or sounds shown beside the choices. */
  readonly media?: boolean;
  readonly narrow: boolean;
  readonly saved: DesignLayout;
  readonly picked: DesignView | null;
}) {
  const browser = input.browser ?? false;
  const received = input.received ?? false;
  const optionText = input.optionText ?? false;
  const media = input.media ?? false;
  const hasNonPageCompare = input.pictures || received || optionText || media;
  // With nothing to compare, the layouts all look alike, so none is offered and none is saved.
  const layouts: DesignLayout[] =
    input.page && !hasNonPageCompare
      ? []
      : !hasNonPageCompare
        ? ["side"]
        : input.narrow
          ? ["side"]
          : input.page && !input.pictures
            ? ["side", "big"]
            : ["side", "big", "board"];
  const offered: DesignView[] = input.page ? ["page", ...layouts] : layouts;
  const canShow = (view: DesignView) => (view === "browser" ? browser : offered.includes(view));
  const shown: DesignView =
    input.picked !== null && canShow(input.picked)
      ? input.picked
      : input.page
        ? "page"
        : browser && !input.pictures && !received
          ? "browser"
          : layouts.includes(input.saved)
            ? input.saved
            : "side";
  return { offered, shown };
}

/** A link carried by a decision card, shown under its question. */
export interface DesignCardLink {
  readonly label: string;
  readonly url: string;
}

type ClassifiedCardLink =
  | { readonly kind: "web"; readonly url: string }
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "blocked" };

/** Decoded host path of a `file:` URL, or null for any other scheme or malformed URI. */
export function fileUrlHostPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!/^file:/i.test(trimmed)) return null;
  const path = markdownDestinationHostPath(trimmed);
  return path && path.length > 0 ? path : null;
}

/** Classifies a decision card link into web (`http(s)`), local `file:`, or blocked. */
export function classifyCardLink(rawUrl: string): ClassifiedCardLink {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { kind: "blocked" };
  if (/^file:/i.test(trimmed)) {
    const path = fileUrlHostPath(trimmed);
    return path === null ? { kind: "blocked" } : { kind: "file", path };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return { kind: "web", url: parsed.href };
    }
  } catch {
    return { kind: "blocked" };
  }
  return { kind: "blocked" };
}

type OpenCardFileResult = "browser" | "editor" | "interrupted" | "unsupported";

interface OpenCardFileDeps {
  readonly createAssetUrl: (
    resource: AssetResource,
  ) => Promise<
    | { readonly _tag: "Success"; readonly value: { readonly relativeUrl: string } }
    | { readonly _tag: "Interrupted" }
    | { readonly _tag: "Failure"; readonly cause: unknown }
  >;
  readonly httpBaseUrl: string | null;
  readonly thread: ScopedThreadRef | null;
  readonly openInBrowser: (url: string) => Promise<void>;
  readonly openInEditor: ((path: string) => Promise<boolean>) | null;
}

/**
 * Opens a `file:` link using the server's existing asset endpoint (without widening what it serves).
 * Falls back to the preferred editor, or reports `"unsupported"` so callers show a plain notice.
 */
export async function openCardFileLink(
  path: string,
  deps: OpenCardFileDeps,
): Promise<OpenCardFileResult> {
  if (deps.httpBaseUrl !== null && deps.thread !== null) {
    const resource: AssetResource = {
      _tag: "media-file",
      threadId: deps.thread.threadId,
      path,
    };
    try {
      const result = await deps.createAssetUrl(resource);
      if (result._tag === "Interrupted") return "interrupted";
      if (result._tag === "Success") {
        const assetUrl = resolveAssetUrl(deps.httpBaseUrl, result.value.relativeUrl);
        if (assetUrl !== null) {
          await deps.openInBrowser(assetUrl);
          return "browser";
        }
      }
    } catch {
      // Fall through to editor fallback or user-visible error toast.
    }
  }
  if (deps.openInEditor !== null) {
    try {
      if (await deps.openInEditor(path)) return "editor";
    } catch {
      // Fall through to user-visible error toast.
    }
  }
  return "unsupported";
}

const CARD_MARK = "\u0000card";

/**
 * The same step for a card asked from outside the thread, such as a workflow decision card:
 * the last turn that started by `askedAt`, including the rest of that same `runId` (for example an
 * `html_render` call finishing seconds after a non-blocking decision card) until a later
 * `user_input_request` or subsequent run begins.
 */
type TimedRow = TurnRow & { readonly item: { readonly startedAt: DateTime.Utc | null } };

function stepAt(rows: ReadonlyArray<TimedRow>, askedAt: number) {
  const later = rows.findIndex(
    ({ item }) => item.startedAt !== null && DateTime.toEpochMillis(item.startedAt) > askedAt,
  );
  const before = later === -1 ? rows : rows.slice(0, later);
  const runId = before.findLast(({ item }) => item.runId !== null)?.item.runId ?? null;
  return { later, before, runId };
}

/**
 * Whether another open card asked from the same owner landed in the same run step: then the step's
 * page or files belong to no card in particular.
 */
export function sharesStep(
  rows: ReadonlyArray<TimedRow>,
  askedAt: number,
  others: ReadonlyArray<number>,
): boolean {
  const { runId } = stepAt(rows, askedAt);
  return runId !== null && others.some((other) => stepAt(rows, other).runId === runId);
}

export function turnBeforeAt(
  rows: ReadonlyArray<TimedRow>,
  askedAt: number,
  textOf: (itemId: string) => string | null,
): TurnEntry[] {
  const { later, before, runId } = stepAt(rows, askedAt);
  if (runId === null) return [];
  const sameRunAfter: Array<TurnRow> = [];
  if (later !== -1) {
    for (let index = later; index < rows.length; index += 1) {
      const row = rows[index]!;
      if (row.item.runId !== null && row.item.runId !== runId) break;
      if (row.item.runId === runId && row.item.type === "user_input_request") break;
      if (row.item.runId === runId) sameRunAfter.push(row);
    }
  }
  // The card stands at the end of its owning run step so the turn reads as a question's does.
  const card = { item: { type: "user_input_request", id: CARD_MARK, runId, requestId: CARD_MARK } };
  return turnBefore([...before, ...sameRunAfter, card], CARD_MARK, textOf);
}
