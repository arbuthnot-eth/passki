# Passkey-signed spend mandates

A human approves a budget for their agent with Sign in with Passki (the same login as /me, including WaaP with X). The login nonce is bound to that mandate and action, and each login is accepted once. The mandate says how much the agent can spend, who it can pay, which Passki route categories it may use, and when the budget expires. The owner can revoke it at any time.

This is the Passki form of an AP2 intent mandate: the human signs with a passkey, the agent still signs payments with ML-DSA-65, and Passki enforces the budget on its own paid paths.

## Mandate format (`passki-spend-mandate/v1`)

Canonical JSON, keys sorted:

| Field | Meaning |
| --- | --- |
| `ownerPalias` | Human owner, e.g. `brando.passki.eth` |
| `agentPalias` | Agent, e.g. `juno-agent.passki.eth` |
| `agentKeyId` | Agent ML-DSA-65 Sui address (`0x` + 64 hex) |
| `asset` | `USDC` or `SUI` |
| `dailyCap` / `totalCap` | Positive integer base units (USDC: 6 decimals; SUI: MIST) |
| `allowedPayees` | Paliases or `0x` addresses |
| `allowedCategories` | `ai`, `search`, `license`, `call`, `inbox` |
| `expiresAt` | ISO-8601 expiry |
| `nonce` | Single-use 16–64 lowercase letters or digits |

The owner proves the name with a Sign in with Passki login whose nonce is `m1c` plus the mandate hash (hex). Revoke uses `m1r` plus the revoke binding hash; SuiPay grant link and unlink use `m1g` and `m1u`. A raw WebAuthn assertion is not accepted, because a mandate passkey was previously trusted on first use without checking that the signer owned the name.

## HTTP

- `POST /api/mandates/challenge` — normalize a draft and return the challenge
- `POST /api/mandates` — create (`mandate` + `login` `{ message, signature }`)
- `GET /api/mandates/owner/:owner` — list mandates and spend vs cap
- `GET /api/mandates/agent/:agent` — the agent's current mandate
- `POST /api/mandates/check` — dry-run a spend
- `POST /api/mandates/:id/revoke` — owner revoke with a bound Sign in with Passki `login`
- Page: [`/mandates`](https://passki.xyz/mandates)

Storage reuses the existing `PASSKI_X402_HUB` Durable Object, keyed by owner palias (`mandate:<owner>`), plus a `mandate-index` instance from agent palias to owner.

When a signed agent pays a Passki license, paid AI route, callable name, or inbox postage, Passki checks the active mandate. Over-cap, off-list payee, wrong category, expiry, or revocation returns **403** with a `reason`.

## On-chain (`passki_alias::agent_vault`)

The existing vault already enforces per-tx cap, rolling window, expiry, payee allowlist, and revocation. This change adds a lifetime `total_cap`, a bound mandate hash, and an optional category allowlist (`bind_mandate`, `spend_in_category`).

`passki_alias` is **not published** on Sui mainnet. Do not publish from this PR. After review, publish with:

```sh
cd contracts/passki-alias && sui client publish --gas-budget 200000000
```

Then set `PASSKI_ALIAS_MAINNET_PACKAGE` in `src/agent-vault.ts`.

## Agent CLI

```sh
passki-agent mandate show juno-agent
passki-agent mandate check juno-agent --amount 4000 --payee brando.passki.eth --category ai --asset USDC
passki-agent pay juno-agent https://passki.xyz/api/license/brando/ep-1-notes
```

`pay` / `fetch` / `inbox-pay` refuse to pay when a mandate exists and the spend is outside it.
