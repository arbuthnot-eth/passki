import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, createAgentMcpServer } from './index.js';
import { verifyHttpRequestRfc9421 } from './rfc9421.js';

const CLI = join(import.meta.dir, 'cli.ts');
const dir = mkdtempSync(join(tmpdir(), 'passki-agent-kya-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'kya-cli-bot', parent: 'passki.eth' });
writeFileSync(join(dir, 'kya-cli-bot.json'), JSON.stringify(agent.toKeyFile()), { mode: 0o600 });

function run(args: string[]) {
  const p = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:9', PASSKI_AGENT_KEY: '' },
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

const URL_ = 'https://api.example.com/v1/pay?x=1';
const BODY = '{"amount":"x"}';

describe('passki-agent kya CLI', () => {
  test('kya sign emits RFC 9421 headers and kya verify accepts them, rejecting a tampered body', async () => {
    const s = run(['kya', 'sign', 'kya-cli-bot', '--method', 'POST', '--url', URL_, '--body', BODY, '--card', 'ac-cli-1']);
    expect(s.err).toBe('');
    expect(s.code).toBe(0);
    const j = JSON.parse(s.out);
    expect(j).toMatchObject({ ok: true, alg: 'ml-dsa-65', tag: 'passki-kya-v1', palias: 'kya-cli-bot.passki.eth', keyid: 'https://passki.xyz/api/pq/name/kya-cli-bot.passki.eth', cardId: 'ac-cli-1' });
    expect(j['Signature-Input']).toContain('("@method" "@authority" "@path" "@query" "content-digest")');
    expect(j['Content-Digest']).toMatch(/^sha-256=:.+:$/);

    const base = ['kya', 'verify', '--method', 'POST', '--url', URL_, '--signature-input', j['Signature-Input'], '--signature', j.Signature, '--pq-address', agent.address];
    const v = run([...base, '--body', BODY]);
    expect(v.code).toBe(0);
    expect(JSON.parse(v.out)).toMatchObject({ ok: true, palias: 'kya-cli-bot.passki.eth', cardId: 'ac-cli-1', bindingChecked: true });

    const bad = run([...base, '--body', BODY + ' ']);
    expect(bad.code).toBe(1);
    // The CLI derives Content-Digest from the supplied body, so a tampered body breaks the signature itself.
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false, reason: 'invalid_signature' });
    const badDigest = run([...base, '--body', BODY + ' ', '--content-digest', j['Content-Digest']]);
    expect(badDigest.code).toBe(1);
    expect(JSON.parse(badDigest.out)).toMatchObject({ ok: false, reason: 'content_digest_mismatch' });

    const wrongKey = run(['kya', 'verify', '--method', 'POST', '--url', URL_, '--signature-input', j['Signature-Input'], '--signature', j.Signature, '--pq-address', PasskiAgent.generate().address, '--body', BODY]);
    expect(wrongKey.code).toBe(1);
    expect(JSON.parse(wrongKey.out)).toMatchObject({ ok: false, reason: 'key_mismatch' });
  });

  test('kya sign refuses a malformed card id', () => {
    const s = run(['kya', 'sign', 'kya-cli-bot', '--method', 'GET', '--url', URL_, '--card', '../bad']);
    expect(s.code).toBe(1);
    expect(s.err).toContain('card');
  });
});

describe('passki_kya_sign_request MCP tool', () => {
  test('signs a request that verifies against the agent key', async () => {
    const s = createAgentMcpServer(agent);
    const res = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'passki_kya_sign_request', arguments: { method: 'POST', url: URL_, body: BODY, card: 'ac-mcp-1' } } });
    const result = res!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBeUndefined();
    const j = JSON.parse(result.content[0]!.text);
    expect(j).toMatchObject({ ok: true, palias: 'kya-cli-bot.passki.eth', cardId: 'ac-mcp-1' });
    const v = await verifyHttpRequestRfc9421({ method: 'POST', url: URL_, headers: j.headers, body: BODY }, { resolvePublicKey: () => ({ bound: true, pqAddress: agent.address }) });
    expect(v).toMatchObject({ ok: true, cardId: 'ac-mcp-1' });

    const badCard = await s.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'passki_kya_sign_request', arguments: { url: URL_, card: 'nope' } } });
    expect((badCard!.result as { isError?: boolean }).isError).toBe(true);
  });
});
