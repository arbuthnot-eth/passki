// x402 dWallet Policy — unit tests.
//
// Drives the same `enforce_and_record` path as `approve_x402_spend`.
// Amounts are micro-USD: 1_000_000 == $1.00.

#[test_only]
module ski::x402_dwallet_policy_tests;

use sui::clock::{Self, Clock};
use sui::test_scenario as ts;

use ski::x402_dwallet_policy::{Self as xp, X402DWalletPolicy, X402PolicyOwnerCap};

const OWNER: address = @0xA11CE;
const AGENT: address = @0xB0B;
const STRANGER: address = @0xCAFE;

// $10.00 policy pool
const POOL: u64 = 10_000_000;
// Card: $1.00 budget, $0.25 per-tx cap, $0.05 autonomous threshold
const BUDGET: u64 = 1_000_000;
const PER_TX: u64 = 250_000;
const STEP_UP: u64 = 50_000;
const EXPIRES: u64 = 1_000_000;

const BRAVE: vector<u8> = b"search.agent.s.brave.app";
const OTHER: vector<u8> = b"evil.example";

/// The test `Clock` is process-global and may only move forward, so tests
/// express time as offsets from "now" at the moment of the call.
fun clock_ahead(sc: &mut ts::Scenario, delta: u64): Clock {
    let mut clk = clock::create_for_testing(sc.ctx());
    let t = clk.timestamp_ms() + delta;
    clk.set_for_testing(t);
    clk
}

fun setup(): ts::Scenario {
    let mut sc = ts::begin(OWNER);
    {
        let owner_cap = xp::create_policy_without_cap_for_testing(POOL, sc.ctx());
        transfer::public_transfer(owner_cap, OWNER);
    };
    sc
}

fun mint(sc: &mut ts::Scenario, origins: vector<vector<u8>>): u64 {
    sc.next_tx(OWNER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
    let clk = clock_ahead(sc, 0);
    let exp = clk.timestamp_ms() + EXPIRES;
    let id = xp::mint_agent_card(
        &mut pol, &cap, AGENT, PER_TX, BUDGET, STEP_UP, exp, origins, &clk,
    );
    clock::destroy_for_testing(clk);
    sc.return_to_sender(cap);
    ts::return_shared(pol);
    id
}

fun spend(sc: &mut ts::Scenario, who: address, id: u64, origin: vector<u8>, amount: u64, now: u64) {
    sc.next_tx(who);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let clk = clock_ahead(sc, now);
    xp::approve_x402_spend_for_testing(&mut pol, id, origin, amount, b"x402-payload", &clk, sc.ctx());
    clock::destroy_for_testing(clk);
    ts::return_shared(pol);
}

// ─── Happy path ─────────────────────────────────────────────────────

#[test]
fun one_usd_is_one_million_micro_usd() {
    assert!(xp::micro_usd_per_usd() == 1_000_000, 0);
}

#[test]
fun mint_reserves_budget_from_pool() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    sc.next_tx(OWNER);
    let pol = sc.take_shared<X402DWalletPolicy>();
    assert!(id == 0, 0);
    assert!(xp::card_delegate(&pol, id) == AGENT, 1);
    assert!(xp::allocated_micro_usd(&pol) == BUDGET, 2);
    assert!(xp::available_pool_micro_usd(&pol) == POOL - BUDGET, 3);
    assert!(xp::card_remaining_micro_usd(&pol, id) == BUDGET, 4);
    assert!(xp::card_is_active(&pol, id), 5);
    ts::return_shared(pol);
    sc.end();
}

#[test]
fun happy_path_spend_and_budget_accounting() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);

    spend(&mut sc, AGENT, id, BRAVE, 3_000, 10); // $0.003
    spend(&mut sc, AGENT, id, OTHER, 47_000, 20); // $0.047, any origin allowed

    sc.next_tx(OWNER);
    let pol = sc.take_shared<X402DWalletPolicy>();
    assert!(xp::card_spent_micro_usd(&pol, id) == 50_000, 0);
    assert!(xp::card_remaining_micro_usd(&pol, id) == BUDGET - 50_000, 1);
    assert!(xp::total_spent_micro_usd(&pol) == 50_000, 2);
    assert!(xp::allocated_micro_usd(&pol) == BUDGET, 3);
    ts::return_shared(pol);
    sc.end();
}

#[test]
fun spend_exactly_at_step_up_threshold_is_autonomous() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    spend(&mut sc, AGENT, id, BRAVE, STEP_UP, 10);
    sc.next_tx(OWNER);
    let pol = sc.take_shared<X402DWalletPolicy>();
    assert!(xp::card_spent_micro_usd(&pol, id) == STEP_UP, 0);
    ts::return_shared(pol);
    sc.end();
}

// ─── Rejections ─────────────────────────────────────────────────────

#[test]
#[expected_failure(abort_code = 10, location = ski::x402_dwallet_policy)]
fun rejects_over_per_tx_cap() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    spend(&mut sc, AGENT, id, BRAVE, PER_TX + 1, 10);
    abort 99
}

#[test]
#[expected_failure(abort_code = 11, location = ski::x402_dwallet_policy)]
fun rejects_total_budget_exhaustion() {
    let mut sc = setup();
    // $1.00 budget, $0.25 per tx, threshold high so step-up never triggers.
    sc.next_tx(OWNER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
    let clk = clock_ahead(&mut sc, 0);
    let id = xp::mint_agent_card(&mut pol, &cap, AGENT, PER_TX, BUDGET, PER_TX, clk.timestamp_ms() + EXPIRES, vector[], &clk);
    clock::destroy_for_testing(clk);
    sc.return_to_sender(cap);
    ts::return_shared(pol);

    spend(&mut sc, AGENT, id, BRAVE, PER_TX, 1);
    spend(&mut sc, AGENT, id, BRAVE, PER_TX, 2);
    spend(&mut sc, AGENT, id, BRAVE, PER_TX, 3);
    spend(&mut sc, AGENT, id, BRAVE, PER_TX, 4);
    // $1.00 already spent; one more micro-USD exhausts the budget.
    spend(&mut sc, AGENT, id, BRAVE, 1, 5);
    abort 99
}

#[test]
#[expected_failure(abort_code = 5, location = ski::x402_dwallet_policy)]
fun rejects_expired_card() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    spend(&mut sc, AGENT, id, BRAVE, 1_000, EXPIRES);
    abort 99
}

#[test]
#[expected_failure(abort_code = 8, location = ski::x402_dwallet_policy)]
fun rejects_origin_not_in_allowlist() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[BRAVE]);
    spend(&mut sc, AGENT, id, OTHER, 1_000, 10);
    abort 99
}

#[test]
fun allowlisted_origin_is_accepted() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[BRAVE]);
    spend(&mut sc, AGENT, id, BRAVE, 1_000, 10);
    sc.next_tx(OWNER);
    let pol = sc.take_shared<X402DWalletPolicy>();
    assert!(xp::card_spent_micro_usd(&pol, id) == 1_000, 0);
    assert!(xp::card_allows_origin(&pol, id, BRAVE), 1);
    assert!(!xp::card_allows_origin(&pol, id, OTHER), 2);
    ts::return_shared(pol);
    sc.end();
}

#[test]
#[expected_failure(abort_code = 12, location = ski::x402_dwallet_policy)]
fun rejects_above_threshold_without_owner_step_up() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    spend(&mut sc, AGENT, id, BRAVE, STEP_UP + 1, 10);
    abort 99
}

#[test]
#[expected_failure(abort_code = 2, location = ski::x402_dwallet_policy)]
fun rejects_non_delegate_sender() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    spend(&mut sc, STRANGER, id, BRAVE, 1_000, 10);
    abort 99
}

#[test]
#[expected_failure(abort_code = 9, location = ski::x402_dwallet_policy)]
fun rejects_zero_amount() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    spend(&mut sc, AGENT, id, BRAVE, 0, 10);
    abort 99
}

#[test]
#[expected_failure(abort_code = 1, location = ski::x402_dwallet_policy)]
fun foreign_owner_cap_cannot_mint() {
    let mut sc = setup();
    // Second policy, its owner cap goes to STRANGER.
    sc.next_tx(STRANGER);
    {
        let cap_b = xp::create_policy_without_cap_for_testing(POOL, sc.ctx());
        transfer::public_transfer(cap_b, STRANGER);
    };
    sc.next_tx(OWNER);
    let cap_a = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
    let pol_a = xp::owner_cap_policy_id(&cap_a);
    sc.return_to_sender(cap_a);
    sc.next_tx(STRANGER);
    let mut pol = ts::take_shared_by_id<X402DWalletPolicy>(&sc, pol_a);
    let foreign = sc.take_from_address<X402PolicyOwnerCap>(STRANGER);
    let clk = clock_ahead(&mut sc, 0);
    xp::mint_agent_card(&mut pol, &foreign, STRANGER, PER_TX, BUDGET, STEP_UP, clk.timestamp_ms() + EXPIRES, vector[], &clk);
    abort 99
}

#[test]
#[expected_failure(abort_code = 17, location = ski::x402_dwallet_policy)]
fun mint_cannot_exceed_pool() {
    let mut sc = setup();
    sc.next_tx(OWNER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
    let clk = clock_ahead(&mut sc, 0);
    xp::mint_agent_card(&mut pol, &cap, AGENT, PER_TX, POOL + 1, STEP_UP, clk.timestamp_ms() + EXPIRES, vector[], &clk);
    abort 99
}

// ─── Step-up ────────────────────────────────────────────────────────

fun grant_step_up(sc: &mut ts::Scenario, id: u64, amount: u64, origin: vector<u8>, message: vector<u8>) {
    sc.next_tx(OWNER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
    xp::approve_step_up(&mut pol, &cap, id, amount, origin, message);
    sc.return_to_sender(cap);
    ts::return_shared(pol);
}

#[test]
fun owner_step_up_allows_one_spend_above_threshold() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[BRAVE]);
    grant_step_up(&mut sc, id, 200_000, BRAVE, b"x402-payload"); // $0.20

    spend(&mut sc, AGENT, id, BRAVE, 200_000, 10);

    sc.next_tx(OWNER);
    let pol = sc.take_shared<X402DWalletPolicy>();
    assert!(xp::card_spent_micro_usd(&pol, id) == 200_000, 0);
    // One-shot: consumed.
    assert!(!xp::card_has_pending_step_up(&pol, id), 1);
    ts::return_shared(pol);
    sc.end();

    // Second large spend needs a fresh step-up.
}

#[test]
#[expected_failure(abort_code = 12, location = ski::x402_dwallet_policy)]
fun step_up_is_one_shot() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[BRAVE]);
    grant_step_up(&mut sc, id, 200_000, BRAVE, b"x402-payload");
    spend(&mut sc, AGENT, id, BRAVE, 200_000, 10);
    spend(&mut sc, AGENT, id, BRAVE, 200_000, 11);
    abort 99
}

#[test]
#[expected_failure(abort_code = 13, location = ski::x402_dwallet_policy)]
fun step_up_bound_to_exact_amount() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[BRAVE]);
    grant_step_up(&mut sc, id, 200_000, BRAVE, b"x402-payload");
    spend(&mut sc, AGENT, id, BRAVE, 210_000, 10);
    abort 99
}

#[test]
#[expected_failure(abort_code = 13, location = ski::x402_dwallet_policy)]
fun step_up_bound_to_exact_message() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[BRAVE]);
    grant_step_up(&mut sc, id, 200_000, BRAVE, b"approved-payload");
    spend(&mut sc, AGENT, id, BRAVE, 200_000, 10); // signs b"x402-payload"
    abort 99
}

#[test]
#[expected_failure(abort_code = 10, location = ski::x402_dwallet_policy)]
fun step_up_does_not_bypass_per_tx_cap() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[BRAVE]);
    grant_step_up(&mut sc, id, PER_TX + 1, BRAVE, b"x402-payload");
    spend(&mut sc, AGENT, id, BRAVE, PER_TX + 1, 10);
    abort 99
}

// ─── Revoke / pause ─────────────────────────────────────────────────

#[test]
#[expected_failure(abort_code = 4, location = ski::x402_dwallet_policy)]
fun owner_revoke_blocks_spend() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    sc.next_tx(OWNER);
    {
        let mut pol = sc.take_shared<X402DWalletPolicy>();
        let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
        xp::revoke_agent_card(&mut pol, &cap, id);
        assert!(!xp::card_is_active(&pol, id), 0);
        sc.return_to_sender(cap);
        ts::return_shared(pol);
    };
    spend(&mut sc, AGENT, id, BRAVE, 1_000, 10);
    abort 99
}

#[test]
#[expected_failure(abort_code = 14, location = ski::x402_dwallet_policy)]
fun owner_pause_blocks_all_agent_spends() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    sc.next_tx(OWNER);
    {
        let mut pol = sc.take_shared<X402DWalletPolicy>();
        let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
        xp::set_paused(&mut pol, &cap, true);
        sc.return_to_sender(cap);
        ts::return_shared(pol);
    };
    spend(&mut sc, AGENT, id, BRAVE, 1_000, 10);
    abort 99
}

#[test]
fun owner_reclaim_returns_unused_budget_immediately() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    spend(&mut sc, AGENT, id, BRAVE, 40_000, 10);

    sc.next_tx(OWNER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
    xp::revoke_agent_card(&mut pol, &cap, id);
    xp::owner_reclaim_card(&mut pol, &cap, id, sc.ctx());
    assert!(xp::card_is_reclaimed(&pol, id), 0);
    // Only the unused $0.96 returns; the $0.04 spent stays charged.
    assert!(xp::allocated_micro_usd(&pol) == 40_000, 1);
    assert!(xp::available_pool_micro_usd(&pol) == POOL - 40_000, 2);
    assert!(xp::total_spent_micro_usd(&pol) == 40_000, 3);
    sc.return_to_sender(cap);
    ts::return_shared(pol);
    sc.end();
}

// ─── Permissionless expiry reclaim ──────────────────────────────────

#[test]
fun anyone_can_reclaim_expired_card_unused_budget() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    spend(&mut sc, AGENT, id, BRAVE, 30_000, 10);

    sc.next_tx(STRANGER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let clk = clock_ahead(&mut sc, EXPIRES);
    xp::reclaim_expired_card(&mut pol, id, &clk, sc.ctx());
    assert!(xp::card_is_reclaimed(&pol, id), 0);
    assert!(!xp::card_is_active(&pol, id), 1);
    // $0.97 unused went back to the pool; $0.03 spent stays charged.
    assert!(xp::allocated_micro_usd(&pol) == 30_000, 2);
    assert!(xp::available_pool_micro_usd(&pol) == POOL - 30_000, 3);

    // Pool can be re-issued to a new card.
    clock::destroy_for_testing(clk);
    ts::return_shared(pol);
    sc.end();
}

#[test]
#[expected_failure(abort_code = 6, location = ski::x402_dwallet_policy)]
fun reclaim_before_expiry_rejected() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    sc.next_tx(STRANGER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let clk = clock_ahead(&mut sc, EXPIRES - 10);
    xp::reclaim_expired_card(&mut pol, id, &clk, sc.ctx());
    abort 99
}

#[test]
#[expected_failure(abort_code = 7, location = ski::x402_dwallet_policy)]
fun double_reclaim_rejected() {
    let mut sc = setup();
    let id = mint(&mut sc, vector[]);
    sc.next_tx(STRANGER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let clk = clock_ahead(&mut sc, EXPIRES + 5);
    xp::reclaim_expired_card(&mut pol, id, &clk, sc.ctx());
    xp::reclaim_expired_card(&mut pol, id, &clk, sc.ctx());
    abort 99
}

#[test]
fun reclaimed_budget_can_fund_new_card_up_to_pool() {
    let mut sc = setup();
    sc.next_tx(OWNER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
    let clk = clock_ahead(&mut sc, 0);
    // Fill the whole $10.00 pool with one card.
    let id = xp::mint_agent_card(&mut pol, &cap, AGENT, PER_TX, POOL, STEP_UP, clk.timestamp_ms() + EXPIRES, vector[], &clk);
    assert!(xp::available_pool_micro_usd(&pol) == 0, 0);
    sc.return_to_sender(cap);
    clock::destroy_for_testing(clk);
    ts::return_shared(pol);

    sc.next_tx(STRANGER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let clk = clock_ahead(&mut sc, EXPIRES);
    xp::reclaim_expired_card(&mut pol, id, &clk, sc.ctx());
    clock::destroy_for_testing(clk);
    ts::return_shared(pol);

    sc.next_tx(OWNER);
    let mut pol = sc.take_shared<X402DWalletPolicy>();
    let cap = sc.take_from_address<X402PolicyOwnerCap>(OWNER);
    let clk = clock_ahead(&mut sc, EXPIRES + 1);
    let id2 = xp::mint_agent_card(&mut pol, &cap, AGENT, PER_TX, POOL, STEP_UP, clk.timestamp_ms() + EXPIRES * 2, vector[], &clk);
    assert!(id2 == 1, 1);
    assert!(xp::available_pool_micro_usd(&pol) == 0, 2);
    sc.return_to_sender(cap);
    clock::destroy_for_testing(clk);
    ts::return_shared(pol);
    sc.end();
}
