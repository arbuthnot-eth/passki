import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

describe('production browser build guard', () => {
  test('package.json builds browser bundles with --production to strip Lit dev-mode warnings', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      scripts: { build: string };
    };
    const build = pkg.scripts.build;
    expect(build).toContain('bun build src/ski.ts');
    expect(build).toMatch(/bun build src\/ski\.ts[^\n&]*--production/);
    expect(build).toMatch(/bun build src\/embed\.ts[^\n&]*--production/);
  });
});
