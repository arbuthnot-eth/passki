# Design Notes: Passki Primitives for a Browser-Native Wallet & Leo 402 Payments

**Author:** Brandon Arbuthnot (`arbuthnot-eth` · `brando.passki.eth`)
**Status:** independent engineering notes, not a product proposal. Not affiliated with or endorsed by Brave Software.

**Related upstream work:**
- `brave/brave-core` multichain ENS resolution: #41748 (ENSIP-9/11/19/23 encoders), #41825 (`JsonRpcService::EnsGetAddr` over Mojo), #41826 (Send-screen UI), #42553 (EIP-3668 CCIP-Read multi-gateway fallback, addresses brave-browser#24432)
- Brave Pay RFCs tracked in `brave/brave-browser#62625`: x402 / EIP-3009 payment core and EIP-5564 stealth checkout, each with a C++20 prototype branch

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
| Brave Leo BYOM OpenAI SSE streaming + `$0.50` prepaid pass Bearer auth (`16,000`-byte cap, `/privacy`) | `POST /api/ai/v1/chat/completions`, `src/server/web4-open-models.ts` | Ready on `feat/leo-byom-streaming-pass` (PR #299) |
| Dual-rail paid AI & 100-call passes: SuiPay MPP + Base Mainnet USDC x402 v2 (`eip155:8453`, zero server keys) | `POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214`, `src/server/base-x402-verify.ts` | Ready on `feat/leo-byom-streaming-pass` (PR #299) |
| Keyless Ika 2PC-MPC dWallet payer for **Tempo MPP** + **Base x402** (CLI, SDK, MCP `passki_dwallet_fetch`) | `packages/passki-agent/src/mpp-tempo.ts`, `dwallet-sign.ts` | Ready on `feat/leo-byom-streaming-pass` (PR #299) |
| Selective-disclosure ML-DSA-65 receipt batches (Walrus + Passki anchor) | `POST /api/receipts/batch`, `packages/passki-agent` | Live |
| Multi-login co-recovery (`PasskiAlias` Move + IKA 2PC-MPC) | `contracts/passki-alias` | Move tests pass; not yet published to mainnet |
| x402 Brave Search gateway + stealth sweep planner | `/brave-pay`, `/api/search/brave` | Live |

See [`docs/brave-leo-and-mpp.md`](./docs/brave-leo-and-mpp.md) for copy-pasteable Brave Leo BYOM, Base x402, and Tempo MPP walkthroughs.

## 3. How they map onto Brave Wallet & Brave Leo (phased sketch)

1. **Resolution first:** land the open ENS PRs above (#41825, #41826, #42553) so any ENSv2 multichain name (including `*.passki.eth`) resolves natively in the Send screen.
2. **Leo HTTP `402 Payment Required` recognition (small C++ PR):**
   - Today in `brave/brave-core`:
     - `components/ai_chat/core/common/mojom/common.mojom` (`enum APIError`) lacks a `PaymentRequired` variant.
     - `components/ai_chat/core/browser/engine/oai_api_client.cc` (`OAIAPIClient::MapResponseCodeToError`) only maps `401`, `429`, and `529`, so `402` falls through to `mojom::APIError::ConnectionIssue`.
     - `components/ai_chat/core/browser/engine/oblivious_http_api_client.cc` overrides BYOM-only errors to `ConnectionIssue` for Brave-hosted OHTTP models and should do the same for `PaymentRequired`.
   - Adding `mojom::APIError::PaymentRequired` + a clear BYOM alert lets Leo tell the user payment is required (with actions to update configuration/API key or retry) instead of reporting a broken connection.
3. **Browser-native x402 / MPP settlement (Phase 2):** parse `PAYMENT-REQUIRED` (x402 v2) and `WWW-Authenticate: Payment` (MPP) in the browser process, show exact `$` price and origin, enforce per-origin spend caps, and sign EIP-3009 / Tempo `0x76` authorizations from Brave Wallet with user approval.
4. **Private receive:** publish an `eip5564.stealth` meta-address per account and scan announcements with view tags; open questions (outbound funding unlinkability, deterministic key derivation and recovery, scan cost) are listed in the #62625 RFC.

## 4. Verification

- `bun test --timeout 15000`: 1,656 pass / 0 fail across 179 files (8,132 assertions; includes 337 `@passki/agent` tests with Tempo `0x76` `ox/tempo` deserialization & IETF attribution memo vectors) + `bun run check-no-private-keys`
- `cd contracts/passki-alias && sui move test`: 6 pass
- Live checks: `node passki-agent.mjs doctor` and [`docs/PRESENTATION_AUDIT.md`](./docs/PRESENTATION_AUDIT.md)
