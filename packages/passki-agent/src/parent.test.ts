import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, agentKeyLabel, parseAgentName } from './index.js';
import { PasskiEnsSubnameStore, buildEnsClaimMessage, type SqlStorageLike } from '../../../src/server/agents/ens-subnames.js';
import { createEnsSubnameApp } from '../../../src/server/ens-subname-routes.js';

const OPERATOR = 'op_'.padEnd(48, 'w');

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
    ensCreatePersonaGrant: async (p: Parameters<typeof store.createPersonaGrant>[0]) => store.createPersonaGrant(p),
    ensClaimViaPersona: async (p: Parameters<typeof store.claimViaPersonaGrant>[0]) => store.claimViaPersonaGrant(p),
    ensListPersonas: async (o: string) => store.listPersonas(o),
  };
  const env = { PASSKI_X402_HUB: { idFromName: () => 'ens-registry', get: () => stub }, PASSKI_OPERATOR_TOKEN: OPERATOR } as never;
  const app = createEnsSubnameApp();
  const handle = (req: Request) => {
    const u = new URL(req.url);
    return app.fetch(new Request('https://passki.test' + u.pathname.replace(/^\/api\/ens/, '') + u.search, req), env);
  };
  const bodies: Array<Record<string, unknown>> = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    return handle(new Request(url, init));
  }) as typeof fetch;
  return { store, f, handle, bodies };
}

const api = 'https://passki.test';

describe('passki-agent parent parsing', () => {
  test('grok.whelm.eth and test.waap.eth parse to label + parent', () => {
    expect(parseAgentName('grok.whelm.eth')).toEqual({ label: 'grok', parent: 'whelm.eth', fullName: 'grok.whelm.eth' });
    expect(parseAgentName('Test.WAAP.eth')).toEqual({ label: 'test', parent: 'waap.eth', fullName: 'test.waap.eth' });
    expect(parseAgentName('scout.passki.eth')).toEqual({ label: 'scout', parent: 'passki.eth', fullName: 'scout.passki.eth' });
  });

  test('bare labels default to passki.eth and honor --parent', () => {
    expect(parseAgentName('scout')).toEqual({ label: 'scout', parent: 'passki.eth', fullName: 'scout.passki.eth' });
    expect(parseAgentName('grok', 'whelm.eth')).toEqual({ label: 'grok', parent: 'whelm.eth', fullName: 'grok.whelm.eth' });
    expect(parseAgentName('test', '.waap.eth').fullName).toBe('test.waap.eth');
    expect(parseAgentName('grok.whelm.eth', 'whelm.eth').parent).toBe('whelm.eth');
  });

  test('rejects unsupported parents and conflicting suffix/--parent', () => {
    expect(() => parseAgentName('grok', 'vitalik.eth')).toThrow(/Unsupported parent/);
    expect(() => parseAgentName('grok.vitalik.eth')).toThrow(/Unsupported name/);
    expect(() => parseAgentName('grok.whelm.eth', 'waap.eth')).toThrow(/--parent says/);
    expect(() => parseAgentName('.whelm.eth')).toThrow(/Invalid name/);
  });

  test('key file names use the bare label', () => {
    expect(agentKeyLabel('grok.whelm.eth')).toBe('grok');
    expect(agentKeyLabel('test.waap.eth')).toBe('test');
    expect(agentKeyLabel('scout.passki.eth')).toBe('scout');
    expect(agentKeyLabel('scout')).toBe('scout');
  });
});

describe('passki-agent claims under whelm.eth / waap.eth', () => {
  test('grok.whelm.eth: signs Name: grok.whelm.eth, sends parent whelm.eth, stores parent + fullName', async () => {
    const { store, f, bodies } = harness();
    const a = PasskiAgent.generate();
    const r = await a.claimName('grok.whelm.eth', { api, fetch: f, operatorToken: OPERATOR });
    expect(r.fullName).toBe('grok.whelm.eth');
    expect(a.name).toBe('grok');
    expect(a.parent).toBe('whelm.eth');
    expect(a.fullName).toBe('grok.whelm.eth');
    expect(bodies[0]).toMatchObject({ label: 'grok', parent: 'whelm.eth' });
    const serverMsg = buildEnsClaimMessage({ action: 'claim', fullName: 'grok.whelm.eth', ownerSui: a.address, timestamp: bodies[0].timestamp as number, texts: {} });
    expect(serverMsg).toContain('Name: grok.whelm.eth');
    expect(store.lookup('whelm.eth', 'grok')!.ownerSui).toBe(a.address);
    expect(store.lookup('passki.eth', 'grok')).toBeFalsy();

    const file = a.toKeyFile();
    expect(file).toMatchObject({ name: 'grok', parent: 'whelm.eth', fullName: 'grok.whelm.eth' });
    const loaded = PasskiAgent.from(JSON.stringify(file));
    expect(loaded.fullName).toBe('grok.whelm.eth');
    expect(loaded.signIn({ domain: 'example.com', nonce: 'abcdefgh12' }).name).toBe('grok.whelm.eth');
  });

  test('test.waap.eth via bare label + parent option', async () => {
    const { store, f, bodies } = harness();
    const a = PasskiAgent.generate();
    const r = await a.claimName('test', { api, fetch: f, parent: 'waap.eth', operatorToken: OPERATOR });
    expect(r.fullName).toBe('test.waap.eth');
    expect(a.fullName).toBe('test.waap.eth');
    expect(bodies[0]).toMatchObject({ label: 'test', parent: 'waap.eth' });
    expect(store.lookup('waap.eth', 'test')!.ownerSui).toBe(a.address);
  });

  test('loads a key file that only records fullName (grok.json style)', () => {
    const a = PasskiAgent.generate();
    const { parent: _p, fullName: _f, ...rest } = { ...a.toKeyFile(), parent: undefined, fullName: undefined };
    const loaded = PasskiAgent.from({ ...rest, name: 'grok', fullName: 'grok.whelm.eth' } as never);
    expect(loaded.name).toBe('grok');
    expect(loaded.fullName).toBe('grok.whelm.eth');
    const legacy = PasskiAgent.from({ ...rest, name: 'scout' } as never);
    expect(legacy.fullName).toBe('scout.passki.eth');
  });

  test('persona claim under whelm.eth keeps an existing primary name', async () => {
    const { f, store } = harness();
    const owner = PasskiAgent.generate();
    const scout = PasskiAgent.generate();
    await scout.claimName('zq-par-scout', { api, fetch: f });
    const grant = await owner.grantPersonas({ delegate: scout, prefix: 'zq-par-', maxClaims: 3, api, fetch: f });
    const p = await scout.claimName('zq-par-w.whelm.eth', { api, fetch: f, grantId: grant.grantId });
    expect(p.fullName).toBe('zq-par-w.whelm.eth');
    expect(scout.fullName).toBe('zq-par-scout.passki.eth');
    expect(store.lookup('whelm.eth', 'zq-par-w')!.ownerSui).toBe(scout.address);
  });
});

describe('passki-agent parent CLI', () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  let h: ReturnType<typeof harness>;
  beforeAll(() => {
    h = harness();
    server = Bun.serve({ port: 0, fetch: (req) => {
      const u = new URL(req.url);
      if (u.pathname.startsWith('/api/pq/name/')) return Response.json({ ok: true, name: u.pathname.split('/').pop() + '.passki.eth' });
      return h.handle(req);
    } });
    dir = mkdtempSync(join(tmpdir(), 'passki-parent-cli-'));
  });
  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const cli = async (...argv: string[]) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, 'cli.ts'), ...argv], {
      env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:' + server.port, PASSKI_OPERATOR_TOKEN: OPERATOR },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { stdout, stderr, code, json: () => JSON.parse(stdout) };
  };

  test('create grok.whelm.eth saves grok.json with parent/fullName; whoami grok.whelm.eth reports it', async () => {
    const c = await cli('create', 'grok.whelm.eth');
    expect(c.stderr).toBe('');
    expect(c.code).toBe(0);
    expect(c.json().name).toBe('grok.whelm.eth');
    expect(existsSync(join(dir, 'grok.json'))).toBe(true);
    expect(existsSync(join(dir, 'grok.whelm.eth.json'))).toBe(false);
    const saved = JSON.parse(readFileSync(join(dir, 'grok.json'), 'utf8'));
    expect(saved).toMatchObject({ name: 'grok', parent: 'whelm.eth', fullName: 'grok.whelm.eth' });
    expect(h.store.lookup('whelm.eth', 'grok')!.ownerSui).toBe(saved.address);

    for (const ref of ['grok', 'grok.whelm.eth', join(dir, 'grok.json')]) {
      const w = await cli('whoami', ref);
      expect(w.code).toBe(0);
      expect(w.json().name).toBe('grok.whelm.eth');
      expect(w.json().parent).toBe('whelm.eth');
      expect(w.json().live.record.fullName).toBe('grok.whelm.eth');
    }
  }, 60_000);

  test('create test --parent waap.eth claims test.waap.eth', async () => {
    const c = await cli('create', 'test', '--parent', 'waap.eth');
    expect(c.code).toBe(0);
    expect(c.json().name).toBe('test.waap.eth');
    const saved = JSON.parse(readFileSync(join(dir, 'test.json'), 'utf8'));
    expect(saved).toMatchObject({ name: 'test', parent: 'waap.eth', fullName: 'test.waap.eth' });
    const w = await cli('whoami', 'test.waap.eth');
    expect(w.json().name).toBe('test.waap.eth');
  }, 60_000);

  test('create rejects an unsupported parent before writing a key', async () => {
    const c = await cli('create', 'zq-bad', '--parent', 'vitalik.eth');
    expect(c.code).toBe(1);
    expect(c.stderr).toMatch(/Unsupported parent/);
    expect(existsSync(join(dir, 'zq-bad.json'))).toBe(false);
  }, 60_000);

  test('persona create honors --parent and .waap.eth suffix', async () => {
    const owner = PasskiAgent.generate();
    const scout = PasskiAgent.generate();
    writeFileSync(join(dir, 'powner.json'), JSON.stringify(owner.toKeyFile()));
    writeFileSync(join(dir, 'pscout.json'), JSON.stringify(scout.toKeyFile()));
    const g = await cli('persona', 'grant', 'powner', '--delegate', 'pscout', '--prefix', 'zq-pp-', '--max-claims', '5');
    expect(g.code).toBe(0);
    const grantId = g.json().grant.grantId as string;

    const a = await cli('persona', 'create', 'pscout', 'zq-pp-test.waap.eth', '--grant', grantId);
    expect(a.stderr).toBe('');
    expect(a.json().name).toBe('zq-pp-test.waap.eth');
    const b = await cli('persona', 'create', 'pscout.passki.eth', 'zq-pp-two', '--parent', 'whelm.eth', '--grant', grantId);
    expect(b.json().name).toBe('zq-pp-two.whelm.eth');
    expect(h.store.lookup('waap.eth', 'zq-pp-test')!.ownerSui).toBe(scout.address);
    expect(h.store.lookup('whelm.eth', 'zq-pp-two')!.ownerSui).toBe(scout.address);
  }, 60_000);
});
