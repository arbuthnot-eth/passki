/**
 * Prove who an agent is on the requests it pays for. A named agent (<name>.passki.eth, with its ML-DSA-65 key bound
 * to the name) signs each request to the seller's URL with RFC 9421 (tag passki-kya-v1). Sellers that reward declared
 * agents, such as passki.xyz's paid AI routes, then offer it their declared-agent price.
 *
 * Only requests to the target URL (same origin and path) are signed: chain reads and gas sponsorship go out unchanged.
 * Each request gets its own signature and nonce, so the paid retry after a 402 is not a replay of the first.
 */
import { signHttpRequestRfc9421, type Rfc9421Signer } from './rfc9421.js';

/** Sellers that price declared agents. Elsewhere the agent signs only when asked (kya: true), so its name isn't shared by default. */
export function isPasskiHost(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'passki.xyz' || h.endsWith('.passki.xyz');
  } catch { return false; }
}

function sameTarget(a: URL, b: URL): boolean {
  return a.origin === b.origin && a.pathname === b.pathname;
}

export function kyaSigningFetch(signer: Rfc9421Signer, target: string, f: typeof fetch = fetch): typeof fetch {
  const name = signer.fullName ?? '';
  if (!name.toLowerCase().endsWith('.passki.eth')) return f;
  const want = new URL(target);
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    // A Request object carries its own body: it is sent as it is rather than read here.
    if (typeof input !== 'string' && !(input instanceof URL)) return f(input, init);
    const url = new URL(String(input));
    const body = init.body;
    const signable = body == null || typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer;
    if (!sameTarget(url, want) || !signable) return f(input, init);
    const headers = new Headers(init.headers);
    const signed = signHttpRequestRfc9421(signer, { method: init.method ?? 'GET', url: url.toString(), headers, body: body as string | Uint8Array | ArrayBuffer | null });
    for (const [k, v] of Object.entries(signed.headers)) headers.set(k, v);
    return f(input, { ...init, headers });
  }) as typeof fetch;
}
