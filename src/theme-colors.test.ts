import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

/** Passki is black, silver, white and pink. Chain and brand marks keep their own colors. */
const FILES = [
  'public/styles.css', 'public/brave-pay.html', 'public/embed.html', 'src/embed.ts',
  ...['agent-human-page', 'callable-names-page', 'creator-license-page', 'demo-page', 'developers-page', 'ens-audit-page', 'handle-profile', 'owner-dashboard-page', 'paid-inbox', 'shows-page', 'spend-inbox-pages', 'spend-mandate-page', 'web4-open-models'].map((f) => `src/server/${f}.ts`),
  ...['send-intent', 'buy-calls', 'ika-create-sheet'].map((f) => `src/client/${f}.ts`),
];
const BRAND = /--sol|--eth|--sui|-chain|btc|google|discord|apple|purple|theme-keep/i;
const COLOR = /(?<!&)#[0-9a-f]{6}\b|rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+/gi;

const isBlueOrPurple = (c: string) => {
  const [r, g, b] = c[0] === '#' ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : c.match(/\d+/g)!.map(Number);
  return b! - Math.min(r!, g!) >= 40 && b! >= r! && b! >= g! && b! >= 60; // green still means "it worked"
};

describe('Passki colors', () => {
  test('no page uses the old blue or purple', () => {
    const left: string[] = [];
    for (const f of FILES) {
      let rule = '';
      readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').split('\n').forEach((line, i) => {
        if (line.includes('{')) rule = line;
        if (BRAND.test(rule) || BRAND.test(line)) return;
        for (const c of line.match(COLOR) ?? []) if (isBlueOrPurple(c)) left.push(`${f}:${i + 1} ${c}`);
      });
    }
    expect(left).toEqual([]);
  });

  test('passkey icons and the named-account mark are pink', () => {
    const ui = readFileSync(new URL('ui.ts', import.meta.url), 'utf8');
    const icons = [ui.match(/const SOCIAL_ICON_PASSKEY = .*/)![0], ui.split("} else if (variant === 'blue-square') {")[1]!.split('\n')[1]!, readFileSync(new URL('brave-passkey.ts', import.meta.url), 'utf8').match(/PASSKEY_WALLET_ICON_SVG = .*/)![0]];
    for (const icon of icons) expect((icon.match(COLOR) ?? []).filter(isBlueOrPurple)).toEqual([]);
  });

  test('a finished payment is still green', () => {
    const read = (f: string) => readFileSync(new URL(`client/${f}.ts`, import.meta.url), 'utf8');
    expect(read('send-intent').match(/status\.style\.color = '#7dd3a8'/g)?.length).toBe(2);
    expect(read('buy-calls')).toContain("'Paid. Your calls are ready.', '#7dd3a8'");
    expect(read('buy-calls')).toContain("'Your last purchase is finished.', '#7dd3a8'");
  });

  test('characters written as codes, like the X logo, are intact', () => {
    for (const f of FILES) expect(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).not.toMatch(/&#[0-9]*[a-f]+[0-9a-f]*;/i);
  });
});
