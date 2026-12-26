# Passkey-First Sign-In Screen

**Update 2026-12-26 (Brandon):** Google and "More" are replaced by one dropdown with all six free WaaP logins (Google, X and GitHub first). The squid logo heads the signed-out panel and sets its colors. Passkey is still the primary button.

**Status:** approved 2026-12-12 · supersedes `2026-04-20-passki-ski-pass-modal-design.md` (swipe deck — dropped)

## Why
passki's bet: passkeys will outnumber usernames, passwords and email accounts. The
landing page already says "a wallet that lives in your passkey", but the sign-in
screen buries Passkey two taps deep under "Manual". Long-term users include people
with very limited tech (e.g. incarcerated, acting through an agent + trusted person);
passkeys are the only method that is keyless, phishing-resistant and fits the
trusted-co-signer model.

## Evidence
- passki's own data: no sign-in method telemetry exists; the on-chain SUIAMI roster
  has 6 accounts (mostly the founder) — too small to decide on.
- FIDO Passkey Index 2026: ~36% of consumer sign-ins use passkeys (≈26% in 2025).
- Social logins: Google ≈75–90% of social sign-ins (Okta, Descope); Apple a distant
  second; X / Discord / GitHub niche.

## Goals
- Passkey = one tap, primary button.
- Google = one tap, secondary.
- Everything else (X, Discord, GitHub, Email, Phone) behind "More".
- Existing wallets: one row; detected wallets shown inline as icons.
- Import key: small text link labelled advanced.
- Fix layout bugs: footer overlapping Wallet row; duplicate "New Passki" + green circle.
- Count method choices anonymously (aggregate counters only, no address/IP) so the
  next redesign uses passki's own numbers.

## Non-goals / anti-goals
- No new auth mechanism — reuse the existing Brave/Passkey PQ wallet, WaaP providers,
  wallet-standard connect, and local import paths unchanged.
- No per-user tracking. Counters only.
- Not the swipe deck.

## Approaches considered
1. **Reorder within the existing 3 categories** — cheap, but keeps every path at 2 taps.
2. **Flat ranked list (chosen)** — primary passkey, Google, More, wallet row, import link. Matches usage data; 1 tap for the two most common paths.
3. **Swipe deck (April spec)** — solves switching between saved wallets, not picking a method. Dropped.

## Design
```
PASSKI ◇ XYZ
[ 🔑 Continue with passkey ]      primary (data-new-passki-brave)
[ G  Google ]  [ More ▾ ]         data-new-passki-waap="google"; More expands X/Discord/GitHub/Email/Phone
I already have a wallet  ›        expands detected wallets (or Slush/Backpack/Suiet links)
Import a key (advanced)           data-new-passki-import
```
- Same `data-*` attributes as today so existing click handlers keep working.
- Green circle only marks the signed-in state; no duplicate "New Passki" title row.
- Counter: `POST /api/signin-stat {method}` → increments a per-day per-method count in
  an existing DO/KV; `GET` returns totals. Method is an allowlisted enum; rate-limited.

## Left to the builder
Exact spacing/typography (match existing styles.css tokens), mobile breakpoints,
where the counter lives (reuse an existing DO; no new wrangler bindings if avoidable).
