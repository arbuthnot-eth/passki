import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// aftermath-ts-sdk 2.4 made the Aftermath constructor private.
// 6.x keeps Aftermath.create as the async factory. NS quotes must go
// through that factory or typecheck:server fails.
test('USDC to NS quotes construct Aftermath through Aftermath.create', () => {
  const src = readFileSync(new URL('./suins.ts', import.meta.url), 'utf8');
  expect(src).toContain("await Aftermath.create({ network: 'MAINNET' })");
  expect(src).not.toContain("new Aftermath('MAINNET')");
});
