import { describe, expect, test } from 'bun:test';
import {
  PASSKI_WEB_BOT_AUTH_DIRECTORY,
  generateWebBotAuthKey,
  signWebBotAuthHeaders,
  webBotAuthSelfTest,
} from './web-bot-auth.js';
import { verifyWebBotAuth, parseDirectory, ed25519Thumbprint } from '../../../src/server/web-bot-auth.js';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const URL = 'https://passki.xyz/api/license/brando/ep-1-notes';

describe('Web Bot Auth signing (RFC 9421, tag web-bot-auth)', () => {
  test('signWebBotAuthHeaders emits Cloudflare Signature-Agent / Signature-Input / Signature', async () => {
    const key = await generateWebBotAuthKey();
    const signed = await signWebBotAuthHeaders({
      method: 'GET',
      url: URL,
      privateKey: key.privateKey,
      publicKey: key.publicKey,
      now: NOW,
      nonce: 'n-test-1',
    });
    expect(signed.headers['signature-agent']).toBe(`"${PASSKI_WEB_BOT_AUTH_DIRECTORY}"`);
    expect(signed.headers['signature-input']).toMatch(
      /^sig1=\("@authority" "signature-agent"\);created=\d+;expires=\d+;keyid="[A-Za-z0-9_-]{43}";nonce="n-test-1";tag="web-bot-auth"$/,
    );
    expect(signed.headers.signature).toMatch(/^sig1=:[A-Za-z0-9+/]+=*:$/);
    expect(signed.keyid).toBe(ed25519Thumbprint(key.x));
    expect(PASSKI_WEB_BOT_AUTH_DIRECTORY).toBe('https://passki.xyz/.well-known/http-message-signatures-directory');
  });

  test('signed request verifies, and expired or tampered signatures are rejected', async () => {
    const key = await generateWebBotAuthKey();
    const signed = await signWebBotAuthHeaders({
      method: 'GET',
      url: URL,
      privateKey: key.privateKey,
      publicKey: key.publicKey,
      now: NOW,
      lifetimeSeconds: 60,
    });
    const jwks = parseDirectory({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: key.x, kid: signed.keyid, use: 'sig' }] });
    const deps = {
      resolveDirectory: async () => jwks,
      now: NOW,
    };
    const req = { method: 'GET', url: URL, headers: signed.headers };
    expect(await verifyWebBotAuth(req, deps)).toMatchObject({ outcome: 'verified', keyid: signed.keyid });

    expect((await verifyWebBotAuth(req, { ...deps, now: NOW + 120_000 })).reason).toBe('expired');

    const tampered = { ...req, headers: { ...signed.headers, signature: signed.headers.signature.replace(/[A-Za-z]/, (c) => (c === 'A' ? 'B' : 'A')) } };
    expect((await verifyWebBotAuth(tampered, deps)).outcome).toBe('invalid');

    const wrongHost = { ...req, url: 'https://evil.example/api/license/brando/ep-1-notes' };
    expect((await verifyWebBotAuth(wrongHost, deps)).reason).toBe('bad_signature');
  });

  test('webBotAuthSelfTest signs, verifies, and rejects a tampered copy', async () => {
    const r = await webBotAuthSelfTest();
    expect(r.ok).toBe(true);
    expect(r.tamperRejected).toBe(true);
    expect(r.expiredRejected).toBe(true);
  });
});
