import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { PasskiAgent } from './index.js';
import { PasskiEnsSubnameStore, CLAIMS_PER_OWNER_PER_DAY, type SqlStorageLike } from '../../../src/server/agents/ens-subnames.js';
import { createEnsSubnameApp } from '../../../src/server/ens-subname-routes.js';
import { verifyPasskiLogin } from '../../../src/server/passki-login.js';

const OPERATOR = 'op_'.padEnd(48, 'x');

function harness() {
  const db = new Database(':memory:');
  const sql: SqlStorageLike = {
    exec(q: string, ...b: unknown[]) {
      const st = db.query(q);
      if (/^\s*SELECT/i.test(q)) { const rows = st.all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => rows }; }
      st.run(...(b as never[])); return { toArray: () => [] };
    },
  };
  const store = new PasskiEnsSubnameStore(sql);
  const stub = {
    ensLookupSubname: async (p: string, l: string) => store.lookup(p, l),
    ensClaimViaPasski: async (p: Parameters<typeof store.claimViaPasski>[0]) => store.claimViaPasski(p),
  };
  const env = { PASSKI_X402_HUB: { idFromName: () => 'ens-registry', get: () => stub }, PASSKI_OPERATOR_TOKEN: OPERATOR } as never;
  const app = createEnsSubnameApp();
  // Route the kit's fetch(`${api}/api/ens/claim`) into the real Hono routes.
  const f = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/api\/ens/, '');
    return app.fetch(new Request(`https://passki.test${path}`, init as RequestInit), env);
  }) as typeof fetch;
  return { store, f };
}

describe('@passki/agent', () => {
  test('generates a post-quantum Sui address and round-trips its key file', () => {
    const a = PasskiAgent.generate();
    expect(a.address).toMatch(/^0x[0-9a-f]{64}$/);
    const file = a.toKeyFile();
    expect(file.privateKey.startsWith('suiprivkey')).toBe(true);
    expect(PasskiAgent.from(JSON.stringify(file)).address).toBe(a.address);
    expect(PasskiAgent.from(file.privateKey).address).toBe(a.address);
    expect(() => PasskiAgent.from({ ...file, address: '0x' + '0'.repeat(64) })).toThrow(/does not match/);
  });

  test('claims a name through the real claim route, signed with ML-DSA-65', async () => {
    const { store, f } = harness();
    const a = PasskiAgent.generate();
    const r = await a.claimName('zq-pk-scout', { api: 'https://passki.test', fetch: f, description: 'Research agent' });
    expect(r.fullName).toBe('zq-pk-scout.passki.eth');
    expect(a.fullName).toBe('zq-pk-scout.passki.eth');
    const rec = store.lookup('passki.eth', 'zq-pk-scout')!;
    expect(rec.ownerSui).toBe(a.address);
    expect(rec.texts.description).toBe('Research agent');
  });

  test('operator token skips daily limits; a wrong token does not; brands stay protected', async () => {
    const { f } = harness();
    const owner = PasskiAgent.generate();
    // Same wallet claiming many names: normally capped per day.
    const seedFile = owner.toKeyFile();
    for (let i = 0; i < CLAIMS_PER_OWNER_PER_DAY; i++) {
      await PasskiAgent.from(seedFile).claimName(`zq-pk-w-${i}`, { api: 'https://passki.test', fetch: f });
    }
    await expect(PasskiAgent.from(seedFile).claimName('zq-pk-w-over', { api: 'https://passki.test', fetch: f })).rejects.toThrow(/per wallet per day/);
    await expect(PasskiAgent.from(seedFile).claimName('zq-pk-w-over', { api: 'https://passki.test', fetch: f, operatorToken: 'wrong'.padEnd(48, 'z') })).rejects.toThrow(/per wallet per day/);
    const ok = await PasskiAgent.from(seedFile).claimName('zq-pk-w-over', { api: 'https://passki.test', fetch: f, operatorToken: OPERATOR });
    expect(ok.fullName).toBe('zq-pk-w-over.passki.eth');
    await expect(PasskiAgent.generate().claimName('coinbase', { api: 'https://passki.test', fetch: f, operatorToken: OPERATOR })).rejects.toThrow(/reserved for that brand/);
  }, 30_000); // many ML-DSA-65 signatures

  test('Sign in with Passki: the real verifier accepts it as post-quantum and rejects tampering', async () => {
    const { f } = harness();
    const a = PasskiAgent.generate();
    await a.claimName('zq-pk-trader', { api: 'https://passki.test', fetch: f });
    const login = a.signIn({ domain: 'example.com', nonce: 'n0nce12345' });
    const resolve = async (label: string) => (label === 'zq-pk-trader' ? [a.address] : []);
    const res = await verifyPasskiLogin({ ...login, domain: 'example.com', nonce: 'n0nce12345' }, resolve);
    expect(res.ok).toBe(true);
    if (res.ok) { expect(res.name).toBe('zq-pk-trader.passki.eth'); expect(res.postQuantum).toBe(true); }
    const bad = await verifyPasskiLogin({ message: login.message.replace('example.com', 'evil.com'), signature: login.signature }, resolve);
    expect(bad.ok).toBe(false);
    const other = await verifyPasskiLogin({ ...login }, async () => ['0x' + '1'.repeat(64)]);
    expect(other.ok).toBe(false);
  });

  test('refuses to sign in before a name is claimed', () => {
    expect(() => PasskiAgent.generate().signIn({ domain: 'example.com', nonce: 'abcdefgh12' })).toThrow(/Claim a name/);
  });
});
