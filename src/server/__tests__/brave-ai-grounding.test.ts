import { describe, expect, test } from 'bun:test';
import {
  parseWebSearchOption,
  latestUserMessageText,
  resolveWebSearchQuery,
  readBraveSearchPaymentHeaders,
  injectGroundingMessage,
  buildGroundingBlock,
} from '../brave-ai-grounding.js';
import { handleChatCompletionsRequest, renderWeb4AiConsoleHtml } from '../web4-open-models.js';
import { handleOpenRouterDeepSeek, handlePaidChatCompletions } from '../openrouter-suipay.js';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, bytesToHex, encodeSuiPayProof, suiPayChallengeIdHash } from '../../suipay.js';
import { buildPasskiSuiPayChallenge, type SuiPayTxFacts } from '../suipay-verify.js';
import { PaymentTries } from '../payment-tries.js';
import { Database } from 'bun:sqlite';

const CHALLENGE = {
  x402Version: 2,
  error: 'Payment required',
  accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '5000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0xFFa76529d7e733C7671190b374819d8eDA2b9D04' }],
};
const b64 = (o: unknown) => btoa(JSON.stringify(o));

const LLM_CONTEXT = {
  grounding: {
    generic: [
      { url: 'https://brave.com/search/', title: 'Brave Search', snippets: ['Brave Search is an independent search engine.', 'It powers Leo.'] },
      { url: 'https://passki.xyz/ai', title: 'Passki AI', snippets: ['Open models for people and agents.'] },
    ],
  },
};

type Call = { url: string; headers: Record<string, string> };
function braveFetch(mode: 'ok' | '402' | '500' | 'throw', calls: Call[] = []) {
  return (async (url: any, init: any) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    calls.push({ url: String(url), headers });
    if (mode === 'throw') throw new Error('network down');
    if (mode === '402') return new Response('', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(CHALLENGE) } });
    if (mode === '500') return Response.json({ error: 'boom' }, { status: 500 });
    let host = '';
    try { host = new URL(String(url)).hostname; } catch { host = ''; }
    if (host === 'api.search.brave.com') {
      return Response.json({ web: { results: [{ url: 'https://brave.com/', title: 'Brave', description: 'The browser.' }] } });
    }
    return Response.json(LLM_CONTEXT);
  }) as typeof fetch;
}

function freeEnv(over: Record<string, unknown> = {}) {
  const seen: Array<Record<string, unknown>> = [];
  const env: any = {
    AI: { run: async (_m: string, payload: Record<string, unknown>) => { seen.push(payload); return { choices: [{ message: { content: 'Grounded answer [1]' } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }; } },
    PASSKI_AI_AGENT: {},
    ...over,
  };
  return { env, seen };
}
const agent = () => ({
  reserve: async (n: number) => ({ ok: true, usedToday: n }),
  settle: async (_r: number, c: number) => ({ usedToday: c }),
  refund: async () => {},
  usage: async () => ({}),
}) as any;
const freePost = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://passki.xyz/api/ai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9', ...headers }, body: JSON.stringify(body) });

describe('parseWebSearchOption', () => {
  test('true uses defaults: llm-context, count 5', () => {
    expect(parseWebSearchOption(true)).toEqual({ ok: true, option: { enabled: true, count: 5, mode: 'llm-context' } });
  });
  test('object with custom query/count/mode', () => {
    expect(parseWebSearchOption({ query: ' brave leo ', count: 3, mode: 'web' })).toEqual({ ok: true, option: { enabled: true, query: 'brave leo', count: 3, mode: 'web' } });
    expect(parseWebSearchOption({ enabled: true })).toEqual({ ok: true, option: { enabled: true, count: 5, mode: 'llm-context' } });
  });
  test('false, omitted, null, enabled:false mean no search', () => {
    for (const v of [undefined, null, false, { enabled: false }]) expect(parseWebSearchOption(v)).toEqual({ ok: true, option: null });
  });
  test('invalid values are rejected', () => {
    for (const v of ['yes', 1, [], { count: 0 }, { count: 21 }, { mode: 'news' }, { query: 5 }, { foo: 1 }]) expect(parseWebSearchOption(v).ok).toBe(false);
  });
  test('latest user message extraction handles strings and Brave Leo content parts', () => {
    const msgs = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: [{ type: 'text', text: 'latest question' }] },
    ];
    expect(latestUserMessageText(msgs)).toBe('latest question');
    const opt = (parseWebSearchOption(true) as any).option;
    expect(resolveWebSearchQuery(opt, { messages: msgs })).toBe('latest question');
    expect(resolveWebSearchQuery({ ...opt, query: 'custom' }, { messages: msgs })).toBe('custom');
    expect(resolveWebSearchQuery(opt, { prompt: 'from prompt' })).toBe('from prompt');
    expect(resolveWebSearchQuery(opt, { messages: [{ role: 'user', content: 'x'.repeat(900) }] }).length).toBe(400);
  });
  test('payment header: dedicated header wins; standard x402 only on free route', () => {
    const h = new Headers({ 'x-brave-search-payment': 'bravepay', 'payment-signature': 'aipay' });
    expect(readBraveSearchPaymentHeaders(h, { allowStandardX402Headers: false }).paymentSignature).toBe('bravepay');
    expect(readBraveSearchPaymentHeaders(new Headers({ 'payment-signature': 'aipay' }), { allowStandardX402Headers: false }).paymentSignature).toBeNull();
    expect(readBraveSearchPaymentHeaders(new Headers({ 'payment-signature': 'p' }), { allowStandardX402Headers: true }).paymentSignature).toBe('p');
    expect(readBraveSearchPaymentHeaders(new Headers({ 'x-payment': 'legacy' }), { allowStandardX402Headers: true }).legacyXPayment).toBe('legacy');
  });
  test('grounding block cites [n] Title (URL) and is injected before the latest user message', () => {
    const block = buildGroundingBlock('q', [{ title: 'T', url: 'https://t.example', snippet: 'S' }], Date.UTC(2026, 11, 23));
    expect(block).toContain('[1] T (https://t.example)');
    const out = injectGroundingMessage([{ role: 'system', content: 's' }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }], 'G');
    expect(out.map((m: any) => m.content)).toEqual(['s', 'a', 'b', 'G', 'c']);
  });
});

describe('free /api/ai/v1/chat/completions web_search', () => {
  test('grounded 200: injects system context, strips web_search upstream, returns citations + headers', async () => {
    const { env, seen } = freeEnv();
    const calls: Call[] = [];
    const res = await handleChatCompletionsRequest(
      freePost({ model: 'deepseek-v4.1-flash-1214', passki_tools: false, web_search: true, messages: [{ role: 'user', content: 'What is Brave Search?' }] }, { 'x-brave-search-payment': 'signed-brave' }),
      env, async () => [], async () => agent(), { braveSearchFetch: braveFetch('ok', calls) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-passki-web-search')).toBe('grounded');
    expect(res.headers.get('x-passki-web-search-count')).toBe('2');
    const j = await res.json() as any;
    expect(j.passki_web_search).toMatchObject({ grounded: true, query: 'What is Brave Search?', mode: 'llm-context', source: 'brave-x402' });
    expect(j.passki_web_search.sources[0]).toEqual({ title: 'Brave Search', url: 'https://brave.com/search/', snippet: 'Brave Search is an independent search engine. It powers Leo.' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('https://search.agent.s.brave.app/res/v1/llm/context?q=What+is+Brave+Search%3F');
    expect(calls[0].url).toContain('count=5');
    expect(calls[0].headers['payment-signature']).toBe('signed-brave');
    expect(seen).toHaveLength(1);
    expect(seen[0].web_search).toBeUndefined();
    const msgs = seen[0].messages as any[];
    const sys = msgs.find((m) => m.role === 'system' && String(m.content).includes('Brave Search for "What is Brave Search?"'));
    expect(sys).toBeDefined();
    expect(sys.content).toContain('[1] Brave Search (https://brave.com/search/)');
    expect(msgs.findIndex((m) => m === sys)).toBeLessThan(msgs.findIndex((m) => m.role === 'user'));
  });

  test('free route accepts PAYMENT-SIGNATURE as the Brave payment when X-Brave-Search-Payment is absent', async () => {
    const { env } = freeEnv();
    const calls: Call[] = [];
    const res = await handleChatCompletionsRequest(
      freePost({ passki_tools: false, web_search: { query: 'custom q', count: 2, mode: 'web' }, messages: [{ role: 'user', content: 'hi' }] }, { 'payment-signature': 'legacy-brave' }),
      env, async () => [], async () => agent(), { braveSearchFetch: braveFetch('ok', calls) },
    );
    expect(res.status).toBe(200);
    expect(calls[0].url).toContain('/res/v1/web/search?q=custom+q');
    expect(calls[0].headers['payment-signature']).toBe('legacy-brave');
    expect(((await res.json()) as any).passki_web_search.query).toBe('custom q');
  });

  test('streaming grounded response carries the web search headers', async () => {
    const env: any = {
      AI: { run: async () => new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }).body },
      PASSKI_AI_AGENT: {},
    };
    const res = await handleChatCompletionsRequest(
      freePost({ passki_tools: false, stream: true, web_search: true, messages: [{ role: 'user', content: 'news' }] }, { 'x-brave-search-payment': 'p' }),
      env, async () => [], async () => agent(), { braveSearchFetch: braveFetch('ok') },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-passki-web-search')).toBe('grounded');
    expect(res.headers.get('x-passki-web-search-count')).toBe('2');
  });

  test('keyless 402 passes Brave challenge through with X-Brave-Search-Payment hint, without calling the model or reserving quota', async () => {
    const { env, seen } = freeEnv();
    let reserved = 0;
    const res = await handleChatCompletionsRequest(
      freePost({ passki_tools: false, web_search: true, messages: [{ role: 'user', content: 'latest news' }] }),
      env, async () => null, async () => { reserved++; return agent(); }, { braveSearchFetch: braveFetch('402') },
    );
    expect(res.status).toBe(402);
    const j = await res.json() as any;
    expect(j.source).toBe('brave-x402');
    expect(j.query).toBe('latest news');
    expect(j.mode).toBe('llm-context');
    expect(j.challenge).toEqual(CHALLENGE);
    expect(j.paymentHeader).toBe('X-Brave-Search-Payment');
    expect(res.headers.get('payment-required')).toBe(b64(CHALLENGE));
    expect(seen).toHaveLength(0);
    expect(reserved).toBe(0);
  });

  test('BRAVE_SEARCH_API_KEY sponsors grounding automatically', async () => {
    const { env } = freeEnv({ BRAVE_SEARCH_API_KEY: 'sub-token' });
    const calls: Call[] = [];
    const res = await handleChatCompletionsRequest(
      freePost({ passki_tools: false, web_search: true, messages: [{ role: 'user', content: 'brave' }] }),
      env, async () => [], async () => agent(), { braveSearchFetch: braveFetch('ok', calls) },
    );
    expect(res.status).toBe(200);
    expect(calls[0].url).toStartWith('https://api.search.brave.com');
    expect(calls[0].headers['x-subscription-token']).toBe('sub-token');
    const j = await res.json() as any;
    expect(j.passki_web_search.source).toBe('brave-subscription');
    expect(j.passki_web_search.sources[0].title).toBe('Brave');
  });

  test('upstream Brave errors return 502 without calling the model', async () => {
    for (const mode of ['500', 'throw'] as const) {
      const { env, seen } = freeEnv();
      const res = await handleChatCompletionsRequest(
        freePost({ passki_tools: false, web_search: true, messages: [{ role: 'user', content: 'x' }] }),
        env, async () => [], async () => agent(), { braveSearchFetch: braveFetch(mode) },
      );
      expect(res.status).toBe(502);
      expect(((await res.json()) as any).error.type).toBe('web_search_upstream_error');
      expect(seen).toHaveLength(0);
    }
  });

  test('invalid web_search is a 400; omitted or false leaves responses unchanged', async () => {
    const { env } = freeEnv();
    const bad = await handleChatCompletionsRequest(freePost({ web_search: 'yes', messages: [{ role: 'user', content: 'x' }] }), env, async () => [], async () => agent());
    expect(bad.status).toBe(400);
    for (const ws of [undefined, false]) {
      const { env: e, seen } = freeEnv();
      const res = await handleChatCompletionsRequest(freePost({ passki_tools: false, ...(ws === undefined ? {} : { web_search: ws }), messages: [{ role: 'user', content: 'x' }] }), e, async () => [], async () => agent(), { braveSearchFetch: braveFetch('throw') });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-passki-web-search')).toBeNull();
      expect(((await res.json()) as any).passki_web_search).toBeUndefined();
      expect(seen).toHaveLength(1);
    }
  });

  test('/ai page has the Web Search toggle, curl snippet hook and sources styling', () => {
    const html = renderWeb4AiConsoleHtml();
    expect(html).toContain('id="ai-web-search"');
    expect(html).toContain('Web Search (Brave x402)');
    expect(html).toContain('id="ai-web-curl"');
    expect(html).toContain('/brave-pay#search');
    expect(html).toContain('passki_web_search');
  });
});

// ── Paid routes ──
const PAYTO = '0x' + '11'.repeat(32);
const PAYER = '0x' + '22'.repeat(32);
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const URL_ = 'https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214';
const RESOURCE = URL_;
const NOW = Date.UTC(2026, 11, 23, 12);
const USDC = SUIPAY_USDC['sui:mainnet'];


function ledger() {
  const db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const tries = new PaymentTries(((q: TemplateStringsArray, ...v: (string | number)[]) => { const s = db.query(q.join('?')); return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []); }) as never);
  const gaveBack: string[] = [];
  return { gaveBack, getLedger: async () => ({ begin: async (d: string, n: number) => tries.begin(d, n), finish: async (x: any, k: string) => tries.finish(x, k), giveBack: async (d: string, k: string) => { gaveBack.push(d); return tries.giveBack(d, k); } }) as never };
}

async function paidHeader() {
  const { offer } = await buildPasskiSuiPayChallenge({ resource: RESOURCE, description: 'x', amount: 5_000, payTo: PAYTO, now: NOW - 60_000 });
  return { header: encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }), challengeId: offer.challengeId };
}

async function makeTx(challengeId: string): Promise<SuiPayTxFacts> {
  const hashHex = bytesToHex(await suiPayChallengeIdHash(challengeId));
  return {
    digest: DIGEST, sender: PAYER, success: true, timestampMs: NOW - 30_000,
    balanceChanges: [{ owner: PAYTO, coinType: USDC, amount: 5_000n }],
    events: [{ packageId: SUIPAY_MAINNET_PACKAGE, module: 'spend_account', type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentMade`, sender: PAYER, json: { recipient: PAYTO, amount: '5000', challenge_id_hash: hashHex } }],
  } as any;
}

describe('paid OpenRouter routes web_search', () => {
  const env = { OPENROUTER_API_KEY: 'k', PASSKI_LICENSE_LEDGER: {} as never };

  test('unpaid request with web_search still gets the normal AI 402 first, and Brave is not called', async () => {
    let braveCalls = 0;
    const res = await handleOpenRouterDeepSeek(
      new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'hi', web_search: true }) }),
      env, { resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, ...ledger(), braveSearchFetch: (async () => { braveCalls++; return Response.json({}); }) as any },
    );
    expect(res.status).toBe(402);
    expect(res.headers.get('www-authenticate')).toBeTruthy();
    expect(braveCalls).toBe(0);
  });

  test('paid + grounded: search runs after payment, context injected, web_search stripped, citations returned', async () => {
    const { header, challengeId } = await paidHeader();
    const sent: any[] = [];
    const orFetch = (async (_u: any, init: any) => { sent.push(JSON.parse(String(init.body))); return Response.json({ id: 'g', model: 'deepseek/deepseek-v4.1-flash-1214', choices: [{ message: { content: 'ok [1]' } }] }); }) as typeof fetch;
    const calls: Call[] = [];
    const res = await handleOpenRouterDeepSeek(
      new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json', authorization: header, 'x-brave-search-payment': 'brave-sig' }, body: JSON.stringify({ prompt: 'What is Brave Search?', web_search: true }) }),
      env, { resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, ...ledger(), fetchSuiPayTx: async () => makeTx(challengeId), fetch: orFetch, braveSearchFetch: braveFetch('ok', calls) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-passki-web-search')).toBe('grounded');
    const j = await res.json() as any;
    expect(j.passki_web_search.sources).toHaveLength(2);
    expect(j.paid.txDigest).toBe(DIGEST);
    expect(calls[0].headers['payment-signature']).toBe('brave-sig');
    expect(sent[0].web_search).toBeUndefined();
    expect(JSON.stringify(sent[0].messages)).toContain('[1] Brave Search (https://brave.com/search/)');
  });

  test('paid route never treats the AI PAYMENT-SIGNATURE as a Brave payment; Brave 402 refunds the AI payment', async () => {
    const { header, challengeId } = await paidHeader();
    let orCalls = 0;
    const orFetch = (async () => { orCalls++; return Response.json({}); }) as typeof fetch;
    const l = ledger();
    const calls: Call[] = [];
    const res = await handleOpenRouterDeepSeek(
      new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json', authorization: header }, body: JSON.stringify({ prompt: 'hi', web_search: true }) }),
      env, { resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, ...l, fetchSuiPayTx: async () => makeTx(challengeId), fetch: orFetch, braveSearchFetch: braveFetch('402', calls) },
    );
    expect(res.status).toBe(402);
    const j = await res.json() as any;
    expect(j.source).toBe('brave-x402');
    expect(j.paymentHeader).toBe('X-Brave-Search-Payment');
    expect(j.aiPayment).toContain('not used');
    expect(calls[0].headers['payment-signature']).toBeUndefined();
    expect(orCalls).toBe(0);
    expect(l.gaveBack).toHaveLength(1);
  });

  test('paid switcher rejects nothing: web_search is an accepted field (unpaid still gets the AI 402)', async () => {
    const res = await handlePaidChatCompletions(
      new Request('https://passki.xyz/api/ai/v1/openrouter/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214', prompt: 'hi', web_search: true }) }),
      env, { resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, ...ledger(), braveSearchFetch: braveFetch('throw') },
    );
    expect(res.status).toBe(402);
    expect(res.headers.get('www-authenticate')).toBeTruthy();
  });
});
