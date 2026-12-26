import { Database } from 'bun:sqlite';
import { MAX_TRIES, PaymentTries, TRY_MS } from '../payment-tries.js';
import { describe, expect, test } from 'bun:test';
import {
  SUIPAY_MAINNET_PACKAGE,
  SUIPAY_USDC,
  bytesToHex,
  decodeSuiPayChallenge,
  encodeSuiPayProof,
  suiPayChallengeIdHash,
} from '../../suipay.js';
import { buildPasskiSuiPayChallenge, type SuiPayTxFacts } from '../suipay-verify.js';
import {
  CLOUDFLARE_DEEPSEEK_MODEL,
  DEEPSEEK_IDENTITY,
  DEEPSEEK_V41_FLASH_MODEL,
  OPENROUTER_CHAT_URL,
  OPENROUTER_PRICE_USDC_MICROS,
  OPENROUTER_ROUTE_PATH,
  handleOpenRouterDeepSeek,
  handleOpenRouterTerms,
  handlePaidChatCompletions,
  handlePaidModelTerms,
  resolvePaidModel,
} from '../openrouter-suipay.js';
import { handleModelsRequest } from '../web4-open-models.js';
import { withAiBoundaryKya } from '../ai-boundary-kya.js';

const PAYER = '0x' + 'aa'.repeat(32);
const PAYTO = '0x' + 'c1'.repeat(32);
const USDC = SUIPAY_USDC['sui:mainnet'];
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const NOW = Date.UTC(2026, 11, 21, 13, 0, 0);
const URL_ = 'https://passki.xyz' + OPENROUTER_ROUTE_PATH;
const RESOURCE = URL_;

function ledger() {
  const db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const tries = new PaymentTries(((q: TemplateStringsArray, ...v: (string | number)[]) => { const s = db.query(q.join('?')); return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []); }) as never);
  return { tries, sold: () => db.query('SELECT digest FROM licenses').all().length, getLedger: async () => ({ begin: async (d: string, n: number) => tries.begin(d, n), finish: async (x: any, k: string) => tries.finish(x, k), giveBack: async (d: string, k: string) => tries.giveBack(d, k) }) as never };
}

async function makeTx(challengeId: string, over: Partial<SuiPayTxFacts> = {}): Promise<SuiPayTxFacts> {
  const hashHex = bytesToHex(await suiPayChallengeIdHash(challengeId));
  return {
    digest: DIGEST, sender: PAYER, success: true, timestampMs: NOW - 30_000,
    balanceChanges: [{ owner: PAYTO, coinType: USDC, amount: 5_000n }],
    events: [{ packageId: SUIPAY_MAINNET_PACKAGE, module: 'spend_account', type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentMade`, sender: PAYER, json: { recipient: PAYTO, amount: '5000', challenge_id_hash: hashHex } }],
    ...over,
  };
}

async function paidHeader(resource = RESOURCE) {
  const { offer } = await buildPasskiSuiPayChallenge({ resource, description: 'x', amount: OPENROUTER_PRICE_USDC_MICROS, payTo: PAYTO, now: NOW - 60_000 });
  return { offer, header: encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }), challengeId: offer.challengeId };
}

const env = { OPENROUTER_API_KEY: 'test-key-not-real', PASSKI_LICENSE_LEDGER: {} as never };
const baseDeps = (over: Record<string, unknown> = {}) => ({ resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, ...over });
const post = (body: unknown, headers: Record<string, string> = {}) => new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('OpenRouter DeepSeek V4.1 Flash SuiPay route', () => {
  test('unpaid POST gets a 402 SuiPay offer for $0.005 USDC to the payout address', async () => {
    const res = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }), env, baseDeps(ledger()));
    expect(res.status).toBe(402);
    const offer = decodeSuiPayChallenge(res.headers.get('www-authenticate'));
    expect(offer?.amount).toBe('5000');
    expect(offer?.payTo).toBe(PAYTO);
    expect(offer?.resource).toBe(RESOURCE);
    expect((await res.json() as any).model).toBe(DEEPSEEK_V41_FLASH_MODEL);
  });

  test('paid POST verifies, claims once, calls OpenRouter with the fixed model, returns model + usage', async () => {
    const { header, challengeId } = await paidHeader();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: any, init: any) => { calls.push({ url: String(url), init }); return Response.json({ id: 'gen-1', model: 'deepseek/deepseek-v4.1-flash-1214', provider: 'DeepSeek', choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }); }) as typeof fetch;
    const l = ledger();
    const deps = baseDeps({ ...l, fetchSuiPayTx: async () => makeTx(challengeId), fetch: fakeFetch });
    const res = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), env, deps);
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(j.model).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(j.completion).toBe('hello');
    expect(j.usage.prompt_tokens).toBe(3);
    expect(j.paid.txDigest).toBe(DIGEST);
    expect(j.paid.payer).toBe(PAYER);
    expect(res.headers.get('payment-receipt')).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(OPENROUTER_CHAT_URL);
    const sent = JSON.parse(String(calls[0].init.body));
    expect(sent.model).toBe(DEEPSEEK_V41_FLASH_MODEL);
    expect(sent.messages).toEqual([{ role: 'system', content: DEEPSEEK_IDENTITY }, { role: 'user', content: 'hi' }]);
    expect(JSON.stringify(j)).not.toContain('test-key-not-real');

    const replay = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), env, deps);
    expect(replay.status).toBe(409);
    expect(calls).toHaveLength(1);
  });

  test('underpayment is refused and OpenRouter is not called', async () => {
    const { header, challengeId } = await paidHeader();
    let called = 0;
    const res = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), env, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId, { balanceChanges: [{ owner: PAYTO, coinType: USDC, amount: 4_999n }] }), fetch: (async () => { called++; return Response.json({}); }) as any }));
    expect(res.status).toBe(402);
    expect(called).toBe(0);
  });

  test('payment made for another page is refused, even without naming the page', async () => {
    const { offer, challengeId } = await paidHeader('https://passki.xyz/api/license/brando/ep-1-notes');
    for (const o of [offer, { ...offer, resource: RESOURCE }, { ...offer, resource: '' }]) {
      const res = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: encodeSuiPayProof({ offer: o, payer: PAYER, txDigest: DIGEST }) }), env, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId) }));
      expect(res.status).toBe(402);
    }
  });

  test('with neither Cloudflare AI nor an OpenRouter key the route answers 503 and issues no payable challenge', async () => {
    const res = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }), { PASSKI_LICENSE_LEDGER: {} as never }, baseDeps(ledger()));
    expect(res.status).toBe(503);
    expect(res.headers.get('www-authenticate')).toBeNull();
  });

  test('rejects bad bodies before charging', async () => {
    for (const b of ['not json', {}, { prompt: '' }, { prompt: 'a', messages: [] }, { prompt: 'a', model: 'other' }, { messages: [{ role: 'tool', content: 'x' }] }]) {
      const res = await handleOpenRouterDeepSeek(post(b), env, baseDeps(ledger()));
      expect(res.status).toBe(400);
    }
  });

  test('upstream failure after payment returns 502 with the tx digest', async () => {
    const { header, challengeId } = await paidHeader();
    const res = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), env, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId), fetch: (async () => new Response('nope', { status: 500 })) as any }));
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).payment.txDigest).toBe(DIGEST);
  });

  test('a failed call hands the payment back, and it then buys exactly one answer', async () => {
    const { header, challengeId } = await paidHeader();
    const l = ledger(), health = { ok: true, until: NOW + 1 };
    let now = NOW, status = 402, calls = 0;
    const answer = { model: DEEPSEEK_V41_FLASH_MODEL, choices: [{ message: { content: 'hello' } }] };
    const f = (async (url: unknown) => {
      calls++;
      if (String(url).includes('/api/v1/key')) {
        return status === 200 ? Response.json({ data: { limit_remaining: null, is_free_tier: false } }) : new Response('no credit', { status: 402 });
      }
      return status === 200 ? Response.json(answer) : Response.json({}, { status });
    }) as any;
    const go = () => handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), env, baseDeps({ ...l, health, now: () => now, fetch: f, fetchSuiPayTx: async () => makeTx(challengeId) }));
    const failed = await go();
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as any).payment).toEqual({ txDigest: DIGEST, reusable: true });
    // Still no credit: refused without touching the payment, and without asking OpenRouter every time.
    expect((await go()).status).toBe(503); expect(calls).toBe(2);
    expect((await go()).status).toBe(503); expect(calls).toBe(2);
    now += 61_000; expect((await go()).status).toBe(503); expect(calls).toBe(3);
    expect(l.sold()).toBe(0);
    // Hours later it works again.
    now += 5 * 3_600_000; status = 200;
    expect((await go()).status).toBe(200);
    expect((await go()).status).toBe(409);
    expect(l.sold()).toBe(1);
    now += 24 * 3_600_000;
    expect((await go()).status).toBe(402); // too old
  });

  test('nobody is asked to pay while OpenRouter refuses calls, and one check covers the next minute', async () => {
    let calls = 0;
    const health = { ok: false, until: 0 };
    const deps = baseDeps({ ...ledger(), health, fetch: (async () => { calls++; return new Response('no credit', { status: 402 }); }) as any });
    const all: Response[] = [];
    for (let i = 0; i < 10; i++) all.push(await handleOpenRouterDeepSeek(post({ prompt: 'hi' }), env, deps));
    for (const r of all) { expect(r.status).toBe(503); expect(r.headers.get('www-authenticate')).toBeNull(); }
    expect(calls).toBe(1);
    expect(((await (await handleOpenRouterTerms(env, 'https://passki.xyz', deps)).json()) as any).available).toBe(false);
  });

  test('one prompt that fails cannot close the route for everyone', async () => {
    const { header, challengeId } = await paidHeader();
    for (const bad of [() => new Response('', { status: 403 }), () => new Response('', { status: 429 }), () => Response.json({ error: { message: 'moderated' } }), () => { throw new Error('timeout'); }]) {
      const health = { ok: true, until: NOW + 600_000 };
      const deps = baseDeps({ ...ledger(), health, fetchSuiPayTx: async () => makeTx(challengeId), fetch: (async (url: string, i: RequestInit) => (String(url).includes('/api/v1/key') ? Response.json({ data: { limit_remaining: null, is_free_tier: false } }) : String(i?.body ?? '').includes('Say OK') ? Response.json({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }) : bad())) as any });
      expect((await handleOpenRouterDeepSeek(post({ prompt: 'odd' }, { authorization: header }), env, deps)).status).toBe(502);
      expect((await handleOpenRouterDeepSeek(post({ prompt: 'hi' }), env, deps)).status).toBe(402); // still selling
    }
  });

  test('a burst when the last check expires makes one new check', async () => {
    let calls = 0;
    const deps = baseDeps({ ...ledger(), health: { ok: true, until: NOW - 1 }, fetch: (async () => { calls++; await Bun.sleep(5); return Response.json({ data: { limit_remaining: null, is_free_tier: false } }); }) as any });
    const all = await Promise.all(Array.from({ length: 20 }, () => handleOpenRouterDeepSeek(post({ prompt: 'hi' }), env, deps)));
    expect(all.map((r) => r.status)).toEqual(Array(20).fill(402));
    expect(calls).toBe(1);
  });

  test('a payment sent twice at once buys one answer, and one cut off midway frees itself', async () => {
    const { header, challengeId } = await paidHeader(), l = ledger();
    let calls = 0;
    const deps = baseDeps({ ...l, fetchSuiPayTx: async () => makeTx(challengeId), fetch: (async () => { calls++; await Bun.sleep(5); return Response.json({ choices: [{ message: { content: 'hello' } }] }); }) as any });
    const all = await Promise.all(Array.from({ length: 5 }, () => handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), env, deps)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(calls).toBe(1); expect(l.sold()).toBe(1);

    const { tries } = ledger(), receipt = { digest: 'd', createdAt: 0 } as never;
    const first = tries.begin('d', 0) as { token: string };
    expect(tries.begin('d', TRY_MS - 1)).toEqual({ state: 'busy' });
    const second = tries.begin('d', TRY_MS) as { token: string };
    tries.giveBack('d', first.token); // too late: it must not free the second try
    expect(tries.begin('d', TRY_MS + 1)).toEqual({ state: 'busy' });
    expect(tries.finish(receipt, first.token)).toEqual({ ok: false });
    expect(tries.finish(receipt, second.token)).toEqual({ ok: true });
    expect(tries.begin('d', 1e9)).toEqual({ state: 'used' });
    for (let i = 0; i < MAX_TRIES; i++) tries.giveBack('e', (tries.begin('e', i) as { token: string }).token);
    expect(tries.begin('e', 99)).toEqual({ state: 'too_many' });
  });

  describe('on Cloudflare, with OpenRouter as the backup', () => {
    const reply = (content: string) => ({ model: 'm', choices: [{ message: { content, reasoning: 'thinking' }, finish_reason: 'stop' }] });
    const buy = async (run: () => Promise<unknown>, openrouter?: () => Response, key = true) => {
      const { header, challengeId } = await paidHeader(), l = ledger(), models: string[] = [];
      let backup = 0;
      const e = { ...env, OPENROUTER_API_KEY: key ? 'test-key-not-real' : undefined, AI: { run: async (m: string) => { models.push(m); return run(); } } };
      const res = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), e, baseDeps({ ...l, health: { ok: true, until: NOW + 600_000 }, fetchSuiPayTx: async () => makeTx(challengeId), fetch: (async () => { backup++; return openrouter?.() ?? new Response('', { status: 402 }); }) as any }));
      return { status: res.status, body: await res.json() as any, models, backup, sold: l.sold() };
    };
    test('Cloudflare answers and OpenRouter is never asked, key or no key', async () => {
      for (const key of [true, false]) {
        const r = await buy(async () => reply('hello'), undefined, key);
        expect([r.status, r.body.completion, r.body.provider, r.backup, r.sold]).toEqual([200, 'hello', 'cloudflare', 0, 1]);
        expect(r.models).toEqual([CLOUDFLARE_DEEPSEEK_MODEL]);
      }
    });
    test('the model is told which model it is, ahead of the caller\'s own messages', async () => {
      const { header, challengeId } = await paidHeader(), mine = [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hi' }];
      let sent: unknown;
      const e = { ...env, AI: { run: async (_: string, i: { messages: unknown }) => { sent = i.messages; return reply('hello'); } } };
      await handleOpenRouterDeepSeek(post({ messages: mine }, { authorization: header }), e, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId) }));
      expect(sent).toEqual([{ role: 'system', content: DEEPSEEK_IDENTITY }, ...mine]);
    });
    test('multi-turn assistant reasoning_content is preserved on Cloudflare and returned to the caller', async () => {
      const { header, challengeId } = await paidHeader();
      const mine = [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello', reasoning_content: 'first thought' },
        { role: 'user', content: 'again' },
      ];
      let sent: unknown;
      const e = { ...env, AI: { run: async (_: string, i: { messages: unknown }) => { sent = i.messages; return { model: 'm', choices: [{ message: { content: 'ok', reasoning_content: 'second thought' }, finish_reason: 'stop' }] }; } } };
      const res = await handleOpenRouterDeepSeek(post({ messages: mine }, { authorization: header }), e, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId) }));
      expect(res.status).toBe(200);
      expect(sent).toEqual([{ role: 'system', content: DEEPSEEK_IDENTITY }, ...mine]);
      const body = await res.json() as any;
      expect(body.reasoning).toBe('second thought');
      expect(body.reasoning_content).toBe('second thought');
    });
    test('assistant reasoning without reasoning_content is normalized before Cloudflare and OpenRouter', async () => {
      const { header, challengeId } = await paidHeader();
      const mine = [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello', reasoning: 'from reasoning field' },
        { role: 'user', content: 'again' },
      ];
      const expected = [
        { role: 'system', content: DEEPSEEK_IDENTITY },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello', reasoning_content: 'from reasoning field' },
        { role: 'user', content: 'again' },
      ];
      let cfSent: unknown;
      const cfEnv = { ...env, AI: { run: async (_: string, i: { messages: unknown }) => { cfSent = i.messages; return reply('hello'); } } };
      const cfRes = await handleOpenRouterDeepSeek(post({ messages: mine }, { authorization: header }), cfEnv, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId) }));
      expect(cfRes.status).toBe(200);
      expect(cfSent).toEqual(expected);

      const { header: header2, challengeId: challengeId2 } = await paidHeader();
      let orSent: unknown;
      const orEnv = { ...env, AI: { run: async () => { throw new Error('capacity'); } } };
      const fakeFetch = (async (_url: unknown, init: RequestInit) => {
        orSent = JSON.parse(String(init.body)).messages;
        return Response.json({ model: DEEPSEEK_V41_FLASH_MODEL, choices: [{ message: { content: 'from backup', reasoning: 'backup thought' }, finish_reason: 'stop' }] });
      }) as typeof fetch;
      const orRes = await handleOpenRouterDeepSeek(post({ messages: mine }, { authorization: header2 }), orEnv, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId2), fetch: fakeFetch }));
      expect(orRes.status).toBe(200);
      expect(orSent).toEqual(expected);
      const orBody = await orRes.json() as any;
      expect(orBody.reasoning).toBe('backup thought');
      expect(orBody.reasoning_content).toBe('backup thought');
    });
    test('paid DeepSeek forwards caller-supplied tools and tool_choice to Cloudflare and OpenRouter', async () => {
      const tools = [{ type: 'function', function: { name: 'lookup_order', parameters: { type: 'object', properties: { order_id: { type: 'string' } } } } }];
      const body = { messages: [{ role: 'user', content: 'Where is order A1234?' }], tools, tool_choice: 'auto' };

      const { header, challengeId } = await paidHeader();
      let cfInput: Record<string, unknown> | undefined;
      const cfEnv = { ...env, AI: { run: async (_: string, i: Record<string, unknown>) => { cfInput = i; return reply('on cloudflare'); } } };
      const cfRes = await handleOpenRouterDeepSeek(post(body, { authorization: header }), cfEnv, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId) }));
      expect(cfRes.status).toBe(200);
      expect(cfInput?.tools).toEqual(tools);
      expect(cfInput?.tool_choice).toBe('auto');

      const { header: header2, challengeId: challengeId2 } = await paidHeader();
      let orBody: Record<string, unknown> | undefined;
      const orEnv = { ...env, AI: { run: async () => { throw new Error('capacity'); } } };
      const fakeFetch = (async (_url: unknown, init: RequestInit) => {
        orBody = JSON.parse(String(init.body));
        return Response.json({ model: DEEPSEEK_V41_FLASH_MODEL, choices: [{ message: { content: 'from backup' }, finish_reason: 'stop' }] });
      }) as typeof fetch;
      const orRes = await handleOpenRouterDeepSeek(post(body, { authorization: header2 }), orEnv, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId2), fetch: fakeFetch }));
      expect(orRes.status).toBe(200);
      expect(orBody?.tools).toEqual(tools);
      expect(orBody?.tool_choice).toBe('auto');
    });
    test('paid DeepSeek preserves tool_calls and role tool messages, and returns model tool_calls', async () => {
      const toolCalls = [{ id: 'c1', type: 'function', function: { name: 'lookup_order', arguments: '{"order_id":"A1234"}' } }];
      const mine = [
        { role: 'user', content: 'Where is order A1234?' },
        { role: 'assistant', content: '', reasoning_content: 'need lookup', tool_calls: toolCalls },
        { role: 'tool', content: '{"status":"shipped"}', tool_call_id: 'c1', name: 'lookup_order' },
      ];
      const { header, challengeId } = await paidHeader();
      let sent: unknown;
      const e = {
        ...env,
        AI: {
          run: async (_: string, i: { messages: unknown }) => {
            sent = i.messages;
            return { model: 'm', choices: [{ message: { content: '', reasoning_content: 'calling again', tool_calls: toolCalls }, finish_reason: 'tool_calls' }] };
          },
        },
      };
      const res = await handleOpenRouterDeepSeek(post({ messages: mine, tools: [{ type: 'function', function: { name: 'lookup_order' } }] }, { authorization: header }), e, baseDeps({ ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId) }));
      expect(res.status).toBe(200);
      expect(sent).toEqual([
        { role: 'system', content: DEEPSEEK_IDENTITY },
        { role: 'user', content: 'Where is order A1234?' },
        { role: 'assistant', content: '', reasoning_content: 'need lookup', tool_calls: toolCalls },
        { role: 'tool', content: '{"status":"shipped"}', tool_call_id: 'c1', name: 'lookup_order' },
      ]);
      const body = await res.json() as any;
      expect(body.tool_calls).toEqual(toolCalls);
      expect(body.finishReason).toBe('tool_calls');
    });
    test('if Cloudflare fails, OpenRouter answers', async () => {
      const r = await buy(async () => { throw new Error('capacity'); }, () => Response.json(reply('from backup')));
      expect([r.status, r.body.completion, r.body.provider, r.sold]).toEqual([200, 'from backup', 'openrouter', 1]);
    });
    test('a blank answer hands the payment back once, asks nobody else, and is delivered the second time', async () => {
      for (const blank of ['', '  \n', null, ['x']]) {
        const { header, challengeId } = await paidHeader(), l = ledger();
        let runs = 0, backup = 0;
        const e = { ...env, AI: { run: async () => { runs++; return reply(blank as string); } } };
        const go = () => handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), e, baseDeps({ ...l, health: { ok: true, until: Infinity }, fetchSuiPayTx: async () => makeTx(challengeId), fetch: (async () => { backup++; return new Response(''); }) as any }));
        const first = await go();
        expect([first.status, ((await first.json()) as any).payment.reusable, l.sold()]).toEqual([502, true, 0]);
        const before = runs, second = await go();
        expect([second.status, ((await second.json()) as any).reasoning, l.sold()]).toEqual([200, 'thinking', 1]);
        for (let i = 0; i < 5; i++) expect((await go()).status).toBe(409);
        expect(runs - before).toBeLessThanOrEqual(2); // the answer, and at most one check
        expect(backup).toBe(0);
      }
    });
  });

  test('if the payment cannot be handed back, the caller is not told it can be reused', async () => {
    const { header, challengeId } = await paidHeader();
    const res = await handleOpenRouterDeepSeek(post({ prompt: 'hi' }, { authorization: header }), env, baseDeps({ getLedger: async () => ({ begin: async () => ({ state: 'go', token: 't' }), giveBack: async () => { throw new Error('down'); } }), fetchSuiPayTx: async () => makeTx(challengeId), fetch: (async () => new Response('', { status: 500 })) as any }));
    expect(((await res.json()) as any).payment.reusable).toBe(false);
  });

  test('models catalog lists the paid route', async () => {
    const j = await handleModelsRequest().json() as any;
    expect(j.paid[0].passki.upstreamModel).toBe(CLOUDFLARE_DEEPSEEK_MODEL);
    expect(j.paid[0].passki.pricing.priceUsdFormatted).toBe('$0.005');
    const t = await (await handleOpenRouterTerms({}, 'https://passki.xyz')).json() as any;
    expect(t.available).toBe(false);
  });

  test('KYA boundary adds headers and strict mode refuses unsigned callers', async () => {
    const deps = { kya: { resolvePublicKey: async () => null }, resolveName: async () => [] };
    const ok = await withAiBoundaryKya(new Request(URL_), deps, async () => handleOpenRouterTerms(env, 'https://passki.xyz', baseDeps()));
    expect(ok.headers.get('x-passki-kya-decision')).toBeTruthy();
    const strict = await withAiBoundaryKya(new Request(URL_, { headers: { 'x-passki-require-kya': 'strict' } }), deps, async () => handleOpenRouterTerms(env, 'https://passki.xyz', baseDeps()));
    expect(strict.status).toBe(401);
  });
});

const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key';
const SWITCHER = 'https://passki.xyz/api/ai/v1/openrouter/chat/completions';
const keyEnv = { OPENROUTER_API_KEY: 'test-key-not-real', PASSKI_LICENSE_LEDGER: {} as never };
const unpaidClaude = () => new Request(SWITCHER, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-sonnet-5.6', prompt: 'hi' }) });
const keyBody = (limit_remaining: number | null) => ({ data: { limit_remaining, is_free_tier: false } });

describe('OpenRouter GET /api/v1/key preflight', () => {
  /** OpenRouter with a healthy key; `chat` is what the model itself answers. */
  const openRouter = (chat: () => Response | Promise<Response>, remaining: number | null = null) => {
    const calls: Array<{ url: string; body: any; auth: string }> = [];
    const fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null, auth: String((init?.headers as Record<string, string>).authorization) });
      return String(url) === OPENROUTER_KEY_URL ? Response.json(keyBody(remaining)) : chat();
    }) as typeof globalThis.fetch;
    return { calls, fetch };
  };
  const answers = () => Response.json({ choices: [{ message: { content: 'OK' } }] });

  test('a good key and a short answer from the model itself make it ready, and one check covers the next buyers', async () => {
    for (const remaining of [null, 5.0]) {
      const or = openRouter(answers, remaining);
      const deps = baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: or.fetch });
      const res = await handlePaidChatCompletions(unpaidClaude(), keyEnv, deps);
      expect(res.status).toBe(402);
      expect(res.headers.get('www-authenticate')).toBeTruthy();
      expect((await handlePaidChatCompletions(unpaidClaude(), keyEnv, deps)).status).toBe(402);
      expect(or.calls.map((c) => c.url)).toEqual([OPENROUTER_KEY_URL, OPENROUTER_CHAT_URL]);
      expect(or.calls.every((c) => c.auth === 'Bearer test-key-not-real')).toBe(true);
      // The same output limit as a sold call: OpenRouter refuses calls the balance can't cover.
      expect(or.calls[1]!.body).toMatchObject({ model: 'anthropic/claude-sonnet-5.6', max_tokens: 4096 });
    }
  });

  test('a good key on an account that cannot pay for the model sells nothing, and the reason is logged without the key', async () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };
    try {
      const or = openRouter(() => Response.json({ error: { code: 402, message: 'Insufficient credits' } }, { status: 402 }));
      const res = await handlePaidChatCompletions(unpaidClaude(), keyEnv, baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: or.fetch }));
      expect(res.status).toBe(503);
      expect(res.headers.get('www-authenticate')).toBeNull();
      expect(res.headers.get('payment-required')).toBeNull();
      expect(warns.join('\n')).toMatch(/anthropic\/claude-sonnet-5\.6.*402.*Insufficient credits/);
      expect(warns.join('\n')).not.toContain('test-key-not-real');
    } finally { console.warn = orig; }
  });

  test('a reply with no answer in it is not ready', async () => {
    const or = openRouter(() => Response.json({ error: { message: 'Provider returned error' } }));
    const res = await handlePaidChatCompletions(unpaidClaude(), keyEnv, baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: or.fetch }));
    expect(res.status).toBe(503);
  });

  test('a rush of first visitors makes one paid check, not one each', async () => {
    const or = openRouter(async () => { await Bun.sleep(5); return answers(); });
    const deps = baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: or.fetch });
    const all = await Promise.all(Array.from({ length: 20 }, () => handlePaidChatCompletions(unpaidClaude(), keyEnv, deps)));
    expect(all.map((r) => r.status)).toEqual(Array(20).fill(402));
    expect(or.calls.filter((c) => c.url === OPENROUTER_CHAT_URL)).toHaveLength(1);
  });

  test('a model that is only slow is still sold', async () => {
    const or = openRouter(() => { throw new DOMException('slow', 'TimeoutError'); });
    const res = await handlePaidChatCompletions(unpaidClaude(), keyEnv, baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: or.fetch }));
    expect(res.status).toBe(402);
  });

  test('limit_remaining: 0 is not ready, so buyers are never offered a payable challenge', async () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };
    try {
      const fakeFetch = (async () => Response.json(keyBody(0))) as typeof fetch;
      const res = await handlePaidChatCompletions(unpaidClaude(), keyEnv, baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: fakeFetch }));
      expect(res.status).toBe(503);
      expect(res.headers.get('www-authenticate')).toBeNull();
      expect(warns.join('\n')).toMatch(/limit_remaining/);
      expect(warns.join('\n')).not.toContain('test-key-not-real');
    } finally {
      console.warn = orig;
    }
  });

  test('HTTP 401 is not ready, and the warning names the status without the API key', async () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };
    try {
      const fakeFetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
      const spec = resolvePaidModel('claude-sonnet-5.6')!;
      const terms = await handlePaidModelTerms(keyEnv, 'https://passki.xyz', spec, { fetch: fakeFetch, now: () => NOW, health: { ok: false, until: 0 } });
      expect(((await terms.json()) as { available: boolean }).available).toBe(false);
      const res = await handlePaidChatCompletions(unpaidClaude(), keyEnv, baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: fakeFetch }));
      expect(res.status).toBe(503);
      expect(res.headers.get('www-authenticate')).toBeNull();
      expect(warns.join('\n')).toMatch(/401/);
      expect(warns.join('\n')).not.toContain('test-key-not-real');
    } finally {
      console.warn = orig;
    }
  });

  test('Cloudflare-primary models keep the Cloudflare probe, and fall back to the OpenRouter key check', async () => {
    const unpaid = () => new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'hi' }) });
    let cfRuns = 0, keyCalls = 0, chatCalls = 0;
    const cfEnv = {
      ...keyEnv,
      AI: { run: async () => { cfRuns++; return { choices: [{ message: { content: 'OK' } }] }; } },
    };
    const fetchKey = (async (url: unknown) => {
      if (String(url) === OPENROUTER_KEY_URL) { keyCalls++; return Response.json(keyBody(null)); }
      chatCalls++;
      return Response.json({ choices: [{ message: { content: 'nope' } }] });
    }) as typeof fetch;
    const ready = await handleOpenRouterDeepSeek(unpaid(), cfEnv, baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: fetchKey }));
    expect(ready.status).toBe(402);
    expect(cfRuns).toBe(1);
    expect(keyCalls).toBe(0);
    expect(chatCalls).toBe(0);

    cfRuns = 0;
    const downEnv = {
      ...keyEnv,
      AI: { run: async () => { cfRuns++; throw new Error('capacity'); } },
    };
    const fallback = await handleOpenRouterDeepSeek(unpaid(), downEnv, baseDeps({ ...ledger(), health: { ok: false, until: 0 }, fetch: fetchKey }));
    expect(fallback.status).toBe(402);
    expect(cfRuns).toBe(1);
    expect(keyCalls).toBe(1);
    expect(chatCalls).toBe(0);
  });
});
