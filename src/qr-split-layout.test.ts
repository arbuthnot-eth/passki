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

describe('primary card layout (2026-12-13 feedback)', () => {
  const line = ui.split('\n').find((l) => l.includes('<div class="ski-qr-split-left">')) ?? '';
  test('order is badges, then the .sui name, then LOCKIN', () => {
    expect(line).toContain('${badgesHtml}${bigNameHtml}${lockInBtnHtml}');
  });
  test('balance pill has no stables sub-count', () => {
    expect(ui).not.toContain(' stbl`');
  });
  test('signed out, the menu sits above the pitch text', () => {
    expect(css).toMatch(/body:not\(\.ski-has-wallet\)\s+\.ski-modal-overlay\s*\{[^}]*z-index:\s*13002/);
  });
});

describe('primary card layout, round 2', () => {
  test('QR sits at the top, hex address at the bottom', () => {
    expect(css).toMatch(/\.ski-qr-split\s*>\s*\.ski-detail-qr-col\s*\{[^}]*justify-content:\s*space-between/);
  });
  test('logo, name and LOCKIN stack tight at the bottom', () => {
    expect(css).toMatch(/\.ski-qr-split\s*>\s*\.ski-qr-split-left\s*\{[^}]*justify-content:\s*flex-end/);
    expect(css).not.toMatch(/\.ski-qr-split-left\s*>\s*\.ski-qr-split-badges\s*\{[^}]*margin-bottom:\s*auto/);
  });
  test('balance value is larger and cents are green', () => {
    expect(css).toMatch(/\.ski-detail-multi-bal-cents\s*\{[^}]*color:\s*#4ade80/);
    expect(css).toMatch(/\.ski-qr-split \.ski-detail-multi-bal-val\s*\{[^}]*font-size:\s*18px/);
  });
  test('the card marks its own legend row selected', () => {
    expect(ui).toContain('syncLegendSelection(addr0, w.name)');
  });
});
