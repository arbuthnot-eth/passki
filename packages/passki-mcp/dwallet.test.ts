import { describe, expect, test } from 'bun:test';
import { TOOLS } from './index.mjs';

describe('@passki/mcp: no voucher tools (dWallets are paid by their owner, not a Passki treasury)', () => {
  test('passki_dwallet_sponsor / _quote / _voucher_status are gone', () => {
    const names = (TOOLS as Array<{ name: string }>).map((t) => t.name);
    expect(names.filter((n) => n.startsWith('passki_dwallet_'))).toEqual([]);
  });
});
