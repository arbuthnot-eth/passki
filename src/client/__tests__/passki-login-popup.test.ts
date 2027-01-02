import { describe, expect, test } from 'bun:test';
import { validOrigin, validReturnTo, parseLoginPopupParams } from '../passki-login-params.js';

describe('passki-login-popup URL validation', () => {
  test('validOrigin accepts https and localhost, rejects others', () => {
    expect(validOrigin('https://passki.xyz')).toBe('https://passki.xyz');
    expect(validOrigin('http://localhost:8787')).toBe('http://localhost:8787');
    expect(validOrigin('http://passki.xyz')).toBeNull();
    expect(validOrigin('https://passki.xyz/mandates')).toBeNull();
    expect(validOrigin('javascript:alert(1)')).toBeNull();
  });

  test('validReturnTo only allows same-origin return URLs on passki', () => {
    const url = 'https://passki.xyz/mandates?owner=brando&agent=juno-agent';
    expect(validReturnTo(url, 'https://passki.xyz', 'https://passki.xyz')).toBe(url);
    expect(validReturnTo('/mandates?owner=brando', 'https://passki.xyz', 'https://passki.xyz')).toBe('https://passki.xyz/mandates?owner=brando');
    // Cross-origin return_to must be rejected (prevents open redirect)
    expect(validReturnTo('https://evil.example/steal', 'https://passki.xyz', 'https://passki.xyz')).toBeNull();
    // Third-party relying site cannot use same-tab sessionStorage redirect mode
    expect(validReturnTo('https://other.example/cb', 'https://other.example', 'https://passki.xyz')).toBeNull();
    expect(validReturnTo('javascript:alert(1)', 'https://passki.xyz', 'https://passki.xyz')).toBeNull();
  });

  test('parseLoginPopupParams validates bound mandate nonce and return_to', () => {
    const nonce = 'm1c' + 'ab'.repeat(32);
    const search = '?passki_login=1&origin=' + encodeURIComponent('https://passki.xyz')
      + '&nonce=' + encodeURIComponent(nonce)
      + '&return_to=' + encodeURIComponent('https://passki.xyz/mandates?owner=brando');
    const p = parseLoginPopupParams(search, 'https://passki.xyz');
    expect(p.valid).toBe(true);
    expect(p.origin).toBe('https://passki.xyz');
    expect(p.nonce).toBe(nonce);
    expect(p.returnTo).toBe('https://passki.xyz/mandates?owner=brando');

    expect(parseLoginPopupParams('?passki_login=1&origin=https://passki.xyz&nonce=short', 'https://passki.xyz').valid).toBe(false);
  });
});
