// Beldum Double Hit (#167) — personal-mode stealth resolution tests.
//
// Covers the pure `resolveSuiAddr` helper + `identityMode` predicate.
// The full `handleEnsCcipRead` wire path depends on a Hono Context +
// upstream Sui/Walrus fetches — tested separately via smoke curl. Here
// we focus on the crypto seam: service vs personal, freshness, and
// that stealth outputs are well-formed 32-byte Sui addresses.

import { describe, test, expect, afterEach } from 'bun:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  identityMode,
  resolveSuiAddr,
  setEphemeralKeySource,
  encodeBtcEnsip9,
  encodeSolEnsip9,
  encodeSuiEnsip9,
  encodeEvmEnsip9,
  encodeTronEnsip9,
  signResolverMessage,
  handleEnsCcipRead,
} from './ens-resolver.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encodeAbiParameters, decodeAbiParameters, hexToBytes as vHexToBytes, bytesToHex as vBytesToHex, concat, pad, toHex } from 'viem';
// Inline the meta-address builder — client-side file transitively
// imports @noble/curves via a bundler-only path that bun:test can't
// resolve, and we only need the serialization format here.
function buildSka(ikaDwalletId: string, viewPubkeysByChain: Record<string, string>): string {
  const entries = Object.entries(viewPubkeysByChain)
    .map(([chain, pk]) => `${chain}=${pk.startsWith('0x') ? pk : '0x' + pk}`)
    .join('|');
  return `ska:${ikaDwalletId}:${entries}`;
}

// Fixture identities — hermes (service mode), athena (personal mode
// with ska), apollo (personal mode, different view key). No real
// SuiNS names; these are pure test scaffolds.

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(h: string): Uint8Array {
  const s = h.startsWith('0x') ? h.slice(2) : h;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

// Deterministic viewPub derived from a fixed seed so snapshot math is
// reproducible even across @noble upgrades.
const ATHENA_VIEW_SEED = new Uint8Array(32).fill(0x42);
const ATHENA_VIEW_PUB = ed25519.getPublicKey(ATHENA_VIEW_SEED);
const ATHENA_SKA = buildSka('0x' + '11'.repeat(32), { sui: '0x' + bytesToHex(ATHENA_VIEW_PUB) });

const hermesRecord = {
  name: 'hermes',
  sui_address: '0x' + 'aa'.repeat(32),
  chains: {},
  dwallet_caps: [],
};

const athenaRecord = {
  name: 'athena',
  sui_address: '0x' + 'bb'.repeat(32),
  chains: { ska: ATHENA_SKA },
  dwallet_caps: [],
};

const apolloRecord = {
  name: 'apollo',
  sui_address: '0x' + 'cc'.repeat(32),
  chains: { ska: 'ska:malformed-not-a-meta' },
  dwallet_caps: [],
};

// Counter-based deterministic ephemeral source for freshness tests.
function makeCountingSource() {
  let n = 0;
  return {
    freshEd25519Seed(): Uint8Array {
      n++;
      const seed = new Uint8Array(32);
      seed[0] = n & 0xff;
      seed[1] = (n >> 8) & 0xff;
      // Fill remainder with stable noise so seeds are valid.
      for (let i = 2; i < 32; i++) seed[i] = 0xa5;
      return seed;
    },
  };
}

afterEach(() => setEphemeralKeySource(null));

// ─── identityMode ──────────────────────────────────────────────────

describe('identityMode', () => {
  test('null record → service', () => {
    expect(identityMode(null)).toBe('service');
  });
  test('no ska chain entry → service', () => {
    expect(identityMode(hermesRecord)).toBe('service');
  });
  test('valid ska entry → personal', () => {
    expect(identityMode(athenaRecord)).toBe('personal');
  });
  test('malformed ska value → service (graceful fallback)', () => {
    expect(identityMode(apolloRecord)).toBe('service');
  });
});

// ─── resolveSuiAddr ────────────────────────────────────────────────

describe('resolveSuiAddr', () => {
  test('service mode returns stable sui_address', () => {
    const r = resolveSuiAddr(hermesRecord, 'service');
    expect(r.addr).toBe(hermesRecord.sui_address);
    expect(r.ephemeralPubHex).toBeUndefined();
  });

  test('personal mode forced on a record with no ska falls back to stable', () => {
    const r = resolveSuiAddr(hermesRecord, 'personal');
    expect(r.addr).toBe(hermesRecord.sui_address);
    expect(r.ephemeralPubHex).toBeUndefined();
  });

  test('personal mode on athena returns a stealth addr (not stable) with ephemeralPub', () => {
    setEphemeralKeySource(makeCountingSource());
    const r = resolveSuiAddr(athenaRecord, 'personal');
    expect(r.addr).not.toBe(athenaRecord.sui_address);
    expect(r.addr).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.ephemeralPubHex).toBeDefined();
    expect(r.ephemeralPubHex!.length).toBe(64); // 32 bytes hex
  });

  test('two consecutive personal-mode queries return DIFFERENT stealth addrs (freshness)', () => {
    setEphemeralKeySource(makeCountingSource());
    const a = resolveSuiAddr(athenaRecord, 'personal');
    const b = resolveSuiAddr(athenaRecord, 'personal');
    expect(a.addr).not.toBe(b.addr);
    expect(a.ephemeralPubHex).not.toBe(b.ephemeralPubHex);
  });

  test('stealth addr is a well-formed 32-byte Sui address (blake2b output)', () => {
    setEphemeralKeySource(makeCountingSource());
    const r = resolveSuiAddr(athenaRecord, 'personal');
    expect(r.addr).toMatch(/^0x[0-9a-f]{64}$/);
    const raw = hexToBytes(r.addr!);
    expect(raw.length).toBe(32);
  });

  test('same ephemeral seed + same record ⇒ same stealth addr (determinism seam)', () => {
    let calls = 0;
    const fixedSeed = new Uint8Array(32).fill(0x07);
    setEphemeralKeySource({
      freshEd25519Seed() {
        calls++;
        return fixedSeed;
      },
    });
    const a = resolveSuiAddr(athenaRecord, 'personal');
    const b = resolveSuiAddr(athenaRecord, 'personal');
    expect(calls).toBe(2);
    expect(a.addr).toBe(b.addr);
    expect(a.ephemeralPubHex).toBe(b.ephemeralPubHex);
  });

  test('malformed ska payload ⇒ graceful fallback to stable', () => {
    const r = resolveSuiAddr(apolloRecord, 'personal');
    expect(r.addr).toBe(apolloRecord.sui_address);
    expect(r.ephemeralPubHex).toBeUndefined();
  });
});

// ─── ENSv2 / ENSIP-9 / ENSIP-11 / EIP-3668 Multichain Tests ───────

function encodeDnsName(name: string): `0x${string}` {
  const parts: Uint8Array[] = [];
  for (const label of name.split('.')) {
    const b = new TextEncoder().encode(label);
    parts.push(new Uint8Array([b.length]), b);
  }
  parts.push(new Uint8Array([0]));
  return vBytesToHex(concat(parts));
}

describe('ENSv2 ENSIP-9 binary multicoin encoders (brando.passki.eth)', () => {
  test('BTC bc1q… encodes as 22-byte SegWit v0 scriptPubKey (0x0014 || 20B)', () => {
    const encoded = encodeBtcEnsip9('bc1qcp3h4n78q0u7q3e3f9ztcffszcgrdagusv2ett');
    expect(encoded).not.toBeNull();
    expect(encoded!.startsWith('0x0014')).toBe(true);
    expect((encoded!.length - 2) / 2).toBe(22);
  });

  test('SOL Base58 encodes as 32-byte raw Ed25519 pubkey', () => {
    const encoded = encodeSolEnsip9('8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7');
    expect(encoded).not.toBeNull();
    expect((encoded!.length - 2) / 2).toBe(32);
  });

  test('SUI 0x… encodes as 32-byte raw address', () => {
    const encoded = encodeSuiEnsip9('0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28');
    expect(encoded).toBe('0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28');
  });

  test('EVM & TRON encode as 20-byte and 21-byte (0x41 || 20B) addresses', () => {
    const eth = encodeEvmEnsip9('0xc78c5f862c96da46077b2af3b810640067adc327');
    expect(eth).toBe('0xc78c5f862c96da46077b2af3b810640067adc327');
    const tron = encodeTronEnsip9('0xc78c5f862c96da46077b2af3b810640067adc327');
    expect(tron).toBe('0x41c78c5f862c96da46077b2af3b810640067adc327');
  });

  test('CCIP-Read multicall resolves ETH, Base, Arbitrum, BTC, SOL, SUI, TRON + text AND passes OffchainResolver.resolveWithProof signature verification', async () => {
    const privHex = '11'.repeat(32);
    const privBytes = vHexToBytes(`0x${privHex}`);
    const pub = secp256k1.getPublicKey(privBytes, false);
    const expectedSigner = vBytesToHex(keccak_256(pub.slice(1)).slice(-20)).toLowerCase();
    const resolverAddr = '0x1234567890abcdef1234567890abcdef12345678' as `0x${string}`;
    const dummyNode = ('0x' + '00'.repeat(32)) as `0x${string}`;

    const mkAddrCoin = (coinType: bigint): `0x${string}` =>
      (`0xf1cb7e06` + encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [dummyNode, coinType]).slice(2)) as `0x${string}`;
    const mkText = (key: string): `0x${string}` =>
      (`0x59d1d43c` + encodeAbiParameters([{ type: 'bytes32' }, { type: 'string' }], [dummyNode, key]).slice(2)) as `0x${string}`;

    const subCalls: `0x${string}`[] = [
      (`0x3b3b57de` + encodeAbiParameters([{ type: 'bytes32' }], [dummyNode]).slice(2)) as `0x${string}`, // addr(node)
      mkAddrCoin(0x80000000n | 8453n),   // Base (ENSIP-11/19)
      mkAddrCoin(0x80000000n | 42161n),  // Arbitrum (ENSIP-11/19)
      mkAddrCoin(0x80000000n),           // Default EVM (ENSIP-19)
      mkAddrCoin(0n),                    // BTC (SLIP-44 0)
      mkAddrCoin(501n),                  // SOL (SLIP-44 501)
      mkAddrCoin(784n),                  // SUI (SLIP-44 784)
      mkAddrCoin(195n),                  // TRON (SLIP-44 195)
      mkText('url'),
      mkText('email'),
    ];
    const innerMulticall = (`0xac9650d8` + encodeAbiParameters([{ type: 'bytes[]' }], [subCalls]).slice(2)) as `0x${string}`;
    const dnsName = encodeDnsName('brando.passki.eth');
    const extraDataHex = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [dnsName, innerMulticall]);
    const fullCallDataHex = (`0x9061b923` + extraDataHex.slice(2)) as `0x${string}`;

    const headers: Record<string, string> = {};
    let respBody: any = null;
    const mockCtx: any = {
      env: {
        ENS_SIGNER_PRIVATE_KEY: privHex,
        PASSKI_X402_HUB: {
          idFromName: () => 'ens-registry',
          get: () => ({
            ensLookupSubname: async () => ({
              ownerSui: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
              xHandle: null,
              chains: {
                eth: '0xc78c5f862c96da46077b2af3b810640067adc327',
                base: '0xc78c5f862c96da46077b2af3b810640067adc327',
                sol: '8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7',
                btc: 'bc1qcp3h4n78q0u7q3e3f9ztcffszcgrdagusv2ett',
                sui: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
              },
              texts: { url: 'https://brando.passki.xyz', email: 'brando@passki.xyz' },
            }),
          }),
        },
      },
      req: {
        method: 'GET',
        param: (k: string) => (k === 'sender' ? resolverAddr : `${fullCallDataHex}.json`),
        header: () => undefined,
      },
      header: (k: string, v: string) => { headers[k] = v; },
      json: (body: any, status = 200) => { respBody = { body, status }; return new Response(JSON.stringify(body), { status }); },
    };

    await handleEnsCcipRead(mockCtx);
    expect(respBody.status).toBe(200);
    expect(headers['Access-Control-Allow-Origin']).toBe('*');

    const [resultHex, expires, sigHex] = decodeAbiParameters(
      [{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }],
      respBody.body.data,
    ) as [`0x${string}`, bigint, `0x${string}`];

    // Reproduce OffchainResolver.sol resolveWithProof() keccak256 + ecrecover check!
    const solSigHash = keccak_256(concat([
      vHexToBytes('0x1900'),
      vHexToBytes(resolverAddr),
      vHexToBytes(pad(toHex(expires), { size: 8 })),
      keccak_256(vHexToBytes(extraDataHex)),
      keccak_256(vHexToBytes(resultHex)),
    ]));
    const sigBytes = vHexToBytes(sigHex);
    expect(sigBytes.length).toBe(65);
    const v = sigBytes[64];
    expect(v === 27 || v === 28).toBe(true);
    const recoveredInput = concat([new Uint8Array([v - 27]), sigBytes.slice(0, 64)]);
    const recoveredPub = secp256k1.recoverPublicKey(recoveredInput, solSigHash, { prehash: false });
    const recoveredUncompressed = secp256k1.Point.fromBytes(recoveredPub).toBytes(false);
    const recoveredAddr = vBytesToHex(keccak_256(recoveredUncompressed.slice(1)).slice(-20)).toLowerCase();
    expect(recoveredAddr).toBe(expectedSigner);

    // Verify all 10 batched multichain answers inside multicall!
    const [batched] = decodeAbiParameters([{ type: 'bytes[]' }], resultHex) as [readonly `0x${string}`[]];
    expect(batched).toHaveLength(10);
    expect((decodeAbiParameters([{ type: 'address' }], batched[0])[0] as string).toLowerCase()).toBe('0xc78c5f862c96da46077b2af3b810640067adc327');
    expect(decodeAbiParameters([{ type: 'bytes' }], batched[1])[0]).toBe('0xc78c5f862c96da46077b2af3b810640067adc327'); // Base
    expect(decodeAbiParameters([{ type: 'bytes' }], batched[2])[0]).toBe('0xc78c5f862c96da46077b2af3b810640067adc327'); // Arbitrum
    expect(decodeAbiParameters([{ type: 'bytes' }], batched[3])[0]).toBe('0xc78c5f862c96da46077b2af3b810640067adc327'); // Default EVM
    expect((decodeAbiParameters([{ type: 'bytes' }], batched[4])[0] as string).startsWith('0x0014')).toBe(true); // BTC scriptPubKey
    expect(((decodeAbiParameters([{ type: 'bytes' }], batched[5])[0] as string).length - 2) / 2).toBe(32); // SOL 32B
    expect(decodeAbiParameters([{ type: 'bytes' }], batched[6])[0]).toBe('0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28'); // SUI 32B
    expect(decodeAbiParameters([{ type: 'bytes' }], batched[7])[0]).toBe('0x41c78c5f862c96da46077b2af3b810640067adc327'); // TRON 21B
    expect(decodeAbiParameters([{ type: 'string' }], batched[8])[0]).toBe('https://brando.passki.xyz');
    expect(decodeAbiParameters([{ type: 'string' }], batched[9])[0]).toBe('brando@passki.xyz');
  });
});
