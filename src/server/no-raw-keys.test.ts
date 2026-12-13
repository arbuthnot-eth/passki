import { describe, expect, test } from 'bun:test';
// @ts-expect-error .mjs helper without types
import { findKeyRefs, LEGACY_KEY_NAMES } from '../../scripts/key-names.mjs';

describe('no raw signing keys on the Worker (First Commandment)', () => {
  test('recognises sponsor / signer / seed style names, not API keys', () => {
    const names = (t: string) => findKeyRefs(t).map((h: { name: string }) => h.name);
    expect(names('const s = env?.SOLANA_SPONSOR_KEY;')).toEqual(['SOLANA_SPONSOR_KEY']);
    expect(names('c.env.GAS_SIGNER_KEY')).toEqual(['GAS_SIGNER_KEY']);
    expect(names('env.FOO_SEED + env.BAR_MNEMONIC')).toEqual(['FOO_SEED', 'BAR_MNEMONIC']);
    expect(names('env.HELIUS_API_KEY; env.CF_HMAC_SECRET')).toEqual([]);
  });
  test('casts, brackets and destructuring do not get past it', () => {
    const names = (t: string) => findKeyRefs(t).map((h: { name: string }) => h.name);
    expect(names('(env as any).SOLANA_SPONSOR_KEY')).toEqual(['SOLANA_SPONSOR_KEY']);
    expect(names("c.env['GAS_SIGNER_KEY']")).toEqual(['GAS_SIGNER_KEY']);
    expect(names('const { RELAY_PRIVATE_KEY } = env;')).toEqual(['RELAY_PRIVATE_KEY']);
    expect(names('(c.env as Record<string, string>)["X_SEED"]')).toEqual(['X_SEED']);
  });
  test('comments that say a key must not exist are not reads of it', () => {
    const names = (t: string) => findKeyRefs(t).map((h: { name: string }) => h.name);
    expect(names('  // No RELAY_PRIVATE_KEY here. Ever.\n/**\n * There is no GAS_SPONSOR_KEY.\n */')).toEqual([]);
    expect(names("fetch('https://x.io/a'); const k = env.Z_SIGNER_KEY; // note")).toEqual(['Z_SIGNER_KEY']);
  });
  test('legacy keys being phased out are the only ones allowed, and the list cannot grow', () => {
    expect([...LEGACY_KEY_NAMES].sort()).toEqual(['ENS_SIGNER_PRIVATE_KEY', 'SHADE_KEEPER_PRIVATE_KEY', 'ULTRON_PRIVATE_KEY']);
  });
  test('no Worker code reads a non-legacy signing key from env', async () => {
    const glob = new Bun.Glob('src/**/*.ts');
    const bad: string[] = [];
    for await (const f of glob.scan('.')) {
      if (f.endsWith('.test.ts') || f.includes('__tests__')) continue;
      for (const h of findKeyRefs(await Bun.file(f).text())) if (!LEGACY_KEY_NAMES.has(h.name)) bad.push(`${f}: ${h.name}`);
    }
    expect(bad).toEqual([]);
  });
  test('the build gate (bun run build) uses the same names and also scans Worker source', async () => {
    const gate = await Bun.file('scripts/check-no-private-keys.mjs').text();
    expect(gate).toContain("from './key-names.mjs'");
    expect(gate).toContain('findKeyRefs(');
    expect(gate).toContain('KEY_NAME');
    expect(gate).not.toMatch(/const LEGACY_ALLOWLIST = new Set\(/);
  });
});
