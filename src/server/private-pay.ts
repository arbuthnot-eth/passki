/**
 * Private receiving on every "pay me" surface: when a name has a PQ receive pool, each
 * payer is shown a fresh address instead of the owner's public main address.
 */
import type { HandleProfileData } from './handle-profile.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** Who is paying, for the 10-minute "same payer, same address" hold. Raw IPs are never stored. */
export async function payerSessionKey(token: string | null | undefined, ip: string, name: string): Promise<string> {
  if (token && TOKEN_RE.test(token)) return `s:${token}`;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`passki-payer:${ip}:${name.toLowerCase()}`)));
  return 'h:' + Array.from(d.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Copy of `data` whose Sui payment entry (address, QR, explorer) points at `address`. */
export async function withReceiveAddress<T extends Pick<HandleProfileData, 'chains'>>(
  data: T,
  address: string,
  qr: (text: string) => Promise<string>,
): Promise<T> {
  const chains = await Promise.all(data.chains.map(async (ch) => ch.id !== 'sui' ? ch : {
    ...ch,
    address,
    explorerUrl: `https://suivision.xyz/account/${address}`,
    qrSvg: await qr(address),
  }));
  return { ...data, chains };
}

interface PoolHubEnv { PASSKI_X402_HUB?: { idFromName(n: string): unknown; get(id: unknown): unknown } }

/**
 * Swap in a pool address for this payer if the name has a pool. Returns `private: true`
 * when swapped — callers must then send `cache-control: no-store`.
 */
export async function privatizePaySurface<T extends Pick<HandleProfileData, 'chains' | 'ensName' | 'registered'>>(
  data: T,
  env: PoolHubEnv,
  session: string,
  qr: (text: string) => Promise<string>,
): Promise<{ data: T; private: boolean; address: string | null }> {
  if (!data.registered || !data.ensName || !env.PASSKI_X402_HUB || !data.chains.some((c) => c.id === 'sui')) {
    return { data, private: false, address: null };
  }
  try {
    const hub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry')) as {
      receivePoolIssue(n: string, s: string): Promise<string | null>;
    };
    const address = await hub.receivePoolIssue(data.ensName, session);
    if (!address) return { data, private: false, address: null };
    return { data: await withReceiveAddress(data, address, qr), private: true, address };
  } catch {
    return { data, private: false, address: null };
  }
}
