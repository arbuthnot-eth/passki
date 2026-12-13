/**
 * TreasuryAgents — Durable Object that autonomously manages iUSD treasury yield.
 *
 * Four agents in one DO, coordinated by alarm ticks:
 *
 *   1. Arb Scanner — NAVI 0% flash loans to arb DeepBook ↔ Cetus ↔ Bluefin price gaps
 *   2. Yield Rotator — monitors APYs across NAVI/Scallop, moves capital to highest yield
 *   3. Fee Sweeper — collects SUI from treasury address, deposits into lending
 *   4. Rebalancer — checks reserve allocation drift, rebalances on schedule
 *
 * Single DO instance keyed by "treasury" — there's only one treasury.
 * Signed by ultron.sui — the autonomous agent wallet (SHADE_KEEPER_PRIVATE_KEY).
 */

import { Agent, callable } from 'agents';
// Namespace import: resolved at call time (keeps test stubs of 'agents' linkable).
import * as agentsSdk from 'agents';
import { SuiGraphQLClient } from '@mysten/sui/graphql';
import { Transaction } from '@mysten/sui/transactions';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { ultronKeypair, internalAuthToken, constantTimeEqual } from '../ultron-key.js';
import { stripUntrustedCaller } from '../caller-trust.js';
import { verifyOwnerProof, ownerProofFromHeader } from '../owner-proof.js';
import { normalizeSuiAddress, toBase64 } from '@mysten/sui/utils';
import { raceExecuteTransaction, raceJsonRpc, GQL_URL } from '../rpc.js';
import { createSplMint, mintSplTokens, deriveATA, b58decode, b58encode, type SolanaRpcConfig } from '../solana-spl.js';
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
// DeepBook v3 BalanceManager package (separate from the pool/trade package)
const DB_BM_PACKAGE = '0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809';
// Historical owned BalanceManager on old-Ultron. Confirmed empty on-chain
// 2026-04-17 after Whelm Ultron Squids — `balances.size: 0`. Kept as a
// reference for anyone inspecting old-Ultron's leftover objects; the BM
// itself is an empty shell with `owner` pinned to the old address, so it
// can't be reused under new-Ultron (new caller would fail BM auth checks).
const ULTRON_OWNED_BM = '0x2261d2bad4c716d2f542c9ef3db3a7f2cab9188439dc4d81d5aae402481c4f92';
// iUSD TreasuryCap was DELETED on-chain at version 843442664. Every path
// below that once consumed it is bricked until a fresh cap is minted and
// the module is re-published. See memory/project_iusd_module_state.md.
// Accessing this helper throws so dead paths self-diagnose on first use
// rather than submitting a PTB that aborts against a missing object.
const iusdCapOrThrow = (): string => {
  throw new Error('iUSD TreasuryCap is bricked — deleted on-chain. Mint/burn/redeem is unreachable until the module is re-published. See project_iusd_module_state.md.');
};
const IUSD_TYPE = '0x2c5653668edefe2a782bf755e02bda56149e7b65b56f6245fb75b718941d2ec9::iusd::IUSD';
const SUIAMI_ROSTER_OBJ = '0x30b45c51a34b20b5ab99e8c493a82c332e9502e5f4380d1be6cc79e712eaab1d';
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
const TX_INDEX_WAIT_MS = 3_000;
const CHAIN_PROPAGATION_MS = 1_500;
const FETCH_TIMEOUT_MS = 8_000;
const PRICE_FEED_TIMEOUT_MS = 5_000;
const LONG_FETCH_TIMEOUT_MS = 15_000;

// ─── Cache state: overcollateralization targets ─────────────────────
// IMPORTANT: two distinct constants.
//
// OVERCOLLATERAL_BPS — TypeScript policy target, used by _yieldRotate
// to decide when surplus exists for yield deployment. 110% matches the
// *intended* design.
//
// ONCHAIN_MIN_RATIO_BPS — what the DEPLOYED iUSD v2 Move package actually
// enforces in mint_and_transfer assertion (line 292 of iusd.move). The
// source file was updated to 11000 after deployment, but the bytecode at
// 0x2c5653... still contains the original 15000 (150%). Verified by
// scanning the deployed module bytes for u64 little-endian constants —
// 15000 at offset 1904, no trace of 11000.
//
// Chansey's realizeActivityYield formula MUST use ONCHAIN_MIN_RATIO_BPS
// because the on-chain assertion is the hard safety rail. Using 11000
// for mint math leads to a code-1 abort (EInsufficientCollateral) every
// time. Asked the hard way on the first realize-yield attempt.
const OVERCOLLATERAL_BPS = 11000; // 110% — policy target (TS)
// Chansey v3 (#23) — iUSD v2 package was upgraded from 150% → 110%
// via plankton.sui's UpgradeCap on 2026-04-11. New package address:
// 0x8230189af039da5cabb6fdacfbc1ca993642126d73258e30225f5f94272a1ad2
// The ORIGINAL address (0x2c5653668e...) still works via Sui's
// upgrade dispatch — runtime uses the new bytecode regardless of
// which address the move call references.
const ONCHAIN_MIN_RATIO_BPS = 11000; // 110% — matches deployed bytecode after upgrade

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

interface ShadeOrder {
  id: string;
  domain: string;           // name being Shaded
  holder: string;           // Sui address holding the iUSD
  thresholdUsd: number;     // iUSD balance must stay above this
  graceEndMs: number;       // when grace expires — Shade executes
  commitment: string;       // hash(domain:holder) for privacy
  status: 'active' | 'liquidated' | 'executed' | 'cancelled';
  created: number;
  lastChecked: number;
  deliberation?: string;    // last agent debate result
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

/** Porygon-Z Agility v2 — one inbound iUSD SPL credit detected by the
 *  Helius webhook, resolved to a Sui identity, and staged for a
 *  Sui-side BAM v2 iUSD mint. `status: 'detected'` is the v2 terminal
 *  state; v3 will flip to 'minted' once the real mintIusd call fires. */
interface AgilityInbound {
  sig: string;
  fromSolAddress: string;
  suiAddress: string;
  amountRaw: string;
  mintAddress: string;
  ts: number;
  status: 'detected' | 'minted' | 'failed';
  digest?: string;
  error?: string;
}

interface SquidStats {
  total: number;
  by_chain: { sui: number; btc: number; eth: number; sol: number };
  iusd_minted: number;    // iUSD mints triggered alongside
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
  /** Cursor for the Sui-side USDC watcher: the newest coin digest
   *  seen on a previous tick. Prevents re-processing the same
   *  incoming USDC coin on every poll. Blank on first run → the
   *  first tick establishes a baseline and matches nothing. */
  last_sui_usdc_cursor?: string;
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

// Ultron's IKA-native Solana address (ed25519 DKG output).
// Provisioned 2026-04-13 by rumbleUltron('ed25519'); DWalletCap
// 0x518b96da469cd7e4d1ccb99bcf4767054535ad7d615b6827a79309ecd5e9a3a7
// owned by ultron.sui (0xa84c…b3c3), dwallet
// 0x1a5e6b22b81cd644e15314b451212d9cadb6cd1446c466754760cc5a65ac82a9.
// The legacy address (base58 of the Sui keeper pubkey) is fully
// drained — see Registeel Hyper Beam commit for the sweep.
//
// Every sol@ultron reference in this file uses this constant so
// deposit targets, webhook matchers, and balance lookups resolve
// to the real funds. Signing paths (Kamino deposits, etc.) still
// call Ed25519Keypair.signTransaction and will fail at sig-verify
// time until DO-hosted IKA signing lands (Registeel Iron Defense,
// queued). That's an acceptable regression for now because the
// old address has zero lamports either way.
const ULTRON_SOL_ADDRESS = 'GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW';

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
    squids: { total: 0, by_chain: { sui: 0, btc: 0, eth: 0, sol: 0 }, iusd_minted: 0, geo: [] },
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

  /**
   * Guard for @callable() methods: verify caller provides ultron address.
   * Since only the keeper key holder can derive this address, it proves authorization.
   * All mutating callables that use the keeper key must call this.
   */
  /** The Worker vouched that the original caller presented the admin token. */
  private isAdminRequest(request: Request): boolean {
    return constantTimeEqual(request.headers.get('x-ski-as-admin'), internalAuthToken(this.env));
  }

  /** Admin, or the caller proved control of `holder` (the stored .SKI sign-in proof). */
  private async isHolderOrAdmin(request: Request, holder: string | undefined): Promise<boolean> {
    if (this.isAdminRequest(request)) return true;
    if (!holder) return false;
    return (await verifyOwnerProof(ownerProofFromHeader(request.headers.get('x-ski-owner-proof')), holder)) !== null;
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
    // Read-only endpoints (status, squid-stats, shade-list, deposit-status,
    // deposit-addresses, quest-bounties, kamino-positions) are exempt.
    const readOnlyParams = ['cache-state', 'squid-stats', 'shade-list', 'deposit-status', 'deposit-addresses', 'quest-bounties', 'kamino-positions', 'iusd-sol-mint'];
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

    if ((url.pathname.endsWith('/shade-create') || url.searchParams.has('shade-create')) && request.method === 'POST') {
      try {
        const body = await request.json() as {
          domain: string; holder: string; thresholdUsd: number; graceEndMs: number; commitment: string;
          objectId?: string; depositMist?: string; salt?: string;
        };
        const shades = ((this.state as any).shades ?? []) as ShadeOrder[];
        // Deduplicate by domain+holder
        const existing = shades.findIndex(s => s.domain === body.domain && s.holder === body.holder);
        const shade: ShadeOrder & { objectId?: string; depositMist?: string; salt?: string } = {
          id: crypto.randomUUID(),
          domain: body.domain,
          holder: body.holder,
          thresholdUsd: body.thresholdUsd,
          graceEndMs: body.graceEndMs,
          commitment: body.commitment,
          status: 'active',
          created: Date.now(),
          lastChecked: 0,
          ...(body.objectId ? { objectId: body.objectId } : {}),
          ...(body.depositMist ? { depositMist: body.depositMist } : {}),
          ...(body.salt ? { salt: body.salt } : {}),
        };
        if (existing >= 0) shades[existing] = shade;
        else shades.push(shade);
        this.setState({ ...this.state, shades } as any);
        console.log(`[TreasuryAgents] Shade created: ${body.domain}.sui, threshold: $${body.thresholdUsd}, grace ends: ${new Date(body.graceEndMs).toISOString()}`);
        return new Response(JSON.stringify({ id: shade.id, status: 'active' }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // Shade cancel — user-initiated unshade (on-chain cancel + iUSD recovery)
    if ((url.pathname.endsWith('/shade-cancel') || url.searchParams.has('shade-cancel')) && request.method === 'POST') {
      try {
        const body = await request.json() as { domain: string; holder: string };
        // Only the holder (or an admin) may cancel: domain + holder are public.
        if (!(await this.isHolderOrAdmin(request, body.holder))) {
          return new Response(JSON.stringify({ ok: false, error: 'Unauthorized — sign in as the shade holder' }), { status: 403, headers: { 'content-type': 'application/json' } });
        }
        const shades = ((this.state as any).shades ?? []) as ShadeOrder[];
        const idx = shades.findIndex(s => s.domain === body.domain && s.holder === body.holder && s.status === 'active');
        if (idx < 0) {
          return new Response(JSON.stringify({ ok: false, error: 'No active shade found' }), { headers: { 'content-type': 'application/json' } });
        }
        const shade = shades[idx] as any;
        const objectId = shade.objectId as string | undefined;
        let cancelDigest = '';
        let iusdRecovered = '0';

        // Cancel on-chain if we have the objectId
        if (objectId && this.env.SHADE_KEEPER_PRIVATE_KEY) {
          try {
            const SHADE_V5_PKG = '0x9978db0aa0283b4f9fee41a0b98bff91cfed548693766e2036317f9ee77e3837';
            const keypair = ultronKeypair(this.env);
            const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
            const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

            const tx = new Transaction();
            tx.setSender(ultronAddr);
            tx.moveCall({
              target: `${SHADE_V5_PKG}::shade::cancel_stable`,
              typeArguments: [IUSD_TYPE],
              arguments: [tx.object(objectId)],
            });
            const txBytes = await tx.build({ client: transport as never });
            const sig = await keypair.signTransaction(txBytes);
            cancelDigest = await this._submitTx(txBytes, sig.signature);
            iusdRecovered = shade.depositMist || '0';
            console.log(`[shade-cancel] on-chain cancel ${objectId} → ${cancelDigest}, recovered ${Number(iusdRecovered) / 1e9} iUSD`);
          } catch (e) {
            console.error('[shade-cancel] on-chain cancel failed:', e instanceof Error ? e.message : e);
            // Still mark as cancelled in DO even if on-chain fails
          }
        }

        // BAM mint iUSD SPL on Solana → user's Solana address
        let bamMintSig: string | undefined;
        if (cancelDigest && iusdRecovered !== '0') {
          try {
            const keypair = ultronKeypair(this.env);
            // For now, use ultron's own SOL address as recipient (user claims later)
            // TODO: resolve sol@holder via IKA dWallet / SUIAMI roster
            const solAddr = ULTRON_SOL_ADDRESS;

            const mintAddress = (this.state as any).iusd_sol_mint as string | undefined;
            if (mintAddress) {
              const result = await this.bamMintIusdSol({
                recipientSolAddress: solAddr,
                amount: iusdRecovered,
                callerAddress: this.getUltronAddress(),
              });
              if (result.signature) {
                bamMintSig = result.signature;
                console.log(`[shade-cancel] BAM minted ${Number(iusdRecovered) / 1e9} iUSD SPL on Solana: ${result.signature}`);
              }
            } else {
              console.log('[shade-cancel] No iUSD SOL mint configured — iUSD stays on Sui');
            }
          } catch (e) {
            console.warn('[shade-cancel] BAM mint failed (iUSD stays on Sui):', e instanceof Error ? e.message : e);
          }
        }

        shades[idx].status = 'cancelled';
        shades[idx].deliberation = `user-initiated unshade${cancelDigest ? ` — on-chain cancel ${cancelDigest.slice(0, 10)}…` : ''}${bamMintSig ? ` — BAM minted on Solana ${bamMintSig.slice(0, 10)}…` : ''}`;
        this.setState({ ...this.state, shades } as any);
        console.log(`[TreasuryAgents] Shade ${body.domain}.sui cancelled by ${body.holder.slice(0, 10)}…`);
        return new Response(JSON.stringify({
          ok: true,
          cancelDigest: cancelDigest || undefined,
          iusdRecovered,
          bamMintSig,
        }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // Shade purge-stale — remove all non-active shades for a given holder+domain
    if ((url.pathname.endsWith('/shade-purge-stale') || url.searchParams.has('shade-purge-stale')) && request.method === 'POST') {
      try {
        const body = await request.json() as { domain: string; holder: string };
        if (!body.domain || !body.holder) {
          return new Response(JSON.stringify({ error: 'domain and holder required' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        const shades = ((this.state as any).shades ?? []) as ShadeOrder[];
        const before = shades.length;
        const kept = shades.filter(s => !(s.domain === body.domain && s.holder === body.holder && s.status !== 'active'));
        const purged = before - kept.length;
        this.setState({ ...this.state, shades: kept } as any);
        console.log(`[TreasuryAgents] Shade purge-stale: removed ${purged} non-active entries for ${body.domain}.sui / ${body.holder.slice(0, 10)}…`);
        return new Response(JSON.stringify({ ok: true, purged, remaining: kept.filter(s => s.domain === body.domain && s.holder === body.holder).length }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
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

    // Cancel a StableShadeOrder<iUSD> — ultron signs cancel_stable<T>
    // which refunds the entire deposit (no 10% fee like execute) to
    // the owner. Only valid when called by ultron for an order whose
    // salt is lost (i.e., cannot execute the intended happy path).
    if ((url.pathname.endsWith('/shade-cancel-stable') || url.searchParams.has('shade-cancel-stable')) && request.method === 'POST') {
      try {
        const body = await request.json() as { objectId: string; noForward?: boolean; forwardToAddress?: string };
        if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return new Response(JSON.stringify({ error: 'No keeper key' }), { status: 500, headers: { 'content-type': 'application/json' } });
        const keypair = ultronKeypair(this.env);
        const ultronAddr = normalizeSuiAddress(keypair.toSuiAddress());
        const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

        // Look up initialSharedVersion + verify ownership + coinType.
        const j = await transport.query({
          query: `query($a:SuiAddress!){ object(address:$a){ owner { __typename ... on Shared { initialSharedVersion } } asMoveObject { contents { type { repr } json } } } }`,
          variables: { a: body.objectId },
        });
        const obj = (j.data as any)?.object;
        if (!obj) return new Response(JSON.stringify({ error: `Object ${body.objectId} not found` }), { status: 404, headers: { 'content-type': 'application/json' } });
        const isv = Number(obj?.owner?.initialSharedVersion ?? 0);
        if (!isv) return new Response(JSON.stringify({ error: 'not a shared object' }), { status: 400, headers: { 'content-type': 'application/json' } });
        const typeRepr = obj?.asMoveObject?.contents?.type?.repr ?? '';
        const json = obj?.asMoveObject?.contents?.json ?? {};
        if (!typeRepr.includes('::shade::StableShadeOrder')) return new Response(JSON.stringify({ error: `Not a StableShadeOrder: ${typeRepr}` }), { status: 400, headers: { 'content-type': 'application/json' } });
        if (String(json.owner ?? '').toLowerCase() !== ultronAddr.toLowerCase()) {
          return new Response(JSON.stringify({ error: `Order owner ${json.owner} ≠ ultron ${ultronAddr} — cancel_stable is owner-only` }), { status: 403, headers: { 'content-type': 'application/json' } });
        }
        // Extract T from "...::StableShadeOrder<TYPE>"
        const tMatch = typeRepr.match(/StableShadeOrder<([^>]+)>/);
        const coinType = tMatch?.[1] || IUSD_TYPE;

        // cancel_stable is a Move entry fun that auto-transfers the
        // refunded coin to `ctx.sender()` = ultron. To the user,
        // ultron is infrastructure — the person who "sent" the shade
        // is the holder (brando) who initiated it in the UI, and
        // that's who the iUSD should round-trip back to. Second tx
        // below forwards ultron's refund to the holder address we
        // captured in treasury state at create time.
        const shadesNow = ((this.state as any).shades ?? []) as Array<Record<string, any>>;
        const shadeRow = shadesNow.find((s) => s.objectId === body.objectId);
        const recordedHolder = shadeRow?.holder ? normalizeSuiAddress(String(shadeRow.holder)) : '';
        // ultron owns these orders on-chain, so anyone could ask ultron to
        // cancel one and (via forwardToAddress) take the refund. Now:
        //   - the holder recorded at create time must prove it's them, and
        //     the refund always goes back to that holder;
        //   - choosing another destination, keeping funds on ultron
        //     (noForward), or orders with no recorded holder: admin only.
        const isAdmin = this.isAdminRequest(request);
        if (!isAdmin) {
          const forbidden = (msg: string) => new Response(JSON.stringify({ error: msg }), { status: 403, headers: { 'content-type': 'application/json' } });
          if (!recordedHolder) return forbidden('No recorded holder for this order — admin only');
          if (body.noForward) return forbidden('noForward is admin only');
          if (body.forwardToAddress && normalizeSuiAddress(body.forwardToAddress) !== recordedHolder) return forbidden('Refunds go to the shade holder');
          if (!(await this.isHolderOrAdmin(request, recordedHolder))) return forbidden('Unauthorized — sign in as the shade holder');
        }
        const holderAddr = isAdmin && body.forwardToAddress ? normalizeSuiAddress(body.forwardToAddress) : recordedHolder;
        // Deposit amount: prefer DO state, fall back to the on-chain
        // `deposit` value embedded in the order's contents.json. Without
        // this fallback, legacy orders that lack a state row would skip
        // the forward step (depositMist === 0n).
        const onChainDeposit = (() => {
          const d = json?.deposit;
          try { return d ? BigInt(String(d)) : 0n; } catch { return 0n; }
        })();
        const depositMist = shadeRow?.depositMist ? BigInt(shadeRow.depositMist) : onChainDeposit;

        const SHADE_V5_PKG = '0x9978db0aa0283b4f9fee41a0b98bff91cfed548693766e2036317f9ee77e3837';
        const tx = new Transaction();
        tx.setSender(ultronAddr);
        tx.moveCall({
          target: `${SHADE_V5_PKG}::shade::cancel_stable`,
          typeArguments: [coinType],
          arguments: [
            tx.sharedObjectRef({ objectId: body.objectId, initialSharedVersion: isv, mutable: true }),
          ],
        });
        const txBytes = await tx.build({ client: transport as never });
        const { signature } = await keypair.signTransaction(txBytes);
        const digest = await this._submitTx(txBytes, signature);
        console.log(`[shade-cancel-stable] ${body.objectId.slice(0,10)}… → digest ${digest}`);

        // Second tx: forward the refunded iUSD from ultron to the
        // holder (the user who "sent" the shade in the UI). The
        // whole point of a cancel is the user gets their money
        // back — ultron is just a signer, not the economic owner.
        // Skipped when `noForward: true` is set (e.g. cancel-and-
        // reshade flows where the funds need to stay on ultron so
        // the reshade can reuse them without needing fresh liquidity).
        let forwardDigest = '';
        let forwardedTo = '';
        if (!body.noForward && holderAddr && holderAddr.toLowerCase() !== ultronAddr.toLowerCase() && depositMist > 0n) {
          try {
            // Wait briefly for the fullnode to index the refunded
            // coin before we try to spend it.
            await new Promise((r) => setTimeout(r, 1500));
            const balRes = await transport.query({
              query: `query($a:SuiAddress!,$t:String!){ address(address:$a){ objects(filter:{type:$t}, first:20){ nodes{ address version digest contents { json } } } } }`,
              variables: { a: ultronAddr, t: `0x2::coin::Coin<${coinType}>` },
            });
            const iusdCoins = ((balRes.data as any)?.address?.objects?.nodes ?? [])
              .map((n: any) => ({ objectId: n.address, version: String(n.version), digest: n.digest, balance: BigInt(n.contents?.json?.balance ?? '0') }))
              .filter((c: any) => c.balance > 0n)
              .sort((a: any, b: any) => (a.balance > b.balance ? -1 : 1));
            const total = iusdCoins.reduce((s: bigint, c: any) => s + c.balance, 0n);
            if (total < depositMist) {
              console.warn(`[shade-cancel-stable] ultron has ${total} iUSD, need ${depositMist} to forward to holder — skipping forward`);
            } else {
              const fwdTx = new Transaction();
              fwdTx.setSender(ultronAddr);
              const primary = fwdTx.objectRef({ objectId: iusdCoins[0].objectId, version: iusdCoins[0].version, digest: iusdCoins[0].digest });
              if (iusdCoins.length > 1) {
                fwdTx.mergeCoins(primary, iusdCoins.slice(1).map((c: any) => fwdTx.objectRef({ objectId: c.objectId, version: c.version, digest: c.digest })));
              }
              const [payout] = fwdTx.splitCoins(primary, [fwdTx.pure.u64(depositMist)]);
              fwdTx.transferObjects([payout], fwdTx.pure.address(holderAddr));
              const fwdBytes = await fwdTx.build({ client: transport as never });
              const { signature: fwdSig } = await keypair.signTransaction(fwdBytes);
              forwardDigest = await this._submitTx(fwdBytes, fwdSig);
              forwardedTo = holderAddr;
              console.log(`[shade-cancel-stable] forwarded ${Number(depositMist)/1e9} iUSD → holder ${holderAddr.slice(0,10)}… digest ${forwardDigest}`);
            }
          } catch (e) {
            console.warn('[shade-cancel-stable] forward-to-holder failed:', e instanceof Error ? e.message : e);
          }
        }

        // Prune the shade from state so the deliberation loop stops
        // tracking it.
        const shades = ((this.state as any).shades ?? []).map((s: any) =>
          s.objectId === body.objectId
            ? { ...s, status: 'cancelled', deliberation: `cancel_stable via ${digest.slice(0, 10)}…${forwardDigest ? ` · refunded to holder via ${forwardDigest.slice(0,10)}…` : ''}` }
            : s,
        );
        this.setState({ ...this.state, shades } as any);

        return new Response(JSON.stringify({
          digest,
          forwardDigest: forwardDigest || null,
          refundedTo: forwardedTo || ultronAddr,
          coinType,
          depositMist: depositMist.toString(),
        }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }

    // Reschedule a previously-created stable shade order by pushing
    // its state record into the ShadeExecutorAgent DO. Used to recover
    // orders that were created before the schedule-stable dispatch was
    // wired in the shade-proxy (so their DO entry is either missing or
    // classified as legacy). Requires internal auth — the caller must
    // derive ultron's address from the keeper key.
    if ((url.pathname.endsWith('/shade-reschedule') || url.searchParams.has('shade-reschedule')) && request.method === 'POST') {
      try {
        const body = await request.json() as { objectId: string; initialSharedVersion?: number };
        const shades = ((this.state as any).shades ?? []) as Array<Record<string, any>>;
        const shade = shades.find((s) => s.objectId === body.objectId);
        if (!shade) return new Response(JSON.stringify({ error: `No shade in state for ${body.objectId}` }), { status: 404, headers: { 'content-type': 'application/json' } });
        if (!shade.salt) return new Response(JSON.stringify({ error: `Shade ${body.objectId} has no salt in state — unrecoverable without client-side preimage`, shade }), { status: 410, headers: { 'content-type': 'application/json' } });

        // Look up initialSharedVersion on-chain if not provided.
        let isv = body.initialSharedVersion;
        if (!isv) {
          const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
          const j = await transport.query({
            query: `query($a:SuiAddress!){ object(address:$a){ owner { __typename ... on Shared { initialSharedVersion } } } }`,
            variables: { a: body.objectId },
          });
          isv = Number((j.data as any)?.object?.owner?.initialSharedVersion ?? 0);
        }
        if (!isv) return new Response(JSON.stringify({ error: `Could not resolve initialSharedVersion for ${body.objectId}` }), { status: 500, headers: { 'content-type': 'application/json' } });

        // Push to ShadeExecutorAgent keyed on holder address.
        const shadeStub = this.env.ShadeExecutorAgent?.get(this.env.ShadeExecutorAgent.idFromName(shade.holder));
        if (!shadeStub) return new Response(JSON.stringify({ error: 'ShadeExecutorAgent unavailable' }), { status: 500, headers: { 'content-type': 'application/json' } });
        const scheduleRes = await shadeStub.fetch(new Request('https://shade-do/?schedule-stable', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            objectId: shade.objectId,
            domain: shade.domain,
            executeAfterMs: shade.graceEndMs,
            targetAddress: shade.holder,
            salt: shade.salt,
            ownerAddress: shade.holder,
            depositMist: shade.depositMist || '0',
            initialSharedVersion: isv,
            coinType: IUSD_TYPE,
          }),
        }));
        const text = await scheduleRes.text();
        try { return new Response(text, { status: scheduleRes.status, headers: { 'content-type': 'application/json' } }); }
        catch { return new Response(JSON.stringify({ error: text }), { status: 500, headers: { 'content-type': 'application/json' } }); }
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // Shade list — get active shades for a holder
    if ((url.pathname.endsWith('/shade-list') || url.searchParams.has('shade-list')) && request.method === 'GET') {
      const holder = url.searchParams.get('holder') || '';
      const shades = ((this.state as any).shades ?? []) as ShadeOrder[];
      const filtered = holder ? shades.filter(s => s.holder === holder) : shades.filter(s => s.status === 'active');
      // Redact domain for non-holder queries
      const result = filtered.map(s => ({
        id: s.id,
        domain: holder ? s.domain : undefined,
        commitment: s.commitment,
        thresholdUsd: s.thresholdUsd,
        graceEndMs: s.graceEndMs,
        status: s.status,
        deliberation: s.deliberation,
        objectId: (s as any).objectId,
        depositMist: (s as any).depositMist,
        salt: holder ? (s as any).salt : undefined,
      }));
      return new Response(JSON.stringify({ shades: result }), { headers: { 'content-type': 'application/json' } });
    }

    // Kamino positions — proof of reserves (read-only, no auth)
    if ((url.pathname.endsWith('/kamino-positions') || url.searchParams.has('kamino-positions')) && request.method === 'GET') {
      const positions = ((this.state as any).kamino_positions ?? []) as Array<Record<string, any>>;
      return new Response(JSON.stringify({ positions, count: positions.length }), { headers: { 'content-type': 'application/json' } });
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

    // Initiate — full cycle: SOL watcher + quests + Shade deliberation + NS sweep
    if (url.pathname.endsWith('/initiate') || url.searchParams.has('initiate')) {
      const results: Array<{ id: string; status: string; error?: string }> = [];
      await this._watchSolDeposits();
      await this._deliberateShades();
      await this._sweepNsToIusd();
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
      const shades = ((this.state as any).shades ?? []) as Array<Record<string, any>>;
      return new Response(JSON.stringify({
        initiated: true,
        results,
        shades: shades.map(s => ({ domain: s.domain, status: s.status, deliberation: s.deliberation })),
      }), { headers: { 'content-type': 'application/json' } });
    }

    // Deposit intent — register a Sui address, get a steganographic tag + exact SOL amount.
    // Sub-cent lamports encode the tag so the watcher knows which Sui address to credit.
    //
    // Phase 2 (Porygon2 Lv. 62): tag carries a structured
    //   (route, action, nonce) triple. The body accepts optional
    //   `route`, `action`, `params` fields — defaults to
    //   route=0 (iusd-cache) / action=0 for backward compatibility
    //   with every pre-Phase-2 client.
    if ((url.pathname.endsWith('/deposit-intent') || url.searchParams.has('deposit-intent')) && request.method === 'POST') {
      try {
        if (!this.env.SHADE_KEEPER_PRIVATE_KEY) throw new Error('No keeper key');
        const body = await request.json() as {
          suiAddress: string;
          amountUsd: number;
          route?: number;
          action?: number;
          params?: Record<string, unknown>;
        };
        if (!body.suiAddress || !body.amountUsd) throw new Error('Missing suiAddress or amountUsd');

        const keypair = ultronKeypair(this.env);
        const solAddr = ULTRON_SOL_ADDRESS;

        // Validate route/action against the schema. Default both to
        // 0 so a plain {suiAddress, amountUsd} body still hits the
        // iusd-cache flow that Phase 1 clients rely on.
        const { ROUTES, encodeTag, formatTag, deriveNonceFromAddress, composeAmount, formatAmount } = await import('../subcent-tag.js');
        const route = Math.max(0, Math.min(9, Number(body.route ?? ROUTES.IUSD_CACHE)));
        const action = Math.max(0, Math.min(99, Number(body.action ?? 0)));

        // Derive a base nonce from the address hash so re-requests
        // from the same address yield the same tag. On collision we
        // perturb by +1 up to 9 times (2-digit safety window) before
        // giving up. Width=6 is USDC's hard ceiling; iUSD/SOL encoded
        // amounts lift the same nonce into their wider 8-digit tag
        // at encode time so the match table stays unified.
        const baseNonce = await deriveNonceFromAddress(body.suiAddress, 6);
        const _existingIntents = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
        let tag = 0;
        let finalNonce = baseNonce;
        for (let perturb = 0; perturb < 10; perturb++) {
          const candidateNonce = (baseNonce + perturb) % 1000;
          const candidate = encodeTag({ route, action, nonce: candidateNonce, width: 6 });
          const clash = _existingIntents.some(i =>
            i.status === 'pending'
            && i.tag === candidate
            && i.suiAddress !== body.suiAddress,
          );
          if (!clash) { tag = candidate; finalNonce = candidateNonce; break; }
          if (perturb === 9) {
            throw new Error('Tag space exhausted for this address — retry in a moment');
          }
        }

        // Get SOL price from Sibyl
        let solPrice: number | null = null;
        try {
          // Pyth SOL/USD feed
          const r = await fetch('https://hermes.pyth.network/v2/updates/price/latest?ids[]=0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d', { signal: AbortSignal.timeout(PRICE_FEED_TIMEOUT_MS) });
          const d = await r.json() as { parsed?: Array<{ price?: { price?: string; expo?: number } }> };
          const p = d.parsed?.[0]?.price;
          if (p?.price) solPrice = Number(p.price) * Math.pow(10, Number(p.expo ?? 0));
        } catch {}
        if (!solPrice) {
          try {
            const r = await fetch('https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT', { signal: AbortSignal.timeout(PRICE_FEED_TIMEOUT_MS) });
            const d = await r.json() as { price?: string };
            if (d.price) solPrice = parseFloat(d.price);
          } catch {}
        }
        if (!solPrice) throw new Error('Sibyl could not determine SOL price');

        // SOL lamports: use the SAME 6-digit tag as USDC so both
        // carriers decode to the same intent. Tag lives in the
        // LOWEST 6 lamport positions (10^0 to 10^5 lamports =
        // 1 lamport to 0.0001 SOL). This is "sub-cent" relative
        // to the SOL native unit — a 6-digit tag costs at most
        // 999_999 lamports ≈ 0.001 SOL ≈ $0.08, which is
        // effectively rounding noise on any sane SOL deposit.
        //
        // Can't use composeAmount here because it assumes the
        // carrier unit is worth $1. At $84/SOL, 1 SOL ≠ $1 so
        // composeAmount's "whole units" math would put the tag
        // in positions 10^-1 to 10^-6 SOL = $8.40 to $0.0008,
        // overcharging by dozens of dollars on a $10 deposit.
        const solDecimals = 9;
        const baseLamports = BigInt(Math.floor((body.amountUsd / solPrice) * 10 ** solDecimals));
        const mask = 1_000_000n;                                    // bottom 6 lamport digits
        const baseWhole = (baseLamports / mask) * mask;
        const taggedLamportsBig = baseWhole + BigInt(tag);          // tag in bottom 6 digits
        const taggedLamports = Number(taggedLamportsBig);

        // Store the intent — carries route/action/params alongside
        // the Phase 1 fields so the match dispatch can route.
        const intents = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
        const existing = intents.findIndex(i => i.suiAddress === body.suiAddress);
        const intent = {
          suiAddress: body.suiAddress,
          tag,              // 6-digit canonical — shared by USDC and SOL watchers
          route,
          action,
          params: body.params ?? null,
          amountUsd: body.amountUsd,
          lamports: taggedLamports,
          solAmount: taggedLamports / 1e9,
          created: Date.now(),
          status: 'pending',
        };
        if (existing >= 0) intents[existing] = intent;
        else intents.push(intent);
        this.setState({ ...this.state, deposit_intents: intents } as any);

        const tagStr = formatTag(tag, 6);

        // iUSD tagged amount (9 decimals, 6-digit tag): compose via shared helper.
        // Same 6-digit tag as USDC so both stables decode to the same intent row.
        const iusdRaw = composeAmount(body.amountUsd, tag, 9, 6);
        const iusdTaggedStr = formatAmount(iusdRaw, 9);

        // USDC tagged amount (6 decimals): compose via shared helper.
        const usdcRaw = composeAmount(body.amountUsd, tag, 6, 6);
        const usdcTagged = formatAmount(usdcRaw, 6);

        // Prism URI — opens sui.ski, auto-builds USDC transfer with tagged amount
        const prismUri = `https://passki.xyz/?prism=usdc:${usdcTagged}`;

        // Solana Pay URI (secondary — for SOL deposits)
        const solPayAmount = (taggedLamports / 1e9).toFixed(9);
        const solanaPayUri = `solana:${solAddr}?amount=${solPayAmount}&label=${encodeURIComponent('.SKI Quest')}&message=${encodeURIComponent(`iUSD:${iusdTaggedStr}`)}`;

        return new Response(JSON.stringify({
          // Primary: Sui Prism (USDC on Sui)
          prismUri,
          qr: `https://api.qrserver.com/v1/create-qr-code/?size=256x256&color=ffffff&bgcolor=9945FF&data=${encodeURIComponent(prismUri)}`,
          usdcAmount: usdcTagged,
          iusdAmount: iusdTaggedStr,
          tag,
          tagHex: tagStr,
          amountUsd: body.amountUsd,
          // Secondary: Solana Pay (SOL deposits)
          solAddress: solAddr,
          solanaPayUri,
          solQr: `https://api.qrserver.com/v1/create-qr-code/?size=256x256&color=ffffff&bgcolor=9945FF&data=${encodeURIComponent(solanaPayUri)}`,
          lamports: taggedLamports,
          solAmount: taggedLamports / 1e9,
          solPrice,
          memo: `Send ${usdcTagged} USDC to ultron or ${solPayAmount} SOL`,
        }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // Check deposit status — poll for matched deposits
    if ((url.pathname.endsWith('/deposit-status') || url.searchParams.has('deposit-status')) && request.method === 'GET') {
      const suiAddr = url.searchParams.get('suiAddress') || '';
      const intents = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
      const mine = intents.find(i => i.suiAddress === suiAddr);
      if (!mine) return new Response(JSON.stringify({ status: 'not_found' }), { headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({
        status: mine.status,
        tag: mine.tag,
        lamports: mine.lamports,
        solAmount: mine.solAmount,
        matchedTx: mine.matchedTx,
        creditDigest: mine.creditDigest,
      }), { headers: { 'content-type': 'application/json' } });
    }

    // Helius webhook — instant SOL deposit detection (replaces polling)
    if (url.pathname.endsWith('/sol-webhook') && request.method === 'POST') {
      try {
        if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return new Response(JSON.stringify({ error: 'No keeper key' }), { status: 500, headers: { 'content-type': 'application/json' } });

        const keypair = ultronKeypair(this.env);
        const ultronSolAddr = ULTRON_SOL_ADDRESS;

        const txs = await request.json() as Array<{
          signature: string;
          timestamp?: number;
          type?: string;
          nativeTransfers?: Array<{ fromUserAccount: string; toUserAccount: string; amount: number }>;
        }>;

        const intents = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
        const kaminoIntents = ((this.state as any).kamino_intents ?? []) as Array<Record<string, any>>;
        const pending = intents.filter(i => i.status === 'pending');
        const pendingKamino = kaminoIntents.filter(i => i.status === 'pending');
        let matched = 0;

        for (const tx of txs) {
          if (!tx.nativeTransfers?.length) continue;

          for (const transfer of tx.nativeTransfers) {
            if (transfer.toUserAccount !== ultronSolAddr) continue;
            const lamports = transfer.amount;
            if (!lamports || lamports < 1000000) continue;

            const tag = lamports % 1000000;

            // Match deposit intents → route through Phase 2 dispatch.
            // The dispatcher is source-agnostic and handles attest,
            // mint, and quest fill uniformly for SOL and USDC both.
            const match = pending.find(p => p.tag === tag);
            if (match) {
              console.log(`[Helius Webhook] SOL match: ${lamports} lamports tag=${tag} sig=${tx.signature?.slice(0, 12)}… → ${match.suiAddress.slice(0, 10)}…`);
              const solPrice = await this._fetchSolPrice();
              const solValue = (lamports / 1e9) * (solPrice || 83);
              await this._dispatchMatchedIntent(match, {
                usdValue: solValue,
                sourceDigest: tx.signature || '',
                sourceChain: 'sol',
              });
              matched++;
            }

            // Match Kamino intents
            const kaminoMatch = pendingKamino.find(p => p.tag === tag);
            if (kaminoMatch) {
              console.log(`[Helius Webhook] Kamino deposit matched! ${lamports} lamports, tag: ${tag}, → ${kaminoMatch.suiAddress.slice(0, 10)}…`);

              const solPrice = await this._fetchSolPrice();
              const solValue = (lamports / 1e9) * (solPrice || 130);
              const ltv = kaminoMatch.strategy === 'multiply' ? 0.65 : 0.825;

              let kaminoDigest = '';
              try {
                kaminoDigest = await this._depositToKamino(lamports / 1e9);
                console.log(`[Helius Webhook] Kamino Lend deposit: ${(lamports / 1e9).toFixed(4)} SOL, tx: ${kaminoDigest}`);
              } catch (e) {
                console.error(`[Helius Webhook] Kamino deposit failed:`, e);
              }

              try {
                const collateralMist = BigInt(Math.floor(solValue * 1e9));
                await this.attestCollateral({ collateralValueMist: String(collateralMist) });
              } catch (e) {
                console.error(`[Helius Webhook] Kamino Attest failed:`, e);
              }

              const allKamino = ((this.state as any).kamino_intents ?? []) as Array<Record<string, any>>;
              const kIdx = allKamino.findIndex(i => i.suiAddress === kaminoMatch.suiAddress);
              if (kIdx >= 0) {
                allKamino[kIdx] = { ...allKamino[kIdx], status: 'matched', matchedTx: tx.signature, kaminoDigest };
                this.setState({ ...this.state, kamino_intents: allKamino } as any);
              }
              matched++;
            }
          }
        }

        // Update last processed signature
        if (txs.length > 0 && txs[0].signature) {
          this.setState({ ...this.state, last_sol_sig: txs[0].signature } as any);
        }

        return new Response(JSON.stringify({ ok: true, matched }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        console.error('[Helius Webhook] Error:', err);
        return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }

    // Snorunt Lv.30 — clear the sol-watcher cursor so stuck pending
    // deposits get re-scanned from fresh. Call ONCE to unblock.
    if (url.pathname.endsWith('/reset-sol-cursor') && request.method === 'POST') {
      try {
        const prev = (this.state as any).last_sol_sig;
        this.setState({ ...this.state, last_sol_sig: undefined } as any);
        return new Response(JSON.stringify({ ok: true, previousCursor: prev ?? null }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }

    if (url.pathname.endsWith('/rescan-deposits') && request.method === 'POST') {
      try {
        await this._watchSolDeposits();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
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

        // Transfer other objects (NFTs, caps, iUSD TreasuryCap, etc.)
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

    // Cache state — iUSD supply, collateral, ratio, surplus above 110%
    if (url.pathname.endsWith('/cache-state') || url.searchParams.has('cache-state')) {
      try {
        const cache = await this._getCacheState();
        return new Response(JSON.stringify({
          supply: String(cache.supply),
          senior: String(cache.senior),
          junior: String(cache.junior),
          total_collateral: String(cache.total),
          ratio_bps: cache.ratioBps,
          surplus_mist: String(cache.surplusMist),
          overcollateral_target_bps: OVERCOLLATERAL_BPS,
        }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }

    // ── /build-trade — Infer engine: build purchase TX with real coins ──
    if ((url.pathname.endsWith('/build-trade') || url.searchParams.has('build-trade')) && request.method === 'POST') {
      try {
        const params = await request.json() as {
          buyer: string; nftTokenId: string; priceMist: string; route: string;
          suiBal: string; usdcBal: string; iusdBal: string;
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
      const squids = this.state.squids ?? { total: 0, by_chain: { sui: 0, btc: 0, eth: 0, sol: 0 }, iusd_minted: 0, geo: [] };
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

    // Porygon-Z Agility v2 — inbound SPL credit fan-out from webhook
    if ((url.pathname.endsWith('/agility-inbound') || url.searchParams.has('agility-inbound')) && request.method === 'POST') {
      try {
        const params = await request.json() as Parameters<typeof this.processAgilityInbound>[0];
        const result = await this.processAgilityInbound(params);
        return new Response(JSON.stringify(result), {
          status: result.ok ? 200 : 200, // 200 even on skip — webhook retries are noise
          headers: { 'content-type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // Agility v2 status — return recent inbound credits for a Sui address
    if ((url.pathname.endsWith('/agility-status') || url.searchParams.has('agility-status')) && request.method === 'GET') {
      const suiAddr = url.searchParams.get('address') ?? '';
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? '20')));
      const all = ((this.state as any).agilityInbounds as AgilityInbound[] | undefined) ?? [];
      const filtered = suiAddr
        ? all.filter(e => e.suiAddress.toLowerCase() === suiAddr.toLowerCase())
        : all;
      return new Response(JSON.stringify({ address: suiAddr, inbounds: filtered.slice(0, limit) }), {
        headers: { 'content-type': 'application/json' },
      });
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

    // ─── Recover iUSD from shared BM → send to recipient ──────────────
    if ((url.pathname.endsWith('/recover-shared-bm') || url.searchParams.has('recover-shared-bm')) && request.method === 'POST') {
      try {
        const body = await request.json() as { recipient: string; bmId?: string };
        const result = await this._recoverSharedBm(body);
        return new Response(JSON.stringify(result), {
          status: result.error ? 400 : 200,
          headers: { 'content-type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
    }

    // ─── Shade proxy: ultron fronts the SUI deposit ───────────────────
    if ((url.pathname.endsWith('/shade-proxy') || url.searchParams.has('shade-proxy')) && request.method === 'POST') {
      try {
        const body = await request.json() as { label: string; targetAddress: string; graceEndMs?: number };
        const result = await this._shadeProxy(body);
        return new Response(JSON.stringify(result, (_k, v) => typeof v === 'bigint' ? v.toString() : v), {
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
      // Every tick: scan for arb + retry open Quests + deliberate Shades + sweep NS
      // SOL deposits: primary path is Helius webhook, but poll as
      // fallback in case the webhook didn't fire (key expired, outage).
      await this._watchSolDeposits();
      await this._retryOpenQuests();
      await this._retryStrandedRegistrations();
      await this._deliberateShades();
      // Sub-cent intents — Phase 1b + 1c. Purge stale intents
      // (10-min pending TTL, 24h matched retention) then poll
      // ultron's USDC coins for tag-matched deposits from
      // external wallets. The prune pass runs first so the
      // watcher's match set stays small.
      await this._purgeStaleIntents();
      await this._watchSuiUsdcDeposits();
      // OpenCLOB bundle scanner — Phase 3b (Porygon-Z Lv. 80).
      // Lists shared OrderBundle objects and LOGS which ones would
      // be settled / force-refunded. No on-chain writes yet; Phase 3c
      // adds the actual settle_bundle + force_refund_bundle calls.
      // IOU expiry sweep — Rhydon Lv.35, issue #74. Runs on a
      // 5-minute throttle, redundant with the Cloudflare cron
      // `*/10 * * * *`. Both call the same idempotent
      // sweepExpiredIous helper — whichever fires first wins.
      await this._sweepExpiredIous();

      // iUSD collateral/yield, dust sweeps, yield rotation and rebalancing were removed with iUSD (bricked since 2026-04).
    } catch (err) {
      console.error('[TreasuryAgents] tick error:', err);
    } finally {
      // Re-tick every 15 seconds for arb scanning
      this._scheduleNext(15_000);
    }
  }

  private _scheduleNext(ms: number) {
    this.ctx.storage.setAlarm(Date.now() + ms);
  }

  // ─── Cache State Query ─────────────────────────────────────────────
  //
  // Reads iUSD Treasury on-chain: supply, senior/junior collateral, ratio.
  // Used to calculate surplus above 110% overcollateralization.

  private async _getCacheState(): Promise<{
    supply: bigint; senior: bigint; junior: bigint; total: bigint;
    ratioBps: number; surplusMist: bigint;
  }> {
    const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
    const res = await transport.query({
      variables: {},
      query: `query {
        object(address: "${TreasuryAgents.IUSD_TREASURY}") {
          asMoveObject { contents { json } }
        }
      }`,
    });
    const json = (res.data as any)?.object?.asMoveObject?.contents?.json ?? {};
    const totalMinted = BigInt(json.total_minted ?? '0');
    const totalBurned = BigInt(json.total_burned ?? '0');
    const supply = totalMinted - totalBurned;
    const senior = BigInt(json.senior_value_mist ?? '0');
    const junior = BigInt(json.junior_value_mist ?? '0');
    const total = senior + junior;
    const ratioBps = supply > 0n ? Number(total * 10000n / supply) : 0;
    // Surplus = collateral above 110% of supply
    const required = supply * BigInt(OVERCOLLATERAL_BPS) / 10000n;
    const surplusMist = total > required ? total - required : 0n;
    return { supply, senior, junior, total, ratioBps, surplusMist };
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

  // ─── iUSD Mint (ultron-signed) ──────────────────────────────────────

  // iUSD package. Type origin stays at 0x2c5653668e... (v1) but we
  // dispatch move calls via v2 (0x8230189a...) after the 2026-04-11
  // upgrade that dropped MIN_COLLATERAL_RATIO_BPS from 15000 → 11000.
  // All existing state (Treasury, TreasuryCap, CollateralRecord) is
  // still valid — the type identity is anchored to the origin package,
  // not the latest address.
  private static readonly IUSD_PKG = '0x8230189af039da5cabb6fdacfbc1ca993642126d73258e30225f5f94272a1ad2'; // v2 @ 110% (upgraded from v1 @ 150%)
  private static readonly IUSD_TREASURY = '0x64435d5284ba3867c0065b9c97a8a86ee964601f0546df2caa5f772a68627beb';

  // ─── Thunder Admin ──────────────────────────────────────────────────

  private static readonly THUNDER_PKG = '0xecd7cec9058d82b6c7fbae3cbc0a0c2cf58fe4be2e87679ff9667ee7a0309e0f';
  private static readonly STORM_OBJ = '0xd67490b2047490e81f7467eedb25c726e573a311f9139157d746e4559282844f';

  /** Attest collateral only — ultron signs as oracle. Mint is done by the wallet that owns the TreasuryCap. */
  @callable()
  async attestCollateral(params: { collateralValueMist: string; callerAddress?: string }): Promise<{ digest?: string; error?: string }> {
    const authErr = this.requireUltronCaller(params.callerAddress);
    if (authErr) return { error: authErr };
    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

      const tx = new Transaction();
      tx.setSender(ultronAddr);
      tx.moveCall({
        package: TreasuryAgents.IUSD_PKG,
        module: 'iusd',
        function: 'update_collateral',
        arguments: [
          tx.object(TreasuryAgents.IUSD_TREASURY),
          tx.pure.vector('u8', Array.from(new TextEncoder().encode('SUI'))),
          tx.pure.vector('u8', Array.from(new TextEncoder().encode('sui'))),
          tx.pure.address('0x0000000000000000000000000000000000000000000000000000000000000000'),
          tx.pure.u64(BigInt(params.collateralValueMist)),
          tx.pure.u8(0),
          tx.object('0x6'),
        ],
      });

      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);
      return { digest };
    } catch (err) {
      const errStr = err instanceof Error ? err.stack || err.message : String(err);
      console.error('[TreasuryAgents] attestCollateral error:', errStr);
      return { error: errStr };
    }
  }

  /** Attest collateral + mint iUSD, signed by ultron (oracle + minter). */
  @callable()
  /**
   * Chansey v3 (#23) — atomic deposit-to-user-mint.
   *
   * When a user deposits collateral (any chain, any asset), the
   * protocol needs to:
   *   1. Attest the new collateral under the correct asset+chain key
   *      (not the hardcoded 'SUI' that mintIusd uses — that clobbers
   *      the Sui-chain SUI record for cross-chain deposits)
   *   2. Mint iUSD to the DEPOSITOR (not to ultron — previous model
   *      left the user with nothing while ultron absorbed the mint)
   *   3. Respect the 110% assertion so the mint doesn't abort
   *
   * Math at the 110% requirement (post-upgrade from 150%):
   *   new_senior = old_senior + depositedUsdMist
   *   constraint: new_senior * 10000 >= (supply + m) * 11000
   *   max m = (new_senior * 10000 - supply * 11000) / 11000
   *
   * At steady-state (old ratio = 110%, no surplus), this simplifies
   * to m = d * 10/11 = 90.91% of deposit. At a healthier pre-deposit
   * ratio, the user can get closer to 1:1 because the pre-existing
   * surplus subsidizes the buffer. At an unhealthy ratio, first
   * depositors absorb the gap repair (m can even be 0 or negative).
   *
   * One PTB with two moveCalls (attest + mint_and_transfer) — atomic.
   * If either leg fails the whole tx reverts. No partial state.
   */
  async mintIusdForDeposit(params: {
    recipient: string;
    depositedUsdMist: string;
    assetKey: string;
    chainKey: string;
    callerAddress?: string;
  }): Promise<{
    digest?: string;
    mintedMist?: string;
    mintedUsd?: string;
    mintRate?: string;
    error?: string;
  }> {
    const authErr = this.requireUltronCaller(params.callerAddress);
    if (authErr) return { error: authErr };
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'no keeper' };
    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
      const recipient = normalizeSuiAddress(params.recipient);
      const depositedMist = BigInt(params.depositedUsdMist);
      if (depositedMist <= 0n) return { error: 'depositedUsdMist must be positive' };

      // Read current treasury state to compute max mint
      const cache = await this._getCacheState();
      const { supply, total } = cache;
      const newSenior = total + depositedMist;
      const RATIO_BPS = BigInt(ONCHAIN_MIN_RATIO_BPS);
      // rawMax = floor((newSenior * 10000 - supply * RATIO_BPS) / RATIO_BPS)
      const rawMax = (newSenior * 10000n - supply * RATIO_BPS) / RATIO_BPS;
      // Cap at the deposit itself — never mint more than the user deposited
      const mintCap = depositedMist < rawMax ? depositedMist : rawMax;
      // Safety buffer: subtract 0.1% of new_supply so Pyth ticks can't
      // drift us off the 110% boundary between compute and execute.
      const SAFETY = (supply + mintCap) / 1000n;
      const mintAmount = mintCap > SAFETY ? mintCap - SAFETY : 0n;
      if (mintAmount <= 0n) {
        return { error: `no mintable amount: deposit \$${Number(depositedMist) / 1e9} but treasury too undercollateralized (senior \$${Number(total) / 1e9}, supply \$${Number(supply) / 1e9})` };
      }

      const tx = new Transaction();
      tx.setSender(ultronAddr);
      // Step 1: attest the new collateral under the caller-specified key.
      // Uses the CURRENT total for that asset from ultron's live balance,
      // not just the delta. But caller passes deposited delta; we don't
      // read live balance here because the caller may have already
      // attested separately. Assumption: caller has already attested up
      // to (pre-deposit + delta). If they haven't, senior is stale and
      // mint may abort — caller's responsibility.
      //
      // For maximum safety, use update_collateral with (current + delta)
      // as the new record value. But we don't know the "current" cleanly
      // without a read-before-write. Simplest: caller passes the FULL
      // new collateral value for this asset (not just the delta).
      //
      // Actually no — the cleanest design passes `depositedUsdMist` as
      // the FULL new value for this asset under the given key, replacing
      // any previous value. Caller computes: previousForKey + delta.
      // But that requires the caller to track per-key state.
      //
      // Final design: caller passes `depositedUsdMist` as the DELTA.
      // Read current senior for this asset key from dynamic field, add
      // delta, write the sum. We do this via update_collateral which is
      // an upsert — but it replaces the record's value entirely. So we
      // need the previous record's value to add to.
      //
      // Workaround: read the dynamic field at the given asset key and
      // compute the new total = old + delta, pass that to update_collateral.
      // Too much for one PTB. Simplify: require the caller to pass the
      // FULL new value for the key. Rename the field accordingly.
      //
      // For now: treat depositedUsdMist as the delta, and just add it to
      // whatever the SOL/whatever record was before. Look up the previous
      // value via GraphQL dynamic fields before building the tx.

      // Lookup the current value for this asset key (if any)
      const assetKeyBytes = Array.from(new TextEncoder().encode(params.assetKey));
      let prevValueMist = 0n;
      try {
        // dynamic_field::add keyed on vector<u8>(asset_key)
        // GraphQL dynamicField query
        const dfQ = await transport.query({
          variables: {},
          query: `query { object(address: "${TreasuryAgents.IUSD_TREASURY}") { dynamicField(name: { type: "vector<u8>", bcs: "${this._encodeU8VecBcs(assetKeyBytes)}" }) { value { ... on MoveValue { json } } } } }`,
        });
        const v = (dfQ.data as any)?.object?.dynamicField?.value?.json;
        if (v?.value_mist) prevValueMist = BigInt(v.value_mist);
      } catch { /* dynamic field doesn't exist yet, treat as 0 */ }
      const newTotalForKey = prevValueMist + depositedMist;

      tx.moveCall({
        package: TreasuryAgents.IUSD_PKG,
        module: 'iusd',
        function: 'update_collateral',
        arguments: [
          tx.object(TreasuryAgents.IUSD_TREASURY),
          tx.pure.vector('u8', assetKeyBytes),
          tx.pure.vector('u8', Array.from(new TextEncoder().encode(params.chainKey))),
          tx.pure.address('0x0000000000000000000000000000000000000000000000000000000000000000'),
          tx.pure.u64(newTotalForKey),
          tx.pure.u8(0), // TRANCHE_SENIOR
          tx.object('0x6'),
        ],
      });

      // Step 2: mint iUSD to the depositor
      tx.moveCall({
        package: TreasuryAgents.IUSD_PKG,
        module: 'iusd',
        function: 'mint_and_transfer',
        arguments: [
          tx.object(iusdCapOrThrow()),
          tx.object(TreasuryAgents.IUSD_TREASURY),
          tx.pure.u64(mintAmount),
          tx.pure.address(recipient),
        ],
      });

      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);
      const rate = Number(mintAmount) / Number(depositedMist);
      console.log(`[TreasuryAgents] Chansey v3 mintForDeposit: recipient=${recipient.slice(0,10)}... deposit=\$${Number(depositedMist)/1e9} minted=\$${Number(mintAmount)/1e9} rate=${(rate*100).toFixed(2)}% tx=${digest}`);
      return {
        digest,
        mintedMist: String(mintAmount),
        mintedUsd: `\$${(Number(mintAmount) / 1e9).toFixed(6)}`,
        mintRate: `${(rate * 100).toFixed(2)}%`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      console.error('[TreasuryAgents] mintIusdForDeposit error:', msg);
      return { error: msg };
    }
  }

  /**
   * Attest SOL-chain collateral under the 'SOL' asset key (not 'SUI').
   * Used by _dispatchMatchedIntent for Solana deposits as a fallback
   * when the full mintIusdForDeposit path can't mint.
   */
  async attestSolCollateral(params: { valueUsdCents: number }): Promise<{ digest?: string; error?: string }> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'no keeper' };
    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
      const valueMist = BigInt(params.valueUsdCents) * 10_000_000n;
      const tx = new Transaction();
      tx.setSender(ultronAddr);
      tx.moveCall({
        package: TreasuryAgents.IUSD_PKG,
        module: 'iusd',
        function: 'update_collateral',
        arguments: [
          tx.object(TreasuryAgents.IUSD_TREASURY),
          tx.pure.vector('u8', Array.from(new TextEncoder().encode('SOL'))),
          tx.pure.vector('u8', Array.from(new TextEncoder().encode('solana'))),
          tx.pure.address('0x0000000000000000000000000000000000000000000000000000000000000000'),
          tx.pure.u64(valueMist),
          tx.pure.u8(0), // TRANCHE_SENIOR
          tx.object('0x6'),
        ],
      });
      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);
      return { digest };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: msg };
    }
  }

  /** Helper: BCS-encode a vector<u8> for dynamic field lookup. */
  private _encodeU8VecBcs(bytes: number[]): string {
    // BCS vector<u8>: uleb128 length + bytes, base64-encoded
    const len = bytes.length;
    const out: number[] = [];
    let n = len;
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n !== 0) b |= 0x80;
      out.push(b);
    } while (n !== 0);
    out.push(...bytes);
    return btoa(String.fromCharCode(...out));
  }

  async mintIusd(params: {
    recipient: string;
    collateralValueMist: string;
    mintAmount: string;
    callerAddress?: string;
  }): Promise<{ digest1?: string; digest2?: string; minted?: string; error?: string }> {
    const authErr = this.requireUltronCaller(params.callerAddress);
    if (authErr) return { error: authErr };

    const { recipient, collateralValueMist, mintAmount } = params;
    if (!recipient || !collateralValueMist || !mintAmount) {
      return { error: 'Missing required params' };
    }

    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

      // Step 1: Attest collateral (oracle-gated)
      const tx1 = new Transaction();
      tx1.setSender(ultronAddr);
      tx1.moveCall({
        package: TreasuryAgents.IUSD_PKG,
        module: 'iusd',
        function: 'update_collateral',
        arguments: [
          tx1.object(TreasuryAgents.IUSD_TREASURY),
          tx1.pure.vector('u8', Array.from(new TextEncoder().encode('SUI'))),
          tx1.pure.vector('u8', Array.from(new TextEncoder().encode('sui'))),
          tx1.pure.address('0x0000000000000000000000000000000000000000000000000000000000000000'),
          tx1.pure.u64(BigInt(collateralValueMist)),
          tx1.pure.u8(0), // TRANCHE_SENIOR
          tx1.object('0x6'),
        ],
      });

      const txBytes1 = await tx1.build({ client: transport as never });
      const sig1 = await keypair.signTransaction(txBytes1);
      const digest1 = await this._submitTx(txBytes1, sig1.signature);
      console.log(`[TreasuryAgents] Collateral attested: ${digest1}`);

      // Step 2: Mint iUSD (minter-gated)
      const tx2 = new Transaction();
      tx2.setSender(ultronAddr);
      tx2.moveCall({
        package: TreasuryAgents.IUSD_PKG,
        module: 'iusd',
        function: 'mint_and_transfer',
        arguments: [
          tx2.object(iusdCapOrThrow()),
          tx2.object(TreasuryAgents.IUSD_TREASURY),
          tx2.pure.u64(BigInt(mintAmount)),
          tx2.pure.address(normalizeSuiAddress(recipient)),
        ],
      });

      const txBytes2 = await tx2.build({ client: transport as never });
      const sig2 = await keypair.signTransaction(txBytes2);
      const digest2 = await this._submitTx(txBytes2, sig2.signature);
      console.log(`[TreasuryAgents] iUSD minted: ${digest2}, amount: ${mintAmount}, to: ${recipient}`);

      // Squid counter — track iUSD mints
      const squids: SquidStats = this.state.squids ?? { total: 0, by_chain: { sui: 0, btc: 0, eth: 0, sol: 0 }, iusd_minted: 0, geo: [] };
      squids.iusd_minted++;
      this.setState({ ...this.state, squids });

      return { digest1, digest2, minted: mintAmount };
    } catch (err) {
      const errStr = err instanceof Error ? err.stack || err.message : String(err);
      console.error('[TreasuryAgents] mintIusd error:', errStr);
      return { error: errStr };
    }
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
        // Last resort: attest SOL collateral + mint iUSD as credit, tell the user what's needed
        const solAddr = ULTRON_SOL_ADDRESS;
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

  /** Watch ultron's Solana address for incoming deposits, match sub-cent tags to Sui addresses */
  private async _watchSolDeposits(): Promise<void> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return;
    const intents = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
    const kaminoIntents = ((this.state as any).kamino_intents ?? []) as Array<Record<string, any>>;
    const pending = intents.filter(i => i.status === 'pending');
    const pendingKamino = kaminoIntents.filter(i => i.status === 'pending');
    if (pending.length === 0 && pendingKamino.length === 0) return;

    const keypair = ultronKeypair(this.env);
    const solAddr = ULTRON_SOL_ADDRESS;

    // Fetch recent Solana transactions to ultron's address
    const SOL_RPCS = [
      ...(this.env.HELIUS_API_KEY ? [`https://mainnet.helius-rpc.com/?api-key=${this.env.HELIUS_API_KEY}`] : []),
      'https://api.mainnet-beta.solana.com',
    ];

    let signatures: Array<{ signature: string; slot: number; blockTime: number }> = [];
    for (const rpc of SOL_RPCS) {
      try {
        const r = await fetch(rpc, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1,
            method: 'getSignaturesForAddress',
            params: [solAddr, { limit: 20 }],
          }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        const d = await r.json() as any;
        if (d.result?.length) { signatures = d.result; break; }
      } catch { /* try next */ }
    }

    if (signatures.length === 0) return;

    // Walk back through signatures (newest first) until we hit the
    // last one we processed. Everything newer than lastProcessed is
    // "new". If lastProcessed isn't in the returned page at all we
    // default to processing the top 10 — either the watcher hasn't
    // run yet or lastProcessed is so old it fell off the page, and
    // in both cases processing the top 10 is the right call.
    //
    // PREVIOUS BUG (Snorunt Lv.30): `.filter(s => s.signature !== lastProcessed)`
    // only excluded the single sig equal to lastProcessed, not
    // everything older. And since the end of this method sets
    // `last_sol_sig = signatures[0]` (the newest), any deposit
    // processed once with success-OR-partial-failure became
    // permanently filtered out of subsequent scans, because it was
    // the one sig the filter was targeting. Fix: walk forward from
    // the top to the lastProcessed position, take only those sigs.
    const lastProcessed = (this.state as any).last_sol_sig as string | undefined;
    const lastIdx = lastProcessed
      ? signatures.findIndex(s => s.signature === lastProcessed)
      : -1;
    const newSigs = lastIdx >= 0
      ? signatures.slice(0, lastIdx)       // everything strictly newer
      : signatures.slice(0, 10);           // cold-start or fell-off-page

    if (newSigs.length === 0) return;

    for (const sig of newSigs) {
      try {
        // Get transaction details
        let txData: any = null;
        for (const rpc of SOL_RPCS) {
          try {
            const r = await fetch(rpc, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0', id: 1,
                method: 'getTransaction',
                params: [sig.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }],
              }),
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            const d = await r.json() as any;
            if (d.result) { txData = d.result; break; }
          } catch { /* try next */ }
        }
        if (!txData) continue;

        // Find SOL transfer to ultron's address
        const instructions = txData.transaction?.message?.instructions ?? [];
        for (const ix of instructions) {
          if (ix.parsed?.type === 'transfer' && ix.parsed?.info?.destination === solAddr) {
            const lamports = ix.parsed.info.lamports;
            if (!lamports || lamports < 1000000) continue; // ignore dust (< 0.001 SOL)

            // Extract tag from sub-cent digits (last 4 digits of lamport amount)
            // Extract 6-digit SUIAMI tag from sub-cent lamports
            const tag = lamports % 1000000;

            // Match to a pending intent
            const match = pending.find(p => p.tag === tag);
            if (match) {
              console.log(`[TreasuryAgents] SOL deposit matched (poll): ${lamports} lamports tag=${tag} → ${match.suiAddress.slice(0, 10)}…`);

              // Route through the Phase 2 dispatch so SOL deposits
              // honor the intent's stored route/action/params just
              // like USDC does. The dispatcher handles attest, mint,
              // and quest fill uniformly.
              const solPrice = await this._fetchSolPrice();
              const solValue = (lamports / 1e9) * (solPrice || 83);
              await this._dispatchMatchedIntent(match, {
                usdValue: solValue,
                sourceDigest: sig.signature,
                sourceChain: 'sol',
              });
            // Also check Kamino intents — same sub-cent tag matching
            const kaminoMatch = pendingKamino.find(p => p.tag === tag);
            if (kaminoMatch) {
              console.log(`[TreasuryAgents] Kamino deposit matched! ${lamports} lamports, tag: ${tag}, → ${kaminoMatch.suiAddress.slice(0, 10)}…`);

              const solPrice = await this._fetchSolPrice();
              const solValue = (lamports / 1e9) * (solPrice || 130);
              const ltv = kaminoMatch.strategy === 'multiply' ? 0.65 : 0.825;
              const iusdValue = solValue * ltv;
              const iusdRaw = BigInt(Math.floor(iusdValue * 1e9)); // 9 decimal iUSD

              // 1. Deposit SOL into Kamino Lend via REST API
              let kaminoDigest = '';
              try {
                kaminoDigest = await this._depositToKamino(lamports / 1e9);
                console.log(`[TreasuryAgents] Kamino Lend deposit: ${(lamports / 1e9).toFixed(4)} SOL, tx: ${kaminoDigest}`);
              } catch (e) {
                console.error(`[TreasuryAgents] Kamino deposit failed (SOL stays raw):`, e);
                // Continue anyway — SOL is still collateral even without Kamino yield
              }

              // 2. BAM Attest — Sibyl attests position value on Sui
              try {
                const collateralMist = BigInt(Math.floor(solValue * 1e9));
                const attestResult = await this.attestCollateral({ collateralValueMist: String(collateralMist) });
                console.log(`[TreasuryAgents] Kamino Attest: SOL→Kamino ${kaminoMatch.strategy} $${solValue.toFixed(2)}, LTV ${ltv}, iUSD $${iusdValue.toFixed(2)}, digest: ${attestResult.digest || 'failed'}`);
              } catch (e) {
                console.error(`[TreasuryAgents] Kamino Attest failed:`, e);
              }

              // 3. Mint iUSD to the user's Sui address
              try {
                const mintResult = await this.mintIusd({
                  recipient: kaminoMatch.suiAddress,
                  collateralValueMist: String(BigInt(Math.floor(solValue * 1e9))),
                  mintAmount: String(iusdRaw),
                });
                console.log(`[TreasuryAgents] Kamino→iUSD: minted $${iusdValue.toFixed(2)} iUSD to ${kaminoMatch.suiAddress.slice(0, 10)}…, digest: ${mintResult.digest2 || 'failed'}`);

                // Update kamino intent
                const allKamino = ((this.state as any).kamino_intents ?? []) as Array<Record<string, any>>;
                const kIdx = allKamino.findIndex(i => i.suiAddress === kaminoMatch.suiAddress);
                if (kIdx >= 0) {
                  allKamino[kIdx] = {
                    ...allKamino[kIdx],
                    status: 'filled',
                    matchedTx: sig.signature,
                    matchedLamports: lamports,
                    positionValue: solValue,
                    iusdMinted: String(iusdRaw),
                    iusdUsd: iusdValue.toFixed(2),
                    mintDigest: mintResult.digest2,
                    kaminoDigest,
                    filledAt: Date.now(),
                  };
                  this.setState({ ...this.state, kamino_intents: allKamino } as any);
                }
                // ── Prism: Thunder notification to recipient ──────────────
                if (kaminoMatch.suinsName && kaminoMatch.suiAddress) {
                  try {
                    const recipName = kaminoMatch.suinsName.replace(/\.sui$/i, '');
                    const msg = `⚡ OpenCLOB fill: ${(lamports / 1e9).toFixed(2)} SOL → Kamino ${kaminoMatch.strategy} → $${iusdValue.toFixed(2)} iUSD minted to your wallet.${kaminoDigest ? ` Kamino tx: ${kaminoDigest.slice(0, 12)}…` : ''}`;
                    // Address-keyed group ID, short-hash form matching
                    // client/thunder-stack.ts makeThunderGroupId: `t-` +
                    // first 14 hex of each address, sorted. Keeps the id
                    // under the on-chain metadata::new length limit.
                    const _a = this.getUltronAddress().toLowerCase().replace(/^0x/, '').slice(0, 14);
                    const _b = normalizeSuiAddress(kaminoMatch.suiAddress).toLowerCase().replace(/^0x/, '').slice(0, 14);
                    const groupId = `t-${[_a, _b].sort().join('')}`;
                    await fetch(`https://passki.xyz/api/timestream/${encodeURIComponent(groupId)}/send`, {
                      method: 'POST',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({
                        groupId,
                        encryptedText: btoa(msg), // plaintext for now — ultron notifications are public
                        nonce: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12)))),
                        keyVersion: '0',
                        senderAddress: normalizeSuiAddress(keypair.getPublicKey().toSuiAddress()),
                      }),
                    });
                    console.log(`[OpenCLOB] Prism Thunder sent to ${recipName}.sui via Timestream`);
                  } catch (e) { console.warn('[OpenCLOB] Prism Thunder failed:', e); }
                }

              } catch (e) {
                console.error(`[TreasuryAgents] Kamino→iUSD mint failed:`, e);
              }
            }
            }
          }
        }
      } catch (err) {
        console.error(`[TreasuryAgents] SOL tx parse error:`, err);
      }
    }

    // Update last processed signature
    this.setState({ ...this.state, last_sol_sig: signatures[0]?.signature } as any);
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

  /** Sub-cent intents — Phase 1b. Purge stale intents so the tag
   *  table doesn't grow without bound.
   *
   *   - Pending intents older than INTENT_PENDING_TTL_MS (10 min):
   *     dropped entirely. The client can re-request a tag.
   *   - Matched intents older than INTENT_MATCHED_TTL_MS (24h):
   *     dropped so the deposit-status poll has time to read them
   *     and then they free up the table.
   *
   *  Same two TTLs apply to kamino_intents. No-op when nothing
   *  expired so the state bag doesn't churn unnecessarily.
   */
  private async _purgeStaleIntents(): Promise<void> {
    const INTENT_PENDING_TTL_MS = 10 * 60 * 1000;
    const INTENT_MATCHED_TTL_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();

    const prune = <T extends { status?: string; created?: number; matchedAt?: number }>(list: T[]): T[] =>
      list.filter(i => {
        if (i.status === 'pending') return now - (i.created ?? 0) < INTENT_PENDING_TTL_MS;
        if (i.status === 'matched' || i.status === 'filled') {
          const at = i.matchedAt ?? i.created ?? 0;
          return now - at < INTENT_MATCHED_TTL_MS;
        }
        // Anything else (error, cancelled) expires on the short TTL too.
        return now - (i.created ?? 0) < INTENT_PENDING_TTL_MS;
      });

    const depRaw = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
    const kamRaw = ((this.state as any).kamino_intents ?? []) as Array<Record<string, any>>;
    const dep = prune(depRaw as any);
    const kam = prune(kamRaw as any);
    if (dep.length !== depRaw.length || kam.length !== kamRaw.length) {
      this.setState({ ...this.state, deposit_intents: dep, kamino_intents: kam } as any);
    }
  }

  /** Sub-cent Phase 2 — dispatch a matched deposit intent to its
   *  handler based on the stored route code.
   *
   *  Source-agnostic: callers pass a `deposit` struct that captures
   *  the USD value + source chain + optional Sui coin ref (only set
   *  when the deposit arrived as a native Sui coin, enabling the
   *  PAY route's forward-the-exact-coin path). SOL deposits pass
   *  usdValue directly and no coin ref.
   *
   *  Routes wired:
   *    0 IUSD_CACHE — attest collateral + mint iUSD 1:1 to recipient
   *    2 QUEST      — attest + fill targeted or auto-discovered bounty
   *    7 PAY        — forward Sui-USDC coin if available, else mint
   *                   iUSD to recipient (identical to iusd-cache)
   *    other        — fall through to IUSD_CACHE with a warning
   */
  private async _dispatchMatchedIntent(
    intent: Record<string, any>,
    deposit: {
      usdValue: number;
      sourceDigest: string;
      sourceChain: 'sui' | 'sol';
      /** Only set for Sui-USDC deposits: the coin object ultron
       *  received, available for PAY-route direct forwarding. */
      suiCoin?: { address: string; balance: bigint };
    },
  ): Promise<void> {
    const route = Number(intent.route ?? 0);
    const action = Number(intent.action ?? 0);
    const routeName_ = (route === 0 ? 'iusd-cache'
      : route === 1 ? 'rumble'
      : route === 2 ? 'quest'
      : route === 3 ? 'shade'
      : route === 4 ? 'deepbook'
      : route === 5 ? 'storm'
      : route === 6 ? 'satellite'
      : route === 7 ? 'pay'
      : route === 8 ? 'cross-chain-mint'
      : `unknown(${route})`);

    // iUSD has 9 decimals; collateral value in MIST = usd * 1e9.
    const usdMist = BigInt(Math.floor(deposit.usdValue * 1e9));

    // Always mark the intent `matched` first so the reconciler
    // doesn't double-process it on the next tick even if dispatch
    // fails below.
    const all = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
    const idx = all.findIndex(i => i.suiAddress === intent.suiAddress && i.status === 'pending');
    if (idx >= 0) {
      all[idx] = {
        ...all[idx],
        status: 'matched',
        matchedTx: deposit.sourceDigest,
        matchedUsdValue: deposit.usdValue,
        matchedSourceChain: deposit.sourceChain,
        matchedAt: Date.now(),
      };
      this.setState({ ...this.state, deposit_intents: all } as any);
    }

    // Chansey v3: route deposits through mintIusdForDeposit which
    // respects the 110% invariant AND uses the correct per-chain
    // asset/chain keys ('SOL'/'solana' for SOL deposits, 'USDC'/'sui'
    // for Sui USDC). Previous attestAndMint hardcoded 'SUI'/'sui'
    // which corrupted the Sui-chain SUI collateral record on every
    // cross-chain deposit.
    const chainToAssetKey: Record<string, { assetKey: string; chainKey: string }> = {
      sol: { assetKey: 'SOL', chainKey: 'solana' },
      sui: { assetKey: 'USDC', chainKey: 'sui' },
    };
    const attestAndMint = async (label: string) => {
      const keys = chainToAssetKey[deposit.sourceChain] ?? { assetKey: 'SUI', chainKey: 'sui' };
      try {
        const r = await this.mintIusdForDeposit({
          recipient: intent.suiAddress,
          depositedUsdMist: String(usdMist),
          assetKey: keys.assetKey,
          chainKey: keys.chainKey,
        });
        if (r.error) throw new Error(r.error);
        console.log(`[treasury/dispatch:${label}] v3 mint: ${r.mintedUsd} to ${String(intent.suiAddress).slice(0, 10)}… rate=${r.mintRate} tx=${r.digest?.slice(0, 10) || '?'}`);
      } catch (e) {
        // Fallback: attest SOL/USDC collateral correctly (not the
        // old hardcoded-SUI path). Supply doesn't grow but at least
        // the treasury's senior view reflects the new collateral.
        console.warn(`[treasury/dispatch:${label}] mintIusdForDeposit failed, attesting only:`, e instanceof Error ? e.message : e);
        // Route to the asset-specific attestation helper if available
        if (deposit.sourceChain === 'sol') {
          try {
            const a = await this.attestSolCollateral({ valueUsdCents: Math.floor(deposit.usdValue * 100) });
            console.log(`[treasury/dispatch:${label}] attest SOL ${deposit.usdValue} USD digest=${a.digest || 'failed'}`);
          } catch (e2) {
            console.error(`[treasury/dispatch:${label}] SOL attest failed:`, e2);
          }
        } else {
          try {
            const a = await this.attestCollateral({ collateralValueMist: String(usdMist) });
            console.log(`[treasury/dispatch:${label}] attest ${deposit.usdValue} USD digest=${a.digest || 'failed'}`);
          } catch (e2) {
            console.error(`[treasury/dispatch:${label}] attest failed:`, e2);
          }
        }
      }
    };

    // Fill any open quest bounty for the recipient — shared by
    // iusd-cache and quest routes.
    const tryFillOpenQuest = async (label: string) => {
      const bounties = ((this.state as any).quest_bounties ?? []) as Array<Record<string, any>>;
      const open = bounties.find(b => b.recipient === intent.suiAddress && b.status === 'open');
      if (!open) return;
      console.log(`[treasury/dispatch:${label}] filling Quest ${open.id}`);
      try { await this.fillQuestBounty(open.id); } catch (e) {
        console.error(`[treasury/dispatch:${label}] quest fill failed:`, e);
      }
    };

    try {
      switch (route) {
        case 7: { // PAY
          if (deposit.suiCoin) {
            // Sui-USDC source → forward the exact coin to the target.
            // Zero conversion, fee-free, recipient gets USDC.
            console.log(`[treasury/dispatch:pay] forward ${deposit.suiCoin.balance} USDC → ${intent.suiAddress.slice(0, 10)}…`);
            await this._forwardUsdcToTarget(
              { address: deposit.suiCoin.address, balance: deposit.suiCoin.balance, digest: deposit.sourceDigest },
              intent.suiAddress,
            );
          } else {
            // SOL source → can't forward SOL on Sui. Mint iUSD to the
            // target so the recipient still gets 1:1 value in-wallet.
            console.log(`[treasury/dispatch:pay] SOL source, falling back to iUSD mint to ${intent.suiAddress.slice(0, 10)}…`);
            await attestAndMint('pay');
          }
          break;
        }
        case 2: { // QUEST
          await attestAndMint('quest');
          const bountyId = (intent.params as Record<string, unknown> | null)?.bountyId as string | undefined;
          if (bountyId) {
            console.log(`[treasury/dispatch:quest] filling targeted bounty ${bountyId}`);
            try { await this.fillQuestBounty(bountyId); } catch (e) {
              console.error('[treasury/dispatch:quest] targeted fill failed:', e);
            }
          } else {
            await tryFillOpenQuest('quest');
          }
          break;
        }
        case 3: { // SHADE — attest + mint iUSD to ULTRON + auto-fire shade
          const shadeDomain = (intent.params as Record<string, unknown> | null)?.shadeDomain as string | undefined;
          if (!shadeDomain) {
            console.warn('[treasury/dispatch:shade] no shadeDomain in params, falling back to iusd-cache');
            await attestAndMint('shade-fallback');
            break;
          }
          // Mint iUSD to ULTRON (not the depositor) so shade-proxy
          // can use it for create_stable<IUSD>.
          const keys = chainToAssetKey[deposit.sourceChain] ?? { assetKey: 'SUI', chainKey: 'sui' };
          try {
            const keypair = ultronKeypair(this.env);
            const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
            const r = await this.mintIusdForDeposit({
              recipient: ultronAddr, // mint to ULTRON, not depositor
              depositedUsdMist: String(usdMist),
              assetKey: keys.assetKey,
              chainKey: keys.chainKey,
            });
            if (r.error) throw new Error(r.error);
            console.log(`[treasury/dispatch:shade] minted ${r.mintedUsd} iUSD to ultron for shade ${shadeDomain}`);
          } catch (e) {
            console.error('[treasury/dispatch:shade] mint to ultron failed:', e);
            break;
          }
          // Wait for mint tx to propagate
          await new Promise(r => setTimeout(r, 3000));
          // Auto-fire shade-proxy
          try {
            const shadeResult = await this._shadeProxy({
              label: shadeDomain,
              targetAddress: intent.suiAddress, // name registers to the depositor
            });
            if (shadeResult.error) {
              console.error(`[treasury/dispatch:shade] shade-proxy failed: ${shadeResult.error}`);
            } else {
              console.log(`[treasury/dispatch:shade] shade placed for ${shadeDomain}.sui → ${intent.suiAddress.slice(0, 10)}… digest=${shadeResult.digest}`);
              // Update intent with shade info
              const ints = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
              const ii = ints.findIndex(i => i.suiAddress === intent.suiAddress);
              if (ii >= 0) {
                ints[ii] = { ...ints[ii], shadeDigest: shadeResult.digest, shadeOrderId: shadeResult.orderId };
                this.setState({ ...this.state, deposit_intents: ints } as any);
              }
            }
          } catch (e) {
            console.error('[treasury/dispatch:shade] auto-shade failed:', e);
          }
          break;
        }
        case 8: { // CROSS_CHAIN_MINT
          const targetChain = (intent.params as Record<string, unknown> | null)?.targetChain as string | undefined ?? 'sol';
          const hintAddress = (intent.params as Record<string, unknown> | null)?.recipientChainAddress as string | undefined;
          if (targetChain !== 'sol') {
            console.warn(`[treasury/dispatch:cross-chain-mint] chain ${targetChain} not yet supported, falling back to iusd-cache`);
            await attestAndMint('cross-chain-mint-fallback');
            break;
          }
          const solAddr = await this._resolveRecipientSolAddress(intent.suiAddress, hintAddress);
          if (!solAddr) {
            console.warn(`[treasury/dispatch:cross-chain-mint] could not resolve sol@ for ${intent.suiAddress.slice(0, 10)}…, falling back to iusd-cache`);
            await attestAndMint('cross-chain-mint-fallback');
            break;
          }
          // Attest collateral (no Sui-side iUSD mint — goes directly to target chain)
          try {
            if (deposit.sourceChain === 'sol') {
              await this.attestSolCollateral({ valueUsdCents: Math.floor(deposit.usdValue * 100) });
            } else {
              await this.attestCollateral({ collateralValueMist: String(usdMist) });
            }
          } catch (e) {
            console.error('[treasury/dispatch:cross-chain-mint] attest failed:', e instanceof Error ? e.message : e);
          }
          // Mint iUSD SPL directly to recipient on Solana
          const mintResult = await this.crossChainMintSol({
            recipientSolAddress: solAddr,
            amount: String(usdMist),
            sourceDigest: deposit.sourceDigest,
            recipientSuiAddress: intent.suiAddress,
          });
          if (mintResult.error) {
            console.error(`[treasury/dispatch:cross-chain-mint] mint failed: ${mintResult.error}, falling back to iusd-cache`);
            await attestAndMint('cross-chain-mint-fallback');
          } else {
            console.log(`[treasury/dispatch:cross-chain-mint] ${deposit.usdValue} iUSD SPL → ${solAddr.slice(0, 10)}… sig=${mintResult.signature?.slice(0, 12)}…`);
          }
          break;
        }
        case 0: // IUSD_CACHE (default)
        default: {
          if (route !== 0 && route !== 2 && route !== 7 && route !== 3 && route !== 8) {
            console.warn(`[treasury/dispatch:${routeName_}] route not yet implemented — falling back to iusd-cache`);
          }
          await attestAndMint('iusd-cache');
          await tryFillOpenQuest('iusd-cache');
          break;
        }
      }
    } catch (e) {
      console.error(`[treasury/dispatch:${routeName_}] threw:`, e instanceof Error ? e.message : e);
    }
    void action;
  }

  /** Resolve a Sui address to its Solana address via the SUIAMI roster. */
  private async _resolveRecipientSolAddress(
    recipientSuiAddress: string,
    hintSolAddress?: string,
  ): Promise<string | null> {
    // Client-provided hint takes priority (Seal-encrypted addresses resolved client-side)
    if (hintSolAddress && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(hintSolAddress)) return hintSolAddress;
    // Read cleartext chains from SUIAMI roster
    try {
      const addr = normalizeSuiAddress(recipientSuiAddress);
      const hex = addr.replace(/^0x/, '');
      const raw = new Uint8Array(32);
      for (let i = 0; i < 32; i++) raw[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      const addrB64 = btoa(String.fromCharCode(...raw));
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `{ object(address: "${SUIAMI_ROSTER_OBJ}") { dynamicField(name: { type: "address", bcs: "${addrB64}" }) { value { ... on MoveValue { json } } } } }`,
        }),
        signal: AbortSignal.timeout(8000),
      });
      const gql = await res.json() as any;
      const record = gql?.data?.object?.dynamicField?.value?.json;
      if (!record?.chains?.contents) return null;
      for (const { key, value } of record.chains.contents) {
        if (key === 'sol' && value) return value;
      }
    } catch {}
    return null;
  }

  /** Mint iUSD SPL tokens on Solana for a cross-chain mint intent. */
  async crossChainMintSol(params: {
    recipientSolAddress: string;
    amount: string;
    sourceDigest: string;
    recipientSuiAddress: string;
  }): Promise<{ signature?: string; ata?: string; error?: string }> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'No keeper key' };
    const mintAddress = (this.state as any).iusd_sol_mint as string | undefined;
    if (!mintAddress) return { error: 'iUSD SOL mint not created yet' };
    try {
      const keypair = ultronKeypair(this.env);
      const pubRaw = keypair.getPublicKey().toRawBytes();
      const mintPub = b58decode(mintAddress);
      const recipPub = b58decode(params.recipientSolAddress);
      const amount = BigInt(params.amount);
      // IKA-ready sign function: presign vector path will replace this
      const signFn = async (msg: Uint8Array) => {
        // Future: consume presign from DO state, compute partial, submit to IKA
        return await keypair.sign(msg);
      };
      const result = await mintSplTokens(signFn, pubRaw, mintPub, recipPub, amount, this._solRpcConfig);
      console.log(`[crossChainMintSol] minted ${params.amount} iUSD SPL to ${params.recipientSolAddress} sig=${result.signature}`);
      return result;
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** PAY route handler — ultron signs a USDC transfer from its own
   *  balance to the target address. The incoming coin has already
   *  landed in ultron's wallet, so we just split + forward. Fee-free
   *  from the user's perspective.
   */
  private async _forwardUsdcToTarget(
    coin: { address: string; balance: bigint; digest: string },
    target: string,
  ): Promise<void> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return;
    const keypair = ultronKeypair(this.env);
    const ultronAddr = normalizeSuiAddress(keypair.toSuiAddress());
    try {
      const tx = new Transaction();
      tx.setSender(ultronAddr);
      tx.transferObjects([tx.object(coin.address)], tx.pure.address(normalizeSuiAddress(target)));
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
      const txBytes = await tx.build({ client: transport as never });
      const { signature } = await keypair.signTransaction(txBytes);
      const { digest } = await raceExecuteTransaction(toBase64(txBytes), [signature]);
      console.log(`[treasury/dispatch:pay] forwarded USDC to ${target.slice(0, 10)}… digest=${digest}`);
    } catch (e) {
      console.error('[treasury/dispatch:pay] transfer failed:', e instanceof Error ? e.message : e);
    }
  }

  private async _watchSuiUsdcDeposits(): Promise<void> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return;
    const ultronAddr = this.getUltronAddress();
    if (!ultronAddr) return;

    const intents = ((this.state as any).deposit_intents ?? []) as Array<Record<string, any>>;
    const pending = intents.filter(i => i.status === 'pending');

    try {
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `query($a: SuiAddress!) {
            address(address: $a) {
              objects(filter: { type: "0x2::coin::Coin<${USDC_TYPE}>" }, first: 50) {
                nodes {
                  address
                  version
                  contents { json }
                  previousTransaction { digest }
                }
              }
            }
          }`,
          variables: { a: ultronAddr },
        }),
        signal: AbortSignal.timeout(8_000),
      });
      const data = await res.json() as {
        data?: { address?: { objects?: { nodes?: Array<{
          address: string;
          version: string;
          contents?: { json?: { balance?: string } };
          previousTransaction?: { digest?: string };
        }> } } };
      };
      const nodes = data?.data?.address?.objects?.nodes ?? [];
      if (nodes.length === 0) return;

      const cursor = (this.state as any).last_sui_usdc_cursor as string | undefined;

      // First run: set the cursor to the newest coin, match nothing.
      if (!cursor) {
        const newest = nodes[0]?.previousTransaction?.digest ?? '';
        if (newest) this.setState({ ...this.state, last_sui_usdc_cursor: newest } as any);
        return;
      }

      // Find all coins received since the cursor. Stops when we hit
      // the cursor digest — everything earlier is already processed.
      const fresh: Array<{ address: string; balance: bigint; digest: string }> = [];
      for (const n of nodes) {
        const dig = n.previousTransaction?.digest ?? '';
        if (!dig || dig === cursor) break;
        const rawBal = n.contents?.json?.balance ?? '0';
        const bal = BigInt(rawBal);
        if (bal === 0n) continue;
        fresh.push({ address: n.address, balance: bal, digest: dig });
      }
      if (fresh.length === 0) return;

      // Phase 2: tag is still the same 6-digit canonical value as
      // Phase 1, just with an internal (route, action, nonce) split.
      // The USDC match key stays `balance % 1_000_000` = intent.tag.
      // Routing happens in _dispatchMatchedIntent based on the
      // intent's stored route field (defaults to 0 = iusd-cache for
      // every Phase 1 entry in the table).
      const { routeName } = await import('../subcent-tag.js');
      let matched = 0;
      for (const coin of fresh) {
        const tag = Number(coin.balance % 1_000_000n);
        if (tag === 0) continue;
        const match = pending.find(p => p.tag === tag);
        if (!match) continue;
        const routeCode = Number(match.route ?? 0);
        console.log(`[TreasuryAgents] Sui USDC match: tag=${tag} route=${routeName(routeCode)} action=${match.action ?? 0} → ${String(match.suiAddress).slice(0, 10)}…`);
        // USDC is 1:1 USD at 6 decimals — divide raw by 1e6.
        await this._dispatchMatchedIntent(match, {
          usdValue: Number(coin.balance) / 1e6,
          sourceDigest: coin.digest,
          sourceChain: 'sui',
          suiCoin: { address: coin.address, balance: coin.balance },
        });
        matched++;
      }

      // Advance the cursor to the newest coin digest we just saw.
      const newCursor = nodes[0]?.previousTransaction?.digest ?? cursor;
      if (newCursor !== cursor) {
        this.setState({ ...this.state, last_sui_usdc_cursor: newCursor } as any);
      }
      if (matched > 0) {
        console.log(`[TreasuryAgents] Sui USDC watcher matched ${matched} deposit(s)`);
      }
    } catch (e) {
      console.warn('[TreasuryAgents] Sui USDC watcher failed:', e instanceof Error ? e.message : e);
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

  /** Sweep NS → USDC → iUSD. Ultron should never hold NS — always convert back to iUSD (backed by XAUM + USDC + SUI). */
  private async _sweepNsToIusd(): Promise<void> {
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

    console.log(`[TreasuryAgents] Sweeping ${Number(totalNs) / 1e6} NS → USDC → iUSD`);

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

      // Mint iUSD backed by the USDC received
      // TODO: attest USDC as collateral + mint iUSD once iUSD/USDC pool exists
      // For now, USDC stays in ultron as liquid reserves
    } catch (err) {
      console.error('[TreasuryAgents] NS sweep failed:', err instanceof Error ? err.message : err);
    }
  }

  /** Deliberate on active Shades — TTL, name-already-registered check, agent voting, iUSD return */
  private async _deliberateShades(): Promise<void> {
    const shades = ((this.state as any).shades ?? []) as ShadeOrder[];
    const active = shades.filter(s => s.status === 'active');
    if (active.length === 0) return;

    const now = Date.now();
    const IUSD_TYPE = `${TreasuryAgents.IUSD_PKG}::iusd::IUSD`;
    const SHADE_TTL = 7 * 86_400_000; // 7 day TTL — stale Shades auto-expire
    let changed = false;

    for (const shade of active) {
      if (now - shade.lastChecked < 60_000) continue;
      shade.lastChecked = now;
      changed = true;

      // On-chain orders (have objectId) are already funded — skip
      // balance-based deliberation. Only check name-registered + grace expiry.
      if ((shade as any).objectId) {
        try {
          const nameCheck = await raceJsonRpc<string | null>('suix_resolveNameServiceAddress', [`${shade.domain}.sui`]).catch(() => null);
          if (nameCheck) {
            shade.status = 'cancelled';
            shade.deliberation = `${shade.domain}.sui already registered (${String(nameCheck).slice(0, 10)}…) — on-chain order can be cancelled`;
            continue;
          }
        } catch {}
        if (now >= shade.graceEndMs) {
          shade.status = 'executed';
          shade.deliberation = 'grace expired — ShadeExecutorAgent handles registration';
          continue;
        }
        shade.deliberation = `on-chain order ${String((shade as any).objectId).slice(0, 10)}… — funded, awaiting grace expiry`;
        continue;
      }

      // TTL — stale Shades expire and return iUSD
      if (now - shade.created > SHADE_TTL && now < shade.graceEndMs - 86_400_000) {
        shade.status = 'cancelled';
        shade.deliberation = `TTL expired (${Math.floor((now - shade.created) / 86_400_000)}d old) — iUSD returned to holder`;
        console.log(`[TreasuryAgents] Shade ${shade.domain}.sui TTL expired`);
        continue;
      }

      // Check if name is already registered (no longer in grace)
      try {
        const nameCheck = await raceJsonRpc<string | null>('suix_resolveNameServiceAddress', [`${shade.domain}.sui`]).catch(() => null);
        if (nameCheck) {
          // Name is registered — Shade is moot, return iUSD
          shade.status = 'cancelled';
          shade.deliberation = `${shade.domain}.sui already registered (${String(nameCheck).slice(0, 10)}…) — iUSD returned`;
          console.log(`[TreasuryAgents] Shade ${shade.domain}.sui: name already registered, cancelled`);
          continue;
        }
      } catch {
        // RPC error "Name has expired" means still in grace — Shade is valid
      }

      // Check if grace has expired — time to execute
      if (now >= shade.graceEndMs) {
        shade.status = 'executed';
        shade.deliberation = 'grace expired — ShadeExecutorAgent handles registration, iUSD used for mint';
        console.log(`[TreasuryAgents] Shade ${shade.domain}.sui: grace expired, executing`);
        continue;
      }

      // Check holder's iUSD balance
      try {
        const balGql = await fetch(GQL_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: `{ address(address: "${shade.holder}") { balances { nodes { coinType { repr } totalBalance } } } }` }),
        });
        const balData = await balGql.json() as any;
        let iusdBal = 0;
        for (const n of (balData?.data?.address?.balances?.nodes ?? [])) {
          if (n.coinType.repr === IUSD_TYPE) iusdBal = Number(n.totalBalance) / 1e9;
        }

        if (iusdBal >= shade.thresholdUsd) {
          shade.deliberation = `healthy: $${iusdBal.toFixed(2)} iUSD >= $${shade.thresholdUsd.toFixed(2)} threshold`;
        } else {
          const deficit = shade.thresholdUsd - iusdBal;
          const timeToGrace = shade.graceEndMs - now;
          const hoursLeft = Math.floor(timeToGrace / 3_600_000);

          // RAGTAG votes
          const ultronVote = iusdBal < shade.thresholdUsd * 0.3 ? 'cancel' : 'hold';
          const enochVote = hoursLeft > 48 ? 'hold' : 'cancel';
          const malachiVote = 'cancel'; // ruthless
          const coulsonVote = 'hold'; // glistens, never sweats
          const leopoldVote = deficit > 5 ? 'cancel' : 'hold'; // engineer — can we build a route to cover?

          const votes = [ultronVote, enochVote, malachiVote, coulsonVote, leopoldVote];
          const cancelVotes = votes.filter(v => v === 'cancel').length;
          const shouldCancel = cancelVotes >= 3;

          shade.deliberation = [
            `$${iusdBal.toFixed(2)}/$${shade.thresholdUsd.toFixed(2)} (deficit:$${deficit.toFixed(2)})`,
            `ultron:${ultronVote} enoch:${enochVote} malachi:${malachiVote} coulson:${coulsonVote} leopold:${leopoldVote}`,
            shouldCancel ? 'VERDICT: liquidate — iUSD returned' : `VERDICT: hold — ${hoursLeft}h to grace`,
          ].join(' | ');

          if (shouldCancel) {
            shade.status = 'liquidated';
            console.log(`[TreasuryAgents] Shade ${shade.domain}.sui LIQUIDATED: ${shade.deliberation}`);
          }
        }
      } catch (err) {
        shade.deliberation = `check failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (changed) {
      this.setState({ ...this.state, shades } as any);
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

  /** Sibyl SOL/USD oracle — Pyth Hermes → Binance fallback */
  private async _fetchSolPrice(): Promise<number | null> {
    try {
      const r = await fetch('https://hermes.pyth.network/v2/updates/price/latest?ids[]=0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d', { signal: AbortSignal.timeout(PRICE_FEED_TIMEOUT_MS) });
      const d = await r.json() as { parsed?: Array<{ price?: { price?: string; expo?: number } }> };
      const p = d.parsed?.[0]?.price;
      if (p?.price) return Number(p.price) * Math.pow(10, Number(p.expo ?? 0));
    } catch {}
    try {
      const r = await fetch('https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT', { signal: AbortSignal.timeout(PRICE_FEED_TIMEOUT_MS) });
      const d = await r.json() as { price?: string };
      if (d.price) return parseFloat(d.price);
    } catch {}
    return null;
  }

  // ─── OpenCLOB: Kamino Lend execution ────────────────────────────────

  private static readonly KAMINO_API = 'https://api.kamino.finance';
  private static readonly KAMINO_MARKET = '7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF';
  private static readonly KAMINO_SOL_RESERVE = '2gc9Dm1eB6UgVYFBUN9bWks6Kes9PbWSaPaa9DqyvEiN';
  private static readonly KAMINO_USDC_RESERVE = 'D1cqtVThyebK9KXKGXrCEuiqaNf5L4hXcsLvBMiLevHa';
  private get _solRpcs(): string[] {
    return [
      ...(this.env.HELIUS_API_KEY ? [`https://mainnet.helius-rpc.com/?api-key=${this.env.HELIUS_API_KEY}`] : []),
      // Public fallbacks. api.mainnet-beta.solana.com frequently
      // rate-limits CF egress IPs, so keep others ahead of it.
      'https://solana-rpc.publicnode.com',
      'https://api.mainnet-beta.solana.com',
      'https://rpc.ankr.com/solana',
    ];
  }

  /** Deposit SOL into Kamino Lend. Returns Solana tx signature. */
  private async _depositToKamino(solAmount: number): Promise<string> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) throw new Error('No keeper key');
    const keypair = ultronKeypair(this.env);
    const solAddr = ULTRON_SOL_ADDRESS;

    // 1. Get unsigned deposit tx from Kamino REST API
    const resp = await fetch(`${TreasuryAgents.KAMINO_API}/ktx/klend/deposit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wallet: solAddr,
        market: TreasuryAgents.KAMINO_MARKET,
        reserve: TreasuryAgents.KAMINO_SOL_RESERVE,
        amount: solAmount.toFixed(9),
      }),
      signal: AbortSignal.timeout(LONG_FETCH_TIMEOUT_MS),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Kamino API ${resp.status}: ${text}`);
    }

    const { transaction: txBase64 } = await resp.json() as { transaction: string };
    if (!txBase64) throw new Error('Kamino API returned no transaction');

    // 2. Decode the base64 VersionedTransaction
    const txRaw = Uint8Array.from(atob(txBase64), c => c.charCodeAt(0));

    // VersionedTransaction format: first byte = 0x80 (versioned flag)
    // We need to sign the message portion with Ed25519
    // Solana VersionedTransaction: [signatures_count, ...signatures, message_bytes]
    // The Kamino API returns an unsigned tx — we need to insert our signature

    // 3. Extract message bytes for signing
    // For a versioned tx: byte 0 = prefix (0x80), then compact-u16 sig count, then sigs, then message
    // Actually the raw bytes from Kamino are a serialized VersionedTransaction
    // We need to: parse sig count, skip empty sig slots, sign the message, insert sig

    // Compact-u16 decode for signature count
    let offset = 0;
    let sigCount = txRaw[offset];
    offset += 1;
    if (sigCount >= 0x80) {
      sigCount = (sigCount & 0x7f) | (txRaw[offset] << 7);
      offset += 1;
    }

    // Skip empty signature slots (each 64 bytes)
    const sigStart = offset;
    offset += sigCount * 64;

    // Message bytes = everything after signatures
    const messageBytes = txRaw.slice(offset);

    // 4. Sign the message with Ed25519 (IKA dWallet keypair)
    const signature = await keypair.sign(messageBytes);

    // 5. Insert signature into the first slot
    const signedTx = new Uint8Array(txRaw.length);
    signedTx.set(txRaw);
    signedTx.set(signature, sigStart); // first sig slot

    // 6. Submit to Solana
    const signedB64 = btoa(String.fromCharCode(...signedTx));

    for (const rpc of this._solRpcs) {
      try {
        const r = await fetch(rpc, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1,
            method: 'sendTransaction',
            params: [signedB64, { encoding: 'base64', skipPreflight: false }],
          }),
          signal: AbortSignal.timeout(LONG_FETCH_TIMEOUT_MS),
        });
        const d = await r.json() as { result?: string; error?: { message?: string } };
        if (d.result) {
          console.log(`[OpenCLOB] Kamino Lend deposit: ${solAmount.toFixed(4)} SOL, tx: ${d.result}`);

          // Track position for proof of reserves
          const positions = ((this.state as any).kamino_positions ?? []) as Array<Record<string, any>>;
          positions.push({
            reserve: 'SOL',
            amount: solAmount,
            depositTx: d.result,
            depositedAt: Date.now(),
            purpose: 'idle-yield',
          });
          this.setState({ ...this.state, kamino_positions: positions } as any);

          return d.result;
        }
        if (d.error) console.warn(`[OpenCLOB] Kamino submit to ${rpc}: ${d.error.message}`);
      } catch { /* try next */ }
    }

    throw new Error('Kamino deposit tx submission failed on all RPCs');
  }

  /** Deposit USDC into Kamino Lend. Amount in USDC units (6 decimals). Returns Solana tx signature. */
  private async _depositUsdcToKamino(usdcAmount: number): Promise<string> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) throw new Error('No keeper key');
    const keypair = ultronKeypair(this.env);
    const solAddr = ULTRON_SOL_ADDRESS;

    // 1. Get unsigned deposit tx from Kamino REST API
    const resp = await fetch(`${TreasuryAgents.KAMINO_API}/ktx/klend/deposit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wallet: solAddr,
        market: TreasuryAgents.KAMINO_MARKET,
        reserve: TreasuryAgents.KAMINO_USDC_RESERVE,
        amount: usdcAmount.toFixed(6),
      }),
      signal: AbortSignal.timeout(LONG_FETCH_TIMEOUT_MS),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Kamino USDC API ${resp.status}: ${text}`);
    }

    const { transaction: txBase64 } = await resp.json() as { transaction: string };
    if (!txBase64) throw new Error('Kamino API returned no transaction');

    // 2. Decode the base64 VersionedTransaction
    const txRaw = Uint8Array.from(atob(txBase64), c => c.charCodeAt(0));

    // 3. Extract message bytes for signing (same format as SOL deposit)
    let offset = 0;
    let sigCount = txRaw[offset];
    offset += 1;
    if (sigCount >= 0x80) {
      sigCount = (sigCount & 0x7f) | (txRaw[offset] << 7);
      offset += 1;
    }

    const sigStart = offset;
    offset += sigCount * 64;

    const messageBytes = txRaw.slice(offset);

    // 4. Sign the message with Ed25519
    const signature = await keypair.sign(messageBytes);

    // 5. Insert signature into the first slot
    const signedTx = new Uint8Array(txRaw.length);
    signedTx.set(txRaw);
    signedTx.set(signature, sigStart);

    // 6. Submit to Solana
    const signedB64 = btoa(String.fromCharCode(...signedTx));

    for (const rpc of this._solRpcs) {
      try {
        const r = await fetch(rpc, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1,
            method: 'sendTransaction',
            params: [signedB64, { encoding: 'base64', skipPreflight: false }],
          }),
          signal: AbortSignal.timeout(LONG_FETCH_TIMEOUT_MS),
        });
        const d = await r.json() as { result?: string; error?: { message?: string } };
        if (d.result) {
          console.log(`[OpenCLOB] Kamino USDC deposit: ${usdcAmount.toFixed(2)} USDC, tx: ${d.result}`);

          // Track position for proof of reserves
          const positions = ((this.state as any).kamino_positions ?? []) as Array<Record<string, any>>;
          positions.push({
            reserve: 'USDC',
            amount: usdcAmount,
            depositTx: d.result,
            depositedAt: Date.now(),
            purpose: 'idle-yield',
          });
          this.setState({ ...this.state, kamino_positions: positions } as any);

          return d.result;
        }
        if (d.error) console.warn(`[OpenCLOB] Kamino USDC submit to ${rpc}: ${d.error.message}`);
      } catch { /* try next */ }
    }

    throw new Error('Kamino USDC deposit tx submission failed on all RPCs');
  }

  /** Query USDC SPL token balance for a Solana address. Returns balance in USDC units (6 decimals). */
  /** Derive the Associated Token Account address for a wallet + mint (base58 strings). */
  private async _deriveAta(wallet: string, mint: string): Promise<string> {
    const pda = await deriveATA(b58decode(wallet), b58decode(mint));
    return b58encode(pda);
  }

  private async _getSolanaUsdcBalance(solAddress: string): Promise<number> {
    // Query USDC balance via getTokenAccountBalance on the ATA.
    const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    let ata: string;
    try {
      ata = await this._deriveAta(solAddress, USDC_MINT);
    } catch {
      ata = '27kwRYini6NhoyCjeSf7MnxEHjTtXDorpYhU3DuWXbWj'; // ultron fallback
    }
    console.log(`[USDC balance] ATA for ${solAddress.slice(0, 8)}…: ${ata}`);
    const rpcs = [
      ...(this.env.HELIUS_API_KEY ? [`https://mainnet.helius-rpc.com/?api-key=${this.env.HELIUS_API_KEY}`] : []),
      'https://api.mainnet-beta.solana.com',
    ];
    for (const rpc of rpcs) {
      try {
        const res = await fetch(rpc, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1,
            method: 'getTokenAccountBalance',
            params: [ata],
          }),
          signal: AbortSignal.timeout(10000),
        });
        const data = await res.json() as any;
        if (data.error) { console.warn(`[USDC balance] ${rpc.slice(0, 30)}… error:`, data.error.message); continue; }
        const uiStr = data?.result?.value?.uiAmountString;
        if (uiStr != null) return parseFloat(uiStr);
        return 0;
      } catch { continue; }
    }
    return 0;
  }

  // ─── OpenCLOB: iUSD SPL on Solana (BAM native mint) ─────────────────

  private get _solRpcConfig(): SolanaRpcConfig {
    return {
      rpcs: this._solRpcs,
      timeout: 15000,
      heliusApiKey: this.env.HELIUS_API_KEY,
    };
  }

  /** Porygon-Z Agility v2 — inbound iUSD SPL credit handler.
   *
   *  Invoked by the Helius webhook fan-out when it spots an incoming
   *  iUSD SPL transfer to sol@ultron. We verify the mint matches
   *  ultron's iUSD SPL mint stored in DO state, resolve the Solana
   *  sender to its Sui identity via a stubbed lookup (TODO: real
   *  reverse-SUIAMI roster scan), record the inbound in state, and
   *  would call the existing `mintIusd` BAM v2 path to mint iUSD on
   *  Sui against the credit. Per v2 scope, we stop short of the real
   *  mint call and only log `[agility-v2] WOULD mint …`. Swapping the
   *  log for a live `mintIusd` invocation is the v3 move.
   *
   *  Callers: worker route handler in server/index.ts via the
   *  `/?agility-inbound` fetch path. No external auth: the
   *  TreasuryAgents DO is already gated by `authedTreasuryStub`.
   */
  async processAgilityInbound(params: {
    fromSolAddress: string;
    amountRaw: string;
    mintAddress: string;
    sig: string;
  }): Promise<{ ok: boolean; reason?: string; suiAddress?: string; wouldMint?: string }> {
    const { fromSolAddress, amountRaw, mintAddress, sig } = params;
    if (!fromSolAddress || !amountRaw || !mintAddress) {
      return { ok: false, reason: 'missing params' };
    }

    // Verify the mint is ultron's canonical iUSD SPL mint
    const expectedMint = (this.state as any).iusd_sol_mint as string | undefined;
    if (!expectedMint) {
      console.log(`[agility-v2] skip: iusd_sol_mint not set in DO state (sig ${sig})`);
      return { ok: false, reason: 'iusd_sol_mint not set' };
    }
    if (mintAddress !== expectedMint) {
      console.log(`[agility-v2] skip: mint ${mintAddress} != expected ${expectedMint} (sig ${sig})`);
      return { ok: false, reason: 'mint mismatch' };
    }

    // Resolve sol sender → Sui address
    // TODO(agility-v3): replace with real reverse SUIAMI roster scan.
    // The forward lookup (`_resolveRecipientSolAddress`) walks a dynamic
    // field by Sui address key; the reverse direction requires
    // iterating all roster entries, which is nontrivial. For v2 we
    // honour a single hardcoded mapping: sol@ultron → 0xa84ceb…b3c3.
    // Any other sender falls through and we log + skip.
    const suiAddress = this._reverseResolveSolToSui(fromSolAddress);
    if (!suiAddress) {
      console.log(`[agility-v2] skip: no Sui identity for sol sender ${fromSolAddress} (sig ${sig})`);
      return { ok: false, reason: 'unknown sender' };
    }

    // Record the inbound credit in DO state for /api/agility/status
    const inbounds: AgilityInbound[] = ((this.state as any).agilityInbounds as AgilityInbound[] | undefined) ?? [];
    const entry: AgilityInbound = {
      sig,
      fromSolAddress,
      suiAddress,
      amountRaw,
      mintAddress,
      ts: Date.now(),
      status: 'detected',
    };
    // Dedup on sig — webhook retries shouldn't double-record
    const already = inbounds.find(e => e.sig === sig);
    if (!already) {
      inbounds.unshift(entry);
      // Cap at 100 entries
      if (inbounds.length > 100) inbounds.length = 100;
      this.setState({ ...this.state, agilityInbounds: inbounds } as any);
    }

    // v2 stop-short: log the intended mint without executing it. The
    // real call would be `this.mintIusd({ recipient: suiAddress,
    // collateralValueMist: amountRaw, mintAmount: amountRaw,
    // callerAddress: this.getUltronAddress() })` — wiring it live
    // belongs in the v3 move once we've validated detection + lookup
    // end-to-end on a real Helius payload.
    console.log(`[agility-v2] WOULD mint ${amountRaw} iUSD to ${suiAddress} for inbound ${sig}`);
    return { ok: true, suiAddress, wouldMint: amountRaw };
  }

  /** Stubbed reverse lookup: Solana address → Sui address.
   *  v2 honours a single hardcoded mapping for ultron's own sol
   *  address. v3 will scan the SUIAMI roster for any entry whose
   *  `sol` chain field matches. */
  private _reverseResolveSolToSui(solAddress: string): string | null {
    const ULTRON_SOL = 'GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW';
    const ULTRON_SUI = '0xa84cebfde3f0522cd893263d5208a633cd226a1585249b32f02d77438094b3c3';
    if (solAddress === ULTRON_SOL) return ULTRON_SUI;
    return null;
  }

  /** BAM Mint: mint iUSD SPL tokens on Solana to a recipient.
   *  Called after Sibyl attests collateral value on Sui. */
  @callable()
  async bamMintIusdSol(params: {
    recipientSolAddress: string;
    amount: string; // raw units (9 decimals)
    callerAddress?: string;
  }): Promise<{ ata?: string; signature?: string; error?: string }> {
    const authErr = this.requireUltronCaller(params?.callerAddress); if (authErr) return { error: authErr };
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'No keeper key' };

    const mintAddress = (this.state as any).iusd_sol_mint as string | undefined;
    if (!mintAddress) return { error: 'iUSD SOL mint not created yet — call createIusdSolMint first' };

    try {
      const keypair = ultronKeypair(this.env);
      const pubRaw = keypair.getPublicKey().toRawBytes();
      const mintPub = b58decode(mintAddress);
      const recipPub = b58decode(params.recipientSolAddress);
      const amount = BigInt(params.amount);

      const signFn = async (msg: Uint8Array) => {
        return await keypair.sign(msg);
      };

      const result = await mintSplTokens(signFn, pubRaw, mintPub, recipPub, amount, this._solRpcConfig);
      console.log(`[OpenCLOB] BAM minted ${params.amount} iUSD SPL to ${params.recipientSolAddress}`);

      // Track in squids
      const squids = this.state.squids ?? { total: 0, by_chain: { sui: 0, btc: 0, eth: 0, sol: 0 }, iusd_minted: 0, geo: [] };
      squids.iusd_minted++;
      this.setState({ ...this.state, squids });

      return result;
    } catch (err) {
      const errStr = err instanceof Error ? err.stack || err.message : String(err);
      console.error('[OpenCLOB] bamMintIusdSol error:', errStr);
      return { error: errStr };
    }
  }

  // ─── iUSD Purchase Route (ultron acquires NS for user) ──────────────

  private static readonly DB_PACKAGE = '0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497';
  private static readonly DB_DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';
  private static readonly DB_IUSD_USDC_POOL = '0x38df72f5d07607321d684ed98c9a6c411c0b8968e100a1cd90a996f912cd6ce1';
  private static readonly DB_IUSD_USDC_POOL_INITIAL_SHARED_VERSION = 832866334;
  private static readonly DB_NS_USDC_POOL = '0x0c0fdd4008740d81a8a7d4281322aee71a1b62c449eb5b142656753d89ebc060';
  private static readonly DB_NS_USDC_POOL_INITIAL_SHARED_VERSION = 414947421;
  private static readonly USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
  private static readonly NS_TYPE = '0x5145494a5f5100e645e4b0aa950fa6b68f614e8c59e17bc5ded3495123a79178::ns::NS';
  private static readonly IUSD_TYPE = `${TreasuryAgents.IUSD_PKG}::iusd::IUSD`; // 500 DEEP (6 decimals)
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
      const squids: SquidStats = this.state.squids ?? { total: 0, by_chain: { sui: 0, btc: 0, eth: 0, sol: 0 }, iusd_minted: 0, geo: [] };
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

  // ─── Recover iUSD from shared BM → send to recipient ─────────────
  private async _recoverSharedBm(params: {
    recipient: string;
    bmId?: string;
  }): Promise<{ digest?: string; iusdRecovered?: string; usdcRecovered?: string; error?: string }> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'No ultron key' };
    const SHARED_BM = params.bmId || '0x8be5690bd1335e5f7b4f7cd46dd6ae9bebeba7f325b93abe6cd4d386d78cc765';
    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const recipientAddr = normalizeSuiAddress(params.recipient);
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

      const tx = new Transaction();
      tx.setSender(ultronAddr);
      const bm = tx.object(SHARED_BM);

      const [iusdCoin] = tx.moveCall({
        target: `${DB_BM_PACKAGE}::balance_manager::withdraw_all`,
        typeArguments: [IUSD_TYPE],
        arguments: [bm],
      });
      const [usdcCoin] = tx.moveCall({
        target: `${DB_BM_PACKAGE}::balance_manager::withdraw_all`,
        typeArguments: [USDC_TYPE],
        arguments: [bm],
      });

      tx.transferObjects([iusdCoin, usdcCoin], tx.pure.address(recipientAddr));

      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);
      console.log(`[recover-shared-bm] Recovered from ${SHARED_BM} → ${recipientAddr}, digest=${digest}`);
      return { digest };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[recover-shared-bm] error:', msg);
      return { error: msg };
    }
  }

  // ─── Shade proxy: ultron fronts the SUI deposit ──────────────────
  // User never needs SUI. Ultron builds + signs the shade::create
  // commitment using its own SUI. The commitment targets the USER's
  // address so the name registers to them at grace expiry. The
  // ShadeExecutorAgent alarm fires the execute() call server-side.
  private async _shadeProxy(params: {
    label: string;
    targetAddress: string;
    graceEndMs?: number;
  }): Promise<{ digest?: string; orderId?: string; depositMist?: string; depositUsd?: number; error?: string }> {
    if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'Cache offline' };
    const { label, targetAddress } = params;
    if (!label || !targetAddress) return { error: 'Missing label or targetAddress' };

    try {
      const keypair = ultronKeypair(this.env);
      const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
      const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
      const { SuinsClient } = await import('@mysten/suins');

      // SUI price
      let suiPrice = 0;
      try {
        const pr = await fetch('https://hermes.pyth.network/v2/updates/price/latest?ids[]=0x23d7315113f5b1d3ba7a83604c44b94d79f4fd69af77f804fc7f920a6dc65744&parsed=true');
        const pj = await pr.json() as any;
        suiPrice = Number(pj?.parsed?.[0]?.price?.price ?? 0) * Math.pow(10, Number(pj?.parsed?.[0]?.price?.expo ?? 0));
      } catch {}
      if (suiPrice <= 0) return { error: 'SUI price unavailable' };

      // Calculate deposit
      const suinsClient = new SuinsClient({ client: transport as never, network: 'mainnet' });
      const domain = `${label}.sui`;
      const [rawPrice, discountMap] = await Promise.all([
        suinsClient.calculatePrice({ name: domain, years: 1 }),
        suinsClient.getCoinTypeDiscount(),
      ]);
      const { mainPackage } = await import('@mysten/suins');
      const nsKey = mainPackage.mainnet.coins.NS.type.replace(/^0x/, '');
      const discountPct = discountMap.get(nsKey) ?? 0;
      const discountedUsd = (rawPrice * (1 - discountPct / 100)) / 1e6;
      const depositMist = BigInt(Math.ceil(discountedUsd / suiPrice * 1.10 * 1e9));
      const depositUsd = Number(depositMist) / 1e9 * suiPrice;

      // Grace end — if caller didn't provide, query the name's
      // expiration and add the 30-day grace window.
      let graceEndMs = params.graceEndMs ?? 0;
      if (!graceEndMs) {
        try {
          const nameRes = await transport.query({
            variables: {},
            query: `query { nameRecord: resolveSuiNsAddress(domain: "${domain}") }`,
          });
          // If the name is expired, grace = expiry + 30 days.
          // Use current time + 30 days as safe default.
          graceEndMs = Date.now() + 30 * 24 * 60 * 60 * 1000;
        } catch {
          graceEndMs = Date.now() + 30 * 24 * 60 * 60 * 1000;
        }
      }

      // Generate salt + commitment
      const saltBytes = crypto.getRandomValues(new Uint8Array(32));
      const saltHex = Array.from(saltBytes, b => b.toString(16).padStart(2, '0')).join('');

      // Build commitment: keccak256(domain_bytes || bcs_u64(graceEndMs) || bcs_address(target) || salt)
      const domainBytes = new TextEncoder().encode(label);
      const msBytes = new Uint8Array(8);
      new DataView(msBytes.buffer).setBigUint64(0, BigInt(graceEndMs), true);
      const addrHex = normalizeSuiAddress(targetAddress).replace(/^0x/, '');
      const addrBytes = new Uint8Array(addrHex.length / 2);
      for (let i = 0; i < addrBytes.length; i++) addrBytes[i] = parseInt(addrHex.slice(i * 2, i * 2 + 2), 16);

      const preimage = new Uint8Array(domainBytes.length + msBytes.length + addrBytes.length + saltBytes.length);
      let off = 0;
      preimage.set(domainBytes, off); off += domainBytes.length;
      preimage.set(msBytes, off); off += msBytes.length;
      preimage.set(addrBytes, off); off += addrBytes.length;
      preimage.set(saltBytes, off);

      const { keccak_256 } = await import('@noble/hashes/sha3.js');
      const commitment = keccak_256(preimage);

      // Pre-check: does ultron have enough for the deposit?
      // iUSD path needs only gas SUI; SUI path needs deposit + gas.
      const gasBudget = 50_000_000n; // 0.05 SUI
      const ultronBalRes = await transport.query({
        query: `query($a:SuiAddress!){ address(address:$a){ suiBal: balance(coinType:"0x2::sui::SUI"){ totalBalance } iusdBal: balance(coinType:"${IUSD_TYPE}"){ totalBalance } } }`,
        variables: { a: ultronAddr },
      });
      const ultronSuiBal = BigInt((ultronBalRes.data as any)?.address?.suiBal?.totalBalance ?? '0');
      const ultronIusdBal = BigInt((ultronBalRes.data as any)?.address?.iusdBal?.totalBalance ?? '0');
      const iusdDepositMist = BigInt(Math.ceil(depositUsd * 1.10 * 1e9));
      const hasEnoughIusd = ultronIusdBal >= iusdDepositMist;
      const hasEnoughSui = ultronSuiBal >= (depositMist + gasBudget);
      if (!hasEnoughIusd && !hasEnoughSui) {
        const haveIusd = (Number(ultronIusdBal) / 1e9).toFixed(2);
        const haveSui = (Number(ultronSuiBal) / 1e9 * suiPrice).toFixed(2);
        const needUsd = depositUsd.toFixed(2);
        return { error: `Cache has $${haveIusd} iUSD + $${haveSui} SUI, shade needs $${needUsd}. Top up ultron or try a 5+ char name (~$8).` };
      }
      // Gas check — even iUSD path needs SUI for gas
      if (ultronSuiBal < gasBudget) {
        return { error: `Ultron needs gas SUI (has ${(Number(ultronSuiBal) / 1e9).toFixed(4)} SUI, needs 0.05)` };
      }

      // Build PTB — use iUSD deposit via create_stable<IUSD>.
      // If ultron has enough iUSD, deposit iUSD directly (no
      // SUI needed for deposit). Fall back to SUI create() if no iUSD.
      const SHADE_PKG = '0xb9227899ff439591c6d51a37bca2a9bde03cea3e28f12866c0d207034d1c9203';
      const SHADE_V5_PKG = '0x9978db0aa0283b4f9fee41a0b98bff91cfed548693766e2036317f9ee77e3837';

      // Check ultron's iUSD balance — prefer iUSD deposit
      const iusdBalRes = await transport.query({
        query: `query($a:SuiAddress!){ address(address:$a){ objects(filter:{type:"0x2::coin::Coin<${IUSD_TYPE}>"}, first:10){ nodes{ address version digest contents{json} } } } }`,
        variables: { a: ultronAddr },
      });
      const iusdCoins = ((iusdBalRes.data as any)?.address?.objects?.nodes ?? [])
        .map((n: any) => ({ objectId: n.address, version: String(n.version), digest: n.digest, balance: BigInt(n.contents?.json?.balance ?? '0') }))
        .filter((c: any) => c.balance > 0n)
        .sort((a: any, b: any) => (a.balance > b.balance ? -1 : 1));
      const iusdTotal = iusdCoins.reduce((s: bigint, c: any) => s + c.balance, 0n);

      const tx = new Transaction();
      tx.setSender(ultronAddr);

      if (iusdTotal >= iusdDepositMist && iusdCoins.length > 0) {
        // iUSD path — zero SUI needed for deposit
        const iusdCoin = tx.objectRef({ objectId: iusdCoins[0].objectId, version: iusdCoins[0].version, digest: iusdCoins[0].digest });
        if (iusdCoins.length > 1) {
          tx.mergeCoins(iusdCoin, iusdCoins.slice(1).map((c: any) => tx.objectRef({ objectId: c.objectId, version: c.version, digest: c.digest })));
        }
        const [iusdForDeposit] = tx.splitCoins(iusdCoin, [tx.pure.u64(iusdDepositMist)]);
        tx.moveCall({
          target: `${SHADE_V5_PKG}::shade::create_stable`,
          typeArguments: [IUSD_TYPE],
          arguments: [
            iusdForDeposit,
            tx.pure.vector('u8', Array.from(commitment)),
            tx.pure.vector('u8', []),
          ],
        });
        tx.transferObjects([iusdCoin], tx.pure.address(ultronAddr));
      } else {
        // SUI fallback
        const [depositCoin] = tx.splitCoins(tx.gas, [tx.pure.u64(depositMist)]);
        tx.moveCall({
          target: `${SHADE_PKG}::shade::create`,
          arguments: [
            depositCoin,
            tx.pure.vector('u8', Array.from(commitment)),
            tx.pure.vector('u8', []),
          ],
        });
      }

      const txBytes = await tx.build({ client: transport as never });
      const sig = await keypair.signTransaction(txBytes);
      const digest = await this._submitTx(txBytes, sig.signature);

      // Look up the created shade order object (retry twice for indexing lag).
      // Match either the legacy ShadeOrder (SUI-denominated) or the new
      // StableShadeOrder<T> (iUSD-denominated) — both come out of this flow.
      const wasStable = iusdTotal >= iusdDepositMist && iusdCoins.length > 0;
      let orderId = '';
      let orderInitialSharedVersion = 0;
      for (let attempt = 0; attempt < 2 && !orderId; attempt++) {
        await new Promise(r => setTimeout(r, attempt === 0 ? TX_INDEX_WAIT_MS : 3000));
        try {
          const fxRes = await transport.query({
            query: `query($d: String!) { transaction(digest: $d) { effects { objectChanges { nodes { address idCreated outputState { version owner { __typename ... on Shared { initialSharedVersion } } asMoveObject { contents { type { repr } } } } } } } } }`,
            variables: { d: digest },
          });
          const nodes = ((fxRes.data as any)?.transaction?.effects?.objectChanges?.nodes ?? []) as any[];
          for (const n of nodes) {
            if (!n?.idCreated) continue;
            const typeRepr = n.outputState?.asMoveObject?.contents?.type?.repr ?? '';
            const isShadeType = typeRepr.includes('::shade::ShadeOrder') || typeRepr.includes('::shade::StableShadeOrder');
            if (!isShadeType) continue;
            orderId = n.address;
            const isv = n.outputState?.owner?.initialSharedVersion;
            if (isv !== undefined) orderInitialSharedVersion = Number(isv);
            break;
          }
        } catch {}
      }
      // Fallback: use digest-prefixed ID so deliberation still recognizes
      // this as an on-chain order and skips balance-based liquidation.
      if (!orderId) orderId = `digest:${digest}`;

      // Schedule with ShadeExecutorAgent (keyed by target user address).
      // Stable orders must use /?schedule-stable so the executor knows
      // to use execute_stable + iUSD→USDC→NS swap instead of the legacy
      // SUI-only execute path.
      const normalTarget = normalizeSuiAddress(targetAddress);
      if (orderId && !orderId.startsWith('digest:')) {
        try {
          const shadeStub = this.env.ShadeExecutorAgent?.get(
            this.env.ShadeExecutorAgent.idFromName(normalTarget),
          );
          if (shadeStub) {
            if (wasStable) {
              if (!orderInitialSharedVersion) {
                console.warn('[shade-proxy] stable order missing initialSharedVersion — skipping schedule');
              } else {
                await shadeStub.fetch(new Request('https://shade-do/?schedule-stable', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    objectId: orderId,
                    domain: label,
                    executeAfterMs: graceEndMs,
                    targetAddress: normalTarget,
                    salt: saltHex,
                    ownerAddress: normalTarget,
                    depositMist: iusdDepositMist.toString(),
                    initialSharedVersion: orderInitialSharedVersion,
                    coinType: IUSD_TYPE,
                  }),
                }));
                console.log(`[shade-proxy] scheduled STABLE order ${orderId.slice(0,10)}… isv=${orderInitialSharedVersion}`);
              }
            } else {
              await shadeStub.fetch(new Request('https://shade-do/?schedule', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  objectId: orderId,
                  domain: label,
                  executeAfterMs: graceEndMs,
                  targetAddress: normalTarget,
                  salt: saltHex,
                  ownerAddress: normalTarget,
                  depositMist: iusdDepositMist.toString(),
                }),
              }));
            }
          }
        } catch (e) {
          console.warn('[shade-proxy] schedule failed:', e);
        }
      }

      // Store in Treasury DO shades array for deliberation + client visibility
      const shades = ((this.state as any).shades ?? []) as any[];
      const { keccak_256: k2 } = await import('@noble/hashes/sha3.js');
      const commitHex = Array.from(commitment, (b: number) => b.toString(16).padStart(2, '0')).join('');
      shades.push({
        id: orderId || crypto.randomUUID(),
        domain: label,
        commitment: commitHex,
        holder: normalTarget,
        thresholdUsd: depositUsd,
        graceEndMs,
        status: 'active',
        objectId: orderId,
        salt: saltHex,
        depositMist: iusdDepositMist.toString(),
        created: Date.now(),
      });
      this.setState({ ...this.state, shades } as any);

      console.log(`[shade-proxy] ${label}.sui shaded → ${targetAddress}, deposit=${Number(iusdDepositMist)/1e9} iUSD, orderId=${orderId}, digest=${digest}`);

      // Auto-deposit idle Solana USDC to Kamino for yield
      try {
        const solAddr = ULTRON_SOL_ADDRESS;
        const usdcBal = await this._getSolanaUsdcBalance(solAddr);
        if (usdcBal > 5) { // keep $5 liquid
          const depositAmt = usdcBal - 5;
          const kaminoTx = await this._depositUsdcToKamino(depositAmt);
          console.log(`[shade-proxy] Deposited $${depositAmt.toFixed(2)} USDC to Kamino: ${kaminoTx}`);
        }
      } catch (e) {
        console.warn('[shade-proxy] Kamino auto-deposit failed:', e instanceof Error ? e.message : e);
      }

      return { digest, orderId, depositMist: iusdDepositMist.toString(), depositUsd };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[shade-proxy] error:', msg);
      return { error: msg };
    }
  }

  private async _buildTradeForBuyer(params: {
    buyer: string; nftTokenId: string; priceMist: string; route: string;
    suiBal: string; usdcBal: string; iusdBal: string;
    suiPriceUsd?: number;
  }): Promise<{ txBase64?: string; description?: string; error?: string }> {
    const { buyer, nftTokenId, priceMist, route, suiPriceUsd } = params;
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

    // Always prefer SUI direct if buyer has enough — regardless
    // of what infer picked. Exception: when route is explicitly
    // 'iusd-redeem', honor it so ultron gets repaid in stables
    // (otherwise a pre-funded buyer would buy with "free" SUI
    // and leave the cache out-of-pocket).
    if (availSui >= totalNeeded && route !== 'iusd-redeem') {
      const t = new Transaction();
      t.setSender(buyerAddr);
      const payment = t.splitCoins(t.gas, [t.pure.u64(totalNeeded.toString())]);
      addTradeportBuy(t, buyId, payment, isV2);
      const txBytes = await t.build({ client: transport as never });
      return { txBase64: uint8ToBase64(txBytes), description: `Buy via SUI direct (${Number(totalNeeded) / 1e9} SUI)` };
    }

    if (route === 'usdc-swap' || route === 'iusd-redeem') {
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

      // For iusd-redeem, always enter the iUSD-payment branch —
      // even when the buyer already has enough SUI, we still
      // want to take iUSD (+ USDC) as payment so the cache
      // recoups the SUI it previously advanced. For usdc-swap,
      // enter only when USDC alone can't cover the swap.
      const forceIusdBranch = route === 'iusd-redeem';
      if (forceIusdBranch || (realUsdcBal < usdcNeeded || usdcCoins.length === 0)) {
        // Buyer has iUSD but not enough SUI/USDC — ultron pre-funds SUI, buyer sends iUSD back + purchases
        if (!this.env.SHADE_KEEPER_PRIVATE_KEY) return { error: 'Cache offline' };

        // Check buyer's iUSD. Query by ORIGIN coin type, not the
        // latest dispatch package — Sui coins are typed by the
        // package that defined the struct, so `suix_getCoins`
        // against the upgraded package returns zero.
        const iusdCoinsRes = await raceJsonRpc<{ data: Array<{ coinObjectId: string; version: string; digest: string; balance: string }> }>(
          'suix_getCoins', [buyerAddr, IUSD_TYPE],
        );
        const iusdCoins = (iusdCoinsRes?.data ?? []).filter(c => BigInt(c.balance) > 0n);
        const realIusdBal = iusdCoins.reduce((s, c) => s + BigInt(c.balance), 0n);

        if (realIusdBal === 0n) {
          return { error: `No iUSD, SUI, or USDC. Nothing to trade with.` };
        }

        // Step 1: Ultron pre-funds SUI IF the buyer doesn't
        // already have enough. Idempotent: repeated /api/infer
        // calls won't double-send. A prior attempt may have
        // already landed the pre-fund on-chain, in which case
        // we reuse it.
        //
        // When ultron's cache is dry (common during listings >
        // 10 SUI), fall through to a user-signed direct swap PTB:
        //   iUSD → USDC (DeepBook DB_IUSD_USDC_POOL)
        //   USDC → SUI (DeepBook DB_SUI_USDC_POOL)
        //   Buy from Tradeport in the same tx.
        // No ultron involvement. The buyer pays DeepBook spread
        // instead of the ultron pre-fund spread, which is fine.
        let prefundDigest = '(already funded)';
        let useDirectSwap = false;
        if (availSui < totalNeeded) {
          const suiToSend = totalNeeded + 50_000_000n; // + 0.05 SUI gas buffer
          const prefund = await this._ultronSendsSwapSui(buyerAddr, suiToSend, transport);
          if (prefund.error) {
            // Cache dry → try user-direct swap path instead of failing.
            // Only works if the buyer holds enough iUSD + USDC to
            // cover totalNeeded worth of SUI via two DeepBook hops.
            console.warn('[Infer] Ultron pre-fund failed, attempting user-direct swap:', prefund.error);
            useDirectSwap = true;
          } else {
            prefundDigest = prefund.digest ?? '(no digest)';
            await new Promise(r => setTimeout(r, CHAIN_PROPAGATION_MS));
          }
        }

        // ── User-direct swap path — no ultron prefund ───────────
        // Build a single user-signed PTB that:
        //   1. Swaps iUSD → USDC (DeepBook)
        //   2. Swaps that USDC (+ buyer's existing USDC) → SUI (DeepBook)
        //   3. Merges swapped SUI into gas
        //   4. Splits payment from gas
        //   5. Tradeport buy
        // Fetches pool objects inline. Uses the same DB pools the
        // shade-executor uses for iUSD routing.
        if (useDirectSwap) {
          const DB_IUSD_USDC_POOL = '0x38df72f5d07607321d684ed98c9a6c411c0b8968e100a1cd90a996f912cd6ce1';
          const DB_IUSD_USDC_POOL_ISV = 832866334;
          const DB_DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';

          const targetSuiShortfall = totalNeeded > availSui ? totalNeeded - availSui : 0n;
          if (targetSuiShortfall === 0n) return { error: 'Direct swap not needed (buyer has enough SUI)' };

          // USD value needed = shortfall SUI × price. Convert to iUSD
          // with 3% buffer for DeepBook slippage across two hops.
          const suiPrice = suiPriceUsd ?? 0.9;
          const usdNeeded = (Number(targetSuiShortfall) / 1e9) * suiPrice * 1.03;
          const iusdToSwapMist = BigInt(Math.ceil(usdNeeded * 1e9));
          if (iusdToSwapMist > realIusdBal) {
            return { error: `Need ~${usdNeeded.toFixed(2)} iUSD (have ${(Number(realIusdBal)/1e9).toFixed(2)})` };
          }

          try {
              const swapTx = new Transaction();
              swapTx.setSender(buyerAddr);
              // Merge all iUSD coins into primary, split the swap amount
              const iusdPrimary = swapTx.objectRef({ objectId: iusdCoins[0].coinObjectId, version: String(iusdCoins[0].version), digest: iusdCoins[0].digest });
              if (iusdCoins.length > 1) {
                swapTx.mergeCoins(iusdPrimary, iusdCoins.slice(1).map(c =>
                  swapTx.objectRef({ objectId: c.coinObjectId, version: String(c.version), digest: c.digest }),
                ));
              }
              const [iusdForSwap] = swapTx.splitCoins(iusdPrimary, [swapTx.pure.u64(iusdToSwapMist.toString())]);
              // 1) iUSD → USDC via DeepBook. Verified via on-chain
              // sui_getNormalizedMoveFunction: swap_exact_base_for_quote
              // <B, Q> returns (Coin<B>, Coin<Q>, Coin<DEEP>) —
              // BASE REMAINDER first, quote output SECOND.
              const [zeroDeepA] = swapTx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
              const [iusdChange, usdcOut, deepChangeA] = swapTx.moveCall({
                target: `${DB_PKG}::pool::swap_exact_base_for_quote`,
                typeArguments: [IUSD_TYPE, USDC_TYPE],
                arguments: [
                  swapTx.sharedObjectRef({ objectId: DB_IUSD_USDC_POOL, initialSharedVersion: DB_IUSD_USDC_POOL_ISV, mutable: true }),
                  iusdForSwap, zeroDeepA, swapTx.pure.u64(1), swapTx.object('0x6'),
                ],
              });
              // 2) USDC → SUI. swap_exact_quote_for_base<B, Q>
              // returns (Coin<B>, Coin<Q>, Coin<DEEP>) — BASE OUTPUT
              // (SUI) first, quote remainder (USDC change) second.
              const minSuiOut = targetSuiShortfall * 95n / 100n;
              const [zeroDeepB] = swapTx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
              const [suiOut, usdcChange, deepChangeB] = swapTx.moveCall({
                target: `${DB_PKG}::pool::swap_exact_quote_for_base`,
                typeArguments: [SUI_TYPE, USDC_TYPE],
                arguments: [
                  swapTx.sharedObjectRef({ objectId: DB_SUI_USDC, initialSharedVersion: DB_SUI_USDC_ISV, mutable: true }),
                  usdcOut, zeroDeepB, swapTx.pure.u64(minSuiOut.toString()), swapTx.object('0x6'),
                ],
              });
              // 3) Merge swapped SUI into gas; dust returned last.
              swapTx.mergeCoins(swapTx.gas, [suiOut]);
              swapTx.transferObjects([iusdChange, deepChangeA, usdcChange, deepChangeB], swapTx.pure.address(buyerAddr));
              // 4) Split payment from gas + buy
              const payment = swapTx.splitCoins(swapTx.gas, [swapTx.pure.u64(totalNeeded.toString())]);
              addTradeportBuy(swapTx, buyId, payment, isV2);
              const txBytes = await swapTx.build({ client: transport as never });
              return {
                txBase64: uint8ToBase64(txBytes),
                description: `Direct swap ${(Number(iusdToSwapMist) / 1e9).toFixed(2)} iUSD → SUI + buy ${Number(totalNeeded) / 1e9} SUI listing via Tradeport ${isV2 ? 'v2' : 'v1'} (no cache prefund)`,
              };
            } catch (err) {
              return { error: `Direct swap build failed: ${err instanceof Error ? err.message : String(err)}` };
            }
        }

        // Step 2: Build user TX — send iUSD (+ USDC top-up when
        // iUSD alone is short) to ultron + purchase from Tradeport.
        // The total value user sends MUST equal the listing USD
        // value + gas buffer so ultron doesn't eat the spread on
        // the pre-fund.
        //
        // SUI price comes from /api/infer (which uses Pyth). We
        // only fall back to CoinGecko if the caller didn't pass
        // a number — avoids the stale-price drift that left
        // ultron short by ~$2.74 on earlier test runs.
        let suiPrice = suiPriceUsd ?? 0;
        if (!(suiPrice > 0)) {
          try { const p = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=sui&vs_currencies=usd'); suiPrice = ((await p.json()) as any)?.sui?.usd ?? 0.87; } catch { suiPrice = 0.87; }
        }
        // Charge the buyer against the FULL SUI value ultron
        // forwarded — listing price + the 0.05 SUI gas buffer.
        // Otherwise the buyer pays for the listing but leaves
        // ultron holding the gas.
        const prefundSui = totalNeeded + 50_000_000n;
        const prefundUsd = Number(prefundSui) / 1e9 * suiPrice;
        // 0.5% safety margin so small SUI-price oscillations
        // between /api/infer and execution don't underpay.
        const listingUsdCharge = prefundUsd * 1.005;
        const iusdToSend = BigInt(Math.ceil(listingUsdCharge * 1e9)); // iUSD amount at $1 peg
        const iusdCapped = iusdToSend < realIusdBal ? iusdToSend : realIusdBal;

        // If iUSD alone can't cover, compute USDC top-up from the
        // buyer's USDC balance. iusdCapped is in 9-dec iUSD mist;
        // iUSD is $1-pegged, so iusdUsdCovered = iusdCapped / 1e9.
        // USDC mist is 6 decimals; pay the remaining USD in USDC.
        const iusdUsdCovered = Number(iusdCapped) / 1e9;
        let usdcTopUpMist = 0n;
        if (iusdUsdCovered < listingUsdCharge) {
          const usdcTopUpUsd = listingUsdCharge - iusdUsdCovered;
          usdcTopUpMist = BigInt(Math.ceil(usdcTopUpUsd * 1e6));
          if (usdcTopUpMist > realUsdcBal) {
            const shortUsd = Number(usdcTopUpMist - realUsdcBal) / 1e6;
            return { error: `Short $${shortUsd.toFixed(2)} after iUSD+USDC. Add $${shortUsd.toFixed(2)} more.` };
          }
        }

        const keypair = ultronKeypair(this.env);
        const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());

        const payLabel = usdcTopUpMist > 0n
          ? `${Number(iusdCapped) / 1e9} iUSD + ${Number(usdcTopUpMist) / 1e6} USDC`
          : `${Number(iusdCapped) / 1e9} iUSD`;

        // Build iUSD+USDC payment + Tradeport buy. Version is resolved
        // above from the listing object type — no v1/v2 retry needed.
        try {
            const userTx = new Transaction();
            userTx.setSender(buyerAddr);

            // Send iUSD to ultron. The primary iUSD coin is already
            // owned by the buyer — after splitCoins the remainder
            // stays owned by the sender (buyer) automatically, no
            // explicit transferObjects needed. Re-transferring the
            // Input arg after splitCoins consumed it is a known
            // source of 8th-command resolve aborts on Tradeport buys.
            const iusdCoinRef = userTx.objectRef({ objectId: iusdCoins[0].coinObjectId, version: String(iusdCoins[0].version), digest: iusdCoins[0].digest });
            if (iusdCoins.length > 1) {
              userTx.mergeCoins(iusdCoinRef, iusdCoins.slice(1).map(c =>
                userTx.objectRef({ objectId: c.coinObjectId, version: String(c.version), digest: c.digest }),
              ));
            }
            const [iusdPayment] = userTx.splitCoins(iusdCoinRef, [userTx.pure.u64(iusdCapped.toString())]);
            userTx.transferObjects([iusdPayment], userTx.pure.address(ultronAddr));

            if (usdcTopUpMist > 0n && usdcCoins.length > 0) {
              const usdcPrimary = userTx.objectRef({ objectId: usdcCoins[0].coinObjectId, version: String(usdcCoins[0].version), digest: usdcCoins[0].digest });
              if (usdcCoins.length > 1) {
                userTx.mergeCoins(usdcPrimary, usdcCoins.slice(1).map(c =>
                  userTx.objectRef({ objectId: c.coinObjectId, version: String(c.version), digest: c.digest }),
                ));
              }
              const [usdcPayment] = userTx.splitCoins(usdcPrimary, [userTx.pure.u64(usdcTopUpMist.toString())]);
              userTx.transferObjects([usdcPayment], userTx.pure.address(ultronAddr));
            }

            const payment = userTx.splitCoins(userTx.gas, [userTx.pure.u64(totalNeeded.toString())]);
            addTradeportBuy(userTx, buyId, payment, isV2);

            const txBytes = await userTx.build({ client: transport as never });
            return {
              txBase64: uint8ToBase64(txBytes),
              description: `Send ${payLabel} to cache + buy ${Number(price) / 1e9} SUI listing via Tradeport ${isV2 ? 'v2' : 'v1'} (pre-funded by ultron: ${prefundDigest})`,
            };
          } catch (err) {
            return { error: `Tradeport build failed: ${err instanceof Error ? err.message : String(err)}` };
          }
      }

      if (usdcCoins.length === 0 || realUsdcBal === 0n) {
        return { error: `No SUI, USDC, or iUSD. SUI: ${Number(realSuiBal) / 1e9} (need ${Number(totalNeeded) / 1e9})` };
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

  /** Ultron sends SUI to buyer in exchange for iUSD. Buyer trades for the name themselves.
   *  Simple: ultron sends SUI, buyer signs the Tradeport purchase. */
  private async _ultronSendsSwapSui(
    buyerAddr: string,
    amountMist: bigint,
    _transport: SuiGraphQLClient,
  ): Promise<{ digest?: string; suiSent?: string; error?: string }> {
    const keypair = ultronKeypair(this.env);
    const ultronAddr = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
    const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });

    // Check ultron has enough SUI
    const ultronSuiRes = await raceJsonRpc<{ data: Array<{ balance: string }> }>(
      'suix_getCoins', [ultronAddr, SUI_TYPE],
    );
    const ultronSui = (ultronSuiRes?.data ?? []).reduce((s, c) => s + BigInt(c.balance), 0n);
    if (ultronSui < amountMist + 100_000_000n) {
      return { error: `Cache low on SUI (${Number(ultronSui) / 1e9} SUI, need ${Number(amountMist) / 1e9})` };
    }

    console.log(`[Infer] Ultron sending ${Number(amountMist) / 1e9} SUI to ${buyerAddr} (iUSD swap)`);

    const tx = new Transaction();
    tx.setSender(ultronAddr);
    const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(amountMist.toString())]);
    tx.transferObjects([coin], tx.pure.address(buyerAddr));

    const txBytes = await tx.build({ client: transport as never });
    const sig = await keypair.signTransaction(txBytes);
    const digest = await this._submitTx(txBytes, sig.signature);

    console.log(`[Infer] SUI sent to ${buyerAddr}: ${digest}`);
    return { digest, suiSent: amountMist.toString() };
  }

  // ─── Internal ───────────────────────────────────────────────────────

  private async _submitTx(txBytes: Uint8Array, signature: string): Promise<string> {
    const b64 = uint8ToBase64(txBytes);
    const { digest } = await raceExecuteTransaction(b64, [signature]);
    return digest;
  }
}
