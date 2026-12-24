import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { CallPasses } from '../call-passes.js';
import { renderPrivacyHtml } from '../handle-profile.js';
import { handlePassBalance, OPENROUTER_ROUTE_PATH, PASS_MAX_PROMPT_BYTES } from '../openrouter-suipay.js';
import {
  handleChatCompletionsRequest,
  handleModelsRequest,
  planChat,
  renderWeb4AiConsoleHtml,
} from '../web4-open-models.js';

const NOW = Date.UTC(2026, 11, 23, 9);
const DAY = 86_400_000;
const SECRET = 'ab'.repeat(32);
const HASH = new Bun.CryptoHasher('sha256').update(SECRET).digest('hex');
const CHAT_URL = 'https://passki.xyz/api/ai/v1/chat/completions';

function makePassBook() {
  const db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const passes = new CallPasses(((q: TemplateStringsArray, ...v: (string | number)[]) => {
    const s = db.query(q.join('?'));
    return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []);
  }) as never);
  const ledger = {
    buyPass: async (...a: Parameters<CallPasses['buy']>) => passes.buy(...a),
    passBalance: async (h: string) => passes.balance(h),
    takeCall: async (h: string, n: number) => passes.take(h, n),
    callDone: async (t: string) => passes.done(t),
    giveCallBack: async (t: string) => passes.giveBack(t),
  };
  return {
    passes,
    ledger,
    seed(calls = 5, expiresAt = NOW + 30 * DAY, secret = SECRET, digest = 'd1') {
      const h = new Bun.CryptoHasher('sha256').update(secret).digest('hex');
      passes.buy({ digest, createdAt: NOW } as never, h, calls, expiresAt);
      return h;
    },
    getPassLedger: async () => ledger as never,
  };
}

function makeMeteringAgents() {
  const calls = { reserve: [] as number[], settle: [] as Array<[number, number]>, refund: [] as number[] };
  const agent = {
    reserve: async (n: number) => {
      calls.reserve.push(n);
      return { ok: true, usedToday: n, cap: 20_000 };
    },
    settle: async (r: number, c: number) => {
      calls.settle.push([r, c]);
      return { usedToday: c };
    },
    refund: async (r: number) => {
      calls.refund.push(r);
    },
    usage: async () => ({ day: '2026-12-23', usedToday: 0, receipts: [] }),
  };
  return { calls, lookup: async () => agent as never };
}

function sseStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function readSse(res: Response): Promise<{ frames: Array<Record<string, unknown>>; done: boolean; raw: string }> {
  const raw = await res.text();
  const frames: Array<Record<string, unknown>> = [];
  let done = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      done = true;
      continue;
    }
    if (payload) frames.push(JSON.parse(payload) as Record<string, unknown>);
  }
  return { frames, done, raw };
}

function postChat(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.42', ...headers },
    body: JSON.stringify(body),
  });
}

describe('Brave Leo BYOM compatibility', () => {
  test('planChat accepts OpenAI/Leo array content blocks and keeps up to 16 KB per message', () => {
    const pageText = 'A'.repeat(10_000);
    const plan = planChat({
      model: 'deepseek-v4.1-flash-1214',
      stream: true,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'You are Leo.' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: pageText },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
            { type: 'text', text: 'Summarize this page.' },
          ],
        },
      ],
    } as never);

    expect(plan.toolsEnabled).toBe(false);
    expect(plan.convo).toHaveLength(2);
    expect(plan.convo[0]).toEqual({ role: 'system', content: 'You are Leo.' });
    const userContent = String(plan.convo[1]?.content);
    expect(userContent).toContain(pageText);
    expect(userContent).toContain('Summarize this page.');
    expect(userContent.length).toBeGreaterThan(10_000);
  });

  test('stream: true returns standard OpenAI SSE chunks, normalizes legacy & numeric deltas, and preserves literal [DONE] text', async () => {
    const meter = makeMeteringAgents();
    const seenInputs: Array<Record<string, unknown>> = [];
    const env: any = {
      AI: {
        async run(_model: string, input: Record<string, unknown>) {
          seenInputs.push(input);
          // Split across arbitrary chunk boundaries, mix OpenAI + legacy Workers AI + numeric delta + literal [DONE]
          return sseStreamFromChunks([
            'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\ndata: {"respo',
            'nse":"world "}\n\n',
            'data: {"choices":[{"delta":{"content":42}}]}\n\n',
            'data: {"choices":[{"delta":{"content":" literal [DONE] ok"}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
            'data: [DONE]\n\n',
          ]);
        },
      },
      PASSKI_AI_AGENT: {},
    };

    const req = postChat({
      model: 'deepseek-v4.1-flash-1214',
      stream: true,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi from Leo' }] }],
    });

    const res = await handleChatCompletionsRequest(req, env, async () => [], meter.lookup);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(seenInputs[0]?.stream).toBe(true);
    expect(seenInputs[0]?.tools).toBeUndefined();

    const { frames, done } = await readSse(res);
    expect(done).toBe(true);
    const content = frames
      .map((f) => ((f.choices as Array<{ delta?: { content?: string } }>)?.[0]?.delta?.content ?? ''))
      .join('');
    expect(content).toBe('Hello world 42 literal [DONE] ok');

    const firstDelta = (frames[0]?.choices as Array<{ delta?: { role?: string } }>)?.[0]?.delta;
    expect(firstDelta?.role).toBe('assistant');
    expect(frames[0]?.object).toBe('chat.completion.chunk');
    expect(frames[0]?.model).toBe('deepseek-v4.1-flash-1214');

    const lastChoice = (frames.at(-1)?.choices as Array<{ finish_reason?: string | null }>)?.[0];
    expect(lastChoice?.finish_reason).toBe('stop');

    // Settled both caller and global buckets to reported 20 tokens (weight 1).
    expect(meter.calls.settle).toHaveLength(2);
    expect(meter.calls.settle[0]?.[1]).toBe(20);
    expect(meter.calls.settle[1]?.[1]).toBe(20);
  });

  test('stream: true without upstream usage settles to the reserved estimate, and stream error before output refunds', async () => {
    const meter1 = makeMeteringAgents();
    const envNoUsage: any = {
      AI: {
        async run() {
          return sseStreamFromChunks(['data: {"response":"ok"}\n\ndata: [DONE]\n\n']);
        },
      },
      PASSKI_AI_AGENT: {},
    };
    const r1 = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      envNoUsage,
      async () => [],
      meter1.lookup,
    );
    expect(r1.status).toBe(200);
    await r1.text();
    expect(meter1.calls.settle[0]?.[1]).toBe(meter1.calls.reserve[0]);

    const meter2 = makeMeteringAgents();
    const envFails: any = {
      AI: {
        async run() {
          return new ReadableStream({
            start(controller) {
              controller.error(new Error('upstream died'));
            },
          });
        },
      },
      PASSKI_AI_AGENT: {},
    };
    const r2 = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      envFails,
      async () => [],
      meter2.lookup,
    );
    await r2.text().catch(() => {});
    expect(meter2.calls.refund).toHaveLength(2);
  });

  test('prepaid $0.50 pass works in Authorization: Bearer (Leo API key field) for both streaming and non-streaming without touching free quota', async () => {
    const book = makePassBook();
    book.seed(3);

    const env: any = {
      AI: {
        async run(_m: string, input: Record<string, unknown>) {
          if (input.stream) {
            return sseStreamFromChunks([
              'data: {"choices":[{"delta":{"content":"Streamed "}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n',
              'data: [DONE]\n\n',
            ]);
          }
          return { choices: [{ message: { content: 'Sync answer' } }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } };
        },
      },
      PASSKI_LICENSE_LEDGER: {},
      // PASSKI_AI_AGENT intentionally omitted — pass calls must not need or touch free IP metering!
    };
    const passDeps = { getPassLedger: book.getPassLedger, now: () => NOW };

    // Streaming with Authorization: Bearer <pass secret>
    const sRes = await handleChatCompletionsRequest(
      postChat(
        { model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
        { authorization: `Bearer ${SECRET}` },
      ),
      env,
      async () => [],
      async () => { throw new Error('must not touch free quota'); },
      passDeps,
    );
    expect(sRes.status).toBe(200);
    expect(sRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sRes.headers.get('x-passki-pass-calls-left')).toBe('2');
    const sse = await readSse(sRes);
    expect(sse.done).toBe(true);
    const text = sse.frames.map((f) => ((f.choices as Array<{ delta?: { content?: string } }>)?.[0]?.delta?.content ?? '')).join('');
    expect(text).toBe('Streamed answer');
    expect(book.passes.balance(HASH)?.left).toBe(2);

    // Non-streaming with Authorization: Bearer <pass secret>
    const jRes = await handleChatCompletionsRequest(
      postChat(
        { model: 'deepseek-v4.1-flash-1214', stream: false, passki_tools: false, messages: [{ role: 'user', content: 'hello' }] },
        { authorization: `Bearer ${SECRET}` },
      ),
      env,
      async () => [],
      async () => { throw new Error('must not touch free quota'); },
      passDeps,
    );
    expect(jRes.status).toBe(200);
    expect(jRes.headers.get('x-passki-pass-calls-left')).toBe('1');
    const json = await jRes.json() as any;
    expect(json.choices[0].message.content).toBe('Sync answer');
    expect(json.passki.authMode).toBe('prepaid-pass');
    expect(json.passki.pass).toEqual({ callsLeft: 1 });
    expect(book.passes.balance(HASH)?.left).toBe(1);
  });

  test('invalid, hash-instead-of-secret, expired, and empty passes return Leo-friendly 401/429 without running the model', async () => {
    const book = makePassBook();
    let aiCalls = 0;
    const env: any = {
      AI: { async run() { aiCalls++; return {}; } },
      PASSKI_LICENSE_LEDGER: {},
    };
    const passDeps = { getPassLedger: book.getPassLedger, now: () => NOW };
    const reqWithKey = (key: string) =>
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${key}` });

    // Empty Bearer token -> 401 (never silent downgrade to anonymous!)
    const emptyBearer = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { authorization: 'Bearer   ' }),
      env,
      async () => [],
      async () => { throw new Error('must not downgrade'); },
      passDeps,
    );
    expect(emptyBearer.status).toBe(401);

    // Unknown secret -> 401 (maps to InvalidAPIKey in Leo)
    const unknown = await handleChatCompletionsRequest(reqWithKey(SECRET), env, async () => [], undefined, passDeps);
    expect(unknown.status).toBe(401);

    // Expired pass -> 401 (maps to InvalidAPIKey in Leo)
    book.seed(1, NOW, SECRET, 'd-exp');
    const expired = await handleChatCompletionsRequest(reqWithKey(SECRET), env, async () => [], undefined, passDeps);
    expect(expired.status).toBe(401);

    // Hash instead of secret -> 401
    book.seed(1, NOW + DAY, SECRET, 'd-ok');
    const hashUsed = await handleChatCompletionsRequest(reqWithKey(HASH), env, async () => [], undefined, passDeps);
    expect(hashUsed.status).toBe(401);

    // Empty pass (0 calls left) -> 429 (maps to RateLimitReached / out of credits in Leo)
    book.passes.take(HASH, NOW);
    const empty = await handleChatCompletionsRequest(reqWithKey(SECRET), env, async () => [], undefined, passDeps);
    expect(empty.status).toBe(429);

    expect(aiCalls).toBe(0);
  });

  test('prepaid pass enforces 16 KB prompt cap and 1x model tier before deducting a call, and refunds on upstream failure', async () => {
    const book = makePassBook();
    book.seed(2);
    let aiCalls = 0;
    const env: any = {
      AI: {
        async run() {
          aiCalls++;
          throw new Error('workers ai down');
        },
      },
      PASSKI_LICENSE_LEDGER: {},
    };
    const passDeps = { getPassLedger: book.getPassLedger, now: () => NOW };

    // Oversized webpage (17 KB) via Leo content blocks -> 413, no call deducted
    const huge = await handleChatCompletionsRequest(
      postChat(
        {
          model: 'deepseek-v4.1-flash-1214',
          stream: true,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'X'.repeat(17_000) }] }],
        },
        { authorization: `Bearer ${SECRET}` },
      ),
      env,
      async () => [],
      undefined,
      passDeps,
    );
    expect(huge.status).toBe(413);
    expect(book.passes.balance(HASH)?.left).toBe(2);

    // Heavy model (GLM-5.3, weight 4) -> 400, no call deducted
    const heavy = await handleChatCompletionsRequest(
      postChat(
        { model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'hi' }] },
        { authorization: `Bearer ${SECRET}` },
      ),
      env,
      async () => [],
      undefined,
      passDeps,
    );
    expect(heavy.status).toBe(400);
    expect(book.passes.balance(HASH)?.left).toBe(2);
    expect(aiCalls).toBe(0);

    // Upstream failure on a valid pass call -> 502 and call refunded
    const failed = await handleChatCompletionsRequest(
      postChat(
        { model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] },
        { authorization: `Bearer ${SECRET}` },
      ),
      env,
      async () => [],
      undefined,
      passDeps,
    );
    expect(failed.status).toBe(502);
    expect(aiCalls).toBe(1);
    expect(book.passes.balance(HASH)?.left).toBe(2);
  });

  test('GET pass balance accepts Authorization: Bearer as well as X-Passki-Pass', async () => {
    const book = makePassBook();
    book.seed(7);
    const res = await handlePassBalance(
      new Request(`https://passki.xyz${OPENROUTER_ROUTE_PATH}/pass`, {
        headers: { authorization: `Bearer ${SECRET}` },
      }),
      { PASSKI_LICENSE_LEDGER: {} as never },
      { getLedger: book.getPassLedger },
    );
    expect(res.status).toBe(200);
    expect((await res.json() as any).pass.callsLeft).toBe(7);
  });

  test('models catalog, /ai console, and /privacy clearly document Brave Leo BYOM, streaming, prompt cap, and what Passki stores', async () => {
    const models = await handleModelsRequest().json() as any;
    expect(models.passki.streaming).toBe(true);
    expect(models.passki.prepaidPass.maxPromptBytes).toBe(16_000);
    expect(models.passki.privacy.storesPrompts).toBe(false);
    expect(models.passki.privacy.storesPageContent).toBe(false);

    const aiHtml = renderWeb4AiConsoleHtml();
    expect(aiHtml).toContain('Brave Leo');
    expect(aiHtml).toContain('https://passki.xyz/api/ai/v1/chat/completions');
    expect(aiHtml).toContain('16 KB');
    expect(aiHtml).toContain('does not store');
    expect(aiHtml).not.toContain('without streaming');
    expect(aiHtml).not.toContain('.innerHTML');

    const privacyHtml = renderPrivacyHtml();
    expect(privacyHtml).toContain('Brave Leo');
    expect(privacyHtml).toContain('Workers AI');
  });

  test('prepaid pass disables passki_tools by default on stream: false and rejects explicit passki_tools: true', async () => {
    const book = makePassBook();
    book.seed(3);
    const seenInputs: Array<Record<string, unknown>> = [];
    const env: any = {
      AI: {
        async run(_m: string, input: Record<string, unknown>) {
          seenInputs.push(input);
          return { choices: [{ message: { content: 'clean single call' } }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } };
        },
      },
      PASSKI_LICENSE_LEDGER: {},
    };
    const passDeps = { getPassLedger: book.getPassLedger, now: () => NOW };

    // stream: false with passki_tools omitted -> must NOT attach Passki tools
    const ok = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: false, messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${SECRET}` }),
      env,
      async () => [],
      undefined,
      passDeps,
    );
    expect(ok.status).toBe(200);
    expect(seenInputs).toHaveLength(1);
    expect(seenInputs[0]?.tools).toBeUndefined();
    expect(book.passes.balance(HASH)?.left).toBe(2);

    // Explicit passki_tools: true -> 400 before deducting a call
    const refused = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, passki_tools: true, messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${SECRET}` }),
      env,
      async () => [],
      undefined,
      passDeps,
    );
    expect(refused.status).toBe(400);
    expect(book.passes.balance(HASH)?.left).toBe(2);
  });

  test('streaming settles callDone before emitting [DONE] and matches receipt id to streamed chunk id', async () => {
    const events: string[] = [];
    const book = makePassBook();
    book.seed(2);
    const trackingLedger = {
      ...book.ledger,
      callDone: async (t: string) => {
        events.push('callDone');
        return book.ledger.callDone(t);
      },
    };
    const envPass: any = {
      AI: {
        async run() {
          return sseStreamFromChunks(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n']);
        },
      },
      PASSKI_LICENSE_LEDGER: {},
    };
    const res = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${SECRET}` }),
      envPass,
      async () => [],
      undefined,
      { getPassLedger: async () => trackingLedger as never, now: () => NOW },
    );
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (value && dec.decode(value).includes('[DONE]')) events.push('[DONE]');
      if (done) break;
    }
    expect(events).toEqual(['callDone', '[DONE]']);

    // Free tier: receipt id must match streamed chunk id, and include_usage emits usage chunk
    const receipts: Array<{ id: string }> = [];
    const agent = {
      reserve: async (n: number) => ({ ok: true, usedToday: n, cap: 20_000 }),
      settle: async (_r: number, c: number, receipt?: { id: string }) => {
        if (receipt) receipts.push(receipt);
        return { usedToday: c };
      },
      refund: async () => {},
      usage: async () => ({ day: '2026-12-23', usedToday: 0, receipts: [] }),
    };
    const envFree: any = {
      AI: {
        async run() {
          return sseStreamFromChunks([
            'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
            'data: [DONE]\n\n',
          ]);
        },
      },
      PASSKI_AI_AGENT: {},
    };
    const freeRes = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }),
      envFree,
      async () => [],
      async () => agent as never,
    );
    const sse = await readSse(freeRes);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.id).toBe(String(sse.frames[0]?.id));
    expect(sse.frames.at(-1)?.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
  });

  test('empty or in-band errored upstream stream refunds instead of charging, and mid-stream error after output settles', async () => {
    // 1. Empty 0-byte upstream stream -> refunds pass
    const book1 = makePassBook();
    book1.seed(2);
    const rEmpty = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${SECRET}` }),
      { AI: { async run() { return sseStreamFromChunks([]); } }, PASSKI_LICENSE_LEDGER: {} } as any,
      async () => [],
      undefined,
      { getPassLedger: book1.getPassLedger, now: () => NOW },
    );
    await expect(rEmpty.text()).rejects.toThrow();
    expect(book1.passes.balance(HASH)?.left).toBe(2);

    // 2. In-band error JSON event -> refunds pass
    const book2 = makePassBook();
    book2.seed(2);
    const rInBand = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${SECRET}` }),
      { AI: { async run() { return sseStreamFromChunks(['data: {"error":{"message":"overloaded"}}\n\n']); } }, PASSKI_LICENSE_LEDGER: {} } as any,
      async () => [],
      undefined,
      { getPassLedger: book2.getPassLedger, now: () => NOW },
    );
    await expect(rInBand.text()).rejects.toThrow(/overloaded/);
    expect(book2.passes.balance(HASH)?.left).toBe(2);

    // 3. Error AFTER partial output was delivered -> settles (does not refund)
    const book3 = makePassBook();
    book3.seed(2);
    const rPartial = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${SECRET}` }),
      {
        AI: {
          async run() {
            const enc = new TextEncoder();
            let sent = false;
            return new ReadableStream({
              pull(c) {
                if (!sent) {
                  sent = true;
                  c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
                } else {
                  c.error(new Error('mid-stream drop'));
                }
              },
            });
          },
        },
        PASSKI_LICENSE_LEDGER: {},
      } as any,
      async () => [],
      undefined,
      { getPassLedger: book3.getPassLedger, now: () => NOW },
    );
    await expect(rPartial.text()).rejects.toThrow();
    expect(book3.passes.balance(HASH)?.left).toBe(1);
  });

  test('client cancel mid-stream settles without refunding free quota and without controller race errors', async () => {
    const meter = makeMeteringAgents();
    const waitUntils: Promise<unknown>[] = [];
    const env: any = {
      AI: {
        async run() {
          // Never yields a chunk until cancelled — tests pre-TTFT client abort & pull/cancel race
          return new ReadableStream({
            pull() {
              return new Promise(() => {});
            },
          });
        },
      },
      PASSKI_AI_AGENT: {},
    };
    const res = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      env,
      async () => [],
      meter.lookup,
      { waitUntil: (p) => { waitUntils.push(p); } },
    );
    const reader = res.body!.getReader();
    const pendingRead = reader.read();
    await reader.cancel();
    await pendingRead;
    await Promise.all(waitUntils);
    expect(meter.calls.refund).toHaveLength(0);
    expect(meter.calls.settle).toHaveLength(2);
  });

  test('multi-turn Leo conversation over 12 messages preserves system prompt, and X-Passki-Pass / non-stream fallback work', async () => {
    const turns = Array.from({ length: 16 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: [{ type: 'text', text: `turn ${i}` }],
    }));
    const plan = planChat({
      model: 'deepseek-v4.1-flash-1214',
      stream: true,
      messages: [{ role: 'system', content: [{ type: 'text', text: 'Leo system instructions' }] }, ...turns],
    } as never);
    expect(plan.convo).toHaveLength(12);
    expect(plan.convo[0]).toEqual({ role: 'system', content: 'Leo system instructions' });
    expect(plan.convo[11]).toEqual({ role: 'assistant', content: 'turn 15' });

    // X-Passki-Pass header + non-ReadableStream object fallback on stream: true
    const book = makePassBook();
    book.seed(2);
    const envFallback: any = {
      AI: {
        async run() {
          return { choices: [{ message: { content: 'fallback json reply' } }], usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 } };
        },
      },
      PASSKI_LICENSE_LEDGER: {},
    };
    const res = await handleChatCompletionsRequest(
      postChat({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-passki-pass': SECRET }),
      envFallback,
      async () => [],
      undefined,
      { getPassLedger: book.getPassLedger, now: () => NOW },
    );
    expect(res.status).toBe(200);
    const sse = await readSse(res);
    expect(sse.done).toBe(true);
    expect((sse.frames[0]?.choices as Array<{ delta?: { content?: string } }>)?.[0]?.delta?.content).toBe('fallback json reply');
    expect(book.passes.balance(HASH)?.left).toBe(1);
  });

  test('streaming BYOM forwards assistant reasoning_content and counts it toward PASS_MAX_PROMPT_BYTES', async () => {
    const seenPayloads: Array<Record<string, unknown>> = [];
    const book = makePassBook();
    book.seed(2);
    const envStream: any = {
      AI: {
        async run(_model: string, input: Record<string, unknown>) {
          seenPayloads.push(input);
          return {
            choices: [{ message: { content: 'second answer', reasoning_content: 'second thought' } }],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          };
        },
      },
      PASSKI_LICENSE_LEDGER: {},
    };

    const okRes = await handleChatCompletionsRequest(
      postChat({
        model: 'deepseek-v4.1-flash-1214',
        stream: true,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'first question' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'first answer' }], reasoning_content: 'prior chain of thought' },
          { role: 'user', content: 'follow up' },
        ],
      }, { authorization: `Bearer ${SECRET}` }),
      envStream,
      async () => [],
      undefined,
      { getPassLedger: book.getPassLedger, now: () => NOW },
    );
    expect(okRes.status).toBe(200);
    const sse = await readSse(okRes);
    expect(sse.done).toBe(true);
    const firstDelta = (sse.frames[0]?.choices as Array<{ delta?: { content?: string; reasoning_content?: string } }>)?.[0]?.delta;
    expect(firstDelta?.content).toBe('second answer');
    expect(firstDelta?.reasoning_content).toBe('second thought');
    const sentMessages = seenPayloads[0]?.messages as Array<Record<string, unknown>>;
    expect(sentMessages.find((m) => m.role === 'assistant')).toEqual({
      role: 'assistant',
      content: 'first answer',
      reasoning_content: 'prior chain of thought',
    });

    // Oversized reasoning_content cannot bypass the 16,000-byte prepaid pass cap (no call charged).
    const bigRes = await handleChatCompletionsRequest(
      postChat({
        model: 'deepseek-v4.1-flash-1214',
        stream: true,
        messages: [
          { role: 'user', content: 'short' },
          { role: 'assistant', content: 'ok', reasoning_content: 'x'.repeat(PASS_MAX_PROMPT_BYTES + 1) },
          { role: 'user', content: 'next' },
        ],
      }, { authorization: `Bearer ${SECRET}` }),
      envStream,
      async () => [],
      undefined,
      { getPassLedger: book.getPassLedger, now: () => NOW },
    );
    expect(bigRes.status).toBe(413);
    expect(book.passes.balance(HASH)?.left).toBe(1);
  });

  test('planChat preserves OpenAI content: null assistant tool_calls and counts tool payloads in rawPromptBytes', () => {
    const plan = planChat({
      model: 'deepseek-v4.1-flash-1214',
      messages: [
        { role: 'user', content: 'check price' },
        {
          role: 'assistant',
          content: null as unknown as string,
          reasoning_content: 'call spot tool',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_spot', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'get_spot', content: '{"usd":1.23}' },
      ],
    });
    const assistant = plan.convo.find((m) => m.role === 'assistant');
    expect(assistant).toEqual({
      role: 'assistant',
      content: '',
      reasoning_content: 'call spot tool',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_spot', arguments: '{}' } }],
    });
    const toolMsg = plan.convo.find((m) => m.role === 'tool');
    expect(toolMsg).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      name: 'get_spot',
      content: '{"usd":1.23}',
    });
    expect(plan.rawPromptBytes).toBeGreaterThan(80);
  });

  test('/ai console ships live SSE streaming, sessionStorage prepaid pass bar, Brave Leo copy buttons, and valid JS without innerHTML', () => {
    const html = renderWeb4AiConsoleHtml();
    expect(html).not.toContain('.innerHTML');
    expect(html).not.toContain('localStorage');
    expect(html).toContain('sessionStorage');
    expect(html).toContain('id="ai-pass-secret"');
    expect(html).toContain('id="ai-pass-check"');
    expect(html).toContain('id="copy-leo-endpoint"');
    expect(html).toContain('id="copy-leo-config"');
    expect(html).toContain('text/event-stream');
    expect(html).toContain('x-passki-pass-calls-left');
    expect(html).toContain('stream_options');
    expect(html).toContain('leo-pass');

    const openTag = '<script>';
    const closeTag = '</script>';
    const start = html.indexOf(openTag);
    const end = start >= 0 ? html.indexOf(closeTag, start + openTag.length) : -1;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const scriptBody = html.slice(start + openTag.length, end);
    expect(scriptBody.length).toBeGreaterThan(0);
    // Fails immediately if template-literal escaping introduces a JS syntax error.
    expect(() => new Function(scriptBody)).not.toThrow();
  });
});
