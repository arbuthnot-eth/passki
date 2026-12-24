import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Tests that start the CLI must use process.execPath (the Bun running the tests).
// A bare 'bun' is not on PATH everywhere: inside the Bun snap it is missing, and 32 CLI tests failed there.
function testFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === 'node_modules' || n === 'dist') return [];
    let isDir = false;
    try { isDir = statSync(p).isDirectory(); } catch { return []; } // a dangling link
    return isDir ? testFiles(p) : /\.test\.ts$/.test(n) ? [p] : [];
  });
}

describe('tests that start a child Bun', () => {
  test('use process.execPath, never a bare "bun" looked up on PATH', () => {
    const root = join(import.meta.dir, '..', '..', '..');
    const offenders = [join(root, 'src'), join(root, 'packages')]
      .flatMap(testFiles)
      .filter((f) => /spawn(Sync)?\(\[\s*['"]bun['"]/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
