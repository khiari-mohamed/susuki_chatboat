import { describe, expect, it, jest } from '@jest/globals';
import { ChatController } from './chat.controller';
import { EnhancedChatService } from './enhanced-chat.service';
import { DebugController } from '../debug/debug.controller';

const config = (env: Record<string, string>) => ({ get: (key: string) => env[key] }) as any;

describe('chat defaults', () => {
  it.each([
    [{}, undefined], [{ NODE_ENV: 'development' }, undefined], [{ CHAT_EXPOSE_DEBUG: 'true' }, { trace: 1 }],
    [{ CHAT_EXPOSE_DEBUG: 'true', NODE_ENV: 'production' }, undefined],
  ])('exposes searchDebug only on request (%j)', async (env, expected) => {
    const controller = new ChatController(
      { processMessage: async () => ({ response: 'ok', products: [] }) } as any, {} as any, {} as any, {} as any,
      { getLastSearchDebug: () => ({ trace: 1 }) } as any, config(env as any),
    );
    const answer = await controller.chat({ message: 'capot' }, { ip: '1.1.1.1' } as any);
    expect(answer.debug?.searchDebug).toEqual(expected);
  });

  it('sends the browser the name, the public price and the availability, nothing else', async () => {
    const product = {
      id: 7, displayName: 'CAPOT', designation: 'CAPOT', reference: 'R1', price: '120.500 TND', prixHt: '77', prixTtc: '120.5', prixPublic: '88', score: 9,
      stock: { stockConsolide: 4 }, fitments: [{ typeCode: 'T1' }], identificationSource: { vin: 'SECRET', typeCodes: ['T1'] },
    };
    const controller = new ChatController(
      { processMessage: async () => ({ response: 'ok', sessionId: 's', intent: 'PARTS_SEARCH', confidence: 'HIGH', products: [product, { ...product, stock: { stockConsolide: 1 } }],
        metadata: { productsFound: 2, trace: { modelCode: 'T1' }, verification: {} } }) } as any,
      {} as any, {} as any, {} as any, {} as any, config({}),
    );
    const answer = await controller.chat({ message: 'capot' }, { ip: '1.1.1.1' } as any);
    expect(answer.products).toEqual([
      { displayName: 'CAPOT', designation: 'CAPOT', reference: 'R1', prix: '120.500 TND', stock: { statut: 'Disponible' } },
      { displayName: 'CAPOT', designation: 'CAPOT', reference: 'R1', prix: null, stock: { statut: 'Indisponible' } },
    ]);
    expect(JSON.stringify(answer)).not.toMatch(/T1|SECRET|77|88|score|stockConsolide/);
  });

  it.each([{}, { CHAT_EXPOSE_DEBUG: 'true', NODE_ENV: 'production' }])('closes the database scan (%j)', async (env) => {
    const debug = new DebugController({ getScan: async () => ({}), checkReferences: async () => [] } as any, config(env as any));
    await expect(debug.scan()).rejects.toThrow('Not Found');
    await expect(debug.checkReferences({ references: ['R1'] })).rejects.toThrow('Not Found');
  });

  it.each([[{}, 30], [{ CHAT_RATE_LIMIT: '3' }, 3]])('limits the messages per minute and per address (%j)', async (env, limit) => {
    const processMessage = jest.fn(async () => ({ response: 'ok', products: [] }));
    const service = new EnhancedChatService(
      { processMessage } as any, {} as any, {} as any, {} as any, { log: jest.fn(), record: jest.fn() } as any, config(env as any),
    );
    (service as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    for (let turn = 0; turn < limit + 5; turn++) await service.processMessage('capot', undefined, undefined, '1.1.1.1').catch(() => undefined);
    expect(processMessage).toHaveBeenCalledTimes(limit);
  });
});
