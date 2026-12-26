import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./handle-profile.ts', import.meta.url), 'utf8');

describe('handle profile page on small screens', () => {
  test('.passki.eth stays in one piece instead of breaking as "passki.et / h"', () => {
    expect(src).toMatch(/h1 \.tld \{[^}]*white-space: nowrap/);
    expect(src).toMatch(/h1 \.tld \{[^}]*display: inline-block/);
  });
  test('no Apple-only private-use logo character (a missing-glyph box everywhere else)', () => {
    expect(src).not.toContain('&#63743;');
  });
});

describe('partners and privacy headers on small screens', () => {
  test('nav links wrap as whole links ("Live Demo" never splits over two lines)', () => {
    expect(src).not.toContain('    .nav { display: flex; gap: 14px; font-size: 0.82rem; }');
    expect(src.match(/\.nav a \{ color: #[0-9a-f]{6}; text-decoration: none; white-space: nowrap; \}/g)?.length).toBe(2);
  });
});
