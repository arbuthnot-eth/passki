/**
 * Comprehensive unit & round-trip crypto tests for `x402-v2-stealth.ts`:
 *   - EIP-5564 Scheme ID 1 meta-address parsing (valid + invalid/off-curve)
 *   - Deterministic & randomized stealth derivation + view-tag scanning +
 *     recipient private key recovery (`d_stealth = (d_spend + h) mod n`)
 *   - Multi-rail x402 v2 `PAYMENT-REQUIRED` challenge (`eip155:8453` stealth
 *     + `sui:mainnet` gas-sponsored free USDC rail) & `PAYMENT-RESPONSE` codec
 *   - Real `viem` EIP-712 `TransferWithAuthorization` signing & verification
 *     (acceptance + wrong recipient, underpayment, expired, forged sig, replay)
 *   - v1 `X-PAYMENT` fallback decoding & Sui v2 `PAYMENT-SIGNATURE` decoding
 *   - `PaymentReplayStore` replay rejection (`InMemoryReplayStore` + mock
 *     Cloudflare Durable Object `SqlStorageReplayStore`)
 *
 * Pure crypto + in-memory mocks — zero network calls.
 */

import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { getAddress, keccak256, toBytes, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  BASE_USDC_ADDRESS,
  BASE_USDC_EIP712_DOMAIN,
  CAIP2_BASE_MAINNET,
  CAIP2_SUI_MAINNET,
  EIP5564_SCHEME_ID_SECP256K1,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_SIGNATURE,
  HEADER_X_PAYMENT_V1,
  InMemoryReplayStore,
  PASSKI_SPONSOR_AGENT,
  SUI_USDC_COIN_TYPE,
  SqlStorageReplayStore,
  X402_V1_VERSION,
  X402_V2_VERSION,
  buildX402V2Challenge,
  decodePaymentHeader,
  decodePaymentRequiredHeader,
  decodePaymentResponse,
  deriveStealthPayTo,
  deriveStealthPrivateKey,
  encodePaymentResponse,
  formatStealthMetaAddress,
  makeReplayKey,
  parseStealthMetaAddress,
  verifyBaseEip3009Payment,
  verifyStealthOwnership,
  type SqlStorageCursorLike,
  type SqlStorageLike,
  type SqlStorageScalar,
  type X402V2BasePaymentRequirement,
  type X402V2SuiPaymentRequirement,
} from './x402-v2-stealth.js';

// Compile-time check: Cloudflare Durable Object `SqlStorage` satisfies `SqlStorageLike`.
type _AssertCloudflareSqlStorageCompatible =
  SqlStorage extends SqlStorageLike ? true : never;
const _sqlStorageCompat: _AssertCloudflareSqlStorageCompatible = true;
void _sqlStorageCompat;

// ─── Test helpers ──────────────────────────────────────────────────────

const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const SUI_RECEIVER = '0x' + 'ab'.repeat(32);

function toHex(bytes: Uint8Array): Hex {
  let out = '0x';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out as Hex;
}

function filledScalar(byteVal: number): Uint8Array {
  return new Uint8Array(32).fill(byteVal);
}

function b64Json(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

async function signTransferAuth(opts: {
  signerKey: Hex;
  to: Address;
  value: bigint;
  validAfter?: number;
  validBefore?: number;
  nonce?: Hex;
}) {
  const account = privateKeyToAccount(opts.signerKey);
  const now = Math.floor(Date.now() / 1000);
  const validAfter = opts.validAfter ?? now - 5;
  const validBefore = opts.validBefore ?? now + 120;
  const nonce =
    opts.nonce ??
    keccak256(toBytes(`x402-v2-nonce-${Date.now()}-${Math.random()}`));

  const signature = await account.signTypedData({
    domain: BASE_USDC_EIP712_DOMAIN,
    types: EIP3009_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: account.address,
      to: opts.to,
      value: opts.value,
      validAfter: BigInt(validAfter),
      validBefore: BigInt(validBefore),
      nonce,
    },
  });

  return {
    from: account.address,
    to: opts.to,
    value: opts.value.toString(),
    validAfter: validAfter.toString(),
    validBefore: validBefore.toString(),
    nonce,
    signature,
  };
}

/**
 * Faithful in-memory SQLite mock implementing the exact statements used by
 * `SqlStorageReplayStore` (`CREATE TABLE`, `CREATE INDEX`, `SELECT`,
 * `DELETE ... [RETURNING]`, `INSERT OR IGNORE ... RETURNING`).
 */
class MockDoSqlStorage implements SqlStorageLike {
  readonly tables = new Map<
    string,
    Map<
      string,
      {
        replay_key: string;
        network: string | null;
        payer: string | null;
        pay_to: string | null;
        amount: string | null;
        consumed_at_ms: number;
        expires_at_ms: number | null;
      }
    >
  >();
  readonly executedQueries: string[] = [];

  exec<
    T extends Record<string, SqlStorageScalar> = Record<string, SqlStorageScalar>,
  >(query: string, ...bindings: unknown[]): SqlStorageCursorLike<T> {
    const normalized = query.replace(/\s+/g, ' ').trim();
    this.executedQueries.push(normalized);

    const createTable = normalized.match(/^CREATE TABLE IF NOT EXISTS (\w+)/i);
    if (createTable) {
      const name = createTable[1];
      if (!this.tables.has(name)) this.tables.set(name, new Map());
      return { toArray: () => [] };
    }

    if (/^CREATE INDEX IF NOT EXISTS/i.test(normalized)) {
      return { toArray: () => [] };
    }

    const selectMatch = normalized.match(
      /^SELECT .+ FROM (\w+) WHERE replay_key = \?$/i,
    );
    if (selectMatch) {
      const table = this.tables.get(selectMatch[1]);
      const key = String(bindings[0]);
      const row = table?.get(key);
      return { toArray: () => (row ? ([{ ...row }] as unknown as T[]) : []) };
    }

    const deleteByKeyExp = normalized.match(
      /^DELETE FROM (\w+) WHERE replay_key = \? AND (?:expires_at_ms IS NOT NULL AND )?expires_at_ms <= \?$/i,
    );
    if (deleteByKeyExp) {
      const table = this.tables.get(deleteByKeyExp[1]);
      const key = String(bindings[0]);
      const now = Number(bindings[1]);
      const row = table?.get(key);
      if (row && row.expires_at_ms !== null && row.expires_at_ms <= now) {
        table!.delete(key);
      }
      return { toArray: () => [] };
    }

    const deletePrune = normalized.match(
      /^DELETE FROM (\w+) WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= \? RETURNING replay_key$/i,
    );
    if (deletePrune) {
      const table = this.tables.get(deletePrune[1]);
      const now = Number(bindings[0]);
      const deleted: Array<{ replay_key: string }> = [];
      if (table) {
        for (const [k, row] of table) {
          if (row.expires_at_ms !== null && row.expires_at_ms <= now) {
            table.delete(k);
            deleted.push({ replay_key: k });
          }
        }
      }
      return { toArray: () => deleted as unknown as T[] };
    }

    const insertMatch = normalized.match(
      /^INSERT OR IGNORE INTO (\w+) \(.+\) VALUES \(\?, \?, \?, \?, \?, \?, \?\) RETURNING replay_key$/i,
    );
    if (insertMatch) {
      const table = this.tables.get(insertMatch[1]);
      if (!table) throw new Error(`No such table: ${insertMatch[1]}`);
      const replayKey = String(bindings[0]);
      if (table.has(replayKey)) {
        return { toArray: () => [] };
      }
      table.set(replayKey, {
        replay_key: replayKey,
        network: (bindings[1] as string | null) ?? null,
        payer: (bindings[2] as string | null) ?? null,
        pay_to: (bindings[3] as string | null) ?? null,
        amount: (bindings[4] as string | null) ?? null,
        consumed_at_ms: Number(bindings[5]),
        expires_at_ms:
          bindings[6] === null || bindings[6] === undefined
            ? null
            : Number(bindings[6]),
      });
      return {
        toArray: () => [{ replay_key: replayKey }] as unknown as T[],
      };
    }

    throw new Error(`MockDoSqlStorage unsupported query: ${normalized}`);
  }
}

// ─── 1. EIP-5564 Meta-Address Parsing ──────────────────────────────────

describe('EIP-5564 parseStealthMetaAddress', () => {
  const spendPriv = filledScalar(0x11);
  const viewPriv = filledScalar(0x22);
  const spendPub = secp256k1.getPublicKey(spendPriv, true);
  const viewPub = secp256k1.getPublicKey(viewPriv, true);
  const validMeta = formatStealthMetaAddress(spendPub, viewPub);

  test('parses valid st:eth:0x<66-hex-spend><66-hex-view> meta-address', () => {
    const parsed = parseStealthMetaAddress(validMeta);
    expect(parsed.schemeId).toBe(EIP5564_SCHEME_ID_SECP256K1);
    expect(parsed.chain).toBe('eth');
    expect(parsed.spendingPubKey).toBe(toHex(spendPub));
    expect(parsed.viewingPubKey).toBe(toHex(viewPub));
    expect(parsed.spendingPubKeyBytes).toHaveLength(33);
    expect(parsed.viewingPubKeyBytes).toHaveLength(33);
    expect(parsed.raw).toBe(validMeta);
  });

  test('normalizes uppercase hex payload cleanly', () => {
    const upperHex =
      'st:eth:0x' + validMeta.slice('st:eth:0x'.length).toUpperCase();
    const parsed = parseStealthMetaAddress(upperHex);
    expect(parsed.raw).toBe(validMeta);
    expect(parsed.spendingPubKey).toBe(toHex(spendPub));
    expect(parsed.viewingPubKey).toBe(toHex(viewPub));
  });

  test('rejects invalid prefix', () => {
    expect(() =>
      parseStealthMetaAddress('st:sui:0x' + validMeta.slice('st:eth:0x'.length)),
    ).toThrow(/prefix/);
    expect(() =>
      parseStealthMetaAddress('0x' + validMeta.slice('st:eth:0x'.length)),
    ).toThrow(/prefix/);
  });

  test('rejects truncated, extended, or non-hex payloads', () => {
    expect(() => parseStealthMetaAddress(validMeta.slice(0, -2))).toThrow(
      /length/,
    );
    expect(() => parseStealthMetaAddress(validMeta + 'aa')).toThrow(/length/);
    expect(() =>
      parseStealthMetaAddress('st:eth:0x' + 'zz'.repeat(66)),
    ).toThrow(/length/);
  });

  test('rejects uncompressed or invalid key prefix bytes', () => {
    const badPrefix = '04' + toHex(spendPub).slice(4);
    expect(() =>
      parseStealthMetaAddress(`st:eth:0x${badPrefix}${toHex(viewPub).slice(2)}`),
    ).toThrow(/compressed/);
  });

  test('rejects off-curve secp256k1 point (x = 5 has no sqrt(x^3 + 7) mod p)', () => {
    const offCurveHex = '02' + '00'.repeat(31) + '05';
    expect(() =>
      parseStealthMetaAddress(
        `st:eth:0x${offCurveHex}${toHex(viewPub).slice(2)}`,
      ),
    ).toThrow(/valid secp256k1 curve point/);
    expect(() =>
      parseStealthMetaAddress(
        `st:eth:0x${toHex(spendPub).slice(2)}${offCurveHex}`,
      ),
    ).toThrow(/valid secp256k1 curve point/);
  });
});

// ─── 2. Stealth Derivation, Scanning & Key Recovery Round-Trip ─────────

describe('EIP-5564 Scheme ID 1 derivation & ownership verification', () => {
  const spendPriv = filledScalar(0x11);
  const viewPriv = filledScalar(0x22);
  const ephPriv = filledScalar(0x33);

  const spendPub = secp256k1.getPublicKey(spendPriv, true);
  const viewPub = secp256k1.getPublicKey(viewPriv, true);
  const meta = formatStealthMetaAddress(spendPub, viewPub);

  test('matches deterministic independent EIP-5564 Scheme ID 1 vector', () => {
    const derived = deriveStealthPayTo(meta, ephPriv);

    // Independently recompute per EIP-5564 Scheme ID 1 spec:
    //   S = e * P_view (33-byte compressed)
    //   h_bytes = keccak256(S)
    //   viewTag = h_bytes[0]
    //   P_stealth = P_spend + (h_bytes mod n) * G
    //   addr = EIP55(keccak256(uncompressed(P_stealth)[1..65])[12..32])
    const expectedEphPub = toHex(secp256k1.getPublicKey(ephPriv, true));
    const sharedCompressed = secp256k1.getSharedSecret(ephPriv, viewPub, true);
    const hBytes = keccak_256(sharedCompressed);
    const expectedViewTag = hBytes[0];
    let hScalar = 0n;
    for (const b of hBytes) hScalar = (hScalar << 8n) | BigInt(b);
    hScalar = hScalar % secp256k1.Point.CURVE().n;

    const pStealth = secp256k1.Point.fromBytes(spendPub).add(
      secp256k1.Point.BASE.multiply(hScalar),
    );
    const uncompressed64 = pStealth.toBytes(false).subarray(1);
    const expectedAddr = getAddress(toHex(keccak_256(uncompressed64).subarray(12)));

    expect(derived.schemeId).toBe(1);
    expect(derived.ephemeralPubKey).toBe(expectedEphPub);
    expect(derived.viewTag).toBe(expectedViewTag);
    expect(derived.stealthAddress).toBe(expectedAddr);
    // EIP-55 checksummed format check
    expect(derived.stealthAddress).toBe(getAddress(derived.stealthAddress));
  });

  test('recipient private key recovery (d_stealth = (d_spend + h) mod n) derives exact same EVM address', () => {
    const derived = deriveStealthPayTo(meta, ephPriv);
    const recovered = deriveStealthPrivateKey({
      ephemeralPubKey: derived.ephemeralPubKey,
      viewingPrivKey: viewPriv,
      spendingPrivKey: spendPriv,
    });

    // Verify via viem's independent secp256k1/keccak account derivation!
    const stealthAccount = privateKeyToAccount(recovered.stealthPrivateKey);
    expect(recovered.stealthAddress).toBe(derived.stealthAddress);
    expect(stealthAccount.address).toBe(derived.stealthAddress);
    expect(recovered.viewTag).toBe(derived.viewTag);
  });

  test('randomized ephemeral keys produce fresh unlinkable stealth addresses per invoice', () => {
    const d1 = deriveStealthPayTo(meta);
    const d2 = deriveStealthPayTo(meta);
    expect(d1.stealthAddress).not.toBe(d2.stealthAddress);
    expect(d1.ephemeralPubKey).not.toBe(d2.ephemeralPubKey);

    // Recipient verifies ownership of BOTH independently
    for (const d of [d1, d2]) {
      const check = verifyStealthOwnership({
        stealthAddress: d.stealthAddress,
        ephemeralPubKey: d.ephemeralPubKey,
        viewTag: d.viewTag,
        viewingPrivKey: viewPriv,
        spendingPubKey: spendPub,
      });
      expect(check.isOwner).toBe(true);
      expect(check.viewTagMatched).toBe(true);
      expect(check.derivedStealthAddress).toBe(d.stealthAddress);
    }
  });

  test('verifyStealthOwnership fast-path rejects wrong viewTag before EC mul/add', () => {
    const derived = deriveStealthPayTo(meta, ephPriv);
    const wrongViewTag = (derived.viewTag + 1) % 256;

    const check = verifyStealthOwnership({
      stealthAddress: derived.stealthAddress,
      ephemeralPubKey: derived.ephemeralPubKey,
      viewTag: wrongViewTag,
      viewingPrivKey: viewPriv,
      spendingPubKey: spendPub,
    });

    expect(check.isOwner).toBe(false);
    expect(check.viewTagMatched).toBe(false);
    expect(check.derivedViewTag).toBe(derived.viewTag);
    // Short-circuit confirmed: no stealth address derived on viewTag miss.
    expect(check.derivedStealthAddress).toBeUndefined();
  });

  test('verifyStealthOwnership rejects mismatched address or wrong spending key even when viewTag matches', () => {
    const derived = deriveStealthPayTo(meta, ephPriv);

    // Tampered stealth address with matching viewTag
    const wrongAddr = verifyStealthOwnership({
      stealthAddress: '0x000000000000000000000000000000000000dEaD',
      ephemeralPubKey: derived.ephemeralPubKey,
      viewTag: derived.viewTag,
      viewingPrivKey: viewPriv,
      spendingPubKey: spendPub,
    });
    expect(wrongAddr.viewTagMatched).toBe(true);
    expect(wrongAddr.isOwner).toBe(false);
    expect(wrongAddr.derivedStealthAddress).toBe(derived.stealthAddress);

    // Wrong spending pubkey with matching viewing key & viewTag
    const otherSpendPub = secp256k1.getPublicKey(filledScalar(0x99), true);
    const wrongSpend = verifyStealthOwnership({
      stealthAddress: derived.stealthAddress,
      ephemeralPubKey: derived.ephemeralPubKey,
      viewTag: derived.viewTag,
      viewingPrivKey: viewPriv,
      spendingPubKey: otherSpendPub,
    });
    expect(wrongSpend.viewTagMatched).toBe(true);
    expect(wrongSpend.isOwner).toBe(false);
  });
});

// ─── 3. Multi-Rail x402 v2 Challenge & Receipt Codec ───────────────────

describe('x402 v2 multi-rail PAYMENT-REQUIRED & PAYMENT-RESPONSE', () => {
  const spendPriv = filledScalar(0x41);
  const viewPriv = filledScalar(0x42);
  const spendPub = secp256k1.getPublicKey(spendPriv, true);
  const viewPub = secp256k1.getPublicKey(viewPriv, true);
  const meta = formatStealthMetaAddress(spendPub, viewPub);

  test('builds & round-trips dual-rail challenge (Base stealth + Sui gasless free USDC)', () => {
    const challenge = buildX402V2Challenge({
      resourceUrl: 'https://passki.xyz/api/mint/register/alice',
      description: 'Mint alice.sui (1y) — $9.10 USDC',
      amountUsdc: 9_100_000n,
      error: 'PAYMENT-SIGNATURE header required',
      base: {
        stealthMetaAddress: meta,
      },
      sui: {
        payTo: SUI_RECEIVER,
        amountUsdc: 9_000_000n, // zero facilitator fee on Sui!
      },
    });

    expect(challenge.status).toBe(402);
    expect(challenge.headers[HEADER_PAYMENT_REQUIRED]).toBeTruthy();
    expect(challenge.stealth).toBeDefined();

    // Decode header and verify exact round-trip including UTF-8 em-dash.
    const decoded = decodePaymentRequiredHeader(
      challenge.headers[HEADER_PAYMENT_REQUIRED],
    );
    expect(decoded).toEqual(challenge.body);
    expect(decoded.x402Version).toBe(X402_V2_VERSION);
    expect(decoded.resource.description).toContain('—');
    expect(decoded.accepts).toHaveLength(2);

    // Base rail: eip155:8453 with fresh EIP-5564 stealth payTo + extra.stealth
    const baseRail = decoded.accepts.find(
      (r): r is X402V2BasePaymentRequirement => r.network === CAIP2_BASE_MAINNET,
    );
    expect(baseRail).toBeDefined();
    expect(baseRail!.asset).toBe(BASE_USDC_ADDRESS);
    expect(baseRail!.amount).toBe('9100000');
    expect(baseRail!.payTo).toBe(challenge.stealth!.stealthAddress);
    expect(baseRail!.extra.stealth).toEqual({
      schemeId: 1,
      ephemeralPubKey: challenge.stealth!.ephemeralPubKey,
      viewTag: challenge.stealth!.viewTag,
    });

    // Recipient can scan & verify ownership directly from the challenge header!
    const owned = verifyStealthOwnership({
      stealthAddress: baseRail!.payTo,
      ephemeralPubKey: baseRail!.extra.stealth!.ephemeralPubKey,
      viewTag: baseRail!.extra.stealth!.viewTag,
      viewingPrivKey: viewPriv,
      spendingPubKey: spendPub,
    });
    expect(owned.isOwner).toBe(true);

    // Sui rail: sui:mainnet with gasSponsored free stablecoin transfer metadata
    const suiRail = decoded.accepts.find(
      (r): r is X402V2SuiPaymentRequirement => r.network === CAIP2_SUI_MAINNET,
    );
    expect(suiRail).toBeDefined();
    expect(suiRail!.asset).toBe(SUI_USDC_COIN_TYPE);
    expect(suiRail!.amount).toBe('9000000');
    expect(suiRail!.payTo).toBe(SUI_RECEIVER);
    expect(suiRail!.extra).toMatchObject({
      gasSponsored: true,
      feeBps: 0,
      sponsor: PASSKI_SPONSOR_AGENT,
      passkeySip9: true,
    });
  });

  test('encodes and decodes PAYMENT-RESPONSE receipts for both rails', () => {
    const baseReceipt = {
      success: true,
      network: CAIP2_BASE_MAINNET,
      transaction: '0x' + 'cc'.repeat(32),
      payer: '0x1111111111111111111111111111111111111111',
      payTo: '0x2222222222222222222222222222222222222222',
      amount: '9100000',
      stealth: {
        schemeId: EIP5564_SCHEME_ID_SECP256K1,
        ephemeralPubKey: toHex(spendPub),
        viewTag: 42,
      },
      settledAt: 1730000000000,
    } as const;

    const encodedBase = encodePaymentResponse(baseReceipt);
    expect(decodePaymentResponse(encodedBase)).toEqual(baseReceipt);

    const suiReceipt = {
      success: true,
      network: CAIP2_SUI_MAINNET,
      transaction: '9aBcDeFgHiJkLmNoPqRsTuVwXyZ1234567890abcdef',
      payer: '0x' + '11'.repeat(32),
      payTo: SUI_RECEIVER,
      amount: '9000000',
      gasSponsored: true,
      settledAt: 1730000000500,
    } as const;

    const encodedSui = encodePaymentResponse(suiReceipt);
    expect(decodePaymentResponse(encodedSui)).toEqual(suiReceipt);
  });

  test('rejects invalid challenge configurations', () => {
    expect(() =>
      buildX402V2Challenge({
        resourceUrl: 'https://passki.xyz/api/mint/register/alice',
        description: 'Mint alice.sui',
        amountUsdc: 0n,
        sui: { payTo: SUI_RECEIVER },
      }),
    ).toThrow(/> 0/);

    expect(() =>
      buildX402V2Challenge({
        resourceUrl: 'https://passki.xyz/api/mint/register/alice',
        description: 'Mint alice.sui',
        amountUsdc: 1_000_000n,
      }),
    ).toThrow(/At least one payment rail/);

    expect(() =>
      buildX402V2Challenge({
        resourceUrl: 'https://passki.xyz/api/mint/register/alice',
        description: 'Mint alice.sui',
        amountUsdc: 1_000_000n,
        sui: { payTo: '0x1234' },
      }),
    ).toThrow(/Invalid Sui payTo/);
  });
});

// ─── 4. Real viem EIP-712 Signing + verifyBaseEip3009Payment ───────────

describe('verifyBaseEip3009Payment (real viem EIP-712 + stealth payTo)', () => {
  const buyerKey = generatePrivateKey();
  const buyerAddr = privateKeyToAccount(buyerKey).address;

  const spendPub = secp256k1.getPublicKey(filledScalar(0x51), true);
  const viewPub = secp256k1.getPublicKey(filledScalar(0x52), true);
  const meta = formatStealthMetaAddress(spendPub, viewPub);
  const stealth = deriveStealthPayTo(meta, filledScalar(0x53));

  test('accepts valid EIP-712 TransferWithAuthorization targeting stealth payTo via v2 PAYMENT-SIGNATURE', async () => {
    const auth = await signTransferAuth({
      signerKey: buyerKey,
      to: stealth.stealthAddress,
      value: 9_100_000n,
    });

    // Official x402 v2 nested payload shape in Web Headers object
    const v2HeaderValue = b64Json({
      x402Version: X402_V2_VERSION,
      accepted: {
        scheme: 'exact',
        network: CAIP2_BASE_MAINNET,
      },
      payload: {
        signature: auth.signature,
        authorization: {
          from: auth.from,
          to: auth.to,
          value: auth.value,
          validAfter: auth.validAfter,
          validBefore: auth.validBefore,
          nonce: auth.nonce,
        },
      },
    });

    const headers = new Headers({
      [HEADER_PAYMENT_SIGNATURE]: v2HeaderValue,
    });
    const decoded = decodePaymentHeader(headers);
    expect(decoded).not.toBeNull();
    expect(decoded!.x402Version).toBe(2);
    expect(decoded!.sourceHeader).toBe(HEADER_PAYMENT_SIGNATURE);
    expect(decoded!.network).toBe(CAIP2_BASE_MAINNET);

    if (decoded!.network !== CAIP2_BASE_MAINNET) throw new Error('expected base');

    const replayStore = new InMemoryReplayStore();
    const verified = await verifyBaseEip3009Payment(decoded!, {
      payTo: stealth.stealthAddress,
      minAmount: 8_150_000n,
      replayStore,
    });

    expect(verified.buyer).toBe(buyerAddr);
    expect(verified.payTo).toBe(stealth.stealthAddress);
    expect(verified.amountUsdc).toBe(9_100_000n);
    expect(verified.nonce).toBe(auth.nonce);

    // Replaying the EXACT same signed authorization must now be rejected!
    await expect(
      verifyBaseEip3009Payment(decoded!, {
        payTo: stealth.stealthAddress,
        minAmount: 8_150_000n,
        replayStore,
      }),
    ).rejects.toThrow(/replay detected/i);
  });

  test('rejects wrong recipient', async () => {
    const auth = await signTransferAuth({
      signerKey: buyerKey,
      to: '0x0000000000000000000000000000000000000001',
      value: 9_100_000n,
    });

    await expect(
      verifyBaseEip3009Payment(auth, {
        payTo: stealth.stealthAddress,
        minAmount: 8_150_000n,
      }),
    ).rejects.toThrow(/recipient mismatch/);
  });

  test('rejects underpayment', async () => {
    const auth = await signTransferAuth({
      signerKey: buyerKey,
      to: stealth.stealthAddress,
      value: 5_000_000n,
    });

    await expect(
      verifyBaseEip3009Payment(auth, {
        payTo: stealth.stealthAddress,
        minAmount: 8_150_000n,
      }),
    ).rejects.toThrow(/underfunds/);
  });

  test('rejects expired validBefore and future validAfter', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = await signTransferAuth({
      signerKey: buyerKey,
      to: stealth.stealthAddress,
      value: 9_100_000n,
      validAfter: now - 120,
      validBefore: now - 10,
    });
    await expect(
      verifyBaseEip3009Payment(expired, {
        payTo: stealth.stealthAddress,
        minAmount: 8_150_000n,
        nowSeconds: now,
      }),
    ).rejects.toThrow(/expired/);

    const future = await signTransferAuth({
      signerKey: buyerKey,
      to: stealth.stealthAddress,
      value: 9_100_000n,
      validAfter: now + 60,
      validBefore: now + 180,
    });
    await expect(
      verifyBaseEip3009Payment(future, {
        payTo: stealth.stealthAddress,
        minAmount: 8_150_000n,
        nowSeconds: now,
      }),
    ).rejects.toThrow(/not yet valid/);
  });

  test('rejects forged signature AND does not burn nonce in replayStore', async () => {
    const replayStore = new InMemoryReplayStore();
    const auth = await signTransferAuth({
      signerKey: buyerKey,
      to: stealth.stealthAddress,
      value: 9_100_000n,
    });

    // Attacker tampers with value after signing
    const tampered = { ...auth, value: '99999999' };
    await expect(
      verifyBaseEip3009Payment(tampered, {
        payTo: stealth.stealthAddress,
        minAmount: 8_150_000n,
        replayStore,
      }),
    ).rejects.toThrow(/signature mismatch/);

    // Original untampered authorization with same nonce must STILL succeed!
    const verified = await verifyBaseEip3009Payment(auth, {
      payTo: stealth.stealthAddress,
      minAmount: 8_150_000n,
      replayStore,
    });
    expect(verified.buyer).toBe(buyerAddr);
  });
});

// ─── 5. v1 X-PAYMENT Fallback & Sui v2 Header Decoding ─────────────────

describe('decodePaymentHeader (v2 PAYMENT-SIGNATURE + v1 X-PAYMENT fallback)', () => {
  const buyerKey = generatePrivateKey();

  test('returns null when neither payment header is present', () => {
    expect(decodePaymentHeader({})).toBeNull();
    expect(decodePaymentHeader(new Headers())).toBeNull();
  });

  test('decodes legacy v1 X-PAYMENT header and normalizes network to eip155:8453', async () => {
    const receiver = '0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d' as Address;
    const auth = await signTransferAuth({
      signerKey: buyerKey,
      to: receiver,
      value: 9_100_000n,
    });

    const v1Encoded = b64Json({
      x402Version: X402_V1_VERSION,
      scheme: 'exact',
      network: 'base',
      payload: auth,
    });

    // Case-insensitive plain object lookup
    const decoded = decodePaymentHeader({ 'x-payment': v1Encoded });
    expect(decoded).not.toBeNull();
    expect(decoded!.x402Version).toBe(1);
    expect(decoded!.sourceHeader).toBe(HEADER_X_PAYMENT_V1);
    expect(decoded!.network).toBe(CAIP2_BASE_MAINNET);

    if (decoded!.network !== CAIP2_BASE_MAINNET) throw new Error('expected base');
    const verified = await verifyBaseEip3009Payment(decoded!, {
      payTo: receiver,
      minAmount: 8_150_000n,
    });
    expect(verified.amountUsdc).toBe(9_100_000n);
  });

  test('decodes v2 PAYMENT-SIGNATURE for sui:mainnet rail', () => {
    const suiEncoded = b64Json({
      x402Version: X402_V2_VERSION,
      scheme: 'exact',
      network: CAIP2_SUI_MAINNET,
      payload: {
        digest: '4xYzAbCdEfGhIjKlMnOpQrStUvWxYz1234567890abcd',
        sender: '0x' + '11'.repeat(32),
        recipient: SUI_RECEIVER,
        amount: '9000000',
      },
    });

    const decoded = decodePaymentHeader({
      'payment-signature': suiEncoded,
    });
    expect(decoded).not.toBeNull();
    expect(decoded!.network).toBe(CAIP2_SUI_MAINNET);
    if (decoded!.network !== CAIP2_SUI_MAINNET) throw new Error('expected sui');
    expect(decoded!.payload.coinType).toBe(SUI_USDC_COIN_TYPE);
    expect(decoded!.payload.amount).toBe('9000000');
  });

  test('rejects malformed base64, invalid JSON, and version/scheme mismatches', () => {
    expect(() =>
      decodePaymentHeader({ [HEADER_PAYMENT_SIGNATURE]: 'not\x00valid\x00b64' }),
    ).toThrow(/base64/);
    expect(() =>
      decodePaymentHeader({ [HEADER_PAYMENT_SIGNATURE]: btoa('not-json') }),
    ).toThrow(/JSON/);
    expect(() =>
      decodePaymentHeader({
        [HEADER_PAYMENT_SIGNATURE]: b64Json({
          x402Version: 1,
          scheme: 'exact',
          network: CAIP2_BASE_MAINNET,
          payload: {},
        }),
      }),
    ).toThrow(/x402Version/);
    expect(() =>
      decodePaymentHeader({
        [HEADER_X_PAYMENT_V1]: b64Json({
          x402Version: 1,
          scheme: 'streaming',
          network: 'base',
          payload: {},
        }),
      }),
    ).toThrow(/scheme/);
  });
});

// ─── 6. PaymentReplayStore (InMemory + DO SqlStorage Adapter) ──────────

describe('PaymentReplayStore (InMemoryReplayStore & SqlStorageReplayStore)', () => {
  test('makeReplayKey normalizes EVM hex case-insensitively and preserves Base58 Sui digest case', () => {
    expect(makeReplayKey('base-tx', '0xAbCdEf')).toBe('base-tx:0xabcdef');
    expect(makeReplayKey('eip3009-nonce', '0xDEADBEEF')).toBe(
      'eip3009-nonce:0xdeadbeef',
    );
    expect(makeReplayKey('sui-digest', 'AbCdEf123')).toBe(
      'sui-digest:AbCdEf123',
    );
    expect(makeReplayKey('sui-digest', 'abcdef123')).not.toBe(
      makeReplayKey('sui-digest', 'AbCdEf123'),
    );
  });

  test('InMemoryReplayStore enforces atomic single-use + TTL expiry + pruning', async () => {
    let nowMs = 1_700_000_000_000;
    const store = new InMemoryReplayStore({ nowFn: () => nowMs });

    const txKey = makeReplayKey('base-tx', '0x' + 'aa'.repeat(32));
    const suiKey = makeReplayKey('sui-digest', '5SuiDigestBase58CaseSensitive');

    expect(await store.has(txKey)).toBe(false);
    expect(
      await store.consume(txKey, {
        network: CAIP2_BASE_MAINNET,
        amount: '9100000',
        expiresAtMs: nowMs + 10_000,
      }),
    ).toBe(true);
    expect(await store.has(txKey)).toBe(true);
    // Replay rejected!
    expect(await store.consume(txKey)).toBe(false);

    // Sui digest with no expiry persists across prune
    expect(
      await store.consume(suiKey, {
        network: CAIP2_SUI_MAINNET,
        amount: '9000000',
      }),
    ).toBe(true);
    expect(await store.consume(suiKey)).toBe(false);

    // Advance past txKey expiry
    nowMs += 10_001;
    expect(await store.pruneExpired()).toBe(1);
    expect(await store.has(txKey)).toBe(false);
    expect(await store.has(suiKey)).toBe(true);
  });

  test('SqlStorageReplayStore enforces atomic replay protection across nonces, Base txHashes, and Sui digests', async () => {
    let nowMs = 1_700_000_000_000;
    const mockSql = new MockDoSqlStorage();
    const store = new SqlStorageReplayStore(mockSql, {
      tableName: 'mint_replays',
      nowFn: () => nowMs,
    });

    const nonceKey = makeReplayKey('eip3009-nonce', '0x' + '12'.repeat(32));
    const baseTxKey = makeReplayKey('base-tx', '0x' + '34'.repeat(32));
    const suiDigestKey = makeReplayKey('sui-digest', '7XyZ99SuiDigest');

    // First consumption succeeds for all three rails
    expect(
      await store.consume(nonceKey, {
        network: CAIP2_BASE_MAINNET,
        payer: '0x1111111111111111111111111111111111111111',
        amount: '9100000',
        expiresAtMs: nowMs + 60_000,
      }),
    ).toBe(true);
    expect(
      await store.consume(baseTxKey, {
        network: CAIP2_BASE_MAINNET,
        amount: '9100000',
      }),
    ).toBe(true);
    expect(
      await store.consume(suiDigestKey, {
        network: CAIP2_SUI_MAINNET,
        amount: '9000000',
      }),
    ).toBe(true);

    // Second consumption (replay!) fails for all three
    expect(await store.consume(nonceKey)).toBe(false);
    expect(await store.consume(baseTxKey)).toBe(false);
    expect(await store.consume(suiDigestKey)).toBe(false);

    const rec = await store.get(nonceKey);
    expect(rec).not.toBeNull();
    expect(rec!.network).toBe(CAIP2_BASE_MAINNET);
    expect(rec!.amount).toBe('9100000');

    // Expiry & pruning
    nowMs += 60_001;
    expect(await store.has(nonceKey)).toBe(false);
    expect(await store.has(baseTxKey)).toBe(true);
    expect(await store.has(suiDigestKey)).toBe(true);
    // Expired key can now be re-inserted cleanly
    expect(await store.consume(nonceKey)).toBe(true);

    // Prune test on a fresh expiring key
    const tempKey = makeReplayKey('base-tx', '0x' + 'ff'.repeat(32));
    expect(await store.consume(tempKey, { expiresAtMs: nowMs + 500 })).toBe(
      true,
    );
    nowMs += 1000;
    expect(await store.pruneExpired()).toBe(1);
    expect(await store.has(tempKey)).toBe(false);
  });

  test('SqlStorageReplayStore rejects unsafe SQL table names', () => {
    const mockSql = new MockDoSqlStorage();
    expect(
      () =>
        new SqlStorageReplayStore(mockSql, {
          tableName: 'replays; DROP TABLE users;--',
        }),
    ).toThrow(/Invalid SQL table name/);
  });
});
