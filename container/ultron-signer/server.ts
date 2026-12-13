/**
 * ultron signer container: runs ultron's IKA ed25519 signing (presign reuse, share decryption, sign request)
 * with gigabytes of memory, which the 128 MB Durable Object cannot do. Reachable only through dotski's
 * UltronSignerContainer binding; the admin-gated /api/cache/withdraw-sol-ultron route is the only caller.
 * The keys arrive as env vars from dotski's secrets and are never returned or logged.
 */
import type { UltronEd25519Signer } from '../../src/server/ultron-sol-withdraw.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export async function handleSignerRequest(req: Request, getSigner: () => Promise<UltronEd25519Signer>): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (!['/funds', '/presign', '/sign', '/health'].includes(path)) return json({ ok: false, error: 'unknown route' }, 404);
  if (path === '/health') return json({ ok: true });
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);
  let signArgs: { presign: { presignId: string; capId: string }; message: Uint8Array } | null = null;
  if (path === '/sign') {
    const b = (await req.json().catch(() => null)) as { presignId?: unknown; capId?: unknown; messageHex?: unknown } | null;
    const hex = typeof b?.messageHex === 'string' ? b.messageHex.replace(/^0x/, '') : '';
    if (typeof b?.presignId !== 'string' || typeof b?.capId !== 'string' || !hex || hex.length % 2 || !/^[0-9a-fA-F]+$/.test(hex)) {
      return json({ ok: false, error: 'presignId, capId and messageHex required' }, 400);
    }
    signArgs = { presign: { presignId: b.presignId, capId: b.capId }, message: Uint8Array.from(hex.match(/.{2}/g)!.map((h) => parseInt(h, 16))) };
  }
  try {
    const signer = await getSigner();
    if (path === '/funds') return json({ ok: true, ...(await signer.ensureFunds()) });
    if (path === '/presign') return json({ ok: true, ...(await signer.presign()) });
    const r = await signer.sign(signArgs!.presign, signArgs!.message);
    return json({ ok: true, signatureHex: toHex(r.signature), signId: r.signId, digest: r.digest });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

if (import.meta.main) {
  const { signerFromEnv } = await import('../../scripts/withdraw-sol-ultron.ts');
  let signer: Promise<UltronEd25519Signer> | null = null;
  const getSigner = () => (signer ??= signerFromEnv(process.env).catch((e) => { signer = null; throw e; }));
  Bun.serve({ port: 8080, idleTimeout: 255, fetch: (req) => handleSignerRequest(req, getSigner) });
  console.log('ultron signer listening on 8080');
}
