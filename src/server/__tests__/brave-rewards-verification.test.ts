import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import {
  BRAVE_REWARDS_VERIFICATION_BODY,
  BRAVE_REWARDS_VERIFICATION_PATH,
} from '../brave-rewards-verification.js';

const FILE_PATH = join(
  import.meta.dir,
  '../../../public/.well-known/brave-rewards-verification.txt',
);

describe('Brave Creators verification file', () => {
  test('public file matches the Worker body byte-for-byte', () => {
    const file = readFileSync(FILE_PATH);
    expect(file.byteLength).toBe(146);
    expect(Buffer.from(BRAVE_REWARDS_VERIFICATION_BODY, 'utf8').equals(file)).toBe(true);
    expect(BRAVE_REWARDS_VERIFICATION_BODY.startsWith(
      'This is a Brave Creators publisher verification file.\n',
    )).toBe(true);
    expect(BRAVE_REWARDS_VERIFICATION_BODY.includes('Domain: passki.xyz\n')).toBe(true);
    expect(BRAVE_REWARDS_VERIFICATION_BODY.includes(
      'Token: c6d1077a99885a181bf735b5ca10b2c6866c67a89be290eacf8ad504485f34f9\n',
    )).toBe(true);
  });

  test('GET returns 200 text/plain with the exact file body and no redirect', async () => {
    const app = new Hono();
    app.get(BRAVE_REWARDS_VERIFICATION_PATH, (c) => {
      c.header('Cache-Control', 'public, max-age=86400');
      return c.text(BRAVE_REWARDS_VERIFICATION_BODY);
    });

    const res = await app.request(BRAVE_REWARDS_VERIFICATION_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('content-type') || '').toMatch(/^text\/plain\b/);
    expect(await res.text()).toBe(BRAVE_REWARDS_VERIFICATION_BODY);
  });
});
