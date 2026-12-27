import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { EmailPaywallEngine, HEADER_PASSKI_X402, parseAuthenticationResults, wrapSqliteDatabase, type OutboundEmailMessage } from './agents/email-paywall.js';
import { receiveEmail } from './receive-email.js';

const ALICE = '0x' + '1a'.repeat(32);
const PASS = 'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass';
/** Headers Cloudflare Email Sending accepts besides X-*: https://developers.cloudflare.com/email-service/reference/headers/ */
const ALLOWED = ['in-reply-to', 'references', 'auto-submitted'];

function inbox(opts: { sendFails?: boolean } = {}) {
  const sent: OutboundEmailMessage[] = [], rejected: string[] = [];
  const engine = new EmailPaywallEngine({
    sql: wrapSqliteDatabase(new Database(':memory:') as never),
    authPolicy: 'dmarc',
    emailSender: { send: async (m) => { if (opts.sendFails) throw Object.assign(new Error('nope'), { code: 'E_SENDER_DOMAIN_NOT_AVAILABLE' }); sent.push(m); return {}; } },
  });
  const receive = (lines: string[], o: { envelope?: string; to?: string; ownerOf?: (h: string) => Promise<string | null> } = {}) => receiveEmail({
    from: o.envelope ?? 'bounce-123@mail.sender.org', to: o.to ?? 'alice@passki.xyz',
    raw: new Response([...lines, '', 'Hello Alice'].join('\r\n')).body!,
    setReject: (r: string) => { rejected.push(r); },
  }, { ownerOf: o.ownerOf ?? (async (h) => (h === 'alice' ? ALICE : null)), inboxFor: () => engine });
  return { sent, rejected, engine, receive };
}
const mail = (from = 'Bob <bob@sender.org>', auth = PASS) => [auth, `From: ${from}`, 'Subject: Hi', 'Message-ID: <m1@sender.org>'];

describe('who an email is from', () => {
  test('the From address counts, not the envelope, so an approved newsletter gets in', async () => {
    const i = inbox();
    i.engine.addAllowlistSender('alice', 'bob@sender.org', 'manual');
    await i.receive(mail());
    expect(i.engine.listMessages('alice')[0]).toMatchObject({ status: 'delivered', senderEmail: 'bob@sender.org' });
    expect(i.sent).toEqual([]);
  });
  test('an approved address can\'t be borrowed: envelope alone, or SPF and DKIM for another domain', async () => {
    const i = inbox();
    i.engine.addAllowlistSender('alice', 'bob@sender.org', 'manual');
    await i.receive(mail('Eve <eve@evil.example>'), { envelope: 'bob@sender.org' });
    await i.receive(mail('Bob <bob@sender.org>', 'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=fail'));
    expect(i.engine.listMessages('alice', 'delivered')).toEqual([]);
    expect(i.rejected.length).toBe(1);
  });
  test('only Cloudflare\'s own result, the first one, is believed', async () => {
    const forged = 'Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass';
    const real = 'Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail';
    for (const lines of [[real, forged], ['Authentication-Results: evil.example; dmarc=pass', forged], []]) {
      const i = inbox();
      await i.receive([...lines, ...mail().slice(1)]);
      expect(i.engine.listMessages('alice')).toEqual([]);
      expect(i.sent).toEqual([]);
    }
  });
  test('a pass written inside a comment or a quoted value is not a pass', () => {
    const read = (v: string) => parseAuthenticationResults({ 'Authentication-Results': v });
    expect(read('mx.cloudflare.net; dmarc=fail (policy; dmarc=pass)').dmarcPass).toBe(false);
    expect(read('mx.cloudflare.net; spf=fail smtp.mailfrom="x; dmarc=pass"@evil.example; dmarc=fail').dmarcPass).toBe(false);
    expect(read('mx.cloudflare.net; dkim=fail header.d=a.org; dkim=pass header.d=b.org; dmarc=pass')).toMatchObject({ dkimPass: true, dmarcPass: true });
  });
  test('two From headers, or two addresses in one, are refused', async () => {
    for (const lines of [[...mail(), 'From: bob@other.org'], mail('a@evil.example, Bob <bob@sender.org>')]) {
      const i = inbox();
      await i.receive(lines);
      expect(i.engine.listMessages('alice')).toEqual([]);
      expect(i.rejected.length).toBe(1);
    }
    const ok = inbox();
    await ok.receive(mail('"Smith, Bob" <bob@sender.org>'));
    expect(ok.engine.listMessages('alice').length).toBe(1);
  });
});

describe('who gets the bond', () => {
  test('the owner of the name', async () => {
    const i = inbox();
    await i.receive(mail());
    expect(i.engine.listMessages('alice')[0]!.challenge!.accepts[0]!.payTo).toBe(ALICE);
  });
  test('a name nobody owns has no inbox, so nobody is asked to pay', async () => {
    const i = inbox();
    await i.receive(mail(), { to: 'nobody@passki.xyz' });
    expect(i.rejected).toEqual(['No such address: nobody@passki.xyz']);
    expect(i.sent).toEqual([]);
  });
  test('a two-letter name is refused without a lookup', async () => {
    const i = inbox();
    await i.receive(mail(), { to: 'ab@passki.xyz', ownerOf: async () => { throw new Error('should not be asked'); } });
    expect(i.rejected).toEqual(['No such address: ab@passki.xyz']);
  });
  test('if names can\'t be read, the mail is not refused as a wrong address', async () => {
    const i = inbox();
    await expect(i.receive(mail(), { ownerOf: async () => { throw new Error('Sui is down'); } })).rejects.toThrow('Sui is down');
    expect(i.rejected).toEqual([]);
  });
});

describe('the reply to a stranger', () => {
  test('uses only headers Cloudflare accepts, within its size limits', async () => {
    const i = inbox(), long = 'a'.repeat(63);
    await i.receive([PASS, 'From: bob@sender.org', `Subject: ${'long '.repeat(400)}`, 'Message-ID: <m1@sender.org>'], { to: `${long}@passki.xyz`, ownerOf: async () => ALICE });
    const { headers, subject, to } = i.sent[0]!;
    expect(to).toBe('bob@sender.org');
    expect(subject.length).toBeLessThanOrEqual(998);
    for (const [k, v] of Object.entries(headers!)) {
      expect(ALLOWED.includes(k.toLowerCase()) || /^X-[A-Za-z0-9\-_]+$/.test(k)).toBe(true);
      expect(new TextEncoder().encode(v).length).toBeLessThanOrEqual(2048);
      expect(v).not.toBe('');
    }
    expect(headers![HEADER_PASSKI_X402]).toBeTruthy();
    expect(headers!['In-Reply-To']).toBe('<m1@sender.org>');
  });
  test('a broken Message-ID is left out, since it would fail the whole send', async () => {
    const i = inbox();
    await i.receive([PASS, 'From: bob@sender.org', 'Subject: Hi', 'Message-ID: not an id']);
    expect(i.sent[0]!.headers).not.toHaveProperty('In-Reply-To');
  });
  test('if it can\'t be sent, the sender is told and nothing is left waiting', async () => {
    const i = inbox({ sendFails: true });
    await i.receive(mail());
    expect(i.rejected.length).toBe(1);
    expect(i.engine.listMessages('alice')).toEqual([]);
  });
  test('bounces and auto-replies get no answer', async () => {
    const i = inbox();
    await i.receive(mail('mailer-daemon@sender.org'), { envelope: '' });
    await i.receive([...mail(), 'Auto-Submitted: auto-replied']);
    expect(i.sent).toEqual([]);
    expect(i.engine.listMessages('alice')).toEqual([]);
  });
});

test('the Worker can send email, and no missing binding is passed off as a sent email', () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
  expect(read('../../wrangler.jsonc')).toContain('"send_email": [{ "name": "EMAIL" }]');
  const hub = read('./agents/passki-x402-hub.ts');
  expect(hub).not.toContain('noop-');
  expect(hub).not.toContain('ULTRON_SUI_RECEIVER');
  expect(hub).toContain("authPolicy: 'dmarc'");
});
