// ═══════════════════════════════════════════════════════════════════
// Clarification questions, derived from the CANDIDATES (the catalog), not
// from part-name lists:
//   - position / side: asked only when the SAME part exists in several
//     positions among the candidates. A capot yields no question, a
//     charnière de capot yields only gauche/droite, a bare "pare-chocs"
//     yields avant/arrière (CarPro email 2026-09-18, anomaly 1).
//   - type: asked for a one-word query whose candidates are genuinely
//     different parts, using the words that distinguish them.
// ═══════════════════════════════════════════════════════════════════

import { Injectable } from '@nestjs/common';
import {
  compactKey,
  contentTokens,
  dedupeAdjacentWords,
  extractRequestedPositions,
  formatPositionLabel,
  getCatalogPositions,
  getOptionalQueryWords,
  getCoreTokens,
  hasAnyPosition,
  isFillerToken,
  isPositionToken,
  keysMatch,
  positionsSatisfy,
  tokenizeName,
} from '../chat/part-constraints';
import type { Axis, Side } from '../chat/part-constraints';

export type ClarificationDimension = 'position' | 'side' | 'type';

export interface ClarificationContext {
  originalQuery: string;
  dimension: ClarificationDimension;
  products: any[];
  variants?: string[];
  timestamp: number;
  confirmationWord?: string;
  confirmationCanonical?: string;
}

export type ClarificationNeed =
  | { needed: false }
  | { needed: true; variants: string[]; dimension: ClarificationDimension };

const PENDING_TTL_MS = 600_000;
const MAX_TYPE_VARIANTS = 5;
const GENERIC_QUERY_EXAMPLES = ['Filtre à air', 'Plaquettes frein', 'Amortisseur', 'Batterie', 'Phare'];

/** Words that turn an answer into "same as before" without naming anything new. */
const FOLLOW_UP_WORDS = new Set(['aussi', 'egalement', 'pareil', 'idem', 'meme', 'chose']);
/** Catalog words that never distinguish one part from another. */
const NOISE_TOKENS = new Set(['assy', 'comp', 'set', 'oem']);
const CLUTCH_TYPE_PRIORITY = [
  { key: 'disque', label: 'disque' },
  { key: 'plateau', label: 'plateau' },
  { key: 'kit', label: 'kit' },
  { key: 'butee', label: 'butée' },
  { key: 'cable', label: 'câble' },
] as const;

const GENERIC_QUERY_PATTERNS = [
  /^je cherche des pi[èe]ces/i,
  /pi[èe]ces pour (?:ma|mon)?\s*suzuki/i,
  /^besoin de pi[èe]ces/i,
  /^quelles? pi[èe]ces/i,
  /^aide.*pi[èe]ces/i,
  /^des pi[èe]ces pour/i,
  /^pi[èe]ces.*suzuki/i,
];

const AXIS_ORDER: Axis[] = ['AV', 'AR'];
const SIDE_ORDER: Side[] = ['G', 'D'];

interface PositionGroup {
  key: string;
  axes: Set<Axis>;
  sides: Set<Side>;
}

@Injectable()
export class ClarificationService {
  private readonly pending = new Map<string, ClarificationContext>();

  // ─── pending state ──────────────────────────────────────────────
  setPending(
    sessionId: string,
    query: string,
    dimension: ClarificationDimension,
    products: any[],
    confirmation?: { word: string; canonical: string },
    variants: string[] = [],
  ): void {
    this.pending.set(sessionId, {
      originalQuery: query,
      dimension,
      products,
      variants,
      timestamp: Date.now(),
      confirmationWord: confirmation?.word,
      confirmationCanonical: confirmation?.canonical,
    });
  }

  getPending(sessionId: string): ClarificationContext | undefined {
    return this.pending.get(sessionId);
  }

  clearPending(sessionId: string): void {
    this.pending.delete(sessionId);
  }

  cleanup(): void {
    const now = Date.now();
    for (const [id, context] of this.pending.entries()) {
      if (now - context.timestamp > PENDING_TTL_MS) this.pending.delete(id);
    }
  }

  // ─── is this message the answer to the pending question? ───────
  /**
   * A position ("avant gauche", "et pour l'arrière") always answers. For a
   * type question the words that are not positions must come from the
   * candidates themselves. Anything else is a NEW request: "plaquettes
   * avant" must not be glued onto a pending bumper question.
   */
  isAnswer(message: string, context: ClarificationContext): boolean {
    if (context.confirmationCanonical) {
      return /^(?:oui|ouais|exactement|d'accord|d accord|ok|c'est ca|c est ca|yes)$/i
        .test(message.trim());
    }
    const requested = extractRequestedPositions(message);
    const hasPosition = hasAnyPosition(requested);
    if (context.dimension === 'type' && hasPosition) return false;
    if (context.dimension === 'type' && !context.variants?.length) return false;
    if (context.dimension === 'side' && requested.sides.length === 0) return false;

    const residual = this.contentWords(message).filter((token) => !FOLLOW_UP_WORDS.has(token));
    if (residual.length === 0) return hasPosition;
    if (context.dimension !== 'type') return false;

    const selectedVariant = this.offeredTypeForAnswer(context, message);
    if (context.variants?.length && !selectedVariant) return false;

    return context.products.some((product) =>
      this.containsAll(product, residual) &&
      (!selectedVariant || this.productMatchesTypeVariant(product, selectedVariant, context.variants ?? [])),
    );
  }

  /** Keeps the articles whose designation contains every word of the type answer. */
  applyTypeAnswer(
    products: any[],
    answer: string,
    context?: Pick<ClarificationContext, 'originalQuery' | 'variants'>,
  ): any[] {
    const wanted = this.contentWords(answer);
    if (wanted.length === 0) return [];
    if (context && !context.variants?.length) return [];
    // A clarification answer must narrow to French catalog evidence. Returning
    // the original set on a miss can silently select a different requested part.
    const selectedVariant = context ? this.offeredTypeForAnswer(context, answer) : null;
    if (context?.variants?.length && !selectedVariant) return [];
    return products.filter((product) =>
      this.containsFrenchDesignationWords(product, wanted) &&
      (!selectedVariant || this.productMatchesTypeVariant(product, selectedVariant, context?.variants ?? [])),
    );
  }

  // ─── is a question needed? ──────────────────────────────────────
  checkNeeded(products: any[], message: string): ClarificationNeed {
    if (!Array.isArray(products) || products.length === 0) return { needed: false };
    if (this.isGenericQuery(message)) {
      return { needed: true, variants: [...GENERIC_QUERY_EXAMPLES], dimension: 'type' };
    }

    const requested = extractRequestedPositions(message);
    let candidates = hasAnyPosition(requested)
      ? products.filter((product) => positionsSatisfy(requested, getCatalogPositions(product)))
      : products;
    if (candidates.length === 0) candidates = products;
    if (candidates.length === 1) return { needed: false };

    const queryWords = this.contentWords(message);
    const optionalWords = getOptionalQueryWords(queryWords);
    const requestedWords = queryWords.filter((word) => !optionalWords.has(word));
    const queryKeys = new Set(queryWords.map((word) => compactKey([word])));
    const requestedKeys = new Set(requestedWords.map((word) => compactKey([word])));
    if (!hasAnyPosition(requested) && queryWords.length >= 1) {
      const typeCandidates = candidates.filter((product) => {
        const core = getCoreTokens(product) ?? [];
        const coreKeys = new Set(core.map((token) => compactKey([token])));
        return requestedWords.every((word) => coreKeys.has(compactKey([word])));
      });
      const kinds = this.typeVariantsByGroup(typeCandidates, queryKeys);
      const hasBarePart = typeCandidates.some((product) => {
        const core = getCoreTokens(product) ?? [];
        return core.length > 0 && core.every((token) => requestedKeys.has(compactKey([token])));
      });
      const candidatesMatchRequest = requestedWords.length > 0 && typeCandidates.length > 0;
      if (kinds.length >= 2 && candidatesMatchRequest && (queryWords.length === 1 || !hasBarePart)) {
        return { needed: true, variants: kinds, dimension: 'type' };
      }
    }

    if (!hasAnyPosition(requested)) {
      const mixed = this.mixedPositionLabels(candidates);
      if (mixed.length >= 3) return { needed: true, variants: mixed, dimension: 'position' };
    }

    const existing = this.existingPositions(candidates);
    if (requested.axes.length === 0 && existing.axes.length > 1) {
      return {
        needed: true,
        variants: existing.axes.map((axis) => formatPositionLabel({ axes: [axis], sides: [], levels: [] })),
        dimension: 'position',
      };
    }
    if (requested.sides.length === 0 && existing.sides.length > 1) {
      return {
        needed: true,
        variants: existing.sides.map((side) => formatPositionLabel({ axes: [], sides: [side], levels: [] })),
        dimension: 'side',
      };
    }

    // Distinct parts behind a one-word query ("capot" → tige, serrure, calle…).
    // Request words ("je veux", "svp") and positions do not count as words of the query.
    if (hasAnyPosition(requested) || queryWords.length > 1) return { needed: false };
    const variants = this.distinguishingWords(candidates, queryKeys);
    return variants.length >= 2 ? { needed: true, variants, dimension: 'type' } : { needed: false };
  }

  private mixedPositionLabels(candidates: any[]): string[] {
    const groups: { key: string; labels: Map<string, 'axis' | 'side'> }[] = [];
    for (const product of candidates) {
      const key = this.groupKey(product);
      let group = groups.find((existing) => keysMatch(existing.key, key));
      if (!group) {
        group = { key, labels: new Map() };
        groups.push(group);
      }

      const actual = getCatalogPositions(product);
      if (actual.levels.length > 0) continue;
      const hasAxis = actual.axes.length > 0;
      const hasSide = actual.sides.length > 0;
      if (hasAxis === hasSide) continue;

      const label = formatPositionLabel({ axes: actual.axes, sides: actual.sides, levels: [] });
      group.labels.set(label, hasAxis ? 'axis' : 'side');
    }

    for (const group of groups) {
      if (new Set(group.labels.values()).size === 2) return [...group.labels.keys()];
    }
    return [];
  }

  buildQuestion(partLabel: string, variants: string[], dimension: ClarificationDimension): string {
    const dimensionLabel = dimension === 'position' ? 'la position' : dimension === 'side' ? 'le côté' : 'le type';
    const label = dedupeAdjacentWords(partLabel ?? '');
    const opening = label ? `Merci pour votre demande concernant ${label}.` : 'Merci pour votre demande.';
    const variantList = [...new Set((variants ?? []).map((variant) => variant.trim()).filter(Boolean))]
      .map((variant) => `• ${variant.charAt(0).toLocaleUpperCase('fr-FR')}${variant.slice(1)}`)
      .join('\n');
    return (
      `${opening}\n\n` +
      `Afin d'identifier précisément la pièce compatible, merci de préciser ${dimensionLabel} :` +
      `${variantList ? `\n\n${variantList}` : ''}\n\n` +
      `Dès confirmation, je pourrai vous communiquer la référence et le prix.`
    );
  }

  // ─── internals ──────────────────────────────────────────────────
  private isGenericQuery(message: string): boolean {
    const text = message.trim();
    return GENERIC_QUERY_PATTERNS.some((pattern) => pattern.test(text));
  }

  /**
   * Positions that really exist for the same part. Candidates are grouped by
   * their name without positions (spelling variants such as PARE / PARA CHOC
   * fall in the same group); a dimension counts only when one group exists
   * in several values of it.
   */
  private existingPositions(candidates: any[]): { axes: Axis[]; sides: Side[] } {
    const groups: PositionGroup[] = [];
    for (const product of candidates) {
      const key = this.groupKey(product);
      let group = groups.find((existing) => keysMatch(existing.key, key));
      if (!group) {
        group = { key, axes: new Set<Axis>(), sides: new Set<Side>() };
        groups.push(group);
      }
      const actual = getCatalogPositions(product);
      actual.axes.forEach((axis) => group.axes.add(axis));
      actual.sides.forEach((side) => group.sides.add(side));
    }

    const axes = new Set<Axis>();
    const sides = new Set<Side>();
    for (const group of groups) {
      if (group.axes.size > 1) group.axes.forEach((axis) => axes.add(axis));
      if (group.sides.size > 1) group.sides.forEach((side) => sides.add(side));
    }
    return {
      axes: AXIS_ORDER.filter((axis) => axes.has(axis)),
      sides: SIDE_ORDER.filter((side) => sides.has(side)),
    };
  }

  private groupKey(product: any): string {
    const core = getCoreTokens(product);
    if (core && core.length > 0) return compactKey(core);
    // English OEM names are comma-separated: "SHOCK ABSORBER, FR, L" → the head field.
    const head = tokenizeName(String(product.designation ?? '').split(',')[0]).filter((token) => !isPositionToken(token));
    return head.length > 0 ? `en:${compactKey(head)}` : `ref:${product.reference ?? ''}`;
  }

  private typeVariantsByGroup(candidates: any[], queryKeys: ReadonlySet<string>): string[] {
    const groups = new Map<string, { label: string; size: number }>();
    for (const product of candidates) {
      if (String(product.designation2 ?? product.designation_2 ?? '').trim() === '') continue;
      const core = (getCoreTokens(product) ?? []).filter((token) => !queryKeys.has(compactKey([token])));
      if (core.length === 0) continue;
      const key = compactKey(core);
      const entry = groups.get(key);
      if (entry) entry.size += 1;
      else groups.set(key, { label: core.join(' '), size: 1 });
    }
    let variants = [...groups.values()];
    if (queryKeys.has('embrayage')) {
      const preferred = variants.filter((entry) =>
        CLUTCH_TYPE_PRIORITY.some(({ key }) => compactKey([entry.label.split(' ')[0]]) === key),
      );
      if (preferred.length > 0) {
        variants = preferred.sort((a, b) => {
          const aKey = compactKey([a.label.split(' ')[0]]);
          const bKey = compactKey([b.label.split(' ')[0]]);
          return CLUTCH_TYPE_PRIORITY.findIndex(({ key }) => key === aKey)
            - CLUTCH_TYPE_PRIORITY.findIndex(({ key }) => key === bKey);
        });
      } else {
        variants.sort((a, b) => b.size - a.size || a.label.localeCompare(b.label));
      }
    } else {
      variants.sort((a, b) => b.size - a.size || a.label.localeCompare(b.label));
    }
    return variants
      .slice(0, MAX_TYPE_VARIANTS)
      .map((entry) => {
        const key = compactKey([entry.label.split(' ')[0]]);
        return CLUTCH_TYPE_PRIORITY.find((type) => type.key === key)?.label ?? entry.label;
      });
  }

  /** Words present in some candidates but not in all: what makes them different parts. */
  private distinguishingWords(candidates: any[], queryKeys: ReadonlySet<string>): string[] {
    const counts = new Map<string, { label: string; count: number }>();
    let counted = 0;
    for (const product of candidates) {
      const french = String(product.designation2 ?? product.designation_2 ?? '').trim();
      if (french.length === 0) continue;
      counted += 1;
      const seen = new Set<string>();
      for (const raw of french.split(/[\s/(),-]+/)) {
        const tokens = contentTokens(raw);
        if (tokens.length !== 1) continue;
        const token = tokens[0];
        if (token.length < 3 || /\d/.test(token) || isPositionToken(token) || isFillerToken(token) || NOISE_TOKENS.has(token)) continue;
        const key = compactKey([token]);
        if (queryKeys.has(key) || seen.has(key)) continue;
        if (token.length > 4 && token.startsWith('d') && queryKeys.has(compactKey([token.slice(1)]))) continue;
        seen.add(key);
        const entry = counts.get(key);
        if (entry) entry.count += 1;
        else counts.set(key, { label: raw.toLowerCase(), count: 1 });
      }
    }
    return [...counts.values()]
      .filter((entry) => entry.count < counted)
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, MAX_TYPE_VARIANTS)
      .map((entry) => entry.label);
  }

  /** Words of a message that are neither positions nor conversational filler. */
  private contentWords(text: string): string[] {
    return contentTokens(text).filter(
      (token) => token.length >= 2 && !isPositionToken(token) && !isFillerToken(token),
    );
  }

  private containsAll(product: any, words: string[]): boolean {
    return this.containsFrenchDesignationWords(product, words);
  }

  private containsFrenchDesignationWords(product: any, words: string[]): boolean {
    const designation = String(product.designation2 ?? product.designation_2 ?? '').trim();
    if (!designation) return false;
    const tokens = this.tokenSet(designation);
    return words.every((word) => tokens.has(compactKey([word])));
  }

  private offeredTypeForAnswer(
    context: Pick<ClarificationContext, 'originalQuery' | 'variants'>,
    answer: string,
  ): string | null {
    const parentWords = new Set(this.contentWords(context.originalQuery));
    const answerWords = [...new Set(
      this.contentWords(answer)
        .filter((word) => !FOLLOW_UP_WORDS.has(word) && !parentWords.has(word))
        .map((word) => compactKey([word])),
    )].sort();
    if (answerWords.length === 0) return null;

    const matches = [...new Set(context.variants ?? [])].filter((variant) => {
      const variantWords = [...new Set(this.contentWords(variant).map((word) => compactKey([word])))].sort();
      return variantWords.length > 0 &&
        variantWords.length === answerWords.length &&
        variantWords.every((word, index) => word === answerWords[index]);
    });
    return matches.length === 1 ? matches[0] : null;
  }

  /** A shorter offered label must not also select a more specific type. */
  private productMatchesTypeVariant(product: any, selectedVariant: string, variants: string[]): boolean {
    const designation = String(product.designation2 ?? product.designation_2 ?? '').trim();
    if (!designation) return false;
    const frenchWords = this.tokenSet(designation);
    const matching = [...new Set(variants)].filter((variant) => {
      const words = [...new Set(this.contentWords(variant).map((word) => compactKey([word])))];
      return words.length > 0 && words.every((word) => frenchWords.has(word));
    });
    if (matching.length === 0) return false;

    const specificity = (variant: string) => this.contentWords(variant).length;
    const maxSpecificity = Math.max(...matching.map(specificity));
    const mostSpecific = matching.filter((variant) => specificity(variant) === maxSpecificity);
    return mostSpecific.length === 1 && mostSpecific[0] === selectedVariant;
  }

  private tokenSet(text: string): Set<string> {
    return new Set(contentTokens(text).map((token) => compactKey([token])));
  }

}
