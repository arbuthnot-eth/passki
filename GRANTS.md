# Passki — Non-Dilutive Protocol Grants Pack (Zero Marketing / Zero Cold Sales)

> **Philosophy:** Keep Passki **100% free and open-protocol** — fund R&D with non-dilutive ecosystem grants backed by live Mainnet deployments and merged upstream PRs, while letting open standards (`passki.eth`, `PasskiAlias`, Stealth Receive, `@passki/mcp`) spread organically.

---

## Track 1: Sui Foundation / Mysten Labs Grant Application (Copy-Paste Ready)

**Project Name:** Passki — Post-Quantum Passkeys, Private Stealth Receive & `$0`-Gas Sui USDC Universal Usernames
**Live Production:** https://passki.xyz · https://passki.xyz/u/brando · https://passki.xyz/privacy · https://passki.xyz/partners
**Repository:** https://github.com/arbuthnot-eth/passki (526 passing tests, npm `passki` / `sui.ski` / `suiami` — 227 releases and 39,482 downloads over the 12 months to 2026-12-10)
**Applicant Track Record:** Merged upstream PRs in `MystenLabs/suins-contracts#356`, `ensdomains/address-encoder#409` (added Sui SLIP-44 784 to ENS), `ensdomains/ens-app-v3#1045` (end-to-end Sui in official ENS app), and `brave/brave-core#41748/#42553` (ENS address records and CCIP-Read fallback in Brave Wallet), with follow-up multichain ENS PRs `brave/brave-core#41825/#41826` open and awaiting review.

### Problem & Thesis
Passkeys will outnumber passwords and seed phrases by an order of magnitude, yet Web3 still forces users to manage brittle seed phrases, pay gas before receiving their first dollar, and expose their entire net worth publicly whenever they share a username.

### What Is Already Built & Live on Sui + Ethereum Mainnet
1. **Protocol 145 Post-Quantum ML-DSA-65 (`0x07`) Passkeys:** Deterministic WebAuthn PRF → ML-DSA-65 signing across Face ID, Brave, Samsung Pass (with automatic `get()` PRF fallback), iCloud, and Google Password Manager, verified end-to-end on the backend.
2. **Passkey + Social Co-Recovery (`contracts/passki-alias` + IKA 2PC-MPC):** Move capability custody allowing users to combine Passkeys + X/Google/GitHub/external wallets on *one* recoverable wallet and rotate/relinquish keys **without changing public ETH, Base, SOL, BTC, SUI, or TRON addresses**.
3. **Privacy Layer (Stealth Receive + Seal 2-of-3 on Walrus):** EIP-5564 + Sui stealth announcements (`WeavileScanner`) and Seal threshold encryption so users can publish one human-readable handle without leaking their balance or counterparty graph.
4. **Sui-First `$0`-Gas USDC & Cross-Ecosystem Distribution:** Every live `.sui` name automatically resolves as `<name>.passki.eth` across Ethereum wallets via live ENSv2 `OffchainResolver` (`0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5`). Unclaimed `@handle` 14-day Sui USDC escrow (`/api/escrow/*`) and Apple Pay / Google Pay → Sui USDC onramp drive zero-friction onboarding straight onto Sui.

### Requested Grant & 3 Milestones (Suggested Ask: `$150,000` across 12 weeks)
- **Milestone 1 (Weeks 1–4 — `$50K`):** Deploy `passki_alias::alias` to Sui Mainnet with Mysten Seal co-recovery decryption; wire automated on-chain Sui USDC escrow settlement & refund sweeper for unclaimed `@handle` gifts.
- **Milestone 2 (Weeks 5–8 — `$50K`):** Productionize 1-click Stealth Receive toggle inside `/u/:handle` & Passki widget (one-time Sui stealth addresses + background scanner notifications); publish `@passki/mcp` to npm for Sui x402 AI agents.
- **Milestone 3 (Weeks 9–12 — `$50K`):** Onboard 10+ Sui & Web4 partner apps to `/partners` (`*.theirapp.eth` + gas-sponsored Sui USDC SDK) and reach 10,000+ claimed handles / 25,000+ sponsored Sui USDC transfers.

---

## Track 2: ENS DAO Ecosystem / Public Goods Grant Application (Copy-Paste Ready)

**Project Name:** Passki Multi-Tenant ENSv2 CCIP-Read Gateway & Privacy-Preserving Multichain Subnames
**Live Mainnet Resolver:** `0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5` (bound to `passki.eth`, live ENSIP-9/10/11/19 + `multicall(bytes[])`)
**Live Multi-Tenant Portal:** https://passki.xyz/partners · **Live Demo:** https://passki.xyz/u/brando

### What We Built & Why ENS Wins
- Authored `ensdomains/address-encoder#409` and `ensdomains/ens-app-v3#1045` (Sui support across official ENS libraries & manager app).
- Built a production Cloudflare Workers ENSv2 CCIP-Read gateway serving **ETH, Base, Optimism, Arbitrum, BTC SegWit, SOL, SUI, TRON, `url`, `email`, `com.twitter`, and EIP-5564 stealth meta-addresses** at `$0` user gas.
- Built **`https://passki.xyz/partners`**: any `.eth` domain owner (DAOs, AI startups, wallets, communities) can bind their root `.eth` name to our verified `OffchainResolver` in 1 transaction and immediately issue free multichain subnames (`user.theirapp.eth`) with live L1 verification (`/api/partners/verify/:domain`).
- Built **`@passki/mcp`** (in `packages/passki-mcp`; npm publish pending) and **`https://passki.xyz/llms.txt`** bringing native ENS multichain resolution to Claude Code, Cursor, and autonomous Web4 AI agents.

### Requested Grant & 3 Milestones (Suggested Ask: `$75,000`–`$100,000`)
- **Milestone 1:** Open-source audited multi-tenant `OffchainResolver` deployment kit + self-serve L1 PublicResolver mirror ("L1 PayPal/Venmo Boost") so subnames work even in non-CCIP fintechs.
- **Milestone 2:** Native EIP-5564 stealth meta-address resolution (`st:eth:...` / `st:sui:...`) over ENSv2 CCIP-Read with reference client decoders for wallets.
- **Milestone 3:** Onboard 15+ `.eth` communities/apps issuing 25,000+ active ENSv2 subnames through the open gateway.

---

## Track 3: Browser Wallet Integration Notes

See [`BRAVE_PROPOSAL.md`](./BRAVE_PROPOSAL.md) — engineering notes on how Passki's primitives (passkey + social co-recovery, EIP-5564 stealth receive, ML-DSA-65 signatures, ENSv2 CCIP-Read, x402) could map onto a browser-native wallet. Independent work; not affiliated with or endorsed by Brave Software.
