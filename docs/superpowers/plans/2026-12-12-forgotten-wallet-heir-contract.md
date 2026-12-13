# Forgotten-Wallet Heir — Contract Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the heir handover rule to `contracts/passki-alias` with Move tests.

**Architecture:** All in `sources/alias.move` (heir logic needs private fields and `borrow_cap` must record activity; a second module would create a dependency cycle). State lives in a dynamic field `HeirKey → HeirPlan` on the alias UID.

**Tech Stack:** Sui Move 2024, `sui move test` (sui 1.70.2).

**Spec:** `docs/superpowers/specs/2026-12-12-forgotten-wallet-heir-design.md`

## Global Constraints
- MIN_INACTIVITY_MS = 30 days, MAX_INACTIVITY_MS = 730 days, GRACE_MS = 30 days, MIN_SALT_LEN = 16, commitment length 32.
- Commitment = `sui::hash::keccak256(bcs::to_bytes(&heir) ++ salt)`.
- Contract stays unpublished; do not run `sui client publish`.

## Review Focus
- Heir tries to act during grace (revoke old login) → must not be an alias yet → `test_heir_has_no_control_during_grace`.
- Old login active via `borrow_cap` just before claim → claim aborts (not inactive) → `test_borrow_cap_counts_as_activity`.
- Agent spend on a forgotten wallet does not keep it alive → `test_agent_spend_does_not_reset_clock`.
- Wrong salt / wrong heir → abort `EBadHeirReveal` → `test_wrong_reveal_aborts`.
- Finalize before grace ends, or after a cancel → abort → `test_finalize_too_early_aborts`, `test_heartbeat_cancels_claim`.

---

### Task 1: Heir rule in alias.move + tests

**Files:**
- Modify: `contracts/passki-alias/sources/alias.move`
- Create: `contracts/passki-alias/tests/heir_tests.move`
- Modify: `contracts/passki-alias/tests/alias_tests.move` (borrow_cap call sites gain `&mut` + clock)

**Interfaces (produces):**
```move
public fun set_heir(a: &mut PasskiAlias, commitment: vector<u8>, inactivity_ms: u64, clock: &Clock, ctx: &TxContext)
public fun clear_heir(a: &mut PasskiAlias, ctx: &TxContext)
public fun heartbeat(a: &mut PasskiAlias, clock: &Clock, ctx: &TxContext)
public fun start_claim(a: &mut PasskiAlias, heir: address, salt: vector<u8>, clock: &Clock)
public fun finalize_claim(a: &mut PasskiAlias, clock: &Clock)
public fun borrow_cap<T: key + store>(a: &mut PasskiAlias, slot: vector<u8>, clock: &Clock, ctx: &TxContext): &T
public fun borrow_cap_mut<T: key + store>(a: &mut PasskiAlias, slot: vector<u8>, clock: &Clock, ctx: &TxContext): &mut T
public fun heir_commitment(heir: address, salt: vector<u8>): vector<u8>
public fun has_heir_plan(a: &PasskiAlias): bool
public fun last_active_ms(a: &PasskiAlias): u64
public fun claimable_at_ms(a: &PasskiAlias): u64
public fun claim_pending(a: &PasskiAlias): bool
public fun finalize_at_ms(a: &PasskiAlias): u64
```
Errors: `ENoHeirPlan`, `EBadCommitment`, `EInactivityOutOfRange`, `EStillActive`, `EBadHeirReveal`, `EClaimPending`, `ENoClaim`, `EGraceNotOver`, `ESaltTooShort`.

- [ ] **Step 1: Write failing tests** in `heir_tests.move`:
  - `test_full_handover`: set_heir(180d) → clock +180d → start_claim(heir, salt) → clock +30d → finalize → `is_alias(heir)`, `!is_alias(old)`, `primary_alias == heir`, epoch +1, `!has_heir_plan`.
  - `test_claim_too_early_aborts` (expected_failure EStillActive): +179d → start_claim.
  - `test_wrong_reveal_aborts` (EBadHeirReveal): wrong salt.
  - `test_heartbeat_cancels_claim`: start_claim, old login heartbeat → `!claim_pending`; then finalize aborts ENoClaim (separate expected_failure test).
  - `test_finalize_too_early_aborts` (EGraceNotOver): +29d after claim.
  - `test_heir_has_no_control_during_grace` (ENotAuthorizedAlias): heir calls revoke_alias during grace.
  - `test_borrow_cap_counts_as_activity` (EStillActive): +170d borrow_cap, +20d start_claim.
  - `test_agent_spend_does_not_reset_clock`: grant agent, +100d agent spend, +80d start_claim succeeds.
  - `test_inactivity_out_of_range` (EInactivityOutOfRange): 29d.
  - `test_set_heir_rejects_bad_commitment` (EBadCommitment): 31-byte commitment.
  - `test_short_salt_aborts` (ESaltTooShort).
- [ ] **Step 2:** `cd contracts/passki-alias && sui move test` → FAIL (unbound functions).
- [ ] **Step 3:** Implement. Private `touch(a, now)` sets `last_active_ms = now` and, if a claim is pending, clears it and emits `ClaimCancelled`; called from `heartbeat`, `set_heir`, `borrow_cap`, `borrow_cap_mut` (no-op without a plan).
- [ ] **Step 4:** Update `alias_tests.move` borrow_cap call sites; `sui move test` → all PASS.
- [ ] **Step 5:** Commit `Pichu … — forgotten-wallet heir rule in passki-alias (unpublished) + Move tests`.
