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
