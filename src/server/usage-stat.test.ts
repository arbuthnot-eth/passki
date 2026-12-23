import { describe, expect, test } from 'bun:test';
import { recordUsage, usdcMicrosToUsd, type UsageDataset } from './usage-stat.js';

const sink = () => {
  const points: Parameters<UsageDataset['writeDataPoint']>[0][] = [];
  return { points, ds: { writeDataPoint: (p: (typeof points)[number]) => { points.push(p); } } };
};

describe('usage counter', () => {
  test('writes event, detail, rail and dollars', () => {
    const { points, ds } = sink();
    recordUsage(ds, 'paid_call', 'deepseek-v4.1-flash-1214', 'suipay', 0.005);
    expect(points).toEqual([{ blobs: ['paid_call', 'deepseek-v4.1-flash-1214', 'suipay'], doubles: [0.005], indexes: ['paid_call'] }]);
  });

  test('missing detail, rail and amount become empty and 0', () => {
    const { points, ds } = sink();
    recordUsage(ds, 'signin', 'passkey');
    expect(points[0]).toEqual({ blobs: ['signin', 'passkey', ''], doubles: [0], indexes: ['signin'] });
  });

  test('bad amounts are written as 0, long strings are cut', () => {
    const { points, ds } = sink();
    recordUsage(ds, 'license', 'x'.repeat(500), 'sui-x402', Number.NaN);
    recordUsage(ds, 'license', 'a', 'b', -3);
    expect(points[0]!.blobs[1]!.length).toBe(64);
    expect(points[0]!.doubles).toEqual([0]);
    expect(points[1]!.doubles).toEqual([0]);
  });

  test('no binding and a throwing binding are both silent', () => {
    expect(() => recordUsage(undefined, 'signin', 'passkey')).not.toThrow();
    expect(() => recordUsage({ writeDataPoint: () => { throw new Error('down'); } }, 'signin')).not.toThrow();
  });

  test('USDC micros to dollars', () => {
    expect(usdcMicrosToUsd(5000n)).toBe(0.005);
    expect(usdcMicrosToUsd('500000')).toBe(0.5);
  });
});
