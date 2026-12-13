import { describe, expect, test } from 'bun:test';
import { balancePillHtml } from './balance-pill.js';

describe('balance pill', () => {
  test('no "all chains" / chain-count / stables sub-line', () => {
    const h = balancePillHtml(79.8, 'SUI $79.05');
    expect(h).not.toContain('chains');
    expect(h).not.toContain('stbl');
    expect(h).not.toContain('multi-bal-sub');
  });
  test('cents are their own green span', () => {
    const h = balancePillHtml(79.8, '');
    expect(h).toContain('79<span class="ski-detail-multi-bal-cents">.80</span>');
  });
  test('whole thousands have no cents', () => {
    expect(balancePillHtml(1234.5, '')).toContain('1,235');
    expect(balancePillHtml(1234.5, '')).not.toContain('multi-bal-cents');
  });
  test('tooltip is escaped', () => {
    expect(balancePillHtml(1, '"<x>')).toContain('title="&quot;&lt;x&gt;"');
  });
});
