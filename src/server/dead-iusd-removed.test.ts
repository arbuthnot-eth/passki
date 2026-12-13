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

describe('no client code calls a removed route', () => {
  test('browser, agent and page code never fetch a removed endpoint', () => {
    const files = ['src/ui.ts', 'src/ski.ts', 'src/suins.ts'];
    for (const f of files) { const t = read(f); for (const r of REMOVED_ROUTES) expect(t.includes(`'${r}'`) || t.includes(`\`${r}`)).toBe(false); }
  });
});
