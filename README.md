# passki

**Transferable multi-chain IKA dWallets, Post-Quantum Sui Passkeys (ML-DSA-65), and `$0`-gas `.passki.eth` ENS identity — once, everywhere.**

[![npm](https://img.shields.io/npm/v/passki)](https://www.npmjs.com/package/passki)
[![Live](https://img.shields.io/badge/live-passki.xyz-22c55e)](https://passki.xyz)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/arbuthnot-eth/passki/blob/master/LICENSE)

<a href="https://passki.xyz"><img src="https://passki.xyz/assets/sui-ski-qr.svg" width="160" alt="passki.xyz QR code"></a>

---

## Why Passki

Most wallets weld a single private key to a single public address forever. Lose a device, rotate a key, or hand off an account, and every address breaks.

**Passki decouples control from public addresses** using Sui + IKA dWallets:

- **Transferable multi-chain wallets (key aliasing on Sui):** A Sui `DWalletCap` controls native **Ethereum, Base, Bitcoin, Solana, and Sui** addresses via 2PC-MPC. Because custody lives in a transferable Move capability on Sui, you can shift underlying keys, rotate signers, or transfer ownership **without ever changing the public addresses** or breaking inbound payments.
- **Post-Quantum Sui Passkeys (Protocol 145 ML-DSA-65):** Hardware-backed WebAuthn PRF passkeys (Brave, Samsung Pass with automatic `get()` PRF fallback, iCloud Keychain, Google Password Manager, Proton Pass, 1Password) with deterministic ML-DSA-65 signing and optional seed extraction — alongside **WaaP** social/email/phone sign-in and standard Sui Wallet Standard extensions.
- **Free `$0`-gas `.passki.eth` ENS subnames (CCIP-Read):** Claim `<name>.passki.eth` with 1 Passki or WaaP signature (or X verification) and publish official ENSIP-10 / ENSIP-9 / ENSIP-19 records for **SUI (`784`), ETH (`60`), Base, SOL (`501`), BTC (`0`), and `com.twitter`** with **$0 ETH gas**.
- **Unified multi-chain balance view:** Aggregates live USD + native + stablecoin balances across SUI, ETH, Base, SOL, and BTC from your `.passki.eth` / dWallet records.
- **Encrypted messaging & agent rails:** Seal 2-of-3 threshold encryption on Walrus, x402 v2 stealth payments (EIP-5564 + gas-sponsored Sui USDC), paid `<handle>@passki.xyz` inbox, and keyless Brave Search MCP.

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
| `passki/styles` | Component stylesheet (`public/styles.css`) |
| `passki/assets/*` | Brand SVGs and icons |

### Quick embed (any website)

```html
<script src="https://passki.xyz/embed.js" defer></script>
```

Or import directly in an ESM app:

```ts
import 'passki/styles';
import 'passki';
```

---

## Live API Endpoints (`https://passki.xyz`)

| Endpoint | Description |
|---|---|
| `GET /api/ens/status` | CCIP-Read gateway status, accepted parents (`passki.eth`, `waap.eth`), and signer readiness |
| `GET /api/ens/profile/:label` | Lookup claimed `<label>.passki.eth` multi-chain ENS records (`SUI`, `ETH`, `Base`, `SOL`, `BTC`, text records) |
| `GET /api/ens/by-address/:suiAddress` | List `.passki.eth` subnames owned by a Sui address |
| `GET /api/ens/balance?address=0x…&name=…` | Live cross-chain USD & stables sum across SUI, ETH, Base, SOL, and BTC |
| `POST /api/ens/claim` / `POST /api/ens/records` | `$0`-gas Passki/WaaP/PQ-signed subname claim and bulk multi-chain record updates |
| `GET /ens-resolver/:sender/:data.json` | EIP-3668 / ENSIP-10 signed CCIP-Read gateway |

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
