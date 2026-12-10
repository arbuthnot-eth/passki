import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';

const DatabaseSync = await (async () => {
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
  const spec = isBun ? 'bun:sqlite' : 'node:sqlite';
  const mod = (await import(spec)) as { Database?: new (p: string) => any; DatabaseSync?: new (p: string) => any };
  return (isBun ? mod.Database : mod.DatabaseSync)!;
})();

import {
  BRAVE_SEARCH_X402_BASE_URL,
  BRAVE_SEARCH_X402_MCP_TOOL,
  EphemeralPayerPool,
  HEADER_PAYMENT_RESPONSE,
  buildBraveSearchUrl,
  createBraveSearchX402Client,
  handleBraveSearchMcpCall,
  planBravePaySweep,
} from './brave-search-x402.js';
import {
  BASE_MAINNET_NETWORK,
  BASE_MAINNET_USDC_ADDRESS,
  EmailPaywallEngine,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_SIGNATURE,
  SUI_MAINNET_NETWORK,
  X402ApprovalRequiredError,
  encodeX402Header,
  wrapSqliteDatabase,
  type OutboundEmailMessage,
} from './email-paywall.js';
import {
  encodePaymentResponse,
  formatStealthMetaAddress,
  verifyStealthOwnership,
} from '../mint/x402-v2-stealth.js';

function makeTestStealthKeys() {
  const spendPriv = new Uint8Array(32).fill(0x11);
  const viewPriv = new Uint8Array(32).fill(0x22);
  const spendPub = secp256k1.getPublicKey(spendPriv, true);
  const viewPub = secp256k1.getPublicKey(viewPriv, true);
  const meta = formatStealthMetaAddress(spendPub, viewPub);
  return { spendPriv, viewPriv, spendPub, viewPub, meta };
}

describe('buildBraveSearchUrl', () => {
  it('builds llm-context and web search URLs cleanly', () => {
    const llmUrl = buildBraveSearchUrl({
      query: 'Brave Pay BAT 4.0 x402',
      count: 5,
      freshness: 'pm',
      country: 'US',
    });
    assert.ok(llmUrl.startsWith(`${BRAVE_SEARCH_X402_BASE_URL}/res/v1/llm/context?`));
    const u = new URL(llmUrl);
    assert.equal(u.searchParams.get('q'), 'Brave Pay BAT 4.0 x402');
    assert.equal(u.searchParams.get('count'), '5');
    assert.equal(u.searchParams.get('freshness'), 'pm');
    assert.equal(u.searchParams.get('country'), 'US');

    const webUrl = buildBraveSearchUrl({ query: 'Cloudflare x402', mode: 'web' });
    assert.ok(webUrl.startsWith(`${BRAVE_SEARCH_X402_BASE_URL}/res/v1/web/search?`));
  });

  it('rejects empty queries, insecure http base URLs, and invalid params', () => {
    assert.throws(() => buildBraveSearchUrl({ query: '   ' }), /non-empty/);
    assert.throws(
      () => buildBraveSearchUrl({ query: 'ok' }, 'http://search.agent.s.brave.app'),
      /https:\/\//,
    );
    assert.throws(() => buildBraveSearchUrl({ query: 'ok', count: 99 }), /between 1 and 20/);
    assert.throws(() => buildBraveSearchUrl({ query: 'ok', country: 'usa' }), /2-letter/);
  });
});

describe('EphemeralPayerPool', () => {
  it('rotates session slots after maxQueriesPerSession and rejects when exhausted', () => {
    const pool = new EphemeralPayerPool({
      maxQueriesPerSession: 2,
      slots: [
        { sessionId: 'sess-a', address: '0x1111111111111111111111111111111111111111', maxUsdc: 10_000n },
        { sessionId: 'sess-b', address: '0x2222222222222222222222222222222222222222', maxUsdc: 10_000n },
      ],
    });

    const s1 = pool.nextSlot(5_000n);
    assert.equal(s1.sessionId, 'sess-a');
    pool.recordSpend(s1.sessionId, 5_000n);

    const s2 = pool.nextSlot(5_000n);
    assert.equal(s2.sessionId, 'sess-a');
    pool.recordSpend(s2.sessionId, 5_000n);

    // Must now rotate to sess-b
    const s3 = pool.nextSlot(5_000n);
    assert.equal(s3.sessionId, 'sess-b');
    pool.recordSpend(s3.sessionId, 5_000n);

    const s4 = pool.nextSlot(5_000n);
    assert.equal(s4.sessionId, 'sess-b');
    pool.recordSpend(s4.sessionId, 5_000n);

    assert.throws(() => pool.nextSlot(5_000n), /exhausted/);
  });
});

describe('createBraveSearchX402Client (live 402 flow + payer rotation + Seal archival)', () => {
  it('pays HTTP 402 on search.agent.s.brave.app, rotates payers, decodes receipt & archives to Walrus/Seal', async () => {
    const seenPayers: string[] = [];
    const archivedPayloads: Array<{ query: string; count: number }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (!headers.get(HEADER_PAYMENT_SIGNATURE)) {
        const challenge = encodeX402Header({
          x402Version: 2,
          accepts: [
            {
              scheme: 'exact',
              network: BASE_MAINNET_NETWORK,
              maxAmountRequired: '5000',
              resource: url,
              payTo: '0x3333333333333333333333333333333333333333',
              asset: BASE_MAINNET_USDC_ADDRESS,
            },
          ],
        });
        return new Response(JSON.stringify({ error: 'payment required' }), {
          status: 402,
          headers: {
            'Content-Type': 'application/json',
            [HEADER_PAYMENT_REQUIRED]: challenge,
          },
        });
      }

      const receiptHeader = encodePaymentResponse({
        success: true,
        network: BASE_MAINNET_NETWORK,
        transaction: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        payer: seenPayers[seenPayers.length - 1],
        amount: '5000',
      });

      return new Response(
        JSON.stringify({
          grounding: {
            generic: [
              {
                title: 'Brave Search API x402 Docs',
                url: 'https://brave.com/search/api/',
                snippets: ['Accountless USDC micropayments on Base via HTTP 402.'],
              },
            ],
          },
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            [HEADER_PAYMENT_RESPONSE]: receiptHeader,
          },
        },
      );
    };

    const pool = new EphemeralPayerPool({
      maxQueriesPerSession: 1,
      slots: [
        { sessionId: 'ika-ephem-1', address: '0x1111111111111111111111111111111111111111' },
        { sessionId: 'ika-ephem-2', address: '0x2222222222222222222222222222222222222222' },
      ],
    });

    const client = createBraveSearchX402Client({
      agentHandle: 'researcher',
      ownerEmail: 'brandon.arbuthnot@protonmail.com',
      payerPool: pool,
      fetchFn: mockFetch,
      now: () => 1_796_800_000_000,
      signPayment: async (req) => {
        seenPayers.push(req.payerSlot.address);
        return {
          paymentSignature: encodeX402Header({
            x402Version: 2,
            network: req.option.network,
            payer: req.payerSlot.address,
            amount: req.amountUsdc.toString(),
          }),
          paymentId: `pay-${seenPayers.length}`,
        };
      },
      sealArchive: async ({ query, results }) => {
        archivedPayloads.push({ query, count: results.length });
        return {
          walrusBlobId: `walrus_blob_${archivedPayloads.length}`,
          sealPolicyId: 'seal_policy_researcher_v1',
        };
      },
    });

    const r1 = await client.search({ query: 'Brave Search x402' });
    assert.equal(r1.rawStatus, 200);
    assert.equal(r1.payerSessionId, 'ika-ephem-1');
    assert.equal(r1.results.length, 1);
    assert.equal(r1.results[0].title, 'Brave Search API x402 Docs');
    assert.equal(r1.paymentReceipt?.success, true);
    assert.equal(
      r1.paymentReceipt?.transaction,
      '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );
    assert.equal(r1.sealArchive?.walrusBlobId, 'walrus_blob_1');

    // Second query must automatically rotate to ika-ephem-2
    const r2 = await client.search({ query: 'Cloudflare Deferred x402' });
    assert.equal(r2.payerSessionId, 'ika-ephem-2');
    assert.equal(r2.payerAddress, '0x2222222222222222222222222222222222222222');
    assert.equal(r2.sealArchive?.walrusBlobId, 'walrus_blob_2');

    // Verify MCP tool handler works cleanly too
    assert.equal(BRAVE_SEARCH_X402_MCP_TOOL.name, 'brave_search_x402');
    const mcpErr = await handleBraveSearchMcpCall(client, { query: 'third query hits exhausted pool' });
    assert.equal(mcpErr.isError, true);
    assert.match(mcpErr.content[0].text, /exhausted/);
  });

  it('escalates over-cap Brave Search 402 charges to Cloudflare Email Passkey approval', async () => {
    const db = new DatabaseSync(':memory:');
    const sentEmails: OutboundEmailMessage[] = [];
    const engine = new EmailPaywallEngine({
      sql: wrapSqliteDatabase(db),
      emailSender: {
        send: async (msg) => {
          sentEmails.push(msg);
          return { messageId: 'cf-email-1' };
        },
      },
    });

    const expensiveFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return new Response(null, {
        status: 402,
        headers: {
          [HEADER_PAYMENT_REQUIRED]: encodeX402Header({
            x402Version: 2,
            accepts: [
              {
                scheme: 'exact',
                network: BASE_MAINNET_NETWORK,
                maxAmountRequired: '40000', // $0.04 > default $0.025 auto-approve
                resource: url,
                payTo: '0x3333333333333333333333333333333333333333',
                asset: BASE_MAINNET_USDC_ADDRESS,
              },
            ],
          }),
        },
      });
    };

    const client = createBraveSearchX402Client({
      agentHandle: 'researcher',
      ownerEmail: 'brandon.arbuthnot@protonmail.com',
      engine,
      fetchFn: expensiveFetch,
      signPayment: async () => {
        throw new Error('should not sign without human passkey approval');
      },
    });

    await assert.rejects(
      () => client.search({ query: 'expensive deep research batch' }),
      (err: unknown) => err instanceof X402ApprovalRequiredError,
    );
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'brandon.arbuthnot@protonmail.com');
    assert.match(sentEmails[0].text, /https:\/\/passki\.xyz\/approve\//);
  });
});

describe('planBravePaySweep (Brave Pay & Rewards Card stablecoin funding pipe)', () => {
  it('derives a fresh EIP-5564 stealth address for Brave Pay sweeps and verifies recipient ownership', () => {
    const keys = makeTestStealthKeys();
    const ephemPriv = new Uint8Array(32).fill(0x33);

    const plan = planBravePaySweep({
      availableUsdc: 5_250_000n, // $5.25 USDC collected from Passki x402 / Email Paywall
      destination: keys.meta,
      resolvedFromName: 'brandon.brave',
      ephemeralPrivKey: ephemPriv,
    });

    assert.equal(plan.shouldSweep, true);
    assert.equal(plan.network, BASE_MAINNET_NETWORK);
    assert.equal(plan.amountUsdc, 5_250_000n);
    assert.equal(plan.resolvedFromName, 'brandon.brave');
    assert.equal(plan.requiresServerPrivateKey, false);
    assert.ok(plan.stealth);

    const owned = verifyStealthOwnership({
      stealthAddress: plan.stealth.stealthAddress,
      ephemeralPubKey: plan.stealth.ephemeralPubKey,
      viewTag: plan.stealth.viewTag,
      viewingPrivKey: keys.viewPriv,
      spendingPubKey: keys.spendPub,
    });
    assert.equal(owned.isOwner, true);
    assert.equal(owned.viewTagMatched, true);
  });

  it('skips dust sweeps below threshold and supports gas-sponsored Sui USDC sweeps', () => {
    const suiAddr = '0x' + 'ab'.repeat(32);

    const dust = planBravePaySweep({
      availableUsdc: 250_000n, // $0.25 < $1.00 default threshold
      network: SUI_MAINNET_NETWORK,
      destination: suiAddr,
    });
    assert.equal(dust.shouldSweep, false);
    assert.equal(dust.gasSponsored, true);

    const ready = planBravePaySweep({
      availableUsdc: 2_000_000n,
      network: SUI_MAINNET_NETWORK,
      destination: suiAddr,
      resolvedFromName: 'brandon.sui',
    });
    assert.equal(ready.shouldSweep, true);
    assert.equal(ready.gasSponsored, true);
    assert.equal(ready.payTo, suiAddr);

    assert.throws(
      () => planBravePaySweep({ availableUsdc: 2_000_000n, destination: 'not-an-address' }),
      /Invalid Brave Pay sweep destination/,
    );
  });
});
