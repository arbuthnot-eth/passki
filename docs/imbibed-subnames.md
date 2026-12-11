# imbibed.eth universal usernames

`<name>.imbibed.eth` is the canonical passki username. It replaces `whelm.eth`,
which has expired. Any ENS-aware wallet or app resolves it. Claims are free and
instant, and there is **no per-name onchain transaction**.

## Ownership (verified read-only on mainnet, 2026-12-02)

| Fact | Value |
|---|---|
| ENSv2 ETHRegistry | `0xF60aba43e1F7f3dab1186Ff03B561401c9dF85E2` |
| tokenId (`getTokenId(labelhash("imbibed"))`) | `0xa2c356bf2fa87772fdf4c0e45dba530f0448d72bbf9e1af8b0cac19400000000` |
| owner (`ownerOf`) | `0x9e825c8DB5758A7B888d281b83e28792233a3314` (EOA; primary name imbibed.eth) |
| status | REGISTERED |
| expiry | 1826797547 = 2027-11-21 11:45:47 UTC (06:45:47 AM EST) |
| v1 | migrated (BaseRegistrar and Registry owner = ENSv2 graveyard; no NameWrapper) |
| current resolver | `0xab5db99d…6c40` (PermissionedResolver proxy): ETH `0x9e82…3314`, SOL `GcSoPa7p…sNQr`, nothing else |

## Architecture

```
wallet ──resolve(alice.imbibed.eth)──▶ ENS Universal Resolver
   │   no subregistry for "alice" → wildcard: use imbibed.eth's resolver
   ▼
OffchainResolver 0x82a7…334d   (existing contract, already deployed)
   │   revert OffchainLookup(url = https://passki.xyz/ens-resolver/{sender}/{data}.json)
   ▼
passki worker  handleEnsCcipRead → resolveImbibed → ImbibedSubnames DO
   │   signs keccak(0x1900‖resolver‖expires‖keccak(extraData)‖keccak(result))
   ▼
OffchainResolver.resolveWithProof verifies the signer → answer
```

* **Store:** the `ImbibedSubnames` Durable Object (SQLite-backed, migration
  `v20`) holds `label → {owner (Sui), records}` and `owner → [labels]`, with up to 3
  names per Sui account.
* **Records:**
  * coin **784** (SUI) is always the signed-in Sui account, enforced on the server.
  * **60** (ETH), **0** (BTC as an ENSIP-9 scriptPubkey), and **501** (SOL) come
    from the user's Ika dWallet addresses. `addr(node)` returns the ETH address.
  * text: `xyz.walrus.blob` (Walrus blob ID), `xyz.atlas.endpoint` (Atlas agent
    endpoint, defaults to `https://atlas.imbibed.workers.dev`), and `url`, `avatar`, `description`.
  * `name` and `sui` text are derived from the record.
* **Bare `imbibed.eth`:** once the resolver moves, the gateway answers the parent with its
  current onchain records (ETH `0x9e82…3314`, SOL `GcSoPa…sNQr`), so the
  primary name and existing addresses keep working.
* **Auth:** `POST /api/ens/imbibed/claim|release` requires the `.SKI` owner
  proof (`x-ski-owner-proof`), the same Ed25519 sign-in proof used elsewhere in
  passki. This means no extra wallet prompt.
* **UI:** Settings → "Username · imbibed.eth". It checks availability live and claims or updates
  with the user's Ika addresses plus an optional Walrus blob ID.
* **API:**
  * `GET /api/ens/imbibed/name/:label` (availability and records)
  * `GET /api/ens/imbibed/owner/:sui`
  * `GET /api/ens/imbibed/setup` (the onchain plan below)

### Why this design (fewest and cheapest txs for Brandon)

| Option | Onchain work |
|---|---|
| **Chosen: reuse the OffchainResolver + ENSv2 wildcard** | 2 one-time txs, about 30–50k gas each, no deploy, and **zero per-name txs** |
| A UserRegistry for imbibed.eth, plus setSubregistry, plus a per-name `register` | a registry deploy, 1 tx to link it, and **1 tx and gas for every username** |
| Deploy a new resolver | a deploy (about $0.5–1) plus setResolver, with no benefit over reusing the existing one |

The existing resolver is already trusted by `0xe7ac32bf…0a11`, which is the
`ENS_SIGNER_PRIVATE_KEY` the worker exposes at `/api/ens-signer-address`, and
its admin is Brandon's `0xa964…1bc1` (invalid.eth).

## Onchain steps (Brandon signs; nothing was sent)

**Step 0: deploy the worker to production first.** The deploy must include this branch's gateway
fixes and the v20 DO migration. If it doesn't, step 2 makes `imbibed.eth` itself stop resolving,
because the live gateway currently returns 500.

**Tx 1: point the resolver's gateway at passki.xyz.** sui.ski is down.

* from: `0xa964b8b83290b60f27d57a8b9e07862ceb5e1bc1` (resolver admin)
* to: `0x82a75f7bf6a92207dc15b52fc266855382d8334d`
* call: `setUrl("https://passki.xyz/ens-resolver/{sender}/{data}.json")`
* calldata: `0x252498a2` followed by the ABI-encoded string (full hex at `/api/ens/imbibed/setup`)

**Tx 2: set imbibed.eth's resolver.**

* from: `0x9e825c8DB5758A7B888d281b83e28792233a3314` (imbibed.eth owner)
* to: `0xF60aba43e1F7f3dab1186Ff03B561401c9dF85E2` (ENSv2 ETHRegistry)
* call: `setResolver(0xa2c356bf2fa87772fdf4c0e45dba530f0448d72bbf9e1af8b0cac19400000000, 0x82a75f7bf6a92207dc15b52fc266855382d8334d)`
* calldata: `0xbc7b6d62a2c356bf2fa87772fdf4c0e45dba530f0448d72bbf9e1af8b0cac1940000000000000000000000000000000082a75f7bf6a92207dc15b52fc266855382d8334d`

Both were simulated with `eth_call` from the correct senders and succeed. Tx 2
reverts from any other address. Tx 1 also moves whelm.eth's and waap's gateway to
passki.xyz, which is harmless because whelm.eth is expired and sui.ski is dead.

## Bugs fixed on the way (the gateway had never produced a valid proof)

> Update 2026-12-10: master independently landed the same extraData and noble-v2 signing fixes (commit 11777b6), so this branch now only adds the imbibed.eth routing on top of master's `signResolverMessage(…, extraData, …)`. The notes below are kept for the record.

1. **Wrong digest.** The worker hashed the full `resolve` calldata, including the selector, but the
   contract hashes `abi.encode(name, data)`. Every answer would have
   failed with "signer not allowed". The fix is `resolverExtraData()`.
2. **@noble/curves v2.** `secp256k1.sign` returns bytes and pre-hashes by default,
   so `sig.r` was undefined and threw, which is the likely cause of the live 500s. The fix uses
   `{prehash:false, format:'recovered'}`. `ed25519.utils.randomPrivateKey` was also renamed
   to `randomSecretKey`.

The test suite checks signatures with the contract's exact hash. I also verified
against the **deployed** contract: `resolveWithProof` was called via mainnet `eth_call`
with a state override that allowlists a test signer, and it returned the expected address for
`alice.imbibed.eth` (coins 784 and 60) and for `imbibed.eth`.

## Trust model and follow-ups

* Answers are only as honest as the worker's hot signer key and the DO. This is
  the standard CCIP-Read tradeoff. Rotate the key with `setSigners` from the admin.
* Ika addresses are supplied by the client and checked for format only. A follow-up is to verify them
  against the user's dWallet caps on the server.
* Labels are ASCII `[a-z0-9-]`, 3–63 characters, with no punycode, to avoid homoglyph phishing. The list
  of reserved names is in `RESERVED`.
* Possible later step: mirror names into the ENSv2 subregistry for users who want an NFT.
