import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * First Commandment ratchet: raw private-key use on the server (ultron / shade keeper) may only go DOWN.
 * When you remove uses, lower MAX_RAW_KEY_USES to the new count in the same change. Never raise it.
 */
export const MAX_RAW_KEY_USES = Number(process.env.RATCHET_PROBE ?? 132);
const RAW_KEY = /ultronKeypair\(|SHADE_KEEPER_PRIVATE_KEY|ULTRON_PRIVATE_KEY|fromSecretKey\(/g;

function count(dir: string): number {
  let n = 0;
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) { if (f !== '__tests__') n += count(p); continue; }
    if (!/\.ts$/.test(f) || /\.test\.ts$/.test(f)) continue;
    n += (readFileSync(p, 'utf8').match(RAW_KEY) ?? []).length;
  }
  return n;
}

describe('raw private-key use ratchet', () => {
  test(`server + browser code uses raw keys at most ${MAX_RAW_KEY_USES} times`, () => {
    expect(count(new URL('../', import.meta.url).pathname)).toBeLessThanOrEqual(MAX_RAW_KEY_USES);
  });
});
