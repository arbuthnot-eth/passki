import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, createOperatorPersonaGrant, listPersonas, revokeOperatorPersonaGrant } from './index.js';
import { PasskiEnsSubnameStore, type SqlStorageLike } from '../../../src/server/agents/ens-subnames.js';
import { createEnsSubnameApp } from '../../../src/server/ens-subname-routes.js';

const OPERATOR = 'op_'.padEnd(48, 'p');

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
    ensRevokePersonaGrant: async (p: Parameters<typeof store.revokePersonaGrant>[0]) => store.revokePersonaGrant(p),
    ensListPersonas: async (o: string) => store.listPersonas(o),
    ensClaimViaPersona: async (p: Parameters<typeof store.claimViaPersonaGrant>[0]) => store.claimViaPersonaGrant(p),
  };
  const env = { PASSKI_X402_HUB: { idFromName: () => 'ens-registry', get: () => stub }, PASSKI_OPERATOR_TOKEN: OPERATOR } as never;
  const app = createEnsSubnameApp();
  const handle = (req: Request) => {
    const u = new URL(req.url);
    return app.fetch(new Request('https://passki.test' + u.pathname.replace(/^\/api\/ens/, '') + u.search, req), env);
  };
  const f = (async (url: string, init?: RequestInit) => handle(new Request(url, init))) as typeof fetch;
  return { store, f, handle };
}

const api = 'https://passki.test';

describe('@passki/agent personas (SDK)', () => {
  test('owner grants, delegate claims several persona names, owner lists and revokes', async () => {
    const { f, store } = harness();
    const owner = PasskiAgent.generate();
    const scout = PasskiAgent.generate();
    await scout.claimName('zq-sdk-scout', { api, fetch: f });
    const grant = await owner.grantPersonas({ delegate: scout, prefix: 'zq-sdk-', maxClaims: 3, api, fetch: f });
    expect(grant.status).toBe('active');
    expect(grant.delegateSui).toBe(scout.address);

    const a = await scout.claimName('zq-sdk-research', { api, fetch: f, grantId: grant.grantId });
    const b = await scout.claimName('zq-sdk-trading', { api, fetch: f, grantId: grant.grantId });
    expect(a.persona?.remaining).toBe(2);
    expect(b.fullName).toBe('zq-sdk-trading.passki.eth');
    expect(scout.name).toBe('zq-sdk-scout'); // primary name kept
    await expect(scout.claimName('elsewhere', { api, fetch: f, grantId: grant.grantId })).rejects.toThrow(/must start with/);
    // another agent can't use scout's grant
    await expect(PasskiAgent.generate().claimName('zq-sdk-thief', { api, fetch: f, grantId: grant.grantId })).rejects.toThrow(/different delegate/);

    const list = await listPersonas(owner.address, { api, fetch: f });
    expect(list.grants[0].claimed).toBe(2);
    expect(list.names.map((n) => n.label).sort()).toEqual(['zq-sdk-research', 'zq-sdk-trading']);

    const rv = await owner.revokePersonaGrant(grant.grantId, { cascade: true, api, fetch: f });
    expect(rv.revokedNames).toBe(2);
    await expect(scout.claimName('zq-sdk-later', { api, fetch: f, grantId: grant.grantId })).rejects.toThrow(/revoked/);
    expect(store.lookup('passki.eth', 'zq-sdk-research')!.ownerSui).toBe(scout.address);
  }, 30_000); // many ML-DSA-65 signatures

  test('Grok Build operator grants for a fleet address; a wrong token is refused', async () => {
    const { f } = harness();
    const fleet = '0x' + 'f1'.repeat(32);
    const worker = PasskiAgent.generate();
    await expect(createOperatorPersonaGrant(fleet, { delegate: worker, api, fetch: f, operatorToken: 'nope'.padEnd(48, 'n') })).rejects.toThrow(/signature \(or operator token\)/);
    const grant = await createOperatorPersonaGrant(fleet, { delegate: worker, maxClaims: 4, api, fetch: f, operatorToken: OPERATOR });
    expect(grant.authMode).toBe('operator');
    for (const l of ['zq-op-a', 'zq-op-b', 'zq-op-c', 'zq-op-d']) await worker.claimName(l, { api, fetch: f, grantId: grant.grantId });
    expect(worker.name).toBe('zq-op-a'); // no primary yet → first persona becomes it
    await expect(worker.claimName('zq-op-e', { api, fetch: f, grantId: grant.grantId })).rejects.toThrow(/used up/);
    const rv = await revokeOperatorPersonaGrant(fleet, grant.grantId, { operatorToken: OPERATOR, api, fetch: f });
    expect(rv.grant.status).toBe('revoked');
  });
});

describe('passki-agent persona CLI', () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  let h: ReturnType<typeof harness>;
  beforeAll(() => {
    h = harness();
    server = Bun.serve({ port: 0, fetch: (req) => h.handle(req) });
    dir = mkdtempSync(join(tmpdir(), 'passki-persona-cli-'));
  });
  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const cli = async (...argv: string[]) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, 'cli.ts'), ...argv], {
      env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:' + server.port, PASSKI_OPERATOR_TOKEN: '' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { stdout, stderr, code, json: () => JSON.parse(stdout) };
  };

  test('grant → create ×2 → list → revoke --cascade, end to end over HTTP', async () => {
    const owner = PasskiAgent.generate();
    const scout = PasskiAgent.generate();
    writeFileSync(join(dir, 'owner.json'), JSON.stringify(owner.toKeyFile()));
    writeFileSync(join(dir, 'scout.json'), JSON.stringify(scout.toKeyFile()));

    const g = await cli('persona', 'grant', 'owner', '--delegate', 'scout', '--prefix', 'zq-cli-', '--max-claims', '5', '--expires-in', '7d');
    expect(g.code).toBe(0);
    const grantId = g.json().grant.grantId as string;
    expect(grantId).toMatch(/^pg_/);

    for (const label of ['zq-cli-one', 'zq-cli-two']) {
      const c = await cli('persona', 'create', 'scout', label, '--grant', grantId);
      expect(c.code).toBe(0);
      expect(c.json().name).toBe(label + '.passki.eth');
    }
    expect(JSON.parse(readFileSync(join(dir, 'scout.json'), 'utf8')).name).toBe('zq-cli-one');

    const l = await cli('persona', 'list', 'owner');
    expect(l.code).toBe(0);
    expect(l.json().names).toHaveLength(2);
    expect(l.json().grants[0].remaining).toBe(3);

    const r = await cli('persona', 'revoke', 'owner', grantId, '--cascade');
    expect(r.code).toBe(0);
    expect(r.json().revokedNames).toBe(2);
    const late = await cli('persona', 'create', 'scout', 'zq-cli-three', '--grant', grantId);
    expect(late.code).toBe(1);
    expect(late.stderr).toMatch(/revoked/);

    const noToken = await cli('persona', 'grant', '--owner', owner.address, '--delegate', scout.address);
    expect(noToken.code).toBe(1);
    expect(noToken.stderr).toMatch(/operator token/);
    const help = await cli();
    expect(help.stdout).toContain('persona grant');
  }, 60_000);
});
