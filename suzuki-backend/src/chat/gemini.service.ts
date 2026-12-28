import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { GEMINI_CHAT_PROMPT, GEMINI_OCR_PROMPT } from './prompt-templates';
import { VehicleModelsService } from '../constants/vehicle-models.service';
const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_FALLBACK_MODEL = 'gemini-3.5-flash';
/** Model retired (404), quota used up (429) or overloaded (503): the other model may still answer. */
const FALLBACK_STATUSES = new Set([404, 429, 503]);
/** Reasoning models count their thinking in this limit: 2048 could cut the JSON. */
const MAX_OUTPUT_TOKENS = 8192;

@Injectable()
export class GeminiService {
  private readonly logger = new Logger(GeminiService.name);
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fallbackModel: string;

  // Rate limiting
  private readonly RATE_LIMIT_DELAY = 1000; // ms between calls
  private lastCallTime = 0;

  // Simple in-memory cache
  private readonly responseCache: Map<string, { response: string; timestamp: number }> = new Map();
  private readonly CACHE_TTL = 5 * 60 * 1000; // 5 minutes

  // Metrics
  private metrics = {
    totalCalls: 0,
    successfulCalls: 0,
    failedCalls: 0,
    averageResponseTime: 0,
    cacheHits: 0,
  };


  constructor(private config: ConfigService,
      private vehicleModels: VehicleModelsService, 
  ) {
    
    this.apiKey = this.config.get<string>('GEMINI_API_KEY') || '';
    if (!this.apiKey) {
      this.logger.error('❌ GEMINI_API_KEY not configured');
      throw new Error('GEMINI_API_KEY not configured');
    }
    this.model = this.config.get<string>('GEMINI_MODEL')?.trim() || DEFAULT_MODEL;
    this.fallbackModel = this.config.get<string>('GEMINI_FALLBACK_MODEL')?.trim() || DEFAULT_FALLBACK_MODEL;
    this.logger.log(`✅ GeminiService initialized (${this.model}, fallback ${this.fallbackModel})`);
  }

  // Chat method removed - OpenAI handles all chat responses
  // GeminiService is now dedicated to OCR only

  async extractVehicleInfo(imageBase64: string, mimeType?: string): Promise<any> {
    const prompt = GEMINI_OCR_PROMPT;
    
    try {
      const detectedMimeType = mimeType || 
        (imageBase64.startsWith('data:image/png') ? 'image/png' :
         imageBase64.startsWith('data:image/webp') ? 'image/webp' :
         imageBase64.startsWith('data:image/heic') ? 'image/heic' :
         imageBase64.startsWith('data:application/pdf') ? 'application/pdf' : 'image/jpeg');

      const base64Data = imageBase64.split(',')[1];

      this.logger.log(`📷 Processing OCR for ${detectedMimeType}, size: ${(base64Data.length / 1024).toFixed(2)}KB`);

      const requestBody = {
        contents: [{
          parts: [
            { text: prompt },
            { inline_data: { mime_type: detectedMimeType, data: base64Data } }
          ]
        }],
        generationConfig: {
          temperature: 0.1,
          topK: 1,
          topP: 0.8,
          maxOutputTokens: MAX_OUTPUT_TOKENS
        }
      };

      let response;
      try {
        response = await this.generate(this.model, requestBody);
      } catch (primaryError: any) {
        const status = primaryError?.response?.status;
        if (!FALLBACK_STATUSES.has(status)) throw primaryError;
        this.logger.warn(`⚠️ ${this.model} unavailable (HTTP ${status}), retrying with ${this.fallbackModel}`);
        response = await this.generate(this.fallbackModel, requestBody);
      }

      // The answer holds personal data (plate, VIN): its content is never logged.
      const parts: { text?: string }[] = response.data.candidates?.[0]?.content?.parts ?? [];
      const text = parts.map((part) => part.text ?? '').join('') || '{}';

      const jsonMatch = text.match(/\{[\s\S]*/);
      if (!jsonMatch) {
        this.logger.error('❌ No JSON found in Gemini response');
        throw new Error('OCR_FAILED');
      }

      let parsed;
      try {
        parsed = JSON.parse(jsonMatch[0]);
      } catch (parseError) {
        this.logger.warn('⚠️ Incomplete JSON detected, attempting to fix...');
        let fixedJson = jsonMatch[0];

        // Strip trailing incomplete field — covers all truncation patterns:
        // 1. truncated string value:  , "vin": "MA3TFC62
        // 2. empty value not closed:  , "vin": "
        // 3. truncated key:           , "vi
        // 4. key with no value:       , "vin":
        fixedJson = fixedJson
          .replace(/,\s*"[^"]+":\s*"[^"]*$/, '')   // truncated string value
          .replace(/,\s*"[^"]+":\s*$/, '')           // key with no value
          .replace(/,\s*"[^"]*$/, '');               // truncated key

        // Close any unclosed braces
        const openBraces  = (fixedJson.match(/\{/g) || []).length;
        const closeBraces = (fixedJson.match(/\}/g) || []).length;
        if (openBraces > closeBraces) {
          fixedJson = fixedJson.trimEnd().replace(/,\s*$/, '') + '}'.repeat(openBraces - closeBraces);
        }

        try {
          parsed = JSON.parse(fixedJson);
          this.logger.log('✅ Successfully parsed fixed JSON');
        } catch (finalError) {
          this.logger.error('❌ Still cannot parse JSON after fix attempt');
          throw new Error('OCR_FAILED');
        }
      }
      
      if (parsed.error === 'invalid_brand') throw new Error('INVALID_BRAND');

      const marque = (parsed.marque || '').toString().toUpperCase().trim();
      if (!marque.includes('SUZUKI')) {
        this.logger.warn(marque ? '⚠️ The brand read is not SUZUKI' : '⚠️ No brand could be read');
        throw new Error(marque ? 'INVALID_BRAND' : 'OCR_FAILED');
      }

      const modeleRaw = (parsed.modele || '').toString().trim();
      const modeleNorm = modeleRaw.toUpperCase().replace(/\s+/g, '').replace(/\./g, '').replace(/-/g, '');
      
      // Normalize extracted model against centralized SUZUKI_MODELS list
           // Normalize the OCR‑extracted model against the database‑driven model list
      let modeleCanon = modeleRaw.toUpperCase();
      const dynamicModels = this.vehicleModels.getAll();
      for (const model of dynamicModels) {
        const modelNorm = model.replace(/\s+/g, '').replace(/-/g, '');
        if (modeleNorm.includes(modelNorm)) {
          modeleCanon = model;
          break;
        }
      }
      
      // Fallback: use the service's own normaliser (handles S‑PRESSO/SPRESSO, etc.)
      const normalizedFromService = this.vehicleModels.normalize(modeleRaw);
      if (normalizedFromService) {
        modeleCanon = normalizedFromService;
      }

      return {
        immatriculation: parsed.immatriculation?.trim().toUpperCase() || null,
        marque: 'SUZUKI',
        modele: modeleCanon || modeleRaw.toUpperCase(),
        typeMoteur: parsed.typeMoteur?.trim() || null,
        annee: parsed.annee || null,
        // VIN: extracted from "Numéro dans la série" / "N° de châssis" field
        // Validate: must be 17 alphanumeric chars, Suzuki VINs start with JS or MA
        vin: (() => {
          const raw = (parsed.vin || '').toString().trim().replace(/\s+/g, '').toUpperCase();
          return /^[A-HJ-NPR-Z0-9]{17}$/.test(raw) ? raw : null;
        })(),
      };
    } catch (error: any) {
      const apiError = error?.response?.data?.error;
      if (apiError) {
        this.logger.error(
          `❌ Gemini OCR API error: HTTP ${error.response.status} ${apiError.status || ''} - ${apiError.message || 'Unknown error'}`,
        );

        if (error.response.status === 401 || error.response.status === 403) {
          throw new Error('GEMINI_AUTH_FAILED');
        }
        if (error.response.status === 429) {
          throw new Error('GEMINI_QUOTA_EXCEEDED');
        }
        if (error.response.status === 404 || error.response.status === 503) {
          throw new Error('GEMINI_UNAVAILABLE');
        }
      } else {
        this.logger.error(`❌ Gemini OCR request failed: ${error?.message || 'Unknown error'}`);
      }

      throw error;
    }
  }

  private generate(model: string, body: unknown) {
    return axios.post(`${API_ROOT}/${model}:generateContent`, body, {
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      timeout: 60000,
    });
  }
}
