/**
 * The public reverse lookup (`GET /api/name-index/get/:address`) answers "what is this
 * address called?" with ONE name — never the full list, which would let anyone
 * enumerate every name a person has pointed at a wallet.
 */
export function limitReverseNames(body: unknown): { address: string; names: string[] } {
  const b = (body && typeof body === 'object' ? body : {}) as { address?: unknown; names?: unknown };
  const names = Array.isArray(b.names) ? b.names.filter((n): n is string => typeof n === 'string') : [];
  return { address: typeof b.address === 'string' ? b.address : '', names: names.slice(0, 1) };
}
