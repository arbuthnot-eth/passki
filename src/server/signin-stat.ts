/**
 * Anonymous sign-in method counter. One Workers Analytics Engine data point per
 * choice on the sign-in pad, carrying ONLY the method name — no address, no IP,
 * no user agent. Query with the Analytics Engine SQL API:
 *   SELECT blob1 AS method, SUM(_sample_interval) AS n FROM passki_signin
 *   WHERE timestamp > NOW() - INTERVAL '30' DAY GROUP BY method ORDER BY n DESC
 */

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
  ds?: { writeDataPoint(p: { blobs: string[]; indexes: string[] }): void },
): { status: 204 | 400 } {
  if (rawBody.length > MAX_BODY_BYTES) return { status: 400 };
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); } catch { return { status: 400 }; }
  const method = parseSigninMethod(parsed);
  if (!method) return { status: 400 };
  try { ds?.writeDataPoint({ blobs: [method], indexes: [method] }); } catch { /* stats never fail a request */ }
  return { status: 204 };
}
