import { describe, expect, it, jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { GeminiService } from '../chat/gemini.service';
import { PrismaService } from '../prisma/prisma.service';
import { VerificationService } from './verification.service';

const validVin = '1HGCM82633A004352';

function createService(options: {
  typeCode?: string | null;
  vinLookupsPerMinute?: string;
} = {}) {
  const vehicleFindMany = jest.fn().mockResolvedValue([{
    id: 1,
    vin: validVin,
    vehicleNo: 'CAR-1',
    marque: 'SUZUKI',
    modele: 'CELERIO',
    modeleDescription: 'NEW CELERIO',
    typeCode: options.typeCode === undefined ? 'T1' : options.typeCode,
    immatriculation: '123 TUN 456',
  }]);
  const uploadCount = jest.fn().mockResolvedValue(0);
  const ocrExtract = jest.fn().mockResolvedValue({
    immatriculation: '123 TUN 456',
    marque: 'SUZUKI',
    modele: 'CELERIO',
    typeMoteur: null,
    annee: 2022,
    vin: validVin,
  });
  const prisma = {
    vehicle: { findMany: vehicleFindMany },
    uploadTracking: { count: uploadCount, create: jest.fn().mockResolvedValue({}) },
  } as unknown as PrismaService;
  const gemini = { extractVehicleInfo: ocrExtract } as unknown as GeminiService;
  const config = {
    get: (key: string) => key === 'VIN_LOOKUPS_PER_MINUTE' ? options.vinLookupsPerMinute ?? '20' : '0',
  } as unknown as ConfigService;

  return {
    service: new VerificationService(prisma, gemini, config),
    vehicleFindMany,
    uploadCount,
    ocrExtract,
  };
}

describe('VerificationService', () => {
  it('applies the per-IP limit to manual VIN verification', async () => {
    const { service, vehicleFindMany } = createService({ vinLookupsPerMinute: '1' });

    const first = await service.verifyVin(validVin, '198.51.100.12');
    const limited = await service.verifyVin(validVin, '198.51.100.12');

    expect(first.success).toBe(true);
    expect(limited).toMatchObject({ success: false, limitReached: true });
    expect(vehicleFindMany).toHaveBeenCalledTimes(1);
  });

  it('refuses successful verification when the ERP vehicle has no model code', async () => {
    const { service } = createService({ typeCode: null });

    await expect(service.verifyVin(validVin, '198.51.100.13')).resolves.toMatchObject({
      success: false,
      message: expect.stringContaining('code modèle associé'),
    });
  });

  it('reports the missing ERP model code at upload time', async () => {
    const { service, ocrExtract } = createService({ typeCode: '  ' });

    const result = await service.verifyDocument({
      buffer: Buffer.alloc(128),
      mimetype: 'image/png',
      size: 128,
    }, '198.51.100.14');

    expect(ocrExtract).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      success: false,
      message: expect.stringContaining('code modèle associé'),
    });
  });

  describe('new readings of the card', () => {
    const otherVin = '1HGCM82633A004353';
    const read = (vin: string | null) => ({ marque: 'SUZUKI', modele: 'CELERIO', immatriculation: '456 تونس 123' as string | null, vin });

    it.each([['7 تونس 123'], [null]])('asks to confirm the VIN when the plate read is %s', async (immatriculation) => {
      const { result } = await upload({ ...read(validVin), immatriculation });
      expect(result).toMatchObject({ success: false, confirmVin: validVin, message: expect.stringContaining(validVin) });
      expect(JSON.stringify(result)).not.toContain('123 TUN 456');
    });

    it('hides the plate on file once the VIN is confirmed after such a card', async () => {
      const { service } = createService();
      await expect(service.verifyVin(validVin)).resolves.toMatchObject({ vehicleInfo: { immatriculation: '123 TUN 456' } });
      await expect(service.verifyVin(validVin, undefined, true)).resolves.toMatchObject({ success: true, vehicleInfo: { immatriculation: '' } });
    });

    /** The vehicles table only holds `validVin`. */
    async function upload(...readings: (ReturnType<typeof read> | Error)[]) {
      const { service, ocrExtract, vehicleFindMany } = createService();
      const row = await vehicleFindMany() as object[];
      vehicleFindMany.mockImplementation((async ({ where }: any) =>
        where.OR.some((clause: any) => clause.vin.equals === validVin) ? row : []) as never);
      ocrExtract.mockReset();
      for (const reading of readings) {
        if (reading instanceof Error) ocrExtract.mockRejectedValueOnce(reading as never);
        else ocrExtract.mockResolvedValueOnce(reading as never);
      }
      const buffer = await sharp({ create: { width: 60, height: 30, channels: 3, background: 'red' } }).jpeg().toBuffer();
      const result = await service.verifyDocument({ buffer, mimetype: 'image/jpeg', size: buffer.length });
      const sizes = await Promise.all(ocrExtract.mock.calls.map(async ([image]: any[]) => {
        const { width, height } = await sharp(Buffer.from(image.split(',')[1], 'base64')).metadata();
        return `${width}x${height}`;
      }));
      return { result, sizes };
    }

    it('reads once when the VIN is found', async () => {
      const { result, sizes } = await upload(read(validVin));
      expect(result).toMatchObject({ success: true, vehicleInfo: { vin: validVin, typeCode: 'T1' } });
      expect(sizes).toEqual(['60x30']);
    });

    it('turns the image when no VIN is read, then when the VIN is not in the table', async () => {
      const { result, sizes } = await upload(read(null), read(otherVin), read(validVin));
      expect(result).toMatchObject({ success: true, vehicleInfo: { vin: validVin } });
      expect(sizes).toEqual(['60x30', '30x60', '30x60']);
    });

    it('turns the image when the document is unreadable', async () => {
      const { result } = await upload(new Error('OCR_FAILED'), new Error('INVALID_BRAND'), read(validVin));
      expect(result).toMatchObject({ success: true });
    });

    it('never accepts a VIN close to a known one', async () => {
      const { result, sizes } = await upload(read(otherVin), read(otherVin), read(otherVin));
      expect(sizes).toHaveLength(3);
      expect(result).toMatchObject({ success: false, message: expect.stringContaining('saisir le VIN') });
    });

    it('does not read again when the service itself refuses', async () => {
      const { sizes } = await upload(new Error('GEMINI_AUTH_FAILED'));
      expect(sizes).toHaveLength(1);
    });

    it.each(['OCR_FAILED', 'INVALID_BRAND', 'GEMINI_AUTH_FAILED', 'GEMINI_QUOTA_EXCEEDED', 'GEMINI_UNAVAILABLE', 'timeout'])(
      'offers to type the VIN after %s',
      async (code) => {
        const { result } = await upload(new Error(code), new Error(code), new Error(code));
        expect(result).toMatchObject({ success: false, message: expect.stringContaining('saisir le VIN') });
      },
    );

    it('offers to type the VIN when none could be read', async () => {
      const { result } = await upload(read(null), read(null), read(null));
      expect(result).toMatchObject({ success: false, message: expect.stringContaining('saisir le VIN') });
    });
  });
});
