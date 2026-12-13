import { describe, expect, test } from 'bun:test';
import { PasskiAgent, type SponsoredDkgPayload } from './index.js';
import { seedFromLocalSecret } from '../../../src/client/ika-user-seed.js';

const b64 = (n: number, f: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(f)));
const DKG: SponsoredDkgPayload = {
  userDKGMessage: b64(64, 1), encryptedUserShareAndProof: b64(64, 2), userPublicOutput: b64(64, 3),
  signerPublicKey: b64(32, 4), encryptionKeyAddress: '0x' + 'd'.repeat(64), sessionIdentifier: b64(32, 5),
};
const coin = (n: number, balance: string) => ({ coinObjectId: '0x' + n.toString(16).padStart(64, '0'), balance });
const calls = (tx: any) => tx.getData().commands.filter((c: any) => c.MoveCall).map((c: any) => `${c.MoveCall.module}::${c.MoveCall.function}`);

describe('passki-agent dWallets: the agent pays for its own (no voucher, no sponsor, no Passki key)', () => {
  test('the dWallet tx is sent and paid by the agent, and the cap goes to the agent', () => {
    const agent = PasskiAgent.generate();
    const tx: any = agent.buildDWalletTransaction(DKG, { ikaCoins: [coin(1, '9000000000')], usdcCoins: [], suiMist: 500_000_000n }, { curve: 'ed25519', ikaAsks: [], suiAsks: [] });
    expect(tx.getData().sender).toBe(agent.address);
    expect(calls(tx)).toContain('coordinator::request_dwallet_dkg');
  });
  test('an agent with only USDC buys its IKA fee inside the same tx', () => {
    const agent = PasskiAgent.generate();
    const tx: any = agent.buildDWalletTransaction(DKG, { ikaCoins: [], usdcCoins: [coin(2, '2000000')], suiMist: 500_000_000n }, { ikaAsks: [['0.000486', '15160']], suiAsks: [] });
    expect(calls(tx)).toContain('pool::swap_exact_quote_for_base');
  });
  test('refuses to carry a raw secret share', () => {
    const agent = PasskiAgent.generate();
    expect(() => agent.buildDWalletTransaction({ ...DKG, userSecretKeyShare: 'x' } as never, { ikaCoins: [coin(1, '9000000000')], usdcCoins: [], suiMist: 500_000_000n }, { ikaAsks: [], suiAsks: [] })).toThrow(/secret share/);
  });
  test('the voucher API is gone', () => {
    const agent = PasskiAgent.generate() as unknown as Record<string, unknown>;
    expect(agent.redeemSponsoredDWallet).toBeUndefined();
  });
  test('ikaEncryptionSeed is the local-secret HKDF seed (stable across reloads)', () => {
    const agent = PasskiAgent.generate();
    const again = PasskiAgent.from(JSON.stringify(agent.toKeyFile()));
    expect(Array.from(agent.ikaEncryptionSeed())).toEqual(Array.from(again.ikaEncryptionSeed()));
    expect(agent.ikaEncryptionSeed().length).toBe(32);
    expect(Array.from(agent.ikaEncryptionSeed())).not.toEqual(Array.from(seedFromLocalSecret(PasskiAgent.generate().address, new Uint8Array(32))));
  });
});

describe('agent.setupDWallet: one call from nothing to an active dWallet, never paying twice', () => {
  const mem = () => { let v: string | null = null; return { get: () => v, set: (d: string) => { v = d; }, clear: () => { v = null; } }; };
  const fakeOps = (log: string[], o: { acceptFails?: boolean } = {}) => ({
    prepare: async (p: { curve: string; seed: Uint8Array; sender: string }) => { log.push(`prepare ${p.curve} ${p.sender}`); return { dkg: DKG }; },
    accept: async (p: { digest: string; sender: string; execute: (tx: unknown) => Promise<string> }) => {
      log.push(`accept ${p.digest}`);
      if (o.acceptFails) throw new Error('network timeout');
      return { dwalletId: '0xd1' };
    },
    addresses: async (p: { dwalletId: string; curve: string }) => { log.push(`addresses ${p.dwalletId}`); return { solana: 'So1aNa' }; },
  });
  test('fresh: prepares with its own seed and address, pays, remembers the DKG, activates, returns addresses', async () => {
    const agent = PasskiAgent.generate();
    const log: string[] = [], pending = mem();
    const pays: unknown[] = [];
    let seen: Uint8Array | null = null;
    const ops = fakeOps(log);
    const prep = ops.prepare;
    ops.prepare = async (p) => { seen = p.seed; return prep(p); };
    const r = await agent.setupDWallet({ curve: 'ed25519', ops, pending, pay: async (dkg) => { pays.push(dkg); log.push('pay'); expect(pending.get()).toBeNull(); return { digest: 'D1' }; } });
    expect(log).toEqual([`prepare ed25519 ${agent.address}`, 'pay', 'accept D1', 'addresses 0xd1']);
    expect(Buffer.from(seen!)).toEqual(Buffer.from(agent.ikaEncryptionSeed()));
    expect(pays).toEqual([DKG]);
    expect(r).toEqual({ digest: 'D1', dwalletId: '0xd1', addresses: { solana: 'So1aNa' } });
    expect(pending.get()).toBeNull();
  });
  test('activation fails after paying: the DKG is kept, and the next run resumes it without paying again', async () => {
    const agent = PasskiAgent.generate();
    const log: string[] = [], pending = mem();
    await expect(agent.setupDWallet({ curve: 'ed25519', ops: fakeOps(log, { acceptFails: true }), pending, pay: async () => ({ digest: 'D2' }) })).rejects.toThrow(/network timeout.*run it again/s);
    expect(pending.get()).toBe('D2');
    const log2: string[] = [];
    const r = await agent.setupDWallet({ curve: 'ed25519', ops: fakeOps(log2), pending, pay: async () => { throw new Error('must not pay twice'); } });
    expect(log2).toEqual(['accept D2', 'addresses 0xd1']);
    expect(r.digest).toBe('D2');
    expect(pending.get()).toBeNull();
  });
});

describe('dWallet funding is checked before the 30s DKG, in plain words', () => {
  test('no SUI: says how much SUI it needs and where to send it', async () => {
    const { dwalletFundingProblem } = await import('./index.js');
    expect(dwalletFundingProblem({ suiMist: 0n, ikaMist: 0n, usdcMicro: 0n }, '0xabc')).toMatch(/0\.25 SUI.*0xabc/s);
    expect(dwalletFundingProblem({ suiMist: 300_000_000n, ikaMist: 0n, usdcMicro: 0n }, '0xabc')).toMatch(/4 IKA or about 0\.10 USDC/);
    expect(dwalletFundingProblem({ suiMist: 300_000_000n, ikaMist: 4_000_000_000n, usdcMicro: 0n }, '0xabc')).toBeNull();
    expect(dwalletFundingProblem({ suiMist: 300_000_000n, ikaMist: 0n, usdcMicro: 100_000n }, '0xabc')).toBeNull();
  });
  test('setupDWallet runs the check before preparing (a fake pay skips the network check)', async () => {
    const agent = PasskiAgent.generate();
    let prepared = false;
    await expect(agent.setupDWallet({ curve: 'ed25519', funds: async () => ({ suiMist: 0n, ikaMist: 0n, usdcMicro: 0n }), ops: { prepare: async () => { prepared = true; return { dkg: DKG }; }, accept: async () => ({ dwalletId: 'x' }), addresses: async () => ({}) } })).rejects.toThrow(/SUI/);
    expect(prepared).toBe(false);
  });
});

describe('review fixes: no path pays twice', () => {
  const mem = () => { let v: string | null = null; return { get: () => v, set: (d: string) => { v = d; }, clear: () => { v = null; } }; };
  const ops = (o: { addrFail?: boolean; noAddr?: boolean } = {}) => ({
    prepare: async () => ({ dkg: DKG }),
    accept: async () => ({ dwalletId: '0xd1' }),
    addresses: async () => { if (o.addrFail) throw new Error('rpc down'); return o.noAddr ? {} : { solana: 'So1' }; },
  });
  test('the digest is saved the moment the tx is signed, before it is sent (a crash or a wait timeout after sending cannot lose it)', async () => {
    const agent = PasskiAgent.generate();
    const pending = mem();
    await expect(agent.setupDWallet({ curve: 'ed25519', ops: ops(), pending, pay: async (_dkg, onSigned) => { onSigned!('D9'); throw new Error('wait timed out'); } })).rejects.toThrow();
    expect(pending.get()).toBe('D9');
  });
  test('pending is kept until the addresses are read; empty addresses are an error, not ok', async () => {
    const agent = PasskiAgent.generate();
    const pending = mem();
    await expect(agent.setupDWallet({ curve: 'ed25519', ops: ops({ addrFail: true }), pending, pay: async () => ({ digest: 'D3' }) })).rejects.toThrow(/rpc down/);
    expect(pending.get()).toBe('D3');
    await expect(agent.setupDWallet({ curve: 'ed25519', ops: ops({ noAddr: true }), pending, pay: async () => { throw new Error('must not pay'); } })).rejects.toThrow(/address/);
    expect(pending.get()).toBe('D3');
  });
  test('funding for several dWallets is checked up front, against what the run actually needs', async () => {
    const { dwalletFundingProblem } = await import('./index.js');
    expect(dwalletFundingProblem({ suiMist: 300_000_000n, ikaMist: 8_000_000_000n, usdcMicro: 0n }, '0xabc', 2)).toMatch(/0\.50 SUI/);
    expect(dwalletFundingProblem({ suiMist: 250_000_000n, ikaMist: 4_000_000_000n, usdcMicro: 0n }, '0xabc', 1)).toBeNull();
    expect(dwalletFundingProblem({ suiMist: 210_000_000n, ikaMist: 4_000_000_000n, usdcMicro: 0n }, '0xabc', 1)).toMatch(/0\.25 SUI/);
    expect(dwalletFundingProblem({ suiMist: 600_000_000n, ikaMist: 4_000_000_000n, usdcMicro: 0n }, '0xabc', 2)).toMatch(/8 IKA or about 0\.20 USDC/);
  });
});

describe('CLI dwallet create: finished curves are recorded and skipped', () => {
  test('a done file per curve is written after success and checked before starting', async () => {
    const cli = await Bun.file(new URL('./cli.ts', import.meta.url)).text();
    expect(cli).toMatch(/\.dwallet-\$\{c(urve)?\}\.json/);
    expect(cli).toMatch(/existsSync\(doneFile\(curve\)\)/);
    expect(cli).toMatch(/dwalletFundingProblem\([^;]*fresh\.length\)/);
  });
});
