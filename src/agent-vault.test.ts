import { describe, expect, test } from 'bun:test';
import { Transaction } from '@mysten/sui/transactions';
import {
  PASSKI_ALIAS_MAINNET_PACKAGE, AGENT_VAULT_USDC, SUI_COIN_TYPE, AgentVaultNotPublishedError,
  resolveAgentVaultPackage, isAgentVaultPublished, validateAgentVaultPolicy,
  buildCreateAliasTx, buildAddAliasControllerTx, buildCreateAgentVaultTx, buildDepositTx, buildSpendTx, buildHeartbeatTx,
  buildFreezeVaultTx, buildUnfreezeVaultTx, buildRevokeAgentTx, buildReclaimTx, buildReclaimAllTx, buildRetireTx, buildSweepTx,
  parseAgentVaultJson, parsePasskiAliasJson, spentInWindow, isAgentVaultDead, agentVaultStatus, remainingWindowBudget,
  isPayToAllowed, decodeAgentVaultAbort, readAgentVault, readAgentVaultBalances, findAgentVaults, findPasskiAliasesCreatedBy,
  type AgentVaultState,
} from './agent-vault.js';

const PKG = '0x' + 'ab'.repeat(32);
const OWNER = '0x' + '11'.repeat(32);
const HEIR = '0x' + '22'.repeat(32);
const VAULT = '0x' + '33'.repeat(32);
const AGENT = '0x' + '44'.repeat(32);
const PAYEE = '0x' + '55'.repeat(32);
const BAG = '0x' + '66'.repeat(32);
const ZERO = '0x0';
const USDC = AGENT_VAULT_USDC['sui:mainnet'];
const SUI_FULL = '0x' + '0'.repeat(63) + '2::sui::SUI';

const J = (x: unknown) => JSON.parse(JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
function data(tx: Transaction) { return J(tx.getData()) as any; }
function calls(d: any) {
  return d.commands.filter((c: any) => c.$kind === 'MoveCall').map((c: any) => ({
    target: [c.MoveCall.package, c.MoveCall.module, c.MoveCall.function].join('::'), fn: c.MoveCall.function, typeArgs: c.MoveCall.typeArguments, args: c.MoveCall.arguments,
  }));
}
const objId = (d: any, arg: any) => {
  const inp = d.inputs[arg.Input];
  return inp?.UnresolvedObject?.objectId ?? inp?.Object?.SharedObject?.objectId ?? inp?.Object?.ImmOrOwnedObject?.objectId ?? null;
};
const pure = (d: any, arg: any) => Uint8Array.from(atob(d.inputs[arg.Input].Pure.bytes), (c) => c.charCodeAt(0));
const u64le = (b: Uint8Array) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[i]); return v; };
const CLOCK = '0x' + '0'.repeat(63) + '6';

describe('AgentVault package guard', () => {
  test('unpublished by default and builders refuse to target 0x0', () => {
    expect(PASSKI_ALIAS_MAINNET_PACKAGE).toBeNull();
    expect(isAgentVaultPublished()).toBe(false);
    expect(isAgentVaultPublished(PKG)).toBe(true);
    expect(() => resolveAgentVaultPackage(ZERO)).toThrow(AgentVaultNotPublishedError);
    expect(() => resolveAgentVaultPackage('')).toThrow(/not published/);
    expect(() => resolveAgentVaultPackage('nope')).toThrow(/0x Sui address/);
    expect(() => buildHeartbeatTx({ sender: AGENT, vaultId: VAULT })).toThrow(AgentVaultNotPublishedError);
    expect(() => buildCreateAgentVaultTx({ sender: OWNER, heirAliasId: HEIR, policy: { agent: AGENT, leaseMs: 1, ttlMs: 1, windowMs: 1, windowLimit: 1, perTxCap: 1 } })).toThrow(/not published/);
    expect(resolveAgentVaultPackage('0xAB')).toBe('0x' + '0'.repeat(62) + 'ab');
  });
});

describe('AgentVault policy validation', () => {
  const base = { agent: AGENT, leaseMs: 3_600_000, ttlMs: 86_400_000, windowMs: 86_400_000, windowLimit: 10_000_000, perTxCap: 1_000_000 };
  test('accepts a valid policy and de-duplicates payTo', () => {
    const p = validateAgentVaultPolicy({ ...base, leaseMs: '3600000', payTo: [PAYEE, PAYEE, '0x55'] });
    expect(p.leaseMs).toBe(3_600_000n);
    expect(p.payTo).toEqual([PAYEE, '0x' + '0'.repeat(62) + '55']);
  });
  test('rejects zero agent, zero durations, zero limits and cap above window', () => {
    expect(() => validateAgentVaultPolicy({ ...base, agent: ZERO })).toThrow(/zero address/);
    expect(() => validateAgentVaultPolicy({ ...base, agent: 'xyz' })).toThrow(/0x Sui address/);
    for (const k of ['leaseMs', 'ttlMs', 'windowMs', 'windowLimit', 'perTxCap'] as const) {
      expect(() => validateAgentVaultPolicy({ ...base, [k]: 0 })).toThrow(/greater than 0/);
    }
    expect(() => validateAgentVaultPolicy({ ...base, windowLimit: -1 })).toThrow(/u64/);
    expect(() => validateAgentVaultPolicy({ ...base, ttlMs: 1.5 })).toThrow(/u64/);
    expect(() => validateAgentVaultPolicy({ ...base, windowLimit: (1n << 64n) })).toThrow(/u64/);
    expect(() => validateAgentVaultPolicy({ ...base, perTxCap: 10_000_001 })).toThrow(/perTxCap must not exceed windowLimit/);
    expect(() => validateAgentVaultPolicy({ ...base, payTo: [ZERO] })).toThrow(/zero address/);
  });
});

describe('AgentVault PTB builders', () => {
  test('create_alias and add_alias target the alias module', () => {
    const d = data(buildCreateAliasTx({ sender: OWNER, ensName: 'me.passki.eth', packageId: PKG }));
    const c = calls(d)[0];
    expect(c.target).toBe(PKG + '::alias::create_alias');
    expect(new TextDecoder().decode(pure(d, c.args[0]).slice(1))).toBe('me.passki.eth');
    expect(Array.from(pure(d, c.args[1]))).toEqual([0]);
    const a = data(buildAddAliasControllerTx({ sender: OWNER, heirAliasId: HEIR, newAlias: AGENT, packageId: PKG }));
    expect(calls(a)[0].target).toBe(PKG + '::alias::add_alias');
    expect(objId(a, calls(a)[0].args[0])).toBe(HEIR);
    expect(() => buildAddAliasControllerTx({ sender: OWNER, heirAliasId: HEIR, newAlias: ZERO, packageId: PKG })).toThrow(/zero/);
  });

  test('create encodes heir, agent, policy u64s, payTo vector and the Clock', () => {
    const d = data(buildCreateAgentVaultTx({ sender: OWNER, heirAliasId: HEIR, packageId: PKG, policy: { agent: AGENT, leaseMs: 1000, ttlMs: 5000, windowMs: 2000, windowLimit: 100, perTxCap: 50, payTo: [PAYEE] } }));
    const c = calls(d)[0];
    expect(c.target).toBe(PKG + '::agent_vault::create');
    expect(c.args).toHaveLength(9);
    expect(objId(d, c.args[0])).toBe(HEIR);
    expect(Array.from(pure(d, c.args[1]))).toEqual(Array(32).fill(0x44));
    expect([2, 3, 4, 5, 6].map((i) => u64le(pure(d, c.args[i])))).toEqual([1000n, 5000n, 2000n, 100n, 50n]);
    const vec = pure(d, c.args[7]);
    expect(vec[0]).toBe(1);
    expect(Array.from(vec.slice(1))).toEqual(Array(32).fill(0x55));
    expect(objId(d, c.args[8])).toBe(CLOCK);
    expect(d.sender).toBe(OWNER);
  });

  test('deposit / spend / reclaim carry the coin type argument', () => {
    const dep = data(buildDepositTx({ sender: OWNER, vaultId: VAULT, heirAliasId: HEIR, coinType: USDC, amount: 5_000_000, packageId: PKG }));
    const dc = calls(dep)[0];
    expect(dc.target).toBe(PKG + '::agent_vault::deposit');
    expect(dc.typeArgs).toEqual([USDC]);
    expect(objId(dep, dc.args[0])).toBe(VAULT);
    expect(objId(dep, dc.args[1])).toBe(HEIR);
    expect(dep.commands[0].$kind).toBe('$Intent');

    const sp = data(buildSpendTx({ sender: AGENT, vaultId: VAULT, heirAliasId: HEIR, amount: 5, recipient: PAYEE, packageId: PKG }));
    const sc = calls(sp)[0];
    expect(sc.target).toBe(PKG + '::agent_vault::spend');
    expect(sc.typeArgs).toEqual([SUI_FULL]);
    expect(u64le(pure(sp, sc.args[2]))).toBe(5n);
    expect(Array.from(pure(sp, sc.args[3]))).toEqual(Array(32).fill(0x55));
    expect(objId(sp, sc.args[4])).toBe(CLOCK);
    expect(() => buildSpendTx({ sender: AGENT, vaultId: VAULT, heirAliasId: HEIR, amount: 0, recipient: PAYEE, packageId: PKG })).toThrow(/greater than 0/);
    expect(() => buildSpendTx({ sender: AGENT, vaultId: VAULT, heirAliasId: HEIR, amount: 5, recipient: ZERO, packageId: PKG })).toThrow(/zero/);
    expect(() => buildSpendTx({ sender: AGENT, vaultId: VAULT, heirAliasId: HEIR, amount: 51, recipient: PAYEE, perTxCap: 50, packageId: PKG })).toThrow(/per-tx cap/);
    expect(() => buildDepositTx({ sender: OWNER, vaultId: VAULT, heirAliasId: HEIR, coinType: 'SUI', amount: 1, packageId: PKG })).toThrow(/coinType/);

    const rc = data(buildReclaimTx({ sender: OWNER, vaultId: VAULT, heirAliasId: HEIR, amount: 7, coinType: USDC, packageId: PKG }));
    expect(calls(rc)[0].fn).toBe('reclaim');
    expect(calls(rc)[0].typeArgs).toEqual([USDC]);
    expect(u64le(pure(rc, calls(rc)[0].args[2]))).toBe(7n);
  });

  test('heir lifecycle, heartbeat, retire and sweeps', () => {
    const ref = { sender: OWNER, vaultId: VAULT, heirAliasId: HEIR, packageId: PKG };
    expect(calls(data(buildFreezeVaultTx(ref)))[0].target).toBe(PKG + '::agent_vault::freeze_vault');
    expect(calls(data(buildUnfreezeVaultTx(ref)))[0].fn).toBe('unfreeze_vault');
    expect(calls(data(buildRevokeAgentTx(ref)))[0].fn).toBe('revoke_agent');
    const ra = calls(data(buildReclaimAllTx({ ...ref, coinType: USDC })))[0];
    expect(ra.fn).toBe('reclaim_all');
    expect(ra.typeArgs).toEqual([USDC]);
    expect(calls(data(buildRetireTx(ref)))[0].fn).toBe('retire');
    const hb = data(buildHeartbeatTx({ sender: AGENT, vaultId: VAULT, packageId: PKG }));
    expect(calls(hb)[0].target).toBe(PKG + '::agent_vault::heartbeat');
    expect(objId(hb, calls(hb)[0].args[1])).toBe(CLOCK);
    const sb = calls(data(buildSweepTx({ ...ref, kind: 'balance' })))[0];
    expect(sb.fn).toBe('sweep_balance');
    expect(sb.typeArgs).toEqual([SUI_FULL]);
    expect(sb.args).toHaveLength(3);
    expect(calls(data(buildSweepTx({ ...ref, kind: 'vault' })))[0].fn).toBe('sweep');
    expect(() => buildSweepTx({ ...ref, kind: 'nope' as any })).toThrow(/kind/);
    expect(() => buildFreezeVaultTx({ ...ref, vaultId: 'bad' })).toThrow(/vaultId/);
  });
});

const vaultJson = {
  id: VAULT,
  heir_alias: HEIR,
  agent: AGENT,
  lease_ms: '3600000',
  last_beat_ms: '1000000',
  expires_ms: '100000000',
  window_ms: '600000',
  window_limit: '1000',
  per_tx_cap: '400',
  pay_to: { contents: [PAYEE] },
  frozen: false,
  revoked: false,
  spend_log: [{ at_ms: '1000000', amount: '300' }, { at_ms: '1500000', amount: '200' }],
  balances: { id: BAG, size: '2' },
  cap_count: '1',
};

describe('AgentVault state parsing', () => {
  test('parses GraphQL json incl. VecSet contents and Bag id/size', () => {
    const v = parseAgentVaultJson(VAULT, vaultJson);
    expect(v).toMatchObject({ id: VAULT, heirAliasId: HEIR, agent: AGENT, payTo: [PAYEE], balancesBagId: BAG, frozen: false });
    expect(v.balanceCount).toBe(2n);
    expect(v.capCount).toBe(1n);
    expect(v.spendLog).toEqual([{ atMs: 1_000_000n, amount: 300n }, { atMs: 1_500_000n, amount: 200n }]);
    const rpc = parseAgentVaultJson(VAULT, { ...vaultJson, pay_to: [PAYEE], balances: { fields: { id: { id: BAG }, size: '1' } }, heir_alias: { bytes: HEIR } });
    expect(rpc.payTo).toEqual([PAYEE]);
    expect(() => parseAgentVaultJson(VAULT, { foo: 1 })).toThrow(/not an AgentVault/);
    expect(() => parseAgentVaultJson(VAULT, null)).toThrow(/missing/);
  });

  test('parses PasskiAlias controllers', () => {
    const a = parsePasskiAliasJson(HEIR, { id: HEIR, aliases: { contents: [OWNER, AGENT] }, primary_alias: OWNER, ens_name: 'me.passki.eth', epoch: '3' });
    expect(a).toEqual({ id: HEIR, controllers: [OWNER, AGENT], primary: OWNER, ensName: 'me.passki.eth', epoch: 3n });
    expect(() => parsePasskiAliasJson(HEIR, {})).toThrow(/not a PasskiAlias/);
  });

  test('rolling window, death, status and allowlist mirror the Move views', () => {
    const v: AgentVaultState = parseAgentVaultJson(VAULT, vaultJson);
    expect(spentInWindow(v, 1_500_000)).toBe(500n);
    // first tick drops once at_ms + window_ms <= now
    expect(spentInWindow(v, 1_600_000)).toBe(200n);
    expect(spentInWindow(v, 2_100_000)).toBe(0n);
    expect(remainingWindowBudget(v, 1_500_000)).toBe(500n);
    expect(agentVaultStatus(v, 1_500_000)).toBe('active');
    expect(agentVaultStatus({ ...v, frozen: true }, 1_500_000)).toBe('frozen');
    expect(agentVaultStatus({ ...v, frozen: true, revoked: true }, 1_500_000)).toBe('revoked');
    expect(agentVaultStatus(v, 1_000_000 + 3_600_000)).toBe('active');
    expect(agentVaultStatus(v, 1_000_000 + 3_600_001)).toBe('lease_lapsed');
    expect(agentVaultStatus(v, 100_000_000)).toBe('expired');
    expect(isAgentVaultDead(v, 100_000_000)).toBe(true);
    expect(isAgentVaultDead(v, 2_000_000)).toBe(false);
    expect(isPayToAllowed(v, PAYEE)).toBe(true);
    expect(isPayToAllowed(v, OWNER)).toBe(false);
    expect(isPayToAllowed({ payTo: [] }, OWNER)).toBe(true);
    expect(isPayToAllowed({ payTo: [] }, ZERO)).toBe(false);
  });

  test('decodes Move abort codes', () => {
    expect(decodeAgentVaultAbort('MoveAbort in 3rd command, abort code: 12, in ' + PKG + '::agent_vault::spend')).toBe('EOverWindowLimit');
    expect(decodeAgentVaultAbort('MoveAbort(MoveLocation { module: ModuleId { address: ' + PKG + ', name: Identifier("agent_vault") }, function: 3, instruction: 9, function_name: Some("spend") }, 6)')).toBe('EFrozen');
    expect(decodeAgentVaultAbort('something else')).toBeNull();
  });
});

function fakeFetch(handler: (q: string) => unknown) {
  const queries: string[] = [];
  const f = (async (_url: string, init: RequestInit) => {
    const q = JSON.parse(String(init.body)).query as string;
    queries.push(q);
    return new Response(JSON.stringify({ data: handler(q) }));
  }) as unknown as typeof fetch;
  return { f, queries };
}

describe('AgentVault GraphQL reads', () => {
  test('readAgentVault checks the type and parses; balances read the Bag fields', async () => {
    const { f } = fakeFetch((q) => {
      if (q.includes('dynamicFields')) return { object: { dynamicFields: { nodes: [
        { name: { type: { repr: '0x1::type_name::TypeName' }, json: { name: SUI_COIN_TYPE.slice(2) } }, value: { type: { repr: '0x2::balance::Balance<0x2::sui::SUI>' }, json: { value: '123' } } },
        { name: { type: { repr: '0x1::type_name::TypeName' }, json: USDC.slice(2) }, value: { type: { repr: 'x' }, json: '77' } },
      ] } } };
      if (q.includes(VAULT)) return { object: { asMoveObject: { contents: { type: { repr: PKG + '::agent_vault::AgentVault' }, json: vaultJson } } } };
      return { object: { asMoveObject: { contents: { type: { repr: '0x2::coin::Coin<0x2::sui::SUI>' }, json: {} } } } };
    });
    const v = await readAgentVault(VAULT, { fetch: f, packageId: PKG });
    expect(v?.agent).toBe(AGENT);
    expect(await readAgentVault(HEIR, { fetch: f })).toBeNull();
    expect(await readAgentVaultBalances(v!, { fetch: f })).toEqual([{ coinType: SUI_COIN_TYPE, amount: 123n }, { coinType: USDC, amount: 77n }]);
    expect(await readAgentVaultBalances({ balancesBagId: null })).toEqual([]);
  });

  test('findAgentVaults / findPasskiAliasesCreatedBy filter events and need a package id', async () => {
    const { f, queries } = fakeFetch((q) => {
      if (q.includes('VaultCreated')) return { events: { nodes: [
        { sender: { address: OWNER }, contents: { json: { vault_id: VAULT, heir_alias: HEIR, agent: AGENT } } },
        { sender: { address: PAYEE }, contents: { json: { vault_id: BAG, heir_alias: PAYEE, agent: OWNER } } },
      ], pageInfo: { hasPreviousPage: false } } };
      return { events: { nodes: [
        { sender: { address: OWNER }, contents: { json: { alias_id: HEIR, primary_alias: OWNER } } },
        { sender: { address: PAYEE }, contents: { json: { alias_id: BAG, primary_alias: PAYEE } } },
      ], pageInfo: { hasPreviousPage: false } } };
    });
    await expect(findAgentVaults({}, { fetch: f })).rejects.toThrow(AgentVaultNotPublishedError);
    expect(await findAgentVaults({ creator: OWNER }, { fetch: f, packageId: PKG })).toEqual([{ vaultId: VAULT, heirAliasId: HEIR, agent: AGENT, creator: OWNER }]);
    expect((await findAgentVaults({ agent: OWNER }, { fetch: f, packageId: PKG })).map((r) => r.vaultId)).toEqual([BAG]);
    expect((await findAgentVaults({ heirAliasId: HEIR }, { fetch: f, packageId: PKG })).map((r) => r.vaultId)).toEqual([VAULT]);
    expect(await findPasskiAliasesCreatedBy(OWNER, { fetch: f, packageId: PKG })).toEqual([HEIR]);
    expect(queries.some((q) => q.includes(PKG + '::alias::AliasCreated'))).toBe(true);
  });
});
