/**
 * Public sitemap for passki.xyz.
 *
 * Only URLs that return real HTML (static files in public/ or a Worker
 * page such as /ai). Workers Assets serve public/*.html at the
 * extensionless path and 307 /page.html → /page, so the sitemap uses
 * the canonical 200 URLs. Client-only hash routes and the SPA
 * fallback for missing paths are omitted, as are APIs, agent RPC,
 * auth callbacks, admin tools, and one-off setup pages.
 */
export const SITEMAP_ORIGIN = 'https://passki.xyz';

export const SITEMAP_PATHS = [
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
] as const;

export function sitemapXml(origin = SITEMAP_ORIGIN): string {
  const loc = (path: string) => `${origin.replace(/\/$/, '')}${path}`;
  const urls = SITEMAP_PATHS.map(
    (path) => `  <url>\n    <loc>${loc(path)}</loc>\n  </url>`,
  ).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

export function robotsTxt(origin = SITEMAP_ORIGIN): string {
  const sitemap = `${origin.replace(/\/$/, '')}/sitemap.xml`;
  return `# passki.xyz
User-agent: *
Allow: /
Disallow: /api/
Disallow: /agents/
Disallow: /ens-resolver/

Sitemap: ${sitemap}
`;
}

export const SITEMAP_HEADERS = {
  'content-type': 'application/xml; charset=utf-8',
  'cache-control': 'public, max-age=3600',
} as const;

export const ROBOTS_HEADERS = {
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'public, max-age=3600',
} as const;
