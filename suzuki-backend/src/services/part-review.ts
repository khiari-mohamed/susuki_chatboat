// ═══════════════════════════════════════════════════════════════════
// Word-by-word check of what the AI understood (docs/PLAN.md, phase 3).
// A direct answer needs two sources that agree: the meaning given by the
// AI, and a proof found by the code (sound, lexicon or dictionary). Then
// the label must BE the requested part and contain every useful word.
// Anything else becomes a question. The AI's own confidence proves nothing.
// ═══════════════════════════════════════════════════════════════════

import { FILLER_MEANINGS, FILLER_WORDS, PART_LEXICON } from '../constants/tunisian-car-lexicon';
import { COLOR_TOKENS, compactKey, contentTokens, hasAnyPosition, isPositionToken, levenshtein, normalizeForMatch } from '../chat/part-constraints';
import type { PositionRequest } from '../chat/part-constraints';
import type { CatalogLabel } from '../chat/advanced-search.service';
import { CATALOG_SPELLINGS, contradicts, matchedDimensions, sameWord } from './part-decision';
import { isArabic, soundKey, soundsLike, spokenForms, wordsOf } from './phonetics';

/** Usual French names → words used by the catalog. Also printed in the AI prompt. */
export const CATALOG_NAMES: ReadonlyArray<readonly [catalog: string, usual: readonly string[]]> = [
  ['OPTIQUE', ['phare', 'projecteur', 'feu avant']],
  ['LUNETTE', ['lunette arrière', 'vitre de coffre', 'vitre de malle', 'pare-brise arrière']],
  // MIROIRE is the glass alone; a customer's "miroir" is the whole mirror.
  ['RETROVISEUR', ['miroir', 'rétro']],
  ['CONDENSEUR', ['condenseur de climatisation', 'condenseur clim', 'radiateur de climatisation', 'radiateur clim']],
  ['CREMAILLERE', ['crémaillère de direction']],
  ['ALU', ['aluminium', 'alliage']],
  ['MALLE', ['coffre', 'hayon']],
  ['VITRE', ['vitre de porte', 'vitre de portière', 'glace de porte']],
  ['PORTE', ['portière']],
  ['RADIATEUR', ["radiateur d'eau", 'radiateur moteur', 'radiateur de refroidissement']],
  ['MONTE GLACE', ['lève-vitre', 'lève-glace']],
  ["COMBINE D'INSTRUMENT", ['compteur']],
  ['SIGLE', ['logo', 'emblème', 'monogramme', 'badge']],
  ['MARMITE ECHAPPEMENT', ['silencieux', "pot d'échappement"]],
  ['FILTRE HABITACLE', ['filtre à pollen', 'filtre de cabine', 'filtre de climatisation', 'filtre climatiseur', 'filtre clim']],
  ['BALAI ESSUIE GLACE', ["balai d'essuie-vitre"]],
  ['PLAQUETTES DE FREIN', ['plaquette', 'plaquettes']],
  ['LAMPE PLAFONNIER', ['plafonnier']],
  ['POST RADIO', ['poste radio', 'autoradio', 'radio']],
  ['BAFFLE', ['haut-parleur']],
  ['ANTIVOL DE DIRECTION', ['neiman']],
  ['ANTIBROUILLARD', ['phare antibrouillard', 'feu antibrouillard', 'feu de brouillard']],
  ['CLIM', ['climatisation', 'climatiseur']],
  ['CARBURANT', ['essence', 'gasoil']],
];

/** Above this number of more specific labels, a bare name is too vague to be answered. */
export const MAX_OTHER_KINDS = 3;

/** Words that announce the part itself or a set of it, not another part. */
const SET_WORDS = new Set(['jeu', 'kit', 'paire', 'ensemble', 'complet', 'appareil']);
/** "kit d'embrayage", "embrayage complet": the customer wants every piece of it. */
export const asksForSet = (name: string) => contentTokens(spaced(name)).some((token) => ['jeu', 'kit', 'ensemble', 'complet'].includes(token));

const usualNames = CATALOG_NAMES
  .flatMap(([catalog, usual]) => usual.map((name) => [contentTokens(spaced(name)).join(' '), contentTokens(spaced(catalog)).join(' ')] as const))
  .sort(([a], [b]) => b.length - a.length);

function spaced(text: string): string {
  return normalizeForMatch(text).replace(/[-/]/g, ' ');
}

/** "PORTE-BALAIS", "PORTE CLE": what holds something is not a door. */
const HELD = new RegExp(
  ' porte (balai|charbon|cle|carte|document|plaque|stylo|joint|fusible|gobelet|bouteille|bagage|monnaie|injecteur|outil|telephone|roue|velo|ski)s? ', 'g',
);

/** What the part is, in catalog words, without position. */
export function identityOf(text: string): string[] {
  let name = ` ${contentTokens(spaced(text)).map((token) => CATALOG_SPELLINGS[token] ?? token).join(' ')} `.replace(HELD, ' porte$1 ');
  // One replacement each: "plaquettes de frein" must not become "plaquettes de frein de frein".
  for (const [usual, catalog] of usualNames) {
    const alreadyThere = ` ${catalog} `.includes(` ${usual} `) && name.includes(` ${catalog} `);
    // "miroir de rétroviseur" names both: the first one is a part of the second, not its other name.
    const together = !` ${usual} `.includes(` ${catalog} `) && name.includes(` ${catalog} `);
    if (name.includes(` ${usual} `) && !alreadyThere && !together) name = name.replace(` ${usual} `, ` ${catalog} `);
  }
  // MECANISME LEVE-VITRE is the window lift itself; MECANISME PORTE is not the door.
  if (name.includes(' monte glace ')) name = name.replace(' mecanisme ', ' ');
  return [...new Set(contentTokens(name).filter((token) => !isPositionToken(token) && !SET_WORDS.has(token)))];
}

export const includesAll = (words: string[], wanted: string[]) =>
  wanted.every((word) => words.some((candidate) => sameWord(candidate, word)));

/** "3EME FEU STOP" is a FEU. */
export const headOf = (label: string): string | undefined => identityOf(label).find((word) => !/^\d/.test(word));

/** They go with a part, they are never the part itself: only for a customer who names them. */
const ACCESSORIES = [
  'support', 'joint', 'cache', 'enjoliveur', 'cable', 'relais', 'balai', 'portebalai', 'portecharbon', 'portejoint', 'agrafe', 'vis', 'fixation', 'clip', 'bouchon',
];
/** Other names of an accessory: "couvercle", "patte"... */
const ACCESSORY_NAMES: ReadonlyArray<readonly [accessory: string, usual: readonly string[]]> = [
  ['cache', ['couvercle', 'capuchon', 'protection', 'protecteur', 'garniture', 'habillage', 'plaque']],
  ['bouchon', ['couvercle', 'capuchon']],
  ['support', ['patte', 'silentbloc', 'fixation', 'attache', 'tampon']],
  ['agrafe', ['clip', 'attache', 'fixation']],
  ['clip', ['agrafe', 'attache', 'fixation']],
  ['fixation', ['attache', 'support', 'agrafe', 'vis', 'patte']],
  ['cable', ['fil', 'faisceau', 'commande']],
  ['enjoliveur', ['garniture', 'contour', 'moulure', 'baguette', 'cabochon', 'grille']],
  ['balai', ['caoutchouc', 'essuie', 'raclette']],
  ['joint', ['bague', 'caoutchouc', 'spi']],
  ['vis', ['boulon', 'ecrou']],
];

/** "ENJOLIVEUR ANTIBROUILLARD" for "antibrouillard": `names` = everything that says what the customer wants. */
export function isUnaskedAccessory(label: string, names: readonly string[]): boolean {
  // An accessory is asked for: "cache" may be ENJOLIVEUR in the catalog, the models tell them apart.
  const heads = names.map(headOf).filter((head): head is string => head !== undefined);
  if (heads.some((head) => ACCESSORIES.some((word) => sameWord(word, head)))) return false;
  const head = headOf(label);
  const accessory = ACCESSORIES.find((word) => head !== undefined && sameWord(word, head));
  if (!accessory) return false;
  const accepted = [accessory, ...ACCESSORY_NAMES.filter(([name]) => name === accessory).flatMap(([, usual]) => usual)];
  return !names.some((name) => shareWord(identityOf(name), accepted));
}

/**
 * "ROULEMENT AMORTISSEUR", "TOC AMORTISSEUR" next to "AMORTISSEUR AV D": another part, which only carries
 * the name of the requested one. Kept when the list has no label of exactly this name.
 */
export function withoutNeighbours<T extends { label: string }>(choices: readonly T[], name: string, names: readonly string[]): T[] {
  const wanted = identityOf(name);
  const isIt = (label: string) => includesAll(identityOf(label), wanted) && includesAll(wanted, identityOf(label));
  if (wanted.length === 0 || !choices.some(({ label }) => isIt(label))) return [...choices];
  const said = names.flatMap(identityOf);
  return choices.filter(({ label }) => {
    const head = headOf(label);
    return head === undefined || head === headOf(name) || said.some((word) => sameWord(word, head)) || !includesAll(identityOf(label), wanted);
  });
}

// ─── meaning of each word ─────────────────────────────────────────
/** One group of words of the message, as the AI understood it. */
export interface WordReading {
  written: string;
  /** French meaning, or "inconnu". */
  french: string;
  /** "phrase" = verb, greeting, link word...: it names nothing. Believed only when the code finds no part in the word. */
  role?: string;
}

type Proof = 'sure' | 'doubt' | 'unknown';
export interface UsefulWord {
  written: string;
  /** Best known meaning; empty when nobody knows. */
  meaning: string;
  proof: Proof;
  /** The proof is the agreement of two AI models, not the code: the label itself must be chosen by both. */
  agreed?: boolean;
}

const plain = (word: string) => (isArabic(word) ? word.replace(/[أإآ]/g, 'ا') : word.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
const fillers = new Set(FILLER_WORDS.flatMap((words) => wordsOf(words)).map(plain));
const fillerMeanings = new Set(FILLER_MEANINGS.flatMap((words) => wordsOf(words)).map(plain));
const lexicon = PART_LEXICON.flatMap(({ fr, words }) => words.map((word) => ({ fr, words: wordsOf(word).map(plain) })))
  .sort((a, b) => b.words.length - a.words.length);

const isFiller = (word: string) => fillers.has(word) || (/^\p{L}ال/u.test(word) && fillers.has(word.slice(1)));
export const isFillerWord = (word: string) => isFiller(plain(word));
/** Everyday word with one letter missing or changed ("nlawj"), unless the catalog has a word as close. */
const longFillers = [...fillers].filter((word) => !isArabic(word) && word.length >= 6);
const nearlyFiller = (word: string, catalogWord?: string) => {
  const distance = Math.min(...longFillers.map((filler) => levenshtein(word, filler)));
  return distance <= 1 && (!catalogWord || levenshtein(word, catalogWord) > distance + 1);
};
/** Car vocabulary, whatever the vehicle: a meaning found here is never small talk. */
const carWords = new Set([...PART_LEXICON.flatMap(({ fr }) => fr), ...CATALOG_NAMES.flatMap(([catalog, usual]) => [catalog, ...usual])]
  .flatMap((name) => contentTokens(spaced(name))));

/** "ma temchich", "ما تخدمش", "ma voiture": a negation or a possessive, not water. */
const NOT_WATER = new RegExp(
  "(?<![\\p{L}\\p{N}])(?:(?:ma|me|mé|ما)[\\s']*(?!b?[ai]?[9kqg]ad)[\\p{L}\\p{N}]+(?:ch|ش)|ma\\s+(?=voiture|auto|suzuki))(?![\\p{L}\\p{N}]|(?<=ma\\s)$)",
  'giu',
);

function matchesLexicon(written: string, known: string): boolean {
  const forms = spokenForms(written);
  if (forms.includes(known)) return true;
  // Two sounds are too few to recognise a short word by ear.
  const key = soundKey(known);
  return forms.some((form) => soundKey(form) === key && (key.length >= 3 || form.length >= 4));
}

/** One sound apart from a long lexicon word: useful to check the AI, too weak to guide it. */
function nearLexicon(word: string): { fr: readonly string[]; length: number } | null {
  const near = lexicon.find(({ words }) => words.length === 1 && soundKey(words[0]).length >= 6 && soundsLike(word, words[0]));
  return near ? { fr: near.fr, length: 1 } : null;
}

/** Lexicon entry starting at this word, the longest first. */
function lexiconAt(words: readonly string[], index: number): { fr: readonly string[]; length: number } | null {
  const hit = lexicon.find((entry) => entry.words.every((known, offset) => {
    const written = words[index + offset];
    return written !== undefined && matchesLexicon(written, known);
  }));
  // "par choc", "bare brize": one word written in two.
  const next = words[index + 1];
  const joined = next && !isPositionWord(next) ? words[index] + next : '';
  if (joined.length >= 6 && (hit?.words.length ?? 0) < 2) {
    const split = lexicon.find(({ words: known }) => known.length === 1 && soundKey(known[0]).length >= 5 && soundKey(known[0]) === soundKey(joined));
    if (split) return { fr: split.fr, length: 2 };
  }
  return hit ? { fr: hit.fr, length: hit.words.length } : null;
}

const NO_ARTICLES = new Set(['el', 'il', 'l', 'la', 'le', 'les', 'de', 'du', 'des', 'd', 'mta3', 'mtaa', 'mte3', 'ta3', 'متاع', 'تاع', 'ال']);

function usefulTokens(message: string): string[] {
  return wordsOf(message.replace(NOT_WATER, ' ')).map(plain).filter((word) => !NO_ARTICLES.has(word));
}

/** Lexicon meanings present in the message, printed as hints for the AI. */
export function lexiconHints(message: string): string[] {
  const words = usefulTokens(message);
  const hints: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const hit = isFiller(words[index]) || isPositionWord(words[index]) ? null : lexiconAt(words, index);
    if (!hit) continue;
    const written = words.slice(index, index + hit.length).join(' ');
    if (!hit.fr.some((meaning) => spaced(meaning) === written)) hints.push(`${written} = ${hit.fr.join(' ou ')}`);
    index += hit.length - 1;
  }
  return hints;
}

const shareWord = (a: string[], b: string[]) => a.some((word) => b.some((other) => sameWord(word, other)));

/**
 * Every word of the message that may carry a meaning, with its proof:
 * "sure" when the AI and the code agree, "doubt" when they do not or when
 * the AI is alone, "unknown" when nobody understands it.
 */
export function readUsefulWords(
  message: string,
  readings: readonly WordReading[],
  dictionary: (word: string) => string | undefined = () => undefined,
  ignored: ReadonlySet<string> = new Set(),
  catalogWords: ReadonlySet<string> = new Set(),
  partName = '',
  witness: readonly WordReading[] = [],
): UsefulWord[] {
  const words = usefulTokens(message);
  const useful: UsefulWord[] = [];
  const meaningsOf = (group: string[], source = readings) => source.filter(({ written }) => {
    const parts = wordsOf(written).map(plain);
    return group.some((word) => parts.includes(word));
  });
  const contentOf = (entries: readonly WordReading[]) => entries
    .flatMap(({ french }) => wordsOf(french).map(plain))
    .filter((token) => !NO_ARTICLES.has(token) && !fillerMeanings.has(token) && !token.startsWith('inconnu'));
  /** Meaning given by both models, or nothing. */
  const agreedMeaning = (group: string[]) => {
    const content = contentOf(meaningsOf(group));
    return shareWord(content, contentOf(meaningsOf(group, witness))) ? [...new Set(content)].join(' ') : '';
  };

  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (ignored.has(word) || /^\d+$/.test(word) || isFiller(word) || isPositionWord(word)) continue;

    const written = word.length >= 3 && catalogWords.has(word);
    const own = meaningsOf([word]);
    // The very word given by the AI is a better clue than a neighbour in the lexicon ("marmite" / "marwa7a").
    const heardByAi = own.some(({ french }) => wordsOf(french).map(plain).some((token) => token.length >= 4 && soundsLike(word, token)));
    const hit = lexiconAt(words, index) ?? (written || heardByAi ? null : nearLexicon(word));
    if (hit) {
      const group = words.slice(index, index + hit.length);
      const understood = meaningsOf(group).map(({ french }) => identityOf(french));
      const agreed = hit.fr.find((meaning) => understood.some((tokens) => shareWord(tokens, identityOf(meaning))))
        ?? hit.fr.find((meaning) => includesAll(identityOf(partName), identityOf(meaning)));
      const both = agreed ? '' : agreedMeaning(group);
      useful.push(both
        ? { written: group.join(' '), meaning: both, proof: 'sure', agreed: true }
        : { written: group.join(' '), meaning: agreed ?? hit.fr[0], proof: agreed ? 'sure' : 'doubt' });
      index += hit.length - 1;
      // "bouji d alumage": the rest of the same name.
      while (words[index + 1] && !lexiconAt(words, index + 1) && (agreed ?? '').split(/[^\p{L}]+/u).some((token) => token.length >= 4 && soundsLike(words[index + 1], token))) index++;
      continue;
    }

    // Written like the catalog: it needs no translation.
    if (written) {
      useful.push({ written: word, meaning: word, proof: 'sure' });
      continue;
    }

    // "It means nothing" is believed only when the word does not sound like a word of the catalog.
    const heardInCatalog = [...catalogWords].find((token) => token.length >= 4 && soundKey(token).length >= 3 && soundsLike(word, token));
    const meanings = own.flatMap(({ french }) => wordsOf(french).map(plain)).filter((token) => !NO_ARTICLES.has(token));
    if (meanings.length === 0 || meanings.some((token) => token.startsWith('inconnu'))) {
      // Forgotten in the list, but present in the name the AI gave to the part.
      const inName = identityOf(partName).find((token) => soundsLike(word, token));
      if (!inName && nearlyFiller(word, heardInCatalog)) continue;
      useful.push({ written: word, meaning: inName ?? word, proof: inName ? 'sure' : 'unknown' });
      continue;
    }
    const whole = soundsLike(word, meanings.join(''));
    const heard = meanings.filter((token) => whole || soundsLike(word, token) || (dictionary(word) && contentTokens(dictionary(word) ?? '').some((entry) => sameWord(entry, token))));
    if (heard.some((token) => isPositionToken(token) || POSITION_MEANINGS.has(token))) continue;
    if (meanings.some((token) => soundsLikePosition(word, token))) continue;
    if (heard.length > 0) {
      // "brise" is a state ("brisé"), except in the name of the part itself ("pare-brise").
      const named = heard.filter((token) => !fillerMeanings.has(token) || identityOf(partName).includes(token));
      if (named.length > 0) useful.push({ written: word, meaning: named.join(' '), proof: 'sure' });
      continue;
    }
    const content = meanings.filter((token) => !fillerMeanings.has(token));
    const smallTalk = own.every(({ role }) => role === 'phrase')
      && !content.some((token) => carWords.has(token) || [...catalogWords].some((known) => sameWord(known, token)));
    if (content.length === 0 || smallTalk) {
      const other = meaningsOf([word], witness);
      const nothing = other.length > 0 && (contentOf(other).length === 0 || other.every(({ role }) => role === 'phrase'));
      if (heardInCatalog && !nothing) useful.push({ written: word, meaning: heardInCatalog, proof: 'doubt' });
      continue;
    }
    const both = agreedMeaning([word]);
    useful.push(both ? { written: word, meaning: both, proof: 'sure', agreed: true } : { written: word, meaning: content.join(' '), proof: 'doubt' });
  }
  return useful;
}

/** The label has at least one word of this name. */
export const sharesName = (label: string, name: string) => shareWord(identityOf(label), identityOf(name));

/** Full names of the understood words: "bougie" is usually "bougie d'allumage". */
const usualWords = (useful: readonly UsefulWord[]) =>
  PART_LEXICON.filter(({ fr }) => useful.some(({ meaning }) => fr.includes(meaning))).flatMap(({ fr }) => fr.flatMap(identityOf));

// ─── labels that carry these words ────────────────────────────────
export interface ReviewInput {
  message: string;
  words: readonly WordReading[];
  /** French name of the part according to the AI. */
  partName: string;
  chosen: readonly CatalogLabel[];
  positions: PositionRequest;
  catalog: readonly CatalogLabel[];
  dictionary?: (word: string) => string | undefined;
  /** Words that name the vehicle. */
  ignored?: ReadonlySet<string>;
  /** Words as understood by the first model, when this reading is the second opinion. */
  witness?: readonly WordReading[];
}

export interface ReviewedChoice {
  chosen: CatalogLabel[];
  /** Among them, the labels with no other word than the requested name. */
  exact: CatalogLabel[];
  positions: PositionRequest;
  /** False: never answer without asking. */
  certain: boolean;
  /** The message names a part that the code recognises by itself. */
  namesPart: boolean;
  /** Labels whose extra words nobody mentioned: "AMPOULE ANTIBROUILLARD" for "ampoule". */
  narrower: CatalogLabel[];
  useful: UsefulWord[];
  /** Certain only if both models chose the label. */
  agreement: boolean;
  /** Words in common with some labels, nothing more: no real candidate. */
  weak: boolean;
  /** Number of words that say what the part is. */
  precision: number;
}

/** A front light is an OPTIQUE, a rear one a FEU; a side light "stop" is the rear lamp, the third one has no side. */
function lightOf(part: string[], positions: PositionRequest, catalog: readonly CatalogLabel[]): string[] {
  const light = part.length > 0 && part.every((word) => ['optique', 'feu', 'stop', 'lumiere', 'lampe'].includes(word));
  if (!light) return part;
  if (part.includes('stop') && positions.sides.length === 0) return part;
  if (positions.axes.includes('AR') || part.includes('stop')) return ['feu'];
  if (part[0] === 'feu' && positions.axes.length === 0) return part;
  return catalog.some(({ label }) => identityOf(label)[0] === 'optique') ? ['optique'] : part;
}

export function reviewReading(input: ReviewInput): ReviewedChoice {
  const { message, words, partName, chosen, catalog } = input;
  const catalogWords = new Set(catalog.flatMap(({ label }) => contentTokens(spaced(label))));
  const useful = readUsefulWords(message, words, input.dictionary, input.ignored, catalogWords, partName, input.witness);
  const proved = useful.filter(({ proof }) => proof !== 'unknown');
  // Two models can make the same mistake: a word they alone understand never chooses the part.
  const part = lightOf(identityOf(proved.filter(({ agreed }) => !agreed).map(({ meaning }) => meaning).join(' ')), input.positions, catalog);
  // "X of the boot" with an X that only the models understand: the part itself is not proved.
  const headProved = !proved[0]?.agreed;
  const identities = new Map(catalog.map((entry) => [entry, identityOf(entry.label)]));
  const identity = (entry: CatalogLabel) => identities.get(entry) ?? identityOf(entry.label);
  const headWord = (entry: CatalogLabel) => identity(entry).find((word) => !/^\d/.test(word));
  const isPart = (entry: CatalogLabel, wanted: string[]) => sameWord(headWord(entry) ?? '', wanted.find((word) => !/^\d/.test(word)) ?? '');

  const namesPart = part.length > 0 && catalog.some((entry) => isPart(entry, part));
  const result = (labels: CatalogLabel[], certain: boolean, exact: CatalogLabel[] = [], over: Partial<ReviewedChoice> = {}): ReviewedChoice => ({
    chosen: labels, exact, positions: withFrontSeat(message, input.positions, labels), certain, namesPart, useful,
    agreement: useful.some(({ agreed }) => agreed), weak: false, precision: part.length, ...over,
    narrower: labels.filter((entry) => !exact.includes(entry) && !includesAll([...part, ...usualWords(useful), ...identityOf(partName)], identity(entry))),
  });

  // "stop" alone may be the rear lamp or the third brake light.
  const ranked = part.some((word) => /^\d/.test(word));
  const alternatives = !part.includes('stop') ? [part] : ranked ? [['feu', ...part]] : [part, ['feu']];
  const named = part.length === 0 ? [] : catalog.filter((entry) =>
    // "PARECHOCS" written in one word is the same name.
    alternatives.some((wanted) => compactKey(identity(entry)) === compactKey(wanted)
      || (isPart(entry, wanted) && includesAll(identity(entry), wanted))));
  const sure = useful.every(({ proof }) => proof === 'sure');
  if (named.length > 0 && sure && headProved) {
    // "radiateur" is RADIATEUR before RADIATEUR CHAUFFAGE; "joint", with its many kinds, still needs a question.
    // The positioned variants stay: they answer a requested position, or call for a question about it.
    const exact = named.filter((entry) => includesAll(part, identity(entry)) || compactKey(identity(entry)) === compactKey(part));
    const precise = exact.filter((entry) => !hasAnyPosition(entry.positions));
    const bare = precise.length > 0 && named.length - exact.length <= MAX_OTHER_KINDS;
    return result(bare ? exact : named, true, exact);
  }

  // "pompe à huile moteur": no pump of this vehicle carries the word "moteur", so it tells them apart from nothing.
  // Too weak a proof for one model: both must choose the label.
  if (input.witness && sure && headProved && part.length > 1) {
    const family = catalog.filter((entry) => isPart(entry, part));
    const telling = part.filter((word) => family.some((entry) => includesAll(identity(entry), [word])));
    const near = family.filter((entry) => includesAll(identity(entry), telling));
    // "relais clim", "capteur température extérieure": the word left out may be another part, or another place.
    const left = part.filter((word) => !telling.includes(word));
    const harmless = left.every((word) => COLOR_TOKENS.has(word)) || (telling.length > 1 && !left.some((word) => ['int', 'ext'].includes(word)));
    if (near.length > 0 && harmless) return result(near, true, [], { agreement: true });
  }

  // Not proved: the nearest real labels, first by the words of the customer, then by the AI's reading.
  const understood = lightOf(identityOf(partName), input.positions, catalog);
  const nearest = [
    ...named,
    ...(understood.length > 0 ? catalog.filter((entry) => isPart(entry, understood) && includesAll(identity(entry), understood)) : []),
  ];
  if (nearest.length > 0) return result([...new Set(nearest)], false);
  const score = (entry: CatalogLabel) =>
    part.filter((word) => includesAll(identity(entry), [word])).length + (part.length > 0 && isPart(entry, part) ? 0.5 : 0);
  const best = Math.max(0, ...catalog.map(score));
  if (best >= 1) return result(catalog.filter((entry) => score(entry) === best), false, [], { weak: true });
  return result(chosen.filter((entry) => shareWord(identity(entry), understood)), false, [], { weak: true });
}

/**
 * Options of a question that the customer's reply designates, by its proved
 * words and its positions. Empty when the reply says nothing that the code can check.
 */
export function designatedOptions(options: readonly CatalogLabel[], useful: readonly UsefulWord[], positions: PositionRequest): CatalogLabel[] {
  const words = identityOf(useful.filter(({ proof }) => proof === 'sure').map(({ meaning }) => meaning).join(' '));
  if (words.length === 0 && !hasAnyPosition(positions)) return [];
  const possible = options.filter((option) => includesAll(identityOf(option.label), words) && !contradicts(positions, option.positions));
  const best = Math.max(0, ...possible.map((option) => matchedDimensions(positions, option.positions)));
  // A position that no option carries designates nothing: "the lower one" is not a label without position.
  if (hasAnyPosition(positions) && best === 0) return [];
  return possible.filter((option) => matchedDimensions(positions, option.positions) === best);
}

/** The words name this option precisely: all of it when it is alone, its main word or what tells it from the others otherwise. */
export function namesOption({ label }: CatalogLabel, words: string[], options: readonly CatalogLabel[]): boolean {
  if (words.length === 0) return true;
  if (options.length === 1) return includesAll(words, identityOf(label));
  const head = headOf(label);
  return head === undefined || includesAll(words, [head]) || options.every((option) => headOf(option.label) === head);
}

/** Short positions, as the catalog and the customers write them in a reply: "MALLE D", "av g". */
const SHORT_POSITIONS: Readonly<Record<string, readonly [keyof PositionRequest, string]>> = {
  d: ['sides', 'D'], g: ['sides', 'G'], av: ['axes', 'AV'], ar: ['axes', 'AR'], sup: ['levels', 'SUP'], inf: ['levels', 'INF'],
};

/**
 * Options that a short reply names, read without the AI. Null when one word of
 * the reply is not in the options: the AI must read it.
 */
export function namedOptions(reply: string, options: readonly CatalogLabel[]): CatalogLabel[] | null {
  const positions = withFrontSeat(reply, writtenPositions(reply), options);
  const optionWords = [...new Set(options.flatMap(({ label }) => identityOf(label)))];
  const words = wordsOf(reply).map(plain);
  const wanted: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (Object.hasOwn(SHORT_POSITIONS, word)) {
      const [dimension, value] = SHORT_POSITIONS[word];
      if (!positions[dimension].some((known) => known === value)) (positions[dimension] as string[]).push(value);
      continue;
    }
    if (isPositionWord(word) || isFiller(word) || NO_ARTICLES.has(word) || word === 'cote') continue;
    const hit = lexiconAt(words, index);
    const meanings = [word, ...(hit?.fr ?? [])].map(identityOf);
    const meaning = meanings.find((tokens) => tokens.length > 0 && includesAll(optionWords, tokens));
    if (!meaning) return null;
    wanted.push(...meaning);
    if (hit) index += hit.length - 1;
  }
  if (wanted.length === 0 && !hasAnyPosition(positions)) return null;
  const found = designatedOptions(options, [{ written: reply, meaning: wanted.join(' '), proof: 'sure' }], positions);
  // "la battrie" is not a yes to "CAUSSE BATTERIE ?": it is a request.
  if (!found.every((option) => namesOption(option, identityOf(wanted.join(' ')), options))) return null;
  // "amortisseur" again, or a position that no option has: nothing was chosen.
  return found.length === 0 || (found.length === options.length && options.length > 1) ? null : found;
}

// ─── positions written by the customer ────────────────────────────
const letters = (words: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, 'iu');
const WRITTEN: Array<[keyof PositionRequest, string, RegExp]> = [
  ['axes', 'AV', letters('[9k]odd?[ae]m(?:[ae]ni)?|devant|avant|av|قدام|القدام|(?:ال)?[أا]مامي(?:ة)?')],
  ['axes', 'AR', letters('(?:el|l|t)?t[ae]li|(?:lw|l?ou?)rani|l?wrani|l?w?ra|arri[eè]re|arr?|(?:ال|ل)?تالي|(?:ال)?وراني|(?:ال)?خلفي(?:ة)?')],
  ['sides', 'G', letters('l?[iy]s[ae]r|ysar|gauche|(?:el|l)?ch[ao]uff?[ei]u?r|conducteur|(?:ال)?شوفير|(?:ال)?سا[يئ]ق|(?:ال|ع)?يسار|اليسار|(?:ال)?[أا]يسر|(?:ال)?يسرى')],
  ['sides', 'D', letters('l?[iy]m[ie]n|ymin|droite?|(?:el|l)?passager|(?:ال)?يمين|(?:ال)?[أا]يمن|(?:ال)?يمنى')],
  ['levels', 'SUP', letters('fou[9k](?:ani)?|sup[ée]rieure?|(?:ال)?فوقاني')],
  ['levels', 'INF', letters('l?outani|louta|inf[ée]rieure?|(?:ال)?لوطاني')],
];

/** French position words written by ear. */
const HEARD: Array<[string, keyof PositionRequest, string]> = [
  ['avant', 'axes', 'AV'], ['arrière', 'axes', 'AR'], ['gauche', 'sides', 'G'], ['droite', 'sides', 'D'],
];

const POSITION_MEANINGS = new Set([
  'avant', 'devant', 'arriere', 'derriere', 'gauche', 'droite', 'droit', 'superieur', 'inferieur', 'haut', 'bas', 'dessus', 'dessous',
  'chauffeur', 'conducteur', 'passager',
]);
/** The usual ways to say a position, to recognise by ear a word that the AI already reads as this position. */
const SPOKEN_POSITIONS: ReadonlyArray<readonly [meanings: readonly string[], spoken: readonly string[]]> = [
  [['avant', 'devant'], ['9oddem', '9oddemani', 'avant', 'devant', 'قدام']],
  [['arriere', 'derriere'], ['teli', 'lteli', 'wrani', 'lwrani', 'arrière', 'تالي', 'وراني', 'خلفي']],
  [['gauche'], ['ysar', 'isar', 'lisar', 'gauche', 'يسار']],
  [['droite', 'droit'], ['ymin', 'imin', 'limin', 'droite', 'يمين']],
  [['superieur', 'haut', 'dessus'], ['fou9', 'fou9ani', 'supérieur', 'فوقاني']],
  [['inferieur', 'bas', 'dessous'], ['louta', 'loutani', 'inférieur', 'لوطاني']],
];
const soundsLikePosition = (word: string, meaning: string) =>
  SPOKEN_POSITIONS.some(([meanings, spoken]) => meanings.includes(meaning) && spoken.some((known) => soundsLike(word, known)));
const FRONT_SEAT = letters('(?:el|l)?ch[ao]uff?[ei]u?r|conducteur|(?:el|l)?pass?ager|(?:ال)?شوفير|(?:ال)?سا[يئ]ق');

/** "chauffeur", "passager": a front seat, with its side. */
export const namesFrontSeat = (message: string) => FRONT_SEAT.test(message);

export function isPositionWord(word: string): boolean {
  return hasAnyPosition(writtenPositions(word)) || FRONT_SEAT.test(word) || POSITION_MEANINGS.has(word);
}

/** Driver and passenger sit in front: "porte chauffeur" is the front one, also when this vehicle only has the rear one. */
export function withFrontSeat(message: string, positions: PositionRequest, labels: readonly CatalogLabel[]): PositionRequest {
  if (positions.axes.length > 0 || !FRONT_SEAT.test(message)) return positions;
  const front = labels.some((entry) => entry.positions.axes.includes('AV'));
  const onlyRear = labels.length > 0 && labels.every((entry) => entry.positions.axes.includes('AR'));
  return front || onlyRear ? { ...positions, axes: ['AV'] } : positions;
}

/** Positions stated with an unmistakable word: they count even when the AI overlooks them. */
export function writtenPositions(message: string): PositionRequest {
  const found: PositionRequest = { axes: [], sides: [], levels: [] };
  // Letters doubled by ear ("lissar") do not change the word.
  const single = message.replace(/([a-z])\1/gi, '$1');
  for (const [dimension, value, pattern] of WRITTEN) {
    if (pattern.test(message) || pattern.test(single)) (found[dimension] as string[]).push(value);
  }
  for (const word of wordsOf(message)) {
    // "durite" is a hose, however close it sounds to "droite".
    if (fillers.has(plain(word)) || isArabic(word) || lexiconAt([plain(word)], 0)) continue;
    for (const [french, dimension, value] of HEARD) {
      if (!found[dimension].some((known) => known === value) && soundsLike(word, french)) (found[dimension] as string[]).push(value);
    }
  }
  return found;
}
