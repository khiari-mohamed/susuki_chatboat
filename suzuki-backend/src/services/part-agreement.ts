// ═══════════════════════════════════════════════════════════════════
// Two AI models read the same request separately. This module says when
// their agreement is a proof (one direct answer), and otherwise which parts
// a question may offer. A customer who answers "yes" or "1" gets what was
// offered: a part that no model saw in the whole request is never offered.
// ═══════════════════════════════════════════════════════════════════

import { hasAnyPosition } from '../chat/part-constraints';
import type { PositionRequest } from '../chat/part-constraints';
import type { CatalogLabel } from '../chat/advanced-search.service';
import { ANSWER_CONFIDENCE, contradicts, decidePart, mergeSpellings, samePart, siblingsOf } from './part-decision';
import { MAX_OTHER_KINDS, headOf, identityOf, includesAll, sharesName } from './part-review';
import type { UsefulWord } from './part-review';

/** What one model understood of one request. */
export interface Opinion {
  chosen: readonly CatalogLabel[];
  /** Other parts that the same words may describe, according to this model. */
  others: readonly CatalogLabel[];
  confidence: number;
  /** French name of the part, in full, without its position. */
  name: string;
  /** Every word that may carry a meaning, checked by the code. */
  useful: readonly UsefulWord[];
}

const possible = (labels: readonly CatalogLabel[], positions: PositionRequest) =>
  mergeSpellings(labels.filter((entry) => !contradicts(positions, entry.positions)));

/** Meanings of each useful word of the customer, in catalog words: one per model. */
function meaningsOf(opinions: readonly Opinion[]): string[][][] {
  const words = new Map<string, string[][]>();
  for (const { useful } of opinions) {
    for (const { written, meaning } of useful) {
      // "kit", "complet": a set, not another part.
      const tokens = identityOf(meaning);
      if (tokens.length > 0) words.set(written, [...(words.get(written) ?? []), tokens]);
    }
  }
  return [...words.values()];
}

/** The label takes up something of each word ("volant de direction" → VOLANT). */
const mentions = (label: string[], words: string[][][]) => words.every((meanings) => meanings.flat().some((token) => includesAll(label, [token])));
/** The label carries each word in full. */
const covers = (label: string[], words: string[][][]) => words.every((meanings) => meanings.some((tokens) => includesAll(label, tokens)));

/** Words that say where a part works, in catalog words: customers add them, labels often leave them out. */
const DETAILS = new Set(['moteur', 'suspension', 'carburant', 'huile', 'porte']);
/** Same words, another part: the flywheel is not the steering wheel. */
const OTHER_PARTS = [['volant', 'moteur']];
/** These names mean nothing alone: a car has many, even when the list of this vehicle has one. */
const VAGUE_NAMES = new Set(['relais', 'courroie', 'capteur', 'sonde', 'joint', 'support', 'durite', 'cache', 'cable', 'faisceau', 'bouchon', 'bouton', 'commande', 'pompe', 'filtre', 'moteur', 'vis']);

/** "piston moteur" → PISTON: what the label leaves out is a detail, and points to no other part of the list. */
function leavesOutDetails(choice: CatalogLabel, names: readonly string[], words: string[][][], catalog: readonly CatalogLabel[]): boolean {
  const label = identityOf(choice.label);
  const left = words.filter((meanings) => !meanings.flat().some((token) => includesAll(label, [token]))).flat(2);
  if (left.length === 0 || left.some((token) => !DETAILS.has(token))) return false;
  const said = [...new Set([...label, ...left])];
  if (OTHER_PARTS.some((other) => other.length === said.length && includesAll(said, other))) return false;
  const others = catalog.filter((entry) => !samePart(entry, choice));
  const heads = [headOf(choice.label), ...names.map((name) => identityOf(name)[0])];
  if (others.some((entry) => heads.includes(headOf(entry.label)) && covers(identityOf(entry.label), words))) return false;
  if (label.length > 1) return true;
  if (VAGUE_NAMES.has(label[0])) return false;
  // A bare name needs more: "radiateur d'huile" is not RADIATEUR, and "joint de porte" is one of many JOINT.
  const kinds = new Set(others.filter((entry) => headOf(entry.label) === label[0]).map((entry) => identityOf(entry.label).join(' ')));
  return !left.includes('huile') && kinds.size <= (left.every((token) => token === 'suspension') ? MAX_OTHER_KINDS : 0);
}

/** Every word was recognised by the code, not only translated by the AI. */
const proven = ({ useful }: Opinion) =>
  useful.length > 0 && useful.every(({ proof, agreed, meaning }) => (proof === 'sure' && !agreed) || identityOf(meaning).length === 0);
/** A hesitant model is believed only when the words themselves leave no doubt. */
const reliable = (opinion: Opinion) => opinion.confidence >= ANSWER_CONFIDENCE || proven(opinion);

/**
 * The part that both models chose, each on its own, when nothing else speaks
 * against it. Null: the agreement proves nothing, a question is needed.
 */
export function agreedChoice(first: Opinion, second: Opinion, positions: PositionRequest, catalog: readonly CatalogLabel[]): CatalogLabel | null {
  const picks = [first, second].map(({ chosen }) => possible(chosen, positions));
  if (picks.some(({ length }) => length !== 1) || mergeSpellings(picks.flat()).length !== 1) return null;
  const [[choice]] = picks;
  // The stronger model hesitates, or sees another part behind the same words.
  if (second.confidence < ANSWER_CONFIDENCE) return null;
  if ([first, second].some(({ others }) => possible(others, positions).some((entry) => !samePart(entry, choice)))) return null;
  if ([first, second].some(({ useful }) => useful.length === 0 || useful.some(({ proof }) => proof === 'unknown'))) return null;

  // Another position of this part exists, or the catalog does not carry the requested one.
  const decision = decidePart({ chosen: [choice], catalog, positions, confidence: 1 });
  if (decision.action !== 'answer' || decision.positionUnspecified) return null;

  const words = meaningsOf([first, second]);
  const label = identityOf(choice.label);
  const exact = label.every((word) => words.some((meanings) => includesAll(meanings.flat(), [word])));
  // "relais démarreur" → RELAIS: the label says less than the customer. Another name ("vérin" → AMORTISSEUR) replaces the word instead.
  // A compound is one name: "ماص صدمات" is "amortisseur" for both, and nothing is lost.
  const sameName = [first, second].every(({ name }) => identityOf(name).length > 0 && includesAll(label, identityOf(name)));
  if (exact && !sameName && !mentions(label, words) && !leavesOutDetails(choice, [first.name, second.name], words, catalog)) return null;
  // "faisceau moteur" → FAISCEAU ELECTRIQUE: a vague name in common, and nothing else.
  const taken = words.filter((meanings) => mentions(label, [meanings]));
  if (!exact && !sameName && words.length > 1 && taken.length === 1 && VAGUE_NAMES.has(label[0]) && mentions([label[0]], taken)) return null;
  const rivals = catalog.filter((entry) => !samePart(entry, choice) && covers(identityOf(entry.label), words));
  // The catalog has a part with the very words of the customer, and it is not this one.
  if (!exact) return rivals.length === 0 ? decision.choice : null;
  // "cache", alone, with the many covers of a car.
  const sameKind = rivals.filter((entry) => headOf(entry.label) === headOf(choice.label));
  return words.length > 1 || sameKind.length <= MAX_OTHER_KINDS ? decision.choice : null;
}

/**
 * Parts that a question may offer. `found`: labels found by the code, `set`:
 * the customer wants a whole set ("kit"). Empty: nothing credible, ask to rephrase.
 */
export function credibleChoices(
  first: Opinion | undefined,
  second: Opinion,
  positions: PositionRequest,
  catalog: readonly CatalogLabel[],
  found: readonly CatalogLabel[],
  set = false,
): CatalogLabel[] {
  // A guess of the stronger model on words that nobody can check is not worth a question.
  if (first && second.chosen.length > 0 && !reliable(second)) return [];
  const opinions = first ? [first, second] : [second];
  // Every word of the customer is in the label, and it is the part itself, or a piece of the set he wants.
  const complete = (entry: CatalogLabel) => {
    const label = identityOf(entry.label);
    const [head] = identityOf(second.name || (second.useful[0]?.meaning ?? ''));
    return opinions.every((opinion) => proven(opinion) && includesAll(label, identityOf(opinion.name)) && covers(label, meaningsOf([opinion])))
      && (set || (head !== undefined && includesAll([head], [headOf(entry.label) ?? ''])));
  };
  // Alone, a model is only followed when the label takes up a word of the request.
  const related = (entry: CatalogLabel) => first !== undefined || [second.name, ...second.useful.map(({ meaning }) => meaning)].some((name) => sharesName(entry.label, name));

  const offered = second.chosen.filter(related);
  // The models understand two different parts: both are offered, unless the first one is guessing or the stronger one sees nothing.
  if (first) offered.push(...first.chosen.filter((entry) => (offered.length > 0 && reliable(first)) || complete(entry)));
  if (offered.length > 0) offered.push(...second.others);
  offered.push(...found.filter(complete));
  const choices = possible(offered, positions);
  if (hasAnyPosition(positions)) return choices;
  // One side picked at random: the customer must see the other one too.
  return possible([...choices, ...choices.flatMap((entry) => siblingsOf(entry, catalog))], positions);
}
