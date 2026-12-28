import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { SessionService } from './session.service';
import { ClarificationService } from './clarification.service';
import { ContextService } from './context.service';
import { AVAILABILITY_TO_CONFIRM, ResponseService } from './response.service';
import { SearchService } from './search.service';
import { IntelligenceService } from '../chat/intelligence.service';
import { OpenAIService } from '../chat/openai.service';
import { AIQueryNormalizerService } from './ai-query-normalizer.service';
import { AdvancedSearchService } from '../chat/advanced-search.service';
import type { VehicleSearchScope } from '../chat/advanced-search.service';
import { partByVersion } from '../constants/vehicle-type-aliases';
import { VehicleModelsService } from '../constants/vehicle-models.service';
import { SynonymsService } from '../synonyms/synonyms.service';
import { sameLabel } from './part-decision';
import { headOf } from './part-review';
import { PartInterpreterService } from './part-interpreter.service';
import type { InterpreterOutcome, InterpreterResult, LastShownPart, PendingPartQuestion } from './part-interpreter.service';
import {
  dedupeAdjacentWords,
  extractRequestedPositions,
  getCatalogPositions,
  getCoreTokens,
  hasAnyPosition,
  isColorToken,
  isFillerToken,
  isPositionToken,
  isTunisianRequestWord,
  normalizeForMatch,
  positionsSatisfy,
  stripColorTokens,
  tokenizeName,
} from '../chat/part-constraints';
import type { ConstraintOutcome, PositionRequest } from '../chat/part-constraints';
import {
  checkResponseAgainstCatalog,
  publicPrice,
  publicPriceSource,
  stockIsAvailable,
  verifyProductAgainstCatalog,
} from '../chat/catalog-verifier';
import { hasKnownStock, isQuantityAvailable } from '../constants/business-rules.constants';
import { AdaptiveDecisionEngine } from '../chat/adaptive-decision-engine';
import type {
  AiFlag,
  AiFlagType,
  CheckStatus,
  ProductVerification,
  VerifierInterpretation,
} from '../chat/catalog-verifier';
import type {
  CompatiblePartCandidate,
  StructuredQueryInterpretation,
} from './ai-query-normalizer.service';

export interface ProcessMessageResponse {
  response: string;
  sessionId: string;
  products: any[];
  confidence: string;
  confidenceScore?: number;
  suggestions?: string[];
  intent: string;
  metadata: {
    productsFound: number;
    conversationLength: number;
    queryClarity: number;
    duration?: number;
    userMessageId?: string;
    error?: string;
    verification?: AnswerVerification;
    trace?: AnswerTrace;
    redirectedToCounter?: boolean;
  };
}

export interface AnswerTrace {
  identifiedPart: string | null;
  modelCode: string | null;
  proposedReferences: { reference: string; designation: string }[];
}

export interface AnswerVerification {
  compatibility: 'CONFIRMEE' | 'NON_CONFORME' | 'NON_VERIFIEE';
  checks: {
    identity: CheckStatus;
    position: CheckStatus;
    qualifiers: CheckStatus;
    vehicle: CheckStatus;
    stockPrice: CheckStatus;
  };
  reasons: string[];
  aiAudit: 'ran' | 'unavailable' | 'skipped';
  aiFlags: { effective: AiFlag[]; ignored: AiFlag[] };
}

interface VerifiedAnswer {
  accepted: boolean;
  response: string;
  products: any[];
  verification: AnswerVerification;
  trace: AnswerTrace;
}

interface HistoryEntry {
  role: string;
  content: string;
  metadata?: any;
}

/** One customer message, with what every circuit needs to answer it. */
interface Turn {
  rawMessage: string;
  vehicle: any;
  session: { id: string };
  history: HistoryEntry[];
  startTime: number;
}

/** What the customer still has to answer, saved on every bot message of the interpreter. */
interface PendingRequests {
  question: PendingPartQuestion | null;
  /** Asked one by one, in this order. */
  queue: PendingPartQuestion[];
  /** Words quoted as not understood, to be asked once the questions are answered. */
  words: string[];
}

/** One part that may be shown: compatible with the vehicle, chosen by the existing rules. */
interface ResolvedPart {
  /** The exact type of the vehicle is unknown, and only some of its types have this part: no card, no price. */
  someTypes?: boolean;
  outcome: Extract<InterpreterOutcome, { type: 'answer' }>;
  product: any;
  /** The articles behind the card `product`. */
  versions: any[];
  label: string;
}

/** The card says something about the availability: known stock, or left to the Comptoir with its price. */
const canBeShown = (product: any): boolean => !!product.toConfirm || hasKnownStock(product.stock);

const NOTHING_PENDING: PendingRequests = { question: null, queue: [], words: [] };

/** A question left unanswered this many times is set aside, and the customer is told so. */
const MAX_TIMES_ASKED = 2;

@Injectable()
export class ChatOrchestratorService implements OnModuleDestroy {
  private readonly logger = new Logger(ChatOrchestratorService.name);
  private adaptiveDecisionEngine?: AdaptiveDecisionEngine;
  private readonly cleanupTimer: NodeJS.Timeout;
  constructor(
    private sessionService: SessionService,
    private clarificationService: ClarificationService,
    private contextService: ContextService,
    private responseService: ResponseService,
    private searchService: SearchService,
    private intelligenceService: IntelligenceService,
    private openaiService: OpenAIService,
    private aiNormalizer: AIQueryNormalizerService,
    private advancedSearch: AdvancedSearchService,
    private vehicleModels: VehicleModelsService,
    private synonymsService: SynonymsService,
    private partInterpreter: PartInterpreterService,
  ) {
    this.cleanupTimer = setInterval(() => {
      this.clarificationService.cleanup();
      this.contextService.cleanup();
    }, 300000);
  }

  onModuleDestroy(): void {
    clearInterval(this.cleanupTimer);
  }

  /**
   * Every bot message carries the part currently in context (`metadata.part`).
   * ContextService.get() reads it back after a restart, when the in-memory
   * state is empty, so follow-ups like "et le stock ?" keep their part.
   */
  private async saveBot(
    sessionId: string,
    response: string,
    metadata: Record<string, any> = {},
  ): Promise<void> {
    const part = this.contextService.getLastPart(sessionId);
    const reference = this.contextService.getLastReference?.(sessionId);
    await this.sessionService.saveBotResponse(
      sessionId,
      response,
      part ? { ...metadata, part, ...(reference ? { reference } : {}) } : metadata,
    );
  }

  private formatStock(stock: any): {
    statut: string;
    totalQuantity: number;
    stockDisponible: number;
    stockConsolide: number;
  } | null {
    // Unknown stock is not zero: never expose a fake "Indisponible".
    if (!hasKnownStock(stock)) return null;
    const totalQuantity = Number(stock?.totalQuantity ?? stock?.total_quantity ?? 0);
    const stockDisponible = Number(stock?.stockDisponible ?? stock?.stock_disponible ?? 0);
    const stockConsolide = Number(stock.stockConsolide ?? stock.stock_consolide);

    return {
      statut: isQuantityAvailable(stockConsolide) ? 'Disponible' : 'Indisponible',
      totalQuantity,
      stockDisponible,
      stockConsolide,
    };
  }

  private mapProductForResponse(p: any): any {
    const frenchOrEnglish =
      (p.designation2 ?? p.designation_2 ?? '').trim() ||
      (p.designation ?? '').trim();
    const displayName = p.displayName ?? frenchOrEnglish;
    const price = publicPriceSource(p);

    return {
      id:           p.id,
      // ★ Primary display field — French name when available
      designation:  displayName,
      // Raw fields for debugging / future use
      designationOem: p.designation,
      designation2:   p.designation2 ?? p.designation_2 ?? null,
      searchDescription: p.searchDescription ?? p.search_description ?? null,
      reference:    p.reference,
      prixHt:       p.prixHt != null ? String(p.prixHt) : null,
      // Price quoted to customers (same value as the chat text): prixTtc for 01_PROD rows.
      prixTtc:      price != null ? String(price) : null,
      prixPublic:   (p.prixPublic ?? p.prix_public) != null ? String(p.prixPublic ?? p.prix_public) : null,
      unite:        p.unite ?? null,
      categorie:    p.categorie ?? null,
      fabricant:        p.fabricant        ?? null,
      fournisseurCode:  p.fournisseurCode  ?? null,
      source:       p.source ?? null,
      sourceLabel:  p.sourceLabel ?? (p.source === '02_CARPRO' ? 'CarPro Parts' : p.source === '01_PROD' ? 'Suzuki OEM' : null),
      stock: this.formatStock(p.stock),
      fitments: (p.fitments ?? []).map((f: any) => ({
        modelName: f.modelName ?? '',
        typeCode:  f.typeCode  ?? '',
      })),
      itemReferences: (p.itemReferences ?? []).map((r: any) => ({
        referenceNo: r.referenceNo ?? '',
        referenceType: r.referenceType ?? null,
      })),
      identificationSource: p.identificationSource ?? null,
      /** Printed price: a range when several articles share the card. */
      price: p.toConfirm || isQuantityAvailable(this.formatStock(p.stock)?.stockConsolide) ? this.responseService.getPrice(p) : null,
      ...(p.toConfirm ? { availability: AVAILABILITY_TO_CONFIRM } : {}),
      // Carry the internal relevance score through for debug visibility.
      score: p.score ?? undefined,
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // FIX-2: Get the effective text to use for text-based filtering.
  // Returns designation_2 (French) if available, else designation.
  // ─────────────────────────────────────────────────────────────────
  private getEffectiveText(p: any): string {
    const french  = (p.designation2 ?? p.designation_2 ?? '').trim();
    const english = (p.designation ?? '').trim();
    return french.length > 0 ? french : english;
  }

  // Returns BOTH fields combined so filters check either language
  private getCombinedText(p: any): string {
    const french  = (p.designation2 ?? p.designation_2 ?? '').trim();
    const english = (p.designation ?? '').trim();
    if (french.toLowerCase() === english.toLowerCase()) return french;
    return `${french} ${english}`.trim();
  }


  // FIX 2026-09-20: single shared position reader (part-constraints.ts).
  // The old regexes read "BOUGIE D'ALLUMAGE" as droite and mixed French and
  // English text.
  private getPositionFlags(p: any): {
    hasAvant: boolean;
    hasArriere: boolean;
    hasGauche: boolean;
    hasDroite: boolean;
  } {
    const actual = getCatalogPositions(p);
    return {
      hasAvant:   actual.axes.includes('AV'),
      hasArriere: actual.axes.includes('AR'),
      hasGauche:  actual.sides.includes('G'),
      hasDroite:  actual.sides.includes('D'),
    };
  }

  /** Build verifier aliases from the head words of a catalog-selected type. */
  private headPhrasesOf(product: any): string[] {
    const core = getCoreTokens(product) ?? [];
    const heads: string[] = [];
    for (let k = 1; k <= Math.min(3, core.length); k++) heads.push(core.slice(0, k).join(' '));
    return heads;
  }

  // ─────────────────────────────────────────────────────────────────
  private isFilterOperation(message: string): boolean {
    const lower = message.toLowerCase();
    const isCarPart = this.synonymsService.isKnownAutomotiveTerm(lower);
    if (isCarPart) return false;

    const filterPhrases = [
      'appliquer un filtre', 'ajoute un filtre', 'mettre un filtre',
      'filtre pour', 'filtre sur', 'ne montrer que', 'seulement',
      'filtrer', 'tri par', 'trier',
    ];
    return filterPhrases.some((phrase) => lower.includes(phrase));
  }

  private parseFilter(message: string): PositionRequest | null {
    const requested = extractRequestedPositions(message);
    return hasAnyPosition(requested) ? requested : null;
  }

  // FIX-3 + FIX-8: applyFilters checks BOTH text fields, French-priority
  private applyFilters(products: any[], filters: any[]): any[] {
    if (!filters || filters.length === 0) return products;

    return products.filter((product) =>
      filters.every((filter) => positionsSatisfy(filter, getCatalogPositions(product))),
    );
  }

  private async answerFromVerifiedProducts(options: {
    message: string;
    interpretation: StructuredQueryInterpretation;
    vehicle: any;
    products: any[];
    scope?: VehicleSearchScope | null;
    constraint?: ConstraintOutcome | null;
    identityMode?: ConstraintOutcome['identityMode'];
    requireVehicleScope?: boolean;
    allowIdentityNotApplicable?: boolean;
    build: (shownProducts: any[]) => string;
    requireUnderstanding?: boolean;
    /** The customer gave the reference itself: no name to compare. */
    byReference?: boolean;
    chooseProduct?: (products: any[]) => any;
  }): Promise<VerifiedAnswer> {
    const { message, interpretation, vehicle } = options;
    let modelCode: string | null = null;
    const buildTrace = (products: any[] = []): AnswerTrace => ({
      identifiedPart: interpretation.catalogPart ?? null,
      modelCode,
      proposedReferences: products.slice(0, 5).map((product) => ({
        reference: product.reference,
        designation: this.getEffectiveText(product),
      })),
    });
    const noChecks: AnswerVerification['checks'] = {
      identity: 'not-applicable', position: 'not-applicable', qualifiers: 'not-applicable',
      vehicle: 'not-applicable', stockPrice: 'not-applicable',
    };
    const withheld = (
      reasons: string[],
      partial: Partial<AnswerVerification> = {},
    ): VerifiedAnswer => {
      this.logger.warn(
        `[VERIFY] Answer withheld: ${reasons.join(' | ') || 'unspecified'} || ` +
        `catalogPart=${interpretation.catalogPart ?? 'null'} source=${interpretation.source ?? '?'} ` +
        `confidence=${interpretation.confidence} normalized="${String(interpretation.normalized).slice(0, 120)}" ` +
        `qualifiers=${JSON.stringify(interpretation.qualifiers ?? [])} ` +
        `requestedPart="${options.constraint?.requestedPart ?? ''}" identityMode=${options.constraint?.identityMode ?? 'none'} ` +
        `candidates=${options.products?.length ?? 0}`,
      );
      return {
        accepted: false,
        response: this.responseService.buildSecurisationResponse(vehicle),
        products: [],
        verification: {
          compatibility: 'NON_VERIFIEE', checks: noChecks, reasons,
          aiAudit: 'skipped', aiFlags: { effective: [], ignored: [] }, ...partial,
        },
        trace: buildTrace(),
      };
    };

    const seenReferences = new Set<string>();
    const listed = (options.products ?? []).filter((product) => {
      if (typeof product?.reference !== 'string' || !product.reference.trim()) return false;
      const key = product.reference.trim().toUpperCase();
      if (seenReferences.has(key)) return false;
      seenReferences.add(key);
      return true;
    });
    if (listed.length === 0) return withheld(['no DB candidate']);
    const candidates = options.byReference || !this.partInterpreter?.acceptedProducts ? listed : await this.partInterpreter.acceptedProducts(
      { message, name: interpretation.catalogPart ?? '', previous: interpretation.normalized === message ? undefined : interpretation.normalized }, listed.slice(0, 40),
    );
    if (candidates.length === 0) return withheld(['part gate: no article is exactly the requested part']);
    const vinScoped = !!(
      vehicle?.vin || vehicle?.VIN || vehicle?.numeroChassis || vehicle?.numChassis || vehicle?.chassis
    );
    const vehicleScoped = !!(
      vinScoped || vehicle?.vehicleNo || vehicle?.vehicle_no || vehicle?.numeroVehicule ||
      vehicle?.modele || vehicle?.model || vehicle?.typeCode || vehicle?.type_code || vehicle?.type
    );
    const resolvedVehicleScope = options.scope !== undefined
      ? options.scope
      : vehicleScoped
        ? await this.advancedSearch.resolveVehicleScope(vehicle)
        : null;
    // Without any vehicle a reference can still be looked up; with one, its fitment is always checked.
    const exactReferenceExempt = options.requireVehicleScope === false && !vehicleScoped;
    const allowIdentityNotApplicable = options.allowIdentityNotApplicable === true;
    const compatibleTypeCodes = exactReferenceExempt ? [] : (resolvedVehicleScope?.typeCodes ?? []);
    modelCode = resolvedVehicleScope?.primaryTypeCodes[0] ?? null;
    const vehicleModelResolved = exactReferenceExempt || !vehicleScoped || (
      compatibleTypeCodes.length > 0 &&
      (!vinScoped || resolvedVehicleScope?.typeCodeSource !== 'model-map')
    );
    const scope = { scoped: exactReferenceExempt ? false : vehicleScoped, compatibleTypeCodes };
    const constrainedPart = options.constraint?.requestedPart?.trim() ?? '';
    const constrainedPartHead = constrainedPart.split(/\s+/)[0] || null;
    const synonymLookup = this.synonymsService?.getNormalizedLookup?.() ?? {};
    const synonymAliases = [options.message, constrainedPart, constrainedPartHead]
      .filter((phrase): phrase is string => !!phrase)
      .map((phrase) => synonymLookup[normalizeForMatch(phrase)])
      .filter((alias): alias is string => typeof alias === 'string' && alias.length > 0);
    const vehicleWords = new Set(
      [
        vehicle?.marque,
        vehicle?.modele,
        vehicle?.model,
        vehicle?.modeleDescription,
        vehicle?.modelDescription,
      ]
        .filter((value): value is string => typeof value === 'string')
        .flatMap((value) => tokenizeName(value)),
    );
    const verifierPositions = this.toPositionRequest(interpretation.positions);
    const messagePositions = extractRequestedPositions(message);
    verifierPositions.axes = [...new Set([...verifierPositions.axes, ...messagePositions.axes])];
    verifierPositions.sides = [...new Set([...verifierPositions.sides, ...messagePositions.sides])];
    verifierPositions.levels = [...new Set([...verifierPositions.levels, ...messagePositions.levels])];
    const verifierInterpretation: VerifierInterpretation = {
      catalogPart: interpretation.catalogPart || constrainedPartHead,
      catalogAliases: [...new Set([
        ...(interpretation.catalogAliases ?? []),
        ...synonymAliases,
        ...(constrainedPart ? [constrainedPart] : []),
        ...(constrainedPartHead ? [constrainedPartHead] : []),
      ])],
      positions: verifierPositions,
      // Qualifiers only matter for words the identity phrase does not already cover.
      qualifiers: (interpretation.qualifiers ?? []).filter((qualifier) => {
        const typed = new Set(tokenizeName(options.message));
        const coveredWords = tokenizeName(constrainedPart).filter((word) =>
          !isFillerToken(word) && !isColorToken(word));
        const covered = new Set(coveredWords);
        const coveredText = coveredWords.join('');
        const words = tokenizeName(qualifier).filter((word) =>
          !isFillerToken(word) && !isColorToken(word) && !vehicleWords.has(word));
        const isCovered = words.every((word) => covered.has(word)) ||
          coveredText.includes(words.join(''));
        if (words.length === 0 || isCovered) return false;
        return words.length > 0 && words.every((word) => typed.has(word));
      }),
      identityMode: options.constraint?.identityMode ?? options.identityMode,
    };
    const checked = candidates.map((product) => ({
      product,
      verification: verifyProductAgainstCatalog(product, verifierInterpretation, scope),
    }));

    const hasConfirmedQualifierSibling = checked.some(
      ({ verification }) =>
        verification.identity === 'confirmed' &&
        verification.qualifiers === 'confirmed' &&
        (verification.vehicle === 'confirmed' || verification.vehicle === 'not-applicable'),
    );
    if (hasConfirmedQualifierSibling) {
      for (const { verification } of checked) {
        if (
          verification.identity !== 'confirmed' ||
          (verification.vehicle !== 'confirmed' && verification.vehicle !== 'not-applicable') ||
          verification.qualifiers !== 'unverifiable'
        ) continue;
        verification.qualifiers = 'failed';
        verification.verified = false;
        verification.issues.push('qualifiers: a sibling article confirms the requested qualifier, but this article does not');
      }
    }
    const requestedModel = this.vehicleModels?.normalize?.(vehicle?.modele ?? vehicle?.model);
    if (requestedModel) {
      for (const candidate of checked) {
        const hasFitmentEvidence = (candidate.product.fitments ?? []).some((fitment: any) => fitment?.typeCode);
        if (hasFitmentEvidence) continue;

        const designation = [candidate.product.designation2, candidate.product.designation_2, candidate.product.designation]
          .filter(Boolean)
          .join(' ');
        if (
          this.vehicleModels.hasModelInDesignation(designation) &&
          !this.vehicleModels.matchesModel(designation, requestedModel)
        ) {
          candidate.verification.vehicle = 'failed';
          candidate.verification.verified = false;
          candidate.verification.issues.push('vehicle: designation identifies a different model and no fitment row is available');
        }
      }
    }
    const decisionEngine = this.adaptiveDecisionEngine ??= new AdaptiveDecisionEngine();
    const hasConfirmedRequestedFrenchHead = (product: any, verification: ProductVerification): boolean => {
      const head = getCoreTokens(product)?.[0];
      if (candidates.length !== 1 || verification.identity !== 'confirmed' || !head) return false;
      return [interpretation.catalogPart, options.constraint?.requestedPart]
        .filter((phrase): phrase is string => typeof phrase === 'string' && phrase.length > 0)
        .flatMap((phrase) => tokenizeName(phrase))
        .includes(head);
    };
    const candidateDecision = (product: any, verification: ProductVerification) => decisionEngine.evaluate({
      requireUnderstanding: options.requireUnderstanding ?? true,
      allowLowUnderstandingToJudge: false,
      requireVehicleScope: options.requireVehicleScope ?? false,
      allowIdentityNotApplicable,
      query: message,
      vehicle,
      selectedProduct: product,
      catalogHeadConfirmed: hasConfirmedRequestedFrenchHead(product, verification),
      interpretation,
      vehicleModelResolved,
      deterministicChecks: {
        identity: verification.identity,
        position: verification.position,
        qualifiers: verification.qualifiers,
        vehicle: verification.vehicle,
        stockPrice: 'not-applicable',
      },
      aiFlags: [],
      constraintOutcome: options.constraint ?? null,
      unresolvedClarification: false,
    });
    const eligibleCandidates = checked.filter(({ product, verification }) =>
      candidateDecision(product, verification).allowed,
    );
    if (eligibleCandidates.length === 0) {
      const rejected = checked[0];
      const decision = candidateDecision(rejected.product, rejected.verification);
      const reasons = [...decision.reasons, ...rejected.verification.issues];
      const compatibility = rejected.verification.vehicle === 'failed' ? 'NON_CONFORME' : 'NON_VERIFIEE';
      return withheld(reasons.length ? reasons : ['no candidate passed adaptive verification'], {
        compatibility,
        checks: {
          identity: rejected.verification.identity,
          position: rejected.verification.position,
          qualifiers: rejected.verification.qualifiers,
          vehicle: rejected.verification.vehicle,
          stockPrice: 'not-applicable',
        },
        reasons,
        aiFlags: decision.aiFlags,
      });
    }

    const confirmedChecks = (verification: ProductVerification) =>
      [verification.identity, verification.position, verification.qualifiers, verification.vehicle]
        .filter((status) => status === 'confirmed').length;
        // The search score already prefers in-stock rows, but only among equally relevant ones.
    const rankedCandidates = [...eligibleCandidates].sort((a, b) =>
      confirmedChecks(b.verification) - confirmedChecks(a.verification) ||
      (b.product.score ?? 0) - (a.product.score ?? 0),
    );
    const preferredPrimary = options.chooseProduct?.(rankedCandidates.map(({ product }) => product)) ?? rankedCandidates[0].product;
    let shownCandidates = [
      rankedCandidates.find(({ product }) => product === preferredPrimary) ?? rankedCandidates[0],
    ];
    const requestedLevels = verifierInterpretation.positions.levels;
    if (requestedLevels.includes('SUP') && requestedLevels.includes('INF')) {
      const levels: PositionRequest['levels'] = ['SUP', 'INF'];
      const candidatesByLevel = levels.map((level) =>
        rankedCandidates.find(({ product }) => getCatalogPositions(product).levels.includes(level)),
      );
      if (candidatesByLevel.some((candidate) => !candidate)) {
        return withheld(['not every requested radiator-support level has a verified catalog candidate']);
      }

      const seenReferences = new Set<string>();
      shownCandidates = candidatesByLevel.filter((candidate): candidate is typeof rankedCandidates[number] => {
        if (!candidate) return false;
        const key = candidate.product.reference.trim().toUpperCase();
        if (seenReferences.has(key)) return false;
        seenReferences.add(key);
        return true;
      });
    }

    // Several articles of one name: one card for all of them, never one picked in silence.
    let card: any = null;
    if (shownCandidates.length === 1) {
      const nameOf = (product: any) => ({ label: this.getEffectiveText(product), partIds: [], positions: getCatalogPositions(product) });
      const name = nameOf(shownCandidates[0].product);
      const same = rankedCandidates.filter(({ product }) => sameLabel(nameOf(product), name));
      const { product, versions } = this.responseService.oneCard(same.map((candidate) => candidate.product));
      card = product;
      shownCandidates = versions.map((version) => same.find((candidate) => candidate.product === version)!);
    }
    const severalVersions = card !== null && shownCandidates.length > 1 && stockIsAvailable(card);

    const primary = shownCandidates[0].product;
    const primaryVerification = shownCandidates[0].verification;
    // CarPro rule: availability must never be stated or implied without a
    // consolidated stock value. No stock row = redirect to the Comptoir.
    const stockKnown = ({ product }: typeof shownCandidates[number]) => hasKnownStock(product.stock ?? product);
    if (severalVersions ? !shownCandidates.some(stockKnown) : !shownCandidates.every(stockKnown)) {
      return withheld(['stock unknown: no consolidated stock value for every requested article'], {
        compatibility: primaryVerification.vehicle === 'confirmed' ? 'CONFIRMEE'
          : primaryVerification.vehicle === 'failed' ? 'NON_CONFORME' : 'NON_VERIFIEE',
        checks: {
          identity: primaryVerification.identity,
          position: primaryVerification.position,
          qualifiers: primaryVerification.qualifiers,
          vehicle: primaryVerification.vehicle,
          stockPrice: 'not-applicable',
        },
      });
    }
    const shownProducts = shownCandidates.map(({ product }) => product);
    const cards = card ? [card] : shownProducts;
    const response = severalVersions ? this.responseService.buildVersionsResponse(card, vehicle) : options.build(cards);
    const responseCheck = checkResponseAgainstCatalog(response, shownProducts);
    const decisionInput = {
      requireUnderstanding: options.requireUnderstanding ?? true,
      allowLowUnderstandingToJudge: false,
      requireVehicleScope: options.requireVehicleScope ?? false,
      allowIdentityNotApplicable,
      query: message,
      vehicle,
      selectedProduct: primary,
      catalogHeadConfirmed: hasConfirmedRequestedFrenchHead(primary, primaryVerification),
      interpretation,
      vehicleModelResolved,
      deterministicChecks: {
        identity: primaryVerification.identity,
        position: primaryVerification.position,
        qualifiers: primaryVerification.qualifiers,
        vehicle: primaryVerification.vehicle,
        stockPrice: responseCheck.status,
      },
      constraintOutcome: options.constraint ?? null,
      unresolvedClarification: false,
    };
    const decideForCandidate = (
      candidate: typeof shownCandidates[number],
      aiFlags: AiFlag[],
      aiJudgeAvailable?: boolean,
    ) => decisionEngine.evaluate({
      ...decisionInput,
      selectedProduct: candidate.product,
      catalogHeadConfirmed: hasConfirmedRequestedFrenchHead(candidate.product, candidate.verification),
      deterministicChecks: {
        identity: candidate.verification.identity,
        position: candidate.verification.position,
        qualifiers: candidate.verification.qualifiers,
        vehicle: candidate.verification.vehicle,
        stockPrice: responseCheck.status,
      },
      aiJudgeAvailable,
      aiFlags,
    });
    const verificationFor = (
      aiAudit: AnswerVerification['aiAudit'],
      reasons: string[],
      aiFlags: AnswerVerification['aiFlags'],
      stockPrice: CheckStatus,
    ): AnswerVerification => ({
      compatibility: primaryVerification.vehicle === 'confirmed' ? 'CONFIRMEE'
        : primaryVerification.vehicle === 'failed' ? 'NON_CONFORME' : 'NON_VERIFIEE',
      checks: {
        identity: primaryVerification.identity,
        position: primaryVerification.position,
        qualifiers: primaryVerification.qualifiers,
        vehicle: primaryVerification.vehicle,
        stockPrice,
      },
      reasons, aiAudit, aiFlags,
    });
    const baseDecisions = shownCandidates.map((candidate) => decideForCandidate(candidate, []));
    const rejectedBaseDecisions = baseDecisions.filter((decision) => !decision.allowed);
    if (rejectedBaseDecisions.length > 0) {
      const reasons = responseCheck.status === 'failed'
        ? responseCheck.issues
        : [...new Set(rejectedBaseDecisions.flatMap((decision) => decision.reasons))];
      return withheld(reasons, verificationFor('skipped', reasons, {
        effective: [],
        ignored: rejectedBaseDecisions.flatMap((decision) => decision.aiFlags.ignored),
      }, responseCheck.status));
    }

    const aiAudit = await this.flagInconsistencies(
      message,
      interpretation,
      vehicle,
      response,
      shownCandidates.map(({ product, verification }) => ({
        product,
        verification: { ...verification, stockPrice: responseCheck.status },
      })),
      compatibleTypeCodes,
    );
    const adaptiveDecisions = shownCandidates.map((candidate) =>
      decideForCandidate(candidate, aiAudit.flags, aiAudit.status === 'ran'),
    );
    const combinedAiFlags: AnswerVerification['aiFlags'] = {
      effective: [...new Map(
        adaptiveDecisions.flatMap((decision) => decision.aiFlags.effective)
          .map((flag) => [`${flag.type}:${flag.reference ?? ''}:${flag.detail ?? ''}`, flag]),
      ).values()],
      ignored: [...new Map(
        adaptiveDecisions.flatMap((decision) => decision.aiFlags.ignored)
          .map((flag) => [`${flag.type}:${flag.reference ?? ''}:${flag.detail ?? ''}`, flag]),
      ).values()],
    };
    if (combinedAiFlags.ignored.length) {
      this.logger.log(`[AI-FLAGS] Ignored because DB checks settled them: ${JSON.stringify(combinedAiFlags.ignored)}`);
    }

    const adaptiveReasons = [...new Set(adaptiveDecisions.flatMap((decision) => decision.reasons))];
    if (adaptiveReasons.length > 0) {
      return withheld(
        adaptiveReasons,
        verificationFor(aiAudit.status, adaptiveReasons, combinedAiFlags, responseCheck.status),
      );
    }

    return {
      accepted: true,
      response,
      products: cards,
      verification: verificationFor(aiAudit.status, [], combinedAiFlags, responseCheck.status),
      trace: buildTrace(shownProducts),
    };
  }

  private toPositionRequest(positions?: Partial<PositionRequest> | null): PositionRequest {
    return {
      axes: [...(positions?.axes ?? [])],
      sides: [...(positions?.sides ?? [])],
      levels: [...(positions?.levels ?? [])],
    };
  }

  private hasExplicitPartConcept(message: string): boolean {
    const tunisianMap = this.synonymsService.getTunisianMap?.() ?? {};
    const normalizedLookup = this.synonymsService.getNormalizedLookup?.() ?? {};
    const stopWords = this.synonymsService.getStopWords?.() ?? new Set<string>();

    return tokenizeName(message).some((rawToken) => {
      const token = normalizeForMatch(rawToken);
      const translated = normalizeForMatch(tunisianMap[token] ?? token);
      const canonical = normalizeForMatch(normalizedLookup[translated] ?? translated);
      if (stopWords.has(token) || isFillerToken(canonical) || isPositionToken(canonical) || isColorToken(canonical)) {
        return false;
      }
      return this.synonymsService.isKnownAutomotiveTerm(translated) ||
        this.synonymsService.isKnownAutomotiveTerm(canonical);
    });
  }

  /** Translate known dialect terms without changing French catalog or vehicle words. */
  private async translateKnownDialect(text: string): Promise<string> {
    const map = this.synonymsService.getTunisianMap?.() ?? {};
    const lookup = this.synonymsService.getNormalizedLookup?.() ?? {};
    const vehicleWords = this.vehicleModels.getNameTokens();
    const translated = await Promise.all(text.split(/\s+/).map(async (token) => {
      const key = normalizeForMatch(token);
      // These are request/greeting connectors, never catalog terminology. Keep
      // them intact so a faulty DB dialect row cannot turn `n7eb` into a part
      // name (for example, `feux`) and poison retrieval or identity checks.
      if (isTunisianRequestWord(key)) return token;
      const french = map[token.toLowerCase()] ?? map[key];
      if (!french || key.length < 4) return token;
      if (vehicleWords.has(key) || lookup[key] !== undefined) return token;
      if (await this.synonymsService.hasCatalogWord?.(key)) return token;
      return french;
    }));
    return dedupeAdjacentWords(translated.join(' '));
  }

  /** Whether the request carries a vehicle at all, and whether a VIN is among its identifiers. */
  private vehicleIdentity(vehicle: any): { scoped: boolean; vinScoped: boolean } {
    const vinScoped = !!(
      vehicle?.vin || vehicle?.VIN || vehicle?.numeroChassis || vehicle?.numChassis || vehicle?.chassis
    );
    const scoped = vinScoped || !!(
      vehicle?.vehicleNo || vehicle?.vehicle_no || vehicle?.numeroVehicule ||
      vehicle?.modele || vehicle?.model || vehicle?.typeCode || vehicle?.type_code || vehicle?.type
    );
    return { scoped, vinScoped };
  }

  private restrictToCompatibleCandidates<T extends { reference?: string }>(
    products: T[],
    compatibleCandidates?: CompatiblePartCandidate[],
  ): T[] {
    if (compatibleCandidates === undefined) return products;
    const allowed = new Set(compatibleCandidates.map((candidate) => candidate.reference.trim().toUpperCase()));
    return products.filter((product) => allowed.has(String(product.reference ?? '').trim().toUpperCase()));
  }

  private async flagInconsistencies(
    message: string,
    interpretation: StructuredQueryInterpretation,
    vehicle: any,
    response: string,
    rows: { product: any; verification: ProductVerification }[],
    compatibleTypeCodes: string[],
  ): Promise<{ status: 'ran' | 'unavailable'; flags: AiFlag[] }> {
    const systemPrompt = `You are a read-only inconsistency detector for a Suzuki parts chatbot. The supplied database rows are the only source of product facts. You cannot approve answers, select or suggest references, confirm vehicle compatibility, override deterministic checks, or write customer-facing text. Compare the customer request and structured interpretation with the shown DB designation and proposed response. Ignore color words and color differences; color is cosmetic and is not a search constraint. Return only concrete suspected semantic inconsistencies. The application will decide using deterministic code; your flags are advisory and may only trigger a more cautious response when deterministic evidence is genuinely inconclusive.
Allowed flag types: PART_IDENTITY, POSITION, QUALIFIER, VEHICLE, PRICE_STOCK. Never flag a fact already confirmed by deterministicChecks. A reference must exactly match one of the supplied DB rows. Return only JSON: {"flags":[{"type":"PART_IDENTITY|POSITION|QUALIFIER|VEHICLE|PRICE_STOCK","reference":"DB reference","detail":"short reason"}]}. Return an empty flags array if there is no concrete concern.`;
    const payload = {
      customerMessage: stripColorTokens(message).replace(/\b[A-HJ-NPR-Z0-9]{17}\b/gi, '[VIN]'),
      interpretation: {
        normalized: stripColorTokens(interpretation.normalized),
        intent: interpretation.intent,
        catalogPart: interpretation.catalogPart,
        catalogAliases: interpretation.catalogAliases ?? [],
        positions: interpretation.positions,
        qualifiers: (interpretation.qualifiers ?? []).map(stripColorTokens).filter(Boolean),
        uncertainty: interpretation.uncertainty,
      },
      vehicle: {
        marque: vehicle?.marque ?? null,
        modele: vehicle?.modele ?? null,
        compatibleTypeCodes,
      },
      databaseRows: rows.map(({ product, verification }) => ({
        reference: product.reference,
        frenchName: stripColorTokens(product.designation2 ?? product.designation_2 ?? ''),
        englishName: stripColorTokens(product.designation ?? ''),
        fitmentTypeCodes: (product.fitments ?? []).map((fitment: any) => fitment.typeCode).filter(Boolean),
        publicPriceTtc: publicPrice(product),
        consolidatedStock: product.stock?.stockConsolide ?? product.stock?.stock_consolide ?? null,
        deterministicChecks: {
          identity: verification.identity,
          position: verification.position,
          qualifiers: verification.qualifiers,
          vehicle: verification.vehicle,
          stockPrice: verification.stockPrice,
        },
      })),
      proposedResponse: stripColorTokens(response),
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        this.openaiService.completeJson(systemPrompt, JSON.stringify(payload), 180),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('AI cross-check timeout')), 6000);
        }),
      ]);
      const parsed = JSON.parse(raw);
      const allowedTypes: AiFlagType[] = ['PART_IDENTITY', 'POSITION', 'QUALIFIER', 'VEHICLE', 'PRICE_STOCK'];
      const flags: AiFlag[] = (Array.isArray(parsed?.flags) ? parsed.flags : [])
        .filter((flag: any) => flag && typeof flag === 'object')
        .map((flag: any) => ({
          type: allowedTypes.includes(flag.type) ? flag.type as AiFlagType : 'OTHER',
          reference: typeof flag.reference === 'string' ? flag.reference.trim() : null,
          detail: typeof flag.detail === 'string' ? flag.detail.slice(0, 200) : undefined,
        }));
      return { status: 'ran', flags };
    } catch (error: any) {
      this.logger.warn(`[AI-CROSSCHECK] unavailable; DB verification stands: ${error?.message}`);
      return { status: 'unavailable', flags: [] };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Reference typed by the customer
  // ─────────────────────────────────────────────────────────────────
  private isExactReference(product: any, reference: string): boolean {
    const key = (value: unknown) => String(value ?? '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    return [product.reference, ...(product.itemReferences ?? []).map((item: any) => item.referenceNo)]
      .some((candidate) => key(candidate) === key(reference));
  }

  /**
   * A reference found exactly in the database is a fact: no AI opinion on it. Its link
   * with the vehicle is another fact, checked for every model before it is presented.
   */
  private async answerReference(turn: Turn): Promise<ProcessMessageResponse | null> {
    const { rawMessage, vehicle, session } = turn;
    if (!(await this.searchService.isReferenceQuery(rawMessage))) return null;
    const reference = await this.searchService.extractReference(rawMessage);
    const { products, scope, constraint } = await this.searchService.searchWithDiagnostics(reference, vehicle, { validate: false });

    if (products.length === 0) {
      return this.reply(turn, this.responseService.buildReferenceNotFoundResponse(reference, vehicle), 'NO_RESULTS');
    }

    const { scoped, vinScoped } = this.vehicleIdentity(vehicle);
    const lookup: StructuredQueryInterpretation = {
      normalized: reference, intent: 'SEARCH', catalogPart: null, catalogAliases: [],
      positions: { axes: [], sides: [], levels: [] }, qualifiers: [], confidence: 1, uncertainty: 0,
      isGreeting: false, isThanks: false, source: 'deterministic',
    };
    const exact = products.filter((product) => this.isExactReference(product, reference));

    // Only the end of the reference is missing (a colour code): one article, or nothing. A close one is another article.
    if (exact.length === 0) {
      const key = (value: unknown) => String(value ?? '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
      const started = products.filter((product) => key(product.reference).startsWith(key(reference)));
      if (started.length !== 1) return this.reply(turn, this.responseService.buildReferenceNotFoundResponse(reference, vehicle), 'NO_RESULTS');
      const checked = await this.answerFromVerifiedProducts({
        message: rawMessage, interpretation: lookup, vehicle, products: started, scope, constraint, byReference: true,
        requireUnderstanding: false, requireVehicleScope: scoped, allowIdentityNotApplicable: true,
        build: (shown) => this.responseService.buildReferenceResponse(shown[0].reference, shown[0], vehicle),
      });
      return this.reply(turn, checked.response, checked.accepted ? 'PARTS_SEARCH' : 'SECURISATION', {
        products: checked.products, verification: checked.verification, trace: checked.trace,
      });
    }

    const vehicleResolved = !!scope?.active && !(vinScoped && scope.typeCodeSource === 'model-map');
    const checked = exact.map((product) => ({
      product,
      verification: verifyProductAgainstCatalog(product, { catalogPart: null, positions: lookup.positions, qualifiers: [] }, {
        scoped, compatibleTypeCodes: vehicleResolved ? scope.typeCodes : [],
      }),
    }));
    const usable = checked.filter(({ verification }) => verification.vehicle === (scoped ? 'confirmed' : 'not-applicable'));
    const pool = usable.length > 0 ? usable : checked;
    const primary = this.responseService.selectPrimaryProduct(pool.map(({ product }) => product)) ?? pool[0].product;
    const { verification } = pool.find(({ product }) => product === primary) ?? pool[0];
    const trace: AnswerTrace = {
      identifiedPart: this.getEffectiveText(primary),
      modelCode: scope?.primaryTypeCodes[0] ?? null,
      proposedReferences: [{ reference: primary.reference, designation: this.getEffectiveText(primary) }],
    };
    const verified = (reasons: string[], stockPrice: CheckStatus): AnswerVerification => ({
      compatibility: verification.vehicle === 'confirmed' ? 'CONFIRMEE'
        : verification.vehicle === 'failed' ? 'NON_CONFORME' : 'NON_VERIFIEE',
      checks: {
        identity: 'confirmed', position: 'not-applicable', qualifiers: 'not-applicable',
        vehicle: verification.vehicle, stockPrice,
      },
      reasons, aiAudit: 'skipped', aiFlags: { effective: [], ignored: [] },
    });

    if (usable.length === 0) {
      const response = this.responseService.buildReferenceUnconfirmedResponse(primary, vehicle);
      return this.reply(turn, response, 'SECURISATION', { verification: verified(verification.issues, 'not-applicable'), trace });
    }
    if (!hasKnownStock(primary.stock)) {
      const response = this.responseService.buildUnknownStockResponse(vehicle);
      return this.reply(turn, response, 'SECURISATION', {
        verification: verified(['stock unknown: no consolidated stock value for this article'], 'not-applicable'), trace,
      });
    }
    this.contextService.setLastPart(session.id, this.getEffectiveText(primary), primary.reference);
    return this.reply(turn, this.responseService.buildReferenceResponse(reference, primary, vehicle), 'PARTS_SEARCH', {
      products: [primary], verification: verified([], 'confirmed'), trace,
    });
  }

  // ─────────────────────────────────────────────────────────────────
  // Closed-list interpreter (docs/PLAN.md, section 2)
  // ─────────────────────────────────────────────────────────────────
  /** Null = the previous circuit must answer (interpreter off, vehicle not resolved, AI unavailable). */
  private async answerWithInterpreter(turn: Turn): Promise<ProcessMessageResponse | null> {
    const { rawMessage, vehicle, session, history } = turn;
    if (!this.partInterpreter?.isEnabled()) return null;
    const { scoped, vinScoped } = this.vehicleIdentity(vehicle);
    if (!scoped) return null;
    const scope = await this.advancedSearch.resolveVehicleScope(vehicle);
    if (!scope.active || (vinScoped && scope.typeCodeSource === 'model-map')) return null;

    const lastBot = [...history].reverse().find((entry) => entry.role !== 'user')?.metadata ?? {};
    let pending = this.pendingRequests(history);
    const result = await this.partInterpreter.interpret({
      message: rawMessage, history, scope, pending: pending.question, lastShown: this.lastShownParts(session.id, history),
    });
    if (!result) return null;
    this.clarificationService.clearPending(session.id);
    // No part is ever shown without its control: when the AI is down, the Comptoir answers.
    if (result.unavailable) return this.reply(turn, this.responseService.buildSecurisationResponse(vehicle), 'SECURISATION', { saved: this.savedRequests(pending) });
    // The customer asks for something else: the questions left without answer are dropped.
    if (!this.keepsQuestions(result)) pending = NOTHING_PENDING;

    const [only] = result.requests;
    const simple = result.requests.length === 1 && result.unknown.length + result.postponed.length + pending.queue.length + pending.words.length === 0
      && (result.answered || !pending.question);
    if (!simple) return this.answerSeveral(turn, result, pending, scope);

    const { outcome } = only;
    switch (outcome.type) {
      case 'text':
        return this.replyWithText(turn, outcome.kind);
      case 'answer': {
        const answer = await this.answerChosenPart(turn, outcome, scope);
        if (answer) return answer;
        break;
      }
      case 'ask': {
        const question = this.questionOf(only, outcome, pending.question);
        return this.reply(turn, this.questionText(question, vehicle), 'CLARIFICATION_NEEDED', {
          productsFound: question.labels.length, saved: this.savedRequests({ question, queue: [], words: [] }),
        });
      }
    }

    if (outcome.type === 'unverified') return this.reply(turn, this.responseService.buildSecurisationResponse(vehicle), 'SECURISATION', { saved: this.savedRequests(NOTHING_PENDING) });

    // "how much?" about a part that was just declared absent.
    if (outcome.type === 'none' && outcome.followUp && Array.isArray(lastBot.someTypesParts)) return this.replyForSomeTypes(turn, lastBot.someTypesParts as string[]);
    const absent = outcome.type === 'absent' ? [outcome.part] : outcome.type === 'none' && outcome.followUp && Array.isArray(lastBot.absentParts) ? lastBot.absentParts as string[] : [];
    if (absent.length > 0) {
      return this.reply(turn, this.responseService.buildAbsentPartResponse(absent, vehicle), 'NO_RESULTS', {
        saved: { ...this.savedRequests({ question: null, queue: [], words: [] }), absentParts: absent },
      });
    }

    // Nothing usable: ask to rephrase, always with the same words and the number of the Comptoir.
    return this.reply(turn, this.responseService.buildReformulationResponse(vehicle, only.unknown), 'CLARIFICATION_NEEDED', { saved: this.savedRequests(NOTHING_PENDING) });
  }

  // ─── several requests, one conversation ─────────────────────────
  /** Questions still open: they survive a reference typed meanwhile, but not a question of the previous circuit. */
  private pendingRequests(history: HistoryEntry[]): PendingRequests {
    for (const { role, metadata } of [...history].reverse()) {
      if (role === 'user') continue;
      if (metadata && 'partQuestion' in metadata) {
        const valid = (entry: any): entry is PendingPartQuestion => Array.isArray(entry?.labels) && entry.labels.length > 0;
        return {
          question: valid(metadata.partQuestion) ? metadata.partQuestion : null,
          queue: (metadata.partQueue ?? []).filter(valid),
          words: metadata.partWords ?? [],
        };
      }
      if (metadata?.intent === 'CLARIFICATION_NEEDED') break;
    }
    return { question: null, queue: [], words: [] };
  }

  private savedRequests({ question, queue, words }: PendingRequests): Record<string, unknown> {
    return { partQuestion: question, partQueue: queue, partWords: words };
  }

  private questionOf(
    { name, unknown }: { name: string; unknown: string[] },
    outcome: Extract<InterpreterOutcome, { type: 'ask' }>,
    previous: PendingPartQuestion | null,
  ): PendingPartQuestion {
    const question: PendingPartQuestion = {
      labels: outcome.choices.map(({ label }) => label), partIds: outcome.choices.flatMap(({ partIds }) => partIds), wantsPrice: outcome.wantsPrice, wantsStock: outcome.wantsStock,
      name, understood: outcome.understood, position: outcome.position, unknown, asked: 1,
    };
    return previous && this.sameQuestion(question, previous) ? { ...previous, unknown, asked: 1 } : question;
  }

  private questionText(question: PendingPartQuestion, vehicle: any): string {
    const unknown = question.unknown ?? [];
    const text = this.responseService.buildPartQuestion(question.labels, vehicle);
    return unknown.length > 0 ? `${this.responseService.buildUnknownWordsNotice(unknown)}\n\n${text}` : text;
  }

  private sameQuestion(a: PendingPartQuestion, b: PendingPartQuestion | null): boolean {
    return b !== null && a.labels.join('|') === b.labels.join('|');
  }

  /** A question waits for its answer, or for a message that says nothing; any other request, or a question about the shop, ends it. */
  private keepsQuestions(result: InterpreterResult): boolean {
    return result.answered || result.declined
      || result.requests.every(({ outcome }) => outcome.type === 'none' || (outcome.type === 'text' && ['greeting', 'thanks', 'unclear', 'not_a_part'].includes(outcome.kind)));
  }

  /** The sure parts together, what was not understood, then one question; the others wait for their turn. */
  private async answerSeveral(turn: Turn, result: InterpreterResult, pending: PendingRequests, scope: VehicleSearchScope): Promise<ProcessMessageResponse> {
    const { vehicle, session } = turn;
    const shown: ResolvedPart[] = [];
    const missing: string[] = [];
    const absent: string[] = [];
    const someTypes: string[] = [];
    let unverified = false;
    const questions: PendingPartQuestion[] = [];
    const words = [...result.unknown];
    const texts = new Map<string, string>();
    for (const { name, outcome, unknown } of result.requests) {
      switch (outcome.type) {
        case 'answer': {
          const part = await this.resolvePart(outcome, scope);
          if (part?.someTypes) someTypes.push(part.label);
          else if (part) shown.push(part);
          else missing.push(name);
          break;
        }
        case 'ask': {
          const question = this.questionOf({ name, unknown }, outcome, pending.question);
          if (!questions.some((other) => this.sameQuestion(question, other))) questions.push(question);
          break;
        }
        case 'absent':
          absent.push(outcome.part);
          break;
        case 'text':
          // Next to real parts, an object that is not one is only named as missing.
          if (outcome.kind === 'not_a_part' && result.requests.length > 1) missing.push(name);
          else texts.set(outcome.kind, this.fixedText(outcome.kind, vehicle).text);
          break;
        default:
          if (unknown.length > 0) words.push(...unknown);
          // "how much?" before the question is answered: the question comes back, nothing is missing.
          else if (outcome.type === 'unverified') unverified = true;
          else if (!(outcome.followUp && pending.question)) missing.push(name);
      }
    }

    // The question just asked comes after what the customer talks about now.
    const waiting = [...pending.queue];
    const asked = pending.question;
    if (asked && !questions.some((question) => this.sameQuestion(question, asked)) && !result.answered && !result.declined) {
      waiting.unshift({ ...asked, unknown: [], asked: (asked.asked ?? 1) + 1 });
    }
    const all = [...questions, ...waiting.filter((question) => !questions.some((other) => this.sameQuestion(question, other)))];
    const setAside = all.filter((question) => (question.asked ?? 1) > MAX_TIMES_ASKED);
    if (asked && result.declined) setAside.unshift(asked);
    const [question = null, ...queue] = all.filter((entry) => !setAside.includes(entry));

    const products = [...new Map(shown.map((part) => [part.product.reference ?? part.label, part])).values()];
    const known = products.filter(({ product }) => canBeShown(product));
    const articlesOf = (parts: ResolvedPart[]) => parts.flatMap(({ versions }) => versions).filter(canBeShown);
    const sections: string[] = [];
    let verified: 'confirmed' | 'failed' | null = null;
    if (products.length > 0) {
      const text = products.length === 1
        ? this.partText(products[0], vehicle)
        : this.responseService.buildPartListResponse(products.map(({ product, versions, outcome }) => ({ product, versions, positionUnspecified: outcome.positionUnspecified })), vehicle);
      verified = checkResponseAgainstCatalog(text, articlesOf(known)).status === 'failed' ? 'failed' : 'confirmed';
      sections.push(verified === 'failed' ? this.responseService.buildSecurisationResponse(vehicle) : this.withUnderstood(products, text));
    }
    const visible = verified === 'confirmed' ? known : [];
    const newWords = [...new Set(words)];
    // A reply that nobody understands is about the question itself, which is asked again: nothing to come back to.
    const noise = asked !== null && question !== null && this.sameQuestion(question, asked) && result.requests.every(({ outcome }) => outcome.type === 'none');
    const laterWords = [...new Set([...pending.words, ...(noise ? [] : newWords)])];
    sections.push(...texts.values());
    if (unverified) sections.push(this.responseService.buildSecurisationResponse(vehicle));
    if (someTypes.length > 0) sections.push(this.responseService.buildSomeVersionsResponse([...new Set(someTypes)], vehicle));
    if (absent.length > 0) sections.push(this.responseService.buildAbsentPartResponse([...new Set(absent)], vehicle));
    if (missing.length > 0) sections.push(this.responseService.buildMissingPartsNotice([...new Set(missing)]));
    if (result.postponed.length > 0) sections.push(this.responseService.buildPostponedNotice(result.postponed));
    for (const { name, labels } of setAside) sections.push(this.responseService.buildSetAsideNotice(name || labels[0]));
    if (question) {
      if (newWords.length > 0) {
        sections.push(noise ? this.responseService.buildUnknownWordsNotice(newWords) : this.responseService.buildUnknownWordsQuestion(newWords, true));
      }
      sections.push(this.questionText(question, vehicle));
      if (queue.length > 0) sections.push(this.responseService.buildQueueNotice(queue.map(({ name, labels }) => name || labels[0])));
    } else if (laterWords.length > 0) {
      sections.push(this.responseService.buildUnknownWordsQuestion(laterWords));
    }
    if (result.declined && !question && result.requests.length === 0) sections.push('Quelle pièce recherchez-vous ?');
    if (sections.length === 0) sections.push(this.responseService.buildReformulationResponse(vehicle));

    for (const part of visible) {
      this.contextService.setLastPart(session.id, part.label, this.onlyReference(part));
      this.contextService.setLastQuery(session.id, part.label);
    }
    const asks = question !== null || laterWords.length > 0;
    const intent = visible.length > 0 ? 'PARTS_SEARCH'
      : asks ? 'CLARIFICATION_NEEDED'
        : products.length > 0 ? 'SECURISATION'
          : unverified || someTypes.length > 0 ? 'SECURISATION' : missing.length + absent.length > 0 ? 'NO_RESULTS'
            : texts.size > 0 ? this.fixedText([...texts.keys()][0] as any, vehicle).intent : 'CLARIFICATION_NEEDED';
    return this.reply(turn, sections.join('\n\n'), intent, {
      products: visible.map(({ product }) => product),
      productsFound: visible.length || (question?.labels.length ?? 0),
      ...(products.length > 0 ? {
        verification: {
          compatibility: 'CONFIRMEE' as const,
          checks: {
            identity: 'confirmed' as const, qualifiers: 'not-applicable' as const, vehicle: 'confirmed' as const,
            position: products.some(({ outcome }) => outcome.positionUnspecified) ? 'unverifiable' as const : 'confirmed' as const,
            stockPrice: verified ?? 'not-applicable' as const,
          },
          reasons: products.filter((part) => !known.includes(part)).map(({ product }) => `stock unknown: ${product.reference}`),
          aiAudit: 'skipped' as const, aiFlags: { effective: [], ignored: [] },
        },
        trace: {
          identifiedPart: products.map(({ label }) => label).join(' + '),
          modelCode: scope.primaryTypeCodes[0] ?? null,
          proposedReferences: products.flatMap(({ versions }) => versions.map((product) => ({ reference: product.reference, designation: this.getEffectiveText(product) }))),
        },
      } : {}),
      saved: {
        ...this.savedRequests({ question, queue, words: question ? laterWords : [] }),
        ...(visible.length === 0 && absent.length > 0 ? { absentParts: absent } : {}),
        ...(visible.length === 0 && someTypes.length > 0 ? { someTypesParts: someTypes } : {}),
        ...(visible.length === 1 ? { shownIds: visible[0].outcome.choice.partIds } : {}),
        ...(visible.length > 1 ? { parts: visible.map((part) => ({ label: part.label, reference: this.onlyReference(part), partIds: part.outcome.choice.partIds })) } : {}),
      },
    });
  }

  /** The part or parts of the last answer; a message that showed several keeps them together. */
  private lastShownParts(sessionId: string, history: HistoryEntry[]): LastShownPart[] {
    const bots = [...history].reverse().filter(({ role }) => role !== 'user');
    // The customer last asked for a part that does not exist: "how much?" is not about the part before it.
    if (Array.isArray(bots[0]?.metadata?.absentParts) || Array.isArray(bots[0]?.metadata?.someTypesParts)) return [];
    const several = bots.find(({ metadata }) => metadata?.parts || metadata?.intent === 'PARTS_SEARCH')?.metadata?.parts;
    if (Array.isArray(several)) return several;
    const last = this.lastShownPart(sessionId, history);
    const shownIds = bots.find(({ metadata }) => metadata?.shownIds)?.metadata?.shownIds;
    return last ? [{ ...last, ...(Array.isArray(shownIds) ? { partIds: shownIds } : {}) }] : [];
  }

  private lastShownPart(sessionId: string, history: HistoryEntry[]): LastShownPart | null {
    const label = this.contextService.getLastPart(sessionId);
    if (label) return { label, reference: this.contextService.getLastReference(sessionId) };
    const saved = [...history].reverse().find((entry) => entry.role !== 'user' && entry.metadata?.part)?.metadata;
    return saved ? { label: saved.part, reference: saved.reference } : null;
  }

  private replyWithText(turn: Turn, kind: Extract<InterpreterOutcome, { type: 'text' }>['kind']): Promise<ProcessMessageResponse> {
    const { text, intent } = this.fixedText(kind, turn.vehicle);
    return this.reply(turn, text, intent, { saved: this.savedRequests({ question: null, queue: [], words: [] }) });
  }

  private fixedText(kind: Extract<InterpreterOutcome, { type: 'text' }>['kind'], vehicle: any): { text: string; intent: string } {
    switch (kind) {
      case 'greeting':
        return { text: this.responseService.buildGreetingResponse(), intent: 'GREETING' };
      case 'thanks':
        return { text: this.responseService.buildThanksResponse(), intent: 'THANKS' };
      case 'service':
        return { text: this.responseService.buildServiceQuestionResponse(), intent: 'SERVICE_QUESTION' };
      case 'diagnostic':
        return { text: this.responseService.buildDiagnosticRedirectResponse(), intent: 'DIAGNOSTIC_REDIRECT' };
      default:
        return { text: this.responseService.buildNotAPartResponse(vehicle), intent: 'NOT_A_PART' };
    }
  }

  /** Article of this label that fits the vehicle, by the existing rules. Null when none can back the answer. */
  private async resolvePart(outcome: Extract<InterpreterOutcome, { type: 'answer' }>, scope: VehicleSearchScope): Promise<ResolvedPart | null> {
    const parts = await this.advancedSearch.loadCompatibleParts(outcome.choice.partIds, scope);
    const noPosition = { axes: [], sides: [], levels: [] };
    const found = partByVersion(parts, (part) => (part.fitments ?? []).map(({ typeCode }) => typeCode), scope.typeCodes);
    if (found.presence === 'some') {
      const [product] = found.articles;
      return { outcome, product, versions: found.articles, label: outcome.choice.label, someTypes: true };
    }
    if (found.presence === 'versions') {
      const { product, versions } = this.responseService.oneCardByType(found.byType);
      return { outcome, product, versions, label: this.getEffectiveText(product) };
    }
    const compatible = found.articles.filter((part) => verifyProductAgainstCatalog(
      part, { catalogPart: null, positions: noPosition, qualifiers: [] }, { scoped: true, compatibleTypeCodes: scope.typeCodes },
    ).vehicle === 'confirmed');
    const pinned = compatible.filter((part) => part.reference === outcome.reference);
    if (compatible.length === 0) return null;
    const { product, versions } = this.responseService.oneCard(pinned.length > 0 ? pinned : compatible);
    return { outcome, product, versions, label: this.getEffectiveText(product) };
  }

  private replyForSomeTypes(turn: Turn, parts: string[]): Promise<ProcessMessageResponse> {
    return this.reply(turn, this.responseService.buildSomeVersionsResponse(parts, turn.vehicle), 'SECURISATION', {
      saved: { ...this.savedRequests(NOTHING_PENDING), someTypesParts: parts },
    });
  }

  /** The article to keep in memory: none when the customer still has to be told which version is his. */
  private onlyReference({ product }: ResolvedPart): string | undefined {
    return product.reference ?? undefined;
  }

  private partText({ outcome, product, versions, label }: ResolvedPart, vehicle: any): string {
    if (!canBeShown(product)) return this.responseService.buildUnknownStockResponse(vehicle);
    const text = product.byType || (versions.length > 1 && stockIsAvailable(product)) ? this.responseService.buildVersionsResponse(product, vehicle) : outcome.wantsPrice
      ? this.responseService.buildPriceResponse([product], vehicle)
      : outcome.wantsStock && outcome.followUp
        ? this.responseService.buildStockCheckResponse(label, product, vehicle)
        : this.responseService.buildProductResponse([product], vehicle);
    return outcome.positionUnspecified ? this.responseService.withUnspecifiedPosition(text) : text;
  }

  /** Opens the reply with the catalog name of the parts that only the two AI models understood. */
  private withUnderstood(parts: ResolvedPart[], text: string): string {
    return this.responseService.withUnderstoodParts(parts.filter(({ outcome }) => outcome.understoodByAi).map(({ label }) => label), text);
  }

  /** Price, stock and compatibility rules are the existing ones. Null when no article can back the answer. */
  private async answerChosenPart(
    turn: Turn,
    outcome: Extract<InterpreterOutcome, { type: 'answer' }>,
    scope: VehicleSearchScope,
  ): Promise<ProcessMessageResponse | null> {
    const { vehicle, session } = turn;
    const resolved = await this.resolvePart(outcome, scope);
    if (!resolved) return null;
    if (resolved.someTypes) return this.replyForSomeTypes(turn, [resolved.label]);
    const { product: primary, versions, label } = resolved;
    const trace: AnswerTrace = {
      identifiedPart: label,
      modelCode: scope.primaryTypeCodes[0] ?? null,
      proposedReferences: versions.map((product) => ({ reference: product.reference, designation: this.getEffectiveText(product) })),
    };
    const verification = (reasons: string[], stockPrice: CheckStatus): AnswerVerification => ({
      compatibility: 'CONFIRMEE',
      checks: {
        identity: 'confirmed', position: outcome.positionUnspecified ? 'unverifiable' : 'confirmed',
        qualifiers: 'not-applicable', vehicle: 'confirmed', stockPrice,
      },
      reasons, aiAudit: 'skipped', aiFlags: { effective: [], ignored: [] },
    });
    if (!canBeShown(primary)) {
      return this.reply(turn, this.withUnderstood([resolved], this.responseService.buildUnknownStockResponse(vehicle)), 'SECURISATION', {
        verification: verification(['stock unknown: no consolidated stock value for this article'], 'not-applicable'), trace,
        saved: this.savedRequests({ question: null, queue: [], words: [] }),
      });
    }

    const response = this.partText(resolved, vehicle);
    const check = checkResponseAgainstCatalog(response, versions);
    if (check.status === 'failed') {
      return this.reply(turn, this.responseService.buildSecurisationResponse(vehicle), 'SECURISATION', {
        verification: verification(check.issues, 'failed'), trace,
      });
    }
    this.contextService.setLastPart(session.id, label, this.onlyReference(resolved));
    this.contextService.setLastQuery(session.id, label);
    return this.reply(turn, this.withUnderstood([resolved], response), 'PARTS_SEARCH', {
      products: [primary], verification: verification([], 'confirmed'), trace, confidence: outcome.confidence,
      saved: { ...this.savedRequests(NOTHING_PENDING), shownIds: outcome.choice.partIds },
    });
  }

  /** Saves both sides of the turn and builds the API answer (same shape as the previous circuit). */
  private async reply(
    { rawMessage, session, history, startTime }: Turn,
    response: string,
    intent: string,
    details: {
      products?: any[];
      productsFound?: number;
      verification?: AnswerVerification;
      trace?: AnswerTrace;
      confidence?: number;
      saved?: Record<string, unknown>;
    } = {},
  ): Promise<ProcessMessageResponse> {
    const products = details.products ?? [];
    const productsFound = details.productsFound ?? products.length;
    const redirectedToCounter = intent === 'SECURISATION' || intent === 'NO_RESULTS';
    const userMessageId = await this.sessionService.saveUserMessage(session.id, rawMessage);
    await this.saveBot(session.id, response, { intent, productsFound, ...details.saved });
    return {
      response,
      sessionId: session.id,
      products: products.map((product) => this.mapProductForResponse(product)),
      confidence: redirectedToCounter ? 'LOW' : intent === 'CLARIFICATION_NEEDED' ? 'MEDIUM' : 'HIGH',
      ...(details.confidence !== undefined ? { confidenceScore: Math.round(details.confidence * 100) } : {}),
      suggestions: [],
      intent,
      metadata: {
        productsFound,
        conversationLength: history.length,
        queryClarity: 0,
        duration: Date.now() - startTime,
        userMessageId,
        verification: details.verification,
        trace: details.trace,
        redirectedToCounter,
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // MAIN processMessage
  // ─────────────────────────────────────────────────────────────────
  async processMessage(
    rawMessage: string,
    vehicle?: any,
    sessionId?: string,
  ): Promise<ProcessMessageResponse> {
    const startTime = Date.now();
    const session = await this.sessionService.getOrCreate(sessionId, vehicle);
    const previousHistory = await this.sessionService.getHistory(session.id);
    const turn: Turn = { rawMessage, vehicle, session, history: previousHistory, startTime };
    const direct = (await this.answerReference(turn)) ?? (await this.answerWithInterpreter(turn));
    if (direct) return direct;

    // Previous circuit. Repair typos first: the preflight search, follow-up detection and AI all see the corrected words.
    const repaired = await this.aiNormalizer.repairTypos(rawMessage, vehicle);
    const exactCatalogPart = await this.synonymsService?.findCatalogDesignationInText?.(repaired) ?? null;
    const message = exactCatalogPart
      ? repaired
      : await this.translateKnownDialect(repaired);

    // Resolve context and vehicle-compatible candidates before interpretation.
    const context = await this.contextService.get(session.id);
    const conversationHistory = previousHistory;
    const lastPartFromContext = this.contextService.getLastPart(session.id) ?? context.lastPart;
    const pendingClarification = this.clarificationService.getPending(session.id);
    const isRawClarificationAnswer = !!pendingClarification &&
      this.clarificationService.isAnswer(message, pendingClarification);
    const messageTokens = tokenizeName(message);
    const isPositionOnlyReply = messageTokens.length > 0 && messageTokens.every(isPositionToken);
    const replyPositions = extractRequestedPositions(message);
    if (
      pendingClarification &&
      !pendingClarification.confirmationCanonical &&
      (
        (
          (pendingClarification.dimension === 'type' ||
            (pendingClarification.dimension === 'side' && replyPositions.sides.length === 0)) &&
          isPositionOnlyReply
        ) ||
        (
          pendingClarification.dimension === 'type' &&
          !isRawClarificationAnswer &&
          messageTokens.length === 1
        )
      )
    ) {
      const response = this.clarificationService.buildQuestion(
        this.extractPartName(pendingClarification.originalQuery),
        pendingClarification.variants ?? [],
        pendingClarification.dimension,
      );
      const userMessageId = await this.sessionService.saveUserMessage(session.id, rawMessage);
      await this.saveBot(session.id, response, { intent: 'CLARIFICATION_NEEDED' });
      this.logger.log(
        `Reply did not answer the ${pendingClarification.dimension} clarification; asking again`,
      );
      return {
        response,
        sessionId: session.id,
        products: [],
        confidence: 'MEDIUM',
        intent: 'CLARIFICATION_NEEDED',
        metadata: {
          productsFound: pendingClarification.products.length,
          conversationLength: conversationHistory.length,
          queryClarity: 0,
          duration: Date.now() - startTime,
          userMessageId,
        },
      };
    }

    const lastQuery = this.contextService.getLastQuery(session.id);
    const preflightQuery = isRawClarificationAnswer
      ? `${pendingClarification.originalQuery} ${message}`.trim()
      : this.isFilterOperation(message) && lastQuery
        ? lastQuery
        : this.contextService.buildSearchQuery(
            message,
            context,
            this.hasExplicitPartConcept(message),
          );
    const preflightSearch = await this.searchService.searchWithDiagnostics(
      preflightQuery,
      vehicle,
      { validate: false },
    );
    let compatibleCandidates: CompatiblePartCandidate[] | undefined;
    if (!preflightSearch.scope?.active) {
      compatibleCandidates = [];
    } else if (preflightSearch.products.length > 0) {
      compatibleCandidates = preflightSearch.products.map((product) => ({
        reference: product.reference,
        designation: product.designation2 || product.designation || product.reference,
      }));
    }
    // An empty preflight is a retrieval miss, not proof that the VIN has no
    // valid article. Leave the concept list unrestricted so the normalizer
    // can repair the query; the second search still applies the VIN fitment
    // filter and answerFromVerifiedProducts independently verifies the row.
    const userMessageId = await this.sessionService.saveUserMessage(session.id, rawMessage);

    const hasVehiclePartRequest = (
      this.synonymsService.isKnownAutomotiveTerm(preflightQuery) ||
      preflightSearch.products.length > 0 ||
      isRawClarificationAnswer
    );
    const { scoped: preflightScoped, vinScoped: preflightVinScoped } = this.vehicleIdentity(vehicle);
    const preflightGateReasons: string[] = [];
    if (hasVehiclePartRequest && !preflightScoped) {
      preflightGateReasons.push('vehicle scope missing: compatibility cannot be confirmed');
    } else if (hasVehiclePartRequest && !preflightSearch.scope?.active) {
      preflightGateReasons.push(
        preflightVinScoped ? 'model code missing for VIN-scoped request' : 'vehicle compatibility not verified',
      );
    } else if (
      hasVehiclePartRequest && preflightVinScoped &&
      preflightSearch.scope?.typeCodeSource === 'model-map'
    ) {
      preflightGateReasons.push('model code inferred from the model name only, not from the VIN');
    }
    if (preflightGateReasons.length > 0) {
      const response = this.responseService.buildSecurisationResponse(vehicle);
      await this.saveBot(session.id, response, { intent: 'SECURISATION' });
      return {
        response,
        sessionId: session.id,
        products: [],
        confidence: 'LOW',
        intent: 'SECURISATION',
        metadata: {
          productsFound: 0,
          conversationLength: conversationHistory.length,
          queryClarity: 0,
          userMessageId,
          redirectedToCounter: true,
          verification: {
            compatibility: 'NON_VERIFIEE',
            checks: {
              identity: 'not-applicable',
              position: 'not-applicable',
              qualifiers: 'not-applicable',
              vehicle: 'unverifiable',
              stockPrice: 'not-applicable',
            },
            reasons: preflightGateReasons,
            aiAudit: 'skipped',
            aiFlags: { effective: [], ignored: [] },
          },
        },
      };
    }

    // Interpret only within the designations returned by the vehicle-filtered search.
    const normalizedResult = await this.aiNormalizer.normalizeQuery(
      message,
      previousHistory,
      vehicle,
      compatibleCandidates,
    );
    const hasPriceOrAvailabilityCue =
      /\b(prix|price|combien|tarif|cout|co[uû]t|stock|disponible|dispo|ch7al|mawjoud|famma)\b/i.test(message);
    const useVerifiedContextForFollowUp =
      !!lastPartFromContext &&
      hasPriceOrAvailabilityCue &&
      !this.hasExplicitPartConcept(message) &&
      preflightQuery !== message &&
      preflightSearch.products.length > 0;
    const contextualProduct = useVerifiedContextForFollowUp
      ? this.responseService.selectPrimaryProduct(preflightSearch.products) ?? preflightSearch.products[0]
      : null;
    const contextualPart = contextualProduct
      ? String(contextualProduct.designation2 || contextualProduct.designation || contextualProduct.reference)
      : '';
    const normalized: StructuredQueryInterpretation = useVerifiedContextForFollowUp
      ? {
          ...normalizedResult,
          normalized: preflightQuery,
          catalogPart: contextualPart,
          catalogAliases: contextualPart ? [contextualPart] : [],
          positions: extractRequestedPositions(preflightQuery),
        }
      : normalizedResult;
    const processedMessage = normalized.normalized;
    const safeLog = (s: string) => s.replace(/[\r\n\t]/g, ' ').slice(0, 200);
    this.logger.log(`Original: "${safeLog(rawMessage)}" → Normalized: "${safeLog(processedMessage)}"`);

    // Handle greetings / thanks
    if (normalized.isGreeting || normalized.isThanks) {
      const hasPositionOrAction = /\b(avant|arrière|arriere|gauche|droite|av|ar|g|d|chouf|choufli|montre|voir|regarde|wri)\b/i.test(processedMessage);
      // BUGFIX: never short-circuit on greeting if the message also contains a car part name
      const hasCarPart = this.synonymsService.isKnownAutomotiveTerm(processedMessage);
      if (!hasPositionOrAction && !hasCarPart) {
        const response = normalized.isGreeting
          ? this.responseService.buildGreetingResponse()
          : this.responseService.buildThanksResponse();
        await this.saveBot(session.id, response, {
          intent: normalized.isGreeting ? 'GREETING' : 'THANKS',
        });
        return {
          response,
          sessionId:  session.id,
          products:   [],
          confidence: 'HIGH',
          intent:     normalized.isGreeting ? 'GREETING' : 'THANKS',
          metadata:   { productsFound: 0, conversationLength: conversationHistory.length, queryClarity: 0, userMessageId },
        };
      }
    }

    // Model mismatch blocking
    const vehicleModel   = this.vehicleModels?.normalize?.(vehicle?.modele);
    const requestedModel = this.vehicleModels.detectModelInText(processedMessage);
    const isCarPartQuery = this.synonymsService.isKnownAutomotiveTerm(processedMessage);
    const isPriceOrAvailabilityQuery =
      !isCarPartQuery &&
      (/\b(prix|ch7al|combien|cout|tarif|disponible|famma|avoir)\b/i.test(message) ||
       /\b(prix|ch7al|combien|cout|tarif|disponible|famma|avoir)\b/i.test(processedMessage));

    if (!isPriceOrAvailabilityQuery && vehicleModel && requestedModel && vehicleModel !== requestedModel) {
      const response = this.responseService.buildModelMismatchResponse(vehicleModel, requestedModel);
      await this.saveBot(session.id, response, { intent: 'MODEL_MISMATCH' });
      return {
        response,
        sessionId:  session.id,
        products:   [],
        confidence: 'HIGH',
        intent:     'MODEL_MISMATCH',
        metadata:   { productsFound: 0, conversationLength: conversationHistory.length, queryClarity: 0, userMessageId },
      };
    }

    // 3. Filter operation check
    if (this.isFilterOperation(processedMessage) || (normalized.intent === 'FILTER' && normalized.confidence >= 0.6)) {
      const lastQuery = this.contextService.getLastQuery(session.id);
      if (!lastQuery) {
        const response = this.responseService.buildNoContextFilterResponse();
        await this.saveBot(session.id, response, { intent: 'FILTER_NO_CONTEXT' });
        return {
          response,
          sessionId:  session.id,
          products:   [],
          confidence: 'HIGH',
          intent:     'FILTER_NO_CONTEXT',
          metadata:   { productsFound: 0, conversationLength: conversationHistory.length, queryClarity: 0 },
        };
      }

      const filter = this.parseFilter(processedMessage);
      if (filter) this.contextService.addFilter(session.id, filter);

      const filterSearch = await this.searchService.searchWithDiagnostics(lastQuery, vehicle);
      let products = this.restrictToCompatibleCandidates(filterSearch.products, compatibleCandidates);

      const activeFilters     = this.contextService.getActiveFilters(session.id);
      const filteredProducts  = this.applyFilters(products, activeFilters);

      let response = this.responseService.buildFilteredResponse(filteredProducts, vehicle);
      let productsToReturn: any[] = [];
      let filterIntent = 'FILTER_APPLIED';
      let filterVerification: AnswerVerification | undefined;
      let filterTrace: AnswerTrace | undefined;
      if (filteredProducts.length > 0) {
        const checked = await this.answerFromVerifiedProducts({
          message,
          interpretation: normalized,
          vehicle,
          products: filteredProducts,
          scope: filterSearch.scope,
          constraint: filterSearch.constraint,
          identityMode: filterSearch.constraint?.identityMode,
          requireVehicleScope: true,
          requireUnderstanding: false,
          build: (shown) => this.responseService.buildFilteredResponse(shown, vehicle),
        });
        response = checked.response;
        filterVerification = checked.verification;
        filterTrace = checked.trace;
        if (checked.accepted) productsToReturn = checked.products.map((product) => this.mapProductForResponse(product));
        else filterIntent = 'SECURISATION';
      }
      await this.saveBot(session.id, response, {
        intent: filterIntent,
        productsFound: productsToReturn.length,
      });
      return {
        response,
        sessionId:  session.id,
        products:   productsToReturn,
        confidence: 'HIGH',
        intent:     filterIntent,
        metadata:   { productsFound: filteredProducts.length, conversationLength: conversationHistory.length, queryClarity: 0, verification: filterVerification, trace: filterTrace, redirectedToCounter: filterIntent === 'SECURISATION' },
      };
    }

    // 4. Clarification answer handling
    const isPendingClarificationAnswer =
      !!pendingClarification && this.clarificationService.isAnswer(processedMessage, pendingClarification);
    if (pendingClarification && !isPendingClarificationAnswer) {
      this.clarificationService.clearPending(session.id);
      this.logger.log('New request received; cleared the previous pending clarification');
    }

    if (pendingClarification && isPendingClarificationAnswer) {
      const partName = this.extractPartName(pendingClarification.originalQuery);
      this.logger.log(`Clarification answer: "${processedMessage}" for original: "${pendingClarification.originalQuery}"`);

      const isPositionAnswer = /^\s*(avant|arriere|arrière|av|ar|gauche|droite|g|d|droit|gosh)\s*(avant|arriere|arrière|av|ar|gauche|droite|g|d|droit|gosh)?\s*$/i.test(message.trim());
      const confirmationCanonical = pendingClarification.confirmationCanonical;
      const confirmationWord = pendingClarification.confirmationWord;
      const identifiedPart = confirmationCanonical || pendingClarification.originalQuery;
      const followUpTrace = (trace?: AnswerTrace): AnswerTrace => ({
        identifiedPart,
        modelCode: trace?.modelCode ?? null,
        proposedReferences: trace?.proposedReferences ?? [],
      });
      const enrichedQuery = confirmationCanonical && confirmationWord
        ? pendingClarification.originalQuery.replace(
            new RegExp(`(^|\\s)${confirmationWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|\\s)`, 'i'),
            (_match, prefix: string) => `${prefix}${confirmationCanonical}`.trim(),
          )
        : `${pendingClarification.originalQuery} ${processedMessage}`.trim();
      this.logger.log(`Enriched query: "${enrichedQuery}"`);

      if (pendingClarification.dimension === 'type') {
        this.logger.log(`TYPE clarification — re-searching clarified request: "${enrichedQuery}"`);
      }
      const clarifiedSearch = await this.searchService.searchWithDiagnostics(enrichedQuery, vehicle);
      let products: any[] = this.restrictToCompatibleCandidates(clarifiedSearch.products, compatibleCandidates);
      const clarifiedConstraint: ConstraintOutcome | null = clarifiedSearch.constraint;

      this.clarificationService.clearPending(session.id);
      // A type clarification is a hard constraint: the French designation must
      // support the selected variant or the flow returns no result.
      let clarificationNarrowed = false;
      if (pendingClarification.dimension === 'type') {
        products = this.clarificationService.applyTypeAnswer(
          products,
          processedMessage,
          pendingClarification,
        );
        clarificationNarrowed = products.length > 0;
      }

      // Position answer refinement
      // FIX-8: French-priority resolution instead of scanning a merged
      // French+English blob — see header comment for full rationale.
      if (isPositionAnswer) {
        const positionMatchedProducts = products.filter((p) => {
          const { hasAvant, hasArriere, hasGauche, hasDroite } = this.getPositionFlags(p);
          const answer = processedMessage.toLowerCase().trim();

          if ((answer === 'avant'   || answer === 'av') && hasArriere && !hasAvant) return false;
          if ((answer === 'arriere' || answer === 'arrière' || answer === 'ar') && hasAvant && !hasArriere) return false;
          if ((answer === 'gauche'  || answer === 'g')  && hasDroite && !hasGauche) return false;
          if ((answer === 'droite'  || answer === 'd'   || answer === 'droit') && hasGauche && !hasDroite) return false;

          if (answer === 'avant'   || answer === 'av')                            return hasAvant;
          if (answer === 'arriere' || answer === 'arrière' || answer === 'ar')    return hasArriere;
          if (answer === 'gauche'  || answer === 'g')                             return hasGauche;
          if (answer === 'droite'  || answer === 'd'   || answer === 'droit')     return hasDroite;

          return true;
        });
        products = positionMatchedProducts;
        if (positionMatchedProducts.length > 0) {
          clarificationNarrowed = true;
        }
      }

      const clarificationCheck = this.clarificationService.checkNeeded(products, enrichedQuery);
      if (clarificationCheck.needed) {
        const response = this.clarificationService.buildQuestion(partName, clarificationCheck.variants, clarificationCheck.dimension);
        this.clarificationService.setPending(
          session.id,
          enrichedQuery,
          clarificationCheck.dimension,
          products,
          undefined,
          clarificationCheck.variants,
        );
        await this.saveBot(session.id, response, { intent: 'CLARIFICATION_NEEDED' });
        return {
          response,
          sessionId:  session.id,
          products:   [],
          confidence: 'MEDIUM',
          intent:     'CLARIFICATION_NEEDED',
          metadata:   {
            productsFound: products.length,
            conversationLength: conversationHistory.length,
            queryClarity: 0,
            duration: Date.now() - startTime,
            trace: followUpTrace(),
          },
        };
      }

      if (products.length > 0) {
        // FIX-7: selectPrimaryProduct() instead of products.slice(0, 1) —
        // guarantees the card matches the product buildProductResponse()
        // actually described in `response` below, not just whatever
        // happened to sort into index 0 of the raw array.
        const primaryProduct = this.responseService.selectPrimaryProduct(products);

        let response = this.responseService.buildSecurisationResponse(vehicle);
        let resolvedIntent = 'SECURISATION';
        let productsToReturn: any[] = [];
        let clarifiedVerification: AnswerVerification | undefined;
        let clarifiedTrace: AnswerTrace | undefined;
        if (primaryProduct) {
          const clarificationInterpretation = await this.aiNormalizer.normalizeQuery(
            enrichedQuery,
            conversationHistory,
            vehicle,
            compatibleCandidates,
          );
          const chosenHeads = clarificationNarrowed ? this.headPhrasesOf(primaryProduct) : [];
          const interpretationForCheck: StructuredQueryInterpretation = chosenHeads.length > 0
            ? {
                ...clarificationInterpretation,
                catalogPart: chosenHeads[chosenHeads.length - 1],
                catalogAliases: chosenHeads,
              }
            : clarificationInterpretation;
          const checked = await this.answerFromVerifiedProducts({
            message,
            interpretation: interpretationForCheck,
            vehicle,
            products,
            scope: clarifiedSearch.scope,
            constraint: clarifiedConstraint,
            identityMode: clarifiedConstraint?.identityMode,
            requireVehicleScope: true,
            build: (shown) => this.responseService.buildProductResponse(shown, vehicle, shown.length > 1),
          });
          response = checked.response;
          clarifiedVerification = checked.verification;
          clarifiedTrace = checked.trace;
          if (checked.accepted) {
            productsToReturn = checked.products.map((product) => this.mapProductForResponse(product));
            const verifiedPart = checked.products[0];
            this.contextService.setLastPart(
              session.id,
              String(verifiedPart.designation2 || verifiedPart.designation || verifiedPart.reference),
            );
            resolvedIntent = 'PARTS_SEARCH';
          }
        }
        if (productsToReturn.length === 0) {
          this.logger.log('[SECURISATION] Clarified answer withheld by catalog verification');
        }

        await this.saveBot(session.id, response, { intent: resolvedIntent, productsFound: productsToReturn.length });
        return {
          response,
          sessionId:  session.id,
          products:   productsToReturn,
          confidence: productsToReturn.length > 0 ? 'HIGH' : 'LOW',
          intent:     resolvedIntent,
          metadata:   {
            productsFound: products.length,
            conversationLength: conversationHistory.length,
            queryClarity: 10,
            duration: Date.now() - startTime,
            verification: clarifiedVerification,
            trace: followUpTrace(clarifiedTrace),
            redirectedToCounter: resolvedIntent === 'SECURISATION',
          },
        };
      } else {
        const response = clarifiedConstraint?.noExactMatch
          ? this.responseService.buildNoExactMatchResponse(clarifiedConstraint, vehicle)
          : this.responseService.buildNoResultsResponse(vehicle);
        await this.saveBot(session.id, response, { intent: 'NO_RESULTS' });
        return {
          response,
          sessionId:  session.id,
          products:   [],
          confidence: 'LOW',
          intent:     'NO_RESULTS',
          metadata:   {
            productsFound: 0,
            conversationLength: conversationHistory.length,
            queryClarity: 0,
            duration: Date.now() - startTime,
            trace: followUpTrace(),
          },
        };
      }
    }

    // 5. Detect intent
    const fallbackIntent = await this.intelligenceService.detectIntentWithAI(
      processedMessage,
      conversationHistory,
      isPendingClarificationAnswer,
    );
    const intent = normalized.intent !== 'UNKNOWN' && normalized.confidence >= 0.6
      ? { ...fallbackIntent, type: normalized.intent }
      : fallbackIntent;

    // 6. Non-search intents
    if (intent.type === 'GREETING' || intent.type === 'THANKS') {
      const hasPositionOrAction = /\b(avant|arrière|arriere|gauche|droite|av|ar|g|d|chouf|choufli|montre|voir|regarde|wri)\b/i.test(processedMessage);
      const hasCarPart = this.synonymsService.isKnownAutomotiveTerm(processedMessage);
      if (!hasPositionOrAction && !hasCarPart) {
        const response = intent.type === 'GREETING'
          ? this.responseService.buildGreetingResponse()
          : this.responseService.buildThanksResponse();
        await this.saveBot(session.id, response, { intent: intent.type });
        return {
          response,
          sessionId:  session.id,
          products:   [],
          confidence: 'HIGH',
          intent:     intent.type,
          metadata:   { productsFound: 0, conversationLength: conversationHistory.length, queryClarity: 0, userMessageId },
        };
      }
    }

    // Diagnostic redirect
    const isDiagnostic = normalized.intent === 'DIAGNOSTIC' || (
      !this.synonymsService.isKnownAutomotiveTerm(processedMessage) &&
      /\b(ne\s+d[eé]marre\s+pas|ne\s+fonctionne\s+pas|bruit|fuite|probleme|problème|panne|defectueux|cass[eé]|voyant|vibration|surchauffe|entretien|maintenance|bizarre|t9allek|ralenti|saccade|perte.*puissance|voiture.*mort|moteur.*fum[eé]e|démarre|démarre pas|démarrer|ne démarre|ne part pas|ne s'allume|caler|cale)\b/i.test(processedMessage)
    );
    if (isDiagnostic) {
      const response = this.responseService.buildDiagnosticRedirectResponse();
      await this.saveBot(session.id, response, { intent: 'DIAGNOSTIC_REDIRECT' });
      return {
        response,
        sessionId:  session.id,
        products:   [],
        confidence: 'HIGH',
        intent:     'DIAGNOSTIC_REDIRECT',
        metadata:   { productsFound: 0, conversationLength: conversationHistory.length, queryClarity: 0, duration: Date.now() - startTime, userMessageId },
      };
    }

    // Stock check with context
    if (intent.type === 'STOCK_CHECK' && lastPartFromContext) {
      const lastPart = lastPartFromContext;
      const availabilityQuery = `${lastPart} ${vehicle?.modele ?? ''}`.trim();
      const stockSearch = await this.searchService.searchWithDiagnostics(availabilityQuery, vehicle);
      const stockProducts = this.restrictToCompatibleCandidates(stockSearch.products, compatibleCandidates);

      if (stockProducts.length > 0) {
        const stockInterpretation: StructuredQueryInterpretation = {
          ...normalized,
          normalized: availabilityQuery,
          catalogPart: lastPart,
          catalogAliases: this.advancedSearch.getSynonymMap()[lastPart] ?? [],
          positions: extractRequestedPositions(availabilityQuery),
          qualifiers: [],
        };
        const checkedStock = await this.answerFromVerifiedProducts({
          message,
          interpretation: stockInterpretation,
          vehicle,
          products: stockProducts,
          scope: stockSearch.scope,
          constraint: stockSearch.constraint,
          identityMode: stockSearch.constraint?.identityMode,
          requireVehicleScope: true,
          requireUnderstanding: false,
          build: (shown) => this.responseService.buildStockCheckResponse(lastPart, shown[0], vehicle),
        });
        const response = checkedStock.response;
        const stockProductsToReturn = checkedStock.accepted
          ? checkedStock.products.map((product) => this.mapProductForResponse(product))
          : [];
        const stockIntent = checkedStock.accepted ? 'STOCK_CHECK' : 'SECURISATION';
        await this.saveBot(session.id, response, { intent: stockIntent });
        return {
          response,
          sessionId:  session.id,
          products:   stockProductsToReturn,
          confidence: stockIntent === 'STOCK_CHECK' ? 'HIGH' : 'LOW',
          intent:     stockIntent,
          metadata:   { productsFound: stockProductsToReturn.length, conversationLength: conversationHistory.length, queryClarity: 0, verification: checkedStock.verification, trace: checkedStock.trace, redirectedToCounter: stockIntent === 'SECURISATION' },
        };
      }
    }

    if (intent.type === 'COMPLAINT') {
      const response = this.responseService.buildComplaintResponse();
      await this.saveBot(session.id, response, { intent: 'COMPLAINT' });
      return { response, sessionId: session.id, products: [], confidence: 'HIGH', intent: 'COMPLAINT', metadata: { productsFound: 0, conversationLength: conversationHistory.length, queryClarity: 0 } };
    }
    if (intent.type === 'SERVICE_QUESTION') {
      const response = this.responseService.buildServiceQuestionResponse();
      await this.saveBot(session.id, response, { intent: 'SERVICE_QUESTION' });
      return { response, sessionId: session.id, products: [], confidence: 'HIGH', intent: 'SERVICE_QUESTION', metadata: { productsFound: 0, conversationLength: conversationHistory.length, queryClarity: 0 } };
    }

    // 8. Main search
    // Decide "is this a follow-up?" on the customer's own words first: a lossy rewrite
    // must never turn "combien" into a new part name.
    const rawFollowUp = this.contextService.buildSearchQuery(message, context, this.hasExplicitPartConcept(message));
    const searchQuery = rawFollowUp !== message
      ? rawFollowUp
      : this.contextService.buildSearchQuery(
          processedMessage,
          context,
          this.hasExplicitPartConcept(processedMessage),
        );
    const mainSearch = preflightSearch.products.length > 0
      ? preflightSearch
      : await this.searchService.searchWithDiagnostics(searchQuery, vehicle);
    const mainConstraint: ConstraintOutcome | null = mainSearch.constraint;
    let products = this.restrictToCompatibleCandidates(mainSearch.products, compatibleCandidates);

    this.contextService.clearFilters(session.id);
    this.contextService.setLastQuery(session.id, searchQuery);

    // CarPro rule (email 2026-09-18): the vehicle comes FIRST. If a vehicle was
    // supplied but its model code is missing, or only inferred from the model
    // name for a VIN, redirect now: no clarification question, no candidate.
    const { scoped: gateScoped, vinScoped: gateVinScoped } = this.vehicleIdentity(vehicle);
    const gateScope = mainSearch.scope;
    const gateReasons: string[] = [];
    if (gateScoped && !gateScope?.active) {
      gateReasons.push(gateVinScoped ? 'model code missing for VIN-scoped request' : 'vehicle compatibility not verified');
    } else if (gateVinScoped && gateScope?.typeCodeSource === 'model-map') {
      gateReasons.push('model code inferred from the model name only, not from the VIN');
    }
    if (gateReasons.length > 0) {
      this.logger.warn(`[VEHICLE-GATE] ${gateReasons.join(' | ')}`);
      const response = this.responseService.buildSecurisationResponse(vehicle);
      await this.saveBot(session.id, response, { intent: 'SECURISATION' });
      return {
        response,
        sessionId: session.id,
        products: [],
        confidence: 'LOW',
        intent: 'SECURISATION',
        metadata: {
          productsFound: products.length,
          conversationLength: conversationHistory.length,
          queryClarity: 0,
          duration: Date.now() - startTime,
          userMessageId,
          redirectedToCounter: true,
          verification: {
            compatibility: 'NON_VERIFIEE',
            checks: {
              identity: 'not-applicable',
              position: 'not-applicable',
              qualifiers: 'not-applicable',
              vehicle: 'unverifiable',
              stockPrice: 'not-applicable',
            },
            reasons: gateReasons,
            aiAudit: 'skipped',
            aiFlags: { effective: [], ignored: [] },
          },
        },
      };
    }

    // Keep search results as candidates; catalog verification and the judge own acceptance.
    const preFilteredProducts = products;

    if (mainSearch.truncated) {
      const response = this.responseService.buildTooBroadResponse();
      await this.saveBot(session.id, response, { intent: 'CLARIFICATION_NEEDED' });
      return {
        response,
        sessionId: session.id,
        products: [],
        confidence: 'MEDIUM',
        intent: 'CLARIFICATION_NEEDED',
        metadata: {
          productsFound: preFilteredProducts.length,
          conversationLength: conversationHistory.length,
          queryClarity: 0,
          duration: Date.now() - startTime,
          userMessageId,
          trace: {
            identifiedPart: this.extractPartName(searchQuery) || searchQuery,
            modelCode: null,
            proposedReferences: [],
          },
        },
      };
    }

    if ((process.env.UNKNOWN_WORD_RESOLVER_MODE ?? 'off').toLowerCase() === 'suggest') {
      const proposal = mainSearch.unknownWordProposals?.find(
        (item) => item.confidence === 'high',
      );
      if (proposal) {
        const response =
          `Vouliez-vous dire « ${proposal.canonical} » ` +
          `pour « ${proposal.word} » ?`;
        this.clarificationService.setPending(
          session.id,
          searchQuery,
          'type',
          preFilteredProducts,
          { word: proposal.word, canonical: proposal.canonical },
        );
        await this.saveBot(session.id, response, { intent: 'UNKNOWN_WORD_CONFIRMATION' });
        return {
          response,
          sessionId: session.id,
          products: [],
          confidence: 'MEDIUM',
          intent: 'UNKNOWN_WORD_CONFIRMATION',
          metadata: {
            productsFound: preFilteredProducts.length,
            conversationLength: conversationHistory.length,
            queryClarity: 0,
            duration: Date.now() - startTime,
            userMessageId,
            trace: {
              identifiedPart: proposal.canonical,
              modelCode: null,
              proposedReferences: [],
            },
          },
        };
      }
    }

    if (preFilteredProducts.length === 0 && mainConstraint?.noExactMatch) {
      const response = this.responseService.buildNoExactMatchResponse(mainConstraint, vehicle);
      await this.saveBot(session.id, response, { intent: 'NO_RESULTS' });
      return {
        response,
        sessionId: session.id,
        products: [],
        confidence: 'LOW',
        intent: 'NO_RESULTS',
        metadata: {
          productsFound: 0,
          conversationLength: conversationHistory.length,
          queryClarity: 0,
          duration: Date.now() - startTime,
          userMessageId,
        },
      };
    }

    const hasVehicleContext = !!(
      vehicle?.vin || vehicle?.VIN || vehicle?.numeroChassis || vehicle?.numChassis || vehicle?.chassis ||
      vehicle?.vehicleNo || vehicle?.vehicle_no || vehicle?.numeroVehicule || vehicle?.modele ||
      vehicle?.model || vehicle?.typeCode || vehicle?.type_code || vehicle?.type
    );
    if (preFilteredProducts.length === 0 && (mainSearch.scope?.active || hasVehicleContext)) {
      const response = this.responseService.buildSecurisationResponse(vehicle);
      await this.saveBot(session.id, response, { intent: 'SECURISATION' });
      return {
        response,
        sessionId: session.id,
        products: [],
        confidence: 'LOW',
        intent: 'SECURISATION',
        metadata: {
          productsFound: 0,
          conversationLength: conversationHistory.length,
          queryClarity: 0,
          duration: Date.now() - startTime,
          userMessageId,
          verification: {
            compatibility: 'NON_VERIFIEE',
            checks: {
              identity: 'not-applicable',
              position: 'not-applicable',
              qualifiers: 'not-applicable',
              vehicle: 'unverifiable',
              stockPrice: 'not-applicable',
            },
            reasons: ['no vehicle-compatible catalog candidates returned by search'],
            aiAudit: 'skipped',
            aiFlags: { effective: [], ignored: [] },
          },
          trace: {
            identifiedPart: this.extractPartName(searchQuery) || searchQuery,
            modelCode: mainSearch.scope?.primaryTypeCodes[0] ?? null,
            proposedReferences: [],
          },
        },
      };
    }

    // 10. Clarification check
    const clarificationCheck = this.clarificationService.checkNeeded(preFilteredProducts, searchQuery);
    const hasExplicitFilterType = /\b(filtre|filter)\s+(?:de\s+)?(?:habitacle|climatiseur|air|huile|carburant|gazoile|essence)\b/i.test(processedMessage);
    if (clarificationCheck.needed && !hasExplicitFilterType) {
      const clPartName = this.extractPartName(processedMessage);
      const response   = this.clarificationService.buildQuestion(clPartName, clarificationCheck.variants, clarificationCheck.dimension);
      this.clarificationService.setPending(
        session.id,
        searchQuery,
        clarificationCheck.dimension,
        preFilteredProducts,
        undefined,
        clarificationCheck.variants,
      );
      await this.saveBot(session.id, response, { intent: 'CLARIFICATION_NEEDED' });
      return {
        response,
        sessionId:  session.id,
        products:   [],
        confidence: 'MEDIUM',
        intent:     'CLARIFICATION_NEEDED',
        metadata:   {
          productsFound: preFilteredProducts.length,
          conversationLength: conversationHistory.length,
          queryClarity: 0,
          trace: {
            identifiedPart: searchQuery,
            modelCode: null,
            proposedReferences: [],
          },
        },
      };
    }

    // 11. Build final response
    this.logger.log(`[RESPONSE-BUILD] ${preFilteredProducts.length} products, intent: ${intent.type}`);

    let response: string;
    let resolvedIntent = preFilteredProducts.length > 0 ? 'PARTS_SEARCH' : intent.type;
    const primaryProduct = this.responseService.selectPrimaryProduct(preFilteredProducts);

    if (intent.type === 'PRICE_INQUIRY') {
      response = this.responseService.buildPriceResponse(preFilteredProducts, vehicle);
    } else if (preFilteredProducts.length > 0) {
      response = this.responseService.buildProductResponse(preFilteredProducts, vehicle);
    } else if (mainConstraint?.noExactMatch && products.length === 0) {
      response = this.responseService.buildNoExactMatchResponse(mainConstraint, vehicle);
    } else {
      response = this.responseService.buildNoResultsResponse(vehicle);
    }

    let securedProducts: any[] = [];
    let mainVerification: AnswerVerification | undefined;
    let mainTrace: AnswerTrace | undefined;
    if (preFilteredProducts.length > 0) {
      const exactOemCandidate = exactCatalogPart
        ? preFilteredProducts.find((product) =>
            normalizeForMatch(product.designation ?? '') === normalizeForMatch(exactCatalogPart),
          )
        : undefined;
      const verifiedInterpretation: StructuredQueryInterpretation = exactOemCandidate?.designation2
        ? {
            ...normalized,
            normalized: exactOemCandidate.designation2,
            catalogPart: exactOemCandidate.designation2,
            catalogAliases: [exactOemCandidate.designation2],
          }
        : normalized;
      const checked = await this.answerFromVerifiedProducts({
        message,
        interpretation: verifiedInterpretation,
        vehicle,
        products: preFilteredProducts,
        scope: mainSearch.scope,
        constraint: mainConstraint,
        identityMode: mainConstraint?.identityMode,
        requireVehicleScope: true,
        build: (shown) => intent.type === 'PRICE_INQUIRY'
          ? this.responseService.buildPriceResponse(shown, vehicle)
          : this.responseService.buildProductResponse(shown, vehicle, shown.length > 1),
      });
      response = checked.response;
      mainVerification = checked.verification;
      mainTrace = checked.trace;
      if (checked.accepted) {
        securedProducts = checked.products;
        const verifiedPart = checked.products[0];
        if (verifiedPart) {
          this.contextService.setLastPart(
            session.id,
            String(verifiedPart.designation2 || verifiedPart.designation || verifiedPart.reference),
          );
        }
      } else {
        resolvedIntent = 'SECURISATION';
      }
    }

    await this.saveBot(session.id, response, {
      intent: resolvedIntent,
      productsFound: securedProducts.length,
    });

    // 12. Confidence + suggestions
    const queryClarity = this.intelligenceService.analyzeQueryClarity(processedMessage);
    const confidence   = this.intelligenceService.calculateConfidence({
      productsFound:          preFilteredProducts.length,
      exactMatch:             mainVerification?.checks.identity === 'confirmed' && mainVerification.checks.vehicle === 'confirmed',
      conversationContext:    conversationHistory.length,
      userFeedbackHistory:    0,
      queryClarity,
    });
    return {
      response,
      sessionId:      session.id,
      products:       securedProducts.map((product) => this.mapProductForResponse(product)),
      confidence:     securedProducts.length > 0 ? confidence.level : 'LOW',
      confidenceScore: securedProducts.length > 0 ? confidence.score : 0,
      suggestions:    [],
      intent:         resolvedIntent,
      metadata: {
        productsFound:       preFilteredProducts.length,
        conversationLength:  conversationHistory.length,
        queryClarity,
        duration:            Date.now() - startTime,
        userMessageId,
        verification:        mainVerification,
        trace:               mainTrace,
        redirectedToCounter: ['SECURISATION', 'NO_RESULTS'].includes(resolvedIntent),
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // FIX-5: extractPartName — checks both text fields for part names
  // ─────────────────────────────────────────────────────────────────
  private extractPartName(message: string): string {
    const normalizedMessage = normalizeForMatch(message);
    try {
      const synonymMap = this.advancedSearch.getSynonymMap();
      let bestMatch: string | undefined;
      let bestLength  = 0;

      for (const [category, synonyms] of Object.entries(synonymMap)) {
        for (const syn of [category, ...(synonyms as string[])]) {
          const normalizedSynonym = normalizeForMatch(syn);
          if (` ${normalizedMessage} `.includes(` ${normalizedSynonym} `) && normalizedSynonym.length > bestLength) {
            bestLength = normalizedSynonym.length;
            bestMatch  = category;
          }
        }
      }
      return bestMatch || '';
    } catch {
      return '';
    }
  }
}
