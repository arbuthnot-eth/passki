// Copyright (c) 2026 Passki
// SPDX-License-Identifier: MIT

/// PasskiAlias — Multi-login key aliasing & transferable multi-chain custody on Sui.
///
/// One Passki Alias can be controlled by several linked keys/aliases (WaaP social,
/// Brave/Samsung/iCloud PQ ML-DSA-65 Passkey, external Sui wallets) — and can
/// atomically relinquish control to a fresh Sui key without changing any public
/// multi-chain address (ETH, Base, BTC, SOL, SUI):
///   - Holds `DWalletCap` objects (or any `key + store` capability/NFT) inside a shared
///     `PasskiAlias` object governed by a `VecSet<address>` of authorized aliases.
///   - Any authorized alias can borrow held capabilities in a PTB to approve IKA
///     signatures, add/revoke aliases, or atomically relinquish the alias to a fresh
///     Sui key in 1 transaction.
///   - Implements Mysten Seal `seal_approve` so all authorized aliases can threshold-decrypt
///     the shared encrypted IKA user-share bundle, while revoked or relinquished keys are
///     immediately locked out on-chain.
module passki_alias::alias;

use std::string::String;
use sui::clock::Clock;
use sui::dynamic_field as df;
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
const EAgentNotAuthorized: u64 = 8;
const EAgentLimitExceeded: u64 = 9;
const EInvalidSpendAmount: u64 = 10;

const WINDOW_24H_MS: u64 = 86_400_000;

// ─── Dynamic Field Keys & Policies ───────────────────────────────────

/// Typed slot key for held capabilities (`DWalletCap`, `SuinsRegistration`, etc.)
/// attached to `PasskiAlias` via dynamic object fields.
public struct CapSlot has copy, drop, store {
    label: vector<u8>,
}

/// Dynamic field key for a scoped Web4 AI agent spend policy.
/// Agents live strictly outside `aliases`, so they can NEVER add/revoke keys
/// or withdraw `DWalletCap`s — only authorize spends up to their 24h cap.
public struct AgentSlot has copy, drop, store {
    agent: address,
}

public struct AgentPolicy has copy, drop, store {
    daily_limit_micro_usd: u64,
    spent_in_window_micro_usd: u64,
    window_start_ms: u64,
}

// ─── Shared Alias Object ─────────────────────────────────────────────

public struct PasskiAlias has key {
    id: UID,
    /// Authorized Sui controller addresses (WaaP, PQ Passkey, Slush, etc.).
    aliases: VecSet<address>,
    /// Canonical primary alias for UI display.
    primary_alias: address,
    /// Optional ENS / SuiNS identity label (e.g. "brando.passki.eth").
    ens_name: String,
    /// Optional Walrus blob ID or inline Seal ciphertext for the shared IKA user share.
    seal_blob_id: vector<u8>,
    /// Monotonic epoch bumped on revoke / relinquish so clients know when to rotate shares.
    epoch: u64,
}

// ─── Events ──────────────────────────────────────────────────────────

public struct AliasCreated has copy, drop {
    alias_id: ID,
    primary_alias: address,
    ens_name: String,
}

public struct AliasAdded has copy, drop {
    alias_id: ID,
    alias: address,
    added_by: address,
    alias_count: u64,
}

public struct AliasRevoked has copy, drop {
    alias_id: ID,
    alias: address,
    revoked_by: address,
    epoch: u64,
}

public struct AliasRelinquished has copy, drop {
    alias_id: ID,
    previous_sender: address,
    new_owner: address,
    epoch: u64,
}

public struct CapDeposited has copy, drop {
    alias_id: ID,
    slot: vector<u8>,
    by: address,
}

public struct CapWithdrawn has copy, drop {
    alias_id: ID,
    slot: vector<u8>,
    by: address,
}

public struct AgentPolicyGranted has copy, drop {
    alias_id: ID,
    agent: address,
    daily_limit_micro_usd: u64,
    granted_by: address,
}

public struct AgentPolicyRevoked has copy, drop {
    alias_id: ID,
    agent: address,
    revoked_by: address,
}

public struct AgentSpendAuthorized has copy, drop {
    alias_id: ID,
    agent: address,
    amount_micro_usd: u64,
    spent_in_window_micro_usd: u64,
    daily_limit_micro_usd: u64,
}

// ─── Creation ────────────────────────────────────────────────────────

/// Create and share a new `PasskiAlias` initialized with `ctx.sender()` as sole controller.
public fun create_alias(
    ens_name: String,
    seal_blob_id: vector<u8>,
    ctx: &mut TxContext,
): ID {
    let sender = ctx.sender();
    let mut aliases = vec_set::empty<address>();
    aliases.insert(sender);

    let uid = object::new(ctx);
    let alias_id = uid.to_inner();

    let alias_obj = PasskiAlias {
        id: uid,
        aliases,
        primary_alias: sender,
        ens_name,
        seal_blob_id,
        epoch: 1,
    };

    event::emit(AliasCreated {
        alias_id,
        primary_alias: sender,
        ens_name: alias_obj.ens_name,
    });

    transfer::share_object(alias_obj);
    alias_id
}

// ─── Alias Management & Relinquish ───────────────────────────────────

/// Add another login address (e.g. Brave PQ Passkey, WaaP Google, Slush) to this Passki Alias.
public fun add_alias(
    alias_obj: &mut PasskiAlias,
    new_alias: address,
    ctx: &TxContext,
) {
    assert_authorized(alias_obj, ctx.sender());
    assert!(new_alias != @0x0, EZeroAddress);
    assert!(!alias_obj.aliases.contains(&new_alias), EAliasAlreadyExists);

    alias_obj.aliases.insert(new_alias);

    event::emit(AliasAdded {
        alias_id: alias_obj.id.to_inner(),
        alias: new_alias,
        added_by: ctx.sender(),
        alias_count: alias_obj.aliases.length(),
    });
}

/// Revoke a compromised or unused login alias. At least one alias must remain.
public fun revoke_alias(
    alias_obj: &mut PasskiAlias,
    old_alias: address,
    ctx: &TxContext,
) {
    assert_authorized(alias_obj, ctx.sender());
    assert!(alias_obj.aliases.contains(&old_alias), EAliasNotFound);
    assert!(alias_obj.aliases.length() > 1, ECannotRevokeLastAlias);

    alias_obj.aliases.remove(&old_alias);
    if (alias_obj.primary_alias == old_alias) {
        let keys = alias_obj.aliases.keys();
        alias_obj.primary_alias = *keys.borrow(0);
    };
    alias_obj.epoch = alias_obj.epoch + 1;

    event::emit(AliasRevoked {
        alias_id: alias_obj.id.to_inner(),
        alias: old_alias,
        revoked_by: ctx.sender(),
        epoch: alias_obj.epoch,
    });
}

/// Atomically relinquish full control of this Passki Alias to a fresh Sui key (WaaP or PQ Passkey).
/// Clears ALL previous aliases, installs `new_owner` as sole controller, and bumps `epoch`.
/// Held `DWalletCap` objects stay in place — ETH / Base / BTC / SOL / SUI addresses never change.
public fun relinquish_alias(
    alias_obj: &mut PasskiAlias,
    new_owner: address,
    new_seal_blob_id: vector<u8>,
    ctx: &TxContext,
) {
    let sender = ctx.sender();
    assert_authorized(alias_obj, sender);
    assert!(new_owner != @0x0, EZeroAddress);

    let mut fresh = vec_set::empty<address>();
    fresh.insert(new_owner);
    alias_obj.aliases = fresh;
    alias_obj.primary_alias = new_owner;
    if (!new_seal_blob_id.is_empty()) {
        alias_obj.seal_blob_id = new_seal_blob_id;
    };
    alias_obj.epoch = alias_obj.epoch + 1;

    event::emit(AliasRelinquished {
        alias_id: alias_obj.id.to_inner(),
        previous_sender: sender,
        new_owner,
        epoch: alias_obj.epoch,
    });
}

/// Update the Passki Alias's ENS label or Seal encrypted user-share blob pointer.
public fun update_metadata(
    alias_obj: &mut PasskiAlias,
    ens_name: String,
    seal_blob_id: vector<u8>,
    ctx: &TxContext,
) {
    assert_authorized(alias_obj, ctx.sender());
    alias_obj.ens_name = ens_name;
    if (!seal_blob_id.is_empty()) {
        alias_obj.seal_blob_id = seal_blob_id;
    };
}

// ─── Generic Capability / DWalletCap Custody ─────────────────────────

/// Deposit any `key + store` capability (e.g. IKA `DWalletCap`, `SuinsRegistration`, `SubnameCap`)
/// under a named slot attached to this Passki Alias.
public fun deposit_cap<T: key + store>(
    alias_obj: &mut PasskiAlias,
    slot: vector<u8>,
    cap: T,
    ctx: &TxContext,
) {
    assert_authorized(alias_obj, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(!dof::exists_(&alias_obj.id, key), ESlotAlreadyOccupied);
    dof::add(&mut alias_obj.id, key, cap);

    event::emit(CapDeposited {
        alias_id: alias_obj.id.to_inner(),
        slot: key.label,
        by: ctx.sender(),
    });
}

/// Borrow an immutable reference to a held capability (e.g. `&DWalletCap` for IKA `approve_message`).
public fun borrow_cap<T: key + store>(
    alias_obj: &PasskiAlias,
    slot: vector<u8>,
    ctx: &TxContext,
): &T {
    assert_authorized(alias_obj, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(dof::exists_(&alias_obj.id, key), ESlotNotFound);
    dof::borrow<CapSlot, T>(&alias_obj.id, key)
}

/// Borrow a mutable reference to a held capability inside a PTB.
public fun borrow_cap_mut<T: key + store>(
    alias_obj: &mut PasskiAlias,
    slot: vector<u8>,
    ctx: &TxContext,
): &mut T {
    assert_authorized(alias_obj, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(dof::exists_(&alias_obj.id, key), ESlotNotFound);
    dof::borrow_mut<CapSlot, T>(&mut alias_obj.id, key)
}

/// Withdraw a held capability from this Passki Alias to the authorized caller.
public fun withdraw_cap<T: key + store>(
    alias_obj: &mut PasskiAlias,
    slot: vector<u8>,
    ctx: &TxContext,
): T {
    assert_authorized(alias_obj, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(dof::exists_(&alias_obj.id, key), ESlotNotFound);
    let cap = dof::remove<CapSlot, T>(&mut alias_obj.id, key);

    event::emit(CapWithdrawn {
        alias_id: alias_obj.id.to_inner(),
        slot: key.label,
        by: ctx.sender(),
    });
    cap
}

// ─── Scoped Web4 AI Agent Daily Spend Caps ───────────────────────────

/// Grant or update an autonomous AI agent's 24-hour rolling USD spend cap (in micro-USD,
/// e.g. 20_000_000 = $20.00/day). Only an authorized human alias can call this.
public fun grant_agent_policy(
    alias_obj: &mut PasskiAlias,
    agent: address,
    daily_limit_micro_usd: u64,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert_authorized(alias_obj, ctx.sender());
    assert!(agent != @0x0, EZeroAddress);
    assert!(daily_limit_micro_usd > 0, EInvalidSpendAmount);

    let key = AgentSlot { agent };
    let now_ms = clock.timestamp_ms();
    if (df::exists_(&alias_obj.id, key)) {
        let policy = df::borrow_mut<AgentSlot, AgentPolicy>(&mut alias_obj.id, key);
        policy.daily_limit_micro_usd = daily_limit_micro_usd;
    } else {
        df::add(&mut alias_obj.id, key, AgentPolicy {
            daily_limit_micro_usd,
            spent_in_window_micro_usd: 0,
            window_start_ms: now_ms,
        });
    };

    event::emit(AgentPolicyGranted {
        alias_id: alias_obj.id.to_inner(),
        agent,
        daily_limit_micro_usd,
        granted_by: ctx.sender(),
    });
}

/// Immediately revoke an AI agent's spend policy.
public fun revoke_agent_policy(
    alias_obj: &mut PasskiAlias,
    agent: address,
    ctx: &TxContext,
) {
    assert_authorized(alias_obj, ctx.sender());
    let key = AgentSlot { agent };
    assert!(df::exists_(&alias_obj.id, key), EAgentNotAuthorized);
    let _removed: AgentPolicy = df::remove(&mut alias_obj.id, key);

    event::emit(AgentPolicyRevoked {
        alias_id: alias_obj.id.to_inner(),
        agent,
        revoked_by: ctx.sender(),
    });
}

/// Authorize an AI agent spend (e.g. x402 API payment or micro-transfer).
/// Enforces the 24-hour rolling spend limit on-chain via Sui Clock (`0x6`).
/// Resets the window automatically once 24 hours have elapsed.
public fun authorize_agent_spend(
    alias_obj: &mut PasskiAlias,
    amount_micro_usd: u64,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert!(amount_micro_usd > 0, EInvalidSpendAmount);
    let agent = ctx.sender();
    let key = AgentSlot { agent };
    assert!(df::exists_(&alias_obj.id, key), EAgentNotAuthorized);

    let now_ms = clock.timestamp_ms();
    let policy = df::borrow_mut<AgentSlot, AgentPolicy>(&mut alias_obj.id, key);
    if (now_ms >= policy.window_start_ms + WINDOW_24H_MS) {
        policy.spent_in_window_micro_usd = 0;
        policy.window_start_ms = now_ms;
    };
    assert!(
        policy.spent_in_window_micro_usd + amount_micro_usd <= policy.daily_limit_micro_usd,
        EAgentLimitExceeded,
    );
    policy.spent_in_window_micro_usd = policy.spent_in_window_micro_usd + amount_micro_usd;
    let spent_after = policy.spent_in_window_micro_usd;
    let limit = policy.daily_limit_micro_usd;

    event::emit(AgentSpendAuthorized {
        alias_id: alias_obj.id.to_inner(),
        agent,
        amount_micro_usd,
        spent_in_window_micro_usd: spent_after,
        daily_limit_micro_usd: limit,
    });
}

// ─── Mysten Seal Threshold Decryption Policy ─────────────────────────

/// Mysten Seal policy entry point.
/// Grants threshold decryption of the encrypted IKA user-share ONLY if:
///   1. `id` is prefixed with this Passki Alias's 32-byte object ID (namespace binding), AND
///   2. `ctx.sender()` is currently an authorized alias in `alias_obj.aliases`.
/// Revoked or relinquished keys fail immediately on-chain.
entry fun seal_approve(
    id: vector<u8>,
    alias_obj: &PasskiAlias,
    ctx: &TxContext,
) {
    assert_authorized(alias_obj, ctx.sender());
    let prefix = alias_obj.id.to_bytes();
    assert!(has_prefix(&id, &prefix), EInvalidSealNamespace);
}

// ─── Views & Helpers ─────────────────────────────────────────────────

public fun is_alias(alias_obj: &PasskiAlias, addr: address): bool {
    alias_obj.aliases.contains(&addr)
}

public fun alias_count(alias_obj: &PasskiAlias): u64 {
    alias_obj.aliases.length()
}

public fun primary_alias(alias_obj: &PasskiAlias): address {
    alias_obj.primary_alias
}

public fun epoch(alias_obj: &PasskiAlias): u64 {
    alias_obj.epoch
}

public fun ens_name(alias_obj: &PasskiAlias): String {
    alias_obj.ens_name
}

public fun seal_blob_id(alias_obj: &PasskiAlias): vector<u8> {
    alias_obj.seal_blob_id
}

public fun has_cap(alias_obj: &PasskiAlias, slot: vector<u8>): bool {
    dof::exists_(&alias_obj.id, CapSlot { label: slot })
}

public fun has_agent_policy(alias_obj: &PasskiAlias, agent: address): bool {
    df::exists_(&alias_obj.id, AgentSlot { agent })
}

public fun agent_remaining_micro_usd(
    alias_obj: &PasskiAlias,
    agent: address,
    clock: &Clock,
): u64 {
    let key = AgentSlot { agent };
    if (!df::exists_(&alias_obj.id, key)) return 0;
    let policy = df::borrow<AgentSlot, AgentPolicy>(&alias_obj.id, key);
    if (clock.timestamp_ms() >= policy.window_start_ms + WINDOW_24H_MS) {
        return policy.daily_limit_micro_usd
    };
    if (policy.spent_in_window_micro_usd >= policy.daily_limit_micro_usd) {
        return 0
    };
    policy.daily_limit_micro_usd - policy.spent_in_window_micro_usd
}

fun assert_authorized(alias_obj: &PasskiAlias, sender: address) {
    assert!(alias_obj.aliases.contains(&sender), ENotAuthorizedAlias);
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
