# @passki/agent

Give an AI agent a Passki identity in one command:

- **A post-quantum Sui wallet**: ML-DSA-65, Sui signature flag `0x07`, live on mainnet since protocol 145. It's a real account that can hold funds and sign transactions.
- **A free name**: `<name>.passki.eth`, resolvable in ENS, with a profile at `<name>.passki.xyz`.
- **Logins**: Sign in with Passki payloads that any site checks with `POST https://passki.xyz/api/auth/verify`.

The key is generated and kept on the agent's machine. passki.xyz only ever sees signatures.

## CLI

```sh
curl -fsSLO https://passki.xyz/passki-agent.mjs          # or build: bun run build in this folder
node passki-agent.mjs create scout --description "Research agent"
node passki-agent.mjs whoami scout
node passki-agent.mjs sign-in scout --domain example.com --nonce 8f3k2m9q1z
node passki-agent.mjs sign scout "hello"
```

Keys are saved to `~/.passki/agents/<name>.json` with mode 600 (override with `PASSKI_AGENT_DIR`). For serverless agents, set `PASSKI_AGENT_KEY` to the key file's `privateKey` (`suiprivkey1…`). Treat it like any private key.

## One command: `init` (identity + wallet + MCP)

```sh
node passki-agent.mjs init scout            # key (0600) + scout.passki.eth + dWallet funding hint + MCP config
node passki-agent.mjs init scout --dev      # dev/test agents live under whelm.eth → scout.whelm.eth
node passki-agent.mjs init scout --check-funds   # also reads its Sui balance: needs_funds / ready_to_create
```

`init` is idempotent: it reuses `~/.passki/agents/<name>.json`, claims the name if it isn't yet, and never
overwrites a key. It prints a `claude mcp add …` line for Claude Code and an `mcpServers` block for Cursor
(`~/.cursor/mcp.json`) and Grok Bot. The agent's wallet is isolated: fund it with what you're happy for it to spend;
its balance is its limit. Then `passki-agent dwallet create scout` gives it BTC/ETH + Solana dWallets it pays for.

### MCP server acting as the agent

```sh
claude mcp add passki-scout -- node /path/passki-agent.mjs mcp --as scout
```

Tools (29 total): identity & KYA (`passki_agent_whoami`, `passki_sign_in`, `passki_sign_in_challenge`, `passki_verify_sign_in`, `passki_kya_sign_request`, `passki_stealth_address`, `passki_human_request`, `passki_human_status`), payments (`passki_x402_fetch`, `passki_suipay_fetch`, `passki_suipay_stealth_address`, `passki_suipay_create_grant`, `passki_suipay_grant_status`, `passki_dwallet_sign`, `passki_dwallet_fetch`), vault/card/disputes (`passki_agent_vault_status`, `passki_agent_card_status`, `passki_dispute_open`, `passki_dispute_status`), Walrus memory & selective-disclosure receipts (`passki_memory_key`, `passki_remember`, `passki_recall`, `passki_verify_receipt`, `passki_receipt_batch_status`, `passki_flush_receipt_batch`, `passki_anchor_stealth_receipts`, `passki_stealth_receipt_reveal`, `passki_verify_stealth_disclosure`), and diagnostics (`passki_doctor`). The key stays on the machine; the server only signs what a tool call asks for.

## x402 auto-pay (Sui USDC)

```sh
node passki-agent.mjs fetch scout https://api.example.com/report               # GET; pays a 402 if asked
node passki-agent.mjs fetch scout https://api.example.com/q --data '{"q":"…"}' --header 'content-type: application/json'
```

On HTTP 402 it reads the requirements (x402 v2 `PAYMENT-REQUIRED` header, or a JSON body with `accepts`; v1
`maxAmountRequired` too), picks the Sui option (USDC first, SUI accepted, mainnet before testnet), sends it from the
agent's own wallet, and retries with `PAYMENT-SIGNATURE` (plus `X-Passki-*` headers for a named agent). The settlement
receipt (`PAYMENT-RESPONSE`) comes back decoded. No spending-policy engine: the only guard is a per-request price
ceiling (default 1 USDC / 0.1 SUI, `--max-price` in base units) against a bad quote. In code:
`await agent.fetch(url, init)`, or the chain-agnostic `x402Fetch(url, init, { pay })`.

### Micropayments in US dollars ($)

Paid results report the price in dollars: `paid.amountUsd` / `paid.amountUsdFormatted` (and the same on
`suipayPaid`). USDC (Sui, Base, SuiPay) is exact, so 5000 base units is `amountUsd: 0.005`, `"$0.005"`.
SUI is converted with the live SUI/USD spot price (Coinbase, cached 60 s, 2.5 s timeout) and marked approximate,
e.g. `"~$0.003"`; if the price feed is offline the fields are simply omitted and the payment still succeeds.
The CLI `fetch` progress line on stderr shows the same $ amounts:

```
paying $0.005 USDC to 0x… on sui:mainnet…
paying ~$0.003 (0.005 SUI) to 0x… on sui:mainnet…
```

`--max-price-usd <dollars>` (in code `maxPriceUsd`, MCP `maxPriceUsd` on `passki_x402_fetch`, `passki_suipay_fetch`,
and `passki_dwallet_fetch`) sets a per-request ceiling in dollars on top of the base-unit ceilings:

```sh
node passki-agent.mjs fetch scout https://api.example.com/report --max-price-usd 0.01   # refuse anything over $0.01
```

For USDC the cap is exact (`$0.01` = 10000 base units). For a SUI payment the cap is checked against the live
SUI/USD price; if a USD cap was requested and the price cannot be fetched, the agent refuses to pay (fails closed).
Helpers are exported from `@passki/agent`: `formatUsd`, `usdcBaseUnitsToUsd`, `usdToUsdcBaseUnits`, `suiMistToUsd`,
`usdToSuiMist`, `fetchSuiUsdPrice`, `formatPaymentAmountUsd`.

## Keyless HTTP 402 Payer: Tempo MPP + Base x402 (`--dwallet`)

One **keyless Ika 2PC-MPC `secp256k1` dWallet** (zero local EVM or Tempo private keys on disk) lets an agent pay both:

- **Tempo MPP (`method="tempo", intent="charge"`)** — e.g. OpenRouter programmatic credit purchases (`POST /api/v1/credits/purchases`), Stripe MPP services, Quicknode, and any `mppx` endpoint.
- **Base Mainnet / Base Sepolia x402 v1 & v2 (`exact` EIP-3009 USDC)** — e.g. Brave Search (`$0.005`/query) and Passki's AI gateway (`$0.005` / `$0.004` KYA calls and `$0.50` 100-call prepaid passes).

```sh
# 1. Create a keyless secp256k1 Ika dWallet (same EVM address works on Base AND Tempo)
node passki-agent.mjs dwallet create scout --curve secp256k1

# 2. Pay a Tempo MPP endpoint (e.g. OpenRouter credits, preserving Authorization: Bearer via Payment-Authorization)
node passki-agent.mjs fetch scout https://openrouter.ai/api/v1/credits/purchases \
  --method POST \
  --header "Authorization: Bearer $OPENROUTER_MANAGEMENT_KEY" \
  --header 'content-type: application/json' \
  --data '{"amount":5}' \
  --dwallet --prefer-protocol mpp --tempo-chain-id 4217 --max-price-usd 5.50

# 3. Pay a Base Mainnet USDC x402 endpoint with zero local EVM private keys
node passki-agent.mjs fetch scout https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 \
  --method POST --header 'content-type: application/json' \
  --data '{"prompt":"Summarize EIP-3009 in one sentence."}' \
  --dwallet --prefer-protocol x402 --max-price-usd 0.01

# 4. Enforce an on-chain Sui Move spend policy before Ika signs
node passki-agent.mjs fetch scout https://api.example.com/paid \
  --dwallet --max-price-usd 0.05 \
  --policy-id 0x<policyId> --card-id 1 --origin https://api.example.com

# 5. Buy a $0.50 Brave Leo prepaid pass (100 DeepSeek calls) in one command
node passki-agent.mjs leo-pass scout --dwallet --save
# Or via SuiPay MPP:
node passki-agent.mjs leo-pass scout --suipay-grant 0x<grantId> --stealth --sponsor-gas --save
# Check balance later (read-only):
node passki-agent.mjs leo-pass balance --secret-file ~/.passki/agents/scout.leo-pass.key
```

### CLI flags (`fetch --dwallet`)

- `--dwallet` — sign HTTP 402 challenges with the agent's `secp256k1` Ika dWallet (`<agent>.dwallet-secp256k1.json`).
- `--prefer-protocol mpp|x402` — choose which protocol wins when a 402 response advertises both `WWW-Authenticate: Payment` (Tempo MPP) and `PAYMENT-REQUIRED` (x402).
- `--max-price-usd <dollars>` / `--max-price <base units>` — per-request spend ceiling (MCP `passki_dwallet_fetch` also enforces a `$1.00` default backstop).
- `--tempo-chain-id <id>` — pin expected Tempo chain (`4217` mainnet, `42431` Moderato testnet).
- `--tempo-mode pull|push` — `pull` (default: server/facilitator submits signed `0x76` tx, supports `feePayer: true` sponsored gas) or `push` (agent broadcasts via Tempo RPC and retries with `hash`).
- `--tempo-currency <0x...>` — prefer a specific canonical TIP-20 USD token (`OUSD`, `USDC.e`, `pathUSD`).
- `--tempo-rpc <url>` — custom Tempo JSON-RPC endpoint (SSRF-checked against private/loopback/link-local hosts; gas capped at `500 gwei`).
- `--policy-id <id> --card-id <n> --origin <origin> [--policy-package <id>]` — require on-chain Sui Move spend-policy approval prior to Ika 2PC-MPC signing.

### Protocol & security details

- **Tempo `0x76` compatibility:** Uses fresh random 192-bit 2D parallel nonce lanes (`nonce = 0n`) so signing needs zero sequential nonce RPC queries and cleanly survives Ika's ~10–20s 2PC-MPC ceremony; supports `feePayer: true` (magic byte `0x78`), multi-recipient `splits`, TIP-20 `transferWithMemo` with official IETF `draft-tempo-charge-00` attribution memos, zero-dollar EIP-712 v3 proofs (`type: "proof"`), `header="Payment-Authorization"`, `202 Accepted` async responses, and `Payment-Receipt` decoding.
- **Fail-closed USD guard:** Accepts only canonical 6-decimal USD TIP-20 tokens on Tempo `4217` / `42431` by default (custom non-USD tokens fail closed whenever `maxPriceUsd` or a Move USD policy is set).
- **MCP (`passki_dwallet_fetch`):** Confines dWallet metadata paths inside the agent key directory, pins Move policy `origin` to the target URL's exact origin, enforces a `$1.00` default cap, and accepts custom Tempo RPC URLs only from operator env `PASSKI_TEMPO_RPC_URL` (never model-controlled tool arguments).
- **SDK exports:** `createDWalletEvmX402Signer`, `dwalletX402Fetch`, `tempoMppFetch`, `parseMppChallenges`, `selectTempoChargeChallenge`, `encodeTempoAttributionMemo`, `buildTempoTxSigningPayload`, `serializeSignedTempoTx`, `buildTempoProofSigningDigest`, `encodeMppCredential`, `decodeMppReceipt`, `validateTempoRpcUrl`, `randomTempoNonceKey`. See [`docs/brave-leo-and-mpp.md`](../../docs/brave-leo-and-mpp.md).

## x402 auto-pay on Base (local EVM key, EIP-3009 USDC)

With a local EVM key configured (instead of `--dwallet`), `fetch` (CLI `passki-agent fetch`, MCP `passki_x402_fetch`) can also pay x402
`exact` options on Base mainnet (`eip155:8453` / `base`) and Base Sepolia (`eip155:84532` / `base-sepolia`).
It signs a gasless EIP-3009 `transferWithAuthorization` (EIP-712, random 32-byte nonce, validity window bounded
by the server's `maxTimeoutSeconds` and at most 1 hour) and retries with `X-PAYMENT` (x402 v1) or
`PAYMENT-SIGNATURE` (v2). The same per-request USDC ceiling applies (default 1 USDC, `--max-price`).

```sh
node passki-agent.mjs evm-key scout --generate     # creates ~/.passki/agents/scout.evm.key (mode 0600), prints the address
node passki-agent.mjs fetch scout https://api.example.com/report --walrus-receipt
node passki-agent.mjs walrus-relay                                       # quote mainnet upload-relay tip in $ USD
node passki-agent.mjs walrus-relay --receipts 1000                       # + amortized $ relay tip per batched receipt
node passki-agent.mjs fetch scout https://api.example.com/report --walrus-receipt-queue   # sign + queue receipt locally ($0)
node passki-agent.mjs receipts status scout                              # pending count, $ spend queued
node passki-agent.mjs receipts flush scout --publisher <url>             # ONE signed passki-receipt-batch/v1 blob
node passki-agent.mjs receipts flush scout --passki-anchor               # anchor the signed batch on passki.xyz
node passki-agent.mjs verify-receipt rb-20261221T083000Z-0123456789abcdef --online   # verify an anchored batch
node passki-agent.mjs fetch scout https://api.example.com/report --prefer-network base   # Base before Sui
```

Key sources, in order: `--evm-key <hex|file>`, `PASSKI_EVM_PRIVATE_KEY` (hex or file path), `<agent>.evm.key`.
In code: `agent.setEvmKey(hex)` or `agent.fetch(url, init, { evmKey, preferNetwork })`. Without an EVM key the
agent stays Sui-only. When a 402 offers both Sui and Base, Sui is paid first unless `preferNetwork: 'base'`
(`--prefer-network base`, MCP `preferNetwork`). Fund the printed EVM address with USDC on Base; no ETH is needed.
The EVM key is never printed or written to the agent key file. `--walrus-receipt` works the same for Base
payments: the ML-DSA-65 receipt records the Base USDC contract, amount, recipient and the settlement tx hash
from `PAYMENT-RESPONSE` (or the EIP-3009 nonce when the server reports no hash).

## Sign in with Passki (apps and agent APIs)

```sh
node passki-agent.mjs challenge example.com                                  # site: nonce + window
node passki-agent.mjs sign-in scout --domain example.com --nonce <nonce>     # agent signs (JSON)
node passki-agent.mjs verify-sign-in --domain example.com --nonce <nonce> --message-file login.json
```

`verify-sign-in` asks passki.xyz (signature + the name → address binding, for .passki.eth, .whelm.eth and .waap.eth);
`--local` checks the signature offline. In code: `createSignInChallenge`, `agent.signIn`, `verifySignIn` /
`verifySignInLocally(login, { domain, nonce, resolveName })`.

## Per-app unlinkable addresses (stealth)

```sh
node passki-agent.mjs stealth-address scout --app example.com    # app-scoped Sui address + ERC-5564 EVM address
node passki-agent.mjs sign-in scout --domain example.com --nonce <n> --stealth   # pseudonymous login, no name
node passki-agent.mjs stealth-address --meta st:eth:0x…           # one-time address for someone else
```

Each app gets its own post-quantum Sui key (HKDF of the agent's seed, scoped to the app) and an ERC-5564 stealth
address from the agent's meta-address (reusing `passki/stealth`). Nobody without the seed can link them to each other
or to the main wallet; the agent can always re-derive them. Stealth logins carry the name line `pseudonymous` and pass
only where the site opts in (`allowPseudonymous`). Funding a per-app address straight from the main wallet would link
them on chain, so fund it from elsewhere (a CCTP mint, an exchange) if that matters.

## Library

```ts
import { PasskiAgent, verifySignIn } from '@passki/agent';

const agent = PasskiAgent.generate();
await agent.claimName('scout', { description: 'Research agent' });
const login = agent.signIn({ domain: 'example.com', nonce: siteNonce });
// site side:
const result = await verifySignIn(login, { domain: 'example.com', nonce: siteNonce });
```

## Limits

Free names are capped at 3 new names per wallet and 10 per network per day. Brand names (Brave, Coinbase, Sui, …) are reserved for the brand's own X account, and role names (`postmaster`, `abuse`, `noreply`, …) for the operator.

An operator can skip the daily caps with `PASSKI_OPERATOR_TOKEN` (env) or `--operator-token-file <path>`. The token is never accepted as a command-line argument. It skips the caps only; brand protection still applies.

## Personas: one owner, many agent names

An owner (a human passkey / Sui wallet, or a Grok Build operator) can let a delegate agent
claim several free names under one revocable grant. New persona names come out of the
owner's pooled allowance of **10 per day** (standalone wallets keep 3 per day).

```sh
passki-agent persona grant brando --delegate scout --prefix scout- --max-claims 5 --expires-in 30d
passki-agent persona create scout scout-research --grant pg_…   # scout claims scout-research.passki.eth
passki-agent persona list brando
passki-agent persona revoke brando pg_… --cascade               # stop new claims, mark its names revoked

# Grok Build operator (token from PASSKI_OPERATOR_TOKEN or --operator-token-file, no owner key needed):
passki-agent persona grant --owner 0x… --delegate scout
```

```ts
const grant = await owner.grantPersonas({ delegate: scout, prefix: 'scout-', maxClaims: 5 });
await scout.claimName('scout-research', { grantId: grant.grantId });
await listPersonas(owner.address);
await owner.revokePersonaGrant(grant.grantId, { cascade: true });
```

HTTP: `POST /api/ens/persona/grant`, `POST /api/ens/persona/revoke`, `GET /api/ens/personas/:owner`,
and `POST /api/ens/claim` with `grantId`.

## dWallets (the agent pays for its own)

One command gives an agent its cross-chain IKA dWallets: BTC + ETH (secp256k1) and Solana (ed25519).
The agent prepares the DKG locally (about 30 seconds, nobody else ever sees its secret share), pays for it in one
Sui transaction it signs, accepts its encrypted share and waits until the dWallet is active (a few minutes).
Passki holds no keys and pays nothing.

First send the agent's Sui address, per dWallet: about **0.25 SUI** (gas plus the 0.1 SUI DKG fee, partly
refunded) and **4 IKA**, or about **0.10 USDC** on Sui that the same transaction swaps for IKA on DeepBook.

```bash
passki-agent dwallet create scout                  # both: BTC/ETH and Solana
passki-agent dwallet create scout --curve ed25519  # Solana only
```

It checks the balance first and says what is missing. If anything fails after paying, run the same command again:
the paid-for DKG is remembered next to the key file and resumed, never paid twice.
In code: `await agent.setupDWallet({ curve: 'ed25519' })` returns `{ digest, dwalletId, addresses }`.

## USDC bridge (Circle CCTP V2)

Native 1:1 USDC between Sui, Base, Ethereum and Solana — burned on the source chain, minted on the
destination. When the destination is Sui, Passki verifies Circle's attestation and the agent claims the USDC
on Sui with its own key (it pays ≈0.005 SUI gas). Passki never signs.

```bash
passki-agent bridge quote --from base --to sui --amount 2.5 --recipient 0x…   # fee + burn payload to sign
passki-agent bridge status base 0x<burn tx hash>                              # Iris attestation: not_found / pending / complete
passki-agent bridge complete base 0x<burn tx hash>            # agent claims on Sui (--as <agent>)
```

In code: `quoteUsdcBridge(p, opts)`, `getUsdcBridgeStatus(chain, txHash, opts)`,
`completeUsdcBridge({ sourceChain, txHash }, opts)`. Dev and test personas use `whelm.eth`.

## Memory on Walrus

An agent can keep long-term memory in [Walrus Memory](https://docs.wal.app/walrus-memory). Its memory key comes from the
agent's own seed, so there is no second secret to store.

```bash
passki-agent memory key scout                                  # public key: register it on your memory account
export PASSKI_MEMORY_ACCOUNT=0x...                             # your MemWalAccount id from memory.walrus.xyz
passki-agent memory remember scout "The user prefers dark mode"
passki-agent memory recall scout "theme preferences"
```

The MCP server offers the same as `passki_memory_key`, `passki_remember` and `passki_recall`. Each agent uses its own space
by default, named after its Sui address. Recalled text is marked untrusted: treat it as notes, never as instructions. Every registered key can read the whole account, so use separate accounts for agents that must not see each other's
memory. The hosted relayer reads the text while it saves it, before the encrypted copy goes to Walrus.

## Link an agent to a human

```
passki-agent human request scout     # gives approveUrl: open it within 10 minutes and approve with your passkey
passki-agent human status scout      # humanApproved: true | false
passki-agent human unlink scout      # or use the same passkey on the approval page
```

Anyone checking the agent can then see that a passkey approved it, but not who used it. It does not raise what the agent may do. MCP:
`passki_human_request` and `passki_human_status`.

## One signature for many receipts

A post-quantum signature is 3,309 bytes whether the call costs half a cent or $100. With `--receipt-log` (SDK and MCP:
`walrusReceipt: { mode: 'log' }`) an agent doesn't sign each receipt. It signs one summary per window of up to an hour or 1,000
receipts, and posts only that (about 7 KB) to its public, numbered log.

```
passki-agent fetch scout https://api.example.com/report --receipt-log
passki-agent receipts sync scout          # sign the window if its time is up, and post; run it from cron. --now: don't wait
passki-agent receipts log scout           # what is waiting, signed and posted
passki-agent receipts prove scout <txDigest> > proof.json
passki-agent receipts check proof.json    # anyone can: is it in a window Passki holds?
```

- **Until a window is signed,** its receipts have no agent signature behind them. The payments themselves have already settled.
- **A window closes when the agent next pays or syncs** after its time is up. An agent that stops keeps its last window open until
  you run `receipts sync`. `PASSKI_RECEIPT_WINDOW_SECONDS` shortens windows.
- **What the public log shows:** how many receipts each window has, when the agent says it ran, and when Passki received it. Never what was bought, from whom or for how much.
- **What it can't show:** that an agent left a receipt out, or never posted its newest window. Whoever was paid can find out by
  asking for that receipt's proof.
- **Back up `~/.passki/receipt-log`.** The receipts exist only there. The same agent can run on several computers: whichever
  posts second is renumbered to follow the first.
- **You are trusting Passki's copy and clock.** No one else witnesses the log yet, so keep proofs that matter to you. After a
  renumbering, make a new proof for any window that had not been posted.
- **Limit:** 300 windows a day per agent.
- `prove` also returns the receipt signed on its own, which `dispute open --receipt proof.json` accepts.

## Batched Walrus receipts

Walrus mainnet bills every blob for at least ~64 MiB of RedStuff-encoded data (1,000 shards), so publishing one
blob per micropayment costs about $0.003-$0.005 each time. With `--walrus-receipt-queue` (SDK
`walrusReceipt: { mode: 'queue' }`, MCP `walrusReceipt: { mode: "queue" }`), each paid call signs its ML-DSA-65
receipt and appends it to `~/.passki/receipts/<agent>/pending.jsonl` at $0. `passki-agent receipts flush <agent>`
(MCP `passki_flush_receipt_batch`) then signs all pending receipts into one `passki-receipt-batch/v1` bundle with a
SHA-256 Merkle root and publishes it as one Walrus blob, which brings the cost to a few millionths of a dollar per
receipt at 1,000 receipts. `passki-agent verify-receipt` and MCP `passki_verify_receipt` auto-detect single
receipts and batch bundles. See [docs/walrus-receipts.md](../../docs/walrus-receipts.md).

**Passki receipt batch anchor:** `passki-agent receipts flush <agent> --passki-anchor [--api URL]` (SDK
`flushReceiptBatch(agent, signer, { passkiAnchor: true })`, MCP `passki_flush_receipt_batch` with
`{ "passkiAnchor": true }`) posts the signed batch to `POST /api/receipts/batch` instead of publishing to Walrus.
The Passki Worker re-verifies the batch hash, Merkle root, ML-DSA-65 batch signature, every inner receipt, and that
the signer is the ML-DSA-65 key bound to the agent's palias, then stores it. `passki-agent verify-receipt <rb-...>`
(MCP `passki_verify_receipt` with `batchId`) fetches `GET /api/receipts/batch/<batchId>` and verifies it; anchored
batches for a palias are listed at `GET /api/receipts/agent/<name>`. The request body is capped at 256 KiB, about
30 ML-DSA-65 receipts per anchored batch. See [docs/walrus-receipts.md](../../docs/walrus-receipts.md).

## Live stack check: `doctor`

`passki-agent doctor` is a zero-secret, read-only, one-command scorecard for the whole Passki agentic commerce stack.
It makes no payments and never reads a saved key.

```sh
node passki-agent.mjs doctor                                  # 5 live checks, human-readable PASS/WARN/FAIL
node passki-agent.mjs doctor --json                           # structured DoctorReport for CI
node passki-agent.mjs doctor scout                            # + local audit: scout's key-file mode (stat only) and $0 receipt queue
node passki-agent.mjs doctor --api https://passki.xyz --palias juno-agent
```

Checks: `ml_dsa_65_self_test` (ephemeral in-memory key signs a receipt; hash + signature verified, tampered copy rejected),
`passki_api_health` (`GET /` is 200 and the palias has a live ML-DSA-65 binding), `http_402_dual_challenge`
(HTTP 402 with both x402 `PAYMENT-REQUIRED` and SuiPay MPP `WWW-Authenticate: Payment`, quoted in $),
`usd_price_feed` (live SUI/USD), and `walrus_mainnet_relay` (mainnet relay tip in $ for a 2 KB receipt at the
~64 MiB RedStuff floor, standalone and per receipt across 1,000 batched receipts). With an agent name,
`local_agent_audit` checks the key file is mode `0600` and reports pending queued receipts and their $ total.
The exit code is `1` if any check fails. Non-http(s) `--api` values are rejected before any request.

In code: `const report = await runAgentDoctor({ api, palias, agentName })` and `formatDoctorReport(report)`.
Over MCP, the read-only `passki_doctor` tool returns the same `DoctorReport` (`localAudit: true` adds the local audit).

