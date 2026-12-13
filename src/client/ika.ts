/**
 * Client-side Ika dWallet integration.
 *
 * Handles:
 *   - Checking for existing dWallets
 *   - Multi-chain address derivation (BTC, ETH, etc.)
 *   - DKG provisioning (WASM runs in browser, gas sponsored by keeper)
 */

import {
  IkaClient, IkaTransaction, getNetworkConfig,
  publicKeyFromDWalletOutput, Curve,
  UserShareEncryptionKeys, createRandomSessionIdentifier, prepareDKG, prepareDKGAsync,
} from '@ika.xyz/sdk';
export { Curve } from '@ika.xyz/sdk';
import { deriveUserEncryptionSeed, resolveUserEncryptionSeed, type UserSeedSource } from './ika-user-seed.js';
import { buildIkaRedeemMessage } from '../ika-voucher-message.js';

// ─── Timing constants ────────────────────────────────────────────────
const TX_INDEX_WAIT_MS = 2_000;
const ACTIVATION_POLL_MS = 5_000;
import type { DWalletCap } from '@ika.xyz/sdk';
import { Transaction } from '@mysten/sui/transactions';
import { SuiJsonRpcClient } from '@mysten/sui/jsonRpc';
import { deriveAddress, chainsForCurve, IkaCurve, type ChainConfig } from './chains.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { grpcClient, gqlClient, jsonRpcClient } from '../rpc.js';

let ikaClient: IkaClient | null = null;

/**
 * Runtime IKA network detection — mirrors getSuinsNetwork() in src/suins.ts.
 * Returns 'testnet' for localhost and dotski-devnet.*.workers.dev, else 'mainnet'.
 *
 * NOTE: IKA testnet DKG is currently BLOCKED — IKA_ENC_KEY table IDs below
 * are mainnet-specific and testnet equivalents aren't wired up yet. The
 * network detection exists so IkaClient can be pointed at the right Sui
 * network, and so getProtocolPublicParametersDirect() can throw a clear
 * "testnet not yet supported" error instead of silently hitting nonexistent
 * mainnet object IDs.
 */
export function getIkaNetwork(): 'mainnet' | 'testnet' {
  try {
    const host = (typeof location !== 'undefined' ? location.hostname : '') || '';
    if (host === 'localhost' || host === '127.0.0.1') return 'testnet';
    if (host.startsWith('dotski-devnet.') && host.endsWith('.workers.dev')) return 'testnet';
  } catch {}
  return 'mainnet';
}

/** JSON-RPC via same-origin proxy — used for getCoins, executeTransactionBlock */
let localJsonRpc: SuiJsonRpcClient | null = null;
function getLocalJsonRpc(): SuiJsonRpcClient {
  if (!localJsonRpc) {
    localJsonRpc = new SuiJsonRpcClient({ url: '/api/rpc', network: getIkaNetwork() });
  }
  return localJsonRpc;
}

let initPromise: Promise<void> | null = null;

async function getClient(): Promise<IkaClient> {
  if (!ikaClient) {
    const config = getNetworkConfig(getIkaNetwork());

    // Race all three transports — first one to initialize() wins.
    // gRPC has pagination bug, GraphQL hung before, JSON-RPC works but sunsets April 2026.
    // Promise.any takes the first success; if all fail, we get AggregateError.
    if (!initPromise) {
      const transports = [
        { name: 'GraphQL', client: gqlClient },
        { name: 'gRPC', client: grpcClient },
        { name: 'JSON-RPC', client: jsonRpcClient },
      ];

      initPromise = Promise.any(
        transports.map(async ({ name, client: suiClient }) => {
          const candidate = new IkaClient({ config, suiClient: suiClient as any });
          await candidate.initialize();
          console.log(`[ika] initialize() succeeded with ${name}`);
          ikaClient = candidate;
        }),
      ).catch((aggErr) => {
        // All three failed — use JSON-RPC anyway (known to partially work)
        console.warn('[ika] All transports failed initialize():', aggErr.errors?.map((e: any) => e?.message?.slice(0, 80)));
        ikaClient = new IkaClient({ config, suiClient: jsonRpcClient as any });
        return ikaClient.initialize().catch((err) => {
          console.warn('[ika] JSON-RPC fallback partial failure (non-fatal):', err?.message?.slice(0, 120));
        });
      });
    }
  }
  await initPromise;
  return ikaClient!;
}

// ── IKA mainnet encryption key constants ────────────────────────────
// The SDK's fetchEncryptionKeysFromNetwork crashes because it tries to read
// ALL 242 reconfiguration outputs (some pruned). We bypass it by reading
// the specific TableVec data we need directly.
const IKA_ENC_KEY = {
  id: '0x0a9c0b88a5c729378bce1a98a8c285f1dde26f89e53d07164dba8a059dc15587',
  epoch: 1,
  networkDKGOutputTableId: '0xaf474872701d540e9bd02bcac57e1708e8b735bbb8795905ac1a2a4f07e5bf1e',
  // Latest valid reconfiguration output (key=242 from reconfiguration_public_outputs)
  reconfigOutputTableId: '0x751cf7d555e3eac20d717422e75775b593a261e63f65687fb562a9387ae30ae8',
};

/**
 * Bypass the SDK's broken getProtocolPublicParameters.
 * Reads the two TableVec objects directly and calls WASM to convert.
 */
async function getProtocolPublicParametersDirect(
  _client: IkaClient,
  curve: typeof Curve.SECP256K1 | typeof Curve.ED25519,
): Promise<Uint8Array> {
  console.log('[ika:dkg] Bypassing SDK — reading TableVec data directly...');

  // Use gRPC for TableVec reads — fast binary protocol, no query size limit.
  // readTableVecAsRawBytes uses hasNextPage (not the broken cursor===cursor pattern)
  // so gRPC pagination works fine here. GraphQL hits 5KB query payload limit.
  //
  // IKA_ENC_KEY table IDs are mainnet-specific. On testnet we don't yet have
  // equivalent network-DKG / reconfig TableVec object IDs, so this path must
  // fail loudly rather than silently querying nonexistent objects.
  // TODO(devnet): populate testnet IKA_ENC_KEY constants once available.
  if (getIkaNetwork() !== 'mainnet') {
    throw new Error('IKA testnet not yet supported — mainnet only. DKG table IDs are not wired up for testnet.');
  }
  const config = getNetworkConfig('mainnet');
  const readerClient = new IkaClient({ config, suiClient: grpcClient as any });
  await readerClient.initialize().catch(() => {}); // non-fatal
  const reader = readerClient as any;

  console.log('[ika:dkg] Reading network DKG public output (JSON-RPC)...');
  const networkDkgOutput = await reader.readTableVecAsRawBytes(IKA_ENC_KEY.networkDKGOutputTableId);
  console.log('[ika:dkg] Network DKG output:', networkDkgOutput.length, 'bytes');

  console.log('[ika:dkg] Reading reconfiguration public output (JSON-RPC)...');
  const reconfigOutput = await reader.readTableVecAsRawBytes(IKA_ENC_KEY.reconfigOutputTableId);
  console.log('[ika:dkg] Reconfig output:', reconfigOutput.length, 'bytes');

  console.log('[ika:dkg] Converting to protocol public parameters (WASM)...');
  const crypto = await import('../../node_modules/@ika.xyz/sdk/dist/esm/client/cryptography.js');
  const params = await crypto.reconfigurationPublicOutputToProtocolPublicParameters(
    curve, reconfigOutput, networkDkgOutput,
  );
  console.log('[ika:dkg] Protocol public parameters:', params.length, 'bytes');
  return params;
}

/** Race a promise against a timeout. Rejects with a clear message on expiry. */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer!));
}

/**
 * Check if the user has any existing dWallet capabilities.
 * Returns the first dWallet cap found, or null.
 */
export async function checkExistingDWallets(address: string): Promise<{
  hasDWallet: boolean;
  caps: DWalletCap[];
  count: number;
}> {
  try {
    const client = await getClient();
    const result = await client.getOwnedDWalletCaps(address, undefined, 10);
    return {
      hasDWallet: result.dWalletCaps.length > 0,
      caps: result.dWalletCaps,
      count: result.dWalletCaps.length,
    };
  } catch {
    // Ika network may not be reachable
    return { hasDWallet: false, caps: [], count: 0 };
  }
}

// ── Multi-chain address derivation ──────────────────────────────────

/**
 * Extract the raw compressed public key from a secp256k1 dWallet's public output.
 * Tries IKA WASM first, falls back to manual BCS extraction.
 */
async function extractPubkey(publicOutput: Uint8Array): Promise<Uint8Array> {
  try {
    const bcsEncodedKey = await publicKeyFromDWalletOutput(Curve.SECP256K1, publicOutput);
    return bcsEncodedKey.length === 33
      ? bcsEncodedKey
      : bcsEncodedKey.slice(bcsEncodedKey.length - 33);
  } catch {
    // WASM may fail — extract manually from public_output
    // Format: [version, 33, 02/03, ...32 bytes] — compressed secp256k1 pubkey
    if (publicOutput.length >= 35 && (publicOutput[2] === 2 || publicOutput[2] === 3) && publicOutput[1] === 33) {
      return publicOutput.slice(2, 35);
    }
    throw new Error('Could not extract public key from dWallet output');
  }
}

/**
 * Extract the raw 32-byte public key from an ed25519 dWallet's public output.
 * Tries IKA WASM first, falls back to manual BCS extraction.
 */
async function extractEd25519Pubkey(publicOutput: Uint8Array): Promise<Uint8Array> {
  try {
    const bcsEncodedKey = await publicKeyFromDWalletOutput(Curve.ED25519, publicOutput);
    return bcsEncodedKey.length === 32
      ? bcsEncodedKey
      : bcsEncodedKey.slice(bcsEncodedKey.length - 32);
  } catch {
    // WASM may fail — extract manually from public_output
    // Format: [version, 32, ...32 bytes] — ed25519 pubkey
    if (publicOutput.length >= 34 && publicOutput[1] === 32) {
      return publicOutput.slice(2, 34);
    }
    throw new Error('Could not extract ed25519 public key from dWallet output');
  }
}

/**
 * Derive a chain-native address from a dWallet's public output.
 * Uses the chain registry to resolve curve params + derivation function.
 *
 * @example
 *   deriveChainAddress('btc', publicOutput)  // → 'bc1q...'
 *   deriveChainAddress('ethereum', pubOut)    // → '0x...' (when implemented)
 */
export async function deriveChainAddress(
  chainIdOrAlias: string,
  publicOutput: Uint8Array,
): Promise<string> {
  const rawPubkey = await extractPubkey(publicOutput);
  return deriveAddress(chainIdOrAlias, rawPubkey);
}

/** Convenience alias — derive Bitcoin address from dWallet public output. */
export async function deriveBtcAddress(publicOutput: Uint8Array): Promise<string> {
  return deriveChainAddress('btc', publicOutput);
}

/**
 * Get all chain addresses derivable from a single secp256k1 dWallet.
 * Returns only chains whose derivation is implemented.
 */
export async function deriveAllAddresses(
  publicOutput: Uint8Array,
): Promise<Array<{ chain: string; name: string; address: string }>> {
  const rawPubkey = await extractPubkey(publicOutput);
  const chains = chainsForCurve(IkaCurve.SECP256K1);
  const results: Array<{ chain: string; name: string; address: string }> = [];
  for (const chain of chains) {
    try {
      const address = chain.deriveAddress(rawPubkey);
      results.push({ chain: chain.caipId, name: chain.name, address });
    } catch {
      // Derivation not implemented for this chain — skip
    }
  }
  return results;
}

// ── Cross-chain status ──────────────────────────────────────────────

/**
 * Get cross-chain wallet info for display.
 */
export interface CrossChainStatus {
  ika: boolean;
  dwalletCount: number;
  dwalletId: string;
  /** The secp256k1 dWallet behind ethAddress (signs EVM txs). */
  ethDWalletId?: string;
  /** The ed25519 dWallet behind solAddress (signs Solana txs). */
  solDWalletId?: string;
  /** Object IDs of every DWalletCap the wallet currently owns. Populated
   *  for the SUIAMI Roster's `dwallet_caps: vector<address>` field —
   *  non-empty caps flip `IdentityRecord.verified` to true on-chain. */
  dwalletCaps: string[];
  btcAddress: string;
  ethAddress: string;
  solAddress: string;
  /** All derivable addresses from all dWallets */
  addresses: Array<{ chain: string; name: string; address: string }>;
}

// ── DKG Provisioning (client-side) ──────────────────────────────────

export interface ProvisionCallbacks {
  /** Sign a transaction as the user (wallet popup). Returns base64 signature. */
  signTransaction: (txBytes: Uint8Array) => Promise<{ signature: string }>;
  /** Sign AND execute a transaction (WaaP needs this — server-side execution). */
  signAndExecuteTransaction: (txBytes: Uint8Array) => Promise<{ digest: string; effects?: unknown }>;
  /** Whether the wallet is WaaP (uses signAndExecuteTransaction, non-sponsored). */
  isWaap?: boolean;
  /** Called with status updates during provisioning. */
  onStatus?: (msg: string) => void;
  /** Which curve to provision. Defaults to SECP256K1 (BTC/ETH). Use ED25519 for Solana. */
  requestedCurve?: typeof Curve.SECP256K1 | typeof Curve.ED25519;
  /** Address that receives the DWalletCap. Defaults to sender (userAddress). */
  targetOwner?: string;
  /** 32-byte seed to use instead of a random one. Deterministic so the
   *  encryption keys can be re-derived later by a party that knows the
   *  seed (e.g. server-side keeper). Required for autonomous target signing. */
  encryptionSeed?: Uint8Array;
  /** Sign a personal message as the user. Used to derive the user's
   *  recoverable share-encryption seed when no `encryptionSeed` is given.
   *  Defaults to the connected wallet's signPersonalMessage. */
  signPersonalMessage?: (message: Uint8Array) => Promise<{ signature: string }>;
  /** Redeemed sponsored-dWallet voucher: follow-up txs (share accept) are gas-sponsored under it, no SuiNS needed. */
  voucherId?: string;
}

/**
 * Provision a dWallet for the user.
 *
 * Flow:
 *   1. Check for existing dWallet of the requested curve — skip if found
 *   2. Check /api/ika/provision for SuiNS gate + keeper info
 *   3. Run DKG WASM in browser (prepareDKG)
 *   4. Build PTB: DKG request with keeper as gas sponsor
 *   5. User signs as sender, keeper signs as gas owner via /api/sponsor-gas
 *   6. Submit with both signatures
 *   7. Poll for dWallet to reach Active state
 *
 * Returns the CrossChainStatus once the dWallet is active.
 */
export async function provisionDWallet(
  userAddress: string,
  callbacks: ProvisionCallbacks,
): Promise<CrossChainStatus> {
  const log = callbacks.onStatus ?? (() => {});
  const curve = callbacks.requestedCurve ?? Curve.SECP256K1;
  const curveLabel = curve === Curve.ED25519 ? 'ed25519' : 'secp256k1';
  console.log('[ika:dkg] provisionDWallet called for', userAddress, 'curve:', curveLabel, 'isWaap:', callbacks.isWaap);

  // Step 0: Check if the RECIPIENT of the DWalletCap already has a dWallet
  // of this curve. When targetOwner is set (e.g. rumble-for-ultron) the
  // sender's own dWallets are irrelevant — skipping based on the sender's
  // state would silently no-op a legitimate DKG for a different owner.
  log('Checking existing...');
  const checkAddr = callbacks.targetOwner ?? userAddress;
  const existing = await getCrossChainStatus(checkAddr);
  if (curve === Curve.SECP256K1 && existing.btcAddress && !loadPendingAccept(checkAddr, curve)) {
    console.log(`[ika:dkg] ${checkAddr.slice(0, 10)}… already has secp256k1 dWallet, skipping DKG`);
    log('Already active!');
    return existing;
  }
  if (curve === Curve.ED25519 && existing.solAddress && !loadPendingAccept(checkAddr, curve)) {
    console.log(`[ika:dkg] ${checkAddr.slice(0, 10)}… already has ed25519 dWallet, skipping DKG`);
    log('Already active!');
    return existing;
  }

  // Step 1: Check eligibility + get keeper info
  log('Checking...');
  console.log('[ika:dkg] Step 1: /api/ika/provision...');
  const provRes = await fetch('/api/ika/provision', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: userAddress }),
  });
  if (!provRes.ok) {
    const err = await provRes.json().catch(() => ({ error: 'Provision check failed' })) as { error?: string };
    throw new Error(err.error ?? 'Not eligible for sponsored DKG');
  }
  const { keeperAddress, suiCoins } = await provRes.json() as {
    keeperAddress: string;
    suiCoins: Array<{ objectId: string; version: string; digest: string }>;
    ikaCoins: Array<{ objectId: string; version: string; digest: string }>;
  };
  console.log('[ika:dkg] Step 1: OK — keeper:', keeperAddress, 'suiCoins:', suiCoins.length);

  if (!suiCoins.length) throw new Error('Keeper has no SUI for gas');

  // Step 2: Prepare DKG crypto
  // Split into sub-steps so we can see exactly where it hangs:
  //   2a. IKA client init
  //   2b. getProtocolPublicParameters (network — fetches 250+ objects)
  //   2c. prepareDKG (WASM — pure crypto, no network)
  log('Preparing...');
  console.log('[ika:dkg] Step 2a: getClient + initialize...');
  const client = await withTimeout(getClient(), 60_000, 'IKA client init');
  console.log('[ika:dkg] Step 2a: client ready');

  // Seed: caller-supplied (keeper / guest flows re-derive it server-side),
  // otherwise derived from a deterministic wallet signature so the user can
  // re-create it later. NEVER random: a random seed that isn't stored makes
  // the user share undecryptable and the dWallet permanently unable to sign.
  let seedBytes: Uint8Array;
  const selfOwned = !callbacks.targetOwner || callbacks.targetOwner === userAddress;
  if (callbacks.encryptionSeed && callbacks.encryptionSeed.length === 32) {
    seedBytes = callbacks.encryptionSeed;
    console.log('[ika:dkg] using caller-supplied deterministic encryption seed');
  } else if (selfOwned) {
    log('Unlocking key...');
    seedBytes = await deriveUserEncryptionSeed(
      userAddress,
      callbacks.signPersonalMessage ?? (await import('../wallet.js')).signPersonalMessage,
      { verify: true },
    );
    console.log('[ika:dkg] using wallet-signature-derived user seed');
  } else {
    throw new Error('provisionDWallet: a DWalletCap for another owner needs a caller-supplied encryptionSeed, or nobody could ever decrypt its share');
  }
  const userShareEncryptionKeys = await UserShareEncryptionKeys.fromRootSeedKey(seedBytes, curve);
  const keyOwner = callbacks.targetOwner ?? userAddress;

  // Resume: an earlier run created this dWallet but didn't finish accepting
  // the share. Same seed → same keys, so finish the accept instead of DKG.
  const pending = loadPendingAccept(keyOwner, curve);
  if (pending && selfOwned) {
    log('Finishing activation...');
    await acceptUserShare({ client, keys: userShareEncryptionKeys, userAddress, digest: pending, callbacks, log });
    clearPendingAccept(keyOwner, curve);
    return getCrossChainStatus(keyOwner);
  }
  const sessionIdentifier = createRandomSessionIdentifier();

  // Skip SDK's getProtocolPublicParameters — it hangs with GraphQL/gRPC (pagination bug)
  // and fails with JSON-RPC (pruned reconfiguration objects). Read TableVec data directly.
  console.log('[ika:dkg] Step 2b: getProtocolPublicParameters (direct bypass)...');
  log('Fetching params...');
  const protocolPublicParameters = await getProtocolPublicParametersDirect(client, curve);
  console.log('[ika:dkg] Step 2b: got protocolPublicParameters, length:', protocolPublicParameters.length);

  console.log('[ika:dkg] Step 2c: prepareDKG (WASM crypto)...');
  log('Computing DKG...');
  const dkgInput = await prepareDKG(
    protocolPublicParameters, curve, userShareEncryptionKeys.encryptionKey,
    sessionIdentifier, userAddress,
  );
  console.log('[ika:dkg] Step 2c: prepareDKG DONE');

  // Step 3: Network encryption key — use known ID (SDK's getLatestNetworkEncryptionKey
  // calls fetchEncryptionKeysFromNetwork which hangs with GraphQL/gRPC)
  console.log('[ika:dkg] Step 3: using known encryption key ID');
  const encKey = { id: IKA_ENC_KEY.id };
  console.log('[ika:dkg] Step 3: encKey id:', encKey.id);

  // Step 4: Build the PTB — unified path for ALL wallets (WaaP + Phantom + Backpack)
  log('Building...');
  console.log('[ika:dkg] Step 4: building transactions...');
  const IKA_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';

  // Check if user already has IKA
  const userIkaCheck = await getLocalJsonRpc().getCoins({ owner: userAddress, coinType: IKA_TYPE });
  let userIkaCoinId = (userIkaCheck as any)?.data?.find((c: any) => BigInt(c.balance || '0') > 0n)?.coinObjectId;
  console.log('[ika:dkg] Step 4: user IKA coin:', userIkaCoinId ?? 'none');

  if (!userIkaCoinId) {
    log('Funding...');
    console.log('[ika:dkg] Step 4: requesting IKA funding...');
    const fundRes = await fetch('/api/ika/fund', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: userAddress }),
    });
    if (!fundRes.ok) {
      const err = await fundRes.json().catch(() => ({ error: 'Fund failed' })) as { error?: string };
      throw new Error(err.error ?? 'IKA funding failed');
    }
    await new Promise(r => setTimeout(r, TX_INDEX_WAIT_MS));
    const recheck = await getLocalJsonRpc().getCoins({ owner: userAddress, coinType: IKA_TYPE });
    userIkaCoinId = (recheck as any)?.data?.find((c: any) => BigInt(c.balance || '0') > 0n)?.coinObjectId;
    if (!userIkaCoinId) throw new Error('IKA funding succeeded but coin not found yet — try again');
    console.log('[ika:dkg] Step 4: funded, IKA coin:', userIkaCoinId);
  }

  // SUI for DKG gas reimbursement — use user's own SUI
  const userSuiCheck = await getLocalJsonRpc().getCoins({ owner: userAddress, coinType: '0x2::sui::SUI' });
  const userSuiCoinId = (userSuiCheck as any)?.data?.[0]?.coinObjectId;
  if (!userSuiCoinId) throw new Error('No SUI coins found');
  console.log('[ika:dkg] Step 4: user SUI coin:', userSuiCoinId);

  if (callbacks.isWaap) {
    // ── WaaP: combine reg + DKG into single tx (one signAndExecuteTransaction call) ──
    // WaaP's signAndExecuteTransaction is intermittently broken (re-serialization bug).
    // Combining into one tx avoids: separate reg tx failing + indexer timing + coin staleness.
    log('Building tx...');
    console.log('[ika:dkg] Step 4: WaaP — building combined reg+DKG transaction...');

    const dkgTx = new Transaction();
    dkgTx.setSender(userAddress);

    const ikaCoin2 = dkgTx.object(userIkaCoinId);
    // Split from gas coin — don't reference the SUI coin explicitly or builder
    // can't also use it for gas (only 1 SUI coin, causes "insufficient balance")
    const suiCoin2 = dkgTx.splitCoins(dkgTx.gas, [dkgTx.pure.u64(100_000_000)]);

    const ikaTx2 = new IkaTransaction({ ikaClient: client, transaction: dkgTx, userShareEncryptionKeys });

    // Check whether an encryption key for this curve already exists for the
    // caller. If a prior DKG attempt failed AFTER register_encryption_key ran
    // (e.g. the accept-share step was never completed and the dWallet got
    // stuck in AwaitingKeyHolderSignature), the on-chain table already holds
    // the exact encryption key bytes we'd re-register — trying again aborts
    // with `0x2::dynamic_field::add` code 0 ("field already exists"). The
    // IkaClient's `getActiveEncryptionKey(address)` simulates the coordinator
    // read and returns silently if a key is registered. We use it as a
    // presence probe — if it throws, we include register; if it returns,
    // we skip to avoid the collision.
    let skipRegisterEncryptionKey = false;
    try {
      // Encryption keys are indexed by the seed-derived signer address,
      // not the user's Sui address.
      await client.getActiveEncryptionKey(userShareEncryptionKeys.getSuiAddress());
      skipRegisterEncryptionKey = true;
      console.log('[ika:dkg] encryption key already registered for', userAddress.slice(0, 10), '— skipping registerEncryptionKey');
    } catch {
      console.log('[ika:dkg] no existing encryption key, will include registerEncryptionKey');
    }
    if (!skipRegisterEncryptionKey) {
      await ikaTx2.registerEncryptionKey({ curve });
    }

    const dkgResult = await ikaTx2.requestDWalletDKG({
      curve,
      dkgRequestInput: dkgInput,
      sessionIdentifier: ikaTx2.registerSessionIdentifier(sessionIdentifier),
      ikaCoin: ikaCoin2,
      suiCoin: suiCoin2,
      dwalletNetworkEncryptionKeyId: encKey.id,
    });
    const _capOwner = callbacks.targetOwner ?? userAddress;
    dkgTx.transferObjects([dkgResult[0]], dkgTx.pure.address(_capOwner));
    dkgTx.transferObjects([suiCoin2], dkgTx.pure.address(userAddress));

    log(_capOwner !== userAddress ? `Signing (cap → ${_capOwner.slice(0, 8)}…)...` : 'Signing...');
    console.log('[ika:dkg] Step 5: WaaP — building + signAndExecuteTransaction...');
    // Match working WaaP tx pattern: gRPC first, GraphQL fallback
    let txBytes: Uint8Array;
    try {
      txBytes = await dkgTx.build({ client: grpcClient as never });
    } catch {
      txBytes = await dkgTx.build({ client: gqlClient as never });
    }
    const execResult = await callbacks.signAndExecuteTransaction(txBytes);
    const digest = execResult.digest ?? '';
    console.log('[ika:dkg] Step 5: WaaP exec result digest:', digest);

    if (!digest) {
      console.error('[ika:dkg] DKG tx failed — no digest');
      throw new Error('DKG transaction failed — no digest returned');
    }

    if (selfOwned) {
      await finishUserDkg({ client, keys: userShareEncryptionKeys, userAddress, digest, curve, userPublicOutput: dkgInput.userPublicOutput, callbacks, log });
    }

    log('Activating...');
    const checkField = curve === Curve.ED25519 ? 'solAddress' : 'btcAddress';
    for (let i = 0; i < 24; i++) {
      await new Promise(r => setTimeout(r, ACTIVATION_POLL_MS));
      const status = await getCrossChainStatus(userAddress);
      if (status.ika && status[checkField]) {
        log('Active!');
        return status;
      }
      log(`Activating (${i + 1}/24)`);
    }
    return getCrossChainStatus(userAddress);
  }

  // ── Phantom/Backpack: separate reg tx (sponsored) then DKG tx ──
  log('Registering key...');
  console.log('[ika:dkg] Step 4a: register encryption key tx...');
  {
    const regTx = new Transaction();
    regTx.setSender(userAddress);
    regTx.setGasOwner(keeperAddress);
    regTx.setGasPayment(suiCoins.slice(0, 1));
    const regIkaTx = new IkaTransaction({ ikaClient: client, transaction: regTx, userShareEncryptionKeys });
    await regIkaTx.registerEncryptionKey({ curve });
    const regBytes = await regTx.build({ client: grpcClient as any });
    const regB64 = btoa(String.fromCharCode(...regBytes));
    const regSponsorRes = await fetch('/api/sponsor-gas', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txBytes: regB64, senderAddress: userAddress }),
    });
    if (regSponsorRes.ok) {
      const { sponsorSig: regSponsorSig } = await regSponsorRes.json() as { sponsorSig: string };
      const { signature: regUserSig } = await callbacks.signTransaction(regBytes);
      try {
        await getLocalJsonRpc().executeTransactionBlock({
          transactionBlock: regB64,
          signature: [regUserSig, regSponsorSig],
          options: { showEffects: true },
          requestType: 'WaitForLocalExecution',
        });
      } catch (regErr) {
        console.warn('[ika:dkg] Step 4a: registration tx failed (may already exist):', regErr);
      }
      await new Promise(r => setTimeout(r, TX_INDEX_WAIT_MS));
    }
  }

  // ── Build the DKG transaction (Phantom/Backpack) ──
  log('Building DKG tx...');
  console.log('[ika:dkg] Step 4b: building DKG transaction...');

  const userSuiCheck2 = await getLocalJsonRpc().getCoins({ owner: userAddress, coinType: '0x2::sui::SUI' });
  const userSuiCoinId2 = (userSuiCheck2 as any)?.data?.[0]?.coinObjectId;
  const userIkaCheck2 = await getLocalJsonRpc().getCoins({ owner: userAddress, coinType: IKA_TYPE });
  const userIkaCoinId2 = (userIkaCheck2 as any)?.data?.find((c: any) => BigInt(c.balance || '0') > 0n)?.coinObjectId;

  const dkgTx = new Transaction();
  dkgTx.setSender(userAddress);
  const refreshProv = await fetch('/api/ika/provision', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: userAddress }),
  });
  const refreshData = await refreshProv.json() as any;
  dkgTx.setGasOwner(keeperAddress);
  dkgTx.setGasPayment((refreshData.suiCoins ?? suiCoins).slice(0, 3));

  const ikaCoin2 = dkgTx.object(userIkaCoinId2 || userIkaCoinId);
  const suiCoin2 = dkgTx.splitCoins(dkgTx.object(userSuiCoinId2 || userSuiCoinId), [dkgTx.pure.u64(100_000_000)]);

  const ikaTx2 = new IkaTransaction({ ikaClient: client, transaction: dkgTx, userShareEncryptionKeys });

  const dkgResult = await ikaTx2.requestDWalletDKG({
    curve,
    dkgRequestInput: dkgInput,
    sessionIdentifier: ikaTx2.registerSessionIdentifier(sessionIdentifier),
    ikaCoin: ikaCoin2,
    suiCoin: suiCoin2,
    dwalletNetworkEncryptionKeyId: encKey.id,
  });
  const _capOwner2 = callbacks.targetOwner ?? userAddress;
  dkgTx.transferObjects([dkgResult[0]], dkgTx.pure.address(_capOwner2));
  dkgTx.transferObjects([suiCoin2], dkgTx.pure.address(userAddress));

  // Step 5: Sign and submit (Phantom/Backpack — sponsored)
  log(_capOwner2 !== userAddress ? `Signing (cap → ${_capOwner2.slice(0, 8)}…)...` : 'Signing...');
  let digest: string;
  {
    // Phantom/Backpack: sponsored tx (two signatures)
    console.log('[ika:dkg] Step 5: building sponsored tx bytes...');
    const txBytes = await dkgTx.build({ client: grpcClient as any });
    const b64Tx = btoa(String.fromCharCode(...txBytes));

    console.log('[ika:dkg] Step 5: requesting sponsor sig...');
    const sponsorRes = await fetch('/api/sponsor-gas', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txBytes: b64Tx, senderAddress: userAddress }),
    });
    if (!sponsorRes.ok) {
      const err = await sponsorRes.json().catch(() => ({ error: 'Sponsor signing failed' })) as { error?: string };
      throw new Error(err.error ?? 'Gas sponsorship failed');
    }
    const { sponsorSig } = await sponsorRes.json() as { sponsorSig: string };

    console.log('[ika:dkg] Step 5: requesting user sig...');
    const { signature: userSig } = await callbacks.signTransaction(txBytes);
    console.log('[ika:dkg] Step 5: user signed, sig length:', userSig.length);

    log('Submitting...');
    console.log('[ika:dkg] Step 5: submitting with both sigs...');
    const rpcSubmit = getLocalJsonRpc();
    const execResult = await rpcSubmit.executeTransactionBlock({
      transactionBlock: b64Tx,
      signature: [userSig, sponsorSig],
      options: { showEffects: true },
      requestType: 'WaitForLocalExecution',
    }) as any;
    digest = execResult?.digest ?? '';
    console.log('[ika:dkg] Step 5: exec result digest:', digest, 'status:', execResult?.effects?.status?.status);
  }

  if (!digest) {
    console.error('[ika:dkg] DKG tx failed — no digest');
    throw new Error('DKG transaction failed — no digest returned');
  }

  if (selfOwned) {
    await finishUserDkg({ client, keys: userShareEncryptionKeys, userAddress, digest, curve, userPublicOutput: dkgInput.userPublicOutput, callbacks, log });
  }

  log('Activating...');

  // Step 6: Poll for dWallet to become active
  const checkField2 = curve === Curve.ED25519 ? 'solAddress' : 'btcAddress';
  for (let i = 0; i < 24; i++) { // 2 minutes max
    await new Promise(r => setTimeout(r, ACTIVATION_POLL_MS));
    const status = await getCrossChainStatus(userAddress);
    if (status.ika && status[checkField2]) {
      log('Active!');
      return status;
    }
    log(`Activating (${i + 1}/24)`);
  }

  // Return whatever we have even if not fully active yet
  return getCrossChainStatus(userAddress);
}

// ── User share acceptance ───────────────────────────────────────────
//
// After DKG the dWallet sits in AwaitingKeyHolderSignature until the key
// holder signs the public output with the same share-encryption keys used
// during DKG. Until then it cannot sign. The server does this for ultron
// (`_acceptUltronShare`); this is the user-side equivalent.
//
// If acceptance can't finish in-session, the DKG digest (public data) is
// kept in localStorage so the next provision call resumes instead of
// running a second DKG.

const PENDING_ACCEPT_PREFIX = 'ski:ika-pending-accept:';

// ── USDC-paid sponsored dWallet (voucher redeem) ─────────────────────

export interface SponsoredProvisionOptions extends Omit<ProvisionCallbacks, 'targetOwner' | 'encryptionSeed'> {
  voucherId: string;
  /** Seed source for wallets that can't sign deterministically (passkey PRF, agent local secret). */
  seedSource?: UserSeedSource;
}

const toB64 = (b: Uint8Array) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };

/**
 * Redeem a funded voucher: run DKG locally, send only the encrypted share,
 * and let Passki's treasury front the SUI gas, the 0.1 SUI DKG fee and the
 * IKA fee. The DWalletCap lands in `userAddress`; then accept the share
 * (gas sponsored under the same voucher) and wait for the dWallet to go active.
 */
export async function sponsoredProvision(userAddress: string, opts: SponsoredProvisionOptions): Promise<CrossChainStatus> {
  const log = opts.onStatus ?? (() => {});
  const curve = opts.requestedCurve ?? Curve.SECP256K1;
  const curveLabel = curve === Curve.ED25519 ? 'ed25519' : 'secp256k1';
  const callbacks: ProvisionCallbacks = { ...opts };

  log('Preparing...');
  const [client, sponsorInfo] = await Promise.all([
    withTimeout(getClient(), 60_000, 'IKA client init'),
    fetch('/api/sponsor-info').then((r) => r.json() as Promise<{ sponsorAddress?: string; error?: string }>),
  ]);
  if (!sponsorInfo.sponsorAddress) throw new Error(sponsorInfo.error ?? 'Sponsor unavailable');

  log('Unlocking key...');
  const sign = opts.signPersonalMessage ?? (await import('../wallet.js')).signPersonalMessage;
  const seed = await resolveUserEncryptionSeed(userAddress, opts.seedSource ?? { kind: 'signature', signPersonalMessage: sign }, { verify: true });
  const keys = await UserShareEncryptionKeys.fromRootSeedKey(seed, curve);

  log('Computing DKG...');
  const pp = await getProtocolPublicParametersDirect(client, curve);
  const sessionIdentifier = createRandomSessionIdentifier();
  // The treasury sends the DKG tx, so the session is registered under its address.
  const dkg = await prepareDKG(pp, curve, keys.encryptionKey, sessionIdentifier, sponsorInfo.sponsorAddress);

  let needsKey = true;
  try { await client.getActiveEncryptionKey(keys.getSuiAddress()); needsKey = false; } catch { /* not registered yet */ }

  log('Signing redeem...');
  const timestamp = Date.now();
  const message = buildIkaRedeemMessage({ voucherId: opts.voucherId, recipient: userAddress, curve: curveLabel, timestamp });
  const { signature } = await sign(new TextEncoder().encode(message));

  log('Creating dWallet...');
  const res = await fetch('/api/ika/redeem', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      voucherId: opts.voucherId, recipient: userAddress, curve: curveLabel, timestamp, signature,
      dkg: {
        userDKGMessage: toB64(dkg.userDKGMessage),
        encryptedUserShareAndProof: toB64(dkg.encryptedUserShareAndProof),
        userPublicOutput: toB64(dkg.userPublicOutput),
        signerPublicKey: toB64(keys.getSigningPublicKeyBytes()),
        encryptionKeyAddress: keys.getSuiAddress(),
        sessionIdentifier: toB64(sessionIdentifier),
        ...(needsKey ? { encryptionKey: toB64(keys.encryptionKey), encryptionKeySignature: toB64(await keys.getEncryptionKeySignature()) } : {}),
      },
    }),
  });
  const out = await res.json().catch(() => ({})) as { ok?: boolean; digest?: string; error?: string };
  if (!res.ok || !out.ok || !out.digest) throw new Error(out.error ?? 'Sponsored dWallet creation failed');

  await finishUserDkg({ client, keys, userAddress, digest: out.digest, curve, userPublicOutput: dkg.userPublicOutput, callbacks, log });

  log('Activating...');
  const field = curve === Curve.ED25519 ? 'solAddress' : 'btcAddress';
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, ACTIVATION_POLL_MS));
    const status = await getCrossChainStatus(userAddress);
    if (status.ika && status[field]) { log('Active!'); return status; }
    log(`Activating (${i + 1}/24)`);
  }
  return getCrossChainStatus(userAddress);
}

function pendingKey(owner: string, curve: string): string {
  return `${PENDING_ACCEPT_PREFIX}${owner.toLowerCase()}:${curve}`;
}
function loadPendingAccept(owner: string, curve: string): string | null {
  try { return localStorage.getItem(pendingKey(owner, curve)); } catch { return null; }
}
function savePendingAccept(owner: string, curve: string, digest: string): void {
  try { localStorage.setItem(pendingKey(owner, curve), digest); } catch { /* best-effort */ }
}
function clearPendingAccept(owner: string, curve: string): void {
  try { localStorage.removeItem(pendingKey(owner, curve)); } catch { /* best-effort */ }
}

/** Depth-first search for a field in a parsed Move event (enum shapes vary by RPC). */
function findField(obj: unknown, field: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  if (field in rec) return rec[field];
  for (const v of Object.values(rec)) {
    const hit = findField(v, field);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

async function findDkgShareIds(digest: string): Promise<{
  dwalletId: string;
  encryptedShareId: string;
  userPublicOutput?: Uint8Array;
}> {
  const rpc = getLocalJsonRpc();
  for (let i = 0; i < 10; i++) {
    try {
      const tx = await rpc.getTransactionBlock({ digest, options: { showEvents: true } }) as any;
      const ev = (tx?.events ?? []).find((e: any) => String(e?.type ?? '').includes('DWalletDKGRequestEvent'));
      if (ev) {
        const dwalletId = findField(ev.parsedJson, 'dwallet_id');
        const encryptedShareId = findField(ev.parsedJson, 'encrypted_user_secret_key_share_id');
        const upo = findField(ev.parsedJson, 'user_public_output');
        if (typeof dwalletId === 'string' && typeof encryptedShareId === 'string') {
          return {
            dwalletId,
            encryptedShareId,
            userPublicOutput: Array.isArray(upo) ? new Uint8Array(upo as number[]) : undefined,
          };
        }
        throw new Error(`DKG event in ${digest} has no encrypted user share (public-share dWallet?)`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('DKG event')) throw err;
    }
    await new Promise(r => setTimeout(r, TX_INDEX_WAIT_MS));
  }
  throw new Error(`DWalletDKGRequestEvent not found for ${digest}`);
}

/** Submit a user-sender tx: WaaP executes itself; others are keeper-sponsored. */
async function submitUserTx(
  tx: Transaction,
  userAddress: string,
  callbacks: ProvisionCallbacks,
): Promise<string> {
  if (callbacks.isWaap) {
    let txBytes: Uint8Array;
    try { txBytes = await tx.build({ client: grpcClient as never }); }
    catch { txBytes = await tx.build({ client: gqlClient as never }); }
    const { digest } = await callbacks.signAndExecuteTransaction(txBytes);
    if (!digest) throw new Error('Accept transaction returned no digest');
    return digest;
  }
  let keeperAddress: string;
  let suiCoins: Array<{ objectId: string; version: string; digest: string }>;
  if (callbacks.voucherId) {
    // Sponsored dWallet: the recipient may hold no SuiNS name — use the open sponsor info.
    const info = await fetch('/api/sponsor-info');
    if (!info.ok) throw new Error('Could not get gas sponsor for activation');
    const j = await info.json() as { sponsorAddress: string; gasCoins: Array<{ objectId: string; version: string; digest: string }> };
    keeperAddress = j.sponsorAddress;
    suiCoins = j.gasCoins;
  } else {
    const prov = await fetch('/api/ika/provision', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: userAddress }),
    });
    if (!prov.ok) throw new Error('Could not get gas sponsor for activation');
    ({ keeperAddress, suiCoins } = await prov.json() as {
      keeperAddress: string;
      suiCoins: Array<{ objectId: string; version: string; digest: string }>;
    });
  }
  tx.setGasOwner(keeperAddress);
  tx.setGasPayment(suiCoins.slice(0, 1));
  const txBytes = await tx.build({ client: grpcClient as never });
  const b64 = btoa(String.fromCharCode(...txBytes));
  const sponsorRes = await fetch('/api/sponsor-gas', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ txBytes: b64, senderAddress: userAddress, ...(callbacks.voucherId ? { voucherId: callbacks.voucherId } : {}) }),
  });
  if (!sponsorRes.ok) throw new Error('Gas sponsorship failed for activation');
  const { sponsorSig } = await sponsorRes.json() as { sponsorSig: string };
  const { signature: userSig } = await callbacks.signTransaction(txBytes);
  const res = await getLocalJsonRpc().executeTransactionBlock({
    transactionBlock: b64,
    signature: [userSig, sponsorSig],
    options: { showEffects: true },
    requestType: 'WaitForLocalExecution',
  }) as any;
  if (res?.effects?.status?.status !== 'success') {
    throw new Error(`Accept transaction failed: ${res?.effects?.status?.error ?? 'unknown'}`);
  }
  return res.digest as string;
}

async function acceptUserShare(params: {
  client: IkaClient;
  keys: UserShareEncryptionKeys;
  userAddress: string;
  digest: string;
  userPublicOutput?: Uint8Array;
  callbacks: ProvisionCallbacks;
  log: (msg: string) => void;
}): Promise<void> {
  const { client, keys, userAddress, digest, callbacks, log } = params;
  const ids = await findDkgShareIds(digest);
  const userPublicOutput = params.userPublicOutput ?? ids.userPublicOutput;
  if (!userPublicOutput) throw new Error('User public output not found for DKG ' + digest);

  log('Waiting for network...');
  const current = await client.getDWallet(ids.dwalletId) as any;
  if (current?.state?.$kind === 'Active' || current?.state?.Active) {
    console.log('[ika:accept] dWallet already Active:', ids.dwalletId);
    return;
  }
  const dWallet = await client.getDWalletInParticularState(ids.dwalletId, 'AwaitingKeyHolderSignature', {
    timeout: 180_000, interval: 3_000, maxInterval: 10_000,
  });
  await client.getEncryptedUserSecretKeyShareInParticularState(ids.encryptedShareId, 'NetworkVerificationCompleted', {
    timeout: 180_000, interval: 3_000, maxInterval: 10_000,
  });

  log('Accepting share...');
  const tx = new Transaction();
  tx.setSender(userAddress);
  const ikaTx = new IkaTransaction({ ikaClient: client, transaction: tx as never, userShareEncryptionKeys: keys });
  await ikaTx.acceptEncryptedUserShare({
    dWallet: dWallet as never,
    userPublicOutput,
    encryptedUserSecretKeyShareId: ids.encryptedShareId,
  });
  const acceptDigest = await submitUserTx(tx, userAddress, callbacks);
  console.log('[ika:accept] accepted user share for', ids.dwalletId, 'digest:', acceptDigest);
}

/** Accept right after DKG; on failure, remember the digest so the next call resumes. */
async function finishUserDkg(params: {
  client: IkaClient;
  keys: UserShareEncryptionKeys;
  userAddress: string;
  digest: string;
  curve: string;
  userPublicOutput: Uint8Array;
  callbacks: ProvisionCallbacks;
  log: (msg: string) => void;
}): Promise<void> {
  savePendingAccept(params.userAddress, params.curve, params.digest);
  try {
    await acceptUserShare(params);
    clearPendingAccept(params.userAddress, params.curve);
  } catch (err) {
    console.error('[ika:accept] share acceptance failed — will resume on next provision:', err);
    throw new Error(`dWallet created but not activated yet (${err instanceof Error ? err.message : String(err)}). Try again to finish activation.`);
  }
}

/**
 * Re-create the user's share-encryption keys for signing. Needs one
 * personal-message signature per session (cached in memory after that).
 * Only works for dWallets created with the wallet-derived seed.
 */
export async function loadUserShareEncryptionKeys(
  userAddress: string,
  curve: typeof Curve.SECP256K1 | typeof Curve.ED25519,
  signPersonalMessage?: (message: Uint8Array) => Promise<{ signature: string }>,
): Promise<UserShareEncryptionKeys> {
  const sign = signPersonalMessage ?? (await import('../wallet.js')).signPersonalMessage;
  const seed = await deriveUserEncryptionSeed(userAddress, sign, { verify: false });
  return UserShareEncryptionKeys.fromRootSeedKey(seed, curve);
}

export async function getCrossChainStatus(address: string): Promise<CrossChainStatus> {
  let btcAddress = '';
  let ethAddress = '';
  let solAddress = '';
  let addresses: Array<{ chain: string; name: string; address: string }> = [];
  let dwalletId = '';
  let ethDWalletId = '';
  let solDWalletId = '';
  const dwalletCaps: string[] = [];
  let hasDWallet = false;
  let dwalletCount = 0;

  try {
    const rpc = getLocalJsonRpc();
    // Direct RPC check — bypass broken IKA SDK initialize()
    const DWALLET_CAP_TYPE = '0xdd24c62739923fbf582f49ef190b4a007f981ca6eb209ca94f3a8eaf7c611317::coordinator_inner::DWalletCap';
    const owned = await rpc.getOwnedObjects({
      owner: address,
      filter: { StructType: DWALLET_CAP_TYPE },
      options: { showContent: true },
      limit: 10,
    });
    console.log('[ika:status] owned response:', JSON.stringify(owned).slice(0, 200));
    const caps = (owned as any)?.data ?? [];
    dwalletCount = caps.length;
    hasDWallet = dwalletCount > 0;

    for (const entry of caps) {
      const cap = entry?.data;
      if (!cap) continue;
      const capDwalletId = cap.content?.fields?.dwallet_id ?? '';
      if (!capDwalletId) continue;

      // Collect the DWalletCap object ID for the roster's `dwallet_caps`
      // vector — Move stores object IDs as addresses.
      const capObjectId = cap.objectId ?? cap.content?.fields?.id?.id ?? '';
      if (capObjectId) dwalletCaps.push(capObjectId);

      // Use first cap's dwalletId as the primary
      if (!dwalletId) dwalletId = capDwalletId;

      const dw = await rpc.getObject({ id: capDwalletId, options: { showContent: true } });
      console.log('[ika:status] dw response:', JSON.stringify(dw).slice(0, 300));
      // Sui JSON-RPC encodes the Move enum as an object with three keys:
      //   state.type    = "<pkg>::coordinator_inner::DWalletState"  (static)
      //   state.variant = "AwaitingKeyHolderSignature" | "Active" | …
      //   state.fields  = { public_output: [u8…], … }
      // We must REJECT AwaitingKeyHolderSignature — the network has produced
      // a decentralized output (so fields.public_output exists and address
      // derivation would succeed) but the key-holder hasn't accepted the
      // share yet, so the dWallet cannot actually sign. Treating it as
      // "active" in the client silently no-ops the DKG acceptance step and
      // leaves us stuck in limbo.
      const stateOuter = (dw as any)?.data?.content?.fields?.state;
      const stateVariant: string = stateOuter?.variant ?? '';
      // AwaitingKeyHolderSignature has a valid public_output we can
      // derive addresses from — it just can't sign yet. Display the
      // address so the user can see what's provisioned; signing flow
      // gates on state separately.
      if (stateVariant === 'AwaitingKeyHolderSignature') {
        console.warn('[ika:status] dwallet', capDwalletId, 'AwaitingKeyHolderSignature — display only, cannot sign');
      }
      const state = stateOuter?.fields;
      const publicOutput = state?.public_output;
      if (!publicOutput || !Array.isArray(publicOutput)) continue;

      const output = new Uint8Array(publicOutput);

      // Detect curve from public output: try secp256k1 first (33-byte key), then ed25519 (32-byte)
      try {
        const secp256k1Addrs = await deriveAllAddresses(output);
        if (secp256k1Addrs.length > 0) {
          addresses.push(...secp256k1Addrs);
          if (!btcAddress) btcAddress = secp256k1Addrs.find(a => a.name === 'Bitcoin')?.address ?? '';
          if (!ethAddress) ethAddress = secp256k1Addrs.find(a => a.name === 'Ethereum')?.address ?? '';
          if (!ethDWalletId && stateVariant === 'Active' && secp256k1Addrs.some(a => a.name === 'Ethereum' && a.address === ethAddress)) ethDWalletId = capDwalletId;
        }
      } catch {
        // secp256k1 derivation failed — try ed25519
        try {
          const rawKey = await extractEd25519Pubkey(output);
          const addr = deriveAddress('solana', rawKey);
          if (!solAddress) solAddress = addr;
          if (!solDWalletId && stateVariant === 'Active' && addr === solAddress) solDWalletId = capDwalletId;
          addresses.push({ chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', name: 'Solana', address: addr });
        } catch (e) {
          console.warn('[ika:status] Could not derive addresses for dWallet', capDwalletId, e);
        }
      }
    }
  } catch {}

  return {
    ika: hasDWallet,
    dwalletCount,
    dwalletId,
    ethDWalletId,
    solDWalletId,
    dwalletCaps,
    btcAddress,
    ethAddress,
    solAddress,
    addresses,
  };
}

/**
 * Build a transaction to transfer unwanted DWalletCap objects to 0x0 (burn).
 * Returns built tx bytes for signing.
 */
export async function burnDWalletCaps(
  userAddress: string,
  capIdsToRemove: string[],
  callbacks: { signAndExecuteTransaction: (txBytes: Uint8Array) => Promise<{ digest: string }> },
): Promise<string> {
  const DWALLET_CAP_TYPE = '0xdd24c62739923fbf582f49ef190b4a007f981ca6eb209ca94f3a8eaf7c611317::coordinator_inner::DWalletCap';
  const tx = new Transaction();
  tx.setSender(userAddress);
  for (const capId of capIdsToRemove) {
    tx.transferObjects(
      [tx.object(capId)],
      tx.pure.address('0x0000000000000000000000000000000000000000000000000000000000000000'),
    );
  }
  let txBytes: Uint8Array;
  try {
    txBytes = await tx.build({ client: grpcClient as never });
  } catch {
    txBytes = await tx.build({ client: gqlClient as never });
  }
  const result = await callbacks.signAndExecuteTransaction(txBytes);
  console.log('[ika:burn] Burned caps:', capIdsToRemove, 'digest:', result.digest);
  return result.digest ?? '';
}

// ── Storm ID derivation (Thunder v5) ──────────────────────────────

const STORM_DOMAIN_TAG = new TextEncoder().encode('thunder-storm');

/**
 * Derive a private Storm ID from ECDH shared secret between two dWallet public keys.
 * storm_id = keccak256(ecdh_shared_secret || "thunder-storm")
 * Only the two dWallet holders can compute this — third parties see opaque bytes.
 *
 * Note: True ECDH requires the private key share (IKA 2PC-MPC ceremony).
 * Until the SDK exposes an ECDH primitive, we use a deterministic combination
 * of both public keys sorted lexicographically. Both parties derive the same ID.
 * TODO: Replace with actual IKA ECDH ceremony when SDK supports it.
 */
export async function deriveStormId(
  myPublicOutput: Uint8Array,
  theirPublicOutput: Uint8Array,
): Promise<Uint8Array> {
  const myPubkey = await extractPubkey(myPublicOutput);
  const theirPubkey = await extractPubkey(theirPublicOutput);

  // Sort pubkeys lexicographically so both parties get the same result
  const [first, second] = comparePubkeys(myPubkey, theirPubkey) <= 0
    ? [myPubkey, theirPubkey]
    : [theirPubkey, myPubkey];

  const combined = new Uint8Array(first.length + second.length + STORM_DOMAIN_TAG.length);
  combined.set(first);
  combined.set(second, first.length);
  combined.set(STORM_DOMAIN_TAG, first.length + second.length);

  return keccak_256(combined);
}

/**
 * Derive a Storm ID from two Sui addresses (fallback when dWallets unavailable).
 * Deterministic: both parties compute the same ID regardless of who is "sender."
 * Less private than ECDH (addresses are public) but works without IKA.
 */
export function deriveStormIdFromAddresses(addr1: string, addr2: string): Uint8Array {
  // Sort addresses so both parties get the same ID regardless of order
  const sorted = [addr1.toLowerCase(), addr2.toLowerCase()].sort();
  const input = new TextEncoder().encode(sorted[0] + sorted[1] + 'thunder-storm');
  return keccak_256(input);
}

// ── Rumble — all-chain DKG in one flow ──────────────────────────────

export interface RumbleResult {
  addresses: Array<{ chain: string; name: string; address: string }>;
  btcAddress: string;
  ethAddress: string;
  solAddress: string;
  dwalletCaps: string[];
}

/**
 * Rumble — provision all cross-chain dWallets in one flow.
 * 1. Check existing dWallets via getCrossChainStatus
 * 2. If missing secp256k1: DKG for BTC/ETH
 * 3. If missing ed25519: DKG for SOL
 * 4. Derive all addresses
 * 5. Return the full address set for Roster writing
 */
export async function rumble(
  address: string,
  executeTx: (txBytes: Uint8Array) => Promise<{ digest: string }>,
  onProgress?: (stage: string) => void,
  targetOwner?: string,
  opts?: {
    curves?: Array<typeof Curve.SECP256K1 | typeof Curve.ED25519>;
    /** Deterministic 32-byte encryption seed — required if the target must
     *  sign autonomously after DKG. The server-side keeper can re-derive
     *  the same seed from its own secret and reconstruct the encryption
     *  keys without the browser being present. */
    encryptionSeed?: Uint8Array;
  },
): Promise<RumbleResult> {
  const log = onProgress ?? (() => {});
  const wallet = await import('../wallet.js');
  const isWaap = /waap/i.test((await import('../wallet.js')).getState().walletName);

  // Curve set — default to both. Pass ['ed25519'] to only do sol@<owner>.
  const wantCurves = opts?.curves ?? [Curve.SECP256K1, Curve.ED25519];
  const wantSecp = wantCurves.includes(Curve.SECP256K1);
  const wantEd = wantCurves.includes(Curve.ED25519);

  const callbacks: ProvisionCallbacks = {
    signTransaction: (txBytes: Uint8Array) => wallet.signTransaction(txBytes),
    signAndExecuteTransaction: executeTx,
    isWaap,
    onStatus: log,
    targetOwner,
    encryptionSeed: opts?.encryptionSeed,
  };

  // Step 0: Check SuiNS name requirement before starting
  log('Checking SuiNS name...');
  try {
    const { SuiGraphQLClient } = await import('@mysten/sui/graphql');
    const gql = new SuiGraphQLClient({ url: 'https://graphql.mainnet.sui.io/graphql', network: 'mainnet' });
    const { SuinsClient } = await import('@mysten/suins');
    const suins = new SuinsClient({ client: gql as never, network: 'mainnet' });
    const defaultName = await suins.getName(address);
    if (!defaultName) {
      // Check owned names (including subnames)
      const owned = await suins.getOwnedNames(address, { limit: 1 });
      if (!owned || owned.length === 0) {
        log('Failed — SuiNS name or subname required');
        return {
          addresses: [], btcAddress: '', ethAddress: '', solAddress: '',
          dwalletCaps: [], dwalletId: '', error: 'SuiNS name or subname required to Rumble',
        } as RumbleResult;
      }
    }
  } catch (err) {
    console.warn('[rumble] SuiNS check failed, proceeding anyway:', err);
  }

  // Step 1: Check what already exists. When targetOwner is set we must
  // check the *target*'s existing dWallets, not the signer's — otherwise
  // an idempotent rumble-for-ultron would re-provision every time.
  log('Checking existing dWallets...');
  const statusAddr = targetOwner ?? address;
  let status = await getCrossChainStatus(statusAddr);

  // Step 2: If missing secp256k1, provision BTC/ETH
  if (wantSecp) {
    if (!status.btcAddress) {
      log('Provisioning BTC/ETH (secp256k1)...');
      try {
        status = await provisionDWallet(address, {
          ...callbacks,
          requestedCurve: Curve.SECP256K1,
          onStatus: (msg: string) => log(`secp256k1: ${msg}`),
        });
      } catch (err) {
        console.error('[rumble] secp256k1 DKG failed:', err);
        log(`secp256k1 failed: ${err instanceof Error ? err.message : 'unknown error'}`);
        // Continue — try ed25519 even if secp256k1 failed
      }
    } else {
      log('secp256k1 already active');
    }
  }

  // Step 3: If missing ed25519, provision SOL
  if (wantEd) {
    if (!status.solAddress) {
      log('Provisioning SOL (ed25519)...');
      try {
        status = await provisionDWallet(address, {
          ...callbacks,
          requestedCurve: Curve.ED25519,
          onStatus: (msg: string) => log(`ed25519: ${msg}`),
        });
      } catch (err) {
        console.error('[rumble] ed25519 DKG failed:', err);
        log(`ed25519 failed: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
    } else {
      log('ed25519 already active');
    }
  }

  // Step 4: Final status check to get all addresses — query the TARGET
  // when a targetOwner was set, otherwise the sender. Otherwise the
  // returned addresses are the signer's, not the recipient's.
  log('Finalizing...');
  const finalAddr = targetOwner ?? address;
  const final = await getCrossChainStatus(finalAddr);

  // Collect all dWalletCap IDs — owned by the same address we checked above.
  const dwalletCaps: string[] = [];
  try {
    const rpc = getLocalJsonRpc();
    const DWALLET_CAP_TYPE = '0xdd24c62739923fbf582f49ef190b4a007f981ca6eb209ca94f3a8eaf7c611317::coordinator_inner::DWalletCap';
    const owned = await rpc.getOwnedObjects({
      owner: finalAddr,
      filter: { StructType: DWALLET_CAP_TYPE },
      options: { showContent: true },
      limit: 10,
    });
    for (const entry of ((owned as any)?.data ?? [])) {
      const capId = entry?.data?.objectId;
      if (capId) dwalletCaps.push(capId);
    }
  } catch {}

  const anyChain = !!(final.btcAddress || final.solAddress);
  log(anyChain ? 'Done!' : 'Failed \u2014 no chains provisioned');
  return {
    addresses: final.addresses,
    btcAddress: final.btcAddress,
    ethAddress: final.ethAddress,
    solAddress: final.solAddress,
    dwalletCaps,
  };
}

/** Compare two Uint8Arrays lexicographically. Returns <0, 0, or >0. */
function comparePubkeys(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

// ─── User-dWallet signing (Sweep to USDC) ────────────────────────────
const SUI_GQL = 'https://graphql.mainnet.sui.io/graphql';
const IKA_COIN_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';

async function gqlQuery<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const r = await fetch(SUI_GQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  const j = (await r.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (!r.ok || j.errors?.length || !j.data) throw new Error('Sui GraphQL: ' + (j.errors?.[0]?.message ?? r.status));
  return j.data;
}

/** Effects of a tx we just sent; WaaP may return '' as the digest, so fall back to the sender's newest tx. */
async function readSentTx(digest: string, sender: string, notBefore: string | null, looksRight: (t: { events: Array<{ type: string }>; created: Array<{ type: string }> }) => boolean = () => true) {
  type Tx = { digest: string; effects: { status: string; events: { nodes: Array<{ contents: { type: { repr: string }; json: any } }> }; objectChanges: { nodes: Array<{ address: string; idCreated: boolean; outputState: { asMoveObject: { contents: { type: { repr: string }; json: any } } | null } | null }> } } };
  const FIELDS = 'digest effects { status events { nodes { contents { type { repr } json } } } objectChanges { nodes { address idCreated outputState { asMoveObject { contents { type { repr } json } } } } } }';
  for (let i = 0; i < 30; i++) {
    let tx: Tx | null = null;
    if (digest) tx = (await gqlQuery<{ transaction: Tx | null }>(`query($d:String!){ transaction(digest:$d){ ${FIELDS} } }`, { d: digest }).catch(() => ({ transaction: null }))).transaction;
    else {
      const d = await gqlQuery<{ transactions: { nodes: Tx[] } }>(`query($a:SuiAddress!){ transactions(last:1, filter:{ sentAddress:$a }){ nodes { ${FIELDS} } } }`, { a: sender }).catch(() => null);
      const latest = d?.transactions.nodes[0] ?? null;
      if (latest && latest.digest !== notBefore) tx = latest;
    }
    if (tx) {
      if (tx.effects.status !== 'SUCCESS') throw new Error('Sui transaction failed (' + tx.digest + ')');
      const out = {
        digest: tx.digest,
        events: tx.effects.events.nodes.map((n) => ({ type: n.contents.type.repr, json: n.contents.json })),
        created: tx.effects.objectChanges.nodes.filter((n) => n.idCreated && n.outputState?.asMoveObject)
          .map((n) => ({ id: n.address, type: n.outputState!.asMoveObject!.contents.type.repr, json: n.outputState!.asMoveObject!.contents.json })),
      };
      if (looksRight(out)) return out;
      if (digest) throw new Error('That Sui transaction did not contain the expected IKA request (' + tx.digest + ')');
    }
    await new Promise((r) => setTimeout(r, 1_500));
  }
  throw new Error('Could not find the Sui transaction you just approved');
}

async function latestSentDigest(sender: string): Promise<string | null> {
  // Errors propagate: without a reliable "before" marker the empty-digest fallback could pick an older tx.
  const d = await gqlQuery<{ transactions: { nodes: Array<{ digest: string }> } }>(`query($a:SuiAddress!){ transactions(last:1, filter:{ sentAddress:$a }){ nodes { digest } } }`, { a: sender });
  return d.transactions.nodes[0]?.digest ?? null;
}

/**
 * The real IKA backend for signMessagesWithDWallet: the user's Sui wallet pays IKA + SUI fees and approves two txs.
 * secp256k1 / ECDSA / KECCAK256 (EVM transactions). The user share is decrypted locally from their wallet-derived keys.
 */
export async function createUserDWalletSignBackend(opts: {
  sender: string;
  dwalletId: string;
  /** secp256k1 → ECDSA/KECCAK256 (EVM); ed25519 → EdDSA/SHA512 (Solana). */
  curve?: 'secp256k1' | 'ed25519';
  signAndExecute: (bytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
  signPersonalMessage?: (message: Uint8Array) => Promise<{ signature: string }>;
}): Promise<import('./dwallet-sign.js').DWalletSignBackend> {
  const { pickUserShareId, signIdsByMessage, presignPairsFromCaps, bytesToHexLower, presignMode } = await import('./dwallet-sign.js');
  const { parseSignatureFromSignOutput, SignatureAlgorithm, Hash } = await import('@ika.xyz/sdk');
  const client = await getClient();
  const sender = opts.sender;
  const ed = opts.curve === 'ed25519';
  const CURVE = ed ? Curve.ED25519 : Curve.SECP256K1;
  const ALGO = (ed ? SignatureAlgorithm.EdDSA : SignatureAlgorithm.ECDSASecp256k1) as never;
  const HASH = (ed ? Hash.SHA512 : Hash.KECCAK256) as never;
  const keys = await loadUserShareEncryptionKeys(sender, CURVE, opts.signPersonalMessage);
  const dWallet = await client.getDWallet(opts.dwalletId);
  const tableId = (dWallet as any).encrypted_user_secret_key_shares?.id?.id ?? (dWallet as any).encrypted_user_secret_key_shares?.id;
  const shares = await gqlQuery<{ address: { dynamicFields: { nodes: Array<{ value: { address: string; contents: { json: any } } }> } } }>(
    `query($t:SuiAddress!){ address(address:$t){ dynamicFields { nodes { value { ... on MoveObject { address contents { json } } } } } } }`, { t: tableId });
  const shareId = pickUserShareId(shares.address.dynamicFields.nodes.map((n) => ({ ...n.value.contents.json, id: n.value.address })), keys.getSuiAddress());
  if (!shareId) throw new Error('No key share for this wallet on that dWallet. Sign in with the wallet that created it.');

  const ikaCoin = async () => {
    const coins = await getLocalJsonRpc().getCoins({ owner: sender, coinType: IKA_COIN_TYPE });
    const c = (coins as any)?.data?.filter((x: any) => BigInt(x.balance) > 0n).sort((a: any, b: any) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : -1))[0];
    if (!c) throw new Error('This Sui wallet holds no IKA for the signing fee');
    return c.coinObjectId as string;
  };
  const send = async (tx: Transaction, looksRight: (t: { events: Array<{ type: string }>; created: Array<{ type: string }> }) => boolean) => {
    tx.setSender(sender);
    const before = await latestSentDigest(sender);
    const bytes = Object.assign(await tx.build({ client: jsonRpcClient as never }), { tx });
    const { digest } = await opts.signAndExecute(bytes);
    return readSentTx(digest, sender, before, looksRight);
  };

  let secret: { secretShare: Uint8Array; verifiedPublicOutput: Uint8Array } | null = null;
  const decrypted = async () => {
    if (!secret) {
      const share = await client.getEncryptedUserSecretKeyShare(shareId);
      const pp = await getProtocolPublicParametersDirect(client, CURVE);
      secret = await keys.decryptUserShare(dWallet as never, share as never, pp) as never;
    }
    return secret!;
  };

  return {
    async requestPresigns(n) {
      const tx = new Transaction();
      const ikaTx = new IkaTransaction({ ikaClient: client, transaction: tx as never, userShareEncryptionKeys: keys });
      const coin = tx.object(await ikaCoin());
      const mode = presignMode(dWallet as never, ed ? 'ed25519' : 'secp256k1');
      const caps = Array.from({ length: n }, () => mode === 'dwallet'
        ? ikaTx.requestPresign({ dWallet: dWallet as never, signatureAlgorithm: ALGO, ikaCoin: coin, suiCoin: tx.gas })
        : ikaTx.requestGlobalPresign({ dwalletNetworkEncryptionKeyId: (dWallet as any).dwallet_network_encryption_key_id, curve: CURVE as never, signatureAlgorithm: ALGO, ikaCoin: coin, suiCoin: tx.gas }));
      tx.transferObjects(caps as never, tx.pure.address(sender));
      return presignPairsFromCaps((await send(tx, (t) => presignPairsFromCaps(t.created as never).length === n)).created);
    },
    async prepare() { await decrypted(); },
    async waitPresigns(refs) {
      return Promise.all(refs.map(async (r) => ({ ...r, presign: await client.getPresignInParticularState(r.presignId, 'Completed', { timeout: 120_000 }) })));
    },
    async requestSigns(items) {
      const { secretShare, verifiedPublicOutput } = await decrypted();
      const tx = new Transaction();
      const ikaTx = new IkaTransaction({ ikaClient: client, transaction: tx as never, userShareEncryptionKeys: keys });
      const coin = tx.object(await ikaCoin());
      for (const it of items) {
        const messageApproval = ikaTx.approveMessage({ dWalletCap: (dWallet as any).dwallet_cap_id, curve: CURVE as never, signatureAlgorithm: ALGO, hashScheme: HASH, message: it.message });
        const verifiedPresignCap = ikaTx.verifyPresignCap({ unverifiedPresignCap: it.presign.capId });
        await ikaTx.requestSign({ dWallet: dWallet as never, messageApproval, hashScheme: HASH, verifiedPresignCap, presign: it.presign.presign as never, secretShare, publicOutput: verifiedPublicOutput, message: it.message, signatureScheme: ALGO, ikaCoin: coin, suiCoin: tx.gas });
      }
      const byMsg = signIdsByMessage((await send(tx, (t) => signIdsByMessage(t.events as never).size === items.length)).events);
      return items.map((it) => {
        const id = byMsg.get(bytesToHexLower(it.message));
        if (!id) throw new Error('IKA did not record a sign request for one of the transactions');
        return id;
      });
    },
    async waitSignatures(ids) {
      return Promise.all(ids.map(async (id) => {
        const s = await client.getSignInParticularState(id, CURVE, ALGO, 'Completed', { timeout: 120_000 });
        return parseSignatureFromSignOutput(CURVE as never, ALGO, Uint8Array.from((s.state as any).Completed.signature));
      }));
    },
  };
}
