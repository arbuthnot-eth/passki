import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/brave-pay.html', import.meta.url), 'utf8');

describe('/brave-pay on small screens', () => {
  test('the header names what it does, not an internal module', () => {
    const sub = html.match(/<div class="brand-sub">([^<]*)<\/div>/)?.[1] ?? '';
    expect(sub).not.toContain('weavile');
    expect(sub).toContain('EIP-5564');
  });
  test('long source paths wrap inside their card instead of pushing the page sideways', () => {
    expect(html).toMatch(/\.arch-file \{[^}]*overflow-wrap: anywhere/);
    expect(html).toMatch(/\.arch-card \{[^}]*min-width: 0/);
  });
});
