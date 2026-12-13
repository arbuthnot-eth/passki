# Private Receiving — a Fresh Address for Every Payer

**Status:** Layer 1 built and live (2026-12-12). Layer 2 (PQ stealth) is a design.
**Pitch:** Share one name. Every payer gets a different address, so nobody can link your
payments together or to your main wallet — and every address is post-quantum.

## Why
A `.passki.eth` name points at one fixed Sui address, so anyone holding the name can read
that wallet's full history. "Private alias, public utility" needs the name to stay useful
(people can pay it) without being a window into the owner's finances.

## Approaches
1. **PQ receive-address pool (recommended).** The owner's browser derives N extra Sui
   ML-DSA-65 accounts from the same passkey PRF secret (HKDF info
   `passki/sui-mldsa65/v1/receive/<i>`), and uploads only the public addresses, signed by
   the main wallet. `/api/agent/resolve/<name>?intent=pay` hands each payer the next unused
   address. Keyless, PQ, works with today's send links and fee-free USDC.
   *Trade-off:* passki's server knows which addresses belong to a name. The public and
   payers don't.
2. **Stealth addresses (EIP-5564 style, payer-derived).** Payer computes a one-time address
   from the recipient's published meta-key; server learns nothing. *Trade-offs:* needs
   additive key arithmetic, so classic secp256k1/ed25519 only — not PQ; recipient must scan
   announcements; payers must use passki-aware software. Existing pieces: `weavile-stealth-derive.ts`,
   `x402-v2-stealth.ts`.
3. **Status quo + warning.** Rejected — doesn't deliver the promise.

Chosen: **1 now**, with 2 as a later "server-blind" mode for users who prefer that trade.

## Goals
- Requires a PQ (PRF) passkey wallet. Classic P-256 wallets can't derive extra keys — the UI
  says so and offers creating a PQ wallet.
- One passkey prompt derives the whole batch (one PRF evaluation, many HKDF outputs).
- Pool of 20 by default; refill prompt when ≤ 5 unused remain.
- Resolution: `intent=pay` issues the next unused address and marks it issued; display-only
  lookups (`intent` absent) return no receive address at all — just "this name exists".
- Same payer session gets the same address for a short window (10 min, keyed by a random
  token held by the payer's browser) so retries don't burn addresses.
- Wallet shows one combined balance across main + receive addresses; per-address detail on tap.
- Spending: fee-free USDC sends straight from a receive address (derive its key on demand).
  "Consolidate" exists but warns that it links addresses publicly.
- Forgotten-wallet heir covers receive addresses (they derive from the same passkey; the heir
  plan's alias holds no caps for them — documented limitation, revisit with the heir UI).

## Non-goals / anti-goals
- No server-held keys; the server never sees PRF output or private keys.
- No address reuse across payers once issued.
- Not hiding amounts or the existence of payments — Sui is public; this unlinks, it doesn't encrypt.

## Interfaces
- Client: `deriveReceiveAddresses(prfOutput, from, count): string[]` (pure, tested with fixed PRF bytes);
  `signPoolUpload(addresses)` via the main wallet's personal-message signature.
- Server: `POST /api/receive-pool` `{ name, addresses[], timestamp, signature }` — verifies the
  signer owns the name (same check as `/api/ens/records`), stores in the `ens-subnames` DO table
  `receive_pool(name, idx, address, issued_at, session)`.
- `GET /api/agent/resolve/<label>?intent=pay&session=<token>` → `{ chains: { sui: <next unused> } }`;
  falls back to the main address only if the owner has no pool.
- `send-intent.ts` `resolveSendTarget` passes `intent=pay` and a per-tab session token.

## Open questions for the builder
- Rate-limit `intent=pay` per IP (reuse `rpcRateCheck`) so a scraper can't drain a pool.
- Whether ENS (CCIP-read) `addr(sui)` should also rotate — default: no, ENS keeps the main
  address until the owner opts in.

## As built (Layer 1)
- `src/receive-pool.ts`: derivation (`passki/sui-mldsa65/v1/receive/<i>`), the signed upload message (commits to every `index:address` via SHA-256), and choosing which addresses pay for a send (fewest addresses, never a part below the 0.01 fee-free minimum).
- `src/server/receive-pool-store.ts`: the `receive_pool` table in the `ens-registry` hub. Each address is issued once, a payer gets the same address for 10 min, and an exhausted pool reuses its least-recently-issued address, never the public main one.
- `POST /api/ens/receive-pool`: owner-only, ML-DSA (or alias) signature, ≤100 addresses per call.
- Pay surfaces that hand out pool addresses: `/api/agent/resolve/<name>?intent=pay&session=` (rate-limited, `no-store`), `/u/<name>`, `/u/<name>/<amount>`, `<name>.passki.xyz`, `/tv/<name>[/<amount>]`. In-app sends to a name pass `intent=pay` with a random per-tab session.
- Wallet: the "Private receiving" panel on the Passki PQ card turns the pool on, shows the USDC total, offers "Add 20 more" when 5 or fewer addresses are unused, and sends straight from pool addresses (all transfers built first, one passkey prompt signs every one, $0 fees).
- Why it stays private: pool addresses never receive SUI, because fee-free USDC needs none, so nothing funds two of them from a common source.

Known leaks (accepted for Layer 1):
- passki's server knows the pool.
- A send paid from several pool addresses at once can be linked by timing.
- The ENS `addr(sui)` record stays the main address.

## Layer 2: PQ stealth (server-blind), design
- The recipient publishes an **ML-KEM-768** encapsulation key as ENS text record `passki.kem`, derived from the same PRF secret with HKDF info `passki/mlkem768/v1`.
- The payer encapsulates to it, giving `(ct, ss)`. The payer sends USDC into a shared `StealthDrop` escrow object keyed by `tag = H(ss)`, and posts `ct` plus a 1-byte view tag as an event.
- The recipient scans events, decapsulates, and claims to a fresh pool address with a commit-reveal: commit `H(dest ‖ ss)`, then reveal. The reveal binds the destination, so nobody can front-run the claim.
- **Unsolved:** claims cost gas, and a pool address has no SUI. Funding it from the main wallet would link them. Acceptable answers under the First Commandment: a declared third-party paymaster, or letting the escrow pay its own claim once Sui allows paying gas from a withdrawn balance. Until one exists, Layer 2 stays a design.
