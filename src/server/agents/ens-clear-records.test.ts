import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { PasskiEnsSubnameStore, buildEnsClaimMessage, type SqlStorageLike } from './ens-subnames.js';
import { createEnsSubnameApp } from '../ens-subname-routes.js';
import { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65 } from '../../sui-pq.js';

function sqlite(): SqlStorageLike {
  const db = new Database(':memory:');
  return { exec(q: string, ...b: unknown[]) { const s = db.query(q); if (/^\s*SELECT/i.test(q)) { const rows = s.all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => rows }; } s.run(...(b as never[])); return { toArray: () => [] }; } };
}
function setup() {
  const store = new PasskiEnsSubnameStore(sqlite());
  const stub = { ensLookupSubname: async (p: string, l: string) => store.lookup(p, l), ensUpdateRecords: async (p: Parameters<PasskiEnsSubnameStore['updateRecords']>[0]) => store.updateRecords(p) };
  const env = { PASSKI_X402_HUB: { idFromName: () => 'ens-registry', get: () => stub }, ENS_SIGNER_PRIVATE_KEY: 'aa'.repeat(32) } as any;
  return { store, env, app: createEnsSubnameApp() };
}
const enc = (s: string) => new TextEncoder().encode(s);
const DEAD = { eth: '0xc78c5f862c96da46077b2af3b810640067adc327', base: '0xc78c5f862c96da46077b2af3b810640067adc327', sol: '8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7', btc: 'bc1qcp3h4n78q0u7q3e3f9ztcffszcgrdagusv2ett' };
const PHANTOM = 'GcSoPa7phzocVtZYy7NrWJVxnnbo6p8KTrztghKusNQr';

describe('owners can clear chain records (a dead dWallet address must be removable)', () => {
  test('a signed Clear list removes those chains; sui stays', async () => {
    const { store, env, app } = setup();
    const owner = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x41));
    store.claimViaPasski({ label: 'brando', ownerSui: owner.address, chains: DEAD });
    const ts = Date.now();
    const chains = { sui: owner.address.toLowerCase(), sol: PHANTOM };
    const clear = ['eth', 'base', 'btc'];
    const msg = buildEnsClaimMessage({ action: 'update', fullName: 'brando.passki.eth', ownerSui: owner.address, timestamp: ts, chains, clear });
    expect(msg).toContain('Clear: base,btc,eth');
    const signature = signSuiPersonalMessageMlDsa65(enc(msg), owner.secretKey, owner.publicKey).signature;
    const res = await app.request('https://passki.xyz/records', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'brando', parent: 'passki.eth', ownerSui: owner.address, timestamp: ts, signature, chains, clear }) }, env);
    expect(res.status).toBe(200);
    const rec = store.lookup('passki.eth', 'brando')!;
    expect(rec.chains).toEqual({ sui: owner.address.toLowerCase(), sol: PHANTOM });
  });
  test('a Clear list the owner did not sign is refused', async () => {
    const { store, env, app } = setup();
    const owner = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x42));
    store.claimViaPasski({ label: 'brando', ownerSui: owner.address, chains: DEAD });
    const ts = Date.now();
    const chains = { sui: owner.address.toLowerCase() };
    const signature = signSuiPersonalMessageMlDsa65(enc(buildEnsClaimMessage({ action: 'update', fullName: 'brando.passki.eth', ownerSui: owner.address, timestamp: ts, chains })), owner.secretKey, owner.publicKey).signature;
    const res = await app.request('https://passki.xyz/records', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'brando', parent: 'passki.eth', ownerSui: owner.address, timestamp: ts, signature, chains, clear: ['sol'] }) }, env);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(store.lookup('passki.eth', 'brando')!.chains.sol).toBe(DEAD.sol);
  });
  test('sui cannot be cleared and unknown keys are refused', async () => {
    const { store } = setup();
    const owner = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x43));
    store.claimViaPasski({ label: 'brando', ownerSui: owner.address, chains: DEAD });
    expect(() => store.updateRecords({ label: 'brando', ownerSui: owner.address, clear: ['sui'] as never })).toThrow(/clear/i);
    expect(() => store.updateRecords({ label: 'brando', ownerSui: owner.address, clear: ['doge'] as never })).toThrow(/clear/i);
  });
  test('messages without a Clear list are unchanged (old clients keep working)', () => {
    const m = buildEnsClaimMessage({ action: 'update', fullName: 'a.passki.eth', ownerSui: '0x' + '1'.repeat(64), timestamp: 1, chains: { sol: PHANTOM } });
    expect(m).not.toContain('Clear:');
    expect(buildEnsClaimMessage({ action: 'update', fullName: 'a.passki.eth', ownerSui: '0x' + '1'.repeat(64), timestamp: 1, chains: { sol: PHANTOM }, clear: [] })).toBe(m);
  });
  test('the browser builds the same Clear line and sends emptied fields as clear', async () => {
    const ui = await Bun.file(new URL('../../ui.ts', import.meta.url)).text();
    expect(ui).toMatch(/Clear: \$\{/);
    expect(ui).toMatch(/clear,\s*\n?\s*\}\),/);
  });
});
