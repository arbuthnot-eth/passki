import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isRetiredCoin } from '../client/retired-coins.js';
import { REMOVED_ROUTES } from './removed-routes.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (p: string) => readFileSync(root + p, 'utf8');
const files = ['wrangler.jsonc', 'wrangler.devnet.jsonc', ...['src', 'scripts', 'public', 'contracts', 'docs'].flatMap((d) =>
  readdirSync(root + d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`.slice(root.length)))]
  .filter((f) => !f.startsWith('public/dist/') && !/(^|\/)(node_modules|build)\//.test(f));

/** The only places allowed to name the retired coin. Adding one here needs a reason. */
const ALLOWED = [
  /\.test\.ts$/,
  /^src\/client\/retired-coins\.ts$/, // hides it from balances
  /^src\/server\/removed-routes\.ts$/, // routes that must not come back
  /^docs\/releases\//, // history
  /^contracts\/t2000\//, // published package; its field names can't change
];
// "iusd" that isn't part of a longer name such as suiUsd or multiUsd.
const NAMES_IT = /(?<![a-z])iusd|(?<![A-Za-z])iUSD|(?<![A-Z])IUSD/;
const DEAD_TICK_WORK = ['_scanArb', 'sweepDust', '_yieldRotate', '_rebalance', 'attestLiveCollateral', '_scanOpenBundles', '_watchSolDeposits', '_watchSuiUsdcDeposits', '_deliberateShades'];

describe('iUSD is gone from Passki', () => {
  test('nothing in the app, server, scripts, contracts or docs names it', () => {
    expect(files.length).toBeGreaterThan(100);
    const hits = files
      .filter((f) => /\.(ts|tsx|js|mjs|css|html|move|toml|md|mdx|json|jsonc)$/.test(f) && !ALLOWED.some((a) => a.test(f)))
      .flatMap((f) => read(f).split('\n').flatMap((l, i) => (NAMES_IT.test(l) ? [`${f}:${i + 1}: ${l.trim().slice(0, 100)}`] : [])));
    expect(hits).toEqual([]);
    expect(files.filter((f) => /iusd|volcarodon|ignite/i.test(f) && !f.endsWith('.test.ts'))).toEqual([]);
  });

  test('coins left in old wallets are recognised, so they never count as dollars', () => {
    expect(isRetiredCoin('0x2c5653668edefe2a782bf755e02bda56149e7b65b56f6245fb75b718941d2ec9::iusd::IUSD')).toBe(true);
    expect(isRetiredCoin('0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC')).toBe(false);
    expect(isRetiredCoin('0x2::sui::SUI')).toBe(false);
    expect(isRetiredCoin('')).toBe(false);
    expect(read('src/ui.ts')).toContain('if (isRetiredCoin(b.coinType)) continue;');
  });

  test('nobody is asked to send SOL or USDC to ultron: only an iUSD mint ever paid those deposits out', () => {
    const app = ['src/ui.ts', 'src/ski.ts'].map(read).join('\n');
    for (const s of ['deposit-intent', 'sol@ultron</span>', 'Solana Pay', 'ski:prism-intent', 'sending ${amount} USDC to cache']) expect(app).not.toContain(s);
  });
});

describe('removed routes stay removed', () => {
  const index = read('src/server/index.ts');
  test('the Worker does not serve them', () => {
    for (const r of REMOVED_ROUTES) for (const m of ['get', 'post', 'all']) expect(index).not.toContain(`app.${m}('${r}'`);
  });
  test('browser code never calls them', () => {
    for (const f of ['src/ui.ts', 'src/ski.ts', 'src/suins.ts']) { const t = read(f); for (const r of REMOVED_ROUTES) expect(t.includes(`'${r}'`) || t.includes(`\`${r}`)).toBe(false); }
  });
  test('the public-write list only names routes that exist', () => {
    const list = index.slice(index.indexOf('const PUBLIC_CACHE_WRITES'), index.indexOf('const READ_METHODS'));
    for (const [, r] of list.matchAll(/'(\/api\/[^']+)'/g)) expect(index).toMatch(new RegExp(`app\\.(post|all)\\('${r}'`));
  });
  test('the treasury timer no longer runs arb, yield, deposits or shade deliberation', () => {
    const t = read('src/server/agents/treasury-agents.ts');
    const tick = t.slice(t.indexOf('// ─── Core Tick'), t.indexOf('this.ctx.storage.setAlarm(Date.now() + ms);'));
    expect(tick.length).toBeGreaterThan(100);
    for (const m of DEAD_TICK_WORK) expect(tick).not.toContain(`this.${m}(`);
  });
});
