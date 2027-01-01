import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import {
  ROBOTS_HEADERS,
  SITEMAP_HEADERS,
  SITEMAP_ORIGIN,
  SITEMAP_PATHS,
  robotsTxt,
  sitemapXml,
} from '../sitemap.js';

function appWithSitemap() {
  const app = new Hono();
  app.get('/sitemap.xml', (c) => c.body(sitemapXml(), 200, SITEMAP_HEADERS));
  app.get('/robots.txt', (c) => c.body(robotsTxt(), 200, ROBOTS_HEADERS));
  return app;
}

describe('passki.xyz sitemap and robots.txt', () => {
  test('lists only public HTML pages with real content', () => {
    const xml = sitemapXml();
    expect(SITEMAP_PATHS).toEqual([
      '/',
      '/ai',
      '/developers',
      '/check',
      '/pay-per-use',
      '/shows',
      '/inbox',
      '/mandates',
      '/me',
      '/demo',
      '/partners',
      '/brave-pay',
      '/embed',
      '/privacy',
      '/manifesto',
    ]);
    for (const path of SITEMAP_PATHS) {
      expect(xml).toContain(`<loc>${SITEMAP_ORIGIN}${path}</loc>`);
    }
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"');
    // APIs, agents, auth, admin, and client-only / dev pages stay out.
    // .html variants 307 to the extensionless canonical URLs, so they
    // are also omitted.
    for (const banned of [
      '/api/',
      '/agents/',
      '/ens-resolver',
      '/.well-known/change-password',
      '/lsp-setup',
      '/whelm-ultron',
      '/encrypt-demo',
      '.html',
      '/#settings',
      'sui.ski',
    ]) {
      expect(xml).not.toContain(banned);
    }
  });

  test('GET /sitemap.xml returns 200 application/xml', async () => {
    const res = await appWithSitemap().request('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') || '').toMatch(/^application\/xml\b/);
    const body = await res.text();
    expect(body).toBe(sitemapXml());
    expect(body).toContain(`${SITEMAP_ORIGIN}/ai`);
    expect(body).not.toContain('/squids');
  });

  test('GET /robots.txt returns 200 and references the sitemap', async () => {
    const res = await appWithSitemap().request('/robots.txt');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') || '').toMatch(/^text\/plain\b/);
    const body = await res.text();
    expect(body).toBe(robotsTxt());
    expect(body).toContain(`Sitemap: ${SITEMAP_ORIGIN}/sitemap.xml`);
    expect(body).toContain('Disallow: /api/');
    expect(body).toContain('Disallow: /agents/');
  });

  // /squids rendered a Walrus blob that has expired; it showed the raw BLOB_NOT_FOUND error as the page.
  test('/squids is retired with a permanent redirect to /demo', () => {
    const src = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    expect(src).toContain("app.get('/squids', (c) => c.redirect('/demo', 301));");
    expect(src).not.toContain('SQUIDS_BLOB');
  });
});
