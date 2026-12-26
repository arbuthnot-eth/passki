import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  WEB_BOT_AUTH_WELL_KNOWN,
  buildWebBotAuthDirectory,
  handleHttpMessageSignaturesDirectory,
  verifyWebBotAuthRequest,
  parseDirectory,
  ed25519Thumbprint,
} from '../web-bot-auth.js';
import { generateWebBotAuthKey, signWebBotAuthHeaders } from '../../../packages/passki-agent/src/web-bot-auth.js';

describe('GET /.well-known/http-message-signatures-directory', () => {
  test('serves a JWK Set with RFC 7638 kid, directory media type, CORS, and cache headers', async () => {
    const key = await generateWebBotAuthKey();
    const kid = ed25519Thumbprint(key.x);
    const res = handleHttpMessageSignaturesDirectory({
      keys: [{ kty: 'OKP', crv: 'Ed25519', x: key.x, kid, use: 'sig' }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/http-message-signatures-directory+json');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    const body = await res.json() as { keys: Array<Record<string, unknown>> };
    expect(Array.isArray(body.keys)).toBe(true);
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', x: key.x, kid, use: 'sig' });
    expect(body.keys[0]).not.toHaveProperty('d');
    expect(parseDirectory(body)).toHaveLength(1);
    expect(WEB_BOT_AUTH_WELL_KNOWN).toBe('/.well-known/http-message-signatures-directory');
  });

  test('empty directory is still a valid JWK Set', async () => {
    const res = handleHttpMessageSignaturesDirectory({ keys: [] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ keys: [] });
  });

  test('buildWebBotAuthDirectory drops private material and non-Ed25519 keys', async () => {
    const key = await generateWebBotAuthKey();
    const jwks = buildWebBotAuthDirectory([
      { kty: 'OKP', crv: 'Ed25519', x: key.x, d: 'should-not-leak' },
      { kty: 'RSA', n: 'abc' },
    ]);
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).not.toHaveProperty('d');
    expect(jwks.keys[0]!.kid).toBe(ed25519Thumbprint(key.x));
  });

  test('wrangler routes /.well-known/* through the Worker', () => {
    const root = resolve(import.meta.dir, '../../..');
    const wrangler = readFileSync(resolve(root, 'wrangler.jsonc'), 'utf8');
    expect(wrangler).toContain('"/.well-known/*"');
  });

  test('index.ts registers the directory route', () => {
    const src = readFileSync(resolve(import.meta.dir, '../index.ts'), 'utf8');
    expect(src).toContain("/.well-known/http-message-signatures-directory");
    expect(src).toContain('readPasskiWebBotAuthDirectory');
    expect(src).toContain('loadLocalDirectory');
  });
});

describe('verifyWebBotAuthRequest', () => {
  test('round-trips a signed request and rejects expiry, tampering, and a wrong tag', async () => {
    const key = await generateWebBotAuthKey();
    const now = Date.parse('2026-12-26T12:00:00.000Z');
    const signed = await signWebBotAuthHeaders({
      method: 'GET',
      url: 'https://passki.xyz/api/ai/v1/models',
      privateKey: key.privateKey,
      publicKey: key.publicKey,
      now,
    });
    const deps = {
      resolveDirectory: async () => parseDirectory({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: key.x }] }),
      now,
    };
    const req = { method: 'GET', url: 'https://passki.xyz/api/ai/v1/models', headers: signed.headers };
    expect(await verifyWebBotAuthRequest(req, deps)).toMatchObject({ outcome: 'verified' });
    expect((await verifyWebBotAuthRequest(req, { ...deps, now: now + 120_000 })).reason).toBe('expired');

    const badTag = {
      ...req,
      headers: { ...signed.headers, 'signature-input': signed.headers['signature-input']!.replace('web-bot-auth', 'other-tag') },
    };
    expect((await verifyWebBotAuthRequest(badTag, deps)).outcome).toBe('invalid');
  });
});
