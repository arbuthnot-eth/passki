#[test_only]
module passki_alias::alias_vault_tests;

use std::string;
use sui::test_scenario;
use passki_alias::alias_vault::{Self, PasskiAliasVault};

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

    // 1. WaaP X creates the shared PasskiAliasVault
    let vault_id = {
        let ctx = scenario.ctx();
        alias_vault::create_vault(
            string::utf8(b"waap.passki.eth"),
            b"walrus-blob-v1",
            ctx,
        )
    };

    // 2. WaaP X deposits an IKA DWalletCap + links Brave PQ Passkey as second alias
    scenario.next_tx(waap_x);
    {
        let mut vault = scenario.take_shared_by_id<PasskiAliasVault>(vault_id);
        let ctx = scenario.ctx();
        let cap = MockDWalletCap { id: object::new(ctx), curve: 1 };
        alias_vault::deposit_cap(&mut vault, b"ika-secp256k1", cap, ctx);
        alias_vault::add_alias(&mut vault, brave_pq, ctx);

        assert!(alias_vault::is_alias(&vault, waap_x), 100);
        assert!(alias_vault::is_alias(&vault, brave_pq), 101);
        assert!(alias_vault::alias_count(&vault) == 2, 102);
        assert!(alias_vault::has_cap(&vault, b"ika-secp256k1"), 103);
        test_scenario::return_shared(vault);
    };

    // 3. Brave PQ Passkey logs into the EXACT SAME vault, borrows the DWalletCap,
    //    passes Seal policy, and relinquishes full ownership to a fresh Sui key.
    scenario.next_tx(brave_pq);
    {
        let mut vault = scenario.take_shared_by_id<PasskiAliasVault>(vault_id);
        let ctx = scenario.ctx();

        // Borrow DWalletCap for signing
        let cap_ref = alias_vault::borrow_cap<MockDWalletCap>(&vault, b"ika-secp256k1", ctx);
        assert!(cap_ref.curve == 1, 104);

        // Seal namespace approval succeeds for authorized alias
        let mut seal_id = object::id(&vault).to_bytes();
        seal_id.append(b":user-share-v1");
        alias_vault::seal_approve(seal_id, &vault, ctx);

        // Atomically relinquish vault to fresh_owner
        alias_vault::relinquish_vault(&mut vault, fresh_owner, b"walrus-blob-v2", ctx);
        assert!(!alias_vault::is_alias(&vault, waap_x), 105);
        assert!(!alias_vault::is_alias(&vault, brave_pq), 106);
        assert!(alias_vault::is_alias(&vault, fresh_owner), 107);
        assert!(alias_vault::primary_alias(&vault) == fresh_owner, 108);
        assert!(alias_vault::epoch(&vault) == 2, 109);
        test_scenario::return_shared(vault);
    };

    // 4. Fresh owner now controls the exact same wrapped DWalletCap
    scenario.next_tx(fresh_owner);
    {
        let mut vault = scenario.take_shared_by_id<PasskiAliasVault>(vault_id);
        let ctx = scenario.ctx();
        let cap = alias_vault::withdraw_cap<MockDWalletCap>(&mut vault, b"ika-secp256k1", ctx);
        assert!(cap.curve == 1, 110);
        let MockDWalletCap { id, curve: _ } = cap;
        object::delete(id);
        test_scenario::return_shared(vault);
    };

    scenario.end();
}

#[test]
#[expected_failure(abort_code = alias_vault::ENotAuthorizedAlias)]
fun test_relinquished_old_key_cannot_pass_seal_approve() {
    let old_key = @0xA1;
    let new_key = @0xC3;

    let mut scenario = test_scenario::begin(old_key);
    let vault_id = {
        let ctx = scenario.ctx();
        alias_vault::create_vault(string::utf8(b"brando.passki.eth"), b"blob1", ctx)
    };

    scenario.next_tx(old_key);
    {
        let mut vault = scenario.take_shared_by_id<PasskiAliasVault>(vault_id);
        alias_vault::relinquish_vault(&mut vault, new_key, b"blob2", scenario.ctx());
        test_scenario::return_shared(vault);
    };

    // Old key attempts Seal decryption after relinquish — must abort!
    scenario.next_tx(old_key);
    {
        let vault = scenario.take_shared_by_id<PasskiAliasVault>(vault_id);
        let seal_id = object::id(&vault).to_bytes();
        alias_vault::seal_approve(seal_id, &vault, scenario.ctx());
        test_scenario::return_shared(vault);
    };

    scenario.end();
}

#[test]
#[expected_failure(abort_code = alias_vault::ECannotRevokeLastAlias)]
fun test_cannot_revoke_last_alias() {
    let solo = @0xA1;
    let mut scenario = test_scenario::begin(solo);
    let vault_id = {
        let ctx = scenario.ctx();
        alias_vault::create_vault(string::utf8(b"solo.passki.eth"), b"blob1", ctx)
    };
    scenario.next_tx(solo);
    {
        let mut vault = scenario.take_shared_by_id<PasskiAliasVault>(vault_id);
        alias_vault::revoke_alias(&mut vault, solo, scenario.ctx());
        test_scenario::return_shared(vault);
    };
    scenario.end();
}
