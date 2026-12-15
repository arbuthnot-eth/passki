# CLAUDE.md — .SKI Project Instructions

## Rule Zero: How We Build
Every rule here is yes/no. A rule that needs "unless" or "use judgment" gets rewritten or deleted, because nuance leads to slop.
(Source: Lauren Tan / poteto, Grok Bot at SpaceXAI, via youtube.com/watch?v=iHjiMAGdD9Y and its write-ups.)

1. **Prove it, don't claim it.** Every change ships with a test that failed first and passes now. Then it gets seen working for real: build, deploy, and a live check (curl or browser).
2. **The author never approves its own work.** A fresh reviewer, in a separate context, checks each branch before it merges.
3. **Corrections become checks, not longer prompts.** When the same mistake happens twice, add a test or lint rule that turns the build red.
4. **Loops need a score.** Never retry without a pass/fail measure.
5. **The easy path is the only path.** There is one obvious place and one way for each thing. Never add a second way.
6. **Every intervention is a missing tool.** When the user has to step in, build the tool, context or check that makes it unnecessary next time.
7. **Irreversible means the user signs off.** Mainnet publishes, moving funds, deletes and pushes need a yes first. Everything else: decide, do it, report.
8. **Plain commit messages.** Say what changed and why, in plain English. No Pokémon names, levels or "evolved".

## First Commandment: IKA-Native, Keyless Agents
- **Every wallet, agent, and cross-chain address MUST be IKA-native**
- **No private keys on Cloudflare Workers — ever.** Agents sign via IKA dWallet user shares + DWalletCap wrapper
- **No "relay-only" keys, no "gas-relay" keys, no "$5 of gas at risk" exceptions.** A private key is a private key. If you need a Worker to submit an EVM tx, the user's wallet submits it (browser-side), or an IKA dWallet signs (with re-encrypted user share, NOT a raw keypair), or a third-party paymaster handles it (declared dependency). NEVER add a `*_PRIVATE_KEY` env var to wrangler config or `.dev.vars`.
- **x402 / EVM settlement pattern:** buyer's own wallet submits the on-chain tx after signing (their gas, their tx). Worker only verifies the signed authorization and triggers downstream Sui actions. Never accepts gas, never relays.
- Cross-chain addresses (BTC, ETH, SOL) come from IKA dWallet DKG — always
- No raw keypair re-encoding as cross-chain addresses (e.g. Sui Ed25519 pubkey as Solana base58)
- brando.sui runs DKG in browser, re-encrypts user share to agent. Either brando OR agent + IKA network = valid signature
- Batch DKG provisioning for agents = "Rumble your squids"
- If a dWallet doesn't exist yet, the feature is blocked until DKG is run — no shortcuts

## Bug Reporting Protocol
When a bug is reported, don't start by trying to fix it. Instead:
1. Write a test that reproduces the bug
2. Have subagents try to fix the bug and prove it with a passing test

## Transport
- **Prefer gRPC/GraphQL in new code.** `SuiGrpcClient` (gRPC, HTTP/2 required) or `SuiGraphQLClient` (GraphQL).
- **JSON-RPC is fine in existing races.** `raceJsonRpc` (treasury-agents), `FULLNODE_URL` list (shade-executor), JSON-RPC fallback in `client/ika.ts` — all resilience, all stay. Don't rip them out. The April 2026 sunset affects Mysten's endpoint; PublicNode/BlockVision/Ankr will continue to serve JSON-RPC-compatible APIs from their own backing nodes.
- **Update 2026-04-13:** `SuiGraphQLClient.core.executeTransaction` works for tx submission — the "GraphQL is read-only" note is stale. New code doesn't need JSON-RPC for `executeTransactionBlock`.
- CF Workers/DOs can't use gRPC (no HTTP/2 bidi streaming) — use GraphQL there. Browser can use either.

## Terminology
- "cache" not "treasury/reserve/dao" for fund storage
- "stables" not "stablecoins"
- "Sibyl" never "Sybil"
- "encrypt/decrypt" verb forms, not "encrypted/encryption"
- chain@name not name@chain: sol@ultron, eth@brando
- "Rumble" = IKA DKG ceremony only, not multi-token swap routing
- "Storm" = conversation (not channel/group)
- "Thunder" = message/signal
- "SKI Pass" = access/membership proof
- "Purge" = delete-on-read (not decrypt)
- "Quest" = the act of reading/opening
- "Whelm" = relocate ENS ownership + dust ETH into an IKA dWallet (see `whelm()` in `src/ski.ts`). First use: whelm.eth. Engulf, submerge — the Phantom seed goes dormant, the dWallet takes over.

## DeepBook v3 — BalanceManager Black Hole
- **NEVER create an owned BalanceManager.** Owned BMs become deposit black holes — funds go in, can't come out.
- BMs MUST be shared objects. Deposit AND place orders in the SAME transaction.
- If an owned BM already exists with funds: `withdraw_all` first (Step 0).
- Never leave a deposit in a BM without immediately using it in the same PTB.
- `swap_exact_quantity` abort code 12 = insufficient pool liquidity, NOT a BM issue.

## Build & Deploy
```bash
bun run build && npx wrangler deploy
```
ALWAYS deploy after building. Never skip deploy. Never use `bun run deploy`.

## Stack
- `@mysten/sui` v2.13.0, `@mysten/suins` ^1.0.2
- Build: `bun build src/ski.ts --outdir public/dist --target browser`
- Cloudflare Workers + Durable Objects for server
- Two workers: `dotski` (agents/treasury) and `sui-ski` (subnames/auth)
