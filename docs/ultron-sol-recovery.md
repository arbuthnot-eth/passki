# Ultron Solana recovery (offline only)

Ultron no longer signs Solana moves on the server. Removed from the Worker: `POST /api/cache/withdraw-sol-ultron`,
`POST /api/cache/sweep-sol-ultron`, `GET /api/cache/ultron-sol-probe`, the 4 GiB `UltronSignerContainer`
(`container/ultron-signer`), the `ULTRON_SIGNER` binding, `WITHDRAW_SOL_TOKEN`, and the `sweepSolUltron` /
`withdrawSolUltron` browser hooks plus the admin "Move $X from ultron" sweep step.

The user path is Passki-native end to end: the owner's passkey creates and pays for their own Ika dWallet, and USDC on the
user's Solana dWallet goes straight to their own Sui address over Circle CCTP V2 (`src/solana-cctp.ts`,
`src/sol-cctp-burn.ts`, the main-screen sweep button -> `sweepSolToSui`). No server key signs anything for it.

## If USDC ever lands on sol@ultron (GfVzGH…ws1DW) again

It is an Ika ed25519 dWallet owned by ultron's Sui key, so it can only be moved by a local run on the owner's machine:

```
bun scripts/withdraw-sol-ultron.ts --dry-run                           # read-only, no key
ULTRON_PRIVATE_KEY=suiprivkey1… bun scripts/withdraw-sol-ultron.ts      # all USDC -> brando.passki.eth
```

The Solana encoding, simulation and signature verification live in `scripts/lib/ultron-sol-withdraw.ts` (tests beside it).
Nothing under `src/` may import it; `src/server/ultron-signing-removed.test.ts` enforces that.
