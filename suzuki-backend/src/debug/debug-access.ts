import type { ConfigService } from '@nestjs/config';

/** Internal fields and endpoints: a developer's machine that asks for them, never production. */
export function debugAllowed(config: Pick<ConfigService, 'get'>): boolean {
  return config.get<string>('CHAT_EXPOSE_DEBUG') === 'true' && config.get<string>('NODE_ENV') !== 'production';
}
