# Multichain MVR + ENS Universal Name Contract Registry

Sui's [Move Registry (MVR)](https://docs.sui.io/sui-stack/mvr/move-registry) lets developers address packages as `@org/package` or `@org/package/2`. This module extends that exact UX across the main chains, anchored to **ENS universal names** (`pkg.org.eth`).

Main functionality lives in passki first (`src/client/ens-mvr.ts`), with a Worker API and an in-app **Contract Registry** panel.

## Identifiers

| Input | Kind | Derived ENS name | Derived MVR name |
|---|---|---|---|
| `@org/pkg` | MVR | `pkg.org.eth` | `@org/pkg` |
| `@org/pkg/2` or `@org/pkg/v2` | MVR (pinned version) | `pkg.org.eth` | `@org/pkg/2` |
| `org.sui/pkg` | MVR (SuiNS form) | `pkg.org.eth` | `@org/pkg` |
| `pkg.org.eth` | ENS universal name | `pkg.org.eth` | `@org/pkg` |
| `org.eth` | ENS org name | `org.eth` | — |

## Resolution

1. **Sui Move (SLIP-44 `784`)**
   - Official MVR REST: `GET https://mainnet.mvr.mystenlabs.com/v1/resolution/@org/pkg` (and `/v1/resolution/bulk` POST), plus the testnet host.
   - Fallback: ENSIP-9 `addr(node, 784)` via the [ENS Universal Resolver](https://docs.ens.domains/web/resolution/) at `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`, including ERC-3668 CCIP-Read. Gateways must be HTTPS with a DNS hostname — `http://`, credentials, localhost, and IP literals are skipped so a malicious `OffchainLookup` cannot SSRF the Worker.
   - Last resort: `mvr.sui` text record.
2. **EVM (`60`) + L2s (ENSIP-11 `0x80000000 \| chainId`)**
   - Ethereum mainnet `60`
   - Base `2147492101`, Arbitrum One `2147525809`, Optimism `2147483658`, Polygon `2147483785`
3. **Solana (`501`)** — Base58 program ID
4. **Bitcoin (`0`)** — P2WPKH / P2TR / P2PKH / P2SH scriptPubKey
5. **MVR text records** — `mvr.version`, `mvr.abi`, `mvr.idl`, `mvr.git`, `mvr.walrus`

## Publish

`buildRegisterContractRecord` (and `POST /api/mvr/register`) emits a single ENS Public Resolver `multicall` of `setAddr` + `setText` so a team can bind Sui, EVM (including L2s), Solana, Bitcoin, version, and Walrus ABI/IDL metadata under one ENS name in one transaction.

The in-app form is prefilled with the live Sui Testnet `personal_vault` package:

`0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f`

as `personal-vault.whelm.eth`.

## API + UI

- `GET /api/mvr/resolve?q=@org/pkg` — Worker-side resolution (MVR + ENS)
- `POST /api/mvr/register` — calldata builder
- In-app **MVR** toggle (also `#mvr` / `#registry`) opens the Contract Registry panel. Lookup works without sign-in. Publishing is calldata-only unless the user explicitly signs with `window.ethereum`.

## Files

- `src/client/ens-mvr.ts` — isomorphic parser, coin types, calldata, resolution
- `src/client/ens-mvr.test.ts` — parsing, ENSIP-9/11, multicall, mocked resolution, CCIP-Read URL safety, homoglyph / address edge cases
- `src/client/mvr-registry-ui.ts` — Contract Registry panel
- `src/server/mvr-resolve.ts` — Worker routes
