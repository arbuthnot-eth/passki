import { describe, expect, test } from 'bun:test';
import { resolveSendTarget } from './send-intent.js';

const POOL = '0x' + 'cd'.repeat(32);
describe('paying a name asks for the payee\'s private receive address', () => {
  test('requests intent=pay with a stable per-tab payer session', async () => {
    const urls: string[] = [];
    const f = (async (u: string) => { urls.push(u); return new Response(JSON.stringify({ registered: true, ensName: 'alice.passki.eth', chains: { sui: POOL } })); }) as unknown as typeof fetch;
    const r = await resolveSendTarget('alice.passki.eth', f);
    await resolveSendTarget('alice', f);
    expect(r.address).toBe(POOL);
    const u = new URL(urls[0], 'https://passki.xyz');
    expect(u.searchParams.get('intent')).toBe('pay');
    expect(u.searchParams.get('session')).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(new URL(urls[1], 'https://passki.xyz').searchParams.get('session')).toBe(u.searchParams.get('session'));
  });
});
