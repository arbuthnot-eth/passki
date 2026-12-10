import { describe, expect, test } from 'bun:test';
import {
  BRAVE_LION_ICON_DATA_URI,
  BRAVE_LION_ICON_SVG,
  BRAVE_PASSKEY_WALLET_NAME,
  loadStoredBravePasskeys,
  saveStoredBravePasskey,
} from './brave-passkey.js';

describe('Brave Passkey (Sui SIP-9)', () => {
  test('exposes crisp Brave Lion SVG icon and Wallet Standard data URI', () => {
    expect(BRAVE_PASSKEY_WALLET_NAME).toBe('Brave Passkey');
    expect(BRAVE_LION_ICON_SVG).toContain('<svg');
    expect(BRAVE_LION_ICON_SVG).toContain('aria-label="Brave Passkey"');
    expect(BRAVE_LION_ICON_DATA_URI.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
  });

  test('persists passkey credentials and syncs legend wallet keys', () => {
    const store = new Map<string, string>();
    const prevLS = (globalThis as { localStorage?: Storage }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    try {
      const addr = '0x1111111111111111111111111111111111111111111111111111111111111111';
      saveStoredBravePasskey({
        address: addr,
        publicKeyB64: 'A2sX0fLhLEJH+Lzm5WOkQPJ3A32BLe0zoPShOUXYmMKW',
        credentialIdB64: 'AQIDBA==',
        createdAt: 1700000000000,
      });
      const loaded = loadStoredBravePasskeys();
      expect(loaded.length).toBe(1);
      expect(loaded[0].address).toBe(addr);
      const legendKeys = JSON.parse(store.get(`ski:wallet-keys:${BRAVE_PASSKEY_WALLET_NAME}`) || '[]');
      expect(legendKeys).toEqual([addr]);
    } finally {
      (globalThis as { localStorage?: Storage }).localStorage = prevLS;
    }
  });
});
