# Design Notes: Passki Primitives for a Browser-Native Wallet

**Author:** Brandon Arbuthnot (`arbuthnot-eth` · `brando.passki.eth`)
**Status:** independent engineering notes, not a product proposal. Not affiliated with or endorsed by Brave Software.

**Related upstream work (all open, not merged as of 2026-12-12):**
- `brave/brave-core` multichain ENS resolution: #41748 (ENSIP-9/11/19/23 encoders), #41825 (`JsonRpcService::EnsGetAddr` over Mojo), #41826 (Send-screen UI), #42553 (EIP-3668 CCIP-Read multi-gateway fallback, addresses brave-browser#24432)
- Brave Pay RFCs tracked in `brave/brave-browser#62625`: x402 / EIP-3009 payment core and EIP-5564 stealth checkout, each with a C++20 prototype branch

---

## 1. Problems these primitives address

1. **Seed phrases** are the biggest onboarding drop-off for browser wallets.
2. **Static addresses leak**: sharing an address or `.eth` name exposes balance and history to every counterparty.
3. **Chain fragmentation**: separate addresses and gas tokens per chain.

## 2. What runs today on passki.xyz (mainnet beta, unaudited)

| Primitive | Where | State |
|---|---|---|
| Passkey wallet, ML-DSA-65 (Sui `0x07`) signing from WebAuthn PRF | `src/sui-pq.ts`, `passki/pq` | Live on Sui mainnet |
| One name across chains via ENSv2 CCIP-Read (`0x02cb…e0c5` on `passki.eth`) | `/ens-resolver/*` | Live (ETH, Base, L2s, BTC, SOL, SUI, TRON) |
| ERC-5564 stealth addresses (secp256k1 scheme 1, view tags) | `passki/stealth`, `/api/stealth/roundtrip/:handle` | Live library + round-trip proof |
| Sign in with Passki (nonce-bound, alias-aware verify) | `/developers`, `POST /api/auth/verify` | Live |
| Multi-login co-recovery (`PasskiAlias` Move + IKA 2PC-MPC) | `contracts/passki-alias` | Move tests pass; not yet published to mainnet |
| x402 Brave Search gateway + stealth sweep planner | `/brave-pay`, `/api/search/brave` | Live |

## 3. How they could map onto a browser wallet (phased sketch)

1. **Resolution first:** land the open ENS PRs above so any ENSv2 multichain name (including `*.passki.eth`) resolves natively in the Send screen.
2. **Private receive:** publish an `eip5564.stealth` meta-address per account and scan announcements with view tags; open questions (outbound funding unlinkability, deterministic key derivation and recovery, scan cost) are listed in the #62625 RFC.
3. **Agent / x402 payments:** per-origin spend caps and EIP-3009 authorizations built in the browser process, with a passkey human-in-the-loop for anything above the cap.

## 4. Verification

- `bun test`: 526 pass / 0 fail across 57 files (2026-12-12)
- `cd contracts/passki-alias && sui move test`: 6 pass
- Live checks: see [`docs/PRESENTATION_AUDIT.md`](./docs/PRESENTATION_AUDIT.md)
