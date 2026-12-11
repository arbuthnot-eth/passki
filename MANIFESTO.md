# The Passki Manifesto

**Post-Quantum Universal Usernames — Accessible Everywhere, Payable Everywhere, Owned Forever.**

---

## 1. The Thesis: Crypto Disappears Into One Username

Most people will never care what blockchain they are on. They will never memorize a 12-word seed phrase, install four browser extensions, bridge gas tokens, or pay \$8 up front just to own a username.

What everyone *does* want is simple:
- **One clean username** (`brando.passki.eth`) that works in any browser, on any phone, in any wallet, and inside any AI agent.
- **One tap to sign in** with Face ID, Touch ID, or a social account — zero passwords, zero static API keys, zero seed-phrase anxiety.
- **One place to get paid** in USD / stablecoins / crypto from anyone on Earth, regardless of what chain or app the sender uses.
- **Permanent ownership that compounds in value** instead of locking you inside a single company or fragile private key.

**Passki is the universal username & passkey layer that makes crypto invisible.**

---

## 2. Why Universal Usernames Compound in Value

A traditional username (an X handle, a Gmail address, a Cash App `$cashtag`) is rented from a siloed platform. It can be revoked, it only works inside one app, and its value caps out inside that walled garden.

A **Passki Handle (`name.passki.eth`)** is different — its value **compounds** every time a new rail or capability attaches to it:

1. **Zero-Friction Acquisition (\$0 Bar to Entry):**
   - Anyone can claim **`name.passki.eth`** for **\$0.00** (zero ETH gas, zero SUI, zero SuiNS required) with 1 hardware Passkey or social login.
   - Immediately resolves globally via **ENSv2 (EIP-3668 CCIP-Read + ENSIP-10 / ENSIP-11 / ENSIP-19)** across Ethereum, Base, Arbitrum, Optimism, Polygon, Solana, Bitcoin, Sui, and TRON.
2. **Instant Global Payability (`/u/<handle>` & `/u/<handle>/<amount>`):**
   - Every handle comes with a live multichain profile (`passki.xyz/u/<handle>`) and instant payment request links (`passki.xyz/u/<handle>/25`) — usable from any mobile browser, desktop, or wallet on Earth.
3. **Key-Decoupled Custody (`PasskiAlias` + IKA dWallets):**
   - Traditional wallets bind your identity forever to one private key. Lose or leak that key, and your identity is dead.
   - A **Passki Alias** decouples your public multichain addresses and handle from any single signing key: link multiple logins (PQ Passkey, Brave, Samsung Pass, WaaP social, external Sui wallets), revoke a lost device, or **atomically relinquish** all capabilities and assets to a fresh key — **without ever changing your public ETH, Base, SOL, BTC, or SUI addresses.**
4. **Post-Quantum Ready Today (NIST FIPS 204 ML-DSA-65):**
   - Passkeys are growing exponentially across every phone and laptop. Passki pairs hardware WebAuthn PRF with **Sui Protocol 145 ML-DSA-65 (`0x07`)** post-quantum signatures so your root identity controller is quantum-resistant — and because aliases are rotatable under the hood, users upgrade to post-quantum security without ever changing their username.
5. **Native AI Agent & Zero-Spam Commerce (`x402` + MCP):**
   - Every handle automatically gets a zero-spam x402 paid inbox (`<handle>@passki.xyz`) where strangers attach refundable micro-bonds, plus a keyless MCP / x402 passport so AI agents can pay APIs (Brave Search, compute, Cryptorefills) under scoped budgets with human-in-the-loop Passkey approval.

**Every surface added — payments, email, sign-in, encrypted dropboxes, AI agents, white-label partner apps — makes every existing Passki handle more useful and more valuable.**

---

## 3. Accessible & Usable From Anywhere

Passki is built for **zero-extension, mobile-first, universal reach**:
- **Zero downloads required:** Works natively in Safari, Chrome, Brave Mobile, Samsung Internet, and desktop browsers.
- **Zero upfront crypto:** Claim your handle, share your profile, and request payments at \$0 balance. Optional on-chain upgrades (SuiNS `.sui` ownership, dedicated IKA dWallets) can be funded later out of money you already received.
- **Zero lock-in:** Your handle resolves in MetaMask, Rainbow, Coinbase Wallet, Brave Wallet, Rabby, `app.ens.domains`, and any ENSv2 client — even if you never open `passki.xyz` again.

---

## 4. Product & Platform Roadmap

### Phase 1 — Free-First Universal Handles & Instant Pay Links *(Shipping Now)*
- Make free **`<handle>.passki.eth`** a first-class identity across the entire Passki UI (no \$8 `.sui` gate required; `.sui` holders keep automatic priority).
- Launch **`passki.xyz/u/<handle>`** viral multichain flex profiles with dynamic 1200×630 OG cards and live handle rosters.
- Launch **`passki.xyz/u/<handle>/<amount>`** instant payment request links (e.g. `passki.xyz/u/brando/25`) with pre-encoded chain URIs, live QRs, and shareable payment cards.
- Publish this Manifesto live at **`https://passki.xyz/manifesto`**.

### Phase 2 — Invisible Consumer UX & Zero-Spam Communication
- Collapse multi-chain complexity into a single clean USD view for mainstream users (pay in any chain/token → recipient sees one clean balance).
- Activate live Cloudflare Email Routing for `<handle>@passki.xyz` with x402 anti-spam bonds and 1-click refund on reply.
- Ship **"Continue with Passki"** (OIDC + Passkey sign-in) so third-party apps can authenticate users directly via `name.passki.eth`.

### Phase 3 — On-Chain `PasskiAlias` Mainnet & Agent Budgets
- Publish `passki_alias::alias` on Sui Mainnet so IKA `DWalletCap`s and SuiNS NFTs can live inside shared multi-login on-chain aliases with Mysten Seal threshold decryption.
- Launch scoped **x402 Agent Budgets** (`agent.passki.eth` / `bot.company.eth`) with daily spend caps and Passkey push approvals.

### Phase 4 — White-Label Universal Handle Platform (`npm i passki`)
- Open **`*.yourapp.eth`** white-label ENSv2 namespaces as a developer platform: any consumer app, AI agent builder, game, or fintech integrates Passki in 5 lines of code to give every user a post-quantum passkey, universal payable handle, and agent-ready wallet.

---

*Once, everywhere.* — **[passki.xyz](https://passki.xyz)**
