import { afterEach, describe, expect, test } from 'bun:test';
import { buildPasskiLoginMessage, parsePasskiLoginMessage } from '../passki-login-message.js';
import { verifyPasskiLogin } from './passki-login.js';
import { deriveMlDsa65Keypair, setAliasLookupForTesting, signSuiPersonalMessageMlDsa65 } from '../sui-pq.js';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';

const T0 = Date.parse('2026-12-10T12:00:00.000Z');
const fields = (address: string, over: Record<string, string> = {}) => ({
  domain: 'example.com', name: 'brando.passki.eth', address, uri: 'https://example.com',
  nonce: 'n0nce-12345678', issuedAt: new Date(T0).toISOString(), expirationTime: new Date(T0 + 600_000).toISOString(), ...over,
});

describe('Sign in with Passki', () => {
  afterEach(() => setAliasLookupForTesting(null));

  test('message round-trips and rejects tampering', () => {
    const m = buildPasskiLoginMessage(fields('0x' + '11'.repeat(32)));
    expect(parsePasskiLoginMessage(m)).toEqual(fields('0x' + '11'.repeat(32)));
    expect(parsePasskiLoginMessage(m.replace('https://example.com', 'https://evil.com'))).toBeNull(); // URI host ≠ domain
    expect(parsePasskiLoginMessage(m + '\nextra')).toBeNull();
  });

  test('classical wallet login: valid, wrong name owner, expired, nonce mismatch', async () => {
    const kp = new Ed25519Keypair();
    const addr = kp.toSuiAddress();
    const m = buildPasskiLoginMessage(fields(addr));
    const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(m));
    const owns = async () => [addr];
    const ok = await verifyPasskiLogin({ message: m, signature, domain: 'example.com', nonce: 'n0nce-12345678' }, owns, T0 + 1000);
    expect(ok).toMatchObject({ ok: true, name: 'brando.passki.eth', address: addr, postQuantum: false, scheme: 'ed25519' });
    expect((await verifyPasskiLogin({ message: m, signature }, async () => ['0x' + '22'.repeat(32)], T0)).ok).toBe(false);
    expect(await verifyPasskiLogin({ message: m, signature }, owns, T0 + 601_000)).toEqual({ ok: false, error: 'Login expired' });
    expect((await verifyPasskiLogin({ message: m, signature, nonce: 'other-nonce-1' }, owns, T0)).ok).toBe(false);
    expect((await verifyPasskiLogin({ message: m, signature, domain: 'evil.com' }, owns, T0)).ok).toBe(false);
  });

  test('post-quantum passkey signing AS a classical address through its Sui alias', async () => {
    const owner = '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28';
    const pq = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x61));
    try {
      setAliasLookupForTesting(async (o) => (o === owner ? [owner, pq.address] : null));
      const m = buildPasskiLoginMessage(fields(owner));
      const sig = signSuiPersonalMessageMlDsa65(new TextEncoder().encode(m), pq.secretKey, pq.publicKey).signature;
      const r = await verifyPasskiLogin({ message: m, signature: sig }, async () => [owner], T0);
      expect(r).toMatchObject({ ok: true, address: owner, postQuantum: true, scheme: 'ml-dsa-65' });
      setAliasLookupForTesting(async () => null); // alias removed → rejected
      expect((await verifyPasskiLogin({ message: m, signature: sig }, async () => [owner], T0)).ok).toBe(false);
    } finally {
      pq.wipe();
    }
  });
});
