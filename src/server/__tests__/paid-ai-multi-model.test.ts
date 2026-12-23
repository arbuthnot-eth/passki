import { Database } from 'bun:sqlite';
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
import { PaymentTries } from '../payment-tries.js';
import {
  CLOUDFLARE_DEEPSEEK_MODEL,
  OPENROUTER_CHAT_URL,
  OPENROUTER_PRICE_USDC_MICROS,
  OPENROUTER_ROUTE_PATH,
  PAID_MODELS,
  handleOpenRouterDeepSeek,
  handlePaidChatCompletions,
  handlePaidModelBySlug,
  paidSlugFromPath,
  resolvePaidModel,
} from '../openrouter-suipay.js';
import { OPEN_MODELS, handleModelsRequest } from '../web4-open-models.js';
import { CAPABILITIES } from '../capabilities.js';

const PAYER = '0x' + 'aa'.repeat(32);
const PAYTO = '0x' + 'c1'.repeat(32);
const USDC = SUIPAY_USDC['sui:mainnet'];
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const NOW = Date.UTC(2026, 11, 21, 13, 0, 0);
const SWITCHER = 'https://passki.xyz/api/ai/v1/openrouter/chat/completions';

const EXPECTED_PAID = [
  { id: 'deepseek-v4.1-flash-1214', price: 5_000, kya: 4_000, maxTokens: 2048, cf: '@cf/deepseek-ai/deepseek-v4.1-flash-1214', or: 'deepseek/deepseek-v4.1-flash-1214' },
  { id: 'glm-5.3', price: 10_000, kya: 8_000, maxTokens: 2048, cf: '@cf/zai-org/glm-5.3', or: 'z-ai/glm-5.3' },
  { id: 'inkling-2-small', price: 10_000, kya: 8_000, maxTokens: 2048, cf: '@cf/thinkingmachines/inkling-2-small', or: 'thinkingmachines/inkling-2-small' },
  { id: 'qwen3.8-27b', price: 5_000, kya: 4_000, maxTokens: 2048, cf: '@cf/qwen/qwen3.8-27b', or: 'qwen/qwen3.8-27b' },
  { id: 'gpt-oss-120b', price: 5_000, kya: 4_000, maxTokens: 2048, cf: '@cf/openai/gpt-oss-120b', or: 'openai/gpt-oss-120b' },
  { id: 'claude-haiku-5.5', price: 10_000, kya: 8_000, maxTokens: 2048, or: 'anthropic/claude-haiku-5.5' },
  { id: 'claude-sonnet-5.6', price: 30_000, kya: 24_000, maxTokens: 4096, or: 'anthropic/claude-sonnet-5.6' },
  { id: 'claude-opus-5.6', price: 60_000, kya: 48_000, maxTokens: 4096, or: 'anthropic/claude-opus-5.6' },
  { id: 'gpt-5.6-luna', price: 10_000, kya: 8_000, maxTokens: 2048, or: 'openai/gpt-5.6-luna' },
  { id: 'gpt-5.6-terra', price: 30_000, kya: 24_000, maxTokens: 4096, or: 'openai/gpt-5.6-terra' },
  { id: 'grok-4.7', price: 20_000, kya: 16_000, maxTokens: 4096, or: 'x-ai/grok-4.7' },
  { id: 'gemma-4-26b-a4b-it', price: 5_000, kya: 4_000, maxTokens: 2048, cf: '@cf/google/gemma-4-26b-a4b-it', or: 'google/gemma-4-26b-a4b-it' },
  { id: 'gemma-4-31b-it', price: 10_000, kya: 8_000, maxTokens: 2048, or: 'google/gemma-4-31b-it' },
  { id: 'glm-5.4', price: 20_000, kya: 16_000, maxTokens: 4096, or: 'z-ai/glm-5.4' },
] as const;

function ledger() {
  const db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const tries = new PaymentTries(((q: TemplateStringsArray, ...v: (string | number)[]) => { const s = db.query(q.join('?')); return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []); }) as never);
  return { getLedger: async () => ({ begin: async (d: string, n: number) => tries.begin(d, n), finish: async (x: any, k: string) => tries.finish(x, k), giveBack: async (d: string, k: string) => tries.giveBack(d, k) }) as never };
}

async function makeTx(challengeId: string, amount: bigint): Promise<SuiPayTxFacts> {
  const hashHex = bytesToHex(await suiPayChallengeIdHash(challengeId));
  return {
    digest: DIGEST, sender: PAYER, success: true, timestampMs: NOW - 30_000,
    balanceChanges: [{ owner: PAYTO, coinType: USDC, amount }],
    events: [{ packageId: SUIPAY_MAINNET_PACKAGE, module: 'spend_account', type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentMade`, sender: PAYER, json: { recipient: PAYTO, amount: String(amount), challenge_id_hash: hashHex } }],
  };
}

async function paidHeader(resource: string, amount: number) {
  const { offer } = await buildPasskiSuiPayChallenge({ resource, description: 'x', amount, payTo: PAYTO, now: NOW - 60_000 });
  return { header: encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }), challengeId: offer.challengeId };
}

const env = { OPENROUTER_API_KEY: 'test-key-not-real', PASSKI_LICENSE_LEDGER: {} as never, AI: { run: async () => ({ choices: [{ message: { content: 'cf' } }] }) } };
const deps = (over: Record<string, unknown> = {}) => ({ resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, ...ledger(), ...over });
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('Paid multi-model SuiPay catalog', () => {
  test('registry lists every December 2026 paid model with exact prices, KYA discounts, and output caps', () => {
    expect(PAID_MODELS.map((m) => m.id)).toEqual(EXPECTED_PAID.map((m) => m.id));
    for (const want of EXPECTED_PAID) {
      const spec = resolvePaidModel(want.id);
      expect(spec?.id).toBe(want.id);
      expect(spec?.priceUsdcMicros).toBe(want.price);
      expect(spec?.declaredAgentPriceUsdcMicros).toBe(want.kya);
      expect(spec?.maxOutputTokens).toBe(want.maxTokens);
      if ('cf' in want) expect(spec?.cfModel).toBe(want.cf);
      if ('or' in want) expect(spec?.openRouterModel).toBe(want.or);
    }
    expect(resolvePaidModel('anthropic/claude-sonnet-5.6')?.id).toBe('claude-sonnet-5.6');
    expect(resolvePaidModel('@cf/zai-org/glm-5.3')?.id).toBe('glm-5.3');
    expect(resolvePaidModel('google/gemma-4-26b-a4b-it')?.id).toBe('gemma-4-26b-a4b-it');
    expect(resolvePaidModel('@cf/google/gemma-4-26b-a4b-it')?.id).toBe('gemma-4-26b-a4b-it');
    expect(resolvePaidModel('google/gemma-4-31b-it')?.id).toBe('gemma-4-31b-it');
    expect(resolvePaidModel('gemini-3.8-flash')).toBeNull();
    expect(resolvePaidModel('google/gemini-3.8-flash')).toBeNull();
    expect(resolvePaidModel('no-such-model')).toBeNull();
    expect(PAID_MODELS.some((m) => m.id === 'gemini-3.8-flash' || m.openRouterModel === 'google/gemini-3.8-flash')).toBe(false);
  });

  test('GET /api/ai/v1/models paid[] lists every paid model with exact pricing and KYA discounts', async () => {
    const j = await handleModelsRequest().json() as any;
    expect(j.paid).toHaveLength(EXPECTED_PAID.length);
    for (const want of EXPECTED_PAID) {
      const entry = j.paid.find((m: any) => m.id === want.id);
      expect(entry).toBeTruthy();
      expect(entry.passki.pricing.priceUsd).toBe(want.price / 1e6);
      expect(entry.passki.pricing.declaredAgentPriceUsd).toBe(want.kya / 1e6);
      expect(entry.passki.pricing.priceUsdFormatted).toBe('$' + String(want.price / 1e6));
      expect(entry.passki.endpoint).toContain('/api/ai/v1/openrouter/' + want.id);
    }
    expect(j.paid[0].id).toBe('deepseek-v4.1-flash-1214');
    expect(j.paid[0].passki.upstreamModel).toBe(CLOUDFLARE_DEEPSEEK_MODEL);
    expect(j.paid[0].passki.pricing.priceUsdFormatted).toBe('$0.005');
    expect(j.paid.some((m: any) => m.id === 'gemini-3.8-flash' || m.passki?.openRouterModel === 'google/gemini-3.8-flash')).toBe(false);
    const gemma26 = j.paid.find((m: any) => m.id === 'gemma-4-26b-a4b-it');
    expect(gemma26.passki.upstreamModel).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(gemma26.passki.openRouterModel).toBe('google/gemma-4-26b-a4b-it');
    expect(gemma26.passki.contextWindow).toBe(256_000);
    expect(gemma26.passki.maxOutputTokens).toBe(2048);
    expect(gemma26.passki.pricing.priceUsdFormatted).toBe('$0.005');
    expect(gemma26.passki.pricing.declaredAgentPriceUsdFormatted).toBe('$0.004');
    const gemma31 = j.paid.find((m: any) => m.id === 'gemma-4-31b-it');
    expect(gemma31.passki.upstreamModel).toBe('google/gemma-4-31b-it');
    expect(gemma31.passki.openRouterModel).toBe('google/gemma-4-31b-it');
    expect(gemma31.passki.contextWindow).toBe(256_000);
    expect(gemma31.passki.maxOutputTokens).toBe(2048);
    expect(gemma31.passki.pricing.priceUsdFormatted).toBe('$0.01');
    expect(gemma31.passki.pricing.declaredAgentPriceUsdFormatted).toBe('$0.008');
  });

  test('free catalog includes docs-verified inkling-2-small and llama-4-scout', () => {
    const inkling = OPEN_MODELS.find((m) => m.id === 'inkling-2-small');
    expect(inkling?.cfModel).toBe('@cf/thinkingmachines/inkling-2-small');
    expect(inkling?.supportsTools).toBe(true);
    expect(inkling?.contextWindow).toBe(1_048_576);
    const scout = OPEN_MODELS.find((m) => m.id === 'llama-4-scout-17b-16e-instruct');
    expect(scout?.cfModel).toBe('@cf/meta/llama-4-scout-17b-16e-instruct');
    expect(scout?.supportsTools).toBe(true);
  });

  test('capabilities.json advertises the paid switcher and per-model routes', () => {
    const cap = CAPABILITIES.find((c) => c.id === 'suipay.deepseek-v41-flash');
    expect(cap).toBeTruthy();
    const paths = cap!.endpoints.map((e) => e.method + ' ' + e.path);
    expect(paths).toContain('POST /api/ai/v1/openrouter/chat/completions');
    expect(paths).toContain('POST /api/ai/v1/openrouter/:model');
    expect(cap!.summary.toLowerCase()).toContain('claude-sonnet-5.6');
    expect(cap!.summary.toLowerCase()).toContain('gemma-4-26b-a4b-it');
    expect(cap!.summary.toLowerCase()).toContain('gemma-4-31b-it');
    expect(cap!.summary.toLowerCase()).not.toContain('gemini-3.8-flash');
  });
});

describe('POST /api/ai/v1/openrouter/chat/completions paid switcher', () => {
  test('defaults to DeepSeek and offers the DeepSeek $0.005 price', async () => {
    const res = await handlePaidChatCompletions(post(SWITCHER, { prompt: 'hi' }), env, deps());
    expect(res.status).toBe(402);
    const offer = decodeSuiPayChallenge(res.headers.get('www-authenticate'));
    expect(offer?.amount).toBe(String(OPENROUTER_PRICE_USDC_MICROS));
    expect(offer?.resource).toBe(SWITCHER);
    expect((await res.json() as any).model).toBe('deepseek/deepseek-v4.1-flash-1214');
  });

  test('switches Cloudflare-primary and OpenRouter-only models with model-specific 402 pricing', async () => {
    for (const id of ['deepseek-v4.1-flash-1214', 'glm-5.3', 'claude-sonnet-5.6', 'grok-4.7', 'gpt-5.6-terra', 'gemma-4-26b-a4b-it', 'gemma-4-31b-it'] as const) {
      const want = EXPECTED_PAID.find((m) => m.id === id)!;
      const res = await handlePaidChatCompletions(post(SWITCHER, { model: id, prompt: 'hi' }), env, deps());
      expect(res.status).toBe(402);
      const body = await res.json() as any;
      expect(decodeSuiPayChallenge(res.headers.get('www-authenticate'))?.amount).toBe(String(want.price));
      expect(body.amount).toBe(String(want.price));
      expect(body.declaredAgentPrice).toBe('$' + String(want.kya / 1e6));
      expect(body.price).toBe('$' + String(want.price / 1e6));
    }
  });

  test('unknown body.model is rejected with 400 before any offer', async () => {
    const res = await handlePaidChatCompletions(post(SWITCHER, { model: 'not-a-model', prompt: 'hi' }), env, deps());
    expect(res.status).toBe(400);
    expect(res.headers.get('www-authenticate')).toBeNull();
  });

  test('removed gemini-3.8-flash is rejected by the paid switcher', async () => {
    for (const model of ['gemini-3.8-flash', 'google/gemini-3.8-flash']) {
      const res = await handlePaidChatCompletions(post(SWITCHER, { model, prompt: 'hi' }), env, deps());
      expect(res.status).toBe(400);
      expect(res.headers.get('www-authenticate')).toBeNull();
    }
  });

  test('paid switcher call runs the selected Cloudflare model and preserves reasoning_content and tools', async () => {
    const tools = [{ type: 'function', function: { name: 'lookup_order', parameters: { type: 'object', properties: { order_id: { type: 'string' } } } } }];
    const messages = [
      { role: 'user', content: 'Where is order A1234?' },
      { role: 'assistant', content: '', reasoning_content: 'need lookup', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup_order', arguments: '{"order_id":"A1234"}' } }] },
      { role: 'tool', content: '{"status":"shipped"}', tool_call_id: 'c1', name: 'lookup_order' },
    ];
    const { header, challengeId } = await paidHeader(SWITCHER, 10_000);
    let cfModel = '', cfInput: Record<string, unknown> | undefined;
    const cfEnv = {
      ...env,
      AI: { run: async (m: string, i: Record<string, unknown>) => { cfModel = m; cfInput = i; return { model: m, choices: [{ message: { content: 'shipped', reasoning_content: 'done', tool_calls: messages[1]!.tool_calls }, finish_reason: 'tool_calls' }] }; } },
    };
    const res = await handlePaidChatCompletions(
      post(SWITCHER, { model: 'glm-5.3', messages, tools, tool_choice: 'auto' }, { authorization: header }),
      cfEnv,
      deps({ fetchSuiPayTx: async () => makeTx(challengeId, 10_000n) }),
    );
    expect(res.status).toBe(200);
    expect(cfModel).toBe('@cf/zai-org/glm-5.3');
    expect(cfInput?.tools).toEqual(tools);
    expect(cfInput?.tool_choice).toBe('auto');
    expect(cfInput?.max_tokens).toBe(2048);
    const sent = cfInput?.messages as Array<Record<string, unknown>>;
    expect(sent.find((m) => m.role === 'assistant')?.reasoning_content).toBe('need lookup');
    expect(sent.find((m) => m.role === 'tool')?.tool_call_id).toBe('c1');
    const body = await res.json() as any;
    expect(body.reasoning_content).toBe('done');
    expect(body.tool_calls).toEqual(messages[1]!.tool_calls);
  });

  test('paid switcher OpenRouter-only model forwards tools and reasoning_content', async () => {
    const tools = [{ type: 'function', function: { name: 'lookup_order' } }];
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello', reasoning_content: 'first thought' },
      { role: 'user', content: 'again' },
    ];
    const { header, challengeId } = await paidHeader(SWITCHER, 30_000);
    let sent: Record<string, unknown> | undefined;
    const fakeFetch = (async (url: unknown, init: RequestInit) => {
      expect(String(url)).toBe(OPENROUTER_CHAT_URL);
      sent = JSON.parse(String(init.body));
      return Response.json({ model: 'anthropic/claude-sonnet-5.6', choices: [{ message: { content: 'ok', reasoning: 'second thought' }, finish_reason: 'stop' }] });
    }) as typeof fetch;
    const res = await handlePaidChatCompletions(
      post(SWITCHER, { model: 'anthropic/claude-sonnet-5.6', messages, tools, tool_choice: 'auto' }, { authorization: header }),
      { ...env, AI: { run: async () => { throw new Error('OpenRouter-only models must not call Cloudflare'); } } },
      deps({ fetchSuiPayTx: async () => makeTx(challengeId, 30_000n), fetch: fakeFetch }),
    );
    expect(res.status).toBe(200);
    expect(sent?.model).toBe('anthropic/claude-sonnet-5.6');
    expect(sent?.tools).toEqual(tools);
    expect(sent?.tool_choice).toBe('auto');
    expect(sent?.max_tokens).toBe(4096);
    expect((sent?.messages as any[]).find((m) => m.role === 'assistant')?.reasoning_content).toBe('first thought');
    const body = await res.json() as any;
    expect(body.reasoning_content).toBe('second thought');
    expect(body.provider).toBe('openrouter');
  });
});

describe('POST /api/ai/v1/openrouter/:model', () => {
  test('every registered slug and OpenRouter alias returns a model-specific 402', async () => {
    for (const want of EXPECTED_PAID) {
      for (const slug of [want.id, ...('or' in want ? [want.or] : [])]) {
        const url = 'https://passki.xyz/api/ai/v1/openrouter/' + slug;
        const res = await handlePaidModelBySlug(post(url, { prompt: 'hi' }), env, deps(), slug);
        expect(res.status).toBe(402);
        expect(decodeSuiPayChallenge(res.headers.get('www-authenticate'))?.amount).toBe(String(want.price));
        expect((await res.json() as any).amount).toBe(String(want.price));
      }
    }
  });

  test('unknown slugs return 404', async () => {
    const res = await handlePaidModelBySlug(post('https://passki.xyz/api/ai/v1/openrouter/not-a-model', { prompt: 'hi' }), env, deps(), 'not-a-model');
    expect(res.status).toBe(404);
    expect(res.headers.get('www-authenticate')).toBeNull();
  });

  test('removed gemini-3.8-flash slugs return 404', async () => {
    for (const slug of ['gemini-3.8-flash', 'google/gemini-3.8-flash']) {
      const res = await handlePaidModelBySlug(post('https://passki.xyz/api/ai/v1/openrouter/' + slug, { prompt: 'hi' }), env, deps(), slug);
      expect(res.status).toBe(404);
      expect(res.headers.get('www-authenticate')).toBeNull();
    }
  });

  test('Gemma 4 paid slugs and aliases return model-specific 402s', async () => {
    for (const [slug, price] of [
      ['gemma-4-26b-a4b-it', '5000'],
      ['google/gemma-4-26b-a4b-it', '5000'],
      ['@cf/google/gemma-4-26b-a4b-it', '5000'],
      ['gemma-4-31b-it', '10000'],
      ['google/gemma-4-31b-it', '10000'],
    ] as const) {
      const res = await handlePaidModelBySlug(post('https://passki.xyz/api/ai/v1/openrouter/' + slug, { prompt: 'hi' }), env, deps(), slug);
      expect(res.status).toBe(402);
      expect(decodeSuiPayChallenge(res.headers.get('www-authenticate'))?.amount).toBe(price);
    }
  });

  test('path parser accepts short ids and slash aliases, and ignores the switcher and pass routes', () => {
    expect(paidSlugFromPath('/api/ai/v1/openrouter/claude-sonnet-5.6')).toBe('claude-sonnet-5.6');
    expect(paidSlugFromPath('/api/ai/v1/openrouter/anthropic/claude-sonnet-5.6')).toBe('anthropic/claude-sonnet-5.6');
    expect(paidSlugFromPath('/api/ai/v1/openrouter/chat/completions')).toBeNull();
    expect(paidSlugFromPath('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass')).toBeNull();
  });

  test('legacy DeepSeek path stays backward compatible at $0.005', async () => {
    const res = await handleOpenRouterDeepSeek(post('https://passki.xyz' + OPENROUTER_ROUTE_PATH, { prompt: 'hi' }), env, deps());
    expect(res.status).toBe(402);
    expect(decodeSuiPayChallenge(res.headers.get('www-authenticate'))?.amount).toBe('5000');
    expect((await res.json() as any).model).toBe('deepseek/deepseek-v4.1-flash-1214');
  });
});
