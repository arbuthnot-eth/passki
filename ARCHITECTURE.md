# Passki — Technical Architecture

> **Owner / Author:** Brandon Scott Arbuthnot (`arbuthnot-eth`, Imbibed.solutions LLC)
> **License:** MIT · **Status:** mainnet beta, unaudited · independent project, not affiliated with Cloudflare, Stripe, Coinbase, Mysten Labs, Brave, or ENS Labs
> **Live Production:** https://passki.xyz · **Developers:** https://passki.xyz/developers · **Capabilities:** https://passki.xyz/api/capabilities.json

---

## 1. Executive Summary

Passki is a vertically integrated **post-quantum agent identity, HTTP 402 commerce, and zero-seed-phrase multichain wallet protocol** running on **Cloudflare Workers + Durable Objects**, **Sui Mainnet**, **Base Mainnet**, and **Ethereum Mainnet**.

It unifies five production subsystems:

1. **Know Your Agent (KYA) & Web Bot Auth (`src/server/kya-gate.ts`, `src/server/ai-boundary-kya.ts`, `packages/passki-verify`):**
   - Verifies **RFC 9421 HTTP Message Signatures** from both Passki post-quantum **NIST FIPS 204 ML-DSA-65** agents (`tag="passki-kya-v1"`) and standard IETF **Web Bot Auth** (`draft-ietf-webbotauth-httpsig-protocol-01`) agents.
   - Enforces single-use nonce replay protection, cross-origin binding, passkey human-approval verification (`/api/agent-human/agent/:name`), and risk-scored autonomous `$` spend thresholds (`allow` / `step_up` / `challenge` / `deny`).
   - Packaged as a zero-dependency drop-in verifier (`@passki/verify`, `passki.xyz/passki-verify.mjs`) for Cloudflare Workers, Hono, and Express.

2. **Multi-Rail HTTP 402 Agentic Commerce (`src/suipay.ts`, `src/server/suipay-verify.ts`, `src/server/openrouter-suipay.ts`, `packages/passki-agent`):**
   - **SuiPay MPP (Sui Agent Payments Mainnet):** Budget-capped delegate grants and direct settlement in Sui mainnet USDC, with **app-scoped ML-DSA-65 stealth addresses** and **Passki-sponsored `$0`-SUI gas** (`POST /api/sponsor-gas`).
   - **Paid AI Inference & Prepaid Call Passes:** Live `POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214` (`$0.005` USDC/call, `$0.004` for agents with a verified KYA identity, on Cloudflare Workers AI with OpenRouter fallback, plus `$0.50` 100-call prepaid passes via `GET .../pass` and `POST .../pass/:hash` in `src/server/call-passes.ts`) and crash-safe payment retry tracking (`src/server/payment-tries.ts`).
   - **Cross-Chain x402 v2:** Sui USDC/SUI and Base Mainnet EIP-3009 USDC signed via **IKA 2PC-MPC secp256k1 dWallets** (zero local EVM private keys).

3. **Selective-Disclosure Post-Quantum Audit Trail (`src/server/receipt-batch-anchor.ts`, `packages/passki-agent/src/stealth-receipt-anchor.ts`, `packages/passki-agent/src/receipt-log.ts`):**
   - Agents sign payment receipts with ML-DSA-65, append them to a crash-safe multi-machine receipt log, and flush Merkle-rooted batches to **Walrus** and/or `POST /api/receipts/batch` (persisted in `PasskiX402Hub`).
   - Stealth batches verify publicly at `GET /api/receipts/batch/:batchId` (`verified: true`) without revealing the owning palias; a salted SHA-256 `paliasCommitment` enables selective auditor disclosure.

4. **Cloudflare Code-Mode MCP (`src/server/capabilities.ts`, `src/server/mcp.ts`):**
   - Exposes the entire 24-capability Passki stack through two compact MCP tools (`passki_search_capabilities`, `passki_execute_capability`) over hosted Streamable HTTP (`POST /mcp`) and `passki-agent` stdio MCP (`packages/passki-agent/src/mcp.ts`), with an explicit read-only allowlist, strict SSRF guard, and in-process `selfFetch`.

4b. **Verified-human retention receipts (`src/server/shows-retention.ts`, `/shows`):**
   - Creators register ordered series. Passkey viewers attest a watch past 70%. One palias counts once per episode. Public leaderboard ranks by the Wilson lower bound of episode-to-episode returns. Creators sign ML-DSA-65 stats receipts that can be mirrored to Walrus. Optional paid episode unlock reuses the creator-license x402/SuiPay flow.

5. **Key-Decoupled Multichain Custody & ENSv2 CCIP-Read (`src/sui-pq.ts`, `contracts/passki-alias`, `src/stealth-eip5564.ts`, `src/server/ens-resolver.ts`):**
   - WebAuthn PRF → deterministic ML-DSA-65 (`0x07`, Sui Protocol 145) passkeys + WaaP 2PC-MPC social recovery + IKA `DWalletCap` custody so keys rotate without changing public ETH, Base, SOL, BTC, SUI, or TRON addresses.
   - Live Ethereum Mainnet ENSv2 CCIP-Read gateway (`0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5`) serving 8 chains, `eip5564.stealth`, and `passki.pq` records at `$0` user gas.

---

## 2. System Topology

```mermaid
flowchart TB
  subgraph Clients["AI Agents & Human Clients"]
    AGENT["AI Agent (@passki/agent · Web Bot Auth)\nML-DSA-65 / Stealth HKDF / RFC 9421"]
    SITE["Third-Party Site / Worker\n(@passki/verify · login.js)"]
    BROWSER["Browser / Phone\nWebAuthn PRF ML-DSA-65 · WaaP · ERC-5564"]
  end

  subgraph Edge["Cloudflare Workers Edge (passki.xyz)"]
    API["Hono Edge Router\n(src/server/index.ts)"]
    KYA["RFC 9421 KYA & Web Bot Auth Gate\n(kya-gate.ts · ai-boundary-kya.ts)"]
    MCP["Code-Mode MCP Server (/mcp)\n24-Capability Search + SSRF-Guarded Execute"]
    AI["Paid AI Gateway\nCloudflare Workers AI + OpenRouter Fallback"]
    HUB["Durable Objects (SQLite)\nPasskiX402Hub · PasskiLicenseLedger\nSponsorQuota · WeavileScannerAgent"]
  end

  subgraph Settlement["Mainnet Settlement & Storage"]
    SUI["Sui Mainnet\nSuiPay MPP · $0-Gas Sponsored USDC\nML-DSA-65 (0x07) · IKA 2PC-MPC · SuiNS"]
    BASE["Base Mainnet\nx402 v2 EIP-3009 USDC (IKA dWallet)"]
    ETH["Ethereum Mainnet\nOffchainResolver 0x02cb…e0c5 (ERC-3668)"]
    WALRUS["Walrus + Seal\nBatched PQ Receipts · Agent Memory · Encrypted Comms"]
  end

  AGENT -->|"RFC 9421 + HTTP 402"| KYA
  SITE -->|"POST /api/kya/verify"| KYA
  BROWSER --> API
  KYA --> API
  API --> MCP
  API --> AI
  API --> HUB
  API <--> SUI
  API <--> BASE
  ETH <-->|"CCIP-Read /ens-resolver/*"| API
  API <--> WALRUS
```

---

## 3. Verified Live Production & Mainnet Inventory

| Component | Identifier / Endpoint | Verification Status |
|---|---|---|
| **KYA & Web Bot Auth Verifier** | `POST /api/kya/verify` · `GET /api/kya/jwks/:name` · `packages/passki-verify` | Live on `passki.xyz`; checks Passki ML-DSA-65 + IETF Web Bot Auth + passkey human approval |
| **Paid AI over SuiPay MPP** | `POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214` (`GET .../pass`, `POST .../pass/:hash`) | Live on `passki.xyz`; `$0.005` USDC/call (`$0.004` for verified KYA agents) or `$0.50` 100-call pass, fail-closed SuiPay verification |
| **Cloudflare Code-Mode MCP** | `GET /api/capabilities.json` · `POST /mcp` | Live; 24 capabilities, SSRF-guarded read execution, in-process `selfFetch` |
| **Verified-human retention** | `GET /shows` · `GET /api/shows/leaderboard` · `GET /api/shows/:id/stats` | Passkey-attested views; Wilson-ranked episode-2 returns; signed stats receipts |
| **Passkey-signed spend mandates** | `GET /mandates` · `GET /api/mandates/agent/:agent` · `POST /api/mandates/check` | Owner passkey signs daily/total caps, payees, categories, and expiry; signed agents get 403 outside the mandate |
| **Anchored Stealth PQ Receipts** | `POST /api/receipts/batch` · `GET /api/receipts/batch/:batchId` | Live on `passki.xyz`; mainnet proof `rb-20261221T082950Z-a319693503cbb37c` (`verified: true`) |
| **SuiPay Sponsored Gas Policy** | `POST /api/sponsor-gas` · SuiPay pkg `0x7a7f4273…87e90e` | Live; co-signs delegate USDC settlements for `$0`-SUI stealth ML-DSA-65 addresses |
| **Ethereum Mainnet ENSv2 Resolver** | `0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5` (`passki.eth`) | Live on Mainnet; verified via `viem` UniversalResolver (8 chains, `eip5564.stealth`, `passki.pq`) |
| **Sign in with Passki** | https://passki.xyz/developers · `POST /api/auth/verify` | Live drop-in `login.js` + alias-aware verification (`postQuantum` flag) |
| **Sui Move Custody Contract** | `contracts/passki-alias/sources/alias.move` | 38 Move unit tests (`alias_tests`, `heir_tests`, `agent_vault_tests`) |

---

## 4. Security & Zero-Server-Key Threat Model

| Surface | Invariant / Guardrail |
|---|---|
| **Private Keys** | **Zero user or agent private keys are ever stored on Passki's Cloudflare backends.** Passkey ML-DSA-65 derives locally via WebAuthn PRF; agent keys stay local (`0600`); cross-chain custody uses IKA 2PC-MPC. `scripts/check-no-private-keys.mjs` runs on every build and CI. |
| **RFC 9421 & Web Bot Auth** | `@passki/verify` requires explicit `origin` binding, forwards only a fixed allowlist of signature headers to Passki, enforces single-use nonce consumption for Passki agents, and flags reusable Web Bot Auth signatures (`reusable: true`, blocked under `strict: true`). |
| **SuiPay & x402 Settlement** | Fail-closed on-chain GraphQL verification: finalized status, freshness window, exact SuiPay package/event/recipient/challenge-hash binding, balance-change verification, and atomic single-claim replay protection inside Durable Objects. |
| **Code-Mode MCP SSRF Guard** | `passki_execute_capability` executes only allowlisted read-only `GET` endpoints on `passki.xyz`, rejects arbitrary hosts/schemes/ports/path traversal, disables redirects (`redirect: 'manual'`), and routes hosted `/mcp` through in-process `selfFetch`. |
| **Gas Sponsorship Abuse Control** | `/api/sponsor-gas` inspects raw PTB bytecode (property-fuzzed in CI), pins the SuiPay mainnet package and shared objects, verifies no sponsor-owned inputs, and enforces per-IP, per-sender, and global daily quotas inside `SponsorQuota` DO. |
| **Post-Quantum Signatures** | Wire-compatible with Sui Mainnet Protocol 145 (`0x07`): 1,952-byte pubkey, 3,309-byte hedged signature, 5,262-byte serialized payload verified via `@noble/post-quantum/ml-dsa`. |
| **Edge Security Headers** | HSTS, strict `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Permissions-Policy: clipboard-read=()`. |

---

## 5. Automated Verification Suite

- **TypeScript Unit, Integration & Fuzz Suite:** `bun test` — **1,592 pass / 0 fail** across **170 test files** (7,724 assertions, verified 2026-12-21) covering RFC 9421 KYA, Web Bot Auth, `@passki/verify`, SuiPay MPP & sponsored settlement, stealth receipts & multi-machine crash-safe logs, paid AI passes, Code-Mode MCP SSRF guards, IKA dWallet x402 signing, ML-DSA-65, ERC-5564 stealth, and ENSv2 CCIP-Read.
- **Sui Move Contract Tests:** `cd contracts/passki-alias && sui move test` — **38 Move tests** across `alias_tests.move`, `heir_tests.move`, and `agent_vault_tests.move`.
- **Build & Supply Chain:** `bun run build` runs `check-no-private-keys.mjs`, browser/embed/agent/verify bundles, WASM assets, and cache-buster versioning; GitHub Actions runs `bun audit --audit-level=critical`, CodeQL, and OpenSSF Scorecard.
