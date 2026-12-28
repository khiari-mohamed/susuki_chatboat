// ═══════════════════════════════════════════════════════════════════
// Several parts in one message (docs/PLAN.md, phase 4). The AI quotes the
// passage of each request; the code shares out EVERY word of the message
// between these passages, so that nothing can be dropped in silence and a
// complement ("courroie alternateur") is never read as a second request.
// ═══════════════════════════════════════════════════════════════════

import { isFillerWord } from './part-review';
import { isArabic, soundsLike, wordsOf } from './phonetics';

/** Words that start another request: "and", "also", "add". */
const SEPARATORS = new Set(`
w, wel, wil, wl, ou, wou, et, aw, wala, walla, zid, zidni, zidna, zidou, zeda, zada, plus, puis, aussi, ainsi, ensuite,
و, أو, او, ولا, زيد, زيدني, زيدنا, زادة, زاده, أيضا, ثم
`.split(',').map((word) => word.trim()));
/** Words that tie a complement to its part: "courroie mta3 X", "filtre à X". "With" is not one: two passages quoted apart are two parts. */
const LINKS = new Set(`
el, il, l, la, le, les, lel, ll, de, du, des, d, a, à, au, aux, en, fi, fel, fil, f, 3la, 3al, 3ala, ala, bel, bil, b, pour, sur, dans,
mta3, mtaa, mte3, mt3, ta3, mta, mta3i, mte3i, mta3ha, mta3ou, متاع, متع, تاع, ال, في, على, ع, ل, ب
`.split(',').map((word) => word.trim()));
const PUNCTUATION = /[,;.!?\n+&،؛؟•]/;

interface Token {
  word: string;
  clause: number;
}

const NEGATIONS = new Set('mouch, mouche, much, mush, mch, moch, pas, sans, bla, موش, مش, بلا, بدون'.split(',').map((word) => word.trim()));
/** "I do not want", in one word or two. */
const UNWANTED = /^(?:ma)?n[h7][aei]?b+[aei]?ch$/;

/**
 * "mouch el X, el Y": the message without what the customer refuses. A negation
 * followed by an everyday word ("mouch mawjoud") refuses nothing. Empty when
 * nothing else is asked for.
 */
export function withoutRefused(message: string): string {
  let refused = false;
  const pieces = message.split(new RegExp(`(${PUNCTUATION.source})`));
  const kept = pieces.map((piece) => {
    const words = piece.split(/\s+/).filter(Boolean);
    const bare = words.map((word) => wordsOf(word)[0] ?? '');
    const refuses = (word: string) => NEGATIONS.has(word) || UNWANTED.test(word);
    const result: string[] = [];
    for (let index = 0; index < words.length; index++) {
      let next = index + 1;
      while (LINKS.has(bare[next])) next++;
      if (!refuses(bare[index]) || !bare[next] || isFillerWord(bare[next]) || SEPARATORS.has(bare[next])) {
        result.push(words[index]);
        continue;
      }
      refused = true;
      // "ma n7ebch": the "ma" of the negation is not water.
      if (UNWANTED.test(bare[index]) && /^m[ae]$/.test(wordsOf(result.at(-1) ?? '')[0] ?? '')) result.pop();
      while (next < words.length && !SEPARATORS.has(bare[next]) && (LINKS.has(bare[next]) || !isFillerWord(bare[next]))) next++;
      index = next - 1;
    }
    return result.join(' ');
  });
  if (!refused) return message;
  const rest = kept.join(' ').replace(/\s+([,;.!?،؛؟])/g, '$1').trim();
  return wordsOf(rest).some((word) => !isFillerWord(word) && !LINKS.has(word)) ? rest : '';
}

export interface MessagePart {
  /** Position of the passage in the list given by the AI; null = words that no request claims. */
  request: number | null;
  text: string;
  /** Nothing separates this passage from the next one: it may be its complement. */
  joined: boolean;
}

/** Glued "w": "wbatri", "والبطارية". */
const startsWithAnd = (word: string) => (isArabic(word) ? /^و.{3}/u.test(word) : /^w[^aeiouy]?.{3}/.test(word));

function tokensOf(message: string): Token[] {
  const tokens: Token[] = [];
  let clause = 0;
  for (const piece of message.split(new RegExp(`(${PUNCTUATION.source})`))) {
    if (PUNCTUATION.test(piece)) {
      clause++;
      continue;
    }
    for (const word of wordsOf(piece)) {
      if (SEPARATORS.has(word)) clause++;
      tokens.push({ word, clause });
      if (SEPARATORS.has(word)) clause++;
    }
  }
  return tokens;
}

/** Independent pieces of the message, in order, separators removed. */
export function clausesOf(message: string): string[] {
  const clauses = new Map<number, string[]>();
  for (const { word, clause } of tokensOf(message)) {
    if (!SEPARATORS.has(word)) clauses.set(clause, [...(clauses.get(clause) ?? []), word]);
  }
  return [...clauses.values()].map((words) => words.join(' '));
}

/** Indexes of the quoted words, read from left to right; a word may serve two passages ("X av w ar"). */
function locate(tokens: Token[], passage: string, from: number): number[] {
  const words = wordsOf(passage);
  for (const start of [from, 0]) {
    for (let index = start; index + words.length <= tokens.length; index++) {
      if (words.length > 0 && words.every((word, offset) => tokens[index + offset].word === word)) return words.map((_, offset) => index + offset);
    }
  }
  const found = words.map((word) => {
    const next = tokens.findIndex((token, index) => index >= from && token.word === word);
    return next >= 0 ? next : tokens.findIndex((token) => token.word === word);
  });
  return [...new Set(found.filter((index) => index >= 0))].sort((a, b) => a - b);
}

export function splitMessage(message: string, passages: readonly string[]): MessagePart[] {
  const tokens = tokensOf(message);
  const owned: number[][] = [];
  for (const passage of passages) owned.push(locate(tokens, passage, Math.max(-1, ...(owned.at(-1) ?? [])) + 1));
  // One request that the AI did not quote faithfully: it is about the whole message.
  if (passages.length === 1 && owned[0].length === 0) owned[0] = tokens.map((_, index) => index);

  const owners = tokens.map((_, index) => owned.flatMap((indexes, request) => (indexes.includes(index) ? [request] : [])));
  const joined = passages.map(() => false);
  let previous = -1;
  for (let index = 0; index < tokens.length; index++) {
    if (owners[index].length === 0) continue;
    if (previous >= 0 && tokens[previous].clause === tokens[index].clause && !owners[index].some((owner) => owners[previous].includes(owner))) {
      const gap = tokens.slice(previous + 1, index).map(({ word }) => word);
      const separated = gap.some((word) => isFillerWord(word) && !LINKS.has(word)) || startsWithAnd(tokens[index].word);
      // "filtre X filtre Y": a part is not its own complement.
      const repeated = owners[previous].some((owner) => owned[owner].some((other) => tokens[other].word.length >= 4 && soundsLike(tokens[index].word, tokens[other].word)));
      if (!separated && !repeated) for (const owner of [...owners[previous], ...owners[index]]) joined[owner] = true;
    }
    previous = index;
  }

  // A passage written over several clauses ("kit X w Y") keeps them together.
  const indexesOf = owned.map((indexes) => new Set(indexes));
  const loose = new Map<number, number[]>();
  tokens.forEach((token, index) => {
    if (owners[index].length > 0 || SEPARATORS.has(token.word)) return;
    const sameClause = tokens.flatMap((other, at) => (other.clause === token.clause && owners[at].length > 0 ? [at] : []));
    const nearest = sameClause.filter((at) => at < index).at(-1) ?? sameClause[0];
    if (nearest === undefined) loose.set(token.clause, [...(loose.get(token.clause) ?? []), index]);
    else for (const owner of owners[nearest]) indexesOf[owner].add(index);
  });

  const textOf = (indexes: Iterable<number>) => [...indexes].sort((a, b) => a - b).map((index) => tokens[index].word).join(' ');
  return [
    ...passages.map((_, request) => ({ request, text: textOf(indexesOf[request]), joined: joined[request] })),
    ...[...loose.values()].map((indexes) => ({ request: null, text: textOf(indexes), joined: false })),
  ];
}
