/**
 * Anonymous sign-in method counter. One `signin` usage event per choice on the
 * sign-in pad, carrying ONLY the method name — no address, no IP, no user agent.
 * See usage-stat.ts for the dataset and `node scripts/usage-stats.ts` to read it.
 */
import { recordUsage, type UsageDataset } from './usage-stat.js';

export const SIGNIN_METHODS = ['passkey', 'google', 'twitter', 'discord', 'github', 'email', 'phone', 'wallet', 'import'] as const;
export type SigninMethod = typeof SIGNIN_METHODS[number];

const MAX_BODY_BYTES = 256;

export function parseSigninMethod(body: unknown): SigninMethod | null {
  if (!body || typeof body !== 'object') return null;
  const m = (body as { method?: unknown }).method;
  return typeof m === 'string' && (SIGNIN_METHODS as readonly string[]).includes(m) ? (m as SigninMethod) : null;
}

export function handleSigninStat(
  rawBody: string,
  ds?: UsageDataset,
): { status: 204 | 400 } {
  if (rawBody.length > MAX_BODY_BYTES) return { status: 400 };
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); } catch { return { status: 400 }; }
  const method = parseSigninMethod(parsed);
  if (!method) return { status: 400 };
  recordUsage(ds, 'signin', method);
  return { status: 204 };
}
