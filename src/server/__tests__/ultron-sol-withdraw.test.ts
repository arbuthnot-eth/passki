import { describe, expect, test } from 'bun:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import {
  ULTRON_SOL_ADDRESS, ULTRON_SOL_USDC_ATA, WITHDRAW_IKA_NEED_MIST, WITHDRAW_SUI_NEED_MIST, PAYER_RENT_EXEMPT_LAMPORTS,
  TOKEN_ACCOUNT_RENT_LAMPORTS, parseWithdrawBody, withdrawAdminMessage, withdrawTokenOk, resolveWithdrawAmount, formatUsdc,
  createIdempotentAtaIx, transferCheckedIx, buildWithdrawMessage, withdrawLamportCost, attachVerifiedSignature,
  planWithdrawIkaFunding, pickShareKeys, executeWithdraw, readTableVecGql, WithdrawError,
  type SolanaWithdrawRpc, type UltronEd25519Signer,
} from '../ultron-sol-withdraw.js';
import {
  suiForIka, cetusPriceFromSqrt, buildWithdrawIkaSwapTransaction, buildRedeemAddressBalanceTransaction, REDEEM_GAS_BUDGET_MIST, fetchCetusIkaPriceSui,
  CETUS_ROUTER, CETUS_IKA_SUI_POOL, MAX_SWAP_SUI_MIST, MIN_SWAP_SUI_MIST,
} from '../ultron-sol-withdraw.js';
import { SOL_PROGRAMS, SOL_USDC_MINT, associatedTokenAddress, parseTransaction } from '../../solana-cctp.js';
import { requireUltronAdmin, ADMIN_ADDRESSES, todayUtc } from '../ultron-policy.js';

const BRANDO_SOL = '2KzDNd2vVRqVGtS4ysjav4gVjmdMj235Nqo8ePXAd7zk';
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N';

describe('parseWithdrawBody', () => {
  test('all', () => {
    const r = parseWithdrawBody({ recipient: BRANDO_SOL, amount: 'all' });
    expect(r.ok && r.req).toEqual({ recipient: BRANDO_SOL, amount: { kind: 'all' }, amountParam: 'all', dryRun: false });
  });
  test('exact micro (number or string) + dryRun', () => {
    for (const amountMicro of [5_000_000, '5000000']) {
      const r = parseWithdrawBody({ recipient: BRANDO_SOL, amountMicro, dryRun: true });
      expect(r.ok && r.req.amount).toEqual({ kind: 'exact', micro: 5_000_000n });
      expect(r.ok && r.req.amountParam).toBe('5000000');
      expect(r.ok && r.req.dryRun).toBe(true);
    }
  });
  test('rejects bad input', () => {
    const bad = [
      {}, { recipient: 'nope', amount: 'all' }, { recipient: ULTRON_SOL_ADDRESS, amount: 'all' },
      { recipient: BRANDO_SOL }, { recipient: BRANDO_SOL, amount: 'all', amountMicro: 1 }, { recipient: BRANDO_SOL, amount: 5 },
      { recipient: BRANDO_SOL, amountMicro: 0 }, { recipient: BRANDO_SOL, amountMicro: -1 }, { recipient: BRANDO_SOL, amountMicro: 1.5 },
      { recipient: BRANDO_SOL, amountMicro: '01' }, { recipient: BRANDO_SOL, amountMicro: '1e6' }, { recipient: BRANDO_SOL, amountMicro: '2000000000000' },
      { recipient: BRANDO_SOL, amount: 'all', dryRun: 'yes' }, null,
    ];
    for (const b of bad) expect(parseWithdrawBody(b).ok).toBe(false);
  });
});

describe('admin message binding + replay rejection', () => {
  const admin = [...ADMIN_ADDRESSES][0];
  const ctx = { json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }) };
  test('message binds recipient, amount and day', () => {
    const m = withdrawAdminMessage(BRANDO_SOL, 'all', '2026-12-13');
    expect(m).toBe('withdraw-sol-ultron:' + BRANDO_SOL + ':all:2026-12-13');
    expect(withdrawAdminMessage(BRANDO_SOL, '5000000', '2026-12-13')).not.toBe(m);
    expect(withdrawAdminMessage(ULTRON_SOL_ADDRESS, 'all', '2026-12-13')).not.toBe(m);
    expect(withdrawAdminMessage(BRANDO_SOL, 'all', '2026-12-14')).not.toBe(m);
  });
  test('a signature for another recipient / amount / day is refused before signature checks', async () => {
    const today = todayUtc();
    const signedFor = withdrawAdminMessage(BRANDO_SOL, 'all', today);
    const cases = [
      { recipient: ULTRON_SOL_ADDRESS.replace('G', 'H'), amountParam: 'all' },
      { recipient: BRANDO_SOL, amountParam: '5000000' },
    ];
    for (const cse of cases) {
      const res = await requireUltronAdmin(ctx, { adminAddress: admin, signature: 'AA==', message: signedFor }, {
        context: 'withdraw-sol-ultron', messageFor: () => withdrawAdminMessage(cse.recipient, cse.amountParam, today),
      });
      expect(res?.status).toBe(400);
    }
    const stale = await requireUltronAdmin(ctx, { adminAddress: admin, signature: 'AA==', message: withdrawAdminMessage(BRANDO_SOL, 'all', '2020-01-01') }, {
      context: 'withdraw-sol-ultron', messageFor: () => withdrawAdminMessage(BRANDO_SOL, 'all', today),
    });
    expect(stale?.status).toBe(400);
  });
  test('non-admin and bad signatures are refused', async () => {
    const msg = withdrawAdminMessage(BRANDO_SOL, 'all', todayUtc());
    const opts = { context: 'withdraw-sol-ultron', messageFor: () => msg };
    expect((await requireUltronAdmin(ctx, { adminAddress: '0x' + '1'.repeat(64), signature: 'AA==', message: msg }, opts))?.status).toBe(403);
    expect((await requireUltronAdmin(ctx, { adminAddress: admin, signature: 'AA==', message: msg }, opts))?.status).toBe(403);
    expect((await requireUltronAdmin(ctx, { adminAddress: '', signature: '', message: '' }, opts))?.status).toBe(400);
  });
  test('operator token: only when set and >= 32 chars, exact match', () => {
    const secret = 'a'.repeat(64);
    expect(withdrawTokenOk(secret, secret)).toBe(true);
    expect(withdrawTokenOk(secret + 'x', secret)).toBe(false);
    expect(withdrawTokenOk(undefined, secret)).toBe(false);
    expect(withdrawTokenOk('', '')).toBe(false);
    expect(withdrawTokenOk(undefined, undefined)).toBe(false);
    expect(withdrawTokenOk('short', 'short')).toBe(false);
    expect(withdrawTokenOk('b'.repeat(31), 'b'.repeat(31))).toBe(false);
  });
});

describe('Solana transaction encoding', () => {
  test('ATA PDA derivation matches sol@ultron\'s real mainnet USDC account', () => {
    expect(associatedTokenAddress(ULTRON_SOL_ADDRESS)).toBe(ULTRON_SOL_USDC_ATA);
  });
  test('CreateIdempotent instruction', () => {
    const ix = createIdempotentAtaIx(ULTRON_SOL_ADDRESS, 'ata1111111111111111111111111111111111111111', BRANDO_SOL);
    expect(ix.programId).toBe(SOL_PROGRAMS.associatedToken);
    expect([...ix.data]).toEqual([1]);
    expect(ix.accounts.map((a) => [a.pubkey, a.isSigner, a.isWritable])).toEqual([
      [ULTRON_SOL_ADDRESS, true, true], ['ata1111111111111111111111111111111111111111', false, true], [BRANDO_SOL, false, false],
      [SOL_USDC_MINT, false, false], [SOL_PROGRAMS.system, false, false], [SOL_PROGRAMS.token, false, false],
    ]);
  });
  test('TransferChecked instruction: 12 | u64 LE | decimals', () => {
    const ix = transferCheckedIx('src', SOL_USDC_MINT, 'dst', ULTRON_SOL_ADDRESS, 138_067_773n, 6);
    expect(ix.programId).toBe(SOL_PROGRAMS.token);
    expect([...ix.data]).toEqual([12, 0x3d, 0xbf, 0x3a, 0x08, 0, 0, 0, 0, 6]);
    expect(ix.accounts.map((a) => [a.pubkey, a.isSigner, a.isWritable])).toEqual([
      ['src', false, true], [SOL_USDC_MINT, false, false], ['dst', false, true], [ULTRON_SOL_ADDRESS, true, false],
    ]);
    expect(() => transferCheckedIx('a', 'b', 'c', 'd', 0n, 6)).toThrow();
  });
  test('compiled message: sol@ultron is the only signer and fee payer; ixs reference the right accounts', () => {
    const { message, recipientAta } = buildWithdrawMessage({ recipient: BRANDO_SOL, amountMicro: 1_600_000n, recentBlockhash: BLOCKHASH });
    expect(recipientAta).toBe(associatedTokenAddress(BRANDO_SOL));
    const tx = parseTransaction(new Uint8Array([1, ...new Uint8Array(64), ...message]));
    expect(tx.header.numRequiredSignatures).toBe(1);
    expect(tx.accountKeys[0]).toBe(ULTRON_SOL_ADDRESS);
    expect(tx.recentBlockhash).toBe(BLOCKHASH);
    expect(tx.instructions.length).toBe(4);
    const [, , create, transfer] = tx.instructions;
    expect(tx.accountKeys[create.programIdIndex]).toBe(SOL_PROGRAMS.associatedToken);
    expect(create.accountIndexes.map((i) => tx.accountKeys[i])).toEqual([ULTRON_SOL_ADDRESS, recipientAta, BRANDO_SOL, SOL_USDC_MINT, SOL_PROGRAMS.system, SOL_PROGRAMS.token]);
    expect(tx.accountKeys[transfer.programIdIndex]).toBe(SOL_PROGRAMS.token);
    expect(transfer.accountIndexes.map((i) => tx.accountKeys[i])).toEqual([ULTRON_SOL_USDC_ATA, SOL_USDC_MINT, recipientAta, ULTRON_SOL_ADDRESS]);
    expect([...transfer.data]).toEqual([12, 0x00, 0x6a, 0x18, 0, 0, 0, 0, 0, 6]);
  });
  test('lamport cost', () => {
    expect(withdrawLamportCost(false)).toBe(5_000n + 1_200n);
    expect(withdrawLamportCost(true)).toBe(5_000n + 1_200n + TOKEN_ACCOUNT_RENT_LAMPORTS);
  });
});

describe('Ed25519 signature verification + attachment', () => {
  const secret = ed25519.utils.randomSecretKey();
  const signer = base58.encode(ed25519.getPublicKey(secret));
  const { message } = buildWithdrawMessage({ recipient: BRANDO_SOL, amountMicro: 1n, recentBlockhash: BLOCKHASH, from: signer, fromAta: associatedTokenAddress(signer) });
  test('valid signature over the raw message bytes is attached in slot 0', () => {
    const sig = ed25519.sign(message, secret);
    const raw = attachVerifiedSignature(message, sig, signer);
    const tx = parseTransaction(raw);
    expect([...tx.signatures[0]]).toEqual([...sig]);
    expect(raw.length).toBe(1 + 64 + message.length);
  });
  test('rejects a signature over a hash of the message, a wrong key, or a bad length', () => {
    const { sha512 } = require('@noble/hashes/sha2.js');
    expect(() => attachVerifiedSignature(message, ed25519.sign(sha512(message), secret), signer)).toThrow(WithdrawError);
    expect(() => attachVerifiedSignature(message, ed25519.sign(message, ed25519.utils.randomSecretKey()), signer)).toThrow(/does not verify/);
    expect(() => attachVerifiedSignature(message, new Uint8Array(63), signer)).toThrow(/64 bytes/);
    expect(() => attachVerifiedSignature(message, ed25519.sign(message, secret))).toThrow(/does not verify/); // default signer = sol@ultron
  });
});

describe('amounts', () => {
  test('"all" vs exact', () => {
    expect(resolveWithdrawAmount({ kind: 'all' }, 138_067_773n)).toBe(138_067_773n);
    expect(resolveWithdrawAmount({ kind: 'exact', micro: 5_000_000n }, 138_067_773n)).toBe(5_000_000n);
    expect(() => resolveWithdrawAmount({ kind: 'exact', micro: 200_000_000n }, 138_067_773n)).toThrow(/exceeds/);
    expect(() => resolveWithdrawAmount({ kind: 'all' }, 0n)).toThrow(/no USDC/);
  });
  test('formatUsdc', () => {
    expect(formatUsdc(138_067_773n)).toBe('138.067773');
    expect(formatUsdc(5_000_000n)).toBe('5.000000');
    expect(formatUsdc(1n)).toBe('0.000001');
  });
});

describe('SUI → IKA top-up trigger', () => {
  const snap = (sui: bigint, ika: bigint, maxIka = ika) => ({ suiMist: sui, ikaMist: ika, maxIkaCoinMist: maxIka, ikaPriceSui: 0.0003 as number | null });
  test('direct when one IKA coin covers it and SUI is enough', () => {
    expect(planWithdrawIkaFunding(snap(WITHDRAW_SUI_NEED_MIST, WITHDRAW_IKA_NEED_MIST)).mode).toBe('direct');
  });
  test('plain SUI only → Cetus SUI → IKA swap', () => {
    const p = planWithdrawIkaFunding(snap(1_000_000_000n, 0n));
    expect(p.mode).toBe('swap-sui');
    expect(p.needIkaMist).toBe(WITHDRAW_IKA_NEED_MIST);
    expect(p.swapSuiInMist).toBeGreaterThan(0n);
  });
  test('fragmented IKA still swaps so the PTB merges coins', () => {
    expect(planWithdrawIkaFunding(snap(1_000_000_000n, WITHDRAW_IKA_NEED_MIST, WITHDRAW_IKA_NEED_MIST / 2n)).mode).toBe('swap-sui');
  });
  test('too little SUI → empty (nothing is attempted)', () => {
    expect(planWithdrawIkaFunding(snap(9_892_240n, 0n)).mode).toBe('empty');
    expect(planWithdrawIkaFunding({ ...snap(1_000_000_000n, 0n), ikaPriceSui: null }).mode).toBe('empty');
  });
});

describe('pickShareKeys', () => {
  test('picks the candidate whose encryption address matches; never builds past the match', async () => {
    const made: string[] = [];
    const cand = (label: string, addr: string) => ({ label, make: async () => { made.push(label); return { getSuiAddress: () => addr }; } });
    const r = await pickShareKeys([cand('primary', '0x1'), cand('legacy', '0x0abc'), cand('never', '0xabc')], '0xABC');
    expect(r.label).toBe('legacy');
    expect(made).toEqual(['primary', 'legacy']);
    await expect(pickShareKeys([cand('a', '0x1')], '0x2')).rejects.toThrow(/No ultron seed/);
  });
});

function fakeRpc(over: Partial<SolanaWithdrawRpc> & { balance?: bigint; lamportsBal?: bigint; ataExists?: boolean } = {}) {
  const calls: string[] = [];
  const sent: Uint8Array[] = [];
  const rpc: SolanaWithdrawRpc = {
    usdcBalance: async () => { calls.push('balance'); return over.balance ?? 138_067_773n; },
    lamports: async () => over.lamportsBal ?? 11_183_451n,
    accountExists: async () => over.ataExists ?? false,
    blockhash: async () => { calls.push('blockhash'); return BLOCKHASH; },
    simulate: async () => { calls.push('simulate'); return { err: null, logs: ['ok'], unitsConsumed: 30_000 }; },
    send: async (raw) => { calls.push('send'); sent.push(raw); return base58.encode(parseTransaction(raw).signatures[0]); },
    confirmed: async () => 'confirmed',
    ...over,
  };
  return { rpc, calls, sent };
}

describe('executeWithdraw', () => {
  const secret = ed25519.utils.randomSecretKey();
  const from = base58.encode(ed25519.getPublicKey(secret));
  const fromAta = associatedTokenAddress(from);
  const signer = (opts: { tamper?: boolean } = {}) => {
    const log: string[] = [];
    const s: UltronEd25519Signer = {
      ensureFunds: async () => { log.push('funds'); return { mode: 'swap-sui', swapDigest: 'D1' }; },
      presign: async () => { log.push('presign'); return { presignId: '0xp', capId: '0xc', digest: 'D2' }; },
      sign: async (_p, message) => { log.push('sign'); const sig = ed25519.sign(message, secret); if (opts.tamper) sig[0] ^= 1; return { signature: sig, digest: 'D3' }; },
    };
    return { s, log };
  };

  test('dryRun simulates and never touches the signer', async () => {
    const { rpc, calls } = fakeRpc();
    const { s, log } = signer();
    const r = await executeWithdraw({ recipient: BRANDO_SOL, amount: { kind: 'all' }, amountParam: 'all', dryRun: true }, { rpc, signer: s, from, fromAta });
    expect(r.dryRun).toBe(true);
    expect(r.amountMicro).toBe('138067773');
    expect(r.usdcFormatted).toBe('138.067773');
    expect(r.createsAta).toBe(true);
    expect(log).toEqual([]);
    expect(calls).not.toContain('send');
  });

  test('live: funds → presign → fresh blockhash → sign → verify → send, exact amount', async () => {
    const { rpc, calls, sent } = fakeRpc({ ataExists: true });
    const { s, log } = signer();
    const r = await executeWithdraw({ recipient: BRANDO_SOL, amount: { kind: 'exact', micro: 5_000_000n }, amountParam: '5000000', dryRun: false }, { rpc, signer: s, from, fromAta });
    expect(log).toEqual(['funds', 'presign', 'sign']);
    expect(calls.lastIndexOf('blockhash')).toBeGreaterThan(calls.indexOf('simulate'));
    expect(r.amountMicro).toBe('5000000');
    expect(r.createsAta).toBe(false);
    expect(r.signature).toBe(base58.encode(parseTransaction(sent[0]).signatures[0]));
    expect(r.explorerUrl).toBe('https://solscan.io/tx/' + r.signature);
    expect(r.ika).toMatchObject({ mode: 'swap-sui', swapDigest: 'D1', presignDigest: 'D2', signDigest: 'D3' });
  });

  test('simulation failure stops before any IKA is spent', async () => {
    const { rpc } = fakeRpc({ simulate: async () => ({ err: { InstructionError: [3, 'x'] }, logs: ['fail'] }) });
    const { s, log } = signer();
    await expect(executeWithdraw({ recipient: BRANDO_SOL, amount: { kind: 'all' }, amountParam: 'all', dryRun: false }, { rpc, signer: s, from, fromAta })).rejects.toThrow(/simulation failed/);
    expect(log).toEqual([]);
  });

  test('a signature that does not verify is never sent', async () => {
    const { rpc, calls } = fakeRpc();
    const { s } = signer({ tamper: true });
    await expect(executeWithdraw({ recipient: BRANDO_SOL, amount: { kind: 'all' }, amountParam: 'all', dryRun: false }, { rpc, signer: s, from, fromAta })).rejects.toThrow(/does not verify/);
    expect(calls).not.toContain('send');
  });

  test('expired blockhash is never sent', async () => {
    const { rpc, calls } = fakeRpc();
    const { s } = signer();
    let t = 0;
    const now = () => (t += 70_000);
    await expect(executeWithdraw({ recipient: BRANDO_SOL, amount: { kind: 'all' }, amountParam: 'all', dryRun: false }, { rpc, signer: s, from, fromAta, now })).rejects.toThrow(/expired/);
    expect(calls).not.toContain('send');
  });

  test('not enough SOL for fee + new ATA rent', async () => {
    const { rpc } = fakeRpc({ lamportsBal: PAYER_RENT_EXEMPT_LAMPORTS + 1_000n });
    await expect(executeWithdraw({ recipient: BRANDO_SOL, amount: { kind: 'all' }, amountParam: 'all', dryRun: true }, { rpc, from, fromAta })).rejects.toThrow(/lamports/);
  });

  test('on-chain failure and unconfirmed are reported with the signature', async () => {
    for (const status of ['failed', 'pending'] as const) {
      const { rpc } = fakeRpc({ confirmed: async () => status });
      const { s } = signer();
      const err = await executeWithdraw({ recipient: BRANDO_SOL, amount: { kind: 'all' }, amountParam: 'all', dryRun: false }, { rpc, signer: s, from, fromAta }).catch((e) => e);
      expect(err).toBeInstanceOf(WithdrawError);
      expect(err.extra.explorerUrl).toMatch(/^https:\/\/solscan.io\/tx\//);
    }
  });

  test('exact amount above balance is refused before simulation', async () => {
    const { rpc, calls } = fakeRpc({ balance: 1_000_000n });
    await expect(executeWithdraw({ recipient: BRANDO_SOL, amount: { kind: 'exact', micro: 5_000_000n }, amountParam: '5000000', dryRun: true }, { rpc, from, fromAta })).rejects.toThrow(/exceeds/);
    expect(calls).not.toContain('simulate');
  });
});

describe('readTableVecGql', () => {
  test('concatenates rows in index order across pages', async () => {
    const pages = [
      { nodes: [{ name: { json: '1' }, value: { json: btoa('\x03\x04') } }], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
      { nodes: [{ name: { json: '0' }, value: { json: btoa('\x01\x02') } }], pageInfo: { hasNextPage: false, endCursor: null } },
    ];
    let i = 0;
    const f = (async () => new Response(JSON.stringify({ data: { address: { dynamicFields: pages[i++] } } }))) as unknown as typeof fetch;
    expect([...(await readTableVecGql('0xt', f))]).toEqual([1, 2, 3, 4]);
  });
  test('refuses a gap', async () => {
    const f = (async () => new Response(JSON.stringify({ data: { address: { dynamicFields: { nodes: [{ name: { json: '1' }, value: { json: btoa('x') } }], pageInfo: { hasNextPage: false, endCursor: null } } } } }))) as unknown as typeof fetch;
    await expect(readTableVecGql('0xt', f)).rejects.toThrow(/gap/);
  });
});

describe('inline Cetus SUI → IKA self-funding (no shared treasury)', () => {
  const OWNER = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
  const ref = (n: number) => ({ objectId: '0x' + n.toString(16).padStart(64, '0'), version: String(n), digest: '11111111111111111111111111111111' });
  test('suiForIka: 1.5x spot, 0.01 SUI floor, refuses > 1 SUI or unknown price', () => {
    expect(suiForIka(0n, 0.5)).toBe(0n);
    expect(suiForIka(10_000_000_000n, 0.05)).toBe(750_000_000n);
    expect(suiForIka(1_000n, 0.05)).toBe(MIN_SWAP_SUI_MIST);
    expect(suiForIka(10_000_000_000n, 0.2)).toBeNull();
    expect(suiForIka(10_000_000_000n, null)).toBeNull();
    expect(suiForIka(10_000_000_000n, Number.NaN)).toBeNull();
    expect(MAX_SWAP_SUI_MIST).toBe(1_000_000_000n);
  });
  test('1.0099 SUI with no IKA plans a swap that leaves presign + sign gas', () => {
    const p = planWithdrawIkaFunding({ suiMist: 1_009_892_240n, ikaMist: 0n, ikaPriceSui: 0.03 });
    expect(p.mode).toBe('swap-sui');
    expect(p.swapSuiInMist).toBe(450_000_000n);
  });
  test('enough IKA but no SUI is empty, not a swap', () => {
    expect(planWithdrawIkaFunding({ suiMist: 1n, ikaMist: WITHDRAW_IKA_NEED_MIST, ikaPriceSui: 0.03 }).mode).toBe('empty');
  });
  test('cetusPriceFromSqrt squares the Q64.64 sqrt price', () => {
    expect(cetusPriceFromSqrt((1n << 64n).toString())).toBeCloseTo(1, 9);
    expect(cetusPriceFromSqrt('0')).toBeNull();
    expect(cetusPriceFromSqrt('nope')).toBeNull();
  });
  test('fetchCetusIkaPriceSui reads the pool and returns null on failure', async () => {
    const ok = (async () => new Response(JSON.stringify({ data: { object: { asMoveObject: { contents: { json: { current_sqrt_price: (1n << 63n).toString() } } } } } }))) as unknown as typeof fetch;
    expect(await fetchCetusIkaPriceSui(ok)).toBeCloseTo(0.25, 9);
    const bad = (async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    expect(await fetchCetusIkaPriceSui(bad)).toBeNull();
  });
  test('swap PTB: owner-signed, Cetus a_to_b=false, merges IKA, slippage guard, everything back to owner', async () => {
    const plan = planWithdrawIkaFunding({ suiMist: 1_009_892_240n, ikaMist: 1n, maxIkaCoinMist: 1n, ikaPriceSui: 0.03 });
    const tx = await buildWithdrawIkaSwapTransaction({ owner: OWNER, plan, gasCoins: [ref(1)], ikaCoins: [ref(2)] });
    const d = tx.getData();
    expect(d.sender).toBe(OWNER);
    expect(d.gasData.owner).toBe(OWNER);
    expect(String(d.gasData.budget)).toBe('30000000');
    const calls = d.commands.filter((c) => c.$kind === 'MoveCall').map((c) => c.MoveCall!);
    const swap = calls.find((c) => c.function === 'swap')!;
    expect('0x' + swap.package.replace(/^0x/, '')).toBe(CETUS_ROUTER);
    expect(d.commands.filter((c) => c.$kind === 'MergeCoins').length).toBe(2);
    expect(d.commands.filter((c) => c.$kind === 'SplitCoins').length).toBe(2);
    expect(d.commands.at(-1)!.$kind).toBe('TransferObjects');
    expect(JSON.stringify(d.inputs)).toContain(CETUS_IKA_SUI_POOL.slice(2));
  });
  test('swap PTB refuses a non-swap plan or no gas coins', async () => {
    const direct = planWithdrawIkaFunding({ suiMist: WITHDRAW_SUI_NEED_MIST, ikaMist: WITHDRAW_IKA_NEED_MIST, ikaPriceSui: 0.03 });
    await expect(buildWithdrawIkaSwapTransaction({ owner: OWNER, plan: direct, gasCoins: [ref(1)], ikaCoins: [] })).rejects.toThrow('No swap needed');
    const sw = planWithdrawIkaFunding({ suiMist: 1_009_892_240n, ikaMist: 0n, ikaPriceSui: 0.03 });
    await expect(buildWithdrawIkaSwapTransaction({ owner: OWNER, plan: sw, gasCoins: [], ikaCoins: [] })).rejects.toThrow('no SUI for gas');
  });
});

describe('address balance → coin redeem (SUI sent to ultron can land in its address balance)', () => {
  const OWNER = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
  const ref = (n: number) => ({ objectId: '0x' + n.toString(16).padStart(64, '0'), version: String(n), digest: '11111111111111111111111111111111' });
  test('owner-signed, gas from an existing coin, coin lands back on the owner', async () => {
    const tx = await buildRedeemAddressBalanceTransaction({ owner: OWNER, amountMist: 1_000_000_000n, gasCoins: [ref(1)] });
    const d = tx.getData();
    expect(d.sender).toBe(OWNER);
    expect(d.gasData.owner).toBe(OWNER);
    expect(String(d.gasData.budget)).toBe(String(REDEEM_GAS_BUDGET_MIST));
    expect(d.gasData.payment?.length).toBe(1);
    expect(d.commands.some((c) => c.$kind === 'TransferObjects')).toBe(true);
  });
  test('refuses zero or no gas coin', async () => {
    await expect(buildRedeemAddressBalanceTransaction({ owner: OWNER, amountMist: 0n, gasCoins: [ref(1)] })).rejects.toThrow('nothing to redeem');
    await expect(buildRedeemAddressBalanceTransaction({ owner: OWNER, amountMist: 1n, gasCoins: [] })).rejects.toThrow('no SUI coin');
  });
});

describe('coreResolvingClient', () => {
  test('hides the GraphQL resolver so Transaction#build uses the generic core resolver, other core methods stay bound', async () => {
    const { coreResolvingClient } = await import('../ultron-sol-withdraw.js');
    class FakeCore {
      #secret = 'ok';
      resolveTransactionPlugin() { throw new Error('graphql resolver must not be used'); }
      getChainIdentifier() { return this.#secret; }
    }
    const wrapped = coreResolvingClient({ core: new FakeCore() });
    const core = wrapped.core as unknown as FakeCore;
    expect(core.resolveTransactionPlugin()).toBeUndefined();
    expect(core.getChainIdentifier()).toBe('ok');
  });
});

describe('isReusableSolPresign', () => {
  test('only completed global ED25519/EdDSA presigns are reused', async () => {
    const { isReusableSolPresign } = await import('../ultron-sol-withdraw.js');
    const ok = { curve: 2, signature_algorithm: 0, dwallet_id: null, state: { $kind: 'Completed' } };
    expect(isReusableSolPresign(ok)).toBe(true);
    expect(isReusableSolPresign({ ...ok, state: { $kind: 'Requested' } })).toBe(false);
    expect(isReusableSolPresign({ ...ok, curve: 0 })).toBe(false);
    expect(isReusableSolPresign({ ...ok, signature_algorithm: 1 })).toBe(false);
    expect(isReusableSolPresign({ ...ok, dwallet_id: '0x1' })).toBe(false);
  });
});

describe('withdraw-sol-ultron CLI helpers', () => {
  test('usdcToMicro is exact and strict', async () => {
    const { usdcToMicro } = await import('../ultron-sol-withdraw.js');
    expect(usdcToMicro('5')).toBe(5_000_000n);
    expect(usdcToMicro('138.067773')).toBe(138_067_773n);
    expect(usdcToMicro('0.1')).toBe(100_000n);
    for (const bad of ['', '-1', '1e3', '1.1234567', '.5', 'abc', '1,5']) expect(() => usdcToMicro(bad)).toThrow();
  });
  test('parseCliArgs: defaults, brando alias, leave, errors', async () => {
    const { parseCliArgs, BRANDO_SOL_ADDRESS, ULTRON_SOL_ADDRESS } = await import('../ultron-sol-withdraw.js');
    expect(parseCliArgs([])).toEqual({ to: BRANDO_SOL_ADDRESS, amount: 'all', leave: null, dryRun: false, yes: false });
    expect(parseCliArgs(['--dry-run', '--leave', '5', '--to', 'brando'])).toEqual({ to: BRANDO_SOL_ADDRESS, amount: 'all', leave: 5_000_000n, dryRun: true, yes: false });
    expect(parseCliArgs(['--amount', '1.6', '--yes', '--to', '2KzDNd2vVRqVGtS4ysjav4gVjmdMj235Nqo8ePXAd7zk'])).toMatchObject({ amount: 1_600_000n, yes: true, to: '2KzDNd2vVRqVGtS4ysjav4gVjmdMj235Nqo8ePXAd7zk' });
    expect(() => parseCliArgs(['--to', 'nope'])).toThrow();
    expect(() => parseCliArgs(['--to', ULTRON_SOL_ADDRESS])).toThrow();
    expect(() => parseCliArgs(['--amount', '1', '--leave', '1'])).toThrow();
    expect(() => parseCliArgs(['--amount'])).toThrow();
    expect(() => parseCliArgs(['--amount', '0'])).toThrow();
    expect(() => parseCliArgs(['--wat'])).toThrow();
  });
  test('resolveCliAmount: all, leave 5, exact, and refusals', async () => {
    const { resolveCliAmount } = await import('../ultron-sol-withdraw.js');
    const bal = 138_067_773n;
    expect(resolveCliAmount({ amount: 'all', leave: null }, bal)).toBe(bal);
    expect(resolveCliAmount({ amount: 'all', leave: 5_000_000n }, bal)).toBe(133_067_773n);
    expect(resolveCliAmount({ amount: 1_600_000n, leave: null }, bal)).toBe(1_600_000n);
    expect(() => resolveCliAmount({ amount: bal + 1n, leave: null }, bal)).toThrow();
    expect(() => resolveCliAmount({ amount: 'all', leave: bal }, bal)).toThrow();
    expect(() => resolveCliAmount({ amount: 'all', leave: null }, 0n)).toThrow();
  });
  test('keypairFromSecret reads bech32, hex and base64 to the same key', async () => {
    const { keypairFromSecret } = await import('../ultron-sol-withdraw.js');
    const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
    const { decodeSuiPrivateKey } = await import('@mysten/sui/cryptography');
    const kp = Ed25519Keypair.generate();
    const raw = decodeSuiPrivateKey(kp.getSecretKey()).secretKey;
    const hex = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
    const b64 = btoa(String.fromCharCode(...raw));
    for (const s of [kp.getSecretKey(), hex, '0x' + hex, b64]) expect(keypairFromSecret(s).toSuiAddress()).toBe(kp.toSuiAddress());
  });
  test('deriveUltronSeed is sha256(secret || prefix || address) and curve-separated', async () => {
    const { deriveUltronSeed } = await import('../ultron-sol-withdraw.js');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const enc = (t: string) => new TextEncoder().encode(t);
    expect(await deriveUltronSeed('k', '0xab', 'ed25519')).toEqual(sha256(enc('kultron-dkg:ed25519:0xab')));
    expect(await deriveUltronSeed('k', '0xab', 'secp256k1')).toEqual(sha256(enc('kultron-dkg:secp256k1:0xab')));
  });
});
