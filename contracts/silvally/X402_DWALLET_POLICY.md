# x402 dWallet Policy (Sui Move)

Module: `contracts/silvally/sources/x402_dwallet_policy.move` (package `silvally`, address `ski`)
Tests: `contracts/silvally/tests/x402_dwallet_policy_tests.move`

Wraps one IKA `DWalletCap` in a shared, owner-controlled policy so AI-agent
paliases can get IKA `MessageApproval`s for x402 payments only within
owner-set **$** limits. All limits are integer micro-USD
(`1_000_000 == $1.00`).

## Objects

| Object | Kind | Purpose |
| --- | --- | --- |
| `X402DWalletPolicy` | shared | Holds `Option<DWalletCap>`, pool accounting, `Table<u64, AgentCard>` |
| `X402PolicyOwnerCap` | owned (`key, store`) | Human passkey owner's authority, bound to one policy |
| `AgentCard` | stored in policy table | Ephemeral $-capped delegation to one agent address |

Agent card fields: `delegate`, `max_per_tx_micro_usd`, `budget_micro_usd`,
`spent_micro_usd`, `step_up_threshold_micro_usd`, `expires_at_ms`,
`allowed_origins` (empty = any), `active`, `reclaimed`, `pending_step_up`.

## Functions

Owner (require `&X402PolicyOwnerCap` bound to the policy):
- `create_policy(dwallet_cap, signature_algorithm, hash_scheme, pool_limit_micro_usd, ctx) -> X402PolicyOwnerCap`
- `mint_agent_card(policy, owner_cap, delegate, max_per_tx_micro_usd, budget_micro_usd, step_up_threshold_micro_usd, expires_at_ms, allowed_origins, clock) -> u64`
- `revoke_agent_card(policy, owner_cap, card_id)` — instant deactivation
- `owner_reclaim_card(policy, owner_cap, card_id, ctx)` — return unused $ to pool any time
- `approve_step_up(policy, owner_cap, card_id, amount_micro_usd, origin, message)` — one-shot co-approval bound to exact amount, origin and sha2-256(message)
- `set_pool_limit(policy, owner_cap, pool_limit_micro_usd)`
- `set_paused(policy, owner_cap, paused)` — emergency stop for all cards
- `withdraw_dwallet_cap(policy, owner_cap) -> DWalletCap` — owner takes custody back; policy closed permanently
- `owner_approve(policy, owner_cap, coordinator, message) -> MessageApproval` — owner signs directly

Agent:
- `approve_x402_spend(policy, coordinator, card_id, origin, amount_micro_usd, message, clock, ctx) -> MessageApproval`

Permissionless:
- `reclaim_expired_card(policy, card_id, clock, ctx)` — once `clock >= expires_at_ms`, returns unused $ to pool

## Checks in `approve_x402_spend` (in order)

1. Policy not closed (cap not withdrawn) and not paused
2. Card exists; `tx sender == card.delegate`
3. Card `active` and not reclaimed
4. `clock.timestamp_ms() < expires_at_ms`
5. Origin in `allowed_origins` (if non-empty)
6. `amount > 0`, `amount <= max_per_tx_micro_usd`, `amount <= budget - spent`
7. If `amount > step_up_threshold_micro_usd`: a pending owner step-up must match exact amount, origin and message hash; it is consumed
8. Record spend, emit `X402SpendApproved` (policy, card id, delegate, origin, amount_micro_usd, message, message_hash, stepped_up, card spent/remaining, timestamp)
9. `coordinator::approve_message(coordinator, &cap, signature_algorithm, hash_scheme, message)` — same call as `dwallet_subname_policy`

## Pool accounting

`allocated = Σ unused budget of unreclaimed cards + Σ all $ spent through cards`.
Minting reserves the card budget; reclaiming returns only the unused part.
Spent $ never returns, so `pool_limit_micro_usd` is a lifetime $ ceiling for
agent cards on this policy.

## Known limitation

The chain cannot read the $ value inside an opaque cross-chain signing
payload (e.g. an EIP-3009 authorization on Base). Enforcement is over the
`amount_micro_usd` declared by the caller. The event commits the exact
approved message and its sha2-256 so receipt verifiers / indexers can check
the declared $ against what was signed. Step-up approvals are bound to that
message hash, so the owner approves the exact payload.

## Testing note

`sui move test` on `master` cannot compile the pre-existing
`dwallet_subname_policy_tests` / `steel_jacket_tests`: they call
`*_for_testing` helpers from the removed IKA shim, which the real
`dwallet-labs/ika@mainnet-v1.1.8` source does not provide. The new tests
avoid IKA test objects by building a cap-less (open) policy and exercising
the same `enforce_and_record` path; the IKA call is type-checked by
`sui move build`. Run the new tests with the legacy files moved aside:

```bash
cd contracts/silvally
mkdir -p /tmp/legacy && mv tests/dwallet_subname_policy_tests.move tests/steel_jacket_tests.move /tmp/legacy/
sui move test
mv /tmp/legacy/*.move tests/
```
