import { describe, expect, test, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { Database } from 'bun:sqlite';
import {
  BAT_ETH_CONTRACT,
  BAT_ETH_DECIMALS,
  BAT_HOLDER_MIN_BAT,
  BAT_HOLDER_QUOTA_MULTIPLIER,
  BAT_PASS_AMOUNT,
  BAT_PASS_CALLS,
  BAT_PASS_RAW_AMOUNT,
  BAT_SOLANA_DECIMALS,
  BAT_SOLANA_MINT,
  BAT_TOKENS,
  batRawToNumber,
  buildEthereumBatEip681Uri,
  buildSolanaBatPayUri,
  encodeErc20BatTransferData,
  formatBatAmount,
  parseBatAmount,
} from '../../bat-tokens.js';
import { CallPasses } from '../call-passes.js';
import {
  batPassReference,
  handleBatPassTerms,
  handleBuyPassWithBat,
  resolveBatSolanaRecipient,
  verifySolanaSplBatPayment,
  type SolanaParsedTransaction,
} from '../bat-solana.js';
import {
  checkBatHolder,
  clearBatHolderCache,
  handleBatStatusRequest,
} from '../bat-holder.js';
import {
  handleChatCompletionsRequest,
  handleModelsRequest,
  renderWeb4AiConsoleHtml,
} from '../web4-open-models.js';

const RECIPIENT = '8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7';
const PAYER_SOL = '4UHmb2d126iLagteMyAZ3hBgt5zmEufqZwrwFvwLDgqk';
const OTHER_SOL = 'CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1';
const ETH_ADDR = '0x1111111111111111111111111111111111111111';
const VALID_SIG = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d9f6vY3xK8P2mQ7wR4tN9zA1bC3dE5fG7hJ9kL2mN4pQ';
const PASS_HASH_A = 'a'.repeat(64);
const PASS_HASH_B = 'b'.repeat(64);

function makeLedger() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const sql = <T = Record<string, unknown>>(q: TemplateStringsArray, ...v: (string | number)[]) =>
    db.query(q.join('?')).all(...v) as T[];
  const passes = new CallPasses(sql);
  return {
    passes,
    ledger: {
      buyPass: async (...a: Parameters<CallPasses['buy']>) => passes.buy(...a),
      hasPassBuy: async (d: string, h: string) => passes.hasBuy(d, h),
      passBalance: async (h: string) => passes.balance(h),
    },
  };
}

function makeSolBatTx(opts: {
  err?: unknown;
  mint?: string;
  owner?: string;
  preAmount?: string;
  postAmount?: string;
  /** Solana Pay reference key carried as a read-only account (binds the payment to one pass). */
  reference?: string;
  blockTime?: number;
}): SolanaParsedTransaction {
  const mint = opts.mint ?? BAT_SOLANA_MINT;
  const owner = opts.owner ?? RECIPIENT;
  return {
    slot: 300_000_000,
    blockTime: opts.blockTime ?? 1_766_500_000,
    meta: {
      err: opts.err === undefined ? null : opts.err,
      preTokenBalances: [
        { accountIndex: 1, mint, owner: PAYER_SOL, uiTokenAmount: { amount: '5000000000', decimals: 8 } },
        ...(opts.preAmount !== undefined
          ? [{ accountIndex: 2, mint, owner, uiTokenAmount: { amount: opts.preAmount, decimals: 8 } }]
          : []),
      ],
      postTokenBalances: [
        { accountIndex: 1, mint, owner: PAYER_SOL, uiTokenAmount: { amount: '4000000000', decimals: 8 } },
        { accountIndex: 2, mint, owner, uiTokenAmount: { amount: opts.postAmount ?? '1000000000', decimals: 8 } },
      ],
    },
    transaction: {
      message: {
        accountKeys: [
          { pubkey: PAYER_SOL, signer: true },
          { pubkey: owner, signer: false },
          ...(opts.reference ? [{ pubkey: opts.reference, signer: false }] : []),
        ],
      },
    },
  };
}

describe('Pillar 3: Canonical BAT token metadata & wallet helpers', () => {
  test('exposes exact verified Ethereum ERC-20 and Solana SPL-BAT contracts and decimals', () => {
    expect(BAT_ETH_CONTRACT).toBe('0x0D8775F648430679A709E98d2b0Cb6250d2887EF');
    expect(BAT_ETH_DECIMALS).toBe(18);
    expect(BAT_SOLANA_MINT).toBe('EPeUFDgHRxs9xxEPVaL6kfGQvCon7jmAWKVUHuux1Tpz');
    expect(BAT_SOLANA_DECIMALS).toBe(8);
    expect(BAT_TOKENS.ethereum.standard).toBe('ERC-20');
    expect(BAT_TOKENS.solana.standard).toBe('SPL');
  });

  test('parses and formats BAT amounts without floating-point drift', () => {
    expect(parseBatAmount('10', 8)).toBe(1_000_000_000n);
    expect(parseBatAmount('12.34567891', 8)).toBe(1_234_567_891n);
    expect(parseBatAmount('10.5', 18)).toBe(10_500_000_000_000_000_000n);
    expect(parseBatAmount('0', 8)).toBeNull();
    expect(parseBatAmount('1.123456789', 8)).toBeNull();

    expect(formatBatAmount(1_000_000_000n, 8)).toBe('10');
    expect(formatBatAmount(1_250_000_000n, 8)).toBe('12.5');
    expect(formatBatAmount(15_250_000_000_000_000_000n, 18)).toBe('15.25');
    expect(batRawToNumber(1_250_000_000n, 8)).toBe(12.5);
  });

  test('encodes ERC-20 transfer calldata and builds Solana Pay / EIP-681 URIs', () => {
    const data = encodeErc20BatTransferData(ETH_ADDR, 10_000_000_000_000_000_000n);
    expect(data.startsWith('0xa9059cbb')).toBe(true);
    expect(data.length).toBe(10 + 64 + 64);
    expect(data.slice(10, 74)).toBe('0'.repeat(24) + '1'.repeat(40));

    const solUri = buildSolanaBatPayUri(RECIPIENT, 10, 'Passki BAT');
    expect(solUri).toContain(`solana:${RECIPIENT}?`);
    expect(solUri).toContain(`spl-token=${BAT_SOLANA_MINT}`);
    expect(solUri).toContain('amount=10');

    const ethUri = buildEthereumBatEip681Uri(ETH_ADDR, 10_000_000_000_000_000_000n);
    expect(ethUri).toContain(`ethereum:${BAT_ETH_CONTRACT}@1/transfer?`);
    expect(ethUri).toContain(`address=${ETH_ADDR}`);
    expect(ethUri).toContain('uint256=10000000000000000000');
  });
});

describe('Pillar 1: Solana SPL-BAT prepaid passes', () => {
  test('verifies a valid 10 BAT SPL transfer to the configured recipient', async () => {
    const res = await verifySolanaSplBatPayment(
      VALID_SIG,
      { recipient: RECIPIENT, requiredRawAmount: BAT_PASS_RAW_AMOUNT },
      { fetchTx: async () => makeSolBatTx({ preAmount: '200000000', postAmount: '1200000000' }) },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.receivedRaw).toBe(1_000_000_000n);
      expect(res.payer).toBe(PAYER_SOL);
      expect(res.mint).toBe(BAT_SOLANA_MINT);
      expect(res.recipient).toBe(RECIPIENT);
    }
  });

  test('rejects wrong mint, wrong recipient, insufficient amount, failed tx, and missing tx', async () => {
    const wrongMint = await verifySolanaSplBatPayment(
      VALID_SIG,
      { recipient: RECIPIENT },
      { fetchTx: async () => makeSolBatTx({ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }) },
    );
    expect(wrongMint.ok).toBe(false);
    if (!wrongMint.ok) expect(wrongMint.status).toBe(402);

    const wrongRecipient = await verifySolanaSplBatPayment(
      VALID_SIG,
      { recipient: RECIPIENT },
      { fetchTx: async () => makeSolBatTx({ owner: OTHER_SOL }) },
    );
    expect(wrongRecipient.ok).toBe(false);
    if (!wrongRecipient.ok) expect(wrongRecipient.status).toBe(402);

    const insufficient = await verifySolanaSplBatPayment(
      VALID_SIG,
      { recipient: RECIPIENT },
      { fetchTx: async () => makeSolBatTx({ preAmount: '0', postAmount: '999999999' }) },
    );
    expect(insufficient.ok).toBe(false);
    if (!insufficient.ok) {
      expect(insufficient.status).toBe(402);
      expect(insufficient.error).toMatch(/Insufficient SPL-BAT/);
    }

    const failedTx = await verifySolanaSplBatPayment(
      VALID_SIG,
      { recipient: RECIPIENT },
      { fetchTx: async () => makeSolBatTx({ err: { InstructionError: [0, 'Custom'] } }) },
    );
    expect(failedTx.ok).toBe(false);
    if (!failedTx.ok) expect(failedTx.error).toMatch(/meta\.err/);

    const missingTx = await verifySolanaSplBatPayment(
      VALID_SIG,
      { recipient: RECIPIENT },
      { fetchTx: async () => null },
    );
    expect(missingTx.ok).toBe(false);
    if (!missingTx.ok) expect(missingTx.status).toBe(402);

    const badSig = await verifySolanaSplBatPayment('not-a-sig', { recipient: RECIPIENT });
    expect(badSig.ok).toBe(false);
    if (!badSig.ok) expect(badSig.status).toBe(400);
  });

  test('mints 100-call pass, allows idempotent retry for same hash, and rejects replay for different hash', async () => {
    const { ledger } = makeLedger();
    const env = { BAT_SOLANA_RECIPIENT: RECIPIENT, PASSKI_LICENSE_LEDGER: {} as never };
    const deps = {
      getLedger: async () => ledger,
      fetchTx: async () => makeSolBatTx({ preAmount: '0', postAmount: '1000000000', reference: batPassReference(PASS_HASH_A) }),
      now: () => 1_766_500_000_000,
    };

    const claimA = await handleBuyPassWithBat(
      new Request(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${PASS_HASH_A}/bat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ txSignature: VALID_SIG }),
      }),
      env,
      deps,
    );
    expect(claimA.status).toBe(200);
    const bodyA = (await claimA.json()) as { pass: { callsLeft: number }; paid: { rail: string; amountBat: string } };
    expect(bodyA.pass.callsLeft).toBe(BAT_PASS_CALLS);
    expect(bodyA.paid.rail).toBe('solana-spl-bat');
    expect(bodyA.paid.amountBat).toBe(String(BAT_PASS_AMOUNT));

    // Idempotent retry with same hash returns existing balance without double-crediting
    const retryA = await handleBuyPassWithBat(
      new Request(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${PASS_HASH_A}/bat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ txSignature: VALID_SIG }),
      }),
      env,
      deps,
    );
    expect(retryA.status).toBe(200);
    const retryBody = (await retryA.json()) as { pass: { callsLeft: number } };
    expect(retryBody.pass.callsLeft).toBe(BAT_PASS_CALLS);

    // The same payment cannot load a different pass: it carries pass A's reference
    const replayB = await handleBuyPassWithBat(
      new Request(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${PASS_HASH_B}/bat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ txSignature: VALID_SIG }),
      }),
      env,
      deps,
    );
    expect(replayB.status).toBe(402);
  });

  test('resolves BAT_SOLANA_RECIPIENT env var first, then falls back to ENS resolver', async () => {
    const fromEnv = await resolveBatSolanaRecipient(
      { BAT_SOLANA_RECIPIENT: OTHER_SOL },
      async () => RECIPIENT,
    );
    expect(fromEnv).toEqual({ recipient: OTHER_SOL, source: 'env' });

    const fromEns = await resolveBatSolanaRecipient({}, async () => RECIPIENT);
    expect(fromEns).toEqual({ recipient: RECIPIENT, source: 'ens' });

    const termsRes = await handleBatPassTerms(
      { PASSKI_LICENSE_LEDGER: {} as never },
      'https://passki.xyz',
      { resolveSolanaPayTo: async () => RECIPIENT },
      PASS_HASH_A,
    );
    expect(termsRes.status).toBe(200);
    const terms = (await termsRes.json()) as { mint: string; recipient: string; requiredBat: number; calls: number; solanaPayUri: string };
    expect(terms.mint).toBe(BAT_SOLANA_MINT);
    expect(terms.recipient).toBe(RECIPIENT);
    expect(terms.requiredBat).toBe(BAT_PASS_AMOUNT);
    expect(terms.calls).toBe(BAT_PASS_CALLS);
    expect(terms.solanaPayUri).toContain(BAT_SOLANA_MINT);
  });
});

describe('Pillar 2: BAT Holder Tier on /ai', () => {
  beforeEach(() => clearBatHolderCache());

  test('verifies Ethereum ERC-20 BAT holder balance, threshold, and TTL cache', async () => {
    let calls = 0;
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      calls++;
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: Array<{ to?: string; data?: string }> };
      expect(body.method).toBe('eth_call');
      expect(body.params[0]?.to).toBe(BAT_ETH_CONTRACT);
      expect(body.params[0]?.data?.startsWith('0x70a08231')).toBe(true);
      // 15 BAT in 18 decimals = 15 * 10^18 = 0xd02ab486cedc0000
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0xd02ab486cedc0000' }));
    }) as typeof fetch;

    let t = 1_000_000;
    const first = await checkBatHolder({ address: ETH_ADDR }, {}, { fetch: mockFetch, now: () => t });
    expect(first.isHolder).toBe(true);
    expect(first.quotaMultiplier).toBe(BAT_HOLDER_QUOTA_MULTIPLIER);
    expect(first.ethBat).toBe('15');
    expect(first.cached).toBe(false);
    expect(calls).toBe(1);

    // Second call within 5 min uses cache
    t += 60_000;
    const second = await checkBatHolder({ address: ETH_ADDR }, {}, { fetch: mockFetch, now: () => t });
    expect(second.isHolder).toBe(true);
    expect(second.cached).toBe(true);
    expect(calls).toBe(1);

    // After TTL expires, re-fetches
    t += 6 * 60_000;
    const third = await checkBatHolder({ address: ETH_ADDR }, {}, { fetch: mockFetch, now: () => t });
    expect(third.cached).toBe(false);
    expect(calls).toBe(2);
  });

  test('verifies Solana SPL-BAT balance and below-threshold rejection', async () => {
    const mockFetchLow = (async () =>
      new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          value: [
            { account: { data: { parsed: { info: { tokenAmount: { amount: '500000000' } } } } } }, // 5 BAT
          ],
        },
      }))) as typeof fetch;

    const low = await checkBatHolder({ address: RECIPIENT }, {}, { fetch: mockFetchLow });
    expect(low.isHolder).toBe(false);
    expect(low.quotaMultiplier).toBe(1);
    expect(low.solBat).toBe('5');

    clearBatHolderCache();
    const mockFetchHigh = (async () =>
      new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          value: [
            { account: { data: { parsed: { info: { tokenAmount: { amount: '600000000' } } } } } },
            { account: { data: { parsed: { info: { tokenAmount: { amount: '500000000' } } } } } },
          ],
        },
      }))) as typeof fetch;

    const high = await checkBatHolder({ address: RECIPIENT }, {}, { fetch: mockFetchHigh });
    expect(high.isHolder).toBe(true);
    expect(high.solBat).toBe('11');
    expect(high.quotaMultiplier).toBe(BAT_HOLDER_QUOTA_MULTIPLIER);
  });

  test('resolves .passki.eth alias across ETH + SOL and serves /api/ai/v1/bat/status', async () => {
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string };
      if (body.method === 'eth_call') {
        // 6 BAT = 6 * 10^18 = 0x53444835ec580000
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x53444835ec580000' }));
      }
      // 5 BAT on Solana
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '500000000' } } } } } }] },
      }));
    }) as typeof fetch;

    const statusRes = await handleBatStatusRequest(
      new Request('https://passki.xyz/api/ai/v1/bat/status?alias=brando.passki.eth'),
      { AI_DAILY_TOKENS_ANON: '20000' },
      {
        fetch: mockFetch,
        resolveAliasChains: async (label) => (label === 'brando' ? { eth: ETH_ADDR, sol: RECIPIENT } : null),
      },
    );
    expect(statusRes.status).toBe(200);
    const body = (await statusRes.json()) as {
      isHolder: boolean;
      alias: string;
      totalBat: number;
      quotaMultiplier: number;
      quota: { standardAnonTokensPerDay: number; boostedAnonTokensPerDay: number };
    };
    expect(body.isHolder).toBe(true);
    expect(body.alias).toBe('brando.passki.eth');
    expect(body.totalBat).toBe(11);
    expect(body.quotaMultiplier).toBe(3);
    expect(body.quota.standardAnonTokensPerDay).toBe(20000);
    expect(body.quota.boostedAnonTokensPerDay).toBe(60000);
  });

  test('applies 3x boosted free daily quota in handleChatCompletionsRequest for BAT holders', async () => {
    const reservedCaps: number[] = [];
    const fakeAgent = {
      reserve: async (tokens: number, cap: number) => {
        reservedCaps.push(cap);
        return { ok: true as const, usedToday: tokens, cap };
      },
      settle: async (_r: number, charged: number) => ({ usedToday: charged }),
      refund: async () => {},
      usage: async () => ({ day: '2026-12-23', usedToday: 0, receipts: [] }),
    };

    const env = {
      AI: { run: async () => ({ choices: [{ message: { content: 'BAT boosted reply' } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }) },
      PASSKI_AI_AGENT: {} as never,
      AI_DAILY_TOKENS_ANON: '10000',
    };

    const mockBatFetch = (async () =>
      new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '1200000000' } } } } } }] },
      }))) as typeof fetch;

    const res = await handleChatCompletionsRequest(
      new Request('https://passki.xyz/api/ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.42',
          'x-passki-bat-address': RECIPIENT,
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash-1214',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      }),
      env,
      async () => [],
      async () => fakeAgent,
      { batFetch: mockBatFetch },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('x-passki-bat-holder')).toBe('true');
    expect(res.headers.get('x-passki-bat-multiplier')).toBe('3');
    expect(reservedCaps[0]).toBe(30000);

    const payload = (await res.json()) as { passki: { quota: { capPerDay: number; batHolder?: boolean; batMultiplier?: number } } };
    expect(payload.passki.quota.capPerDay).toBe(30000);
    expect(payload.passki.quota.batHolder).toBe(true);
    expect(payload.passki.quota.batMultiplier).toBe(3);
  });

  test('advertises BAT pass & holder tier in /api/ai/v1/models and renders /ai BAT UI', async () => {
    const modelsRes = handleModelsRequest();
    const models = (await modelsRes.json()) as { passki: { bat: { prepaidPass: { mint: string }; holderTier: { thresholdBat: number; quotaMultiplier: number } } } };
    expect(models.passki.bat.prepaidPass.mint).toBe(BAT_SOLANA_MINT);
    expect(models.passki.bat.holderTier.thresholdBat).toBe(BAT_HOLDER_MIN_BAT);
    expect(models.passki.bat.holderTier.quotaMultiplier).toBe(BAT_HOLDER_QUOTA_MULTIPLIER);

    const html = renderWeb4AiConsoleHtml({ batSolanaRecipient: RECIPIENT });
    expect(html).toContain('BAT Holder Perks');
    expect(html).toContain('Brave Leo BYOM');
    expect(html).toContain(BAT_SOLANA_MINT);
    expect(html).toContain(BAT_ETH_CONTRACT);
    expect(html).toContain(RECIPIENT);
  });
});

describe('Pillar 1: BAT pass claim route is not shadowed by the paid-model wildcard', () => {
  const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const registrations = [...indexSrc.matchAll(/^app\.(get|post|put|delete|all)\('([^']+)'/gm)].map((m) => ({ method: m[1]!.toUpperCase(), path: m[2]! }));
  const CLAIM = '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash/bat';

  test('registers the BAT claim POST before POST /api/ai/v1/openrouter/*', () => {
    const claimIdx = registrations.findIndex((r) => r.method === 'POST' && r.path === CLAIM);
    const wildcardIdx = registrations.findIndex((r) => r.method === 'POST' && r.path === '/api/ai/v1/openrouter/*');
    expect(claimIdx).toBeGreaterThanOrEqual(0);
    expect(wildcardIdx).toBeGreaterThanOrEqual(0);
    expect(registrations.filter((r) => r.method === 'POST' && r.path === CLAIM)).toHaveLength(1);
    expect(claimIdx).toBeLessThan(wildcardIdx);
  });

  test('Hono routes the claim path (registration order from index.ts) to the BAT handler', async () => {
    // Replay every /api/ai/v1 route from index.ts, in its source order, into a fresh Hono app.
    const app = new Hono();
    for (const r of registrations.filter((x) => x.path.startsWith('/api/ai/v1'))) {
      app.on(r.method, r.path, (c) => c.json({ route: `${r.method} ${r.path}` }));
    }
    const res = await app.request(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${'0'.repeat(64)}/bat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txSignature: '1'.repeat(64) }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ route: `POST ${CLAIM}` });

    // The existing pass purchase and paid-model routes still resolve to their own handlers.
    const buy = await app.request(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${'0'.repeat(64)}`, { method: 'POST' });
    expect(await buy.json()).toEqual({ route: 'POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash' });
    const paid = await app.request('https://passki.xyz/api/ai/v1/openrouter/claude-sonnet-5.6', { method: 'POST' });
    expect(await paid.json()).toEqual({ route: 'POST /api/ai/v1/openrouter/*' });
  });
});

describe('BAT pass payments are bound to one pass (Solana Pay reference)', () => {
  const env = { BAT_SOLANA_RECIPIENT: RECIPIENT, PASSKI_LICENSE_LEDGER: {} as never };
  const NOW = 1_766_500_000_000;
  const claim = (hash: string, tx: SolanaParsedTransaction) =>
    handleBuyPassWithBat(
      new Request(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${hash}/bat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ txSignature: VALID_SIG }),
      }),
      env,
      { getLedger: async () => makeLedger().ledger, fetchTx: async () => tx, now: () => NOW },
    );

  test('each pass hash has its own stable reference, a valid 32-byte Solana key', () => {
    const a = batPassReference(PASS_HASH_A);
    expect(a).toBe(batPassReference(PASS_HASH_A));
    expect(a).not.toBe(batPassReference(PASS_HASH_B));
    expect(a).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  });

  test('a transfer to Passki without the pass reference cannot be claimed by whoever sees it first', async () => {
    const res = await claim(PASS_HASH_A, makeSolBatTx({ preAmount: '0', postAmount: '1000000000' }));
    expect(res.status).toBe(402);
    expect(JSON.stringify(await res.json())).toContain('reference');
  });

  test('a transfer older than 24 hours is refused', async () => {
    const old = makeSolBatTx({ preAmount: '0', postAmount: '1000000000', reference: batPassReference(PASS_HASH_A), blockTime: NOW / 1000 - 25 * 3600 });
    expect((await claim(PASS_HASH_A, old)).status).toBe(402);
  });

  test('the 402 offer and the per-pass terms give a Solana Pay link carrying the reference', async () => {
    const ref = batPassReference(PASS_HASH_A);
    const offer = await handleBuyPassWithBat(
      new Request(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${PASS_HASH_A}/bat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      env,
      { getLedger: async () => makeLedger().ledger },
    );
    expect(offer.status).toBe(402);
    expect(((await offer.json()) as { solanaPayUri: string }).solanaPayUri).toContain(`reference=${ref}`);

    const terms = await handleBatPassTerms(env, 'https://passki.xyz', {}, PASS_HASH_A);
    const t = (await terms.json()) as { reference: string; solanaPayUri: string };
    expect(t.reference).toBe(ref);
    expect(t.solanaPayUri).toContain(`reference=${ref}`);

    // Without a pass hash there is no payable link: a bare link could not be bound to any pass.
    const bare = (await (await handleBatPassTerms(env, 'https://passki.xyz', {})).json()) as { solanaPayUri: string | null };
    expect(bare.solanaPayUri).toBeNull();
  });
});

describe('BAT pass sales in the usage counter', () => {
  test('are counted once with no dollar amount (10 BAT is not $0.50)', async () => {
    const points: { blobs: string[]; doubles: number[] }[] = [];
    const env = { BAT_SOLANA_RECIPIENT: RECIPIENT, PASSKI_LICENSE_LEDGER: {} as never, USAGE_STATS: { writeDataPoint: (p: { blobs: string[]; doubles: number[] }) => { points.push(p); } } };
    const res = await handleBuyPassWithBat(
      new Request(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${PASS_HASH_A}/bat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txSignature: VALID_SIG }) }),
      env as never,
      { getLedger: async () => makeLedger().ledger, fetchTx: async () => makeSolBatTx({ preAmount: '0', postAmount: '1000000000', reference: batPassReference(PASS_HASH_A) }), now: () => 1_766_500_000_000 },
    );
    expect(res.status).toBe(200);
    expect(points.map((p) => [p.blobs[0], p.blobs[2], p.doubles[0]])).toEqual([['pass_buy', 'solana-bat', 0]]);
  });
});
