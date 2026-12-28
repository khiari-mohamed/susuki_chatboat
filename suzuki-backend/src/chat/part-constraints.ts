// src/chat/part-constraints.ts
// ═══════════════════════════════════════════════════════════════════
// SINGLE SOURCE OF TRUTH for two questions the chatbot kept answering
// with scattered, slightly different code (5 copies of the position
// vocabulary, 3 different matching semantics):
//
//   1. POSITION  — "does this catalog part really have position G / AV ?"
//   2. IDENTITY  — "is this catalog part really the part that was asked
//                   for, or only a part whose name CONTAINS the same word?"
//
// The module is deliberately framework-free (no Nest, no Prisma, no
// OpenAI) so it is deterministic, cheap and unit-testable in isolation.
//
// Design rules
// ────────────
//  * The catalog is the source of truth. The LLM (or the user's text)
//    may PROPOSE a part/position; only this module decides whether a
//    catalog row satisfies it.
//  * A position the user explicitly asked for is a HARD constraint,
//    never a ranking hint.
//  * French position evidence takes precedence. For radiator supports only,
//    explicit catalog upper/lower data fills a level omitted from the French name.
//  * French elisions ("D'ALLUMAGE", "D'AIR") are removed BEFORE
//    tokenizing. Otherwise the lone "d" left behind is read as the
//    position "droite" (334 catalog rows were affected).
//  * Identity is a HEAD-NOUN test when a standalone part exists. If it
//    does not, every requested word must still occur in the French name;
//    search descriptions and English names are not identity evidence.
//  * The positions that EXIST for a part are derived from the catalog
//    (`availablePositions`), never from a hardcoded list: a capot yields
//    none, a charnière de capot yields only G / D.
// ═══════════════════════════════════════════════════════════════════

export type Axis = 'AV' | 'AR';
export type Side = 'G' | 'D';
export type Level = 'SUP' | 'INF';

export interface PositionRequest {
  axes: Axis[];
  sides: Side[];
  levels: Level[];
}

export interface CatalogPositions extends PositionRequest {
  /** Where the position information came from. */
  origin: 'french' | 'english' | 'mixed' | 'none';
}

/** Minimal shape of a catalog row this module needs. */
export interface CatalogPartLike {
  designation?: string | null;
  designation2?: string | null;
  designation_2?: string | null;
  searchDescription?: string | null;
  search_description?: string | null;
}

export interface ConstraintSpec {
  requestedPositions: PositionRequest;
  /** Ordered, cleaned part tokens typed by the user (no positions/filler/model). */
  requestedPartTokens: string[];
  /** Exact OEM designation supplied by the customer, when present in the catalog. */
  exactOemDesignation?: string;
  /** Compact identity keys (typed phrase + synonym variants). */
  identityKeys: string[];
  /** Whole-phrase synonym alternatives for the no-standalone-name fallback. */
  identityAlternatives?: string[][];
}

export interface ConstraintOutcome {
  applied: boolean;
  requestedPart: string | null;
  requestedPositions: PositionRequest;
  identityMode: 'strict-head' | 'word-containment' | 'inactive-no-standalone-form' | 'skipped';
  candidatesBefore: number;
  rejectedByIdentity: number;
  rejectedByPosition: number;
  kept: number;
  /** Positions that DO exist for the requested part (from the catalog). Empty = none exist. */
  availablePositions: string[];
  /** True when something was requested, related parts exist, but none matches exactly. */
  noExactMatch: boolean;
}

/** Upper bound on listed positions (axis × side × level combinations stay far below it). */
const MAX_AVAILABLE_POSITIONS = 12;

// ─────────────────────────────────────────────────────────────────
// Text helpers
// ─────────────────────────────────────────────────────────────────

/** lower-case, strip accents, drop French elisions (d' l'), keep a-z0-9 - / */
export function normalizeForMatch(text: string): string {
  return (text ?? '')
    .toString()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // French elision: "d'air", "l’huile" → "air", "huile". The article is
    // NOT a position; leaving a lone "d" behind is what made
    // "BOUGIE D'ALLUMAGE" look like a right-hand part.
    .replace(/\b[dl]['’`´]\s*/g, ' ')
    .replace(/[^a-z0-9\s/-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tokens of a normalized text, split on space, hyphen and slash. */
export function tokenizeName(text: string): string[] {
  return normalizeForMatch(text)
    .split(/[\s/-]+/)
    .filter(Boolean);
}

const FUNCTION_WORDS = new Set([
  'de', 'du', 'des', 'la', 'le', 'les', 'un', 'une', 'a', 'au', 'aux', 'et', 'en', 'd', 'l',
]);

/** Tokens without French function words ("filtre à air" ≡ "filtre d'air" → filtre, air). */
export function contentTokens(text: string): string[] {
  return tokenizeName(text).filter((token) => !FUNCTION_WORDS.has(token));
}

/** Request qualifiers that may be absent from an otherwise matching catalog name. */
export function getOptionalQueryWords(tokens: string[]): Set<string> {
  const words = new Set(tokens.map(normalizeForMatch).filter(Boolean));
  const optional = new Set<string>();

  if (words.has('capot') && words.has('moteur')) optional.add('moteur');
  if (words.has('retroviseur') && words.has('electrique')) optional.add('electrique');
  if (words.has('complet') && words.size > 1) optional.add('complet');

  return optional;
}

export function dedupeAdjacentWords(text: string): string {
  const words = (text ?? '').trim().split(/\s+/).filter(Boolean);
  return words
    .filter((word, index) =>
      index === 0 || normalizeForMatch(word) !== normalizeForMatch(words[index - 1]))
    .join(' ');
}

// Words that carry a REQUEST (not a part identity). Keep this list linguistic;
// catalog terms such as `feux`, `cote`, and `moteur` must remain searchable.
const TUNISIAN_REQUEST_WORDS = new Set([
  'n7eb', 'nheb', 'n7ib', 'nhib', 'mawjoud', 'ch7al', 'famma', 'lel', 'lil',
  'salem', 'salam', 'ahla', 'nchri', 'a3tini',
]);

const REQUEST_WORDS = new Set([
  'je', 'j', 'tu', 'il', 'elle', 'on', 'nous', 'vous', 'ils', 'elles', 'moi', 'toi',
  'me', 'te', 'se', 'eux', 'veux', 'veut', 'voudrais', 'voudrait', 'voudriez',
  'cherche', 'chercher', 'besoin', 'avoir', 'trouver', 'faut', 'faudrait',
  'ai', 'as', 'avez', 'est', 'sont', 'y', 'ya', 'existe', 'famma', 'svp', 'stp',
  'plait', 'pour', 'avec', 'sans', 'sur', 'ce', 'cet', 'cette', 'ces', 'mon', 'ma', 'mes',
  'ton', 'ta', 'tes', 'votre', 'notre', 'que', 'qui', 'quoi', 'ou',
  'quel', 'quelle', 'quels', 'quelles', 'lequel', 'laquelle', 'lesquels', 'lesquelles',
  'prix', 'combien', 'cout', 'tarif', 'disponible', 'dispo', 'stock',
  'disponibilite', 'disponibilites', 'compatible', 'compatibles',
  'ca', 'cela', 'ceci', 'voici', 'chez', 'alors', 'salam', 'salem', 'ahla', 'slt',
  'piece', 'pieces', 'voiture', 'auto', 'vehicule', 'vehicle', 'vin', 'associe', 'associee', 'associated', 'suzuki',
  'bonjour', 'salut', 'bonsoir', 'merci', 'hello',
  'position', 'cote', 'cotes', 'type', 'modele', 'model', 'reference', 'ref',
  ...TUNISIAN_REQUEST_WORDS,
]);

export function isRequestWord(token: string): boolean {
  return REQUEST_WORDS.has(normalizeForMatch(token));
}

export function isTunisianRequestWord(token: string): boolean {
  return TUNISIAN_REQUEST_WORDS.has(normalizeForMatch(token));
}

function singular(token: string): string {
  if (token.length > 3 && token.endsWith('eaux')) return token.slice(0, -1);
  if (token.length > 3 && token.endsWith('eux')) return token.slice(0, -1);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

export const COLOR_TOKENS: ReadonlySet<string> = new Set([
  'rouge', 'rouges',
  'bleu', 'bleue', 'bleus', 'bleues',
  'vert', 'verte', 'verts', 'vertes',
  'jaune', 'jaunes',
  'noir', 'noire', 'noirs', 'noires',
  'blanc', 'blanche', 'blancs', 'blanches',
  'violet', 'violette', 'violets', 'violettes',
  'rose', 'roses', 'marron',
  'brun', 'brune', 'bruns', 'brunes',
  'gris', 'grise', 'grises', 'beige', 'beiges',
  'orange', 'oranges', 'cyan', 'magenta',
  'red', 'blue', 'green', 'yellow', 'black', 'white',
  'purple', 'pink', 'brown', 'grey', 'gray', 'silver', 'gold', 'golden',
]);

/** Cosmetic color descriptors do not identify a part or constrain its fitment. */
export function isColorToken(token: string): boolean {
  return COLOR_TOKENS.has(singular(token));
}

export function extractColorTokens(text: string): string[] {
  return [...new Set(tokenizeName(text).filter(isColorToken).map(singular))];
}

export function stripColorTokens(text: string): string {
  return tokenizeName(text).filter((token) => !isColorToken(token)).join(' ');
}

function canonicalNumericSpecification(value: string): string {
  const numeric = Number(value.replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(numeric) ? String(numeric) : value;
}

/** Decimal specifications such as 0,25 are exact variant constraints, not part identity. */
export function extractNumericSpecifications(text: string): string[] {
  const matches = text.match(/(?<![a-z0-9])\d+(?:[.,]\d+)(?![a-z0-9])/gi) ?? [];
  return [...new Set(matches.map(canonicalNumericSpecification))];
}

export function extractMetricDimensions(text: string): string[] {
  const matches = text.match(/(?<![a-z0-9])(?:m\s*)?(\d{1,2})\s*[x×*]\s*(\d{1,3})(?:\s*mm)?(?![a-z0-9])/gi) ?? [];
  return [...new Set(matches.map((match) => {
    const [, diameter, length] = /(?:m\s*)?(\d{1,2})\s*[x×*]\s*(\d{1,3})/i.exec(match) ?? [];
    return `${Number(diameter)}x${Number(length)}`;
  }))];
}

export function hasMetricDimensions(text: string, requested: string[]): boolean {
  const available = new Set(extractMetricDimensions(text));
  return requested.every((dimension) => available.has(dimension));
}

export function hasNumericSpecifications(text: string, requested: string[]): boolean {
  const available = new Set(extractNumericSpecifications(text));
  return requested.every((specification) => available.has(canonicalNumericSpecification(specification)));
}

/** Compact comparison key: plural-insensitive, spacing/hyphen-insensitive. */
export function compactKey(tokens: string[]): string {
  return tokens.map(singular).join('');
}

/**
 * One writing for a vehicle type code: "avh310 type 2", "AVH310-TYPE-2" → AVH310-TYPE2.
 * Spaces and hyphens count only between two numbers: ARL415-2-TYPE2 is not ARL4152-TYPE2.
 */
export function normalizeTypeCode(code: unknown): string {
  const runs: string[] = String(code ?? '').normalize('NFKC').toUpperCase().match(/\d+|[^\d\s\-\u2010-\u2015\u2212]+/g) ?? [];
  return runs.reduce<string>((text, run) => {
    const apart = run.startsWith('TYPE') || (/^\d/.test(run) && /\d$/.test(text));
    return text && apart ? `${text}-${run}` : text + run;
  }, '');
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      curr[j] =
        a[i - 1] === b[j - 1]
          ? prev[j - 1]
          : Math.min(prev[j - 1] + 1, curr[j - 1] + 1, prev[j] + 1);
    }
    prev = curr;
  }
  return prev[b.length];
}

/** Equal, or a 1-2 letter typo/vowel variant of a LONG key ("parachoc"≈"parechoc"). */
export function keysMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const shortest = Math.min(a.length, b.length);
  if (shortest < 7) return false;
  const tolerance = shortest >= 12 ? 2 : 1;
  if (Math.abs(a.length - b.length) > tolerance) return false;
  return levenshtein(a, b) <= tolerance;
}

// ─────────────────────────────────────────────────────────────────
// POSITION vocabulary (closed, tiny, shared by every service)
// ─────────────────────────────────────────────────────────────────

interface PositionAtom {
  axis?: Axis;
  side?: Side;
  level?: Level;
}

const POSITION_TOKENS: Record<string, PositionAtom> = {
  // axis
  av: { axis: 'AV' }, avant: { axis: 'AV' }, front: { axis: 'AV' },
  ar: { axis: 'AR' }, arr: { axis: 'AR' }, arriere: { axis: 'AR' }, rear: { axis: 'AR' },
  // side
  g: { side: 'G' }, gauche: { side: 'G' }, gch: { side: 'G' }, lh: { side: 'G' }, conducteur: { side: 'G' },
  d: { side: 'D' }, dr: { side: 'D' }, droite: { side: 'D' }, droit: { side: 'D' }, rh: { side: 'D' }, passager: { side: 'D' },
  // axis + side
  avg: { axis: 'AV', side: 'G' }, avd: { axis: 'AV', side: 'D' },
  arg: { axis: 'AR', side: 'G' }, ard: { axis: 'AR', side: 'D' },
  // level
  sup: { level: 'SUP' }, superieur: { level: 'SUP' },
  inf: { level: 'INF' }, inferieur: { level: 'INF' },
};

/** Own-property lookup: tokens such as "constructor" must never resolve to Object.prototype members. */
function positionAtom(token: string): PositionAtom | undefined {
  return Object.prototype.hasOwnProperty.call(POSITION_TOKENS, token) ? POSITION_TOKENS[token] : undefined;
}

const FUZZY_POSITION_TOKENS: Record<string, PositionAtom> = {
  avant: { axis: 'AV' },
  arriere: { axis: 'AR' },
  gauche: { side: 'G' },
  droite: { side: 'D' },
  superieur: { level: 'SUP' },
  inferieur: { level: 'INF' },
};

// Real catalog / French words that are one or two edits away from a position
// word but are NOT a position ("feu ARRET" = brake light, not ARrière;
// "poignée INTERIEURE" = inside handle, not INFérieur).
const NOT_A_POSITION_TYPO = new Set([
  'arret', 'arrete', 'arrets', 'avance', 'avancee', 'avances', 'arrive', 'arrivee', 'arrivees', 'aval',
  'interieur', 'interieure', 'interieurs', 'interieures',
]);

function fuzzyPositionAtom(token: string): PositionAtom | undefined {
  if (token.length < 4) return undefined;
  if (NOT_A_POSITION_TYPO.has(token)) return undefined;

  let best: { word: string; atom: PositionAtom; distance: number } | undefined;
  let secondDistance = Number.POSITIVE_INFINITY;

  for (const [word, atom] of Object.entries(FUZZY_POSITION_TOKENS)) {
    let sharedPrefix = 0;
    while (sharedPrefix < token.length && sharedPrefix < word.length && token[sharedPrefix] === word[sharedPrefix]) {
      sharedPrefix++;
    }
    if (sharedPrefix < 2) continue;

    const distance = levenshtein(token, word);
    if (!best || distance < best.distance) {
      secondDistance = best?.distance ?? Number.POSITIVE_INFINITY;
      best = { word, atom, distance };
    } else if (distance < secondDistance) {
      secondDistance = distance;
    }
  }

  if (!best) return undefined;
  const maximumDistance = Math.floor(best.word.length * 0.45);
  return best.distance <= maximumDistance && best.distance < secondDistance ? best.atom : undefined;
}

export function isPositionToken(token: string): boolean {
  return Object.prototype.hasOwnProperty.call(POSITION_TOKENS, token);
}

/** Function words and conversational filler: never part of a part's identity. */
export function isFillerToken(token: string): boolean {
  return FUNCTION_WORDS.has(token) || REQUEST_WORDS.has(token);
}

function emptyRequest(): PositionRequest {
  return { axes: [], sides: [], levels: [] };
}

function addAtom(target: PositionRequest, atom: PositionAtom): void {
  if (atom.axis && !target.axes.includes(atom.axis)) target.axes.push(atom.axis);
  if (atom.side && !target.sides.includes(atom.side)) target.sides.push(atom.side);
  if (atom.level && !target.levels.includes(atom.level)) target.levels.push(atom.level);
}

export function hasAnyPosition(p: PositionRequest): boolean {
  return p.axes.length > 0 || p.sides.length > 0 || p.levels.length > 0;
}

/**
 * Positions the USER asked for, read from the text they (or the
 * normalizer) produced. `canonicalOf` lets the caller pass the DB
 * synonym lookup so that e.g. "devant" → "avant" still counts — but
 * only when the user's own token was that word (provenance is kept).
 */
export function extractRequestedPositions(
  text: string,
  canonicalOf?: (token: string) => string | undefined,
): PositionRequest {
  const result = emptyRequest();
  const tokens = tokenizeName(text);
  for (const [index, token] of tokens.entries()) {
    const nextToken = tokens[index + 1];
    if (
      token === 'd' &&
      nextToken !== undefined &&
      /^[aeiouy]/.test(nextToken) &&
      !positionAtom(nextToken)
    ) {
      continue;
    }
    let atom = positionAtom(token);
    if (!atom && index === tokens.length - 1 && index > 0) {
      atom = fuzzyPositionAtom(token);
    }
    if (!atom && canonicalOf) {
      const canonical = canonicalOf(token);
      if (canonical) atom = positionAtom(normalizeForMatch(canonical));
    }
    if (atom) addAtom(result, atom);
  }
  return result;
}

const ENGLISH_SKIP_NEXT = new Set(['view', 'seat']);

/**
 * English OEM designations are comma-separated ("LAMP ASSY, REAR COMB, L").
 * Only used when a part has NO French name at all.
 */
export function parseEnglishPositions(designation: string): PositionRequest {
  const result = emptyRequest();
  const fields = (designation ?? '')
    .toString()
    .toLowerCase()
    .split(/[,;()]+/)
    .map((f) => f.trim())
    .filter(Boolean);

  for (const field of fields) {
    const tokens = field
      .replace(/[^a-z0-9\s/-]/g, ' ')
      .split(/[\s/-]+/)
      .filter(Boolean);

    // A field that is just "L" / "R" is the usual side marker.
    if (tokens.length === 1) {
      if (tokens[0] === 'l') addAtom(result, { side: 'G' });
      if (tokens[0] === 'r') addAtom(result, { side: 'D' });
    }

    tokens.forEach((token, i) => {
      const next = tokens[i + 1];
      switch (token) {
        case 'lh': case 'left': addAtom(result, { side: 'G' }); break;
        case 'rh': case 'right': addAtom(result, { side: 'D' }); break;
        case 'fr': case 'frt': case 'front':
          if (!ENGLISH_SKIP_NEXT.has(next ?? '')) addAtom(result, { axis: 'AV' });
          break;
        case 'rr': case 'rear':
          // "OUT REAR VIEW" (a mirror) is not the rear position.
          if (!ENGLISH_SKIP_NEXT.has(next ?? '')) addAtom(result, { axis: 'AR' });
          break;
        case 'upr': case 'upper': addAtom(result, { level: 'SUP' }); break;
        case 'lwr': case 'lower': addAtom(result, { level: 'INF' }); break;
        default: break;
      }
    });
  }
  return result;
}

function frenchName(part: CatalogPartLike): string {
  return (part.designation2 ?? part.designation_2 ?? '').toString().trim();
}

/** Positions a CATALOG row really has (see header for the language rule). */
export function getCatalogPositions(part: CatalogPartLike): CatalogPositions {
  const french = frenchName(part);
  if (french.length > 0) {
    const result: CatalogPositions = { ...emptyRequest(), origin: 'french' };
    for (const token of tokenizeName(french)) {
      const atom = positionAtom(token);
      if (atom) addAtom(result, atom);
    }
    const frenchHasPosition = hasAnyPosition(result);
    if (/^support radiateur\b/.test(normalizeForMatch(french)) && result.levels.length === 0) {
      const description = String(part.designation ?? '');
      const englishLevels = parseEnglishPositions(description).levels.length > 0
        ? parseEnglishPositions(description).levels
        : parseEnglishPositions(String(part.searchDescription ?? part.search_description ?? '')).levels;
      const catalogText = normalizeForMatch(
        `${description} ${part.searchDescription ?? part.search_description ?? ''}`,
      );
      const truncatedEnglishLevel = /\bsupport uppe\b/.test(catalogText)
        ? 'SUP'
        : /\bsupport lowe\b/.test(catalogText)
          ? 'INF'
          : undefined;
      const level = /\b(?:bas|basse)\b/.test(normalizeForMatch(french))
        ? 'INF'
        : englishLevels[0] ?? truncatedEnglishLevel;
      if (level && !result.levels.includes(level)) result.levels.push(level);
      if (englishLevels.length > 0 || truncatedEnglishLevel) {
        result.origin = frenchHasPosition ? 'mixed' : 'english';
      }
    }
    if (!hasAnyPosition(result)) result.origin = 'none';
    return result;
  }
  const english = parseEnglishPositions((part.designation ?? '').toString());
  return { ...english, origin: hasAnyPosition(english) ? 'english' : 'none' };
}

function intersects<T>(requested: T[], actual: T[]): boolean {
  return requested.some((r) => actual.includes(r));
}

/** Every dimension the user asked for must be present on the part. */
export function positionsSatisfy(requested: PositionRequest, actual: PositionRequest): boolean {
  if (requested.axes.length > 0 && !intersects(requested.axes, actual.axes)) return false;
  if (requested.sides.length > 0 && !intersects(requested.sides, actual.sides)) return false;
  if (requested.levels.length > 0) {
    if (actual.levels.length === 0) return false;
    if (!intersects(requested.levels, actual.levels)) return false;
  }
  return true;
}

const AXIS_LABEL: Record<Axis, string> = { AV: 'avant', AR: 'arrière' };
const SIDE_LABEL: Record<Side, string> = { G: 'gauche', D: 'droite' };
const LEVEL_LABEL: Record<Level, string> = { SUP: 'supérieur', INF: 'inférieur' };

/** "AV G" style short code (catalog convention). */
export function formatPositionCode(p: PositionRequest): string {
  return [...p.axes, ...p.sides, ...p.levels].join(' ');
}

/** "avant gauche" human label. */
export function formatPositionLabel(p: PositionRequest): string {
  return [
    ...p.axes.map((a) => AXIS_LABEL[a]),
    ...p.sides.map((s) => SIDE_LABEL[s]),
    ...p.levels.map((l) => LEVEL_LABEL[l]),
  ].join(' ');
}

/** "AV G" → "avant gauche" (used by user-facing messages). */
export function formatCodeLabel(code: string): string {
  const labels: Record<string, string> = {
    AV: 'avant', AR: 'arrière', G: 'gauche', D: 'droite', SUP: 'supérieur', INF: 'inférieur',
  };
  return code
    .split(' ')
    .map((c) => labels[c] ?? c.toLowerCase())
    .join(' ');
}

/** Canonical words for a position request, e.g. ["avant", "gauche"]. */
export function positionsToWords(p: PositionRequest): string[] {
  return [
    ...p.axes.map((a) => (a === 'AV' ? 'avant' : 'arriere')),
    ...p.sides.map((s) => (s === 'G' ? 'gauche' : 'droite')),
    ...p.levels.map((l) => (l === 'SUP' ? 'sup' : 'inf')),
  ];
}

/** Same set of requested positions (order-insensitive)? */
export function samePositions(a: PositionRequest, b: PositionRequest): boolean {
  const same = <T>(x: T[], y: T[]) => x.length === y.length && x.every((v) => y.includes(v));
  return same(a.axes, b.axes) && same(a.sides, b.sides) && same(a.levels, b.levels);
}

// ─────────────────────────────────────────────────────────────────
// IDENTITY (head-noun test)
// ─────────────────────────────────────────────────────────────────

/**
 * The tokens that identify WHAT the user asked for: the typed tokens
 * minus positions, filler, model names, digits/codes and `ignore`
 * (DB stop-words, model names…).
 */
export function buildRequestedPartTokens(
  tokens: string[],
  ignore: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = [];
  const normalizedTokens = tokens.flatMap((raw) => tokenizeName(raw));
  for (const [index, token] of normalizedTokens.entries()) {
    if (token.length < 2) continue;
    if (isColorToken(token)) continue;
    if (isPositionToken(token)) continue;
    if (index === normalizedTokens.length - 1 && index > 0 && fuzzyPositionAtom(token)) continue;
    if (FUNCTION_WORDS.has(token) || isRequestWord(token)) continue;
    if (ignore.has(token)) continue;
    if (/\d/.test(token)) continue;
    out.push(token);
  }
  return out;
}

/** Same cleaning for the typed phrase and for its synonym variants. */
function identityTokens(tokens: string[]): string[] {
  return tokens.filter((t) => !FUNCTION_WORDS.has(t) && !isPositionToken(t));
}

/**
 * Compact keys under which a catalog head may legitimately appear:
 * the typed phrase itself + every synonym variant of it.
 * `variantsOf(phrase)` is supplied by the caller (DB synonym table).
 *
 * Function words are stripped from the typed phrase too, exactly like
 * `getCoreTokens` does for the catalog row — otherwise "barre de
 * direction" (key "barrededirection") could never equal the catalog head
 * "BARRE DIRECTION" (key "barredirection").
 */
export function buildIdentityKeys(
  phrases: string[][],
  variantsOf: (phrase: string) => string[] = () => [],
): string[] {
  const keys = new Set<string>();
  for (const phrase of phrases) {
    if (phrase.length === 0) continue;
    const base = identityTokens(phrase);
    if (base.length > 0) keys.add(compactKey(base));
    for (const variant of variantsOf(phrase.join(' '))) {
      const variantTokens = identityTokens(tokenizeName(variant));
      if (variantTokens.length > 0) keys.add(compactKey(variantTokens));
    }
  }
  return [...keys].filter((k) => k.length >= 2);
}

/**
 * Tokens of the French designation without positions and function words.
 * Returns null when the row has no French name (identity cannot be
 * verified — such rows keep the legacy behaviour).
 */
export function getCoreTokens(part: CatalogPartLike): string[] | null {
  const french = frenchName(part);
  if (french.length === 0) return null;
  return tokenizeName(french).filter((t) => !isPositionToken(t) && !FUNCTION_WORDS.has(t));
}

/** Does the row's HEAD (first 1..5 tokens) equal one of the identity keys? */
export function matchesHead(core: string[], identityKeys: string[]): boolean {
  const max = Math.min(5, core.length);
  for (let k = 1; k <= max; k++) {
    const headKey = compactKey(core.slice(0, k));
    if (identityKeys.some((key) => keysMatch(headKey, key))) return true;
  }
  return false;
}

function matchesIdentityWords(core: string[], alternatives: string[][]): boolean {
  const exactWordSetMatch = alternatives.some((alternative) => {
    if (alternative.length === 0) return false;
    const remaining = core.map((token) => compactKey([token]));
    for (const token of alternative) {
      const expected = compactKey([token]);
      const index = remaining.findIndex((actual) => keysMatch(actual, expected));
      if (index < 0) return false;
      remaining.splice(index, 1);
    }
    return true;
  });
  if (exactWordSetMatch) return true;

  // Preserve the existing compound/long-word typo tolerance (e.g.
  // "pare choc" and "para choc") without accepting a shorter alias key
  // that would silently discard another requested word.
  return alternatives.some((alternative) =>
    alternative.length > 0 && matchesHead(core, [compactKey(alternative)]),
  );
}

// ─────────────────────────────────────────────────────────────────
// The gate
// ─────────────────────────────────────────────────────────────────

const POSITION_CODE_ORDER = ['AV', 'AR', 'G', 'D', 'SUP', 'INF'];

/** AV, AV G, AV D, AR, AR G, AR D, G, D … (stable, human-friendly). */
function comparePositionCodes(a: string, b: string): number {
  const rank = (code: string) => POSITION_CODE_ORDER.indexOf(code.split(' ')[0]);
  const bySide = (code: string) => (code.includes(' G') || code === 'G' ? 0 : 1);
  return rank(a) - rank(b) || a.split(' ').length - b.split(' ').length || bySide(a) - bySide(b);
}

/**
 * 1. IDENTITY: keep only rows whose head is the requested part — but only
 *    when at least one such standalone row exists (otherwise inactive).
 * 2. POSITION: keep only rows that really have every requested position.
 *
 * Order matters: identity first, so "no exact match" can list the
 * positions that exist for the REAL part (not for its brackets).
 * Input order (= relevance order) is preserved.
 */
export function applyCatalogConstraints<T extends CatalogPartLike>(
  parts: T[],
  spec: ConstraintSpec,
): { kept: T[]; outcome: ConstraintOutcome } {
  const requested = spec.requestedPositions;
  const hasPositionRequest = hasAnyPosition(requested);
  const hasIdentityRequest = spec.requestedPartTokens.length > 0 && spec.identityKeys.length > 0;

  const outcome: ConstraintOutcome = {
    applied: false,
    requestedPart: spec.requestedPartTokens.length > 0 ? spec.requestedPartTokens.join(' ') : null,
    requestedPositions: requested,
    identityMode: 'skipped',
    candidatesBefore: parts.length,
    rejectedByIdentity: 0,
    rejectedByPosition: 0,
    kept: parts.length,
    availablePositions: [],
    noExactMatch: false,
  };

  if (!hasPositionRequest && !hasIdentityRequest) return { kept: parts, outcome };
  outcome.applied = true;

  // ── 1. identity ────────────────────────────────────────────────
  let pool: T[] = parts;
  if (hasIdentityRequest) {
    const heads = new Set<T>();
    const foreignHeads = new Set<T>();
    const exactOemDesignation = spec.exactOemDesignation
      ? normalizeForMatch(spec.exactOemDesignation)
      : null;
    const exactOemMatches = new Set(exactOemDesignation
      ? parts.filter((part) => normalizeForMatch(part.designation ?? '') === exactOemDesignation)
      : []);
    const alternatives = spec.identityAlternatives?.length
      ? spec.identityAlternatives
      : [spec.requestedPartTokens];
    const matchingWords = new Set(
      [
        ...parts.filter((part) => {
          const core = getCoreTokens(part);
          return core !== null && matchesIdentityWords(core, alternatives);
        }),
        ...exactOemMatches,
      ],
    );
    for (const part of parts) {
      if (exactOemMatches.has(part)) {
        heads.add(part);
        continue;
      }
      const core = getCoreTokens(part);
      if (core === null) continue; // no French name → unverifiable, keep as before
      (matchesHead(core, spec.identityKeys) ? heads : foreignHeads).add(part);
    }
    if (heads.size > 0) {
      pool = parts.filter((part) =>
        !foreignHeads.has(part) && (getCoreTokens(part) === null || matchingWords.has(part)),
      );
      outcome.identityMode = 'strict-head';
      outcome.rejectedByIdentity = parts.length - pool.length;
    } else {
      pool = parts.filter((part) => matchingWords.has(part));
      outcome.identityMode = 'word-containment';
      outcome.rejectedByIdentity = parts.length - pool.length;
    }
  }

  // positions that really exist for the identified part
  const available = new Set<string>();
  for (const part of pool) {
    const code = formatPositionCode(getCatalogPositions(part));
    if (code) available.add(code);
  }
  outcome.availablePositions = [...available]
    .sort(comparePositionCodes)
    .slice(0, MAX_AVAILABLE_POSITIONS);

  // ── 2. position ────────────────────────────────────────────────
  let kept = pool;
  if (hasPositionRequest) {
    kept = pool.filter((p) => positionsSatisfy(requested, getCatalogPositions(p)));
    outcome.rejectedByPosition = pool.length - kept.length;
  }

  outcome.kept = kept.length;
  outcome.noExactMatch = kept.length === 0 && parts.length > 0 && pool.length > 0 && hasPositionRequest;
  return { kept, outcome };
}
