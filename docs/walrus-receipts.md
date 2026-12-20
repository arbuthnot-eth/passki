# Walrus agent payment receipts (ML-DSA-65)

Every micropayment a Passki agent makes can leave a signed, content-addressed receipt on Walrus. Each agent is a
**palias** (a payment alias, such as `juno-agent.passki.eth`): a name that points at the agent's post-quantum
ML-DSA-65 key. Anyone holding a receipt's Walrus blob id can check what the agent bought, what it paid, which
SuiPay grant authorized it, and which palias signed it. This answers the founders' call for agent actions that can
be verified through a credibly neutral layer.

Code: [`packages/passki-agent/src/walrus-receipts.ts`](../packages/passki-agent/src/walrus-receipts.ts). It reuses
Passki's existing ML-DSA-65 helpers (`src/sui-pq.ts`) and Walrus mainnet operators (`src/client/walrus.ts`). No new
dependencies.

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
