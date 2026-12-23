#!/usr/bin/env node
/**
 * Print Passki usage for the last N days (default 30) from the `passki_usage`
 * Analytics Engine dataset written by src/server/usage-stat.ts.
 *
 *   node scripts/usage-stats.ts            # last 30 days
 *   node scripts/usage-stats.ts 7 --json   # last 7 days as JSON
 *
 * Node, not Bun: the Bun snap cannot read the wrangler login in ~/.config.
 *
 * Auth: CLOUDFLARE_API_TOKEN (Account Analytics: Read) if set, else the token
 * `npx wrangler login` saved. Account: CLOUDFLARE_ACCOUNT_ID, else Passki's.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || '6a10ee79fe9d21b5e2c3155ce8690742';
const args = process.argv.slice(2);
const days = Math.max(1, Math.min(90, Number(args.find((a) => /^\d+$/.test(a)) ?? 30)));
const asJson = args.includes('--json');

function token(): string {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  for (const p of ['.config/.wrangler/config/default.toml', '.wrangler/config/default.toml', 'Library/Preferences/.wrangler/config/default.toml']) {
    try {
      const m = readFileSync(join(homedir(), p), 'utf8').match(/^oauth_token\s*=\s*"([^"]+)"/m);
      if (m) return m[1]!;
    } catch { /* try the next place */ }
  }
  throw new Error('No Cloudflare token: set CLOUDFLARE_API_TOKEN or run `npx wrangler login`');
}

async function sql<T>(query: string): Promise<T[]> {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token()}` },
    body: query,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Analytics Engine SQL ${res.status}: ${text.slice(0, 300)}`);
  return (JSON.parse(text) as { data: T[] }).data;
}

const since = `timestamp > NOW() - INTERVAL '${days}' DAY`;
type Row = { event: string; detail: string; rail: string; n: string | number; usd: string | number };
const rows = await sql<Row>(`
  SELECT blob1 AS event, blob2 AS detail, blob3 AS rail,
         SUM(_sample_interval) AS n, SUM(_sample_interval * double1) AS usd
  FROM passki_usage WHERE ${since}
  GROUP BY event, detail, rail ORDER BY event, n DESC`);
const daily = await sql<{ day: string; event: string; n: string | number }>(`
  SELECT toStartOfDay(timestamp) AS day, blob1 AS event, SUM(_sample_interval) AS n
  FROM passki_usage WHERE ${since}
  GROUP BY day, event ORDER BY day`);

const clean = rows.map((r) => ({ event: r.event, detail: r.detail, rail: r.rail, count: Number(r.n), usd: Math.round(Number(r.usd) * 1e6) / 1e6 }));
if (asJson) {
  console.log(JSON.stringify({ days, rows: clean, daily: daily.map((d) => ({ day: d.day.slice(0, 10), event: d.event, count: Number(d.n) })) }, null, 2));
} else {
  const totals = new Map<string, { count: number; usd: number }>();
  for (const r of clean) {
    const t = totals.get(r.event) ?? { count: 0, usd: 0 };
    t.count += r.count; t.usd += r.usd;
    totals.set(r.event, t);
  }
  console.log(`Passki usage, last ${days} days`);
  if (!clean.length) console.log('  (nothing recorded yet)');
  for (const [event, t] of totals) console.log(`  ${event.padEnd(11)} ${String(t.count).padStart(6)}${t.usd ? `   $${t.usd.toFixed(4)}` : ''}`);
  const revenue = [...totals.values()].reduce((s, t) => s + t.usd, 0);
  if (revenue) console.log(`  ${'revenue'.padEnd(11)} ${''.padStart(6)}   $${revenue.toFixed(4)}`);
  if (clean.length) {
    console.log('\nBy detail:');
    for (const r of clean) console.log(`  ${r.event.padEnd(11)} ${(r.detail || '-').padEnd(28)} ${(r.rail || '-').padEnd(10)} ${String(r.count).padStart(6)}${r.usd ? `   $${r.usd.toFixed(4)}` : ''}`);
  }
}
