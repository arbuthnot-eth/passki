import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, getDWalletQuote, getDWalletVoucher, sponsorDWallet, type SponsoredDkgPayload } from './index.js';
import { IkaVoucherStore, type SqlStorageLike, type VoucherCaps } from '../../../src/server/ika-voucher-store.js';
import { createIkaVoucherApp, type VoucherBackend } from '../../../src/server/ika-voucher-routes.js';
import { seedFromLocalSecret } from '../../../src/client/ika-user-seed.js';
import { setAliasLookupForTesting } from '../../../src/sui-pq.js';

const OPERATOR = 'grok-build-operator-token-'.padEnd(40, 'z');

function harness() {
  const db = new Database(':memory:');
  const sql: SqlStorageLike = {
    exec(query: string, ...b: unknown[]) {
      const stmt = db.query(query);
      if (/^\s*SELECT/i.test(query)) { const rows = stmt.all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => rows }; }
      stmt.run(...(b as never[])); return { toArray: () => [] };
    },
  };
  const store = new IkaVoucherStore(sql);
  const caps = (c: Record<keyof VoucherCaps, string>) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, BigInt(v)])) as unknown as VoucherCaps;
  const backend: VoucherBackend = {
    create: async (v) => store.create(v, Date.now()),
    get: async (id) => store.get(id, Date.now()),
    fund: async (id, p) => store.fund(id, p, Date.now()),
    beginRedeem: async (id, a, c) => store.beginRedeem(id, a, caps(c), Date.now()),
    finishRedeem: async (id, d) => store.finishRedeem(id, d),
    abortRedeem: async (id, r) => store.abortRedeem(id, Date.now(), r),
  };
  const app = createIkaVoucherApp({ backend: () => backend, detectSuiPayment: async () => null, executeDkg: async () => ({ digest: 'DkgDigest111' }),
    checkTreasury: async () => ({ ready: true, mode: 'direct', suiMist: '2000000000', ikaMist: '10000000000', usdcMicro: '0', checkedAt: 0 }),
    ensureTreasuryFunds: async () => ({ mode: 'direct' }) });
  const root = { fetch: (req: Request) => {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/api/ika')) return new Response('nf', { status: 404 });
    u.pathname = u.pathname.slice('/api/ika'.length);
    return app.fetch(new Request(u, req), { PASSKI_OPERATOR_TOKEN: OPERATOR });
  } };
  return root;
}

const b64 = (n: number, f: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(f)));
const DKG: SponsoredDkgPayload = {
  userDKGMessage: b64(64, 1), encryptedUserShareAndProof: b64(64, 2), userPublicOutput: b64(64, 3),
  signerPublicKey: b64(32, 4), encryptionKeyAddress: '0x' + 'd'.repeat(64), sessionIdentifier: b64(32, 5),
};

describe('passki-agent sponsored dWallets', () => {
  let server: ReturnType<typeof Bun.serve>;
  let api: string;
  let dir: string;
  beforeAll(() => {
    setAliasLookupForTesting(async () => null);
    server = Bun.serve({ port: 0, fetch: harness().fetch });
    api = 'http://127.0.0.1:' + server.port;
    dir = mkdtempSync(join(tmpdir(), 'passki-dwallet-cli-'));
  });
  afterAll(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); setAliasLookupForTesting(null); });

  test('SDK: getDWalletQuote is read-only, cent-rounded, and matches the next voucher', async () => {
    const q = await getDWalletQuote({ api, curve: 'ed25519' });
    expect(q).toMatchObject({ ok: true, curve: 'ed25519', usdcAmount: '1.60', usdcAmountMicro: 1_600_000 });
    expect(Object.keys(q.chains)).toEqual(['sui', 'solana', 'base', 'ethereum']);
    expect(q.chains.solana.method).toBe('solana-pay');
    expect(q.chains.base.cctp!.amountMicro % 10_000).toBe(0);
    expect((await getDWalletQuote({ api })).curve).toBe('secp256k1');
    await expect(getDWalletQuote({ api, curve: 'p256' as never })).rejects.toThrow('curve');
    const v = await sponsorDWallet(PasskiAgent.generate().address, { api, curve: 'ed25519' });
    expect(v.usdcAmount).toBe(q.usdcAmount); // quoting created nothing, so the voucher gets the quoted price
  });

  test('SDK: unpaid sponsor → pending voucher with USDC amount + pay URL', async () => {
    const agent = PasskiAgent.generate();
    const v = await sponsorDWallet(agent.address, { api, curve: 'ed25519' });
    expect(v.status).toBe('pending');
    expect(v.curve).toBe('ed25519');
    expect(v.usdcAmountMicro).toBeGreaterThan(1_000_000);
    expect(v.payUrl).toContain(`ikaPay=${v.voucherId}`);
    expect((await getDWalletVoucher(v.voucherId, { api })).status).toBe('pending');
  });

  test('SDK: operator sponsor → ML-DSA-65 agent redeems; second redeem refused', async () => {
    const agent = PasskiAgent.generate();
    const v = await sponsorDWallet(agent.address, { api, operatorToken: OPERATOR });
    expect(v.status).toBe('funded');
    const r = await agent.redeemSponsoredDWallet(v.voucherId, DKG, { api });
    expect(r.digest).toBe('DkgDigest111');
    expect(r.voucher.status).toBe('redeemed');
    await expect(agent.redeemSponsoredDWallet(v.voucherId, DKG, { api })).rejects.toThrow(/redeemed/);
  });

  test('SDK: another agent cannot redeem a voucher it was not sponsored', async () => {
    const owner = PasskiAgent.generate(), thief = PasskiAgent.generate();
    const v = await sponsorDWallet(owner.address, { api, operatorToken: OPERATOR });
    await expect(thief.redeemSponsoredDWallet(v.voucherId, DKG, { api })).rejects.toThrow(/recipient/);
  });

  test('SDK: refuses to send a raw secret share', async () => {
    const agent = PasskiAgent.generate();
    await expect(agent.redeemSponsoredDWallet('iv_' + '0'.repeat(32), { ...DKG, userSecretKeyShare: 'x' } as never, { api })).rejects.toThrow(/secret share/);
  });

  test('ikaEncryptionSeed is the local-secret HKDF seed (stable across reloads)', () => {
    const agent = PasskiAgent.generate();
    const again = PasskiAgent.from(JSON.stringify(agent.toKeyFile()));
    expect(Array.from(agent.ikaEncryptionSeed())).toEqual(Array.from(again.ikaEncryptionSeed()));
    expect(agent.ikaEncryptionSeed().length).toBe(32);
    expect(Array.from(agent.ikaEncryptionSeed())).not.toEqual(Array.from(seedFromLocalSecret(PasskiAgent.generate().address, new Uint8Array(32))));
  });

  const cli = async (env: Record<string, string>, ...argv: string[]) => {
    const p = Bun.spawn(['bun', join(import.meta.dir, 'cli.ts'), ...argv], {
      env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: api, PASSKI_OPERATOR_TOKEN: '', ...env },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { stdout, stderr, code, json: () => JSON.parse(stdout) };
  };

  test('CLI: dwallet sponsor → voucher → redeem end to end', async () => {
    const scout = PasskiAgent.generate();
    writeFileSync(join(dir, 'scout.json'), JSON.stringify(scout.toKeyFile()));
    writeFileSync(join(dir, 'dkg.json'), JSON.stringify(DKG));

    const quote = await cli({}, 'dwallet', 'quote', '--curve', 'ed25519');
    expect(quote.code).toBe(0);
    expect(quote.json()).toMatchObject({ ok: true, curve: 'ed25519', usdcAmount: '1.60' });
    expect(quote.json().next).toContain('Solana $1.60');
    expect((await cli({}, 'dwallet', 'quote', '--curve', 'p256')).code).not.toBe(0);

    const pending = await cli({}, 'dwallet', 'sponsor', 'scout');
    expect(pending.code).toBe(0);
    expect(pending.json()).toMatchObject({ status: 'pending', recipient: scout.address });
    expect(pending.json().next).toContain('USDC');

    const s = await cli({ PASSKI_OPERATOR_TOKEN: OPERATOR }, 'dwallet', 'sponsor', 'scout');
    expect(s.code).toBe(0);
    const id = s.json().voucherId;
    expect(s.json().status).toBe('funded');

    const st = await cli({}, 'dwallet', 'voucher', id);
    expect(st.json().status).toBe('funded');

    const r = await cli({}, 'dwallet', 'redeem', 'scout', id, '--dkg-file', join(dir, 'dkg.json'));
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ ok: true, digest: 'DkgDigest111', owner: scout.address });

    const bad = await cli({}, 'dwallet', 'redeem', 'scout');
    expect(bad.code).toBe(1);
  }, 30_000);
});
