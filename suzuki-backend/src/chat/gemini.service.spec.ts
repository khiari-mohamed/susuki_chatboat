import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { VehicleModelsService } from '../constants/vehicle-models.service';
import { GeminiService } from './gemini.service';

const VIN = '1HGCM82633A004352';
const PLATE = '123 TUN 456';
const KEY = 'secret-key';
const IMAGE = 'data:image/jpeg;base64,AAAA';

const answer = (content: unknown) => ({
  data: { candidates: [{ content: { parts: [{ text: typeof content === 'string' ? content : JSON.stringify(content) }] } }] },
});
const card = { immatriculation: PLATE, marque: 'SUZUKI', modele: 'CELERIO', vin: VIN };
const httpError = (status: number) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data: { error: { status: 'X', message: 'refused' } } },
  });

function createService(env: Record<string, string> = {}) {
  const config = { get: (key: string) => ({ GEMINI_API_KEY: KEY, ...env })[key] } as unknown as ConfigService;
  const models = { getAll: () => ['CELERIO'], normalize: () => null } as unknown as VehicleModelsService;
  return new GeminiService(config, models);
}

describe('GeminiService', () => {
  let post: jest.SpiedFunction<typeof axios.post>;
  let logged: string[];
  const calledModels = () => post.mock.calls.map(([url]) => /models\/([^:]+):/.exec(url)?.[1]);

  beforeEach(() => {
    logged = [];
    post = jest.spyOn(axios, 'post');
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => void logged.push(String(message)));
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads with the default model and keeps the key out of the address', async () => {
    post.mockResolvedValue(answer(card));

    await expect(createService().extractVehicleInfo(IMAGE)).resolves.toMatchObject({ vin: VIN });
    expect(calledModels()).toEqual(['gemini-3.5-flash-lite']);
    expect(post.mock.calls[0][0]).not.toContain(KEY);
  });

  it.each([404, 429, 503])('uses the fallback model after HTTP %i', async (status) => {
    post.mockRejectedValueOnce(httpError(status)).mockResolvedValueOnce(answer(card));
    const service = createService({ GEMINI_MODEL: 'model-a', GEMINI_FALLBACK_MODEL: 'model-b' });

    await expect(service.extractVehicleInfo(IMAGE)).resolves.toMatchObject({ vin: VIN });
    expect(calledModels()).toEqual(['model-a', 'model-b']);
  });

  it('does not use the fallback model when the key is refused', async () => {
    post.mockRejectedValue(httpError(403));

    await expect(createService().extractVehicleInfo(IMAGE)).rejects.toThrow('GEMINI_AUTH_FAILED');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([[404, 'GEMINI_UNAVAILABLE'], [503, 'GEMINI_UNAVAILABLE'], [429, 'GEMINI_QUOTA_EXCEEDED']])(
    'names the failure when both models answer HTTP %i',
    async (status, code) => {
      post.mockRejectedValue(httpError(status));
      await expect(createService().extractVehicleInfo(IMAGE)).rejects.toThrow(code);
    },
  );

  it('refuses a VIN that does not have exactly 17 valid characters', async () => {
    post.mockResolvedValue(answer({ ...card, vin: VIN.slice(1) }));
    await expect(createService().extractVehicleInfo(IMAGE)).resolves.toMatchObject({ vin: null });
  });

  it('tells an unread brand from another brand', async () => {
    post.mockResolvedValueOnce(answer({ ...card, marque: '' })).mockResolvedValueOnce(answer({ ...card, marque: 'RENAULT' }));
    const service = createService();

    await expect(service.extractVehicleInfo(IMAGE)).rejects.toThrow('OCR_FAILED');
    await expect(service.extractVehicleInfo(IMAGE)).rejects.toThrow('INVALID_BRAND');
  });

  it('never logs what was read on the document', async () => {
    const complete = JSON.stringify(card);
    for (const content of [card, { ...card, marque: 'RENAULT' }, complete.slice(0, -1), `${VIN} ${PLATE}`, `{ ${VIN} ${PLATE}`]) {
      post.mockResolvedValueOnce(answer(content));
      await createService().extractVehicleInfo(IMAGE).catch(() => undefined);
    }

    expect(post).toHaveBeenCalledTimes(5);
    expect(logged.join('\n')).not.toMatch(new RegExp(`${VIN}|${PLATE}|${KEY}`));
  });
});
