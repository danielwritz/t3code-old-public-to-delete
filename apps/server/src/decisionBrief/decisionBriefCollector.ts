import {
  DECISION_BRIEF_LIMITS,
  DECISION_BRIEF_VERSION,
  sanitizeSpanText,
  validateDecisionBrief,
  validateSelectorReply,
  type DecisionBriefKeyFact,
  type DecisionBriefMediaItem,
  type DecisionBriefMediaKind,
  type DecisionBriefOptionStake,
  type DecisionBriefPairRole,
  type DecisionBriefSourceRef,
  type DecisionBriefV1,
  type ValidateDecisionBriefResult,
} from "@t3tools/contracts";

import {
  COLLECTOR_MAX_FILES,
  COLLECTOR_MAX_ITEMS,
  COLLECTOR_MAX_MESSAGES,
  COLLECTOR_MAX_REPORT_FILE_BYTES,
  COLLECTOR_MAX_TEXT_BYTES,
  type CollectedDecisionBundle,
  type CollectedOptionSlot,
  type CollectedSpan,
  type DecisionBriefCandidateItem,
  type DecisionBriefFileStat,
  type DecisionBriefSnapshot,
  type VerifiedManifestMedia,
} from "./decisionBriefSchema.ts";

export interface PathContainmentOptions {
  /** Optional realpath resolver to detect escaping symlinks or junctions. */
  readonly realpath?: (canonicalPath: string) => Promise<string | null> | string | null;
  /** Optional stat hook to check regular file + hardlink count + file revision. */
  readonly stat?: (
    canonicalPath: string,
  ) => Promise<DecisionBriefFileStat | null> | DecisionBriefFileStat | null;
}

export interface CollectorOptions extends PathContainmentOptions {
  /** Bounded inert text reader for verified `.html` / `.htm` / `.md` reports (max 2 KiB per file). */
  readonly readReportFile?: (
    canonicalPath: string,
    maxBytes: number,
  ) => Promise<string | null> | string | null;
}

export type PathContainmentResult =
  | {
      readonly ok: true;
      readonly canonicalPath: string;
      readonly kind: DecisionBriefMediaKind;
      readonly extension: string;
      readonly basename: string;
      readonly revision: string;
    }
  | { readonly ok: false; readonly reason: string };

export type CollectDecisionEvidenceResult =
  | { readonly ok: true; readonly bundle: CollectedDecisionBundle }
  | { readonly ok: false; readonly reason: string };

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_SEPARATOR_RE = /%(?:2f|5c|2e|00|25)/i;
const WINDOWS_DRIVE_PREFIX_RE = /^([A-Za-z]):([\\/])/;
const WINDOWS_DRIVE_NO_SLASH_RE = /^[A-Za-z]:(?![\\/])/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const EXTENSION_TO_KIND: Readonly<Record<string, DecisionBriefMediaKind>> = {
  ".mp4": "video",
  ".mp3": "audio",
  ".wav": "audio",
  ".png": "image",
  ".webp": "image",
  ".html": "report",
  ".htm": "report",
  ".md": "report",
};

interface ParsedCanonicalPath {
  readonly flavor: "win32" | "posix";
  readonly root: string; // e.g. "d:" (lowercase) or "/"
  readonly segments: readonly string[];
  readonly canonical: string;
}

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = UTF8_ENCODER.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  // Walk back to avoid splitting a multi-byte UTF-8 sequence.
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return UTF8_DECODER.decode(bytes.subarray(0, end));
}

function hasUnsafeRawPathSyntax(rawPath: string): string | null {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return "path must be a non-empty string";
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    return "path contains control characters or NUL";
  }
  if (rawPath.startsWith("~")) {
    return "home expansion (~) is forbidden";
  }
  if (ENCODED_SEPARATOR_RE.test(rawPath)) {
    return "encoded separators or dots are forbidden";
  }
  if (
    rawPath.startsWith("\\\\") ||
    rawPath.startsWith("//") ||
    rawPath.startsWith("\\?") ||
    rawPath.startsWith("\\.")
  ) {
    return "UNC, network, and device paths are forbidden";
  }
  if (WINDOWS_DRIVE_NO_SLASH_RE.test(rawPath)) {
    return "drive-relative paths are forbidden";
  }
  // Reject alternate data streams and stray colons anywhere outside a valid Windows drive letter.
  const colonStart = WINDOWS_DRIVE_PREFIX_RE.test(rawPath) ? 2 : 0;
  if (rawPath.indexOf(":", colonStart) !== -1) {
    return "alternate data streams or colons are forbidden";
  }
  if (rawPath.startsWith("\\")) {
    return "root-relative backslash paths are forbidden";
  }

  const rawSegments = rawPath.split(/[\\/]+/);
  for (const segment of rawSegments) {
    if (segment === "..") {
      return "parent traversal (..) is forbidden";
    }
    if (segment.length > 0 && WINDOWS_RESERVED_DEVICE_RE.test(segment)) {
      return `reserved device segment is forbidden: ${segment}`;
    }
  }
  return null;
}

function parseAbsoluteCanonicalPath(absPath: string): ParsedCanonicalPath | null {
  const driveMatch = WINDOWS_DRIVE_PREFIX_RE.exec(absPath);
  if (driveMatch !== null) {
    const drive = driveMatch[1]!.toLowerCase();
    const rest = absPath.slice(2);
    const segments = rest.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== ".");
    if (segments.some((seg) => seg === "..")) return null;
    const canonical = `${drive.toUpperCase()}:/${segments.join("/")}`;
    return { flavor: "win32", root: `${drive}:`, segments, canonical };
  }
  if (absPath.startsWith("/")) {
    if (absPath.startsWith("//")) return null;
    const segments = absPath.split("/").filter((seg) => seg.length > 0 && seg !== ".");
    if (segments.some((seg) => seg === "..")) return null;
    const canonical = `/${segments.join("/")}`;
    return { flavor: "posix", root: "/", segments, canonical };
  }
  return null;
}

function isContainedBySegments(candidate: ParsedCanonicalPath, root: ParsedCanonicalPath): boolean {
  if (candidate.flavor !== root.flavor || candidate.root !== root.root) return false;
  // Candidate must be strictly inside root (not the root directory itself).
  if (candidate.segments.length <= root.segments.length) return false;
  for (let i = 0; i < root.segments.length; i++) {
    const rootSeg = root.segments[i]!;
    const candSeg = candidate.segments[i]!;
    if (candidate.flavor === "win32") {
      if (rootSeg.toLowerCase() !== candSeg.toLowerCase()) return false;
    } else if (rootSeg !== candSeg) {
      return false;
    }
  }
  return true;
}

function joinRootAndRelative(
  root: ParsedCanonicalPath,
  relPath: string,
): ParsedCanonicalPath | null {
  const relSegments = relPath.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== ".");
  if (relSegments.length === 0 || relSegments.some((seg) => seg === "..")) {
    return null;
  }
  const segments = [...root.segments, ...relSegments];
  const canonical =
    root.flavor === "win32"
      ? `${root.root.toUpperCase()}/${segments.join("/")}`
      : `/${segments.join("/")}`;
  return { flavor: root.flavor, root: root.root, segments, canonical };
}

function extractExtensionAndBasename(parsed: ParsedCanonicalPath): {
  readonly basename: string;
  readonly extension: string;
} {
  const basename = parsed.segments[parsed.segments.length - 1] ?? "";
  const dot = basename.lastIndexOf(".");
  const extension = dot > 0 ? basename.slice(dot).toLowerCase() : "";
  return { basename, extension };
}

export async function validateAndResolveArtifactPath(
  rawPath: string,
  approvedRoots: ReadonlyArray<string>,
  options?: PathContainmentOptions,
): Promise<PathContainmentResult> {
  const syntaxError = hasUnsafeRawPathSyntax(rawPath);
  if (syntaxError !== null) {
    return { ok: false, reason: syntaxError };
  }
  if (approvedRoots.length === 0) {
    return { ok: false, reason: "no approved roots configured" };
  }

  const parsedRoots: ParsedCanonicalPath[] = [];
  for (const rawRoot of approvedRoots) {
    if (hasUnsafeRawPathSyntax(rawRoot) !== null) continue;
    const parsed = parseAbsoluteCanonicalPath(rawRoot);
    if (parsed !== null) parsedRoots.push(parsed);
  }
  if (parsedRoots.length === 0) {
    return { ok: false, reason: "no valid approved roots configured" };
  }

  // Resolve candidate path against approved roots.
  const absCandidate = parseAbsoluteCanonicalPath(rawPath);
  const candidates: ParsedCanonicalPath[] = [];
  if (absCandidate !== null) {
    if (parsedRoots.some((root) => isContainedBySegments(absCandidate, root))) {
      candidates.push(absCandidate);
    } else {
      return { ok: false, reason: "path is outside approved roots" };
    }
  } else {
    for (const root of parsedRoots) {
      const joined = joinRootAndRelative(root, rawPath);
      if (joined !== null) candidates.push(joined);
    }
  }

  if (candidates.length === 0) {
    return { ok: false, reason: "path could not be resolved under approved roots" };
  }

  for (const candidate of candidates) {
    let resolvedParsed = candidate;
    if (options?.realpath !== undefined) {
      const real = await options.realpath(candidate.canonical);
      if (real === null) continue;
      if (hasUnsafeRawPathSyntax(real) !== null) {
        return { ok: false, reason: "canonicalized realpath failed safety checks" };
      }
      const parsedReal = parseAbsoluteCanonicalPath(real);
      if (parsedReal === null) {
        return { ok: false, reason: "canonicalized realpath is invalid" };
      }
      if (!parsedRoots.some((root) => isContainedBySegments(parsedReal, root))) {
        return { ok: false, reason: "canonicalized realpath escapes approved roots" };
      }
      resolvedParsed = parsedReal;
    }

    const { basename, extension } = extractExtensionAndBasename(resolvedParsed);
    const kind = EXTENSION_TO_KIND[extension];
    if (kind === undefined) {
      return { ok: false, reason: `disallowed file extension: ${extension || "(none)"}` };
    }

    let revision = "r1";
    if (options?.stat !== undefined) {
      const st = await options.stat(resolvedParsed.canonical);
      if (st === null) continue;
      if (!st.isFile) {
        return { ok: false, reason: "path is not a regular file" };
      }
      if (st.nlink !== undefined && st.nlink > 1) {
        return { ok: false, reason: "ambiguous hard link rejected" };
      }
      if (st.revision !== undefined && st.revision.trim().length > 0) {
        revision = st.revision;
      }
    }

    return {
      ok: true,
      canonicalPath: resolvedParsed.canonical,
      kind,
      extension,
      basename,
      revision,
    };
  }

  return { ok: false, reason: "file not found under approved roots" };
}

export function stripHtmlToInertText(rawHtml: string): string {
  return rawHtml
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function firstCleanSentence(text: string, maxChars: number): string {
  const sanitized = sanitizeSpanText(text, { maxLength: maxChars * 2 });
  if (sanitized.length === 0) return "";
  const match = /^(.+?[.!?])(?:\s+|$)/.exec(sanitized);
  const sentence = match !== null ? match[1]! : sanitized;
  return sanitizeSpanText(sentence, { maxLength: maxChars });
}

export async function collectDecisionEvidence(
  snapshot: DecisionBriefSnapshot,
  options?: CollectorOptions,
): Promise<CollectDecisionEvidenceResult> {
  if (!snapshot.authorized) {
    return { ok: false, reason: "unauthorized" };
  }

  const sources: Record<string, DecisionBriefSourceRef> = {};
  const headlineSpans: CollectedSpan[] = [];
  const scopeSpans: CollectedSpan[] = [];
  const factSpans: CollectedSpan[] = [];
  const mediaManifest: VerifiedManifestMedia[] = [];
  const seenCanonicalFiles = new Set<string>();
  const pathToArtifactId = new Map<string, string>();

  let sourceCounter = 0;
  let factCounter = 0;
  let scopeCounter = 0;
  let fileCounter = 0;
  let itemCount = 0;
  let messageCount = 0;
  let textBytes = 0;
  let truncated = false;
  let rejectedPaths = 0;
  let childHopFollowed = false;

  const nextSourceId = () => `s${++sourceCounter}`;

  const tryConsumeText = (rawText: string, maxChars: number): string | null => {
    const clean = sanitizeSpanText(rawText, {
      maxLength: maxChars,
      replacePath: (raw) => pathToArtifactId.get(raw) ?? "[path]",
    });
    if (clean.length === 0) return null;
    const needed = utf8ByteLength(clean);
    if (textBytes + needed > COLLECTOR_MAX_TEXT_BYTES) {
      const remaining = COLLECTOR_MAX_TEXT_BYTES - textBytes;
      if (remaining < 16) {
        truncated = true;
        return null;
      }
      const trimmed = sanitizeSpanText(sliceUtf8Bytes(clean, remaining), { maxLength: maxChars });
      if (trimmed.length === 0) {
        truncated = true;
        return null;
      }
      textBytes += utf8ByteLength(trimmed);
      truncated = true;
      return trimmed;
    }
    textBytes += needed;
    return clean;
  };

  const tryRegisterFile = async (input: {
    readonly rawPath: string;
    readonly item: string;
    readonly field: string;
    readonly label?: string;
    readonly pair?: string;
    readonly role?: DecisionBriefPairRole;
    readonly revision?: string;
    readonly lines?: readonly [number, number];
    readonly threadId?: string;
  }): Promise<VerifiedManifestMedia | null> => {
    if (mediaManifest.length >= COLLECTOR_MAX_FILES) {
      truncated = true;
      return null;
    }
    const checked = await validateAndResolveArtifactPath(
      input.rawPath,
      snapshot.approvedRoots,
      options,
    );
    if (!checked.ok) {
      rejectedPaths += 1;
      return null;
    }
    const effectiveRevision = input.revision ?? checked.revision;
    const dedupeKey = `${checked.canonicalPath}\u0000${effectiveRevision}`;
    if (seenCanonicalFiles.has(dedupeKey)) {
      return null;
    }
    seenCanonicalFiles.add(dedupeKey);

    const artifactPrefix =
      checked.kind === "video"
        ? "v"
        : checked.kind === "audio"
          ? "a"
          : checked.kind === "image"
            ? "p"
            : "r";
    const artifactId = `${artifactPrefix}${++fileCounter}`;
    pathToArtifactId.set(input.rawPath, `[artifact:${artifactId}]`);
    pathToArtifactId.set(checked.canonicalPath, `[artifact:${artifactId}]`);

    const sourceId = nextSourceId();
    sources[sourceId] = {
      item: input.item,
      field: input.field,
      ...(input.lines !== undefined ? { lines: input.lines } : {}),
      file: artifactId,
      revision: effectiveRevision,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    };

    const labelText = sanitizeSpanText(input.label ?? checked.basename, {
      maxLength: DECISION_BRIEF_LIMITS.maxMediaLabelChars,
    });
    const mediaEntry: VerifiedManifestMedia = {
      artifactId,
      kind: checked.kind,
      label: labelText.length > 0 ? labelText : artifactId,
      sourceId,
      canonicalPath: checked.canonicalPath,
      revision: effectiveRevision,
      ...(input.pair !== undefined && input.role !== undefined
        ? { pair: input.pair, role: input.role }
        : {}),
    };
    mediaManifest.push(mediaEntry);

    // For verified report or markdown files, optionally read up to 2 KiB of inert visible text.
    if (checked.kind === "report" && options?.readReportFile !== undefined) {
      const rawReport = await options.readReportFile(
        checked.canonicalPath,
        COLLECTOR_MAX_REPORT_FILE_BYTES,
      );
      if (typeof rawReport === "string" && rawReport.length > 0) {
        const cappedRaw = sliceUtf8Bytes(rawReport, COLLECTOR_MAX_REPORT_FILE_BYTES);
        const inert =
          checked.extension === ".html" || checked.extension === ".htm"
            ? stripHtmlToInertText(cappedRaw)
            : cappedRaw;
        const factText = tryConsumeText(inert, DECISION_BRIEF_LIMITS.maxFactTextChars);
        if (factText !== null) {
          factSpans.push({
            id: `f${++factCounter}`,
            text: factText,
            sourceId,
          });
        }
      }
    }

    return mediaEntry;
  };

  // 1. Card question (headline) & body (scope).
  const headlineText = tryConsumeText(
    snapshot.card.question,
    DECISION_BRIEF_LIMITS.maxHeadlineChars,
  );
  if (headlineText === null) {
    return { ok: false, reason: "card question is empty after sanitization" };
  }
  const headlineSourceId = nextSourceId();
  sources[headlineSourceId] = { item: snapshot.card.itemId, field: "question" };
  headlineSpans.push({ id: "h1", text: headlineText, sourceId: headlineSourceId });

  if (snapshot.card.body !== undefined && snapshot.card.body.trim().length > 0) {
    const scopeSentence = firstCleanSentence(
      snapshot.card.body,
      DECISION_BRIEF_LIMITS.maxSummaryChars,
    );
    const boundedScope =
      scopeSentence.length > 0
        ? tryConsumeText(scopeSentence, DECISION_BRIEF_LIMITS.maxSummaryChars)
        : null;
    if (boundedScope !== null && boundedScope !== headlineText) {
      const scopeSourceId = nextSourceId();
      sources[scopeSourceId] = { item: snapshot.card.itemId, field: "body" };
      scopeSpans.push({ id: `sc${++scopeCounter}`, text: boundedScope, sourceId: scopeSourceId });
    }
  }

  // 2. Card options in exact original order.
  const optionSlots: CollectedOptionSlot[] = [];
  for (let i = 0; i < snapshot.card.options.length; i++) {
    const opt = snapshot.card.options[i]!;
    const spans: CollectedSpan[] = [];
    if (opt.description !== undefined && opt.description.trim().length > 0) {
      const cleanDesc = tryConsumeText(opt.description, DECISION_BRIEF_LIMITS.maxStakeTextChars);
      if (cleanDesc !== null) {
        const srcId = nextSourceId();
        sources[srcId] = { item: snapshot.card.itemId, field: `options[${i}].description` };
        spans.push({ id: `o${i}_1`, text: cleanDesc, sourceId: srcId });
      }
    }
    optionSlots.push({
      index: i,
      label: opt.label.trim(),
      spans,
    });
  }

  // 3. Explicit card links first.
  for (const link of snapshot.card.links ?? []) {
    await tryRegisterFile({
      rawPath: link.path,
      item: snapshot.card.itemId,
      field: "links",
      ...(link.label !== undefined ? { label: link.label } : {}),
      ...(link.pair !== undefined && link.role !== undefined
        ? { pair: link.pair, role: link.role }
        : {}),
      ...(link.revision !== undefined ? { revision: link.revision } : {}),
    });
  }

  // Helper to collect bounded items and messages for parent or 1-hop named child.
  const ingestItems = async (
    items: ReadonlyArray<DecisionBriefCandidateItem>,
    threadId?: string,
  ): Promise<void> => {
    for (const item of items) {
      if (itemCount >= COLLECTOR_MAX_ITEMS) {
        truncated = true;
        break;
      }
      // Never ingest raw shell commands, diffs, or reasoning items.
      if (item.type === "reasoning" || item.type === "diff") {
        continue;
      }
      if (item.status !== undefined && item.status !== "completed") {
        continue;
      }
      itemCount += 1;

      if (item.path !== undefined) {
        await tryRegisterFile({
          rawPath: item.path,
          item: item.id,
          field: "input.file_path",
          ...(item.label !== undefined ? { label: item.label } : {}),
          ...(item.pair !== undefined && item.role !== undefined
            ? { pair: item.pair, role: item.role }
            : {}),
          ...(item.revision !== undefined ? { revision: item.revision } : {}),
          ...(threadId !== undefined ? { threadId } : {}),
        });
      }

      if (item.outputOmitted === true) {
        continue;
      }

      if (item.outputLines !== undefined) {
        for (const entry of item.outputLines) {
          if (entry.line < 1 || !Number.isInteger(entry.line)) continue;
          const cleanLine = tryConsumeText(entry.text, DECISION_BRIEF_LIMITS.maxFactTextChars);
          if (cleanLine === null) continue;
          const srcId = nextSourceId();
          sources[srcId] = {
            item: item.id,
            field: "output",
            lines: [entry.line, entry.line],
            ...(threadId !== undefined ? { threadId } : {}),
          };
          factSpans.push({ id: `f${++factCounter}`, text: cleanLine, sourceId: srcId });
        }
      } else if (item.summary !== undefined) {
        const cleanSummary = tryConsumeText(item.summary, DECISION_BRIEF_LIMITS.maxFactTextChars);
        if (cleanSummary !== null) {
          const srcId = nextSourceId();
          sources[srcId] = {
            item: item.id,
            field: "summary",
            ...(threadId !== undefined ? { threadId } : {}),
          };
          factSpans.push({ id: `f${++factCounter}`, text: cleanSummary, sourceId: srcId });
        }
      }
    }
  };

  const ingestMessages = (
    messages: ReadonlyArray<{
      readonly id: string;
      readonly role: "user" | "assistant";
      readonly text: string;
      readonly isDraft?: boolean;
    }>,
    threadId?: string,
  ): void => {
    for (const msg of messages) {
      if (messageCount >= COLLECTOR_MAX_MESSAGES) {
        truncated = true;
        break;
      }
      // Exclude sendable drafts from entering the composer.
      if (msg.isDraft === true) continue;
      messageCount += 1;
      const sentence = firstCleanSentence(msg.text, DECISION_BRIEF_LIMITS.maxSummaryChars);
      const bounded =
        sentence.length > 0
          ? tryConsumeText(sentence, DECISION_BRIEF_LIMITS.maxSummaryChars)
          : null;
      if (bounded === null || bounded === headlineText) continue;
      const srcId = nextSourceId();
      sources[srcId] = {
        item: msg.id,
        field: "message.text",
        ...(threadId !== undefined ? { threadId } : {}),
      };
      scopeSpans.push({ id: `sc${++scopeCounter}`, text: bounded, sourceId: srcId });
    }
  };

  // 4. Parent step items & recent messages.
  await ingestItems(snapshot.items ?? []);
  ingestMessages(snapshot.messages ?? []);

  // 5. One-hop explicitly named child ONLY (same env, same project, both threads authorized, ask-time cutoff).
  const child = snapshot.namedChild;
  if (
    child !== undefined &&
    child !== null &&
    child.environmentId === snapshot.environmentId &&
    child.sameProject &&
    child.readerAuthorized &&
    child.parentAuthorized
  ) {
    const withinAskCutoff =
      snapshot.askedAt === undefined ||
      child.publishedResult?.createdAt === undefined ||
      child.publishedResult.createdAt <= snapshot.askedAt;

    if (withinAskCutoff) {
      childHopFollowed = true;
      if (child.namedArtifactPath !== undefined) {
        await tryRegisterFile({
          rawPath: child.namedArtifactPath,
          item: child.publishedResult?.id ?? `child:${child.threadId}`,
          field: "child.artifact",
          ...(child.namedArtifactLabel !== undefined ? { label: child.namedArtifactLabel } : {}),
          ...(child.namedArtifactRevision !== undefined
            ? { revision: child.namedArtifactRevision }
            : {}),
          threadId: child.threadId,
        });
      }
      if (child.publishedResult !== undefined) {
        if (child.publishedResult.path !== undefined) {
          await tryRegisterFile({
            rawPath: child.publishedResult.path,
            item: child.publishedResult.id,
            field: "publishedResult.path",
            ...(child.publishedResult.label !== undefined
              ? { label: child.publishedResult.label }
              : {}),
            ...(child.publishedResult.revision !== undefined
              ? { revision: child.publishedResult.revision }
              : {}),
            threadId: child.threadId,
          });
        }
        if (child.publishedResult.text !== undefined) {
          const cleanPub = tryConsumeText(
            child.publishedResult.text,
            DECISION_BRIEF_LIMITS.maxFactTextChars,
          );
          if (cleanPub !== null) {
            const srcId = nextSourceId();
            sources[srcId] = {
              item: child.publishedResult.id,
              field: "publishedResult.text",
              threadId: child.threadId,
            };
            factSpans.push({ id: `f${++factCounter}`, text: cleanPub, sourceId: srcId });
          }
        }
      }
      // Note: deliberately NEVER traverse child.childLinks (strict 1-hop bound).
      await ingestItems(child.items ?? [], child.threadId);
      ingestMessages(child.messages ?? [], child.threadId);
    }
  }

  const slots = {
    headlineIds: headlineSpans.map((s) => s.id),
    scopeIds: scopeSpans.map((s) => s.id),
    factIds: factSpans.map((s) => s.id),
    mediaIds: mediaManifest.map((m) => m.artifactId),
    stakeOptionIds: optionSlots.map((o) => o.spans.map((s) => s.id)),
  };

  return {
    ok: true,
    bundle: {
      environmentId: snapshot.environmentId,
      decisionKey: snapshot.decisionKey,
      revision: snapshot.revision,
      clickOnly: snapshot.clickOnly === true,
      headlineSpans,
      scopeSpans,
      factSpans,
      mediaManifest,
      optionSlots,
      sources,
      slots,
      stats: {
        itemCount,
        messageCount,
        fileCount: mediaManifest.length,
        textBytes,
        truncated,
        rejectedPaths,
        childHopFollowed,
      },
    },
  };
}

function normalizeCompletePairs(
  entries: ReadonlyArray<VerifiedManifestMedia>,
): DecisionBriefMediaItem[] {
  const rolesByPair = new Map<string, Set<DecisionBriefPairRole>>();
  const duplicatePairs = new Set<string>();
  for (const entry of entries) {
    if (entry.pair === undefined || entry.role === undefined) continue;
    let roles = rolesByPair.get(entry.pair);
    if (!roles) {
      roles = new Set();
      rolesByPair.set(entry.pair, roles);
    }
    if (roles.has(entry.role)) {
      duplicatePairs.add(entry.pair);
    }
    roles.add(entry.role);
  }

  return entries.map((entry) => {
    const pairValid =
      entry.pair !== undefined &&
      entry.role !== undefined &&
      !duplicatePairs.has(entry.pair) &&
      rolesByPair.get(entry.pair)?.has("before") === true &&
      rolesByPair.get(entry.pair)?.has("after") === true;
    return {
      artifactId: entry.artifactId,
      kind: entry.kind,
      label: entry.label,
      source: entry.sourceId,
      ...(pairValid && entry.pair !== undefined && entry.role !== undefined
        ? { pair: entry.pair, role: entry.role }
        : {}),
    };
  });
}

export function buildDeterministicBrief(
  bundle: CollectedDecisionBundle,
): ValidateDecisionBriefResult {
  const headline = bundle.headlineSpans[0];
  if (headline === undefined) {
    return { ok: false, reason: "no headline span available" };
  }
  const scope = bundle.scopeSpans[0];
  const keyFacts: DecisionBriefKeyFact[] = bundle.factSpans
    .slice(0, DECISION_BRIEF_LIMITS.maxKeyFacts)
    .map((span) => ({ text: span.text, source: span.sourceId }));
  const media = normalizeCompletePairs(bundle.mediaManifest);
  const optionStakes: DecisionBriefOptionStake[] = bundle.optionSlots.map((slot) => {
    const first = slot.spans[0];
    if (first === undefined) {
      return { index: slot.index, label: slot.label, text: null };
    }
    return {
      index: slot.index,
      label: slot.label,
      text: first.text,
      source: first.sourceId,
    };
  });

  const candidate: DecisionBriefV1 = {
    version: DECISION_BRIEF_VERSION,
    decisionKey: bundle.decisionKey,
    revision: bundle.revision,
    headline: headline.text,
    ...(scope !== undefined ? { summary: scope.text } : {}),
    keyFacts,
    media,
    optionStakes,
    sourceTrace: {
      headline: [headline.sourceId],
      ...(scope !== undefined ? { summary: [scope.sourceId] } : {}),
      sources: bundle.sources,
    },
  };

  return validateDecisionBrief(candidate, {
    expectedOptions: bundle.optionSlots.map((slot) => slot.label),
  });
}

export function renderBriefFromSelection(
  bundle: CollectedDecisionBundle,
  rawReply: unknown,
): ValidateDecisionBriefResult {
  const parsed = validateSelectorReply(rawReply, bundle.slots);
  if (!parsed.ok) return parsed;
  const { reply } = parsed;

  const headlineMap = new Map(bundle.headlineSpans.map((s) => [s.id, s]));
  const scopeMap = new Map(bundle.scopeSpans.map((s) => [s.id, s]));
  const factMap = new Map(bundle.factSpans.map((s) => [s.id, s]));
  const mediaMap = new Map(bundle.mediaManifest.map((m) => [m.artifactId, m]));

  const headline = headlineMap.get(reply.headlineId);
  if (headline === undefined) {
    return { ok: false, reason: "selected headlineId missing from bundle" };
  }
  const scope = reply.scopeId !== null ? scopeMap.get(reply.scopeId) : undefined;
  const keyFacts: DecisionBriefKeyFact[] = [];
  for (const id of reply.factIds) {
    const span = factMap.get(id);
    if (span !== undefined) {
      keyFacts.push({ text: span.text, source: span.sourceId });
    }
  }
  const selectedMediaEntries: VerifiedManifestMedia[] = [];
  for (const id of reply.mediaIds) {
    const entry = mediaMap.get(id);
    if (entry !== undefined) {
      selectedMediaEntries.push(entry);
    }
  }
  const media = normalizeCompletePairs(selectedMediaEntries);

  const optionStakes: DecisionBriefOptionStake[] = bundle.optionSlots.map((slot, i) => {
    const chosenId = reply.stakeIds[i] ?? null;
    if (chosenId === null) {
      return { index: slot.index, label: slot.label, text: null };
    }
    const span = slot.spans.find((s) => s.id === chosenId);
    if (span === undefined) {
      return { index: slot.index, label: slot.label, text: null };
    }
    return {
      index: slot.index,
      label: slot.label,
      text: span.text,
      source: span.sourceId,
    };
  });

  const candidate: DecisionBriefV1 = {
    version: DECISION_BRIEF_VERSION,
    decisionKey: bundle.decisionKey,
    revision: bundle.revision,
    headline: headline.text,
    ...(scope !== undefined ? { summary: scope.text } : {}),
    keyFacts,
    media,
    optionStakes,
    sourceTrace: {
      headline: [headline.sourceId],
      ...(scope !== undefined ? { summary: [scope.sourceId] } : {}),
      sources: bundle.sources,
    },
  };

  return validateDecisionBrief(candidate, {
    expectedOptions: bundle.optionSlots.map((slot) => slot.label),
  });
}
