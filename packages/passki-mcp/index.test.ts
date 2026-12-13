import { afterEach, describe, expect, test } from 'bun:test';
import { TOOLS, executeTool, handleJsonRpc } from './index.mjs';

const OWNER = '0x' + 'aa'.repeat(32);
const DELEGATE = '0x' + 'bb'.repeat(32);

function recorder(reply: unknown, status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, f };
}

const saved = process.env.PASSKI_OPERATOR_TOKEN;
afterEach(() => {
  if (saved === undefined) delete process.env.PASSKI_OPERATOR_TOKEN;
  else process.env.PASSKI_OPERATOR_TOKEN = saved;
});

describe('@passki/mcp persona tools', () => {
  test('tools/list advertises passki_persona_create and passki_persona_list with schemas', async () => {
    const names = TOOLS.map((t) => t.name);
    expect(names).toContain('passki_persona_create');
    expect(names).toContain('passki_persona_list');
    const create = TOOLS.find((t) => t.name === 'passki_persona_create')!;
    expect((create.inputSchema as { required: string[] }).required).toEqual(['owner', 'delegate']);
    const res = await handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res!.result.tools.length).toBe(TOOLS.length);
  });

  test('passki_persona_list GETs /api/ens/personas/:owner', async () => {
    const { calls, f } = recorder({ ok: true, owner: OWNER, grants: [], names: [] });
    const out = (await executeTool('passki_persona_list', { owner: OWNER.toUpperCase().replace('0X', '0x') }, f)) as { ok: boolean };
    expect(out.ok).toBe(true);
    expect(calls[0].url).toMatch(new RegExp('/api/ens/personas/' + OWNER + '$'));
    await expect(executeTool('passki_persona_list', { owner: 'brando' }, f)).rejects.toThrow(/Sui address/);
  });

  test('passki_persona_create posts an operator grant with the env token', async () => {
    process.env.PASSKI_OPERATOR_TOKEN = 'op_'.padEnd(48, 'm');
    const { calls, f } = recorder({ ok: true, grant: { grantId: 'pg_' + '1'.repeat(32) } });
    const out = (await executeTool('passki_persona_create', { owner: OWNER, delegate: DELEGATE, prefix: 'grok-', maxClaims: 4 }, f)) as { next: string };
    expect(out.next).toContain('--grant pg_');
    expect(calls[0].url).toMatch(/\/api\/ens\/persona\/grant$/);
    const headers = calls[0].init!.headers as Record<string, string>;
    expect(headers['x-passki-operator']).toBe(process.env.PASSKI_OPERATOR_TOKEN);
    const body = JSON.parse(String(calls[0].init!.body));
    expect(body).toMatchObject({ ownerSui: OWNER, delegateSui: DELEGATE, prefix: 'grok-', maxClaims: 4 });
    expect(body.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    expect(body.signature).toBeUndefined();
  });

  test('passki_persona_create forwards a pre-signed owner grant without the token', async () => {
    process.env.PASSKI_OPERATOR_TOKEN = 'op_'.padEnd(48, 'm');
    const { calls, f } = recorder({ ok: true, grant: { grantId: 'pg_' + '2'.repeat(32) } });
    await executeTool('passki_persona_create', { owner: OWNER, delegate: DELEGATE, nonce: 'abcdefgh12', expiresAt: 1_900_000_000_000, timestamp: 1_800_000_000_000, signature: 'sig' }, f);
    const headers = calls[0].init!.headers as Record<string, string>;
    expect(headers['x-passki-operator']).toBeUndefined();
    expect(JSON.parse(String(calls[0].init!.body))).toMatchObject({ nonce: 'abcdefgh12', expiresAt: 1_900_000_000_000, signature: 'sig' });
  });

  test('passki_persona_create without token or signature explains what is needed; server errors surface', async () => {
    delete process.env.PASSKI_OPERATOR_TOKEN;
    const { f } = recorder({});
    await expect(executeTool('passki_persona_create', { owner: OWNER, delegate: DELEGATE }, f)).rejects.toThrow(/PASSKI_OPERATOR_TOKEN/);
    process.env.PASSKI_OPERATOR_TOKEN = 'op_'.padEnd(48, 'm');
    const bad = recorder({ error: 'maxClaims must be a whole number from 1 to 100' }, 400);
    const res = await handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'passki_persona_create', arguments: { owner: OWNER, delegate: DELEGATE, maxClaims: 0 } } }, bad.f);
    expect(res!.result.isError).toBe(true);
    expect(res!.result.content[0].text).toMatch(/maxClaims/);
  });

  test('existing handle tools are unchanged', async () => {
    const { calls, f } = recorder({ ok: true });
    await executeTool('passki_check_availability', { handle: '@Alice' }, f);
    expect(calls[0].url).toMatch(/\/api\/ens\/profile\/alice$/);
  });
});
