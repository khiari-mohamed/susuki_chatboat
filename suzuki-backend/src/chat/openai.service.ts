import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { createHash } from 'crypto';
import { COMPTOIR_REDIRECT_MESSAGE } from '../constants/business-rules.constants';
import { GEMINI_CHAT_PROMPT, GEMINI_OCR_PROMPT } from './prompt-templates';

/**
 * Model names as they may appear on a registration card (spaces, dots and
 * hyphens stripped). Matching tries the LONGEST key first, so "GRANDVITARA"
 * is never swallowed by "VITARA". The catalog-side model resolution lives in
 * VehicleModelsService; this map only cleans OCR output.
 */
const SUZUKI_MODELS_CANONICAL: Readonly<Record<string, string>> = {
  CELERIO: 'CELERIO', NEWCELERIO: 'CELERIO',
  SWIFT: 'SWIFT', NEWSWIFT: 'SWIFT', SWIFTIV: 'SWIFT', SWIFT4: 'SWIFT',
  SPRESSO: 'S-PRESSO', SPRES: 'S-PRESSO',
  VITARA: 'VITARA',
  JIMNY: 'JIMNY', JIMNY5D: 'JIMNY',
  BALENO: 'BALENO', NEWBALENO: 'BALENO',
  IGNIS: 'IGNIS',
  ALTO: 'ALTO',
  ERTIGA: 'ERTIGA',
  DZIRE: 'DZIRE', NEWDZIRE: 'DZIRE',
  CIAZ: 'CIAZ', NEWCIAZ: 'CIAZ',
  SCROSS: 'S-CROSS',
  WAGON: 'WAGON R', WAGONR: 'WAGON R',
  FRONX: 'FRONX', NEWFRONX: 'FRONX',
  GRAND: 'GRAND VITARA', GRANDVITARA: 'GRAND VITARA',
};
const MODEL_KEYS_BY_SPECIFICITY = Object.entries(SUZUKI_MODELS_CANONICAL).sort(
  ([a], [b]) => b.length - a.length,
);

const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const MAX_CACHE_ENTRIES = 500;
const DEFAULT_MODEL = 'gpt-6-luna';
/** Measured with the default model only: another OPENAI_MODEL keeps its own setting. */
const DEFAULT_MODEL_REASONING_EFFORT = 'none';

/** Asked only when the main model leaves a doubt about the part. */
const DEFAULT_DOUBT_MODEL = 'gpt-6.1-terra';
const DEFAULT_DOUBT_REASONING_EFFORT = 'none';

/** Rate limits (429): wait as long as OpenAI asks, within what a customer can bear. */
const RATE_LIMIT_MAX_RETRIES = 4;
const RATE_LIMIT_WAIT_BUDGET_MS = 20_000;
/** Reasoning models spend part of the completion budget before writing the answer. */
const REASONING_TOKEN_ALLOWANCE = 2_000;

/** A model, its setting, and the parameters it refuses, learnt from the first HTTP 400. */
interface ModelProfile {
  model: string;
  /** Optional, for the models that reason: "none" keeps them fast enough for a chat. */
  reasoningEffort: string;
  unsupported: Set<string>;
}

interface CompletionRequest {
  profile?: ModelProfile;
  messages: unknown[];
  maxTokens: number;
  temperature: number;
  extra?: Record<string, unknown>;
}

export interface ExtractedVehicleInfo {
  immatriculation: string | null;
  marque: 'SUZUKI';
  modele: string;
  typeMoteur: string | null;
  annee: string | number | null;
  /** 17-character VIN when readable and valid, otherwise null. */
  vin: string | null;
}

@Injectable()
export class OpenAIService {
  private readonly logger = new Logger(OpenAIService.name);
  private readonly apiKey: string;
  private readonly apiUrl = 'https://api.openai.com/v1/chat/completions';
  private readonly main: ModelProfile;
  /** Null when the second opinion is switched off. */
  private readonly doubt: ModelProfile | null;
  private readonly CACHE_TTL = 5 * 60 * 1000;
  private readonly responseCache = new Map<string, { response: string; timestamp: number }>();

  private metrics = {
    totalCalls: 0,
    successfulCalls: 0,
    failedCalls: 0,
    averageResponseTime: 0,
    cacheHits: 0,
    rateLimited: 0,
  };

  constructor(private config: ConfigService) {
    this.apiKey = this.config.get<string>('OPENAI_API_KEY') || '';
    if (!this.apiKey) {
      this.logger.error('❌ OPENAI_API_KEY not configured');
      throw new Error('OPENAI_API_KEY not configured');
    }
    const setting = (key: string) => this.config.get<string>(key)?.trim() ?? '';
    const profile = (model: string, reasoningEffort: string): ModelProfile => ({ model, reasoningEffort, unsupported: new Set() });
    const model = setting('OPENAI_MODEL') || DEFAULT_MODEL;
    this.main = profile(model, setting('OPENAI_REASONING_EFFORT') || (model === DEFAULT_MODEL ? DEFAULT_MODEL_REASONING_EFFORT : ''));
    const doubtModel = setting('OPENAI_MODEL_DOUTE') || DEFAULT_DOUBT_MODEL;
    this.doubt = doubtModel.toLowerCase() === 'off' ? null : profile(
      doubtModel,
      setting('OPENAI_REASONING_EFFORT_DOUTE') || (doubtModel === DEFAULT_DOUBT_MODEL ? DEFAULT_DOUBT_REASONING_EFFORT : ''),
    );
    this.logger.log(`✅ OpenAIService initialized with ${model} (second opinion: ${this.doubt?.model ?? 'off'})`);
  }

  // ─────────────────────────────────────────────────────────────────
  // Customer-facing chat
  // ─────────────────────────────────────────────────────────────────
  async chat(
    message: string,
    conversationHistory: Array<{ role: string; content: string; metadata?: any }>,
    context?: string,
    hasPendingClarification?: boolean,
  ): Promise<string> {
    this.metrics.totalCalls++;

    // OpenAI only accepts role + content: strip metadata.
    const cleanHistory = (conversationHistory || []).map((m) => ({ role: m.role, content: m.content }));
    const { message: sanitizedMessage, conversationHistory: sanitizedHistory } =
      this.validateAndSanitizeInput(message, cleanHistory);

    const isSimpleConversation =
      context && (context.includes('greeting') || context.includes('acknowledgment'));

    const frenchFirstInstruction = `
🇫🇷 FRENCH NAME RULE (CRITICAL):
- The parts database has TWO name fields per part:
    • designation_2 / displayName → FRENCH name (e.g. "Rétroviseur extérieur gauche") — USE THIS
    • designation → English OEM code (e.g. "MIRROR ASSY,OUT REAR VIEW,LH") — NEVER show to user
- In humanReadable and frenchResponse: ALWAYS use the French displayName
- NEVER output raw English OEM codes to the user
- If only an English code is available, translate it naturally into French
- Parts can come from two sources — show sourceLabel to the user:
    • "Suzuki OEM" = original manufacturer part
    • "CarPro Parts" = CarPro wholesale stock (equally valid)`;

    let systemPrompt = isSimpleConversation
      ? (context ?? '')
      : `${GEMINI_CHAT_PROMPT}${frenchFirstInstruction}\n\nCONTEXTE: ${context || 'Aucun véhicule détecté'}`;

    if (hasPendingClarification) {
      systemPrompt +=
        `\n\nIMPORTANT: L'utilisateur répond à une question de clarification précédente ` +
        `(position/côté/type). Traitez cette réponse comme une clarification, pas comme une nouvelle requête.`;
    }

    // The last bot intent is part of the cache key to avoid cross-state cache hits.
    const lastBotMeta = (conversationHistory || [])
      .filter((m) => m.role === 'bot' || m.role === 'assistant')
      .slice(-1)[0]?.metadata;
    const cacheKey = this.generateCacheKey(
      sanitizedMessage,
      context,
      sanitizedHistory,
      hasPendingClarification,
      lastBotMeta?.intent ?? '',
    );

    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      this.metrics.cacheHits++;
      this.logger.log('Returning cached OpenAI response');
      return cached;
    }

    const start = Date.now();
    try {
      const response = await this.callWithRetry(systemPrompt, sanitizedMessage, sanitizedHistory);

      if (response && !response.includes("Désolé, je n'ai pas pu générer de réponse.")) {
        this.cacheResponse(cacheKey, response);
      }

      this.metrics.successfulCalls++;
      this.metrics.averageResponseTime =
        (this.metrics.averageResponseTime * (this.metrics.successfulCalls - 1) + (Date.now() - start)) /
        this.metrics.successfulCalls;
      return response;
    } catch (error: any) {
      this.metrics.failedCalls++;
      this.logger.error('OpenAI API error:', error.response?.data || error.message || error);
      return this.getGracefulFallback();
    }
  }

  /**
   * Machine-task JSON completion (query normalization, judge). No customer
   * persona: temperature 0, JSON mode, small budget. Throws when the API keeps
   * failing so callers can fall back deterministically.
   */
  /** A stronger model can be asked when the main one leaves a doubt. */
  hasSecondOpinion(): boolean {
    return this.doubt !== null;
  }

  async completeJson(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 200,
    maxInputChars = 4000,
    options: { timeoutMs?: number; retryOnFailure?: boolean; schema?: Record<string, unknown>; secondOpinion?: boolean } = {},
  ): Promise<string> {
    this.metrics.totalCalls++;
    const profile = (options.secondOpinion && this.doubt) || this.main;
    const boundedUserPrompt = String(userPrompt).slice(0, maxInputChars);
    const cacheKey = `json::${profile.model}::${createHash('sha256').update(systemPrompt).update('\u0000').update(boundedUserPrompt).digest('hex')}`;
    const cached = this.getCachedResponse(cacheKey);
    if (cached) {
      this.metrics.cacheHits++;
      return cached;
    }

    let lastErr: any;
    const attempts = options.retryOnFailure === false ? 1 : 2;
    const startedAt = Date.now();
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const resp = await this.postCompletion(
          {
            profile,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: boundedUserPrompt },
            ],
            temperature: 0,
            maxTokens,
            extra: {
              response_format: options.schema
                ? { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: options.schema } }
                : { type: 'json_object' },
            },
          },
          options.timeoutMs ?? 8000,
        );
        const content: string = resp.data.choices?.[0]?.message?.content ?? '';
        this.metrics.successfulCalls++;
        const { prompt_tokens = 0, completion_tokens = 0, prompt_tokens_details: details } = resp.data.usage ?? {};
        this.logger.log(
          `[OPENAI] model=${profile.model} in=${prompt_tokens} cached=${details?.cached_tokens ?? 0} ` +
            `written=${details?.cache_write_tokens ?? 0} out=${completion_tokens} ms=${Date.now() - startedAt}`,
        );
        if (content) this.cacheResponse(cacheKey, content);
        return content;
      } catch (err: any) {
        lastErr = err;
        if (attempt < attempts - 1 && this.isRetryable(err)) await this.delay(400);
        else break;
      }
    }
    this.metrics.failedCalls++;
    throw lastErr || new Error('completeJson failed');
  }

  private async callWithRetry(
    systemPrompt: string,
    message: string,
    conversationHistory: Array<{ role: string; content: string }>,
    maxRetries = 2,
  ): Promise<string> {
    let lastErr: any;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        return await this.callOpenAIAPI(systemPrompt, message, conversationHistory);
      } catch (err: any) {
        lastErr = err;
        this.logger.warn(`OpenAI API attempt ${attempt + 1} failed: ${err.message || err}`);
        if (!this.isRetryable(err)) break;
        if (attempt < maxRetries - 1) await this.delay(500 * (attempt + 1));
      }
    }
    throw lastErr || new Error('All retry attempts failed');
  }

  private async callOpenAIAPI(
    systemPrompt: string,
    message: string,
    conversationHistory: Array<{ role: string; content: string }>,
  ): Promise<string> {
    const messages = [
      { role: 'system', content: systemPrompt },
      ...conversationHistory.map((msg) => ({
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: msg.content,
      })),
      { role: 'user', content: message },
    ];

    const resp = await this.postCompletion(
      { messages, temperature: 0.3, maxTokens: 1024, extra: { top_p: 0.8 } },
      15000,
    );
    return resp.data.choices?.[0]?.message?.content || "Désolé, je n'ai pas pu générer de réponse.";
  }

  // ─────────────────────────────────────────────────────────────────
  // HTTP helpers
  // ─────────────────────────────────────────────────────────────────
  private headers() {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` };
  }

  /** Single entry point for completions: model, parameters the model accepts, and rate limits. */
  private async postCompletion(request: CompletionRequest, timeoutMs: number): Promise<any> {
    let waitedMs = 0;
    let rateLimitRetries = 0;
    for (;;) {
      const body = this.completionBody(request);
      try {
        return await axios.post(this.apiUrl, body, {
          headers: this.headers(),
          timeout: timeoutMs,
        });
      } catch (err: any) {
        // Compared with what was sent: a simultaneous request may have learnt the same parameter meanwhile.
        if (this.learnUnsupportedParameter(err, request.profile) && JSON.stringify(this.completionBody(request)) !== JSON.stringify(body)) continue;
        if (err?.response?.status !== 429) throw err;

        this.metrics.rateLimited++;
        const delayMs = this.rateLimitDelay(err, rateLimitRetries);
        const quotaExhausted = err.response.data?.error?.code === 'insufficient_quota';
        if (quotaExhausted || rateLimitRetries >= RATE_LIMIT_MAX_RETRIES || waitedMs + delayMs > RATE_LIMIT_WAIT_BUDGET_MS) {
          this.logger.warn(`OpenAI 429 (${quotaExhausted ? 'quota exhausted' : 'rate limit'}): giving up after ${waitedMs} ms`);
          throw err;
        }
        this.logger.warn(`OpenAI 429 (rate limit): retrying in ${delayMs} ms`);
        await this.delay(delayMs);
        waitedMs += delayMs;
        rateLimitRetries++;
      }
    }
  }

  private completionBody({ profile = this.main, messages, maxTokens, temperature, extra }: CompletionRequest): Record<string, unknown> {
    const body: Record<string, unknown> = { model: profile.model, messages, temperature, ...extra };
    if (profile.unsupported.has('max_tokens')) {
      body.max_completion_tokens = maxTokens + REASONING_TOKEN_ALLOWANCE;
    } else {
      body.max_tokens = maxTokens;
    }
    if (profile.reasoningEffort && !profile.unsupported.has('reasoning_effort')) body.reasoning_effort = profile.reasoningEffort;
    if (profile.unsupported.has('temperature')) delete body.temperature;
    if (profile.unsupported.has('top_p')) delete body.top_p;
    if (profile.unsupported.has('response_format')) body.response_format = { type: 'json_object' };
    return body;
  }

  /** True when the 400 names a parameter this model refuses. */
  private learnUnsupportedParameter(err: any, profile = this.main): boolean {
    if (err?.response?.status !== 400) return false;
    // "response_format.json_schema"... names the same parameter.
    const parameter = String(err.response.data?.error?.param ?? '').split('.')[0];
    if (!['temperature', 'top_p', 'max_tokens', 'response_format', 'reasoning_effort'].includes(parameter)) return false;
    if (profile.unsupported.has(parameter)) return true;
    profile.unsupported.add(parameter);
    this.logger.log(`${profile.model} does not accept this "${parameter}": calling it without`);
    return true;
  }

  /** "retry-after" header, else the delay written in the message ("try again in 1.2s"), else exponential. */
  private rateLimitDelay(err: any, retries: number): number {
    const header = Number(err?.response?.headers?.['retry-after']);
    if (Number.isFinite(header) && header > 0) return header * 1000;
    const written = /try again in ([\d.]+)(ms|s)\b/i.exec(String(err?.response?.data?.error?.message ?? ''));
    if (written) return Math.ceil(Number(written[1]) * (written[2].toLowerCase() === 's' ? 1000 : 1)) + 100;
    return 1000 * 2 ** retries;
  }

  /** Network and server errors are worth a retry; 4xx are not (429 is already handled by postCompletion). */
  private isRetryable(err: any): boolean {
    const status = err?.response?.status;
    return status === undefined || status >= 500;
  }

  // ─────────────────────────────────────────────────────────────────
  // Cache helpers
  // ─────────────────────────────────────────────────────────────────
  private generateCacheKey(
    message: string,
    context?: string,
    history?: Array<{ role: string; content: string }>,
    hasPendingClarification?: boolean,
    intentHint?: string,
  ): string {
    const hist = (history || []).slice(-3).map((h) => `${h.role}:${h.content}`).join('|');
    return [message, context || '', hist, hasPendingClarification ? 'pending' : 'no-pending', intentHint || ''].join('::');
  }

  private getCachedResponse(key: string): string | null {
    const entry = this.responseCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > this.CACHE_TTL) {
      this.responseCache.delete(key);
      return null;
    }
    return entry.response;
  }

  private cacheResponse(key: string, response: string): void {
    // Bounded: evict the oldest entry (Map preserves insertion order).
    while (this.responseCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.responseCache.keys().next().value;
      if (oldest === undefined) break;
      this.responseCache.delete(oldest);
    }
    this.responseCache.set(key, { response, timestamp: Date.now() });
  }

  private validateAndSanitizeInput(
    message: string,
    conversationHistory: Array<{ role: string; content: string }>,
  ): { message: string; conversationHistory: Array<{ role: string; content: string }> } {
    return {
      message: String(message || '').trim().slice(0, 4000),
      conversationHistory: (conversationHistory || []).slice(-10).map((msg) => ({
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: String(msg.content || '').slice(0, 2000),
      })),
    };
  }

  private getGracefulFallback(): string {
    return `Je rencontre actuellement des difficultés techniques. Veuillez réessayer dans quelques instants. ${COMPTOIR_REDIRECT_MESSAGE}`;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  getMetrics() {
    const served = this.metrics.successfulCalls + this.metrics.cacheHits;
    return {
      ...this.metrics,
      successRate: this.metrics.totalCalls > 0 ? (served / this.metrics.totalCalls) * 100 : 0,
      cacheSize: this.responseCache.size,
    };
  }

  clearCache(): void {
    this.responseCache.clear();
    this.logger.log('OpenAI response cache cleared');
  }

  // ─────────────────────────────────────────────────────────────────
  // OCR — registration card via OpenAI Vision
  // ─────────────────────────────────────────────────────────────────

  /** Accepts a data URL, or raw base64 together with its mime type. */
  private toImageDataUrl(imageBase64: string, mimeType?: string): { dataUrl: string; mime: string } {
    const match = /^data:([\w.+/-]+);base64,/i.exec(imageBase64);
    if (match) return { dataUrl: imageBase64, mime: match[1].toLowerCase() };
    const mime = (mimeType || 'image/jpeg').toLowerCase();
    return { dataUrl: `data:${mime};base64,${imageBase64}`, mime };
  }

  /**
   * A VIN never contains I, O or Q: the usual OCR confusions are resolved
   * (I→1, O→0, Q→0) before the 17-character check.
   */
  private normalizeVin(raw: unknown): string | null {
    const vin = String(raw ?? '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .replace(/[OQ]/g, '0')
      .replace(/I/g, '1');
    return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) ? vin : null;
  }

  private canonicalModel(rawModel: string): { model: string; matched: boolean } {
    const compact = rawModel.toUpperCase().replace(/[\s.-]+/g, '');
    const hit = MODEL_KEYS_BY_SPECIFICITY.find(([key]) => compact.includes(key));
    return hit ? { model: hit[1], matched: true } : { model: rawModel.toUpperCase(), matched: false };
  }

  async extractVehicleInfo(imageBase64: string, mimeType?: string): Promise<ExtractedVehicleInfo> {
    this.logger.log('🔍 Starting OCR extraction with OpenAI Vision...');

    const { dataUrl, mime } = this.toImageDataUrl(imageBase64, mimeType);
    if (!SUPPORTED_IMAGE_TYPES.has(mime)) {
      this.logger.warn(`❌ Unsupported OCR file type: ${mime}`);
      throw new Error('OCR_FAILED');
    }

    try {
      const response = await this.postCompletion(
        {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: GEMINI_OCR_PROMPT },
                { type: 'image_url', image_url: { url: dataUrl } },
              ],
            },
          ],
          temperature: 0.1,
          maxTokens: 2048,
        },
        30000,
      );

      const text: string = response.data.choices?.[0]?.message?.content || '{}';
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        this.logger.warn('❌ No JSON found in OCR response');
        throw new Error('OCR_FAILED');
      }

      let parsed: any;
      try {
        parsed = JSON.parse(jsonMatch[0]);
      } catch (e: any) {
        this.logger.warn(`❌ OCR JSON parse error: ${e.message}`);
        throw new Error('OCR_FAILED');
      }

      if (parsed.error === 'invalid_brand') {
        this.logger.warn('❌ Invalid brand detected by OpenAI Vision');
        throw new Error('INVALID_BRAND');
      }

      const marque = (parsed.marque || '').toString().toUpperCase().trim();
      if (!marque.includes('SUZUKI')) {
        this.logger.warn(`❌ Brand validation failed — not SUZUKI: "${marque}"`);
        throw new Error('INVALID_BRAND');
      }

      const modeleRaw = (parsed.modele || '').toString().trim();
      const { model, matched } = this.canonicalModel(modeleRaw);
      const vin = this.normalizeVin(parsed.vin);

      const result: ExtractedVehicleInfo = {
        immatriculation: parsed.immatriculation?.toString().trim().toUpperCase() || null,
        marque: 'SUZUKI',
        modele: model,
        typeMoteur: parsed.typeMoteur?.toString().trim() || null,
        annee: parsed.annee || null,
        vin,
      };

      // Plate and VIN are personal data: keep them out of the info-level logs.
      this.logger.log(`🎯 OCR done — model "${result.modele}" (${matched ? 'canonical' : 'raw'}), VIN ${vin ? 'read' : 'not read'}`);
      this.logger.debug(`OCR result: ${JSON.stringify(result)}`);
      return result;
    } catch (error: any) {
      this.logger.error(
        `OpenAI Vision error: ${error.response?.data ? JSON.stringify(error.response.data) : error.message}`,
      );
      throw error;
    }
  }
}