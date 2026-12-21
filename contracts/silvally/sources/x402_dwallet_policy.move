// Copyright (c) 2026 Passki
// SPDX-License-Identifier: MIT

/// x402 dWallet Policy — on-chain $ spend enforcement for AI-agent x402
/// payments signed by an IKA dWallet.
///
/// An `X402DWalletPolicy` is a shared object that takes custody of one IKA
/// `DWalletCap`. The human passkey owner holds the matching
/// `X402PolicyOwnerCap` and is the only party that can mint or revoke
/// agent cards, grant step-up approvals, change the policy-wide $ pool,
/// pause the policy, or pull the `DWalletCap` back out.
///
/// Each agent palias gets an ephemeral, $-capped **agent card**:
///   - `max_per_tx_micro_usd`         per-request $ cap
///   - `budget_micro_usd` / `spent_micro_usd`  total $ budget
///   - `step_up_threshold_micro_usd`  autonomous $ threshold; anything above
///                                    needs a one-shot owner step-up approval
///   - `expires_at_ms`               time-boxed expiry (Sui `Clock`)
///   - `allowed_origins`             optional x402 seller allowlist (empty = any)
///   - `active`                      instant owner revoke
///
/// All $ values are integer micro-USD (`1_000_000 == $1.00`).
///
/// `approve_x402_spend` checks every card rule, records the spend, emits
/// `X402SpendApproved`, and only then calls IKA `approve_message` on the
/// held `DWalletCap` — the same call pattern as `dwallet_subname_policy`.
/// The returned `MessageApproval` is a PTB result that the caller feeds to
/// IKA `request_sign`.
///
/// Permissionless reclamation (Steel Jacket style): once
/// `clock.timestamp_ms() >= card.expires_at_ms`, anyone may call
/// `reclaim_expired_card`, which returns the card's unused $ budget to the
/// policy pool.
///
/// Trust note: the chain cannot read the $-amount inside an opaque x402
/// signing payload. The policy enforces the `amount_micro_usd` the caller
/// declares and commits the exact approved `message` (plus its sha2-256) in
/// the event, so indexers / receipt verifiers can check the declared $
/// against the payload that was actually signed. Step-up approvals are
/// bound to that exact message hash, amount, and origin.
module ski::x402_dwallet_policy;

use ika_dwallet_2pc_mpc::coordinator::{Self, DWalletCoordinator};
use ika_dwallet_2pc_mpc::coordinator_inner::{DWalletCap, MessageApproval};
use std::hash;
use sui::clock::Clock;
use sui::event;
use sui::table::{Self, Table};

// ─── Errors ─────────────────────────────────────────────────────────

const ENotOwner: u64 = 1;
const ENotDelegate: u64 = 2;
const ECardNotFound: u64 = 3;
const ECardInactive: u64 = 4;
const ECardExpired: u64 = 5;
const ECardNotExpired: u64 = 6;
const EAlreadyReclaimed: u64 = 7;
const EOriginNotAllowed: u64 = 8;
const EZeroAmount: u64 = 9;
const EOverPerTxCap: u64 = 10;
const EOverBudget: u64 = 11;
const EStepUpRequired: u64 = 12;
const EStepUpMismatch: u64 = 13;
const EPolicyPaused: u64 = 14;
const ECapWithdrawn: u64 = 15;
const EInsufficientPool: u64 = 17;
const EInvalidCardParams: u64 = 18;
const EOverflow: u64 = 19;
const EPolicyClosed: u64 = 20;

/// 1_000_000 micro-USD == $1.00.
const MICRO_USD_PER_USD: u64 = 1_000_000;

const MAX_U64: u64 = 18_446_744_073_709_551_615;

// ─── State ──────────────────────────────────────────────────────────

/// Shared policy holding the IKA `DWalletCap`.
public struct X402DWalletPolicy has key {
    id: UID,
    /// `none` after the owner withdraws the cap (policy is then closed).
    dwallet_cap: Option<DWalletCap>,
    /// True once the owner has withdrawn the cap. Agent spends are then
    /// permanently disabled. (Tests build a cap-less policy with this
    /// flag false, since real IKA exposes no test `DWalletCap`.)
    closed: bool,
    owner_cap_id: ID,
    /// IKA signature algorithm for approvals (e.g. 0 = ECDSA secp256k1).
    signature_algorithm: u32,
    /// IKA hash scheme for approvals (e.g. 0 = KECCAK256).
    hash_scheme: u32,
    /// Owner-set ceiling on the sum of unused live card budgets (micro-USD).
    pool_limit_micro_usd: u64,
    /// Sum of card budgets still charged to the pool: unused budget of
    /// live cards plus all $ already spent through cards (spent $
    /// never returns to the pool).
    allocated_micro_usd: u64,
    /// Lifetime $ approved through agent cards.
    total_spent_micro_usd: u64,
    next_card_id: u64,
    paused: bool,
    cards: Table<u64, AgentCard>,
}

/// Owner authority. Held by the human passkey owner.
public struct X402PolicyOwnerCap has key, store {
    id: UID,
    policy_id: ID,
}

/// One-shot owner co-approval parked on a card for exactly one spend.
public struct PendingStepUp has store, drop {
    amount_micro_usd: u64,
    origin: vector<u8>,
    message_hash: vector<u8>,
}

/// Ephemeral $-capped delegation to one agent palias address.
public struct AgentCard has store {
    card_id: u64,
    delegate: address,
    max_per_tx_micro_usd: u64,
    budget_micro_usd: u64,
    spent_micro_usd: u64,
    step_up_threshold_micro_usd: u64,
    expires_at_ms: u64,
    allowed_origins: vector<vector<u8>>,
    active: bool,
    reclaimed: bool,
    pending_step_up: Option<PendingStepUp>,
}

// ─── Events ─────────────────────────────────────────────────────────

public struct PolicyCreated has copy, drop {
    policy_id: ID,
    owner_cap_id: ID,
    signature_algorithm: u32,
    hash_scheme: u32,
    pool_limit_micro_usd: u64,
}

public struct PoolLimitChanged has copy, drop {
    policy_id: ID,
    pool_limit_micro_usd: u64,
}

public struct AgentCardMinted has copy, drop {
    policy_id: ID,
    card_id: u64,
    delegate: address,
    max_per_tx_micro_usd: u64,
    budget_micro_usd: u64,
    step_up_threshold_micro_usd: u64,
    expires_at_ms: u64,
    allowed_origins: vector<vector<u8>>,
}

public struct AgentCardRevoked has copy, drop {
    policy_id: ID,
    card_id: u64,
    delegate: address,
}

public struct StepUpIssued has copy, drop {
    policy_id: ID,
    card_id: u64,
    amount_micro_usd: u64,
    origin: vector<u8>,
    message_hash: vector<u8>,
}

public struct X402SpendApproved has copy, drop {
    policy_id: ID,
    card_id: u64,
    delegate: address,
    origin: vector<u8>,
    amount_micro_usd: u64,
    message: vector<u8>,
    message_hash: vector<u8>,
    stepped_up: bool,
    card_spent_micro_usd: u64,
    card_remaining_micro_usd: u64,
    timestamp_ms: u64,
}

public struct AgentCardReclaimed has copy, drop {
    policy_id: ID,
    card_id: u64,
    delegate: address,
    reclaimed_micro_usd: u64,
    expired: bool,
    by: address,
}

public struct PolicyPausedSet has copy, drop {
    policy_id: ID,
    paused: bool,
}

public struct DWalletCapWithdrawn has copy, drop {
    policy_id: ID,
    dwallet_cap_id: ID,
}

// ─── Create ─────────────────────────────────────────────────────────

/// Take custody of `dwallet_cap` in a new shared `X402DWalletPolicy`.
/// `pool_limit_micro_usd` caps the sum of unused live card budgets (e.g.
/// 5_000_000 == $5.00). Returns the owner cap so the caller decides
/// custody inside the same PTB.
public fun create_policy(
    dwallet_cap: DWalletCap,
    signature_algorithm: u32,
    hash_scheme: u32,
    pool_limit_micro_usd: u64,
    ctx: &mut TxContext,
): X402PolicyOwnerCap {
    new_policy(
        option::some(dwallet_cap),
        signature_algorithm,
        hash_scheme,
        pool_limit_micro_usd,
        ctx,
    )
}

fun new_policy(
    dwallet_cap: Option<DWalletCap>,
    signature_algorithm: u32,
    hash_scheme: u32,
    pool_limit_micro_usd: u64,
    ctx: &mut TxContext,
): X402PolicyOwnerCap {
    let uid = object::new(ctx);
    let policy_id = uid.to_inner();
    let owner_cap = X402PolicyOwnerCap { id: object::new(ctx), policy_id };
    let owner_cap_id = object::id(&owner_cap);

    let policy = X402DWalletPolicy {
        id: uid,
        dwallet_cap,
        closed: false,
        owner_cap_id,
        signature_algorithm,
        hash_scheme,
        pool_limit_micro_usd,
        allocated_micro_usd: 0,
        total_spent_micro_usd: 0,
        next_card_id: 0,
        paused: false,
        cards: table::new(ctx),
    };

    event::emit(PolicyCreated {
        policy_id,
        owner_cap_id,
        signature_algorithm,
        hash_scheme,
        pool_limit_micro_usd,
    });

    transfer::share_object(policy);
    owner_cap
}

// ─── Owner administration ───────────────────────────────────────────

fun assert_owner(policy: &X402DWalletPolicy, owner_cap: &X402PolicyOwnerCap) {
    assert!(owner_cap.policy_id == policy.id.to_inner(), ENotOwner);
    assert!(policy.owner_cap_id == object::id(owner_cap), ENotOwner);
}

fun borrow_card_mut(policy: &mut X402DWalletPolicy, card_id: u64): &mut AgentCard {
    assert!(policy.cards.contains(card_id), ECardNotFound);
    policy.cards.borrow_mut(card_id)
}

/// Change the policy-wide $ pool ceiling.
public fun set_pool_limit(
    policy: &mut X402DWalletPolicy,
    owner_cap: &X402PolicyOwnerCap,
    pool_limit_micro_usd: u64,
) {
    assert_owner(policy, owner_cap);
    policy.pool_limit_micro_usd = pool_limit_micro_usd;
    event::emit(PoolLimitChanged { policy_id: policy.id.to_inner(), pool_limit_micro_usd });
}

/// Mint an ephemeral $-capped agent card for `delegate`. The card's
/// budget is reserved from the policy pool. Returns the new card id.
public fun mint_agent_card(
    policy: &mut X402DWalletPolicy,
    owner_cap: &X402PolicyOwnerCap,
    delegate: address,
    max_per_tx_micro_usd: u64,
    budget_micro_usd: u64,
    step_up_threshold_micro_usd: u64,
    expires_at_ms: u64,
    allowed_origins: vector<vector<u8>>,
    clock: &Clock,
): u64 {
    assert_owner(policy, owner_cap);
    assert!(!policy.closed, EPolicyClosed);
    assert!(budget_micro_usd > 0, EInvalidCardParams);
    assert!(max_per_tx_micro_usd > 0, EInvalidCardParams);
    assert!(max_per_tx_micro_usd <= budget_micro_usd, EInvalidCardParams);
    assert!(expires_at_ms > clock.timestamp_ms(), EInvalidCardParams);

    // Reserve from the pool: allocated + budget <= pool_limit.
    assert!(policy.allocated_micro_usd <= policy.pool_limit_micro_usd, EInsufficientPool);
    assert!(
        budget_micro_usd <= policy.pool_limit_micro_usd - policy.allocated_micro_usd,
        EInsufficientPool,
    );
    policy.allocated_micro_usd = policy.allocated_micro_usd + budget_micro_usd;

    let card_id = policy.next_card_id;
    policy.next_card_id = card_id + 1;

    policy.cards.add(card_id, AgentCard {
        card_id,
        delegate,
        max_per_tx_micro_usd,
        budget_micro_usd,
        spent_micro_usd: 0,
        step_up_threshold_micro_usd,
        expires_at_ms,
        allowed_origins,
        active: true,
        reclaimed: false,
        pending_step_up: option::none(),
    });

    event::emit(AgentCardMinted {
        policy_id: policy.id.to_inner(),
        card_id,
        delegate,
        max_per_tx_micro_usd,
        budget_micro_usd,
        step_up_threshold_micro_usd,
        expires_at_ms,
        allowed_origins,
    });

    card_id
}

/// Instantly deactivate a card. Its unused budget stays reserved until
/// the owner calls `owner_reclaim_card` (or anyone reclaims after expiry).
public fun revoke_agent_card(
    policy: &mut X402DWalletPolicy,
    owner_cap: &X402PolicyOwnerCap,
    card_id: u64,
) {
    assert_owner(policy, owner_cap);
    let policy_id = policy.id.to_inner();
    let card = borrow_card_mut(policy, card_id);
    card.active = false;
    card.pending_step_up = option::none();
    event::emit(AgentCardRevoked { policy_id, card_id, delegate: card.delegate });
}

/// Owner reclaims a card's unused $ budget back to the pool at any time
/// (before or after expiry). Also deactivates the card.
public fun owner_reclaim_card(
    policy: &mut X402DWalletPolicy,
    owner_cap: &X402PolicyOwnerCap,
    card_id: u64,
    ctx: &TxContext,
) {
    assert_owner(policy, owner_cap);
    reclaim_card(policy, card_id, false, ctx.sender());
}

/// Emergency stop: block (or re-enable) every agent-card spend.
public fun set_paused(
    policy: &mut X402DWalletPolicy,
    owner_cap: &X402PolicyOwnerCap,
    paused: bool,
) {
    assert_owner(policy, owner_cap);
    // A policy whose cap was withdrawn is closed for good.
    assert!(!policy.closed, ECapWithdrawn);
    policy.paused = paused;
    event::emit(PolicyPausedSet { policy_id: policy.id.to_inner(), paused });
}

/// Park a one-shot step-up approval on `card_id` for exactly one spend:
/// (`amount_micro_usd`, `origin`, sha2-256(`message`)). Replaces any
/// earlier unused step-up on that card. The owner (passkey) signs this tx.
public fun approve_step_up(
    policy: &mut X402DWalletPolicy,
    owner_cap: &X402PolicyOwnerCap,
    card_id: u64,
    amount_micro_usd: u64,
    origin: vector<u8>,
    message: vector<u8>,
) {
    assert_owner(policy, owner_cap);
    let policy_id = policy.id.to_inner();
    let message_hash = hash::sha2_256(message);
    let card = borrow_card_mut(policy, card_id);
    card.pending_step_up = option::some(PendingStepUp {
        amount_micro_usd,
        origin,
        message_hash,
    });
    event::emit(StepUpIssued { policy_id, card_id, amount_micro_usd, origin, message_hash });
}

/// Owner pulls the `DWalletCap` back out — ultimate custody. Closes the
/// policy permanently for agent spends (the owner can wrap the cap in a
/// fresh policy afterwards).
public fun withdraw_dwallet_cap(
    policy: &mut X402DWalletPolicy,
    owner_cap: &X402PolicyOwnerCap,
): DWalletCap {
    assert_owner(policy, owner_cap);
    assert!(!policy.closed && policy.dwallet_cap.is_some(), ECapWithdrawn);
    policy.closed = true;
    policy.paused = true;
    let cap = policy.dwallet_cap.extract();
    event::emit(DWalletCapWithdrawn {
        policy_id: policy.id.to_inner(),
        dwallet_cap_id: object::id(&cap),
    });
    cap
}

/// Owner signs directly with the held cap, bypassing agent cards (but not
/// a withdrawn cap). Mirrors `dwallet_subname_policy::owner_approve`.
public fun owner_approve(
    policy: &X402DWalletPolicy,
    owner_cap: &X402PolicyOwnerCap,
    coordinator: &mut DWalletCoordinator,
    message: vector<u8>,
): MessageApproval {
    assert_owner(policy, owner_cap);
    assert!(!policy.closed && policy.dwallet_cap.is_some(), ECapWithdrawn);
    coordinator::approve_message(
        coordinator,
        policy.dwallet_cap.borrow(),
        policy.signature_algorithm,
        policy.hash_scheme,
        message,
    )
}

// ─── Agent spend path ───────────────────────────────────────────────

/// Agent spend. Autonomous when
/// `amount_micro_usd <= card.step_up_threshold_micro_usd`; above that it
/// succeeds only if the owner parked a matching one-shot step-up on the
/// card, which is consumed here.
public fun approve_x402_spend(
    policy: &mut X402DWalletPolicy,
    coordinator: &mut DWalletCoordinator,
    card_id: u64,
    origin: vector<u8>,
    amount_micro_usd: u64,
    message: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
): MessageApproval {
    enforce_and_record(
        policy, card_id, &origin, amount_micro_usd, &message, clock, ctx,
    );
    coordinator::approve_message(
        coordinator,
        policy.dwallet_cap.borrow(),
        policy.signature_algorithm,
        policy.hash_scheme,
        message,
    )
}

/// All card checks + accounting. Aborts leave state unchanged.
fun enforce_and_record(
    policy: &mut X402DWalletPolicy,
    card_id: u64,
    origin: &vector<u8>,
    amount_micro_usd: u64,
    message: &vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert!(!policy.closed, ECapWithdrawn);
    assert!(!policy.paused, EPolicyPaused);
    assert!(policy.cards.contains(card_id), ECardNotFound);

    let now = clock.timestamp_ms();
    let sender = ctx.sender();
    let policy_id = policy.id.to_inner();
    let message_hash = hash::sha2_256(*message);

    let card = policy.cards.borrow_mut(card_id);
    assert!(card.delegate == sender, ENotDelegate);
    assert!(card.active && !card.reclaimed, ECardInactive);
    assert!(now < card.expires_at_ms, ECardExpired);
    if (!card.allowed_origins.is_empty()) {
        assert!(card.allowed_origins.contains(origin), EOriginNotAllowed);
    };
    assert!(amount_micro_usd > 0, EZeroAmount);
    assert!(amount_micro_usd <= card.max_per_tx_micro_usd, EOverPerTxCap);
    assert!(card.spent_micro_usd <= card.budget_micro_usd, EOverBudget);
    assert!(
        amount_micro_usd <= card.budget_micro_usd - card.spent_micro_usd,
        EOverBudget,
    );

    let mut stepped_up = false;
    if (amount_micro_usd > card.step_up_threshold_micro_usd) {
        assert!(card.pending_step_up.is_some(), EStepUpRequired);
        let p = card.pending_step_up.borrow();
        assert!(p.amount_micro_usd == amount_micro_usd, EStepUpMismatch);
        assert!(&p.origin == origin, EStepUpMismatch);
        assert!(p.message_hash == message_hash, EStepUpMismatch);
        card.pending_step_up = option::none();
        stepped_up = true;
    };

    card.spent_micro_usd = card.spent_micro_usd + amount_micro_usd;
    let spent_after = card.spent_micro_usd;
    let remaining = card.budget_micro_usd - spent_after;
    let delegate = card.delegate;

    // Spent $ stays charged against the policy pool for the policy's
    // lifetime, so `pool_limit_micro_usd` is a lifetime ceiling on agent
    // card issuance + spend, not just a concurrent one.
    assert!(policy.total_spent_micro_usd <= MAX_U64 - amount_micro_usd, EOverflow);
    policy.total_spent_micro_usd = policy.total_spent_micro_usd + amount_micro_usd;

    event::emit(X402SpendApproved {
        policy_id,
        card_id,
        delegate,
        origin: *origin,
        amount_micro_usd,
        message: *message,
        message_hash,
        stepped_up,
        card_spent_micro_usd: spent_after,
        card_remaining_micro_usd: remaining,
        timestamp_ms: now,
    });
}

// ─── Reclamation ────────────────────────────────────────────────────

/// Permissionless: once the card has expired, anyone can return its
/// unused $ budget to the policy pool.
public fun reclaim_expired_card(
    policy: &mut X402DWalletPolicy,
    card_id: u64,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert!(policy.cards.contains(card_id), ECardNotFound);
    assert!(clock.timestamp_ms() >= policy.cards.borrow(card_id).expires_at_ms, ECardNotExpired);
    reclaim_card(policy, card_id, true, ctx.sender());
}

fun reclaim_card(
    policy: &mut X402DWalletPolicy,
    card_id: u64,
    expired: bool,
    by: address,
) {
    let policy_id = policy.id.to_inner();
    let card = borrow_card_mut(policy, card_id);
    assert!(!card.reclaimed, EAlreadyReclaimed);
    let unused = card.budget_micro_usd - card.spent_micro_usd;
    card.reclaimed = true;
    card.active = false;
    card.pending_step_up = option::none();
    let delegate = card.delegate;

    policy.allocated_micro_usd = policy.allocated_micro_usd - unused;

    event::emit(AgentCardReclaimed {
        policy_id,
        card_id,
        delegate,
        reclaimed_micro_usd: unused,
        expired,
        by,
    });
}

// ─── Views ──────────────────────────────────────────────────────────

public fun micro_usd_per_usd(): u64 { MICRO_USD_PER_USD }
public fun policy_id(p: &X402DWalletPolicy): ID { p.id.to_inner() }
public fun owner_cap_id(p: &X402DWalletPolicy): ID { p.owner_cap_id }
public fun owner_cap_policy_id(c: &X402PolicyOwnerCap): ID { c.policy_id }
public fun has_dwallet_cap(p: &X402DWalletPolicy): bool { p.dwallet_cap.is_some() }
public fun is_closed(p: &X402DWalletPolicy): bool { p.closed }
public fun is_paused(p: &X402DWalletPolicy): bool { p.paused }
public fun pool_limit_micro_usd(p: &X402DWalletPolicy): u64 { p.pool_limit_micro_usd }
public fun allocated_micro_usd(p: &X402DWalletPolicy): u64 { p.allocated_micro_usd }
public fun available_pool_micro_usd(p: &X402DWalletPolicy): u64 {
    if (p.allocated_micro_usd >= p.pool_limit_micro_usd) 0
    else p.pool_limit_micro_usd - p.allocated_micro_usd
}
public fun total_spent_micro_usd(p: &X402DWalletPolicy): u64 { p.total_spent_micro_usd }
public fun next_card_id(p: &X402DWalletPolicy): u64 { p.next_card_id }
public fun has_card(p: &X402DWalletPolicy, card_id: u64): bool { p.cards.contains(card_id) }

fun card(p: &X402DWalletPolicy, card_id: u64): &AgentCard {
    assert!(p.cards.contains(card_id), ECardNotFound);
    p.cards.borrow(card_id)
}

public fun card_delegate(p: &X402DWalletPolicy, card_id: u64): address { card(p, card_id).delegate }
public fun card_budget_micro_usd(p: &X402DWalletPolicy, card_id: u64): u64 { card(p, card_id).budget_micro_usd }
public fun card_spent_micro_usd(p: &X402DWalletPolicy, card_id: u64): u64 { card(p, card_id).spent_micro_usd }
public fun card_remaining_micro_usd(p: &X402DWalletPolicy, card_id: u64): u64 {
    let c = card(p, card_id);
    c.budget_micro_usd - c.spent_micro_usd
}
public fun card_max_per_tx_micro_usd(p: &X402DWalletPolicy, card_id: u64): u64 { card(p, card_id).max_per_tx_micro_usd }
public fun card_step_up_threshold_micro_usd(p: &X402DWalletPolicy, card_id: u64): u64 { card(p, card_id).step_up_threshold_micro_usd }
public fun card_expires_at_ms(p: &X402DWalletPolicy, card_id: u64): u64 { card(p, card_id).expires_at_ms }
public fun card_is_active(p: &X402DWalletPolicy, card_id: u64): bool {
    let c = card(p, card_id);
    c.active && !c.reclaimed
}
public fun card_is_reclaimed(p: &X402DWalletPolicy, card_id: u64): bool { card(p, card_id).reclaimed }
public fun card_has_pending_step_up(p: &X402DWalletPolicy, card_id: u64): bool {
    card(p, card_id).pending_step_up.is_some()
}
public fun card_allows_origin(p: &X402DWalletPolicy, card_id: u64, origin: vector<u8>): bool {
    let c = card(p, card_id);
    c.allowed_origins.is_empty() || c.allowed_origins.contains(&origin)
}

// ─── Test-only ──────────────────────────────────────────────────────
//
// The real IKA `mainnet-v1.1.8` source ships no test constructors for
// `DWalletCap` / `DWalletCoordinator`, and `approve_message` needs a live
// dWallet registered in the coordinator. Tests therefore build a cap-less
// (but open) policy and drive the exact same `enforce_and_record` path the
// public entry point uses. The IKA call itself is type-checked by
// `sui move build` against the real IKA source.

#[test_only]
public fun create_policy_without_cap_for_testing(
    pool_limit_micro_usd: u64,
    ctx: &mut TxContext,
): X402PolicyOwnerCap {
    new_policy(option::none(), 0, 0, pool_limit_micro_usd, ctx)
}

#[test_only]
public fun approve_x402_spend_for_testing(
    policy: &mut X402DWalletPolicy,
    card_id: u64,
    origin: vector<u8>,
    amount_micro_usd: u64,
    message: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    enforce_and_record(policy, card_id, &origin, amount_micro_usd, &message, clock, ctx);
}

#[test_only] public fun err_not_owner(): u64 { ENotOwner }
#[test_only] public fun err_not_delegate(): u64 { ENotDelegate }
#[test_only] public fun err_card_not_found(): u64 { ECardNotFound }
#[test_only] public fun err_card_inactive(): u64 { ECardInactive }
#[test_only] public fun err_card_expired(): u64 { ECardExpired }
#[test_only] public fun err_card_not_expired(): u64 { ECardNotExpired }
#[test_only] public fun err_already_reclaimed(): u64 { EAlreadyReclaimed }
#[test_only] public fun err_origin_not_allowed(): u64 { EOriginNotAllowed }
#[test_only] public fun err_zero_amount(): u64 { EZeroAmount }
#[test_only] public fun err_over_per_tx_cap(): u64 { EOverPerTxCap }
#[test_only] public fun err_over_budget(): u64 { EOverBudget }
#[test_only] public fun err_step_up_required(): u64 { EStepUpRequired }
#[test_only] public fun err_step_up_mismatch(): u64 { EStepUpMismatch }
#[test_only] public fun err_policy_paused(): u64 { EPolicyPaused }
#[test_only] public fun err_insufficient_pool(): u64 { EInsufficientPool }
#[test_only] public fun err_invalid_card_params(): u64 { EInvalidCardParams }
