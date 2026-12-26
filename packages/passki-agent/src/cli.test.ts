import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, 'cli.ts');
const dir = mkdtempSync(join(tmpdir(), 'passki-agent-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[], input?: string) {
  const p = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:9', PASSKI_AGENT_KEY: '' },
    stdin: input != null ? new TextEncoder().encode(input) : undefined,
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

describe('passki-agent CLI (end to end, offline)', () => {
  test('init --dev --no-claim makes a 0600 key under whelm.eth and prints MCP config; re-run reuses it', () => {
    const r = run(['init', 'zq-cli-scout', '--dev', '--no-claim']);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j).toMatchObject({ ok: true, created: true, claimed: false, name: 'zq-cli-scout.whelm.eth (unclaimed)' });
    expect(j.mcp.json.mcpServers['passki-zq-cli-scout'].args.slice(1)).toEqual(['mcp', '--as', 'zq-cli-scout']);
    expect(j.mcp.json.mcpServers['passki-zq-cli-scout'].env).toEqual({ PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:9' });
    const key = join(dir, 'zq-cli-scout.json');
    expect(statSync(key).mode & 0o777).toBe(0o600);
    const again = JSON.parse(run(['init', 'zq-cli-scout', '--dev', '--no-claim']).out);
    expect(again).toMatchObject({ created: false, address: j.address });
  });

  test('stealth-address, challenge, sign-in --stealth and verify-sign-in --allow-pseudonymous', () => {
    run(['init', 'zq-cli-anon', '--no-claim']);
    const st = JSON.parse(run(['stealth-address', 'zq-cli-anon', '--app', 'https://example.com']).out);
    expect(st.app).toBe('example.com');
    const meta = JSON.parse(run(['stealth-address', 'zq-cli-anon']).out).stealthMetaAddress;
    expect(st.evm.metaAddress).toBe(meta);
    expect(JSON.parse(run(['stealth-address', '--meta', meta]).out).stealthAddress).toMatch(/^0x[0-9a-f]{40}$/);

    const ch = JSON.parse(run(['challenge', 'example.com']).out);
    const login = JSON.parse(run(['sign-in', 'zq-cli-anon', '--stealth', '--domain', 'example.com', '--nonce', ch.nonce]).out);
    expect(login.address).toBe(st.sui);
    const file = join(dir, 'login.json');
    writeFileSync(file, JSON.stringify(login));
    const ok = run(['verify-sign-in', '--domain', 'example.com', '--nonce', ch.nonce, '--message-file', file, '--allow-pseudonymous']);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({ ok: true, pseudonymous: true, address: st.sui });
    const piped = run(['verify-sign-in', '--domain', 'example.com', '--nonce', 'wrongNonce123', '--message-file', '-', '--local'], readFileSync(file, 'utf8'));
    expect(piped.code).toBe(1);
    expect(JSON.parse(piped.out).ok).toBe(false);
  });

  test('mcp --as <agent> answers JSON-RPC over stdio', () => {
    run(['init', 'zq-cli-mcp', '--no-claim']);
    const msgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'passki_stealth_address', arguments: { app: 'cursor' } } },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n';
    const r = run(['mcp', '--as', 'zq-cli-mcp'], msgs);
    const lines = r.out.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.id).sort()).toEqual([1, 2, 3]);
    const call = lines.find((l) => l.id === 3);
    expect(JSON.parse(call.result.content[0].text).app).toBe('cursor');
  });

  test('help lists the new commands', () => {
    const r = run([]);
    for (const c of ['init <name>', 'mcp --as', 'fetch <name> <url>', 'challenge <domain>', 'verify-sign-in', 'stealth-address']) expect(r.out).toContain(c);
  });

  test('sign-request creates a 0600 Web Bot Auth key without an existsSync race, then reuses it', () => {
    const src = readFileSync(CLI, 'utf8');
    const start = src.indexOf('async function loadOrCreateWebBotAuthKeyFile');
    const end = src.indexOf('function save(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = src.slice(start, end);
    expect(block).not.toContain('existsSync');
    expect(block).toContain('O_EXCL');
    const signStart = src.indexOf("case 'sign-request':");
    const signEnd = src.indexOf("case 'kya':", signStart);
    expect(src.slice(signStart, signEnd)).not.toContain('existsSync');

    const keyFile = join(dir, 'web-bot-auth.json');
    const first = run(['sign-request', '--method', 'GET', '--url', 'https://passki.xyz/api/capabilities.json', '--key-file', keyFile]);
    expect(first.code).toBe(0);
    const a = JSON.parse(first.out) as { ok: boolean; keyid: string; tag: string };
    expect(a).toMatchObject({ ok: true, tag: 'web-bot-auth' });
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    const second = JSON.parse(run(['sign-request', '--method', 'GET', '--url', 'https://passki.xyz/api/capabilities.json', '--key-file', keyFile]).out) as { keyid: string };
    expect(second.keyid).toBe(a.keyid);
  });
});
