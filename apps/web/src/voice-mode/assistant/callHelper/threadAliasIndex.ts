// oxlint-disable t3code/no-untranslated-copy -- model-facing and internal spoken-reference resolver
// Pure deterministic alias extraction and spoken-reference resolution over open threads and waiting Tasks cards.
// Designed for zero-LLM local navigation (<0.2 s) and Call Helper {open} / {open-task} resolution.

export interface AliasIndexEntry {
  readonly kind: "thread" | "task";
  /** Stable unique identifier (threadId for threads, cardKey for tasks). */
  readonly id: string;
  readonly threadId?: string | null | undefined;
  readonly cardKey?: string | null | undefined;
  readonly title: string;
  readonly ownerTitle?: string | null | undefined;
  readonly project?: string | null | undefined;
  readonly state?: string | undefined;
  /** Optional semantic tags or curated aliases (for example from server contextCurator). */
  readonly aliases?: ReadonlyArray<string> | undefined;
  /** Optional short plain-English summary for fallback topic resolution. */
  readonly summary?: string | undefined;
  /** True when the entry is blocked or waiting on the user. */
  readonly waiting?: boolean | undefined;
  readonly archived?: boolean | undefined;
  readonly settled?: boolean | undefined;
  readonly clickOnly?: boolean | undefined;
  readonly urgent?: boolean | undefined;
  readonly blockingCount?: number | undefined;
}

export interface AliasIndexThreadInput {
  readonly threadId: string;
  readonly title: string;
  readonly project?: string | null | undefined;
  readonly state?: string | undefined;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly summary?: string | undefined;
  readonly waiting?: boolean | undefined;
  readonly archived?: boolean | undefined;
  readonly settled?: boolean | undefined;
}

export interface AliasIndexCardInput {
  readonly cardKey: string;
  readonly title: string;
  readonly ownerThreadId?: string | null | undefined;
  readonly ownerTitle?: string | null | undefined;
  readonly project?: string | null | undefined;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly summary?: string | undefined;
  readonly clickOnly?: boolean | undefined;
  readonly urgent?: boolean | undefined;
  readonly blockingCount?: number | undefined;
}

export interface ThreadAliasIndexInput {
  readonly threads?: ReadonlyArray<AliasIndexThreadInput> | undefined;
  readonly cards?: ReadonlyArray<AliasIndexCardInput> | undefined;
  readonly entries?: ReadonlyArray<AliasIndexEntry> | undefined;
}

export interface ExtractedRefNumber {
  readonly kind: "pr" | "issue" | "number";
  readonly value: string;
}

export type AliasMatchReason =
  | "exact-title"
  | "ref-number"
  | "title-phrase"
  | "alias-phrase"
  | "blocker-project"
  | "title-tokens"
  | "alias-tokens"
  | "project"
  | "fuzzy"
  | "summary";

export interface SpokenTargetCandidate {
  readonly entry: AliasIndexEntry;
  readonly threadId: string | null;
  readonly cardKey: string | null;
  readonly confidence: number;
  readonly matchedBy: AliasMatchReason;
}

export type SpokenTargetResolution =
  | {
      readonly kind: "match";
      readonly entry: AliasIndexEntry;
      readonly threadId: string | null;
      readonly cardKey: string | null;
      readonly confidence: number;
      readonly matchedBy: AliasMatchReason;
    }
  | {
      readonly kind: "ambiguous";
      readonly candidates: ReadonlyArray<SpokenTargetCandidate>;
      readonly reason: string;
    }
  | {
      readonly kind: "none";
      readonly reason: string;
    };

export interface ResolveSpokenTargetOptions {
  /** Minimum confidence in [0, 1] required to return a match (default 0.72). */
  readonly minConfidence?: number | undefined;
  /** Minimum gap between #1 and #2 distinct targets before treating as ambiguous (default 0.08). */
  readonly ambiguityMargin?: number | undefined;
  /** When true and a thread has a single waiting task card, prefer returning the task card. */
  readonly preferTasks?: boolean | undefined;
  /** Restrict resolution strictly to threads or strictly to waiting tasks. */
  readonly filterKind?: "thread" | "task" | undefined;
  /** Include archived entries (default false). */
  readonly includeArchived?: boolean | undefined;
  /** Include settled threads (default false). */
  readonly includeSettled?: boolean | undefined;
}

export interface IndexedAliasRecord {
  readonly entry: AliasIndexEntry;
  readonly cleanTitle: string;
  readonly coreTitle: string;
  readonly normalizedTitle: string;
  readonly normalizedCoreTitle: string;
  readonly titleTokens: ReadonlyArray<string>;
  readonly titleStems: ReadonlyArray<string>;
  readonly projectPhrase: string;
  readonly projectTokens: ReadonlyArray<string>;
  readonly ownerPhrase: string;
  readonly ownerTokens: ReadonlyArray<string>;
  readonly aliasPhrases: ReadonlyArray<string>;
  readonly aliasTokens: ReadonlyArray<string>;
  readonly summaryTokens: ReadonlyArray<string>;
  readonly refs: ReadonlyArray<ExtractedRefNumber>;
  readonly waiting: boolean;
  readonly generatedAliases: ReadonlyArray<string>;
}

export interface ThreadAliasIndex {
  readonly records: ReadonlyArray<IndexedAliasRecord>;
  readonly resolve: (
    utterance: string,
    options?: ResolveSpokenTargetOptions,
  ) => SpokenTargetResolution;
  readonly aliasesFor: (id: string) => ReadonlyArray<string>;
}

const DEFAULT_MIN_CONFIDENCE = 0.72;
const DEFAULT_AMBIGUITY_MARGIN = 0.08;

// Strip pictographic emojis, variation selectors, zero-width joiners, and decorative list glyphs.
const EMOJI_AND_SYMBOLS_RE =
  /[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D\u20E3\u2022\u25AA\u25AB\u25B8\u25B9\u2605\u2606\u2713\u2714\u2715\u2716\u2717\u2718]+/gu;

const NEGATED_QUERY_RE =
  /^\s*(?:(?:no|nope|nah|actually|wait)[,\s]+)?(?:don['’]?t|do\s+not|never|not)\b|\bnever\s*mind\b/i;

const LEADING_NAV_RE =
  /^(?:(?:ok|okay|hey|please|just|now|so|and|can\s+you|could\s+you|would\s+you)\s+)*(?:(?:take|bring|send|put)\s+(?:me|us)\s+(?:over\s+)?(?:to|on|in)|(?:go|switch|jump|head|navigate)\s+(?:over\s+)?to|(?:open|show|pull|bring)(?:\s+(?:me|us))?(?:\s+up)?|look\s+at|check(?:\s+on)?|find|see)\s+/i;

const BLOCKER_QUERY_RE =
  /\b(?:what(?:'s|s|\s+is)?\s+(?:blocking|holding\s+up|stuck\s+(?:on|in)|waiting\s+(?:on|in|for))|whatever(?:'s|s|\s+is)?\s+(?:blocking|holding\s+up|waiting\s+(?:on|in|for))|blocker\s+(?:for|on|in)|blocked\s+(?:on|in|by)|waiting\s+(?:on|in)\s+(?:me\s+in\s+)?|needs\s+(?:me|my\s+input|my\s+click)\s+(?:on|in))\b/i;

const BLOCKER_LEAD_STRIP_RE =
  /^(?:(?:ok|okay|hey|please|just|tell\s+me|show\s+me|open)\s+)*(?:(?:what(?:'s|s|\s+is)?|whatever(?:'s|s|\s+is)?|which\s+(?:one|task|card|thread)\s+is|the\s+(?:task|card|thing|one)\s+(?:that(?:'s|s|\s+is)?)?)\s+)?(?:blocking|holding\s+up|stuck\s+(?:on|in)|waiting\s+(?:on|in|for)(?:\s+me\s+(?:on|in))?|needs\s+(?:me|my\s+input|my\s+click)\s+(?:on|in)|blocker\s+(?:for|on|in)|blocked\s+(?:on|in|by))\s+/i;

const CARD_HINT_RE =
  /\b(?:task|tasks|card|cards|decision|approval|approvals|question|mockup|review|choice|choices|blocker|blocking)\b/i;

const TRAILING_FILLER_RE =
  /(?:\s+(?:one|ones|thread|threads|chat|chats|tab|tabs|card|cards|task|tasks|thing|things|please|now|right\s+now|over\s+there|in\s+tasks))+$/i;

const QUERY_STOPWORDS = new Set(
  (
    "the a an this that these those my our your his her its their some any " +
    "one ones thing things thread threads chat chats tab tabs task tasks card cards " +
    "to for of in on at by with from into onto about over under " +
    "is are was were be been being do does did have has had " +
    "me us you it them what whats whatever which who where when how " +
    "please just now ok okay hey well um uh so and or but"
  ).split(" "),
);

// Single generic words must never match a partial title unless they match the full title verbatim.
const GENERIC_SINGLE_TOKENS = new Set(
  (
    "work plan update check status help new open fix test build run start stop " +
    "back next more all item list note notes draft review issue pull request " +
    "pr ticket bug project lead main call voice mode sleep door home page view"
  ).split(" "),
);

const SOUND_ALIKE: ReadonlyArray<readonly [RegExp, string]> = [
  [/ph/g, "f"],
  [/ck/g, "k"],
  [/c(?=[eiy])/g, "s"],
  [/[cgq]/g, "k"],
  [/b/g, "p"],
  [/d/g, "t"],
  [/v/g, "f"],
  [/z/g, "s"],
  [/(.)\1+/g, "$1"],
];

const WAITING_STATE_RE = /\b(?:waiting|approval|blocked|question|needs\s+you)\b/i;

export function stripDecorativeEmoji(text: string): string {
  return text.replace(EMOJI_AND_SYMBOLS_RE, " ").replace(/\s+/g, " ").trim();
}

function normalizePhrase(text: string): string {
  return stripDecorativeEmoji(text)
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/['"`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripTrailingProjectParen(title: string): string {
  return title.replace(/\s*\([^()]{1,40}\)\s*$/, "").trim();
}

function stemToken(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("es") && token.length > 4 && /(?:ch|sh|s|x|z)es$/.test(token)) {
    return token.slice(0, -2);
  }
  if (token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

function soundAlike(text: string): string {
  return SOUND_ALIKE.reduce((folded, [pattern, to]) => folded.replace(pattern, to), text);
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

function contentTokens(text: string): string[] {
  const norm = normalizePhrase(text);
  if (!norm) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of norm.split(" ")) {
    if (!raw || QUERY_STOPWORDS.has(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/** Extracts pull-request, issue, and hash reference numbers from spoken or written text. */
export function extractReferenceNumbers(text: string): ReadonlyArray<ExtractedRefNumber> {
  const found: ExtractedRefNumber[] = [];
  const seen = new Set<string>();
  const typedValues = new Set<string>();
  const add = (kind: ExtractedRefNumber["kind"], value: string) => {
    const clean = value.replace(/^0+/, "") || "0";
    if (kind === "number" && typedValues.has(clean)) return;
    const key = `${kind}:${clean}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (kind !== "number") typedValues.add(clean);
    found.push({ kind, value: clean });
  };

  for (const match of text.matchAll(/\b(?:pr|pull\s+request)\s*#?\s*(\d{1,6})\b/gi)) {
    if (match[1]) add("pr", match[1]);
  }
  for (const match of text.matchAll(/\b(?:issue|ticket|bug)\s*#?\s*(\d{1,6})\b/gi)) {
    if (match[1]) add("issue", match[1]);
  }
  for (const match of text.matchAll(/(?:^|[\s([{"'])#(\d{1,6})\b/g)) {
    if (match[1]) add("number", match[1]);
  }
  for (const match of text.matchAll(/\b(?:number|no\.?)\s*#?\s*(\d{1,6})\b/gi)) {
    if (match[1]) add("number", match[1]);
  }
  return found;
}

function tokenMatchStrength(queryToken: string, targetToken: string): number {
  if (queryToken === targetToken) return 1;
  const qStem = stemToken(queryToken);
  const tStem = stemToken(targetToken);
  if (qStem === tStem) return 0.98;
  const qSound = soundAlike(qStem);
  const tSound = soundAlike(tStem);
  if (qSound.length >= 3 && qSound === tSound) return 0.94;
  if (qStem.length >= 4 && tStem.length >= 4) {
    if (tStem.startsWith(qStem) || qStem.startsWith(tStem)) {
      const ratio = Math.min(qStem.length, tStem.length) / Math.max(qStem.length, tStem.length);
      if (ratio >= 0.72) return 0.9;
    }
    const maxLen = Math.max(qSound.length, tSound.length);
    const dist = editDistance(qSound, tSound);
    if (dist <= 1 && maxLen >= 4) return 0.88;
    if (dist <= 2 && maxLen >= 7) return 0.84;
  }
  return 0;
}

function tokenCoverageScore(
  queryTokens: ReadonlyArray<string>,
  targetTokens: ReadonlyArray<string>,
): { readonly avg: number; readonly matched: number; readonly exactCount: number } {
  if (queryTokens.length === 0 || targetTokens.length === 0) {
    return { avg: 0, matched: 0, exactCount: 0 };
  }
  let sum = 0;
  let matched = 0;
  let exactCount = 0;
  for (const q of queryTokens) {
    let best = 0;
    for (const t of targetTokens) {
      const s = tokenMatchStrength(q, t);
      if (s > best) best = s;
      if (best === 1) break;
    }
    if (best > 0) {
      matched += 1;
      if (best >= 0.98) exactCount += 1;
      sum += best;
    }
  }
  return { avg: sum / queryTokens.length, matched, exactCount };
}

function buildRecord(entry: AliasIndexEntry): IndexedAliasRecord {
  const cleanTitle = stripDecorativeEmoji(entry.title);
  const coreTitle = stripTrailingProjectParen(cleanTitle) || cleanTitle;
  const normalizedTitle = normalizePhrase(cleanTitle);
  const normalizedCoreTitle = normalizePhrase(coreTitle);
  const titleTokens = contentTokens(coreTitle);
  const titleStems = titleTokens.map(stemToken);

  const projectPhrase = entry.project ? normalizePhrase(entry.project) : "";
  const projectTokens = projectPhrase ? contentTokens(projectPhrase) : [];

  const ownerPhrase = entry.ownerTitle ? normalizePhrase(entry.ownerTitle) : "";
  const ownerTokens = ownerPhrase ? contentTokens(ownerPhrase) : [];

  const rawAliases = entry.aliases ?? [];
  const aliasPhrases = [...new Set(rawAliases.map(normalizePhrase).filter(Boolean))];
  const aliasTokens = [...new Set(rawAliases.flatMap((alias) => contentTokens(alias)))];

  const summaryTokens = entry.summary ? contentTokens(entry.summary) : [];

  const refSource = [entry.title, ...rawAliases, entry.summary ?? ""].join(" ");
  const refs = extractReferenceNumbers(refSource);

  const waiting =
    entry.kind === "task" || entry.waiting === true || WAITING_STATE_RE.test(entry.state ?? "");

  const generated = new Set<string>();
  if (normalizedCoreTitle) generated.add(normalizedCoreTitle);
  if (normalizedTitle && normalizedTitle !== normalizedCoreTitle) generated.add(normalizedTitle);
  for (const token of titleTokens) {
    if (token.length >= 3 && !GENERIC_SINGLE_TOKENS.has(token)) {
      generated.add(token);
    }
  }
  for (let i = 0; i + 1 < titleTokens.length; i += 1) {
    generated.add(`${titleTokens[i]} ${titleTokens[i + 1]}`);
  }
  for (const phrase of aliasPhrases) generated.add(phrase);
  if (projectPhrase) generated.add(projectPhrase);
  for (const ref of refs) generated.add(`#${ref.value}`);

  return {
    entry,
    cleanTitle,
    coreTitle,
    normalizedTitle,
    normalizedCoreTitle,
    titleTokens,
    titleStems,
    projectPhrase,
    projectTokens,
    ownerPhrase,
    ownerTokens,
    aliasPhrases,
    aliasTokens,
    summaryTokens,
    refs,
    waiting,
    generatedAliases: [...generated],
  };
}

function normalizeEntries(
  input: ThreadAliasIndexInput | ReadonlyArray<AliasIndexEntry>,
): AliasIndexEntry[] {
  if (Array.isArray(input)) {
    return [...input];
  }
  const structured = input as ThreadAliasIndexInput;
  const out: AliasIndexEntry[] = [];
  if (structured.entries) out.push(...structured.entries);
  for (const thread of structured.threads ?? []) {
    const mergedAliases = [...(thread.aliases ?? []), ...(thread.tags ?? [])];
    out.push({
      kind: "thread",
      id: thread.threadId,
      threadId: thread.threadId,
      cardKey: null,
      title: thread.title,
      ownerTitle: null,
      project: thread.project ?? null,
      state: thread.state,
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
      summary: thread.summary,
      waiting: thread.waiting,
      archived: thread.archived,
      settled: thread.settled,
    });
  }
  for (const card of structured.cards ?? []) {
    const mergedAliases = [...(card.aliases ?? []), ...(card.tags ?? [])];
    out.push({
      kind: "task",
      id: card.cardKey,
      threadId: card.ownerThreadId ?? null,
      cardKey: card.cardKey,
      title: card.title,
      ownerTitle: card.ownerTitle ?? null,
      project: card.project ?? null,
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
      summary: card.summary,
      waiting: true,
      clickOnly: card.clickOnly,
      urgent: card.urgent,
      blockingCount: card.blockingCount,
    });
  }
  return out;
}

interface ParsedQuery {
  readonly raw: string;
  readonly negated: boolean;
  readonly wantsBlocker: boolean;
  readonly wantsCard: boolean;
  readonly strippedPhrase: string;
  readonly tokens: ReadonlyArray<string>;
  readonly refs: ReadonlyArray<ExtractedRefNumber>;
}

function parseSpokenQuery(utterance: string): ParsedQuery {
  const raw = utterance.trim();
  if (!raw) {
    return {
      raw,
      negated: false,
      wantsBlocker: false,
      wantsCard: false,
      strippedPhrase: "",
      tokens: [],
      refs: [],
    };
  }
  const negated = NEGATED_QUERY_RE.test(raw);
  const wantsBlocker = BLOCKER_QUERY_RE.test(raw);
  const wantsCard = wantsBlocker || CARD_HINT_RE.test(raw);
  const refs = extractReferenceNumbers(raw);

  let stripped = stripDecorativeEmoji(raw)
    .replace(/[?!.]+$/g, "")
    .trim();
  stripped = stripped.replace(LEADING_NAV_RE, "").trim();
  if (wantsBlocker) {
    stripped = stripped.replace(BLOCKER_LEAD_STRIP_RE, "").trim();
  }
  stripped = stripped.replace(/^(?:the|a|an|my|our|that|this)\s+/i, "").trim();
  stripped = stripped.replace(TRAILING_FILLER_RE, "").trim();

  const strippedPhrase = normalizePhrase(stripped);
  // Drop pure reference noise tokens ("pr", "issue", "number", bare matched ref digits) when scoring text separately.
  const refDigits = new Set(refs.map((r) => r.value));
  const refNoise = new Set(["pr", "issue", "number", "pull", "request", "ticket", "bug"]);
  const tokens = contentTokens(strippedPhrase).filter(
    (token) => !(refDigits.has(token) || (refs.length > 0 && refNoise.has(token))),
  );

  return {
    raw,
    negated,
    wantsBlocker,
    wantsCard,
    strippedPhrase,
    tokens,
    refs,
  };
}

function scoreRefMatch(
  queryRefs: ReadonlyArray<ExtractedRefNumber>,
  recordRefs: ReadonlyArray<ExtractedRefNumber>,
): number {
  if (queryRefs.length === 0 || recordRefs.length === 0) return 0;
  let best = 0;
  for (const q of queryRefs) {
    for (const r of recordRefs) {
      if (q.value !== r.value) continue;
      if (q.kind === r.kind) {
        best = Math.max(best, q.kind === "number" ? 0.97 : 0.99);
      } else if (q.kind === "number" || r.kind === "number") {
        best = Math.max(best, 0.97);
      } else {
        // Explicit PR vs Issue mismatch with same digits: stay below threshold so we never guess wrong.
        best = Math.max(best, 0.65);
      }
    }
  }
  return best;
}

function scoreRecord(
  query: ParsedQuery,
  record: IndexedAliasRecord,
): { readonly confidence: number; readonly matchedBy: AliasMatchReason } | null {
  if (query.wantsBlocker && !record.waiting) return null;

  let bestScore = 0;
  let bestReason: AliasMatchReason = "title-tokens";
  const consider = (score: number, reason: AliasMatchReason) => {
    if (score > bestScore) {
      bestScore = score;
      bestReason = reason;
    }
  };

  // 1. Exact full title match (emoji-stripped or core without trailing project parens).
  if (
    query.strippedPhrase &&
    (query.strippedPhrase === record.normalizedTitle ||
      query.strippedPhrase === record.normalizedCoreTitle)
  ) {
    consider(1.0, "exact-title");
  }

  // 2. Explicit PR / Issue / #number reference match.
  const refScore = scoreRefMatch(query.refs, record.refs);
  if (refScore > 0) {
    consider(refScore, "ref-number");
  }

  // 3. Blocker query targeting a project or owner thread (e.g. "whatever's blocking paint shop").
  if (query.wantsBlocker && query.tokens.length > 0) {
    if (record.projectPhrase && query.strippedPhrase === record.projectPhrase) {
      consider(0.95, "blocker-project");
    } else if (record.ownerPhrase && query.strippedPhrase === record.ownerPhrase) {
      consider(0.94, "blocker-project");
    } else {
      const projCov = tokenCoverageScore(query.tokens, record.projectTokens);
      if (projCov.matched === query.tokens.length && projCov.matched > 0) {
        consider(0.92 * projCov.avg, "blocker-project");
      }
      const ownerCov = tokenCoverageScore(query.tokens, record.ownerTokens);
      if (ownerCov.matched === query.tokens.length && ownerCov.matched > 0) {
        consider(0.91 * ownerCov.avg, "blocker-project");
      }
    }
  }

  // 4. Contiguous phrase match inside title or explicit aliases/tags.
  if (query.strippedPhrase && query.tokens.length >= 2) {
    const paddedTitle = ` ${record.normalizedCoreTitle} `;
    if (paddedTitle.includes(` ${query.strippedPhrase} `)) {
      consider(0.94, "title-phrase");
    }
    for (const aliasPhrase of record.aliasPhrases) {
      if (aliasPhrase === query.strippedPhrase) {
        consider(0.95, "alias-phrase");
      } else if (` ${aliasPhrase} `.includes(` ${query.strippedPhrase} `)) {
        consider(0.91, "alias-phrase");
      }
    }
  }

  // 5. Token-based matching against title, aliases, project, and summary.
  if (query.tokens.length > 0) {
    const isSingleGeneric =
      query.tokens.length === 1 && GENERIC_SINGLE_TOKENS.has(query.tokens[0]!);

    if (!isSingleGeneric) {
      // Title token coverage.
      const titleCov = tokenCoverageScore(query.tokens, record.titleTokens);
      if (titleCov.matched === query.tokens.length) {
        const recall = titleCov.matched / Math.max(1, record.titleTokens.length);
        if (query.tokens.length === 1) {
          // Single distinctive word ("the porch one" -> "Porch Lamp").
          const base = titleCov.exactCount === 1 ? 0.87 : 0.82;
          consider(base + recall * 0.04, titleCov.exactCount === 1 ? "title-tokens" : "fuzzy");
        } else {
          const allExact = titleCov.exactCount === query.tokens.length;
          const base = allExact ? 0.9 : 0.85;
          consider(
            Math.min(0.96, base * titleCov.avg + recall * 0.05),
            allExact ? "title-tokens" : "fuzzy",
          );
        }
      } else if (query.tokens.length >= 2 && titleCov.matched > 0) {
        // Mixed title + project/alias/owner tokens (e.g. "paint shop mockup").
        const combinedTargets = [
          ...record.titleTokens,
          ...record.aliasTokens,
          ...record.projectTokens,
          ...record.ownerTokens,
        ];
        const combinedCov = tokenCoverageScore(query.tokens, combinedTargets);
        if (combinedCov.matched === query.tokens.length) {
          consider(0.89 * combinedCov.avg, "alias-tokens");
        } else if (combinedCov.matched / query.tokens.length >= 0.67) {
          consider(0.79 * combinedCov.avg, "fuzzy");
        }
      }

      // Explicit semantic alias/tag token match (e.g. "video rollout").
      const aliasCov = tokenCoverageScore(query.tokens, record.aliasTokens);
      if (aliasCov.matched === query.tokens.length) {
        const base = query.tokens.length === 1 ? 0.84 : 0.9;
        consider(base * aliasCov.avg, "alias-tokens");
      }

      // Owner thread token match (helpful when a waiting card belongs to a named thread).
      if (record.ownerTokens.length > 0) {
        const ownerCov = tokenCoverageScore(query.tokens, record.ownerTokens);
        if (ownerCov.matched === query.tokens.length) {
          const base = query.wantsCard ? 0.88 : 0.82;
          consider(base * ownerCov.avg, "alias-tokens");
        }
      }

      // Project name match.
      if (record.projectTokens.length > 0) {
        const projCov = tokenCoverageScore(query.tokens, record.projectTokens);
        if (projCov.matched === query.tokens.length) {
          const exactProj = query.strippedPhrase === record.projectPhrase;
          consider(exactProj ? 0.84 : 0.8 * projCov.avg, "project");
        }
      }

      // Summary fallback (requires >= 1 distinctive token of length >= 4 or multi-token match).
      if (record.summaryTokens.length > 0 && bestScore < 0.78) {
        const summaryCov = tokenCoverageScore(query.tokens, record.summaryTokens);
        const distinctive = query.tokens.length >= 2 || (query.tokens[0]?.length ?? 0) >= 4;
        if (distinctive && summaryCov.matched === query.tokens.length) {
          consider(0.76 * summaryCov.avg, "summary");
        }
      }
    }
  }

  if (bestScore <= 0) return null;

  // Mild preference when the user explicitly asked for a card/task and this record is a task.
  if (query.wantsCard && record.entry.kind === "task" && bestScore < 0.99) {
    bestScore = Math.min(0.99, bestScore + 0.02);
  }

  return {
    confidence: Math.round(bestScore * 1000) / 1000,
    matchedBy: bestReason,
  };
}

/**
 * Collapses a thread entry and its single owned waiting card into one unified candidate so a
 * thread and its own card never falsely flag each other as ambiguous. If a thread has two or more
 * distinct waiting cards, those cards stay separate so blocker queries ask which card the user meant.
 */
function mergeThreadAndSingleOwnedCard(
  scored: ReadonlyArray<SpokenTargetCandidate>,
  preferCard: boolean,
): SpokenTargetCandidate[] {
  const cardCountByThread = new Map<string, number>();
  for (const item of scored) {
    if (item.entry.kind === "task" && item.threadId) {
      cardCountByThread.set(item.threadId, (cardCountByThread.get(item.threadId) ?? 0) + 1);
    }
  }

  const byThread = new Map<string, SpokenTargetCandidate[]>();
  const standalone: SpokenTargetCandidate[] = [];
  for (const item of scored) {
    if (item.threadId) {
      const list = byThread.get(item.threadId) ?? [];
      list.push(item);
      byThread.set(item.threadId, list);
    } else {
      standalone.push(item);
    }
  }

  const merged: SpokenTargetCandidate[] = [...standalone];
  for (const [threadId, group] of byThread) {
    const threadHit = group.find((g) => g.entry.kind === "thread");
    const taskHits = group.filter((g) => g.entry.kind === "task");
    if (threadHit && taskHits.length === 1 && (cardCountByThread.get(threadId) ?? 0) === 1) {
      const taskHit = taskHits[0]!;
      const pickTask =
        preferCard ||
        (taskHit.confidence > threadHit.confidence + 0.03 && threadHit.confidence < 1);
      const winner = pickTask ? taskHit : threadHit;
      merged.push({
        entry: winner.entry,
        threadId,
        cardKey: taskHit.cardKey,
        confidence: Math.max(threadHit.confidence, taskHit.confidence),
        matchedBy: winner.matchedBy,
      });
    } else {
      merged.push(...group);
    }
  }

  return merged.toSorted((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (a.entry.kind !== b.entry.kind) {
      return preferCard ? (a.entry.kind === "task" ? -1 : 1) : a.entry.kind === "thread" ? -1 : 1;
    }
    return a.entry.title.localeCompare(b.entry.title);
  });
}

export function resolveSpokenTarget(
  utterance: string,
  index: ThreadAliasIndex,
  options: ResolveSpokenTargetOptions = {},
): SpokenTargetResolution {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const ambiguityMargin = options.ambiguityMargin ?? DEFAULT_AMBIGUITY_MARGIN;

  const query = parseSpokenQuery(utterance);
  if (!query.raw) {
    return { kind: "none", reason: "empty utterance" };
  }
  if (query.negated) {
    return { kind: "none", reason: "negated command" };
  }
  if (query.tokens.length === 0 && query.refs.length === 0) {
    return { kind: "none", reason: "no concrete target tokens or reference numbers" };
  }

  const rawHits: SpokenTargetCandidate[] = [];
  for (const record of index.records) {
    if (!options.includeArchived && record.entry.archived) continue;
    if (!options.includeSettled && record.entry.settled) continue;
    if (options.filterKind && record.entry.kind !== options.filterKind) continue;

    const scored = scoreRecord(query, record);
    if (!scored || scored.confidence < minConfidence) continue;
    rawHits.push({
      entry: record.entry,
      threadId: record.entry.threadId ?? (record.entry.kind === "thread" ? record.entry.id : null),
      cardKey: record.entry.cardKey ?? (record.entry.kind === "task" ? record.entry.id : null),
      confidence: scored.confidence,
      matchedBy: scored.matchedBy,
    });
  }

  if (rawHits.length === 0) {
    return {
      kind: "none",
      reason: query.wantsBlocker
        ? "no waiting thread or task matches blocker reference"
        : "no open thread or waiting task matched",
    };
  }

  const preferCard = Boolean(options.preferTasks || query.wantsBlocker || query.wantsCard);
  const ranked = mergeThreadAndSingleOwnedCard(rawHits, preferCard);
  const [first, second] = ranked;
  if (!first) {
    return { kind: "none", reason: "no candidate remained" };
  }

  if (second) {
    // Exact full title (1.0) cleanly beats non-exact partial matches, unless another entry is also 1.0.
    const exactBeatsPartial = first.confidence === 1 && second.confidence < 1;
    const withinAmbiguityBand =
      !exactBeatsPartial && first.confidence - second.confidence < ambiguityMargin;
    if (withinAmbiguityBand) {
      const closeCandidates = ranked
        .filter((candidate) => first.confidence - candidate.confidence < ambiguityMargin)
        .slice(0, 3);
      return {
        kind: "ambiguous",
        candidates: closeCandidates,
        reason: `multiple close matches within ${ambiguityMargin.toFixed(2)} confidence`,
      };
    }
  }

  return {
    kind: "match",
    entry: first.entry,
    threadId: first.threadId,
    cardKey: first.cardKey,
    confidence: first.confidence,
    matchedBy: first.matchedBy,
  };
}

/** Builds a pure deterministic alias index over open threads and waiting Tasks cards. */
export function buildThreadAliasIndex(
  input: ThreadAliasIndexInput | ReadonlyArray<AliasIndexEntry>,
): ThreadAliasIndex {
  const records = normalizeEntries(input).map(buildRecord);
  const byId = new Map<string, IndexedAliasRecord>();
  for (const record of records) {
    byId.set(record.entry.id, record);
  }
  const index: ThreadAliasIndex = {
    records,
    resolve: (utterance, options) => resolveSpokenTarget(utterance, index, options),
    aliasesFor: (id) => byId.get(id)?.generatedAliases ?? [],
  };
  return index;
}

/** Formats a short spoken disambiguation question for ambiguous candidates. */
export function formatAmbiguityPrompt(
  candidates: ReadonlyArray<Pick<AliasIndexEntry, "title">>,
): string {
  const names = candidates
    .map((candidate) => stripDecorativeEmoji(candidate.title) || candidate.title)
    .filter(Boolean)
    .slice(0, 3);
  if (names.length === 0) return "Which one did you mean?";
  if (names.length === 1) return `Did you mean ${names[0]}?`;
  if (names.length === 2) return `Did you mean ${names[0]} or ${names[1]}?`;
  return `Did you mean ${names[0]}, ${names[1]}, or ${names[2]}?`;
}
