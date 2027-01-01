# Passki Agentic Commerce — Project Rundown

> **Living document.** Last updated: 2026-12-21, after [PR #259](https://github.com/arbuthnot-eth/passki/pull/259) merged into `master` (`8de3bc7`) and went live on [passki.xyz](https://passki.xyz/) (`?v=8de3bc7`).
> Update this file whenever an agentic-commerce PR merges. All costs are in US dollars (`$`).

## Verify Live in 3 Seconds

Any Brave engineer or grant reviewer can check the whole stack live, read-only, with no keys and no payments:

```sh
curl -fsSLO https://passki.xyz/passki-agent.mjs
node passki-agent.mjs doctor                 # human scorecard; add --json for CI
node passki-agent.mjs doctor juno-agent      # also audits the local key file (mode 0600) and $0 receipt queue
```

`passki-agent doctor [agent] [--api URL] [--palias NAME] [--json]` (SDK `runAgentDoctor()`, MCP `passki_doctor`) runs five fast checks, plus a sixth local audit when an agent is named:

| Check | What it proves |
| --- | --- |
| `ml_dsa_65_self_test` | An ephemeral in-memory ML-DSA-65 key signs a receipt; the SHA-256 hash and signature verify, and a tampered copy is rejected (`$0`, no disk writes) |
| `web_bot_auth_self_test` | An ephemeral Ed25519 key signs RFC 9421 Web Bot Auth headers (`tag="web-bot-auth"`); a local verify succeeds, and tampered or expired copies are rejected |
| `passki_api_health` | `GET https://passki.xyz/` returns 200 and `juno-agent.passki.eth` has a live ML-DSA-65 palias binding |
| `http_402_dual_challenge` | `GET /api/license/brando/ep-1-notes` returns HTTP 402 with both x402 `PAYMENT-REQUIRED` and SuiPay MPP `WWW-Authenticate: Payment`, with the quoted price in `$` |
| `usd_price_feed` | Live SUI/USD spot price used for `$` amounts and dollar caps |
| `walrus_mainnet_relay` | Mysten mainnet upload-relay tip for a 2 KB receipt at the ~64 MiB RedStuff floor, standalone and amortized per receipt across 1,000 batched receipts, in `$` |
| `local_agent_audit` | Key file present with mode `0600` (checked with `stat` only; key bytes are never read) and pending `$0`-queued receipts with their `$` total |

Each check reports `PASS` / `WARN` / `FAIL` and its latency; the command exits `1` if any check fails. Invalid `--api` values (non-http(s)) are rejected before any request.

The anchored receipt trail can be checked from the same download, read-only:

```sh
node passki-agent.mjs verify-receipt rb-20261221T082950Z-a319693503cbb37c --online   # fetch + verify the anchored $0.003 mainnet receipt batch
```

Or open the public proof in a browser: [anchored batch `rb-20261221T082950Z-a319693503cbb37c`](https://passki.xyz/api/receipts/batch/rb-20261221T082950Z-a319693503cbb37c) and the [juno-agent receipt feed](https://passki.xyz/api/receipts/agent/juno-agent).

Re-checked live on 2026-12-21 against `passki.xyz` (`?v=8de3bc7`):

| Command | Result |
| --- | --- |
| `passki-agent doctor juno-agent` | **6/6 passed** (682 ms right after the #259 deploy; 1,128 ms on the later re-check). Live quotes: x402 `~$0.0058` SUI, SuiPay `$0.01` USDC, SUI/USD `$0.5767`, Walrus relay tip `~$0.00151` standalone / `~$0.0000015` per receipt across 1,000 receipts, key file `0600` |
| `passki-agent verify-receipt rb-20261221T082950Z-a319693503cbb37c --online` | `ok: true`, `kind: "batch"`, 1 receipt (tx `C1rWtiiTAWrzMypUZo4GKPpXkVvTMffaxAMsuuZauhBD`) verified, `binding.bound: true` for `juno-agent.passki.eth` |

## 1. Overview

**Passki Agentic Commerce** gives AI agents a verifiable identity, a way to pay per request across several
payment rails, dollar-denominated spending limits, and a tamper-evident audit trail:

- **Human-readable paliases.** Each agent is a *palias* (payment alias), such as `juno-agent.passki.eth`, with a
  public profile at a wildcard subdomain such as [https://juno-agent.passki.xyz/](https://juno-agent.passki.xyz/).
- **Post-quantum identity.** Agents hold their own Sui ML-DSA-65 key (Sui signature flag `0x07`, live on mainnet
  since protocol 145). The key is generated and kept on the agent's machine (`~/.passki/agents/<name>.json`, mode
  `0600`); passki.xyz only ever sees signatures. The palias binds the name to that key through the
  `passki.pq` record, which anyone can look up at `GET https://passki.xyz/api/pq/name/<palias>`.
- **Multi-rail HTTP 402 settlement.** Sui x402 (USDC and SUI), Base mainnet and Base Sepolia x402 (EIP-3009 USDC),
  and SuiPay (Mysten's Sui Agent Payments) MPP, with server-side SuiPay verification and optional gas sponsorship.
- **`$` spend controls.** Per-request dollar ceilings (`--max-price-usd` / `maxPriceUsd`) and paid responses
  that report `amountUsd` / `amountUsdFormatted`.
- **Batched post-quantum audit trail.** Every payment can produce an ML-DSA-65 signed receipt. Receipts are signed and
  queued locally at `$0`, then flushed as one Merkle-rooted, ML-DSA-65 signed batch, either to Walrus or to the
  server-verified Passki anchor (`--passki-anchor`), which gives each batch a public verification URL on `passki.xyz`.

Status: mainnet beta, unaudited, single maintainer (see [README.md](../README.md)).

## 2. Architecture and shipped stack

### 2.1 Identity and paliases

| Piece | Detail |
| --- | --- |
| Name | `<name>.passki.eth` ENS subname (CCIP-Read, `$0` ETH gas to claim) |
| Profile | `<name>.passki.xyz` (zone route `*.passki.xyz/*`) |
| Key | ML-DSA-65 post-quantum Sui key, stored locally with mode `0600` |
| Binding | `passki.pq` text record → `GET /api/pq/name/<name>`, verify with `POST /api/pq/verify` |
| Personas | One owner can delegate persona-name claims to an agent (`passki-agent persona …`) |

Package: [`packages/passki-agent`](../packages/passki-agent/README.md).

### 2.2 Payment rails

| Rail | Networks / assets | Buyer side | Server side |
| --- | --- | --- | --- |
| x402 on Sui | `sui:mainnet` USDC and SUI | `PasskiAgent.fetch`, CLI `passki-agent fetch`, MCP `passki_x402_fetch` | `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` |
| x402 on Base | Base mainnet (`eip155:8453`) and Base Sepolia (`eip155:84532`) USDC, gasless EIP-3009 `transferWithAuthorization` | Same `fetch` path once an EVM key is configured (`passki-agent evm-key <agent> --generate`); `--prefer-network base` | x402 v1 `X-PAYMENT` / v2 `PAYMENT-SIGNATURE` |
| SuiPay MPP | Sui mainnet USDC, delegate grant or direct rail | `PasskiAgent.fetchWithSuiPay`, `--suipay-grant`, MCP `passki_suipay_fetch` | `src/server/suipay-verify.ts`, fail-closed on-chain checks, replay protection |
| Gas sponsorship | SuiPay delegate settlements | `--sponsor-gas` / `sponsorGas: true`, `executeSponsoredTransaction` | `POST /api/sponsor-gas` with `evaluateSuiPaySponsoredSettlement` (`src/server/sponsor-policy.ts`) |

Details: [docs/suipay-integration.md](./suipay-integration.md).

Compared with x402's NEAR Intents scheme (live 1Click quotes, 2026-12-22): a $0.005 call is refused there (minimum about $0.15), a $0.50 pass needs a $0.5228 deposit (including a refundable slippage buffer) and about 52 s, and the swap service holds the funds until delivery. SuiPay settles the $0.005 call in one Sui transaction straight to Passki. See the [README comparison](../README.md#why-suipay-instead-of-a-cross-chain-swap-rail).

### 2.3 On-chain guardrails: AgentVault

[`contracts/passki-alias/sources/agent_vault.move`](../contracts/passki-alias/sources/agent_vault.move) defines a
shared `AgentVault` whose heir is a shared `PasskiAlias`. The agent's address never holds the funds. The heir
sets a lease, hard TTL, rolling spend window, window limit, per-payment cap and optional payTo allowlist, and can
freeze, revoke or reclaim. The agent can only `spend` within those limits and `heartbeat` its lease. Anyone can
sweep a dead vault back to the heir.

It is wired into the SDK (`src/agent-vault.ts`), the Settings UI (**Agent Vaults**), the CLI
(`passki-agent vault-status`) and MCP (`passki_agent_vault_status`). **`passki_alias` is not yet published on Sui
mainnet**: `PASSKI_ALIAS_MAINNET_PACKAGE` is `null`, so every builder fails closed with
`AgentVaultNotPublishedError` until a package id is supplied. See [docs/agent-vault.md](./agent-vault.md).

The vault now also binds a passkey-signed spend mandate (`bind_mandate`): lifetime total cap, optional
category allowlist, and the mandate hash. Daily window, per-tx cap, expiry, payee allowlist and revocation
were already enforced on `spend`. See [docs/spend-mandates.md](./spend-mandates.md).

### 2.4 Dollar-denominated spend controls

- `--max-price-usd <dollars>` (CLI), `maxPriceUsd` (SDK `fetch` / `fetchWithSuiPay`, MCP `passki_x402_fetch`
  and `passki_suipay_fetch`).
- USDC (Sui, Base, SuiPay) is compared exactly with 6-decimal math.
- SUI payments are checked against the live SUI/USD spot price (Coinbase, cached 60 s). If a `$` cap was requested
  and the price cannot be fetched, the agent refuses to pay (fails closed).
- Paid results carry `amountUsd` / `amountUsdFormatted`, e.g. `"$0.005"` for USDC or `"~$0.003"` for SUI.
- Helpers in `packages/passki-agent/src/usd.ts`: `formatUsd`, `usdcBaseUnitsToUsd`, `usdToUsdcBaseUnits`,
  `suiMistToUsd`, `usdToSuiMist`, `fetchSuiUsdPrice`, `formatPaymentAmountUsd`.

### 2.5 Two-tier post-quantum Walrus receipt log

Details: [docs/walrus-receipts.md](./walrus-receipts.md).

1. **Tier 1, per payment, `$0`:** `--walrus-receipt-queue` (SDK `walrusReceipt: { mode: 'queue' }`, MCP
   `walrusReceipt: { mode: "queue" }`) signs the ML-DSA-65 receipt and appends it to
   `~/.passki/receipts/<agent>/pending.jsonl` (file `0600`, directory `0700`).
2. **Tier 2, flush:** `passki-agent receipts flush <agent>` bundles all pending receipts into one
   `passki-receipt-batch/v1` envelope with a SHA-256 Merkle root, signs it with a distinct domain prefix
   (`Passki Walrus Agent Receipt Batch v1`), and stores it as one Walrus blob. Archives go to
   `flushed/<batchId>.json`; failures keep the queue and save `flushed/<batchId>.unpublished.json`.
3. **Inspect and verify:** `passki-agent receipts status <agent>`; `passki-agent verify-receipt` and MCP
   `passki_verify_receipt` auto-detect single receipts and batch bundles (`--online` also checks the palias binding).
4. **Single high-value receipts** can still be published immediately with `--walrus-receipt`.
5. **Passki receipt batch anchor ([#259](https://github.com/arbuthnot-eth/passki/pull/259)):**
   `passki-agent receipts flush <agent> --passki-anchor` (SDK `flushReceiptBatch(agent, signer, { passkiAnchor: true })`,
   MCP `passki_flush_receipt_batch` with `{ "passkiAnchor": true }`) posts the signed batch to
   `POST /api/receipts/batch` instead of Walrus. The Worker (`src/server/receipt-batch-anchor.ts`) anchors it only
   when every check passes, failing closed: 256 KiB size cap and strict `passki-receipt-batch/v1` schema;
   `batchHash` equals SHA-256 of the canonical body and the Merkle root recomputes over the ordered receipt hashes;
   the ML-DSA-65 batch signature verifies; every inner receipt's hash and ML-DSA-65 signature verify under the batch
   signer; and the signer is the ML-DSA-65 key bound (`passki.pq`) to the agent's palias. It is stored in the existing
   `PASSKI_X402_HUB` Durable Object (SQLite) with no new Cloudflare binding or migration, and is best-effort mirrored
   to Walrus when `WALRUS_PUBLISHER_URL` is configured. Anyone can read
   `GET /api/receipts/batch/:batchId` or the per-palias feed `GET /api/receipts/agent/:name`;
   `passki-agent verify-receipt <rb-...>` (MCP `passki_verify_receipt` with `batchId`) fetches and verifies an
   anchored batch. Because each ML-DSA-65 receipt is about 7 KB, one anchored batch holds about 30 receipts; larger
   sets flush more often or publish to Walrus directly. The agent needs no SUI and no Walrus publisher token, so
   anchoring costs the agent `$0`.
6. **Mysten mainnet upload relay:** `passki-agent walrus-relay [--bytes N] [--receipts N]` quotes the live relay tip
   in `$`; `--walrus-upload-relay` / `--walrus-max-tip-usd` apply a fail-closed `$` tip cap. The estimator uses
   the real ~64 MiB RedStuff encoded floor for 1,000-shard mainnet. Note: Mysten's
   `POST /v1/blob-upload-relay` requires the blob to be registered on Sui first (`uploadRelay.registerBlob`), or an
   authenticated publisher, or Passki's sponsored `PUT /api/aggron/publish`.

## 3. Verified mainnet proof and economics (in `$`)

### 3.1 Live mainnet post-quantum x402 payment

| Field | Value |
| --- | --- |
| Payer | `juno-agent.passki.eth`, `0xac58ecd0d8a9312387f15512ad63a4503b6ca0fe800a2be53cfded01e35dc2cc` |
| Seller | `brando.passki.eth`, resource `https://passki.xyz/api/license/brando/catalog-card` |
| Payment | `5000000` MIST = 0.005 SUI ≈ **`$0.003`** |
| Sui gas (net) | 1,088,099 MIST ≈ **`$0.00065`** |
| Transaction | [C1rWtiiTAWrzMypUZo4GKPpXkVvTMffaxAMsuuZauhBD](https://suiscan.xyz/mainnet/tx/C1rWtiiTAWrzMypUZo4GKPpXkVvTMffaxAMsuuZauhBD) (SUCCESS, 2026-12-20 05:02 ET) |
| License receipt | `lic_C1rWtiiTAWrzMypU` (`postQuantum: true`, `agentName: juno-agent.passki.eth`) |

The ML-DSA-65 signed Walrus receipt envelope for this payment was re-verified on 2026-12-20 with
`verifyAgentReceipt(envelope, { online: true })`: hash, signature and signer all valid, and the signer bound to
`juno-agent.passki.eth`. That envelope was signed but **not** stored on Walrus, because every public publisher
attempt failed at the time (this is what motivated [#252](https://github.com/arbuthnot-eth/passki/pull/252) and the
upload-relay support in [#254](https://github.com/arbuthnot-eth/passki/pull/254)).

### 3.2 Live HTTP 402 dual challenge

`GET https://passki.xyz/api/license/brando/ep-1-notes` returns HTTP 402 with both the x402 v2 `PAYMENT-REQUIRED`
header (Sui mainnet, `0.01` SUI at the time of checking) and the SuiPay MPP `WWW-Authenticate: Payment … realm="suipay"`
challenge (mainnet USDC, delegate and direct rails).

### 3.3 Walrus mainnet storage economics

Checked live on 2026-12-20: Walrus mainnet Epoch 46, 1,000 shards, `write_price_per_unit_size` 190,248 FROST,
`storage_price_per_unit_size` 104,592 FROST; WAL ≈ `$0.0206`, SUI ≈ `$0.597`.

| Component | Standalone 2 KB receipt (hits the ~64 MiB floor) |
| --- | --- |
| One-time write fee | `$0.00025` |
| Storage | `$0.00014` per 14-day epoch (≈ `$0.00069` for 5 epochs) |
| Mysten upload-relay tip | `~$0.00157` (2,621,440 MIST, live quote) |
| Sui gas (register + certify) | `~$0.001`–`$0.003` (estimate) |
| **All-in** | **`~$0.003`–`$0.005`** |

| Receipts in one blob | Approx. all-in cost per receipt |
| --- | --- |
| 1 | ~`$0.003`–`$0.005` |
| 100 | ~`$0.00003`–`$0.00005` |
| 1,000 (~2 MB of ML-DSA-65 receipts) | ~`$0.000003`–`$0.000005` (≈ **`$0.000004`**), relay tip ≈ **`$0.00000157`** per receipt |

Because a standalone receipt can cost more to store than the micropayment itself, the two-tier design batches
micropayment receipts and publishes high-value receipts immediately.

### 3.4 Live anchored mainnet receipt proof (2026-12-21)

After #259 was deployed, the ML-DSA-65 receipt for the `$0.003` mainnet payment in 3.1 was flushed as a one-receipt
batch and anchored on Passki, so it is now publicly verifiable.

| Field | Value |
| --- | --- |
| Batch ID | `rb-20261221T082950Z-a319693503cbb37c` (anchored 2026-12-21 03:29 ET) |
| Public batch URL | [https://passki.xyz/api/receipts/batch/rb-20261221T082950Z-a319693503cbb37c](https://passki.xyz/api/receipts/batch/rb-20261221T082950Z-a319693503cbb37c) |
| Public agent feed | [https://passki.xyz/api/receipts/agent/juno-agent](https://passki.xyz/api/receipts/agent/juno-agent) |
| Palias / signer | `juno-agent.passki.eth`, `0xac58ecd0d8a9312387f15512ad63a4503b6ca0fe800a2be53cfded01e35dc2cc` |
| Inner payment | [`C1rWtiiTAWrzMypUZo4GKPpXkVvTMffaxAMsuuZauhBD`](https://suiscan.xyz/mainnet/tx/C1rWtiiTAWrzMypUZo4GKPpXkVvTMffaxAMsuuZauhBD): **`$0.003`** (0.005 SUI) + **`$0.00065`** gas, from `juno-agent.passki.eth` to `brando.passki.eth` |
| Merkle root | `93b52c0590f11cd00465ff28387885f045333b50bff0b4b6ba55293b463210b1` |
| Batch hash | `8e7b28bd51f59b2a2933972e5b465100639f54f8e780cf2f9f67da9c03ad5792` |
| Cost to anchor | `$0` for the agent (no SUI, no Walrus publisher token) |
| Verification | `passki-agent verify-receipt rb-20261221T082950Z-a319693503cbb37c --online` → `ok: true`, receipt and batch signatures valid, `bound: true` |

This closes the gap noted in 3.1: the signed receipt that could not be stored on a public Walrus publisher now has a
public, independently verifiable home.

## 4. Shipped PR ledger

| PR | Title | Outcome | Status |
| --- | --- | --- | --- |
| [#246](https://github.com/arbuthnot-eth/passki/pull/246) | Integrate live SuiPay (Sui Agent Payments) into Passki | SuiPay protocol module, agent SDK, CLI, MCP, Settings UI | Merged (`4b9463c`) |
| [#247](https://github.com/arbuthnot-eth/passki/pull/247) | Sponsor SUI gas for SuiPay delegate settlements (zero-SUI PQ agent paliases) | `/api/sponsor-gas` SuiPay policy, `--sponsor-gas` | Merged (`1f2f8eb`) |
| [#248](https://github.com/arbuthnot-eth/passki/pull/248) | ML-DSA-65 signed Walrus receipt log for SuiPay and x402 agent payments | Signed receipt envelope, `verify-receipt` | Merged (`4149a52`) |
| [#249](https://github.com/arbuthnot-eth/passki/pull/249) | feat(passki-agent): Base (EIP-3009 USDC) x402 buyer support | Base mainnet + Base Sepolia x402 buyer | Merged (`437e450`) |
| [#250](https://github.com/arbuthnot-eth/passki/pull/250) | feat(server): add server-side SuiPay MPP payment verification | Fail-closed server verification, dual 402 challenge | Merged (`ce60efc`) |
| [#251](https://github.com/arbuthnot-eth/passki/pull/251) | feat(agent-vault): wire passki_alias::agent_vault into the SDK, Settings UI, and @passki/agent | AgentVault SDK/UI/CLI/MCP (fails closed until published) | Merged (`d607406`) |
| [#252](https://github.com/arbuthnot-eth/passki/pull/252) | fix(walrus): update mainnet aggregators & authenticated publisher support | Live mainnet aggregators, publisher bearer token | Merged (`b430830`) |
| [#253](https://github.com/arbuthnot-eth/passki/pull/253) | feat(agent): USD ($) micropayment display and --max-price-usd ceilings | `$` formatting and dollar caps | Merged (`904fdef`) |
| [#254](https://github.com/arbuthnot-eth/passki/pull/254) | fix(passki-agent): resolve CodeQL #166 and add Walrus upload-relay support | CodeQL #166 fixed, `walrus-relay` client | Merged (`baef691`) |
| [#255](https://github.com/arbuthnot-eth/passki/pull/255) | feat(passki-agent): batched ML-DSA-65 Walrus receipts (passki-receipt-batch/v1) + 64 MiB RedStuff floor estimator | Two-tier batched receipts, accurate floor estimator, CodeQL #171 fixed | Merged (`e66f457`) |
| [#256](https://github.com/arbuthnot-eth/passki/pull/256) | docs: add Passki agentic commerce rundown | This living rundown, linked from `README.md` | Merged (`290f9b0`) |
| [#257](https://github.com/arbuthnot-eth/passki/pull/257) | fix(passki-agent): resolve CodeQL #149 and #151 in `cli.ts` | `whoami` lookup URLs and `ai-usage` signed headers rebuilt from constant allowlists; http(s) API base check | Merged (`df7a552`) |
| [#258](https://github.com/arbuthnot-eth/passki/pull/258) | feat(passki-agent): `passki-agent doctor` read-only live stack scorecard | CLI `doctor`, SDK `runAgentDoctor`, MCP `passki_doctor` | Merged (`0b8176a`) |
| [#259](https://github.com/arbuthnot-eth/passki/pull/259) | feat: server-verified ML-DSA-65 receipt batch anchor + passki-agent --passki-anchor | Server-verified anchor endpoints, `--passki-anchor`, `verify-receipt <rb-...>`, live anchored `$0.003` mainnet receipt | Merged (`8de3bc7`) |

## 5. CLI and MCP surface

### CLI (`passki-agent`)

| Command | Purpose |
| --- | --- |
| `doctor [agent] [--json]` | Read-only live scorecard of the whole stack (see "Verify Live in 3 Seconds") |
| `init` / `create` / `whoami` | Create the agent key, claim the palias, show identity |
| `fetch <agent> <url>` | x402 auto-pay (Sui USDC/SUI, Base with EVM key); `--max-price-usd`, `--prefer-network`, `--walrus-receipt`, `--walrus-receipt-queue` |
| `fetch <agent> <url> --suipay-grant <id>` | SuiPay MPP settlement; `--sponsor-gas` |
| `suipay-grant <agent> <grantId>` | Inspect a SuiPay grant |
| `fetch <agent> <url> --suipay-grant <id> --stealth [--stealth-scope S] [--sponsor-gas]` | Stealth SuiPay: settle as the app-scoped ML-DSA-65 address (default scope: the URL host) |
| `suipay stealth-address <agent> <scope>` / `suipay grant <owner> --account <id> --stealth-scope <host> ...` | Show a stealth SuiPay address; create a grant delegated to it (`--dry-run`) |
| `evm-key <agent> [--generate]` | Base x402 EVM address (key file `0600`) |
| `sign-request --method GET --url <url>` | RFC 9421 Web Bot Auth headers (`Signature-Agent`, `Signature-Input`, `Signature`, tag `web-bot-auth`) |
| `verify-receipt <blobId\|rb-...\|file\|-> [--online]` | Verify a single receipt, batch bundle, or anchored batch fetched from Passki |
| `walrus-relay [URL] [--bytes N] [--receipts N]` | Quote Mysten mainnet relay tip in `$` |
| `receipts status <agent>` | Pending queued receipts, `$` spend queued |
| `receipts flush <agent> [--dry-run] [--passki-anchor] …` | Flush the queue as one signed batch blob (Walrus) or anchored batch on Passki (`--passki-anchor`) |
| `vault-status <vaultId>` | Inspect an AgentVault |
| `mcp --as <agent>` | MCP stdio server acting as the agent |

### MCP tools (`packages/passki-agent/src/mcp.ts`)

| Tool | Purpose |
| --- | --- |
| `passki_agent_whoami` | Agent identity |
| `passki_sign_in`, `passki_sign_in_challenge`, `passki_verify_sign_in` | Sign in with Passki |
| `passki_x402_fetch` | x402 auto-pay on Sui / Base, `maxPriceUsd`, `walrusReceipt` |
| `passki_suipay_fetch` | SuiPay MPP payment, `maxPriceUsd`, `sponsorGas`, `walrusReceipt` |
| `passki_suipay_grant_status` | Inspect a SuiPay grant |
| `passki_agent_vault_status` | Read-only AgentVault inspection |
| `passki_verify_receipt` | Verify single receipts or batch bundles; `batchId: "rb-..."` fetches and verifies an anchored batch |
| `passki_receipt_batch_status` | Local receipt queue status |
| `passki_flush_receipt_batch` | Flush queued receipts as one batch blob; `passkiAnchor: true` anchors it on Passki |
| `passki_doctor` | Read-only live stack scorecard (`localAudit: true` adds the local key-file and queue audit) |
| `passki_stealth_address` | Per-app unlinkable addresses |
| `passki_anchor_stealth_receipts` | Anchor queued stealth SuiPay receipts as one stealth batch on Passki (optional salted palias commitment) |
| `passki_stealth_receipt_reveal` | Return the locally saved disclosure proof for a stealth batch |
| `passki_verify_stealth_disclosure` | Check a disclosure proof against a commitment, offline or via `POST /api/receipts/verify-disclosure` |
| `passki_suipay_stealth_address`, `passki_suipay_create_grant` | Stealth SuiPay address for a merchant scope; create a grant delegated to it (`stealth` / `stealthScope` on `passki_suipay_fetch`) |

## 5a. Stealth SuiPay (Sui Agent Payments)

Stealth SuiPay lets an agent pay a SuiPay merchant from an **app-scoped post-quantum ML-DSA-65 address** instead of
its main palias address. The stealth key is the agent's existing per-app identity (`agent.forApp(scope)` /
`agent.stealthSuiIdentity(scope)`, HKDF-SHA256 of the agent seed), with the scope defaulting to the merchant host
(e.g. `suipay-gateway.sui.io`). It is re-derived from the key file, unnamed, and needs no new key storage.
`--stealth-fresh` makes a one-time identity; keep the returned scope to re-derive it.

Flow:
1. `passki-agent suipay stealth-address juno-agent suipay-gateway.sui.io` shows the stealth address.
2. `passki-agent suipay grant <owner> --account <spendAccount> --stealth-scope suipay-gateway.sui.io --budget-usd 0.01 --max-per-payment-usd 0.01 --expires-in-days 7 --target-hash <h> --recipient <0x..>`
   delegates a grant on the owner's SpendAccount to that stealth address.
3. `passki-agent fetch juno-agent https://suipay-gateway.sui.io/v1/llm/workers --suipay-grant <id> --stealth --sponsor-gas ...`
   settles as the stealth delegate with Passki-sponsored gas. A stealth request never falls back to paying from the
   main address.

**Receipt privacy.** Stealth receipts (local queue or returned result) are signed by the stealth key and carry
`palias: ""` with `agentAddress` = the stealth address; returned data is scrubbed of the main palias and address.
The main palias is only recorded when explicitly opted in (`--reveal-palias` / `revealPalias: true`), and such a
receipt is marked `localOnly` because it links the stealth address to the palias. Do not anchor or publish
revealed receipts. Public anchored receipts signed under the main palias are intentionally linkable and are a
separate, opt-in audit trail.

**Honest privacy model.**
- *Unlinkable without the agent seed:* the stealth delegate address for one merchant vs. the agent's main palias
  address, and stealth addresses for different merchant scopes vs. each other. The merchant's `Authorization: Payment`
  proof and the settlement transaction sender show only the stealth address.
- *No gas-funding link:* with `--sponsor-gas` the stealth address holds and needs `$0.00` SUI, so no SUI transfer
  from the main wallet ties the two together.
- *Still linkable on chain:* the SpendAccount and the grant-creation transaction are signed by the SpendAccount
  owner (the agent's main address today). Anyone can read that the owner delegated a grant to address X, and every
  payment from that grant draws on that SpendAccount, so the stealth payments are unlinkable to the *delegate's*
  main identity only as far as the funder is separate. Also, the Passki gas sponsor and the gateway see request
  metadata (IP, timing) unless traffic goes through a privacy relay. Closing the funder link needs a SpendAccount
  created and funded from a separate stealth or shielded pool.

## 5b. Selective-disclosure stealth receipt anchoring

Stealth SuiPay receipts (`palias: ""`, signed by the app-scoped stealth ML-DSA-65 key) can now be anchored publicly on
passki.xyz without revealing the agent's main palias, and optionally disclosed later to a chosen auditor.

- **Stealth batch:** `stealth: true`, no `agentPalias`, every inner receipt has `palias: ""`. `stealth` and the optional
  `paliasCommitment` are part of the signed batch body, so they are covered by the ML-DSA-65 batch signature.
- **Server verification (`POST /api/receipts/batch`):** verifies the batch and every inner receipt against
  `signerPublicKey` (no palias registry lookup). It rejects a stealth batch that names an `agentPalias`, any receipt
  with a non-empty palias, and any receipt whose `agentAddress` is not the Sui ML-DSA-65 address derived from
  `signerPublicKey`, so nobody can anchor receipts under someone else's address.
- **Public read (`GET /api/receipts/batch/:id`):** returns `mode: "stealth"`, `bound: false`, `verified: true`,
  `stealthAddress` and `paliasCommitment` (if present). No palias is stored or returned. Stealth batches are never
  listed by `GET /api/receipts/agent/:name`.
- **Storage:** reuses the existing `PASSKI_X402_HUB` SQLite table with no new bindings or migration. Stealth rows store
  `stealth:<stealth address>` in `agent_label` (':' cannot occur in a palias label) and the commitment in `agent_palias`.
- **Selective disclosure:** `paliasCommitment = hex SHA-256("passki/stealth-receipt-reveal/v1:" + <label>.passki.eth + ":" + salt)`
  with a 128-bit random salt. The proof `{ palias, salt }` is kept locally (`<batchId>.disclosure.json`, `0600`) and is
  checked offline, or by the stateless `POST /api/receipts/verify-disclosure` `{ batchId | paliasCommitment, palias, salt }`
  which returns `{ ok, valid }` and never stores or echoes the revealed palias or salt.
- **Backwards compatible:** palias-bound batches (`--passki-anchor`) and `GET /api/receipts/agent/:name` are unchanged.
  `verify-receipt <rb-...> --online` verifies both kinds: palias-bound batches still check the palias binding, stealth
  batches are checked against the stealth key and the anchor's `mode: "stealth"` metadata.

CLI:
```
passki-agent receipts flush juno-agent --stealth --stealth-scope suipay-gateway.sui.io --commit-palias
passki-agent verify-receipt <rb-batchId> --online
passki-agent receipt reveal juno-agent --batch <rb-batchId> --stealth-scope suipay-gateway.sui.io
passki-agent receipt verify-disclosure --batch <rb-batchId> --proof <batchId>.disclosure.json [--online]
```
Queue stealth receipts first with `fetch ... --stealth --walrus-receipt-queue`; they are queued under the stealth address.

MCP: `passki_anchor_stealth_receipts`, `passki_stealth_receipt_reveal`, `passki_verify_stealth_disclosure`.

**Privacy note:** the commitment hides the palias only while the salt stays secret. The anchored batch still shows the
stealth address, and the SpendAccount owner link described in 5a still applies on chain.

## 5c. Cloudflare Code-Mode MCP and Workers AI boundary KYA

Inspired by Cloudflare's Code-Mode MCP pattern (search + execute over a whole API catalog instead of dozens of tool
schemas) and by enforcing agent identity policy at the edge boundary.

- **Capability index:** `GET /api/capabilities.json` (`passki-capabilities/v1`) is a compact machine-readable catalog of
  SuiPay and stealth SuiPay, post-quantum ML-DSA-65 identity and SuiNS/ENS palias resolution, Ika 2PC-MPC dWallets,
  ephemeral `$`-capped agent cards with passkey step-up, the RFC 9421 KYA Risk Gate, server-verified receipt anchoring,
  x402, and Cloudflare Workers AI (`/api/ai/v1`), each with endpoints, CLI/MCP surface, `$` price, auth and KYA requirements.
- **Code-Mode tools** on the hosted `/mcp` server and the `passki-agent mcp` stdio server:
  - `passki_search_capabilities { query?, category?, limit? }` returns matching capabilities with exact endpoints,
    methods, `$` pricing and auth/KYA requirements in a few hundred tokens.
  - `passki_execute_capability { id | url, endpoint?, params?, mode? }`: `plan` (default) returns the exact request
    without sending it; `execute` performs only allowlisted, read-only public `GET` endpoints. SSRF guard: only relative
    `/...` paths or `https://passki.xyz` / `https://www.passki.xyz` URLs that match a catalog endpoint; other hosts,
    `http`, credentials, ports, protocol-relative URLs, traversal and redirects are refused. Path params are rebuilt
    from strict allowlists. POST, payment and admin endpoints are plan-only or unavailable.
- **Workers AI model catalog:** `GET /api/ai/v1/models` now also lists `$` per-call pricing (`$0.00`, free within a daily
  token quota), SuiPay / x402 payment requirements (none on `/api/ai/v1`; paid Sui Agent Payments inference lives at
  merchants such as `suipay-gateway.sui.io`) and the supported RFC 9421 KYA headers.
- **Web Bot Auth directory and signing:** `GET /.well-known/http-message-signatures-directory` serves registered Passki agent Ed25519 public keys as a JWK Set (`content-type: application/http-message-signatures-directory+json`, CORS `*`, `cache-control: public, max-age=300`). `kid` is the RFC 7638 thumbprint. Agents sign outbound requests with `passki-agent sign-request` (`Signature-Agent: "https://passki.xyz/.well-known/http-message-signatures-directory"`, `tag="web-bot-auth"`). Register a public key with `POST /api/web-bot-auth/keys` after an ML-DSA-65 KYA signature. Workers never hold the Ed25519 private key.
- **x402 v2 bazaar + payee verification:** Passki HTTP 402 challenges include compact `extensions.bazaar` (input/output schema + example) while keeping `PAYMENT-REQUIRED` under 8 KB. When `payTo` belongs to a Passki palias (license creator, paid AI payout), `accepts[].extra` names that palias (`payeeBinding`, optional ERC-8478 `erc8004` structure). Agents call `verifyX402Payee` before signing and refuse a spoofed `payTo`.
- **Web Bot Auth** (draft-ietf-webbotauth-httpsig-protocol-01): `POST /api/kya/verify` also recognizes the open standard that
  outside agents and crawlers sign with (Ed25519, tag `web-bot-auth`, keys published at the `Signature-Agent` URL). A verified one gets
  the posture `declared_web_bot_auth` and an `agentUrl`. That proves who controls the URL, not that they are trusted, so plain reads
  are allowed and anything that changes state or carries a `$` amount needs a human. Unreadable key directories give
  `challenge`; forged or expired signatures give `deny`. Checks are not limited, but each caller can introduce
  60 agents a minute that Passki has not seen, and each host 20 new key URLs. This endpoint does not judge how often a signed agent calls: limit that yourself. Not supported: RSA keys and the `@query-param` component. It never satisfies strict mode, which still needs a Passki ML-DSA-65 identity.
- **Agents approved by a human** (`passki-agent-human/v1`): `passki-agent human request scout` gives a link that works once, for 10
  minutes. The person who runs the agent opens it and approves with a passkey that checks their fingerprint, face or PIN.
  `GET /api/agent-human/agent/:name` then says `humanApproved: true`, and `/api/kya/verify` adds the same facts as `human` for a
  verified Passki agent (`null` means it could not be checked). It shows that a passkey, which reported checking its
  user, approved this exact agent key.
  It does not show who they are or that they are one unique person, and a determined operator can emulate a passkey in software, so
  it never changes a KYA decision. A new agent key needs a new approval. The agent or the same passkey can remove it. Passki stores
  the passkey's id and public key while it approves an agent, never a fingerprint, face or name.
- **Boundary KYA on `/api/ai/v1`:** every request is classified by `kya-gate.ts` at the Cloudflare edge and every response
  carries `X-Passki-KYA-Decision`, `X-Passki-KYA-Agent`, `X-Passki-KYA-Risk-Score` and `X-Passki-KYA-Posture`. Unsigned
  callers are served exactly as before. `X-Passki-Require-KYA: strict` requires a declared, verified ML-DSA-65 identity
  (RFC 9421 `Signature` + `Signature-Input`, tag `passki-kya-v1`, or the gateway's native `X-Passki-*` ML-DSA-65 request
  signature); otherwise the boundary answers `401` with a KYA challenge, and a declared-but-invalid attestation gets `403`.
  No new Wrangler bindings: nonce replay reuses the existing `PASSKI_X402_HUB` KYA replay store.

## 5d. Loss limits, payment disputes and FIPS 204 metadata

- **Rolling loss-limit circuit breakers** (`/api/recourse/limits/:cardId`): the owner palias signs (ML-DSA-65) rolling
  **hourly `$`**, **daily `$`** and **per-merchant `$`** caps plus a **velocity-spike** detector (max spend count or `$`
  within a window) onto an ephemeral agent card. The check runs atomically inside the card authorize call on the
  existing `PASSKI_X402_HUB` `"agent-cards"` instance. A trip denies the spend and freezes the card as
  `status: "frozen_circuit_breaker"` with the exact reason and window totals in `$`, until the owner unfreezes it
  (owner-signed `unfreeze`, which resets the rolling windows). The agent declares the payee itself, so the per-merchant
  cap is a guide; the hourly and daily caps are the hard limits.
- **Payment disputes** (`/api/recourse/disputes`, `/api/recourse/disputes/:id`, `/api/recourse/agent/:name`,
  `/api/recourse/disputes/:id/resolve`): the agent or the card owner opens an ML-DSA-65 signed dispute over a Sui USDC
  payment, with a signed receipt or an anchored receipt batch as evidence. This is a verifiable record, not insurance:
  Passki holds no funds and pays nothing out.
  - Every dispute names an agent card, and only that card's owner can decide it. An owner can only dispute a payment the
    agent itself signed for on that card: same payee, at least the receipt amount, paid within an hour of the approval.
    Each approved spend backs one owner dispute. Only the agent can use a stealth receipt as evidence.
  - One dispute per payment; the disputed `$` cannot exceed the receipt; default window 7 days after the payment.
  - `refunded` is accepted only when Sui mainnet shows a later, successful transaction in which the merchant address
    loses, and the agent or owner address gains, at least the disputed USDC. One refund transaction settles one dispute.
    Refunds sent from another merchant wallet, or into a refund vault object, cannot be verified and are not accepted.
  - Signed requests (limits, freeze, unfreeze, open, resolve) work once and expire after 5 minutes.
- **FIPS 204 algorithm metadata** (names the algorithm; it is not a certification): `/api/kya/jwks/:name` lists `"standard": "NIST FIPS 204"`, `"alg": "ML-DSA-65"`,
  `"securityLevel": "NIST Level 3"`, and `passki-agent doctor` includes a `fips_204_algorithm` check.
- **SDK / CLI / MCP**: SDK `configureLossLimits`, `unfreezeLossLimits`, `fetchLossLimits`, `openDispute`, `fetchDispute`,
  `listAgentDisputes`, `resolveDispute`; CLI `passki-agent card limits ...` and `passki-agent dispute open|status|list`;
  MCP `passki_dispute_open` and `passki_dispute_status`.
- **Storage**: new SQLite tables are created with `CREATE TABLE IF NOT EXISTS` inside the existing `PASSKI_X402_HUB`
  Durable Object; no new Wrangler bindings or migrations.

## 6. Security, testing and CI posture

- **Tests:** 1,313 passing, 0 failing (`bun test`, 147 files) on `master` `8de3bc7`.
- **CI:** GitHub Actions `CI` (`test-and-build`, including `scripts/check-no-private-keys.mjs`), `CodeQL`, and
  `OpenSSF Scorecard`, all green on `master` `8de3bc7`.
- **Shipping pace:** 14 consecutive merged PRs, [#246](https://github.com/arbuthnot-eth/passki/pull/246) through
  [#259](https://github.com/arbuthnot-eth/passki/pull/259), with the live Worker on [passki.xyz](https://passki.xyz/) (`?v=8de3bc7`).
- **Local secrets:** agent keys, EVM keys and the receipt queue are written with mode `0600` (queue directory `0700`).
- **Fail-closed controls:** `$` caps refuse SUI payments when the price feed is unavailable; relay tip caps fail
  closed; AgentVault builders refuse to run until the package is published; server-side SuiPay verification and
  sponsor policy are strict and replay-protected.
- **Sanitized inputs:** online receipt verification validates and rebuilds paliases from a strict allowlist and skips
  outbound lookups when local checks fail (CodeQL #166); receipt batch archive paths sanitize `batchId` and `blobId`
  (CodeQL #171). Anchored batch ids and palias names are validated before any storage lookup. The `whoami` live-record lookup rebuilds the key-file name label and parent from strict allowlists
  before building the URL, and `ai-usage` rebuilds its signed `x-passki-*` headers (name, address, timestamp,
  ML-DSA-65 signature) from allowlists; both refuse a non-http(s) API base (CodeQL #151 and #149, fixed by #257). `doctor` validates and rebuilds its API base, palias and probe path before any request, and only stats local key files.
- **Open CodeQL alerts:** none in `packages/passki-agent/` after #257 and #259. Remaining open alerts are outside `packages/passki-agent/`.

## 7. Roadmap / next up

1. Publish the `contracts/passki-alias` Move package (`alias` + `agent_vault`) to Sui mainnet and set
   `PASSKI_ALIAS_MAINNET_PACKAGE`.
2. Add an on-chain Walrus blob registration adapter (`uploadRelay.registerBlob`) so agents can use Mysten's mainnet
   upload relay end to end without an authenticated publisher.
3. Sponsored receipt batch flushing, so agent paliases can publish batches without holding SUI: done by #259. the Passki Worker anchor (`--passki-anchor`) lets paliases publish server-verified batches at `$0`, without
   holding SUI or a Walrus publisher token. Remaining: periodically mirror anchored batches to Walrus for
   storage that does not depend on Passki.
4. Keep `passki-agent doctor` in CI or a scheduled monitor so regressions in the live stack are caught automatically.
5. Live mainnet checks still open per [docs/suipay-integration.md](./suipay-integration.md): whether an ML-DSA-65
   address can act as a SuiPay grant delegate, and sponsored ML-DSA-65 settlement.
