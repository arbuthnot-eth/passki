import { describe, expect, test } from 'bun:test';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { buildPasskiLoginMessage } from '../../passki-login-message.js';
import { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65, type MlDsa65KeypairMaterial } from '../../sui-pq.js';
import {
  DEMO_SERIES,
  MIN_WATCH_PERCENT,
  RETENTION_RECEIPT_SIGNING_PREFIX,
  canonicalJson,
  computeRetentionStats,
  createMemoryShowsStore,
  handleShowsRequest,
  wilsonLowerBound,
  type ShowsDeps,
} from '../shows-retention.js';
import { renderShowsPageHtml } from '../shows-page.js';
import { renderShowsEmbedJs } from '../shows-embed.js';

const T0 = Date.parse('2027-01-01T12:00:00.000Z');
const ORIGIN = 'https://passki.xyz';

function kp(fill: number): MlDsa65KeypairMaterial {
  return deriveMlDsa65Keypair(new Uint8Array(32).fill(fill));
}

function login(
  key: MlDsa65KeypairMaterial,
  name: string,
  nonce: string,
  now = T0,
) {
  const message = buildPasskiLoginMessage({
    domain: 'passki.xyz',
    name,
    address: key.address,
    uri: ORIGIN,
    nonce,
    issuedAt: new Date(now).toISOString(),
    expirationTime: new Date(now + 600_000).toISOString(),
  });
  const signature = signSuiPersonalMessageMlDsa65(new TextEncoder().encode(message), key.secretKey, key.publicKey).signature;
  return { message, signature, domain: 'passki.xyz', nonce };
}

function walletLogin(nonce: string, now = T0) {
  const wallet = new Ed25519Keypair();
  const address = wallet.toSuiAddress();
  const message = buildPasskiLoginMessage({
    domain: 'passki.xyz',
    name: 'wallet-user.passki.eth',
    address,
    uri: ORIGIN,
    nonce,
    issuedAt: new Date(now).toISOString(),
    expirationTime: new Date(now + 600_000).toISOString(),
  });
  return { wallet, address, login: { message, signature: '', domain: 'passki.xyz', nonce } as { message: string; signature: string; domain: string; nonce: string } };
}

async function signedWalletLogin(nonce: string, now = T0) {
  const built = walletLogin(nonce, now);
  const { signature } = await built.wallet.signPersonalMessage(new TextEncoder().encode(built.login.message));
  return { ...built, login: { ...built.login, signature } };
}

function owners(map: Record<string, string>) {
  return async (label: string) => (map[label] ? [map[label]!] : []);
}

function deps(over: Partial<ShowsDeps> = {}): ShowsDeps & { store: NonNullable<ShowsDeps['store']> } {
  const store = over.store ?? createMemoryShowsStore();
  return {
    store,
    resolveName: over.resolveName ?? (async () => []),
    consumeNonce: over.consumeNonce ?? (async () => true),
    lookupPq: over.lookupPq ?? (async () => ({ claimed: false, pqAddress: null })),
    now: over.now ?? (() => T0),
    ...over,
    store,
  } as ShowsDeps & { store: NonNullable<ShowsDeps['store']> };
}

function req(path: string, init: RequestInit = {}) {
  return new Request(ORIGIN + path, init);
}

async function jsonOf(res: Response) {
  return await res.json() as Record<string, unknown>;
}

describe('Wilson lower bound ranking', () => {
  test('tiny perfect samples score below large solid samples', () => {
    const tiny = wilsonLowerBound(1, 1);
    const solid = wilsonLowerBound(80, 100);
    expect(tiny).toBeGreaterThan(0);
    expect(solid).toBeGreaterThan(tiny);
    expect(wilsonLowerBound(0, 0)).toBe(0);
    expect(wilsonLowerBound(0, 10)).toBe(0);
  });
});

describe('retention stats', () => {
  test('Ep1 to Ep2 return rate is unique verified viewers who came back', () => {
    const stats = computeRetentionStats({
      seriesId: 'demo',
      creator: 'brando.passki.eth',
      title: 'Demo',
      episodes: [
        { id: 'ep1', title: 'One', index: 1 },
        { id: 'ep2', title: 'Two', index: 2 },
        { id: 'ep3', title: 'Three', index: 3 },
      ],
      views: [
        { episodeId: 'ep1', palias: 'a.passki.eth', paid: false },
        { episodeId: 'ep1', palias: 'b.passki.eth', paid: false },
        { episodeId: 'ep1', palias: 'c.passki.eth', paid: false },
        { episodeId: 'ep2', palias: 'a.passki.eth', paid: true },
        { episodeId: 'ep2', palias: 'b.passki.eth', paid: false },
        { episodeId: 'ep3', palias: 'a.passki.eth', paid: false },
      ],
    });
    expect(stats.episodes[0]!.uniqueViewers).toBe(3);
    expect(stats.returns[0]).toMatchObject({ from: 'ep1', to: 'ep2', fromViewers: 3, returned: 2 });
    expect(stats.returns[0]!.rate).toBeCloseTo(2 / 3);
    expect(stats.returns[1]).toMatchObject({ from: 'ep2', to: 'ep3', fromViewers: 2, returned: 1 });
    expect(stats.score).toBe(wilsonLowerBound(2, 3));
    expect(JSON.stringify(stats)).not.toContain('a.passki.eth');
  });
});

describe('series registry', () => {
  test('a passkey name owner registers ordered episodes; a wallet login cannot', async () => {
    const creator = kp(0x11);
    const d = deps({ resolveName: owners({ 'show-maker': creator.address }) });
    const body = {
      id: 'night-shift',
      title: 'Night Shift',
      episodes: [
        { id: 'ep1', title: 'Pilot', mediaUrl: 'https://example.com/ep1' },
        { id: 'ep2', title: 'The Return', mediaUrl: 'https://example.com/ep2' },
      ],
      login: login(creator, 'show-maker.passki.eth', 'nonce-register-01'),
    };
    const created = await handleShowsRequest(req('/api/shows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), d);
    expect(created.status).toBe(201);
    const made = await jsonOf(created);
    expect(made).toMatchObject({ ok: true, series: { id: 'night-shift', creator: 'show-maker.passki.eth', title: 'Night Shift' } });
    expect((made.series as { episodes: unknown[] }).episodes).toHaveLength(2);

    const wallet = await signedWalletLogin('nonce-register-02');
    const rejected = await handleShowsRequest(req('/api/shows', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, id: 'wallet-show', login: wallet.login }),
    }), deps({ resolveName: owners({ 'wallet-user': wallet.address }) }));
    expect(rejected.status).toBe(401);
    expect(String((await jsonOf(rejected)).error)).toMatch(/passkey/i);
    creator.wipe();
  });

  test('lists the demo series and serves public series JSON', async () => {
    const d = deps();
    const list = await handleShowsRequest(req('/api/shows'), d);
    expect(list.status).toBe(200);
    const body = await jsonOf(list);
    const ids = (body.series as Array<{ id: string }>).map((s) => s.id);
    expect(ids).toContain(DEMO_SERIES.id);
    const one = await handleShowsRequest(req('/api/shows/' + DEMO_SERIES.id), d);
    expect(one.status).toBe(200);
    const series = await jsonOf(one);
    expect((series.episodes as unknown[]).length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(series)).not.toMatch(/@/);
  });
});

describe('view attestation', () => {
  test('counts one verified view per passkey identity per episode and rejects replay, low watch, and wallet login', async () => {
    const creator = kp(0x21);
    const viewer = kp(0x22);
    const used = new Set<string>();
    const d = deps({
      resolveName: owners({ maker: creator.address, viewer: viewer.address, 'wallet-user': '0x' + '00'.repeat(32) }),
      consumeNonce: async (nonce) => {
        if (used.has(nonce)) return false;
        used.add(nonce);
        return true;
      },
    });
    await handleShowsRequest(req('/api/shows', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'returns', title: 'Returns',
        episodes: [{ id: 'ep1', title: 'One' }, { id: 'ep2', title: 'Two' }],
        login: login(creator, 'maker.passki.eth', 'nonce-reg-aa'),
      }),
    }), d);

    const attest = (nonce: string, episodeId: string, watchPercent: number, who = viewer, name = 'viewer.passki.eth') =>
      handleShowsRequest(req('/api/shows/returns/views', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ episodeId, watchPercent, login: login(who, name, nonce) }),
      }), d);

    const low = await attest('nonce-view-low', 'ep1', MIN_WATCH_PERCENT - 1);
    expect(low.status).toBe(400);

    const first = await attest('nonce-view-01', 'ep1', 70);
    expect(first.status).toBe(201);
    expect(await jsonOf(first)).toMatchObject({ ok: true, counted: true, palias: 'viewer.passki.eth', episodeId: 'ep1' });

    const replay = await attest('nonce-view-01', 'ep1', 90);
    expect(replay.status).toBe(409);

    const again = await attest('nonce-view-02', 'ep1', 95);
    expect(again.status).toBe(200);
    expect(await jsonOf(again)).toMatchObject({ ok: true, counted: false, palias: 'viewer.passki.eth' });

    const wallet = await signedWalletLogin('nonce-view-wallet');
    d.resolveName = owners({ maker: creator.address, viewer: viewer.address, 'wallet-user': wallet.address });
    const walletRes = await handleShowsRequest(req('/api/shows/returns/views', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ episodeId: 'ep1', watchPercent: 100, login: wallet.login }),
    }), d);
    expect(walletRes.status).toBe(401);

    const stats = await jsonOf(await handleShowsRequest(req('/api/shows/returns/stats'), d));
    expect(((stats.snapshot as { episodes: Array<{ uniqueViewers: number }> }).episodes)[0]!.uniqueViewers).toBe(1);
    expect(JSON.stringify(stats)).not.toContain(viewer.address);
    creator.wipe();
    viewer.wipe();
  });

  test('rate-limits attestations from one palias', async () => {
    const creator = kp(0x31);
    const viewer = kp(0x32);
    const d = deps({ resolveName: owners({ maker: creator.address, viewer: viewer.address }) });
    await handleShowsRequest(req('/api/shows', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'ratey', title: 'Ratey',
        episodes: Array.from({ length: 12 }, (_, i) => ({ id: 'ep' + (i + 1), title: 'E' + (i + 1) })),
        login: login(creator, 'maker.passki.eth', 'nonce-reg-rate'),
      }),
    }), d);
    let last = 0;
    for (let i = 1; i <= 11; i++) {
      const res = await handleShowsRequest(req('/api/shows/ratey/views', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ episodeId: 'ep' + i, watchPercent: 80, login: login(viewer, 'viewer.passki.eth', 'nonce-rate-' + String(i).padStart(2, '0')) }),
      }), d);
      last = res.status;
    }
    expect(last).toBe(429);
    creator.wipe();
    viewer.wipe();
  });
});

describe('leaderboard and receipts', () => {
  test('ranks by Wilson lower bound and issues a signed stats receipt the creator can anchor', async () => {
    const creator = kp(0x41);
    const viewers = [kp(0x42), kp(0x43), kp(0x44)];
    const d = deps({
      resolveName: owners({
        maker: creator.address,
        'viewer-1': viewers[0]!.address,
        'viewer-2': viewers[1]!.address,
        'viewer-3': viewers[2]!.address,
      }),
      lookupPq: async (label) => (label === 'maker' ? { claimed: true, pqAddress: creator.address } : { claimed: false, pqAddress: null }),
    });
    await handleShowsRequest(req('/api/shows', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'ranked', title: 'Ranked',
        episodes: [{ id: 'ep1', title: 'One' }, { id: 'ep2', title: 'Two' }],
        login: login(creator, 'maker.passki.eth', 'nonce-reg-rank'),
      }),
    }), d);
    for (const [i, v] of viewers.entries()) {
      await handleShowsRequest(req('/api/shows/ranked/views', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ episodeId: 'ep1', watchPercent: 90, login: login(v, `viewer-${i + 1}.passki.eth`, 'nonce-r1-' + i) }),
      }), d);
    }
    await handleShowsRequest(req('/api/shows/ranked/views', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ episodeId: 'ep2', watchPercent: 90, login: login(viewers[0]!, 'viewer-1.passki.eth', 'nonce-r2-0') }),
    }), d);

    const board = await jsonOf(await handleShowsRequest(req('/api/shows/leaderboard'), d));
    const row = (board.series as Array<{ id: string; score: number; ep1ToEp2: { returned: number; fromViewers: number } }>).find((s) => s.id === 'ranked');
    expect(row).toBeTruthy();
    expect(row!.ep1ToEp2).toMatchObject({ returned: 1, fromViewers: 3 });
    expect(row!.score).toBe(wilsonLowerBound(1, 3));

    const statsRes = await jsonOf(await handleShowsRequest(req('/api/shows/ranked/stats'), d));
    const snapshot = statsRes.snapshot as Record<string, unknown>;
    expect(snapshot).toBeTruthy();
    const receipt = {
      version: 1,
      protocol: 'retention',
      palias: 'maker.passki.eth',
      agentAddress: creator.address,
      scheme: 'ml-dsa-65',
      timestamp: new Date(T0).toISOString(),
      url: ORIGIN + '/api/shows/ranked/stats',
      method: 'GET',
      seriesId: 'ranked',
      snapshotHash: statsRes.snapshotHash,
      stats: snapshot,
    };
    const signature = signSuiPersonalMessageMlDsa65(
      new TextEncoder().encode(RETENTION_RECEIPT_SIGNING_PREFIX + canonicalJson(receipt)),
      creator.secretKey,
      creator.publicKey,
    ).signature;
    const { parseMlDsa65SerializedSignature } = await import('../../sui-pq.js');
    const parsed = parseMlDsa65SerializedSignature(signature)!;
    const envelope = {
      receipt,
      receiptHash: statsRes.snapshotHash,
      publicKey: Buffer.from(parsed.publicKey).toString('base64'),
      signature,
    };
    // receiptHash is SHA-256 of the canonical receipt, not the snapshot. Fetch the hash the handler expects.
    const hashHex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(receipt))))]
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    envelope.receiptHash = hashHex;

    const posted = await handleShowsRequest(req('/api/shows/ranked/receipt', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
    }), d);
    expect(posted.status).toBe(201);
    const stored = await jsonOf(posted);
    expect(stored).toMatchObject({ ok: true, verified: true, seriesId: 'ranked' });

    const got = await jsonOf(await handleShowsRequest(req('/api/shows/ranked/receipt'), d));
    expect(got.verified).toBe(true);
    expect((got.envelope as { receiptHash: string }).receiptHash).toBe(hashHex);

    const tampered = { ...envelope, receipt: { ...receipt, stats: { ...(snapshot as object), score: 1 } } };
    const bad = await handleShowsRequest(req('/api/shows/ranked/receipt', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(tampered),
    }), d);
    expect(bad.status).toBe(401);

    creator.wipe();
    for (const v of viewers) v.wipe();
  });
});

describe('paid episode unlock', () => {
  test('a gated episode returns 402, and a verified payment counts as a paid return', async () => {
    const creator = kp(0x51);
    const viewer = kp(0x52);
    const payTo = creator.address;
    const digest = 'A'.repeat(43);
    const d = deps({
      resolveName: owners({ maker: creator.address, viewer: viewer.address }),
      fetchTx: async () => ({
        digest,
        sender: viewer.address,
        success: true,
        timestampMs: T0,
        balanceChanges: [{ owner: payTo, coinType: '0x2::sui::SUI', amount: 10_000_000n }],
      }),
    });
    await handleShowsRequest(req('/api/shows', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'paid-show', title: 'Paid',
        episodes: [
          { id: 'ep1', title: 'One' },
          { id: 'ep2', title: 'Two', gate: { priceMist: 10_000_000, priceUsdcMicros: 10_000 } },
        ],
        login: login(creator, 'maker.passki.eth', 'nonce-reg-paid'),
      }),
    }), d);
    await handleShowsRequest(req('/api/shows/paid-show/views', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ episodeId: 'ep1', watchPercent: 80, login: login(viewer, 'viewer.passki.eth', 'nonce-paid-ep1') }),
    }), d);

    const challenge = await handleShowsRequest(req('/api/shows/paid-show/episodes/ep2'), d);
    expect(challenge.status).toBe(402);
    expect(challenge.headers.get('payment-required')).toBeTruthy();

    const payment = Buffer.from(JSON.stringify({
      x402Version: 2, scheme: 'exact', network: 'sui:mainnet', payload: { digest },
    })).toString('base64');
    const paid = await handleShowsRequest(req('/api/shows/paid-show/episodes/ep2', {
      method: 'GET',
      headers: {
        'payment-signature': payment,
        'content-type': 'application/json',
      },
    }), d);
    // Payment alone is not a verified-human return; passkey login is required.
    expect(paid.status).toBe(401);

    const unlocked = await handleShowsRequest(req('/api/shows/paid-show/episodes/ep2', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'payment-signature': payment },
      body: JSON.stringify({ login: login(viewer, 'viewer.passki.eth', 'nonce-paid-ep2') }),
    }), d);
    expect(unlocked.status).toBe(200);
    expect(await jsonOf(unlocked)).toMatchObject({ ok: true, paid: true, counted: true, palias: 'viewer.passki.eth' });

    const stats = await jsonOf(await handleShowsRequest(req('/api/shows/paid-show/stats'), d));
    expect(((stats.snapshot as { returns: Array<{ returned: number; paidReturned: number }> }).returns)[0]).toMatchObject({ returned: 1, paidReturned: 1 });
    creator.wipe();
    viewer.wipe();
  });
});

describe('/shows page and embed', () => {
  test('renders the leaderboard shell in Passki colors and an embeddable snippet', () => {
    const html = renderShowsPageHtml();
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('/api/shows/leaderboard');
    expect(html).toContain(DEMO_SERIES.id);
    expect(html).toContain('/login.js');
    expect(html).toContain('#f29bd4');
    expect(html).not.toContain('.innerHTML');
    const js = renderShowsEmbedJs();
    expect(js).toContain('PasskiShows');
    expect(js).toContain('/api/shows/leaderboard');
    expect(js).toContain('/api/shows/');
    expect(js).toContain('location.origin');
    expect(html).toContain('table-scroll');
  });
});
