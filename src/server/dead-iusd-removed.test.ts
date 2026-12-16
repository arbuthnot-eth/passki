import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

import { REMOVED_ROUTES } from './removed-routes.js';
const DEAD_TICK_WORK = ['_scanArb', '_sweepNsToIusd', 'sweepDust', '_yieldRotate', '_rebalance', 'attestLiveCollateral', '_scanOpenBundles'];

describe('dead iUSD / treasury code stays removed', () => {
  test('no Worker route for bricked iUSD, yield, lending or arb', () => {
    const index = read('src/server/index.ts');
    for (const r of REMOVED_ROUTES) expect(index.includes(`app.post('${r}'`) || index.includes(`app.get('${r}'`) || index.includes(`app.all('${r}'`)).toBe(false);
  });
  test('the treasury timer no longer runs arb, dust→iUSD, yield, collateral or rebalance', () => {
    const t = read('src/server/agents/treasury-agents.ts');
    const tick = t.slice(t.indexOf('// ─── Core Tick'), t.indexOf('this.ctx.storage.setAlarm(Date.now() + ms);'));
    expect(tick.length).toBeGreaterThan(100);
    for (const m of DEAD_TICK_WORK) expect(tick).not.toContain(`this.${m}(`);
  });
  test('the idle-screen iUSD button (sent all NS/USDC to ultron for a bricked mint) and its panel are gone', () => {
    const ui = read('src/ui.ts');
    for (const id of ['id="ski-idle-iusd"', 'id="ski-idle-iusd-panel"', "'#ski-idle-iusd')", "'#ski-idle-iusd-mint'", "'#ski-idle-iusd-burn'", "'#ski-idle-iusd-ignite'"]) expect(ui).not.toContain(id);
  });
});

describe('the app cannot put anyone into iUSD (its cash-out reserve is empty)', () => {
  test('no code mints it, swaps into it, or sends it to someone else', () => {
    const all = ['src/ui.ts', 'src/ski.ts', 'src/suins.ts', 'src/client/psm.ts', 'src/client/thunder-stack.ts'].map(read).join('\n');
    for (const s of ['mint_from_usdc', 'buildPsmMintTx', 'buildSuiToIusdTx', 'buildCreateStableShadeOrderFromSuiTx', '_qaMint', 'iusdTransfer:', 'USDC \u2192 iUSD', 'NS to iUSD']) expect(all).not.toContain(s);
    expect(read('src/ski.ts')).not.toContain('IUSD_TYPE');
  });
  test('the swap builder refuses iUSD as the output', async () => {
    const { buildSwapTx } = await import('../suins.js');
    const { IUSD_TYPE, USDC_TYPE } = await import('../client/psm.js');
    await expect(buildSwapTx('0x' + '2b'.repeat(32), USDC_TYPE, IUSD_TYPE, 1_000_000n)).rejects.toThrow(/retired/);
  });
  test('the ways out stay: cash out for USDC, and cancel an iUSD shade order', () => {
    expect(read('src/client/psm.ts')).toContain('burn_for_usdc');
    expect(read('src/suins.ts')).toContain('export async function buildCancelRefundStableShadeOrderTx');
  });
});

describe('no client code calls a removed route', () => {
  test('browser, agent and page code never fetch a removed endpoint', () => {
    const files = ['src/ui.ts', 'src/ski.ts', 'src/suins.ts'];
    for (const f of files) { const t = read(f); for (const r of REMOVED_ROUTES) expect(t.includes(`'${r}'`) || t.includes(`\`${r}`)).toBe(false); }
  });
});

describe('no leftover references to removed routes', () => {
  test('admin gate and public-write allow-lists only name routes that exist', () => {
    const index = read('src/server/index.ts');
    const lists = index.slice(index.indexOf('const PUBLIC_CACHE_WRITES'), index.indexOf('const READ_METHODS'));
    for (const r of REMOVED_ROUTES) expect(lists).not.toContain(`'${r}'`);
    for (const r of ['/api/cache/send-iusd-v2', '/api/cache/bam-mint-v2', '/api/iusd/swap', '/api/ignite']) expect(lists).not.toContain(`'${r}'`);
  });
  test('the treasury DO does not exempt a removed key from its auth gate', () => {
    expect(read('src/server/agents/treasury-agents.ts')).not.toContain("'iusd-sol-mint'");
  });
});
