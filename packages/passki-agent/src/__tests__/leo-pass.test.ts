import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LEO_BYOM_CONTEXT_SIZE,
  LEO_BYOM_DEFAULT_MODEL,
  buyLeoPass,
  checkLeoPassBalance,
  generateLeoPassSecret,
  hashLeoPassSecret,
} from '../leo-pass.js';
import { hashPassSecret } from '../../../../src/server/openrouter-suipay.js';

describe('passki-agent leo-pass', () => {
  test('generateLeoPassSecret matches the server hashPassSecret implementation', async () => {
    const pair = generateLeoPassSecret();
    expect(pair.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(pair.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(pair.hash).not.toBe(pair.secret);
    expect(pair.hash).toBe(await hashPassSecret(pair.secret));
    expect(hashLeoPassSecret(pair.secret)).toBe(pair.hash);
  });

  test('buyLeoPass sends only the SHA-256 hash to POST .../pass/<hash>, verifies balance, saves 0600 secret file, and returns Brave Leo BYOM settings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'passki-leo-pass-'));
    const secretFile = join(dir, 'juno.leo-pass.key');
    const seenPay: Array<{ url: string; method: string; body: string }> = [];
    const seenCheck: Array<{ url: string; auth: string | null }> = [];
    const fixedSecret = 'aa'.repeat(32);
    const fixedHash = hashLeoPassSecret(fixedSecret);

    try {
      const res = await buyLeoPass({
        api: 'https://passki.xyz/',
        secret: fixedSecret,
        secretFile,
        payRequest: async (url, init) => {
          seenPay.push({ url, method: init.method, body: init.body });
          return {
            status: 200,
            paid: { network: 'eip155:8453', asset: 'USDC', amount: '500000' },
            signedBy: { kind: 'ika-dwallet', payer: '0x1234' },
            data: { pass: { callsLeft: 100, expiresAt: '2027-01-22T00:00:00.000Z' } },
          };
        },
        fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const headers = new Headers(init?.headers);
          seenCheck.push({ url, auth: headers.get('authorization') });
          return new Response(
            JSON.stringify({ pass: { callsLeft: 100, expiresAt: '2027-01-22T00:00:00.000Z' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      });

      expect(res.ok).toBe(true);
      expect(seenPay).toHaveLength(1);
      expect(seenPay[0]?.method).toBe('POST');
      expect(seenPay[0]?.url).toBe(`https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${fixedHash}`);
      // Raw secret must NEVER appear in the purchase URL or body.
      expect(seenPay[0]?.url).not.toContain(fixedSecret);
      expect(seenPay[0]?.body).not.toContain(fixedSecret);

      // Balance verification sends Authorization: Bearer <secret> to GET .../pass.
      expect(seenCheck).toEqual([
        {
          url: 'https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass',
          auth: `Bearer ${fixedSecret}`,
        },
      ]);

      expect(res.pass).toEqual({
        hash: fixedHash,
        callsLeft: 100,
        expiresAt: '2027-01-22T00:00:00.000Z',
        secretFile,
        verified: true,
      });
      expect(res.braveLeo).toEqual({
        settingsUrl: 'brave://settings/leo-ai',
        serverEndpoint: 'https://passki.xyz/api/ai/v1/chat/completions',
        modelRequestName: LEO_BYOM_DEFAULT_MODEL,
        contextSize: LEO_BYOM_CONTEXT_SIZE,
        apiKey: fixedSecret,
      });

      // Secret file written with strict 0600 permissions.
      expect(readFileSync(secretFile, 'utf8').trim()).toBe(fixedSecret);
      expect(statSync(secretFile).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buyLeoPass does not write secret file or mark verified when purchase fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'passki-leo-pass-fail-'));
    const secretFile = join(dir, 'should-not-exist.key');
    let checked = false;
    try {
      const res = await buyLeoPass({
        api: 'https://passki.xyz',
        secretFile,
        payRequest: async () => ({
          status: 402,
          paid: null,
          data: { error: 'Payment required' },
        }),
        fetchFn: (async () => {
          checked = true;
          return new Response('{}', { status: 404 });
        }) as typeof fetch,
      });

      expect(res.ok).toBe(false);
      expect(res.status).toBe(402);
      expect(res.pass.secretFile).toBeNull();
      expect(res.pass.verified).toBe(false);
      expect(checked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('checkLeoPassBalance handles 404 unknown pass cleanly', async () => {
    const r = await checkLeoPassBalance('bb'.repeat(32), {
      api: 'https://passki.xyz',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({ error: { message: 'There is no pass for this secret', type: 'pass_unknown' } }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(404);
    expect(r.balance).toBeNull();
    expect(r.error).toContain('no pass');
  });
});
