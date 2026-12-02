# OffchainResolver — ENS CCIP-read contract for `*.whelm.eth` / `*.waap.eth`

Standard ENSIP-10 / EIP-3668 resolver that redirects ENS lookups to the sui.ski
Cloudflare Worker gateway at `/ens-resolver/:sender/:data.json`. Responses are
signed by `ENS_SIGNER_PRIVATE_KEY` (hot signer on the Worker) with ultron's ETH
dWallet address as a standing co-signer for threshold-signed rotation.

## Why this contract exists

The SUIAMI roster lives on Sui. ENS lives on Ethereum L1. CCIP-read bridges them:
the wallet queries `alice.whelm.eth`, Ethereum returns `OffchainLookup(...)`, the
wallet fetches the signed response from our Worker, the contract's
`resolveWithProof` verifies the signer, the wallet renders the answer.

One deployed contract serves many parents. The gateway demultiplexes by the
DNS-encoded name inside the `name` field — see `src/server/ens-resolver.ts`
`ACCEPTED_PARENTS` set.

## Deploy recipe

Prerequisites:
- Solidity ^0.8.20 toolchain (Foundry preferred; Hardhat / Remix work too).
- `@ensdomains/ens-contracts` v1.x for `IExtendedResolver` + `SignatureVerifier`.
- An ETH wallet with ~$2 for deployment gas (whelm.eth dWallet recommended).

Constructor args:

```solidity
address[] memory signers = new address[](2);
signers[0] = 0xe7ac32bf8f8bc705a269687bf7c730e44f840a11; // ENS_SIGNER_PRIVATE_KEY addr (Smeargle 2026-04-17)
signers[1] = 0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d; // ultron ETH dWallet (threshold co-signer)

string memory url = "https://sui.ski/ens-resolver/{sender}/{data}.json";

new OffchainResolver(url, signers);
```

## Post-deploy wiring

Once deployed at `0xABCD…`, bind it to each accepted parent:

```js
// whelm.eth — IKA-native dWallet signs (already whelmed)
await ensRegistry.setResolver(
  namehash('whelm.eth'),
  offchainResolverAddr,
);

// waap.eth — waits for future `whelm('waap')` ceremony
```

Then call `OffchainResolver.setAdmin(ultronDwalletAddr)` so future rotations are
threshold-gated instead of hot-key gated.

## Gas budget

Actual mainnet check 2026-04-17: gas price **0.195 gwei**, ETH **$2,424.80**.

- Deploy (~1.2M gas): **~$0.57**
- `setResolver` per parent (~50k gas): **~$0.024**
- `setAdmin` (~30k gas): **~$0.015**
- `rotateSigners` (~45k gas per rotation): **~$0.022**

At the 50 gwei scenarios that used to be the norm, multiply by ~250× (so deploy was ~$150 back then). Gas has been this low since the Dencun / blob-throttling era — budget might spike during mainnet congestion, but routine deploys are sub-dollar today.

## Source of the signer addresses

See `docs/superpowers/handoff-2026-04-17-metang-arc.md` — Smeargle rotated the ENS
signer key on 2026-04-17 (old `0x04354d56…3902` printed to terminal, rotated to
`0xe7AC32Bf…0a11`). The ultron ETH dWallet `0xcaA8d6F0…882d` is the imported-key
IKA dWallet earmarked for this threshold role.

## imbibed.eth (ENSv2)

The same deployed instance (`0x82a75f7bf6a92207dc15b52fc266855382d8334d`) also
serves `imbibed.eth` and every `<name>.imbibed.eth` through ENSv2 wildcard
resolution. See [`docs/imbibed-subnames.md`](../../docs/imbibed-subnames.md).
Note: the gateway must sign `keccak256(abi.encode(name, data))` (the
`resolve` calldata *without* its 4-byte selector) as `extraData`; see
`resolverExtraData` in `src/server/ens-resolver.ts`.
