import { describe, test, expect } from 'bun:test';
import { handleSignerRequest } from './server.ts';
import type { UltronEd25519Signer } from '../../src/server/ultron-sol-withdraw.ts';

const post = (path: string, body?: unknown) => new Request('http://container' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const fake = (): UltronEd25519Signer & { signed?: Uint8Array } => {
  const s: UltronEd25519Signer & { signed?: Uint8Array } = {
    async ensureFunds() { return { mode: 'direct' }; },
    async presign() { return { presignId: '0xp', capId: '0xc', digest: 'D1' }; },
    async sign(_p, m) { s.signed = m; return { signature: new Uint8Array([0xab, 0x01]), signId: '0xs', digest: 'D2' }; },
  };
  return s;
};

describe('ultron signer container', () => {
  test('funds and presign pass through', async () => {
    const s = fake();
    expect(await (await handleSignerRequest(post('/funds'), async () => s)).json()).toEqual({ ok: true, mode: 'direct' });
    expect(await (await handleSignerRequest(post('/presign'), async () => s)).json()).toEqual({ ok: true, presignId: '0xp', capId: '0xc', digest: 'D1' });
  });
  test('sign decodes the message hex and returns the signature as hex', async () => {
    const s = fake();
    const r = await handleSignerRequest(post('/sign', { presignId: '0xp', capId: '0xc', messageHex: '0a0b' }), async () => s);
    expect(await r.json()).toEqual({ ok: true, signatureHex: 'ab01', signId: '0xs', digest: 'D2' });
    expect(Array.from(s.signed!)).toEqual([10, 11]);
  });
  test('bad sign bodies and unknown routes are refused without touching the signer', async () => {
    let made = false;
    const get = async () => { made = true; return fake(); };
    expect((await handleSignerRequest(post('/sign', { presignId: '0xp', capId: '0xc', messageHex: 'zz' }), get)).status).toBe(400);
    expect((await handleSignerRequest(post('/nope'), get)).status).toBe(404);
    expect((await handleSignerRequest(new Request('http://container/funds'), get)).status).toBe(405);
    expect(made).toBe(false);
  });
  test('signer errors come back as ok:false with status 500', async () => {
    const r = await handleSignerRequest(post('/funds'), async () => { throw new Error('ultron has no SUI coin for gas'); });
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ ok: false, error: 'ultron has no SUI coin for gas' });
  });
});

describe('wiring', () => {
  test('dotski declares the signer container with enough memory for IKA (>= 4 GiB class)', async () => {
    const raw = await Bun.file(new URL('../../wrangler.jsonc', import.meta.url)).text();
    expect(raw).toMatch(/"containers"\s*:\s*\[[\s\S]*"class_name"\s*:\s*"UltronSignerContainer"[\s\S]*"instance_type"\s*:\s*"standard-[1-4]"/);
    expect(raw).toMatch(/"new_sqlite_classes"\s*:\s*\[\s*"UltronSignerContainer"\s*\]/);
  });
  test('the withdraw route signs through the container, not the 128 MB Durable Object', async () => {
    const src = await Bun.file(new URL('../../src/server/index.ts', import.meta.url)).text();
    const route = src.slice(src.indexOf("app.post('/api/cache/withdraw-sol-ultron'"), src.indexOf('// ── Rumble Ultron seed'));
    expect(route).toContain('ULTRON_SIGNER');
    expect(route).not.toContain("sol-withdraw-sign");
  });
  test('the container image only copies what the signer needs', async () => {
    const df = await Bun.file(new URL('./Dockerfile', import.meta.url)).text();
    expect(df).toMatch(/COPY src\/server\/ultron-sol-withdraw\.ts/);
    expect(df).not.toMatch(/COPY \. /);
  });
});
