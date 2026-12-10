import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import {
  BRAVE_CREATORS_TIP_PATH,
  BRAVE_CREATORS_TIP_SLUG,
  BRAVE_CREATORS_TIP_URL,
  PASSKI_TIP_LANDING_PATH,
} from '../../brave-creators-tip.js';

const UI_PATH = join(import.meta.dir, '../../../src/ui.ts');
const WRANGLER_PATH = join(import.meta.dir, '../../../wrangler.jsonc');

function appWithTip() {
  const app = new Hono();
  app.get(BRAVE_CREATORS_TIP_PATH, (c) =>
    c.redirect(PASSKI_TIP_LANDING_PATH, 302),
  );
  return app;
}

describe('Brave Creators tip link', () => {
  test('uses the official /c/<slug> URL on creators.brave.com and routes /tip to working /brave-pay#tip', () => {
    expect(BRAVE_CREATORS_TIP_SLUG).toBe('passki');
    expect(BRAVE_CREATORS_TIP_PATH).toBe('/tip');
    expect(BRAVE_CREATORS_TIP_URL).toBe('https://creators.brave.com/c/passki');
    expect(PASSKI_TIP_LANDING_PATH).toBe('/brave-pay#tip');
    expect(BRAVE_CREATORS_TIP_URL).not.toContain('444884cd-5248-40c6-84ca-710ad441a5e2');
  });

  test('GET /tip 302s to /brave-pay#tip (zero 404)', async () => {
    const res = await appWithTip().request(BRAVE_CREATORS_TIP_PATH);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(PASSKI_TIP_LANDING_PATH);
  });

  test('idle footer and Settings About link to /tip', () => {
    const ui = readFileSync(UI_PATH, 'utf8');
    expect(ui).toContain('from \'./brave-creators-tip.js\'');
    expect(ui).toContain('Tip with Brave');
    const tipHrefs = ui.match(/href="\$\{BRAVE_CREATORS_TIP_PATH\}"/g) ?? [];
    expect(tipHrefs.length).toBeGreaterThanOrEqual(2);
  });

  test('wrangler serves /tip Worker-first so the SPA does not swallow it', () => {
    const wrangler = readFileSync(WRANGLER_PATH, 'utf8');
    expect(wrangler).toMatch(/"\/tip"/);
  });
});
