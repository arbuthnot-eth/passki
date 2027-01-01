#[test_only]
module passki_alias::agent_vault_tests;

use std::string;
use sui::clock::{Self, Clock};
use sui::coin;
use sui::sui::SUI;
use sui::test_scenario::{Self, Scenario};
use passki_alias::agent_vault::{Self, AgentVault};
use passki_alias::alias::{Self, PasskiAlias};

const HEIR_KEY: address = @0xA1;
const HEIR_KEY_ROTATED: address = @0xA2;
const AGENT: address = @0xD4;
const PAYEE: address = @0xB0;
const STRANGER: address = @0xE5;
const OTHER_PAYEE: address = @0xB1;

// Lease and hard TTL must outlive WINDOW_MS so rolling-window tests can
// advance a full day without tripping expiry/lease death first.
const LEASE_MS: u64 = 7 * 86_400_000; // 7d
const TTL_MS: u64 = 30 * 86_400_000; // 30d
const WINDOW_MS: u64 = 86_400_000; // 24h rolling
const WINDOW_LIMIT: u64 = 1_000_000;
const PER_TX: u64 = 400_000;

public struct MockDWalletCap has key, store { id: UID }
public struct USDC has drop {}

fun mint_sui(amount: u64, ctx: &mut TxContext): coin::Coin<SUI> {
    coin::mint_for_testing<SUI>(amount, ctx)
}

fun mint_usdc(amount: u64, ctx: &mut TxContext): coin::Coin<USDC> {
    coin::mint_for_testing<USDC>(amount, ctx)
}

fun setup_vault(
    pay_to: vector<address>,
): (Scenario, Clock, ID, ID) {
    let mut sc = test_scenario::begin(HEIR_KEY);
    let mut clk = clock::create_for_testing(sc.ctx());
    clk.set_for_testing(1_000_000);

    let alias_id = alias::create_alias(string::utf8(b"heir.passki.eth"), b"blob", sc.ctx());
    sc.next_tx(HEIR_KEY);
    let vault_id;
    {
        let alias_obj = sc.take_shared_by_id<PasskiAlias>(alias_id);
        vault_id = agent_vault::create(
            &alias_obj,
            AGENT,
            LEASE_MS,
            TTL_MS,
            WINDOW_MS,
            WINDOW_LIMIT,
            PER_TX,
            pay_to,
            &clk,
            sc.ctx(),
        );
        test_scenario::return_shared(alias_obj);
    };
    sc.next_tx(HEIR_KEY);
    {
        let alias_obj = sc.take_shared_by_id<PasskiAlias>(alias_id);
        let mut vault = sc.take_shared_by_id<AgentVault>(vault_id);
        let payment = mint_sui(2_000_000, sc.ctx());
        agent_vault::deposit(&mut vault, &alias_obj, payment, sc.ctx());
        let usdc = mint_usdc(500_000, sc.ctx());
        agent_vault::deposit(&mut vault, &alias_obj, usdc, sc.ctx());
        let cap = MockDWalletCap { id: object::new(sc.ctx()) };
        agent_vault::deposit_cap(&mut vault, &alias_obj, b"ika", cap, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    (sc, clk, alias_id, vault_id)
}

fun finish(sc: Scenario, clk: Clock) {
    clk.destroy_for_testing();
    sc.end();
}

fun take_both(
    sc: &mut Scenario,
    alias_id: ID,
    vault_id: ID,
): (PasskiAlias, AgentVault) {
    let alias_obj = sc.take_shared_by_id<PasskiAlias>(alias_id);
    let vault = sc.take_shared_by_id<AgentVault>(vault_id);
    (alias_obj, vault)
}

#[test]
fun test_spend_happy_path_and_rolling_window() {
    let (mut sc, mut clk, alias_id, vault_id) = setup_vault(vector[]);
    let mut tick0_at = 0;
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 300_000, PAYEE, &clk, sc.ctx());
        assert!(agent_vault::balance_of<SUI>(&vault) == 1_700_000, 0);
        assert!(agent_vault::spent_in_window(&vault, &clk) == 300_000, 1);
        tick0_at = agent_vault::spend_log_head_at_ms(&vault);
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    // Pin clock just inside the rolling window (newer sui drifts a few ms per next_tx).
    clk.set_for_testing(tick0_at + WINDOW_MS - 10);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::heartbeat(&mut vault, &clk, sc.ctx());
        assert!(agent_vault::spent_in_window(&vault, &clk) == 300_000, 2);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 400_000, PAYEE, &clk, sc.ctx());
        assert!(agent_vault::spent_in_window(&vault, &clk) == 700_000, 3);
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    // Cross the first tick's expiry: 300k drops out of the rolling window.
    clk.set_for_testing(tick0_at + WINDOW_MS);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::heartbeat(&mut vault, &clk, sc.ctx());
        assert!(agent_vault::spent_in_window(&vault, &clk) == 400_000, 4);
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::EExpired)]
fun test_spend_after_hard_expiry_aborts() {
    let (mut sc, mut clk, alias_id, vault_id) = setup_vault(vector[]);
    clk.increment_for_testing(TTL_MS);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 1, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::ELeaseLapsed)]
fun test_spend_after_lease_lapse_aborts() {
    let (mut sc, mut clk, alias_id, vault_id) = setup_vault(vector[]);
    clk.increment_for_testing(LEASE_MS + 1);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 1, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::EFrozen)]
fun test_spend_while_frozen_aborts() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(HEIR_KEY);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::freeze_vault(&mut vault, &alias_obj, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 1, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::EOverPerTxCap)]
fun test_spend_exceeding_per_tx_cap_aborts() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, PER_TX + 1, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::EOverWindowLimit)]
fun test_spend_exceeding_rolling_window_aborts() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        // 400 + 400 + 400 = 1_200_000 > 1_000_000 window
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 400_000, PAYEE, &clk, sc.ctx());
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 400_000, PAYEE, &clk, sc.ctx());
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 400_000, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::EOverWindowLimit)]
fun test_rolling_window_rejects_boundary_burst() {
    // Fixed-window meters allow 2× near the reset boundary; rolling must not.
    let (mut sc, mut clk, alias_id, vault_id) = setup_vault(vector[]);
    let mut tick0_at = 0;
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 400_000, PAYEE, &clk, sc.ctx());
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 400_000, PAYEE, &clk, sc.ctx());
        tick0_at = agent_vault::spend_log_head_at_ms(&vault);
        // 800k in window; 400k more would be 1.2M
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    // Still inside the rolling window for those ticks (margin for next_tx clock drift).
    clk.set_for_testing(tick0_at + WINDOW_MS - 10);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::heartbeat(&mut vault, &clk, sc.ctx());
        // Still 800k live; another 400k must abort (fixed window would have reset).
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 400_000, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::EExpired)]
fun test_heartbeat_cannot_extend_expires_ms() {
    let (mut sc, mut clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        let exp_before = agent_vault::expires_ms(&vault);
        agent_vault::heartbeat(&mut vault, &clk, sc.ctx());
        assert!(agent_vault::expires_ms(&vault) == exp_before, 0);
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    // Past hard expiry: heartbeat itself aborts — lease refresh cannot resurrect.
    clk.increment_for_testing(TTL_MS);
    sc.next_tx(AGENT);
    {
        let (_alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::heartbeat(&mut vault, &clk, sc.ctx());
        test_scenario::return_shared(_alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::ENotDead)]
fun test_unauthorized_early_sweep_aborts() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(STRANGER);
    {
        let (alias_obj, vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::sweep(vault, &alias_obj, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
    };
    finish(sc, clk);
}

#[test]
fun test_sweep_after_expiry_pays_heir_not_caller() {
    let (mut sc, mut clk, alias_id, vault_id) = setup_vault(vector[]);
    clk.increment_for_testing(TTL_MS);
    sc.next_tx(STRANGER);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        assert!(agent_vault::is_dead(&vault, &clk), 0);
        agent_vault::sweep_balance<SUI>(&mut vault, &alias_obj, &clk, sc.ctx());
        agent_vault::sweep_balance<USDC>(&mut vault, &alias_obj, &clk, sc.ctx());
        agent_vault::sweep_cap<MockDWalletCap>(&mut vault, &alias_obj, b"ika", &clk, sc.ctx());
        agent_vault::sweep(vault, &alias_obj, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
    };
    // Funds landed on heir primary — never the stranger caller.
    sc.next_tx(HEIR_KEY);
    {
        let sui_coin = sc.take_from_sender<coin::Coin<SUI>>();
        assert!(sui_coin.value() == 2_000_000, 1);
        coin::burn_for_testing(sui_coin);
        let usdc_coin = sc.take_from_sender<coin::Coin<USDC>>();
        assert!(usdc_coin.value() == 500_000, 2);
        coin::burn_for_testing(usdc_coin);
        let cap = sc.take_from_sender<MockDWalletCap>();
        let MockDWalletCap { id } = cap;
        object::delete(id);
    };
    // Stranger received nothing.
    sc.next_tx(STRANGER);
    assert!(!sc.has_most_recent_for_sender<coin::Coin<SUI>>(), 3);
    finish(sc, clk);
}

#[test]
fun test_sweep_to_rotated_heir_primary() {
    let (mut sc, mut clk, alias_id, vault_id) = setup_vault(vector[]);
    // Rotate heir key via relinquish — vault.heir_alias ID unchanged.
    sc.next_tx(HEIR_KEY);
    {
        let mut alias_obj = sc.take_shared_by_id<PasskiAlias>(alias_id);
        alias::relinquish_alias(&mut alias_obj, HEIR_KEY_ROTATED, b"blob2", sc.ctx());
        assert!(alias::primary_alias(&alias_obj) == HEIR_KEY_ROTATED, 0);
        test_scenario::return_shared(alias_obj);
    };
    clk.increment_for_testing(LEASE_MS + 1);
    sc.next_tx(STRANGER);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::sweep_balance<SUI>(&mut vault, &alias_obj, &clk, sc.ctx());
        agent_vault::sweep_balance<USDC>(&mut vault, &alias_obj, &clk, sc.ctx());
        agent_vault::sweep_cap<MockDWalletCap>(&mut vault, &alias_obj, b"ika", &clk, sc.ctx());
        agent_vault::sweep(vault, &alias_obj, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
    };
    sc.next_tx(HEIR_KEY_ROTATED);
    {
        let sui_coin = sc.take_from_sender<coin::Coin<SUI>>();
        assert!(sui_coin.value() == 2_000_000, 1);
        coin::burn_for_testing(sui_coin);
        let usdc_coin = sc.take_from_sender<coin::Coin<USDC>>();
        coin::burn_for_testing(usdc_coin);
        let cap = sc.take_from_sender<MockDWalletCap>();
        let MockDWalletCap { id } = cap;
        object::delete(id);
    };
    sc.next_tx(HEIR_KEY);
    assert!(!sc.has_most_recent_for_sender<coin::Coin<SUI>>(), 2);
    finish(sc, clk);
}

#[test]
fun test_graceful_retire_by_heir() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(HEIR_KEY);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::reclaim_all<SUI>(&mut vault, &alias_obj, sc.ctx());
        agent_vault::reclaim_all<USDC>(&mut vault, &alias_obj, sc.ctx());
        agent_vault::reclaim_cap<MockDWalletCap>(&mut vault, &alias_obj, b"ika", sc.ctx());
        agent_vault::retire(vault, &alias_obj, sc.ctx());
        test_scenario::return_shared(alias_obj);
    };
    sc.next_tx(HEIR_KEY);
    {
        let sui_coin = sc.take_from_sender<coin::Coin<SUI>>();
        assert!(sui_coin.value() == 2_000_000, 0);
        coin::burn_for_testing(sui_coin);
        let usdc_coin = sc.take_from_sender<coin::Coin<USDC>>();
        coin::burn_for_testing(usdc_coin);
        let cap = sc.take_from_sender<MockDWalletCap>();
        let MockDWalletCap { id } = cap;
        object::delete(id);
    };
    finish(sc, clk);
}

#[test]
fun test_graceful_retire_by_agent() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    // Heir drains first (agent cannot reclaim); agent then retires empty vault.
    sc.next_tx(HEIR_KEY);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::reclaim_all<SUI>(&mut vault, &alias_obj, sc.ctx());
        agent_vault::reclaim_all<USDC>(&mut vault, &alias_obj, sc.ctx());
        agent_vault::reclaim_cap<MockDWalletCap>(&mut vault, &alias_obj, b"ika", sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    sc.next_tx(AGENT);
    {
        let (alias_obj, vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::retire(vault, &alias_obj, sc.ctx());
        test_scenario::return_shared(alias_obj);
    };
    sc.next_tx(HEIR_KEY);
    {
        let sui_coin = sc.take_from_sender<coin::Coin<SUI>>();
        coin::burn_for_testing(sui_coin);
        let usdc_coin = sc.take_from_sender<coin::Coin<USDC>>();
        coin::burn_for_testing(usdc_coin);
        let cap = sc.take_from_sender<MockDWalletCap>();
        let MockDWalletCap { id } = cap;
        object::delete(id);
    };
    finish(sc, clk);
}

#[test]
fun test_heir_instant_freeze_and_reclaim() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(HEIR_KEY);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::freeze_vault(&mut vault, &alias_obj, sc.ctx());
        assert!(agent_vault::frozen(&vault), 0);
        agent_vault::reclaim<SUI>(&mut vault, &alias_obj, 1_000_000, sc.ctx());
        assert!(agent_vault::balance_of<SUI>(&vault) == 1_000_000, 1);
        agent_vault::reclaim_all<SUI>(&mut vault, &alias_obj, sc.ctx());
        agent_vault::reclaim_all<USDC>(&mut vault, &alias_obj, sc.ctx());
        agent_vault::reclaim_cap<MockDWalletCap>(&mut vault, &alias_obj, b"ika", sc.ctx());
        agent_vault::revoke_agent(&mut vault, &alias_obj, sc.ctx());
        assert!(agent_vault::revoked(&vault), 2);
        agent_vault::retire(vault, &alias_obj, sc.ctx());
        test_scenario::return_shared(alias_obj);
    };
    sc.next_tx(HEIR_KEY);
    {
        // Two SUI coins from reclaim + reclaim_all
        let c1 = sc.take_from_sender<coin::Coin<SUI>>();
        let c2 = sc.take_from_sender<coin::Coin<SUI>>();
        assert!(c1.value() + c2.value() == 2_000_000, 3);
        coin::burn_for_testing(c1);
        coin::burn_for_testing(c2);
        let usdc_coin = sc.take_from_sender<coin::Coin<USDC>>();
        coin::burn_for_testing(usdc_coin);
        let cap = sc.take_from_sender<MockDWalletCap>();
        let MockDWalletCap { id } = cap;
        object::delete(id);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::ERecipientNotAllowed)]
fun test_spend_rejects_non_allowlisted_payee() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[PAYEE]);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 1, OTHER_PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test]
fun test_spend_allowlisted_payee_ok() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[PAYEE]);
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 10_000, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    sc.next_tx(PAYEE);
    {
        let c = sc.take_from_sender<coin::Coin<SUI>>();
        assert!(c.value() == 10_000, 0);
        coin::burn_for_testing(c);
    };
    finish(sc, clk);
}

#[test]
fun test_bind_mandate_enforces_total_cap() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[PAYEE]);
    sc.next_tx(HEIR_KEY);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::bind_mandate(&mut vault, &alias_obj, b"mandate-hash-1", 50_000, vector[b"ai", b"license"], sc.ctx());
        assert!(agent_vault::total_cap(&vault) == 50_000, 0);
        assert!(agent_vault::category_allowed(&vault, b"ai"), 1);
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend_in_category<SUI>(&mut vault, &alias_obj, 20_000, PAYEE, b"ai", &clk, sc.ctx());
        assert!(agent_vault::spent_total(&vault) == 20_000, 2);
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::EOverTotalCap)]
fun test_spend_exceeding_total_cap_aborts() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(HEIR_KEY);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::bind_mandate(&mut vault, &alias_obj, b"mandate-hash-2", 30_000, vector[], sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 20_000, PAYEE, &clk, sc.ctx());
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 20_000, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::ECategoryNotAllowed)]
fun test_spend_rejects_category_off_mandate() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(HEIR_KEY);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::bind_mandate(&mut vault, &alias_obj, b"mandate-hash-3", 100_000, vector[b"ai"], sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend_in_category<SUI>(&mut vault, &alias_obj, 1, PAYEE, b"search", &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = agent_vault::ERevoked)]
fun test_spend_after_revoke_aborts() {
    let (mut sc, clk, alias_id, vault_id) = setup_vault(vector[]);
    sc.next_tx(HEIR_KEY);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::revoke_agent(&mut vault, &alias_obj, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    sc.next_tx(AGENT);
    {
        let (alias_obj, mut vault) = take_both(&mut sc, alias_id, vault_id);
        agent_vault::spend<SUI>(&mut vault, &alias_obj, 1, PAYEE, &clk, sc.ctx());
        test_scenario::return_shared(alias_obj);
        test_scenario::return_shared(vault);
    };
    finish(sc, clk);
}
