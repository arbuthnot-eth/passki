// Copyright (c) 2026 Passki
// SPDX-License-Identifier: MIT

/// AgentVault — shared on-chain custody for Passki agent wallets.
///
/// Budget (`Balance<T>`) and optional capability slots (e.g. `DWalletCap`) live in
/// a shared vault whose immutable heir is a `PasskiAlias`. The agent's bare
/// address never holds the funds. On graceful `retire` or permissionless
/// `sweep` after hard expiry / lease lapse, every remaining asset returns
/// strictly to the heir's current `primary_alias` (rotated keys still receive).
///
/// Agent authority is narrow: `spend` (rolling window + per-tx + optional
/// payTo allowlist) and `heartbeat` (lease refresh only — never `expires_ms`,
/// heir, or policy). Heir controllers may `freeze` / `unfreeze` / `revoke_agent`
/// and `reclaim` / `reclaim_all` at any time.
///
/// Multi-asset note: Move cannot empty a heterogeneous `Bag` in one
/// non-generic call. A PTB drains each coin type via `reclaim_all` /
/// `sweep_balance` (and each cap via `reclaim_cap` / `sweep_cap`), then
/// `retire` or `sweep` consumes the empty vault. Sweep paths always pay the
/// heir — never the permissionless caller — so zero-SUI agents stay sponsorable.
module passki_alias::agent_vault;

use passki_alias::alias::{Self, PasskiAlias};
use std::type_name::{Self, TypeName};
use sui::bag::{Self, Bag};
use sui::balance::{Self, Balance};
use sui::clock::Clock;
use sui::coin::{Self, Coin};
use sui::dynamic_object_field as dof;
use sui::event;
use sui::vec_set::{Self, VecSet};

// ─── Errors ──────────────────────────────────────────────────────────

const ENotHeirController: u64 = 1;
const ENotAgent: u64 = 2;
const EZeroAddress: u64 = 3;
const EZeroAmount: u64 = 4;
const EInvalidPolicy: u64 = 5;
const EFrozen: u64 = 6;
const ERevoked: u64 = 7;
const EExpired: u64 = 8;
const ELeaseLapsed: u64 = 9;
const ENotDead: u64 = 10;
const EOverPerTxCap: u64 = 11;
const EOverWindowLimit: u64 = 12;
const ERecipientNotAllowed: u64 = 13;
const ENoBalance: u64 = 14;
const EInsufficientBalance: u64 = 15;
const ESlotAlreadyOccupied: u64 = 16;
const ESlotNotFound: u64 = 17;
const EVaultNotEmpty: u64 = 18;
const ENotHeirOrAgent: u64 = 19;
const ESpendLogFull: u64 = 20;
const EBadHeirObject: u64 = 21;
const EOverTotalCap: u64 = 22;
const EMandateAlreadyBound: u64 = 23;
const ECategoryNotAllowed: u64 = 24;
const EEmptyMandateHash: u64 = 25;

const MAX_SPEND_TICKS: u64 = 64;

// ─── Types ───────────────────────────────────────────────────────────

/// Named DOF slot for held capabilities (`DWalletCap`, etc.).
public struct CapSlot has copy, drop, store {
    label: vector<u8>,
}

/// One spend inside the rolling window for a coin type.
public struct SpendTick has copy, drop, store {
    at_ms: u64,
    amount: u64,
}

/// Shared agent custody object. `heir_alias` is immutable.
public struct AgentVault has key {
    id: UID,
    /// Object ID of the heir `PasskiAlias` (immutable).
    heir_alias: ID,
    /// Scoped spender. Cleared conceptually by `revoked` (address retained for events).
    agent: address,
    /// Short lease length. Heartbeat sets `last_beat_ms = now`.
    lease_ms: u64,
    /// Last successful heartbeat (or create time).
    last_beat_ms: u64,
    /// Hard wall-clock end. Heartbeat can NEVER extend this.
    expires_ms: u64,
    /// Rolling window length for spend metering.
    window_ms: u64,
    /// Max sum(`SpendTick.amount`) inside the rolling window (all coin types).
    window_limit: u64,
    /// Max amount of a single `spend` call.
    per_tx_cap: u64,
    /// If non-empty, `spend` recipient must be a member.
    pay_to: VecSet<address>,
    frozen: bool,
    revoked: bool,
    /// Lifetime cap in base units of the vault coin. 0 = no extra total cap (window still applies).
    total_cap: u64,
    /// Sum of every successful spend, checked against `total_cap` when that cap is set.
    spent_total: u64,
    /// SHA-256 of the passkey-signed spend mandate. Empty until the heir binds one.
    mandate_hash: vector<u8>,
    /// If non-empty, `spend_in_category` requires the category to be a member.
    categories: VecSet<vector<u8>>,
    /// True rolling-window spend log (not a fixed window that resets).
    spend_log: vector<SpendTick>,
    /// `TypeName` → `Balance<T>`
    balances: Bag,
    /// Number of capability DOFs (Bag cannot count DOFs on `id`).
    cap_count: u64,
}

// ─── Events ──────────────────────────────────────────────────────────

public struct VaultCreated has copy, drop {
    vault_id: ID,
    heir_alias: ID,
    agent: address,
    lease_ms: u64,
    expires_ms: u64,
    window_ms: u64,
    window_limit: u64,
    per_tx_cap: u64,
}

public struct Deposited has copy, drop {
    vault_id: ID,
    amount: u64,
    by: address,
}

public struct CapDeposited has copy, drop {
    vault_id: ID,
    slot: vector<u8>,
    by: address,
}

public struct Spent has copy, drop {
    vault_id: ID,
    agent: address,
    recipient: address,
    amount: u64,
    spent_in_window: u64,
}

public struct Heartbeat has copy, drop {
    vault_id: ID,
    agent: address,
    last_beat_ms: u64,
    expires_ms: u64,
}

public struct Frozen has copy, drop {
    vault_id: ID,
    by: address,
}

public struct Unfrozen has copy, drop {
    vault_id: ID,
    by: address,
}

public struct AgentRevoked has copy, drop {
    vault_id: ID,
    agent: address,
    by: address,
}

public struct Reclaimed has copy, drop {
    vault_id: ID,
    to: address,
    amount: u64,
}

public struct CapReclaimed has copy, drop {
    vault_id: ID,
    slot: vector<u8>,
    to: address,
}

public struct Retired has copy, drop {
    vault_id: ID,
    by: address,
    to: address,
}

public struct Swept has copy, drop {
    vault_id: ID,
    by: address,
    to: address,
}

// ─── Create / fund ───────────────────────────────────────────────────

/// Create a shared `AgentVault` whose heir is `heir_alias`.
/// Caller must be an authorized controller of that alias.
public fun create(
    heir_alias: &PasskiAlias,
    agent: address,
    lease_ms: u64,
    ttl_ms: u64,
    window_ms: u64,
    window_limit: u64,
    per_tx_cap: u64,
    pay_to: vector<address>,
    clock: &Clock,
    ctx: &mut TxContext,
): ID {
    assert_heir_controller(heir_alias, ctx.sender());
    assert!(agent != @0x0, EZeroAddress);
    assert!(lease_ms > 0 && ttl_ms > 0 && window_ms > 0, EInvalidPolicy);
    assert!(window_limit > 0 && per_tx_cap > 0, EInvalidPolicy);
    assert!(per_tx_cap <= window_limit, EInvalidPolicy);

    let now = clock.timestamp_ms();
    let expires_ms = now + ttl_ms;
    let mut allow = vec_set::empty<address>();
    let mut i = 0;
    let n = pay_to.length();
    while (i < n) {
        let addr = *pay_to.borrow(i);
        assert!(addr != @0x0, EZeroAddress);
        if (!allow.contains(&addr)) {
            allow.insert(addr);
        };
        i = i + 1;
    };

    let uid = object::new(ctx);
    let vault_id = uid.to_inner();
    let heir_id = object::id(heir_alias);

    let vault = AgentVault {
        id: uid,
        heir_alias: heir_id,
        agent,
        lease_ms,
        last_beat_ms: now,
        expires_ms,
        window_ms,
        window_limit,
        per_tx_cap,
        pay_to: allow,
        frozen: false,
        revoked: false,
        total_cap: 0,
        spent_total: 0,
        mandate_hash: vector[],
        categories: vec_set::empty(),
        spend_log: vector[],
        balances: bag::new(ctx),
        cap_count: 0,
    };

    event::emit(VaultCreated {
        vault_id,
        heir_alias: heir_id,
        agent,
        lease_ms,
        expires_ms,
        window_ms,
        window_limit,
        per_tx_cap,
    });

    transfer::share_object(vault);
    vault_id
}

/// Deposit `Coin<T>` into the vault. Heir controller or the live agent may fund it.
public fun deposit<T>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    payment: Coin<T>,
    ctx: &TxContext,
) {
    assert_heir_object(vault, heir_alias);
    let sender = ctx.sender();
    assert!(
        alias::is_alias(heir_alias, sender) || sender == vault.agent,
        ENotHeirOrAgent,
    );
    let amount = payment.value();
    assert!(amount > 0, EZeroAmount);
    join_balance(vault, coin::into_balance(payment));
    event::emit(Deposited {
        vault_id: object::id(vault),
        amount,
        by: sender,
    });
}

/// Deposit any `key + store` capability under a named slot.
public fun deposit_cap<T: key + store>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    slot: vector<u8>,
    cap: T,
    ctx: &TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_heir_controller(heir_alias, ctx.sender());
    let key = CapSlot { label: slot };
    assert!(!dof::exists(&vault.id, key), ESlotAlreadyOccupied);
    dof::add(&mut vault.id, key, cap);
    vault.cap_count = vault.cap_count + 1;
    event::emit(CapDeposited {
        vault_id: object::id(vault),
        slot: key.label,
        by: ctx.sender(),
    });
}

// ─── Agent authority ─────────────────────────────────────────────────

/// Pay `amount` of `T` from the vault to `recipient`.
/// Enforces: agent sender, not frozen/revoked, lease live, before `expires_ms`,
/// per-tx cap, rolling window, optional payTo allowlist.
public fun spend<T>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    amount: u64,
    recipient: address,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_agent_sender(vault, ctx.sender());
    assert!(!vault.revoked, ERevoked);
    assert!(!vault.frozen, EFrozen);
    assert_live(vault, clock);
    assert!(amount > 0, EZeroAmount);
    assert!(recipient != @0x0, EZeroAddress);
    assert!(amount <= vault.per_tx_cap, EOverPerTxCap);
    if (!vault.pay_to.is_empty()) {
        assert!(vault.pay_to.contains(&recipient), ERecipientNotAllowed);
    };
    assert_total_cap(vault, amount);

    let now = clock.timestamp_ms();
    let spent_in_window = record_spend(vault, amount, now);

    let key = balance_key<T>();
    assert!(bag::contains(&vault.balances, key), ENoBalance);
    let mut bal = bag::remove<TypeName, Balance<T>>(&mut vault.balances, key);
    assert!(balance::value(&bal) >= amount, EInsufficientBalance);
    let out = balance::split(&mut bal, amount);
    if (balance::value(&bal) == 0) {
        balance::destroy_zero(bal);
    } else {
        bag::add(&mut vault.balances, key, bal);
    };
    transfer::public_transfer(coin::from_balance(out, ctx), recipient);

    event::emit(Spent {
        vault_id: object::id(vault),
        agent: vault.agent,
        recipient,
        amount,
        spent_in_window,
    });
}

/// Refresh the short lease only. Never extends `expires_ms`, heir, or policy.
public fun heartbeat(
    vault: &mut AgentVault,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert_agent_sender(vault, ctx.sender());
    assert!(!vault.revoked, ERevoked);
    // Frozen agents may still beat so a paused vault does not auto-sweep
    // while the heir investigates — spend remains blocked separately.
    let now = clock.timestamp_ms();
    assert!(now < vault.expires_ms, EExpired);
    assert!(now <= vault.last_beat_ms + vault.lease_ms, ELeaseLapsed);
    vault.last_beat_ms = now;

    event::emit(Heartbeat {
        vault_id: object::id(vault),
        agent: vault.agent,
        last_beat_ms: vault.last_beat_ms,
        expires_ms: vault.expires_ms,
    });
}

/// Immutable borrow of a held capability while the agent is live.
public fun borrow_cap<T: key + store>(
    vault: &AgentVault,
    slot: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
): &T {
    assert_agent_sender(vault, ctx.sender());
    assert!(!vault.revoked, ERevoked);
    assert!(!vault.frozen, EFrozen);
    assert_live(vault, clock);
    let key = CapSlot { label: slot };
    assert!(dof::exists(&vault.id, key), ESlotNotFound);
    dof::borrow<CapSlot, T>(&vault.id, key)
}

// ─── Heir authority ──────────────────────────────────────────────────

public fun freeze_vault(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    ctx: &TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_heir_controller(heir_alias, ctx.sender());
    vault.frozen = true;
    event::emit(Frozen { vault_id: object::id(vault), by: ctx.sender() });
}

public fun unfreeze_vault(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    ctx: &TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_heir_controller(heir_alias, ctx.sender());
    vault.frozen = false;
    event::emit(Unfrozen { vault_id: object::id(vault), by: ctx.sender() });
}

/// Permanently disable agent spend/heartbeat. Heir may still reclaim / retire.
public fun revoke_agent(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    ctx: &TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_heir_controller(heir_alias, ctx.sender());
    vault.revoked = true;
    vault.frozen = true;
    event::emit(AgentRevoked {
        vault_id: object::id(vault),
        agent: vault.agent,
        by: ctx.sender(),
    });
}

/// Heir pulls `amount` of `T` to the alias's current primary address.
public fun reclaim<T>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    amount: u64,
    ctx: &mut TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_heir_controller(heir_alias, ctx.sender());
    assert!(amount > 0, EZeroAmount);
    let to = alias::primary_alias(heir_alias);
    take_balance_to<T>(vault, amount, to, ctx);
    event::emit(Reclaimed { vault_id: object::id(vault), to, amount });
}

/// Heir pulls the entire `Balance<T>` to the alias's current primary address.
public fun reclaim_all<T>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    ctx: &mut TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_heir_controller(heir_alias, ctx.sender());
    let key = balance_key<T>();
    assert!(bag::contains(&vault.balances, key), ENoBalance);
    let bal = bag::remove<TypeName, Balance<T>>(&mut vault.balances, key);
    let amount = balance::value(&bal);
    assert!(amount > 0, EZeroAmount);
    let to = alias::primary_alias(heir_alias);
    transfer::public_transfer(coin::from_balance(bal, ctx), to);
    event::emit(Reclaimed { vault_id: object::id(vault), to, amount });
}

/// Heir withdraws a held capability to the alias's current primary address.
public fun reclaim_cap<T: key + store>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    slot: vector<u8>,
    ctx: &TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_heir_controller(heir_alias, ctx.sender());
    let to = alias::primary_alias(heir_alias);
    let key = CapSlot { label: slot };
    assert!(dof::exists(&vault.id, key), ESlotNotFound);
    let cap = dof::remove<CapSlot, T>(&mut vault.id, key);
    vault.cap_count = vault.cap_count - 1;
    transfer::public_transfer(cap, to);
    event::emit(CapReclaimed {
        vault_id: object::id(vault),
        slot: key.label,
        to,
    });
}

/// Graceful close: heir controller or agent. Vault must already be drained
/// (all balances + caps removed via reclaim_*). Consumes the vault.
public fun retire(
    vault: AgentVault,
    heir_alias: &PasskiAlias,
    ctx: &TxContext,
) {
    assert_heir_object(&vault, heir_alias);
    let sender = ctx.sender();
    assert!(
        alias::is_alias(heir_alias, sender) || sender == vault.agent,
        ENotHeirOrAgent,
    );
    assert!(!vault.revoked || alias::is_alias(heir_alias, sender), ERevoked);
    let to = alias::primary_alias(heir_alias);
    let vault_id = object::id(&vault);
    destroy_empty(vault);
    event::emit(Retired { vault_id, by: sender, to });
}

// ─── Ungraceful death (permissionless) ───────────────────────────────

/// Permissionless after death: send entire `Balance<T>` to heir primary.
/// Caller never receives funds — safe to sponsor for zero-SUI agents.
public fun sweep_balance<T>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert!(is_dead(vault, clock), ENotDead);
    let key = balance_key<T>();
    assert!(bag::contains(&vault.balances, key), ENoBalance);
    let bal = bag::remove<TypeName, Balance<T>>(&mut vault.balances, key);
    let amount = balance::value(&bal);
    assert!(amount > 0, EZeroAmount);
    let to = alias::primary_alias(heir_alias);
    transfer::public_transfer(coin::from_balance(bal, ctx), to);
    event::emit(Reclaimed { vault_id: object::id(vault), to, amount });
}

/// Permissionless after death: send a held capability to heir primary.
public fun sweep_cap<T: key + store>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    slot: vector<u8>,
    clock: &Clock,
    _ctx: &TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert!(is_dead(vault, clock), ENotDead);
    let to = alias::primary_alias(heir_alias);
    let key = CapSlot { label: slot };
    assert!(dof::exists(&vault.id, key), ESlotNotFound);
    let cap = dof::remove<CapSlot, T>(&mut vault.id, key);
    vault.cap_count = vault.cap_count - 1;
    transfer::public_transfer(cap, to);
    event::emit(CapReclaimed {
        vault_id: object::id(vault),
        slot: key.label,
        to,
    });
}

/// Permissionless after death: consume an already-drained vault.
/// Always records the heir primary as destination — never the caller.
public fun sweep(
    vault: AgentVault,
    heir_alias: &PasskiAlias,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert_heir_object(&vault, heir_alias);
    assert!(is_dead(&vault, clock), ENotDead);
    let to = alias::primary_alias(heir_alias);
    let by = ctx.sender();
    let vault_id = object::id(&vault);
    destroy_empty(vault);
    event::emit(Swept { vault_id, by, to });
}

// ─── Views ───────────────────────────────────────────────────────────

public fun heir_alias_id(vault: &AgentVault): ID { vault.heir_alias }
public fun agent(vault: &AgentVault): address { vault.agent }
public fun lease_ms(vault: &AgentVault): u64 { vault.lease_ms }
public fun last_beat_ms(vault: &AgentVault): u64 { vault.last_beat_ms }
public fun expires_ms(vault: &AgentVault): u64 { vault.expires_ms }
public fun window_ms(vault: &AgentVault): u64 { vault.window_ms }
public fun window_limit(vault: &AgentVault): u64 { vault.window_limit }
public fun per_tx_cap(vault: &AgentVault): u64 { vault.per_tx_cap }
public fun frozen(vault: &AgentVault): bool { vault.frozen }
public fun revoked(vault: &AgentVault): bool { vault.revoked }
public fun cap_count(vault: &AgentVault): u64 { vault.cap_count }
public fun balance_count(vault: &AgentVault): u64 { bag::length(&vault.balances) }

public fun has_cap(vault: &AgentVault, slot: vector<u8>): bool {
    dof::exists(&vault.id, CapSlot { label: slot })
}

public fun balance_of<T>(vault: &AgentVault): u64 {
    let key = balance_key<T>();
    if (!bag::contains(&vault.balances, key)) return 0;
    balance::value(bag::borrow<TypeName, Balance<T>>(&vault.balances, key))
}

public fun spent_in_window(vault: &AgentVault, clock: &Clock): u64 {
    sum_live_ticks(&vault.spend_log, clock.timestamp_ms(), vault.window_ms)
}

public fun spend_log_len(vault: &AgentVault): u64 {
    vault.spend_log.length()
}

public fun spend_log_head_at_ms(vault: &AgentVault): u64 {
    vault.spend_log.borrow(0).at_ms
}

public fun spend_log_head_amount(vault: &AgentVault): u64 {
    vault.spend_log.borrow(0).amount
}

public fun is_dead(vault: &AgentVault, clock: &Clock): bool {
    let now = clock.timestamp_ms();
    now >= vault.expires_ms || now > vault.last_beat_ms + vault.lease_ms
}

public fun pay_to_allowed(vault: &AgentVault, recipient: address): bool {
    vault.pay_to.is_empty() || vault.pay_to.contains(&recipient)
}

public fun total_cap(vault: &AgentVault): u64 { vault.total_cap }
public fun spent_total(vault: &AgentVault): u64 { vault.spent_total }
public fun mandate_hash(vault: &AgentVault): vector<u8> { vault.mandate_hash }

public fun category_allowed(vault: &AgentVault, category: vector<u8>): bool {
    vault.categories.is_empty() || vault.categories.contains(&category)
}

/// Heir binds a passkey-signed mandate: lifetime cap, optional category allowlist, mandate hash.
/// Caps, expiry, payee allowlist and revocation stay enforced by `spend` as before.
public fun bind_mandate(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    mandate_hash: vector<u8>,
    total_cap: u64,
    categories: vector<vector<u8>>,
    ctx: &TxContext,
) {
    assert_heir_object(vault, heir_alias);
    assert_heir_controller(heir_alias, ctx.sender());
    assert!(vault.mandate_hash.is_empty(), EMandateAlreadyBound);
    assert!(!mandate_hash.is_empty(), EEmptyMandateHash);
    assert!(total_cap > 0, EInvalidPolicy);
    vault.mandate_hash = mandate_hash;
    vault.total_cap = total_cap;
    let mut i = 0;
    let n = categories.length();
    while (i < n) {
        let cat = *categories.borrow(i);
        if (!cat.is_empty() && !vault.categories.contains(&cat)) {
            vault.categories.insert(cat);
        };
        i = i + 1;
    };
}

/// Same as `spend`, plus the mandate category allowlist when one is bound.
public fun spend_in_category<T>(
    vault: &mut AgentVault,
    heir_alias: &PasskiAlias,
    amount: u64,
    recipient: address,
    category: vector<u8>,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    if (!vault.categories.is_empty()) {
        assert!(vault.categories.contains(&category), ECategoryNotAllowed);
    };
    spend<T>(vault, heir_alias, amount, recipient, clock, ctx);
}

// ─── Internals ───────────────────────────────────────────────────────

fun balance_key<T>(): TypeName {
    type_name::with_defining_ids<T>()
}

fun assert_heir_object(vault: &AgentVault, heir_alias: &PasskiAlias) {
    assert!(object::id(heir_alias) == vault.heir_alias, EBadHeirObject);
}

fun assert_heir_controller(heir_alias: &PasskiAlias, sender: address) {
    assert!(alias::is_alias(heir_alias, sender), ENotHeirController);
}

fun assert_agent_sender(vault: &AgentVault, sender: address) {
    assert!(sender == vault.agent, ENotAgent);
}

fun assert_live(vault: &AgentVault, clock: &Clock) {
    let now = clock.timestamp_ms();
    assert!(now < vault.expires_ms, EExpired);
    assert!(now <= vault.last_beat_ms + vault.lease_ms, ELeaseLapsed);
}

fun join_balance<T>(vault: &mut AgentVault, incoming: Balance<T>) {
    let key = balance_key<T>();
    if (bag::contains(&vault.balances, key)) {
        balance::join(
            bag::borrow_mut<TypeName, Balance<T>>(&mut vault.balances, key),
            incoming,
        );
    } else {
        bag::add(&mut vault.balances, key, incoming);
    };
}

fun prune_ticks(ticks: &mut vector<SpendTick>, now: u64, window_ms: u64) {
    let mut i = 0;
    while (i < ticks.length()) {
        let tick = ticks.borrow(i);
        // Drop ticks that are fully outside the rolling window.
        if (tick.at_ms + window_ms <= now) {
            ticks.remove(i);
        } else {
            i = i + 1;
        };
    };
}

fun sum_live_ticks(ticks: &vector<SpendTick>, now: u64, window_ms: u64): u64 {
    let mut total = 0;
    let mut i = 0;
    let n = ticks.length();
    while (i < n) {
        let tick = ticks.borrow(i);
        if (tick.at_ms + window_ms > now) {
            total = total + tick.amount;
        };
        i = i + 1;
    };
    total
}

fun take_balance_to<T>(
    vault: &mut AgentVault,
    amount: u64,
    to: address,
    ctx: &mut TxContext,
) {
    let key = balance_key<T>();
    assert!(bag::contains(&vault.balances, key), ENoBalance);
    let mut bal = bag::remove<TypeName, Balance<T>>(&mut vault.balances, key);
    assert!(balance::value(&bal) >= amount, EInsufficientBalance);
    let out = balance::split(&mut bal, amount);
    if (balance::value(&bal) == 0) {
        balance::destroy_zero(bal);
    } else {
        bag::add(&mut vault.balances, key, bal);
    };
    transfer::public_transfer(coin::from_balance(out, ctx), to);
}

fun assert_total_cap(vault: &AgentVault, amount: u64) {
    if (vault.total_cap > 0) {
        assert!(vault.spent_total + amount <= vault.total_cap, EOverTotalCap);
    };
}

fun record_spend(vault: &mut AgentVault, amount: u64, now: u64): u64 {
    let window_ms = vault.window_ms;
    let window_limit = vault.window_limit;
    prune_ticks(&mut vault.spend_log, now, window_ms);
    let live = sum_live_ticks(&vault.spend_log, now, window_ms);
    assert!(live + amount <= window_limit, EOverWindowLimit);
    assert!(vault.spend_log.length() < MAX_SPEND_TICKS, ESpendLogFull);
    vault.spend_log.push_back(SpendTick { at_ms: now, amount });
    vault.spent_total = vault.spent_total + amount;
    live + amount
}

fun destroy_empty(vault: AgentVault) {
    assert!(bag::length(&vault.balances) == 0, EVaultNotEmpty);
    assert!(vault.cap_count == 0, EVaultNotEmpty);
    let AgentVault {
        id,
        heir_alias: _,
        agent: _,
        lease_ms: _,
        last_beat_ms: _,
        expires_ms: _,
        window_ms: _,
        window_limit: _,
        per_tx_cap: _,
        pay_to: _,
        frozen: _,
        revoked: _,
        total_cap: _,
        spent_total: _,
        mandate_hash: _,
        categories: _,
        spend_log: _,
        balances,
        cap_count: _,
    } = vault;
    bag::destroy_empty(balances);
    object::delete(id);
}
