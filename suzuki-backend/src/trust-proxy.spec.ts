import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { ChatController } from './chat/chat.controller';
import { EnhancedChatService } from './chat/enhanced-chat.service';
import { applyTrustProxy, readTrustProxy } from './trust-proxy';

const LIMIT = 2;

describe('TRUST_PROXY', () => {
  let app: NestExpressApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  /** The real controller and the real limit, behind a real HTTP server. The test client plays the proxy. */
  async function start(trustProxy: string | undefined, logger = { log: jest.fn(), error: jest.fn() }) {
    const config = { get: (key: string) => (key === 'CHAT_RATE_LIMIT' ? String(LIMIT) : undefined) };
    const chat = new EnhancedChatService(
      { processMessage: async () => ({ response: 'ok', products: [], intent: 'ANSWERED' }) } as any,
      {} as any, {} as any, {} as any, { recordAnswer: jest.fn(), recordFailure: jest.fn() } as any, config as any,
    );
    const module = await Test.createTestingModule({
      controllers: [ChatController],
      providers: [{ provide: EnhancedChatService, useValue: chat }, { provide: ConfigService, useValue: config }],
    }).useMocker(() => ({})).compile();
    app = module.createNestApplication<NestExpressApplication>({ logger: false });
    applyTrustProxy(app, trustProxy, logger);
    await app.init();
  }

  async function blocked(forwardedFor: string): Promise<boolean> {
    const { body } = await request(app!.getHttpServer()).post('/chat/message').set('X-Forwarded-For', forwardedFor).send({ message: 'capot' });
    return body.intent === 'RATE_LIMITED';
  }

  async function useUp(forwardedFor: string) {
    for (let turn = 0; turn < LIMIT; turn++) expect(await blocked(forwardedFor)).toBe(false);
  }

  it.each(['1', 'true', 'loopback', '127.0.0.1, ::1'])('counts each customer by the real address (%s)', async (value) => {
    await start(value);
    await useUp('203.0.113.1');
    expect(await blocked('203.0.113.1')).toBe(true);
    expect(await blocked('203.0.113.2')).toBe(false);
  });

  it.each([undefined, '', 'false', '0'])('ignores the header by default (%s)', async (value) => {
    await start(value);
    await useUp('203.0.113.1');
    expect(await blocked('203.0.113.2')).toBe(true);
  });

  it.each(['1', 'true', 'loopback'])('does not believe an address added by the customer (%s)', async (value) => {
    await start(value);
    // The proxy appends the address it really saw after whatever the customer sent.
    await useUp('198.51.100.7, 203.0.113.1');
    expect(await blocked('198.51.100.8, 203.0.113.1')).toBe(true);
  });

  it('counts the proxies when there are two', async () => {
    await start('2');
    await useUp('203.0.113.1, 192.0.2.10');
    expect(await blocked('203.0.113.1, 192.0.2.10')).toBe(true);
    expect(await blocked('203.0.113.2, 192.0.2.10')).toBe(false);
  });

  it('stays off and says so when the value is not valid', async () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    await start('nginx', logger);
    expect(logger.error).toHaveBeenCalledTimes(1);
    await useUp('203.0.113.1');
    expect(await blocked('203.0.113.2')).toBe(true);
  });

  it('reads the setting', () => {
    expect(['true', ' 2 ', 'Loopback', 'off', undefined].map(readTrustProxy)).toEqual([1, 2, 'loopback', false, false]);
  });
});
