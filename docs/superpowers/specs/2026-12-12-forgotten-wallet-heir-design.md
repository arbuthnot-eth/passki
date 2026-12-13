# Forgotten-Wallet Rule — Heir Handover

**Status:** approved 2026-12-12
**Pitch:** A will for your wallets, enforced by the blockchain. Name your main wallet
as heir; if an old wallet sits unused too long, control passes to you — no one holds
your keys, and nothing is public unless the handover actually happens.

## Why
Users accumulate wallets (social login, passkeys, extensions). Funds in forgotten ones
get lost. Users with limited access (incarcerated, ill, elderly) need their main wallet
to inherit control without anyone custodying keys.

## Approaches
1. **Control handover (chosen).** On-chain rule hands the alias (its DWalletCaps → BTC/ETH/SOL
   addresses) to the heir. Enforced by Move; keyless; no fees, no dust, no privacy leak.
2. **Automatic money sweep.** Rejected: safe enforcement needs Move to parse BTC/ETH/SOL txs;
   the shortcut trusts the Worker to build transfers (violates capabilities-not-keys), costs
   fees, and links wallets publicly.
3. **Notify only.** Insufficient for the user-can't-act case.

## Goals
- Heir stored as a commitment `keccak256(bcs(heir_address) ‖ salt)`; salt ≥ 16 bytes.
  The link is public only if a claim happens.
- Inactivity window 30–730 days (default 180). Grace 30 days.
- Activity = any authorized alias calling a mutating function that takes the clock
  (`heartbeat`, `borrow_cap`, `borrow_cap_mut`, `set_heir`). Activity also cancels a pending claim.
  Agent spends (`authorize_agent_spend`) do NOT count — an agent must not keep a forgotten
  wallet alive forever.
- `start_claim` permissionless (the reminder agent can fire it), only after inactivity, only
  with the correct heir + salt. Destination cannot be redirected.
- During grace the heir has NO control (so the old login's cancel is meaningful).
- `finalize_claim` permissionless after grace: aliases = {heir}, primary = heir, epoch += 1
  (old logins immediately lose `seal_approve`), heir plan removed (heir sets its own).

## Non-goals / anti-goals
- No fund movement on-chain. No server-held keys. No deletion of addresses.
- Does not recover coins held at a bare Sui login address (only the alias's held caps/objects).

## After handover ("Retired")
Off-chain, in later work: re-encrypt the IKA user share to the heir (`update_metadata`),
repoint `.passki.eth`/`.sui` names to the heir's addresses, keep old addresses receive-only
and watched (Sui inbound watcher / Helius), label the wallet "Retired" in the UI. Never delete.
Warn while active if funds sit at a bare Sui login address.

## Contract (contracts/passki-alias, unpublished — signatures may change)
- `set_heir(alias, commitment, inactivity_ms, clock, ctx)` — alias only; replaces any plan; aborts if a claim is pending.
- `clear_heir(alias, ctx)` — alias only.
- `heartbeat(alias, clock, ctx)` — alias only; records activity, cancels a pending claim.
- `borrow_cap` / `borrow_cap_mut` — now `&mut PasskiAlias` + `&Clock`; record activity.
- `start_claim(alias, heir, salt, clock, ctx)` — permissionless.
- `finalize_claim(alias, clock, ctx)` — permissionless.
- Views: `has_heir_plan`, `last_active_ms`, `claimable_at_ms`, `claim_pending`, `finalize_at_ms`.
- Events: `HeirSet` (no heir address), `HeirCleared`, `ClaimStarted`, `ClaimCancelled`, `HeirFinalized`.

## Later (separate plans)
Reminder agent (DO alarm: 30d/7d notices, fires start/finalize), UI (set heir, countdown,
Retired label), mainnet publish (asks the user first).
