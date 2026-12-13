import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const ui = readFileSync(new URL('./ui.ts', import.meta.url), 'utf8');

describe('primary card with the private receiving panel', () => {
  test('panel is a full-width row of the card, not squeezed into the right column', () => {
    expect(ui).not.toContain('${lockInBtnHtml}${privateSlotHtml}');
    expect(css).toMatch(/\.ski-qr-split\s*>\s*\.ski-private-receive\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
  });
  test('card grows instead of clipping at its fixed 184px height', () => {
    expect(css).toMatch(/\.ski-qr-split:has\(>\s*\.ski-private-receive:not\(:empty\)\)\s*\{[^}]*height:\s*auto/);
  });
});

describe('primary card stays uncluttered', () => {
  test('no subname minter on the primary card', () => {
    const line = ui.split('\n').find((l) => l.includes('<div class="ski-qr-split-left">')) ?? '';
    expect(line).not.toContain('subnameColHtml');
  });
});
