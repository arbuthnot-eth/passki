import { describe, expect, test } from 'bun:test';
import { buildPasskiSuiPayChallenge, decodeSuiPayProof } from '../server/suipay-verify.js';
import { CALLS_PATH, STORE_KEY, balance, buy, getOffer, readSaved, resume, type Net } from './buy-calls.js';
import { NotConfirmedError } from './sign-once.js';

const ME = '0x' + 'aa'.repeat(32), PAYTO = '0x' + 'c1'.repeat(32), DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const ORIGIN = 'https://passki.xyz', PASS = { callsLeft: 100, expiresAt: '2027-01-20T00:00:00.000Z' };

/** A pretend Passki: makes real offers and answers claims from `claims`, then with a loaded pass. */
function world(o: { payTo?: string; amount?: number; asset?: string; claims?: Response[]; onSui?: 'success' | 'failed' | 'unknown'; now?: number } = {}) {
  const data = new Map<string, string>(), seen = { claims: [] as string[], urls: [] as string[] };
  const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
  const n: Net = {
    store, origin: ORIGIN, waitMs: 0, now: () => o.now ?? Date.now(), lookup: async () => o.onSui ?? 'success',
    fetch: (async (url: string, init?: RequestInit) => {
      seen.urls.push(url);
      const auth = new Headers(init?.headers).get('authorization');
      if (auth) { seen.claims.push(auth); return o.claims?.shift() ?? Response.json({ pass: PASS }); }
      const { wwwAuthenticate } = await buildPasskiSuiPayChallenge({ resource: url, description: 'x', amount: o.amount ?? 500_000, payTo: o.payTo ?? PAYTO, asset: o.asset });
      return new Response('{}', { status: 402, headers: { 'www-authenticate': wwwAuthenticate } });
    }) as unknown as typeof fetch,
  };
  return { n, seen, data };
}
const pay = (offer: any, signAndExecute: () => Promise<{ digest: string }>) => ({ from: ME, offer, signAndExecute, build: async () => new Uint8Array([1]), digestOf: () => DIGEST });

describe('Buy 100 calls', () => {
  test('the secret is saved before paying, and only its hash is sent', async () => {
    const w = world(), offer = await getOffer(ME, w.n), { secret } = readSaved(w.n.store)!;
    let atSigning: any;
    expect(await buy(pay(offer, async () => { atSigning = readSaved(w.n.store); return { digest: DIGEST }; }), w.n)).toEqual(PASS);
    expect(atSigning).toMatchObject({ secret, pending: { digest: DIGEST } });
    expect(w.seen.urls.join() + w.seen.claims.join()).not.toContain(secret);
    expect(offer.resource).toBe(`${ORIGIN}${CALLS_PATH}/pass/${new Bun.CryptoHasher('sha256').update(secret).digest('hex')}`);
    expect(decodeSuiPayProof(w.seen.claims[0]!)).toMatchObject({ digest: DIGEST });
    expect(readSaved(w.n.store)).toEqual({ secret });
  });

  test('buying again tops up the same secret', async () => {
    const w = world(), a = await getOffer(ME, w.n);
    await buy(pay(a, async () => ({ digest: DIGEST })), w.n);
    expect((await getOffer(ME, w.n)).resource).toBe(a.resource);
  });

  test('refuses an offer that is not the price shown, and a wallet paying itself', async () => {
    for (const bad of [{ amount: 500_001 }, { amount: 5_000 }, { asset: '0x2::sui::SUI' }]) expect(getOffer(ME, world(bad).n)).rejects.toThrow('does not match');
    expect(getOffer(ME, world({ payTo: ME }).n)).rejects.toThrow('different wallet');
  });

  test('no saving, no paying', async () => {
    const w = world(); w.n.store.setItem = () => { throw new Error('QuotaExceededError'); };
    expect(getOffer(ME, w.n)).rejects.toThrow('nothing was bought');
    const v = world(); v.data.set(STORE_KEY, 'garbage');
    expect(getOffer(ME, v.n)).rejects.toThrow('could not be read');
    expect(v.data.get(STORE_KEY)).toBe('garbage');
  });

  test('saying no in the wallet leaves nothing to finish', async () => {
    const w = world({ onSui: 'unknown' }), offer = await getOffer(ME, w.n);
    await expect(buy(pay(offer, async () => { throw Object.assign(new Error('User rejected'), { code: 4001 }); }), w.n)).rejects.toThrow('rejected');
    expect(readSaved(w.n.store)!.pending).toBeUndefined();
  });

  test('a wallet that is short is told so in plain words', async () => {
    const w = world(), offer = await getOffer(ME, w.n), short = async () => { throw new Error('Transaction resolution failed: InsufficientCoinBalance in command 0'); };
    await expect(buy({ ...pay(offer, async () => ({ digest: DIGEST })), build: short }, w.n)).rejects.toThrow('have enough for this. Nothing was bought');
    expect(readSaved(w.n.store)!.pending).toBeUndefined();
  });

  test('a lost connection keeps the payment, blocks paying again, then finishes it', async () => {
    const o = { onSui: 'unknown' as 'unknown' | 'success' }, w = world(o), offer = await getOffer(ME, w.n);
    await expect(buy(pay(offer, async () => { throw new Error('network'); }), w.n)).rejects.toBeInstanceOf(NotConfirmedError);
    let signed = 0;
    await expect(buy(pay(offer, async () => { signed++; return { digest: DIGEST }; }), w.n)).rejects.toThrow('Another purchase');
    await expect(resume(w.n)).rejects.toThrow('don\u2019t pay again');
    expect(signed).toBe(0);
    o.onSui = 'success';
    expect(await resume(w.n)).toEqual(PASS);
    expect(readSaved(w.n.store)!.pending).toBeUndefined();
  });

  test('a payment Sui never saw is dropped only after its offer has run out', async () => {
    const o = { onSui: 'unknown' as const, now: Date.now() }, w = world(o), offer = await getOffer(ME, w.n);
    await buy(pay(offer, async () => { throw new Error('network'); }), w.n).catch(() => {});
    o.now = offer.expiresAt;
    await expect(resume(w.n)).rejects.toThrow('don\u2019t pay again');
    o.now = offer.expiresAt + 121_000;
    expect(await resume(w.n)).toBeNull();
    expect(readSaved(w.n.store)!.pending).toBeUndefined();
  });

  test('waits for Sui and Passki; if Passki stays down the payment is kept for later', async () => {
    const slow = world({ claims: [Response.json({ error: 'SuiPay transaction not found yet; retry in a few seconds' }, { status: 402 }), new Response('x', { status: 503 })] });
    expect(await buy(pay(await getOffer(ME, slow.n), async () => ({ digest: DIGEST })), slow.n)).toEqual(PASS);
    const down = world({ claims: Array.from({ length: 10 }, () => new Response('x', { status: 503 })) });
    await expect(buy(pay(await getOffer(ME, down.n), async () => ({ digest: DIGEST })), down.n)).rejects.toThrow('saved in this browser');
    expect(await resume(down.n)).toEqual(PASS);
  });

  test('the balance is read with the secret', async () => {
    const w = world(); expect(await balance(w.n)).toBeNull();
    await getOffer(ME, w.n);
    let sent = '';
    w.n.fetch = (async (_: string, i: RequestInit) => { sent = new Headers(i.headers).get('x-passki-pass')!; return Response.json({ pass: PASS }); }) as unknown as typeof fetch;
    expect(await balance(w.n)).toEqual(PASS);
    expect(sent).toBe(readSaved(w.n.store)!.secret);
  });
});
