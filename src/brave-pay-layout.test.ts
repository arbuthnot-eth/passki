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

describe('/brave-pay says what it is', () => {
  test('one title and headline for the one thing it is: the Brave Wallet private checkout demo', () => {
    expect(html).toContain('<title>Brave Pay demo — private x402 checkout for Brave Wallet · Passki</title>');
    expect(html).toMatch(/<h1>Private checkout for Brave Wallet<\/h1>/);
    expect(html).toContain('https://github.com/brave/brave-browser/issues/62625');
  });
  test('the demo comes first and the tip jar last', () => {
    const order = ['simulator', 'detector', 'sweep', 'search', 'architecture', 'tip'].map((id) => html.indexOf(`<section class="section" id="${id}">`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  test('gift cards live on /spend only (one place for each thing)', () => {
    expect(html).not.toContain('id="cryptorefills"');
    expect(html).not.toContain('runCryptorefillsEnsQuote');
    expect(html).toContain('href="/spend"');
  });
});

describe('links to the demo use its real address and name', () => {
  test('no page links to the /brave redirect as "Workbench"', () => {
    for (const f of ['./server/spend-inbox-pages.ts', './server/ens-audit-page.ts']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src).not.toMatch(/href="\/brave"|passki\.xyz\/brave'/);
      expect(src).not.toContain('Workbench</a>');
    }
  });
});

describe('/brave-pay copy', () => {
  test('no stale section numbers, episode tags or internal module names in what visitors read', () => {
    const kickers = [...html.matchAll(/<div class="section-kicker">([^<]*)<\/div>/g)].map((m) => m[1]);
    expect(kickers.some((k) => /Section \d|Ep\. \d/.test(k))).toBe(false);
    // The page's only script sits after the markup; the code map's arch-file lines name real files on purpose.
    const markup = html.slice(0, html.indexOf('<script>'));
    const visible = markup.split('\n').filter((line) => !line.includes('class="arch-file"')).join('\n');
    expect(visible).not.toContain('weavile');
  });
});
