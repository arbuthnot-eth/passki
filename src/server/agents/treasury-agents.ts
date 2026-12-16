/**
 * TreasuryAgents — Durable Object for ultron.sui's server-side jobs: Quest bounties, name trades,
 * dWallet provisioning and expired-IOU sweeps. One instance, keyed by "treasury".
 */

import { Agent, callable } from 'agents';
// Namespace import: resolved at call time (keeps test stubs of 'agents' linkable).
import * as agentsSdk from 'agents';
import { SuiGraphQLClient } from '@mysten/sui/graphql';
import { Transaction } from '@mysten/sui/transactions';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { ultronKeypair, internalAuthToken, constantTimeEqual } from '../ultron-key.js';
import { stripUntrustedCaller } from '../caller-trust.js';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { raceExecuteTransaction, raceJsonRpc, GQL_URL } from '../rpc.js';
import { deriveAddress, chainsForCurve, IkaCurve } from '../../client/chains.js';

// ─── NAVI Protocol constants ──────────────────────────────────────────

const NAVI = {
  package: '0x81c408448d0d57b3e371ea94de1d40bf852784d3e225de1e74acab3e8395c18f',
  storage: '0xbb4e2f4b6205c2e2a2db47aeb4f830796ec7c005f88537ee775986639bc442fe',
  incentiveV2: '0xf87a8acb8b81d14307894d12595541a73f19933f88e1326d5be349c7a6f7559c',
  incentiveV3: '0x62982dad27fb10bb314b3384d5de8d2ac2d72ab2dbeae5d801dbdb9efa816c80',
  priceOracle: '0x1568865ed9a0b5ec414220e8f79b3d04c77acc82358f6e5ae4635687392ffbef',
  flashloanConfig: '0x3672b2bf471a60c30a03325f104f92fb195c9d337ba58072dce764fe2aa5e2dc',
};

const USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const SUI_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';

// DeepBook v3
const DB_PACKAGE = '0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497';
const DB_SUI_USDC_POOL = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';

// ─── Scallop Protocol constants ──────────────────────────────────────
const SCALLOP = {
  package: '0xde5c09ad171544aa3724dc67216668c80e754860f419136a68d78504eb2e2805',
  version: '0x07871c4b3c847a0f674510d4978d5cf6f960452795e8ff6f189fd2088a3f6ac7',
  market: '0xa757975255146dc9686aa823b7838b507f315d704f428cbadad2f4ea061939d9',
  sCoinPackage: '0x80ca577876dec91ae6d22090e56c39bc60dce9086ab0729930c6900bc4162b4c',
  sUsdcTreasury: '0xbe6b63021f3d82e0e7e977cdd718ed7c019cf2eba374b7b546220402452f938e',
  sSuiTreasury: '0x5c1678c8261ac9eec024d4d630006a9f55c80dc0b1aa38a003fcb1d425818c6b',
  sUsdcType: '0x854950aa624b1df59fe64e630b2ba7c550642e9342267a33061d59fb31582da5::scallop_usdc::SCALLOP_USDC',
  sSuiType: '0xaafc4f740de0dd0dde642a31148fb94517087052f19afb0f7bed1dc41a50c77b::scallop_sui::SCALLOP_SUI',
};

// ─── Timing constants ────────────────────────────────────────────────
const PRICE_FEED_TIMEOUT_MS = 5_000;

// ─── Types ────────────────────────────────────────────────────────────

type address = string;

interface YieldPosition {
  protocol: string;     // 'navi' | 'scallop'
  asset: string;        // coin type
  amount: string;       // serialized bigint
  apy_bps: number;      // basis points
  updated_ms: number;
}

interface ArbOpportunity {
  pair: string;
  buy_venue: string;
  sell_venue: string;
  spread_bps: number;
  timestamp_ms: number;
  executed: boolean;
  profit_mist: string;
}

interface SquidGeo {
  name: string;
  chains: string[];       // chains provisioned: ['sui','btc','eth','sol']
  source: string;         // 'register' | 'questfi-snipe' | 'trade' | 'gift'
  lat?: number;
  lon?: number;
  city?: string;
  country?: string;
  ts: number;
}

interface SquidStats {
  total: number;
  by_chain: { sui: number; btc: number; eth: number; sol: number };
  geo: SquidGeo[];        // last 500 squid events for globe mapping
}

export interface TreasuryAgentsState {
  positions: YieldPosition[];
  arb_history: ArbOpportunity[];
  total_arb_profit_mist: string;
  total_yield_earned_mist: string;
  last_rebalance_ms: number;
  last_sweep_ms: number;
  tick_count: number;
  squids: SquidStats;
  /** Last wall-clock ms when the IOU sweeper ran on the TreasuryAgents
   *  alarm path. Throttles _sweepExpiredIous to once per 5 minutes so
   *  a fast-firing _tick doesn't spam GraphQL. Separate from the
   *  Cloudflare cron at `*\/10 * * * *` in wrangler.jsonc — the two
   *  paths coexist for redundancy. */
  last_iou_sweep_ms?: number;
  /** Wall-clock ms of the most recent `_scanOpenBundles` pass. Throttles
   *  the OpenCLOB bundle scanner to ~30s — Phase 3b only LOGS what it
   *  would do; Phase 3c wires the real `mark_slot_filled` /
   *  `settle_bundle` calls. See
   *  `docs/superpowers/specs/2026-04-11-openclob-bundle-tags.md`. */
  last_bundle_scan_ms?: number;
}

interface Env {
  SHADE_KEEPER_PRIVATE_KEY?: string; // ultron.sui — autonomous agent keypair
  HELIUS_API_KEY?: string; // Solana RPC (Helius)
  HELIUS_WEBHOOK_SECRET?: string; // Validates incoming Helius webhook requests
}

// ─── Helpers ──────────────────────────────────────────────────────────

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function toBase58(bytes: Uint8Array): string {
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let str = '';
  for (const b of bytes) { if (b === 0) str += '1'; else break; }
  for (let i = digits.length - 1; i >= 0; i--) str += BASE58_ALPHABET[digits[i]];
  return str;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// ─── Agent ────────────────────────────────────────────────────────────

export class TreasuryAgents extends Agent<Env, TreasuryAgentsState> {
  initialState: TreasuryAgentsState = {
    positions: [],
    arb_history: [],
    total_arb_profit_mist: '0',
    total_yield_earned_mist: '0',
    last_rebalance_ms: 0,
    last_sweep_ms: 0,
    tick_count: 0,
    squids: { total: 0, by_chain: { sui: 0, btc: 0, eth: 0, sol: 0 }, geo: [] },
  };

  /** Derive ultron's address from the keeper key — used for auth checks. */
  private _ultronAddress: string | null = null;
  private getUltronAddress(): string {
    if (this._ultronAddress) return this._ultronAddress;
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return '';
    this._ultronAddress = normalizeSuiAddress(
      ultronKeypair(this.env).getPublicKey().toSuiAddress(),
    );
    return this._ultronAddress;
  }

  /**
   * Verify internal auth token on HTTP requests from the Worker.
   * Token = HMAC of a server secret (see internalAuthToken), compared in
   * constant time.
   */
  private verifyInternalAuth(request: Request): boolean {
    return constantTimeEqual(request.headers.get('x-treasury-auth'), internalAuthToken(this.env));
  }

  private requireUltronCaller(callerAddress?: string): string | null {
    const ultron = this.getUltronAddress();
    if (!ultron) return 'No ultron key configured';
    // ultron's address is public, so it can't authenticate anyone by
    // itself. Legitimate callers are this DO and the Worker (via its
    // binding); a call arriving over a client WebSocket never is.
    if (agentsSdk.getCurrentAgent?.()?.connection) return 'Unauthorized';
    if (callerAddress !== ultron) return 'Unauthorized';
    return null; // authorized
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const agentAlarm = this.alarm.bind(this);
    this.alarm = async () => {
      await agentAlarm();
      await this._tick();
    };
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // ── Internal auth gate ──────────────────────────────────────────
    // All mutating requests from the Worker must include x-treasury-auth.
    // Read-only endpoints (squid-stats, deposit-addresses, quest-bounties) are exempt.
    const readOnlyParams = ['squid-stats', 'deposit-addresses', 'quest-bounties'];
    const isReadOnly = readOnlyParams.some(p => url.searchParams.has(p));
    const isWebSocket = request.headers.get('upgrade') === 'websocket';
    if (!isReadOnly && !isWebSocket && !this.verifyInternalAuth(request)) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'content-type': 'application/json' } });
    }

    // ── Caller identity comes from the Worker, never the client ─────
    // Methods guarded by requireUltronCaller(params.callerAddress) read it
    // from the JSON body, and many Worker routes forward client bodies
    // verbatim, so a client could add `callerAddress: <ultron's public
    // address>` and act as ultron. Drop it unless the Worker vouches for
    // it with x-ski-as-ultron (the internal token, unknown to clients).
    request = await stripUntrustedCaller(request, this.env);

    // Shuckle Lv.30 (#117) — manual sSUI unwind trigger.
    if ((url.pathname.endsWith('/unwind-ssui') || url.searchParams.has('unwind-ssui')) && request.method === 'POST') {
      try {
        const result = await this.unwindAllScallopSui();
        return new Response(JSON.stringify(result), { status: result.error ? 400 : 200, headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }

    // Magnemite: per-publicKey nonce tracking + hashchain for BAM
    // mint v2. Rejects duplicate nonces (Vector's replay protection)
    // and advances a seed hashchain so each authorized mint depends
    // on the exact prior history of mints for that publicKey.
    //
    //   seed[0] = 32 zero bytes
    //   seed[n+1] = sha256(seed[n] || current digest)
    //
    // Client doesn't need to track the seed — the nonce alone is
    // sufficient for replay protection. The seed is kept for future
    // "reveal chain of authorized actions" audit paths.
    if ((url.pathname.endsWith('/magnemite-nonce') || url.searchParams.has('magnemite-nonce')) && request.method === 'POST') {
      try {
        const body = await request.json() as { publicKey: string; nonce: string; digest: string };
        if (!body.publicKey || !body.nonce || !body.digest) {
          return new Response(JSON.stringify({ error: 'Missing publicKey, nonce, or digest' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        const nonces = ((this.state as any).magnemite_nonces ?? {}) as Record<string, { seen: string[]; seed: string }>;
        const entry = nonces[body.publicKey] ?? { seen: [], seed: '0'.repeat(64) };
        if (entry.seen.includes(body.nonce)) {
          return new Response(JSON.stringify({ error: `Nonce ${body.nonce} already used for this publicKey` }), { status: 409, headers: { 'content-type': 'application/json' } });
        }

        // Advance the hashchain: new seed = sha256(prev seed || digest)
        const { sha256 } = await import('@noble/hashes/sha2.js');
        const prev = new Uint8Array(entry.seed.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
        const digestBytes = new Uint8Array(body.digest.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
        const combined = new Uint8Array(prev.length + digestBytes.length);
        combined.set(prev, 0);
        combined.set(digestBytes, prev.length);
        const nextSeed = sha256(combined);
        const nextSeedHex = Array.from(nextSeed, (b) => b.toString(16).padStart(2, '0')).join('');

        // Retain the last 1000 nonces per publicKey to keep state bounded.
        const nextSeen = [...entry.seen, body.nonce].slice(-1000);
        const nextNonces = { ...nonces, [body.publicKey]: { seen: nextSeen, seed: nextSeedHex } };
        this.setState({ ...this.state, magnemite_nonces: nextNonces } as any);
        console.log(`[magnemite] ${body.publicKey.slice(0, 12)}… nonce=${body.nonce.slice(0, 12)}… seed advance → ${nextSeedHex.slice(0, 12)}…`);
        return new Response(JSON.stringify({ ok: true, seed: nextSeedHex }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }

    // Quest Prism — client sends commitment + amount only, no domain ever leaves the client.
    // Ultron sends NS tokens to recipient. Client registers the name locally.
    if ((url.pathname.endsWith('/quest-bounty') || url.searchParams.has('quest-bounty')) && request.method === 'POST') {
      try {
        const body = await request.json() as {
          commitment: string; amount: number; accepted: string[]; recipient: string;
          preSignedTx?: string; preSignedSig?: string;
        };
        const bounties = (this.state as any).quest_bounties ?? [];
        // Deduplicate — same commitment = same Quest. Cancel existing open ones.
        const existingOpen = bounties.filter((b: any) => b.commitment === body.commitment && b.status === 'open');
        if (existingOpen.length > 0) {
          return new Response(JSON.stringify({ id: existingOpen[0].id, status: 'open', deduplicated: true }), { headers: { 'content-type': 'application/json' } });
        }
        const bounty = {
          id: crypto.randomUUID(),
          commitment: body.commitment,
          amount: body.amount,
          accepted: body.accepted,
          recipient: body.recipient,
          preSignedTx: body.preSignedTx || undefined,
          preSignedSig: body.preSignedSig || undefined,
          status: 'open' as string,
          created: Date.now(),
          digest: undefined as string | undefined,
          filledAt: undefined as number | undefined,
          error: undefined as string | undefined,
        };
        bounties.push(bounty);
        this.setState({ ...this.state, quest_bounties: bounties } as any);
        console.log(`[TreasuryAgents] Quest Prism posted: $${body.amount}, commitment: ${body.commitment.slice(0, 12)}…`);

        // Ultron acts as first Hunter — attempt immediate fill (send NS tokens)
        this.fillQuestBounty(bounty.id).catch(err => {
          console.error(`[TreasuryAgents] Auto-fill failed for ${bounty.id}:`, err);
        });

        return new Response(JSON.stringify({ id: bounty.id, status: 'open' }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // Quest bounties — verifiable: commitment + amount + status. No domain, no recipient exposed.
    if ((url.pathname.endsWith('/quest-bounties') || url.searchParams.has('quest-bounties')) && request.method === 'GET') {
      const recipient = url.searchParams.get('recipient') || '';
      const bounties = ((this.state as any).quest_bounties ?? []) as Array<Record<string, any>>;
      const filtered = recipient
        ? bounties.filter(b => b.recipient === recipient)
        : bounties.filter(b => b.status === 'open');
      const redacted = filtered.map(b => ({
        id: b.id,
        commitment: b.commitment,
        amount: b.amount,
        accepted: b.accepted,
        status: b.status,
        created: b.created,
        filledAt: b.filledAt,
        digest: b.digest,
        error: b.status === 'error' ? b.error : undefined,
      }));
      return new Response(JSON.stringify({ bounties: redacted }), { headers: { 'content-type': 'application/json' } });
    }

    // Quest fill — manually trigger fill for a specific bounty
    if ((url.pathname.endsWith('/quest-fill') || url.searchParams.has('quest-fill')) && request.method === 'POST') {
      try {
        const body = await request.json() as { bountyId: string };
        const result = await this.fillQuestBounty(body.bountyId);
        return new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // Initiate — NS sweep + fill open quests
    if (url.pathname.endsWith('/initiate') || url.searchParams.has('initiate')) {
      const results: Array<{ id: string; status: string; error?: string }> = [];
      await this._sweepNsToUsdc();
      const bounties = ((this.state as any).quest_bounties ?? []) as Array<Record<string, any>>;
      const open = bounties.filter(b => b.status === 'open');
      for (const b of open) {
        try {
          const r = await this.fillQuestBounty(b.id);
          results.push({ id: b.id, status: r.status, error: r.error });
        } catch (err) {
          results.push({ id: b.id, status: 'error', error: String(err) });
        }
      }
      return new Response(JSON.stringify({ initiated: true, results }), { headers: { 'content-type': 'application/json' } });
    }

    // Migrate: sweep ALL tokens from ultron to a new keeper address
    if ((url.pathname.endsWith('/migrate') || url.searchParams.has('migrate')) && request.method === 'POST') {
      try {
        const body = await request.json() as { newKeeper: string };
        if (!body.newKeeper) return new Response(JSON.stringify({ error: 'newKeeper required' }), { status: 400, headers: { 'content-type': 'application/json' } });
        if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return new Response(JSON.stringify({ error: 'No keeper key' }), { status: 500, headers: { 'content-type': 'application/json' } });

        const keypair = ultronKeypair(this.env);
        const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
        const newAddr = normalizeSuiAddress(body.newKeeper);
        const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

        // Fetch ALL coin objects owned by ultron
        const gqlRes = await fetch(GQL_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: `{ address(address: "${ultronAddr}") { objects(first: 50) { nodes { address contents { type { repr } json } } } } }`,
          }),
        });
        const gqlData = await gqlRes.json() as any;
        const objects = gqlData?.data?.address?.objects?.nodes ?? [];

        // Separate coin objects and other objects (NFTs, caps, etc.)
        const coinObjects: { id: string; type: string }[] = [];
        const otherObjects: { id: string; type: string }[] = [];
        for (const obj of objects) {
          const typeRepr = obj?.contents?.type?.repr ?? '';
          if (typeRepr.startsWith('0x2::coin::Coin<')) {
            coinObjects.push({ id: obj.address, type: typeRepr });
          } else if (typeRepr && !typeRepr.includes('0x2::coin::CoinMetadata')) {
            otherObjects.push({ id: obj.address, type: typeRepr });
          }
        }

        console.log(`[TreasuryAgents] Migrate: ${coinObjects.length} coins, ${otherObjects.length} other objects → ${newAddr}`);

        // Build atomic transfer PTB — all coins + all transferable objects in one tx
        const tx = new Transaction();
        tx.setSender(ultronAddr);

        // Transfer all non-SUI coins
        const nonGasCoins = coinObjects.filter(c => !c.type.includes('::sui::SUI'));
        if (nonGasCoins.length > 0) {
          tx.transferObjects(
            nonGasCoins.map(c => tx.object(c.id)),
            tx.pure.address(newAddr),
          );
        }

        // Transfer other objects (NFTs, caps, etc.)
        // Note: some objects may not be transferable (shared, immutable)
        // We try and let the VM reject non-transferable ones
        for (const obj of otherObjects) {
          try {
            tx.transferObjects([tx.object(obj.id)], tx.pure.address(newAddr));
          } catch {
            console.log(`[TreasuryAgents] Skipping non-transferable: ${obj.type}`);
          }
        }

        // Transfer remaining SUI (all but gas) — use splitCoins to leave gas
        // Actually: just transferObjects the gas coin remainder will auto-go to sender
        // We want ALL SUI to go to new address, so merge all SUI coins and transfer
        const suiCoins = coinObjects.filter(c => c.type.includes('::sui::SUI'));
        if (suiCoins.length > 1) {
          // Merge all SUI coins into the first one
          const primary = tx.object(suiCoins[0].id);
          tx.mergeCoins(primary, suiCoins.slice(1).map(c => tx.object(c.id)));
          // Split almost everything (leave 0.01 SUI for gas)
          const allSuiBal = await fetch(GQL_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: `{ address(address: "${ultronAddr}") { balances(filter: { coinType: "0x2::sui::SUI" }) { nodes { totalBalance } } } }`,
            }),
          });
          const suiData = await allSuiBal.json() as any;
          const totalMist = BigInt(suiData?.data?.address?.balances?.nodes?.[0]?.totalBalance ?? '0');
          const transferMist = totalMist - 10_000_000n; // leave 0.01 SUI for gas
          if (transferMist > 0n) {
            const [suiTransfer] = tx.splitCoins(primary, [tx.pure.u64(transferMist)]);
            tx.transferObjects([suiTransfer], tx.pure.address(newAddr));
          }
        } else if (suiCoins.length === 1) {
          // Single SUI coin — split from gas
          const suiData2 = await fetch(GQL_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: `{ address(address: "${ultronAddr}") { balances(filter: { coinType: "0x2::sui::SUI" }) { nodes { totalBalance } } } }`,
            }),
          });
          const sd2 = await suiData2.json() as any;
          const totalMist2 = BigInt(sd2?.data?.address?.balances?.nodes?.[0]?.totalBalance ?? '0');
          const transferMist2 = totalMist2 - 10_000_000n;
          if (transferMist2 > 0n) {
            const [suiTransfer2] = tx.splitCoins(tx.gas, [tx.pure.u64(transferMist2)]);
            tx.transferObjects([suiTransfer2], tx.pure.address(newAddr));
          }
        }

        const txBytes = await tx.build({ client: transport as never });
        const sig = await keypair.signTransaction(txBytes);
        const digest = await this._submitTx(txBytes, sig.signature);

        console.log(`[TreasuryAgents] Asset migration complete: ${digest}`);

        // Step 2: Update ultron.sui target address to new keeper
        // This requires the ultron.sui SuiNS NFT — find it among transferred objects
        let suinsDigest = '';
        try {
          const SUINS_PKG = '0xd22b24490e0bae52676651b4f56660a5ff8022a2576e0089f79b3c88d44e08f0';
          // Find ultron.sui NFT among the objects we just transferred
          // The NFT should now be at newAddr — build a PTB from ultron (still has 0.01 SUI for gas)
          // to call setTargetAddress on the NFT
          // Actually: the NFT was transferred to newAddr, so ultron can't call setTargetAddress anymore
          // The new keeper will need to set the target address themselves
          console.log(`[TreasuryAgents] NOTE: ultron.sui NFT transferred to ${newAddr}. New keeper must call setTargetAddress.`);
        } catch (e) {
          console.log('[TreasuryAgents] SuiNS target update skipped:', e);
        }

        return new Response(JSON.stringify({
          digest,
          from: ultronAddr,
          to: newAddr,
          coins: coinObjects.length,
          objects: otherObjects.length,
          note: 'ultron.sui NFT transferred. New keeper must call setTargetAddress to update resolution.',
        }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        const errStr = err instanceof Error ? err.stack || err.message : String(err);
        console.error('[TreasuryAgents] Migration error:', errStr);
        return new Response(JSON.stringify({ error: errStr }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }

    // ── /build-trade — Infer engine: build purchase TX with real coins ──
    if ((url.pathname.endsWith('/build-trade') || url.searchParams.has('build-trade')) && request.method === 'POST') {
      try {
        const params = await request.json() as {
          buyer: string; nftTokenId: string; priceMist: string; route: string;
          suiBal: string; usdcBal: string;
          suiPriceUsd?: number;
        };
        const result = await this._buildTradeForBuyer(params);
        return new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }

    // Squid globe — geo-mapped pre-rumble events
    if (url.pathname.endsWith('/squid-stats') || url.searchParams.has('squid-stats')) {
      const squids = this.state.squids ?? { total: 0, by_chain: { sui: 0, btc: 0, eth: 0, sol: 0 }, geo: [] };
      return new Response(JSON.stringify(squids), { headers: { 'content-type': 'application/json' } });
    }

    if (url.pathname.endsWith('/start') || url.searchParams.has('start')) {
      this._scheduleNext(1000); // start ticking in 1s
      return new Response(JSON.stringify({ started: true }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    // Swap ultron's USDC→SUI via DeepBook to refill cache for trades
    if (url.pathname.endsWith('/refill-sui') || url.searchParams.has('refill-sui')) {
      const result = await this._refillSui();
      return new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json' } });
    }

    // Helius webhook fan-out: the worker's /api/helius/webhook forwards
    // every Solana event's touched-account set here so the DO can
    // invalidate any per-address caches. Right now we log + store the
    // most recent events in state; a later move hooks this into
    // per-user push notifications.
    if ((url.pathname.endsWith('/helius-event') || url.searchParams.has('helius-event')) && request.method === 'POST') {
      try {
        const body = await request.json() as {
          events: Array<Record<string, unknown>>;
          addresses: string[];
        };
        const recent = ((this.state as any).helius_recent_events as Array<{ ts: number; addresses: string[]; type?: string; signature?: string }> | undefined) || [];
        for (const ev of body.events ?? []) {
          recent.unshift({
            ts: Date.now(),
            addresses: body.addresses,
            type: ev.type as string | undefined,
            signature: ev.signature as string | undefined,
          });
        }
        // Keep the last 64 events, drop the rest.
        const trimmed = recent.slice(0, 64);
        this.setState({ ...this.state, helius_recent_events: trimmed } as any);
        console.log(`[TreasuryAgents] helius-event: ingested ${body.events?.length ?? 0} events, ${body.addresses?.length ?? 0} addresses, retained ${trimmed.length}`);
        return new Response(JSON.stringify({ ok: true, ingested: body.events?.length ?? 0 }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    if ((url.pathname.endsWith('/rumble-ultron') || url.searchParams.has('rumble-ultron')) && request.method === 'POST') {
      try {
        const result = await this.rumbleUltron();
        return new Response(JSON.stringify(result), {
          status: result.error ? 400 : 200,
          headers: { 'content-type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // ─── Pre-Rumble for new name ──────────────────────────────────────
    if ((url.pathname.endsWith('/pre-rumble') || url.searchParams.has('pre-rumble')) && request.method === 'POST') {
      try {
        const body = await request.json() as { name: string; userAddress?: string; source?: string };
        // Pass geo from CF headers
        const geo = {
          lat: parseFloat(request.headers.get('x-cf-lat') || '') || undefined,
          lon: parseFloat(request.headers.get('x-cf-lon') || '') || undefined,
          city: request.headers.get('x-cf-city') || undefined,
          country: request.headers.get('x-cf-country') || undefined,
        };
        const result = await this.preRumbleForName({ ...body, geo });
        return new Response(JSON.stringify(result), {
          status: result.error ? 400 : 200,
          headers: { 'content-type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    return super.onRequest(request);
  }

  // ─── Core Tick ───────────────────────────────────────────────────────

  private async _tick() {
    const now = Date.now();
    this.setState({
      ...this.state,
      tick_count: this.state.tick_count + 1,
    });

    try {
      // Every tick: retry open Quests and stranded registrations, expire IOUs.
      await this._retryOpenQuests();
      await this._retryStrandedRegistrations();
      // IOU expiry sweep — Rhydon Lv.35, issue #74. Runs on a
      // 5-minute throttle, redundant with the Cloudflare cron
      // `*/10 * * * *`. Both call the same idempotent
      // sweepExpiredIous helper — whichever fires first wins.
      await this._sweepExpiredIous();
    } catch (err) {
      console.error('[TreasuryAgents] tick error:', err);
    } finally {
      // Re-tick every 15 seconds (quests, stranded registrations)
      this._scheduleNext(15_000);
    }
  }

  private _scheduleNext(ms: number) {
    this.ctx.storage.setAlarm(Date.now() + ms);
  }

  /**
   * Shuckle Lv.30 (#117) — unwind ALL of ultron's sSUI (Scallop receipt
   * token) back to liquid SUI. Two-step per sCoin coin:
   *   sSUI -> MarketCoin<SUI> via s_coin_converter::burn_s_coin
   *   MarketCoin<SUI> -> SUI via redeem::redeem_entry
   *
   * All sSUI coins are unwound in one PTB. Called once during the
   * collateral-fix flow — ultron should not be holding an asset we
   * don't understand, and the collateral attestation loop prefers to
   * see everything in SUI / USDC where the price math is clean.
   */
  async unwindAllScallopSui(): Promise<{ digest?: string; sSuiIn?: string; error?: string }> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'No ultron key' };
    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
      const coins = await transport.listCoins({ owner: ultronAddr, coinType: SCALLOP.sSuiType });
      if (!coins.objects.length) return { error: 'No sSUI coins to unwind' };
      const totalIn = coins.objects.reduce((acc, c) => acc + BigInt(c.balance ?? '0'), 0n);
      if (totalIn === 0n) return { error: 'sSUI coins all zero balance' };
      console.log(`[TreasuryAgents] Unwinding ${coins.objects.length} sSUI coin(s), total raw ${totalIn}`);
      const tx = new Transaction();
      tx.setSender(ultronAddr);
      // Merge all sSUI coins into one if needed
      const first = tx.object(coins.objects[0].objectId);
      if (coins.objects.length > 1) {
        tx.mergeCoins(first, coins.objects.slice(1).map(c => tx.object(c.objectId)));
      }
      // Step 1: sSUI -> MarketCoin<SUI>
      const marketCoin = tx.moveCall({
        target: `${SCALLOP.sCoinPackage}::s_coin_converter::burn_s_coin`,
        typeArguments: [SCALLOP.sSuiType, SUI_TYPE],
        arguments: [
          tx.object(SCALLOP.sSuiTreasury),
          first,
        ],
      });
      // Step 2: MarketCoin<SUI> -> SUI, transferred to ultron
      tx.moveCall({
        target: `${SCALLOP.package}::redeem::redeem_entry`,
        typeArguments: [SUI_TYPE],
        arguments: [
          tx.object(SCALLOP.version),
          tx.object(SCALLOP.market),
          marketCoin,
          tx.object('0x6'),
        ],
      });
      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);
      console.log(`[TreasuryAgents] sSUI unwound: ${digest}, total raw in: ${totalIn}`);
      return { digest, sSuiIn: String(totalIn) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[TreasuryAgents] unwindAllScallopSui error:', msg);
      return { error: msg };
    }
  }

  // ─── Queries ────────────────────────────────────────────────────────

  @callable()
  async getStatus(): Promise<TreasuryAgentsState> {
    return this.state;
  }

  // ─── Quest Fill — Hunter registers name for recipient, then strikes ──

  /** Fill a Quest Prism — swap SUI→USDC→NS, send NS tokens to recipient.
   *  Domain never touches the server. Client registers locally with the NS it receives. */
  async fillQuestBounty(bountyId: string): Promise<{ status: string; digest?: string; strikeDigest?: string; error?: string }> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { status: 'error', error: 'No ultron key' };

    const bounties = ((this.state as any).quest_bounties ?? []) as Array<Record<string, any>>;
    const idx = bounties.findIndex(b => b.id === bountyId);
    if (idx === -1) return { status: 'error', error: 'Bounty not found' };
    const bounty = bounties[idx];
    if (bounty.status !== 'open') return { status: bounty.status, digest: bounty.digest };

    const recipient = bounty.recipient;
    if (!recipient) return { status: 'error', error: 'Missing recipient' };

    // Mark in-progress
    bounties[idx] = { ...bounty, status: 'filling' };
    this.setState({ ...this.state, quest_bounties: bounties } as any);

    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

      // Check ultron's balances to pick best route
      const balGql = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: `{ address(address: "${ultronAddr}") { balances { nodes { coinType { repr } totalBalance } } } }` }),
      });
      const balData = await balGql.json() as any;
      const bals: Record<string, bigint> = {};
      for (const n of (balData?.data?.address?.balances?.nodes ?? [])) {
        bals[n.coinType.repr] = BigInt(n.totalBalance);
      }
      const suiBal = bals[SUI_TYPE] ?? 0n;
      const usdcBal = bals[USDC_TYPE] ?? 0n;

      // Sibyl oracle
      const suiPrice = await this._fetchSuiPrice();
      if (!suiPrice) throw new Error('Sibyl could not determine SUI price');
      const fundingUsd = Math.min(bounty.amount || 7.50, 9.50);

      // Pick route: USDC-direct (if enough), SUI→USDC (if enough SUI), or fail with helpful msg
      const usdcNeeded = BigInt(Math.ceil(fundingUsd * 1e6)); // USDC has 6 decimals
      const suiNeeded = BigInt(Math.ceil((fundingUsd / suiPrice) * 1e9));
      const minSuiForGas = 50_000_000n; // 0.05 SUI for gas

      const hasUsdc = usdcBal >= usdcNeeded;
      const hasSui = suiBal >= suiNeeded + minSuiForGas;

      // Also check IKA — can swap via Cetus aggregator for extra SUI
      const ikaBal = bals['0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA'] ?? 0n;

      if (!hasUsdc && !hasSui) {
        // Tell the user what's needed
        const suiUsd = Number(suiBal) / 1e9 * suiPrice;
        const usdcUsd = Number(usdcBal) / 1e6;
        const ikaUsd = Number(ikaBal) / 1e9 * 0.003;
        const totalUsd = suiUsd + usdcUsd + ikaUsd;
        const shortfall = fundingUsd - totalUsd;

        throw new Error(
          `Cache has $${totalUsd.toFixed(2)}, need $${fundingUsd.toFixed(2)} (short $${shortfall.toFixed(2)}). ` +
          `Send ${Math.ceil(shortfall / suiPrice * 1.1)} SUI or ${Math.ceil(shortfall)} USDC to ${ultronAddr.slice(0, 10)}…`
        );
      }

      const tx = new Transaction();
      tx.setSender(ultronAddr);
      let nsCoin: any;
      const changeCoins: any[] = [];

      if (hasUsdc) {
        // Route: USDC → NS directly (cheapest, no SUI→USDC swap needed)
        console.log(`[TreasuryAgents] Quest fill: USDC-direct route ($${(Number(usdcBal) / 1e6).toFixed(2)} USDC available)`);
        // Race all RPCs for coin objects
        const coinData = await raceJsonRpc<{ data: Array<{ coinObjectId: string; version: string; digest: string }> }>(
          'suix_getCoins', [ultronAddr, USDC_TYPE],
        );
        const usdcCoinRefs = (coinData?.data ?? []).map(c => ({
          objectId: c.coinObjectId, version: String(c.version), digest: c.digest,
        }));
        if (usdcCoinRefs.length === 0) throw new Error('No USDC coins found');

        const usdcCoin = tx.objectRef(usdcCoinRefs[0]);
        if (usdcCoinRefs.length > 1) tx.mergeCoins(usdcCoin, usdcCoinRefs.slice(1).map((r: any) => tx.objectRef(r)));
        const [usdcForSwap] = tx.splitCoins(usdcCoin, [tx.pure.u64(usdcNeeded)]);

        const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [TreasuryAgents.DB_DEEP_TYPE] });
        const [nsOut, usdcSwapChange, deepChange] = tx.moveCall({
          target: `${TreasuryAgents.DB_PACKAGE}::pool::swap_exact_quote_for_base`,
          typeArguments: [TreasuryAgents.NS_TYPE, TreasuryAgents.USDC_TYPE],
          arguments: [
            tx.sharedObjectRef({ objectId: TreasuryAgents.DB_NS_USDC_POOL, initialSharedVersion: TreasuryAgents.DB_NS_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
            usdcForSwap, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
          ],
        });
        nsCoin = nsOut;
        changeCoins.push(usdcCoin, usdcSwapChange, deepChange);
      } else {
        // Route: SUI → USDC → NS
        console.log(`[TreasuryAgents] Quest fill: SUI route (${(Number(suiBal) / 1e9).toFixed(2)} SUI available)`);
        const [suiPayment] = tx.splitCoins(tx.gas, [tx.pure.u64(suiNeeded)]);
        const [zeroDEEP1] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [TreasuryAgents.DB_DEEP_TYPE] });
        const [suiChange, usdcOut, deepChange1] = tx.moveCall({
          target: `${TreasuryAgents.DB_PACKAGE}::pool::swap_exact_base_for_quote`,
          typeArguments: [SUI_TYPE, TreasuryAgents.USDC_TYPE],
          arguments: [
            tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: 389750322, mutable: true }),
            suiPayment, zeroDEEP1, tx.pure.u64(0), tx.object.clock(),
          ],
        });
        const [zeroDEEP2] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [TreasuryAgents.DB_DEEP_TYPE] });
        const [nsOut, usdcChange, deepChange2] = tx.moveCall({
          target: `${TreasuryAgents.DB_PACKAGE}::pool::swap_exact_quote_for_base`,
          typeArguments: [TreasuryAgents.NS_TYPE, TreasuryAgents.USDC_TYPE],
          arguments: [
            tx.sharedObjectRef({ objectId: TreasuryAgents.DB_NS_USDC_POOL, initialSharedVersion: TreasuryAgents.DB_NS_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
            usdcOut, zeroDEEP2, tx.pure.u64(0), tx.object.clock(),
          ],
        });
        nsCoin = nsOut;
        changeCoins.push(suiChange, usdcChange, deepChange1, deepChange2);
      }

      // Send NS tokens to recipient — domain never leaves client
      tx.transferObjects([nsCoin], tx.pure.address(normalizeSuiAddress(recipient)));
      if (changeCoins.length > 0) tx.transferObjects(changeCoins, tx.pure.address(ultronAddr));

      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);
      console.log(`[TreasuryAgents] Quest filled: NS sent to ${recipient.slice(0, 10)}…, digest: ${digest}`);

      // Mark bounty as filled + cancel all siblings with same commitment
      const updated = [...((this.state as any).quest_bounties ?? [])] as Array<Record<string, any>>;
      const uIdx = updated.findIndex(b => b.id === bountyId);
      if (uIdx !== -1) {
        const commitment = updated[uIdx].commitment;
        updated[uIdx] = { ...updated[uIdx], status: 'filled', digest, filledAt: Date.now() };
        // Cancel siblings — same commitment, different ID, still open
        for (let i = 0; i < updated.length; i++) {
          if (updated[i].commitment === commitment && updated[i].id !== bountyId && updated[i].status === 'open') {
            updated[i] = { ...updated[i], status: 'cancelled', error: 'sibling filled' };
          }
        }
        this.setState({ ...this.state, quest_bounties: updated } as any);
      }

      // Submit pre-signed registration tx if available — auto-registers the name
      let regDigest: string | undefined;
      let regError: string | undefined;
      if (bounty.preSignedTx && bounty.preSignedSig) {
        try {
          const txBytes = Uint8Array.from(atob(bounty.preSignedTx), c => c.charCodeAt(0));
          regDigest = await this._submitTx(txBytes, bounty.preSignedSig);
          console.log(`[TreasuryAgents] Auto-registered name for ${recipient.slice(0, 10)}…: ${regDigest}`);
        } catch (regErr) {
          regError = regErr instanceof Error ? regErr.message : String(regErr);
          console.error(`[TreasuryAgents] Pre-signed registration failed (will retry in _retryStrandedRegistrations):`, regError);
        }
      }

      // Persist regDigest / regError on the bounty so the
      // reconciler can find + retry stranded fills.
      const postSwap = [...((this.state as any).quest_bounties ?? [])] as Array<Record<string, any>>;
      const pIdx = postSwap.findIndex(b => b.id === bountyId);
      if (pIdx !== -1) {
        postSwap[pIdx] = {
          ...postSwap[pIdx],
          regDigest,
          regError,
          regAttempts: (postSwap[pIdx].regAttempts ?? 0) + 1,
          regLastAttemptMs: Date.now(),
        };
        this.setState({ ...this.state, quest_bounties: postSwap } as any);
      }

      return { status: 'filled', digest, regDigest };
    } catch (err) {
      const errStr = err instanceof Error ? err.message : String(err);
      console.error(`[TreasuryAgents] Quest fill error:`, errStr);

      // Mark bounty as failed (can retry)
      const updated = [...((this.state as any).quest_bounties ?? [])] as Array<Record<string, any>>;
      const uIdx = updated.findIndex(b => b.id === bountyId);
      if (uIdx !== -1) {
        updated[uIdx] = { ...updated[uIdx], status: 'open', error: errStr };
        this.setState({ ...this.state, quest_bounties: updated } as any);
      }

      return { status: 'error', error: errStr };
    }
  }

  /** Rhydon Lv.35 (#74) — run the IOU expiry sweeper on the
   *  treasury alarm path, throttled to every 5 minutes so _tick
   *  firing at high cadence doesn't thrash GraphQL. Redundant
   *  with the `*\/10 * * * *` cron tick declared in wrangler.jsonc
   *  — whichever fires first wins; the sweeper is idempotent so
   *  double-runs are free. Gives us secondary liveness if the
   *  cron misses a tick.
   *
   *  Imports the shared `sweepExpiredIous` from `../iou-sweeper.js`
   *  dynamically so the worker doesn't pull the sweeper's
   *  dependencies at cold start.
   */
  private async _sweepExpiredIous(): Promise<void> {
    const IOU_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
    const now = Date.now();
    const last = (this.state as any).last_iou_sweep_ms as number | undefined;
    if (last && now - last < IOU_SWEEP_INTERVAL_MS) return;
    // Update the cursor BEFORE running so a hang can't lock us into
    // a busy-loop retry — failures still count against the throttle.
    this.setState({ ...this.state, last_iou_sweep_ms: now } as any);
    try {
      const { sweepExpiredIous } = await import('../iou-sweeper.js');
      const result = await sweepExpiredIous(this.env as unknown as { SHADE_KEEPER_PRIVATE_KEY?: string });
      console.log(`[treasury] iou-sweep: ${JSON.stringify(result)}`);
    } catch (err) {
      console.error('[treasury] iou-sweep threw:', err instanceof Error ? err.message : err);
    }
  }

  /** Retry pre-signed registrations that failed during quest fill.
   *
   * A quest fill is 2 steps: (1) swap payment coin → NS and transfer
   * to the user, (2) submit the user's pre-signed registration tx
   * that consumes the NS + mints the name. If step 2 fails (network
   * flake, rpc rejection, gas coin stale) the NS is stranded in the
   * user's wallet and the name never gets registered.
   *
   * This walks every filled bounty with a missing regDigest, retries
   * the stored pre-signed tx up to 5 times total, then marks the
   * bounty abandoned. Once abandoned, the UI surfaces an "NS dust →
   * cache" affordance to the user (their NS is their own to sweep;
   * ultron can't pull it back without a fresh signature).
   */
  private async _retryStrandedRegistrations(): Promise<void> {
    const bounties = ((this.state as any).quest_bounties ?? []) as Array<Record<string, any>>;
    if (bounties.length === 0) return;

    const MAX_ATTEMPTS = 5;
    const RETRY_COOLDOWN_MS = 60 * 1000; // 1 min between retries
    const now = Date.now();

    const stranded = bounties.filter(b =>
      b.status === 'filled'
      && !b.regDigest
      && !b.regAbandoned
      && b.preSignedTx
      && b.preSignedSig
      && (b.regAttempts ?? 0) < MAX_ATTEMPTS
      && (now - (b.regLastAttemptMs ?? 0)) > RETRY_COOLDOWN_MS,
    );
    if (stranded.length === 0) return;

    const updated = [...bounties];
    for (const b of stranded) {
      try {
        const txBytes = Uint8Array.from(atob(b.preSignedTx), c => c.charCodeAt(0));
        const regDigest = await this._submitTx(txBytes, b.preSignedSig);
        const idx = updated.findIndex(x => x.id === b.id);
        if (idx !== -1) {
          updated[idx] = { ...updated[idx], regDigest, regError: undefined, regLastAttemptMs: now };
          console.log(`[TreasuryAgents] Reconciled stranded reg for bounty ${b.id}: ${regDigest}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const idx = updated.findIndex(x => x.id === b.id);
        if (idx !== -1) {
          const attempts = (updated[idx].regAttempts ?? 0) + 1;
          const abandoned = attempts >= MAX_ATTEMPTS;
          updated[idx] = {
            ...updated[idx],
            regAttempts: attempts,
            regError: msg,
            regLastAttemptMs: now,
            regAbandoned: abandoned || undefined,
          };
          if (abandoned) {
            console.warn(`[TreasuryAgents] Abandoning stranded reg for bounty ${b.id} after ${attempts} attempts: ${msg}`);
          }
        }
      }
    }
    this.setState({ ...this.state, quest_bounties: updated } as any);
  }

  /** Sweep ultron's own NS → USDC. */
  private async _sweepNsToUsdc(): Promise<void> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return;
    const keypair = ultronKeypair(this.env);
    const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());

    // Check if ultron has any NS tokens
    let nsCoins: Array<{ coinObjectId: string; version: string; digest: string; balance: string }> = [];
    try {
      const data = await raceJsonRpc<{ data: typeof nsCoins }>('suix_getCoins', [ultronAddr, TreasuryAgents.NS_TYPE]);
      nsCoins = (data?.data ?? []).filter(c => BigInt(c.balance) > 0n);
    } catch { return; }
    if (nsCoins.length === 0) return;

    const totalNs = nsCoins.reduce((s, c) => s + BigInt(c.balance), 0n);
    if (totalNs < 1_000_000n) return; // ignore dust (<0.001 NS)

    console.log(`[TreasuryAgents] Sweeping ${Number(totalNs) / 1e6} NS → USDC`);

    try {
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
      const tx = new Transaction();
      tx.setSender(ultronAddr);

      // Merge all NS coins
      const nsCoin = tx.objectRef({ objectId: nsCoins[0].coinObjectId, version: String(nsCoins[0].version), digest: nsCoins[0].digest });
      if (nsCoins.length > 1) {
        tx.mergeCoins(nsCoin, nsCoins.slice(1).map(c => tx.objectRef({ objectId: c.coinObjectId, version: String(c.version), digest: c.digest })));
      }

      // NS → USDC via DeepBook
      const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [TreasuryAgents.DB_DEEP_TYPE] });
      const [usdcOut, nsChange, deepChange] = tx.moveCall({
        target: `${TreasuryAgents.DB_PACKAGE}::pool::swap_exact_base_for_quote`,
        typeArguments: [TreasuryAgents.NS_TYPE, TreasuryAgents.USDC_TYPE],
        arguments: [
          tx.sharedObjectRef({ objectId: TreasuryAgents.DB_NS_USDC_POOL, initialSharedVersion: TreasuryAgents.DB_NS_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
          nsCoin, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
        ],
      });

      // Keep USDC, return change to ultron
      tx.transferObjects([usdcOut, nsChange, deepChange], tx.pure.address(ultronAddr));

      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);
      console.log(`[TreasuryAgents] NS swept to USDC: ${digest}, ${Number(totalNs) / 1e6} NS`);
    } catch (err) {
      console.error('[TreasuryAgents] NS sweep failed:', err instanceof Error ? err.message : err);
    }
  }

  /** Retry open Quest bounties every tick — ultron keeps hunting until filled.
   *  Re-checks status before each fill to prevent duplicate fills. */
  private async _retryOpenQuests(): Promise<void> {
    const bounties = ((this.state as any).quest_bounties ?? []) as Array<Record<string, any>>;
    const open = bounties.filter(b => b.status === 'open');
    if (open.length === 0) return;
    const now = Date.now();

    // Only fill ONE bounty per tick — prevents mass-spending
    for (const b of open) {
      if (now - b.created < 30_000) continue;
      // Re-read status before filling (another tick may have filled it)
      const freshBounties = ((this.state as any).quest_bounties ?? []) as Array<Record<string, any>>;
      const fresh = freshBounties.find(fb => fb.id === b.id);
      if (!fresh || fresh.status !== 'open') continue;
      try {
        await this.fillQuestBounty(b.id);
        return; // one fill per tick — coulson says "stand down, first fill worked"
      } catch (err) {
        console.error(`[TreasuryAgents] Quest retry failed for ${b.id}:`, err);
      }
    }
  }

  /** Sibyl price oracle — sources truth from Pyth Hermes (Sibyl's upstream), falls back to Binance */
  private async _fetchSuiPrice(): Promise<number | null> {
    // Primary: Pyth Hermes (Sibyl's data source) — SUI/USD feed
    try {
      const r = await fetch('https://hermes.pyth.network/v2/updates/price/latest?ids[]=0x23d7315113f5b1d3ba7a83604c44b94d79f4fd69af77f804fc7f920a6dc65744', { signal: AbortSignal.timeout(PRICE_FEED_TIMEOUT_MS) });
      const d = await r.json() as { parsed?: Array<{ price?: { price?: string; expo?: number } }> };
      const p = d.parsed?.[0]?.price;
      if (p?.price) return Number(p.price) * Math.pow(10, Number(p.expo ?? 0));
    } catch { /* fallback */ }
    // Fallback: Binance spot
    try {
      const r = await fetch('https://api.binance.com/api/v3/ticker/price?symbol=SUIUSDT', { signal: AbortSignal.timeout(PRICE_FEED_TIMEOUT_MS) });
      const d = await r.json() as { price?: string };
      if (d.price) return parseFloat(d.price);
    } catch { /* exhausted */ }
    return null;
  }

  // ─── Swap pools and routers ──────────────

  private static readonly DB_PACKAGE = '0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497';
  private static readonly DB_DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';
  private static readonly DB_NS_USDC_POOL = '0x0c0fdd4008740d81a8a7d4281322aee71a1b62c449eb5b142656753d89ebc060';
  private static readonly DB_NS_USDC_POOL_INITIAL_SHARED_VERSION = 414947421;
  private static readonly USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
  private static readonly NS_TYPE = '0x5145494a5f5100e645e4b0aa950fa6b68f614e8c59e17bc5ded3495123a79178::ns::NS';
  private static readonly AGG_URL = 'https://aggregator.api.sui-prod.bluefin.io';
  private static readonly AGG_SOURCES = 'deepbook_v3,bluefin,cetus,aftermath,flowx,flowx_v3,kriya,kriya_v3,turbos';
  private static readonly CETUS_GLOBAL_CONFIG = '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f';
  private static readonly BF_PACKAGE = '0xc4049b2d1cc0ee2b19a3c49c3b57ba084533b9e4a5a524e16e1f9b489e'; // bluefin
  private static readonly BF_GLOBAL_CONFIG = '0x0c7fc55fbbcbee2c20eb9dc3cd7a9c8f8fe0b3d7082d5485e54c29e76c656aca';
  private static readonly BF_MIN_SQRT_PRICE = 4295048016n;
  private static readonly BF_MAX_SQRT_PRICE = 79226673515401279992447579055n;

  // ─── Rumble — server-side IKA dWallet provisioning for ultron.sui ───

  /**
   * Rumble for ultron.sui — check/provision all IKA dWallets using the ultron keypair.
   *
   * Queries existing DWalletCap objects owned by ultron, extracts public outputs,
   * and derives all cross-chain addresses (BTC, ETH, SOL, Base, Polygon, etc.).
   *
   * DKG LIMITATION: The DKG provisioning flow requires:
   *   1. gRPC transport (SuiGrpcClient) — blocked in Cloudflare Workers (no HTTP/2 streaming)
   *   2. IKA SDK WASM (prepareDKGAsync, UserShareEncryptionKeys) — not available in Workers
   * Therefore, if dWallets are missing, this method returns a clear error.
   * DKG must be triggered from the browser (client-side rumble) or a non-CF server.
   *
   * Once dWallets exist, this method works fully in Workers (JSON-RPC + pure-JS crypto).
   */
  @callable()
  async rumbleUltron(params?: { callerAddress?: string }): Promise<{
    ultronAddress: string;
    btcAddress: string;
    ethAddress: string;
    solAddress: string;
    addresses: Array<{ chain: string; name: string; address: string }>;
    dwalletCaps: string[];
    needsDkg: { secp256k1: boolean; ed25519: boolean };
    error?: string;
  }> {
    const authErr = this.requireUltronCaller(params?.callerAddress); if (authErr) return {
      ultronAddress: '', btcAddress: '', ethAddress: '', solAddress: '',
      addresses: [], dwalletCaps: [],
      needsDkg: { secp256k1: true, ed25519: true },
      error: authErr,
    };
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) {
      return {
        ultronAddress: '', btcAddress: '', ethAddress: '', solAddress: '',
        addresses: [], dwalletCaps: [],
        needsDkg: { secp256k1: true, ed25519: true },
        error: 'SHADE_KEEPER_PRIVATE_KEY not set',
      };
    }

    const keypair = ultronKeypair(this.env);
    const ultronAddress = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
    console.log(`[TreasuryAgents:rumble] Ultron: ${ultronAddress}`);

    // Query all DWalletCap objects owned by ultron via JSON-RPC
    const DWALLET_CAP_TYPE = '0xdd24c62739923fbf582f49ef190b4a007f981ca6eb209ca94f3a8eaf7c611317::coordinator_inner::DWalletCap';

    let caps: Array<{ objectId: string; dwalletId: string }> = [];
    try {
      const owned = await raceJsonRpc<any>('suix_getOwnedObjects', [
        ultronAddress,
        { StructType: DWALLET_CAP_TYPE },
        null, // cursor
        10,   // limit
        { showContent: true },
      ]);
      for (const entry of (owned?.data ?? [])) {
        const cap = entry?.data;
        if (!cap) continue;
        const dwalletId = cap.content?.fields?.dwallet_id ?? '';
        if (dwalletId) {
          caps.push({ objectId: cap.objectId, dwalletId });
        }
      }
    } catch (err) {
      console.error('[TreasuryAgents:rumble] Failed to query DWalletCaps:', err);
      return {
        ultronAddress, btcAddress: '', ethAddress: '', solAddress: '',
        addresses: [], dwalletCaps: [],
        needsDkg: { secp256k1: true, ed25519: true },
        error: `Failed to query DWalletCaps: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    console.log(`[TreasuryAgents:rumble] Found ${caps.length} DWalletCap(s)`);

    // Fetch each dWallet object to get public_output for address derivation
    let btcAddress = '';
    let ethAddress = '';
    let solAddress = '';
    const addresses: Array<{ chain: string; name: string; address: string }> = [];
    const dwalletCaps: string[] = caps.map(c => c.objectId);
    let hasSecp256k1 = false;
    let hasEd25519 = false;

    for (const cap of caps) {
      try {
        const dw = await raceJsonRpc<any>('sui_getObject', [
          cap.dwalletId,
          { showContent: true },
        ]);
        const state = dw?.data?.content?.fields?.state?.fields;
        const publicOutput = state?.public_output;
        if (!publicOutput || !Array.isArray(publicOutput)) {
          console.warn(`[TreasuryAgents:rumble] No public_output for dWallet ${cap.dwalletId}`);
          continue;
        }

        const output = new Uint8Array(publicOutput);

        // Try secp256k1 derivation (33-byte compressed pubkey)
        try {
          const rawPubkey = this._extractSecp256k1Pubkey(output);
          if (rawPubkey) {
            hasSecp256k1 = true;
            const secp256k1Chains = chainsForCurve(IkaCurve.SECP256K1);
            for (const chain of secp256k1Chains) {
              try {
                const addr = chain.deriveAddress(rawPubkey);
                addresses.push({ chain: chain.caipId, name: chain.name, address: addr });
                if (chain.name === 'Bitcoin' && !btcAddress) btcAddress = addr;
                if (chain.name === 'Ethereum' && !ethAddress) ethAddress = addr;
              } catch { /* derivation not implemented for this chain */ }
            }
          }
        } catch {
          // Not secp256k1 — try ed25519
          try {
            const rawPubkey = this._extractEd25519Pubkey(output);
            if (rawPubkey) {
              hasEd25519 = true;
              const addr = deriveAddress('solana', rawPubkey);
              if (!solAddress) solAddress = addr;
              addresses.push({ chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', name: 'Solana', address: addr });
            }
          } catch (e) {
            console.warn(`[TreasuryAgents:rumble] Could not derive addresses for dWallet ${cap.dwalletId}:`, e);
          }
        }
      } catch (err) {
        console.warn(`[TreasuryAgents:rumble] Failed to fetch dWallet ${cap.dwalletId}:`, err);
      }
    }

    const needsDkg = {
      secp256k1: !hasSecp256k1,
      ed25519: !hasEd25519,
    };

    if (needsDkg.secp256k1 || needsDkg.ed25519) {
      // TODO: DKG provisioning requires gRPC (SuiGrpcClient) + IKA SDK WASM,
      // neither of which work in Cloudflare Workers.
      // - gRPC: CF Workers lack HTTP/2 bidirectional streaming (see https://github.com/cloudflare/workerd/issues/6455)
      // - WASM: IKA SDK's prepareDKGAsync / UserShareEncryptionKeys are browser-only WASM modules
      //
      // Ultron already has 148.94 IKA tokens, so the SUI→IKA swap is not needed.
      // DKG only requires IKA tokens as payment + SUI for gas.
      //
      // Workaround options:
      //   1. Trigger DKG from the browser using the existing client-side `rumble()` function
      //   2. Run DKG on a non-CF server (e.g., a VPS with Node.js + gRPC support)
      //   3. Use `ika-provision.ts` from a local script with the ultron key
      //
      // Once dWallets are provisioned, this method will detect them and derive all addresses.
      const missing = [
        needsDkg.secp256k1 ? 'secp256k1 (BTC/ETH)' : '',
        needsDkg.ed25519 ? 'ed25519 (SOL)' : '',
      ].filter(Boolean).join(', ');
      console.warn(`[TreasuryAgents:rumble] Missing dWallets: ${missing} — DKG blocked in Workers (no gRPC/WASM)`);
    }

    console.log(`[TreasuryAgents:rumble] Result: BTC=${btcAddress || 'none'}, ETH=${ethAddress || 'none'}, SOL=${solAddress || 'none'}, caps=${dwalletCaps.length}`);
    return {
      ultronAddress,
      btcAddress,
      ethAddress,
      solAddress,
      addresses,
      dwalletCaps,
      needsDkg,
    };
  }

  /**
   * Pre-Rumble for a newly registered SuiNS name.
   * Writes ultron's chain addresses to the Roster under the user's name.
   * Custodial until the user Rumbles themselves (then their own addresses overwrite).
   */
  @callable()
  async preRumbleForName(params: { name: string; userAddress?: string; source?: string; geo?: { lat?: number; lon?: number; city?: string; country?: string }; callerAddress?: string }): Promise<{ digest?: string; error?: string }> {
    const authErr = this.requireUltronCaller(params?.callerAddress); if (authErr) return { error: authErr };
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'No ultron key' };
    const { name, source } = params;
    if (!name) return { error: 'Missing name' };

    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const userAddress = params.userAddress || ultronAddr; // default to ultron for pre-trade provisioning
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

      // Get ultron's chain addresses (cached from last rumble)
      const status = await this.rumbleUltron();
      if (!status.btcAddress && !status.solAddress) return { error: 'Ultron has no dWallet addresses' };

      const bare = name.replace(/\.sui$/i, '').toLowerCase();
      const bareBytes = new TextEncoder().encode(bare);
      const { keccak_256 } = await import('@noble/hashes/sha3.js');
      const nh = Array.from(keccak_256(bareBytes));

      // Build chains array: user's sui address + ultron's cross-chain addresses
      const chainKeys: string[] = ['sui'];
      const chainVals: string[] = [normalizeSuiAddress(userAddress)];
      if (status.btcAddress) { chainKeys.push('btc'); chainVals.push(status.btcAddress); }
      if (status.ethAddress) { chainKeys.push('eth'); chainVals.push(status.ethAddress); }
      if (status.solAddress) { chainKeys.push('sol'); chainVals.push(status.solAddress); }

      const ROSTER_PKG = '0x7bf4438feaf953e94b98dfc2aab0cf1aaad2250ee4e0fe87c9cc251965987de8';
      const ROSTER_OBJ = '0x30b45c51a34b20b5ab99e8c493a82c332e9502e5f4380d1be6cc79e712eaab1d';

      const tx = new Transaction();
      tx.setSender(ultronAddr);
      tx.moveCall({
        package: ROSTER_PKG,
        module: 'roster',
        function: 'set_identity',
        arguments: [
          tx.object(ROSTER_OBJ),
          tx.pure.string(bare),
          tx.pure.vector('u8', nh),
          tx.pure.vector('string', chainKeys),
          tx.pure.vector('string', chainVals),
          tx.pure.vector('address', status.dwalletCaps.map(c => normalizeSuiAddress(c))),
          tx.object('0x6'),
        ],
      });

      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);
      console.log(`[TreasuryAgents] Pre-Rumbled for ${bare}.sui: ${digest}${source ? ` (${source})` : ''}`);

      // ── Squid counter — track per-chain + geo ──────────────────────────
      const squids: SquidStats = this.state.squids ?? { total: 0, by_chain: { sui: 0, btc: 0, eth: 0, sol: 0 }, geo: [] };
      squids.total++;
      squids.by_chain.sui++;
      if (chainKeys.includes('btc')) squids.by_chain.btc++;
      if (chainKeys.includes('eth')) squids.by_chain.eth++;
      if (chainKeys.includes('sol')) squids.by_chain.sol++;
      const geoEntry: SquidGeo = {
        name: bare,
        chains: [...chainKeys],
        source: source || 'register',
        ...(params.geo?.lat != null ? { lat: params.geo.lat } : {}),
        ...(params.geo?.lon != null ? { lon: params.geo.lon } : {}),
        ...(params.geo?.city ? { city: params.geo.city } : {}),
        ...(params.geo?.country ? { country: params.geo.country } : {}),
        ts: Date.now(),
      };
      squids.geo = [...squids.geo.slice(-499), geoEntry]; // keep last 500
      this.setState({ ...this.state, squids });

      // Attest to Walrus — permanent proof of pre-rumble
      let blobId = '';
      try {
        const attestation = {
          type: 'pre-rumble',
          name: bare,
          userAddress: normalizeSuiAddress(userAddress),
          custodian: ultronAddr,
          chains: Object.fromEntries(chainKeys.map((k, i) => [k, chainVals[i]])),
          dwalletCaps: status.dwalletCaps,
          rosterDigest: digest,
          ...(source ? { source } : {}),
          ts: Date.now(),
        };
        const walrusRes = await fetch('https://publisher.walrus.site/v1/store', {
          method: 'PUT',
          body: JSON.stringify(attestation),
        });
        const walrusData = await walrusRes.json() as any;
        blobId = walrusData?.newlyCreated?.blobObject?.blobId || walrusData?.alreadyCertified?.blobId || '';
        if (blobId) console.log(`[TreasuryAgents] Pre-Rumble attested to Walrus: ${blobId}`);
      } catch (e) { console.warn('[TreasuryAgents] Walrus attestation failed:', e); }

      // Send welcome Thunder to the new name — announces their chain addresses.
      // Short-hash format matching makeThunderGroupId (first 14 hex × 2 sorted).
      try {
        const welcomeMsg = `\ud83e\udd91 Rumble squids provisioned! btc@${bare} eth@${bare} sol@${bare} — your chain addresses are live. Rumble yourself to take full custody.`;
        const _a = ultronAddr.toLowerCase().replace(/^0x/, '').slice(0, 14);
        const _b = normalizeSuiAddress(userAddress).toLowerCase().replace(/^0x/, '').slice(0, 14);
        const groupId = `t-${[_a, _b].sort().join('')}`;
        await fetch(`https://passki.xyz/api/timestream/${encodeURIComponent(groupId)}/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            groupId,
            encryptedText: btoa(welcomeMsg),
            nonce: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12)))),
            keyVersion: '0',
            senderAddress: ultronAddr,
          }),
        });
        console.log(`[TreasuryAgents] Welcome Thunder sent to ${bare}.sui via Timestream`);
      } catch (e) { console.warn('[TreasuryAgents] Welcome Thunder failed:', e); }

      return { digest, blobId };
    } catch (err) {
      const errStr = err instanceof Error ? err.stack || err.message : String(err);
      console.error('[TreasuryAgents] preRumbleForName error:', errStr);
      return { error: errStr };
    }
  }

  /**
   * Extract 33-byte compressed secp256k1 public key from dWallet public output.
   * Format: [version, 33, 02/03, ...32 bytes]
   */
  private _extractSecp256k1Pubkey(publicOutput: Uint8Array): Uint8Array | null {
    if (publicOutput.length >= 35 && (publicOutput[2] === 2 || publicOutput[2] === 3) && publicOutput[1] === 33) {
      return publicOutput.slice(2, 35);
    }
    return null;
  }

  /**
   * Extract 32-byte ed25519 public key from dWallet public output.
   * Format: [version, 32, ...32 bytes]
   */
  private _extractEd25519Pubkey(publicOutput: Uint8Array): Uint8Array | null {
    if (publicOutput.length >= 34 && publicOutput[1] === 32) {
      return publicOutput.slice(2, 34);
    }
    return null;
  }

  // ─── Infer: Build Trade TX for buyer ──────────────────────────────
  //
  // Server-side TX builder that reads REAL coin objects and builds the
  // correct payment route. No stale client cache. No guessing.

  private async _buildTradeForBuyer(params: {
    buyer: string; nftTokenId: string; priceMist: string; route: string;
    suiBal: string; usdcBal: string;
    suiPriceUsd?: number;
  }): Promise<{ txBase64?: string; description?: string; error?: string }> {
    const { buyer, nftTokenId, priceMist, route } = params;
    const buyerAddr = normalizeSuiAddress(buyer);
    const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

    const listingPriceMist = BigInt(priceMist);
    // Tradeport charges the buyer a 3% fee on top of the listing price
    // (Store.fee_bps = 300). Split-only-listing-price aborts the buy with
    // code 4 (EInsufficientPayment).
    const price = (listingPriceMist * 10300n) / 10000n;
    const totalNeeded = price;

    const TRADEPORT_V1_PKG = '0xff2251ea99230ed1cbe3a347a209352711c6723fcdcd9286e16636e65bb55cab';
    const TRADEPORT_V1_STORE = '0xf96f9363ac5a64c058bf7140723226804d74c0dab2dd27516fb441a180cd763b';
    const TRADEPORT_V2_PKG = '0xb42dbb7413b79394e1a0175af6ae22b69a5c7cc5df259cd78072b6818217c027';
    const TRADEPORT_V2_STORE = '0x47cba0b6309a12ce39f9306e28b899ed4b3698bce4f4911fd0c58ff2329a2ff6';
    const SUINS_REG_TYPE = '0xd22b24490e0bae52676651b4f56660a5ff8022a2576e0089f79b3c88d44e08f0::suins_registration::SuinsRegistration';

    // Helper: add Tradeport buy call + destroy_zero to a transaction
    const addTradeportBuy = (t: Transaction, listingOrNftId: string, coin: any, v2 = false) => {
      const pkg = v2 ? TRADEPORT_V2_PKG : TRADEPORT_V1_PKG;
      const store = v2 ? TRADEPORT_V2_STORE : TRADEPORT_V1_STORE;
      const fn = v2 ? 'listings::buy' : 'tradeport_listings::buy_listing_without_transfer_policy';
      t.moveCall({
        target: `${pkg}::${fn}`,
        typeArguments: [SUINS_REG_TYPE],
        arguments: [
          t.sharedObjectRef({ objectId: store, initialSharedVersion: 3377344, mutable: true }),
          t.pure.id(listingOrNftId), coin,
        ],
      });
      // buy consumes the entire coin — destroy zero remainder
      t.moveCall({ target: '0x2::coin::destroy_zero', typeArguments: [SUI_TYPE], arguments: [coin] });
    };
    const DB_PKG = '0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497';
    const DB_SUI_USDC = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';
    const DB_SUI_USDC_ISV = 389750322;
    const DB_DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';

    // Resolve the listing object AND its Tradeport version.
    // V1 `buy_listing_without_transfer_policy` keys the store by NFT ID,
    // V2 `listings::buy` keys by Listing object ID. Using the wrong key aborts
    // in `dynamic_field::borrow_child_object` (code 1, EFieldDoesNotExist).
    let listingObjectId: string | null = null;
    let isV2 = false;
    try {
      const gqlRes = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `{ object(address: "${nftTokenId}") { owner { ... on ObjectOwner { address { address asObject { owner { ... on ObjectOwner { address { address } } } } } } } } }`,
        }),
      });
      type R = { data?: { object?: { owner?: { address?: { asObject?: { owner?: { address?: { address?: string } } } } } } } };
      const gqlJson = await gqlRes.json() as R;
      listingObjectId = gqlJson?.data?.object?.owner?.address?.asObject?.owner?.address?.address ?? null;
    } catch {}
    if (listingObjectId) {
      try {
        const typeRes = await fetch('https://sui-rpc.publicnode.com', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sui_getObject', params: [listingObjectId, { showType: true }] }),
        });
        const typeJson = await typeRes.json() as { result?: { data?: { type?: string } } };
        const t = typeJson?.result?.data?.type ?? '';
        if (t.startsWith(TRADEPORT_V2_PKG)) isV2 = true;
      } catch {}
    }
    const buyId = isV2 ? (listingObjectId ?? nftTokenId) : nftTokenId;

    const tx = new Transaction();
    tx.setSender(buyerAddr);

    // ── Fetch real SUI coins ──
    const suiCoinsRes = await raceJsonRpc<{ data: Array<{ coinObjectId: string; version: string; digest: string; balance: string }> }>(
      'suix_getCoins', [buyerAddr, SUI_TYPE],
    );
    const suiCoins = (suiCoinsRes?.data ?? []).filter(c => BigInt(c.balance) > 0n);
    const realSuiBal = suiCoins.reduce((s, c) => s + BigInt(c.balance), 0n);
    const gasBuf = 50_000_000n; // 0.05 SUI gas
    const availSui = realSuiBal > gasBuf ? realSuiBal - gasBuf : 0n;

    // SUI direct if the buyer has enough, regardless of what infer picked.
    if (availSui >= totalNeeded) {
      const t = new Transaction();
      t.setSender(buyerAddr);
      const payment = t.splitCoins(t.gas, [t.pure.u64(totalNeeded.toString())]);
      addTradeportBuy(t, buyId, payment, isV2);
      const txBytes = await t.build({ client: transport as never });
      return { txBase64: uint8ToBase64(txBytes), description: `Buy via SUI direct (${Number(totalNeeded) / 1e9} SUI)` };
    }

    if (route === 'usdc-swap') {
      // Need USDC→SUI swap to cover the shortfall. When the
      // buyer already has enough SUI (e.g. from a previous
      // pre-fund), shortfall goes non-positive — floor it at
      // zero so downstream math doesn't produce negative u64s.
      const shortfall = totalNeeded > availSui ? totalNeeded - availSui : 0n;
      // Fetch live SUI price from CoinGecko
      let suiPrice = 0.87;
      try {
        const priceRes = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=sui&vs_currencies=usd');
        const priceData = await priceRes.json() as any;
        suiPrice = priceData?.sui?.usd ?? 0.87;
      } catch {}
      const usdcNeeded = BigInt(Math.ceil((Number(shortfall) / 1e9) * suiPrice * 1.05 * 1e6)); // 5% buffer

      // Fetch real USDC coins
      const usdcCoinsRes = await raceJsonRpc<{ data: Array<{ coinObjectId: string; version: string; digest: string; balance: string }> }>(
        'suix_getCoins', [buyerAddr, USDC_TYPE],
      );
      const usdcCoins = (usdcCoinsRes?.data ?? []).filter(c => BigInt(c.balance) > 0n);
      const realUsdcBal = usdcCoins.reduce((s, c) => s + BigInt(c.balance), 0n);

      if (realUsdcBal < usdcNeeded) {
        return { error: `Not enough SUI or USDC: need ~$${(Number(usdcNeeded) / 1e6).toFixed(2)} USDC, have $${(Number(realUsdcBal) / 1e6).toFixed(2)}` };
      }

      // Merge USDC coins
      const usdcCoin = tx.objectRef({ objectId: usdcCoins[0].coinObjectId, version: String(usdcCoins[0].version), digest: usdcCoins[0].digest });
      if (usdcCoins.length > 1) {
        tx.mergeCoins(usdcCoin, usdcCoins.slice(1).map(c =>
          tx.objectRef({ objectId: c.coinObjectId, version: String(c.version), digest: c.digest }),
        ));
      }

      // Split USDC for swap
      const swapAmount = usdcNeeded < realUsdcBal ? usdcNeeded : realUsdcBal;
      const [usdcForSwap] = tx.splitCoins(usdcCoin, [tx.pure.u64(swapAmount.toString())]);

      // Swap USDC → SUI via DeepBook
      const minSuiOut = shortfall * 95n / 100n; // 5% slippage
      const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
      const dbResult = tx.moveCall({
        target: `${DB_PKG}::pool::swap_exact_quote_for_base`,
        typeArguments: [SUI_TYPE, USDC_TYPE],
        arguments: [
          tx.sharedObjectRef({ objectId: DB_SUI_USDC, initialSharedVersion: DB_SUI_USDC_ISV, mutable: true }),
          usdcForSwap, zeroDEEP, tx.pure.u64(minSuiOut.toString()), tx.object('0x6'),
        ],
      });

      // Merge swapped SUI into gas
      tx.mergeCoins(tx.gas, [dbResult[0]]);
      // Return USDC change + DEEP dust
      tx.transferObjects([dbResult[1], dbResult[2], usdcCoin], tx.pure.address(buyerAddr));

      // Now purchase with gas (has original SUI + swapped SUI)
      const payment = tx.splitCoins(tx.gas, [tx.pure.u64(totalNeeded.toString())]);
      addTradeportBuy(tx, buyId, payment, isV2);

      const txBytes = await tx.build({ client: transport as never });
      return { txBase64: uint8ToBase64(txBytes), description: `USDC→SUI swap + Tradeport buy (${Number(swapAmount) / 1e6} USDC → ${Number(shortfall) / 1e9} SUI)` };
    }

    return { error: `Route "${route}" not supported. SUI: ${Number(realSuiBal) / 1e9}, needed: ${Number(totalNeeded) / 1e9}` };
  }

  /** Swap all USDC→SUI via DeepBook to refill ultron's SUI for cache trades. */
  private async _refillSui(): Promise<{ digest?: string; suiReceived?: string; error?: string }> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'No ultron key' };
    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());

      const coinData = await raceJsonRpc<{ data: Array<{ coinObjectId: string; version: string; digest: string; balance: string }> }>(
        'suix_getCoins', [ultronAddr, USDC_TYPE],
      );
      const usdcCoins = (coinData?.data ?? []).filter(c => BigInt(c.balance) > 0n);
      const totalUsdc = usdcCoins.reduce((s, c) => s + BigInt(c.balance), 0n);
      if (totalUsdc < 1_000_000n) return { error: `Only ${Number(totalUsdc) / 1e6} USDC — not enough to swap` };

      console.log(`[Cache:refill] Swapping ${Number(totalUsdc) / 1e6} USDC → SUI`);

      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
      const tx = new Transaction();
      tx.setSender(ultronAddr);

      // Merge all USDC
      const usdcCoin = tx.objectRef({ objectId: usdcCoins[0].coinObjectId, version: String(usdcCoins[0].version), digest: usdcCoins[0].digest });
      if (usdcCoins.length > 1) {
        tx.mergeCoins(usdcCoin, usdcCoins.slice(1).map(c =>
          tx.objectRef({ objectId: c.coinObjectId, version: String(c.version), digest: c.digest }),
        ));
      }

      // Swap USDC→SUI via DeepBook
      const DB_PKG = '0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497';
      const DB_SUI_USDC = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';
      const DB_DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';

      const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
      const dbResult = tx.moveCall({
        target: `${DB_PKG}::pool::swap_exact_quote_for_base`,
        typeArguments: [SUI_TYPE, USDC_TYPE],
        arguments: [
          tx.sharedObjectRef({ objectId: DB_SUI_USDC, initialSharedVersion: 389750322, mutable: true }),
          usdcCoin, zeroDEEP, tx.pure.u64(0), // min_out = 0 (accept any)
          tx.object('0x6'),
        ],
      });

      // Merge SUI result into gas, return USDC change + DEEP dust
      tx.mergeCoins(tx.gas, [dbResult[0]]);
      tx.transferObjects([dbResult[1], dbResult[2]], tx.pure.address(ultronAddr));

      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);

      console.log(`[Cache:refill] USDC→SUI swap: ${digest}`);
      return { digest, suiReceived: `~${(Number(totalUsdc) / 1e6 / 0.87).toFixed(2)} SUI` };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── Internal ───────────────────────────────────────────────────────

  private async _submitTx(txBytes: Uint8Array, signature: string): Promise<string> {
    const b64 = uint8ToBase64(txBytes);
    const { digest } = await raceExecuteTransaction(b64, [signature]);
    return digest;
  }
}
