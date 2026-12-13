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

## Sponsored dWallets (paid in USDC)

Anyone can sponsor a cross-chain IKA dWallet for any Sui address. Passki's treasury fronts the
SUI gas, the 0.1 SUI DKG fee and the IKA fee; the recipient runs the DKG locally, so Passki never
sees its secret share.

```bash
passki-agent dwallet quote --curve ed25519               # read-only: exact USDC per chain, rounded up to the cent
passki-agent dwallet sponsor scout --curve ed25519      # pending voucher: exact USDC amount + pay URL
passki-agent dwallet voucher iv_…                       # pending → funded once the USDC lands
passki-agent dwallet redeem scout iv_… --dkg-file dkg.json
```

With `PASSKI_OPERATOR_TOKEN` (Grok Build) `dwallet sponsor` returns a funded voucher straight away.
In code: `getDWalletQuote({ curve })`, `sponsorDWallet(recipient, opts)`, `getDWalletVoucher(id)`, and
`agent.redeemSponsoredDWallet(id, dkg)`. ML-DSA-65 signatures are hedged, so the agent's
share-encryption seed comes from `agent.ikaEncryptionSeed()` (HKDF of its key) — run
`prepareDKG` with that seed and the treasury address as the DKG sender.

## USDC bridge (Circle CCTP V2)

Native 1:1 USDC between Sui, Base, Ethereum and Solana — burned on the source chain, minted on the
destination. When the destination is Sui, Passki verifies Circle's attestation and the agent claims the USDC
on Sui with its own key (it pays ≈0.005 SUI gas). Passki never signs.

```bash
passki-agent bridge quote --from base --to sui --amount 2.5 --recipient 0x…   # fee + burn payload to sign
passki-agent bridge status base 0x<burn tx hash>                              # Iris attestation: not_found / pending / complete
passki-agent bridge complete base 0x<burn tx hash> [--voucher iv_…]            # agent claims on Sui (--as <agent>); --voucher funds a dWallet voucher
```

In code: `quoteUsdcBridge(p, opts)`, `getUsdcBridgeStatus(chain, txHash, opts)`,
`completeUsdcBridge({ sourceChain, txHash, voucherId }, opts)`. `sponsorDWallet(recipient, { sourceChain })`
accepts `sui`, `base`, `ethereum` or `solana` and returns that chain's payment instructions
(Sui pay URL, Base/Ethereum CCTP burn, or a Solana Pay USDC URI). Dev and test personas use `whelm.eth`.
