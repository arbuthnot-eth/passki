import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), 'utf8');
const has = (p: string) => existsSync(new URL(p, root));

describe('Ultron no longer signs sol@ultron / Solana moves on the server (users sign their own Passki dWallets)', () => {
  test('no 4 GiB signer container, no container binding, no migration that keeps the class alive', () => {
    expect(has('container/ultron-signer')).toBe(false);
    expect(has('src/server/agents/ultron-signer-container.ts')).toBe(false);
    for (const f of ['wrangler.jsonc', 'wrangler.devnet.jsonc']) {
      const w = read(f);
      expect(w).not.toContain('ULTRON_SIGNER');
      expect(w).not.toContain('"containers"');
    }
    expect(read('wrangler.jsonc')).toContain('"deleted_classes": ["UltronSignerContainer"]');
    expect(read('package.json')).not.toContain('@cloudflare/containers');
    expect(read('src/server/index.ts')).not.toMatch(/ULTRON_SIGNER|UltronSignerContainer|WITHDRAW_SOL_TOKEN/);
  });
  test('the Solana withdraw library is offline tooling under scripts/, not in the Worker tree', () => {
    expect(has('src/server/ultron-sol-withdraw.ts')).toBe(false);
    expect(has('scripts/lib/ultron-sol-withdraw.ts')).toBe(true);
    const glob = new Bun.Glob('src/**/*.ts');
    const bad: string[] = [];
    for (const f of glob.scanSync({ cwd: new URL(root).pathname })) {
      if (f.endsWith('.test.ts') && f.includes('ultron-signing-removed')) continue;
      if (/ultron-sol-withdraw|scripts\/lib\//.test(readFileSync(new URL(f, root), 'utf8'))) bad.push(f);
    }
    expect(bad).toEqual([]);
  });
  test('the offline script stays self-contained: no Worker route, DO, or container reaches it', () => {
    const sc = read('scripts/withdraw-sol-ultron.ts');
    expect(sc).toContain("./lib/ultron-sol-withdraw.ts");
    expect(sc).not.toMatch(/src\/server\/(index|agents)/);
    const lib = read('scripts/lib/ultron-sol-withdraw.ts');
    expect(lib).not.toMatch(/parseWithdrawBody|withdrawTokenOk|withdrawAdminMessage/);
  });
  test('the main-screen sweep action is Passki-only: the user\'s own Solana dWallet -> their Sui address', () => {
    const a = read('src/client/sweep-action.ts');
    expect(a).not.toMatch(/ultron|isAdmin|drain/i);
    expect(read('src/ski.ts')).not.toMatch(/sweepSolUltron|withdrawSolUltron/);
    expect(read('src/ui.ts')).not.toMatch(/sweepSolUltron|drain-ultron|ULTRON_LEGACY_SOL/);
  });
});
