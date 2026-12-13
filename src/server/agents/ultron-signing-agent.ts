/**
 * UltronSigningAgent — Durable Object that hosts the IKA WASM runtime
 * so ultron can eventually sign Solana/BTC/ETH txs autonomously using
 * its own dWallets, without any browser in the loop.
 *
 * This file is currently a SPIKE — the single purpose is to prove the
 * two feasibility claims from project_ultron_do_signing:
 *   1. The .wasm binary loads + initializes inside a Worker DO runtime
 *      (all host imports are Workers-safe).
 *   2. A pure-crypto exported function (`generate_secp_cg_keypair_from_seed`)
 *      can be invoked end-to-end with no browser-specific bindings.
 *
 * Once the spike runs green on mainnet, the real signing flow (read
 * dWallet → presign PTB → decrypt user share → centralized sign → submit)
 * can be layered on top using the same initSync path.
 */

import { Agent, callable } from 'agents';
import { SuiGraphQLClient } from '@mysten/sui/graphql';
import { Transaction } from '@mysten/sui/transactions';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { ultronKeypair } from '../ultron-key.js';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import {
  IkaClient,
  IkaTransaction,
  UserShareEncryptionKeys,
  Curve,
  Hash,
  SignatureAlgorithm,
  getNetworkConfig,
  parseSignatureFromSignOutput,
  reconfigurationPublicOutputToProtocolPublicParameters,
} from '@ika.xyz/sdk';
import {
  pickShareKeys, planWithdrawIkaFunding, buildWithdrawIkaSwapTransaction, buildRedeemAddressBalanceTransaction, fetchCetusIkaPriceSui, REDEEM_GAS_BUDGET_MIST, readTableVecGql, coreResolvingClient, isReusableSolPresign, IKA_PP_TABLES, WITHDRAW_IKA_NEED_MIST, WITHDRAW_SUI_NEED_MIST,
} from '../ultron-sol-withdraw.js';

// The .js bindings are pure ES module — they export `initSync(module)`
// + every cryptographic function. We skip the default export (`__wbg_init`)
// because that path expects a browser loader via `import.meta.url`. Workers
// go through `initSync` with a pre-compiled WebAssembly.Module instead.
import {
  initSync,
  generate_secp_cg_keypair_from_seed,
} from '@ika.xyz/ika-wasm/web';

// Ultron's dWallets from the Registeel Lock-On DKG ceremonies. Both curves
// are provisioned — ed25519 for SOL, secp256k1 for BTC/ETH. Hardcoded
// because the DWalletCaps are static; any change would require a fresh DKG.
//
// Lookup recipe for refreshing these after a re-DKG:
//   1. Query ultron's owned DWalletCap objects (type matches
//      <ikaDwallet2pcMpcOriginalPackage>::coordinator_inner::DWalletCap)
//   2. Each cap's `dwallet_id` field points at the dwallet object
//   3. The dwallet's `encrypted_user_secret_key_shares.id` table holds
//      a single dynamic field pointing at the encrypted share object
//   4. `previousTransaction` on the dwallet object is the DKG tx digest
//      that carries the DWalletDKGRequestEvent with user_public_output
interface DWalletSpec {
  dwalletId: string;
  encryptedShareId: string;
  dkgDigest: string;
}
const ULTRON_DWALLETS: Record<'ed25519' | 'secp256k1', DWalletSpec> = {
  ed25519: {
    dwalletId: '0x1a5e6b22b81cd644e15314b451212d9cadb6cd1446c466754760cc5a65ac82a9',
    encryptedShareId: '0x960914d549e3511d552d15930ac03c9d6c073bf61fb9291b1bc8b2e3d6231252',
    dkgDigest: '9dP8g9v3m7DG4XnGWcWEYyqqSNCAS2DnMWeEAz1Sdx5d',
  },
  secp256k1: {
    dwalletId: '0xbb8bce5447722a4c6f5f64618164d8420551dfdbc7605afe279a85de1ebb6acb',
    encryptedShareId: '0x9a6519576f74ca93b43000534249f00168b06e41bf8456fa46ce3fe52db6183d',
    dkgDigest: '38NwvhPrP911FBJgQsVMmCE6jhufWCCzpxubwY8CTaDy',
  },
};
// TODO(Weavile Assurance Move 6): Rumble the paymaster squid to populate.
// A dedicated IKA secp256k1 dWallet whose pubkey is registered as the
// verifying-signer in the Pimlico paymaster contract. Rotated weekly.
// Until Move 6 runs DKG in brando's browser, this stays null and any
// caller requesting a paymaster-signer signature must be rejected.
export const PAYMASTER_SIGNER_DWALLET: DWalletSpec | null = null;

// Legacy shims so existing call sites in this file keep working until
// we sweep them all to use ULTRON_DWALLETS[curve].
const ULTRON_ED25519_DWALLET_ID = ULTRON_DWALLETS.ed25519.dwalletId;
const ULTRON_ED25519_ENCRYPTED_SHARE_ID = ULTRON_DWALLETS.ed25519.encryptedShareId;
const ULTRON_ED25519_DKG_DIGEST = ULTRON_DWALLETS.ed25519.dkgDigest;

// Public salt suffixes for deterministic seed derivation. MUST match the
// values in src/server/index.ts /api/cache/rumble-ultron-seed exactly,
// otherwise the encryption keys we derive here won't decrypt the share
// that was encrypted with the browser-side seed.
const SEED_PREFIX_ED25519 = 'ultron-dkg:ed25519:';
const SEED_PREFIX_SECP256K1 = 'ultron-dkg:secp256k1:';

// Mysten's GraphQL endpoint — the First Commandment compliant transport.
// GraphQL supports reads (.core surface) AND tx submission (executeTransaction)
// AND tx lookup by digest, so it fully replaces the JSON-RPC path that
// Porygon Psybeam is retiring. gRPC would be the ideal transport but doesn't
// work in Cloudflare Workers (no HTTP/2 bidi streaming); GraphQL is the
// next-best fit and has no April-2026 sunset.
const SUI_GRAPHQL_URL = 'https://graphql.mainnet.sui.io/graphql';

// Wrangler treats .wasm imports inside the src/ tree as
// `WebAssembly.Module` at build time via the CompiledWasm rule in
// wrangler.jsonc. The binary is ~3.4 MB — well under the Worker
// size limit. It's copied into src/server/wasm/ from node_modules by
// the build script so wrangler's bundler can see it (node_modules
// imports don't flow through the rules).
import wasmModule from '../wasm/dwallet_mpc_wasm_bg.wasm';

interface Env {
  SHADE_KEEPER_PRIVATE_KEY?: string;
  ULTRON_PRIVATE_KEY?: string;
  // Future agents drop their own signing-key env names here — the
  // reEncryptForNewOwner ceremony is parameterized on env names, so
  // this type only needs the union kept honest.
}

interface UltronSigningState {
  // Empty for the spike — the real DO will cache protocolPP, decrypted
  // share material, and last-seen reconfig epoch here.
  lastSpikeAt?: number;
  lastSpikeOk?: boolean;
  // Weavile Assurance Move 6 — the paymaster-signer dWallet.
  // Set by the admin "Rumble Paymaster Squid" button via
  // setPaymasterSigner. Rotated weekly. Until it's set,
  // getPaymasterSigner returns null and Move 7 sweep paths refuse to
  // assemble a UserOperation.
  paymasterSigner?: {
    dwalletId: string;
    ethAddress: string;
    setAtMs: number;
  };
}

let _wasmInitialized = false;

/**
 * Lazy init — only pay the WebAssembly.Instance setup cost once per
 * DO activation, not on every invocation. `initSync` is idempotent at
 * the wasm-bindgen layer but we guard locally so the second caller
 * doesn't repeat the Module→Instance construction.
 */
function ensureWasmReady(): void {
  if (_wasmInitialized) return;
  initSync({ module: wasmModule as unknown as WebAssembly.Module });
  _wasmInitialized = true;
}

let _ikaClient: IkaClient | null = null;
let _suiGraphQL: SuiGraphQLClient | null = null;

/**
 * Lazy init the IkaClient wrapping a SuiGraphQLClient. Stays cached for
 * the DO's lifetime so subsequent signing calls reuse the same client
 * (avoids the ~200 ms handshake cost per request).
 *
 * IkaClient's SDK reaches for five methods on `client.core.*`: getObject,
 * getObjects, listOwnedObjects, listDynamicFields, simulateTransaction.
 * SuiGraphQLClient exposes all five via `GraphQLCoreClient` with identical
 * signatures to SuiJsonRpcClient's core, so the swap is a drop-in.
 */
async function getIkaClient(): Promise<{ ika: IkaClient; sui: SuiGraphQLClient }> {
  if (_ikaClient && _suiGraphQL) return { ika: _ikaClient, sui: _suiGraphQL };
  const config = getNetworkConfig('mainnet');
  const sui = new SuiGraphQLClient({ url: SUI_GRAPHQL_URL, network: 'mainnet' });
  const ika = new IkaClient({ config, suiClient: sui as never });
  await ika.initialize();
  _ikaClient = ika;
  _suiGraphQL = sui;
  return { ika, sui };
}

/**
 * Derive the deterministic 32-byte encryption seed for ultron's dWallet
 * of the given curve. MUST match /api/cache/rumble-ultron-seed exactly
 * — any divergence breaks decryption of the existing encrypted share.
 */
/** ultron's keeper secret (legacy env name): the root of every DKG encryption seed below. Single read site. */
function keeperSecret(env: Env): string | undefined {
  return env.SHADE_KEEPER_PRIVATE_KEY;
}

/** ultron before the Whelm migration; its address may be baked into the ed25519 dWallet's encryption seed. */
const LEGACY_ULTRON_ADDRESS = '0xa84cebfde3f0522cd893263d5208a633cd226a1585249b32f02d77438094b3c3';
const IKA_COIN_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';

let _protocolParams: Promise<Uint8Array> | null = null;
/** Make ika.getProtocolPublicParameters work (see IKA_PP_TABLES in ultron-sol-withdraw.ts). */
async function installProtocolParams(ika: IkaClient): Promise<void> {
  if (!_protocolParams) {
    _protocolParams = (async () => {
      const [dkg, rec] = await Promise.all([readTableVecGql(IKA_PP_TABLES.networkDKGOutputTableId), readTableVecGql(IKA_PP_TABLES.reconfigOutputTableId)]);
      return reconfigurationPublicOutputToProtocolPublicParameters(Curve.ED25519, rec, dkg);
    })().catch((e) => { _protocolParams = null; throw e; });
  }
  const pp = await _protocolParams;
  (ika as unknown as { getProtocolPublicParameters: () => Promise<Uint8Array> }).getProtocolPublicParameters = async () => pp;
}

async function deriveUltronSeed(
  keeperPrivateKey: string,
  ultronAddress: string,
  curve: 'ed25519' | 'secp256k1',
): Promise<Uint8Array> {
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const prefix = curve === 'ed25519' ? SEED_PREFIX_ED25519 : SEED_PREFIX_SECP256K1;
  const keeperBytes = new TextEncoder().encode(keeperPrivateKey);
  const saltBytes = new TextEncoder().encode(`${prefix}${ultronAddress}`);
  const seedInput = new Uint8Array(keeperBytes.length + saltBytes.length);
  seedInput.set(keeperBytes, 0);
  seedInput.set(saltBytes, keeperBytes.length);
  return sha256(seedInput);
}

export class UltronSigningAgent extends Agent<Env, UltronSigningState> {
  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/wasm-spike') || url.searchParams.has('wasm-spike')) {
      const result = await this._wasmSmokeTest();
      return new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname.endsWith('/read-dwallet') || url.searchParams.has('read-dwallet')) {
      const curve = (url.searchParams.get('curve') ?? 'ed25519') as 'ed25519' | 'secp256k1';
      const result = await this._readUltronDWallet(curve);
      return new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname.endsWith('/accept-share') || url.searchParams.has('accept-share')) {
      const curve = (url.searchParams.get('curve') ?? 'ed25519') as 'ed25519' | 'secp256k1';
      const result = await this._acceptUltronShare(curve);
      return new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' },
      });
    }
    // Increment C — request_presign on an Active dWallet
    if (url.pathname.endsWith('/request-presign') || url.searchParams.has('request-presign')) {
      const curve = (url.searchParams.get('curve') ?? 'secp256k1') as 'ed25519' | 'secp256k1';
      const result = await this._requestPresign(curve);
      return new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' },
      });
    }
    // Increment D — poll the Presign object until state.variant === Completed
    if (url.pathname.endsWith('/poll-presign') || url.searchParams.has('poll-presign')) {
      const presignId = url.searchParams.get('id') ?? '';
      const result = await this._pollPresignCompleted(presignId);
      return new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname.endsWith('/poll-sign') || url.searchParams.has('poll-sign')) {
      const signId = url.searchParams.get('id') ?? '';
      const curve = (url.searchParams.get('curve') ?? 'secp256k1') as 'ed25519' | 'secp256k1';
      const result = await this._pollSignCompleted(signId, curve);
      return new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname.endsWith('/request-sign') || url.searchParams.has('request-sign')) {
      try {
        const body = await request.json() as {
          curve?: 'ed25519' | 'secp256k1';
          presignObjectId?: string;
          presignCapId?: string;
          messageHex?: string;
          hashScheme?: string;
        };
        const curve = body.curve ?? 'secp256k1';
        const presignObjectId = body.presignObjectId ?? '';
        const presignCapId = body.presignCapId ?? '';
        const hashScheme = body.hashScheme ?? 'KECCAK256';
        const hex = (body.messageHex ?? '').replace(/^0x/, '');
        const message = new Uint8Array(hex.length / 2);
        for (let i = 0; i < message.length; i++) {
          message[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        }
        const result = await this._requestSign({ curve, presignObjectId, presignCapId, message, hashScheme });
        return new Response(JSON.stringify(result), {
          headers: { 'content-type': 'application/json' },
        });
      } catch (err) {
        const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        return new Response(JSON.stringify({ ok: false, error }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    // Regigigas rumble — dry-run plan only in this commit.
    // Parameterized from day one so future agents (t2000s, chronicoms)
    // reuse the same ceremony by passing different env var names.
    if (url.pathname.endsWith('/reencrypt-plan') || url.searchParams.has('reencrypt-plan')) {
      try {
        const body = await request.json().catch(() => ({})) as {
          fromEnvName?: string;
          toEnvName?: string;
          curve?: 'ed25519' | 'secp256k1';
          dwalletId?: string;
          encryptedShareId?: string;
        };
        const result = await this._planReEncryptForNewOwner({
          fromEnvName: body.fromEnvName ?? 'SHADE_KEEPER_PRIVATE_KEY',
          toEnvName: body.toEnvName ?? 'ULTRON_PRIVATE_KEY',
          curve: body.curve ?? 'ed25519',
          dwalletId: body.dwalletId ?? ULTRON_DWALLETS[body.curve ?? 'ed25519'].dwalletId,
          encryptedShareId: body.encryptedShareId ?? ULTRON_DWALLETS[body.curve ?? 'ed25519'].encryptedShareId,
        });
        return new Response(JSON.stringify(result), {
          headers: { 'content-type': 'application/json' },
        });
      } catch (err) {
        const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        return new Response(JSON.stringify({ ok: false, error }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    // withdrawSolUltron (Worker-internal; this DO is not in PUBLIC_AGENTS). Each step is its own call so the
    // Worker can fetch a fresh Solana blockhash between presign and sign.
    if (url.pathname.endsWith('/sol-withdraw-funds') || url.pathname.endsWith('/sol-withdraw-presign') || url.pathname.endsWith('/sol-withdraw-sign')) {
      try {
        let result: unknown;
        if (url.pathname.endsWith('/sol-withdraw-funds')) result = await this._solEnsureFunds();
        else if (url.pathname.endsWith('/sol-withdraw-presign')) result = await this._solPresign();
        else {
          const body = await request.json() as { presignId?: string; capId?: string; messageHex?: string };
          const hex = (body.messageHex ?? '').replace(/^0x/, '');
          if (!body.presignId || !body.capId || !hex || hex.length % 2 || !/^[0-9a-fA-F]+$/.test(hex)) throw new Error('presignId, capId and messageHex required');
          const message = Uint8Array.from(hex.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
          const r = await this._solSign({ presignId: body.presignId, capId: body.capId }, message);
          result = { signatureHex: Array.from(r.signature, (b) => b.toString(16).padStart(2, '0')).join(''), signId: r.signId, digest: r.digest };
        }
        return new Response(JSON.stringify({ ok: true, ...(result as object) }), { headers: { 'content-type': 'application/json' } });
      } catch (err) {
        const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        return new Response(JSON.stringify({ ok: false, error }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response(JSON.stringify({ error: 'Unknown route' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }

  /**
   * Regigigas rumble — PLAN PHASE ONLY (no on-chain writes).
   *
   * Given the old and new env var names for signing secrets, validate
   * that a re-encrypt-for-new-owner ceremony can proceed for the given
   * dWallet. Resolves both keys, derives both addresses + encryption
   * keys, and returns a plan that the execute phase (layered in later
   * commits) will consume.
   *
   * Parameterized so any agent — not just Ultron — can rumble by
   * passing its own env names and DWalletCap spec.
   */
  private async _planReEncryptForNewOwner(params: {
    fromEnvName: string;
    toEnvName: string;
    curve: 'ed25519' | 'secp256k1';
    dwalletId: string;
    encryptedShareId: string;
  }): Promise<{
    ok: boolean;
    error?: string;
    fromAddress?: string;
    toAddress?: string;
    fromPubKeyHex?: string;
    toPubKeyHex?: string;
    dwalletId: string;
    encryptedShareId: string;
    curve: 'ed25519' | 'secp256k1';
  }> {
    const env = this.env as Record<string, string | undefined>;
    const fromSecret = env[params.fromEnvName];
    const toSecret = env[params.toEnvName];
    if (!fromSecret) {
      return { ok: false, error: `missing env: ${params.fromEnvName}`, dwalletId: params.dwalletId, encryptedShareId: params.encryptedShareId, curve: params.curve };
    }
    if (!toSecret) {
      return { ok: false, error: `missing env: ${params.toEnvName}`, dwalletId: params.dwalletId, encryptedShareId: params.encryptedShareId, curve: params.curve };
    }
    let fromAddress: string;
    let toAddress: string;
    try {
      fromAddress = Ed25519Keypair.fromSecretKey(fromSecret).getPublicKey().toSuiAddress();
      toAddress = Ed25519Keypair.fromSecretKey(toSecret).getPublicKey().toSuiAddress();
    } catch (err) {
      return { ok: false, error: `key parse: ${err instanceof Error ? err.message : String(err)}`, dwalletId: params.dwalletId, encryptedShareId: params.encryptedShareId, curve: params.curve };
    }
    if (fromAddress === toAddress) {
      return { ok: false, error: 'from and to derive to the same address — nothing to re-encrypt', fromAddress, toAddress, dwalletId: params.dwalletId, encryptedShareId: params.encryptedShareId, curve: params.curve };
    }
    // Derive both sides' UserShareEncryptionKeys so we know the WASM
    // path is healthy before the execute phase tries to decrypt. Failing
    // early here is cheaper than a partial ceremony later.
    ensureWasmReady();
    const fromSeed = await deriveUltronSeed(fromSecret, fromAddress, params.curve);
    const toSeed = await deriveUltronSeed(toSecret, toAddress, params.curve);
    const curveEnum = params.curve === 'ed25519' ? Curve.ED25519 : Curve.SECP256K1;
    const fromKeys = await UserShareEncryptionKeys.fromRootSeedKey(fromSeed, curveEnum);
    const toKeys = await UserShareEncryptionKeys.fromRootSeedKey(toSeed, curveEnum);
    const fromPub = (fromKeys as unknown as { encryptionKeyBytes?: Uint8Array }).encryptionKeyBytes;
    const toPub = (toKeys as unknown as { encryptionKeyBytes?: Uint8Array }).encryptionKeyBytes;
    const toHex = (b?: Uint8Array) => b ? Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('') : '';
    return {
      ok: true,
      fromAddress,
      toAddress,
      fromPubKeyHex: toHex(fromPub),
      toPubKeyHex: toHex(toPub),
      dwalletId: params.dwalletId,
      encryptedShareId: params.encryptedShareId,
      curve: params.curve,
    };
  }

  /**
   * Increment A of the signing flow: read ultron's ed25519 dWallet via
   * JSON-RPC + IkaClient. Proves the transport path works — if this
   * returns the dWallet in the Active state, every subsequent signing
   * step (presign, sign, poll) uses the same client surface.
   */
  private async _readUltronDWallet(curve: 'ed25519' | 'secp256k1' = 'ed25519'): Promise<{
    ok: boolean;
    error?: string;
    dwalletId?: string;
    state?: string;
    publicOutputLength?: number;
    encryptedUserShareCount?: number;
    curve?: number;
    requestedCurve?: string;
    durationMs: number;
  }> {
    const t0 = Date.now();
    try {
      const { ika } = await getIkaClient();
      const spec = ULTRON_DWALLETS[curve];
      const dwallet = await ika.getDWallet(spec.dwalletId);
      const dw = dwallet as unknown as Record<string, unknown> & {
        state?: Record<string, unknown>;
        encrypted_user_secret_key_shares?: { size?: number | string };
        curve?: number;
      };
      const stateKeys = dw.state ? Object.keys(dw.state) : [];
      const activeInner = (dw.state as { Active?: { public_output?: number[] } } | undefined)?.Active;
      const publicOutput = activeInner?.public_output
        ?? (dw.state as { public_output?: number[] } | undefined)?.public_output;
      const publicOutputLength = Array.isArray(publicOutput) ? publicOutput.length : 0;
      const sharesSize = dw.encrypted_user_secret_key_shares?.size;
      const encryptedUserShareCount = typeof sharesSize === 'string' ? Number(sharesSize) : (sharesSize ?? 0);
      const state = publicOutputLength > 0 ? 'Active' : (stateKeys[0] ?? 'Unknown');
      return {
        ok: true,
        dwalletId: spec.dwalletId,
        state,
        publicOutputLength,
        encryptedUserShareCount,
        curve: dw.curve,
        requestedCurve: curve,
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return { ok: false, error, durationMs: Date.now() - t0 };
    }
  }

  /**
   * Smoke test: ensure the WASM loads, all host imports bind, and a
   * pure-crypto function runs to completion without throwing. Returns
   * shape + keys of the keypair so we can verify it's not a degenerate
   * empty object.
   *
   * Curve 0 = secp256k1 (per IKA's curve enum). The seed is a fixed
   * 32-byte test vector so repeated calls are deterministic and we
   * can diff output across deploys if something regresses.
   */
  private async _wasmSmokeTest(): Promise<{
    ok: boolean;
    error?: string;
    keypairShape?: string;
    keypairKeys?: string[];
    durationMs: number;
  }> {
    const t0 = Date.now();
    try {
      ensureWasmReady();

      // Fixed 32-byte test vector: 0x01 0x02 0x03 … 0x20. Never used
      // for anything real — if someone sees this in a wallet they'll
      // know something is badly wrong.
      const seed = new Uint8Array(32);
      for (let i = 0; i < 32; i++) seed[i] = i + 1;

      const result = generate_secp_cg_keypair_from_seed(0, seed);
      const keys = result && typeof result === 'object' ? Object.keys(result) : [];

      const durationMs = Date.now() - t0;
      this.setState({
        ...this.state,
        lastSpikeAt: Date.now(),
        lastSpikeOk: true,
      });
      return {
        ok: true,
        keypairShape: typeof result,
        keypairKeys: keys,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      this.setState({
        ...this.state,
        lastSpikeAt: Date.now(),
        lastSpikeOk: false,
      });
      return { ok: false, error, durationMs };
    }
  }

  /**
   * Increment B: accept ultron's encrypted user share to transition the
   * dWallet from AwaitingKeyHolderSignature → Active.
   *
   * Uses the deterministic seed (same one /api/cache/rumble-ultron-seed
   * exposed to the browser during DKG) to reconstruct the
   * UserShareEncryptionKeys. Then builds a PTB via IkaTransaction
   * that calls acceptEncryptedUserShare, signs with ultron's Ed25519
   * keypair, and submits via JSON-RPC.
   *
   * After this lands, requestPresign + requestSign can chain normally
   * on the Active dWallet — the signing flow is just a PTB composition.
   */
  private async _acceptUltronShare(curve: 'ed25519' | 'secp256k1' = 'ed25519'): Promise<{
    ok: boolean;
    error?: string;
    digest?: string;
    stateBefore?: string;
    stateAfter?: string;
    curve?: string;
    durationMs: number;
  }> {
    const t0 = Date.now();
    try {
      const keeper = keeperSecret(this.env);
      if (!keeper) {
        return { ok: false, error: 'ultron keeper key not configured', durationMs: Date.now() - t0 };
      }

      ensureWasmReady();

      const spec = ULTRON_DWALLETS[curve];
      const ikaCurve = curve === 'ed25519' ? Curve.ED25519 : Curve.SECP256K1;

      // Ultron's Sui address — derived from the keeper keypair.
      const keypair = ultronKeypair(this.env);
      const ultronAddress = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());

      // Reconstruct the same deterministic seed the browser used during DKG.
      // Critical: the seed prefix ("ultron-dkg:ed25519:" or "ultron-dkg:secp256k1:")
      // MUST match the browser path EXACTLY, otherwise the derived encryption
      // key won't decrypt the share that was encrypted during DKG.
      const seed = await deriveUltronSeed(
        keeper,
        ultronAddress,
        curve,
      );
      const userShareEncryptionKeys = await UserShareEncryptionKeys.fromRootSeedKey(seed, ikaCurve);

      const { ika, sui } = await getIkaClient();

      // Read the dWallet as whatever-state. It's in AwaitingKeyHolderSignature
      // right now; the SDK's typed getters cast it as ZeroTrustDWallet so we
      // can feed it into acceptEncryptedUserShare directly.
      const dwallet = await ika.getDWallet(spec.dwalletId);
      const dwAny = dwallet as unknown as Record<string, unknown> & {
        state?: Record<string, unknown>;
      };
      const stateKeys = dwAny.state ? Object.keys(dwAny.state) : [];
      const stateBefore = stateKeys[0] ?? 'Unknown';

      // `acceptEncryptedUserShare` wants the *user's* public output from
      // the centralized DKG step. The user output was emitted in the DKG
      // tx's DWalletDKGRequestEvent as `event_data.user_public_output`
      // (232 bytes for ed25519, 238 bytes for secp256k1).
      //
      // CRITICAL: the SDK explicitly warns that `event.json` shape can
      // differ between JSON-RPC and GraphQL — fields that come through as
      // `number[]` on JSON-RPC might be a base64 STRING via GraphQL, or
      // sit at a different nesting level, or be re-encoded as BCS bytes.
      // Mega Punch (ed25519) worked when this path was JSON-RPC; Psybeam
      // swapped to GraphQL and the secp256k1 accept has been failing with
      // a WASM match error ever since. To be safe, fetch the event via
      // raw JSON-RPC (single URL is fine for this one call — it's a read
      // that's never in the hot signing path), bypassing whatever shape
      // drift GraphQL introduces.
      const rpcRes = await fetch('https://sui-rpc.publicnode.com', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'sui_getTransactionBlock',
          params: [spec.dkgDigest, { showEvents: true }],
        }),
      });
      if (!rpcRes.ok) {
        return {
          ok: false,
          error: `DKG tx lookup HTTP ${rpcRes.status}`,
          stateBefore,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      type RawEvent = {
        type?: string;
        parsedJson?: { event_data?: { dwallet_id?: string; user_public_output?: number[] } };
      };
      const rpcJson = await rpcRes.json() as { result?: { events?: RawEvent[] } };
      const rawEvents = rpcJson.result?.events ?? [];
      const dkgEvent = rawEvents.find((e) => {
        const typeStr = e.type ?? '';
        if (!typeStr.includes('DWalletDKGRequestEvent')) return false;
        const ed = e.parsedJson?.event_data;
        return ed?.dwallet_id === spec.dwalletId;
      });
      if (!dkgEvent) {
        return {
          ok: false,
          error: `DWalletDKGRequestEvent not found in tx ${spec.dkgDigest} (JSON-RPC)`,
          stateBefore,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      const userPublicOutputArr = dkgEvent.parsedJson?.event_data?.user_public_output;
      if (!userPublicOutputArr || !Array.isArray(userPublicOutputArr) || userPublicOutputArr.length === 0) {
        return {
          ok: false,
          error: `user_public_output not found in DKG event (JSON-RPC) for tx ${spec.dkgDigest}`,
          stateBefore,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      const userPublicOutput = new Uint8Array(userPublicOutputArr);
      // Debug log — confirms exactly what we're feeding to the WASM match.
      // Remove once the secp flow is flipped to Active.
      console.log(`[accept-share:${curve}] userPublicOutput bytes=${userPublicOutput.length} first10=[${Array.from(userPublicOutput.slice(0, 10)).join(',')}]`);
      const networkOutput = (dwAny.state as { AwaitingKeyHolderSignature?: { public_output?: number[] } } | undefined)?.AwaitingKeyHolderSignature?.public_output;
      const networkOutputLen = Array.isArray(networkOutput) ? networkOutput.length : 0;
      console.log(`[accept-share:${curve}] networkOutput bytes=${networkOutputLen} first10=[${Array.isArray(networkOutput) ? networkOutput.slice(0, 10).join(',') : 'n/a'}]`);

      // Build the accept PTB via IkaTransaction.
      const tx = new Transaction();
      tx.setSender(ultronAddress);
      const ikaTx = new IkaTransaction({
        ikaClient: ika,
        transaction: tx,
        userShareEncryptionKeys,
      });
      await ikaTx.acceptEncryptedUserShare({
        dWallet: dwallet as never,
        userPublicOutput,
        encryptedUserSecretKeyShareId: spec.encryptedShareId,
      });

      // Build, sign with ultron's Ed25519 Sui keypair (the sender on Sui
      // is always ed25519 — curve here refers to the *dWallet*, not the
      // Sui tx signer), submit via GraphQL.
      const txBytes = await tx.build({ client: sui as never });
      const { signature } = await keypair.signTransaction(txBytes);
      const execResult = await sui.core.executeTransaction({
        transaction: txBytes,
        signatures: [signature],
      });
      const execInner = execResult.$kind === 'Transaction'
        ? execResult.Transaction
        : execResult.FailedTransaction;
      const digest = execInner?.digest ?? '';

      // Re-read the dwallet to confirm state transition. Give the indexer
      // a moment to catch up — read-after-write can race with tx finality
      // on the read replica regardless of transport.
      await new Promise((r) => setTimeout(r, 2000));
      const after = await ika.getDWallet(spec.dwalletId) as unknown as {
        state?: Record<string, unknown>;
      };
      const stateAfterKeys = after.state ? Object.keys(after.state) : [];
      const stateAfter = stateAfterKeys[0] ?? 'Unknown';

      return {
        ok: true,
        digest,
        stateBefore,
        stateAfter,
        curve,
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return { ok: false, error, durationMs: Date.now() - t0 };
    }
  }

  /**
   * Increment C of the signing flow: request a presign on ultron's
   * Active dWallet. The IKA network performs the MPC presign rounds
   * asynchronously after this PTB lands; the resulting Presign object
   * starts in the Requested state and reaches Completed once the
   * network's MPC pipeline produces the presign material.
   *
   * This method only submits the REQUEST. Increment D will:
   *   1. Poll the Presign object until state === Completed
   *   2. Build the sign PTB referencing the verified presign cap
   *   3. Submit the sign tx
   *   4. Parse the signature out of the resulting Sign session
   *
   * Splitting C from D keeps each step independently observable for
   * debugging and lets us confirm presign cost / latency before
   * committing to the full sign flow.
   */
  private async _requestPresign(curve: 'ed25519' | 'secp256k1' = 'secp256k1'): Promise<{
    ok: boolean;
    error?: string;
    digest?: string;
    presignCapId?: string;
    presignObjectId?: string;
    state?: string;
    curve?: string;
    durationMs: number;
  }> {
    const t0 = Date.now();
    try {
      const keeper = keeperSecret(this.env);
      if (!keeper) {
        return { ok: false, error: 'ultron keeper key not configured', durationMs: Date.now() - t0 };
      }

      const spec = ULTRON_DWALLETS[curve];
      const ikaCurve = curve === 'ed25519' ? Curve.ED25519 : Curve.SECP256K1;

      const keypair = ultronKeypair(this.env);
      const ultronAddress = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());

      // Reconstruct the same deterministic seed used for accept-share so
      // the presign references the same encrypted user share keys.
      const seed = await deriveUltronSeed(
        keeper,
        ultronAddress,
        curve,
      );
      const userShareEncryptionKeys = await UserShareEncryptionKeys.fromRootSeedKey(seed, ikaCurve);

      const { ika, sui } = await getIkaClient();
      const dwallet = await ika.getDWallet(spec.dwalletId);
      const dwAny = dwallet as unknown as Record<string, unknown> & {
        state?: Record<string, unknown>;
      };
      const stateKeys = dwAny.state ? Object.keys(dwAny.state) : [];
      const stateBefore = stateKeys[0] ?? 'Unknown';
      if (stateBefore !== 'Active') {
        return {
          ok: false,
          error: `dWallet not Active (current: ${stateBefore}). Run accept-share first.`,
          state: stateBefore,
          curve,
          durationMs: Date.now() - t0,
        };
      }

      // Find ultron's IKA + SUI coins to pay for the presign request.
      // Both `paymentIka` and `paymentSui` are passed as Move object
      // arguments, so they need to be real on-chain coin objects rather
      // than splitCoins outputs (which the IKA coordinator's payment
      // helper rejects as "Unused result without the drop ability"
      // because it consumes them by value rather than by reference).
      const fetchCoins = async (coinType: string) => {
        const res = await fetch('https://sui-rpc.publicnode.com', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'suix_getCoins',
            params: [ultronAddress, coinType],
          }),
        });
        const j = await res.json() as { result?: { data?: Array<{ coinObjectId: string; version: string; digest: string; balance: string }> } };
        return (j.result?.data ?? []).filter(c => BigInt(c.balance) > 0n)
          .sort((a, b) => Number(BigInt(b.balance) - BigInt(a.balance)));
      };
      const ikaCoins = await fetchCoins('0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA');
      if (ikaCoins.length === 0) {
        return {
          ok: false,
          error: `ultron has no IKA coins to pay for presign (address ${ultronAddress})`,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      const suiCoinsAll = await fetchCoins('0x2::sui::SUI');
      // Need at least 2 SUI coins: one for gas, one for the presign
      // payment arg. If ultron only has one we have to split — but that
      // brings back the "Unused result" error, so make sure the keeper
      // SUI is split to multiple coins beforehand. For now, refuse with
      // a clear error so the operator knows to send a small SUI coin
      // to ultron explicitly.
      if (suiCoinsAll.length < 2) {
        return {
          ok: false,
          error: `ultron needs at least 2 SUI coin objects (one for gas, one for presign payment); has ${suiCoinsAll.length}. Send a small standalone SUI coin to ${ultronAddress.slice(0, 10)}…`,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      const ikaCoin = ikaCoins[0];
      // Use the SMALLEST SUI coin for the presign payment (avoid burning
      // ultron's main gas reserve), and let the builder pick a different
      // coin for gas automatically by NOT calling tx.setGasPayment.
      const suiPaymentCoin = [...suiCoinsAll].sort((a, b) => Number(BigInt(a.balance) - BigInt(b.balance)))[0];

      // Build the presign PTB: requestPresign returns an UnverifiedPresignCap
      // which we transfer to ultron so it persists past the tx for the
      // sign step.
      const tx = new Transaction();
      tx.setSender(ultronAddress);
      const ikaCoinArg = tx.objectRef({
        objectId: ikaCoin.coinObjectId,
        version: ikaCoin.version,
        digest: ikaCoin.digest,
      });
      const suiCoinArg = tx.objectRef({
        objectId: suiPaymentCoin.coinObjectId,
        version: suiPaymentCoin.version,
        digest: suiPaymentCoin.digest,
      });

      const ikaTx = new IkaTransaction({
        ikaClient: ika,
        transaction: tx,
        userShareEncryptionKeys,
      });
      // Cast dwallet as never — the SDK's strict union type insists on a
      // concrete variant tag we don't statically narrow here. Runtime check
      // (stateBefore === 'Active' above) is the actual guarantee.
      const unverifiedPresignCap = ikaTx.requestPresign({
        dWallet: dwallet as never,
        signatureAlgorithm: 'ECDSASecp256k1' as never,
        ikaCoin: ikaCoinArg,
        suiCoin: suiCoinArg,
      });
      // Persist the cap to ultron so Increment D can fetch it later.
      tx.transferObjects([unverifiedPresignCap], tx.pure.address(ultronAddress));

      const txBytes = await tx.build({ client: sui as never });
      const { signature } = await keypair.signTransaction(txBytes);
      const execResult = await sui.core.executeTransaction({
        transaction: txBytes,
        signatures: [signature],
      });
      const execInner = execResult.$kind === 'Transaction'
        ? execResult.Transaction
        : execResult.FailedTransaction;
      const digest = execInner?.digest ?? '';
      console.log(`[request-presign:${curve}] tx submitted, digest=${digest}`);

      // Pull the tx via JSON-RPC to inspect objectChanges and find the
      // newly-created Presign + UnverifiedPresignCap object IDs. Same
      // event-shape concern as accept-share — JSON-RPC is reliable for
      // structured Move object data.
      await new Promise((r) => setTimeout(r, 2000));
      const txDetailRes = await fetch('https://sui-rpc.publicnode.com', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'sui_getTransactionBlock',
          params: [digest, { showObjectChanges: true, showEffects: true }],
        }),
      });
      const txDetailJson = await txDetailRes.json() as {
        result?: {
          objectChanges?: Array<{ type: string; objectType?: string; objectId?: string; sender?: string; owner?: unknown }>;
          effects?: { status?: { status?: string; error?: string } };
        };
      };
      const status = txDetailJson.result?.effects?.status?.status;
      if (status !== 'success') {
        return {
          ok: false,
          error: `presign tx status: ${status} ${txDetailJson.result?.effects?.status?.error ?? ''}`,
          digest,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      const changes = txDetailJson.result?.objectChanges ?? [];
      const presignChange = changes.find((c) => c.objectType?.includes('::coordinator_inner::Presign'));
      const capChange = changes.find((c) => c.objectType?.includes('::coordinator_inner::UnverifiedPresignCap')
        || c.objectType?.includes('::coordinator_inner::VerifiedPresignCap'));
      const presignObjectId = presignChange?.objectId;
      const presignCapId = capChange?.objectId;
      console.log(`[request-presign:${curve}] presign=${presignObjectId} cap=${presignCapId}`);

      return {
        ok: true,
        digest,
        presignCapId,
        presignObjectId,
        state: 'Requested',
        curve,
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return { ok: false, error, durationMs: Date.now() - t0 };
    }
  }

  /**
   * Increment D step 1: poll a Presign object until its state reaches
   * `Completed`. IKA's MPC network takes a few seconds to produce the
   * presign material after the request PTB lands; we can't progress to
   * the sign step until the presign is fully baked.
   *
   * We read via raw JSON-RPC `sui_getObject` (not GraphQL) — Mega Punch II
   * proved that GraphQL reshapes byte-array fields in ways that break the
   * downstream WASM pipeline. For byte-sensitive reads, JSON-RPC is the
   * reliable transport even post-sunset (PublicNode/BlockVision keep
   * serving JSON-RPC-compatible endpoints from their own nodes).
   *
   * Move enum variants come back from sui_getObject as `state.<VariantName>`
   * on the content.fields payload — we look for `Completed` and also
   * defensively handle a `{variant,fields}` shape in case the shape ever
   * migrates.
   */
  private async _pollPresignCompleted(presignId: string): Promise<{
    ok: boolean;
    error?: string;
    completed?: boolean;
    state?: string;
    durationMs: number;
  }> {
    const t0 = Date.now();
    if (!presignId) {
      return { ok: false, error: 'presignId required', durationMs: Date.now() - t0 };
    }
    const TIMEOUT_MS = 60_000;
    const INTERVAL_MS = 2_000;
    let lastState = 'Unknown';
    while (Date.now() - t0 < TIMEOUT_MS) {
      try {
        const res = await fetch('https://sui-rpc.publicnode.com', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'sui_getObject',
            params: [presignId, { showContent: true }],
          }),
        });
        if (res.ok) {
          const json = await res.json() as {
            result?: { data?: { content?: { fields?: { state?: unknown } } } };
          };
          const stateRaw = json.result?.data?.content?.fields?.state;
          if (stateRaw && typeof stateRaw === 'object') {
            const stateObj = stateRaw as Record<string, unknown> & { variant?: string };
            if (stateObj.variant) {
              lastState = stateObj.variant;
            } else {
              const keys = Object.keys(stateObj);
              const variantKey = keys.find((k) => k !== 'type' && k !== 'fields');
              if (variantKey) lastState = variantKey;
            }
            if (lastState === 'Completed') {
              return {
                ok: true,
                completed: true,
                state: lastState,
                durationMs: Date.now() - t0,
              };
            }
            if (lastState === 'NetworkRejected') {
              return {
                ok: false,
                error: 'presign NetworkRejected',
                completed: false,
                state: lastState,
                durationMs: Date.now() - t0,
              };
            }
          }
        }
      } catch (err) {
        console.log(`[poll-presign] fetch err: ${err instanceof Error ? err.message : String(err)}`);
      }
      await new Promise((r) => setTimeout(r, INTERVAL_MS));
    }
    return {
      ok: false,
      error: `presign did not reach Completed within ${TIMEOUT_MS}ms (last=${lastState})`,
      completed: false,
      state: lastState,
      durationMs: Date.now() - t0,
    };
  }

  /**
   * Increment D step 2: build + submit the sign PTB. Takes a completed
   * Presign object (caller is responsible for polling to Completed first),
   * the unverified/verified presign cap that was transferred to ultron
   * by the Increment C request_presign PTB, and a message to sign.
   *
   * The PTB layout:
   *   1. Read ultron's encrypted user share (for the zero-trust path)
   *   2. approveMessage(dWalletCap, curve, algo, hashScheme, message)
   *   3. verifyPresignCap(unverifiedPresignCap) → verifiedCap
   *   4. requestSign(dWallet, messageApproval, verifiedCap, presign,
   *      encryptedUserShare, message, algo, ikaCoin, suiCoin)
   *   5. sign with ultron's Ed25519 keypair, submit via core.executeTransaction
   *
   * Returns the digest + the SignSession object ID parsed out of
   * objectChanges so step 3 can poll it.
   */
  private async _requestSign(params: {
    curve: 'ed25519' | 'secp256k1';
    presignObjectId: string;
    presignCapId: string;
    message: Uint8Array;
    hashScheme: string;
  }): Promise<{
    ok: boolean;
    error?: string;
    digest?: string;
    signSessionId?: string;
    curve?: string;
    durationMs: number;
  }> {
    const t0 = Date.now();
    try {
      const keeper = keeperSecret(this.env);
      if (!keeper) {
        return { ok: false, error: 'ultron keeper key not configured', durationMs: Date.now() - t0 };
      }
      const { curve, presignObjectId, presignCapId, message, hashScheme } = params;
      if (!presignObjectId || !presignCapId) {
        return { ok: false, error: 'presignObjectId and presignCapId required', durationMs: Date.now() - t0 };
      }
      if (!message || message.length === 0) {
        return { ok: false, error: 'empty message', durationMs: Date.now() - t0 };
      }

      const spec = ULTRON_DWALLETS[curve];
      const ikaCurve = curve === 'ed25519' ? Curve.ED25519 : Curve.SECP256K1;
      const signatureAlgorithm = curve === 'ed25519'
        ? SignatureAlgorithm.EdDSA
        : SignatureAlgorithm.ECDSASecp256k1;
      // Accept loose string inputs and cast to the Hash enum — the SDK's
      // runtime validator rejects invalid combos, which is the real
      // contract. We're not relying on TS to narrow.
      const hashEnum = (Hash as Record<string, string>)[hashScheme] ?? hashScheme;

      const keypair = ultronKeypair(this.env);
      const ultronAddress = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());

      const seed = await deriveUltronSeed(
        keeper,
        ultronAddress,
        curve,
      );
      const userShareEncryptionKeys = await UserShareEncryptionKeys.fromRootSeedKey(seed, ikaCurve);

      const { ika, sui } = await getIkaClient();

      // Fetch the dwallet + the completed presign + the encrypted user share
      // in parallel — all three are inputs the SDK needs to build the sign PTB.
      const [dwallet, presign, encryptedUserShare] = await Promise.all([
        ika.getDWallet(spec.dwalletId),
        ika.getPresign(presignObjectId),
        ika.getEncryptedUserSecretKeyShare(spec.encryptedShareId),
      ]);
      const dwAny = dwallet as unknown as { state?: Record<string, unknown>; dwallet_cap_id?: string };
      const stateKeys = dwAny.state ? Object.keys(dwAny.state) : [];
      if (stateKeys[0] !== 'Active') {
        return {
          ok: false,
          error: `dWallet not Active (current: ${stateKeys[0] ?? 'Unknown'})`,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      const dWalletCapId = dwAny.dwallet_cap_id;
      if (!dWalletCapId) {
        return {
          ok: false,
          error: 'dwallet_cap_id not present on dwallet object',
          curve,
          durationMs: Date.now() - t0,
        };
      }

      // Find ultron's IKA coin for the sign fee. Same pattern as
      // _requestPresign (Increment C).
      const coinsRes = await fetch('https://sui-rpc.publicnode.com', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'suix_getCoins',
          params: [ultronAddress, '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA'],
        }),
      });
      const coinsJson = await coinsRes.json() as {
        result?: { data?: Array<{ coinObjectId: string; version: string; digest: string; balance: string }> };
      };
      const ikaCoins = coinsJson.result?.data ?? [];
      if (ikaCoins.length === 0) {
        return {
          ok: false,
          error: `ultron has no IKA coins to pay for sign (address ${ultronAddress})`,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      const ikaCoin = ikaCoins.sort((a, b) => Number(BigInt(b.balance) - BigInt(a.balance)))[0];

      // Build the sign PTB.
      const tx = new Transaction();
      tx.setSender(ultronAddress);
      const ikaCoinArg = tx.objectRef({
        objectId: ikaCoin.coinObjectId,
        version: ikaCoin.version,
        digest: ikaCoin.digest,
      });
      const suiCoinArg = tx.splitCoins(tx.gas, [tx.pure.u64(50_000_000)]); // 0.05 SUI

      const ikaTx = new IkaTransaction({
        ikaClient: ika,
        transaction: tx,
        userShareEncryptionKeys,
      });

      // approveMessage creates a MessageApproval object binding the
      // dwalletCap + the message bytes + hash scheme. Runtime validates
      // curve/algo/hash combo, we cast away the strict union.
      const messageApproval = ikaTx.approveMessage({
        dWalletCap: dWalletCapId,
        curve: ikaCurve as never,
        signatureAlgorithm: signatureAlgorithm as never,
        hashScheme: hashEnum as never,
        message,
      });

      // verifyPresignCap takes the unverified cap ID and returns the
      // verified cap (usable in requestSign). Must be in the same PTB.
      const verifiedPresignCap = ikaTx.verifyPresignCap({
        unverifiedPresignCap: presignCapId,
      });

      // requestSign closes the loop: it consumes the verified cap, the
      // completed presign, the encrypted user share, and the message,
      // and emits a SignSession object the network will fill with the
      // final signature bytes.
      await ikaTx.requestSign({
        dWallet: dwallet as never,
        messageApproval,
        hashScheme: hashEnum as never,
        verifiedPresignCap,
        presign: presign as never,
        encryptedUserSecretKeyShare: encryptedUserShare,
        message,
        signatureScheme: signatureAlgorithm as never,
        ikaCoin: ikaCoinArg,
        suiCoin: suiCoinArg[0],
      });

      const txBytes = await tx.build({ client: sui as never });
      const { signature } = await keypair.signTransaction(txBytes);
      const execResult = await sui.core.executeTransaction({
        transaction: txBytes,
        signatures: [signature],
      });
      const execInner = execResult.$kind === 'Transaction'
        ? execResult.Transaction
        : execResult.FailedTransaction;
      const digest = execInner?.digest ?? '';
      console.log(`[request-sign:${curve}] tx submitted, digest=${digest}`);

      // Pull the tx to extract the SignSession object ID from
      // objectChanges. Give the indexer a beat.
      await new Promise((r) => setTimeout(r, 2000));
      const txDetailRes = await fetch('https://sui-rpc.publicnode.com', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'sui_getTransactionBlock',
          params: [digest, { showObjectChanges: true, showEffects: true }],
        }),
      });
      const txDetailJson = await txDetailRes.json() as {
        result?: {
          objectChanges?: Array<{ type: string; objectType?: string; objectId?: string }>;
          effects?: { status?: { status?: string; error?: string } };
        };
      };
      const status = txDetailJson.result?.effects?.status?.status;
      if (status !== 'success') {
        return {
          ok: false,
          error: `sign tx status: ${status} ${txDetailJson.result?.effects?.status?.error ?? ''}`,
          digest,
          curve,
          durationMs: Date.now() - t0,
        };
      }
      const changes = txDetailJson.result?.objectChanges ?? [];
      const signChange = changes.find((c) => c.objectType?.includes('::coordinator_inner::SignSession'));
      const signSessionId = signChange?.objectId;
      console.log(`[request-sign:${curve}] signSession=${signSessionId}`);

      return {
        ok: true,
        digest,
        signSessionId,
        curve,
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return { ok: false, error, durationMs: Date.now() - t0 };
    }
  }

  /**
   * Increment D step 3: poll a SignSession object until state === Completed,
   * then parse the signature bytes out of the completed state payload via
   * the SDK's parseSignatureFromSignOutput helper.
   *
   * Same JSON-RPC transport + variant-shape handling as the presign poll.
   * When Completed, the state payload carries a `signature: number[]`
   * field that contains the raw MPC sign output — parseSignatureFromSignOutput
   * converts that into the canonical curve/algorithm-specific signature
   * bytes (DER-encoded for ECDSA, raw 64 bytes for Ed25519).
   */
  /**
   * Weavile Assurance Move 1 — generic 32-byte hash signing entry point.
   *
   * Signs an arbitrary 32-byte hash via IKA 2PC-MPC. Used for:
   *   - EIP-4337 UserOp hashes (secp256k1, KECCAK256) — WeavileAssuranceAgent
   *   - Paymaster data EIP-712 digests (secp256k1, KECCAK256)
   *   - Raw Solana/Sui tx body hashes (ed25519, SHA512)
   *
   * Reuses the existing IKA ceremony machinery end-to-end:
   *   _requestPresign → _pollPresignCompleted → _requestSign → _pollSignCompleted.
   * The hash is fed in as the "message" bytes with an appropriate hashScheme;
   * IKA's approveMessage contract accepts the 32-byte digest directly.
   *
   * dWallet lookup: matches against ULTRON_DWALLETS[curve], the
   * DO-state-persisted paymaster signer (set via setPaymasterSigner),
   * or the compile-time PAYMASTER_SIGNER_DWALLET fallback. Additional
   * specs (per-stealth dWallets from Weavile scans) can be threaded
   * in later by extending the lookup here.
   *
   * Returns a 0x-prefixed hex signature:
   *   - secp256k1: 64 bytes (r || s), DER or compact per SDK parser
   *   - ed25519: 64 bytes raw
   */
  /** Weavile Assurance Move 6 — persist the paymaster-signer dWallet
   *  freshly minted by the admin "Rumble Paymaster Squid" flow. Replaces
   *  the PAYMASTER_SIGNER_DWALLET compile-time constant so rotation
   *  never requires a code paste + redeploy. Admin-gated by the caller
   *  (the Worker route adds an ultron-sig check before proxying in). */
  @callable({})
  async setPaymasterSigner(params: {
    dwalletId: string;
    ethAddress: string;
    encryptedShareId?: string;
    dkgDigest?: string;
  }): Promise<{ ok: boolean; setAtMs: number }> {
    const { dwalletId, ethAddress } = params;
    if (!dwalletId?.startsWith('0x') || dwalletId.length !== 66) {
      throw new Error('setPaymasterSigner: dwalletId must be 0x-prefixed 32-byte hex');
    }
    if (!ethAddress?.startsWith('0x') || ethAddress.length !== 42) {
      throw new Error('setPaymasterSigner: ethAddress must be 0x-prefixed 20-byte hex');
    }
    const setAtMs = Date.now();
    this.setState({
      ...this.state,
      paymasterSigner: { dwalletId, ethAddress, setAtMs },
    });
    console.log(`[UltronSigningAgent] paymaster signer set → ${ethAddress} (dwallet=${dwalletId.slice(0, 10)}…)`);
    return { ok: true, setAtMs };
  }

  /** Read-only view of the current paymaster-signer. Returns null until
   *  setPaymasterSigner has been called. Used by WeavileAssuranceAgent
   *  when assembling paymasterAndData (Move 7) and by the admin UI to
   *  display current-state. */
  @callable({})
  async getPaymasterSigner(): Promise<{
    dwalletId: string;
    ethAddress: string;
    setAtMs: number;
  } | null> {
    return this.state.paymasterSigner ?? null;
  }

  // ── withdrawSolUltron: ed25519 dWallet signing of raw Solana message bytes ──────────────
  //
  // EdDSA + Hash.SHA512 is plain Ed25519: IKA signs the message bytes we pass (no pre-hashing by us), so the
  // Solana legacy message goes in as-is and the result verifies with ed25519.verify(sig, message, pubkey).
  // EdDSA requires a *global* presign (the SDK only allows per-dWallet presigns for ECDSA), paid with ultron's IKA
  // coin + gas coin. All Sui I/O goes through GraphQL (public JSON-RPC is gone).

  private async _solBase() {
    ensureWasmReady();
    const keypair = ultronKeypair(this.env);
    const address = normalizeSuiAddress(keypair.getPublicKey().toSuiAddress());
    const { ika, sui } = await getIkaClient();
    return { keypair, address, ika, sui };
  }

  private async _solCoins(base: { address: string; sui: SuiGraphQLClient }, coinType: string) {
    const out: Array<{ objectId: string; version: string; digest: string; balance: string }> = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const page = await base.sui.core.listCoins({ owner: base.address, coinType, limit: 50, cursor });
      out.push(...page.objects.map((c) => ({ objectId: c.objectId, version: c.version, digest: c.digest, balance: c.balance })));
      if (!page.hasNextPage) break;
      cursor = page.cursor;
    }
    return out.filter((c) => BigInt(c.balance) > 0n).sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : -1));
  }

  private async _solExec(base: { keypair: Ed25519Keypair; sui: SuiGraphQLClient }, tx: Transaction) {
    // Always pay gas from SUI coins: left unset, the SDK may pay from the address balance with a ValidDuring
    // expiration, which the GraphQL client cannot decode ("Unknown value 3 for enum TransactionExpiration").
    if (!tx.getData().gasData.payment?.length) {
      const owner = base.keypair.toSuiAddress();
      const gas = await this._solCoins({ address: owner, sui: base.sui }, '0x2::sui::SUI');
      if (!gas.length) throw new Error(`ultron (${owner}) has no SUI coin for gas`);
      tx.setGasPayment(gas.slice(0, 3).map((c) => ({ objectId: c.objectId, version: c.version, digest: c.digest })));
    }
    // GraphQL's own resolver decodes server-built tx bytes (expiration variant 3 breaks it) — resolve via core API.
    const bytes = await tx.build({ client: coreResolvingClient(base.sui) as never });
    const { signature } = await base.keypair.signTransaction(bytes);
    const res = await base.sui.core.executeTransaction({ transaction: bytes, signatures: [signature], include: { effects: true, events: true, objectTypes: true } });
    const t = res.$kind === 'Transaction' ? res.Transaction : res.FailedTransaction;
    if (res.$kind !== 'Transaction' || !t?.status?.success) {
      throw new Error(`Sui tx ${t?.digest ?? '?'} failed: ${JSON.stringify(t?.status?.error ?? 'unknown').slice(0, 300)}`);
    }
    return t;
  }

  /** Make sure ultron holds one IKA coin >= 10 IKA and >= 0.3 SUI; Cetus SUI → IKA swap when IKA is short. */
  private async _solEnsureFunds(): Promise<{ mode: string; swapDigest?: string; suiMist: string; ikaMist: string }> {
    const base = await this._solBase();
    const read = async () => {
      const [sui, ika] = await Promise.all([this._solCoins(base, '0x2::sui::SUI'), this._solCoins(base, IKA_COIN_TYPE)]);
      const sum = (cs: typeof sui) => cs.reduce((t, c) => t + BigInt(c.balance), 0n);
      return { sui, ika, suiMist: sum(sui), ikaMist: sum(ika), maxIka: ika[0] ? BigInt(ika[0].balance) : 0n };
    };
    let coins = await read();
    // SUI parked in the address balance (not a coin) → one SUI coin, so presign/sign/swap can spend it.
    const bal = await base.sui.core.getBalance({ owner: base.address, coinType: '0x2::sui::SUI' }).catch(() => null);
    const addrBal = BigInt(bal?.balance?.addressBalance ?? '0');
    if (addrBal > 0n && coins.suiMist >= REDEEM_GAS_BUDGET_MIST) {
      const ref0 = (c: { objectId: string; version: string; digest: string }) => ({ objectId: c.objectId, version: c.version, digest: c.digest });
      const rtx = await buildRedeemAddressBalanceTransaction({ owner: base.address, amountMist: addrBal, gasCoins: coins.sui.map(ref0) });
      const rt = await this._solExec(base, rtx);
      console.log(`[sol-withdraw] redeemed ${addrBal} mist from the address balance into a coin (${rt.digest})`);
      for (let i = 0; i < 12; i++) {
        const seen = await read().catch(() => null);
        if (seen && seen.suiMist > coins.suiMist) { coins = seen; break; }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    const price = await fetchCetusIkaPriceSui();
    const plan = planWithdrawIkaFunding({ suiMist: coins.suiMist, ikaMist: coins.ikaMist, maxIkaCoinMist: coins.maxIka, ikaPriceSui: price });
    if (plan.mode === 'direct') return { mode: 'direct', suiMist: coins.suiMist.toString(), ikaMist: coins.ikaMist.toString() };
    if (plan.mode !== 'swap-sui') {
      throw new Error(`ultron (${base.address}) cannot fund an IKA presign + sign: ${plan.reason ?? plan.mode}. Send SUI to ${base.address}.`);
    }
    const ref = (c: { objectId: string; version: string; digest: string }) => ({ objectId: c.objectId, version: c.version, digest: c.digest });
    const tx = await buildWithdrawIkaSwapTransaction({
      owner: base.address, plan, needIkaMist: WITHDRAW_IKA_NEED_MIST,
      gasCoins: coins.sui.map(ref), ikaCoins: coins.ika.map(ref),
    });
    const t = await this._solExec(base, tx);
    for (let i = 0; i < 12; i++) {
      const seen = await read().catch(() => null);
      if (seen && seen.maxIka >= WITHDRAW_IKA_NEED_MIST && seen.suiMist >= WITHDRAW_SUI_NEED_MIST) {
        return { mode: 'swap-sui', swapDigest: t.digest, suiMist: seen.suiMist.toString(), ikaMist: seen.ikaMist.toString() };
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error(`IKA swap ${t.digest} landed but the IKA coin is not visible yet; retry`);
  }

  /** dWallet + encrypted share + the share keys whose address matches the share's encryption_key_address. */
  private async _solShare(base: { address: string; ika: IkaClient }) {
    const spec = ULTRON_DWALLETS.ed25519;
    const [dWallet, share] = await Promise.all([base.ika.getDWallet(spec.dwalletId), base.ika.getEncryptedUserSecretKeyShare(spec.encryptedShareId)]);
    const secrets = [...new Set([keeperSecret(this.env), this.env.ULTRON_PRIVATE_KEY].filter((x): x is string => !!x))];
    const candidates = secrets.flatMap((secret, i) => [base.address, LEGACY_ULTRON_ADDRESS].map((addr) => ({
      label: `secret${i}@${addr.slice(0, 6)}`,
      make: async () => UserShareEncryptionKeys.fromRootSeedKey(await deriveUltronSeed(secret, addr, 'ed25519'), Curve.ED25519),
    })));
    const encAddr = (share as unknown as { encryption_key_address: string }).encryption_key_address;
    const { keys, label } = await pickShareKeys(candidates, encAddr);
    console.log(`[sol-withdraw] share keys: ${label}`);
    return { dWallet, share, keys };
  }

  private async _solPresign(): Promise<{ presignId: string; capId: string; digest: string }> {
    const base = await this._solBase();
    // An earlier run may have paid for a presign and then failed (e.g. indexer lag): reuse a completed, unspent
    // global ED25519/EdDSA presign cap ultron already owns instead of paying IKA for another.
    const reused = await this._solReusablePresign(base);
    if (reused) { console.log('[sol-withdraw] reusing presign ' + reused.presignId + ' (cap ' + reused.capId + ')'); return reused; }
    const { dWallet, keys } = await this._solShare(base);
    const [ikaCoin] = await this._solCoins(base, IKA_COIN_TYPE);
    if (!ikaCoin) throw new Error('ultron holds no IKA');
    const tx = new Transaction();
    tx.setSender(base.address);
    const ikaTx = new IkaTransaction({ ikaClient: base.ika, transaction: tx as never, userShareEncryptionKeys: keys });
    const cap = ikaTx.requestGlobalPresign({
      dwalletNetworkEncryptionKeyId: (dWallet as unknown as { dwallet_network_encryption_key_id: string }).dwallet_network_encryption_key_id,
      curve: Curve.ED25519,
      signatureAlgorithm: SignatureAlgorithm.EdDSA as never,
      ikaCoin: tx.object(ikaCoin.objectId),
      suiCoin: tx.gas,
    });
    tx.transferObjects([cap as never], tx.pure.address(base.address));
    const t = await this._solExec(base, tx);
    const created = new Set((t.effects?.changedObjects ?? []).filter((o) => o.idOperation === 'Created').map((o) => o.objectId));
    const capId = Object.entries(t.objectTypes ?? {}).find(([id, ty]) => created.has(id) && /::coordinator_inner::UnverifiedPresignCap$/.test(ty))?.[0];
    if (!capId) throw new Error(`presign tx ${t.digest} created no UnverifiedPresignCap`);
    // The GraphQL indexer can lag the just-executed tx by a few seconds ("Object ... not found"): retry the read.
    let presignId: string | undefined;
    for (let i = 0; i < 15 && !presignId; i++) {
      if (i) await new Promise((r) => setTimeout(r, 2_000));
      try {
        const capObj = await base.sui.core.getObject({ objectId: capId, include: { json: true } as never });
        presignId = ((capObj as unknown as { object?: { json?: { presign_id?: string } } }).object?.json?.presign_id);
      } catch (err) {
        if (i === 14) throw err;
      }
    }
    if (!presignId) throw new Error(`cap ${capId} has no presign_id`);
    await base.ika.getPresignInParticularState(presignId, 'Completed', { timeout: 120_000 });
    return { presignId, capId, digest: t.digest };
  }

  private async _solReusablePresign(base: { address: string; ika: IkaClient; sui: SuiGraphQLClient }): Promise<{ presignId: string; capId: string; digest: string } | null> {
    try {
      const pkg = getNetworkConfig('mainnet').packages.ikaDwallet2pcMpcOriginalPackage;
      const page = await base.sui.core.listOwnedObjects({ owner: base.address, type: pkg + '::coordinator_inner::UnverifiedPresignCap', include: { json: true } } as never);
      const caps = ((page as unknown as { objects: Array<{ objectId: string; json?: { presign_id?: string } }> }).objects ?? []);
      for (const c of caps) {
        const presignId = c.json?.presign_id;
        if (!presignId) continue;
        const p = await base.ika.getPresign(presignId) as unknown as { curve: number; signature_algorithm: number; dwallet_id: string | null; state: { $kind?: string } };
        if (isReusableSolPresign(p)) return { presignId, capId: c.objectId, digest: 'reused' };
      }
    } catch (err) {
      console.log('[sol-withdraw] presign reuse lookup failed, presigning fresh: ' + (err instanceof Error ? err.message : String(err)));
    }
    return null;
  }

  private async _solSign(presign: { presignId: string; capId: string }, message: Uint8Array): Promise<{ signature: Uint8Array; signId: string; digest: string }> {
    const base = await this._solBase();
    const [{ dWallet, share, keys }] = await Promise.all([this._solShare(base), installProtocolParams(base.ika)]);
    const presignObj = await base.ika.getPresignInParticularState(presign.presignId, 'Completed', { timeout: 60_000 });
    const [ikaCoin] = await this._solCoins(base, IKA_COIN_TYPE);
    if (!ikaCoin) throw new Error('ultron holds no IKA');
    const tx = new Transaction();
    tx.setSender(base.address);
    const ikaTx = new IkaTransaction({ ikaClient: base.ika, transaction: tx as never, userShareEncryptionKeys: keys });
    const messageApproval = ikaTx.approveMessage({
      dWalletCap: (dWallet as unknown as { dwallet_cap_id: string }).dwallet_cap_id,
      curve: Curve.ED25519,
      signatureAlgorithm: SignatureAlgorithm.EdDSA as never,
      hashScheme: Hash.SHA512 as never,
      message,
    });
    const verifiedPresignCap = ikaTx.verifyPresignCap({ unverifiedPresignCap: presign.capId });
    await ikaTx.requestSign({
      dWallet: dWallet as never,
      messageApproval,
      hashScheme: Hash.SHA512 as never,
      verifiedPresignCap,
      presign: presignObj as never,
      encryptedUserSecretKeyShare: share as never,
      message,
      signatureScheme: SignatureAlgorithm.EdDSA as never,
      ikaCoin: tx.object(ikaCoin.objectId),
      suiCoin: tx.gas,
    });
    const t = await this._solExec(base, tx);
    const ev = (t.events ?? []).find((e) => /SignRequestEvent>?$/.test(e.eventType));
    const fromEvent = (ev?.json as { event_data?: { sign_id?: string } } | null)?.event_data?.sign_id;
    const created = new Set((t.effects?.changedObjects ?? []).filter((o) => o.idOperation === 'Created').map((o) => o.objectId));
    const fromObject = Object.entries(t.objectTypes ?? {}).find(([id, ty]) => created.has(id) && /::coordinator_inner::SignSession$/.test(ty))?.[0];
    const signId = fromEvent ?? fromObject;
    if (!signId) throw new Error(`sign tx ${t.digest} recorded no sign session`);
    const done = await base.ika.getSignInParticularState(signId, Curve.ED25519, SignatureAlgorithm.EdDSA as never, 'Completed', { timeout: 120_000 });
    const raw = (done as unknown as { state: { Completed: { signature: number[] } } }).state.Completed.signature;
    const signature = await parseSignatureFromSignOutput(Curve.ED25519, SignatureAlgorithm.EdDSA as never, Uint8Array.from(raw));
    return { signature, signId, digest: t.digest };
  }

  @callable({})
  async signForStealth(params: {
    dwalletId: string;
    hash: string;
    curve: 'secp256k1' | 'ed25519';
  }): Promise<{ sig: string }> {
    const { dwalletId, hash, curve } = params;

    if (curve !== 'secp256k1' && curve !== 'ed25519') {
      throw new Error(`signForStealth: invalid curve '${String(curve)}' (must be secp256k1 or ed25519)`);
    }
    if (typeof hash !== 'string' || !hash.startsWith('0x')) {
      throw new Error(`signForStealth: hash must be a 0x-prefixed hex string`);
    }
    const hexBody = hash.slice(2);
    if (hexBody.length !== 64 || !/^[0-9a-fA-F]+$/.test(hexBody)) {
      throw new Error(`signForStealth: hash must decode to exactly 32 bytes (got ${hexBody.length / 2} hex chars)`);
    }
    const hashBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      hashBytes[i] = parseInt(hexBody.slice(i * 2, i * 2 + 2), 16);
    }

    // Resolve dWallet spec. Move 1 supports the two ultron dWallets and the
    // (currently null) paymaster signer. Future moves extend this to per-
    // stealth dWallets by threading a spec registry through DO state.
    const ultronSpec = ULTRON_DWALLETS[curve];
    let matched = false;
    if (ultronSpec.dwalletId === dwalletId) matched = true;
    if (PAYMASTER_SIGNER_DWALLET && PAYMASTER_SIGNER_DWALLET.dwalletId === dwalletId) matched = true;
    if (this.state?.paymasterSigner && this.state.paymasterSigner.dwalletId === dwalletId) matched = true;
    if (!matched) {
      throw new Error(`signForStealth: unknown dwalletId '${dwalletId}' for curve ${curve}`);
    }

    // Hash scheme must match curve per IKA's validity matrix (see Hash enum
    // jsdoc in @ika.xyz/sdk types). The hash we receive is already digested
    // (EIP-4337 userOpHash is keccak256, Solana tx body is sha512-ready, etc),
    // so we pass it as message bytes and declare the appropriate scheme.
    const hashScheme = curve === 'secp256k1' ? 'KECCAK256' : 'SHA512';

    // Step 1: request presign on the Active dWallet.
    const presignResult = await this._requestPresign(curve);
    if (!presignResult.ok || !presignResult.presignObjectId || !presignResult.presignCapId) {
      throw new Error(`signForStealth: presign request failed: ${presignResult.error ?? 'unknown'}`);
    }

    // Step 2: poll presign until Completed.
    const presignPoll = await this._pollPresignCompleted(presignResult.presignObjectId);
    if (!presignPoll.ok || !presignPoll.completed) {
      throw new Error(`signForStealth: presign did not complete: ${presignPoll.error ?? 'unknown'}`);
    }

    // Step 3: submit sign PTB against the completed presign.
    const signResult = await this._requestSign({
      curve,
      presignObjectId: presignResult.presignObjectId,
      presignCapId: presignResult.presignCapId,
      message: hashBytes,
      hashScheme,
    });
    if (!signResult.ok || !signResult.signSessionId) {
      throw new Error(`signForStealth: sign request failed: ${signResult.error ?? 'unknown'}`);
    }

    // Step 4: poll sign session until Completed, parse signature bytes.
    const signPoll = await this._pollSignCompleted(signResult.signSessionId, curve);
    if (!signPoll.ok || !signPoll.signatureHex) {
      throw new Error(`signForStealth: sign did not complete: ${signPoll.error ?? 'unknown'}`);
    }

    return { sig: `0x${signPoll.signatureHex}` };
  }

  private async _pollSignCompleted(
    signSessionId: string,
    curve: 'ed25519' | 'secp256k1' = 'secp256k1',
  ): Promise<{
    ok: boolean;
    error?: string;
    completed?: boolean;
    signatureHex?: string;
    state?: string;
    durationMs: number;
  }> {
    const t0 = Date.now();
    if (!signSessionId) {
      return { ok: false, error: 'signSessionId required', durationMs: Date.now() - t0 };
    }
    const TIMEOUT_MS = 60_000;
    const INTERVAL_MS = 2_000;
    let lastState = 'Unknown';
    let rawSignatureOutput: number[] | null = null;
    while (Date.now() - t0 < TIMEOUT_MS) {
      try {
        const res = await fetch('https://sui-rpc.publicnode.com', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'sui_getObject',
            params: [signSessionId, { showContent: true }],
          }),
        });
        if (res.ok) {
          const json = await res.json() as {
            result?: { data?: { content?: { fields?: { state?: unknown } } } };
          };
          const stateRaw = json.result?.data?.content?.fields?.state;
          if (stateRaw && typeof stateRaw === 'object') {
            const stateObj = stateRaw as Record<string, unknown> & { variant?: string; fields?: unknown };
            let variantName = '';
            let variantFields: unknown = null;
            if (stateObj.variant) {
              variantName = stateObj.variant;
              variantFields = stateObj.fields;
            } else {
              const keys = Object.keys(stateObj).filter((k) => k !== 'type' && k !== 'fields');
              if (keys.length > 0) {
                variantName = keys[0];
                variantFields = (stateObj as Record<string, unknown>)[variantName];
              }
            }
            lastState = variantName || lastState;
            if (variantName === 'Completed') {
              // The signature payload is nested — variantFields may be
              // `{ signature: [...] }` or `{ fields: { signature: [...] } }`
              // depending on how sui_getObject serialized it.
              const payload = variantFields as Record<string, unknown> | null;
              const sigCandidate = payload && typeof payload === 'object'
                ? (payload as { signature?: unknown; fields?: { signature?: unknown } }).signature
                  ?? (payload as { fields?: { signature?: unknown } }).fields?.signature
                : null;
              if (Array.isArray(sigCandidate)) {
                rawSignatureOutput = sigCandidate as number[];
              }
              break;
            }
            if (variantName === 'NetworkRejected') {
              return {
                ok: false,
                error: 'sign NetworkRejected',
                completed: false,
                state: lastState,
                durationMs: Date.now() - t0,
              };
            }
          }
        }
      } catch (err) {
        console.log(`[poll-sign] fetch err: ${err instanceof Error ? err.message : String(err)}`);
      }
      await new Promise((r) => setTimeout(r, INTERVAL_MS));
    }

    if (!rawSignatureOutput) {
      return {
        ok: false,
        error: `sign did not reach Completed within ${TIMEOUT_MS}ms (last=${lastState})`,
        completed: false,
        state: lastState,
        durationMs: Date.now() - t0,
      };
    }

    try {
      ensureWasmReady();
      const ikaCurve = curve === 'ed25519' ? Curve.ED25519 : Curve.SECP256K1;
      const algo = curve === 'ed25519' ? SignatureAlgorithm.EdDSA : SignatureAlgorithm.ECDSASecp256k1;
      const rawBytes = new Uint8Array(rawSignatureOutput);
      const parsed = await parseSignatureFromSignOutput(
        ikaCurve as never,
        algo as never,
        rawBytes,
      );
      const signatureHex = Array.from(parsed).map((b) => b.toString(16).padStart(2, '0')).join('');
      return {
        ok: true,
        completed: true,
        signatureHex,
        state: 'Completed',
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return {
        ok: false,
        error: `parseSignatureFromSignOutput failed: ${error}`,
        completed: true,
        state: 'Completed',
        durationMs: Date.now() - t0,
      };
    }
  }
}
