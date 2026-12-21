# Walrus agent payment receipts (ML-DSA-65)

Every micropayment a Passki agent makes can leave a signed, content-addressed receipt on Walrus. Each agent is a
**palias** (a payment alias, such as `juno-agent.passki.eth`): a name that points at the agent's post-quantum
ML-DSA-65 key. Anyone holding a receipt's Walrus blob id can check what the agent bought, what it paid, which
SuiPay grant authorized it, and which palias signed it. This answers the founders' call for agent actions that can
be verified through a credibly neutral layer.

Code: [`packages/passki-agent/src/walrus-receipts.ts`](../packages/passki-agent/src/walrus-receipts.ts). It reuses
Passki's existing ML-DSA-65 helpers (`src/sui-pq.ts`) and Walrus mainnet operators (`src/client/walrus.ts`). No new
dependencies.

> Paying for many small calls? The [receipt log](../packages/passki-agent/README.md#one-signature-for-many-receipts) signs a
> whole window of receipts once instead of signing each one.

## Envelope

```json
{
  "receipt": {
    "version": 1,
    "protocol": "suipay",
    "palias": "juno-agent.passki.eth",
    "agentAddress": "0xac58…c2cc",
    "scheme": "ml-dsa-65",
    "timestamp": "2026-12-20T08:30:00.000Z",
    "url": "https://suipay-gateway.sui.io/v1/…",
    "method": "POST",
    "challenge": { "status": 402, "wwwAuthenticate": "Payment id=…, realm=suipay, …" },
    "paymentReceipt": { "status": "settled", "txDigest": "…" },
    "txDigest": "…",
    "grantId": "0x…",
    "accountId": "0x…",
    "amount": "40513",
    "asset": "0xdba3…::usdc::USDC",
    "recipient": "0x…"
  },
  "receiptHash": "<hex sha256 of the canonical receipt JSON>",
  "publicKey": "<base64 1952-byte ML-DSA-65 public key>",
  "signature": "<base64 Sui ML-DSA-65 serialized signature, flag 0x07>"
}
```

- `protocol` is `"suipay"` or `"x402"`. `grantId` / `accountId` appear only for SuiPay delegate payments.
- `challenge` is the first HTTP 402 the agent saw: the SuiPay MPP `WWW-Authenticate` header, or the x402
  `PAYMENT-REQUIRED` header (decoded) or JSON body.
- `paymentReceipt` is the server's `Payment-Receipt` (SuiPay) or `PAYMENT-RESPONSE` (x402), decoded when possible.
- **Canonical JSON**: object keys sorted recursively, no whitespace, `undefined` members dropped. The hash is the
  SHA-256 of that string.
- **Signature**: the agent signs `"Passki Walrus Agent Payment Receipt v1\n" + canonical receipt` as a Sui personal
  message with its ML-DSA-65 key. The domain prefix keeps a receipt signature from being replayed as a login or
  other Passki signature. The result is a standard flag-0x07 signature, so
  `POST https://passki.xyz/api/pq/verify` accepts it too.
- Only public material is stored: the receipt, its hash, the public key and the signature. The agent's key never
  leaves its machine.

## Opt in (off by default)

Nothing changes unless receipts are enabled:

| Where | How |
| --- | --- |
| SDK | `agent.fetch(url, init, { walrusReceipt: true })` or `agent.fetchWithSuiPay(url, init, { suipay, walrusReceipt: { epochs: 10 } })` |
| CLI | `passki-agent fetch juno-agent <url> --walrus-receipt [--walrus-publisher URL] [--walrus-publisher-token TOKEN] [--walrus-upload-relay [URL]] [--walrus-max-tip-usd <$>] [--walrus-aggregator URL] [--walrus-epochs N]` |
| MCP | `walrusReceipt: true` (or `{ publisherUrl, publisherToken, uploadRelayUrl, maxTipUsd, aggregatorUrl, epochs }`) on `passki_x402_fetch` / `passki_suipay_fetch` |
| Env | `PASSKI_WALRUS_RECEIPTS=1`, `PASSKI_WALRUS_PUBLISHER`, `PASSKI_WALRUS_PUBLISHER_TOKEN`, `PASSKI_WALRUS_UPLOAD_RELAY`, `PASSKI_WALRUS_AGGREGATOR` |

A receipt is published only when the call actually paid. If Walrus is unreachable, the paid request still
succeeds: `result.walrusReceipt` comes back as `{ ok: false, error, envelope }` with the signed envelope, so it can
be uploaded later with `publishAgentReceipt(envelope)`.

### Mainnet aggregators & publishers

- **Aggregators (reads):** `WALRUS_AGGREGATORS_MAINNET` races verified-live mainnet aggregators from the official
  Walrus operator list (`https://docs.wal.app/operators.json`), led by Mysten Labs' reference endpoint
  `https://aggregator.walrus-mainnet.walrus.space`, alongside H2O Nodes, Studio Mirai, Stakely, Nami, and Bware Labs.
  Override with `PASSKI_WALRUS_AGGREGATOR` or `--walrus-aggregator`.
- **Publishers (writes):** Per [Walrus's Network Reference](https://docs.wal.app/docs/network-reference), **Walrus
  does not operate a public unauthenticated publisher on Mainnet** (every write spends real SUI and WAL). To upload
  receipts on Mainnet:
  1. Point `PASSKI_WALRUS_PUBLISHER` (or `--walrus-publisher`) at your own authenticated Walrus publisher or a
     paid operator endpoint, with optional `PASSKI_WALRUS_PUBLISHER_TOKEN` / `--walrus-publisher-token` (sent as
     `Authorization: Bearer <token>`).
  2. Or use Mysten's official Mainnet upload relay (`https://upload-relay.mainnet.walrus.space`):
     - Inspect live relay tip pricing in US dollars (`$`) at any time:
       `passki-agent walrus-relay [--bytes 2048]` (fetches `GET /v1/tip-config` and quotes the SUI tip in `$`).
     - In the SDK, `fetchWalrusUploadRelayTipConfig`, `quoteWalrusUploadRelayTip`, `buildWalrusRelayTipAuthHash`,
       and `uploadBlobToWalrusRelay` implement Mysten's OpenAPI upload-relay protocol (`GET /v1/tip-config` and
       `POST /v1/blob-upload-relay`) with optional `maxTipUsd` dollar caps (fail-closed if exceeded or if the
       SUI/USD price feed is unreachable).
     - **Important protocol note:** Per Mysten's Walrus Upload Relay specification, `POST /v1/blob-upload-relay`
       requires the blob to be registered on Sui first (paying WAL for storage epochs + any required SUI tip,
       with `SHA-256(blobDigest || nonce || u64_le(unencodedLength))` in the Sui transaction inputs) and
       certified on Sui using the returned `confirmation_certificate`. Pass `uploadRelay: { registerBlob }` or
       `uploadRelay: { registration: { blobId, txId, nonce } }` to `publishAgentReceipt` (or use Passki's
       sponsored `PUT /api/aggron/publish` endpoint, which wraps `@mysten/walrus` + the upload relay), then
       verify the resulting blob id with `passki-agent verify-receipt <blobId> --online`.

Blobs are stored for 5 epochs unless `epochs` says otherwise.

## Verify

```bash
passki-agent verify-receipt <blobId>            # fetch from Walrus, check hash + ML-DSA-65 signature
passki-agent verify-receipt receipt.json        # or a saved envelope (also "-" for stdin)
passki-agent verify-receipt <blobId> --online   # also check the palias binding on passki.xyz
```

The exit code is 0 only when the receipt is valid. MCP: `passki_verify_receipt` with `blobId` or `envelope`, plus
optional `online: true`.

`verifyAgentReceipt(envelope, { online })` checks that:

1. the receipt matches the v1 schema (unknown fields are rejected);
2. `receiptHash` equals the SHA-256 of the canonical receipt;
3. `publicKey` is the key inside the signature, and derives the signer address;
4. the ML-DSA-65 signature verifies over the domain-separated canonical receipt;
5. the signer address equals `receipt.agentAddress`;
6. with `online: true`, `GET https://passki.xyz/api/pq/name/<palias>` reports the signer as the ML-DSA-65 key bound
   to that palias (`passki.pq`).

Online binding covers `.passki.eth` paliases. A tampered field breaks the hash, and re-hashing a tampered receipt
breaks the signature.

## Library

```ts
import {
  signAgentReceipt,
  publishAgentReceipt,
  fetchAgentReceipt,
  verifyAgentReceipt,
  fetchWalrusUploadRelayTipConfig,
  quoteWalrusUploadRelayTip,
  uploadBlobToWalrusRelay,
} from '@passki/agent';
```

## Batched receipts (two-tier, `passki-receipt-batch/v1`)

Walrus mainnet runs 1,000 shards, and RedStuff encoding bills every blob for at least **~64 MiB of encoded data**,
even a 2 KB receipt. A standalone blob per micropayment therefore costs about **$0.003-$0.005** all-in (relay tip,
WAL storage/write, Sui gas), which can exceed the micropayment itself. The same blob can hold hundreds or
thousands of receipts for nearly the same price, so Passki uses two tiers:

1. **Per payment, $0:** sign the ML-DSA-65 receipt and append it to a local queue,
   `~/.passki/receipts/<agent>/pending.jsonl` (file mode `0600`, directory `0700`; override the root with
   `PASSKI_RECEIPT_QUEUE_DIR` or `--queue-dir`).
2. **Flush:** bundle every pending receipt into ONE ML-DSA-65 signed `passki-receipt-batch/v1` envelope and store it
   as ONE Walrus blob. High-value receipts can still be published individually with `--walrus-receipt`.

```bash
passki-agent fetch juno-agent <url> --walrus-receipt-queue          # sign + queue locally ($0)
passki-agent receipts status juno-agent                            # pending count, $ spend queued, estimated batch size
passki-agent receipts flush juno-agent --dry-run                    # sign + archive the batch locally only
passki-agent receipts flush juno-agent --publisher <authenticated publisher URL> [--walrus-publisher-token TOKEN] [--epochs N]
passki-agent walrus-relay --bytes 2000000 --receipts 1000           # relay tip in $, plus amortized $ tip per receipt
passki-agent verify-receipt <blobId|batch.json> [--online]         # auto-detects single receipts and batch bundles
```

SDK: `agent.fetch(url, init, { walrusReceipt: { mode: 'queue' } })` (same for `fetchWithSuiPay`), then
`flushReceiptBatch('juno-agent', agent, { publisherUrl })`. MCP: `walrusReceipt: { mode: "queue" }` on
`passki_x402_fetch` / `passki_suipay_fetch`, then `passki_receipt_batch_status` and `passki_flush_receipt_batch`
(`dryRun: true` supported).

### Batch bundle

```json
{
  "version": "passki-receipt-batch/v1",
  "batchId": "rb-20261220T171500Z-3f9a…",
  "createdAt": "2026-12-20T17:15:00.000Z",
  "agentPalias": "juno-agent.passki.eth",
  "receiptCount": 1000,
  "totalAmountUsd": 3.0,
  "merkleRoot": "<hex SHA-256 Merkle root over the ordered receiptHash values>",
  "receipts": [ { "receipt": { … }, "receiptHash": "…", "publicKey": "…", "signature": "…" } ],
  "batchHash": "<hex SHA-256 of the canonical body above>",
  "signerPublicKey": "<base64 ML-DSA-65 public key>",
  "signature": "<base64 Sui ML-DSA-65 signature, flag 0x07>",
  "signatureAlgorithm": "ML-DSA-65"
}
```

- **Merkle root:** leaf = `SHA-256("00:" + receiptHash)`, node = `SHA-256("01:" + left + right)`, duplicating the
  last node on odd levels, in queue order.
- **Signature:** the agent signs `"Passki Walrus Agent Receipt Batch v1
" + canonical batch body` as a Sui personal
  message. The distinct prefix keeps batch signatures separate from single-receipt and login signatures.
- **Verification** (`verifyReceiptBatchEnvelope`, or `verifyAnyReceiptEnvelope` for auto-detection) checks the
  schema, `batchHash`, the ML-DSA-65 batch signature, `merkleRoot`, `receiptCount`, the USDC `$` total, and every
  inner receipt. Each inner receipt must be signed by the batch signer. With `online: true`, the palias binding is
  looked up only after all local checks pass.
- **Flush outcomes:** on success the batch is archived to `flushed/<batchId>.json` with its `blobId`, and exactly
  the flushed lines are removed from `pending.jsonl` (receipts queued during the upload stay pending). `--dry-run`
  writes `flushed/<batchId>.dry-run.json` and leaves the queue unchanged. If publishing fails, the signed batch is
  saved as `flushed/<batchId>.unpublished.json` and the queue is kept for retry. The flush result reports
  `totalAmountUsdFormatted`, `relayTipUsdFormatted` and `amortizedTipUsdFormatted` in `$`.

### Passki server-verified receipt batch anchor

Instead of publishing directly to Walrus, an agent can anchor its signed batch on the Passki Worker. The Worker
re-verifies everything before storing it, so anyone can later fetch the batch by its `batchId` from `passki.xyz`
without needing a Walrus publisher or blob id.

- `POST /api/receipts/batch`: body is the signed `passki-receipt-batch/v1` bundle (max **256 KiB**, `413` if larger).
  The Worker checks the strict schema and `batchId` format, recomputes `batchHash` and the SHA-256 `merkleRoot`,
  verifies the ML-DSA-65 batch signature and every inner receipt (hash + ML-DSA-65 signature, same signer), and
  checks that the signer is the ML-DSA-65 key bound to `agentPalias` in the post-quantum name registry. It fails
  closed: `400` for schema/hash/Merkle problems, `401` for bad signatures, `403` for unregistered or mismatched
  paliases. Returns `201` when anchored, `200` when the identical batch is re-posted, and `409` if the `batchId`
  is already anchored with a different `batchHash`. Response:
  `{ ok, batchId, agentPalias, receiptCount, totalAmountUsd, merkleRoot, anchoredAt, walrusBlobId?, verifyUrl }`.
  If `WALRUS_PUBLISHER_URL` is configured, the Worker also mirrors the batch to Walrus best-effort.
- `GET /api/receipts/batch/:batchId`: `{ ok, batch, agentPalias, anchoredAt, walrusBlobId?, verifyUrl }`, or `404`.
- `GET /api/receipts/agent/:name`: latest 50 anchored batch summaries for a palias (label or `<label>.passki.eth`),
  newest first, each with `batchId`, `receiptCount`, `totalAmountUsd`, `merkleRoot`, `anchoredAt` and `verifyUrl`.

Anchored batches are stored in Passki's existing `PASSKI_X402_HUB` Durable Object (SQLite), so no new Cloudflare
binding is needed.

Because each ML-DSA-65 receipt envelope is about 7 KB (a 3,309-byte signature plus a 1,952-byte public key, both
base64), the 256 KiB limit fits roughly **30 ML-DSA-65 receipts per anchored batch**. Larger batches get `413`;
publish those to Walrus directly, or flush more often.

```bash
passki-agent receipts flush juno-agent --passki-anchor [--api https://passki.xyz]   # anchor on the Passki Worker
passki-agent verify-receipt rb-20261221T083000Z-0123456789abcdef --online          # fetch + verify an anchored batch
```

```bash
curl https://passki.xyz/api/receipts/batch/<batchId>
curl https://passki.xyz/api/receipts/agent/juno-agent
```

`--passki-anchor` replaces the direct Walrus publish. On success the batch is archived to
`flushed/<batchId>.json` with its `anchorUrl` (plus `anchoredAt` and `walrusBlobId` when present) and the flushed
receipts leave the queue. If the anchor rejects the batch, the queue is kept and
`flushed/<batchId>.unpublished.json` records only `passki_anchor_failed` and the HTTP status. SDK:
`flushReceiptBatch('juno-agent', agent, { passkiAnchor: true })`. MCP: `passki_flush_receipt_batch` with
`{ "passkiAnchor": true }`, and `passki_verify_receipt` with `{ "batchId": "rb-..." }`.
`verify-receipt <rb-...>` fetches `GET <api>/api/receipts/batch/<batchId>`, checks that the returned `batchId`
matches, and verifies the batch and every inner receipt (`--online` also checks the palias binding).

### Real $ economics (live mainnet, SUI ≈ $0.595)

The relay tip for any blob up to the 64 MiB encoded floor is ~2,621,440 MIST ≈ **~$0.0016**. Batched with storage
and gas, one blob costs about **$0.003-$0.005**:

| Receipts in one blob | Approx. all-in cost per receipt |
| --- | --- |
| 1 | ~$0.003-$0.005 |
| 100 | ~$0.00003-$0.00005 |
| 1,000 (~2 MB of ML-DSA-65 receipts) | ~$0.000003-$0.000005 |
