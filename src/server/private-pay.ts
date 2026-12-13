/**
 * Private receiving on every "pay me" surface: when a name has a PQ receive pool, each
 * payer is shown a fresh address instead of the owner's public main address.
 */
import type { HandleProfileData } from './handle-profile.js';

/**
 * Who is paying, for the 10-minute "same payer, same address" hold: a hash of IP + name.
 * Client-chosen tokens are not accepted, so nobody can mint sessions to enumerate a pool.
 * Raw IPs are never stored.
 */
export async function payerSessionKey(ip: string, name: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`passki-payer:${ip}:${name.toLowerCase()}`)));
  return 'h:' + Array.from(d.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|whatsapp|telegram|discord|slack|curl|wget|python|headless/i;
/** Link-preview bots and crawlers: never spend a pool address on them. */
export function isPreviewBot(userAgent: string | null | undefined): boolean {
  return !userAgent || BOT_RE.test(userAgent);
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
export async function privatizePaySurface<T extends Pick<HandleProfileData, 'chains' | 'ensName' | 'registered' | 'suiAddress'>>(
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
      receivePoolIssue(n: string, s: string, displayedSui: string | null): Promise<string | null>;
    };
    const address = await hub.receivePoolIssue(data.ensName, session, data.suiAddress);
    if (!address) return { data, private: false, address: null };
    return { data: await withReceiveAddress(data, address, qr), private: true, address };
  } catch {
    return { data, private: false, address: null };
  }
}
