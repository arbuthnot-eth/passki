import { describe, expect, test } from 'bun:test';
import {
  PASSKEY_WALLET_ICON_DATA_URI,
  PASSKEY_WALLET_ICON_SVG,
  BRAVE_PASSKEY_WALLET_NAME,
  STORM_PASSKEY_NAMES,
  derivePqSeedFromPrf,
  getPqPrfSalt,
  isBravePasskeyPQ,
  loadStoredBravePasskeys,
  nextStormPasskeyName,
  sanitizePasskeyLabel,
  saveStoredBravePasskey,
} from './brave-passkey.js';
import { deriveMlDsa65Keypair, MLDSA65_PUBLIC_KEY_SIZE } from './sui-pq.js';

describe('Passki PQ wallet (Sui Protocol 145 PQ ML-DSA-65)', () => {
  test('exposes crisp Brave Lion SVG icon and Wallet Standard data URI', () => {
    expect(BRAVE_PASSKEY_WALLET_NAME).toBe('Passki PQ');
    expect(PASSKEY_WALLET_ICON_SVG).toContain('<svg');
    expect(PASSKEY_WALLET_ICON_SVG).toContain('aria-label="Passki PQ"');
    expect(PASSKEY_WALLET_ICON_DATA_URI.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
  });

  test('picks alphabetical hurricane names and adapts to custom user labels', () => {
    expect(STORM_PASSKEY_NAMES[0]).toBe('Andrea');
    expect(nextStormPasskeyName([])).toBe('Andrea');
    expect(nextStormPasskeyName(['andrea'])).toBe('Barry');
    expect(nextStormPasskeyName(['Andrea', 'Barry'])).toBe('Chantal');
    expect(sanitizePasskeyLabel('  brando.sui  ')).toBe('brando.sui');
    expect(sanitizePasskeyLabel('   ')).toBe('');
  });

  test('derives deterministic 32-byte ML-DSA-65 seed & 0x07 Sui address from WebAuthn PRF output', async () => {
    const salt = await getPqPrfSalt();
    expect(salt.length).toBe(32);

    const prfOutput = new Uint8Array(32).fill(0x42);
    const seed1 = await derivePqSeedFromPrf(prfOutput);
    const seed2 = await derivePqSeedFromPrf(prfOutput);
    expect(seed1.length).toBe(32);
    expect(Buffer.from(seed1).toString('hex')).toBe(Buffer.from(seed2).toString('hex'));

    const kp = deriveMlDsa65Keypair(seed1);
    expect(kp.publicKey.length).toBe(MLDSA65_PUBLIC_KEY_SIZE);
    expect(kp.address).toMatch(/^0x[0-9a-f]{64}$/);
    kp.wipe();
  });

  test('persists ML-DSA-65 passkey metadata (zero private key) and syncs legend keys', () => {
    const store = new Map<string, string>();
    const prevLS = (globalThis as { localStorage?: Storage }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    try {
      const addr = '0x2222222222222222222222222222222222222222222222222222222222222222';
      saveStoredBravePasskey({
        scheme: 'MLDSA65',
        address: addr,
        publicKeyB64: 'AAAA',
        credentialIdB64: 'AQIDBA==',
        createdAt: 1700000000000,
      });
      const loaded = loadStoredBravePasskeys();
      expect(loaded.length).toBe(1);
      expect(loaded[0].scheme).toBe('MLDSA65');
      expect(isBravePasskeyPQ(addr)).toBe(true);
      const legendKeys = JSON.parse(store.get(`ski:wallet-keys:${BRAVE_PASSKEY_WALLET_NAME}`) || '[]');
      expect(legendKeys).toEqual([addr]);
    } finally {
      (globalThis as { localStorage?: Storage }).localStorage = prevLS;
    }
  });
});
