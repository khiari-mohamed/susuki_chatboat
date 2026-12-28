import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

const OFF = new Set(['', 'false', 'off', 'no', '0']);

/**
 * Reads TRUST_PROXY: which proxies may tell us the customer's address (X-Forwarded-For).
 *   unset, false, 0 → none (default): the address of the connection is used
 *   1, 2…           → number of proxies in front of the backend
 *   loopback, IP or CIDR list separated by commas → only these proxies
 * `true` means one proxy: Express would otherwise believe an address written by the customer.
 */
export function readTrustProxy(raw: string | undefined): false | number | string {
  const value = (raw ?? '').trim().toLowerCase();
  if (OFF.has(value)) return false;
  if (['true', 'on', 'yes'].includes(value)) return 1;
  return /^\d+$/.test(value) ? Number(value) : value;
}

/** Makes `req.ip` the real customer address behind a declared proxy. A wrong value leaves it off. */
export function applyTrustProxy(
  app: Pick<NestExpressApplication, 'set'>,
  raw: string | undefined,
  logger: Pick<Logger, 'log' | 'error'> = new Logger('TrustProxy'),
): void {
  const value = readTrustProxy(raw);
  try {
    app.set('trust proxy', value);
    logger.log(value === false ? 'Trust proxy: off' : `Trust proxy: ${value}`);
  } catch (error: any) {
    app.set('trust proxy', false);
    logger.error(`TRUST_PROXY is not valid, proxies are not trusted: ${error?.message}`);
  }
}
