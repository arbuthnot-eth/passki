/**
 * Tests for Passki Paid Inbox, Seal-to-Walrus Zero-Plaintext Storage,
 * x402 v2 Anti-Spam Bonds, Human-in-the-Loop Email Passkey Approvals,
 * and `createPasskiX402Fetch()`.
 *
 * Uses standard `node:test` + `node:assert/strict` + real in-memory SQLite
 * (`node:sqlite` / `bun:sqlite`) so the suite runs identically under both
 * `bun test` and `node --test`, while exercising the exact SQL statements
 * used on Cloudflare Durable Object `ctx.storage.sql`.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEmail } from 'agents/email';

const DatabaseSync = await (async () => {
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
  const spec = isBun ? 'bun:sqlite' : 'node:sqlite';
  const mod = (await import(spec)) as { Database?: new (p: string) => any; DatabaseSync?: new (p: string) => any };
  return (isBun ? mod.Database : mod.DatabaseSync)!;
})();
import {
  BASE_MAINNET_NETWORK,
  BASE_MAINNET_USDC_ADDRESS,
  DEFAULT_BOND_AMOUNT_USDC,
  EmailPaywallEngine,
  HEADER_PASSKI_X402,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_SIGNATURE,
  SUI_MAINNET_NETWORK,
  SUI_MAINNET_USDC_TYPE,
  X402ApprovalRequiredError,
  X402SpendCapError,
  createAgentReplySender,
  createCloudflareEmailSender,
  createPasskiX402Fetch,
  createWorkersEmailHandler,
  decodeX402Header,
  encodeX402Header,
  parsePasskiEmailHandle,
  wrapSqliteDatabase,
  type OutboundEmailMessage,
  type PasskiEmailSender,
  type PasskeyApprovalProof,
  type SealEncryptInput,
  type SqlStorageLike,
  type X402PaymentRequired,
  type X402SignPaymentRequest,
} from './email-paywall.js';

// ─── Test Harness Helpers ─────────────────────────────────────────────

interface TestSqlHandle {
  db: DatabaseSync;
  sql: SqlStorageLike;
}

function createTestSql(): TestSqlHandle {
  const db = new DatabaseSync(':memory:');
  return { db, sql: wrapSqliteDatabase(db) };
}

interface RecordedEmail extends OutboundEmailMessage {
  id: string;
}

function createMockSendEmailBinding() {
  const sent: RecordedEmail[] = [];
  const binding = {
    async send(builder: {
      from: string | { email: string; name?: string };
      to: string | string[];
      subject: string;
      text?: string;
      html?: string;
      headers?: Record<string, string>;
      replyTo?: string | { email: string; name?: string };
    }) {
      const id = `cf_msg_${sent.length + 1}`;
      sent.push({
        id,
        from: typeof builder.from === 'string' ? builder.from : builder.from.email,
        to: Array.isArray(builder.to) ? builder.to.join(',') : builder.to,
        subject: builder.subject,
        text: builder.text ?? '',
        html: builder.html,
        headers: builder.headers,
        replyTo:
          typeof builder.replyTo === 'string'
            ? builder.replyTo
            : builder.replyTo?.email,
      });
      return { messageId: id };
    },
  } as unknown as SendEmail;

  const sender: PasskiEmailSender = createCloudflareEmailSender(binding);
  return { binding, sender, sent };
}

const VALID_AUTH_HEADERS = {
  'Authentication-Results': 'mx.cloudflare.net; dkim=pass header.d=sender.org; spf=pass',
  'Message-ID': '<msg-001@sender.org>',
};

// ─── 1. Unified Agent Identity (<handle>@passki.xyz) ──────────────────

describe('parsePasskiEmailHandle', () => {
  test('maps canonical handle@passki.xyz to unified SuiNS and subdomain identity', () => {
    const id = parsePasskiEmailHandle('alice@passki.xyz');
    assert.deepEqual(id, {
      handle: 'alice',
      domain: 'passki.xyz',
      suiName: 'alice.sui',
      subdomain: 'alice.passki.xyz',
      canonicalEmail: 'alice@passki.xyz',
      rawAddress: 'alice@passki.xyz',
    });
  });

  test('supports +tag subaddressing and RFC 5322 display-name wrapping', () => {
    const tagged = parsePasskiEmailHandle('alice+billing@passki.xyz');
    assert.deepEqual(tagged, {
      handle: 'alice',
      tag: 'billing',
      domain: 'passki.xyz',
      suiName: 'alice.sui',
      subdomain: 'alice.passki.xyz',
      canonicalEmail: 'alice@passki.xyz',
      rawAddress: 'alice+billing@passki.xyz',
    });

    const displayWrapped = parsePasskiEmailHandle('"Alice Agent" <ALICE-99+vip.2026@PASSKI.XYZ>');
    assert.deepEqual(displayWrapped, {
      handle: 'alice-99',
      tag: 'vip.2026',
      domain: 'passki.xyz',
      suiName: 'alice-99.sui',
      subdomain: 'alice-99.passki.xyz',
      canonicalEmail: 'alice-99@passki.xyz',
      rawAddress: 'alice-99+vip.2026@passki.xyz',
    });
  });

  test('rejects foreign, spoofed, and malformed handles or domains', () => {
    const invalidInputs = [
      '',
      'alice',
      'alice@gmail.com',
      'alice@evil-passki.xyz',
      'alice@passki.xyz.attacker.com',
      'alice@sub.passki.xyz',
      '-alice@passki.xyz',
      'alice-@passki.xyz',
      'alice+@passki.xyz',
      'alice.bob@passki.xyz',
      'alice@passki.xyz@passki.xyz',
      'alice@passki.xyz\r\nBcc: evil@attacker.com',
      'Alice <alice@passki.xyz> extra',
    ];

    for (const bad of invalidInputs) {
      assert.equal(parsePasskiEmailHandle(bad), null, `Expected rejection for: ${bad}`);
    }
  });
});

// ─── 2. Allowlist, DKIM/SPF Gate & Seal-to-Walrus Zero-Plaintext ──────

describe('EmailPaywallEngine — Allowlist, DKIM/SPF & Seal-to-Walrus privacy', () => {
  test('rejects spoofed inbound emails failing DKIM/SPF without sending challenge backscatter', async () => {
    const { sql } = createTestSql();
    const { sender, sent } = createMockSendEmailBinding();
    const engine = new EmailPaywallEngine({ sql, emailSender: sender });

    const res = await engine.handleInboundEmail({
      from: 'spoofed@bank.example',
      to: 'alice@passki.xyz',
      subject: 'Urgent wire',
      text: 'Please transfer funds',
      headers: {
        'Authentication-Results': 'mx.cloudflare.net; dkim=fail; spf=fail',
      },
    });

    assert.equal(res.action, 'rejected');
    assert.equal(res.reason, 'dkim_spf_failed');
    assert.equal(sent.length, 0);
    assert.equal(engine.listMessages('alice').length, 0);
  });

  test('delivers allowlisted sender immediately with Seal-to-Walrus and ZERO plaintext in SQLite', async () => {
    const { db, sql } = createTestSql();
    const { sender, sent } = createMockSendEmailBinding();
    const secretBody = 'TOP_SECRET_ALPHA_MEMO_DO_NOT_STORE_IN_SQLITE_987654';
    const sealCalls: SealEncryptInput[] = [];

    const engine = new EmailPaywallEngine({
      sql,
      emailSender: sender,
      sealEncrypt: async (input) => {
        sealCalls.push(input);
        return {
          walrusBlobId: 'walrus_blob_z9y8x7w6',
          sealPolicyId: 'seal_policy_alice_sui_v1',
        };
      },
    });

    engine.addAllowlistSender('alice', 'bob@trusted.org');

    const res = await engine.handleInboundEmail({
      from: 'Bob <bob@trusted.org>',
      to: 'alice+private@passki.xyz',
      subject: 'Quarterly treasury plan',
      text: secretBody,
      headers: VALID_AUTH_HEADERS,
    });

    assert.equal(res.action, 'delivered');
    assert.equal(res.identity.handle, 'alice');
    assert.equal(res.identity.tag, 'private');
    assert.equal(res.identity.suiName, 'alice.sui');
    assert.deepEqual(res.sealed, {
      walrusBlobId: 'walrus_blob_z9y8x7w6',
      sealPolicyId: 'seal_policy_alice_sui_v1',
    });
    assert.equal(sealCalls.length, 1);
    assert.equal(sealCalls[0].bodyText, secretBody);
    // Trusted delivery sends no paywall challenge reply.
    assert.equal(sent.length, 0);

    // Inspect raw SQLite storage directly to guarantee ZERO plaintext body is stored!
    const stored = engine.getMessage(res.messageId);
    assert.ok(stored);
    assert.equal(stored.status, 'delivered');
    assert.equal(stored.bodyText, null);
    assert.equal(stored.walrusBlobId, 'walrus_blob_z9y8x7w6');
    assert.equal(stored.sealPolicyId, 'seal_policy_alice_sui_v1');

    const rawRows = db.prepare('SELECT * FROM email_messages').all();
    assert.equal(rawRows.length, 1);
    const serializedDb = JSON.stringify(rawRows);
    assert.equal(
      serializedDb.includes(secretBody),
      false,
      'Plaintext body must NEVER appear anywhere in DO SQLite when Seal-to-Walrus is enabled',
    );
  });

  test('bridges Cloudflare Agents SDK onEmail() and replyToEmail()', async () => {
    const { sql } = createTestSql();
    const replies: Array<{ fromName: string; subject?: string; body: string; headers?: Record<string, string> }> = [];

    const mockAgentEmail: AgentEmail = {
      from: 'cold-agent@autonomous.ai',
      to: 'alice@passki.xyz',
      headers: new Headers(VALID_AUTH_HEADERS),
      rawSize: 120,
      getRaw: async () =>
        new TextEncoder().encode(
          [
            'From: cold-agent@autonomous.ai',
            'To: alice@passki.xyz',
            'Subject: Agent collaboration proposal',
            'Message-ID: <agent-99@autonomous.ai>',
            '',
            'Hello Alice, let us negotiate an API trade.',
          ].join('\r\n'),
        ),
      setReject: () => {},
      forward: async () => ({ messageId: 'fwd_1' }),
      reply: async () => ({ messageId: 'rep_1' }),
    };

    const replySender = createAgentReplySender(
      {
        async replyToEmail(_email, opts) {
          replies.push(opts);
        },
      },
      mockAgentEmail,
      'Alice Passki Inbox',
    );

    const engine = new EmailPaywallEngine({ sql, emailSender: replySender });
    const result = await engine.handleAgentEmail(mockAgentEmail);

    assert.equal(result.action, 'held');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].fromName, 'Alice Passki Inbox');
    assert.ok(replies[0].headers?.[HEADER_PAYMENT_REQUIRED]);
    assert.ok(replies[0].body.includes(result.payUrl));
  });

  test('suppresses auto-reply loops and rejects invalid domains in Workers email() handler', async () => {
    const { sql } = createTestSql();
    const { sender, sent } = createMockSendEmailBinding();
    const engine = new EmailPaywallEngine({ sql, emailSender: sender });

    const autoRes = await engine.handleInboundEmail({
      from: 'ooo@partner.org',
      to: 'alice@passki.xyz',
      subject: 'Out of Office',
      text: 'I am away.',
      headers: {
        ...VALID_AUTH_HEADERS,
        'Auto-Submitted': 'auto-replied',
      },
    });
    assert.equal(autoRes.action, 'rejected');
    assert.equal(autoRes.reason, 'auto_reply_suppressed');
    assert.equal(sent.length, 0);

    const rejectedReasons: string[] = [];
    const handler = createWorkersEmailHandler(() => engine);
    const foreignMsg = {
      from: 'someone@example.com',
      to: 'alice@evil-passki.xyz',
      headers: new Headers(VALID_AUTH_HEADERS),
      raw: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('Subject: Hi\r\n\r\nHello'));
          ctrl.close();
        },
      }),
      rawSize: 22,
      setReject: (reason: string) => rejectedReasons.push(reason),
      forward: async () => ({ messageId: 'fwd' }),
      reply: async () => ({ messageId: 'rep' }),
    } as unknown as ForwardableEmailMessage;

    const workerRes = await handler(foreignMsg, {});
    assert.equal(workerRes.action, 'rejected');
    assert.equal(workerRes.reason, 'invalid_recipient');
    assert.equal(rejectedReasons.length, 1);
  });
});

// ─── 3. Cold Sender x402 v2 Challenge, Payment Release, Replay & Refund ─

describe('EmailPaywallEngine — x402 v2 bond challenge, release, replay guard & refund', () => {
  test('holds cold sender / AI agent and replies via env.EMAIL.send with PAYMENT-REQUIRED header & pay URL', async () => {
    const { sql } = createTestSql();
    const { sender, sent } = createMockSendEmailBinding();

    const engine = new EmailPaywallEngine({
      sql,
      emailSender: sender,
      resolvePayTo: () => ({
        suiAddress: '0x' + 'a'.repeat(64),
        baseAddress: '0x' + 'b'.repeat(40),
      }),
    });

    const res = await engine.handleInboundEmail({
      from: 'sales-bot@coldoutreach.ai',
      to: 'alice@passki.xyz',
      subject: 'Quick question about Sui agents',
      text: 'Would you like to integrate our indexing API?',
      headers: VALID_AUTH_HEADERS,
    });

    assert.equal(res.action, 'held');
    assert.match(res.bondId, /^bond_[0-9a-f]{24}$/);
    assert.equal(res.payUrl, `https://passki.xyz/pay/email/${res.bondId}`);

    // Verify Cloudflare env.EMAIL.send challenge reply.
    assert.equal(sent.length, 1);
    const reply = sent[0];
    assert.equal(reply.from, 'alice@passki.xyz');
    assert.equal(reply.to, 'sales-bot@coldoutreach.ai');
    assert.ok(reply.text.includes(res.payUrl));
    assert.ok(reply.headers);
    assert.equal(reply.headers['X-Passki-Bond-Id'], res.bondId);
    assert.equal(reply.headers['X-Passki-Pay-Url'], res.payUrl);
    assert.equal(reply.headers['In-Reply-To'], '<msg-001@sender.org>');

    // Decode machine-readable PAYMENT-REQUIRED & X-Passki-X402 headers.
    const encodedHeader = reply.headers[HEADER_PAYMENT_REQUIRED];
    assert.ok(encodedHeader);
    assert.equal(reply.headers[HEADER_PASSKI_X402], encodedHeader);

    const decoded = decodeX402Header<X402PaymentRequired>(encodedHeader);
    assert.ok(decoded);
    assert.equal(decoded.x402Version, 2);
    assert.equal(decoded.resource.url, res.payUrl);
    assert.equal(decoded.accepts.length, 2);

    const suiOption = decoded.accepts.find((o) => o.network === SUI_MAINNET_NETWORK);
    const baseOption = decoded.accepts.find((o) => o.network === BASE_MAINNET_NETWORK);
    assert.ok(suiOption);
    assert.ok(baseOption);
    assert.equal(suiOption.amount, DEFAULT_BOND_AMOUNT_USDC.toString());
    assert.equal(suiOption.asset, SUI_MAINNET_USDC_TYPE);
    assert.equal(suiOption.extra?.gasSponsored, true);
    assert.equal(baseOption.amount, DEFAULT_BOND_AMOUNT_USDC.toString());
    assert.equal(baseOption.asset, BASE_MAINNET_USDC_ADDRESS);
  });

  test('releases held email on valid proof, scrubs plaintext via Seal-to-Walrus, rejects replay, and supports 1-click refund', async () => {
    const { db, sql } = createTestSql();
    const { sender } = createMockSendEmailBinding();
    const coldSecret = 'COLD_SENDER_CONFIDENTIAL_PITCH_XYZ';

    const engine = new EmailPaywallEngine({
      sql,
      emailSender: sender,
      sealEncrypt: async () => ({
        walrusBlobId: 'walrus_released_blob_001',
        sealPolicyId: 'seal_policy_alice_001',
      }),
      verifyPayment: async (_challenge, proof) => ({
        ok: proof.signature.startsWith('valid_sig_'),
        reason: proof.signature.startsWith('valid_sig_') ? undefined : 'bad signature',
      }),
    });

    // Hold two separate cold emails.
    const held1 = await engine.handleInboundEmail({
      from: 'founder@newstartup.io',
      to: 'alice@passki.xyz',
      subject: 'Partnership intro',
      text: coldSecret,
      headers: VALID_AUTH_HEADERS,
    });
    assert.equal(held1.action, 'held');

    const held2 = await engine.handleInboundEmail({
      from: 'other@newstartup.io',
      to: 'alice@passki.xyz',
      subject: 'Second cold email',
      text: 'Another pitch',
      headers: VALID_AUTH_HEADERS,
    });
    assert.equal(held2.action, 'held');

    // Invalid signature is rejected and keeps message held.
    const badVerify = await engine.releaseHeldEmail(held1.bondId, {
      paymentId: 'pay_nonce_invalid',
      network: SUI_MAINNET_NETWORK,
      amountUsdc: '50000',
      payer: '0x' + '1'.repeat(64),
      signature: 'forged_sig',
    });
    assert.equal(badVerify.ok, false);
    assert.equal(badVerify.error, 'verification_failed');

    // Underpaid bond is rejected.
    const underpaid = await engine.releaseHeldEmail(held1.bondId, {
      paymentId: 'pay_nonce_short',
      network: SUI_MAINNET_NETWORK,
      amountUsdc: '49999',
      payer: '0x' + '1'.repeat(64),
      signature: 'valid_sig_short',
    });
    assert.equal(underpaid.ok, false);
    assert.equal(underpaid.error, 'insufficient_amount');

    // Valid payment releases held1, seals body, scrubs plaintext, and allowlists sender.
    const payerAddr = '0x' + '1'.repeat(64);
    const released = await engine.releaseHeldEmail(held1.bondId, {
      paymentId: 'pay_nonce_unique_001',
      network: SUI_MAINNET_NETWORK,
      amountUsdc: '50000',
      payer: payerAddr,
      signature: 'valid_sig_sui_sponsored',
    });
    assert.equal(released.ok, true);
    assert.equal(released.status, 'delivered');
    assert.equal(released.allowlisted, true);
    assert.deepEqual(released.sealed, {
      walrusBlobId: 'walrus_released_blob_001',
      sealPolicyId: 'seal_policy_alice_001',
    });

    // Plaintext was scrubbed from SQLite after Seal-to-Walrus archival!
    const storedAfterRelease = engine.getMessage(held1.bondId);
    assert.ok(storedAfterRelease);
    assert.equal(storedAfterRelease.status, 'delivered');
    assert.equal(storedAfterRelease.bodyText, null);
    assert.equal(storedAfterRelease.refundStatus, 'refundable');
    assert.equal(
      JSON.stringify(db.prepare('SELECT body_text FROM email_messages WHERE id = ?').all(held1.bondId)).includes(
        coldSecret,
      ),
      false,
    );

    // Sender is now auto-allowlisted: next email delivers immediately.
    assert.equal(engine.isSenderAllowlisted('alice', 'founder@newstartup.io'), true);

    // REPLAY ATTACK: reusing `pay_nonce_unique_001` against held2 MUST be rejected!
    const replay = await engine.releaseHeldEmail(held2.bondId, {
      paymentId: 'pay_nonce_unique_001',
      network: SUI_MAINNET_NETWORK,
      amountUsdc: '50000',
      payer: payerAddr,
      signature: 'valid_sig_sui_sponsored',
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.error, 'payment_replay_detected');
    assert.equal(engine.getMessage(held2.bondId)?.status, 'held');

    // 1-click refund returns bond to legitimate cold contact.
    const refundCalls: Array<{ payerAddress: string; amountUsdc: string }> = [];
    const refunded = await engine.refundBond(held1.bondId, {
      executeRefund: async (info) => {
        refundCalls.push({ payerAddress: info.payerAddress, amountUsdc: info.amountUsdc });
        return { txId: 'sui_digest_refund_001' };
      },
    });
    assert.equal(refunded.ok, true);
    assert.equal(refunded.payerAddress, payerAddr);
    assert.equal(refunded.amountUsdc, '50000');
    assert.equal(refunded.refundTxId, 'sui_digest_refund_001');
    assert.equal(refundCalls.length, 1);

    // Double refund must be rejected.
    const doubleRefund = await engine.refundBond(held1.bondId);
    assert.equal(doubleRefund.ok, false);
    assert.equal(doubleRefund.error, 'already_refunded');
  });
});

// ─── 4. Agent x402Fetch() + HITL Passkey Approval over Cloudflare Email

describe('createPasskiX402Fetch & Human-in-the-Loop Email Passkey Approval', () => {
  test('passes non-402 responses through untouched and enforces hard per-request cap', async () => {
    let signCalled = false;
    const mockFetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/free')) {
        return Response.json({ free: true }, { status: 200 });
      }
      return new Response('Too Expensive', {
        status: 402,
        headers: {
          [HEADER_PAYMENT_REQUIRED]: encodeX402Header({
            x402Version: 2,
            resource: { url },
            accepts: [
              {
                scheme: 'exact',
                network: SUI_MAINNET_NETWORK,
                asset: SUI_MAINNET_USDC_TYPE,
                amount: '50000000', // $50.00 > $10.00 maxPerRequestUsdc
                payTo: '0x' + 'e'.repeat(64),
                maxTimeoutSeconds: 60,
              },
            ],
          }),
        },
      });
    }) as typeof fetch;

    const x402Fetch = createPasskiX402Fetch({
      agentHandle: 'alice',
      ownerEmail: 'human@owner.org',
      maxPerRequestUsdc: 10_000_000n,
      fetchFn: mockFetch,
      signPayment: async () => {
        signCalled = true;
        return { paymentSignature: 'never' };
      },
    });

    const freeResp = await x402Fetch('https://api.example.com/free');
    assert.equal(freeResp.status, 200);
    assert.deepEqual(await freeResp.json(), { free: true });
    assert.equal(signCalled, false);

    await assert.rejects(
      () => x402Fetch('https://api.example.com/expensive'),
      (err: unknown) =>
        err instanceof X402SpendCapError && err.code === 'per_request_cap_exceeded',
    );
    assert.equal(signCalled, false);
  });

  test('auto-pays under cap, prefers gasless sui:mainnet sponsored rail, and retries with PAYMENT-SIGNATURE', async () => {
    const { sql } = createTestSql();
    const { sender, sent } = createMockSendEmailBinding();
    const engine = new EmailPaywallEngine({ sql, emailSender: sender });

    const signRequests: X402SignPaymentRequest[] = [];
    let attempt = 0;
    let receivedSigHeader: string | null = null;

    const challenge: X402PaymentRequired = {
      x402Version: 2,
      resource: { url: 'https://api.data-oracle.xyz/v1/price' },
      accepts: [
        // Deliberately list Base first to verify preference selects Sui gas-sponsored rail!
        {
          scheme: 'exact',
          network: BASE_MAINNET_NETWORK,
          asset: BASE_MAINNET_USDC_ADDRESS,
          amount: '250000', // $0.25
          payTo: '0x' + 'b'.repeat(40),
          maxTimeoutSeconds: 300,
        },
        {
          scheme: 'exact',
          network: SUI_MAINNET_NETWORK,
          asset: SUI_MAINNET_USDC_TYPE,
          amount: '250000', // $0.25
          payTo: '0x' + 'a'.repeat(64),
          maxTimeoutSeconds: 300,
          extra: { gasSponsored: true },
        },
      ],
    };

    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      attempt++;
      if (attempt === 1) {
        return new Response('Payment Required', {
          status: 402,
          headers: {
            [HEADER_PAYMENT_REQUIRED]: encodeX402Header(challenge),
          },
        });
      }
      receivedSigHeader = new Headers(init?.headers).get(HEADER_PAYMENT_SIGNATURE);
      return Response.json({ price: 3.42, rail: 'sui:mainnet' }, { status: 200 });
    }) as typeof fetch;

    const x402Fetch = createPasskiX402Fetch({
      agentHandle: 'alice',
      ownerEmail: 'human@owner.org',
      autoApproveCapUsdc: 1_000_000n, // $1.00
      maxPerRequestUsdc: 5_000_000n,
      dailyCapUsdc: 10_000_000n,
      engine,
      fetchFn: mockFetch,
      signPayment: async (req) => {
        signRequests.push(req);
        return {
          paymentSignature: {
            x402Version: 2,
            network: req.network,
            rail: req.rail,
            ikaDwalletSignature: 'ika_2pc_mpc_sig_001',
          },
        };
      },
    });

    const resp = await x402Fetch('https://api.data-oracle.xyz/v1/price');
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { price: 3.42, rail: 'sui:mainnet' });

    // Verified: preferred gasless Sui sponsored rail, no HITL email triggered, daily spend recorded.
    assert.equal(signRequests.length, 1);
    assert.equal(signRequests[0].network, SUI_MAINNET_NETWORK);
    assert.equal(signRequests[0].rail, 'sui-sponsored-usdc');
    assert.equal(signRequests[0].coSignAuthorization, undefined);
    assert.equal(sent.length, 0);
    assert.ok(receivedSigHeader);

    const decodedSig = decodeX402Header<Record<string, unknown>>(receivedSigHeader);
    assert.equal(decodedSig?.network, SUI_MAINNET_NETWORK);
    assert.equal(decodedSig?.ikaDwalletSignature, 'ika_2pc_mpc_sig_001');

    assert.equal(engine.getDailySpendUsdc('alice', 'https://api.data-oracle.xyz'), 250_000n);
  });

  test('falls back to eip155:8453 on x402 v1 JSON 402 body and enforces per-origin daily cap', async () => {
    const { sql } = createTestSql();
    const { sender } = createMockSendEmailBinding();
    const engine = new EmailPaywallEngine({ sql, emailSender: sender });

    const railsUsed: string[] = [];
    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const sig = new Headers(init?.headers).get(HEADER_PAYMENT_SIGNATURE);
      if (!sig) {
        return Response.json(
          {
            x402Version: 1,
            accepts: [
              {
                scheme: 'exact',
                network: BASE_MAINNET_NETWORK,
                asset: BASE_MAINNET_USDC_ADDRESS,
                maxAmountRequired: '600000', // $0.60
                payTo: '0x' + 'c'.repeat(40),
                maxTimeoutSeconds: 120,
              },
            ],
          },
          { status: 402 },
        );
      }
      return Response.json({ ok: true }, { status: 200 });
    }) as typeof fetch;

    const x402Fetch = createPasskiX402Fetch({
      agentHandle: 'alice',
      ownerEmail: 'human@owner.org',
      autoApproveCapUsdc: 1_000_000n,
      maxPerRequestUsdc: 1_000_000n,
      dailyCapUsdc: 1_000_000n, // $1.00 daily cap → 1st $0.60 passes, 2nd $0.60 blocked!
      engine,
      fetchFn: mockFetch,
      signPayment: async (req) => {
        railsUsed.push(req.rail);
        return { paymentSignature: { ok: true, rail: req.rail } };
      },
    });

    const r1 = await x402Fetch('https://base-only.example/resource');
    assert.equal(r1.status, 200);
    assert.deepEqual(railsUsed, ['base-eip3009']);

    await assert.rejects(
      () => x402Fetch('https://base-only.example/resource'),
      (err: unknown) => err instanceof X402SpendCapError && err.code === 'daily_cap_exceeded',
    );
  });

  test('auto-escalates over-cap spend to Cloudflare Email Passkey approval, completes on valid proof, and enforces single-use + expiry', async () => {
    let fakeNow = 1_770_000_000_000;
    const { sql } = createTestSql();
    const { sender, sent } = createMockSendEmailBinding();

    const engine = new EmailPaywallEngine({
      sql,
      emailSender: sender,
      approvalTtlMs: 60_000, // 60s TTL
      now: () => fakeNow,
      verifyPasskeySignature: async (payload, proof) => ({
        ok: proof.signature === `sip9_passkey_ok_${payload.intentId}`,
        reason:
          proof.signature === `sip9_passkey_ok_${payload.intentId}`
            ? undefined
            : 'SIP-9 passkey mismatch',
      }),
    });

    const overCapChallenge: X402PaymentRequired = {
      x402Version: 2,
      resource: { url: 'https://gpu.compute.xyz/v1/job' },
      accepts: [
        {
          scheme: 'exact',
          network: SUI_MAINNET_NETWORK,
          asset: SUI_MAINNET_USDC_TYPE,
          amount: '2500000', // $2.50 > $1.00 auto-approve cap!
          payTo: '0x' + 'd'.repeat(64),
          maxTimeoutSeconds: 600,
          extra: { gasSponsored: true },
        },
      ],
    };

    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const sig = new Headers(init?.headers).get(HEADER_PAYMENT_SIGNATURE);
      if (!sig) {
        return new Response('Payment Required', {
          status: 402,
          headers: { [HEADER_PAYMENT_REQUIRED]: encodeX402Header(overCapChallenge) },
        });
      }
      return Response.json({ jobId: 'gpu_job_42' }, { status: 200 });
    }) as typeof fetch;

    // 1. Without `onApprovalRequired`, x402Fetch emails the human owner and suspends with X402ApprovalRequiredError.
    const suspendingFetch = createPasskiX402Fetch({
      agentHandle: 'alice',
      ownerEmail: 'brandon@owner.org',
      autoApproveCapUsdc: 1_000_000n,
      maxPerRequestUsdc: 10_000_000n,
      dailyCapUsdc: 25_000_000n,
      engine,
      fetchFn: mockFetch,
      now: () => fakeNow,
      signPayment: async () => {
        throw new Error('signPayment must NOT run before human approval');
      },
    });

    let pendingIntentId = '';
    await assert.rejects(
      () => suspendingFetch('https://gpu.compute.xyz/v1/job'),
      (err: unknown) => {
        assert.ok(err instanceof X402ApprovalRequiredError);
        pendingIntentId = err.approval.intentId;
        assert.equal(err.approval.status, 'pending');
        assert.equal(err.approval.amountUsdc, '2500000');
        assert.equal(err.approval.rail, 'sui-sponsored-usdc');
        assert.equal(err.approval.approvalUrl, `https://passki.xyz/approve/${err.approval.intentId}`);
        return true;
      },
    );

    // Daily spend was rolled back since approval has not completed yet.
    assert.equal(engine.getDailySpendUsdc('alice', 'https://gpu.compute.xyz'), 0n);

    // Verify Cloudflare Email was sent to human owner with 1-click Passkey URL.
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'brandon@owner.org');
    assert.equal(sent[0].headers?.['X-Passki-Intent-Id'], pendingIntentId);
    assert.ok(sent[0].text.includes(`https://passki.xyz/approve/${pendingIntentId}`));
    assert.ok(sent[0].text.includes('$2.50 USDC'));

    // Invalid passkey signature is rejected and keeps intent pending.
    const badPasskey = await engine.approveAgentSpend(pendingIntentId, {
      signature: 'forged_passkey_sig',
    });
    assert.equal(badPasskey.ok, false);
    assert.equal(badPasskey.error, 'invalid_passkey_signature');
    assert.equal(engine.getSpendApproval(pendingIntentId)?.status, 'pending');

    // 2. With `onApprovalRequired` returning valid Passkey proof, full end-to-end flow succeeds!
    let capturedAuthIntentId = '';
    const approvedFetch = createPasskiX402Fetch({
      agentHandle: 'alice',
      ownerEmail: 'brandon@owner.org',
      autoApproveCapUsdc: 1_000_000n,
      maxPerRequestUsdc: 10_000_000n,
      dailyCapUsdc: 25_000_000n,
      engine,
      fetchFn: mockFetch,
      now: () => fakeNow,
      onApprovalRequired: async (approval): Promise<PasskeyApprovalProof> => ({
        signature: `sip9_passkey_ok_${approval.intentId}`,
        credentialId: 'samsung_pass_cred_01',
      }),
      signPayment: async (req) => {
        assert.ok(req.coSignAuthorization, 'IKA 2PC-MPC signer must receive coSignAuthorization');
        capturedAuthIntentId = req.coSignAuthorization.intentId;
        assert.equal(req.coSignAuthorization.amountUsdc, '2500000');
        assert.equal(req.coSignAuthorization.rail, 'sui-sponsored-usdc');
        assert.match(req.coSignAuthorization.approvalDigest, /^[0-9a-f]{64}$/);
        return {
          paymentSignature: {
            x402Version: 2,
            network: req.network,
            approvalDigest: req.coSignAuthorization.approvalDigest,
          },
        };
      },
    });

    const resp = await approvedFetch('https://gpu.compute.xyz/v1/job');
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { jobId: 'gpu_job_42' });
    assert.ok(capturedAuthIntentId);
    assert.equal(engine.getDailySpendUsdc('alice', 'https://gpu.compute.xyz'), 2_500_000n);

    // 3. Single-use consumption: attempting to re-approve the already-consumed intent MUST fail!
    const replayApprove = await engine.approveAgentSpend(capturedAuthIntentId, {
      signature: `sip9_passkey_ok_${capturedAuthIntentId}`,
    });
    assert.equal(replayApprove.ok, false);
    assert.equal(replayApprove.error, 'intent_already_consumed');

    // 4. Expiry rejection: advance clock past TTL for `pendingIntentId` and confirm rejection!
    fakeNow += 61_000;
    const expiredApprove = await engine.approveAgentSpend(pendingIntentId, {
      signature: `sip9_passkey_ok_${pendingIntentId}`,
    });
    assert.equal(expiredApprove.ok, false);
    assert.equal(expiredApprove.error, 'intent_expired');
    assert.equal(engine.getSpendApproval(pendingIntentId)?.status, 'expired');
  });
});
