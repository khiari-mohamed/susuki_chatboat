import {
  Body, Controller, Get, HttpException, HttpStatus, Logger,
  BadRequestException, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { EnhancedChatService } from './enhanced-chat.service';
import type { AnalyticsResponse, ProcessMessageResponse } from './enhanced-chat.service';
import { SearchValidatorService } from '../services/search-validator.service';
import { SynonymsService } from '../synonyms/synonyms.service';
import { VehicleModelsService } from '../constants/vehicle-models.service';
import { AdvancedSearchService } from './advanced-search.service';
import type { SearchDebugInfo } from './advanced-search.service';
import { debugAllowed } from '../debug/debug-access';
import { MIN_AVAILABLE_STOCK, PUBLIC_PRICE_SOURCE, isQuantityAvailable } from '../constants/business-rules.constants';
import { JwtAuthGuard } from '../admin/auth/jwt-auth.guard';
import { RolesGuard } from '../admin/auth/roles.guard';
import { Roles } from '../admin/auth/roles.decorator';

export interface EnrichedProductField {
  id?: number | null;
  /** Primary display name: French when available. */
  displayName: string;
  /** English OEM name. */
  designation: string;
  /** French name (designation_2). */
  designation2: string | null;
  searchDescription?: string | null;

  reference: string;
  prixHt: string | null;
  /** Public price (01_PROD) only. */
  prixTtc: string | null;
  /** ERP public price before VAT (HT). It is not the customer TTC price. */
  prixPublic: string | null;
  unite: string | null;
  categorie: string | null;
  fabricant?: string | null;
  fournisseurCode?: string | null;
  source: string;
  /** "Suzuki OEM" | "CarPro Parts" */
  sourceLabel: string;

  /** Never null: parts without a stock row are "Indisponible". */
  stock: {
    statut: string;
    totalQuantity: number;
    stockDisponible: number;
    stockConsolide: number;
  };

  fitments: { modelName: string; typeCode: string }[];
  itemReferences?: { referenceNo: string; referenceType: string | null }[];

  identificationSource?: {
    vin: string | null;
    vehicleNo: string | null;
    model: string | null;
    modelDescription: string | null;
    typeCodes: string[];
    articleNumber: string;
  } | null;

  score?: number;
}

/** All that a browser receives about a part. No quantity, no price before VAT, no VIN, no type code. */
export interface PublicProduct {
  displayName: string;
  designation: string;
  /** Null when several articles share the card. */
  reference: string | null;
  /** Public TTC price or range, never for an unavailable part. */
  prix: string | null;
  stock: { statut: string };
}

export interface PublicChatResponse {
  response: string;
  sessionId: string;
  intent: string;
  confidence: string;
  suggestions?: string[];
  products: PublicProduct[];
  metadata: { productsFound: number; userMessageId?: string };
  /** Developer's machine only, see debugAllowed(). */
  debug?: ProcessMessageResponse & { productsDetail: EnrichedProductField[]; searchDebug: SearchDebugInfo | null };
}

@Controller('chat')
export class ChatController {
  private readonly logger = new Logger(ChatController.name);
  private readonly exposeDebug: boolean;

  constructor(
    private readonly chatService: EnhancedChatService,
    private readonly validator: SearchValidatorService,
    private readonly synonyms: SynonymsService,
    private readonly vehicleModels: VehicleModelsService,
    private readonly advancedSearch: AdvancedSearchService,
    config: ConfigService,
  ) {
    // getLastSearchDebug() is shared state (last search of ANY customer) and
    // exposes internals: off everywhere unless asked for.
    this.exposeDebug = debugAllowed(config);
  }

  // ─────────────────────────────────────────────────────────────────
  // Public: customer chat
  // ─────────────────────────────────────────────────────────────────
  @Post('message')
  async chat(
    @Body() body: { message: string; vehicle?: any; sessionId?: string },
    @Req() req: Request,
  ): Promise<PublicChatResponse> {
    if (!body || typeof body.message !== 'string' || body.message.trim().length === 0) {
      throw new HttpException(
        { message: 'Body must include a non-empty `message` string', error: 'Bad Request', statusCode: 400 },
        HttpStatus.BAD_REQUEST,
      );
    }

    try {
      const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
      const result = await this.chatService.processMessage(body.message, body.vehicle, body.sessionId, clientIp);
      return {
        response: result.response,
        sessionId: result.sessionId,
        intent: result.intent,
        confidence: result.confidence,
        ...(result.suggestions ? { suggestions: result.suggestions } : {}),
        products: (result.products || []).map((product: any) => this.publicProduct(product)),
        metadata: { productsFound: result.metadata?.productsFound ?? 0, userMessageId: result.metadata?.userMessageId },
        ...(this.exposeDebug ? {
          debug: {
            ...result,
            productsDetail: (result.products || []).map((product: any) => this.enrichProduct(product)),
            searchDebug: this.advancedSearch.getLastSearchDebug(),
          },
        } : {}),
      };
    } catch (err: any) {
      if (err instanceof HttpException) throw err; // 400s from the service keep their status
      const message = err?.message || 'Internal server error while processing message';
      this.logger.error(`[CHAT] Error processing message: ${message}`, err?.stack);
      throw new HttpException(
        { error: message, details: err?.cause?.message },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Post('feedback')
  async feedback(
    @Body() body: { messageId: string; rating: number; comment?: string },
  ): Promise<any> {
    if (!body || typeof body.messageId !== 'string' || !body.messageId.trim()) {
      throw new BadRequestException('Body must include a non-empty `messageId` string');
    }
    if (!Number.isInteger(body.rating) || body.rating < 0 || body.rating > 5) {
      throw new BadRequestException('Body must include `rating` as an integer between 0 and 5');
    }

    try {
      return await this.chatService.saveFeedback(body.messageId, body.rating, body.comment);
    } catch (err: any) {
      throw new HttpException(
        { error: err?.message || 'Failed to save feedback' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get('analytics')
  async getAnalytics(
    @Query('cached') cached?: string,
    @Query('timeRange') timeRange?: string,
  ): Promise<AnalyticsResponse> {
    const options: { cached?: boolean; timeRange?: string } = {};
    if (cached !== undefined) options.cached = String(cached).toLowerCase() === 'true';
    if (timeRange) options.timeRange = timeRange;

    try {
      return await this.chatService.getAnalytics(options);
    } catch (err: any) {
      throw new HttpException(
        { error: err?.message || 'Failed to fetch analytics' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get('health')
  async health(): Promise<{
    status: string;
    synonyms: { normalizedLookupSize: number; categoryCount: number; tunisianMapSize: number; stopWordCount: number };
    vehicleModels: { count: number; models: string[] };
    timestamp: string;
  }> {
    const models = this.vehicleModels.getAll();
    return {
      status: 'ok',
      synonyms: this.synonymStats(),
      vehicleModels: { count: models.length, models },
      timestamp: new Date().toISOString(),
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Internal endpoints: JWT + role required. These mutate data, trigger
  // OpenAI-backed jobs or expose internals; none of them is for customers.
  // ─────────────────────────────────────────────────────────────────
  @Post('trigger-learning')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async triggerLearning(
    @Body() body: { sessionId?: string },
  ): Promise<{ success: boolean; message: string }> {
    try {
      if (body?.sessionId) {
        await this.chatService.triggerLearningFromSession(body.sessionId);
        return { success: true, message: `Learning triggered for session ${body.sessionId}` };
      }
      await this.chatService.analyzeAndLearnFromConversations();
      return { success: true, message: 'Full learning cycle triggered' };
    } catch (error: any) {
      this.logger.error('Learning trigger failed:', error);
      return { success: false, message: 'Learning failed: ' + error.message };
    }
  }

  @Get('search-validation')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EDITOR')
  async getSearchValidation(): Promise<any> {
    return this.validator.getValidationReport();
  }

  @Post('search-validation/clear')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async clearValidationLog(): Promise<{ success: boolean; message: string }> {
    this.validator.clearLog();
    return { success: true, message: 'Validation log cleared' };
  }

  /** Runs a real chat turn (creates a session and a search-log row): admin diagnostics only. */
  @Get('products/sample')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN', 'EDITOR')
  async sampleProduct(
    @Query('reference') reference?: string,
  ): Promise<{ note: string; fields: string[]; sample: EnrichedProductField | null }> {
    const ref = reference || '00533069';
    const result = await this.chatService.processMessage(ref, undefined, undefined, '127.0.0.1');
    const first = result.products?.[0] ? this.enrichProduct(result.products[0]) : null;

    return {
      note: `Sample product for reference "${ref}". A customer only receives displayName, designation, reference, prix and stock.statut.`,
      fields: [
        'displayName      — French name (designation_2) or English fallback',
        'designation      — Raw English OEM name',
        'designation2     — Raw French name (designation_2)',
        'reference        — Part reference number',
        'prixHt           — Price excl. tax (TND string)',
        `prixTtc          — Public TTC price quoted to customers for ${PUBLIC_PRICE_SOURCE} rows (TND string)`,
        'prixPublic       — ERP public price before VAT (HT), not displayed as customer TTC (TND string)',
        'unite            — Unit (UNITE / PCS)',
        'categorie        — Part category',
        'fabricant        — Manufacturer',
        'fournisseurCode  — Supplier code',
        'source           — Data source code (01_PROD / 02_CARPRO)',
        'sourceLabel      — Human-readable source (Suzuki OEM / CarPro Parts)',
        'stock.statut     — Disponible | Indisponible | Disponibilité à confirmer avec le Comptoir',
        'stock.totalQuantity — Total quantity',
        'stock.stockDisponible — Source stock disponible',
        `stock.stockConsolide  — Consolidated stock; available only when >= ${MIN_AVAILABLE_STOCK}`,
        'fitments[]       — Compatible vehicle types [{modelName, typeCode}]',
        'itemReferences[] — Alternate references / barcodes',
        'identificationSource — VIN/typeCode/model/article evidence used for filtering',
        'score            — Internal relevance score (debug)',
      ],
      sample: first,
    };
  }

  @Post('synonyms/seed')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async seedSynonyms(): Promise<{ success: boolean; inserted: number; skipped: number; message: string }> {
    try {
      this.logger.log('[ADMIN] Seeding French synonyms from designation_2...');
      const result = await this.synonyms.seedFrenchDesignation2Synonyms();
      return {
        success: true,
        inserted: result.inserted,
        skipped: result.skipped,
        message: `Inserted ${result.inserted} new synonyms, skipped ${result.skipped} duplicates. Synonym index reloaded.`,
      };
    } catch (error: any) {
      this.logger.error('[ADMIN] Synonym seeding failed:', error);
      throw new HttpException(
        { error: error.message || 'Synonym seeding failed' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Post('synonyms/reload')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async reloadSynonyms(): Promise<{ success: boolean; message: string; stats: any }> {
    try {
      await this.synonyms.reload();
      // AdvancedSearchService keeps its own snapshot: refresh it too.
      this.advancedSearch.refreshSynonymIndex();
      return {
        success: true,
        message: 'Synonym index reloaded from database',
        stats: this.synonymStats(),
      };
    } catch (error: any) {
      throw new HttpException(
        { error: error.message || 'Synonym reload failed' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Post('vehicle-models/reload')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async reloadVehicleModels(): Promise<{ success: boolean; count: number; models: string[] }> {
    try {
      await this.vehicleModels.reload();
      const models = this.vehicleModels.getAll();
      return { success: true, count: models.length, models };
    } catch (error: any) {
      throw new HttpException(
        { error: error.message || 'Vehicle model reload failed' },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────
  private synonymStats() {
    return {
      normalizedLookupSize: this.synonyms.getNormalizedLookupSize(),
      categoryCount: this.synonyms.getCategoryCount(),
      tunisianMapSize: this.synonyms.getTunisianMapSize(),
      stopWordCount: this.synonyms.getStopWordCount(),
    };
  }

  private formatStock(stock: any): EnrichedProductField['stock'] {
    const stockConsolide = Number(stock?.stockConsolide ?? stock?.stock_consolide ?? 0);
    return {
      statut: isQuantityAvailable(stockConsolide) ? 'Disponible' : 'Indisponible',
      totalQuantity: Number(stock?.totalQuantity ?? stock?.total_quantity ?? 0),
      stockDisponible: Number(stock?.stockDisponible ?? stock?.stock_disponible ?? 0),
      stockConsolide,
    };
  }

  private publicProduct(p: any): PublicProduct {
    const statut = p.availability ?? this.formatStock(p.stock).statut;
    return {
      displayName: p.displayName?.trim() || (p.designation ?? '').trim(),
      designation: (p.designation ?? '').trim(),
      reference: p.reference || null,
      prix: statut === 'Indisponible' ? null : p.price ?? null,
      stock: { statut },
    };
  }

  private enrichProduct(p: any): EnrichedProductField {
    const displayName =
      p.displayName?.trim() ||
      (p.designation2 ?? p.designation_2 ?? '').trim() ||
      (p.designation ?? '').trim();

    // mapProductForResponse() puts the OEM name in designationOem; raw rows in designation.
    const designation = (p.designationOem ?? p.designation ?? '').trim();

    return {
      id: p.id ?? null,
      displayName,
      designation,
      designation2: p.designation2 ?? p.designation_2 ?? null,
      searchDescription: p.searchDescription ?? p.search_description ?? null,
      reference: p.reference ?? '',
      prixHt: p.prixHt != null ? String(p.prixHt) : null,
      prixTtc: p.prixTtc != null ? String(p.prixTtc) : null,
      prixPublic: p.prixPublic != null ? String(p.prixPublic) : null,
      unite: p.unite ?? null,
      categorie: p.categorie ?? null,
      fabricant: p.fabricant ?? null,
      fournisseurCode: p.fournisseurCode ?? null,
      source: p.source ?? '',
      sourceLabel: p.sourceLabel ?? (p.source === '02_CARPRO' ? 'CarPro Parts' : p.source === '01_PROD' ? 'Suzuki OEM' : p.source ? 'ERP' : ''),
      stock: this.formatStock(p.stock),
      fitments: (p.fitments ?? []).map((f: any) => ({
        modelName: f.modelName ?? '',
        typeCode: f.typeCode ?? '',
      })),
      itemReferences: (p.itemReferences ?? []).map((r: any) => ({
        referenceNo: r.referenceNo ?? '',
        referenceType: r.referenceType ?? null,
      })),
      identificationSource: p.identificationSource ?? null,
      score: p.score ?? undefined,
    };
  }
}