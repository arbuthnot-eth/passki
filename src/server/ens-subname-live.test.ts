// Opt-in LIVE test (read-only, Ethereum mainnet + production passki.xyz gateway).
// CI stays offline: skipped unless ENS_E2E_LIVE=1.
//   ENS_E2E_LIVE=1 bun test src/server/ens-subname-live.test.ts
// Optional: ENS_E2E_RPC=<mainnet rpc>, ENS_E2E_NAMES=brando,superteam
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_NAMES, NEGATIVE_NAME, PASSKI_RESOLVER, fullName, makeClient, probeGateway, resolveName,
} from '../../scripts/e2e-ens-subnames.js';
import { lookupSuinsName } from './suins-lookup.js';

const live = process.env.ENS_E2E_LIVE === '1';
const rpc = process.env.ENS_E2E_RPC || undefined;
const names = (process.env.ENS_E2E_NAMES ?? '').split(',').filter(Boolean);
const NAMES = names.length ? names : DEFAULT_NAMES;
const T = 60_000;

describe.skipIf(!live)('LIVE mainnet {name}.passki.eth via Universal Resolver + CCIP-Read', () => {
  const client = makeClient(rpc);

  for (const label of NAMES) {
    test(`${label}.passki.eth: no query errors, SUI(784) = SuiNS target/owner, passki.pq set`, async () => {
      const r = await resolveName(client, fullName(label));
      for (const [k, c] of [['addr', r.addr] as const, ...Object.entries(r.coins), ...Object.entries(r.texts)]) {
        expect(c.error, `${r.name} ${k}`).toBeUndefined();
      }
      const suins = await lookupSuinsName(label.split('.')[0]);
      expect(suins, `${label}.sui must be live on SuiNS`).not.toBeNull();
      expect(r.coins['SUI(784)'].value?.toLowerCase()).toBe((suins!.target ?? suins!.owner)!.toLowerCase());
      expect(r.texts['passki.pq'].value).toBe('ml-dsa-65:0x07');
      expect(r.texts['name'].value).toBe(r.name);
    }, T);
  }

  test('unregistered name resolves to empty, without error', async () => {
    const r = await resolveName(client, NEGATIVE_NAME);
    for (const c of [r.addr, ...Object.values(r.coins), ...Object.values(r.texts)]) {
      expect(c.error).toBeUndefined();
      expect(c.value).toBeNull();
    }
  }, T);

  test('gateway multicall answer is signed by an allow-listed signer and accepted by the deployed OffchainResolver.resolveWithProof', async () => {
    const g = await probeGateway(client, fullName(NAMES[0]));
    expect(g.signerAllowed).toBe(true);
    expect(g.answers).toHaveLength(3);
    expect(PASSKI_RESOLVER).toMatch(/^0x02cb45e7/);
  }, T);
});
