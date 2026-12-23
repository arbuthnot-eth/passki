import { describe, expect, test } from 'bun:test';
import { handleSigninStat, parseSigninMethod } from './signin-stat.js';

const sink = () => {
  const points: { blobs: string[]; doubles: number[]; indexes: string[] }[] = [];
  return { points, ds: { writeDataPoint: (p: (typeof points)[number]) => { points.push(p); } } };
};

describe('anonymous sign-in method counter', () => {
  test('accepts allowlisted methods', () => {
    expect(parseSigninMethod({ method: 'passkey' })).toBe('passkey');
    expect(parseSigninMethod({ method: 'google' })).toBe('google');
  });

  test('rejects anything else', () => {
    expect(parseSigninMethod({ method: '<script>' })).toBeNull();
    expect(parseSigninMethod('nope')).toBeNull();
    expect(parseSigninMethod(null)).toBeNull();
    expect(parseSigninMethod({ method: 'toString' })).toBeNull();
  });

  test('oversized body → 400, nothing written', () => {
    const { points, ds } = sink();
    expect(handleSigninStat('x'.repeat(10_000), ds).status).toBe(400);
    expect(points.length).toBe(0);
  });

  test('bad JSON → 400', () => {
    const { points, ds } = sink();
    expect(handleSigninStat('{not json', ds).status).toBe(400);
    expect(points.length).toBe(0);
  });

  test('valid body → 204 and exactly one data point (method only)', () => {
    const { points, ds } = sink();
    expect(handleSigninStat('{"method":"passkey"}', ds).status).toBe(204);
    expect(points).toEqual([{ blobs: ['signin', 'passkey', ''], doubles: [0], indexes: ['signin'] }]);
  });

  test('missing dataset binding → 204, no throw', () => {
    expect(handleSigninStat('{"method":"passkey"}', undefined).status).toBe(204);
  });
});
