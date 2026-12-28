import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { GeminiService } from '../chat/gemini.service';
import { COMPTOIR_REDIRECT_MESSAGE } from '../constants/business-rules.constants';
import { DocumentImage, rotateDocument, uprightDocument } from './document-image';
import { samePlate } from './plate-match';
import { normalizeVinText, pickBestVehicleRow, vinLookupVariants } from '../chat/chat/vehicle-lookup';

export interface UploadedDocument {
  buffer: Buffer;
  mimetype: string;
  size: number;
}

const OCR_SOURCE_LABEL = 'Gemini';
/** Extra readings of the same document when its VIN is not found, in degrees clockwise. */
const RETRY_ANGLES = [90, 270] as const;
/** Failures another orientation can solve. The others (key, quota, network) are final. */
const UNREADABLE_ERRORS = new Set(['OCR_FAILED', 'INVALID_BRAND']);
const RATE_WINDOW_DAYS = 15;
const RATE_WINDOW_MS = RATE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const VIN_LOOKUP_WINDOW_MS = 60_000;
const VIN_LOOKUP_PRUNE_THRESHOLD = 5_000;
const DEFAULT_VIN_LOOKUPS_PER_MINUTE = 20;
const VIN_PATTERN = /^[A-Z0-9]{17}$/;

const TYPE_VIN_HINT = 'Vous pouvez saisir le VIN (17 caractères) à la main, dans le champ prévu à cet effet.';
const GENERIC_ERROR = `Erreur lors de la vérification. ${TYPE_VIN_HINT}`;
const OCR_ERROR_MESSAGES = new Map<string, string>([
  ['INVALID_BRAND', `Seules les cartes grises Suzuki sont acceptées. S'il s'agit bien d'une Suzuki : ${TYPE_VIN_HINT.charAt(0).toLowerCase()}${TYPE_VIN_HINT.slice(1)}`],
  ['OCR_FAILED', `Impossible de lire le document. ${TYPE_VIN_HINT}`],
  ['GEMINI_AUTH_FAILED', `La lecture des cartes grises est indisponible. ${TYPE_VIN_HINT}`],
  ['GEMINI_QUOTA_EXCEEDED', `La lecture des cartes grises est temporairement indisponible. ${TYPE_VIN_HINT}`],
  ['GEMINI_UNAVAILABLE', `La lecture des cartes grises est temporairement indisponible. ${TYPE_VIN_HINT}`],
]);

const VEHICLE_SELECT = {
  id: true,
  vin: true,
  vehicleNo: true,
  marque: true,
  modele: true,
  modeleDescription: true,
  typeCode: true,
  immatriculation: true,
} as const;

function readNonNegativeInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

@Injectable()
export class VerificationService {
  private readonly logger = new Logger(VerificationService.name);
  private readonly vinLookups = new Map<string, { count: number; resetAt: number }>();

  /** 0 = limit disabled. Set in production (the previous hard-coded value was 3). */
  private readonly ipUploadLimit: number;
  private readonly carteGriseLimit: number;
  private readonly vinLookupsPerMinute: number;
  private readonly showDebug: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gemini: GeminiService,
    config: ConfigService,
  ) {
    this.ipUploadLimit = readNonNegativeInt(config.get('UPLOAD_LIMIT_PER_15_DAYS'), 0);
    this.carteGriseLimit = readNonNegativeInt(config.get('CARTE_GRISE_LIMIT_PER_15_DAYS'), 0);
    this.vinLookupsPerMinute = readNonNegativeInt(config.get('VIN_LOOKUPS_PER_MINUTE'), DEFAULT_VIN_LOOKUPS_PER_MINUTE);
    this.showDebug = config.get('NODE_ENV') !== 'production';
  }

  // ─────────────────────────────────────────────────────────────────
  // Manual VIN entry
  // ─────────────────────────────────────────────────────────────────
  /** `afterCard`: the customer confirms or corrects the VIN of a card whose plate could not be matched. */
  async verifyVin(rawVin: string, userIp?: string, afterCard = false) {
    if (userIp && !this.allowVinLookup(userIp)) {
      return {
        success: false,
        limitReached: true,
        message: 'Trop de tentatives. Veuillez patienter une minute avant de réessayer.',
      };
    }

    const vin = normalizeVinText(rawVin);
    if (!VIN_PATTERN.test(vin)) {
      return {
        success: false,
        message: 'Le VIN doit contenir exactement 17 caractères alphanumériques.',
      };
    }

    const vehicle = await this.findVehicleByVin(vin);
    if (!vehicle) {
      return {
        success: false,
        message: 'Ce VIN ne correspond pas à un véhicule Suzuki enregistré.',
      };
    }

    const typeCode = String(vehicle.typeCode ?? '').trim();
    if (!typeCode) {
      return {
        success: false,
        message: `Le VIN est reconnu, mais le code modèle associé n'est pas renseigné. ${COMPTOIR_REDIRECT_MESSAGE}.`,
        vehicleInfo: { vin: vehicle.vin ?? vin, vehicleNo: vehicle.vehicleNo, marque: vehicle.marque ?? 'SUZUKI', modele: vehicle.modele ?? vehicle.modeleDescription ?? '', typeCode: null },
      };
    }

    return {
      success: true,
      vehicleInfo: {
        vin: vehicle.vin ?? vin,
        vehicleNo: vehicle.vehicleNo,
        marque: vehicle.marque ?? 'SUZUKI',
        modele: vehicle.modele ?? vehicle.modeleDescription ?? '',
        modeleDescription: vehicle.modeleDescription ?? '',
        // Same shape as the carte grise flow: the model code comes from the same DB row.
        typeCode,
        // The plate on file may belong to somebody else: never shown after a card that does not match it.
        immatriculation: afterCard ? '' : vehicle.immatriculation ?? '',
        vinValidated: true,
        source: 'VIN direct',
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Carte grise upload (OCR)
  // ─────────────────────────────────────────────────────────────────
  async verifyDocument(file: UploadedDocument, userIp?: string) {
    const startedAt = Date.now();
    this.logger.log(`Processing upload — ${file.mimetype}, ${(file.size / 1024).toFixed(1)} KB`);

    try {
      const uploadCount = userIp ? await this.countRecentUploads(userIp) : 0;
      if (userIp && this.ipUploadLimit > 0 && uploadCount >= this.ipUploadLimit) {
        return {
          success: false,
          message: `Limite atteinte. Vous avez déjà téléchargé ${this.ipUploadLimit} cartes grises ces ${RATE_WINDOW_DAYS} derniers jours.`,
          uploadCount,
          limitReached: true,
        };
      }

      const { plateConfirmed, ...vehicleInfo } = await this.readVehicle(file);

      if (!vehicleInfo.vin) {
        return {
          success: false,
          message: `Le VIN n'a pas pu être lu sur la carte grise. ${TYPE_VIN_HINT} ${COMPTOIR_REDIRECT_MESSAGE}.`,
          uploadCount,
        };
      }
      if (!vehicleInfo.vinValidated) {
        return {
          success: false,
          message: `Le VIN lu n'est pas enregistré dans la base véhicules. ${TYPE_VIN_HINT} ${COMPTOIR_REDIRECT_MESSAGE}.`,
          uploadCount,
          vehicleInfo,
        };
      }
      vehicleInfo.typeCode = String(vehicleInfo.typeCode ?? '').trim();
      if (!vehicleInfo.typeCode) {
        return {
          success: false,
          message: `Le VIN est reconnu, mais le code modèle associé n'est pas renseigné. ${COMPTOIR_REDIRECT_MESSAGE}.`,
          uploadCount,
          vehicleInfo,
        };
      }

      if (
        vehicleInfo.immatriculation &&
        this.carteGriseLimit > 0 &&
        (await this.countRecentCarteGriseUploads(vehicleInfo.immatriculation)) >= this.carteGriseLimit
      ) {
        return {
          success: false,
          message: `Cette carte grise (${vehicleInfo.immatriculation}) a déjà été téléchargée ${this.carteGriseLimit} fois ces ${RATE_WINDOW_DAYS} derniers jours.`,
          uploadCount,
          limitReached: true,
          limitType: 'carte_grise',
        };
      }

      // One misread character can designate another real vehicle: without the plate as a second proof, the customer decides.
      if (!plateConfirmed) {
        this.logger.log('VIN found, plate missing or different: confirmation requested');
        return {
          success: false,
          confirmVin: vehicleInfo.vin as string,
          message: `Voici le VIN lu sur votre carte grise : ${vehicleInfo.vin}. Veuillez le comparer à votre document, puis le confirmer ou le corriger avant de continuer.`,
          uploadCount,
        };
      }

      // Non-blocking: every successful upload counts toward the per-IP limit.
      if (userIp) void this.trackUpload(userIp, vehicleInfo);

      return {
        success: true,
        vehicleInfo,
        uploadCount,
        ...(this.showDebug
          ? {
              debug: {
                processingTime: `${Date.now() - startedAt}ms`,
                fileSize: `${(file.size / 1024).toFixed(2)} KB`,
                confidence: vehicleInfo.confidence,
                model: OCR_SOURCE_LABEL,
              },
            }
          : {}),
      };
    } catch (error: any) {
      this.logger.warn(`Carte grise verification failed: ${error?.message ?? error}`);
      return {
        success: false,
        message: OCR_ERROR_MESSAGES.get(error?.message) ?? GENERIC_ERROR,
      };
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────

  /**
   * Reads the document as received, then turned, until a VIN is found in the
   * vehicles table. A VIN is only ever accepted by that lookup, never guessed.
   */
  private async readVehicle(file: UploadedDocument): Promise<Record<string, any>> {
    const document = await uprightDocument(file);
    let unknown: Record<string, any> | null = null;
    let failure: Error | null = null;

    for (const angle of [0, ...RETRY_ANGLES] as const) {
      const image: DocumentImage | null = angle === 0 ? document : await rotateDocument(document, angle);
      if (!image) break;
      try {
        const vehicleInfo = await this.readOnce(image);
        if (vehicleInfo.vinValidated) {
          this.logger.log(`VIN found in the vehicles table (rotation ${angle}°)`);
          return vehicleInfo;
        }
        this.logger.log(`${vehicleInfo.vin ? 'VIN not in the vehicles table' : 'No VIN read'} (rotation ${angle}°)`);
        // A VIN that was read says more to the customer than no VIN at all.
        if (!unknown?.vin) unknown = vehicleInfo;
      } catch (error: any) {
        // The first failure is the one reported; key, quota and network errors end the readings.
        failure ??= error;
        if (!UNREADABLE_ERRORS.has(error?.message)) break;
      }
    }
    if (unknown) return unknown;
    throw failure ?? new Error('OCR_FAILED');
  }

  private async readOnce(image: DocumentImage): Promise<Record<string, any>> {
    const imageBase64 = `data:${image.mimetype};base64,${image.buffer.toString('base64')}`;
    const extracted = await this.gemini.extractVehicleInfo(imageBase64, image.mimetype);
    const vehicleInfo: Record<string, any> = { ...extracted, source: OCR_SOURCE_LABEL };
    await this.enrichFromVin(vehicleInfo);
    return vehicleInfo;
  }

  /**
   * One VIN lookup for both flows: case-insensitive, tolerant to the usual OCR
   * confusions, and deterministic when several rows share the VIN.
   */
  private async findVehicleByVin(vin: string) {
    const rows = await this.prisma.vehicle.findMany({
      where: { OR: vinLookupVariants(vin).map((variant) => ({ vin: { equals: variant, mode: 'insensitive' as const } })) },
      select: VEHICLE_SELECT,
    });
    return pickBestVehicleRow(rows);
  }

  /** Completes the OCR result with the database row of the read VIN (model code, plate number, canonical VIN). */
  private async enrichFromVin(vehicleInfo: Record<string, any>): Promise<void> {
    const ocrVin = normalizeVinText(vehicleInfo.vin);
    if (!ocrVin) return;

    const dbVehicle = await this.findVehicleByVin(ocrVin);
    if (!dbVehicle) {
      // Not found: still allowed (new vehicle?), but the search will not get a real model code.
      vehicleInfo.vin = ocrVin;
      vehicleInfo.vinValidated = false;
      return;
    }

    vehicleInfo.vin = dbVehicle.vin ?? ocrVin;
    vehicleInfo.marque = dbVehicle.marque || vehicleInfo.marque;
    vehicleInfo.modele = dbVehicle.modele || vehicleInfo.modele;
    vehicleInfo.modeleDescription = dbVehicle.modeleDescription || vehicleInfo.modeleDescription;
    vehicleInfo.typeCode = dbVehicle.typeCode;
    vehicleInfo.vehicleNo = dbVehicle.vehicleNo;
    vehicleInfo.vinValidated = true;
    vehicleInfo.plateConfirmed = samePlate(vehicleInfo.immatriculation, dbVehicle.immatriculation);
  }

  /** Per-IP throttle on manual VIN entry: the endpoint must not become a VIN → plate oracle. */
  private allowVinLookup(ip: string): boolean {
    if (this.vinLookupsPerMinute === 0) return true;
    const now = Date.now();
    if (this.vinLookups.size > VIN_LOOKUP_PRUNE_THRESHOLD) {
      for (const [key, entry] of this.vinLookups) if (now > entry.resetAt) this.vinLookups.delete(key);
    }

    const entry = this.vinLookups.get(ip);
    if (!entry || now > entry.resetAt) {
      this.vinLookups.set(ip, { count: 1, resetAt: now + VIN_LOOKUP_WINDOW_MS });
      return true;
    }
    if (entry.count >= this.vinLookupsPerMinute) return false;
    entry.count++;
    return true;
  }

  private async countRecentUploads(userIp: string): Promise<number> {
    try {
      return await this.prisma.uploadTracking.count({
        where: { userIp, uploadedAt: { gte: new Date(Date.now() - RATE_WINDOW_MS) }, success: true },
      });
    } catch (error: any) {
      this.logger.error(`Failed to count recent uploads: ${error?.message}`);
      return 0;
    }
  }

  private async countRecentCarteGriseUploads(immatriculation: string): Promise<number> {
    try {
      return await this.prisma.uploadTracking.count({
        where: {
          vehicleInfo: { path: ['immatriculation'], equals: immatriculation },
          uploadedAt: { gte: new Date(Date.now() - RATE_WINDOW_MS) },
          success: true,
        },
      });
    } catch (error: any) {
      this.logger.error(`Failed to count carte grise uploads: ${error?.message}`);
      return 0;
    }
  }

  /** Never throws: tracking must not block the customer. */
  private async trackUpload(userIp: string, vehicleInfo: Record<string, any>): Promise<void> {
    try {
      await this.prisma.uploadTracking.create({ data: { userIp, success: true, vehicleInfo } });
    } catch (error: any) {
      this.logger.error(`Failed to track upload: ${error?.message}`);
    }
  }
}