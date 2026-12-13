# Sweep to USDC — design (short)

**Date:** 2026-12-13 · **Status:** draft for brando's approval

## Why
Money that lands on a Passki name's ETH, Base, SOL or BTC address sits in an IKA dWallet.
There is no private key (by design) and today no screen can spend it, so it is safe but stuck.
brando wants it to become spendable USDC on Sui without ever having to hold gas on the other chain.

## Goal
One button per chain, **Sweep to USDC**. The user's own IKA dWallet signs in the browser. Each chain's
fee comes out of the swept coin, and USDC lands at the user's Sui address.

## Non-goals and anti-goals
- No private key on a Worker, ever. That includes the gas-paying key the CCTP bridge uses today (see below).
- No custodial hop. Passki never holds the user's coins in between.
- Gas is never paid for the user from a server keypair.

## Approaches considered
1. **Swap on the source chain, then Circle CCTP to Sui (chosen for ETH, Base and SOL).** USDC is native on both ends,
   and the bridge code is already merged (#212). It costs a DEX fee plus CCTP's fast fee (≤0.5%, usually a few bps).
2. **An intent or solver service (native coin in, USDC on Sui out).** One transfer and no DEX step. It adds a third party
   and its fee, and it needs that service to support Sui. This is the only route for **BTC**, since CCTP has no Bitcoin
   domain. The provider is still to be verified, and BTC is the last phase.
3. **Wrap the coin and sell it on Sui.** More hops and wrapped-asset risk. Rejected.

## Plan
**Phase 0. Take the server key out of the CCTP Sui mint.**
- `/api/bridge/complete` stops signing with `ultronKeypair`. It returns `{message, attestation}`, and the caller's own
  wallet submits the mint (the receive call is permissionless). The caller pays about 0.005 SUI of gas.
- Voucher funding moves to a check: after the mint, the server confirms on chain that the nonce was received and the
  mint paid the treasury, then funds the voucher.
- `passki-agent bridge complete` signs with the agent's own key.

**Phase 1. ETH and Base.** The dWallet (secp256k1) signs one EVM transaction:
- An ETH→USDC swap with a deadline and a minimum output.
- Then `depositForBurn` to the Sui domain, with mintRecipient = the user's Sui address.
- The fee comes from the ETH, keeping enough for gas.
- The Sui mint then happens as in Phase 0.

**Phase 2. SOL.** The dWallet (ed25519) signs a Solana transaction: a Jupiter SOL→USDC swap, then CCTP to Sui. The fee is paid in SOL.

**Phase 3. BTC.** Choose a verified BTC→USDC-on-Sui provider. The dWallet signs the BTC transfer, and the fee comes from the BTC.

## Proof per phase (Rule Zero)
- Unit tests for every transaction builder, each failing first.
- A mainnet simulation before any send.
- A $1-scale real run that brando signs.
- A fresh reviewer checks each phase.

## Open for brando
- Phase 0 ends Passki's free Sui gas for bridge mints. The other way to keep it free is an IKA dWallet gas sponsor,
  which is a larger build. Recommendation: the user pays about 0.005 SUI now, and the sponsor comes later.
