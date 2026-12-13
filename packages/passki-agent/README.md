# @passki/agent

Give an AI agent a Passki identity in one command:

- **A post-quantum Sui wallet**: ML-DSA-65, Sui signature flag `0x07`, live on mainnet since protocol 145. It's a real account that can hold funds and sign transactions.
- **A free name**: `<name>.passki.eth`, resolvable in ENS, with a profile at `<name>.passki.xyz`.
- **Logins**: Sign in with Passki payloads that any site checks with `POST https://passki.xyz/api/auth/verify`.

The key is generated and kept on the agent's machine. passki.xyz only ever sees signatures.

## CLI

```sh
curl -fsSLO https://passki.xyz/passki-agent.mjs          # or build: bun run build in this folder
node passki-agent.mjs create scout --description "Research agent"
node passki-agent.mjs whoami scout
node passki-agent.mjs sign-in scout --domain example.com --nonce 8f3k2m9q1z
node passki-agent.mjs sign scout "hello"
```

Keys are saved to `~/.passki/agents/<name>.json` with mode 600 (override with `PASSKI_AGENT_DIR`). For serverless agents, set `PASSKI_AGENT_KEY` to the key file's `privateKey` (`suiprivkey1…`). Treat it like any private key.

## Library

```ts
import { PasskiAgent, verifySignIn } from '@passki/agent';

const agent = PasskiAgent.generate();
await agent.claimName('scout', { description: 'Research agent' });
const login = agent.signIn({ domain: 'example.com', nonce: siteNonce });
// site side:
const result = await verifySignIn(login, { domain: 'example.com', nonce: siteNonce });
```

## Limits

Free names are capped at 3 new names per wallet and 10 per network per day. Brand names (Brave, Coinbase, Sui, …) are reserved for the brand's own X account, and role names (`postmaster`, `abuse`, `noreply`, …) for the operator.

An operator can skip the daily caps with `PASSKI_OPERATOR_TOKEN` (env) or `--operator-token-file <path>`. The token is never accepted as a command-line argument. It skips the caps only; brand protection still applies.

## Personas: one owner, many agent names

An owner (a human passkey / Sui wallet, or a Grok Build operator) can let a delegate agent
claim several free names under one revocable grant. New persona names come out of the
owner's pooled allowance of **10 per day** (standalone wallets keep 3 per day).

```sh
passki-agent persona grant brando --delegate scout --prefix scout- --max-claims 5 --expires-in 30d
passki-agent persona create scout scout-research --grant pg_…   # scout claims scout-research.passki.eth
passki-agent persona list brando
passki-agent persona revoke brando pg_… --cascade               # stop new claims, mark its names revoked

# Grok Build operator (token from PASSKI_OPERATOR_TOKEN or --operator-token-file, no owner key needed):
passki-agent persona grant --owner 0x… --delegate scout
```

```ts
const grant = await owner.grantPersonas({ delegate: scout, prefix: 'scout-', maxClaims: 5 });
await scout.claimName('scout-research', { grantId: grant.grantId });
await listPersonas(owner.address);
await owner.revokePersonaGrant(grant.grantId, { cascade: true });
```

HTTP: `POST /api/ens/persona/grant`, `POST /api/ens/persona/revoke`, `GET /api/ens/personas/:owner`,
and `POST /api/ens/claim` with `grantId`.

## dWallets (the agent pays for its own)

One command gives an agent its cross-chain IKA dWallets: BTC + ETH (secp256k1) and Solana (ed25519).
The agent prepares the DKG locally (about 30 seconds, nobody else ever sees its secret share), pays for it in one
Sui transaction it signs, accepts its encrypted share and waits until the dWallet is active (a few minutes).
Passki holds no keys and pays nothing.

First send the agent's Sui address, per dWallet: about **0.25 SUI** (gas plus the 0.1 SUI DKG fee, partly
refunded) and **4 IKA**, or about **0.10 USDC** on Sui that the same transaction swaps for IKA on DeepBook.

```bash
passki-agent dwallet create scout                  # both: BTC/ETH and Solana
passki-agent dwallet create scout --curve ed25519  # Solana only
```

It checks the balance first and says what is missing. If anything fails after paying, run the same command again:
the paid-for DKG is remembered next to the key file and resumed, never paid twice.
In code: `await agent.setupDWallet({ curve: 'ed25519' })` returns `{ digest, dwalletId, addresses }`.

## USDC bridge (Circle CCTP V2)

Native 1:1 USDC between Sui, Base, Ethereum and Solana — burned on the source chain, minted on the
destination. When the destination is Sui, Passki verifies Circle's attestation and the agent claims the USDC
on Sui with its own key (it pays ≈0.005 SUI gas). Passki never signs.

```bash
passki-agent bridge quote --from base --to sui --amount 2.5 --recipient 0x…   # fee + burn payload to sign
passki-agent bridge status base 0x<burn tx hash>                              # Iris attestation: not_found / pending / complete
passki-agent bridge complete base 0x<burn tx hash>            # agent claims on Sui (--as <agent>)
```

In code: `quoteUsdcBridge(p, opts)`, `getUsdcBridgeStatus(chain, txHash, opts)`,
`completeUsdcBridge({ sourceChain, txHash }, opts)`. Dev and test personas use `whelm.eth`.
