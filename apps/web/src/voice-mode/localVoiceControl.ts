// Fork-only: turns one finished spoken sentence into a patch for an opt-in local lab page,
// using only the words its manifest declares. Anything that is not plainly a direct command (a
// question, a "don't", an example, feedback, extra talk) returns null so the call handles it.

interface LocalVoiceControlValue {
  readonly id: string;
  readonly label: string;
  readonly aliases?: ReadonlyArray<string>;
}

export interface LocalVoiceControlField {
  readonly key: string;
  /** "self" | "opponent" | "count" | "mode"; other roles are ignored. */
  readonly role: string;
  readonly kind: string;
  readonly synonyms?: ReadonlyArray<string>;
  readonly values?: ReadonlyArray<LocalVoiceControlValue>;
  readonly min?: number;
  readonly max?: number;
}

export interface LocalVoiceControlManifest {
  readonly name: string;
  readonly fields: ReadonlyArray<LocalVoiceControlField>;
}

export type LocalVoiceControlPatch = Readonly<Record<string, string | number>>;

type Role = "self" | "opponent";
type Words = ReadonlyArray<string>;

const NEGATION =
  /\b(?:don'?t|do not|does not|doesn'?t|never|stop|not|without|no longer|instead of|no|nope|can'?t|won'?t|isn'?t|aren'?t|shouldn'?t)\b/;
const EXAMPLE =
  /\b(?:for example|for instance|such as|like saying|if i say|when i say|e\.g|eg|suppose|supposing|imagine|hypothetically|let'?s say|what if)\b/;
const QUESTION_START = new Set([
  "what",
  "why",
  "how",
  "when",
  "where",
  "who",
  "which",
  "whose",
  "is",
  "are",
  "am",
  "was",
  "were",
  "do",
  "does",
  "did",
  "should",
  "shall",
  "would",
  "will",
  "could",
  "can",
  "may",
  "might",
  "must",
  "have",
  "has",
]);
const LEADING_FILLER = new Set(["ok", "okay", "alright", "hey", "so", "now", "please", "right"]);
const VERBS: ReadonlyArray<Words> = [
  ["give"],
  ["gimme"],
  ["equip"],
  ["switch"],
  ["swap"],
  ["change"],
  ["put"],
  ["set"],
  ["make"],
  ["spawn"],
  ["refill"],
  ["re", "fill"],
  ["use"],
  ["arm"],
  ["dress"],
  ["get"],
  ["add"],
  ["want"],
  ["bring"],
  ["select"],
  ["pick"],
  ["choose"],
  ["turn"],
  ["have"],
  ["let"],
  ["i'd", "like"],
  ["id", "like"],
  ["i", "would", "like"],
];
const FILLER: ReadonlyArray<Words> = [
  ["a"],
  ["an"],
  ["the"],
  ["to"],
  ["and"],
  ["with"],
  ["of"],
  ["in"],
  ["into"],
  ["for"],
  ["on"],
  ["at"],
  ["some"],
  ["please"],
  ["now"],
  ["okay"],
  ["ok"],
  ["alright"],
  ["hey"],
  ["so"],
  ["just"],
  ["also"],
  ["too"],
  ["then"],
  ["thanks"],
  ["thank", "you"],
  ["again"],
  ["be"],
];
const BOTH_WORDS: ReadonlyArray<Words> = [
  ["both", "of", "us"],
  ["all", "of", "us"],
  ["each", "of", "us"],
  ["everyone"],
  ["everybody"],
  ["both"],
  ["us"],
];
const SELF_WORDS: ReadonlyArray<Words> = [["me"], ["my"], ["myself"], ["i"], ["player"]];
const OPPONENT_WORDS: ReadonlyArray<Words> = [
  ["the", "other"],
  ["opponent"],
  ["foe"],
  ["enemy"],
  ["enemies"],
  ["bot"],
  ["partner"],
  ["them"],
  ["they"],
  ["their"],
];
const NUMBER_WORDS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};
const COUNT_JOINERS = new Set(["to", "of", "at", "is"]);

/** Speech-to-text writes US spelling while a manifest may use UK spelling: both sides read as US. */
const US_SPELLING: Readonly<Record<string, string>> = {
  armour: "armor",
  colour: "color",
  behaviour: "behavior",
  honour: "honor",
  favour: "favor",
  flavour: "flavor",
  harbour: "harbor",
  humour: "humor",
  labour: "labor",
  neighbour: "neighbor",
  rumour: "rumor",
  vapour: "vapor",
  grey: "gray",
  centre: "center",
  metre: "meter",
  theatre: "theater",
  fibre: "fiber",
  defence: "defense",
  offence: "offense",
  licence: "license",
  tyre: "tire",
  plough: "plow",
  aluminium: "aluminum",
  jewellery: "jewelry",
};

function usSpelling(word: string): string {
  const plural = word.endsWith("s") ? US_SPELLING[word.slice(0, -1)] : undefined;
  return plural ? `${plural}s` : (US_SPELLING[word] ?? word);
}

function words(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[-_]/g, " ")
      .match(/[a-z0-9']+/g) ?? []
  ).map(usSpelling);
}

/** "my armor" also names its kind as plain "armor"; the role word is read on its own. */
const OWNER_WORDS = new Set(["my", "their", "your", "his", "her", "its", "our", "the", "a", "an"]);

/** Spoken plurals: "planks" / "vests" / "enemies" all match their singular phrase word. */
function sameWord(heard: string, word: string): boolean {
  return (
    heard === word ||
    heard === `${word}s` ||
    heard === `${word}es` ||
    (word.endsWith("y") && heard === `${word.slice(0, -1)}ies`)
  );
}

function matchAt(tokens: Words, at: number, phrase: Words, exact = false): boolean {
  if (phrase.length === 0 || at + phrase.length > tokens.length) return false;
  return phrase.every((word, index) =>
    exact ? tokens[at + index] === word : sameWord(tokens[at + index]!, word),
  );
}

function longestMatch(
  tokens: Words,
  at: number,
  phrases: ReadonlyArray<Words>,
  exact = false,
): number {
  let best = 0;
  for (const phrase of phrases) {
    if (phrase.length > best && matchAt(tokens, at, phrase, exact)) best = phrase.length;
  }
  return best;
}

function numberAt(token: string | undefined): number | null {
  if (token === undefined) return null;
  if (/^\d+$/.test(token)) return Number(token);
  return NUMBER_WORDS[token] ?? null;
}

function valuePhrases(value: LocalVoiceControlValue): Words[] {
  return [value.id, value.label, ...(value.aliases ?? [])]
    .map(words)
    .filter((phrase) => phrase.length > 0);
}

interface Mention {
  readonly phrase: Words;
  /** "kind:<kind>" for a self/opponent value, "mode:<key>" for a mode field. */
  readonly targets: ReadonlySet<string>;
}

interface Vocabulary {
  readonly roleFields: ReadonlyArray<LocalVoiceControlField & { readonly role: Role }>;
  readonly modeFields: ReadonlyArray<LocalVoiceControlField>;
  readonly countField: LocalVoiceControlField | null;
  readonly countNouns: ReadonlyArray<Words>;
  readonly kindWords: ReadonlyMap<string, ReadonlyArray<Words>>;
  readonly allKindWords: ReadonlyArray<Words>;
  readonly mentions: ReadonlyArray<Mention>;
}

const isCount = (field: LocalVoiceControlField) => field.role === "count" || field.kind === "count";
const isMode = (field: LocalVoiceControlField) => field.role === "mode" || field.kind === "mode";

function buildVocabulary(manifest: LocalVoiceControlManifest): Vocabulary {
  const roleFields = manifest.fields.filter(
    (field): field is LocalVoiceControlField & { readonly role: Role } =>
      !isCount(field) && !isMode(field) && (field.role === "self" || field.role === "opponent"),
  );
  const modeFields = manifest.fields.filter((field) => !isCount(field) && isMode(field));
  const countFields = manifest.fields.filter(isCount);
  const countField = countFields.length === 1 ? countFields[0]! : null;

  const kindWords = new Map<string, Words[]>();
  const addKindWords = (target: string, field: LocalVoiceControlField) => {
    const list = kindWords.get(target) ?? [];
    for (const phrase of [field.kind, ...(field.synonyms ?? [])].map(words)) {
      const start = phrase.findIndex((word) => !OWNER_WORDS.has(word));
      if (phrase.length > 0) list.push(phrase);
      if (start > 0) list.push(phrase.slice(start));
    }
    kindWords.set(target, list);
  };

  const byPhrase = new Map<string, { phrase: Words; targets: Set<string> }>();
  const addMention = (phrase: Words, target: string) => {
    const key = phrase.join(" ");
    const entry = byPhrase.get(key) ?? { phrase, targets: new Set<string>() };
    entry.targets.add(target);
    byPhrase.set(key, entry);
  };
  for (const field of roleFields) {
    const target = `kind:${field.kind}`;
    addKindWords(target, field);
    for (const value of field.values ?? []) {
      for (const phrase of valuePhrases(value)) addMention(phrase, target);
    }
  }
  for (const field of modeFields) {
    const target = `mode:${field.key}`;
    addKindWords(target, field);
    for (const value of field.values ?? []) {
      for (const phrase of valuePhrases(value)) addMention(phrase, target);
    }
  }

  return {
    roleFields,
    modeFields,
    countField,
    countNouns: [
      ...OPPONENT_WORDS.filter((phrase) => phrase.length === 1 && phrase[0] !== "them"),
      ...(countField?.synonyms ?? []).map(words).filter((phrase) => phrase.length > 0),
    ],
    kindWords,
    allKindWords: [...kindWords.values()].flat(),
    mentions: [...byPhrase.values()],
  };
}

function findValue(field: LocalVoiceControlField, phrase: Words): string | null {
  const key = phrase.join(" ");
  const value = field.values?.find((candidate) =>
    valuePhrases(candidate).some((own) => own.join(" ") === key),
  );
  return value?.id ?? null;
}

/** Thrown only inside this module to stop a parse; never escapes it. */
class Rejected {
  readonly _tag = "Rejected";
}

function reject(): never {
  throw new Rejected();
}

/** Strips "okay, can you please …" and refuses anything that opens as a question. */
function commandStart(tokens: Words): number {
  let at = 0;
  while (at < tokens.length && LEADING_FILLER.has(tokens[at]!)) at++;
  const polite = ["can", "could", "would", "will"];
  if (polite.includes(tokens[at] ?? "") && tokens[at + 1] === "you") {
    at += 2;
    if (tokens[at] === "please") at++;
  }
  if (longestMatch(tokens, at, VERBS, true) > 0) return at;
  if (QUESTION_START.has(tokens[at] ?? "")) reject();
  if (tokens[at] === "i" && tokens[at + 1] === "want") return at;
  return reject();
}

interface Assignment {
  readonly mention: Mention;
  roles: ReadonlySet<Role> | null;
}

function mentionAt(tokens: Words, at: number, vocab: Vocabulary): Mention | null {
  let best: Mention | null = null;
  for (const candidate of vocab.mentions) {
    const longer = best === null || candidate.phrase.length > best.phrase.length;
    if (longer && matchAt(tokens, at, candidate.phrase)) best = candidate;
  }
  if (!best || best.targets.size === 1) return best;
  // The same name in two kinds counts only when the next word says which: "light vest".
  const after = at + best.phrase.length;
  const named = [...best.targets].filter(
    (target) => longestMatch(tokens, after, vocab.kindWords.get(target) ?? []) > 0,
  );
  return named.length === 1 ? { phrase: best.phrase, targets: new Set(named) } : reject();
}

function parseSentence(
  tokens: Words,
  vocab: Vocabulary,
  patch: Map<string, string | number>,
): void {
  const assigned: Assignment[] = [];
  /** `joining` stays true while role words are joined by "and" / "the": "me and the partner". */
  const roles: { current: ReadonlySet<Role> | null; joining: boolean } = {
    current: null,
    joining: false,
  };
  const put = (key: string, value: string | number) => {
    const existing = patch.get(key);
    if (existing !== undefined && existing !== value) reject();
    patch.set(key, value);
  };
  const setRoles = (next: ReadonlyArray<Role>) => {
    const current: ReadonlySet<Role> =
      roles.joining && roles.current ? new Set([...roles.current, ...next]) : new Set(next);
    roles.current = current;
    roles.joining = true;
    for (const pending of assigned) pending.roles ??= current;
  };
  const countField = vocab.countField;

  let at = 0;
  while (at < tokens.length) {
    const token = tokens[at]!;

    const mention = mentionAt(tokens, at, vocab);
    if (mention) {
      assigned.push({ mention, roles: roles.current });
      at += mention.phrase.length;
      roles.joining = false;
      continue;
    }

    const count = numberAt(token);
    if (count !== null) {
      const noun = longestMatch(tokens, at + 1, vocab.countNouns);
      const afterSpawn = at > 0 && tokens[at - 1] === "spawn";
      if (!countField || (noun === 0 && !afterSpawn)) reject();
      put(countField.key, count);
      at += 1 + noun;
      roles.joining = false;
      continue;
    }
    if (countField) {
      const countWord =
        token === "count" || token === "number" ? 1 : longestMatch(tokens, at, vocab.countNouns);
      let next = at + countWord;
      if (COUNT_JOINERS.has(tokens[next] ?? "")) next++;
      const value = countWord > 0 ? numberAt(tokens[next]) : null;
      if (value !== null) {
        put(countField.key, value);
        at = next + 1;
        roles.joining = false;
        continue;
      }
    }

    const both = longestMatch(tokens, at, BOTH_WORDS, true);
    if (both > 0) {
      setRoles(["self", "opponent"]);
      at += both;
      continue;
    }
    const self = longestMatch(tokens, at, SELF_WORDS);
    if (self > 0) {
      setRoles(["self"]);
      at += self;
      continue;
    }
    const opponent = longestMatch(tokens, at, OPPONENT_WORDS);
    if (opponent > 0) {
      setRoles(["opponent"]);
      at += opponent;
      continue;
    }

    const joiner = token === "and" || token === "the" ? 1 : 0;
    const known =
      joiner ||
      longestMatch(tokens, at, vocab.allKindWords) ||
      longestMatch(tokens, at, VERBS, true) ||
      longestMatch(tokens, at, FILLER, true);
    if (known === 0) reject();
    if (!joiner) roles.joining = false;
    at += known;
  }

  for (const { mention, roles: heardRoles } of assigned) {
    const [target] = mention.targets;
    if (!target) reject();
    if (target.startsWith("mode:")) {
      const field = vocab.modeFields.find((candidate) => `mode:${candidate.key}` === target);
      const value = field ? findValue(field, mention.phrase) : null;
      if (!field || value === null) reject();
      // Scene modes can use the speaker as a landmark, as in "in front of me".
      if (heardRoles?.has("self") && !heardRoles.has("opponent")) {
        const opponentMode =
          field.kind === "mode" ||
          vocab.kindWords
            .get(target)
            ?.some((phrase) =>
              phrase.some((_, index) => longestMatch(phrase, index, OPPONENT_WORDS) > 0),
            );
        if (opponentMode) reject();
      }
      put(field.key, value);
      continue;
    }
    const kind = target.slice("kind:".length);
    for (const role of heardRoles ?? new Set<Role>(["self"])) {
      const fields = vocab.roleFields.filter((field) => field.role === role && field.kind === kind);
      if (fields.length === 0) reject();
      for (const field of fields) {
        const value = findValue(field, mention.phrase);
        if (value === null) reject();
        put(field.key, value);
      }
    }
  }
}

function inRange(field: LocalVoiceControlField, value: number): boolean {
  return (
    Number.isInteger(value) &&
    (field.min === undefined || value >= field.min) &&
    (field.max === undefined || value <= field.max)
  );
}

/**
 * The lab patch for one finalized transcript, or null when it is not plainly a direct command
 * the manifest can carry out in full.
 */
export function parseLocalVoiceCommand(
  transcript: string,
  manifest: LocalVoiceControlManifest,
): LocalVoiceControlPatch | null {
  const lowered = transcript.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  if (!lowered.trim() || /[?"\u201c\u201d]/.test(lowered)) return null;
  if (NEGATION.test(lowered) || EXAMPLE.test(lowered)) return null;
  const sentences = lowered
    .split(/[.!;:\n]+/)
    .map(words)
    .filter((tokens) => tokens.length > 0);
  if (sentences.length === 0) return null;

  const vocab = buildVocabulary(manifest);
  const patch = new Map<string, string | number>();
  try {
    const first = sentences[0]!;
    parseSentence(first.slice(commandStart(first)), vocab, patch);
    for (const sentence of sentences.slice(1)) parseSentence(sentence, vocab, patch);
  } catch (error) {
    if (error instanceof Rejected) return null;
    throw error;
  }
  if (patch.size === 0) return null;
  const countKey = vocab.countField?.key;
  const count = countKey === undefined ? undefined : patch.get(countKey);
  if (vocab.countField && typeof count === "number" && !inRange(vocab.countField, count)) {
    return null;
  }
  return Object.fromEntries(patch);
}
