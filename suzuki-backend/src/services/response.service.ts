// ═══════════════════════════════════════════════════════════════════
// Customer-facing texts. Business rules (CarPro emails 2026-09-11/18):
//   - public price (prix_ttc), never the wholesale price
//   - available when consolidated stock >= 2 (shared rule from the verifier)
//   - when a part cannot be confirmed: no guess, the exact sentence below
// ═══════════════════════════════════════════════════════════════════

import { Injectable } from '@nestjs/common';
import { COMPTOIR_PR_PHONES, COMPTOIR_REDIRECT_MESSAGE, hasKnownStock } from '../constants/business-rules.constants';
import { publicPrice, stockIsAvailable } from '../chat/catalog-verifier';
import { dedupeAdjacentWords, formatCodeLabel, formatPositionLabel, isPositionToken, normalizeForMatch } from '../chat/part-constraints';
import type { ConstraintOutcome } from '../chat/part-constraints';

// Re-exported so existing imports keep working; the values live in one place.
export const PR_COUNTER_PHONE = COMPTOIR_PR_PHONES;
export const SECURISATION_MESSAGE = COMPTOIR_REDIRECT_MESSAGE;

const RESPONSE_PRODUCT_LIMIT = 1;
const VERSIONS_LINE = `💡 Le Comptoir confirme la référence exacte avec votre numéro de châssis : ☎️ ${PR_COUNTER_PHONE}`;
/** Card of a vehicle whose exact type is unknown, when a type has no available article. */
export const AVAILABILITY_TO_CONFIRM = 'Disponibilité à confirmer avec le Comptoir';
const REPHRASE_HELP = `\n\n💡 Le Comptoir peut aussi vous aider : ☎️ ${PR_COUNTER_PHONE}`;
const CONTACT_LINE = `💡 ${SECURISATION_MESSAGE}`;
const RESERVE_LINE = `💡 Contactez le Comptoir Pièces de Rechange CarPro au ☎️ ${PR_COUNTER_PHONE} pour réserver.`;

const PLACE_NAMES: Readonly<Record<string, string>> = {
  AV: 'avant', AR: 'arrière', G: 'gauche', D: 'droite', SUP: 'supérieure', INF: 'inférieure', INT: 'intérieure', EXT: 'extérieure',
};
/** Longer lists are asked as "avant ou arrière, gauche ou droite". */
const MAX_LISTED_PLACES = 5;

const orList = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ou ${items[items.length - 1]}`);

/** AMORTISSEUR AV D / AMORTISSEUR AR → "AMORTISSEUR": "avant droite ou arrière". Null when the labels differ by more than places. */
function describePlaces(labels: string[]): { name: string; choices: string } | null {
  const place = (word: string): string | null => {
    const key = normalizeForMatch(word).replace(/[^a-z]/g, '');
    const code = Object.keys(PLACE_NAMES).find((entry) => entry.toLowerCase() === key || normalizeForMatch(PLACE_NAMES[entry]).startsWith(key) && key.length > 3);
    return code ? PLACE_NAMES[code] : ['malle', 'coffre', 'hayon', 'capot'].includes(key) ? key : null;
  };
  const split = labels.map((label) => {
    // "ARD", "AVG": two places written in one word.
    const words = label.split(/[\s/]+/).flatMap((word) => /^(AV|AR)(G|D)$/i.exec(word)?.slice(1) ?? [word]);
    const first = words.findIndex((word, index) => index > 0 && place(word) !== null);
    const at = first < 0 ? words.length : first;
    return { name: words.slice(0, at).join(' '), places: words.slice(at).map(place) };
  });
  const sameName = split.every(({ name }) => normalizeForMatch(name) === normalizeForMatch(split[0].name));
  const known = sameName && split.every(({ places }) => places.length > 0 && places.every((entry) => entry !== null));
  const choices = [...new Set(split.map(({ places }) => places.join(' ')))];
  if (!known || choices.length < 2) return null;
  if (choices.length <= MAX_LISTED_PLACES) return { name: split[0].name, choices: orList(choices) };
  const said = new Set(split.flatMap(({ places }) => places as string[]));
  const pairs = [['avant', 'arrière'], ['gauche', 'droite'], ['supérieure', 'inférieure'], ['intérieure', 'extérieure']]
    .map((pair) => pair.filter((entry) => said.has(entry))).filter((pair) => pair.length > 1);
  const others = [...said].filter((entry) => !pairs.flat().includes(entry) && !Object.values(PLACE_NAMES).includes(entry));
  return { name: split[0].name, choices: [...pairs.map((pair) => pair.join(' ou ')), ...(others.length > 0 ? [`ou ${orList(others)}`] : [])].join(', ') };
}

@Injectable()
export class ResponseService {
  // ─── helpers ────────────────────────────────────────────────────
  /** French name first (already mapped rows carry displayName), English OEM name as last resort. */
  private getDisplayName(product: any): string {
    if (product.displayName && product.displayName.trim().length > 0) return product.displayName.trim();
    const french = (product.designation2 ?? product.designation_2 ?? '').trim();
    return french.length > 0 ? french : (product.designation ?? '').trim();
  }

  /** Public price only: a missing prix_ttc shows no price rather than the wholesale one. */
  getPrice(product: any): string | null {
    if (product.priceRange !== undefined) return product.priceRange;
    const value = publicPrice(product);
    return value === null ? null : `${value.toFixed(3)} TND`;
  }

  private getSourceSuffix(product: any): string {
    const source = product.source ?? product.sourceLabel ?? '';
    return source === '02_CARPRO' || source === 'CarPro Parts' ? ' [CarPro]' : '';
  }

  private vehicleName(vehicle: any): string {
    return vehicle?.modele ? [vehicle.marque, vehicle.modele].filter(Boolean).join(' ') : '';
  }

  private vehicleSuffix(vehicle: any): string {
    const name = this.vehicleName(vehicle);
    return name ? ` pour votre ${name}` : '';
  }

  private dedupeProductsByReference(products: any[]): any[] {
    const seen = new Set<string>();
    return products.filter((product) => {
      const reference = (product.reference ?? '').toString().trim();
      if (!reference) return true;
      if (seen.has(reference)) return false;
      seen.add(reference);
      return true;
    });
  }

  private availableList(products: any[], limit = RESPONSE_PRODUCT_LIMIT): string {
    return this.dedupeProductsByReference(products.filter((product) => stockIsAvailable(product)))
      .slice(0, limit)
      .map((product) => `• ${this.getDisplayName(product)}${this.getSourceSuffix(product)} — ${this.getPrice(product) ?? 'prix non communiqué'}`)
      .join('\n');
  }

  /** Relevance first; availability breaks ties so stock never changes the requested part. */
  selectPrimaryProduct(products: any[]): any | null {
    if (!Array.isArray(products) || products.length === 0) return null;
    const unique = this.dedupeProductsByReference(products);
    return [...unique].sort((a, b) => {
      const scoreDifference = Number(b.score ?? 0) - Number(a.score ?? 0);
      if (scoreDifference !== 0) return scoreDifference;
      return Number(stockIsAvailable(b)) - Number(stockIsAvailable(a));
    })[0] ?? null;
  }

  /**
   * One card for one part, whatever its number of articles. `versions`: the articles
   * behind the card. Several of them: the card has no reference, none is picked in silence.
   */
  oneCard(products: any[]): { product: any; versions: any[] } {
    const unique = this.dedupeProductsByReference(products).sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0));
    const available = unique.filter((product) => stockIsAvailable(product));
    if (available.length === 1) return { product: available[0], versions: available };
    if (available.length > 1) {
      return { product: { ...available[0], reference: null, itemReferences: [], priceRange: this.priceRangeOf(available) }, versions: available };
    }
    // An article without stock value may well be on the shelf: the part is not declared unavailable.
    const unknown = unique.filter((product) => this.stockUnknown(product));
    if (unknown.length > 0) return { product: { ...unknown[0], ...(unique.length > 1 ? { reference: null } : {}) }, versions: unknown };
    return { product: unique.length > 1 ? { ...unique[0], reference: null, itemReferences: [] } : unique[0], versions: unique };
  }

  /**
   * One card for a vehicle whose exact type is unknown, when each type has its own articles (`byType`).
   * Available only if every type has an available article; no reference, only the VIN tells which one fits.
   */
  oneCardByType(byType: any[][]): { product: any; versions: any[] } {
    const offered = byType.map((products) => {
      const available = products.filter((product) => stockIsAvailable(product));
      return available.length > 0 ? available : products;
    });
    const toConfirm = !offered.every((products) => products.some((product) => stockIsAvailable(product)));
    const versions = this.dedupeProductsByReference(offered.flat()).map((product) => ({ ...product, toConfirm }));
    const [first] = [...versions].sort((a, b) => Number(stockIsAvailable(b)) - Number(stockIsAvailable(a)) || Number(b.score ?? 0) - Number(a.score ?? 0));
    return { product: { ...first, reference: null, itemReferences: [], byType: true, priceRange: this.priceRangeOf(versions) }, versions };
  }

  private priceRangeOf(products: any[]): string | null {
    const prices = products.map((product) => publicPrice(product)).filter((price): price is number => price !== null);
    const [low, high] = [Math.min(...prices), Math.max(...prices)].map((price) => price.toFixed(3));
    return prices.length === 0 ? null : low === high ? `${low} TND` : `de ${low} à ${high} TND`;
  }

  /** No consolidated stock value: availability cannot be stated either way. */
  private stockUnknown(product: any): boolean {
    return !hasKnownStock(product?.stock);
  }

  /** Unknown stock: no "Indisponible", no guess, exact Comptoir sentence. */
  buildUnknownStockResponse(vehicle?: any): string {
    return `Je ne peux pas confirmer la disponibilité de cette pièce${this.vehicleSuffix(vehicle)}.\n\n${CONTACT_LINE}`;
  }

  // ─── product answers ────────────────────────────────────────────
  buildProductResponse(products: any[], vehicle: any, includeAll = false): string {
    const primary = this.selectPrimaryProduct(products);
    if (!primary) return this.buildNoResultsResponse(vehicle);

    const suffix = this.vehicleSuffix(vehicle);
    if (!includeAll) {
      if (this.stockUnknown(primary)) return this.buildUnknownStockResponse(vehicle);
      if (stockIsAvailable(primary)) {
        return `Pièces disponibles${suffix} :\n\n${this.availableList([primary])}\n\nStatut: Disponible\n\n${RESERVE_LINE}`;
      }
      return (
        `Pièces trouvées${suffix} :\n\n` +
        `• ${this.getDisplayName(primary)}${this.getSourceSuffix(primary)} — Indisponible\n\n` +
        `💡 Contactez le Comptoir Pièces de Rechange CarPro au ☎️ ${PR_COUNTER_PHONE} pour vérifier les délais.`
      );
    }

    const shown = this.dedupeProductsByReference(products);
    if (shown.some((product) => this.stockUnknown(product))) {
      return this.buildUnknownStockResponse(vehicle);
    }
    const available = shown.filter((product) => stockIsAvailable(product));
    const unavailable = shown.filter((product) => !stockIsAvailable(product));
    const sections = [
      available.length > 0
        ? `Pièces disponibles${suffix} :\n\n${this.availableList(available, available.length)}\n\nStatut: Disponible`
        : '',
      unavailable.length > 0
        ? `Pièces trouvées${suffix} :\n\n${unavailable
            .map((product) => `• ${this.getDisplayName(product)}${this.getSourceSuffix(product)} — Indisponible`)
            .join('\n')}`
        : '',
    ].filter(Boolean);

    return `${sections.join('\n\n')}\n\n${available.length > 0 ? RESERVE_LINE : CONTACT_LINE}`;
  }

  /** Same rules as a single article: public price only, and only for an available one. */
  private stateOf(product: any): string {
    if (product.toConfirm) return `${this.getPrice(product) ?? 'prix non communiqué'} — ${AVAILABILITY_TO_CONFIRM}`;
    if (this.stockUnknown(product)) return 'information à confirmer avec le Comptoir';
    return stockIsAvailable(product) ? `${this.getPrice(product) ?? 'prix non communiqué'} — Disponible` : 'Indisponible';
  }

  /** Several available articles have this name for this vehicle: one card, and the VIN tells which one fits. */
  buildVersionsResponse(card: any, vehicle: any): string {
    return `${card.toConfirm ? 'Pièce trouvée' : 'Pièce disponible'}${this.vehicleSuffix(vehicle)} :\n\n• ${this.getDisplayName(card)} — ${this.getPrice(card) ?? 'prix non communiqué'}\n\n`
      + `Statut: ${card.toConfirm ? AVAILABILITY_TO_CONFIRM : 'Disponible'}\n\n${VERSIONS_LINE}`;
  }

  /** Only some of the types that this vehicle may be have the part: neither card nor price. */
  buildSomeVersionsResponse(parts: string[], vehicle: any): string {
    const name = this.vehicleName(vehicle);
    const several = parts.length > 1;
    return (
      `${several ? 'Les pièces' : 'La pièce'} ${this.quoted(parts)} ${several ? 'existent' : 'existe'} pour certaines versions de ${name ? `votre ${name}` : 'votre véhicule'}. `
      + `Le Comptoir confirme avec votre numéro de châssis : ☎️ ${PR_COUNTER_PHONE}`
    );
  }

  /** The part is understood, and it is not in the list of this vehicle: nothing else is proposed. */
  buildAbsentPartResponse(parts: string[], vehicle: any): string {
    const name = this.vehicleName(vehicle);
    const several = parts.length > 1;
    return (
      `${several ? 'Les pièces' : 'La pièce'} ${this.quoted(parts)} ${several ? 'ne sont pas référencées' : "n'est pas référencée"} au catalogue pour ` +
      `${name ? `votre ${name}` : 'votre véhicule'}. Le Comptoir peut vérifier : ☎️ ${PR_COUNTER_PHONE}`
    );
  }

  buildPriceResponse(products: any[], vehicle: any): string {
    const suffix = this.vehicleSuffix(vehicle);
    const primary = this.selectPrimaryProduct(products);
    if (!primary) return this.buildNoResultsResponse(vehicle);
    if (this.stockUnknown(primary)) return this.buildUnknownStockResponse(vehicle);
    if (!stockIsAvailable(primary)) {
      return `${this.getDisplayName(primary)}${suffix}\nStatut: Indisponible — prix non communiqué.\n\n${CONTACT_LINE}`;
    }
    return `Prix${suffix} :\n\n${this.availableList([primary])}\n\nStatut: Disponible\n\n${RESERVE_LINE}`;
  }

  buildFilteredResponse(products: any[], vehicle: any): string {
    const suffix = this.vehicleSuffix(vehicle);
    if (!products.some((product) => stockIsAvailable(product))) {
      return `Aucun résultat disponible avec les filtres appliqués${suffix}.\n\n${CONTACT_LINE}`;
    }
    return `Résultats filtrés${suffix} :\n\n${this.availableList(products)}\n\n${RESERVE_LINE}`;
  }

  buildStockCheckResponse(partLabel: string, product: any, vehicle: any): string {
    if (this.stockUnknown(product)) return this.buildUnknownStockResponse(vehicle);
    const suffix = this.vehicleSuffix(vehicle);
    if (stockIsAvailable(product)) {
      return (
        `Oui, ${partLabel} est disponible${suffix}.\n\n` +
        `Produit disponible :\n${this.availableList([product])}\n\n` +
        `💡 Contactez le Comptoir Pièces de Rechange CarPro au ☎️ ${PR_COUNTER_PHONE} pour réserver.`
      );
    }
    return `Désolé, ${partLabel} n'est pas disponible actuellement${suffix}.\n\n${CONTACT_LINE}`;
  }

  buildReferenceResponse(reference: string, product: any, vehicle: any): string {
    if (this.stockUnknown(product)) return this.buildUnknownStockResponse(vehicle);
    const available = stockIsAvailable(product);
    const price = available ? this.getPrice(product) : null;
    return (
      `Bonjour! Référence trouvée${this.vehicleSuffix(vehicle)} :\n\n` +
      `• ${this.getDisplayName(product)}${this.getSourceSuffix(product)} (Réf: ${product.reference})${price ? `\nPrix: ${price}` : ''}\n` +
      `Statut: ${available ? 'Disponible' : 'Indisponible'}\n\n` +
      RESERVE_LINE
    );
  }

  /** The reference is real, but nothing links it to this vehicle: neither price nor compatibility is stated. */
  buildReferenceUnconfirmedResponse(product: any, vehicle: any): string {
    const name = this.vehicleName(vehicle);
    return (
      `La référence ${product.reference} (${this.getDisplayName(product)}) existe au catalogue, ` +
      `mais sa compatibilité avec ${name ? `votre ${name}` : 'votre véhicule'} n'est pas confirmée.\n\n${CONTACT_LINE}`
    );
  }

  // ─── questions of the part interpreter ──────────────────────────
  /** One short question. The labels stay in the order of the saved options: a customer may still answer "2". */
  buildPartQuestion(labels: string[], vehicle: any): string {
    const suffix = this.vehicleSuffix(vehicle);
    if (labels.length === 1) return `Cherchez-vous « ${labels[0]} »${suffix} ?`;
    const places = describePlaces(labels);
    if (places) return `Quelle position cherchez-vous pour « ${places.name} » : ${places.choices} ?`;
    return `Quelle pièce cherchez-vous${suffix} : ${orList(labels.map((label) => `« ${label} »`))} ?`;
  }

  // ─── several parts in one message ───────────────────────────────
  /** Sure parts of one message, shown together; the rules of price and stock are those of a single part. */
  buildPartListResponse(entries: { product: any; versions?: any[]; positionUnspecified: boolean }[], vehicle: any): string {
    const lines = entries.map(({ product, positionUnspecified }) => {
      const name = `• ${this.getDisplayName(product)}${this.getSourceSuffix(product)}`;
      const note = positionUnspecified ? '\n  ⚠️ Position non précisée au catalogue, à confirmer avec le Comptoir.' : '';
      return `${name} — ${this.stateOf(product)}${note}`;
    });
    const several = entries.some(({ product, versions = [] }) => product.byType || (versions.length > 1 && stockIsAvailable(product)));
    const contact = several ? VERSIONS_LINE : entries.some(({ product }) => stockIsAvailable(product)) ? RESERVE_LINE : CONTACT_LINE;
    return `Voici les pièces trouvées${this.vehicleSuffix(vehicle)} :\n\n${lines.join('\n')}\n\n${contact}`;
  }

  private quoted(words: string[]): string {
    return words.map((word) => `« ${word} »`).join(', ');
  }

  buildMissingPartsNotice(names: string[]): string {
    return `Je n'ai pas identifié ${this.quoted(names)} au catalogue de votre véhicule. ${SECURISATION_MESSAGE}`;
  }

  /** The words are quoted at once; `later` = another question comes first, this one is asked afterwards. */
  buildUnknownWordsQuestion(words: string[], later = false): string {
    return later
      ? `Je n'ai pas compris ${this.quoted(words)} : je vous demanderai de le préciser juste après.`
      : `Je n'ai pas compris ${this.quoted(words)}. Pouvez-vous préciser de quelle pièce il s'agit ?`;
  }

  buildUnknownWordsNotice(words: string[]): string {
    return `Je n'ai pas compris ${this.quoted(words)}.`;
  }

  buildPostponedNotice(requests: string[]): string {
    return `Je traite cinq pièces par message. Merci de me renvoyer ensuite : ${this.quoted(requests)}.`;
  }

  buildQueueNotice(names: string[]): string {
    return `Nous verrons ensuite : ${this.quoted(names)}.`;
  }

  buildSetAsideNotice(name: string): string {
    return `Je laisse de côté votre demande « ${name} ». Vous pouvez me la redemander à tout moment.`;
  }

  buildReformulationResponse(vehicle: any, unknown: string[] = []): string {
    if (unknown.length > 0) {
      return (
        `Je n'ai pas compris ${this.quoted(unknown)}. Pouvez-vous préciser le nom de la pièce recherchée${this.vehicleSuffix(vehicle)} ` +
        `et, si besoin, sa position (avant ou arrière, gauche ou droite) ?${REPHRASE_HELP}`
      );
    }
    return (
      `Je n'ai pas bien identifié la pièce recherchée${this.vehicleSuffix(vehicle)}. ` +
      `Pouvez-vous préciser son nom et, si besoin, sa position (avant ou arrière, gauche ou droite) ?${REPHRASE_HELP}`
    );
  }

  buildNotAPartResponse(vehicle: any): string {
    return `Je suis spécialisé dans les pièces de rechange Suzuki. Quelle pièce recherchez-vous${this.vehicleSuffix(vehicle)} ?`;
  }

  /** The words were understood by the AI alone: the customer sees at once what was understood. */
  withUnderstoodParts(labels: string[], response: string): string {
    return labels.length > 0 ? `J'ai compris : ${labels.join(', ')}\n\n${response}` : response;
  }

  withUnspecifiedPosition(response: string): string {
    return `${response}\n\n⚠️ La position n'est pas précisée au catalogue, merci de la confirmer avec le Comptoir.`;
  }

  buildReferenceNotFoundResponse(reference: string, vehicle?: any): string {
    return (
      `Bonjour! Aucun produit trouvé pour la référence "${reference}"${this.vehicleSuffix(vehicle)}.\n\n` +
      `Vérifiez l'orthographe de la référence.\n\n${CONTACT_LINE}`
    );
  }

  // ─── cannot answer ──────────────────────────────────────────────
  /** Nothing found: not proof of unavailability, so nothing is asserted. */
  buildNoResultsResponse(vehicle: any): string {
    return `Je n'ai trouvé aucune pièce correspondante${this.vehicleSuffix(vehicle)}.\n\n${CONTACT_LINE}`;
  }

  /**
   * The requested part exists but not in the requested position. Existing
   * positions are listed only when the part's identity was verified.
   */
  buildNoExactMatchResponse(constraint: ConstraintOutcome, vehicle: any): string {
    const part = dedupeAdjacentWords(constraint.requestedPart ?? 'cette pièce');
    const wanted = formatPositionLabel(constraint.requestedPositions);
    const existing =
      ['strict-head', 'word-containment'].includes(constraint.identityMode) &&
      constraint.availablePositions.length > 0
        ? `Positions existantes pour cette pièce : ${constraint.availablePositions.map((code) => formatCodeLabel(code)).join(', ')}.\n\n`
        : '';
    return (
      `Je n'ai pas trouvé « ${part} » en position ${wanted}${this.vehicleSuffix(vehicle)}.\n\n` +
      existing +
      `💡 Précisez une position existante ou contactez le Comptoir Pièces de Rechange.\n${SECURISATION_MESSAGE}`
    );
  }

  /**
   * Used when the decision engine withholds an answer, even if candidates
   * exist: the part may well be in stock, it just cannot be confirmed.
   */
  buildSecurisationResponse(vehicle?: any): string {
    return `Je ne peux pas confirmer cette pièce avec un niveau de fiabilité suffisant${this.vehicleSuffix(vehicle)}.\n\n${CONTACT_LINE}`;
  }

  // ─── static texts ───────────────────────────────────────────────
  buildGreetingResponse(): string {
    return "Bonjour, comment puis-je vous aider aujourd'hui ?";
  }

  buildThanksResponse(): string {
    return "Je vous en prie ! N'hésitez pas si vous avez d'autres questions.";
  }

  buildComplaintResponse(): string {
    return (
      'Bonjour, je suis désolé pour ce désagrément. ' +
      `Notre service client CarPro au ☎️ ${PR_COUNTER_PHONE} pourra vous aider à résoudre ce problème rapidement.`
    );
  }

  buildServiceQuestionResponse(): string {
    return (
      'Bonjour ! Je suis spécialisé dans les pièces automobiles Suzuki. ' +
      'Pour les questions sur les horaires, livraisons, garanties ou notre localisation, ' +
      `veuillez contacter CarPro au ☎️ ${PR_COUNTER_PHONE}. ` +
      'Comment puis-je vous aider avec des pièces ?'
    );
  }

  buildDiagnosticRedirectResponse(): string {
    return (
      `Bonjour! Pour tout problème technique ou diagnostic, contactez directement notre équipe d'experts CarPro.\n\n` +
      `☎️ Téléphone: ${PR_COUNTER_PHONE}\n\n` +
      `Pour rechercher des pièces de rechange, je reste à votre disposition!`
    );
  }

  /** `_reason` is accepted for existing callers; the customer never sees technical details. */
  buildErrorResponse(_reason?: string): string {
    return (
      `Bonjour! Je rencontre une difficulté technique temporaire.\n\n` +
      CONTACT_LINE
    );
  }

  buildNoContextFilterResponse(): string {
    return (
      `Aucune recherche précédente à filtrer. Veuillez d'abord rechercher une pièce.\n\n` +
      CONTACT_LINE
    );
  }

  buildTooBroadResponse(): string {
    return 'Votre recherche correspond à de nombreuses références. Veuillez reformuler votre demande en ajoutant un mot distinctif (position, côté, version ou pièce concernée) afin de préciser la pièce recherchée.';
  }

  buildModelMismatchResponse(vehicleModel: string, requestedModel: string): string {
    return (
      `Votre carte grise indique ${vehicleModel}. Vous demandez des pièces pour ${requestedModel}.\n\n` +
      `Je peux vous aider avec ${vehicleModel}. Voulez‑vous changer de modèle ?`
    );
  }
}