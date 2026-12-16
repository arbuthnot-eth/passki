import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { CETUS_ROUTER } from './cetus.js';

const root = new URL('..', import.meta.url).pathname;
const OLD = '0xb2db7142fa83210a7d78d9c12ac49c043b3cbbd482224fea6e3da00aa5a5ae2d';
const files = ['src', 'scripts'].flatMap(d => (readdirSync(root + d, { recursive: true }) as string[])
  .filter(f => /\.(ts|mjs|js)$/.test(f) && !/\.test\.ts$/.test(f)).map(f => `${d}/${f}`));

describe('Cetus address', () => {
  test('the switched-off router is gone', () => {
    expect(files.filter(f => readFileSync(root + f, 'utf8').includes(OLD))).toEqual([]);
  });
  test('the current router is written in one place', () => {
    expect(files.filter(f => readFileSync(root + f, 'utf8').includes(CETUS_ROUTER))).toEqual(['src/cetus.ts']);
  });
});
