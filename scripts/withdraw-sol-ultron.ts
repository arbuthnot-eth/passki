#!/usr/bin/env bun
/**
 * withdraw-sol-ultron: move USDC off sol@ultron (GfVzGH…ws1DW, an IKA ed25519 dWallet) to any Solana wallet, signing
 * LOCALLY with ultron's Sui key. Nothing here runs on the Worker, so the 44 MB IKA protocol parameters that blow the
 * Durable Object's 128 MB limit are no problem.
 *
 *   ULTRON_PRIVATE_KEY=suiprivkey1… bun scripts/withdraw-sol-ultron.ts                 # all USDC -> brando.passki.eth
 *   ULTRON_PRIVATE_KEY=suiprivkey1… bun scripts/withdraw-sol-ultron.ts --leave 5       # keep $5.00 on sol@ultron
 *   bun scripts/withdraw-sol-ultron.ts --dry-run [--leave 5]                          # read-only, no key needed
 *
 * Flags: --to <brando|solana-address>  --amount <usdc|all>  --leave <usdc>  --dry-run  --yes (skip the 5 s pause)
 * Env:   ULTRON_PRIVATE_KEY (or SHADE_KEEPER_PRIVATE_KEY), SOLANA_RPC_URL (default: public mainnet-beta).
 * The key is only used to sign Sui transactions and derive the dWallet share seed; it is never printed or written.
 *
 * All Solana encoding, simulation, signature verification and broadcast is scripts/lib/ultron-sol-withdraw.ts
 * (executeWithdraw). This file only supplies the local IKA signer. There is no Worker endpoint, Durable Object or
 * Container for this any more: it is offline recovery for the legacy sol@ultron dWallet, nothing else.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SuiGraphQLClient } from '@mysten/sui/graphql';
import { Transaction } from '@mysten/sui/transactions';
import type { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import {
  IkaClient, IkaTransaction, UserShareEncryptionKeys, Curve, Hash, SignatureAlgorithm, getNetworkConfig,
  parseSignatureFromSignOutput, reconfigurationPublicOutputToProtocolPublicParameters,
} from '@ika.xyz/sdk';
import {
  ULTRON_SOL_ADDRESS, ULTRON_SOL_USDC_ATA, ULTRON_SUI_ADDRESS, LEGACY_ULTRON_ADDRESS, ULTRON_ED25519_DWALLET,
  IKA_COIN_TYPE, SUI_COIN_TYPE, IKA_PP_TABLES, WITHDRAW_IKA_NEED_MIST, WITHDRAW_SUI_NEED_MIST,
  parseCliArgs, resolveCliAmount, keypairFromSecret, executeWithdraw, createSolanaWithdrawRpc, readTableVecGql, pickShareKeys,
  deriveUltronSeed, coreResolvingClient, isReusableSolPresign, formatUsdc, solscanTx, WithdrawError,
  type UltronEd25519Signer, type CliOptions,
} from './lib/ultron-sol-withdraw.ts';

const GRAPHQL = 'https://graphql.mainnet.sui.io/graphql';
const PP_CACHE = process.env.PASSKI_IKA_PP_CACHE || '/tmp/passki-ika-pp-ed25519.bin';
const say = (m: string) => console.log(m);

type Coin = { objectId: string; version: string; digest: string; balance: string };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function listCoins(sui: SuiGraphQLClient, owner: string, coinType: string): Promise<Coin[]> {
  const out: Coin[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 5; i++) {
    const page = await sui.core.listCoins({ owner, coinType, limit: 50, cursor });
    out.push(...page.objects.map((c) => ({ objectId: c.objectId, version: c.version, digest: c.digest, balance: c.balance })));
    if (!page.hasNextPage) break;
    cursor = page.cursor;
  }
  return out.filter((c) => BigInt(c.balance) > 0n).sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : -1));
}
const sum = (cs: Coin[]) => cs.reduce((t, c) => t + BigInt(c.balance), 0n);

/** Completed, unspent, global ED25519/EdDSA presign caps ultron already owns (each one is 6 IKA already paid). */
async function findReusablePresigns(sui: SuiGraphQLClient, ika: IkaClient): Promise<Array<{ presignId: string; capId: string }>> {
  const pkg = getNetworkConfig('mainnet').packages.ikaDwallet2pcMpcOriginalPackage;
  const page = (await sui.core.listOwnedObjects({ owner: ULTRON_SUI_ADDRESS, type: pkg + '::coordinator_inner::UnverifiedPresignCap', include: { json: true } } as never)) as unknown as { objects: Array<{ objectId: string; json?: { presign_id?: string } }> };
  const out: Array<{ presignId: string; capId: string }> = [];
  for (const c of page.objects ?? []) {
    const presignId = c.json?.presign_id;
    if (!presignId) continue;
    const p = (await ika.getPresign(presignId)) as unknown as { curve: number; signature_algorithm: number; dwallet_id: string | null; state: { $kind?: string } };
    if (isReusableSolPresign(p)) out.push({ presignId, capId: c.objectId });
  }
  return out;
}

async function loadProtocolParams(): Promise<Uint8Array> {
  if (existsSync(PP_CACHE)) {
    const b = new Uint8Array(readFileSync(PP_CACHE));
    if (b.length > 1_000_000) { say('protocol params: cached ' + PP_CACHE + ' (' + b.length + ' bytes)'); return b; }
  }
  say('protocol params: building from the Sui TableVecs (about a minute, ~1 GB RAM; cached afterwards)…');
  const [dkg, rec] = await Promise.all([readTableVecGql(IKA_PP_TABLES.networkDKGOutputTableId), readTableVecGql(IKA_PP_TABLES.reconfigOutputTableId)]);
  const pp = await reconfigurationPublicOutputToProtocolPublicParameters(Curve.ED25519, rec, dkg);
  writeFileSync(PP_CACHE, pp);
  return pp;
}

export function makeLocalSigner(kp: Ed25519Keypair, secrets: string[], sui: SuiGraphQLClient, ika: IkaClient): UltronEd25519Signer {
  const buildClient = coreResolvingClient(sui);
  let share: { dWallet: unknown; share: unknown; keys: UserShareEncryptionKeys } | null = null;

  const exec = async (tx: Transaction) => {
    if (!tx.getData().gasData.payment?.length) {
      const gas = await listCoins(sui, ULTRON_SUI_ADDRESS, SUI_COIN_TYPE);
      if (!gas.length) throw new Error('ultron has no SUI coin for gas');
      tx.setGasPayment(gas.slice(0, 3).map((c) => ({ objectId: c.objectId, version: c.version, digest: c.digest })));
    }
    const bytes = await tx.build({ client: buildClient as never });
    const { signature } = await kp.signTransaction(bytes);
    const res = await sui.core.executeTransaction({ transaction: bytes, signatures: [signature], include: { effects: true, events: true, objectTypes: true } });
    const t = res.$kind === 'Transaction' ? res.Transaction : res.FailedTransaction;
    if (res.$kind !== 'Transaction' || !t?.status?.success) throw new Error('Sui tx ' + (t?.digest ?? '?') + ' failed: ' + JSON.stringify(t?.status?.error ?? 'unknown').slice(0, 300));
    return t;
  };

  const loadShare = async () => {
    if (share) return share;
    const [dWallet, encShare] = await Promise.all([ika.getDWallet(ULTRON_ED25519_DWALLET.dwalletId), ika.getEncryptedUserSecretKeyShare(ULTRON_ED25519_DWALLET.encryptedShareId)]);
    const candidates = secrets.flatMap((secret, i) => [ULTRON_SUI_ADDRESS, LEGACY_ULTRON_ADDRESS].map((addr) => ({
      label: 'secret' + i + '@' + addr.slice(0, 6),
      make: async () => UserShareEncryptionKeys.fromRootSeedKey(await deriveUltronSeed(secret, addr, 'ed25519'), Curve.ED25519),
    })));
    const encAddr = (encShare as unknown as { encryption_key_address: string }).encryption_key_address;
    const { keys, label } = await pickShareKeys(candidates, encAddr);
    say('share keys: ' + label);
    share = { dWallet, share: encShare, keys };
    return share;
  };

  return {
    async ensureFunds() {
      const [sui$, ika$] = await Promise.all([listCoins(sui, ULTRON_SUI_ADDRESS, SUI_COIN_TYPE), listCoins(sui, ULTRON_SUI_ADDRESS, IKA_COIN_TYPE)]);
      const reusable = await findReusablePresigns(sui, ika);
      // a reused presign leaves only the sign fee; a fresh one needs the full presign + sign budget
      const needIka = reusable.length ? WITHDRAW_IKA_NEED_MIST / 2n : WITHDRAW_IKA_NEED_MIST;
      if (sum(sui$) < WITHDRAW_SUI_NEED_MIST) throw new Error('ultron has ' + sum(sui$) + ' mist of SUI coins; needs ' + WITHDRAW_SUI_NEED_MIST + '. Send SUI to ' + ULTRON_SUI_ADDRESS);
      if (sum(ika$) < needIka) throw new Error('ultron has ' + sum(ika$) + ' IKA mist; needs ' + needIka + '. Send IKA to ' + ULTRON_SUI_ADDRESS);
      await Promise.all([loadShare(), loadProtocolParams().then((pp) => {
        (ika as unknown as { getProtocolPublicParameters: () => Promise<Uint8Array> }).getProtocolPublicParameters = async () => pp;
      })]);
      return { mode: reusable.length ? 'direct (reusing paid presign)' : 'direct' };
    },

    async presign() {
      const reusable = await findReusablePresigns(sui, ika);
      if (reusable.length) { say('reusing paid presign ' + reusable[0].presignId + ' (cap ' + reusable[0].capId + ')'); return { ...reusable[0], digest: 'reused' }; }
      say('no unspent presign found; requesting a fresh global ED25519 presign (~6 IKA)…');
      const { dWallet, keys } = await loadShare();
      const [ikaCoin, ...rest] = await listCoins(sui, ULTRON_SUI_ADDRESS, IKA_COIN_TYPE);
      const tx = new Transaction();
      tx.setSender(ULTRON_SUI_ADDRESS);
      if (rest.length) tx.mergeCoins(tx.object(ikaCoin.objectId), rest.map((c) => tx.object(c.objectId)));
      const ikaTx = new IkaTransaction({ ikaClient: ika, transaction: tx as never, userShareEncryptionKeys: keys });
      const cap = ikaTx.requestGlobalPresign({
        dwalletNetworkEncryptionKeyId: (dWallet as { dwallet_network_encryption_key_id: string }).dwallet_network_encryption_key_id,
        curve: Curve.ED25519, signatureAlgorithm: SignatureAlgorithm.EdDSA as never,
        ikaCoin: tx.object(ikaCoin.objectId), suiCoin: tx.gas,
      });
      tx.transferObjects([cap as never], tx.pure.address(ULTRON_SUI_ADDRESS));
      const t = await exec(tx);
      const created = new Set((t.effects?.changedObjects ?? []).filter((o) => o.idOperation === 'Created').map((o) => o.objectId));
      const capId = Object.entries(t.objectTypes ?? {}).find(([id, ty]) => created.has(id) && /::coordinator_inner::UnverifiedPresignCap$/.test(ty))?.[0];
      if (!capId) throw new Error('presign tx ' + t.digest + ' created no UnverifiedPresignCap');
      let presignId: string | undefined;
      for (let i = 0; i < 15 && !presignId; i++) {
        if (i) await sleep(2000);
        try {
          const o = await sui.core.getObject({ objectId: capId, include: { json: true } as never });
          presignId = (o as unknown as { object?: { json?: { presign_id?: string } } }).object?.json?.presign_id;
        } catch (e) { if (i === 14) throw e; }
      }
      if (!presignId) throw new Error('cap ' + capId + ' has no presign_id');
      await ika.getPresignInParticularState(presignId, 'Completed', { timeout: 120_000 });
      return { presignId, capId, digest: t.digest };
    },

    async sign(presign, message) {
      const { dWallet, share: encShare, keys } = await loadShare();
      const presignObj = await ika.getPresignInParticularState(presign.presignId, 'Completed', { timeout: 60_000 });
      const [ikaCoin, ...rest] = await listCoins(sui, ULTRON_SUI_ADDRESS, IKA_COIN_TYPE);
      if (!ikaCoin) throw new Error('ultron holds no IKA');
      const tx = new Transaction();
      tx.setSender(ULTRON_SUI_ADDRESS);
      if (rest.length) tx.mergeCoins(tx.object(ikaCoin.objectId), rest.map((c) => tx.object(c.objectId)));
      const ikaTx = new IkaTransaction({ ikaClient: ika, transaction: tx as never, userShareEncryptionKeys: keys });
      const messageApproval = ikaTx.approveMessage({
        dWalletCap: (dWallet as { dwallet_cap_id: string }).dwallet_cap_id,
        curve: Curve.ED25519, signatureAlgorithm: SignatureAlgorithm.EdDSA as never, hashScheme: Hash.SHA512 as never, message,
      });
      const verifiedPresignCap = ikaTx.verifyPresignCap({ unverifiedPresignCap: presign.capId });
      await ikaTx.requestSign({
        dWallet: dWallet as never, messageApproval, hashScheme: Hash.SHA512 as never, verifiedPresignCap,
        presign: presignObj as never, encryptedUserSecretKeyShare: encShare as never, message,
        signatureScheme: SignatureAlgorithm.EdDSA as never, ikaCoin: tx.object(ikaCoin.objectId), suiCoin: tx.gas,
      });
      const t = await exec(tx);
      const ev = (t.events ?? []).find((e) => /SignRequestEvent>?$/.test(e.eventType));
      const fromEvent = (ev?.json as { event_data?: { sign_id?: string } } | null)?.event_data?.sign_id;
      const created = new Set((t.effects?.changedObjects ?? []).filter((o) => o.idOperation === 'Created').map((o) => o.objectId));
      const fromObject = Object.entries(t.objectTypes ?? {}).find(([id, ty]) => created.has(id) && /::coordinator_inner::SignSession$/.test(ty))?.[0];
      const signId = fromEvent ?? fromObject;
      if (!signId) throw new Error('sign tx ' + t.digest + ' recorded no sign session');
      say('sign requested (' + t.digest + '); waiting for the IKA network…');
      const done = await ika.getSignInParticularState(signId, Curve.ED25519, SignatureAlgorithm.EdDSA as never, 'Completed', { timeout: 120_000 });
      const raw = (done as unknown as { state: { Completed: { signature: number[] } } }).state.Completed.signature;
      const signature = await parseSignatureFromSignOutput(Curve.ED25519, SignatureAlgorithm.EdDSA as never, Uint8Array.from(raw));
      return { signature, signId, digest: t.digest };
    },
  };
}

/** ultron's signer from env secrets (the CLI and the signing container share this). */
export async function signerFromEnv(env: Record<string, string | undefined>): Promise<UltronEd25519Signer> {
  const secrets = [...new Set([env.ULTRON_PRIVATE_KEY, env.SHADE_KEEPER_PRIVATE_KEY].filter((x): x is string => !!x))];
  if (!secrets.length) throw new Error('set ULTRON_PRIVATE_KEY (or SHADE_KEEPER_PRIVATE_KEY)');
  const kp = keypairFromSecret(secrets[0]);
  if (normalizeSuiAddress(kp.getPublicKey().toSuiAddress()) !== ULTRON_SUI_ADDRESS) {
    throw new Error('that key controls ' + kp.getPublicKey().toSuiAddress() + ', not ultron.sui ' + ULTRON_SUI_ADDRESS);
  }
  const sui = new SuiGraphQLClient({ url: GRAPHQL, network: 'mainnet' });
  const ika = new IkaClient({ config: getNetworkConfig('mainnet'), suiClient: sui as never });
  await ika.initialize();
  return makeLocalSigner(kp, secrets, sui, ika);
}

export async function main(argv: string[]): Promise<void> {
  const opts: CliOptions = parseCliArgs(argv);
  const secrets = [...new Set([process.env.ULTRON_PRIVATE_KEY, process.env.SHADE_KEEPER_PRIVATE_KEY].filter((x): x is string => !!x))];
  const rpc = createSolanaWithdrawRpc(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
  const sui = new SuiGraphQLClient({ url: GRAPHQL, network: 'mainnet' });
  const ika = new IkaClient({ config: getNetworkConfig('mainnet'), suiClient: sui as never });
  await ika.initialize();

  const balance = await rpc.usdcBalance(ULTRON_SOL_USDC_ATA);
  const amount = resolveCliAmount(opts, balance);
  say('sol@ultron  ' + ULTRON_SOL_ADDRESS + '  holds ' + formatUsdc(balance) + ' USDC');
  say('sending     ' + formatUsdc(amount) + ' USDC -> ' + opts.to + (opts.leave !== null ? '  (leaving ' + formatUsdc(balance - amount) + ')' : ''));

  const [suiCoins, ikaCoins, reusable] = await Promise.all([listCoins(sui, ULTRON_SUI_ADDRESS, SUI_COIN_TYPE), listCoins(sui, ULTRON_SUI_ADDRESS, IKA_COIN_TYPE), findReusablePresigns(sui, ika)]);
  say('ultron.sui  ' + ULTRON_SUI_ADDRESS);
  say('  SUI ' + (Number(sum(suiCoins)) / 1e9).toFixed(4) + '   IKA ' + (Number(sum(ikaCoins)) / 1e9).toFixed(4));
  say('  unspent paid presign caps: ' + (reusable.length ? reusable.map((r) => r.capId).join(', ') : 'none (a fresh ~6 IKA presign would be requested)'));
  say('  protocol params cache: ' + (existsSync(PP_CACHE) ? 'present (' + PP_CACHE + ')' : 'absent (built on first live run)'));

  const req = { recipient: opts.to, amount: { kind: 'exact' as const, micro: amount }, amountParam: amount.toString(), dryRun: opts.dryRun };
  if (opts.dryRun) {
    const r = await executeWithdraw(req, { rpc, log: say });
    say('recipient USDC account ' + r.recipientAta + (r.createsAta ? ' (will be created, ~0.002 SOL rent paid by sol@ultron)' : ' (exists)'));
    say('solana simulation: OK, ' + (r.simulation?.unitsConsumed ?? '?') + ' compute units');
    say('DRY RUN — nothing signed, nothing spent.');
    return;
  }

  if (!secrets.length) throw new Error('set ULTRON_PRIVATE_KEY (or SHADE_KEEPER_PRIVATE_KEY) to withdraw; use --dry-run to check without it');
  const kp = keypairFromSecret(secrets[0]);
  if (normalizeSuiAddress(kp.getPublicKey().toSuiAddress()) !== ULTRON_SUI_ADDRESS) {
    throw new Error('that key controls ' + kp.getPublicKey().toSuiAddress() + ', not ultron.sui ' + ULTRON_SUI_ADDRESS);
  }
  if (!opts.yes) { say('sending in 5 s — Ctrl-C to abort (use --yes to skip)'); await sleep(5000); }
  const signer = makeLocalSigner(kp, secrets, sui, ika);
  const r = await executeWithdraw(req, { rpc, signer, log: say });
  say('');
  say('SENT ' + r.usdcFormatted + ' USDC -> ' + r.to);
  say(solscanTx(r.signature!));
  const [fromAfter, toAfter] = await Promise.all([rpc.usdcBalance(ULTRON_SOL_USDC_ATA), rpc.usdcBalance(r.recipientAta)]);
  say('sol@ultron now ' + formatUsdc(fromAfter) + ' USDC; recipient now ' + formatUsdc(toAfter) + ' USDC');
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(() => process.exit(0), (e) => {
    console.error('ERROR: ' + (e instanceof WithdrawError ? e.message : e instanceof Error ? e.message : String(e)));
    process.exit(1);
  });
}
