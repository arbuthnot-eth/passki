# Brave Leo BYOM, Dual-Rail Base x402 + SuiPay AI, and Keyless Tempo MPP

This guide covers Passki's full HTTP 402 AI commerce stack — both **server-side** (how browsers and agents pay Passki for metered DeepSeek V4.1 Flash 1214 completions without accounts or API keys) and **client-side** (how a Passki agent pays third-party **Tempo MPP** and **Base x402** endpoints using a single keyless Ika 2PC-MPC dWallet).

---

## 1. Use Passki Inside Brave Leo (Bring Your Own Model) Today

Brave Leo already supports OpenAI-compatible custom endpoints via **Settings → Leo → Bring your own model (BYOM)**, and expects OpenAI Server-Sent Events (`stream: true`).

Passki's `POST https://passki.xyz/api/ai/v1/chat/completions` supports OpenAI SSE streaming (`stream: true`), standard OpenAI request/response shapes, and Bearer authentication using a `$0.50` prepaid 100-call pass — no account, email, or credit card required.

### Brave Leo BYOM Settings

| Field | Value |
|---|---|
| **Label** | `Passki DeepSeek V4.1 Flash` (any label) |
| **Model request name** | `deepseek-v4.1-flash-1214` |
| **Server endpoint** | `https://passki.xyz/api/ai/v1/chat/completions` |
| **Context size** | `4000` |
| **API key** | Your `$0.50` prepaid pass secret (optional for free tier; required for 100 prepaid calls) |

> **Why Context size `4000`?** Brave Leo can attach full webpage text to prompts. To prevent flat `$0.005`/call passes from losing money on unbounded inputs, Passki enforces a `16,000`-byte prompt cap (`PASS_MAX_PROMPT_BYTES`, including any assistant `reasoning_content`) on prepaid pass calls and a `128 KiB` raw HTTP body cap (`413 Payload Too Large`). Setting Brave Leo's Context size to `4000` keeps typical page-assisted queries comfortably inside the cap.

### DeepSeek `reasoning_content` Preservation & Tool-Calling Follow-Ups

DeepSeek V4.1 Flash 1214 can spend 10x+ output tokens when past assistant thinking (`reasoning_content`) is omitted during multi-step tool calling, and its chat template only retains prior `reasoning_content` when `tools` and native tool messages (`assistant.tool_calls` + `role: "tool"`) are present on the follow-up request:

- Incoming `assistant` turns preserve `reasoning_content` (normalizing `reasoning` → `reasoning_content`) and `tool_calls` (including standard OpenAI `content: null` assistant tool-call turns), alongside `role: "tool"` messages (`tool_call_id`, `name`), on both `/api/ai/v1/chat/completions` (JSON + SSE) and `/api/ai/v1/openrouter/deepseek-v4.1-flash-1214`.
- Multi-step Web3 tool-call follow-ups re-send `tools: PASSKI_WEB3_TOOLS` with native `tool_calls` + `role: "tool"` outputs and prior `reasoning_content` so Cloudflare Workers AI retains thinking state; responses return both `reasoning` and `reasoning_content` (plus `delta.reasoning_content` / `delta.tool_calls` on SSE), and the `/ai` console stores `reasoning_content` in conversation history.
- Paid `/api/ai/v1/openrouter/deepseek-v4.1-flash-1214` forwards caller-supplied `tools` and `tool_choice` to both Cloudflare Workers AI and the OpenRouter fallback, counts `tools`, `tool_choice`, and tool message bytes against the `16,000`-byte `PASS_MAX_PROMPT_BYTES` cap, and returns `tool_calls` in JSON and SSE responses.

### Privacy & Data Retention

Prompts and webpage text sent from Brave Leo pass through Passki's Cloudflare Worker to Cloudflare Workers AI (`@cf/deepseek-ai/deepseek-v4.1-flash-1214`) solely to generate the completion:

- **Not stored:** prompts, webpage content, system prompts, or model replies.
- **Prepaid pass calls (`Authorization: Bearer <secret>` or `X-Passki-Pass`):** Passki stores only the SHA-256 hash of the pass secret and the remaining call counter inside the `PasskiLicenseLedger` Durable Object — not the raw secret, not your IP address, and not your prompts.
- **Free calls (no pass):** Passki stores a daily token counter per salted IP hash (or verified `.passki.eth` name) plus receipt metadata (model, token counts, SHA-256 of the request body).

See the full disclosure page at [`https://passki.xyz/privacy`](https://passki.xyz/privacy).

### Buy a `$0.50` Brave Leo Pass in One Command (`passki-agent leo-pass`)

Instead of generating a secret and hashing it by hand, `@passki/agent` buys and verifies a 100-call prepaid pass in a single command (only the SHA-256 hash is sent to the purchase endpoint; the raw secret stays local and can be saved with `0600` permissions):

```bash
# Pay $0.50 USDC on Base mainnet via your agent's keyless Ika dWallet (zero local EVM key):
node public/passki-agent.mjs leo-pass my-agent --dwallet --save

# Or pay $0.50 USDC on Sui mainnet via SuiPay MPP (with stealth + sponsored gas):
node public/passki-agent.mjs leo-pass my-agent --suipay-grant 0x<grantId> --stealth --sponsor-gas --save

# Check remaining calls & expiry later (read-only):
node public/passki-agent.mjs leo-pass balance --secret-file ~/.passki/agents/my-agent.leo-pass.key
```

The command prints the exact 4 Brave Leo BYOM settings (`serverEndpoint`, `modelRequestName`, `contextSize`, `apiKey`), which you can also paste into `https://passki.xyz/ai` (stored in browser `sessionStorage` only) for live SSE streaming with a real-time calls-left indicator.

### Quick SSE Streaming Test

```bash
curl -N -X POST https://passki.xyz/api/ai/v1/chat/completions \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer <your-prepaid-pass-secret>' \
  -d '{
    "model": "deepseek-v4.1-flash-1214",
    "stream": true,
    "messages": [{"role": "user", "content": "Explain HTTP 402 in two sentences."}]
  }'
```

---

## 2. Dual-Rail Paid AI & Prepaid Passes (SuiPay MPP + Base Mainnet USDC x402 v2)

Passki's paid AI endpoints accept **two fail-closed on-chain USDC rails** with **zero server-held private keys**:

1. **SuiPay MPP on Sui Mainnet** (`WWW-Authenticate: Payment`, Sui USDC, supports `$0`-SUI sponsored gas and per-merchant stealth addresses).
2. **x402 v2 on Base Mainnet** (`PAYMENT-REQUIRED` header, `eip155:8453`, native Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, EIP-3009 `transferWithAuthorization`).

### Endpoints & Pricing

| Endpoint | Price (Standard) | Price (KYA-Signed `.passki.eth` Agent) | Description |
|---|---|---|---|
| `GET /api/ai/v1/openrouter/deepseek-v4.1-flash-1214` | — | — | Terms, pricing, and accepted payment rails |
| `POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214` | `$0.005` USDC | `$0.004` USDC | Single metered DeepSeek V4.1 Flash 1214 completion (JSON or `stream: true` SSE) |
| `GET /api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass` | — | — | Prepaid pass terms (`100` calls for `$0.50` USDC) |
| `POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash` | `$0.50` USDC | `$0.50` USDC | Mint/top-up a 100-call prepaid pass bound to `SHA-256(secret)` |
| `POST /api/ai/v1/chat/completions` | Free quota or 1 pass call | Free quota or 1 pass call | OpenAI-compatible JSON + SSE endpoint (accepts `Authorization: Bearer <secret>` or `X-Passki-Pass`) |

### Inspect the Dual-Rail `402 Payment Required` Challenge

```bash
# Single paid call ($0.005 USDC)
curl -i -X POST https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 \
  -H 'content-type: application/json' \
  -d '{"prompt":"Summarize EIP-3009 in one sentence."}'

# 100-call prepaid pass ($0.50 USDC) — hash is SHA-256 hex of your chosen secret
PASS_SECRET=$(openssl rand -hex 24)
PASS_HASH=$(printf '%s' "$PASS_SECRET" | sha256sum | awk '{print $1}')
curl -i -X POST "https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${PASS_HASH}"
```

When Base payout is configured on the gateway (`AI_BASE_PAYOUT_ADDRESS`), the `402` response advertises **both**:
- `WWW-Authenticate: Payment ...` (SuiPay MPP on Sui Mainnet)
- `PAYMENT-REQUIRED: <base64-json>` (x402 v2 `exact` scheme for Base Mainnet USDC `eip155:8453`)

### How Base USDC x402 v2 Verification Works (Zero Server Keys)

Passki verifies Base payments in `src/server/base-x402-verify.ts` without holding any EVM signing key on Cloudflare Workers:

1. **Facilitator mode (when `X402_FACILITATOR_URL` is configured):**
   - Passki first verifies the EIP-3009 `TransferWithAuthorization` typed-data signature locally (domain, `to === payout`, `value >= required`, valid time window, 32-byte nonce).
   - Passki submits a canonical reconstructed x402 v2 payload to the facilitator (`redirect: 'error'`) to broadcast the gasless EIP-3009 settlement.
   - Passki then **independently verifies the resulting Base mainnet transaction receipt via JSON-RPC** (`status === 0x1`, exact Base USDC `Transfer` + `AuthorizationUsed` logs, exact recipient/amount/nonce, timestamp checked against `receipt.blockTimestampMs`).
   - If the facilitator settled the transaction but Base RPC lags behind, Passki returns `503` with `payment.txHash` so the buyer can safely retry without paying twice.
2. **Buyer-submitted Base tx mode (works even with no facilitator):**
   - The buyer submits `USDC.transferWithAuthorization(...)` directly on Base mainnet and retries the request with `PAYMENT-SIGNATURE`, `X-PAYMENT-TX-HASH: 0x<txHash>`, and **cryptographic resource binding** via either:
     - `X-PAYMENT-SALT: <salt>` where the EIP-3009 nonce is `keccak256("passki:x402:" + resourceUrl + ":" + salt)`, **or**
     - `X-PAYMENT-BINDING: 0x<65-byte-eip191-sig>` signed by the payer address over `"passki:x402:claim\n" + resourceUrl + "\n" + txHash`.
   - Unsigned raw tx hashes are rejected (`402`) to prevent front-running or cross-endpoint replay.
3. **Atomic cross-endpoint replay protection:**
   - Every Base tx hash (and Sui digest) is checked and recorded atomically inside the `PasskiLicenseLedger` Durable Object across both single-call `tries` and `CallPasses.buy()`, closing single-call vs. prepaid-pass double-spend.

---

## 3. Keyless Ika dWallet Payer for Tempo MPP & Base x402 (`@passki/agent`)

With `@passki/agent`, a single **keyless Ika 2PC-MPC `secp256k1` dWallet** (owned on Sui by the agent's post-quantum ML-DSA-65 identity — **zero local EVM or Tempo private keys**) can pay both:

- **Tempo MPP (`method="tempo", intent="charge"`)** — e.g. OpenRouter programmatic credit purchases (`POST /api/v1/credits/purchases`), Stripe MPP services, Quicknode, and any `mppx` server.
- **Base Mainnet / Base Sepolia x402 v1 & v2 (`exact` EIP-3009 USDC)** — e.g. Brave Search API (`$0.005`/query) and Passki's own AI gateway.

### Protocol Features Supported in `packages/passki-agent/src/mpp-tempo.ts`

- **Dual-protocol auto-routing:** Automatically detects `PAYMENT-REQUIRED` (x402) and `WWW-Authenticate: Payment` (Tempo MPP) on HTTP `402`. Override precedence when a server advertises both with `--prefer-protocol mpp|x402`.
- **Non-clobbering auth headers:** Honors MPP challenge `header="Payment-Authorization"` (used by OpenRouter so `Authorization: Bearer <management-key>` is preserved alongside the MPP payment credential).
- **Tempo `0x76` AA transactions (`pull` & `push` modes):**
  - Supports **fee-sponsored (`feePayer: true`)** transactions (signs the Tempo fee-payer magic digest `0x78` so the server/facilitator pays gas) and **self-paid** transactions.
  - Supports **2D parallel nonce lanes** (`1 <= nonceKey < 2^192`, `nonce = 0n`) — no sequential nonce RPC lookup required and safe across Ika 2PC-MPC's ~10–20s signing ceremony (unlike TIP-1009 expiring nonces, which cap `validBefore` at 30 seconds).
  - Supports **multi-recipient `splits`** (batched atomic TIP-20 `calls` in one Tempo `0x76` tx) and **TIP-20 `transferWithMemo`** with official IETF `draft-tempo-charge-00` attribution memos (`0xef1ed712` prefix).
  - Supports **zero-dollar (`amount === 0`) EIP-712 v3 identity proofs** (`type: "proof"`).
  - Supports async `202 Accepted` responses and decodes `Payment-Receipt` headers.
- **Canonical Tempo USD TIP-20 tokens:**
  - **Tempo Mainnet (`4217`):** `OUSD` (`0x20c0000000000000000000006a37da5c996874be`), `USDC.e` (`0x20c000000000000000000000b9537d11c60e8b50`), `pathUSD` (`0x20c0000000000000000000000000000000000000`).
  - **Tempo Moderato Testnet (`42431`):** `OUSD`, `USDC` testnet (`0x20c0000000000000000000009e8d7eb59b783726`), `pathUSD`.

### CLI Examples (`passki-agent fetch --dwallet`)

```bash
# 1. One-time setup: create agent + keyless secp256k1 Ika dWallet (address works on Base AND Tempo)
node passki-agent.mjs init scout
node passki-agent.mjs dwallet create scout --curve secp256k1

# 2. Pay a Base x402 endpoint (e.g. Passki AI or Brave Search) with zero local EVM keys
node passki-agent.mjs fetch scout \
  https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 \
  --method POST --header 'content-type: application/json' \
  --data '{"prompt":"Summarize Tempo 2D nonces."}' \
  --dwallet --prefer-protocol x402 --max-price-usd 0.01

# 3. Buy a $0.50 Passki prepaid pass on Base USDC x402 for Brave Leo BYOM
PASS_SECRET=$(openssl rand -hex 24)
PASS_HASH=$(printf '%s' "$PASS_SECRET" | sha256sum | awk '{print $1}')
node passki-agent.mjs fetch scout \
  "https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${PASS_HASH}" \
  --method POST --dwallet --prefer-protocol x402 --max-price-usd 0.50
echo "Paste into Brave Leo BYOM API key: $PASS_SECRET"

# 4. Pay a Tempo MPP endpoint (e.g. OpenRouter credit purchase or Stripe MPP service)
node passki-agent.mjs fetch scout https://openrouter.ai/api/v1/credits/purchases \
  --method POST \
  --header "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY" \
  --header 'content-type: application/json' \
  --data '{"amount":5}' \
  --dwallet --prefer-protocol mpp --tempo-chain-id 4217 --max-price-usd 5.50

# 5. Enforce an on-chain Sui Move spend policy before Ika signs
node passki-agent.mjs fetch scout https://api.example.com/paid \
  --dwallet --max-price-usd 0.05 \
  --policy-id 0x<policyId> --card-id 1 --origin https://api.example.com
```

### SDK Example (`@passki/agent`)

```ts
import {
  PasskiAgent,
  createDWalletEvmX402Signer,
  dwalletX402Fetch,
} from '@passki/agent';

const agent = PasskiAgent.load('scout');
const signer = createDWalletEvmX402Signer(agent, dwalletMeta, {
  policy: { policyId: '0x...', cardId: 1, origin: 'https://openrouter.ai' },
});

const result = await dwalletX402Fetch(
  'https://openrouter.ai/api/v1/credits/purchases',
  {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENROUTER_MANAGEMENT_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ amount: 5 }),
  },
  signer,
  {
    preferProtocol: 'mpp',
    maxPriceUsd: 5.5,
    tempo: { expectedChainId: 4217, mode: 'pull' },
  },
);
```

### MCP Tool (`passki_dwallet_fetch`)

When running `passki-agent mcp --as scout`, Claude Code, Cursor, or any MCP client can invoke `passki_dwallet_fetch` directly:

- **Default spend ceiling:** `$1.00` USD backstop (`maxPriceUsd`) unless explicitly raised by the caller.
- **Origin pinning:** If an on-chain Move spend policy (`policyId` + `cardId`) is supplied, the MCP tool pins the policy's `origin` to the parsed `url`'s exact `origin` so a prompt injection cannot spoof policy attribution.
- **Operator-controlled RPC:** Model tool calls cannot redirect Tempo gas/broadcast RPC calls to arbitrary hosts; operators override the default public Tempo RPC exclusively via `PASSKI_TEMPO_RPC_URL` (which is also SSRF-validated against private/loopback/link-local hosts).
- **Fail-closed currency & gas checks:** Only canonical 6-decimal USD TIP-20 tokens on Tempo `4217` / `42431` are accepted by default (custom non-USD tokens fail closed when `maxPriceUsd` or a Move USD policy is set), and RPC gas fees are capped at `500 gwei`.

---

## 4. Operator Configuration (Cloudflare Workers)

All Base x402 configuration is optional; if unset, Passki cleanly advertises SuiPay-only and fails closed on Base payment attempts.

| Environment Variable / Secret | Required? | Purpose |
|---|---|---|
| `AI_BASE_PAYOUT_ADDRESS` | Required to enable Base x402 | Checksummed Base mainnet payout address (e.g. an Ika dWallet EVM address). Must be explicit — no fallback to unrelated receiver vars. |
| `BASE_RPC_URL` | Optional (defaults to `https://mainnet.base.org`) | Base mainnet JSON-RPC endpoint used to independently verify settled USDC receipts. |
| `X402_FACILITATOR_URL` | Optional | Standard x402 v2 facilitator base URL for gasless EIP-3009 settlement. When omitted, buyers can still pay via buyer-submitted bound Base txs (`X-PAYMENT-TX-HASH` + `X-PAYMENT-SALT`/`X-PAYMENT-BINDING`) or SuiPay. |
| `X402_FACILITATOR_API_KEY` | Optional | Bearer token forwarded to `X402_FACILITATOR_URL` if the facilitator requires auth. |
| `PASSKI_TEMPO_RPC_URL` | Optional (MCP agent side) | Operator-pinned Tempo JSON-RPC endpoint for `passki_dwallet_fetch`. |

---

## 5. Upstream Brave Leo `402 Payment Required` Gap

Today, Brave Leo BYOM works with Passki via the `$0.50` prepaid pass pasted into Leo's API key field. If a user points Leo directly at a per-call HTTP `402` endpoint (like Passki's `$0.005` route or any future x402/MPP model gateway), Brave Leo currently collapses `402 Payment Required` into a generic `ConnectionIssue` error inside `brave/brave-core`:

- `components/ai_chat/core/browser/engine/oai_api_client.cc` (`OAIAPIClient::MapResponseCodeToError`) only maps `401` (`InvalidAPIKey`), `429` (`RateLimitReached`), and `529` (`ServiceOverloaded`); all other non-2xx statuses including `402` fall through to `mojom::APIError::ConnectionIssue`.
- `components/ai_chat/core/common/mojom/common.mojom` (`enum APIError`) has no `PaymentRequired` variant yet.

Adding `mojom::APIError::PaymentRequired` (guarded in `oblivious_http_api_client.cc` so Brave-managed OHTTP models keep `ConnectionIssue`) is the minimal Phase 1 upstream change needed so Leo distinguishes paid endpoints from broken connections, paving the way for Phase 2 native Brave Wallet x402/MPP settlement. See [`BRAVE_PROPOSAL.md`](../BRAVE_PROPOSAL.md) for the broader browser-native roadmap.
