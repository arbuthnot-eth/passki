import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./creator-license-page.ts', import.meta.url), 'utf8');

describe('/pay-per-use on small screens', () => {
  test('the five-column ledger scrolls inside its own box, not the whole page', () => {
    expect(src).toContain('<div class="table-scroll"><table>');
    expect(src).toMatch(/\.table-scroll \{[^}]*overflow-x: ?auto/);
  });
});
