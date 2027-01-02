import { describe, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { parseMandatePrefill, renderMandatesPageHtml } from '../spend-mandate-page.js';

const QUERY = '?owner=brando&agent=juno-agent&asset=USDC&days=7&daily=100000&total=1000000&payees=brando.passki.eth&cats=ai,license,call';
const NOW = new Date(2027, 0, 2, 6, 0).getTime();

function loadPage(search: string) {
  const html = renderMandatesPageHtml();
  const script = html.split('<script>')[1]!.split('<\/script>')[0]!;
  const calls: string[] = [];
  const signins: string[] = [];
  const elements: Record<string, any> = {};
  const cardListeners: Record<string, Array<() => void>> = {};
  const card = {
    addEventListener: (type: string, fn: () => void) => { (cardListeners[type] ??= []).push(fn); },
  };
  for (const id of ['owner', 'agent', 'asset', 'expires', 'daily', 'total', 'payees', 'sign', 'make', 'msg', 'prefill-warning', 'mandate-summary', 'load', 'list']) {
    elements[id] = {
      value: id === 'asset' ? 'USDC' : '', textContent: '', hidden: ['prefill-warning', 'mandate-summary', 'make'].includes(id),
      className: '', disabled: false, parentElement: card, prepend() {}, replaceChildren() {}, appendChild() {},
    };
  }
  const cats = ['ai', 'search', 'license', 'call', 'inbox'].map((value) => ({ value, checked: value === 'ai' || value === 'license' }));
  const document = {
    getElementById: (id: string) => elements[id],
    querySelectorAll: (sel: string) => (sel.includes(':checked') ? cats.filter((c) => c.checked) : cats),
    createElement: () => ({}),
  };
  const fetch = async (url: string) => {
    calls.push('fetch ' + url);
    if (url.startsWith('/api/pq/name/')) return { ok: true, json: async () => ({ pqAddress: '0x' + 'ab'.repeat(32) }) };
    if (url === '/api/mandates/challenge') return { ok: true, json: async () => ({ challenge: 'AAAA', rpId: 'passki.xyz', mandate: { ownerPalias: 'brando.passki.eth' }, loginNonce: 'm1c' + 'ab'.repeat(32) }) };
    return { ok: false, status: 401, json: async () => ({ error: 'a passkey assertion is required' }) };
  };
  const navigator = {
    credentials: {
      get: async () => { calls.push('passkey'); throw Object.assign(new Error('cancel'), { name: 'NotAllowedError' }); },
      create: async () => { calls.push('passkey create'); throw new Error('cancel'); },
    },
  };
  runInNewContext(script, { document, location: { search }, fetch, navigator, window: { PublicKeyCredential: function () {}, Passki: { signIn: async (o) => { calls.push('signin'); signins.push(o && o.nonce); throw new Error('closed'); } } }, setTimeout, clearTimeout, URLSearchParams, URL, Date, BigInt, Uint8Array, TextEncoder, crypto, btoa, atob, console });
  const emit = (type: string) => { for (const fn of cardListeners[type] ?? []) fn(); };
  return { elements, cats, calls, signins, emit };
}

describe('/mandates URL prefill', () => {
  test('fills the juno-agent test mandate, shows a summary, and does not submit', async () => {
    const page = loadPage(QUERY);
    const e = page.elements;
    expect(e.owner.value).toBe('brando');
    expect(e.agent.value).toBe('juno-agent');
    expect(e.asset.value).toBe('USDC');
    expect(e.daily.value).toBe('100000');
    expect(e.total.value).toBe('1000000');
    expect(e.payees.value).toBe('brando.passki.eth');
    expect(page.cats.filter((c) => c.checked).map((c) => c.value)).toEqual(['ai', 'license', 'call']);
    const days = (new Date(e.expires.value).getTime() - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);
    expect(e['mandate-summary'].hidden).toBe(false);
    expect(e['mandate-summary'].textContent).toBe('juno-agent may spend up to $1 total, $0.10/day, only to brando.passki.eth, for 7 days');
    expect(e['prefill-warning'].hidden).toBe(true);
    expect(page.calls.filter((c) => c.includes('POST') || c === 'passkey' || c === 'passkey create')).toEqual([]);
    expect(page.calls.every((c) => c.startsWith('fetch /api/pq/name/') || c === 'fetch /api/mandates/challenge')).toBe(true);

    e.total.value = '2000000';
    page.emit('input');
    expect(e['mandate-summary'].textContent).toContain('$2 total');

    await new Promise((r) => setTimeout(r, 20));
    await e.sign.onclick();
    await new Promise((r) => setTimeout(r, 20));
    expect(page.calls).toContain('signin');
    expect(page.calls).not.toContain('fetch /api/mandates');
    expect(page.calls).not.toContain('passkey');
  });

  test('normalizes names and accepts days or ISO dates', () => {
    const p = parseMandatePrefill('?owner=%40Brando.passki.eth&agent=Juno-Agent&asset=sui&expires=3', NOW);
    expect(p.owner).toBe('brando');
    expect(p.agent).toBe('juno-agent');
    expect(p.asset).toBe('SUI');
    expect(p.expires).toBe('2027-01-05T06:00');
    expect(parseMandatePrefill('?expires=2027-01-09T12:30', NOW).expires).toBe('2027-01-09T12:30');
    expect(parseMandatePrefill('?expires=2027-01-09', NOW).expires?.startsWith('2027-01-0')).toBe(true);
    expect(parseMandatePrefill('', NOW)).toEqual({ invalid: [], present: false });
  });

  test('rejects invalid, duplicate and unsafe values', async () => {
    const xss = encodeURIComponent('<img src=x onerror=alert(1)>');
    const p = parseMandatePrefill(
      '?owner=' + xss + '&agent=ab&asset=BTC&days=-1&daily=1.5&total=0&payees=brando.passki.eth,' + xss + '&cats=ai,admin&owner=brando',
      NOW,
    );
    expect(p.owner).toBeUndefined();
    expect(p.agent).toBeUndefined();
    expect(p.asset).toBeUndefined();
    expect(p.daily).toBeUndefined();
    expect(p.total).toBeUndefined();
    expect(p.payees).toBeUndefined();
    expect(p.cats).toBeUndefined();
    expect(p.invalid.sort()).toEqual(['agent', 'asset', 'cats', 'daily', 'days', 'owner', 'payees', 'total']);
    for (const bad of ['2026-01-01', '2027-02-30', 'tomorrow', '0', '99999']) {
      expect(parseMandatePrefill('?expires=' + bad, NOW).invalid).toContain('expires');
    }
    expect(parseMandatePrefill('?days=7&expires=2027-01-09', NOW).expires).toBeUndefined();
    expect(parseMandatePrefill('?daily=200&total=100', NOW).invalid.sort()).toEqual(['daily', 'total']);

    const page = loadPage('?owner=brando&agent=juno-agent&asset=BTC&days=0&daily=100000&total=1000000&payees=' + xss + '&cats=admin');
    expect(page.elements.payees.value).toBe('');
    expect(page.cats.some((c) => c.checked)).toBe(false);
    expect(page.elements['prefill-warning'].hidden).toBe(false);
    expect(page.elements.asset.value).toBe('');
    await page.elements.sign.onclick();
    expect(page.calls.filter((c) => c.includes('POST') || c === 'passkey' || c === 'passkey create')).toEqual([]);
    expect(page.calls.every((c) => c.startsWith('fetch /api/pq/name/') || c === 'fetch /api/mandates/challenge')).toBe(true);
    expect(page.elements.msg.textContent).toBe('Choose an asset before signing.');
  });

  test('leaves the form unchanged without query parameters', () => {
    const page = loadPage('');
    expect(page.elements.owner.value).toBe('');
    expect(page.cats.filter((c) => c.checked).map((c) => c.value)).toEqual(['ai', 'license']);
    expect(page.elements['mandate-summary'].hidden).toBe(true);
    expect(page.calls.filter((c) => c.includes('POST') || c === 'passkey' || c === 'passkey create')).toEqual([]);
    expect(page.calls.every((c) => c.startsWith('fetch /api/pq/name/') || c === 'fetch /api/mandates/challenge')).toBe(true);
  });

  test('uses same-tab redirect login when signInRedirect is available and resumes on return', async () => {
    const html = renderMandatesPageHtml();
    const script = html.split('<script>')[1]!.split('<\/script>')[0]!;
    const storage = new Map<string, string>();
    const sessionStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    const makeCtx = (redirectResult: unknown = null) => {
      const calls: Array<{ url: string; body?: any }> = [];
      const redirects: Array<{ nonce: string; returnTo: string }> = [];
      const elements: Record<string, any> = {};
      const card = { addEventListener() {} };
      for (const id of ['owner', 'agent', 'asset', 'expires', 'daily', 'total', 'payees', 'sign', 'msg', 'prefill-warning', 'mandate-summary', 'load', 'list']) {
        elements[id] = {
          value: id === 'asset' ? 'USDC' : '', textContent: '', hidden: ['prefill-warning', 'mandate-summary'].includes(id),
          className: '', disabled: false, parentElement: card, prepend() {}, replaceChildren() {}, appendChild() {},
        };
      }
      const cats = ['ai', 'search', 'license', 'call', 'inbox'].map((value) => ({ value, checked: value === 'ai' || value === 'license' }));
      const document = {
        getElementById: (id: string) => elements[id],
        querySelectorAll: (sel: string) => (sel.includes(':checked') ? cats.filter((c) => c.checked) : cats),
        createElement: () => ({}),
      };
      const fetch = async (url: string, init?: { body?: string }) => {
        const body = init?.body ? JSON.parse(init.body) : undefined;
        calls.push({ url, body });
        if (url.startsWith('/api/pq/name/')) return { ok: true, json: async () => ({ pqAddress: '0x' + 'ab'.repeat(32) }) };
        if (url === '/api/mandates/challenge') return { ok: true, json: async () => ({ challenge: 'AAAA', rpId: 'passki.xyz', mandate: { ownerPalias: 'brando.passki.eth' }, loginNonce: 'm1c' + 'ab'.repeat(32) }) };
        if (url === '/api/mandates') return { ok: true, json: async () => ({ ok: true, mandateId: 'md-' + 'a'.repeat(24) }) };
        if (url.startsWith('/api/mandates/owner/')) return { ok: true, json: async () => ({ ok: true, mandates: [] }) };
        return { ok: false, status: 400, json: async () => ({ error: 'unexpected' }) };
      };
      let consumed = false;
      const Passki = {
        signInRedirect: (o: { nonce: string; returnTo: string }) => { redirects.push(o); },
        consumeRedirectResult: () => { if (consumed) return null; consumed = true; return redirectResult; },
      };
      runInNewContext(script, {
        document,
        location: { search: QUERY, href: 'https://passki.xyz/mandates' + QUERY },
        sessionStorage,
        fetch,
        window: { Passki },
        setTimeout, clearTimeout, URLSearchParams, URL, Date, BigInt, Uint8Array, TextEncoder, crypto, btoa, atob, console,
      });
      return { elements, calls, redirects };
    };

    // Step 1: tap Sign in with Passki -> saves pending mandate and redirects same-tab with bound m1c nonce
    const step1 = makeCtx(null);
    await new Promise((r) => setTimeout(r, 20));
    step1.elements.sign.onclick();
    expect(step1.redirects).toHaveLength(1);
    expect(step1.redirects[0]!.nonce).toBe('m1c' + 'ab'.repeat(32));
    expect(step1.redirects[0]!.returnTo).toBe('https://passki.xyz/mandates' + QUERY);
    expect(storage.has('passki:mandate:pending')).toBe(true);

    // Step 2: return with mismatched nonce -> rejected, does not POST /api/mandates
    const savedPending = storage.get('passki:mandate:pending')!;
    const badReturn = makeCtx({ message: 'msg', signature: 'sig', nonce: 'm1c' + 'ff'.repeat(32) });
    await new Promise((r) => setTimeout(r, 20));
    expect(badReturn.calls.some((c) => c.url === '/api/mandates')).toBe(false);
    expect(badReturn.elements.msg.textContent).toBe('Sign in did not match this mandate. Try again.');

    // Step 3: return with matching nonce -> automatically submits POST /api/mandates with bound login
    storage.set('passki:mandate:pending', savedPending);
    const okReturn = makeCtx({ message: 'signed-msg', signature: 'signed-sig', nonce: 'm1c' + 'ab'.repeat(32) });
    await new Promise((r) => setTimeout(r, 30));
    const post = okReturn.calls.find((c) => c.url === '/api/mandates');
    expect(post).toBeDefined();
    expect(post!.body.login).toEqual({ message: 'signed-msg', signature: 'signed-sig' });
    expect(okReturn.elements.msg.textContent).toBe('Mandate signed.');
    expect(storage.has('passki:mandate:pending')).toBe(false);
  });
});
