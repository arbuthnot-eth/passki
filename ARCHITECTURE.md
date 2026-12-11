# Passki — Technical Architecture & Due-Diligence Specification

> **Owner / Author:** Brandon Scott Arbuthnot (`arbuthnot-eth`, Imbibed.solutions LLC)
> **License & IP Provenance:** Clean single-author MIT repository — zero proprietary third-party encumbrances.
> **Live Production:** https://passki.xyz · **Interactive Technical Workbench:** https://passki.xyz/brave

---

## 1. Executive Summary

Passki is a vertically integrated, **zero-seed-phrase, post-quantum, privacy-first multichain wallet & universal identity protocol** running live on **Ethereum Mainnet**, **Sui Mainnet**, and **Cloudflare Workers (20 SQLite Durable Objects)**.

It unifies five production subsystems that typically exist as separate companies:
1. **Post-Quantum WebAuthn Passkeys (`src/sui-pq.ts`):** Deterministic NIST FIPS 204 **ML-DSA-65 (`0x07`, Sui Protocol 145)** key derivation, signing, and verification from browser WebAuthn PRF (Brave, Safari, Chrome, Samsung Pass).
2. **Key-Decoupled Multi-Login Custody (`contracts/passki-alias` + IKA 2PC-MPC):** Shared Sui Move capability (`PasskiAlias`) + Mysten Seal `seal_approve` + Clock-enforced 24h AI agent spend caps — letting hardware passkeys and social logins (WaaP) co-recover one wallet and rotate keys **without changing public ETH, Base, SOL, BTC, SUI, or TRON addresses**.
3. **Live Ethereum Mainnet ENSv2 CCIP-Read Gateway (`0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5`):** Multi-tenant ENSIP-9/10/11/19 resolver serving 8 chains + live `eip5564.stealth` (`st:eth:0x…`) and per-name `passki.pq` (`ml-dsa-65:<sui address>`, owner-signed + PQ proof-of-possession via `/api/ens/pq-bind`) text records at `$0` user gas.
4. **Privacy-by-Default Financial & Inbox Layer (`src/stealth-eip5564.ts`, `src/server/agents/email-paywall.ts`):** Pure ERC-5564 secp256k1 stealth addresses with O(1) 1-byte `viewTag` scanning, Seal 2-of-3 threshold encryption on Walrus, and Cloudflare Email Routing x402 refundable anti-spam bonds (`<handle>@passki.xyz`).
5. **Closed-Loop Real-World Commerce & Web4 AI Agents (`cryptorefills-ens.ts`, `brave-search-x402.ts`, `packages/passki-mcp`):** Live 10,500-brand CryptoRefills checkout (`/spend`), zero-KYC Peer zkTLS (Cash App / Venmo / Zelle), gas-sponsored `$0` Sui USDC, and stdio/HTTP MCP tooling (`/llms.txt`, `@passki/mcp`).

---

## 2. System Topology

```mermaid
flowchart TB
  subgraph Client["Browser / Phone / Web4 AI Agent"]
    PK["WebAuthn PRF Passkey\n(ML-DSA-65 · 0x07)"]
    WAAP["WaaP Social / Email / Phone\n(2PC-MPC OPRF)"]
    STEALTH["ERC-5564 Client Stealth\n(passki/stealth)"]
    MCP["AI Agent / MCP Client\n(@passki/mcp · llms.txt)"]
  end

  subgraph Edge["Cloudflare Workers Edge (passki.xyz)"]
    API["Hono Edge Router\n(src/server/index.ts)"]
    HUB["PasskiX402Hub DO (SQLite)\nENS · Alias · Escrow · Inbox · TV"]
    QUOTA["SponsorQuota & SponsorAgent DO\nPTB Policy + Rate Limits"]
    SCAN["WeavileScanner & Assurance DO\nStealth Watchers"]
    EMAIL["Cloudflare Email Routing\n(*@passki.xyz x402 Bonds)"]
  end

  subgraph Chains["Mainnet Settlement & External Rails"]
    ETH["Ethereum Mainnet\nOffchainResolver 0x02cb…e0c5\n(ERC-3668 CCIP-Read)"]
    SUI["Sui Mainnet\n$0-Gas Sponsored USDC · SuiNS\nPasskiAlias Move · Seal · Walrus · IKA"]
    FIAT["Real-World Rails\nCryptoRefills (10,500+ Brands)\nPeer zkTLS (Cash App/Venmo)\nCoinbase CDP (Apple/Google Pay)"]
  end

  PK --> API
  WAAP --> API
  STEALTH --> API
  MCP --> API
  API --> HUB
  API --> QUOTA
  API --> SCAN
  EMAIL --> HUB
  ETH <-->|"CCIP-Read /ens-resolver/*"| API
  API <--> SUI
  API <--> FIAT
```

---

## 3. Verified Live Production & Mainnet Inventory

| Component | Identifier / Endpoint | Verification Status |
|---|---|---|
| **Ethereum Mainnet ENSv2 Resolver** | `0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5` (`passki.eth`) | Live on Mainnet; verified via `viem` UniversalResolver (ETH, Base, ARB, OP, BTC, SOL, SUI, TRON, `eip5564.stealth`, `passki.pq`) |
| **Interactive Technical Workbench** | https://passki.xyz/brave | Live zero-mock EIP-5564 round-trip proof, NIST ML-DSA-65 verify API, and live `PasskiAlias` DO |
| **Universal Handle & Pay Links** | https://passki.xyz/u/brando · `/u/brando/25` | Live ENSv2 profiles, dynamic 1200×630 OG SVG cards, README badges (`/badge.svg`), unclaimed escrow |
| **Real-World Store Spend & Paid Inbox** | https://passki.xyz/spend/brando · `/inbox/brando` | Live 10,500+ brand CryptoRefills MCP catalog + Peer zkTLS + `EmailPaywallEngine` |
| **Multi-Tenant Partner Gateway** | https://passki.xyz/partners | Live self-serve `*.yourapp.eth` registration + real-time L1 `ENSRegistry` verifier |
| **Web4 Agent Discovery & MCP** | https://passki.xyz/llms.txt · `/api/agent/resolve/:handle` · `packages/passki-mcp` | Live JSON multichain resolver + zero-dependency stdio MCP server (5 tools) |
| **Sui Move Custody Contract** | `contracts/passki-alias/sources/alias.move` | **6/6 `sui move test` passing** (multi-login aliases, `DWalletCap` slots, Seal `seal_approve`, 24h Clock AI agent spend caps; ready to publish on Sui Mainnet with protocol-145 CLI) |
| **npm SDK Distribution** | `passki` (`passki`, `passki/embed`, `passki/stealth`, `passki/pq`) | 225+ ecosystem releases, 38K+ annual downloads across `sui.ski` / `passki` / `suiami` |

---

## 4. Security & Zero-Server-Key Threat Model

| Surface | Invariant / Guardrail |
|---|---|
| **Private Keys** | **Zero user private keys are ever stored on Cloudflare Workers or Durable Objects.** Client-side WebAuthn PRF seeds ML-DSA-65 (`0x07`) locally; IKA 2PC-MPC splits cross-chain signing between user share and decentralized validator threshold; CI enforces `scripts/check-no-private-keys.mjs` on every build. |
| **Post-Quantum Signatures** | Wire-compatible with Sui Mainnet Protocol 145 (`0x07`): 1,952-byte pubkey, 3,309-byte hedged signature, 5,262-byte serialized payload verified via `@noble/post-quantum/ml-dsa` (`POST /api/pq/verify`). |
| **Stealth Privacy (ERC-5564)** | Pure secp256k1 ECDH (`src/stealth-eip5564.ts`). Senders use only the public `st:eth:0x…` meta-address; recipients scan with `viewPriv32` + O(1) `viewTag` filter and compute `p_stealth = (p_spend + keccak256(p_view·R)) mod n` locally. |
| **Gas Sponsorship Abuse Control** | `/api/sponsor-gas` inspects raw PTB bytecode against strict allowlist rules (property-based fuzzed in CI), enforces serialized per-address + global daily SUI quotas inside `SponsorQuota` DO, and layers Cloudflare Workers Rate Limiting. |
| **AI Agent Blast-Radius Containment** | On-chain `PasskiAlias` `AgentPolicy` lives strictly outside `aliases` (`VecSet<address>`). Scoped agents enforce a 24h rolling `Clock` (`0x6`) micro-USD cap and abort with `ENotAuthorizedAlias` if they attempt privilege escalation, key addition, or `DWalletCap` withdrawal. |
| **Edge Security Headers** | 2-year HSTS preload, strict `Content-Security-Policy` with WaaP allowlist, `X-Content-Type-Options: nosniff`, `Permissions-Policy: clipboard-read=()`. |

---

## 5. Automated Verification Suite

- **TypeScript Unit & Fuzz Suite:** `bun test` — **494 pass / 0 fail** across 50 test files (1,760+ assertions covering ML-DSA-65 PQ signing, ERC-5564 stealth round-trips, ENSv2 CCIP-Read proofs, gas-sponsor PTB fuzzing, x402 replay protection, email paywall engine, `@passki/mcp`, and UI/server routes).
- **Sui Move Contract Tests:** `cd contracts/passki-alias && sui move test` — **6 pass / 0 fail** (multi-login custody, Seal revocation lockout, last-alias guard, 24h Clock spend-cap reset, limit enforcement, privilege-escalation rejection).
- **Build & Supply Chain:** `bun run build` runs `check-no-private-keys.mjs`, minified browser & embed bundles (`ski.js`, `embed.js`), WASM assets, and cache-buster versioning; GitHub Actions runs CodeQL and OpenSSF Scorecard.
