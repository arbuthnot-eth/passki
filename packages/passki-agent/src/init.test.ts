import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { PasskiAgent } from './index.js';
import { DEV_AGENT_NAME_PARENT, buildMcpConfig, initAgent, initNameFor, type InitStore } from './init.js';
import { PasskiEnsSubnameStore, type SqlStorageLike } from '../../../src/server/agents/ens-subnames.js';
import { createEnsSubnameApp } from '../../../src/server/ens-subname-routes.js';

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
  const env = { PASSKI_X402_HUB: { idFromName: () => 'ens-registry', get: () => stub }, PASSKI_OPERATOR_TOKEN: 'op_'.padEnd(48, 'x') } as never;
  const app = createEnsSubnameApp();
  let claims = 0;
  const f = (async (url: string, init?: RequestInit) => {
    claims++;
    const path = new URL(url).pathname.replace(/^\/api\/ens/, '');
    return app.fetch(new Request('https://passki.test' + path, init as RequestInit), env);
  }) as typeof fetch;
  return { store, f, claims: () => claims };
}

function memStore(): InitStore & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return { files, read: (p) => files.get(p) ?? null, write: (p, t) => { files.set(p, t); } };
}

const base = { keyPath: '/keys/scout.json', cliPath: '/opt/passki-agent.mjs', api: 'https://passki.test' };

describe('passki-agent init', () => {
  test('dev agents default to whelm.eth; explicit parents and suffixes win', () => {
    expect(DEV_AGENT_NAME_PARENT).toBe('whelm.eth');
    expect(initNameFor('scout').fullName).toBe('scout.passki.eth');
    expect(initNameFor('scout', { dev: true }).fullName).toBe('scout.whelm.eth');
    expect(initNameFor('scout', { dev: true, parent: 'passki.eth' }).fullName).toBe('scout.passki.eth');
    expect(initNameFor('scout.waap.eth', { dev: true }).fullName).toBe('scout.waap.eth');
    expect(() => initNameFor('scout.vitalik.eth')).toThrow(/Unsupported/);
  });

  test('one command: new key saved 0600-style before the claim, name claimed, MCP config + dWallet hint printed', async () => {
    const h = harness();
    const store = memStore();
    const r = await initAgent({ ...base, name: 'zq-init-scout', dev: true, store, fetch: h.f, description: 'Init test' });
    expect(r).toMatchObject({ ok: true, created: true, claimed: true, name: 'zq-init-scout.whelm.eth', keyFile: '/keys/scout.json' });
    expect(h.store.lookup('whelm.eth', 'zq-init-scout')!.ownerSui).toBe(r.address);
    const saved = PasskiAgent.from(store.files.get('/keys/scout.json')!);
    expect(saved.address).toBe(r.address);
    expect(saved.fullName).toBe('zq-init-scout.whelm.eth');
    expect(r.stealthMetaAddress).toBe(saved.stealthMetaAddress());
    expect(r.dwallet).toMatchObject({ status: 'unchecked', command: 'passki-agent dwallet create zq-init-scout' });
    expect(r.dwallet.message).toContain(r.address);
    expect(r.mcp.json.mcpServers['passki-zq-init-scout']).toEqual({ command: 'node', args: ['/opt/passki-agent.mjs', 'mcp', '--as', 'zq-init-scout'] });
    expect(r.next[0]).toBe('claude mcp add passki-zq-init-scout -- node /opt/passki-agent.mjs mcp --as zq-init-scout');
  });

  test('idempotent: a re-run reuses the key, never regenerates or re-claims, and refuses a different name', async () => {
    const h = harness();
    const store = memStore();
    const first = await initAgent({ ...base, name: 'zq-init-twice', store, fetch: h.f });
    const claimsAfterFirst = h.claims();
    const again = await initAgent({ ...base, name: 'zq-init-twice', store, fetch: h.f });
    expect(again).toMatchObject({ created: false, claimed: true, address: first.address, name: 'zq-init-twice.passki.eth' });
    expect(h.claims()).toBe(claimsAfterFirst);
    await expect(initAgent({ ...base, name: 'zq-init-other', store, fetch: h.f })).rejects.toThrow(/already holds zq-init-twice.passki.eth/);
  });

  test('--no-claim works offline; the next run claims with the same key', async () => {
    const h = harness();
    const store = memStore();
    const offline = await initAgent({ ...base, name: 'zq-init-later', store, claim: false, fetch: (async () => { throw new Error('no network'); }) as never });
    expect(offline).toMatchObject({ created: true, claimed: false, name: 'zq-init-later.passki.eth (unclaimed)', profile: null });
    const online = await initAgent({ ...base, name: 'zq-init-later', store, fetch: h.f });
    expect(online).toMatchObject({ created: false, claimed: true, address: offline.address });
  });

  test('a failed claim keeps the key and says how to retry', async () => {
    const store = memStore();
    const failing = (async () => new Response(JSON.stringify({ ok: false, error: 'name taken' }), { status: 409 })) as unknown as typeof fetch;
    await expect(initAgent({ ...base, name: 'zq-init-taken', store, fetch: failing })).rejects.toThrow(/run init again/);
    expect(store.files.has('/keys/scout.json')).toBe(true);
  });

  test('--check-funds turns the dWallet hint into needs_funds / ready_to_create (2 dWallets)', async () => {
    const store = memStore();
    const poor = await initAgent({ ...base, name: 'zq-init-funds', store, claim: false, funds: async () => ({ suiMist: 0n, ikaMist: 0n, usdcMicro: 0n }) });
    expect(poor.dwallet.status).toBe('needs_funds');
    expect(poor.dwallet.message).toMatch(/0\.50 SUI/);
    const rich = await initAgent({ ...base, name: 'zq-init-funds', store, claim: false, funds: async () => ({ suiMist: 10n ** 10n, ikaMist: 10n ** 11n, usdcMicro: 0n }) });
    expect(rich.dwallet.status).toBe('ready_to_create');
  });

  test('MCP config quotes paths and carries non-default key dir / API as env', () => {
    const c = buildMcpConfig({ agent: 'scout.whelm.eth', cliPath: '/Users/b s/passki-agent.mjs', keyDir: '/tmp/k', api: 'https://dev.passki.xyz', serverName: 'passki' });
    expect(c.json.mcpServers.passki).toEqual({ command: 'node', args: ['/Users/b s/passki-agent.mjs', 'mcp', '--as', 'scout'], env: { PASSKI_AGENT_DIR: '/tmp/k', PASSKI_API: 'https://dev.passki.xyz' } });
    expect(c.claudeCode).toBe("claude mcp add -e PASSKI_AGENT_DIR=/tmp/k -e PASSKI_API=https://dev.passki.xyz passki -- node '/Users/b s/passki-agent.mjs' mcp --as scout");
  });
});
