/**
 * AgentVault helpers for @passki/agent: read-only inspection of passki_alias::agent_vault vaults plus re-exports of the
 * PTB builders, so an agent (or its owner) can check status, remaining window budget, lease and balances.
 * The passki_alias package id comes from the argument, PASSKI_ALIAS_PACKAGE, or PASSKI_ALIAS_MAINNET_PACKAGE (null until published).
 */
import {
  readAgentVault, readAgentVaultBalances, readPasskiAlias, findAgentVaults,
  agentVaultStatus, spentInWindow, remainingWindowBudget, isAgentVaultDead, isPayToAllowed, resolveAgentVaultPackage,
  type AgentVaultNetwork, type AgentVaultState,
} from '../../../src/agent-vault.js';

export * from '../../../src/agent-vault.js';

export interface AgentVaultInspectOpts {
  network?: AgentVaultNetwork;
  fetch?: typeof fetch;
  packageId?: string | null;
  /** Agent address to compare against the vault's agent (defaults to none). */
  agentAddress?: string;
  nowMs?: number;
}

export function agentVaultPackageFromEnv(explicit?: string | null, env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}): string | null {
  return explicit || env.PASSKI_ALIAS_PACKAGE || null;
}

/** Full read-only view of a vault: state, status, window usage, lease / expiry timing, balances and heir controllers. */
export async function inspectAgentVault(vaultId: string, opts: AgentVaultInspectOpts = {}) {
  const packageId = resolveAgentVaultPackage(agentVaultPackageFromEnv(opts.packageId));
  const read = { network: opts.network, fetch: opts.fetch, packageId };
  const vault = await readAgentVault(vaultId, read);
  if (!vault) return null;
  const now = opts.nowMs ?? Date.now();
  const [balances, heir] = await Promise.all([
    readAgentVaultBalances(vault, read).catch(() => []),
    readPasskiAlias(vault.heirAliasId, read).catch(() => null),
  ]);
  const me = opts.agentAddress ? '0x' + opts.agentAddress.replace(/^0x/, '').toLowerCase().padStart(64, '0') : null;
  return {
    packageId,
    vault,
    status: agentVaultStatus(vault, now),
    dead: isAgentVaultDead(vault, now),
    spentInWindow: spentInWindow(vault, now),
    remainingWindowBudget: remainingWindowBudget(vault, now),
    leaseEndsMs: vault.lastBeatMs + vault.leaseMs,
    balances,
    heir,
    ...(me ? { isAgent: vault.agent === me } : {}),
  };
}

export async function listAgentVaults(filter: { heirAliasId?: string; agent?: string; creator?: string }, opts: AgentVaultInspectOpts = {}) {
  const packageId = resolveAgentVaultPackage(agentVaultPackageFromEnv(opts.packageId));
  return findAgentVaults(filter, { network: opts.network, fetch: opts.fetch, packageId });
}

export type { AgentVaultState };
