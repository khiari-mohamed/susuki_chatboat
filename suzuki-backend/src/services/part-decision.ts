// ═══════════════════════════════════════════════════════════════════
// Deterministic decision on the numbers returned by the AI: one part,
// a question, or nothing. Pure functions, no part vocabulary: everything
// comes from the vehicle's real labels.
// ═══════════════════════════════════════════════════════════════════

import {
  compactKey,
  contentTokens,
  hasAnyPosition,
  isPositionToken,
  levenshtein,
} from '../chat/part-constraints';
import type { PositionRequest } from '../chat/part-constraints';
import type { CatalogLabel } from '../chat/advanced-search.service';
import { soundKey } from './phonetics';

export const ANSWER_CONFIDENCE = 0.75;
export const QUESTION_CONFIDENCE = 0.4;
export const MAX_QUESTION_LABELS = 5;
/** One part in several places: every place is an option, the question only names the positions. */
const MAX_POSITIONS = 12;

export type PartDecision =
  | { action: 'answer'; choice: CatalogLabel; positionUnspecified: boolean }
  | { action: 'ask'; choices: CatalogLabel[] }
  | { action: 'none' };

const DIMENSIONS = ['axes', 'sides', 'levels'] as const;
const NOWHERE: PositionRequest = { axes: [], sides: [], levels: [] };

function intersects(requested: readonly string[], actual: readonly string[]): boolean {
  return requested.some((value) => actual.includes(value));
}

/** The label states a position, and it is not the one the customer wrote. */
export function contradicts(requested: PositionRequest, actual: PositionRequest): boolean {
  return DIMENSIONS.some(
    (dimension) =>
      requested[dimension].length > 0 &&
      actual[dimension].length > 0 &&
      !intersects(requested[dimension], actual[dimension]),
  );
}

export function matchedDimensions(requested: PositionRequest, actual: PositionRequest): number {
  return DIMENSIONS.filter((dimension) => intersects(requested[dimension], actual[dimension])).length;
}

function requestedDimensions(requested: PositionRequest): number {
  return DIMENSIONS.filter((dimension) => requested[dimension].length > 0).length;
}

/** Catalog spellings too far from the French word for a one-letter tolerance. */
export const CATALOG_SPELLINGS: Readonly<Record<string, string>> = {
  poinge: 'poignee', poingee: 'poignee', poigne: 'poignee', silent: 'silentbloc', silenbloc: 'silentbloc', silenblock: 'silentbloc',
  roulment: 'roulement', mettre: 'maitre', para: 'pare', gauge: 'jauge', durit: 'durite', durites: 'durite', battrie: 'batterie',
  // Abbreviations and ranks, written in full by the customer.
  interieur: 'int', interieure: 'int', exterieur: 'ext', exterieure: 'ext',
  premier: '1er', premiere: '1er', '1ere': '1er', deuxieme: '2eme', troisieme: '3eme', quatrieme: '4eme', cinquieme: '5eme',
};

/** "RETROVISEUR G" → retroviseur: what the part is, without where it is. */
function identityTokens(label: string): string[] {
  return contentTokens(label).filter((token) => !isPositionToken(token)).map((token) => CATALOG_SPELLINGS[token] ?? token);
}

/** Same part in another position (RETROVISEUR G / RETROVISEUR D), the chosen one included. */
export function siblingsOf(choice: CatalogLabel, catalog: readonly CatalogLabel[]): CatalogLabel[] {
  const identity = compactKey(identityTokens(choice.label));
  return catalog.filter((entry) => entry === choice || compactKey(identityTokens(entry.label)) === identity);
}

/** Inside and outside place a part too, although a customer rarely says it. */
const PLACES = new Set(['int', 'ext', 'interieur', 'exterieur', 'interieure', 'exterieure']);
const placed = (choice: CatalogLabel) => hasAnyPosition(choice.positions) || contentTokens(choice.label).some((token) => PLACES.has(token));
const nameKey = (choice: CatalogLabel) => compactKey(identityTokens(choice.label).filter((token) => !PLACES.has(token)));

/** Same part, whatever its position. */
export function samePart(a: CatalogLabel, b: CatalogLabel): boolean {
  return nameKey(a) === nameKey(b) || sameLabel({ ...a, positions: NOWHERE }, { ...b, positions: NOWHERE });
}

/** The choices are one part in several positions: only the position is missing. */
export function sameButPosition(choices: readonly CatalogLabel[]): boolean {
  return choices.length > 1 && choices.every((choice) => placed(choice) && nameKey(choice) === nameKey(choices[0]));
}

/** Positioned variants of the requested part itself (AMORTISSEUR AV D, not AMORTISSEUR MALLE D). */
export function variantsOf(exact: readonly CatalogLabel[], choices: readonly CatalogLabel[]): CatalogLabel[] {
  return exact.length === 0 ? [] : choices.filter((choice) => placed(choice) && nameKey(choice) === nameKey(exact[0]));
}

/** "AMORTISSEUR MALLE D" for "amortisseur": the same name, in a place that the customer may mean too. */
export function elsewhere(choices: readonly CatalogLabel[], catalog: readonly CatalogLabel[]): CatalogLabel[] {
  if (choices.length === 0) return [];
  const name = identityTokens(choices[0].label).filter((token) => !PLACES.has(token));
  return catalog.filter((entry) => {
    const tokens = identityTokens(entry.label);
    const rest = tokens.slice(name.length);
    return rest.length > 0 && rest.every((token) => ['malle', 'coffre', 'hayon', 'capot'].includes(token))
      && compactKey(tokens.slice(0, name.length)) === compactKey(name);
  });
}

/** As above, with the boot and the bonnet among the places: every choice can be named by its place alone. */
export function sameButPlace(choices: readonly CatalogLabel[]): boolean {
  const shortest = [...choices].sort((a, b) => identityTokens(a.label).length - identityTokens(b.label).length)[0];
  const boot = elsewhere([shortest], choices);
  const rest = choices.filter((choice) => !boot.includes(choice));
  return sameButPosition(rest.length > 1 ? rest : [...rest, ...rest]);
}

/** FRIEN / FREIN, but not REINF: an anagram is another word. */
function swapsNeighbours(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const first = [...a].findIndex((letter, index) => letter !== b[index]);
  return first >= 0 && a[first] === b[first + 1] && a[first + 1] === b[first] && a.slice(first + 2) === b.slice(first + 2);
}

/** "bouton" / "boulon", "malle" / "calle": another consonant makes another word; another vowel is a spelling. */
function changesConsonant(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const at = [...a].findIndex((letter, index) => letter !== b[index]);
  const vowel = /[aeiouy]/;
  return !vowel.test(a[at]) && !vowel.test(b[at]) && soundKey(a) !== soundKey(b);
}

const singleLetters = (word: string) => compactKey([word]).replace(/(\p{L})\1/gu, '$1');

export function sameWord(a: string, b: string): boolean {
  if (a === b || compactKey([a]) === compactKey([b])) return true;
  // MALE / MALLE, AGRAFFES / AGRAFE: a letter written once or twice.
  if (Math.min(a.length, b.length) >= 4 && !/\d/.test(a + b) && singleLetters(a) === singleLetters(b)) return true;
  // One letter apart or two letters swapped, on real words only: sizes, "H" and "B" must stay distinct.
  if (Math.min(a.length, b.length) < 5 || /\d/.test(a + b)) return false;
  return (levenshtein(a, b) <= 1 && !changesConsonant(a, b)) || swapsNeighbours(a, b);
}

const placeOrder = (label: string) => contentTokens(label).map((token) => (isPositionToken(token) ? token : '_')).join(' ').replace(/(?:_ ?)+/g, '_ ');

/** The catalog spells some parts several ways (POIGNE / POIGNEE): one part for the customer. Never two positions. */
export function sameLabel(a: CatalogLabel, b: CatalogLabel): boolean {
  const samePositions = DIMENSIONS.every(
    (dimension) => [...a.positions[dimension]].sort().join() === [...b.positions[dimension]].sort().join(),
  );
  if (!samePositions) return false;
  // "ADHESIF AR PORTE AV": two places in one label, their order matters.
  if (a.positions.axes.length > 1 && placeOrder(a.label) !== placeOrder(b.label)) return false;
  const left = identityTokens(a.label);
  const right = identityTokens(b.label);
  if (compactKey(left) === compactKey(right)) return true;
  return left.length === right.length && left.every((word, index) => sameWord(word, right[index]));
}

/** This part with the articles of all its spellings. */
export function withAllSpellings(choice: CatalogLabel, catalog: readonly CatalogLabel[]): CatalogLabel {
  const same = catalog.filter((entry) => entry.label !== choice.label && sameLabel(entry, choice));
  return same.length === 0 ? choice : { ...choice, partIds: [...new Set([choice, ...same].flatMap(({ partIds }) => partIds))] };
}

export function mergeSpellings(choices: readonly CatalogLabel[]): CatalogLabel[] {
  const merged: CatalogLabel[] = [];
  for (const choice of choices) {
    const index = merged.findIndex((entry) => sameLabel(entry, choice));
    if (index < 0) merged.push(choice);
    else {
      const partIds = [...new Set([...merged[index].partIds, ...choice.partIds])];
      merged[index] = { ...merged[index], partIds };
    }
  }
  return merged;
}

/** "dhaw teli": the catalog marks the rear parts, a label without front or rear is not this one when another says rear. */
export function wherePlaced(choices: readonly CatalogLabel[], positions: PositionRequest): CatalogLabel[] {
  const placed = positions.axes.includes('AR') ? choices.filter((choice) => choice.positions.axes.length > 0) : [];
  return placed.length > 0 ? placed : [...choices];
}

/** "far 9oddem limin" and OPTIQUE D: the side is right, and the catalog has no front and rear of this part to confuse. */
export function placeIsClear(choice: CatalogLabel, positions: PositionRequest, catalog: readonly CatalogLabel[]): boolean {
  return intersects(positions.sides, choice.positions.sides)
    && (positions.levels.length === 0 || intersects(positions.levels, choice.positions.levels))
    && !catalog.some((entry) => entry.positions.axes.length > 0 && samePart(entry, choice));
}

export interface DecisionInput {
  chosen: readonly CatalogLabel[];
  catalog: readonly CatalogLabel[];
  /** Only what the customer really wrote. */
  positions: PositionRequest;
  confidence: number;
  /** The customer is answering a question, or talking about the part just shown: `chosen` is already the closed set. */
  closed?: boolean;
}

export function decidePart({ chosen, catalog, positions, confidence, closed = false }: DecisionInput): PartDecision {
  const asked = hasAnyPosition(positions);
  // The AI may pick one side at random: when the choice depends on a position, every position is considered.
  const pool = closed
    ? [...chosen]
    : [...new Set([
        ...chosen,
        ...chosen.flatMap((choice) => (asked || hasAnyPosition(choice.positions) ? siblingsOf(choice, catalog) : [])),
      ])];

  let candidates = pool.filter((choice) => !contradicts(positions, choice.positions));
  if (asked && candidates.length > 1) {
    const best = Math.max(...candidates.map((choice) => matchedDimensions(positions, choice.positions)));
    candidates = candidates.filter((choice) => matchedDimensions(positions, choice.positions) === best);
  }
  candidates = mergeSpellings(candidates);

  if (candidates.length === 0 || confidence < QUESTION_CONFIDENCE) return { action: 'none' };
  if (candidates.length === 1 && confidence >= ANSWER_CONFIDENCE) {
    const [choice] = candidates;
    return {
      action: 'answer',
      choice,
      positionUnspecified: matchedDimensions(positions, choice.positions) < requestedDimensions(positions),
    };
  }
  return { action: 'ask', choices: candidates.slice(0, sameButPlace(candidates) ? MAX_POSITIONS : MAX_QUESTION_LABELS) };
}
