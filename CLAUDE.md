# CLAUDE.md — Passki (passki.xyz)

## Rule Zero: How We Build
Every rule here is yes/no. A rule that needs "unless" or "use judgment" gets rewritten or deleted, because nuance leads to slop.

1. **Prove it, don't claim it.** Every change ships with a test that failed first and passes now. Then it gets seen working for real: build, deploy, and a live check (curl or browser).
2. **Corrections become checks, not longer prompts.** When the same mistake happens twice, add a test or lint rule that turns the build red.
3. **Loops need a score.** Never retry without a pass/fail measure.
4. **The easy path is the only path.** There is one obvious place and one way for each thing. Never add a second way.
5. **Every intervention is a missing tool.** When the user has to step in, build the tool, context or check that makes it unnecessary next time.
6. **Irreversible means the user signs off.** Mainnet publishes, moving funds, deletes and pushes need a yes first. Everything else: decide, do it, report.
7. **Plain commit messages.** Say what changed and why, in plain English. No Pokémon names, levels or "evolved".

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

## Working here
- Grok works in this repo and deploys the same Worker. Run `git fetch` and read arbuthnot-eth/agent-handoff#1 before starting and before deploying.
- Deploy only from a clean checkout whose HEAD equals `origin/master` after `git fetch`. If #1 shows an open LOCK on this repo, do not deploy. Otherwise post LOCK before deploying and DONE after.
- The deploy command is `bun run build && npx wrangler deploy`. Never `bun run deploy` (it updates dependencies first).
- After every deploy, check the live site before saying it works.
- Bugs: write a failing test first, then fix it until the test passes.

## Network calls
- New code uses `SuiGrpcClient` (gRPC-Web) in the browser. Workers send that same gRPC-Web over `fetch()` with `cf: { grpcWeb: "convert" }` so Cloudflare upgrades the hop to native HTTP/2 gRPC, and fall back to gRPC-Web passthrough. GraphQL stays available for read-only Worker queries.
- Do not remove the existing JSON-RPC code (`raceJsonRpc`, `sui-jsonrpc-shim.ts`, `client/ika.ts`). Public Sui JSON-RPC is shut down; the shim answers those calls.

## DeepBook v3 — BalanceManager Black Hole
- **NEVER create an owned BalanceManager.** Owned BMs become deposit black holes — funds go in, can't come out.
- BMs MUST be shared objects. Deposit AND place orders in the SAME transaction.
- If an owned BM already exists with funds: `withdraw_all` first (Step 0).
- Never leave a deposit in a BM without immediately using it in the same PTB.
- `swap_exact_quantity` abort code 12 = insufficient pool liquidity, NOT a BM issue.

## Words customers see
- "stables", "cache" (fund storage), "MINT" (never "register"), "encrypt/decrypt", "Sibyl".
- Addresses are chain@name: `sol@ultron`, `eth@brando`.
