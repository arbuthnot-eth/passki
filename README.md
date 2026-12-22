# passki

**Post-quantum agent identity, HTTP 402 commerce, and passkey wallets — running live on Cloudflare Workers, Sui Mainnet, and Ethereum Mainnet.**

[![npm](https://img.shields.io/npm/v/passki)](https://www.npmjs.com/package/passki)
[![Live](https://img.shields.io/badge/live-passki.xyz-22c55e)](https://passki.xyz)
[![Developers](https://img.shields.io/badge/docs-Developers-f97316)](https://passki.xyz/developers)
[![Architecture](https://img.shields.io/badge/read-ARCHITECTURE.md-8b5cf6)](./ARCHITECTURE.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> **Status:** mainnet beta, unaudited. Independent open-source protocol — not affiliated with Cloudflare, Stripe, Coinbase, Mysten Labs, Brave, or ENS Labs.

Passki gives **AI agents** and **humans** one cryptographic identity (`you.passki.eth`) with no seed phrases, no static API keys, and no server-held private keys:

1. **Know Your Agent (KYA) & Web Bot Auth (`@passki/verify`):** Zero-dependency [RFC 9421](https://www.rfc-editor.org/rfc/rfc9421) verifier for NIST FIPS 204 **ML-DSA-65** agents and IETF [Web Bot Auth](https://datatracker.ietf.org/doc/html/draft-ietf-webbotauth-httpsig-protocol-01) agents, with passkey human-approval checks (`agent.human`) and `$` step-up spend policies.
2. **Multi-Rail HTTP 402 Agentic Payments (SuiPay MPP + x402 v2):** Fail-closed on-chain USDC settlement on Sui Mainnet (with `$0`-SUI sponsored gas, stealth per-merchant addresses, and prepaid call passes) and Base Mainnet (EIP-3009 signed via IKA 2PC-MPC dWallets — zero local EVM keys).
3. **Selective-Disclosure Post-Quantum Audit Trail:** Batched, Merkle-rooted ML-DSA-65 payment receipts anchored on Walrus and `passki.xyz/api/receipts/batch/:id` that verify publicly without revealing the agent's main identity unless selectively disclosed to an auditor.
4. **Cloudflare Code-Mode MCP & Key-Decoupled Multichain Custody:** Compact 19-capability search/execute index (`GET /api/capabilities.json`, `POST /mcp`), WebAuthn PRF ML-DSA-65 passkeys, ERC-5564 stealth receive, and a live Ethereum Mainnet ENSv2 CCIP-Read resolver across Sui, Ethereum, Base, Solana, Bitcoin, and TRON.

---

## Verify Live in 10 Seconds (No Keys, No Account)

```bash
# 1. Run the 6-check live mainnet scorecard (ML-DSA-65 self-test, live palias, FIPS 204, spot USD, dual HTTP 402, Walrus relay)
curl -fsSLO https://passki.xyz/passki-agent.mjs
node passki-agent.mjs doctor

# 2. Probe a live HTTP 402 SuiPay AI route ($0.005 USDC for DeepSeek V4.1 Flash 1214) + RFC 9421 KYA headers
curl -i -X POST https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 \
  -H 'content-type: application/json' -d '{"prompt":"hello"}'

# 3. Inspect the 19-capability Cloudflare Code-Mode MCP catalog
curl -s https://passki.xyz/api/capabilities.json | jq '{version, count: (.capabilities | length)}'
```

| Live Surface | Link |
|---|---|
| Agent & developer docs + Sign in with Passki | [passki.xyz/developers](https://passki.xyz/developers) |
| Paid AI gateway (DeepSeek V4.1 Flash 1214 via SuiPay MPP) | [passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214](https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214) |
| Cloudflare Code-Mode MCP catalog (19 capabilities) | [passki.xyz/api/capabilities.json](https://passki.xyz/api/capabilities.json) |
| RFC 9421 ML-DSA-65 KYA JWKS (live agent) | [passki.xyz/api/kya/jwks/juno-agent](https://passki.xyz/api/kya/jwks/juno-agent) |
| Anchored PQ receipt batch (live mainnet proof) | [passki.xyz/api/receipts/batch/rb-20261221T082950Z-a319693503cbb37c](https://passki.xyz/api/receipts/batch/rb-20261221T082950Z-a319693503cbb37c) |
| Audit any `.eth` name for multichain / stealth / PQ records | [passki.xyz/check/brando.passki.eth](https://passki.xyz/check/brando.passki.eth) |
| Passkey wallet & universal handle | [passki.xyz](https://passki.xyz) · [passki.xyz/u/brando](https://passki.xyz/u/brando) |
| Full architecture & threat model | [ARCHITECTURE.md](./ARCHITECTURE.md) · [docs/agentic-commerce-rundown.md](./docs/agentic-commerce-rundown.md) |

---

## Quickstarts

### 1. Verify Incoming AI Agents on Any Cloudflare Worker, Hono, or Express App (`@passki/verify`)

Zero dependencies, no account, no API key. Checks both Passki ML-DSA-65 and IETF Web Bot Auth RFC 9421 signatures, single-use replay protection, and passkey human-approval status:

```js
// curl -fsSLO https://passki.xyz/passki-verify.mjs
import { requireAgent } from './passki-verify.mjs';

export default {
  fetch: requireAgent((request, agent) => new Response('Hello ' + (agent.name ?? agent.agentUrl)), {
    origin: 'https://shop.example', // prevents cross-site signature replay
    human: true,                    // require a human passkey approval on the agent
    maxAutonomousUsd: 5,            // step-up above $5
  }),
};
```

See [`packages/passki-verify/README.md`](./packages/passki-verify/README.md) for `verifyAgent()` and Express middleware (`expressAgent`).

### 2. Pay an HTTP 402 Endpoint Privately with Zero SUI Gas (`@passki/agent`)

```bash
# Derive an app-scoped ML-DSA-65 stealth address (holds $0.00 SUI)
node passki-agent.mjs suipay stealth-address juno-agent passki.xyz

# Pay $0.005 USDC via SuiPay grant with Passki-sponsored gas and queue a PQ receipt
node passki-agent.mjs fetch juno-agent \
  https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 \
  --method POST --data '{"prompt":"Summarize RFC 9421 in one sentence."}' \
  --suipay-grant 0x<grantId> --stealth --sponsor-gas --walrus-receipt-queue

# Anchor the selective-disclosure stealth receipt batch
node passki-agent.mjs receipts flush juno-agent \
  --stealth --stealth-scope passki.xyz --commit-palias --passki-anchor
```

### 3. Connect Any AI Agent via Cloudflare Code-Mode MCP

Hosted Streamable HTTP MCP: `POST https://passki.xyz/mcp` (exposes `passki_search_capabilities` + `passki_execute_capability` with strict allowlist + SSRF guard, alongside agent identity and payment tools).

Local stdio MCP:
```json
{ "mcpServers": { "passki": { "command": "node", "args": ["packages/passki-mcp/index.mjs"] } } }
```

### 4. Sign in with Passki (Browser + Server)

```html
<script src="https://passki.xyz/login.js"></script>
<script type="module">
  const nonce = await (await fetch('/auth/nonce')).text();
  const login = await Passki.signIn({ nonce }); // passkey / wallet / ML-DSA-65
  await fetch('/auth/passki', { method: 'POST', body: JSON.stringify(login) });
</script>
```

```ts
const r = await fetch('https://passki.xyz/api/auth/verify', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ ...login, domain: 'yourapp.com', nonce }),
}).then((res) => res.json()); // { ok, name: 'brando.passki.eth', address, postQuantum, scheme }
```

### 5. Standalone Primitives (`npm install passki`)

| Export / Package | Purpose |
|---|---|
| `packages/passki-verify` (`@passki/verify`) | Zero-dependency RFC 9421 + Web Bot Auth + human-approval verifier (`public/passki-verify.mjs`) |
| `packages/passki-agent` (`@passki/agent`) | Post-quantum agent CLI, SDK, SuiPay/x402 client, IKA dWallet signer, Walrus receipts & memory (`public/passki-agent.mjs`) |
| `packages/passki-mcp` (`@passki/mcp`) | Zero-dependency stdio MCP server for agent wallets, identity, and payments |
| `passki/stealth` | Standalone ERC-5564 secp256k1 stealth addresses: meta-address, sender derive, O(1) view-tag scan, key recovery |
| `passki/pq` | Sui Protocol 145 NIST FIPS 204 ML-DSA-65 (`0x07`): derive, sign, verify, Bech32 + BIP-39 backup |
| `passki/embed` | One-line declarative pay button (`<script src="https://passki.xyz/embed.js" defer></script>`) |
| `passki` | Full browser passkey wallet modal, WaaP, IKA dWallet, and `.passki.eth` flows |

---

## Why SuiPay Instead of a Cross-Chain Swap Rail

x402 now has a NEAR Intents scheme (`exact` with `near-intents` delivery): the buyer pays a one-time deposit address on its own chain, and a solver swaps and delivers to the seller on another chain. We priced it against Passki's rail on 2026-12-22 with live 1Click dry-run quotes (USDC on Base paying USDC on Sui). The Passki column is for a buyer that already holds USDC on Sui:

| | Passki (SuiPay on Sui) | NEAR Intents |
| --- | --- | --- |
| One AI call ($0.005) | Settles in one Sui transaction | Refused: minimum is about $0.15 |
| 100-call pass ($0.50) | Buyer pays $0.50 | Buyer deposits $0.5228 (+4.6%, including a refundable 0.5% slippage buffer), about 52 s |
| Who holds the money in between | No one: the buyer's transaction pays Passki directly | The swap service; a deposit blocked by KYT screening is held and not returned automatically |
| What the seller verifies | The payment on Sui itself, bound to this offer, used once | The buyer's deposit, but delivery is confirmed only by the swap service's status report |

Passki's rail is the one that works at per-call prices. A buyer holding USDC on another chain first moves it to Sui with Circle CCTP V2, which moves native USDC with no swap service in between; that transfer has its own fee and wait, not priced here.

## Core API Surface (`https://passki.xyz`)

| Group | Endpoints |
|---|---|
| **KYA & Web Bot Auth** | `POST /api/kya/verify`, `GET /api/kya/jwks/:name`, `GET /api/agent-human/agent/:name`, `POST /api/auth/verify` |
| **Paid AI & SuiPay MPP** | `GET\|POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214`, `GET .../pass`, `POST .../pass/:hash`, `GET /api/ai/v1/models`, `POST /api/ai/v1/chat/completions`, `POST /api/sponsor-gas` |
| **Code-Mode MCP & Discovery** | `GET /api/capabilities.json`, `POST /mcp`, `GET /.well-known/mcp.json`, `GET /.well-known/x402.json`, `GET /llms.txt` |
| **Selective-Disclosure Receipts** | `POST /api/receipts/batch`, `GET /api/receipts/batch/:batchId`, `GET /api/receipts/agent/:name` |
| **Post-Quantum & Stealth** | `GET /api/pq/name/:name`, `POST /api/pq/verify`, `POST /api/ens/pq-bind`, `GET /api/stealth/roundtrip/:handle` |
| **ENSv2 CCIP-Read & Profiles** | `GET /ens-resolver/:sender/:data.json`, `GET /api/agent/resolve/:handle`, `GET /u/:handle`, `GET /check/:name` |

---

## Security & Custody Model

- **Zero user/agent private keys on Cloudflare:** Passkey ML-DSA-65 keys derive locally via WebAuthn PRF; agent keys stay local (`mode 0600`); cross-chain BTC/ETH/Base/SOL custody uses IKA 2PC-MPC `DWalletCap` on Sui. Every build runs `scripts/check-no-private-keys.mjs`.
- **Fail-closed settlement & replay protection:** SuiPay MPP and x402 proofs are verified on-chain (finalized tx, exact package/event/recipient/amount/challenge binding) and consumed atomically inside serialized Cloudflare Durable Objects (`PasskiLicenseLedger`, `PasskiX402Hub`).
- **SSRF & PTB policy guards:** `passki_execute_capability` enforces an explicit read-only GET allowlist with manual-redirect blocking; `/api/sponsor-gas` inspects raw PTB bytecode (property-fuzzed in CI) with per-sender and global daily quotas.
- **Supply chain:** GitHub Actions runs `bun audit --audit-level=critical`, unit + fuzz tests, build checks, CodeQL, and OpenSSF Scorecard.
- **Vulnerability disclosure:** Report privately via [GitHub Security Advisories](https://github.com/arbuthnot-eth/passki/security/advisories/new) or see [`https://passki.xyz/.well-known/security.txt`](https://passki.xyz/.well-known/security.txt).

---

## Development

```bash
bun install --frozen-lockfile
bun test          # 1,592 pass / 0 fail across 170 test files (7,724 assertions)
bun run build     # private-key guard + browser/agent/verify bundles + cache buster
```

## License

MIT
