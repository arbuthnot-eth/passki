/**
 * Mint HTTP routes — Gholdengo Make It Rain + Power Gem + Gold Rush (x402 v2).
 *
 * Routes:
 *   GET  /api/mint/health                   — component health
 *   GET  /api/mint/x402-spec                — dual-rail x402 v2 capability discovery
 *   GET  /api/mint/quote/:name              — Make It Rain (live pricing)
 *   GET  /api/mint/quote/:name?years=N
 *   GET  /api/mint/quote/:name?paid_usdc=N  — adds funded_percent
 *   POST /api/mint/register/:name           — x402 v2 dual-rail paywall
 *                                             (Base EIP-3009 + optional EIP-5564 stealth `payTo`
 *                                              AND Sui mainnet gas-sponsored USDC, plus v1 X-PAYMENT fallback)
 *
 * Settlement model: buyer's own wallet (or IKA 2PC-MPC dWallet) submits the
 * payment tx. Our server NEVER holds a raw EVM private key — First Commandment
 * is unconditional. Replay protection is enforced atomically via PasskiX402Hub
 * Durable Object SQLite (`SqlStorageReplayStore`).
 */

import { Hono } from 'hono';
import { quoteMint, PaidMintPausedError } from './pricing.js';
import { ULTRON_EVM_RECEIVER } from './x402-paywall.js';
import {
  BASE_USDC_ADDRESS,
  CAIP2_BASE_MAINNET,
  CAIP2_SUI_MAINNET,
  EIP5564_SCHEME_ID_SECP256K1,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  SUI_USDC_COIN_TYPE,
  X402_V2_VERSION,
  buildX402V2Challenge,
  decodePaymentHeader,
  encodePaymentResponse,
  makeReplayKey,
  verifyBaseEip3009Payment,
  type PaymentReplayStore,
} from './x402-v2-stealth.js';
import { registerFromUltronPool } from './register.js';
import { settleViaIka } from './ika-settle.js';
import type { PasskiX402Hub } from '../agents/passki-x402-hub.js';
import { handleSuiJsonRpc } from '../sui-jsonrpc-shim.js';

function createHubReplayStore(
  ns: DurableObjectNamespace<PasskiX402Hub>,
  shardName = 'x402-global',
): PaymentReplayStore {
  const stub = ns.get(ns.idFromName(shardName));
  return {
    has: (key) => stub.replayHas(key),
    get: (key) => stub.replayGet(key),
    consume: (key, metadata) => stub.replayConsume(key, metadata),
    pruneExpired: () => stub.replayPrune(),
  };
}

interface MintRoutesEnv {
  ULTRON_PRIVATE_KEY?: string;
  SHADE_KEEPER_PRIVATE_KEY?: string;
  UltronSigningAgent: DurableObjectNamespace;
  PASSKI_X402_HUB?: DurableObjectNamespace<PasskiX402Hub>;
  ULTRON_STEALTH_META_ADDRESS?: string;
  ULTRON_SUI_RECEIVER?: string;
  BASE_RPC_URL?: string;
  // No MINT_GAS_RELAY_PRIVATE_KEY here. Ever.
}

const DEFAULT_ULTRON_SUI_RECEIVER =
  '0x3db42086e9271787046859d60af7933fa7ea70148df37c9fd693195533eabb57';

const app = new Hono<{ Bindings: MintRoutesEnv }>();

app.get('/health', (c) =>
  c.json({ status: 'ok', component: 'mint', x402Version: X402_V2_VERSION }),
);

app.get('/x402-spec', (c) =>
  c.json({
    paused: true, // see PaidMintPausedError
    x402Version: X402_V2_VERSION,
    v1FallbackSupported: true,
    stealthSchemeId: EIP5564_SCHEME_ID_SECP256K1,
    stealthEnabled: Boolean(c.env.ULTRON_STEALTH_META_ADDRESS),
    rails: [
      {
        network: CAIP2_BASE_MAINNET,
        asset: BASE_USDC_ADDRESS,
        scheme: 'exact',
        eip3009: true,
        stealthCapable: Boolean(c.env.ULTRON_STEALTH_META_ADDRESS),
      },
      {
        network: CAIP2_SUI_MAINNET,
        asset: SUI_USDC_COIN_TYPE,
        scheme: 'exact',
        gasSponsored: true,
        feeBps: 0,
        passkeySip9: true,
      },
    ],
  }),
);

// ─── Make It Rain — live quote ─────────────────────────────────────────

app.get('/quote/:name', async (c) => {
  const rawName = c.req.param('name') || '';
  const bareName = rawName.replace(/\.sui$/i, '').toLowerCase();
  const yearsParam = c.req.query('years');
  const years = yearsParam ? parseInt(yearsParam, 10) : 1;

  const paidParam = c.req.query('paid_usdc');
  let paidUsdcBaseUnits: bigint | null = null;
  if (paidParam) {
    try {
      paidUsdcBaseUnits = BigInt(paidParam);
      if (paidUsdcBaseUnits < 0n) throw new Error('negative');
    } catch {
      return c.json({ error: 'paid_usdc must be a non-negative integer (USDC base units)' }, 400);
    }
  }

  try {
    const quote = await quoteMint(bareName, years, paidUsdcBaseUnits);
    return c.json(quote, 200);
  } catch (e) {
    return c.json(
      {
        error: e instanceof Error ? e.message : String(e),
        name: bareName,
        years,
      },
      e instanceof PaidMintPausedError ? 503 : 400,
    );
  }
});

// ─── Power Gem + Gold Rush — x402 v2 dual-rail paywall ─────────────────

function buildMintChallenge(
  env: MintRoutesEnv,
  quote: Awaited<ReturnType<typeof quoteMint>>,
  resourceUrl: string,
  error?: string,
) {
  const suiPayTo = env.ULTRON_SUI_RECEIVER || DEFAULT_ULTRON_SUI_RECEIVER;
  return buildX402V2Challenge({
    resourceUrl,
    description: `Mint ${quote.name}.sui (${quote.years}y) — total ${quote.display.total}, minimum required ${quote.display.minimum_required}`,
    amountUsdc: quote.total_usdc,
    error,
    base: env.ULTRON_STEALTH_META_ADDRESS
      ? { stealthMetaAddress: env.ULTRON_STEALTH_META_ADDRESS }
      : { payTo: ULTRON_EVM_RECEIVER },
    sui: { payTo: suiPayTo },
  });
}

app.post('/register/:name', async (c) => {
  const rawName = c.req.param('name') || '';
  const bareName = rawName.replace(/\.sui$/i, '').toLowerCase();
  const yearsParam = c.req.query('years');
  const years = yearsParam ? parseInt(yearsParam, 10) : 1;

  let quote;
  try {
    quote = await quoteMint(bareName, years);
  } catch (e) {
    // Someone who already paid and retries: keep what they sent so the payment can be traced.
    const proof = c.req.header('PAYMENT-SIGNATURE') || c.req.header('X-PAYMENT');
    if (e instanceof PaidMintPausedError && proof) {
      console.warn('[mint] paid retry while paused', JSON.stringify({ name: bareName, baseTx: c.req.header('X-PAYMENT-TX-HASH') ?? null, proof: proof.slice(0, 2000) }));
    }
    return c.json(
      { error: e instanceof Error ? e.message : String(e), name: bareName, years },
      e instanceof PaidMintPausedError ? 503 : 400,
    );
  }

  const resourceUrl = `${new URL(c.req.url).origin}/api/mint/register/${bareName}`;

  let decoded;
  try {
    decoded = decodePaymentHeader(c.req.raw.headers);
  } catch (e) {
    const challenge = buildMintChallenge(
      c.env,
      quote,
      resourceUrl,
      e instanceof Error ? `invalid payment header: ${e.message}` : 'invalid payment header',
    );
    c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
    return c.json(challenge.body, 402);
  }

  if (!decoded) {
    const challenge = buildMintChallenge(
      c.env,
      quote,
      resourceUrl,
      'PAYMENT-SIGNATURE (x402 v2) or X-PAYMENT (x402 v1) header required',
    );
    c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
    return c.json(challenge.body, 402);
  }

  const suiTarget = c.req.query('sui_target') || c.req.header('X-SUI-TARGET');
  if (!suiTarget) {
    return c.json(
      { error: 'sui_target query param or X-SUI-TARGET header required' },
      400,
    );
  }

  const replayStore: PaymentReplayStore | undefined = c.env.PASSKI_X402_HUB
    ? createHubReplayStore(c.env.PASSKI_X402_HUB)
    : undefined;

  // ── Rail 1: Sui mainnet gas-sponsored USDC (x402 v2 `sui:mainnet`) ──
  if (decoded.network === CAIP2_SUI_MAINNET) {
    const suiPayTo = (c.env.ULTRON_SUI_RECEIVER || DEFAULT_ULTRON_SUI_RECEIVER).toLowerCase();
    const p = decoded.payload;
    if (p.recipient.toLowerCase() !== suiPayTo) {
      const challenge = buildMintChallenge(c.env, quote, resourceUrl, 'Sui payment recipient mismatch');
      c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
      return c.json(challenge.body, 402);
    }
    if (p.coinType !== SUI_USDC_COIN_TYPE) {
      const challenge = buildMintChallenge(c.env, quote, resourceUrl, 'Sui payment asset must be native USDC');
      c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
      return c.json(challenge.body, 402);
    }
    if (BigInt(p.amount) < BigInt(quote.total_usdc)) {
      const challenge = buildMintChallenge(c.env, quote, resourceUrl, 'Sui USDC payment underfunds quote');
      c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
      return c.json(challenge.body, 402);
    }
    if (!p.digest) {
      return c.json({ error: 'Sui payment payload requires confirmed transaction digest' }, 400);
    }

    // Verify Sui transaction succeeded on-chain via gRPC/GraphQL shim.
    try {
      const txBlock = (await handleSuiJsonRpc('sui_getTransactionBlock', [
        p.digest,
        { showEffects: true },
      ])) as { effects?: { status?: { status?: string } } } | null;
      if (txBlock?.effects?.status?.status !== 'success') {
        throw new Error('Sui payment transaction not confirmed as success');
      }
    } catch (e) {
      const challenge = buildMintChallenge(
        c.env,
        quote,
        resourceUrl,
        e instanceof Error ? e.message : 'Sui payment verification failed',
      );
      c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
      return c.json(challenge.body, 402);
    }

    // Atomic single-use replay consumption for Sui digest.
    if (replayStore) {
      const key = makeReplayKey('sui-digest', p.digest);
      const consumed = await replayStore.consume(key, {
        network: CAIP2_SUI_MAINNET,
        payer: p.sender,
        payTo: suiPayTo,
        amount: p.amount,
      });
      if (!consumed) {
        const challenge = buildMintChallenge(
          c.env,
          quote,
          resourceUrl,
          `Sui payment digest already used (replay detected): ${p.digest}`,
        );
        c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
        return c.json(challenge.body, 402);
      }
    }

    try {
      const registration = await registerFromUltronPool({
        env: c.env,
        bareName,
        years,
        target: suiTarget,
      });
      const receiptHeader = encodePaymentResponse({
        success: true,
        network: CAIP2_SUI_MAINNET,
        transaction: p.digest,
        payer: p.sender,
        payTo: suiPayTo,
        amount: p.amount,
        gasSponsored: true,
        settledAt: Math.floor(Date.now() / 1000),
      });
      c.header(HEADER_PAYMENT_RESPONSE, receiptHeader);
      return c.json(
        {
          ok: true,
          stage: 'registered',
          x402Version: X402_V2_VERSION,
          name: registration.domain,
          years: registration.years,
          target: registration.target,
          registration: {
            digest: registration.digest,
            nft_id: registration.nft_id,
          },
          payment: {
            network: CAIP2_SUI_MAINNET,
            buyer: p.sender,
            amount_usdc: p.amount,
            sui_digest: p.digest,
            settled_via: 'sui-gas-sponsored-usdc',
          },
        },
        200,
      );
    } catch (e) {
      return c.json(
        { ok: false, stage: 'verified_register_failed', error: e instanceof Error ? e.message : String(e) },
        500,
      );
    }
  }

  // ── Rail 2: Base mainnet EIP-3009 USDC (x402 v2 or v1 X-PAYMENT) ────
  const expectedPayTo = (c.req.header('X-PAYMENT-STEALTH-PAYTO') || ULTRON_EVM_RECEIVER) as `0x${string}`;
  let verified;
  try {
    verified = await verifyBaseEip3009Payment(decoded, {
      payTo: expectedPayTo,
      minAmount: BigInt(quote.total_usdc),
      replayStore,
    });
  } catch (e) {
    const challenge = buildMintChallenge(
      c.env,
      quote,
      resourceUrl,
      e instanceof Error ? `payment verification failed: ${e.message}` : 'payment verification failed',
    );
    c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
    return c.json(challenge.body, 402);
  }

  const mode = (c.req.header('X-PAYMENT-MODE') || 'browser').toLowerCase();
  let baseTxHash: string | null = null;

  if (mode === 'ika') {
    try {
      const settled = await settleViaIka(
        c.env,
        {
          buyer: verified.buyer,
          amount_usdc: verified.amountUsdc,
          nonce: verified.nonce,
          validAfter: verified.validAfter,
          validBefore: verified.validBefore,
        },
        verified.signature,
      );
      baseTxHash = settled.base_tx_hash;
    } catch (e) {
      return c.json(
        { ok: false, stage: 'ika_settle_failed', error: e instanceof Error ? e.message : String(e) },
        500,
      );
    }
  } else {
    baseTxHash = c.req.header('X-PAYMENT-TX-HASH') || null;
    if (!baseTxHash) {
      return c.json(
        {
          error:
            'X-PAYMENT-TX-HASH required in browser mode (the Base tx your wallet just submitted), or set X-PAYMENT-MODE: ika to have ultron settle via its IKA dWallet',
        },
        400,
      );
    }
    if (replayStore) {
      const txKey = makeReplayKey('base-tx', baseTxHash);
      const consumed = await replayStore.consume(txKey, {
        network: CAIP2_BASE_MAINNET,
        payer: verified.buyer,
        payTo: verified.payTo,
        amount: verified.amountUsdc.toString(),
      });
      if (!consumed) {
        const challenge = buildMintChallenge(
          c.env,
          quote,
          resourceUrl,
          `Base tx hash already used (replay detected): ${baseTxHash}`,
        );
        c.header(HEADER_PAYMENT_REQUIRED, challenge.headers[HEADER_PAYMENT_REQUIRED]);
        return c.json(challenge.body, 402);
      }
    }
  }

  try {
    const registration = await registerFromUltronPool({
      env: c.env,
      bareName,
      years,
      target: suiTarget,
    });
    const receiptHeader = encodePaymentResponse({
      success: true,
      network: CAIP2_BASE_MAINNET,
      transaction: baseTxHash,
      payer: verified.buyer,
      payTo: verified.payTo,
      amount: verified.amountUsdc.toString(),
      settledAt: Math.floor(Date.now() / 1000),
    });
    c.header(HEADER_PAYMENT_RESPONSE, receiptHeader);
    return c.json(
      {
        ok: true,
        stage: 'registered',
        x402Version: decoded.x402Version,
        name: registration.domain,
        years: registration.years,
        target: registration.target,
        registration: {
          digest: registration.digest,
          nft_id: registration.nft_id,
        },
        payment: {
          network: CAIP2_BASE_MAINNET,
          buyer: verified.buyer,
          payTo: verified.payTo,
          amount_usdc: verified.amountUsdc.toString(),
          base_tx_hash: baseTxHash,
          settled_via: mode === 'ika' ? 'ika-dwallet-secp256k1' : 'browser-wallet',
        },
      },
      200,
    );
  } catch (e) {
    return c.json(
      { ok: false, stage: 'verified_register_failed', error: e instanceof Error ? e.message : String(e) },
      500,
    );
  }
});

export default app;
