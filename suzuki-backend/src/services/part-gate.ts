// ═══════════════════════════════════════════════════════════════════
// The only way out for a part (docs/PLAN.md). Before an article is shown
// OR quoted in a question, its French AND manufacturer names are compared
// with the customer's own message: is it exactly the requested part?
// No part vocabulary here: the rule holds for any part, any model, and
// for the articles added to the database later.
// ═══════════════════════════════════════════════════════════════════

import { hasAnyPosition, parseEnglishPositions } from '../chat/part-constraints';
import type { PositionRequest } from '../chat/part-constraints';
import type { CatalogLabel } from '../chat/advanced-search.service';
import type { OpenAIService } from '../chat/openai.service';
import { contradicts } from './part-decision';

/** "yes": the requested part itself. "elsewhere": the same name in another place of the car, only next to the part itself. "member": the request is a general name, this is one of the parts it covers. "possible": a real doubt.
 * "other": another part. "no": an element or an accessory of the requested part, or no verdict at all. */
export type GateVerdict = 'yes' | 'member' | 'elsewhere' | 'possible' | 'other' | 'no';

export interface GateRequest {
  /** The customer's words about this part. */
  message: string;
  /** French name given by the models: a clue, the message decides. */
  name: string;
  positions?: PositionRequest;
  /** What was asked before, when the message only answers a question. */
  previous?: string;
  /** Some articles exist for only some of the types that the vehicle may be. */
  someTypes?: boolean;
}

/** One name of the catalog: the same French name may cover several manufacturer names. */
export interface GateArticle {
  french: string;
  english: string;
}

export interface GatedChoice {
  verdict: GateVerdict;
  /** The label with its accepted articles only, and the position that they all have in the manufacturer names. */
  choice: CatalogLabel;
}

const GATE_TIMEOUT_MS = 10_000;
const GATE_MAX_TOKENS = 3_000;
const GATE_BATCH = 20;
const TEXT_CHARS = 400;

const LINKS = ['identique', 'famille', 'ensemble', 'contradiction', 'imprecis', 'ailleurs', 'partie', 'autre'] as const;
const VERDICTS: Readonly<Record<(typeof LINKS)[number], GateVerdict>> = {
  identique: 'yes', famille: 'member', ensemble: 'possible', contradiction: 'possible', imprecis: 'possible', ailleurs: 'elsewhere', partie: 'no', autre: 'other',
};

const GATE_RULES = `Tu es le dernier contrôle d'un comptoir de pièces de rechange Suzuki en Tunisie. Un client demande une pièce, souvent en tunisien écrit à l'oreille, avec des fautes. Avant de lui montrer un article, tu réponds à une seule question : cet article est-il EXACTEMENT la pièce qu'il demande ? Un article montré à tort est une vente perdue ; dans le doute, ce n'est pas « identique ».

Tu reçois le message du client, la pièce comprise par un premier lecteur (elle peut être fausse : le message fait foi) et des articles du catalogue, avec leur nom français (abrégé, parfois fautif) et leur nom chez le constructeur, en anglais.

1. demande : la pièce demandée, en français, telle que le message la nomme, avec tous ses mots. Écris "inconnue" si le message ne permet pas de le savoir, ou s'il décrit seulement un symptôme (bruit, chauffe, fuite, voyant, ne démarre pas) sans demander de pièce. Une pièce cassée, usée ou à remplacer est bien demandée.
2. articles : un résultat par article, dans l'ordre, sans en oublier.
- objet : ce que cet article est physiquement, en quelques mots, d'après ses DEUX noms. Le mot principal d'un nom dit l'objet ; les autres disent à quoi il sert ou où il se monte. Le constructeur nomme souvent la pièce par sa construction (panneau, ensemble, bras, tôle, jeu, bloc) ou coupe la fin du nom : c'est alors une autre façon de nommer le même objet, et le nom français dit lequel.
- lien, entre cet objet et la demande :
  "identique" : l'article est la pièce demandée elle-même. Un synonyme de métier, un nom courant, une abréviation, une faute d'orthographe, ou le jeu, la paire ou l'assemblage complet de cette pièce restent identiques. Le nom complet d'une pièce que tout le monde appelle par son premier mot aussi, tout comme une précision du client ou du catalogue qui ne désigne pas une autre pièce.
  "contradiction" : ses deux noms désignent sans aucun doute deux objets différents, et l'un des deux, français ou constructeur, est la pièce demandée. Jamais "autre" dans ce cas.
  "famille" : la demande est un nom général ou un mot d'usage courant sous lequel les clients désignent plusieurs pièces différentes de la voiture, et l'article est l'une d'elles. Si un client peut vouloir dire deux des articles par ce seul mot, ils sont tous les deux "famille", même si l'un porte ce mot dans son nom.
  "imprecis" : l'article est bien de ce genre, mais ses deux noms sont si généraux que rien ne confirme ce que le client précise (à quoi il sert, sur quoi il se monte), alors qu'une voiture en a plusieurs. Ce n'est pas le cas si l'un des noms dit déjà à quoi sert l'article, si la pièce n'a qu'un seul usage dans une voiture, ou si ce nom général désigne d'abord, pour tout vendeur, la pièce que précise le client : l'article est alors "identique". À l'inverse, un article réservé à un autre circuit ou système que celui auquel la demande fait penser est aussi "imprecis".
  "ailleurs" : l'article porte le même nom de pièce que la demande et fait le même travail, mais il se monte à un autre endroit de la voiture que le client n'a pas précisé (coffre, capot, habitacle...).
  "ensemble" : la pièce demandée ne se vend pas seule, elle est livrée dans cet article.
  "partie" : l'article est un élément ou un accessoire de la pièce demandée, il la protège, la fixe, la porte, l'alimente, la commande, la raccorde ou l'entoure. Il porte souvent son nom, mais ce n'est pas elle.
  "autre" : l'article est une autre pièce, même voisine, ou une pièce de même nom qui sert à autre chose que ce que dit le client.
Si le client demande lui-même un élément ou un accessoire, c'est cet élément qui est la pièce demandée, et la pièce principale est "autre".
Si demande vaut "inconnue", aucun article n'est "identique".
La position (avant, arrière, gauche, droite, haut, bas) est contrôlée ailleurs : ne compte jamais une position différente ou absente comme une différence.

Réponds uniquement par un objet JSON avec les clés demande et articles (numero, objet, lien).`;

const GATE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['demande', 'articles'],
  properties: {
    demande: { type: 'string' },
    articles: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['numero', 'objet', 'lien'],
        properties: { numero: { type: 'integer' }, objet: { type: 'string' }, lien: { type: 'string', enum: [...LINKS] } },
      },
    },
  },
};

/** Seen only by a vehicle whose exact type is unknown: nothing else in the list contradicts a French name translated word for word. */
const SOME_TYPES_NOTE = "PRÉCISION : certains de ces articles n'existent que pour une partie des versions du véhicule. Établis d'abord ce qu'est chaque objet d'après son nom constructeur, lu en anglais technique de l'automobile : le nom français peut en être la traduction mot à mot, donc un faux ami. Si l'objet du constructeur n'est pas la pièce demandée, le lien est \"autre\", même si le nom français est un synonyme de la demande.";

const VIN_PATTERN = /\b[A-HJ-NPR-Z0-9]{17}\b/gi;
const clip = (text: string) => text.replace(VIN_PATTERN, '[VIN]').replace(/\s+/g, ' ').trim().slice(0, TEXT_CHARS);
const keyOf = ({ french, english }: GateArticle) => `${french}|${english}`.replace(/\s+/g, ' ').trim().toUpperCase();

export class PartGate {
  constructor(private readonly openai: Pick<OpenAIService, 'completeJson'>, private readonly log: (details: string) => void = () => undefined) {}

  /** Verdict of each article. Throws when no model can answer: silence is never a "yes". */
  async judge(request: GateRequest, articles: readonly GateArticle[]): Promise<(article: GateArticle) => GateVerdict> {
    const distinct = [...new Map(articles.map((article) => [keyOf(article), article])).values()];
    const batches = Array.from({ length: Math.ceil(distinct.length / GATE_BATCH) }, (_, index) => distinct.slice(index * GATE_BATCH, (index + 1) * GATE_BATCH));
    const verdicts = new Map((await Promise.all(batches.map((batch) => this.judgeBatch(request, batch)))).flat());
    return (article) => verdicts.get(keyOf(article)) ?? 'no';
  }

  /** Each label with the articles that may be shown under it. */
  async check(request: GateRequest, choices: readonly CatalogLabel[], catalog: readonly CatalogLabel[]): Promise<GatedChoice[]> {
    if (choices.length === 0) return [];
    const articles = choices.map((choice) => articlesOf(choice, catalog));
    const verdictOf = await this.judge({ ...request, someTypes: choices.some(({ onlyTypes }) => onlyTypes !== undefined) }, articles.flat());
    return choices.map((choice, index) => {
      // The French name says no position, the manufacturer's one does: the other end of the car is another article.
      const misplaced = ({ english }: GateArticle) => !!request.positions && hasAnyPosition(request.positions) && contradicts(request.positions, missingPositions(choice, english));
      const judged = articles[index].map((article) => ({ ...article, verdict: misplaced(article) ? 'no' as const : verdictOf(article) }));
      const verdict: GateVerdict = (['yes', 'member', 'possible', 'elsewhere', 'other'] as const).find((value) => judged.some((entry) => entry.verdict === value)) ?? 'no';
      const kept = judged.filter((entry) => entry.verdict === verdict);
      return { verdict, choice: {
        ...choice, partIds: kept.flatMap(({ partIds }) => partIds),
        names: kept.map(({ english, partIds }) => ({ english, partIds })),
        positions: completePositions(choice, kept.map(({ english }) => missingPositions(choice, english))),
      } };
    });
  }

  private async judgeBatch(request: GateRequest, batch: readonly GateArticle[]): Promise<[string, GateVerdict][]> {
    const prompt = [
      ...(request.previous ? [`DEMANDE PRÉCÉDENTE DU CLIENT, précisée par ce message : ${clip(request.previous)}`] : []),
      `MESSAGE DU CLIENT : « ${clip(request.message)} »`,
      `PIÈCE COMPRISE PAR LE PREMIER LECTEUR : ${clip(request.name) || '(aucune)'}`,
      `ARTICLES :\n${batch.map(({ french, english }, index) => `${index + 1}. ${french ? `français : ${french}` : 'français : (vide)'} | constructeur : ${english || '(vide)'}`).join('\n')}`,
      ...(request.someTypes ? [SOME_TYPES_NOTE] : []),
    ].join('\n\n');
    let failure: unknown;
    // The stronger model decides; the main one only replaces it when it is unavailable.
    for (const secondOpinion of [true, false]) {
      try {
        const answer = JSON.parse(await this.openai.completeJson(GATE_RULES, prompt, GATE_MAX_TOKENS, 12_000, {
          timeoutMs: GATE_TIMEOUT_MS, retryOnFailure: false, schema: GATE_SCHEMA, secondOpinion,
        }));
        if (!Array.isArray(answer?.articles)) throw new Error('unexpected answer');
        const links = new Map<number, string>();
        // The same number twice: the answer cannot be trusted for this article.
        for (const { numero, lien } of answer.articles) links.set(numero, links.has(numero) && links.get(numero) !== lien ? 'autre' : lien);
        this.log(`gate request="${clip(String(answer.demande ?? ''))}" ${batch.map((article, index) => `${article.french || article.english}=${links.get(index + 1) ?? '-'}`).join(' | ')}`);
        return batch.map((article, index) => [keyOf(article), VERDICTS[links.get(index + 1) as (typeof LINKS)[number]] ?? 'no']);
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }
}

function missingPositions(choice: CatalogLabel, english: string): PositionRequest {
  const found = parseEnglishPositions(english);
  return {
    axes: choice.positions.axes.length > 0 ? [] : found.axes,
    sides: choice.positions.sides.length > 0 ? [] : found.sides,
    levels: choice.positions.levels.length > 0 ? [] : found.levels,
  };
}

function completePositions({ positions }: CatalogLabel, found: readonly PositionRequest[]): PositionRequest {
  const common = <T>(own: T[], values: readonly T[][]): T[] =>
    (own.length > 0 || values.length === 0 ? own : values[0].filter((value) => values.every((entry) => entry.includes(value))));
  return {
    axes: common(positions.axes, found.map(({ axes }) => axes)),
    sides: common(positions.sides, found.map(({ sides }) => sides)),
    levels: common(positions.levels, found.map(({ levels }) => levels)),
  };
}

const englishKeys = ({ names = [] }: CatalogLabel) => new Set(names.map(({ english }) => english.toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean));

const nameKeys = ({ label, names = [] }: CatalogLabel) => new Set([label, ...names.map(({ english }) => english)].map((name) => name.toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean));

/** TRIANGLE AV G for one type of the vehicle, TRIANGLE G for the other: one manufacturer name, no type in common. */
function otherType(a: CatalogLabel, b: CatalogLabel): boolean {
  if (!a.onlyTypes || !b.onlyTypes || a.onlyTypes.some((code) => b.onlyTypes!.includes(code))) return false;
  const keys = nameKeys(a);
  // The place said by either name counts: "PIECE G" that the manufacturer mounts in front is not "PIECE AR G".
  const [here, there] = [a, b].map((choice) => completePositions(choice, (choice.names ?? []).map(({ english }) => missingPositions(choice, english))));
  return [...nameKeys(b)].some((key) => keys.has(key)) && !contradicts(here, there) && !contradicts(there, here);
}

/** The same part under another name, for the other types that the vehicle may be. The gate still has to accept it. */
export function namesOfOtherTypes(choices: readonly CatalogLabel[], catalog: readonly CatalogLabel[]): CatalogLabel[] {
  return catalog.filter((entry) => !choices.some(({ label }) => label === entry.label) && choices.some((choice) => otherType(choice, entry)));
}

/** Two French names of one part: each is exactly the request, at the same place, and the manufacturer has one name for both. */
export function mergeAccepted(choices: readonly CatalogLabel[]): CatalogLabel[] {
  const merged: CatalogLabel[] = [];
  for (const choice of choices) {
    const keys = englishKeys(choice);
    const at = merged.findIndex((entry) => {
      if (otherType(entry, choice)) return true;
      const other = englishKeys(entry);
      const [small, large] = keys.size < other.size ? [keys, other] : [other, keys];
      return small.size > 0 && [...small].every((key) => large.has(key))
        && (['axes', 'sides', 'levels'] as const).every((dimension) => [...entry.positions[dimension]].sort().join() === [...choice.positions[dimension]].sort().join());
    });
    if (at < 0) merged.push(choice);
    else merged[at] = { ...merged[at], partIds: [...new Set([...merged[at].partIds, ...choice.partIds])], names: [...(merged[at].names ?? []), ...(choice.names ?? [])],
      ...(merged[at].onlyTypes && choice.onlyTypes ? { onlyTypes: [...new Set([...merged[at].onlyTypes, ...choice.onlyTypes])] } : {}) };
  }
  return merged;
}

/** The distinct names behind a label, all its spellings included. */
function articlesOf(choice: CatalogLabel, catalog: readonly CatalogLabel[]): (GateArticle & { partIds: number[] })[] {
  const wanted = new Set(choice.partIds);
  const sources = catalog.filter(({ partIds }) => partIds.some((id) => wanted.has(id)));
  return (sources.length > 0 ? sources : [choice]).flatMap((source) => {
    const names = source.names ?? [{ english: '', partIds: source.partIds }];
    return names.map(({ english, partIds }) => ({ french: source.french === false ? '' : source.label, english, partIds: partIds.filter((id) => wanted.has(id)) }));
  }).filter(({ partIds }) => partIds.length > 0);
}
