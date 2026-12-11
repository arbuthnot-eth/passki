// End-to-end (offline) proof that `{name}.passki.eth` resolution works.
//
// Drives the real `handleEnsCcipRead` with the exact bytes the on-chain
// OffchainResolver would send (ENSIP-10 resolve(bytes,bytes)), then checks the
// answer the way OffchainResolver.resolveWithProof does (digest over
// 0x1900 ‖ resolver ‖ uint64 expires ‖ keccak(extraData) ‖ keccak(result) with
// extraData = abi.encode(name,data); ecrecover; signer allow-list; expiry).
// Upstream Sui lookups (SuiNS / SUIAMI GraphQL) are stubbed; the live
// counterpart is scripts/e2e-ens-subnames.ts (see ens-subname-live.test.ts).

import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  bytesToHex, concat, decodeAbiParameters, encodeAbiParameters, encodeFunctionData,
  hexToBytes, namehash, pad, parseAbi, toHex,
} from 'viem';

// ── SuiNS stub (delegates to the real module unless a test sets `suinsImpl`) ──
const realSuins = await import('./suins-lookup.js');
type Suins = { target: string | null; owner: string | null } | null;
const noSuins = async (): Promise<Suins> => null;
let suinsImpl: ((label: string) => Promise<Suins>) = noSuins; // offline default: name not on SuiNS
mock.module('./suins-lookup.js', () => ({
  ...realSuins,
  lookupSuinsName: (label: string) => suinsImpl(label),
}));
const { handleEnsCcipRead, encodeBtcEnsip9, encodeSolEnsip9 } = await import('./ens-resolver.js');
const { createEnsSubnameApp } = await import('./ens-subname-routes.js');
const { PasskiEnsSubnameStore, buildEnsClaimMessage } = await import('./agents/ens-subnames.js');
const { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65 } = await import('../sui-pq.js');

const realFetch = globalThis.fetch;
beforeAll(() => {
  // Every Sui GraphQL dynamic-field lookup → "not found".
  globalThis.fetch = (async () => Response.json({ data: { object: null } })) as unknown as typeof fetch;
});
afterAll(() => { globalThis.fetch = realFetch; suinsImpl = noSuins; });
afterEach(() => { suinsImpl = noSuins; });

// ── fixtures ──
const PRIV = '11'.repeat(32);
const SIGNER = bytesToHex(keccak_256(secp256k1.getPublicKey(hexToBytes(`0x${PRIV}`), false).slice(1)).slice(-20));
const RESOLVER = '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5' as `0x${string}`; // live passki.eth resolver
const SUI_A = '0x' + 'aa'.repeat(32);
const SUI_B = '0x' + 'bb'.repeat(32);
const ETH_A = '0xc78c5f862c96da46077b2af3b810640067adc327';
const BTC_A = 'bc1qcp3h4n78q0u7q3e3f9ztcffszcgrdagusv2ett';
const SOL_A = '8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7';

const abi = parseAbi([
  'function addr(bytes32) view returns (address)',
  'function addr(bytes32,uint256) view returns (bytes)',
  'function text(bytes32,string) view returns (string)',
  'function contenthash(bytes32) view returns (bytes)',
  'function multicall(bytes[]) view returns (bytes[])',
  'function resolve(bytes,bytes) view returns (bytes)',
]);
const dns = (name: string): `0x${string}` => {
  const o: number[] = [];
  for (const l of name.split('.')) { const b = new TextEncoder().encode(l); o.push(b.length, ...b); }
  o.push(0);
  return bytesToHex(Uint8Array.from(o));
};
const q = {
  addr: (n: string) => encodeFunctionData({ abi, functionName: 'addr', args: [namehash(n)] }),
  coin: (n: string, c: bigint) => encodeFunctionData({ abi, functionName: 'addr', args: [namehash(n), c] }),
  text: (n: string, k: string) => encodeFunctionData({ abi, functionName: 'text', args: [namehash(n), k] }),
  contenthash: (n: string) => encodeFunctionData({ abi, functionName: 'contenthash', args: [namehash(n)] }),
  multi: (calls: `0x${string}`[]) => encodeFunctionData({ abi, functionName: 'multicall', args: [calls] }),
};

type HubRecord = { ownerSui: string; xHandle: string | null; chains: Record<string, string>; texts: Record<string, string> };
interface Env {
  hub?: Record<string, HubRecord>; // key "label.parent"
  byOwner?: Record<string, Array<{ chains: Record<string, string> }>>;
  partners?: string[];
  noKey?: boolean;
}
const mkEnv = (e: Env = {}) => ({
  ...(e.noKey ? {} : { ENS_SIGNER_PRIVATE_KEY: PRIV }),
  PASSKI_X402_HUB: {
    idFromName: () => 'ens-registry',
    get: () => ({
      ensLookupSubname: async (p: string, l: string) => e.hub?.[`${l}.${p}`] ?? null,
      ensListByOwner: async (o: string) => e.byOwner?.[o] ?? [],
      partnerGetDomain: async (d: string) => (e.partners?.includes(d) ? { domain: d } : null),
    }),
  },
});

interface Answer { status: number; body: any; extraData: `0x${string}`; headers: Record<string, string> }
async function ask(name: string, inner: `0x${string}`, env: ReturnType<typeof mkEnv> | Record<string, unknown> = mkEnv(), opts: { method?: 'GET' | 'POST'; callData?: `0x${string}` } = {}): Promise<Answer> {
  const extraData = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [dns(name), inner]);
  const callData = opts.callData ?? (`0x9061b923${extraData.slice(2)}` as `0x${string}`);
  const headers: Record<string, string> = {};
  let out: { body: any; status: number } = { body: null, status: 0 };
  const post = opts.method === 'POST';
  const c: any = {
    env,
    req: {
      method: post ? 'POST' : 'GET',
      param: (k: string) => (post ? undefined : k === 'sender' ? RESOLVER : `${callData}.json`),
      header: () => undefined,
      json: async () => ({ sender: RESOLVER, data: callData }),
    },
    header: (k: string, v: string) => { headers[k] = v; },
    json: (body: any, status = 200) => { out = { body, status }; return new Response(JSON.stringify(body), { status }); },
  };
  await handleEnsCcipRead(c);
  return { ...out, extraData, headers };
}

/** What OffchainResolver.resolveWithProof does, in TS. Throws where Solidity would revert. */
function resolveWithProof(a: Answer, opts: { nowSec?: bigint; signers?: string[]; resolver?: `0x${string}` } = {}): `0x${string}` {
  const [result, expires, sig] = decodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], a.body.data) as [`0x${string}`, bigint, `0x${string}`];
  if (expires < (opts.nowSec ?? BigInt(Math.floor(Date.now() / 1000)))) throw new Error('OffchainResolver: signature expired');
  const digest = keccak_256(concat([
    hexToBytes('0x1900'), hexToBytes(opts.resolver ?? RESOLVER), hexToBytes(pad(toHex(expires), { size: 8 })),
    keccak_256(hexToBytes(a.extraData)), keccak_256(hexToBytes(result)),
  ]));
  const sb = hexToBytes(sig);
  if (sb.length !== 65) throw new Error('bad sig length');
  const pub = secp256k1.recoverPublicKey(concat([new Uint8Array([sb[64] - 27]), sb.slice(0, 64)]), digest, { prehash: false });
  const signer = bytesToHex(keccak_256(secp256k1.Point.fromBytes(pub).toBytes(false).slice(1)).slice(-20));
  if (!(opts.signers ?? [SIGNER]).includes(signer)) throw new Error('OffchainResolver: signer not allowed');
  return result;
}
const dBytes = (h: `0x${string}`) => decodeAbiParameters([{ type: 'bytes' }], h)[0] as string;
const dStr = (h: `0x${string}`) => decodeAbiParameters([{ type: 'string' }], h)[0] as string;
const dAddr = (h: `0x${string}`) => (decodeAbiParameters([{ type: 'address' }], h)[0] as string).toLowerCase();
const ZERO = '0x0000000000000000000000000000000000000000';

const brando: HubRecord = {
  ownerSui: SUI_A, xHandle: 'brando_sui',
  chains: { eth: ETH_A, btc: BTC_A, sol: SOL_A, sui: SUI_A },
  texts: { description: 'hello' },
};
const N = 'brando.passki.eth';

describe('gateway request → record answer (hub claim)', () => {
  const env = () => mkEnv({ hub: { [N]: brando } });

  test('addr(node) → ETH', async () => {
    const a = await ask(N, q.addr(N), env());
    expect(a.status).toBe(200);
    expect(dAddr(resolveWithProof(a))).toBe(ETH_A);
  });
  test('addr(node,60) and ENSIP-11/19 EVM coin types → ETH bytes', async () => {
    for (const c of [60n, 0x80000000n, 0x80000000n | 8453n, 0x80000000n | 42161n]) {
      const a = await ask(N, q.coin(N, c), env());
      expect(dBytes(resolveWithProof(a))).toBe(ETH_A);
    }
  });
  test('addr(node,784) → 32-byte Sui address', async () => {
    const a = await ask(N, q.coin(N, 784n), env());
    expect(dBytes(resolveWithProof(a))).toBe(SUI_A);
  });
  test('addr(node,0) BTC → scriptPubKey; addr(node,501) SOL → 32-byte pubkey', async () => {
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 0n), env())))).toBe(encodeBtcEnsip9(BTC_A));
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 501n), env())))).toBe(encodeSolEnsip9(SOL_A));
    expect(encodeBtcEnsip9(BTC_A)!.startsWith('0x0014')).toBe(true);
  });
  test('coin types the name has no address for → empty bytes (not an error)', async () => {
    const a = await ask(N, q.coin(N, 195n /* TRON from ETH is allowed */), env());
    expect(a.status).toBe(200);
    const e2 = mkEnv({ hub: { [N]: { ...brando, chains: { sui: SUI_A, eth: ETH_A } } } });
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 0n), e2)))).toBe('0x');
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 501n), e2)))).toBe('0x');
  });
  test('text records: url/name/email/com.twitter/hub text, passki.pq, passki.capabilities', async () => {
    const t = async (k: string) => dStr(resolveWithProof(await ask(N, q.text(N, k), env())));
    expect(await t('description')).toBe('hello');
    expect(await t('com.twitter')).toBe('brando_sui');
    expect(await t('passki.pq')).toBe('ml-dsa-65:0x07');
    expect(await t('passki.capabilities')).toContain('ml-dsa-65');
    expect(await t('name')).toBe(N);
    expect(await t('url')).toBe('https://passki.xyz/u/brando');
    expect(await t('does.not.exist')).toBe('');
  });
  test('eip5564.stealth is a deterministic ERC-5564 meta-address per name', async () => {
    const s1 = dStr(resolveWithProof(await ask(N, q.text(N, 'eip5564.stealth'), env())));
    const s2 = dStr(resolveWithProof(await ask(N, q.text(N, 'eip5564.stealth'), env())));
    const other = dStr(resolveWithProof(await ask('alice.passki.eth', q.text('alice.passki.eth', 'eip5564.stealth'),
      mkEnv({ hub: { 'alice.passki.eth': { ...brando, ownerSui: SUI_B, chains: { ...brando.chains, sui: SUI_B } } } }))));
    expect(s1).toMatch(/^st:eth:0x[0-9a-f]{132}$/);
    expect(s1).toBe(s2);
    expect(other).not.toBe(s1);
  });
  test('contenthash → empty bytes', async () => {
    expect(dBytes(resolveWithProof(await ask(N, q.contenthash(N), env())))).toBe('0x');
  });
  test('multicall returns one ordered answer per sub-call, incl. unsupported ones as 0x', async () => {
    const calls = [q.addr(N), q.coin(N, 784n), q.coin(N, 501n), q.coin(N, 0n), q.text(N, 'passki.pq'), '0xdeadbeef' as `0x${string}`];
    const a = await ask(N, q.multi(calls), env());
    const [answers] = decodeAbiParameters([{ type: 'bytes[]' }], resolveWithProof(a)) as [readonly `0x${string}`[]];
    expect(answers).toHaveLength(6);
    expect(dAddr(answers[0])).toBe(ETH_A);
    expect(dBytes(answers[1])).toBe(SUI_A);
    expect(dBytes(answers[2])).toBe(encodeSolEnsip9(SOL_A));
    expect(dBytes(answers[3])).toBe(encodeBtcEnsip9(BTC_A));
    expect(dStr(answers[4])).toBe('ml-dsa-65:0x07');
    expect(answers[5]).toBe('0x');
  });
  test('POST transport (sender/data in JSON body) answers identically', async () => {
    const a = await ask(N, q.addr(N), env(), { method: 'POST' });
    expect(dAddr(resolveWithProof(a))).toBe(ETH_A);
  });
  test('CORS headers are set for browser CCIP-Read clients', async () => {
    const a = await ask(N, q.addr(N), env());
    expect(a.headers['Access-Control-Allow-Origin']).toBe('*');
  });
  test('apex passki.eth answers its own texts and empty addr', async () => {
    const a = await ask('passki.eth', q.text('passki.eth', 'url'), env());
    expect(dStr(resolveWithProof(a))).toBe('https://passki.xyz');
    expect(dAddr(resolveWithProof(await ask('passki.eth', q.addr('passki.eth'), env())))).toBe(ZERO);
  });
  test('names are case-insensitive on the wire (labels are lowercased)', async () => {
    const a = await ask('BRANDO.passki.eth', q.addr(N), env());
    expect(dAddr(resolveWithProof(a))).toBe(ETH_A);
  });
});

describe('unknown / invalid names', () => {
  test('unregistered subname → signed empty answers (addr 0x0, coin 0x, text "")', async () => {
    const n = 'nobody-here.passki.eth';
    expect(dAddr(resolveWithProof(await ask(n, q.addr(n))))).toBe(ZERO);
    expect(dBytes(resolveWithProof(await ask(n, q.coin(n, 784n))))).toBe('0x');
    expect(dBytes(resolveWithProof(await ask(n, q.coin(n, 60n))))).toBe('0x');
    expect(dStr(resolveWithProof(await ask(n, q.text(n, 'url'))))).toBe('');
  });
  test('unknown name inside a multicall → all-empty answers, still validly signed', async () => {
    const n = 'nobody-here.passki.eth';
    const [r] = decodeAbiParameters([{ type: 'bytes[]' }], resolveWithProof(await ask(n, q.multi([q.addr(n), q.coin(n, 0n), q.text(n, 'url')])))) as [readonly `0x${string}`[]];
    expect([dAddr(r[0]), dBytes(r[1]), dStr(r[2])]).toEqual([ZERO, '0x', '']);
  });
  test('parent that is not accepted → 400, nothing signed', async () => {
    const a = await ask('alice.notours.eth', q.addr('alice.notours.eth'));
    expect(a.status).toBe(400);
    expect(a.body.error).toMatch(/not a subname under an accepted parent/);
    expect(a.body.data).toBeUndefined();
  });
  test('registered partner parent is accepted', async () => {
    const a = await ask('bob.partner.eth', q.addr('bob.partner.eth'), mkEnv({ partners: ['partner.eth'] }));
    expect(a.status).toBe(200);
  });
  test('single-label name → 400', async () => {
    expect((await ask('eth', q.addr('eth'))).status).toBe(400);
  });
  test('wrong outer selector → 400; unsupported inner selector → 400', async () => {
    expect((await ask(N, q.addr(N), mkEnv(), { callData: '0x12345678' })).status).toBe(400);
    expect((await ask(N, '0xdeadbeef' as `0x${string}`)).status).toBe(400);
  });
  test('missing ENS_SIGNER_PRIVATE_KEY → 500, never an unsigned answer', async () => {
    const a = await ask(N, q.addr(N), mkEnv({ noKey: true }));
    expect(a.status).toBe(500);
    expect(a.body.data).toBeUndefined();
  });
});

describe('signature matches what OffchainResolver.resolveWithProof checks', () => {
  const env = () => mkEnv({ hub: { [N]: brando } });

  test('digest over extraData = abi.encode(name,data) (NOT the selector-prefixed calldata) recovers the signer', async () => {
    const a = await ask(N, q.addr(N), env());
    expect(() => resolveWithProof(a)).not.toThrow();
  });
  test('regression: a digest over the full calldata (with 0x9061b923) must NOT verify', async () => {
    const a = await ask(N, q.addr(N), env());
    const withSelector = { ...a, extraData: (`0x9061b923${a.extraData.slice(2)}`) as `0x${string}` };
    expect(() => resolveWithProof(withSelector)).toThrow(/signer not allowed/);
  });
  test('a different resolver address, or a signer not on the allow-list, is rejected', async () => {
    const a = await ask(N, q.addr(N), env());
    expect(() => resolveWithProof(a, { resolver: '0x1111111111111111111111111111111111111111' })).toThrow(/signer not allowed/);
    expect(() => resolveWithProof(a, { signers: ['0x' + '22'.repeat(20)] })).toThrow(/signer not allowed/);
  });
  test('tampering with the result invalidates the signature', async () => {
    const a = await ask(N, q.addr(N), env());
    const [result, expires, sig] = decodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], a.body.data);
    const tampered = encodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], [(result.slice(0, -2) + 'ff') as `0x${string}`, expires, sig]);
    expect(() => resolveWithProof({ ...a, body: { data: tampered } })).toThrow(/signer not allowed/);
  });
  test('signature is 65 bytes with v ∈ {27,28}', async () => {
    const a = await ask(N, q.addr(N), env());
    const [, , sig] = decodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], a.body.data);
    const b = hexToBytes(sig);
    expect(b.length).toBe(65);
    expect([27, 28]).toContain(b[64]);
  });

  describe('expiry', () => {
    test('expires = now + 300s, as uint64 seconds', async () => {
      const spy = spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
      try {
        const a = await ask(N, q.addr(N), env());
        const [, expires] = decodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], a.body.data);
        expect(expires).toBe(1_800_000_300n);
        // Valid until the expiry second, reverts "signature expired" after it.
        expect(() => resolveWithProof(a, { nowSec: 1_800_000_300n })).not.toThrow();
        expect(() => resolveWithProof(a, { nowSec: 1_800_000_301n })).toThrow(/expired/);
      } finally { spy.mockRestore(); }
    });
    test('every answer is freshly stamped (a later request gets a later expiry)', async () => {
      const spy = spyOn(Date, 'now');
      try {
        spy.mockReturnValue(1_800_000_000_000);
        const a1 = await ask(N, q.addr(N), env());
        spy.mockReturnValue(1_800_000_100_000);
        const a2 = await ask(N, q.addr(N), env());
        const exp = (a: Answer) => decodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], a.body.data)[1] as bigint;
        expect(exp(a2) - exp(a1)).toBe(100n);
      } finally { spy.mockRestore(); }
    });
  });
});

describe('SuiNS owner wins', () => {
  const claimByB: HubRecord = { ownerSui: SUI_B, xHandle: 'squatter', chains: { eth: '0x' + '99'.repeat(20), sui: SUI_B }, texts: { description: 'squat' } };

  test('live {label}.sui with NO passki record → resolves from SuiNS (SUI = target), other chains from owner\'s passki.xyz registration', async () => {
    suinsImpl = async () => ({ target: SUI_A, owner: SUI_A });
    const e = mkEnv({ byOwner: { [SUI_A]: [{ chains: { eth: ETH_A, btc: BTC_A } }] } });
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 784n), e)))).toBe(SUI_A);
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 60n), e)))).toBe(ETH_A);
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 0n), e)))).toBe(encodeBtcEnsip9(BTC_A));
  });
  test('SuiNS name with only an owner (no target) → SUI = owner', async () => {
    suinsImpl = async () => ({ target: null, owner: SUI_A });
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 784n), mkEnv())))).toBe(SUI_A);
  });
  test('a conflicting claim by a non-holder is ignored — the SuiNS holder\'s addresses win', async () => {
    suinsImpl = async () => ({ target: SUI_A, owner: SUI_A });
    const e = mkEnv({ hub: { [N]: claimByB }, byOwner: { [SUI_A]: [{ chains: { eth: ETH_A } }] } });
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 784n), e)))).toBe(SUI_A);
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 60n), e)))).toBe(ETH_A);
    expect(dStr(resolveWithProof(await ask(N, q.text(N, 'description'), e)))).not.toBe('squat');
    expect(dStr(resolveWithProof(await ask(N, q.text(N, 'com.twitter'), e)))).not.toBe('squatter');
  });
  test('a claim by the SuiNS holder is honoured (records override fallback)', async () => {
    suinsImpl = async () => ({ target: SUI_A, owner: SUI_A });
    const e = mkEnv({ hub: { [N]: brando } });
    expect(dStr(resolveWithProof(await ask(N, q.text(N, 'description'), e)))).toBe('hello');
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 501n), e)))).toBe(encodeSolEnsip9(SOL_A));
  });
  test('claim whose owner is not the holder but whose sui record IS the SuiNS target is honoured', async () => {
    suinsImpl = async () => ({ target: SUI_B, owner: SUI_A });
    const e = mkEnv({ hub: { [N]: { ...brando, ownerSui: SUI_B, chains: { ...brando.chains, sui: SUI_A } } } });
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 60n), e)))).toBe(ETH_A);
  });
  test('name NOT on SuiNS (null/expired/unregistered) keeps claim-based resolution', async () => {
    suinsImpl = async () => null;
    const e = mkEnv({ hub: { [N]: claimByB } });
    expect(dBytes(resolveWithProof(await ask(N, q.coin(N, 784n), e)))).toBe(SUI_B);
  });
  test('SuiNS lookup failing (throws) degrades to claim-based resolution, never a 500', async () => {
    suinsImpl = async () => { throw new Error('graphql down'); };
    const e = mkEnv({ hub: { [N]: brando } });
    const a = await ask(N, q.coin(N, 784n), e);
    expect(a.status).toBe(200);
    expect(dBytes(resolveWithProof(a))).toBe(SUI_A);
  });
  test('SuiNS fallback applies only under passki.eth (not waap.eth / whelm.eth)', async () => {
    suinsImpl = async () => ({ target: SUI_A, owner: SUI_A });
    const n = 'brando.waap.eth';
    expect(dBytes(resolveWithProof(await ask(n, q.coin(n, 784n), mkEnv())))).toBe('0x');
  });

  describe('claim routes enforce the same rule', () => {
    function claimApp() {
      const db = new Database(':memory:');
      const store = new PasskiEnsSubnameStore({
        exec(query: string, ...b: unknown[]) {
          const st = db.query(query);
          if (/^\s*SELECT/i.test(query)) { const rows = st.all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => rows }; }
          st.run(...(b as never[])); return { toArray: () => [] };
        },
      });
      const env = {
        ENS_SIGNER_PRIVATE_KEY: PRIV,
        PASSKI_X402_HUB: { idFromName: () => 'r', get: () => ({
          ensLookupSubname: async (p: string, l: string) => store.lookup(p, l),
          ensListByOwner: async (a: string) => store.listByOwner(a),
          ensClaimViaPasski: async (p: any) => store.claimViaPasski(p),
        }) },
      } as any;
      return { env, store, app: createEnsSubnameApp() };
    }
    async function claim(app: ReturnType<typeof claimApp>['app'], env: any, label: string) {
      const kp = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x5a));
      try {
        const ts = Date.now();
        const chains = { eth: ETH_A, sui: kp.address };
        const msg = buildEnsClaimMessage({ action: 'claim', fullName: `${label}.passki.eth`, ownerSui: kp.address, timestamp: ts, chains });
        const signature = signSuiPersonalMessageMlDsa65(new TextEncoder().encode(msg), kp.secretKey, kp.publicKey).signature;
        const res = await app.request('https://passki.xyz/claim', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ label, parent: 'passki.eth', ownerSui: kp.address, timestamp: ts, signature, chains }),
        }, env);
        return { res, sui: kp.address };
      } finally { kp.wipe(); }
    }

    test('claiming a label that is live on SuiNS for someone else is rejected', async () => {
      suinsImpl = async () => ({ target: SUI_A, owner: SUI_A });
      const { app, env } = claimApp();
      const { res } = await claim(app, env, 'taken-on-sui');
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(JSON.stringify(await res.json())).toMatch(/SuiNS/);
    });
    test('claim → gateway resolves it end-to-end (claim route + store + CCIP answer)', async () => {
      suinsImpl = async () => null;
      const { app, env, store } = claimApp();
      const { res, sui } = await claim(app, env, 'fresh-name');
      expect(res.status).toBe(200);
      const n = 'fresh-name.passki.eth';
      expect(store.lookup('passki.eth', 'fresh-name')).not.toBeNull();
      expect(dBytes(resolveWithProof(await ask(n, q.coin(n, 784n), env)))).toBe(sui);
      expect(dBytes(resolveWithProof(await ask(n, q.coin(n, 60n), env)))).toBe(ETH_A);
    });
    test('profile route reports a live SuiNS name as not available', async () => {
      suinsImpl = async () => ({ target: SUI_A, owner: SUI_A });
      const { app, env } = claimApp();
      const body = (await (await app.request('https://passki.xyz/profile/brando', {}, env)).json()) as { available: boolean; suins: unknown };
      expect(body.available).toBe(false);
      expect(body.suins).toBeTruthy();
    });
  });
});
