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
const DEAD_TICK_WORK = ['_scanArb', 'sweepDust', '_yieldRotate', '_rebalance', 'attestLiveCollateral', '_scanOpenBundles', '_watchSolDeposits', '_watchSuiUsdcDeposits', '_deliberateShades', '_retryOpenQuests', '_retryStrandedRegistrations'];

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

describe('Shade and Quest are gone from Passki', () => {
  const live = files.filter((f) => /^(src|scripts|contracts)\/.*\.(ts|mjs|move)$/.test(f) && !ALLOWED.some((a) => a.test(f)) || f === 'public/styles.css');
  const GONE = /Shade(Order|Executor)|shade::|shade-executor|agents\/shade|fillQuestBounty|quest_bount|quest-bount|QuestBount|'Quest'|'Shaded'|wk-shade/;
  test('no order, bounty, button or style is left', () => {
    expect(live.length).toBeGreaterThan(100);
    expect(live.flatMap((f) => read(f).split('\n').flatMap((l, i) => (GONE.test(l) ? [`${f}:${i + 1}: ${l.trim().slice(0, 100)}`] : [])))).toEqual([]);
  });
  test('no Worker config binds the Shade object, and both delete it', () => {
    for (const f of ['wrangler.jsonc', 'wrangler.devnet.jsonc']) {
      const t = read(f);
      expect(t).not.toMatch(/"class_name": "ShadeExecutorAgent"/);
      expect(t).toMatch(/"deleted_classes": \["ShadeExecutorAgent"\]/);
    }
  });
  test('a name you cannot afford shows a disabled MINT, not a dead end', () => {
    const ui = read('src/ui.ts');
    const i = ui.indexOf('if (_canAffordMint(_mintCost))');
    const cant = ui.slice(ui.indexOf('} else {', i), ui.indexOf("nsAvail === 'grace'", i));
    expect(cant).toContain("textContent = 'MINT'");
    expect(cant).toContain('disabled = true');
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
  test('every /api/cache write needs the admin token, with no exceptions list', () => {
    expect(index).not.toContain('PUBLIC_CACHE_WRITES');
    expect(index).toContain('if (isCacheWrite) {');
  });
  test('the treasury timer only sweeps expired IOUs', () => {
    const t = read('src/server/agents/treasury-agents.ts');
    const tick = t.slice(t.indexOf('// ─── Core Tick'), t.indexOf('this.ctx.storage.setAlarm(Date.now() + ms);'));
    expect(tick.length).toBeGreaterThan(100);
    for (const m of DEAD_TICK_WORK) expect(tick).not.toContain(`this.${m}(`);
  });
});
