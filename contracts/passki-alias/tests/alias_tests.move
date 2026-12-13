#[test_only]
module passki_alias::alias_tests;

use std::string;
use sui::clock;
use sui::test_scenario;
use passki_alias::alias::{Self, PasskiAlias};

public struct MockDWalletCap has key, store {
    id: UID,
    curve: u8,
}

#[test]
fun test_multi_login_alias_and_relinquish_flow() {
    let waap_x = @0xA1;
    let brave_pq = @0xB2;
    let fresh_owner = @0xC3;

    let mut scenario = test_scenario::begin(waap_x);
    let clk = clock::create_for_testing(scenario.ctx());

    // 1. WaaP X creates the shared PasskiAlias
    let alias_id = {
        let ctx = scenario.ctx();
        alias::create_alias(
            string::utf8(b"brando.passki.eth"),
            b"walrus-blob-v1",
            ctx,
        )
    };

    // 2. WaaP X deposits an IKA DWalletCap + links Brave PQ Passkey as a second alias
    scenario.next_tx(waap_x);
    {
        let mut alias_obj = scenario.take_shared_by_id<PasskiAlias>(alias_id);
        let ctx = scenario.ctx();
        let cap = MockDWalletCap { id: object::new(ctx), curve: 1 };
        alias::deposit_cap(&mut alias_obj, b"ika-secp256k1", cap, ctx);
        alias::add_alias(&mut alias_obj, brave_pq, ctx);

        assert!(alias::is_alias(&alias_obj, waap_x), 100);
        assert!(alias::is_alias(&alias_obj, brave_pq), 101);
        assert!(alias::alias_count(&alias_obj) == 2, 102);
        assert!(alias::has_cap(&alias_obj, b"ika-secp256k1"), 103);
        test_scenario::return_shared(alias_obj);
    };

    // 3. Brave PQ Passkey controls the EXACT SAME PasskiAlias, borrows the DWalletCap,
    //    passes Seal policy, and relinquishes full ownership to a fresh Sui key.
    scenario.next_tx(brave_pq);
    {
        let mut alias_obj = scenario.take_shared_by_id<PasskiAlias>(alias_id);
        let ctx = scenario.ctx();

        let cap_ref = alias::borrow_cap<MockDWalletCap>(&mut alias_obj, b"ika-secp256k1", &clk, ctx);
        assert!(cap_ref.curve == 1, 104);

        let mut seal_id = object::id(&alias_obj).to_bytes();
        seal_id.append(b":user-share-v1");
        alias::seal_approve(seal_id, &alias_obj, ctx);

        alias::relinquish_alias(&mut alias_obj, fresh_owner, b"walrus-blob-v2", ctx);
        assert!(!alias::is_alias(&alias_obj, waap_x), 105);
        assert!(!alias::is_alias(&alias_obj, brave_pq), 106);
        assert!(alias::is_alias(&alias_obj, fresh_owner), 107);
        assert!(alias::primary_alias(&alias_obj) == fresh_owner, 108);
        assert!(alias::epoch(&alias_obj) == 2, 109);
        test_scenario::return_shared(alias_obj);
    };

    // 4. Fresh owner now controls the exact same held DWalletCap
    scenario.next_tx(fresh_owner);
    {
        let mut alias_obj = scenario.take_shared_by_id<PasskiAlias>(alias_id);
        let ctx = scenario.ctx();
        let cap = alias::withdraw_cap<MockDWalletCap>(&mut alias_obj, b"ika-secp256k1", ctx);
        assert!(cap.curve == 1, 110);
        let MockDWalletCap { id, curve: _ } = cap;
        object::delete(id);
        test_scenario::return_shared(alias_obj);
    };

    clk.destroy_for_testing();
    scenario.end();
}

#[test]
#[expected_failure(abort_code = alias::ENotAuthorizedAlias)]
fun test_relinquished_old_key_cannot_pass_seal_approve() {
    let old_key = @0xA1;
    let new_key = @0xC3;

    let mut scenario = test_scenario::begin(old_key);
    let alias_id = {
        let ctx = scenario.ctx();
        alias::create_alias(string::utf8(b"brando.passki.eth"), b"blob1", ctx)
    };

    scenario.next_tx(old_key);
    {
        let mut alias_obj = scenario.take_shared_by_id<PasskiAlias>(alias_id);
        alias::relinquish_alias(&mut alias_obj, new_key, b"blob2", scenario.ctx());
        test_scenario::return_shared(alias_obj);
    };

    // Old key attempts Seal decryption after relinquish — must abort!
    scenario.next_tx(old_key);
    {
        let alias_obj = scenario.take_shared_by_id<PasskiAlias>(alias_id);
        let seal_id = object::id(&alias_obj).to_bytes();
        alias::seal_approve(seal_id, &alias_obj, scenario.ctx());
        test_scenario::return_shared(alias_obj);
    };

    scenario.end();
}

#[test]
#[expected_failure(abort_code = alias::ECannotRevokeLastAlias)]
fun test_cannot_revoke_last_alias() {
    let owner = @0xA1;
    let mut scenario = test_scenario::begin(owner);
    let alias_id = {
        let ctx = scenario.ctx();
        alias::create_alias(string::utf8(b"solo.passki.eth"), b"", ctx)
    };

    scenario.next_tx(owner);
    {
        let mut alias_obj = scenario.take_shared_by_id<PasskiAlias>(alias_id);
        alias::revoke_alias(&mut alias_obj, owner, scenario.ctx());
        test_scenario::return_shared(alias_obj);
    };

    scenario.end();
}

#[test]
#[expected_failure(abort_code = alias::ENotAuthorizedAlias)]
fun test_non_alias_cannot_escalate_privileges_or_add_aliases() {
    let human = @0xA1;
    let stranger = @0xD4;
    let attacker = @0xE5;

    let mut scenario = test_scenario::begin(human);
    let alias_id = alias::create_alias(string::utf8(b"brando.passki.eth"), b"blob1", scenario.ctx());

    // Stranger (e.g. an agent address) attempts to add attacker as a full alias — MUST abort!
    scenario.next_tx(stranger);
    {
        let mut alias_obj = scenario.take_shared_by_id<PasskiAlias>(alias_id);
        alias::add_alias(&mut alias_obj, attacker, scenario.ctx());
        test_scenario::return_shared(alias_obj);
    };

    scenario.end();
}
