/**
 * Paid inbox: postage page, owner settings, reply credits, receipts.
 * Tests never send real email and never turn Email Routing on.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import {
  DEFAULT_BOND_AMOUNT_USDC,
  EmailPaywallEngine,
  HEADER_PASSKI_X402,
  wrapSqliteDatabase,
  type OutboundEmailMessage,
} from './agents/email-paywall.js';
import { buildPasskiLoginMessage } from '../passki-login-message.js';
import { renderInboxPageHtml } from './spend-inbox-pages.js';
import { renderLlmsTxt } from './handle-profile.js';
import { CAPABILITIES } from './capabilities.js';
import {
  publicBondView,
  renderPostagePayPageHtml,
  verifyInboxOwnerLogin,
  postageReceiptHash,
  type PostageReceipt,
} from './paid-inbox.js';

const ALICE = '0x' + '1a'.repeat(32);
const BOB_WALLET = new Ed25519Keypair();
const BOB = BOB_WALLET.toSuiAddress();
const PASS = { 'Authentication-Results': 'mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass' };

function engine(opts: { verify?: boolean } = {}) {
  const sent: OutboundEmailMessage[] = [];
  const e = new EmailPaywallEngine({
    sql: wrapSqliteDatabase(new Database(':memory:') as never),
    authPolicy: 'dmarc',
    emailSender: { send: async (m) => { sent.push(m); return {}; } },
    verifyPayment: async (_c, proof) => ({ ok: opts.verify !== false && proof.signature.startsWith('ok_') }),
  });
  return { e, sent };
}

async function hold(e: EmailPaywallEngine, from = 'stranger@mail.example', subject = 'Hello Alice') {
  const res = await e.handleInboundEmail({
    from, to: 'alice@passki.xyz', subject, text: 'secret body must not leak',
    headers: PASS, payToSui: ALICE,
  });
  if (res.action !== 'held') throw new Error('expected held, got ' + res.action);
  return res;
}

async function ownerLogin(wallet: Ed25519Keypair, name = 'alice.passki.eth') {
  const now = Date.now();
  const message = buildPasskiLoginMessage({
    domain: 'passki.xyz', name, address: wallet.toSuiAddress(), uri: 'https://passki.xyz',
    nonce: 'inboxnonce1', issuedAt: new Date(now - 1000).toISOString(), expirationTime: new Date(now + 60_000).toISOString(),
  });
  const { signature } = await wallet.signPersonalMessage(new TextEncoder().encode(message));
  return { message, signature };
}

describe('postage payment page', () => {
  test('shows sender, subject and price, and never the held body', async () => {
    const { e } = engine();
    const held = await hold(e);
    const view = publicBondView(e.getMessage(held.bondId)!);
    expect(view).toMatchObject({ sender: 'stranger@mail.example', subject: 'Hello Alice', amountUsdc: DEFAULT_BOND_AMOUNT_USDC.toString() });
    expect(JSON.stringify(view)).not.toContain('secret body');
    const html = renderPostagePayPageHtml(view!);
    expect(html).toContain('stranger@mail.example');
    expect(html).toContain('Hello Alice');
    expect(html).toContain('$0.05');
    expect(html).toContain('Pay with Passki');
    expect(html).toContain('x402');
    expect(html).toContain('SuiPay');
    expect(html).toContain('Authorization');
    expect(html).toContain('#0d0b0e');
    expect(html).toContain('#f29bd4');
    expect(html).not.toContain('secret body');
  });

  test('the bond reply still points at /pay/email/:id', async () => {
    const { e, sent } = engine();
    const held = await hold(e);
    expect(held.payUrl).toBe(`https://passki.xyz/pay/email/${held.bondId}`);
    expect(sent[0]!.text).toContain(held.payUrl);
    expect(sent[0]!.headers![HEADER_PASSKI_X402]).toBeTruthy();
    expect(new TextEncoder().encode(sent[0]!.headers![HEADER_PASSKI_X402]!).length).toBeLessThanOrEqual(2048);
  });

  test('the challenge binds payTo to the inbox name so an agent can check it', async () => {
    const { e } = engine();
    const held = await hold(e);
    const extra = held.challenge.accepts[0]!.extra as { palias?: string; payeeBinding?: { palias?: string } };
    expect(extra.palias).toBe('alice.passki.eth');
    expect(extra.payeeBinding?.palias).toBe('alice.passki.eth');
    expect(held.challenge.accepts[0]!.payTo).toBe(ALICE);
  });
});

describe('paying postage releases the message', () => {
  test('a verified payment delivers the held email and writes a signed receipt', async () => {
    const { e } = engine();
    const held = await hold(e);
    const released = await e.releaseHeldEmail(held.bondId, {
      paymentId: 'pay_ok_1', network: 'sui:mainnet', amountUsdc: '50000', payer: BOB, signature: 'ok_sig',
    }, { autoAllowlist: false });
    expect(released.ok).toBe(true);
    expect(e.getMessage(held.bondId)?.status).toBe('delivered');
    const receipt = e.getPostageReceipt(held.bondId, 'payment');
    expect(receipt).toBeTruthy();
    expect(receipt!.receipt.kind).toBe('payment');
    expect(receipt!.receipt.bondId).toBe(held.bondId);
    expect(receipt!.receiptHash).toBe(await postageReceiptHash(receipt!.receipt));
    expect(receipt!.signature).toBe('ok_sig');
    expect(receipt!.signer).toBe(BOB);
  });
});

describe('owner settings', () => {
  test('postage price, allowlist and auto-approve are stored per name', () => {
    const { e } = engine();
    e.setInboxSettings('alice', { postageUsdc: 100_000n, autoApproveReplied: true });
    expect(e.getInboxSettings('alice')).toMatchObject({ postageUsdc: '100000', autoApproveReplied: true });
    e.addAllowlistEntry('alice', 'bob@trusted.org');
    e.addAllowlistEntry('alice', 'partner.example');
    e.addAllowlistEntry('alice', 'carol.passki.eth');
    expect(e.isSenderAllowlisted('alice', 'bob@trusted.org')).toBe(true);
    expect(e.isSenderAllowlisted('alice', 'news@partner.example')).toBe(true);
    expect(e.isSenderAllowlisted('alice', 'carol@passki.xyz')).toBe(true);
    expect(e.isSenderAllowlisted('alice', 'dave@passki.xyz')).toBe(false);
    e.addAllowlistEntry('alice', '*.passki.eth');
    expect(e.isSenderAllowlisted('alice', 'dave@passki.xyz')).toBe(true);
    expect(e.isSenderAllowlisted('alice', 'eve@other.example')).toBe(false);
  });

  test('a custom postage price is what strangers are asked to pay', async () => {
    const { e } = engine();
    e.setInboxSettings('alice', { postageUsdc: 80_000n });
    const held = await hold(e);
    expect(held.challenge.accepts[0]!.amount).toBe('80000');
    expect(e.getMessage(held.bondId)?.bondAmountUsdc).toBe('80000');
  });

  test('allowlisted domains and passki.eth names skip postage', async () => {
    const { e, sent } = engine();
    e.addAllowlistEntry('alice', 'partner.example');
    e.addAllowlistEntry('alice', 'carol.passki.eth');
    const a = await e.handleInboundEmail({ from: 'news@partner.example', to: 'alice@passki.xyz', subject: 'Hi', text: 'ok', headers: PASS, payToSui: ALICE });
    const b = await e.handleInboundEmail({ from: 'carol@passki.xyz', to: 'alice@passki.xyz', subject: 'Hi', text: 'ok', headers: PASS, payToSui: ALICE });
    expect(a.action).toBe('delivered');
    expect(b.action).toBe('delivered');
    expect(sent).toEqual([]);
  });

  test('only the name owner, signed in with Passki, can change settings', async () => {
    const owner = new Ed25519Keypair();
    const stranger = new Ed25519Keypair();
    const resolve = async (label: string) => (label === 'alice' ? [owner.toSuiAddress()] : []);
    const good = await verifyInboxOwnerLogin(await ownerLogin(owner), 'alice', resolve);
    expect(good.ok).toBe(true);
    const bad = await verifyInboxOwnerLogin(await ownerLogin(stranger), 'alice', resolve);
    expect(bad.ok).toBe(false);
    const wrongName = await verifyInboxOwnerLogin(await ownerLogin(owner, 'bob.passki.eth'), 'alice', resolve);
    expect(wrongName.ok).toBe(false);
  });
});

describe('reply-to-refund issues a credit', () => {
  test('when the owner replies, postage becomes a credit the sender can spend once', async () => {
    const { e } = engine();
    e.setInboxSettings('alice', { autoApproveReplied: false });
    const held = await hold(e);
    await e.releaseHeldEmail(held.bondId, {
      paymentId: 'pay_ok_2', network: 'sui:mainnet', amountUsdc: '50000', payer: BOB, signature: 'ok_sig',
    }, { autoAllowlist: false });
    const first = await e.recordOwnerReply(held.bondId, { text: 'Thanks, let’s talk.' });
    expect(first.ok).toBe(true);
    expect(first.ok && first.credited).toBe(true);
    const refund = e.getPostageReceipt(held.bondId, 'refund');
    expect(refund?.receipt.kind).toBe('refund');
    expect(refund?.receiptHash).toBe(await postageReceiptHash(refund!.receipt as PostageReceipt));
    const again = await e.recordOwnerReply(held.bondId, { text: 'Thanks again.' });
    expect(again.ok).toBe(true);
    expect(again.ok && again.credited).toBe(false); // already credited; replay-safe
    const next = await e.handleInboundEmail({
      from: 'stranger@mail.example', to: 'alice@passki.xyz', subject: 'Follow up', text: 'more',
      headers: PASS, payToSui: ALICE,
    });
    expect(next.action).toBe('delivered');
    const third = await e.handleInboundEmail({
      from: 'stranger@mail.example', to: 'alice@passki.xyz', subject: 'Another', text: 'more',
      headers: PASS, payToSui: ALICE,
    });
    expect(third.action).toBe('held'); // credit is single-use
  });

  test('auto-approve after a reply lets later mail from that contact through free', async () => {
    const { e } = engine();
    e.setInboxSettings('alice', { autoApproveReplied: true });
    const held = await hold(e, 'friend@mail.example');
    await e.releaseHeldEmail(held.bondId, {
      paymentId: 'pay_ok_3', network: 'sui:mainnet', amountUsdc: '50000', payer: BOB, signature: 'ok_sig',
    }, { autoAllowlist: false });
    await e.recordOwnerReply(held.bondId, { text: 'Yes.' });
    expect(e.isSenderAllowlisted('alice', 'friend@mail.example')).toBe(true);
    const next = await e.handleInboundEmail({
      from: 'friend@mail.example', to: 'alice@passki.xyz', subject: 'Later', text: 'hi',
      headers: PASS, payToSui: ALICE,
    });
    expect(next.action).toBe('delivered');
  });
});

describe('advertise and keep routing off', () => {
  test('/inbox is the owner paid inbox, not a coming-soon stub', () => {
    const html = renderInboxPageHtml('alice');
    expect(html).toContain('alice@passki.xyz');
    expect(html).toContain('postage');
    expect(html).not.toContain('Coming soon');
    expect(html).toContain('Email Routing stays off');
    expect(html).toContain('label{display:block');
  });

  test('llms.txt, capabilities and docs name the paid inbox', () => {
    const llms = renderLlmsTxt();
    expect(llms).toContain('/pay/email/');
    expect(llms).toContain('postage');
    expect(CAPABILITIES.some((c) => c.id === 'inbox.postage')).toBe(true);
    const docs = readFileSync(new URL('../../docs/paid-inbox.md', import.meta.url), 'utf8');
    expect(docs).toContain('credit');
    expect(docs).toContain('Email Routing');
    expect(readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8')).not.toMatch(/email.?routing/i);
    expect(readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8')).toContain('/pay/email');
    expect(readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8')).toContain('/call/*');
    expect(readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8')).toContain('/shows');
    expect(llms).toContain('/shows');
    expect(CAPABILITIES.some((c) => c.id === 'receipts.retention')).toBe(true);
    expect(llms).toContain('/call/');
    expect(CAPABILITIES.some((c) => c.id === 'x402.callable-names')).toBe(true);
    expect(docs).toContain('Onboard Domain');
    expect(docs).toContain('sending not enabled');
  });

  test('a missing or not-yet-onboarded send binding reports sending not enabled', async () => {
    const { createCloudflareEmailSender, EMAIL_SENDING_NOT_ENABLED } = await import('./agents/email-paywall.js');
    expect(EMAIL_SENDING_NOT_ENABLED).toBe('sending not enabled');
    const sender = createCloudflareEmailSender({
      send: async () => {
        const err = new Error('domain not configured') as Error & { code: string };
        err.code = 'E_SENDER_DOMAIN_NOT_CONFIGURED';
        throw err;
      },
    } as never);
    await expect(sender.send({ from: 'alice@passki.xyz', to: 'bob@example.com', subject: 'Hi', text: 'hello' }))
      .rejects.toThrow(EMAIL_SENDING_NOT_ENABLED);
  });
});
