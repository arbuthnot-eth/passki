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
2. **Multi-Rail HTTP 402 Agentic Payments (SuiPay MPP + Base x402 v2 + Keyless Tempo MPP):**
   - **Server-side (zero server keys):** Fail-closed on-chain USDC settlement on **Sui Mainnet** (SuiPay MPP with `$0`-SUI sponsored gas and stealth addresses) and **Base Mainnet** (x402 v2 `eip155:8453` EIP-3009 USDC via facilitator or cryptographically resource-bound buyer tx) for `$0.005`/`$0.004` KYA AI calls and `$0.50` 100-call passes.
   - **Agent-side (`@passki/agent --dwallet`):** One **keyless Ika 2PC-MPC `secp256k1` dWallet** pays both **Tempo MPP** (`method="tempo", intent="charge"` — OpenRouter credits, Stripe MPP, Quicknode, `mppx`) and **Base x402** (Brave Search, Passki AI) with zero local EVM/Tempo private keys and optional on-chain Move spend policies.
3. **Brave Leo BYOM & OpenAI SSE Streaming:** Use Passki directly inside Brave Leo's Bring Your Own Model today via `POST /api/ai/v1/chat/completions` (`stream: true` SSE, `$0.50` prepaid pass in the API key field, `16,000`-byte prompt cap, zero prompt retention documented at [`/privacy`](https://passki.xyz/privacy)).
4. **Selective-Disclosure Post-Quantum Audit Trail:** Batched, Merkle-rooted ML-DSA-65 payment receipts anchored on Walrus and `passki.xyz/api/receipts/batch/:id` that verify publicly without revealing the agent's main identity unless selectively disclosed to an auditor.
5. **Cloudflare Code-Mode MCP & Key-Decoupled Multichain Custody:** Compact 24-capability search/execute index (`GET /api/capabilities.json`, `POST /mcp`), WebAuthn PRF ML-DSA-65 passkeys, ERC-5564 stealth receive, and a live Ethereum Mainnet ENSv2 CCIP-Read resolver across Sui, Ethereum, Base, Solana, Bitcoin, and TRON.
6. **Verified-human retention receipts:** Passkey viewers attest episode watches; series rank by who returns for episode 2 (`https://passki.xyz/shows`, `GET /api/shows/leaderboard`).

---

## Verify Live in 10 Seconds (No Keys, No Account)

```bash
# 1. Run the 6-check live mainnet scorecard (ML-DSA-65 self-test, live palias, FIPS 204, spot USD, dual HTTP 402, Walrus relay)
curl -fsSLO https://passki.xyz/passki-agent.mjs
node passki-agent.mjs doctor

# 2. Probe the dual-rail HTTP 402 AI route ($0.005 USDC — SuiPay MPP + Base USDC x402 v2) + RFC 9421 KYA headers
curl -i -X POST https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 \
  -H 'content-type: application/json' -d '{"prompt":"hello"}'

# 3. Inspect the 24-capability Cloudflare Code-Mode MCP catalog
curl -s https://passki.xyz/api/capabilities.json | jq '{version, count: (.capabilities | length)}'
```

| Live Surface | Link |
|---|---|
| Agent & developer docs + Sign in with Passki | [passki.xyz/developers](https://passki.xyz/developers) |
| Paid AI gateway (DeepSeek V4.1 Flash 1214 — SuiPay MPP + Base x402 v2) | [passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214](https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214) |
| OpenAI / Brave Leo BYOM endpoint (JSON + SSE + `$0.50` prepaid pass) | [passki.xyz/api/ai/v1/models](https://passki.xyz/api/ai/v1/models) · [passki.xyz/privacy](https://passki.xyz/privacy) |
| Cloudflare Code-Mode MCP catalog (24 capabilities) | [passki.xyz/api/capabilities.json](https://passki.xyz/api/capabilities.json) |
| Verified-human retention leaderboard | [passki.xyz/shows](https://passki.xyz/shows) · [passki.xyz/api/shows/leaderboard](https://passki.xyz/api/shows/leaderboard) |
| RFC 9421 ML-DSA-65 KYA JWKS (live agent) | [passki.xyz/api/kya/jwks/juno-agent](https://passki.xyz/api/kya/jwks/juno-agent) |
| Anchored PQ receipt batch (live mainnet proof) | [passki.xyz/api/receipts/batch/rb-20261221T082950Z-a319693503cbb37c](https://passki.xyz/api/receipts/batch/rb-20261221T082950Z-a319693503cbb37c) |
| Audit any `.eth` name for multichain / stealth / PQ records | [passki.xyz/check/brando.passki.eth](https://passki.xyz/check/brando.passki.eth) |
| Passkey wallet & universal handle | [passki.xyz](https://passki.xyz) · [passki.xyz/u/brando](https://passki.xyz/u/brando) |
| Passkey-signed spend mandates | [passki.xyz/mandates](https://passki.xyz/mandates) · [docs/spend-mandates.md](./docs/spend-mandates.md) |
| Full guides & architecture | [ARCHITECTURE.md](./ARCHITECTURE.md) · [docs/brave-leo-and-mpp.md](./docs/brave-leo-and-mpp.md) · [docs/agentic-commerce-rundown.md](./docs/agentic-commerce-rundown.md) · [docs/spend-mandates.md](./docs/spend-mandates.md) · [docs/grpc.md](./docs/grpc.md) |

---

## Quickstarts

### 1. Use Passki Inside Brave Leo (BYOM) — Pay Once, No Account

In Brave Browser (**Settings → Leo → Bring your own model**), add a custom model with:

- **Model request name:** `deepseek-v4.1-flash-1214`
- **Server endpoint:** `https://passki.xyz/api/ai/v1/chat/completions`
- **Context size:** `4000`
- **API key:** your `$0.50` 100-call prepaid pass secret (minted via SuiPay on Sui **or** Base Mainnet USDC x402 v2 at `POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash`; leave blank for free quota)

Passki streams standard OpenAI SSE chunks (`stream: true`), enforces a `16,000`-byte prompt cap on prepaid pass calls, and stores zero prompts or webpage text ([`/privacy`](https://passki.xyz/privacy)). See [`docs/brave-leo-and-mpp.md`](./docs/brave-leo-and-mpp.md) for the full walkthrough.

### 2. Pay Tempo MPP (OpenRouter / Stripe) & Base x402 with a Keyless Ika dWallet (`@passki/agent`)

One keyless Ika 2PC-MPC `secp256k1` dWallet (zero local EVM/Tempo private keys) pays both **Tempo MPP** (`method="tempo", intent="charge"`) and **Base x402** endpoints from CLI, SDK, or MCP (`passki_dwallet_fetch`):

```bash
# Create an agent and its keyless secp256k1 Ika dWallet (address works on Base AND Tempo)
node passki-agent.mjs init scout
node passki-agent.mjs dwallet create scout --curve secp256k1

# Pay a Tempo MPP endpoint (e.g. OpenRouter programmatic credits, Stripe MPP, mppx)
node passki-agent.mjs fetch scout https://openrouter.ai/api/v1/credits/purchases \
  --method POST --header "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY" \
  --header 'content-type: application/json' --data '{"amount":5}' \
  --dwallet --prefer-protocol mpp --tempo-chain-id 4217 --max-price-usd 5.50

# Pay a Base Mainnet USDC x402 endpoint (e.g. Passki AI or Brave Search)
node passki-agent.mjs fetch scout https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 \
  --method POST --header 'content-type: application/json' \
  --data '{"prompt":"Summarize RFC 9421 in one sentence."}' \
  --dwallet --prefer-protocol x402 --max-price-usd 0.01
```

Supports `feePayer: true` sponsored Tempo txs, 2D parallel nonce lanes, multi-recipient `splits`, `Payment-Authorization` header separation, TIP-20 `transferWithMemo` attribution memos, zero-dollar EIP-712 v3 proofs, and optional on-chain Move spend policies (`--policy-id`, `--card-id`, `--origin`). See [`packages/passki-agent/README.md`](./packages/passki-agent/README.md) and [`docs/brave-leo-and-mpp.md`](./docs/brave-leo-and-mpp.md).

### 3. Verify Incoming AI Agents on Any Cloudflare Worker, Hono, or Express App (`@passki/verify`)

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

### 4. Pay an HTTP 402 Endpoint Privately on Sui with Zero SUI Gas (`@passki/agent`)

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

### 5. Connect Any AI Agent via Cloudflare Code-Mode MCP

Hosted Streamable HTTP MCP: `POST https://passki.xyz/mcp` (exposes `passki_search_capabilities` + `passki_execute_capability` with strict allowlist + SSRF guard, alongside agent identity and payment tools).

Local stdio MCP (full agent identity, SuiPay, Base x402, Tempo MPP `passki_dwallet_fetch`, Walrus memory & receipts):
```json
{ "mcpServers": { "passki": { "command": "node", "args": ["passki-agent.mjs", "mcp", "--as", "scout"] } } }
```

### 6. Sign in with Passki (Browser + Server)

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

### 7. Standalone Primitives (`npm install passki`)

| Export / Package | Purpose |
|---|---|
| `packages/passki-verify` (`@passki/verify`) | Zero-dependency RFC 9421 + Web Bot Auth + human-approval verifier (`public/passki-verify.mjs`) |
| `packages/passki-agent` (`@passki/agent`) | Post-quantum agent CLI, SDK, SuiPay + Base x402 + keyless Ika dWallet Tempo MPP payer, Walrus receipts & memory (`public/passki-agent.mjs`) |
| `packages/passki-mcp` (`@passki/mcp`) | Zero-dependency stdio MCP server for agent wallets, identity, and payments |
| `passki/stealth` | Standalone ERC-5564 secp256k1 stealth addresses: meta-address, sender derive, O(1) view-tag scan, key recovery |
| `passki/pq` | Sui Protocol 145 NIST FIPS 204 ML-DSA-65 (`0x07`): derive, sign, verify, Bech32 + BIP-39 backup |
| `passki/embed` | One-line declarative pay button (`<script src="https://passki.xyz/embed.js" defer></script>`) |
| `passki` | Full browser passkey wallet modal, WaaP, IKA dWallet, and `.passki.eth` flows |

---

## Why Native Dual-Rail (SuiPay + Base x402) Instead of a Cross-Chain Swap Rail

x402 now has a NEAR Intents scheme (`exact` with `near-intents` delivery): the buyer pays a one-time deposit address on its own chain, and a solver swaps and delivers to the seller on another chain. We priced it against Passki's direct rails on 2026-12-22 with live 1Click dry-run quotes (USDC on Base paying USDC on Sui):

| | Passki Direct (SuiPay on Sui or x402 v2 on Base) | NEAR Intents |
| --- | --- | --- |
| One AI call ($0.005) | Settles directly on Sui or Base (`eip155:8453`) | Refused: minimum is about $0.15 |
| 100-call pass ($0.50) | Buyer pays $0.50 directly | Buyer deposits $0.5228 (+4.6%, including a refundable 0.5% slippage buffer), about 52 s |
| Who holds the money in between | No one: buyer's payment settles straight to Passki | The swap service; a deposit blocked by KYT screening is held and not returned automatically |
| What the seller verifies | The on-chain Sui tx or Base USDC EIP-3009 receipt itself, bound to this resource, used once | The buyer's deposit, but delivery is confirmed only by the swap service's status report |

Direct settlement on both Sui and Base works at `$0.005` per-call prices with no custodial swap intermediary. When moving balances between chains, Circle CCTP V2 moves native USDC 1:1 with no swap service in between.

## Core API Surface (`https://passki.xyz`)

| Group | Endpoints |
|---|---|
| **KYA & Web Bot Auth** | `POST /api/kya/verify`, `GET /api/kya/jwks/:name`, `GET /api/agent-human/agent/:name`, `POST /api/auth/verify` |
| **Paid AI, Leo BYOM & Passes** | `GET\|POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214` (SuiPay + Base x402 v2), `GET .../pass`, `POST .../pass/:hash`, `GET /api/ai/v1/models`, `POST /api/ai/v1/chat/completions` (JSON + SSE + Bearer pass), `POST /api/sponsor-gas`, `GET /privacy` |
| **Code-Mode MCP & Discovery** | `GET /api/capabilities.json`, `POST /mcp`, `GET /.well-known/mcp.json`, `GET /.well-known/x402.json`, `GET /llms.txt` |
| **Selective-Disclosure Receipts** | `POST /api/receipts/batch`, `GET /api/receipts/batch/:batchId`, `GET /api/receipts/agent/:name` |
| **Post-Quantum & Stealth** | `GET /api/pq/name/:name`, `POST /api/pq/verify`, `POST /api/ens/pq-bind`, `GET /api/stealth/roundtrip/:handle` |
| **ENSv2 CCIP-Read & Profiles** | `GET /ens-resolver/:sender/:data.json`, `GET /api/agent/resolve/:handle`, `GET /u/:handle`, `GET /check/:name` |

---

## Security & Custody Model

- **Zero user/agent private keys on Cloudflare:** Passkey ML-DSA-65 keys derive locally via WebAuthn PRF; agent keys stay local (`mode 0600`); cross-chain BTC/ETH/Base/Tempo/SOL custody uses IKA 2PC-MPC `DWalletCap` on Sui. Every build runs `scripts/check-no-private-keys.mjs`.
- **Fail-closed settlement & replay protection:** SuiPay MPP and Base Mainnet USDC x402 v2 proofs (facilitator or resource-bound buyer tx via `X-PAYMENT-SALT` / `X-PAYMENT-BINDING`) are verified on-chain (finalized tx, exact contract/event/recipient/amount/nonce/resource binding) and consumed atomically across single calls and prepaid passes inside serialized Cloudflare Durable Objects (`PasskiLicenseLedger`, `PasskiX402Hub`).
- **SSRF & PTB policy guards:** `passki_execute_capability` enforces an explicit read-only GET allowlist with manual-redirect blocking; Tempo RPC URLs block private/loopback/link-local hosts and cap gas at 500 gwei; `/api/sponsor-gas` inspects raw PTB bytecode (property-fuzzed in CI) with per-sender and global daily quotas.
- **Supply chain:** GitHub Actions runs `bun audit --audit-level=critical`, unit + fuzz tests, build checks, CodeQL, and OpenSSF Scorecard.
- **Vulnerability disclosure:** Report privately via [GitHub Security Advisories](https://github.com/arbuthnot-eth/passki/security/advisories/new) or see [`https://passki.xyz/.well-known/security.txt`](https://passki.xyz/.well-known/security.txt).

---

## Development

```bash
bun install --frozen-lockfile
bun test --timeout 15000  # 1,656 pass / 0 fail across 179 test files (8,132 assertions)
bun run build     # private-key guard + browser/agent/verify bundles + cache buster
```

## License

MIT
