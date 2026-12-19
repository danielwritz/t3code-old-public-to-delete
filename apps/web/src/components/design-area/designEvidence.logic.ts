import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { markdownDestinationHostPath } from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { threadLinkRefs } from "@t3tools/shared/threadLinks";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import type { DesignCardLink, TurnEntry } from "./designArea.logic";

/** What a file shown beside a decision is, decided before any picture matching. */
export type EvidenceKind = "image" | "video" | "audio" | "report" | "note";

type FileEntry = Extract<TurnEntry, { kind: "file" }>;

/** One file the decision can be judged by. */
export interface DesignEvidence {
  /** Canonical source + revision: the same file is shown once. */
  readonly key: string;
  readonly kind: EvidenceKind;
  readonly name: string;
  readonly label: string;
  readonly role: "before" | "after" | null;
  readonly source:
    | { readonly _tag: "path"; readonly path: string }
    | { readonly _tag: "url"; readonly url: string }
    | { readonly _tag: "output-image"; readonly itemId: string; readonly index: number };
  /**
   * `shared`: the card links it or the tool already showed it, so it may load now. `candidate`:
   * a project-relative path a tool reported, loaded only on a deliberate click. `source-only`:
   * provenance or containment is unclear, so only its source is offered.
   */
  readonly trust: "shared" | "candidate" | "source-only";
}

const REPORT = /\.(?:html?|pdf)$/i;
const NOTE = /\.(?:md|markdown|txt)$/i;
const LOG = /\.(?:log|tmp|lock)$/i;
const EXTENSIONS = "png|jpe?g|webp|gif|mp4|webm|mov|m4v|mp3|wav|m4a|ogg|html?|pdf|md|txt";
/** `Saved: clips/garden.mp4` and the like: a labeled record that a file now exists. */
const OUTPUT_RECORD = new RegExp(
  String.raw`^\s*(?:saved|wrote|written|created|exported|rendered|output)(?:\s+(?:to|as))?\s*[:=]\s*` +
    String.raw`["'\`]?([^\s"'\`]+\.(?:${EXTENSIONS}))["'\`]?\s*$`,
  "i",
);
const READ_TOOL = /^(?:read|view|read_file|view_image|readfile)$/i;
const MAX_OUTPUT_SCAN = 16_384;
const MAX_FILES = 12;

export function evidenceKind(path: string): EvidenceKind | null {
  const media = mediaKindFromPath(path);
  if (media !== null) return media;
  if (REPORT.test(path)) return "report";
  if (NOTE.test(path)) return "note";
  return null;
}

const baseName = (path: string) => path.split(/[\\/]/).findLast((part) => part !== "") ?? path;

const normalizePath = (path: string) =>
  path
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/");

const isAbsolute = (path: string) => /^(?:\/|[a-z]:\/|~)/i.test(normalizePath(path));

/** A path a tool wrote inside its project: relative, with no way out of it. */
export function isSafeRelativePath(path: string): boolean {
  const normalized = normalizePath(path);
  return (
    normalized !== "" &&
    !isAbsolute(normalized) &&
    !/^[a-z][a-z\d+.-]*:/i.test(normalized) &&
    !normalized.split("/").some((part) => part === ".." || part === "~")
  );
}

/**
 * Whether two written paths name the same file. Absolute paths must match exactly; a relative path
 * may match the end of another path, segment by segment, since it was written from a folder.
 */
export function samePath(left: string, right: string): boolean {
  const a = normalizePath(left).toLowerCase();
  const b = normalizePath(right).toLowerCase();
  if (a === "" || b === "") return false;
  if (a === b) return true;
  if (isAbsolute(a) && isAbsolute(b)) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (isAbsolute(short)) return false;
  return long.endsWith(`/${short}`);
}

const roleOf = (text: string): DesignEvidence["role"] =>
  /\bbefore\b/i.test(text) ? "before" : /\bafter\b/i.test(text) ? "after" : null;

/** The files a completed, successful tool item reported, read from typed fields only. */
export function toolFileEntries(item: {
  readonly type: string;
  readonly id: string;
  readonly status?: string | undefined;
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
}): FileEntry[] {
  if (item.status !== "completed") return [];
  const entry = (source: string, role: FileEntry["role"], revision: string | null = null) =>
    ({ kind: "file", itemId: item.id, source, revision, role }) satisfies FileEntry;
  if (item.type === "dynamic_tool") {
    if (item.viewedImagePath) return [entry(item.viewedImagePath, "viewed")];
    const name = (item.toolName ?? "").split(/[.:/]/).at(-1) ?? "";
    const input = typeof item.input === "object" && item.input !== null ? item.input : {};
    const path =
      "file_path" in input && typeof input.file_path === "string"
        ? input.file_path
        : "path" in input && typeof input.path === "string"
          ? input.path
          : null;
    const read = READ_TOOL.test(name) && path !== null && evidenceKind(path) !== null;
    const images = item.outputOmitted ? [] : toolOutputImages(item.output);
    return [
      ...(read ? [entry(path, "read")] : []),
      ...images.map((_, index) => entry(`output-image:${item.id}:${index}`, "image", `${index}`)),
    ];
  }
  if (item.type === "file_change") {
    const changes =
      item.changes && item.changes.length > 0
        ? item.changes
        : item.fileName
          ? [{ operation: item.operation ?? "update", path: item.fileName }]
          : [];
    return changes.flatMap((change) =>
      /delete|remove/i.test(change.operation) || evidenceKind(change.path) === null
        ? []
        : [entry(change.path, "write")],
    );
  }
  if (item.type === "command_execution") {
    // The command text is never read: only labeled records in a successful command's output.
    if (item.outputOmitted || item.outputIndicatesFailure) return [];
    if (item.exitCode !== undefined && item.exitCode !== 0) return [];
    const output = typeof item.output === "string" ? item.output.slice(0, MAX_OUTPUT_SCAN) : "";
    return output.split(/\r?\n/).flatMap((line) => {
      const match = OUTPUT_RECORD.exec(line);
      return match && !LOG.test(match[1]!) ? [entry(match[1]!, "output")] : [];
    });
  }
  return [];
}

/** Keeps the newest mention of each file, at most a dozen, oldest first. */
export function capFileEntries<Entry extends TurnEntry>(entries: ReadonlyArray<Entry>): Entry[] {
  const seen = new Set<string>();
  const kept: Entry[] = [];
  let files = 0;
  for (const entry of entries.toReversed()) {
    if (entry.kind === "file") {
      const key = `${normalizePath(entry.source).toLowerCase()}\u0000${entry.revision ?? ""}`;
      if (seen.has(key) || files >= MAX_FILES) continue;
      seen.add(key);
      files += 1;
    }
    kept.push(entry);
  }
  return kept.toReversed();
}

const MARKDOWN_LINK = /!?\[([^\]]*)\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+"[^"\n]*")?\s*\)/g;
const BARE_PATH = new RegExp(
  String.raw`(?:^|[\s(\`"'])((?:[\w.~-]+[\\/])*[\w~-][\w.~-]*\.(?:${EXTENSIONS}))(?=$|[\s)\`"',;:!?]|\.(?:\s|$))`,
  "gim",
);

interface CardReference {
  readonly label: string;
  /** A host path, or null for a web URL. */
  readonly path: string | null;
  readonly url: string;
  /** Written as a link, so its file may load at once. */
  readonly linked: boolean;
}

const urlPath = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
};

const unwrap = (target: string) =>
  target.startsWith("<") && target.endsWith(">") ? target.slice(1, -1) : target;

/** Every file or page the card itself names: its links, links in its note, and named files. */
export function cardReferences(
  body: string | null,
  links: ReadonlyArray<DesignCardLink>,
): CardReference[] {
  const refs: CardReference[] = [];
  const add = (label: string, raw: string, linked: boolean) => {
    const target = unwrap(raw.trim());
    if (/^https?:/i.test(target)) {
      // A web page with no file of its own (an issue, a PR) is a link, not proof.
      if (evidenceKind(urlPath(target)) !== null) {
        refs.push({ label, path: null, url: target, linked });
      }
      return;
    }
    const path = /^file:/i.test(target) ? markdownDestinationHostPath(target) : target;
    if (path && evidenceKind(path) !== null) refs.push({ label, path, url: target, linked });
  };
  for (const link of links) add(link.label, link.url, true);
  if (body) {
    const withoutCode = body.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1\s*$/gm, "");
    for (const match of withoutCode.matchAll(MARKDOWN_LINK)) {
      add(match[1]!.trim() || baseName(unwrap(match[2]!)), match[2]!, true);
    }
    const plain = withoutCode.replace(MARKDOWN_LINK, " ");
    for (const match of plain.matchAll(BARE_PATH)) add(baseName(match[1]!), match[1]!, false);
  }
  return refs;
}

/** Thread links written in the card's note, which the link field cannot carry. */
export function cardThreadLinks(
  body: string | null,
  environmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  return body ? threadLinkRefs(body, environmentId).slice(0, 2) : [];
}

export interface BoundCardTurn {
  /** What the card's own step showed that the card can claim. */
  readonly entries: ReadonlyArray<TurnEntry>;
  /** Earlier text of the step the card did not claim, for an Original context disclosure. */
  readonly context: ReadonlyArray<string>;
  /** The card names proof, or shares its step, yet nothing in the step is bound to it. */
  readonly proofMissing: boolean;
}

const sourceOf = (entry: TurnEntry) =>
  entry.kind === "file" ? entry.source : entry.kind === "page" ? (entry.source ?? null) : null;

/**
 * Binds a durable card to its owner's step. A card that names its own proof, or shares the step
 * with other open waits, may claim only pages and files it names; everything else in the step
 * becomes context. A card alone in its step that names nothing keeps the step as before.
 */
export function bindCardTurn(
  entries: ReadonlyArray<TurnEntry>,
  card: {
    readonly body: string | null;
    readonly links: ReadonlyArray<DesignCardLink>;
    readonly sharedStep: boolean;
  },
): BoundCardTurn {
  const refs = cardReferences(card.body, card.links);
  const paths = refs.flatMap((ref) => (ref.path === null ? [] : [ref.path]));
  const bound = entries.filter((entry) => {
    const source = sourceOf(entry);
    return source !== null && paths.some((path) => samePath(source, path));
  });
  // Alone in its step, the step's page or files can only be this card's own.
  if (!card.sharedStep && bound.length === 0) {
    return { entries, context: [], proofMissing: false };
  }
  return {
    entries: bound,
    context: entries.flatMap((entry) => (entry.kind === "text" ? [entry.text] : [])),
    // A link the card carries is its own proof, shown in its link row or as a player.
    proofMissing: bound.length === 0 && !refs.some((ref) => ref.linked),
  };
}

/**
 * The files to show for a decision, shared ones first: the card's own linked media, then files
 * its step's tools reported. A card's link wins over a tool's mention of the same file.
 */
export function designEvidence(
  entries: ReadonlyArray<TurnEntry>,
  card: { readonly body: string | null; readonly links: ReadonlyArray<DesignCardLink> },
): DesignEvidence[] {
  const found: DesignEvidence[] = [];
  const seen = new Set<string>();
  const push = (evidence: DesignEvidence) => {
    if (seen.has(evidence.key)) return;
    seen.add(evidence.key);
    found.push(evidence);
  };
  for (const ref of cardReferences(card.body, card.links)) {
    if (!ref.linked) continue;
    const kind = evidenceKind(ref.path ?? ref.url);
    // Linked reports and notes stay in the card's link row: one copy of each link.
    if (kind === null || kind === "report" || kind === "note") continue;
    const name = baseName(ref.path ?? new URL(ref.url).pathname);
    push({
      key: `${normalizePath(ref.path ?? ref.url).toLowerCase()}\u0000`,
      kind,
      name,
      label: ref.label,
      role: roleOf(ref.label) ?? roleOf(name),
      source: ref.path === null ? { _tag: "url", url: ref.url } : { _tag: "path", path: ref.path },
      trust: "shared",
    });
  }
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    if (entry.role === "image") {
      const index = Number(entry.revision);
      push({
        key: `${entry.source}\u0000${entry.revision}`,
        kind: "image",
        name: entry.source,
        label: "",
        role: null,
        source: { _tag: "output-image", itemId: entry.itemId, index },
        trust: "shared",
      });
      continue;
    }
    const kind = evidenceKind(entry.source);
    if (kind === null) continue;
    const name = baseName(entry.source);
    const key = `${normalizePath(entry.source).toLowerCase()}\u0000${entry.revision ?? ""}`;
    if (
      found.some((each) => each.source._tag === "path" && samePath(each.source.path, entry.source))
    )
      continue;
    push({
      key,
      kind,
      name,
      label: name,
      role: roleOf(name),
      source: { _tag: "path", path: entry.source },
      trust:
        entry.role === "viewed"
          ? "shared"
          : isSafeRelativePath(entry.source)
            ? "candidate"
            : "source-only",
    });
  }
  return found;
}

const subjectOf = (evidence: DesignEvidence) =>
  (evidence.label || evidence.name)
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, "")
    .replace(/\b(?:before|after)\b/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export interface EvidenceView {
  /** At most two players, in the author's order. */
  readonly lead: ReadonlyArray<DesignEvidence>;
  /** One before/after pair of the same kind and subject. */
  readonly pair: readonly [before: DesignEvidence, after: DesignEvidence] | null;
  /** Everything else, behind More evidence. */
  readonly more: ReadonlyArray<DesignEvidence>;
}

/** Keeps the view small: two lead players and one matched comparison; the rest wait. */
export function evidenceView(evidence: ReadonlyArray<DesignEvidence>): EvidenceView {
  let pair: EvidenceView["pair"] = null;
  for (const before of evidence) {
    if (before.role !== "before" || before.trust === "source-only") continue;
    const after = evidence.find(
      (each) =>
        each.role === "after" &&
        each.kind === before.kind &&
        each.trust !== "source-only" &&
        subjectOf(each) === subjectOf(before),
    );
    if (after) {
      pair = [before, after];
      break;
    }
  }
  const paired = new Set(pair?.map((each) => each.key) ?? []);
  const rest = evidence.filter((each) => !paired.has(each.key));
  const playable = rest.filter(
    (each) => (each.kind === "video" || each.kind === "audio") && each.trust === "shared",
  );
  const lead = playable.slice(0, 2);
  const leadKeys = new Set(lead.map((each) => each.key));
  const images = rest.filter((each) => each.kind === "image" && each.trust === "shared");
  // A lone image sits beside the players when there is room; candidates always wait.
  const shownImages = lead.length + (pair ? 1 : 0) < 2 ? images.slice(0, 2 - lead.length) : [];
  const shownKeys = new Set([...leadKeys, ...shownImages.map((each) => each.key)]);
  return {
    lead: [...lead, ...shownImages],
    pair,
    more: rest.filter((each) => !shownKeys.has(each.key)),
  };
}

const VISIBLE_LIMIT = 420;
const LINE_LIMIT = 6;
const PARAGRAPH_LIMIT = 3;
const BRIEF_LIMIT = 280;
const WARNING =
  /^\s*(?:[-*+>]\s+)?(?:\*\*|__)?(?:⚠️?|warning\b|caution\b|important\b|danger\b|heads up\b|do not\b|don't\b|never\b)/i;
const ROLLBACK = /\broll ?back\b/i;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const HEADING = /^\s*#{1,6}\s/;

/** The note's prose, and what drafts, quotes and code hold: those never make a note long. */
function splitProse(body: string) {
  const prose: string[] = [];
  const rest: string[] = [];
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (open && open[1]!.startsWith(fence)) fence = null;
      rest.push(line);
      continue;
    }
    if (open) {
      fence = open[1]!;
      continue;
    }
    if (/^ {0,3}>/.test(line)) rest.push(line);
    else prose.push(line);
  }
  return { prose, rest };
}

const plainText = (line: string) =>
  line
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/, "")
    .trim();

export interface NoteBrief {
  /** Whole sentences that say the action and scope. */
  readonly lead: string;
  /** Rollbacks first, then warning lines, kept whole above the fold. */
  readonly warnings: ReadonlyArray<string>;
  /** The note's own links, as markdown, so none is hidden behind the fold. */
  readonly links: ReadonlyArray<string>;
}

const LINK = /(?<!!)\[[^\]]+\]\(\s*(?:<[^>\n]+>|[^\s)]+)(?:\s+"[^"\n]*")?\s*\)/g;
const HAS_LINK = new RegExp(LINK.source);
const SENTENCE = /[\s\S]*?[.!?]+["')\]]*(?=\s|$)/g;
/** A sentence, or a paragraph's last words when they end without a full stop. */
const PIECE = /\S[\s\S]*?(?:[.!?]+["')\]]*(?=\s|$)|$)/g;
const MAX_WARNINGS = 3;

/**
 * Every rollback the prose gives, each kept whole: a list item or a line that opens with it as
 * written, otherwise the sentence that holds it. Null when one cannot be shown whole above the
 * fold, so the note shows in full instead.
 */
function rollbacksOf(paragraphs: ReadonlyArray<string>, rest: ReadonlyArray<string>) {
  if (rest.some((line) => ROLLBACK.test(line))) return null;
  const kept: string[] = [];
  for (const part of paragraphs) {
    // A list item or heading starts a block; other lines run on, as a wrapped sentence does.
    const blocks: string[][] = [];
    for (const line of part.split("\n")) {
      if (blocks.length === 0 || LIST_ITEM.test(line) || HEADING.test(line)) blocks.push([line]);
      else blocks.at(-1)!.push(line);
    }
    for (const lines of blocks) {
      const block = lines.join("\n");
      if (!ROLLBACK.test(block)) continue;
      if (HEADING.test(block) || HAS_LINK.test(block)) return null;
      const plain = lines.map(plainText).join(" ");
      const whole =
        LIST_ITEM.test(block) || WARNING.test(block) || /^(?:\S+\s+)?roll ?back\b/i.test(plain);
      kept.push(
        ...(whole ? [plain] : (plain.match(PIECE) ?? []).filter((piece) => ROLLBACK.test(piece))),
      );
    }
  }
  // A rollback that ends on a colon points at text the brief would leave out.
  if (kept.length > MAX_WARNINGS || kept.some((piece) => piece.trim().endsWith(":"))) return null;
  return kept.map((piece) => piece.trim());
}

/**
 * A dense note's first two complete sentences, its warnings, its rollback and its links; null for
 * a note short enough to show whole. A sentence is never cut, and drafts, quotes and code never
 * count.
 */
export function noteBrief(body: string | null): NoteBrief | null {
  if (!body?.trim()) return null;
  const { prose, rest } = splitProse(body);
  const nonblank = prose.filter((line) => line.trim() !== "");
  const visible = nonblank.map(plainText).join(" ").length;
  const paragraphs = prose
    .join("\n")
    .split(/\n\s*\n/)
    .filter((part) => part.trim() !== "");
  if (
    visible <= VISIBLE_LIMIT &&
    nonblank.length <= LINE_LIMIT &&
    paragraphs.length < PARAGRAPH_LIMIT
  ) {
    return null;
  }
  const rollbacks = rollbacksOf(paragraphs, rest);
  if (rollbacks === null) return null;
  const shownElsewhere = (text: string) => rollbacks.some((rollback) => rollback.includes(text));
  const warnings = [
    ...rollbacks,
    ...nonblank
      .filter((line) => WARNING.test(line))
      .map(plainText)
      .filter((line) => !shownElsewhere(line)),
  ].slice(0, MAX_WARNINGS);
  // Headings, warnings and link lines say no action of their own.
  const sentences = paragraphs.flatMap((part) => {
    const text = part
      .split(/\n/)
      .filter((line) => !HEADING.test(line) && !WARNING.test(line) && !HAS_LINK.test(line))
      .map(plainText)
      .join(" ")
      .trim();
    return (text.match(SENTENCE) ?? [])
      .map((sentence) => sentence.trim())
      .filter((sentence) => !ROLLBACK.test(sentence) && !shownElsewhere(sentence));
  });
  let lead = "";
  for (const sentence of sentences.slice(0, 2)) {
    const next = `${lead} ${sentence}`.trim();
    if (next.length > BRIEF_LIMIT) break;
    lead = next;
  }
  // With no whole sentence that fits, a brief would hide the note's point: show it whole.
  if (lead === "") return null;
  const links = [...new Set(nonblank.flatMap((line) => line.match(LINK) ?? []))];
  return { lead, warnings, links };
}
