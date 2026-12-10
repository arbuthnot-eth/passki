# Passki — $1B Execution Strategy & 90-Day Operating Plan

> **Category:** Stripe + Clerk + Venmo for Post-Quantum Universal Identity & Money (Web3 + Web4).

---

## 1. The Thesis & Unfair Moat

Consumer crypto wallets stall at ~$10M because they bleed CAC fighting Phantom/MetaMask. Infrastructure primitives hit **$1B+** by combining a **$0-CAC viral consumer loop** with **high-margin B2B & financial settlement rails**:

1. **Zero-Friction Top-of-Funnel (Humans):**
   - Free `$0`-gas `<name>.passki.eth` backed by live Ethereum Mainnet ENSv2 CCIP-Read (`0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5`).
   - **Sui-first USDC settlement** with protocol-native **gas sponsorship (`$0.00` transfers in ~400ms)** + Apple Pay / Google Pay onramp directly to Sui USDC.
   - **The PayPal Loop (`/api/escrow/*`):** Send Sui USDC to *any* unclaimed `@handle` on X/GitHub (14-day auto-refund escrow). Nobody ignores real money waiting behind Face ID.
2. **Compounding Cryptographic Moat:**
   - **NIST FIPS 204 ML-DSA-65** post-quantum WebAuthn passkeys on Sui (Protocol 145).
   - **Key-decoupled custody (`PasskiAlias` + IKA 2PC-MPC):** Add/rotate logins or relinquish control without ever changing public ETH/Base/SOL/BTC/SUI/TRON addresses.
3. **B2B & Web4 AI-Agent Monetization Engine:**
   - **Multi-Tenant `*.yourapp.eth` SaaS (`https://passki.xyz/partners`):** Any app, AI startup, game, or community points their `.eth` domain to Passki's `OffchainResolver` once and issues free universal payable handles + `$0`-gas Sui USDC balances to every user.
   - **Web4 Agent Rails (`@passki/mcp`, `/llms.txt`, `/api/agent/resolve/:handle`, x402):** Default identity, daily spend-cap treasury, and HTTP `402` payment clearinghouse for autonomous agents.

---

## 2. Revenue Math to $50M+ ARR ($1B+ Valuation)

| Revenue Line | Mechanism | Scale Target | Annual Revenue |
|---|---|---|---|
| **Passki-as-a-Service SDK (`*.yourapp.eth`)** | Monthly SaaS tiers (`$299–$2,500+/mo`) for PQ passkey auth, ENSv2 subnames & gasless USD | 500 apps × `$2,000/mo` | **$12.0M ARR** |
| **USD Float / Treasury Yield** | Idle USDC across user & AI-agent balances earns T-bill yield (funds `$0` Sui gas sponsorship 100× over) | `$500M` AUM @ 3.5% net | **$17.5M ARR** |
| **Card Interchange & x402 Routing** | Virtual debit card in Apple/Google Wallet (Bridge/Rain ~1.2% interchange) + 0.25% x402/cross-chain routing | `$2B/yr` volume @ 0.5% blended | **$10.0M ARR** |
| **Pro Identity & L1 Boost** | 3-char handles, custom domains, anti-spam x402 inbox, optional L1 PayPal/Venmo PublicResolver boost | 100K pros × `$10/mo` | **$12.0M ARR** |
| **Total** | | | **$51.5M+ ARR** |

---

## 3. Non-Dilutive Runway Playbook (First 30 Days)

Leverage merged upstream PRs (`ensdomains/address-encoder#409`, `ensdomains/ens-app-v3#1045`, `MystenLabs/suins-contracts#356`, `brave/brave-core#41748/#41825/#41826`) to unlock **$100K–$500K non-dilutive grants + co-marketing**:

### A. Sui Foundation / Mysten Labs Grant Pitch
- **Headline:** *Passki: Post-Quantum Passkeys (Protocol 145 ML-DSA-65) & $0-Gas Sui USDC Universal Usernames Reaching Every ENS Wallet*
- **Already Live on Mainnet:**
  - Protocol 145 ML-DSA-65 (`0x07`) WebAuthn passkeys + live backend PQ verification
  - Gas-sponsored `$0` Sui USDC transfers & Sui-first Apple/Google Pay onramp
  - `PasskiAlias` Move contract for multi-login key-decoupled custody
  - Every live `.sui` holder automatically resolves as `<name>.passki.eth` across Ethereum, MetaMask, Rainbow, Rabby, and Brave via ENSv2 CCIP-Read
- **Grant Milestones:** Mainnet `passki_alias::alias` + Mysten Seal shared custody, 25K gasless Sui USDC users via unclaimed `@handle` escrow, and 10 Sui ecosystem apps embedding `passki`.

### B. ENS DAO Ecosystem / Public Goods Grant Pitch
- **Headline:** *Passki Multi-Tenant ENSv2 CCIP-Read Gateway (`0x02cb…e0c5`) & Free Multichain Subnames for Web3 + AI Agents*
- **Already Live on Mainnet:**
  - Production `OffchainResolver` (`0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5`) supporting ENSIP-9/10/11/19, `multicall(bytes[])`, ETH/Base/L2s/BTC/SOL/SUI/TRON
  - Self-serve multi-tenant partner portal (`https://passki.xyz/partners`) so any `.eth` domain can issue free subnames in 5 minutes
  - Open Web4 MCP server (`@passki/mcp`) & `/llms.txt` bringing ENS resolution to Claude/Cursor/AI agents

---

## 4. 90-Day Milestone Tracker

- **Days 1–14 (Live Now / Next):**
  - [x] Free `.passki.eth` first-class identity + `/u/:handle/:amount` pay links + `/manifesto`
  - [x] Sui-first Apple Pay / Google Pay → USDC onramp (`$0` gas transfers)
  - [x] Unclaimed `@handle` 14-day Sui USDC escrow (`/api/escrow/*`)
  - [x] Multi-tenant `*.yourapp.eth` partner portal (`/partners`) + dynamic ENSv2 CCIP-Read lookup
  - [x] `@passki/mcp` stdio server + `/llms.txt` + `/api/agent/resolve/:handle` + README SVG badges
  - [ ] Add `CDP_ACCESS_TOKEN` & `CDP_PROJECT_ID` to Wrangler secrets for native headless Apple Pay / Google Pay
  - [ ] Publish `@passki/mcp` to npm & post 20s Face ID → `$0` Sui USDC demo video on X
- **Days 15–45:**
  - [ ] Submit Sui Foundation & ENS DAO grant applications
  - [ ] Onboard first 10 partner `.eth` domains on `https://passki.xyz/partners`
  - [ ] Deploy `contracts/passki-alias` to Sui Mainnet + wire Mysten Seal decryption
- **Days 46–90:**
  - [ ] Launch virtual debit card (Bridge/Rain → Apple Wallet & Google Wallet)
  - [ ] Launch optional 1-click L1 PayPal/Venmo PublicResolver boost for VIP handles
  - [ ] Hit 10,000+ claimed handles & 10+ live B2B/AI design partners
