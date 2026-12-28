// ═══════════════════════════════════════════════════════════════════
// Closed-list interpreter (docs/PLAN.md, section 2). The AI reads the
// customer's raw message and the numbered list of the parts that really
// exist for the vehicle, and answers with numbers only. Whatever is not in
// the list is dropped here; the choice itself is made by part-decision.ts.
// ═══════════════════════════════════════════════════════════════════

import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { AdvancedSearchService } from '../chat/advanced-search.service';
import type { CatalogLabel, VehicleSearchScope } from '../chat/advanced-search.service';
import { OpenAIService } from '../chat/openai.service';
import { compactKey, contentTokens, formatPositionCode, formatPositionLabel, hasAnyPosition, normalizeForMatch } from '../chat/part-constraints';
import type { PositionRequest } from '../chat/part-constraints';
import { SynonymsService } from '../synonyms/synonyms.service';
import { PART_LEXICON } from '../constants/tunisian-car-lexicon';
import { VehicleModelsService } from '../constants/vehicle-models.service';
import { clausesOf, splitMessage, withoutRefused } from './message-split';
import { agreedChoice, credibleChoices } from './part-agreement';
import type { Opinion } from './part-agreement';
import { PartGate, mergeAccepted, namesOfOtherTypes } from './part-gate';
import type { GateRequest, GateVerdict } from './part-gate';
import { ANSWER_CONFIDENCE, MAX_QUESTION_LABELS, contradicts, decidePart, elsewhere, mergeSpellings, placeIsClear, sameLabel, samePart, sameButPlace, sameButPosition, sameWord, siblingsOf, variantsOf, wherePlaced, withAllSpellings } from './part-decision';
import {
  CATALOG_NAMES, asksForSet, designatedOptions, headOf, identityOf, includesAll, isFillerWord, isPositionWord, isUnaskedAccessory, lexiconHints, namedOptions, namesFrontSeat, namesOption,
  readUsefulWords, reviewReading, sharesName, withFrontSeat, withoutNeighbours, writtenPositions,
} from './part-review';
import type { ReviewedChoice, WordReading } from './part-review';
import { isArabic, spokenForms, wordsOf } from './phonetics';

const KINDS = [
  'part', 'follow_up', 'greeting', 'thanks', 'service', 'diagnostic', 'other_brand', 'not_a_part', 'unclear',
] as const;
export type InterpretedKind = (typeof KINDS)[number];
/** Fixed texts that may hide a part the first model misheard. */
const UNSURE_KINDS: ReadonlySet<InterpretedKind> = new Set(['diagnostic', 'not_a_part', 'unclear']);
/** Kinds answered with a fixed text: no part may be shown, whatever the numbers say. */
const TEXT_ONLY_KINDS: ReadonlySet<InterpretedKind> = new Set(['diagnostic', 'other_brand']);
/** Answered with a fixed text too, unless the code recognises a part in the message: then a question is safer. */
const TEXT_KINDS: ReadonlySet<InterpretedKind> = new Set(['service', 'not_a_part', 'greeting', 'thanks']);

const CATALOG_TTL_MS = 10 * 60_000;
const MAX_CATALOGS = 100;
const MAX_ANSWERS = 2_000;
/** Different parts quoted in one question. */
const MAX_QUESTION_PARTS = 3;
const AI_TIMEOUT_MS = 8_000;
const AI_MAX_TOKENS = 2_000;
const MAX_IDS = 8;
/** Parts handled in one message; the others are named in the reply, never dropped in silence. */
const MAX_REQUESTS = 5;
const HISTORY_MESSAGES = 4;
const HISTORY_CHARS = 300;
const MESSAGE_CHARS = 1_000;
/** During an outage every customer would wait for the timeout: skip the AI for a while instead. */
const OUTAGE_FAILURES = 3;
const OUTAGE_COOLDOWN_MS = 60_000;

const VIN_PATTERN = /\b[A-HJ-NPR-Z0-9]{17}\b/gi;
const NUMBER_ANSWER = /^(?:le|la|l|n|no|num|numero|numéro|option|choix)?\s*[°#.:]?\s*(\d{1,2})\s*[.)!]*$/i;

const YES_ANSWER = /^(?:oui|ouais|ok|d'accord|ey|eyh|aywa|naam|na3am|نعم|اي|ايه|أيوه)[\s.!]*$/iu;

const NO_ANSWER = /^(?:non|nn|no|la|laa|lé|le|lela|aucun|aucune|لا|لالا)[\s.!]*$/iu;
/** "the first one", "ethenya": by rank in the question. */
const RANK_ANSWERS = [
  /^(?:(?:el|la|le|l)\s*)?(?:l?ouw?ela?|l?oula|l?owla|l?owel|premi[eè]re?|1ere?|1er|(?:ال)?[أا]ولى?)$/iu,
  /^(?:(?:el|la|le|l)\s*)?(?:e?th?[ea]n[iy]a?|e?theni[ae]|deuxi[eè]me|seconde?|2[eè]me|(?:ال)?ثاني[ةه]?)$/iu,
  /^(?:(?:el|la|le|l)\s*)?(?:e?th?[ea]l[ea]?th?a?|troisi[eè]me|3[eè]me|(?:ال)?ثالث[ةه]?)$/iu,
];
const NEGATION = /(?<![\p{L}\p{N}])(?:mouch|mouche|much|mush|mch|moch|pas|non|la|laa|موش|مش|لا)(?![\p{L}\p{N}])/iu;
const BOTH_ANSWER = /^(?:tous\s+)?(?:les\s+)?(?:deux|(?:el\s*|l)?(?:zouz|zoz|jouz|ethnin|thnin)|(?:ال)?زوز|(?:ال)?اثنين)[\s.!]*$/iu;

/** A question asked to the customer, as stored on the bot message. */
export interface PendingPartQuestion {
  labels: string[];
  /** Articles accepted by the gate under these labels. */
  partIds?: number[];
  wantsPrice: boolean;
  wantsStock: boolean;
  /** What the customer asked for, in French. */
  name?: string;
  /** False: the nearest labels only, the request was not fully understood. */
  understood?: boolean;
  /** Only the position is missing. */
  position?: boolean;
  /** Words of this request that nobody understands, quoted with the question. */
  unknown?: string[];
  /** Times it was asked without an answer. */
  asked?: number;
}

export interface LastShownPart {
  label: string;
  reference?: string;
  /** Articles accepted by the gate under this label. */
  partIds?: number[];
}

export interface InterpreterInput {
  message: string;
  history: { role: string; content: string }[];
  scope: VehicleSearchScope;
  pending?: PendingPartQuestion | null;
  /** Part or parts of the last answer. */
  lastShown?: LastShownPart | LastShownPart[] | null;
}

export type InterpreterOutcome =
  | { type: 'text'; kind: InterpretedKind }
  | {
      type: 'answer';
      choice: CatalogLabel;
      /** Set when the customer is still talking about the very article shown before. */
      reference?: string;
      positionUnspecified: boolean;
      followUp: boolean;
      /** Understood by the two AI models only: the reply starts with what was understood. */
      understoodByAi?: boolean;
      wantsPrice: boolean;
      wantsStock: boolean;
      confidence: number;
    }
  | {
      type: 'ask';
      choices: CatalogLabel[];
      /** False: the nearest labels only, the request was not fully understood. */
      understood: boolean;
      /** The part is clear, only its position is missing. */
      position: boolean;
      wantsPrice: boolean;
      wantsStock: boolean;
      confidence: number;
    }
  /** The control was impossible: nothing is shown nor asserted. */
  | { type: 'unverified' }
  /** Both models understand this part, and neither finds it in the list of the vehicle. */
  | { type: 'absent'; part: string }
  /** `followUp`: "how much?" with nothing on the screen. */
  | { type: 'none'; followUp?: boolean };

/** A request, for the last control before the customer sees anything. */
interface Demand {
  /** The customer's words about this part. */
  text: string;
  /** What was asked before, when the message answers a question; undefined for a request of its own. */
  previous?: string;
  /** French name of the part, alone and with its position. */
  name: string;
  part: string;
  /** Another name given by the first model: it must be the same part. */
  other?: string;
  positions: PositionRequest;
  /** Labels that carry this very name, whatever the models chose. */
  namesakes: CatalogLabel[];
  /** What the message itself names, and what the deciding model chose: refused by the gate, they leave a doubt. */
  own: string[];
  chosen: CatalogLabel[];
  /** Every word is recognised by the code, not only by the models. */
  proved: boolean;
  /** The part is clear: its absence may be announced. */
  understood: boolean;
  /** Words that nobody knows, or a passage shared with another request: never answered without asking. */
  doubtful: boolean;
  wholeSet: boolean;
  /** The models already hesitate. */
  searchNow: boolean;
  /** The deciding model did not hesitate. */
  confident: boolean;
  wantsPrice: boolean;
  wantsStock: boolean;
}

interface VehicleCatalog {
  /** Changes with the content of the list. */
  key: string;
  labels: CatalogLabel[];
  list: string;
  system: string;
  expiresAt: number;
}

/** One part asked for in the message. */
export interface RequestResult {
  /** French name of the part, or the customer's own words. */
  name: string;
  outcome: InterpreterOutcome;
  /** Words of this request that nobody understands. */
  unknown: string[];
  /** Internal: removed by the last control. */
  demand?: Demand;
  /** Went through the gate just now: its articles are already sorted out. */
  gated?: boolean;
}

export interface InterpreterResult {
  requests: RequestResult[];
  /** Words outside every request that nobody understands. */
  unknown: string[];
  /** Requests beyond the limit, in the customer's words. */
  postponed: string[];
  /** The customer refused the pending question. */
  declined: boolean;
  /** The pending question got its answer, or was narrowed. */
  answered: boolean;
  /** The AI did not answer: no part can be confirmed. */
  unavailable?: boolean;
}

interface AiReading {
  kind: InterpretedKind;
  /** Passage of the message about this part, quoted by the AI. */
  text: string;
  /** What the AI understood, for the log and the consistency check. */
  partName: string;
  chosen: CatalogLabel[];
  /** Other parts that the same words may describe; asked to the stronger model only. */
  others: CatalogLabel[];
  /** Positions as quoted by the AI, then those really written in the passage. */
  quoted: unknown;
  positions: PositionRequest;
  wantsPrice: boolean;
  wantsStock: boolean;
  confidence: number;
}

/** What one model understood, once checked by the code. */
interface Evaluation {
  requests: RequestResult[];
  unknown: string[];
  postponed: string[];
  answered: boolean;
  /** The main model reads an answer to the question, not a request. */
  reply?: boolean;
  /** Nothing left to clear up: a stronger model would bring nothing. */
  settled: boolean;
  /** Details for the log. */
  details: string[];
}

interface AiAnswer {
  request: string;
  words: WordReading[];
  readings: AiReading[];
}

/** A request once its share of the message is known. */
interface ReadRequest {
  reading: AiReading;
  text: string;
  /** Not separated from another request, or never quoted by the AI: question only. */
  doubtful: boolean;
}

const lexiconLine = ({ fr, words }: (typeof PART_LEXICON)[number]) => {
  const latin = words.filter((word) => !isArabic(word)).slice(0, 4);
  const arabic = words.filter(isArabic).slice(0, 2);
  return `${fr.join('/')} : ${[...latin, ...arabic].join(', ')}`;
};

const RULES = `
Tu es l'interprète du comptoir de pièces de rechange Suzuki en Tunisie. La liste numérotée ci-dessus contient TOUTES les pièces qui existent pour le véhicule du client. Tu lis son message et tu réponds avec les numéros de cette liste qui correspondent à ce qu'il demande. Tu n'inventes jamais de pièce.

LANGUE DU CLIENT
Il écrit en tunisien (lettres latines ou arabes), en français, en italien, souvent mélangés, à l'oreille et avec des fautes. Lis à voix haute et cherche le mot le plus proche par le son.
- Chiffres = lettres arabes : 7=ح, 9=ق, 3=ع, 5=خ, 8 ou 4=غ, 6=ط, 2=ء. Ils ne sont jamais une quantité ni une référence.
- L'article est souvent collé au mot (l, el, le, ll, z, d, t...), et les pluriels finissent en -et, -ouet, -at, -in.
- Sons confondus : p/b, v/f, k/c/q, g/j, e/i, o/ou/u, an/on/en, s/z/ch.
- Mots vides : demander, vouloir, chercher, avoir, « pour ma voiture », cassé, usé, neuf, un seul, s'il te plaît, mon frère. Ils ne changent pas la pièce.
- Un mot est soit un mot français ou italien déformé, soit un vrai mot arabe. Le lexique ci-dessous donne les plus courants. Beaucoup de pièces portent un nom imagé (partie du corps, objet de la maison) : c'est le sens automobile qui compte.

LEXIQUE TUNISIEN DE L'AUTOMOBILE (l'orthographe varie, les pluriels et les articles collés aussi)
${PART_LEXICON.map(lexiconLine).join('\n')}

COMPRENDRE AVANT DE CHOISIR
1. request_fr : la demande complète traduite en français, sans rien ajouter ni oublier.
2. words : TOUS les mots du message, un par un, dans l'ordre. written = le mot tel quel, arabic = le même mot en lettres arabes, french = son sens en français. Un mot de politesse ou de demande a aussi son sens (vouloir, prix, cassé...). Si tu ne connais pas un mot, écris exactement "inconnu" : ne devine jamais, un mot inconnu vaut mieux qu'un mot inventé. role = "piece" pour tout nom de pièce, d'objet, de matière ou de partie du corps, même si tu hésites ; "position" ; "phrase" pour une salutation, un verbe, un pronom, une liaison, une quantité, un état (cassé, neuf) ; "inconnu" pour un mot inconnu.
3. requests : une entrée par pièce demandée, dans l'ordre du message, sans en oublier aucune. Un message peut demander plusieurs pièces, liées par w, et, zid, zeda, و, une virgule ou rien. text = le passage du message qui parle de cette pièce, recopié lettre pour lettre, avec sa position et ses compléments, sans les autres pièces. « X mta3 Y », « X de Y » est UNE seule pièce, donc une seule entrée. Un message sans pièce a une seule entrée, avec son kind et tout le message dans text.
4. Seulement ensuite, choisis les numéros de chaque entrée. Chaque mot utile compte : « courroie de X » est une courroie, « bouchon de X » est un bouchon, pas X.

POSITIONS (seulement si le client l'écrit)
- avant (AV) : 9oddem, 9oddemani, قدام ; arrière (AR) : teli, lteli, wrani, تالي
- gauche (G) : ysar, isar, lisar, يسار, côté chauffeur, conducteur ; droite (D) : ymin, limin, يمين, côté passager
- supérieur (SUP) : fou9, fou9ani ; inférieur (INF) : louta, loutani
Pour chaque position, "word" recopie lettre pour lettre le mot du message qui la donne. Une position que le client n'a pas écrite vaut null : ne la déduis jamais de la pièce.

VOCABULAIRE DU CATALOGUE
Les libellés sont abrégés et contiennent des fautes : AV, AR, G, D, SUP, INF, INT, EXT. Le nom du catalogue peut différer du mot courant : cherche le sens, pas seulement les lettres.
${CATALOG_NAMES.map(([catalog, usual]) => `${catalog} = ${usual.join(', ')}`).join(' ; ')}.

CHOIX DES NUMÉROS (pour chaque entrée de requests)
1. Écris dans part_label_fr le nom français complet de la pièce demandée, sans position, avec tous ses mots.
2. Parcours TOUTE la liste et retiens les libellés qui désignent cette pièce elle-même, jamais son accessoire ou son voisin : un joint, un cache, un support, un bouchon, un bouton, un câble, une vis ou un moteur d'une pièce n'est pas cette pièce. Si le client demande l'accessoire, c'est l'accessoire qu'il faut.
3. Si le client donne une position, retiens les libellés de cette position, ou le libellé sans position s'il n'y en a pas d'autre.
4. S'il manque une précision (côté, avant ou arrière, modèle de la pièce), donne TOUS les numéros possibles, ${MAX_IDS} au maximum. Ne choisis pas à sa place.
5. Si aucun libellé ne désigne la pièce demandée, ids est vide. Ne donne pas la pièce la plus proche.

KIND (pour chaque entrée de requests)
- part : le message nomme une pièce, même avec un bonjour, un prix ou une panne de cette pièce.
- follow_up : le message ne nomme aucune pièce et parle de la DERNIÈRE PIÈCE AFFICHÉE (prix, disponibilité, l'autre côté...), ou répond à la QUESTION EN ATTENTE.
- greeting : salutation seule. thanks : remerciement ou au revoir seul.
- service : horaires, adresse, livraison, garantie, montage ou pose, échange, façon de commander ou de payer, même si une pièce est citée.
- diagnostic : panne ou symptôme sans nom de pièce.
- other_brand : pièce demandée pour une autre marque que Suzuki.
- not_a_part : objet ou sujet sans rapport avec une pièce automobile.
- unclear : incompréhensible.

QUESTION EN ATTENTE
Si elle existe et que le client y répond (position, mot, oui), ids contient seulement les numéros de ses choix qui correspondent à la réponse. S'il répond non, ids est vide. S'il demande une autre pièce, ignore la question.

CONFIANCE
confidence entre 0 et 1 : 0.9 si tu es certain du mot ET du libellé, 0.6 si tu hésites sur le sens d'un mot ou si le libellé porte un autre nom que la pièce demandée, 0.3 si tu devines.

EXEMPLES (forme seulement)
- « nlawej 3la sonda lambda » → une entrée : kind part, part_label_fr "sonde lambda", axis null, side null, level null, tous les numéros des sondes lambda
- « jante mta3 lwra zid sonda lambda » → deux entrées : text "jante mta3 lwra", part_label_fr "jante", axis AR ; text "sonda lambda", part_label_fr "sonde lambda"
- « jante mta3 lwra ba9adech » → kind part, wants_price true, part_label_fr "jante", axis {"value":"AR","word":"lwra"}
- « w ethmen ? » après une pièce → kind follow_up, wants_price true, ids []
- « el karhba tor3ech ki nemchi » → kind diagnostic, ids []

Réponds uniquement par un objet JSON avec les clés request_fr, words (written, arabic, french, role), requests (text, kind, part_label_fr, positions (axis AV|AR, side G|D, level SUP|INF, chacune null ou {"value","word"}), ids), wants_price, wants_stock, confidence.`;

/** The stronger model is asked in doubt: it must also say what else the customer may mean. */
const SECOND_OPINION_RULES = `
CHAMP other_ids (pour chaque entrée de requests)
Beaucoup de clients ne connaissent pas le nom de la pièce : ils la décrivent par sa matière, sa forme, sa place ou son rôle. Relis la demande complète, avec sa position, et imagine la voiture : quelles AUTRES pièces de la liste, d'un autre nom que celles de ids, cette description désigne-t-elle aussi bien dans la bouche d'un client ? Mets leurs numéros dans other_ids. Laisse other_ids vide si le client emploie le nom exact d'une pièce, et n'y mets jamais un accessoire, un voisin ou une pièce d'une autre position.`;

const object = (properties: Record<string, unknown>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const position = (values: string[]) => ({
  anyOf: [{ type: 'null' }, object({ value: { type: 'string', enum: values }, word: { type: 'string' } })],
});
/** Last look at the list before telling a customer that a part does not exist. */
const ABSENCE_RULES = `
Tu es magasinier de pièces de rechange Suzuki. La liste numérotée ci-dessus contient TOUTES les pièces du véhicule du client. Le comptoir s'apprête à répondre au client que la pièce qu'il demande n'y est PAS : une erreur ferait perdre la vente. Vérifie toute la liste, ligne par ligne.
Donne dans ids les numéros des libellés qui désignent cette pièce elle-même, même sous un autre nom de métier, un nom plus large (jeu, ensemble, bloc, appareil), un nom anglais, une abréviation ou une faute d'orthographe, et compatibles avec la position demandée ou sans position.
N'y mets jamais un accessoire de la pièce (support, joint, cache, enjoliveur, câble, relais, balai, ampoule, commande, moteur), une pièce voisine, ni la même pièce à une autre position. Si le client demande justement un accessoire, cherche cet accessoire sous tous ses noms (un cache peut s'appeler enjoliveur, garniture ou protecteur). Si la liste vend cette pièce en éléments séparés, donne ses éléments principaux. Si elle ne s'achète qu'avec un ensemble de la liste qui la contient (un mécanisme avec son moteur, un bloc optique avec son verre), donne cet ensemble. Si aucun libellé ne la désigne, ids est vide.
same_part : true si PIÈCE DEMANDÉE est bien la pièce que nomme le message du client ; false si le message demande autre chose, ne permet pas de le savoir, ou si AUTRE LECTURE est donnée et désigne une autre pièce.
Réponds uniquement par un objet JSON avec les clés same_part et ids.`;

/** The order matters: the AI understands the words first and picks the numbers last. */
const answerSchema = (more: Record<string, unknown> = {}) => object({
  request_fr: { type: 'string' },
  words: {
    type: 'array',
    items: object({
      written: { type: 'string' }, arabic: { type: 'string' }, french: { type: 'string' },
      role: { type: 'string', enum: ['piece', 'position', 'phrase', 'inconnu'] },
    }),
  },
  requests: {
    type: 'array',
    items: object({
      text: { type: 'string' },
      kind: { type: 'string', enum: [...KINDS] },
      part_label_fr: { type: ['string', 'null'] },
      positions: object({ axis: position(['AV', 'AR']), side: position(['G', 'D']), level: position(['SUP', 'INF']) }),
      ids: { type: 'array', items: { type: 'integer' } },
      ...more,
    }),
  },
  wants_price: { type: 'boolean' },
  wants_stock: { type: 'boolean' },
  confidence: { type: 'number' },
});
const ANSWER_SCHEMA = answerSchema();
const SECOND_OPINION_SCHEMA = answerSchema({ other_ids: { type: 'array', items: { type: 'integer' } } });
const ABSENCE_SCHEMA = object({ same_part: { type: 'boolean' }, ids: { type: 'array', items: { type: 'integer' } } });

function clip(text: string, max: number): string {
  return text.replace(VIN_PATTERN, '[VIN]').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Words that are neither small talk, nor a position, nor a number, nor a yes or a no: the message may name a part. */
const saysSomething = (message: string) => wordsOf(message).some((word) =>
  !isFillerWord(word) && !isPositionWord(word) && !/^\d+$/.test(word) && !YES_ANSWER.test(word) && !NO_ANSWER.test(word));

function withoutRefusedArticles(choice: CatalogLabel, accepted: readonly number[], catalog: readonly CatalogLabel[]): CatalogLabel {
  const partIds = [choice, ...namesOfOtherTypes([choice], catalog)].flatMap((entry) => entry.partIds).filter((id) => accepted.includes(id));
  return partIds.length === 0 ? choice : { ...choice, partIds };
}

/** "synchroniseur de 5e vitesse" and "SYNCHRO 5EME VITESSE": a word in common, whole or shortened. */
const shareWord = (a: string, b: string): boolean => {
  const [left, right] = [a, b].map((text) => normalizeForMatch(text).split(/[^a-z0-9]+/).filter((word) => word.length >= 4));
  return left.some((word) => right.some((other) => word.startsWith(other) || other.startsWith(word)));
};

const labelKey = (label: string) => label.replace(/\s+/g, ' ').trim().toUpperCase();

@Injectable()
export class PartInterpreterService {
  private readonly logger = new Logger(PartInterpreterService.name);
  private readonly catalogs = new Map<string, VehicleCatalog>();
  /** Messages already answered, for the same content of the same list. */
  private readonly answers = new Map<string, Evaluation>();
  /** The same first message, sent twice at the same moment, is read once. */
  private readonly reading = new Map<string, Promise<Evaluation | null>>();
  private readonly gate: PartGate;
  private consecutiveFailures = 0;
  private skipUntil = 0;

  constructor(
    private readonly openai: OpenAIService,
    private readonly search: AdvancedSearchService,
    private readonly synonyms: SynonymsService,
    private readonly vehicleModels: VehicleModelsService,
  ) {
    this.gate = new PartGate(openai, (details) => this.logger.log(`[INTERPRETER] ${details}`));
  }

  isEnabled(): boolean {
    return (process.env.PART_INTERPRETER ?? 'on').trim().toLowerCase() !== 'off';
  }

  /** For the previous circuit: the articles that are exactly the requested part. None when the control is impossible. */
  async acceptedProducts<T extends { designation?: string | null; designation2?: string | null }>(request: GateRequest, products: readonly T[]): Promise<T[]> {
    const names = (product: T) => ({ french: product.designation2 ?? '', english: product.designation ?? '' });
    try {
      const verdictOf = await this.gate.judge(request, products.map(names));
      return products.filter((product) => verdictOf(names(product)) === 'yes');
    } catch (error: any) {
      this.logger.warn(`[INTERPRETER] gate unavailable, nothing shown: ${error?.message ?? error}`);
      return [];
    }
  }

  /** Null when this vehicle has no list. */
  async interpret(input: InterpreterInput): Promise<InterpreterResult | null> {
    const catalog = await this.catalogFor(input.scope);
    if (catalog.labels.length === 0) return null;

    const find = (label: string) => catalog.labels.find((entry) => labelKey(entry.label) === labelKey(label));
    const known = (labels: string[]) => labels.map(find).filter((entry): entry is CatalogLabel => entry !== undefined);
    let options = known(input.pending?.labels ?? []);
    const accepted = [...(input.pending?.partIds ?? []), ...[input.lastShown ?? []].flat().flatMap(({ partIds }) => partIds ?? [])];
    const shown = [input.lastShown ?? []].flat();
    const last = known(shown.map(({ label }) => label));
    const complete = (interpreted: InterpreterResult): InterpreterResult => ({
      ...interpreted,
      // An article refused by the gate does not come back with the label.
      requests: interpreted.requests.map((request) => (request.outcome.type !== 'answer' || request.gated ? request
        : { ...request, outcome: { ...request.outcome, choice: withoutRefusedArticles(withAllSpellings(request.outcome.choice, catalog.labels), accepted, catalog.labels) } })),
    });

    // "2", "oui", "2 w zid ...": what answers the question is read without the AI.
    const plain = this.plainAnswers(input.message, options);
    const result: InterpreterResult = {
      requests: plain.choices.map((choice) => ({
        name: input.pending?.name ?? choice.label,
        outcome: {
          type: 'answer', choice, positionUnspecified: false, followUp: false, confidence: 1,
          wantsPrice: input.pending?.wantsPrice ?? false, wantsStock: input.pending?.wantsStock ?? false,
        },
        unknown: [],
      })),
      unknown: [], postponed: [], declined: plain.declined, answered: plain.choices.length > 0,
    };
    if (plain.choices.length > 0 || plain.declined) {
      this.log(input.message, `kind=plain labels=${JSON.stringify(plain.choices.map(({ label }) => label))} declined=${plain.declined}`);
      if (!plain.rest) return complete(result);
      options = [];
    } else if (plain.narrowed) {
      this.log(input.message, `kind=plain narrowed=${JSON.stringify(plain.narrowed.map(({ label }) => label))}`);
      const outcome: InterpreterOutcome = {
        type: 'ask', choices: plain.narrowed, understood: true, position: sameButPosition(plain.narrowed),
        wantsPrice: input.pending?.wantsPrice ?? false, wantsStock: input.pending?.wantsStock ?? false, confidence: 1,
      };
      return { ...result, requests: [{ name: input.pending?.name ?? plain.narrowed[0].label, outcome, unknown: [] }], answered: true };
    }

    const message = plain.rest || input.message;
    const understood = await this.understandInTurn({ ...input, message }, catalog, options, last, shown);
    if (!understood) return result.requests.length > 0 || result.declined ? complete(result) : { ...result, unavailable: true };
    result.requests.push(...understood.requests);
    result.answered ||= understood.answered;
    result.unknown = understood.unknown;
    result.postponed = understood.postponed;
    if (result.unknown.length + result.postponed.length > 0) {
      this.log(message, `unknown=${result.unknown.join('|') || '-'} postponed=${result.postponed.join('|') || '-'}`);
    }
    return complete(result);
  }

  /**
   * A message that names a part is read alone: the same request always gets the same answer,
   * and a part quoted just before never colours it. The conversation only helps the other messages.
   */
  private async understandInTurn(
    input: InterpreterInput, catalog: VehicleCatalog, options: CatalogLabel[], last: CatalogLabel[], shown: LastShownPart[],
  ): Promise<Evaluation | null> {
    const alone = () => this.understand({ ...input, history: [], pending: null, lastShown: null }, catalog, [], [], []);
    const inContext = () => this.understand(input, catalog, options, last, shown);
    if (options.length + last.length + input.history.length === 0) return alone();
    if (!saysSomething(input.message)) return inContext();
    // Several options: "the water one" is a choice, not a request for water.
    if (options.length > 1) {
      const [reply, request] = await Promise.all([inContext(), alone()]);
      if (reply?.answered || reply?.reply) return reply;
      return request && this.speaksForItself(request) ? request : reply ?? request;
    }
    const request = await alone();
    return !request || this.speaksForItself(request) ? request : (await inContext()) ?? request;
  }

  private speaksForItself({ requests }: Evaluation): boolean {
    return requests.some(({ outcome }) => (outcome.type === 'text' ? outcome.kind !== 'not_a_part' && outcome.kind !== 'unclear' : outcome.type !== 'none'));
  }

  /** One message, read, checked by the code, then by the gate. Null when the AI is unavailable. */
  private async understand(
    input: InterpreterInput, catalog: VehicleCatalog, options: CatalogLabel[], last: CatalogLabel[], shown: LastShownPart[],
  ): Promise<Evaluation | null> {
    if (options.length + last.length + input.history.length > 0) return this.readAndControl(input, catalog, options, last, shown);
    const key = `${catalog.key}|${input.message.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!?]+$/, '').trim()}`;
    const known = this.answers.get(key);
    if (known) return known;
    const pending = this.reading.get(key) ?? this.readAndControl(input, catalog, options, last, shown, key).finally(() => this.reading.delete(key));
    this.reading.set(key, pending);
    return pending;
  }

  /** `key`: where the answer is kept, when the message does not depend on the conversation. */
  private async readAndControl(
    input: InterpreterInput, catalog: VehicleCatalog, options: CatalogLabel[], last: CatalogLabel[], shown: LastShownPart[], key?: string,
  ): Promise<Evaluation | null> {
    const { message } = input;
    const context = { message, input, catalog: catalog.labels, options, last, shown };
    const main = await this.read(input, catalog, options, last) ?? await this.read(input, catalog, options, last);
    // One model down: the other one reads alone.
    const answer = main ?? (this.openai.hasSecondOpinion() ? await this.read(input, catalog, options, last, true) : null);
    if (!answer) return null;
    let complete = main !== null;
    let evaluation = this.evaluate(answer, context);
    evaluation.details.forEach((details) => this.log(message, details));
    if (main && !evaluation.settled && this.openai.hasSecondOpinion()) {
      const second = await this.read(input, catalog, options, last, true) ?? await this.read(input, catalog, options, last, true);
      if (second) {
        evaluation = this.evaluate(second, context, answer);
        evaluation.details.forEach((details) => this.log(message, `second opinion ${details}`));
      } else complete = false;
    }
    const requests = await Promise.all(evaluation.requests.map((request) => this.control(request, message, catalog)));
    evaluation = { ...evaluation, requests, reply: answer.readings.every(({ kind }) => kind === 'follow_up') };
    // An answer given during a failure is not the one to repeat.
    if (key !== undefined && complete && !requests.some(({ outcome }) => outcome.type === 'unverified')) {
      while (this.answers.size >= MAX_ANSWERS) this.answers.delete(this.answers.keys().next().value as string);
      this.answers.set(key, evaluation);
    }
    return evaluation;
  }

  /** The checks of the code on one AI answer. `first` is the answer of the main model when this one is the second opinion. */
  private evaluate(
    answer: AiAnswer,
    { message, input, catalog, options, last, shown }: {
      message: string; input: InterpreterInput; catalog: CatalogLabel[]; options: CatalogLabel[]; last: CatalogLabel[]; shown: LastShownPart[];
    },
    first?: AiAnswer,
  ): Evaluation {
    const rest = withoutRefused(message);
    const wanted = rest || message;
    const { requests, unknown, postponed } = this.shareOut(wanted, answer, catalog, first?.words);
    const result: Evaluation = { requests: [], unknown, postponed, answered: false, settled: unknown.length === 0, details: [] };
    for (const request of requests) {
      const { text } = request;
      const heard = first && this.sameRequest(request, first.readings);
      const { reading, review, witness } = this.withoutAccessories(
        request.reading, this.review(text, answer.words, request.reading, catalog, first?.words), heard,
      );
      const doubtful = request.doubtful || !rest;
      const decided = this.decide(reading, review, catalog, options, last, shown, { ...input, message: wanted }, doubtful, witness);
      const reply = decided.settled ? decided : !rest ? { outcome: { type: 'none' as const } } : {
        ...decided,
        ...this.weighOpinions(decided.outcome, reading, review, catalog, doubtful, witness && {
          reading: witness, review: this.review(text, first?.words ?? [], witness, catalog, answer.words), alone: this.partCount(first) === 1 && this.partCount(answer) === 1,
        }),
      };
      const controlled = !decided.trusted && !(reply.outcome.type === 'none' && reply.outcome.followUp) && !!rest;
      const demand = controlled ? this.demandOf({ ...request, doubtful }, reading, review, witness, catalog, decided.answered ? input.pending?.name ?? '' : undefined) : undefined;
      const missed = review.useful.filter(({ proof }) => proof === 'unknown' || (reply.outcome.type === 'none' && proof === 'doubt'));
      if (reply.answered) result.answered = true;
      result.requests.push(...[reply.outcome, ...(reply.others ?? [])].map((outcome) => ({
        name: reading.partName || review.useful.map(({ meaning }) => meaning).join(' ') || text,
        outcome,
        unknown: outcome.type === 'answer' || outcome.type === 'text' ? [] : missed.map(({ written }) => written),
        ...(demand ? { demand } : {}),
      })));
      // Asked although the AI names a part, or answered with a fixed text although it heard one: worth another look.
      const heardPart = answer.words.some(({ written, role }) => role === 'piece' && wordsOf(text).includes(wordsOf(written)[0] ?? ''));
      if (reply.outcome.type === 'none' || (reply.outcome.type === 'ask' && !reply.settled) || (reply.outcome.type === 'text' && heardPart && UNSURE_KINDS.has(reply.outcome.kind)) || missed.length > 0) {
        result.settled = false;
      }
      result.details.push(
        `kind=${reading.kind} request="${clip(answer.request, 120)}" text="${clip(text, 80)}" words=${review.useful.map((word) => `${word.written}:${word.meaning}:${word.proof}`).join('|') || '-'} ` +
          `part="${clip(reading.partName, 80)}" positions=${formatPositionCode(reading.positions) || '-'} ` +
          `labels=${JSON.stringify(reading.chosen.map(({ label }) => label))} doubtful=${request.doubtful} decision=${reply.outcome.type}`,
      );
    }
    return result;
  }

  /** A support, a seal or a cover is proposed only to a customer who names it. */
  private withoutAccessories(reading: AiReading, review: ReviewedChoice, witness?: AiReading): { reading: AiReading; review: ReviewedChoice; witness?: AiReading } {
    const names = [reading.partName, witness?.partName ?? '', ...review.useful.map(({ meaning }) => meaning)];
    const asked = (choices: CatalogLabel[]) => withoutNeighbours(choices.filter(({ label }) => !isUnaskedAccessory(label, names)), reading.partName, names);
    const clean = (reader: AiReading) => ({ ...reader, chosen: asked(reader.chosen), others: asked(reader.others) });
    return {
      reading: clean(reading),
      review: { ...review, chosen: asked(review.chosen), exact: asked(review.exact), narrower: asked(review.narrower) },
      witness: witness && clean(witness),
    };
  }

  /** Both models name the same part: "turbo" / "turbocompresseur". */
  private sameName(...readings: [AiReading, AiReading]): boolean {
    if (readings.some(({ kind, partName }) => kind !== 'part' || !partName.trim())) return false;
    const close = (a: string, b: string) => sameWord(a, b) || (Math.min(a.length, b.length) >= 5 && (a.startsWith(b) || b.startsWith(a)));
    const [mine, other] = readings.map(({ partName }) => identityOf(partName));
    return mine.some((word) => other.some((entry) => close(word, entry)));
  }

  /** What the last control needs: the customer's words, the part understood, and how well it is understood. */
  private demandOf(
    { text, doubtful }: ReadRequest, reading: AiReading, review: ReviewedChoice, witness: AiReading | undefined, catalog: CatalogLabel[], previous?: string,
  ): Demand {
    const named = [reading, witness].filter((reader): reader is AiReading => !!reader && reader.kind === 'part' && reader.partName.trim() !== '');
    const said = identityOf(review.useful.filter(({ proof }) => proof === 'sure').map(({ meaning }) => meaning).join(' '));
    const names = [...named.map(({ partName }) => identityOf(partName)), said].filter((name) => name.length > 0);
    const seat = namesFrontSeat(text) && review.positions.axes.length === 0 ? { ...review.positions, axes: ['AV' as const] } : review.positions;
    const same = !witness || this.sameName(reading, witness);
    const sure = review.useful.length > 0 && review.useful.every(({ proof }) => proof === 'sure');
    const unknown = review.useful.some(({ proof }) => proof === 'unknown');
    // Same name, every word proved: the first model may hesitate, because it finds nothing in the list.
    const understood = !doubtful && named.length === (witness ? 2 : 1) && (reading.confidence >= ANSWER_CONFIDENCE || (!witness && sure))
      && ((same && sure) || (!unknown && (!witness || witness.confidence >= ANSWER_CONFIDENCE)));
    return {
      text, previous, understood, doubtful: doubtful || unknown,
      name: reading.partName || witness?.partName || review.useful.map(({ meaning }) => meaning).join(' '),
      part: [reading.partName.toLowerCase(), formatPositionLabel(seat)].filter(Boolean).join(' '),
      ...(same || !witness ? {} : { other: witness.partName.toLowerCase() }),
      positions: review.positions,
      // The models left out a label that carries this very name: the gate must see it.
      namesakes: catalog.filter((entry) => !contradicts(review.positions, entry.positions)
        && names.some((name) => compactKey(identityOf(entry.label)) === compactKey(name))),
      // "the complete clutch": the catalog sells its elements.
      own: [reading.confidence >= ANSWER_CONFIDENCE ? identityOf(reading.partName) : [], said].filter((name) => name.length > 0).map((name) => compactKey(name)),
      chosen: reading.chosen,
      confident: reading.confidence >= ANSWER_CONFIDENCE,
      // A reply that does not say clearly which part it means never becomes a card.
      proved: !doubtful && sure && !review.agreement && previous === undefined,
      wholeSet: named.some(({ partName }) => /\b(?:kit|ensemble|complete?)\b/i.test(normalizeForMatch(partName))),
      searchNow: witness !== undefined,
      wantsPrice: reading.wantsPrice, wantsStock: reading.wantsStock,
    };
  }

  /**
   * The only way out for a part, shown or quoted: the gate compares its French and manufacturer names with the request.
   * Nothing accepted: the whole list is read once more, and what it gives goes through the gate too.
   */
  private async control({ demand, ...rest }: RequestResult, message: string, catalog: VehicleCatalog): Promise<RequestResult> {
    const { outcome } = rest;
    if (!demand || outcome.type === 'text') return rest;
    const request = { ...rest, gated: true };
    const { positions } = demand;
    const proposed = outcome.type === 'answer' ? [outcome.choice] : outcome.type === 'ask' ? outcome.choices : [];
    const gate = (choices: readonly CatalogLabel[]) => this.gate.check(
      { message: demand.text, name: demand.name, positions, previous: demand.previous },
      mergeSpellings(choices).map((choice) => withAllSpellings(choice, catalog.labels)), catalog.labels,
    );
    const refused = (type: 'none' | 'unverified') => ({ ...request, outcome: { type } });
    try {
      // The second look at the list starts with the gate when the models already hesitate: the customer waits once.
      const early = demand.searchNow && outcome.type !== 'answer' ? this.searchList(demand, message, catalog) : null;
      const named = [...proposed, ...demand.namesakes];
      let gated = await gate([...named, ...namesOfOtherTypes(named, catalog.labels)]);
      if (outcome.type === 'answer' && gated[0].verdict === 'yes') {
        const others = namesOfOtherTypes([gated[0].choice], gated.filter(({ verdict }) => verdict === 'yes').map(({ choice }) => choice));
        const [choice] = mergeAccepted([gated[0].choice, ...others]);
        return { ...request, outcome: { ...outcome, choice, positionUnspecified: outcome.positionUnspecified && !placeIsClear(choice, positions, catalog.labels) } };
      }
      const accepted = (...verdicts: GateVerdict[]) => gated.filter((entry) => verdicts.includes(entry.verdict)).map(({ choice }) => choice);
      let absent = false;
      if (accepted('yes').length === 0) {
        const search = await (early ?? this.searchList(demand, message, catalog));
        if (!search) return accepted('member', 'possible').length > 0 ? { ...request, outcome: this.questionAbout(accepted('member', 'possible'), demand) } : refused('unverified');
        const seen = new Set(gated.flatMap(({ choice }) => choice.partIds));
        gated = [...gated, ...await gate([...search.found, ...namesOfOtherTypes(search.found, catalog.labels)].filter(({ partIds }) => !partIds.some((id) => seen.has(id))))];
        // "bougies": a general name, but the whole list has one part of this name, which the models had chosen without a doubt.
        const [only, ...others] = mergeAccepted(wherePlaced(accepted('member', 'possible'), positions));
        if (outcome.type === 'answer' && only && others.length === 0 && !accepted('possible').some(({ partIds }) => partIds.some((id) => only.partIds.includes(id))) && search.found.every((choice) => sameLabel(choice, only))) {
          return { ...request, outcome: { ...outcome, choice: only, positionUnspecified: outcome.positionUnspecified && !placeIsClear(only, positions, catalog.labels) } };
        }
        absent = search.samePart && demand.understood && !demand.wholeSet;
        this.log(message, `search="${clip(demand.part, 80)}" found=${JSON.stringify(search.found.map(({ label }) => label))} same=${search.samePart} understood=${demand.understood}`);
      }

      const exact = mergeAccepted(accepted('yes'));
      if (exact.length > 0) {
        const decision = decidePart({ chosen: exact, catalog: catalog.labels, positions, confidence: demand.proved ? 1 : ANSWER_CONFIDENCE - 0.01, closed: true });
        // "the rear motor", and a label without position: the catalog marks the rear parts, this one is probably the front one.
        const front = decision.action === 'answer' && decision.positionUnspecified && positions.axes.includes('AR') && !hasAnyPosition(decision.choice.positions);
        // Found by the gate or by the second look alone: one source is not enough for a card.
        const chosen = decision.action === 'answer' && demand.chosen.some((entry) => sameLabel(entry, decision.choice) || entry.partIds.some((id) => decision.choice.partIds.includes(id)));
        if (decision.action === 'answer' && !front && chosen) {
          return { ...request, unknown: [], outcome: {
            type: 'answer', choice: decision.choice, followUp: false, wantsPrice: demand.wantsPrice, wantsStock: demand.wantsStock, confidence: 1,
            positionUnspecified: decision.positionUnspecified && !placeIsClear(decision.choice, positions, catalog.labels),
          } };
        }
        // "amortisseur": the one of the boot is a place of the same question.
        const places = decision.action === 'ask' && sameButPosition(decision.choices) ? [...decision.choices, ...elsewhere(decision.choices, accepted('elsewhere'))] : null;
        return { ...request, outcome: this.questionAbout(places ?? (decision.action === 'ask' ? decision.choices : [...exact, ...(chosen ? [] : accepted('possible'))]), demand) };
      }
      // The list has this very name, or a model chose this part and the gate sees another one: a real doubt, never an absence.
      // Not for an article of some types only, read strictly by the gate, whose French name has no word of the request: a false friend.
      const contested = () => gated.filter(({ verdict, choice }) => demand.own.includes(compactKey(identityOf(choice.label)))
        || (demand.confident && demand.chosen.some((entry) => sameLabel(entry, choice)) && ((verdict === 'other' && (!choice.onlyTypes || shareWord(demand.name, choice.label))) || headOf(choice.label) === headOf(demand.name) || includesAll(identityOf(demand.name), identityOf(choice.label)))))
        .map(({ choice }) => choice);
      const possible = accepted('member', 'possible').length > 0 ? accepted('member', 'possible') : contested();
      if (possible.length > 0) return { ...request, outcome: this.questionAbout(possible, demand) };
      return absent ? { ...request, outcome: { type: 'absent', part: demand.part }, unknown: [] } : refused('none');
    } catch (error: any) {
      this.logger.warn(`[INTERPRETER] gate unavailable, nothing shown: ${error?.message ?? error}`);
      return refused('unverified');
    }
  }

  /** One short question about accepted parts only. The positions of one part are one question, whatever their number. */
  private questionAbout(choices: readonly CatalogLabel[], { doubtful, positions, wantsPrice, wantsStock }: Demand): InterpreterOutcome {
    const distinct = mergeSpellings(wherePlaced(choices, positions));
    const position = sameButPosition(distinct) || sameButPlace(distinct);
    return {
      type: 'ask', choices: position ? distinct : distinct.slice(0, MAX_QUESTION_PARTS), understood: !doubtful || position, position,
      wantsPrice, wantsStock, confidence: ANSWER_CONFIDENCE,
    };
  }

  /** The stronger model reads the whole list once more, with the manufacturer names. Null when it cannot answer. */
  private async searchList({ part, other }: Demand, message: string, catalog: VehicleCatalog): Promise<{ samePart: boolean; found: CatalogLabel[] } | null> {
    const user = `PIÈCE DEMANDÉE : ${clip(part, HISTORY_CHARS) || '(non comprise)'}\n${other ? `AUTRE LECTURE : ${clip(other, HISTORY_CHARS)}\n` : ''}MESSAGE DU CLIENT : « ${clip(message, MESSAGE_CHARS)} »`;
    try {
      const answer = JSON.parse(await this.openai.completeJson(
        catalog.list + ABSENCE_RULES, user, AI_MAX_TOKENS, undefined, { timeoutMs: AI_TIMEOUT_MS, retryOnFailure: false, schema: ABSENCE_SCHEMA, secondOpinion: true },
      ));
      if (!Array.isArray(answer?.ids)) throw new Error('unexpected answer');
      const found = mergeSpellings(this.chosenLabels(answer.ids, catalog.labels)).filter((choice) => !contradicts(writtenPositions(part), choice.positions));
      return { samePart: answer.same_part === true, found };
    } catch (error: any) {
      this.logger.warn(`[INTERPRETER] list not read again: ${error?.message ?? error}`);
      return null;
    }
  }

  /** The request of the first model that speaks about the same words. */
  private sameRequest({ text }: ReadRequest, readings: AiReading[]): AiReading | undefined {
    const words = new Set(wordsOf(text).filter((word) => !isFillerWord(word)));
    const common = (reading: AiReading) => wordsOf(reading.text).filter((word) => words.has(word)).length;
    const [best] = [...readings].sort((a, b) => common(b) - common(a));
    return best && common(best) > 0 ? best : undefined;
  }

  private review(text: string, words: WordReading[], reading: AiReading, catalog: CatalogLabel[], witness?: WordReading[]): ReviewedChoice {
    return reviewReading({
      message: text, words, partName: reading.partName, chosen: reading.chosen, positions: reading.positions, catalog, witness,
      dictionary: (word) => this.dictionaryMeaning(word), ignored: this.vehicleModels.getNameTokens(),
    });
  }

  /** Every word of the message goes to a request, becomes a request of its own, or is reported as not understood. */
  private shareOut(message: string, answer: AiAnswer, catalog: CatalogLabel[], witness?: WordReading[]): { requests: ReadRequest[]; unknown: string[]; postponed: string[] } {
    const isPart = ({ kind }: AiReading) => kind === 'part' || kind === 'unclear';
    // "9oddem w teli" answers a question twice.
    const doubleReply = answer.readings.length > 1 && answer.readings.every(({ kind }) => kind === 'follow_up');
    const readings = answer.readings.some(isPart) && answer.readings.length > 1
      ? answer.readings.filter(({ kind }) => !['greeting', 'thanks', 'follow_up'].includes(kind))
      : answer.readings.slice(0, doubleReply ? undefined : 1);
    // A message without any part is read as a whole, as is a simple answer to a question.
    if (!doubleReply && !readings.some(({ kind }) => kind === 'part')) {
      return { requests: readings.slice(0, 1).map((reading) => ({ reading: this.within(reading, message), text: message, doubtful: false })), unknown: [], postponed: [] };
    }

    const parts = splitMessage(message, readings.map(({ text }) => text));
    // A passage made only of what the customer refuses is no request.
    for (let index = readings.length - 1; index >= 0 && readings.length > 1; index--) {
      if (parts[index].text) continue;
      parts.splice(index, 1);
      readings.splice(index, 1);
    }
    const requests: ReadRequest[] = readings.map((reading, index) => ({ reading, text: parts[index].text, doubtful: parts[index].joined }));
    const unknown: string[] = [];
    const catalogWords = new Set(catalog.flatMap(({ label }) => contentTokens(label)));
    for (const { text } of parts.slice(readings.length)) {
      const useful = readUsefulWords(
        text, answer.words, (word) => this.dictionaryMeaning(word), this.vehicleModels.getNameTokens(), catalogWords, '', witness,
      );
      if (useful.length === 0) {
        // "capot, 9oddem": a position alone completes the request before it.
        if (hasAnyPosition(writtenPositions(text))) requests[readings.length - 1].text += ` ${text}`;
        continue;
      }
      const named = useful.filter(({ proof }) => proof !== 'unknown');
      if (named.length === 0) {
        unknown.push(useful.map(({ written }) => written).join(' '));
        continue;
      }
      // Forgotten by the AI: never shown without asking.
      requests.push({
        text, doubtful: true,
        reading: { ...readings[0], kind: 'part', text, partName: named.map(({ meaning }) => meaning).join(' '), chosen: [], others: [], positions: writtenPositions(text) },
      });
    }

    // "retro limin w lisar": the second position is about the same part.
    for (let index = 1; index < readings.length; index++) {
      const words = wordsOf(requests[index].text).filter((word) => !isFillerWord(word));
      if (words.length === 0 || !words.every(isPositionWord)) continue;
      const part = wordsOf(requests[index - 1].text).filter((word) => !isPositionWord(word) && !isFillerWord(word));
      requests[index].text = [...part, ...words].join(' ');
      requests[index].doubtful = requests[index - 1].doubtful;
    }
    const complete = this.mergeComplements(requests, answer.words, catalog, witness)
      .map((request) => ({ ...request, reading: this.within(request.reading, request.text) }));
    return { requests: complete.slice(0, MAX_REQUESTS), unknown, postponed: complete.slice(MAX_REQUESTS).map(({ text }) => text) };
  }

  /** "roulement moyeu" cut in two by the AI: one part, when a label really carries both names. */
  private mergeComplements(requests: ReadRequest[], words: WordReading[], catalog: CatalogLabel[], witness?: WordReading[]): ReadRequest[] {
    const merged: ReadRequest[] = [];
    for (const request of requests) {
      const previous = merged.at(-1);
      if (previous?.doubtful && request.doubtful) {
        const text = `${previous.text} ${request.text}`;
        const reading = this.within({
          ...previous.reading, text, partName: `${previous.reading.partName} ${request.reading.partName}`,
          chosen: [...new Set([...previous.reading.chosen, ...request.reading.chosen])],
          others: [...new Set([...previous.reading.others, ...request.reading.others])],
        }, text);
        if (this.review(text, words, reading, catalog, witness).certain) {
          merged[merged.length - 1] = { reading, text, doubtful: false };
          continue;
        }
      }
      merged.push(request);
    }
    return merged;
  }

  /** Only the positions written in the passage of a request count for it. */
  private within(reading: AiReading, text: string): AiReading {
    return { ...reading, positions: this.positionsOf(reading.quoted, text) };
  }

  // ─── decision ───────────────────────────────────────────────────
  private decide(
    reading: AiReading,
    review: ReviewedChoice,
    catalog: CatalogLabel[],
    options: CatalogLabel[],
    last: CatalogLabel[],
    shown: LastShownPart[],
    input: InterpreterInput,
    doubtful: boolean,
    witness?: AiReading,
  ): { outcome: InterpreterOutcome; others?: InterpreterOutcome[]; answered?: boolean; settled?: boolean; /** Named by the customer, or already on the screen. */ trusted?: boolean } {
    const { kind, chosen } = reading;
    // What the code could prove decides; the AI's own confidence does not.
    const proved = review.useful.every(({ proof }) => proof === 'sure') ? 1 : ANSWER_CONFIDENCE - 0.01;
    if (TEXT_ONLY_KINDS.has(kind)) return { outcome: { type: 'text', kind }, settled: true };
    if (TEXT_KINDS.has(kind) && (!review.namesPart || (kind === 'service' && chosen.length === 0))) return { outcome: { type: 'text', kind }, settled: true };

    const otherRequest = review.certain && !review.chosen.some((choice) => options.includes(choice));
    const reply = otherRequest ? null : this.answerToQuestion(reading, review, options, input.message);
    if (reply) {
      const outcome = this.toOutcome(
        decidePart({ chosen: reply.chosen, catalog, positions: reading.positions, confidence: reply.certain ? 1 : ANSWER_CONFIDENCE - 0.01, closed: true }),
        {
          ...reading,
          wantsPrice: reading.wantsPrice || !!input.pending?.wantsPrice,
          wantsStock: reading.wantsStock || !!input.pending?.wantsStock,
        },
      );
      // The words prove nothing, but both models read the same option: the question is answered.
      const [picked] = reply.chosen;
      if (!reply.certain && reply.chosen.length === 1 && options.length > 1 && !NEGATION.test(input.message)) {
        if (!witness) return { outcome, answered: true };
        const same = witness.chosen.filter((choice) => options.includes(choice));
        if (same.length === 1 && same[0] === picked && reading.confidence >= ANSWER_CONFIDENCE) {
          return { outcome: this.toOutcome({ action: 'answer', choice: picked, positionUnspecified: false }, reading), answered: true, settled: true };
        }
      }
      return { outcome, answered: outcome.type !== 'none', settled: true, trusted: reply.certain };
    }

    // "how much?", "and the left one?": the part is the one on the screen.
    // "w lisar ?": a position alone moves this part, whatever the AI calls the message.
    const onlyPosition = review.useful.length === 0 && hasAnyPosition(reading.positions);
    if (last.length > 0 && !review.namesPart && (onlyPosition || (kind === 'follow_up' && chosen.every((choice) => last.includes(choice))))) {
      if (!hasAnyPosition(reading.positions)) {
        const [outcome, ...others] = (chosen.length > 0 ? chosen : last).map((choice): InterpreterOutcome => ({
          type: 'answer', choice, reference: shown.find(({ label }) => labelKey(label) === labelKey(choice.label))?.reference,
          positionUnspecified: false, followUp: true, wantsPrice: reading.wantsPrice, wantsStock: reading.wantsStock, confidence: proved,
        }));
        return { outcome, others, settled: true, trusted: true };
      }
      const moved = last.map((choice) => this.moveLastPart(choice, withFrontSeat(input.message, reading.positions, siblingsOf(choice, catalog)), proved, catalog));
      const [only] = moved;
      // The catalog does not place this part: showing it again would not answer "and the lower one?".
      if (moved.length === 1 && only.action === 'answer' && only.positionUnspecified) {
        return { outcome: this.toOutcome({ action: 'ask', choices: [only.choice] }, reading), settled: true, trusted: true };
      }
      if (moved.length === 1) return { outcome: this.toOutcome(only, reading), settled: true, trusted: true };
      // Several parts on the screen: only the customer knows which one is meant.
      const choices = [...new Set(moved.flatMap((decision) => (decision.action === 'answer' ? [decision.choice] : decision.action === 'ask' ? decision.choices : [])))];
      return { outcome: this.toOutcome(choices.length > 0 ? { action: 'ask', choices } : { action: 'none' }, reading), settled: true, trusted: true };
    }

    const certain = review.certain && !doubtful && !TEXT_KINDS.has(kind);
    const possible = (choice: CatalogLabel) => !contradicts(review.positions, choice.positions);
    const pickedBy = (reader: AiReading, choice: CatalogLabel) => reader.chosen.some((entry) => samePart(entry, choice));
    // A label without any word of the request is only worth a question when the stronger model chose it ("the glass behind" = LUNETTE).
    const name = [reading.partName, ...review.useful.map(({ meaning }) => meaning)].join(' ');
    const picked = chosen.filter((choice) => possible(choice) && (sharesName(choice.label, name) || !!witness));
    /** The stronger model chose this part only, and the first one had it among its choices. */
    const agreed = (choice: CatalogLabel) => !!witness && pickedBy(witness, choice) && picked.length > 0 && picked.every((entry) => samePart(entry, choice));
    // In doubt, what the AI chose comes before the labels that only share some words with the request.
    const pool = certain ? review.chosen : [...new Set([...picked, ...(review.weak && picked.length > 0 ? [] : review.chosen)])];
    const decision = decidePart({
      chosen: pool.length > 0 ? pool : review.chosen, catalog, positions: review.positions, confidence: certain ? 1 : ANSWER_CONFIDENCE - 0.01,
    });
    // The code found a part that the AI did not choose, or that only the agreement of both models could prove: a question.
    if (decision.action === 'answer' && !(review.agreement ? agreed(decision.choice) : pickedBy(reading, decision.choice))) {
      return { outcome: this.toOutcome({ action: 'ask', choices: mergeSpellings([...picked, decision.choice]).slice(0, MAX_QUESTION_LABELS) }, reading, false) };
    }
    // "the rear motor", and a label without position: the catalog marks the rear parts, this one is probably the front one.
    if (decision.action === 'answer' && decision.positionUnspecified && review.positions.axes.includes('AR') && !hasAnyPosition(decision.choice.positions)) {
      return { outcome: this.toOutcome({ action: 'ask', choices: mergeSpellings([decision.choice, ...picked]).slice(0, MAX_QUESTION_LABELS) }, reading, false) };
    }
    // The labels chosen by the AI open the list: those of the code may only share a word with the request.
    const doubt = !certain || review.agreement;
    const listed = decision.action === 'ask' && doubt && picked.length > 0
      ? { action: 'ask' as const, choices: mergeSpellings([...picked, ...decision.choices]).slice(0, MAX_QUESTION_LABELS) }
      : decision;
    // A longer name that does not carry the requested position, or says what nobody asked for, may be another part.
    if (decision.action === 'answer' && !review.exact.includes(decision.choice)
      && (decision.positionUnspecified || (review.narrower.some(({ label }) => label === decision.choice.label)
        && !(review.precision > 1 && agreed(decision.choice))))) {
      return { outcome: this.toOutcome({ action: 'ask', choices: [decision.choice] }, reading) };
    }
    // A word that nobody knows next to a part that everybody knows: the part itself stays clear.
    const clear = certain || (review.namesPart && !doubtful && review.useful.every(({ proof }) => proof !== 'doubt'));
    if (decision.action === 'ask' && clear) {
      // Ask for the position of the requested part only; its neighbours in the catalog would blur the question.
      const variants = decidePart({
        chosen: variantsOf(review.exact, review.chosen), catalog, positions: review.positions, confidence: ANSWER_CONFIDENCE - 0.01, closed: true,
      });
      const question = variants.action === 'ask' && sameButPosition(variants.choices) ? variants : sameButPosition(decision.choices) ? decision : null;
      if (question?.action === 'ask') {
        if (!hasAnyPosition(review.positions)) question.choices = mergeSpellings([...question.choices, ...elsewhere(question.choices, catalog)]);
        // "the glass behind": the AI also sees another part at this place.
        const seen = chosen.filter(possible);
        const others = seen.filter((choice) => !question.choices.some((entry) => samePart(entry, choice)));
        const choices = mergeSpellings([...others, ...question.choices]).slice(0, MAX_QUESTION_LABELS);
        const otherPart = seen.length > 0 && others.length === seen.length;
        if (others.length > 0 && (otherPart || witness || hasAnyPosition(review.positions))) return { outcome: this.toOutcome({ action: 'ask', choices }, reading) };
        return { outcome: this.toOutcome(question, reading, true, true) };
      }
    }
    return { outcome: this.toOutcome(listed, reading, certain && !doubt, false) };
  }

  private partCount(answer?: AiAnswer): number {
    return (answer?.readings ?? []).filter(({ kind }) => kind === 'part' || kind === 'unclear').length;
  }

  /** A new request that the code could not settle: the agreement of both models, or a question about credible parts only. */
  private weighOpinions(
    outcome: InterpreterOutcome,
    reading: AiReading,
    review: ReviewedChoice,
    catalog: CatalogLabel[],
    doubtful: boolean,
    first?: { reading: AiReading; review: ReviewedChoice; alone: boolean },
  ): { outcome: InterpreterOutcome } {
    if (outcome.type === 'answer') return { outcome: review.agreement ? { ...outcome, understoodByAi: true } : outcome };
    if (outcome.type === 'text') return { outcome };
    // "how do I order?": a word sounds like a part, but both models read a plain question.
    if (TEXT_KINDS.has(reading.kind) && first?.reading.kind === reading.kind && reading.chosen.length + first.reading.chosen.length === 0) {
      return { outcome: { type: 'text', kind: reading.kind } };
    }
    const opinion = (reader: AiReading, { useful }: ReviewedChoice): Opinion => ({
      chosen: reader.chosen, others: reader.others, confidence: reader.confidence, name: reader.partName, useful,
    });
    const second = opinion(reading, review);
    const other = first && opinion(first.reading, first.review);
    // Several parts in the message: the models may not have cut it at the same place.
    const agreed = other && first.alone && !doubtful ? agreedChoice(other, second, review.positions, catalog) : null;
    if (agreed) {
      return { outcome: { ...this.toOutcome({ action: 'answer', choice: agreed, positionUnspecified: false }, reading), understoodByAi: true } as InterpreterOutcome };
    }

    const asked = outcome.type === 'ask' ? outcome.choices : [];
    const credible = credibleChoices(other, second, review.positions, catalog, asked, asksForSet(reading.partName));
    if (credible.length === 0) {
      const followUp = !review.namesPart && review.useful.length === 0 && (reading.kind === 'follow_up' || reading.wantsPrice || reading.wantsStock);
      return { outcome: { type: 'none', ...(followUp ? { followUp } : {}) } };
    }
    // Only the position is missing, and nobody sees another part.
    if (outcome.type === 'ask' && outcome.position && credible.every((entry) => asked.some((choice) => samePart(choice, entry)))) return { outcome };
    const understood = outcome.type === 'ask' && outcome.understood;
    return { outcome: this.toOutcome({ action: 'ask', choices: credible.slice(0, MAX_QUESTION_LABELS) }, reading, understood) };
  }

  /** The options designated by the customer's reply, or null when it is a new request. */
  private answerToQuestion(reading: AiReading, review: ReviewedChoice, options: CatalogLabel[], message: string): { chosen: CatalogLabel[]; certain: boolean } | null {
    if (options.length === 0) return null;
    const kept = reading.chosen.filter((choice) => options.includes(choice));
    const designated = designatedOptions(options, review.useful, withFrontSeat(message, reading.positions, options));
    const onlyPosition = reading.chosen.length === 0 && hasAnyPosition(reading.positions);
    if (kept.length === 0 && !onlyPosition && designated.length === 0) return null;

    // Both sources must designate the same option: a choice made by the AI alone is still a question.
    const proved = review.useful.every(({ proof }) => proof === 'sure');
    const agreed = kept.length === 0 || kept.some((choice) => designated.includes(choice));
    const said = identityOf(review.useful.map(({ meaning }) => meaning).join(' '));
    if (designated.length > 0 && proved && agreed && designated.every((option) => namesOption(option, said, options))
      && (designated.length < options.length || options.length === 1)) {
      return { chosen: designated, certain: true };
    }
    // "ey hedhika" to a single proposal.
    const confirmed = options.length === 1 && kept.length === 1 && review.useful.length === 0 && !hasAnyPosition(reading.positions)
      && wordsOf(message).some((word) => YES_ANSWER.test(word)) && !NEGATION.test(message) && !wordsOf(message).some((word) => /^\d+$/.test(word));
    if (kept.length > 0) return { chosen: kept, certain: confirmed };
    return { chosen: designated.length > 0 ? designated : options, certain: false };
  }

  /** Same part, new position; what the customer does not repeat is kept when such a part exists. */
  private moveLastPart(last: CatalogLabel, positions: PositionRequest, confidence: number, catalog: CatalogLabel[]) {
    const merged: PositionRequest = {
      axes: positions.axes.length > 0 ? positions.axes : last.positions.axes,
      sides: positions.sides.length > 0 ? positions.sides : last.positions.sides,
      levels: positions.levels.length > 0 ? positions.levels : last.positions.levels,
    };
    const kept = decidePart({ chosen: [last], catalog, positions: merged, confidence });
    return kept.action === 'none' ? decidePart({ chosen: [last], catalog, positions, confidence }) : kept;
  }

  private toOutcome(decision: ReturnType<typeof decidePart>, reading: AiReading, understood = true, position?: boolean): InterpreterOutcome {
    const { wantsPrice, wantsStock, confidence } = reading;
    switch (decision.action) {
      case 'answer':
        return {
          type: 'answer', choice: decision.choice, positionUnspecified: decision.positionUnspecified,
          followUp: false, wantsPrice, wantsStock, confidence,
        };
      case 'ask':
        return {
          type: 'ask', choices: decision.choices, understood, position: position ?? (understood && sameButPosition(decision.choices)),
          wantsPrice, wantsStock, confidence,
        };
      default:
        return { type: 'none' };
    }
  }

  /** "2", "le 2", "n°2" or "٢", "1 et 2", "lisar", "lisar w limin", "les deux", "oui" to a single proposal, "non": read without the AI. */
  private plainAnswers(message: string, options: CatalogLabel[]): { choices: CatalogLabel[]; declined: boolean; rest: string; narrowed?: CatalogLabel[] } {
    const choices: CatalogLabel[] = [];
    if (options.length === 0) return { choices, declined: false, rest: '' };
    if (options.length === 2 && BOTH_ANSWER.test(message.trim())) return { choices: [...options], declined: false, rest: '' };
    const latin = message.replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660)).trim();
    const named = (text: string) => (NEGATION.test(text) || NUMBER_ANSWER.test(text) ? null : namedOptions(text, options));
    const one = (text: string): CatalogLabel | undefined => {
      if (options.length === 1 && YES_ANSWER.test(text)) return options[0];
      const match = NUMBER_ANSWER.exec(text);
      if (match) return options[Number(match[1]) - 1];
      const designated = named(text);
      if (designated?.length === 1) return designated[0];
      const rank = options.length > 1 ? RANK_ANSWERS.findIndex((pattern) => pattern.test(text)) : -1;
      return rank >= 0 ? options[rank] : undefined;
    };
    const whole = one(latin);
    if (whole) return { choices: [whole], declined: false, rest: '' };
    // "avant", when the part exists in front on both sides: only the side is still missing.
    const narrowed = named(latin);
    if (narrowed && narrowed.length > 1) return { choices, declined: false, rest: '', narrowed };
    if (NO_ANSWER.test(latin)) return { choices, declined: true, rest: '' };

    const clauses = clausesOf(latin);
    let read = 0;
    let declined = false;
    for (; read < clauses.length; read++) {
      const choice = one(clauses[read]);
      if (choice) choices.push(choice);
      else if (read === 0 && NO_ANSWER.test(clauses[read])) declined = true;
      else break;
    }
    const rest = clauses.slice(read);
    // "oui, limin": the rest is about the same part, the AI must read the whole reply.
    if (choices.length > 0 && rest.every((clause) => wordsOf(clause).every(isFillerWord))) return { choices: [...new Set(choices)], declined, rest: '' };
    const nothingNew = rest.length > 0 && rest.every((clause) => wordsOf(clause).every((word) => /^\d+$/.test(word) || isFillerWord(word) || isPositionWord(word)));
    if (nothingNew) return { choices: [], declined: false, rest: '' };
    return { choices: [...new Set(choices)], declined, rest: read > 0 ? rest.join(', ') : '' };
  }

  // ─── AI ─────────────────────────────────────────────────────────
  private async read(
    input: InterpreterInput,
    catalog: { labels: CatalogLabel[]; system: string },
    options: CatalogLabel[],
    last: CatalogLabel[],
    secondOpinion = false,
  ): Promise<AiAnswer | null> {
    if (Date.now() < this.skipUntil) return null;
    try {
      const raw = await this.openai.completeJson(
        secondOpinion ? catalog.system + SECOND_OPINION_RULES : catalog.system,
        this.userPrompt(input, catalog.labels, options, last),
        AI_MAX_TOKENS,
        undefined,
        { timeoutMs: AI_TIMEOUT_MS, retryOnFailure: false, schema: secondOpinion ? SECOND_OPINION_SCHEMA : ANSWER_SCHEMA, secondOpinion },
      );
      const answer = this.parse(raw, input.message, catalog.labels);
      this.consecutiveFailures = 0;
      return answer;
    } catch (error: any) {
      // Without the second opinion, the customer gets the question he would have had anyway.
      if (secondOpinion) {
        this.logger.warn(`[INTERPRETER] second opinion unavailable: ${error?.message ?? error}`);
        return null;
      }
      this.consecutiveFailures++;
      if (this.consecutiveFailures >= OUTAGE_FAILURES) {
        this.skipUntil = Date.now() + OUTAGE_COOLDOWN_MS;
        this.consecutiveFailures = 0;
      }
      this.logger.warn(`[INTERPRETER] AI unavailable, previous circuit used: ${error?.message ?? error}`);
      return null;
    }
  }

  private userPrompt(
    input: InterpreterInput,
    labels: CatalogLabel[],
    options: CatalogLabel[],
    last: CatalogLabel[],
  ): string {
    const numbered = (entry: CatalogLabel) => `${labels.indexOf(entry) + 1}. ${entry.label}`;
    const history = input.history
      .slice(-HISTORY_MESSAGES)
      .map(({ role, content }) => `${role === 'user' ? 'Client' : 'Comptoir'} : ${clip(content, HISTORY_CHARS)}`);
    return [
      `CONVERSATION RÉCENTE :\n${history.join('\n') || '(aucune)'}`,
      `DERNIÈRE PIÈCE AFFICHÉE : ${last.map(numbered).join(' ; ') || '(aucune)'}`,
      `QUESTION EN ATTENTE : ${options.length > 0 ? options.map(numbered).join(' ; ') : '(aucune)'}`,
      `LEXIQUE DE CE MESSAGE : ${lexiconHints(input.message).join(' ; ') || '(aucun)'}`,
      `DICTIONNAIRE (indices, parfois faux) : ${this.dictionaryHints(input.message, labels) || '(aucun)'}`,
      ...(last.length > 0 || options.length > 0 ? [] : ['Rien n\'est affiché ni en attente : kind ne peut pas être follow_up.']),
      `MESSAGE DU CLIENT : « ${clip(input.message, MESSAGE_CHARS)} »`,
    ].join('\n\n');
  }

  /** Entries of the managed Tunisian dictionary found in the message, when they lead to a word of this vehicle's list. */
  private dictionaryHints(message: string, labels: CatalogLabel[]): string {
    const listed = new Set(labels.flatMap(({ label }) => contentTokens(label)));
    const hints = new Set<string>();
    for (const word of message.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((part) => part.length >= 3)) {
      const bare = word.replace(/^(?:el|l)(?=.{3})/, '');
      const singular = [word, bare].map((form) => form.replace(/(?:ouet|yet|et|at|in|s)$/, ''));
      // A word written like the catalog needs no hint.
      if ([word, bare, ...singular].some((form) => listed.has(normalizeForMatch(form)))) continue;
      const meaning = this.dictionaryMeaning(word, (entry) => contentTokens(entry).some((token) => listed.has(token)));
      if (meaning) {
        hints.add(`${word} = ${meaning}`);
      }
    }
    return [...hints].join(' ; ');
  }

  /** Meaning of a word in the managed dictionary: glued article, plural and doubled letters set aside. */
  private dictionaryMeaning(word: string, accept: (meaning: string) => boolean = () => true): string | undefined {
    const tunisian = this.synonyms.getTunisianMap();
    const general = this.synonyms.getNormalizedLookup();
    const forms = spokenForms(word);
    return [...forms, ...forms.map((form) => form.replace(/([a-z])\1/g, '$1'))]
      .map((form) => tunisian[form] ?? general[form])
      .find((entry) => entry && accept(entry));
  }

  /** Throws on unreadable JSON; anything outside the list or the vocabulary is dropped. */
  private parse(raw: string, message: string, labels: CatalogLabel[]): AiAnswer {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('AI answer is not a JSON object');

    const confidence = Number(data.confidence);
    // A model without strict JSON may answer with one flat request.
    const entries: any[] = Array.isArray(data.requests) && data.requests.length > 0 ? data.requests : [data];
    return {
      request: typeof data.request_fr === 'string' ? data.request_fr : '',
      words: (Array.isArray(data.words) ? data.words : [])
        .filter((entry: any) => typeof entry?.written === 'string' && typeof entry?.french === 'string')
        .map(({ written, french, role }: any) => ({ written, french, role })),
      readings: entries.filter((entry) => entry && typeof entry === 'object').map((entry) => ({
        kind: KINDS.includes(entry.kind) ? entry.kind : 'unclear',
        text: typeof entry.text === 'string' ? entry.text : message,
        partName: typeof entry.part_label_fr === 'string' ? entry.part_label_fr : '',
        chosen: this.chosenLabels(entry.ids, labels),
        others: this.chosenLabels(entry.other_ids, labels),
        quoted: entry.positions,
        positions: { axes: [], sides: [], levels: [] },
        wantsPrice: data.wants_price === true,
        wantsStock: data.wants_stock === true,
        confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
      })),
    };
  }

  private chosenLabels(value: unknown, labels: CatalogLabel[]): CatalogLabel[] {
    const ids: unknown[] = Array.isArray(value) ? value : [];
    const chosen = ids
      .filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id >= 1 && id <= labels.length)
      .map((id) => labels[id - 1]);
    if (chosen.length < ids.length) {
      this.logger.warn(`[INTERPRETER] ${ids.length - chosen.length} number(s) outside the list rejected`);
    }
    return [...new Set(chosen)].slice(0, MAX_IDS);
  }

  /** A position counts only when its word is really in the message: known word, or word quoted by the AI. */
  private positionsOf(quotes: any, message: string): PositionRequest {
    const text = message.toLowerCase();
    const known = writtenPositions(message);
    const quoted = <T extends string>(entry: any, allowed: readonly T[]): T[] => {
      const word = typeof entry?.word === 'string' ? entry.word.trim().toLowerCase() : '';
      return word && text.includes(word) ? allowed.filter((value) => value === entry.value) : [];
    };
    const { axis, side, level } = quotes ?? {};
    return {
      axes: known.axes.length > 0 ? known.axes : quoted(axis, ['AV', 'AR']),
      sides: known.sides.length > 0 ? known.sides : quoted(side, ['G', 'D']),
      levels: known.levels.length > 0 ? known.levels : quoted(level, ['SUP', 'INF']),
    };
  }

  // ─── vehicle list ───────────────────────────────────────────────
  private async catalogFor(scope: VehicleSearchScope): Promise<VehicleCatalog> {
    const key = [...scope.typeCodes].sort().join('|');
    const cached = this.catalogs.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached;

    const labels = await this.search.listCompatibleLabels(scope);
    // The list comes first: identical for every message about this vehicle, it is cached by the AI provider.
    const list = `PIÈCES DU VÉHICULE (numéro. libellé)\n${labels.map((entry, index) => `${index + 1}. ${entry.label}`).join('\n')}\n`;
    const catalog: VehicleCatalog = {
      key: `${key}#${createHash('sha256').update(JSON.stringify(labels)).digest('hex').slice(0, 16)}`,
      labels,
      // An absence is checked with the manufacturer names too: "BECQUET [SPOILER]".
      list: `PIÈCES DU VÉHICULE (numéro. libellé [nom du constructeur])\n${labels.map(({ label, english = [] }, index) =>
        `${index + 1}. ${label}${english.length > 0 ? ` [${english.slice(0, 2).join(' / ')}]` : ''}`).join('\n')}\n`,
      system: `${list}${RULES}`,
      expiresAt: Date.now() + CATALOG_TTL_MS,
    };
    this.catalogs.delete(key);
    while (this.catalogs.size >= MAX_CATALOGS) {
      const oldest = this.catalogs.keys().next().value;
      if (oldest === undefined) break;
      this.catalogs.delete(oldest);
    }
    this.catalogs.set(key, catalog);
    return catalog;
  }

  private log(message: string, details: string): void {
    this.logger.log(`[INTERPRETER] "${clip(message, 200)}" ${details}`);
  }
}
