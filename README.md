# passki

**Post-Quantum Universal Usernames for Web3 & Web4 — once, everywhere.**

One Face ID / Passkey. One free `$0`-gas `<name>.passki.eth` handle resolving globally via **Ethereum Mainnet ENSv2 CCIP-Read** (`0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5`) across **Ethereum, Base, Arbitrum, Optimism, Solana, Bitcoin, Sui, and TRON** — with **NIST FIPS 204 ML-DSA-65 post-quantum passkeys**, **key-decoupled `PasskiAlias` + IKA custody**, **instant multichain pay links**, and **AI-agent x402 rails**.

[![Pay brando.passki.eth](https://passki.xyz/u/brando/badge.svg)](https://passki.xyz/u/brando)
[![npm](https://img.shields.io/npm/v/passki)](https://www.npmjs.com/package/passki)
[![Live](https://img.shields.io/badge/live-passki.xyz-22c55e)](https://passki.xyz)
[![Live Workbench](https://img.shields.io/badge/live-workbench-f97316)](https://passki.xyz/brave)
[![Architecture](https://img.shields.io/badge/read-ARCHITECTURE.md-8b5cf6)](https://github.com/arbuthnot-eth/passki/blob/master/ARCHITECTURE.md)
[![Manifesto](https://img.shields.io/badge/read-Manifesto-3b82f6)](https://passki.xyz/manifesto)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/arbuthnot-eth/passki/blob/master/LICENSE)

- **Interactive Technical Workbench:** [`passki.xyz/brave`](https://passki.xyz/brave) · **Architecture & Security Spec:** [`ARCHITECTURE.md`](https://github.com/arbuthnot-eth/passki/blob/master/ARCHITECTURE.md)
- **Live Closed-Loop Demo:** [`passki.xyz/u/brando`](https://passki.xyz/u/brando) · **Spend (10,500+ Stores):** [`passki.xyz/spend/brando`](https://passki.xyz/spend/brando) · **Paid Inbox:** [`passki.xyz/inbox/brando`](https://passki.xyz/inbox/brando)
- **Privacy & Co-Recovery:** [`passki.xyz/privacy`](https://passki.xyz/privacy) · **For Apps (`*.yourapp.eth`):** [`passki.xyz/partners`](https://passki.xyz/partners)
- **Manifesto & Protocol Plan:** [`MANIFESTO.md`](./MANIFESTO.md) · [`BRAVE_PROPOSAL.md`](./BRAVE_PROPOSAL.md) · [`GRANTS.md`](./GRANTS.md)
- **AI Agent Spec (Web4):** [`passki.xyz/llms.txt`](https://passki.xyz/llms.txt) · **MCP Server:** `packages/passki-mcp` & `POST https://passki.xyz/mcp`

---

## Drop-In Distribution Primitives (1 Line Each)

### 1. Any Website — Declarative Pay Button (`embed.js`)
```html
<script src="https://passki.xyz/embed.js" defer></script>
<button data-passki="brando.passki.eth" data-usd="25">Pay $25</button>
```

### 2. Any GitHub README or Blog — Dynamic Multichain Badge
```markdown
[![Pay brando.passki.eth](https://passki.xyz/u/brando/badge.svg)](https://passki.xyz/u/brando)
```

### 3. Any Big Screen or OBS Stream Overlay (0% Platform Cut)
- Full-screen scan-to-pay display: `https://passki.xyz/tv/<handle>/<amount>`
- Transparent OBS Browser Source: `https://passki.xyz/tv/<handle>/<amount>?obs=1`

### 4. Any AI Agent (Web4) — Multichain Resolution & x402
```bash
curl https://passki.xyz/api/agent/resolve/brando
curl https://passki.xyz/llms.txt
```

---

## Why Passki

Static access tokens expire and leak. Traditional wallets permanently weld one private key to one public address — rotate a key, lose a device, or transfer an account and every address breaks.

**Passki replaces static credentials and brittle keys with cryptographic capabilities:**

- **Zero static access tokens or API keys:** Users and agents authenticate with hardware Passkeys, short-lived Sui signatures (including PQ ML-DSA-65), or pay-per-request **x402 v2** cryptographic proofs — never copy-pasted bearer tokens.
- **Transferable multi-chain wallets (key aliasing on Sui):** A Sui `DWalletCap` controls native **Ethereum, Base, Bitcoin, Solana, and Sui** addresses via IKA 2PC-MPC. Because custody lives in a transferable Move capability on Sui, you can shift underlying private keys, rotate authenticators, or hand off ownership **without ever changing the public addresses** or breaking ENS records and inbound payments.
- **Post-Quantum Sui Passkeys (Protocol 145 ML-DSA-65):** Hardware-backed WebAuthn PRF passkeys (Brave, Samsung Pass with automatic `get()` PRF fallback, iCloud Keychain, Google Password Manager, Proton Pass, 1Password) with deterministic ML-DSA-65 signing and on-demand seed extraction — alongside **WaaP** social/email/phone onboarding and Sui Wallet Standard wallets.
  **→ In depth: [docs/post-quantum.md](docs/post-quantum.md)** — what is and isn't post-quantum, how a fingerprint becomes an ML-DSA-65 key with nothing stored, and what it unlocks (private receiving, free PQ stablecoin payments, verifiable PQ names).
- **Free `$0`-gas `.passki.eth` ENS subnames (CCIP-Read):** Claim `<name>.passki.eth` with 1 Passki or WaaP signature (or X verification) and publish official ENSIP-10 / ENSIP-9 / ENSIP-19 records for **SUI (`784`), ETH (`60`), Base, SOL (`501`), BTC (`0`), and `com.twitter`** with **$0 ETH gas**.
- **Unified cross-chain portfolio view:** Aggregates live USD + native + stablecoin balances across SUI, ETH, Base, SOL, and BTC directly from your `.passki.eth` / dWallet records.
- **Encrypted messaging & agent rails:** Seal 2-of-3 threshold encryption on Walrus, x402 v2 stealth payments (EIP-5564 + gas-sponsored Sui USDC), anti-spam `<handle>@passki.xyz` inbox, and keyless Brave Search MCP.

---

## Install

```bash
npm install passki
# or
bun add passki
```

### Package exports

| Export | Description |
|---|---|
| `passki` | Browser bundle (`public/dist/ski.js`) — full Passki wallet modal, Passkey PQ signer, WaaP, IKA dWallet & `.passki.eth` flows |
| `passki/embed` | Lightweight drop-in button script (`public/dist/embed.js`) for any website |
| `passki/stealth` | Standalone ERC-5564 stealth-address library (secp256k1 scheme 1): meta-addresses, sender derivation, view-tag scanning, receiver key recovery |
| `passki/pq` | Sui Protocol 145 ML-DSA-65 (`0x07`) post-quantum keys: derive, sign, verify, `suiprivkey` Bech32 + BIP-39 backup |
| `passki/styles` | Component stylesheet (`public/styles.css`) |
| `passki/assets/*` | Brand SVGs and icons |

> `passki/stealth` and `passki/pq` ship as TypeScript source — use them from Bun, Deno, Vite, esbuild, or any TS-aware bundler.

## Usage

### Pay button on any site

```html
<script src="https://passki.xyz/embed.js" defer></script>
<button data-passki="brando.passki.eth" data-usd="25">Pay $25</button>
```

### Full wallet modal in an ESM app

```ts
import 'passki/styles';
import 'passki'; // mounts the Passki widget into #ski-wallet / #ski-menu
```

### ERC-5564 stealth payments (`passki/stealth`)

```ts
import {
  generateStealthAddress,
  scanStealthAnnouncements,
  computeStealthPrivateKey,
} from 'passki/stealth';

// Sender: read the recipient's `eip5564.stealth` ENS text record, derive a one-time address
const meta = 'st:eth:0x…'; // e.g. from brando.passki.eth
const { stealthAddress, ephemeralPubKey, viewTag } = generateStealthAddress(meta);
// …send funds to stealthAddress and publish { stealthAddress, ephemeralPubKey, viewTag }

// Receiver: scan announcements with the viewing key, then recover the spending key
const hits = scanStealthAnnouncements({ announcements, viewPriv32, spendPub33 });
const { stealthPrivKey32 } = computeStealthPrivateKey({
  ephemeralPubKey: hits[0].ephemeralPubKey,
  viewPriv32,
  spendPriv32,
});
```

### Post-quantum Sui signatures (`passki/pq`)

```ts
import {
  deriveMlDsa65Keypair,
  signSuiPersonalMessageMlDsa65,
  verifySuiPersonalMessageMlDsa65,
} from 'passki/pq';

const kp = deriveMlDsa65Keypair(seed32); // 32-byte seed, e.g. from a WebAuthn PRF output
const msg = new TextEncoder().encode('hello');
const { signature } = signSuiPersonalMessageMlDsa65(msg, kp.secretKey, kp.publicKey);
verifySuiPersonalMessageMlDsa65(msg, signature, kp.address); // throws if invalid
kp.wipe();
```

### Verify a signature against a name (no SDK)

A name's `passki.pq` ENS text record holds `ml-dsa-65:<sui address>`, bound by the owner with a PQ proof-of-possession (`POST /api/ens/pq-bind`).

```bash
curl https://passki.xyz/api/pq/name/brando.passki.eth
curl -X POST https://passki.xyz/api/pq/verify \
  -H 'content-type: application/json' \
  -d '{"name":"brando.passki.eth","message":"hello","signature":"<base64 0x07 signature>"}'
```

### Resolve any handle across chains (no SDK)

```bash
curl https://passki.xyz/api/agent/resolve/brando
```

### AI agents (MCP)

```json
{ "mcpServers": { "passki": { "command": "npx", "args": ["-y", "@passki/mcp"] } } }
```

---

## Live API & Distribution Endpoints (`https://passki.xyz`)

| Endpoint | Description |
|---|---|
| `GET /u/:handle` / `GET /u/:handle/:amount` | Public multichain flex profile & instant USD payment link with Apple Pay / Google Pay → Sui USDC ($0 gas-sponsored transfers) |
| `GET /u/:handle/badge.svg` | Dynamic shields-style GitHub README SVG badge (also `/u/:handle/:amount/badge.svg`) |
| `GET /u/:handle/card.svg` | Dynamic 1200×630 OpenGraph / X share card (also `/u/:handle/:amount/card.svg`) |
| `GET /tv/:handle/:amount` | Full-screen scan-to-pay screen (append `?obs=1` for transparent OBS stream overlay) |
| `GET /api/agent/resolve/:handle` | Web4 AI-agent multichain JSON resolver (ETH/Base/L2s, SOL, BTC, SUI, TRON, x402 inbox) |
| `GET /api/pq/name/:name` / `POST /api/pq/verify` | Look up the ML-DSA-65 key bound to a name and verify a post-quantum signature against it |
| `POST /api/ens/pq-bind` | Bind a per-name ML-DSA-65 key to `passki.pq` (owner signature + PQ proof-of-possession) |
| `GET /api/stealth/roundtrip/:handle` | Live ERC-5564 sender → receiver stealth key-recovery proof |
| `GET /llms.txt` | Machine-readable AI agent discovery spec (MCP + x402 + ENSv2) |
| `POST /api/onramp/guest-order` | Express Apple Pay / Google Pay → Sui USDC guest onramp (default `sui` for $0 gas-sponsored transfers; `base` optional) |
| `GET /api/ens/status` | CCIP-Read gateway status, accepted parents (`passki.eth`, `waap.eth`), and signer readiness |
| `GET /api/ens/profile/:label` | Lookup claimed `<label>.passki.eth` multi-chain ENS records (`SUI`, `ETH`, `Base`, `SOL`, `BTC`, text records) |
| `GET /api/ens/by-address/:suiAddress` | List `.passki.eth` subnames owned by a Sui address |
| `GET /api/ens/balance?address=0x…&name=…` | Live cross-chain USD & stables sum across SUI, ETH, Base, SOL, and BTC |
| `POST /api/ens/claim` / `POST /api/ens/records` | `$0`-gas Passki/WaaP/PQ-signed subname claim and bulk multi-chain record updates |
| `GET /ens-resolver/:sender/:data.json` | EIP-3668 / ENSIP-10 signed CCIP-Read gateway (bound to Mainnet `0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5`) |

---

## Architecture & Security Model

> **Status:** mainnet beta, unaudited.

### Custody & Signing Layers

| Layer | Mechanism | Who can sign |
|---|---|---|
| **Passkey (PQ)** | WebAuthn PRF (`navigator.credentials`) → deterministic Sui Protocol 145 **ML-DSA-65** (`0x07`) keypair | Only your passkey / device authenticator (extractable on demand) |
| **Social / Email / Phone** | [WaaP](https://docs.waap.xyz) (`human.tech`) threshold OPRF / 2PC-MPC via Sui Wallet Standard | You, through WaaP's session & auth model |
| **Transferable Cross-Chain dWallets** | [IKA](https://docs.ika.xyz) 2PC-MPC (`DWalletCap` on Sui + encrypted user share) | Requires both the `DWalletCap` owner and the IKA validator threshold; custody can be aliased or transferred on Sui while public BTC/ETH/SOL/SUI addresses remain unchanged |
| **ENS CCIP-Read Gateway** | Worker signs EIP-3668 proofs (`ENS_SIGNER_PRIVATE_KEY`) verified on-chain by `OffchainResolver` | Standard CCIP-Read trust model; signer set rotatable via resolver |

### Privacy & Guardrails

- **Zero-plaintext messaging:** Thunder messages use [Seal](https://seal-docs.wal.app) 2-of-3 threshold encryption with ciphertexts stored on Walrus.
- **Gas sponsorship policy:** `/api/sponsor-gas` validates raw PTB bytes against strict transaction rules (property-based fuzzed in CI), enforces per-address and global daily SUI quotas inside serialized Durable Objects, and applies IP + sender rate limits.
- **CI & Supply Chain:** Every push runs unit + fuzz tests, build, `scripts/check-no-private-keys.mjs`, `bun audit`, CodeQL, and OpenSSF Scorecard.

### Reporting a Vulnerability

Please report security issues privately via [GitHub Security Advisories](https://github.com/arbuthnot-eth/passki/security/advisories/new) or see [`https://passki.xyz/.well-known/security.txt`](https://passki.xyz/.well-known/security.txt).

---

## Development

```bash
bun install
bun test          # unit + fuzz test suite
bun run build     # private-key guard + browser bundles + cache buster
```

## License

MIT
