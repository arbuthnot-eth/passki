import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../passki-agent/src/index.js';
import { signHttpRequestRfc9421 } from '../passki-agent/src/rfc9421.js';
import { handleKyaVerifyPost } from '../../src/server/kya-gate.js';
import { expressAgent, honoAgent, requireAgent, verifyAgent } from './index.mjs';

const origin = 'https://shop.example';
const agent = PasskiAgent.generate();
const link = { agentLabel: 'scout', agentAddress: agent.address, credentialId: 'x', approvedAt: '2026-12-21T00:00:00.000Z' };

/** The real Passki check, called in process. */
function passki(human: 'yes' | 'no' | 'down' = 'yes') {
  const used = new Set<string>(), sent: any[] = [];
  const f = (async (url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return handleKyaVerifyPost(new Request(url, init), {
      resolvePublicKey: async () => ({ bound: true, pqAddress: agent.address }),
      consumeNonce: (k) => !used.has(k) && !!used.add(k),
      humanLink: async () => { if (human === 'down') throw new Error('down'); return human === 'yes' ? link : null; },
    });
  }) as unknown as typeof fetch;
  return { f, sent, opts: { origin, fetch: f } };
}
function signed(url = origin + '/buy?id=1', init: { method?: string; body?: string; headers?: Record<string, string> } = {}, at = url) {
  const method = init.method ?? 'GET';
  const s = signHttpRequestRfc9421(agent, { method, url, ...(init.body ? { body: init.body } : {}) }, { palias: 'scout.passki.eth' });
  return new Request(at, { method, ...(init.body ? { body: init.body } : {}), headers: { ...s.headers, ...init.headers } });
}

describe('@passki/verify', () => {
  test('ordinary visitors are answered locally', async () => {
    const f = (() => { throw new Error('must not be called'); }) as unknown as typeof fetch;
    expect(await verifyAgent(new Request(origin + '/', { headers: { cookie: 'a=b' } }), { origin, fetch: f })).toMatchObject({ signed: false, decision: 'none', human: false });
  });

  test('names a signed agent, once, and leaves the body readable', async () => {
    const p = passki(), req = signed(undefined, { method: 'POST', body: '{"id":1}' }), again = req.clone();
    expect(await verifyAgent(req, p.opts)).toMatchObject({ signed: true, decision: 'allow', name: 'scout.passki.eth', human: true });
    expect(await req.text()).toBe('{"id":1}');
    expect(await verifyAgent(again as Request, p.opts)).toMatchObject({ decision: 'deny', reason: 'replayed_nonce', name: null });
  });

  test('refuses edited requests and signatures made for another site', async () => {
    const p = passki();
    const s = signed(undefined, { method: 'POST', body: '{"id":1}' });
    expect((await verifyAgent(new Request(s.url, { method: 'POST', body: '{"id":2}', headers: s.headers }), p.opts)).decision).toBe('deny');
    // Captured by evil.example, then sent here with its Host header kept.
    expect((await verifyAgent(signed('https://evil.example/buy?id=1'), p.opts)).decision).toBe('deny');
  });

  test('never sends cookies or authorization, and ignores the agent’s own price', async () => {
    const p = passki();
    await verifyAgent(signed(undefined, { headers: { cookie: 'session=s3cret', authorization: 'Bearer s3cret', 'x-passki-amount-usd': '0.01', 'x-other': 's3cret' } }), p.opts);
    expect(JSON.stringify(p.sent)).not.toContain('s3cret');
    expect(p.sent[0].headers['x-passki-amount-usd']).toBeUndefined();
    const covers = new Request(origin, { headers: { signature: 'a=:AA==:', 'signature-input': 'a=("authorization");tag="web-bot-auth"', authorization: 'Bearer s3cret' } });
    expect(await verifyAgent(covers, p.opts)).toMatchObject({ decision: 'challenge', reason: 'signature_covers_other_header' });
    const picks = new Request(origin, { headers: { signature: 'a=:AA==:', 'signature-input': 'a=("cf-access-jwt-assertion");tag="web-bot-auth"', 'cf-access-jwt-assertion': 's3cret' } });
    expect((await verifyAgent(picks, p.opts)).reason).toBe('signature_covers_other_header');
    const param = new Request(origin, { headers: { signature: 'a=:AA==:', 'signature-input': 'a=("@authority");nonce="x-internal-token";tag="web-bot-auth"', 'x-internal-token': 's3cret' } });
    await verifyAgent(param, p.opts);
    expect(JSON.stringify(p.sent)).not.toContain('s3cret');
    expect((await verifyAgent(signed(undefined, { headers: { 'x-passki-amount-usd': '0.01' } }), { ...p.opts, amountUsd: 12, maxAutonomousUsd: 5 })).decision).toBe('step_up');
  });

  test('an outage or a strange answer never lets an agent in', async () => {
    const answers = [() => { throw new Error('offline'); }, () => new Response('<html>'), () => Response.json({ ok: false }, { status: 429 }), () => Response.json(null), () => Response.json({ decision: 'yes' })];
    for (const a of answers) {
      const f = (async () => a()) as unknown as typeof fetch;
      expect(await verifyAgent(signed(), { origin, fetch: f })).toMatchObject({ decision: 'challenge', reason: 'check_unavailable' });
      expect((await requireAgent(() => new Response('in'), { origin, fetch: f })(signed())).status).toBe(503);
    }
    expect(await verifyAgent(signed(undefined, { method: 'POST', body: 'x'.repeat(65 * 1024) }), passki().opts)).toMatchObject({ decision: 'challenge', reason: 'body_too_large' });
    const read = signed(undefined, { method: 'POST', body: 'x' }); await read.text();
    expect((await verifyAgent(read, passki().opts)).reason).toBe('body_already_read');
  });

  test('says when a signature could be reused, and strict refuses it', async () => {
    const answer = (codes: string[]) => (async () => Response.json({ decision: 'allow', posture: 'declared_web_bot_auth', agentUrl: 'https://bot.example', signals: codes.map((code) => ({ code })) })) as unknown as typeof fetch;
    const req = () => new Request(origin, { headers: { signature: 'a=:AA==:', 'signature-input': 'a=("@authority");tag="web-bot-auth"' } });
    for (const [codes, reusable] of [[['web_bot_auth_verified'], false], [['replay_not_checked'], true], [['signature_covers_host_only'], true]] as const) {
      const o = { origin, fetch: answer([...codes]) };
      expect(await verifyAgent(req(), o)).toMatchObject({ agentUrl: 'https://bot.example', reusable });
      expect((await requireAgent(() => new Response(), o)(req())).status).toBe(200);
      expect((await requireAgent(() => new Response(), { ...o, strict: true })(req())).status).toBe(reusable ? 403 : 200);
    }
    expect((await verifyAgent(signed(), passki().opts)).reusable).toBe(false);
  });

  test('a broken or stalled upload is refused, not thrown or waited on', async () => {
    const send = (start: (c: ReadableStreamDefaultController) => void) => {
      const s = signed(undefined, { method: 'POST', body: 'x' });
      return verifyAgent(new Request(s.url, { method: 'POST', headers: s.headers, body: new ReadableStream({ start }), duplex: 'half' } as RequestInit), { ...passki().opts, timeoutMs: 50 });
    };
    expect(await send((c) => c.error(new Error('aborted')))).toMatchObject({ decision: 'challenge', reason: 'body_unreadable' });
    expect(await send((c) => c.enqueue(new Uint8Array(1)))).toMatchObject({ decision: 'challenge', reason: 'body_unreadable' });
  });

  test('other kinds of signature are not sent to Passki', async () => {
    const p = passki();
    const other = new Request(origin, { headers: { signature: 'a=:AA==:', 'signature-input': 'a=("@authority");tag="something-else"' } });
    expect(await verifyAgent(other, p.opts)).toMatchObject({ decision: 'challenge', reason: 'unknown_signature' });
    expect(await verifyAgent(new Request(origin, { headers: { 'x-passki-agent': 'scout' } }), p.opts)).toMatchObject({ decision: 'deny', reason: 'missing_signature' });
    expect(p.sent).toHaveLength(0);
  });

  test('requireAgent lets in only what you asked for', async () => {
    const run = async (req: Request, human: 'yes' | 'no' | 'down', o = {}) => (await requireAgent((_r, a) => new Response(a.name ?? 'visitor'), { ...passki(human).opts, ...o })(req)).status;
    expect(await run(signed(), 'no')).toBe(200);
    expect(await run(signed(), 'yes', { human: true })).toBe(200);
    expect(await run(signed(), 'no', { human: true })).toBe(403);
    expect(await run(signed(), 'down', { human: true })).toBe(503);
    expect(await run(new Request(origin), 'yes')).toBe(401);
    expect(await run(new Request(origin), 'yes', { unsigned: 'allow' })).toBe(200);
    expect(await run(new Request(origin, { headers: { 'x-passki-agent': 'scout.passki.eth' } }), 'yes', { unsigned: 'allow' })).toBe(403);
  });

  test('your own address is required', async () => {
    for (const o of [undefined, '', 'shop.example', 'https://shop.example/path', 'ftp://shop.example']) {
      expect(() => requireAgent(() => new Response(), { origin: o as string })).toThrow('own address');
      expect(() => expressAgent({ origin: o as string })).toThrow('own address');
      await expect(verifyAgent(new Request(origin), { origin: o as string })).rejects.toThrow('own address');
    }
  });

  test('express', async () => {
    const run = async (r: Request, extra: object = {}) => {
      const req: any = { method: r.method, originalUrl: new URL(r.url).pathname + new URL(r.url).search, headers: Object.fromEntries(r.headers), ...extra };
      let out: any = null;
      const res: any = { status(s: number) { out = { status: s }; return res; }, set: () => res, json(b: unknown) { out.body = b; } };
      await expressAgent(passki().opts)(req, res, () => { out = { next: true, agent: req.agent }; });
      return out;
    };
    expect(await run(signed())).toMatchObject({ next: true, agent: { name: 'scout.passki.eth' } });
    const post = () => { const r = signed(undefined, { method: 'POST', body: '{"id":1}' }); r.headers.set('content-length', '8'); return r; };
    expect(await run(post(), { rawBody: Buffer.from('{"id":1}') })).toMatchObject({ next: true });
    expect(await run(post(), { body: { id: 1 } })).toMatchObject({ status: 401, body: { reason: 'raw_body_needed' } });
    expect(await run(post(), { rawBody: Buffer.from('{"id":9}') })).toMatchObject({ status: 403 });
  });

  test('hono', async () => {
    expect(() => honoAgent({ origin: '' })).toThrow('own address');
    const run = async (r: Request, extra: object = {}) => {
      const store = new Map<string, unknown>();
      let res: Response | null = null;
      const c: any = {
        req: { raw: r },
        set: (k: string, v: unknown) => store.set(k, v),
        get: (k: string) => store.get(k),
        json: (b: unknown, status = 200, headers: Record<string, string> = {}) => { res = Response.json(b, { status, headers }); return res; },
      };
      const out = await honoAgent({ ...passki().opts, ...extra })(c, async () => { res = Response.json({ ok: true, agent: store.get('agent') }); });
      return out ?? res;
    };
    const ok = await run(signed());
    expect(ok?.status).toBe(200);
    expect(await ok?.json()).toMatchObject({ ok: true, agent: { name: 'scout.passki.eth' } });
    expect((await run(new Request(origin)))?.status).toBe(401);
    expect((await run(new Request(origin), { unsigned: 'allow' }))?.status).toBe(200);
  });
});
