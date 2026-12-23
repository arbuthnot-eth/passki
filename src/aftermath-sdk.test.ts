import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// aftermath-ts-sdk 2.4 made the Aftermath constructor private.
// NS quotes must go through the public factory or typecheck:server fails.
test('USDC to NS quotes construct Aftermath through Aftermath.create', () => {
  const src = readFileSync(new URL('./suins.ts', import.meta.url), 'utf8');
  expect(src).toContain("Aftermath.create({ network: 'MAINNET' })");
  expect(src).not.toContain("new Aftermath('MAINNET')");
});
