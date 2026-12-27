# Design Notes: Passki Primitives for a Browser-Native Wallet & Leo 402 Payments

**Author:** Brandon Arbuthnot (`arbuthnot-eth` · `brando.passki.eth`)
**Status:** independent engineering notes, not a product proposal. Not affiliated with or endorsed by Brave Software.

**Upstream `brave/brave-core` track record (as of 2026-12-26):**
- **Merged:**
  - [`brave/brave-core#41748`](https://github.com/brave/brave-core/pull/41748) — `[Wallet] Add ENS coin type and address record helpers for EVM networks` (ENSIP-9 / ENSIP-11 / ENSIP-19 / ENSIP-23 C++ encoders & decoders)
  - [`brave/brave-core#42553`](https://github.com/brave/brave-core/pull/42553) — `[Wallet] Implement EIP-3668 CCIP-Read multi-gateway URL fallback` (addresses `brave/brave-browser#24432`)
- **Open & awaiting review:**
  - [`brave/brave-core#41825`](https://github.com/brave/brave-core/pull/41825) — `[Wallet] Add EnsGetAddr for ENS address lookups on EVM networks` (`JsonRpcService::EnsGetAddr` over Mojo)
  - [`brave/brave-core#41826`](https://github.com/brave/brave-core/pull/41826) — `[Wallet] Resolve ENS names for the send network on EVM chains` (Send-screen UI + unsupported-network guard)
- **Draft (not yet compiled or ready for review):**
  - [`brave/brave-core#43005`](https://github.com/brave/brave-core/pull/43005) — `Leo: show a payment error when a BYOM endpoint returns HTTP 402` (addresses [`brave/brave-browser#63173`](https://github.com/brave/brave-browser/issues/63173))
- **Design RFC:**
  - [`brave/brave-browser#62625`](https://github.com/brave/brave-browser/issues/62625) — Native x402 / EIP-3009 stablecoin payment & EIP-5564 stealth checkout utilities (Brave Pay), with C++20 prototype branches

---

## 1. Problems these primitives address

1. **Seed phrases** are the biggest onboarding drop-off for browser wallets.
2. **Static addresses leak**: sharing an address or `.eth` name exposes balance and history to every counterparty.
3. **Chain fragmentation**: separate addresses and gas tokens per chain.
4. **Leo BYOM & HTTP 402 friction**: Brave Search already accepts keyless `$0.005` Base USDC x402 payments and OpenRouter/Stripe accept Tempo MPP, yet Brave Leo's BYOM client (`OAIAPIClient::MapResponseCodeToError`) currently collapses HTTP `402 Payment Required` into a generic `ConnectionIssue`.

## 2. What runs on Passki (mainnet beta, unaudited)

| Primitive | Where | State |
|---|---|---|
| Passkey wallet, ML-DSA-65 (Sui `0x07`) signing from WebAuthn PRF | `src/sui-pq.ts`, `passki/pq` | Live on Sui mainnet |
| One name across chains via ENSv2 CCIP-Read (`0x02cb…e0c5` on `passki.eth`) | `/ens-resolver/*` | Live (ETH, Base, L2s, BTC, SOL, SUI, TRON) |
| ERC-5564 stealth addresses (secp256k1 scheme 1, view tags) | `passki/stealth`, `/api/stealth/roundtrip/:handle` | Live library + round-trip proof |
| Sign in with Passki + RFC 9421 KYA (`@passki/verify`) | `/developers`, `POST /api/auth/verify`, `POST /api/kya/verify` | Live |
| Brave Leo BYOM OpenAI SSE streaming + `$0.50` prepaid pass Bearer auth (`16,000`-byte cap, `/privacy`) | `POST /api/ai/v1/chat/completions`, `src/server/web4-open-models.ts` | Live on `passki.xyz` |
| DeepSeek V4.1 Flash `reasoning_content` + native `tools`/`tool_calls` follow-up preservation | `src/server/web4-open-models.ts`, `src/server/openrouter-suipay.ts` | Live on `passki.xyz` |
| Dual-rail paid AI & 100-call passes: SuiPay MPP + Base Mainnet USDC x402 v2 (`eip155:8453`, zero server keys) | `POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214`, `src/server/base-x402-verify.ts` | Live on `passki.xyz` |
| Keyless Ika 2PC-MPC dWallet payer for **Tempo MPP** + **Base x402** (CLI, SDK, MCP `passki_dwallet_fetch`) | `packages/passki-agent/src/mpp-tempo.ts`, `dwallet-sign.ts` | Live (`passki-agent.mjs`) |
| Selective-disclosure ML-DSA-65 receipt batches (Walrus + Passki anchor) | `POST /api/receipts/batch`, `packages/passki-agent` | Live |
| Multi-login co-recovery (`PasskiAlias` Move + IKA 2PC-MPC) | `contracts/passki-alias` | Move tests pass; not yet published to mainnet |
| x402 Brave Search gateway + stealth sweep planner | `/brave-pay`, `/api/search/brave` | Live |

See [`docs/brave-leo-and-mpp.md`](./docs/brave-leo-and-mpp.md) for copy-pasteable Brave Leo BYOM, Base x402, and Tempo MPP walkthroughs.

## 3. How they map onto Brave Wallet & Brave Leo (phased sketch)

1. **Resolution first (in progress):** `#41748` and `#42553` are merged; landing `#41825` and `#41826` completes native ENSv2 + CCIP-Read multichain EVM resolution in Brave Wallet's Send screen so `*.passki.eth` and any ENSIP-11/19 name resolve out of the box.
2. **Leo HTTP `402 Payment Required` recognition (draft PR):** reported in [`brave/brave-browser#63173`](https://github.com/brave/brave-browser/issues/63173), draft fix in [`brave/brave-core#43005`](https://github.com/brave/brave-core/pull/43005).
   - Today on `brave/brave-core` `master`:
     - `components/ai_chat/core/common/mojom/common.mojom` (`enum APIError`) lacks a `PaymentRequired` variant.
     - `components/ai_chat/core/browser/engine/oai_api_client.cc` (`OAIAPIClient::MapResponseCodeToError`) only maps `401`, `429`, and `529`, so `402` falls through to `mojom::APIError::ConnectionIssue`.
     - `components/ai_chat/core/browser/engine/oblivious_http_api_client.cc` overrides BYOM-only errors to `ConnectionIssue` for Brave-hosted OHTTP models and needs to do the same for `PaymentRequired`.
   - `#43005` adds `mojom::APIError::PaymentRequired`, stops the automatic retry, and shows a BYOM alert saying payment is required (with actions to modify the configuration or retry). Brave-hosted OHTTP models keep `ConnectionIssue`. It includes unit tests for the status mapping, the retry behavior and the OHTTP override.
3. **Browser-native x402 / MPP settlement (Phase 2):** parse `PAYMENT-REQUIRED` (x402 v2) and `WWW-Authenticate: Payment` (MPP) in the browser process, show exact `$` price and origin, enforce per-origin spend caps, and sign EIP-3009 / Tempo `0x76` authorizations from Brave Wallet with user approval.
4. **Private receive:** publish an `eip5564.stealth` meta-address per account and scan announcements with view tags; open questions (outbound funding unlinkability, deterministic key derivation and recovery, scan cost) are listed in the #62625 RFC.

## 4. Verification

- `bun test --timeout 15000`: all unit, integration, BYOM SSE, Base x402 v2, and Tempo MPP (`ox/tempo` + IETF vector) suites pass + `bun run check-no-private-keys`
- `cd contracts/passki-alias && sui move test`: 6 pass
- Live verification after deploy: `node scripts/verify-leo-402-demo.mjs --require-base` and `node passki-agent.mjs doctor` (see also [`docs/PRESENTATION_AUDIT.md`](./docs/PRESENTATION_AUDIT.md))
