# AgentVault (passki_alias::agent_vault) in the Passki SDK and UI

`contracts/passki-alias/sources/agent_vault.move` defines a shared `AgentVault` whose immutable heir is a shared
`PasskiAlias`. The agent's own address never holds the funds:

- **Heir controllers** create the vault for an agent with a lease, a hard TTL, a rolling spend window, a window limit,
  a per-payment cap and an optional payTo allowlist. They can deposit, `bind_mandate` (lifetime total cap, mandate
  hash, optional category allowlist), `freeze_vault` / `unfreeze_vault`,
  `revoke_agent`, `reclaim` / `reclaim_all` (paid to the alias's current primary) and `retire` an empty vault.
- **Agent** may only `spend` (within the caps, window and allowlist) and `heartbeat` its lease. A heartbeat never
  extends `expires_ms`.
- **Anyone** may `sweep_balance` / `sweep_cap` / `sweep` after hard expiry or lease lapse; funds always go to the heir.

The contract has no "update limits" or "change agent" entry point: limits and the agent are fixed at creation.
To change them, retire the vault and create a new one.

## Deployment status

`passki_alias` is **not published** on Sui mainnet: there is no `contracts/passki-alias/Published.toml`, and
`Move.toml` keeps the address at `0x0`. So `PASSKI_ALIAS_MAINNET_PACKAGE` in `src/agent-vault.ts` is `null`, and every
builder throws `AgentVaultNotPublishedError` until a package id is supplied. After publishing, either set
`PASSKI_ALIAS_MAINNET_PACKAGE` to the published-at id or pass `packageId` (the UI field, `--package`, or
`PASSKI_ALIAS_PACKAGE`).

## SDK (`src/agent-vault.ts`)

| Function | Move call |
| --- | --- |
| `buildCreateAliasTx` | `alias::create_alias` (creates the heir PasskiAlias) |
| `buildAddAliasControllerTx` | `alias::add_alias` |
| `buildCreateAgentVaultTx` | `agent_vault::create` |
| `buildDepositTx` | `agent_vault::deposit<T>` |
| `buildSpendTx` | `agent_vault::spend<T>` |
| `buildHeartbeatTx` | `agent_vault::heartbeat` |
| `buildFreezeVaultTx` / `buildUnfreezeVaultTx` / `buildRevokeAgentTx` | `freeze_vault` / `unfreeze_vault` / `revoke_agent` |
| `buildReclaimTx` / `buildReclaimAllTx` | `reclaim<T>` / `reclaim_all<T>` |
| `buildRetireTx` | `retire` |
| `buildSweepTx` | `sweep_balance<T>` / `sweep` |

Reads go through Sui GraphQL: `readAgentVault`, `readAgentVaultBalances`, `readPasskiAlias`, `findAgentVaults`
(from `VaultCreated` events) and `findPasskiAliasesCreatedBy` (from `AliasCreated` events).
`parseAgentVaultJson`, `agentVaultStatus`, `spentInWindow`, `remainingWindowBudget`, `isAgentVaultDead`,
`isPayToAllowed` and `decodeAgentVaultAbort` are pure helpers.

```ts
import { buildCreateAgentVaultTx } from './agent-vault.js';

const tx = buildCreateAgentVaultTx({
  sender: owner, heirAliasId, packageId: '<published passki_alias id>',
  policy: { agent: agentAddress, leaseMs: 6 * 3_600_000, ttlMs: 30 * 86_400_000, windowMs: 86_400_000, windowLimit: 10_000_000, perTxCap: 1_000_000 },
});
```

## UI

Settings drawer → **Agent Vaults** (under SuiPay Agent Grants). From there the owner can create a heir alias, create a
vault with limits given in USDC or SUI plus durations like `6h` / `30d`, deposit, reclaim, reclaim all, retire, sweep a
dead vault back to the heir, and freeze / unfreeze / revoke each listed vault. Every write is signed by the connected wallet.
Until the package is published, the panel says so and asks for the package id.

## CLI / MCP (`@passki/agent`)

```bash
passki-agent vault-status <vaultId> [--as <agent>] [--package 0x..] [--testnet]
```

MCP tool `passki_agent_vault_status { vaultId?, packageId?, network? }` is read-only. `vaultId` defaults to
`PASSKI_AGENT_VAULT`, and the package id defaults to `PASSKI_ALIAS_PACKAGE`.
