# Proposal: Passki as Next-Gen Brave Wallet (Private, Recoverable, Post-Quantum)

**Author:** Brandon Arbuthnot (`arbuthnot-eth` · `brando.passki.eth` · `brandon.arbuthnot@protonmail.com`)
**Upstream Brave Contributions:**
- Multichain ENS resolution in `brave/brave-core`: `#41748` (ENSIP-9/11/19/23 encoders), `#41825` (`JsonRpcService::EnsGetAddr` Mojo IPC), `#41826` (Send-screen UI), `#42553` (EIP-3668 CCIP-Read gateway fallback)
- Brave Pay C++ RFC: `brave/brave-browser#62625` (x402 EIP-3009 & EIP-5564 stealth checkout)
**Live Production Stack:** https://passki.xyz · https://passki.xyz/privacy · https://passki.xyz/u/brando · https://github.com/arbuthnot-eth/passki

---

## 1. The Opportunity

Brave already has **80M–100M+ privacy-first users**, yet legacy browser wallets (including classic seed-phrase Brave Wallet) remain stuck at single-digit activation because they force normal users through:
1. **12/24-word seed phrases** (high drop-off, catastrophic loss on device failure).
2. **Public-balance surveillance** (sharing an address or `.eth` name exposes a user's full net worth and history — the antithesis of Brave's privacy brand).
3. **Fragmented chain UX & gas friction** (separate wallets/gas tokens for ETH, Base, SOL, BTC, SUI).

**Passkeys will inevitably outnumber every other login by an order of magnitude.** Turning Brave's built-in passkey + browser surface into a **private, easily recoverable, post-quantum multichain wallet** unlocks crypto & agentic payments for all 100M Brave users — without asking anyone to understand crypto.

---

## 2. What Passki Already Runs on Mainnet Today (Drop-In Architecture)

| Capability | Legacy Brave Wallet | Passki vNext Architecture (Live on Mainnet) |
|---|---|---|
| **Onboarding & Recovery** | 12-word seed phrase | **Hardware Passkey (Face ID / Brave / Samsung Pass) + Social Co-Recovery** via Move `PasskiAlias` + IKA 2PC-MPC. Lose a device or rotate keys **without changing public addresses**. |
| **Privacy by Default** | Public static addresses | **Stealth Receive (`EIP-5564` + Sui stealth)** + **Seal 2-of-3 threshold encryption** on Walrus. Share one handle; every incoming payment lands on an unlinkable stealth address. Zero server-held keys. |
| **Post-Quantum Security** | Classical ECDSA/Ed25519 only | **NIST FIPS 204 ML-DSA-65** (Sui Protocol 145 `0x07`) seeded deterministically from WebAuthn PRF. |
| **Universal Usernames** | Manual `0x…` paste | **Free `$0`-gas `<name>.passki.eth` (or any domain Brave chooses to bind)** via live Mainnet ENSv2 CCIP-Read `OffchainResolver` (`0x02cb…e0c5`) resolving ETH, Base, L2s, BTC, SOL, SUI, TRON. |
| **Payments, Creators & AI** | Gas-heavy manual tx | **`$0`-gas sponsored Sui USDC transfers (~400ms)**, **zero-KYC zkTLS Cash App / Venmo / Zelle ↔ USDC (Peer/ZKP2P)** built natively into Brave (no separate extension needed), x402 Brave Search & Brave Pay (`#62625`), and Web4 Leo/MCP agent wallets. |

---

## 3. How This Ships Inside Brave (3 Clean Phases)

1. **Phase 1 — Browser Passkey & ENSv2 Multichain Identity (30 Days):**
   - Pair Passki's live CCIP-Read `OffchainResolver` (`0x02cb…e0c5` on `passki.eth`, or any root `.eth` domain Brave binds) directly with `brave-core#41748/#41825/#41826/#42553`.
   - Every Brave user gets a free `$0`-gas multichain handle with 1 Passkey tap — zero seed phrase, immediately resolving across all major chains.
2. **Phase 2 — Stealth Receive & Passkey+Social Co-Recovery (60 Days):**
   - Integrate `PasskiAlias` + IKA 2PC-MPC multi-chain control (BTC, ETH/Base, SOL, SUI, TRON) with default EIP-5564 + Sui Stealth Receive so Brave users never leak their balances.
3. **Phase 3 — Native Brave Pay, Creators & Web4 Leo/Agent Commerce (90 Days):**
   - Wire x402 micro-payments (`brave-browser#62625`) + `$0`-gas Sui USDC + Apple/Google Pay onramp directly into Brave Creators, Brave Search API, and Brave Leo AI agents with Passkey human-in-the-loop spend caps.

---

## 4. Why Now

Every building block above is **already written, tested (486+ automated tests), and live on Ethereum & Sui Mainnet today** at `https://passki.xyz`. Bringing this architecture (and engineer) inside Brave lets Brave skip 18+ months of R&D and ship the industry's first **private, recoverable, post-quantum browser wallet** to 100M users.
