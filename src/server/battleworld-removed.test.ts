import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CAPABILITIES } from './capabilities.js';
import { SITEMAP_PATHS } from './sitemap.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (p: string) => readFileSync(root + p, 'utf8');
const has = (p: string) => existsSync(root + p);

const GONE_FILES = [
  'src/battleworld.ts',
  'src/battleworld.test.ts',
  'src/server/battleworld.ts',
  'src/server/battleworld-page.ts',
  'src/server/agents/battleworld-arena.ts',
  'src/server/__tests__/battleworld-api.test.ts',
];

const NAMES_IT = /battleworld|BATTLEWORLD|BattleworldArena/;

describe('Battleworld is gone from Passki', () => {
  test('the arena modules, page, Durable Object, and tests are deleted', () => {
    for (const f of GONE_FILES) expect(has(f)).toBe(false);
  });

  test('the Worker, capabilities catalog, sitemap, and build no longer name it', () => {
    expect(read('src/server/index.ts')).not.toMatch(NAMES_IT);
    expect(read('src/server/capabilities.ts')).not.toMatch(NAMES_IT);
    expect(read('src/server/sitemap.ts')).not.toMatch(NAMES_IT);
    expect(read('package.json')).not.toMatch(NAMES_IT);
    expect(CAPABILITIES.some((c) => c.id === 'suipay.battleworld' || /battleworld/i.test(c.title))).toBe(false);
    expect(SITEMAP_PATHS).not.toContain('/battleworld');
  });

  test('wrangler keeps the deployed v27 create and deletes BattleworldArena in v28', () => {
    const w = read('wrangler.jsonc');
    expect(w).not.toContain('"name": "BATTLEWORLD_ARENA"');
    expect(w).not.toContain('"class_name": "BattleworldArena"');
    expect(w).not.toContain('"/battleworld"');
    expect(w).toContain('"tag": "v27"');
    expect(w).toContain('"new_sqlite_classes": ["BattleworldArena"]');
    expect(w).toContain('"tag": "v28"');
    expect(w).toContain('"deleted_classes": ["BattleworldArena"]');
  });

  test('no remaining source file still implements the arena', () => {
    const files = ['src', 'scripts', 'public'].flatMap((d) =>
      readdirSync(root + d, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => `${e.parentPath}/${e.name}`.slice(root.length)),
    ).filter((f) => !f.startsWith('public/dist/') && !f.endsWith('battleworld-removed.test.ts'));
    const hits = files
      .filter((f) => /\.(ts|tsx|js|mjs|html|json|jsonc)$/.test(f))
      .flatMap((f) => read(f).split('\n').flatMap((l, i) => (NAMES_IT.test(l) ? [`${f}:${i + 1}`] : [])));
    expect(hits).toEqual([]);
  });
});
