#[test_only]
module passki_alias::heir_tests;

use std::string;
use sui::clock::{Self, Clock};
use sui::test_scenario::{Self, Scenario};
use passki_alias::alias::{Self, PasskiAlias};

const DAY: u64 = 86_400_000;
const OLD: address = @0xA1;
const HEIR: address = @0xB2;
const AGENT: address = @0xD4;
const ANYONE: address = @0xE5;

public struct MockDWalletCap has key, store { id: UID }

fun salt(): vector<u8> { b"0123456789abcdef-salt" }

/// OLD creates an alias holding a mock DWalletCap and names HEIR (committed) with `days` inactivity.
fun setup(days: u64): (Scenario, Clock, ID) {
    let mut sc = test_scenario::begin(OLD);
    let mut clk = clock::create_for_testing(sc.ctx());
    clk.set_for_testing(1_000_000);
    let id = alias::create_alias(string::utf8(b"old.passki.eth"), b"blob", sc.ctx());
    sc.next_tx(OLD);
    {
        let mut a = sc.take_shared_by_id<PasskiAlias>(id);
        let cap = MockDWalletCap { id: object::new(sc.ctx()) };
        alias::deposit_cap(&mut a, b"ika-secp256k1", cap, sc.ctx());
        alias::set_heir(&mut a, alias::heir_commitment(HEIR, salt()), days * DAY, &clk, sc.ctx());
        test_scenario::return_shared(a);
    };
    (sc, clk, id)
}

fun finish(sc: Scenario, clk: Clock) {
    clk.destroy_for_testing();
    sc.end();
}

fun claim(sc: &mut Scenario, clk: &Clock, id: ID, heir: address, s: vector<u8>) {
    sc.next_tx(ANYONE);
    let mut a = sc.take_shared_by_id<PasskiAlias>(id);
    alias::start_claim(&mut a, heir, s, clk);
    test_scenario::return_shared(a);
}

fun finalize(sc: &mut Scenario, clk: &Clock, id: ID) {
    sc.next_tx(ANYONE);
    let mut a = sc.take_shared_by_id<PasskiAlias>(id);
    alias::finalize_claim(&mut a, clk);
    test_scenario::return_shared(a);
}

fun beat(sc: &mut Scenario, clk: &Clock, id: ID, who: address) {
    sc.next_tx(who);
    let mut a = sc.take_shared_by_id<PasskiAlias>(id);
    alias::heartbeat(&mut a, clk, sc.ctx());
    test_scenario::return_shared(a);
}

#[test]
fun test_full_handover() {
    let (mut sc, mut clk, id) = setup(180);
    sc.next_tx(ANYONE);
    {
        let a = sc.take_shared_by_id<PasskiAlias>(id);
        assert!(alias::has_heir_plan(&a), 0);
        assert!(alias::claimable_at_ms(&a) == 1_000_000 + 180 * DAY, 1);
        test_scenario::return_shared(a);
    };
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    sc.next_tx(ANYONE);
    let epoch_before;
    {
        let a = sc.take_shared_by_id<PasskiAlias>(id);
        assert!(alias::claim_pending(&a), 2);
        assert!(!alias::is_alias(&a, HEIR), 3);
        assert!(alias::finalize_at_ms(&a) == 1_000_000 + 210 * DAY, 4);
        epoch_before = alias::epoch(&a);
        test_scenario::return_shared(a);
    };
    clk.increment_for_testing(30 * DAY);
    finalize(&mut sc, &clk, id);
    sc.next_tx(ANYONE);
    {
        let a = sc.take_shared_by_id<PasskiAlias>(id);
        assert!(alias::is_alias(&a, HEIR), 5);
        assert!(!alias::is_alias(&a, OLD), 6);
        assert!(alias::alias_count(&a) == 1, 7);
        assert!(alias::primary_alias(&a) == HEIR, 8);
        assert!(alias::epoch(&a) == epoch_before + 1, 9);
        assert!(!alias::has_heir_plan(&a), 10);
        assert!(!alias::claim_pending(&a), 11);
        assert!(alias::has_cap(&a, b"ika-secp256k1"), 12);
        test_scenario::return_shared(a);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EStillActive)]
fun test_claim_too_early_aborts() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(179 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EBadHeirReveal)]
fun test_wrong_reveal_aborts() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, b"wrong-salt-but-long-enough");
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EBadHeirReveal)]
fun test_wrong_heir_aborts() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, ANYONE, salt());
    finish(sc, clk);
}

#[test]
fun test_heartbeat_cancels_claim() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    clk.increment_for_testing(DAY);
    beat(&mut sc, &clk, id, OLD);
    sc.next_tx(ANYONE);
    {
        let a = sc.take_shared_by_id<PasskiAlias>(id);
        assert!(!alias::claim_pending(&a), 0);
        assert!(alias::last_active_ms(&a) == 1_000_000 + 181 * DAY, 1);
        assert!(alias::has_heir_plan(&a), 2);
        test_scenario::return_shared(a);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::ENoClaim)]
fun test_finalize_after_cancel_aborts() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    beat(&mut sc, &clk, id, OLD);
    clk.increment_for_testing(30 * DAY);
    finalize(&mut sc, &clk, id);
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EGraceNotOver)]
fun test_finalize_too_early_aborts() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    clk.increment_for_testing(29 * DAY);
    finalize(&mut sc, &clk, id);
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EClaimPending)]
fun test_double_claim_aborts() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    claim(&mut sc, &clk, id, HEIR, salt());
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::ENotAuthorizedAlias)]
fun test_heir_has_no_control_during_grace() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    sc.next_tx(HEIR);
    {
        let mut a = sc.take_shared_by_id<PasskiAlias>(id);
        alias::revoke_alias(&mut a, OLD, sc.ctx());
        test_scenario::return_shared(a);
    };
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EStillActive)]
fun test_borrow_cap_counts_as_activity() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(170 * DAY);
    sc.next_tx(OLD);
    {
        let mut a = sc.take_shared_by_id<PasskiAlias>(id);
        let _cap = alias::borrow_cap<MockDWalletCap>(&mut a, b"ika-secp256k1", &clk, sc.ctx());
        test_scenario::return_shared(a);
    };
    clk.increment_for_testing(20 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    finish(sc, clk);
}

#[test]
fun test_agent_spend_does_not_reset_clock() {
    let (mut sc, mut clk, id) = setup(180);
    sc.next_tx(OLD);
    {
        let mut a = sc.take_shared_by_id<PasskiAlias>(id);
        alias::grant_agent_policy(&mut a, AGENT, 20_000_000, &clk, sc.ctx());
        test_scenario::return_shared(a);
    };
    clk.increment_for_testing(100 * DAY);
    sc.next_tx(AGENT);
    {
        let mut a = sc.take_shared_by_id<PasskiAlias>(id);
        alias::authorize_agent_spend(&mut a, 1_000_000, &clk, sc.ctx());
        test_scenario::return_shared(a);
    };
    clk.increment_for_testing(80 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EInactivityOutOfRange)]
fun test_inactivity_too_short() {
    let (sc, clk, _id) = setup(29);
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EInactivityOutOfRange)]
fun test_inactivity_too_long() {
    let (sc, clk, _id) = setup(731);
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::EBadCommitment)]
fun test_set_heir_rejects_bad_commitment() {
    let mut sc = test_scenario::begin(OLD);
    let clk = clock::create_for_testing(sc.ctx());
    let id = alias::create_alias(string::utf8(b"x"), b"b", sc.ctx());
    sc.next_tx(OLD);
    let mut a = sc.take_shared_by_id<PasskiAlias>(id);
    let mut c = alias::heir_commitment(HEIR, salt());
    c.pop_back();
    alias::set_heir(&mut a, c, 180 * DAY, &clk, sc.ctx());
    test_scenario::return_shared(a);
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::ESaltTooShort)]
fun test_short_salt_aborts() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, b"short");
    finish(sc, clk);
}

#[test, expected_failure(abort_code = alias::ENotAuthorizedAlias)]
fun test_stranger_cannot_set_heir() {
    let (mut sc, clk, id) = setup(180);
    sc.next_tx(ANYONE);
    {
        let mut a = sc.take_shared_by_id<PasskiAlias>(id);
        alias::set_heir(&mut a, alias::heir_commitment(ANYONE, salt()), 180 * DAY, &clk, sc.ctx());
        test_scenario::return_shared(a);
    };
    finish(sc, clk);
}

#[test]
fun test_clear_heir() {
    let (mut sc, clk, id) = setup(180);
    sc.next_tx(OLD);
    {
        let mut a = sc.take_shared_by_id<PasskiAlias>(id);
        alias::clear_heir(&mut a, sc.ctx());
        assert!(!alias::has_heir_plan(&a), 0);
        test_scenario::return_shared(a);
    };
    finish(sc, clk);
}

#[test]
fun test_relinquish_clears_heir_plan() {
    let (mut sc, mut clk, id) = setup(180);
    clk.increment_for_testing(180 * DAY);
    claim(&mut sc, &clk, id, HEIR, salt());
    sc.next_tx(OLD);
    {
        let mut a = sc.take_shared_by_id<PasskiAlias>(id);
        alias::relinquish_alias(&mut a, ANYONE, b"", sc.ctx());
        assert!(!alias::has_heir_plan(&a), 0);
        assert!(!alias::claim_pending(&a), 1);
        test_scenario::return_shared(a);
    };
    finish(sc, clk);
}
