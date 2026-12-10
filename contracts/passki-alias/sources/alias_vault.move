// Copyright (c) 2026 Passki
// SPDX-License-Identifier: MIT

/// PasskiAliasVault — Multi-login key aliasing & transferable multi-chain custody on Sui.
///
/// Decouples public multi-chain addresses (IKA dWallets for ETH, Base, BTC, SOL, SUI)
/// and SuiNS identities from any single private key or login provider:
///   - Wraps `DWalletCap` objects (or any `key + store` capability/NFT) inside a shared
///     vault controlled by a `VecSet<address>` of authorized login aliases
///     (WaaP social, Brave/Samsung/iCloud PQ ML-DSA-65 Passkey, external Sui wallet).
///   - Any authorized alias can borrow wrapped capabilities in a PTB to approve IKA
///     signatures, add/revoke login aliases, or atomically relinquish the entire vault
///     to a fresh Sui key in 1 transaction — without changing any public address.
///   - Implements Mysten Seal `seal_approve` so all authorized aliases can threshold-decrypt
///     the shared encrypted IKA user-share bundle, while revoked or relinquished keys are
///     immediately locked out on-chain.
module passki_alias::alias_vault;

use std::string::String;
use sui::dynamic_object_field as dof;
use sui::event;
use sui::vec_set::{Self, VecSet};

// ─── Errors ──────────────────────────────────────────────────────────

const ENotAuthorizedAlias: u64 = 0;
const EAliasAlreadyExists: u64 = 1;
const EAliasNotFound: u64 = 2;
const ECannotRevokeLastAlias: u64 = 3;
const EZeroAddress: u64 = 4;
const EInvalidSealNamespace: u64 = 5;
const ESlotAlreadyOccupied: u64 = 6;
const ESlotNotFound: u64 = 7;

// ─── Dynamic Field Key ───────────────────────────────────────────────

/// Typed slot key for wrapped capabilities (`DWalletCap`, `SuinsRegistration`, etc.)
/// stored inside `PasskiAliasVault` via dynamic object fields.
public struct CapSlot has copy, drop, store {
    label: vector<u8>,
}

// ─── Shared Vault Object ─────────────────────────────────────────────

public struct PasskiAliasVault has key {
    id: UID,
    /// Authorized Sui controller addresses (WaaP, PQ Passkey, Slush, etc.).
    aliases: VecSet<address>,
    /// Canonical primary alias for UI display.
    primary_alias: address,
    /// Optional ENS / SuiNS identity label (e.g. "waap.passki.eth").
    ens_name: String,
    /// Optional Walrus blob ID or inline Seal ciphertext for the shared IKA user share.
    seal_blob_id: vector<u8>,
    /// Monotonic epoch bumped on revoke / relinquish so clients know when to rotate shares.
    epoch: u64,
}

// ─── Events ──────────────────────────────────────────────────────────

public struct VaultCreated has copy, drop {
    vault_id: ID,
    primary_alias: address,
    ens_name: String,
}

public struct AliasAdded has copy, drop {
    vault_id: ID,
    alias: address,
    added_by: address,
    alias_count: u64,
}

public struct AliasRevoked has copy, drop {
    vault_id: ID,
    alias: address,
    revoked_by: address,
    epoch: u64,
}

public struct VaultRelinquished has copy, drop {
    vault_id: ID,
    previous_sender: address,
    new_owner: address,
    epoch: u64,
}

public struct CapDeposited has copy, drop {
    vault_id: ID,
    slot: vector<u8>,
    by: address,
}

public struct CapWithdrawn has copy, drop {
    vault_id: ID,
    slot: vector<u8>,
    by: address,
}

// ─── Creation ────────────────────────────────────────────────────────

/// Create and share a new `PasskiAliasVault` initialized with `ctx.sender()` as sole alias.
public fun create_vault(
    ens_name: String,
    seal_blob_id: vector<u8>,
    ctx: &mut TxContext,
): ID {
    let sender = ctx.sender();
    let mut aliases = vec_set::empty<address>();
    aliases.insert(sender);

    let uid = object::new(ctx);
    let vault_id = uid.to_inner();

    let vault = PasskiAliasVault {
        id: uid,
        aliases,
        primary_alias: sender,
        ens_name,
        seal_blob_id,
        epoch: 1,
    };

    event::emit(VaultCreated {
        vault_id,
        primary_alias: sender,
        ens_name: vault.ens_name,
    });

    transfer::share_object(vault);
    vault_id
}

// ─── Alias Management & Relinquish ───────────────────────────────────

/// Add another login address (e.g. Brave PQ Passkey, WaaP Google, Slush) to this vault.
public fun add_alias(
    vault: &mut PasskiAliasVault,
    new_alias: address,
    ctx: &TxContext,
) {
    assert_authorized(vault, ctx.sender());
    assert!(new_alias != @0x0, EZeroAddress);
    assert!(!vault.aliases.contains(&new_alias), EAliasAlreadyExists);

    vault.aliases.insert(new_alias);

    event::emit(AliasAdded {
        vault_id: vault.id.to_inner(),
        alias: new_alias,
        added_by: ctx.sender(),
        alias_count: vault.aliases.length(),
    });
}

/// Revoke a compromised or unused login alias. At least one alias must remain.
public fun revoke_alias(
    vault: &mut PasskiAliasVault,
    old_alias: address,
    ctx: &TxContext,
) {
    assert_authorized(vault, ctx.sender());
    assert!(vault.aliases.contains(&old_alias), EAliasNotFound);
    assert!(vault.aliases.length() > 1, ECannotRevokeLastAlias);

    vault.aliases.remove(&old_alias);
    if (vault.primary_alias == old_alias) {
        let keys = vault.aliases.keys();
        vault.primary_alias = *keys.borrow(0);
    };
    vault.epoch = vault.epoch + 1;

    event::emit(AliasRevoked {
        vault_id: vault.id.to_inner(),
        alias: old_alias,
        revoked_by: ctx.sender(),
        epoch: vault.epoch,
    });
}

/// Atomically relinquish full vault control to a fresh Sui key (WaaP or PQ Passkey).
/// Clears ALL previous aliases, installs `new_owner` as the sole controller, and bumps `epoch`.
/// Wrapped `DWalletCap` objects stay in place — ETH / Base / BTC / SOL / SUI addresses never change.
public fun relinquish_vault(
    vault: &mut PasskiAliasVault,
    new_owner: address,
    new_seal_blob_id: vector<u8>,
    ctx: &TxContext,
) {
    let sender = ctx.sender();
    assert_authorized(vault, sender);
    assert!(new_owner != @0x0, EZeroAddress);

    let mut fresh = vec_set::empty<address>();
    fresh.insert(new_owner);
    vault.aliases = fresh;
    vault.primary_alias = new_owner;
    if (!new_seal_blob_id.is_empty()) {
        vault.seal_blob_id = new_seal_blob_id;
    };
    vault.epoch = vault.epoch + 1;

    event::emit(VaultRelinquished {
        vault_id: vault.id.to_inner(),
        previous_sender: sender,
        new_owner,
        epoch: vault.epoch,
    });
}

/// Update the vault's ENS label or Seal encrypted user-share blob pointer.
public fun update_metadata(
    vault: &mut PasskiAliasVault,
    ens_name: String,
    seal_blob_id: vector<u8>,
    ctx: &TxContext,
) {
    assert_authorized(vault, ctx.sender());
    vault.ens_name = ens_name;
    if (!seal_blob_id.is_empty()) {
        vault.seal_blob_id = seal_blob_id;
    };
}

// ─── Generic Capability / DWalletCap Custody ─────────────────────────

/// Deposit any `key + store` capability (e.g. IKA `DWalletCap`, `SuinsRegistration`, `SubnameCap`)
/// under a named slot inside the vault.
public fun deposit_cap<T: key + store>(
    vault: &mut PasskiAliasVault,
    slot: vector<u8>,
    cap: T,
    ctx: &TxContext,
) {
    assert_authorized(vault, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(!dof::exists_(&vault.id, key), ESlotAlreadyOccupied);
    dof::add(&mut vault.id, key, cap);

    event::emit(CapDeposited {
        vault_id: vault.id.to_inner(),
        slot: key.label,
        by: ctx.sender(),
    });
}

/// Borrow an immutable reference to a wrapped capability (e.g. `&DWalletCap` for IKA `approve_message`).
public fun borrow_cap<T: key + store>(
    vault: &PasskiAliasVault,
    slot: vector<u8>,
    ctx: &TxContext,
): &T {
    assert_authorized(vault, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(dof::exists_(&vault.id, key), ESlotNotFound);
    dof::borrow<CapSlot, T>(&vault.id, key)
}

/// Borrow a mutable reference to a wrapped capability inside a PTB.
public fun borrow_cap_mut<T: key + store>(
    vault: &mut PasskiAliasVault,
    slot: vector<u8>,
    ctx: &TxContext,
): &mut T {
    assert_authorized(vault, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(dof::exists_(&vault.id, key), ESlotNotFound);
    dof::borrow_mut<CapSlot, T>(&mut vault.id, key)
}

/// Withdraw a wrapped capability from the vault to the authorized caller.
public fun withdraw_cap<T: key + store>(
    vault: &mut PasskiAliasVault,
    slot: vector<u8>,
    ctx: &TxContext,
): T {
    assert_authorized(vault, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(dof::exists_(&vault.id, key), ESlotNotFound);
    let cap = dof::remove<CapSlot, T>(&mut vault.id, key);

    event::emit(CapWithdrawn {
        vault_id: vault.id.to_inner(),
        slot: key.label,
        by: ctx.sender(),
    });
    cap
}

// ─── Mysten Seal Threshold Decryption Policy ─────────────────────────

/// Mysten Seal policy entry point.
/// Grants threshold decryption of the encrypted IKA user-share ONLY if:
///   1. `id` is prefixed with this vault's 32-byte object ID (namespace binding), AND
///   2. `ctx.sender()` is currently an authorized alias in `vault.aliases`.
/// Revoked or relinquished keys fail immediately on-chain.
entry fun seal_approve(
    id: vector<u8>,
    vault: &PasskiAliasVault,
    ctx: &TxContext,
) {
    assert_authorized(vault, ctx.sender());
    let prefix = vault.id.to_bytes();
    assert!(has_prefix(&id, &prefix), EInvalidSealNamespace);
}

// ─── Views & Helpers ─────────────────────────────────────────────────

public fun is_alias(vault: &PasskiAliasVault, addr: address): bool {
    vault.aliases.contains(&addr)
}

public fun alias_count(vault: &PasskiAliasVault): u64 {
    vault.aliases.length()
}

public fun primary_alias(vault: &PasskiAliasVault): address {
    vault.primary_alias
}

public fun epoch(vault: &PasskiAliasVault): u64 {
    vault.epoch
}

public fun ens_name(vault: &PasskiAliasVault): String {
    vault.ens_name
}

public fun seal_blob_id(vault: &PasskiAliasVault): vector<u8> {
    vault.seal_blob_id
}

public fun has_cap(vault: &PasskiAliasVault, slot: vector<u8>): bool {
    dof::exists_(&vault.id, CapSlot { label: slot })
}

fun assert_authorized(vault: &PasskiAliasVault, sender: address) {
    assert!(vault.aliases.contains(&sender), ENotAuthorizedAlias);
}

fun has_prefix(data: &vector<u8>, prefix: &vector<u8>): bool {
    let p_len = prefix.length();
    if (data.length() < p_len) return false;
    let mut i = 0;
    while (i < p_len) {
        if (*data.borrow(i) != *prefix.borrow(i)) return false;
        i = i + 1;
    };
    true
}
