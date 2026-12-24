import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function stripJsoncComments(raw: string): string {
  // Remove // line comments outside string literals and /* */ block comments.
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

describe('wrangler.jsonc compatibility with Cloudflare Agents SDK', () => {
  test('enables WeakRef (compatibility_date >= 2025-05-05 or enable_weak_ref) required by agents >= 0.30', () => {
    const root = resolve(import.meta.dir, '../../..');
    for (const file of ['wrangler.jsonc', 'wrangler.devnet.jsonc']) {
      const wrangler = JSON.parse(stripJsoncComments(readFileSync(resolve(root, file), 'utf8'))) as {
        compatibility_date?: string;
        compatibility_flags?: string[];
      };
      const date = String(wrangler.compatibility_date || '');
      const flags = Array.isArray(wrangler.compatibility_flags) ? wrangler.compatibility_flags : [];

      // Cloudflare Workers enables WeakRef/FinalizationRegistry by default starting 2025-05-05.
      // agents@0.38+ calls `new WeakRef(root)` on every Agent DO init (markLiveRoot); without it,
      // every getAgentByName() call crashes in production with `ReferenceError: WeakRef is not defined`.
      const hasWeakRef = date >= '2025-05-05' || flags.includes('enable_weak_ref');
      expect(hasWeakRef).toBe(true);
      expect(flags).toContain('nodejs_compat');
    }
  });

  test('routes passki.v1.PasskiService through the Worker so native gRPC is not swallowed by SPA assets', () => {
    const root = resolve(import.meta.dir, '../../..');
    const wrangler = JSON.parse(stripJsoncComments(readFileSync(resolve(root, 'wrangler.jsonc'), 'utf8'))) as {
      assets?: { run_worker_first?: string[] };
      compatibility_date?: string;
    };
    expect(wrangler.assets?.run_worker_first).toContain('/passki.v1.PasskiService/*');
    expect(wrangler.assets?.run_worker_first).toContain('/passki.proto');
    expect(String(wrangler.compatibility_date || '') >= '2026-12-17').toBe(true);
  });

  test('advertises native gRPC PasskiService and the live proto schema in agent discovery', async () => {
    const { renderLlmsTxt } = await import('../handle-profile.js');
    const llms = renderLlmsTxt();
    expect(llms).toContain('passki.v1.PasskiService');
    expect(llms).toContain('https://passki.xyz/passki.v1.PasskiService/*');
    expect(llms).toContain('https://passki.xyz/passki.proto');
    expect(llms).toContain('Health');
    expect(llms).toContain('Resolve');
    expect(llms).toContain('Quote');

    const { searchCapabilities } = await import('../capabilities.js');
    const found = searchCapabilities({ query: 'grpc passki.proto' });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.results.some((r) => r.endpoints.some((e) => e.includes('/passki.proto')))).toBe(true);
    expect(found.results.some((r) => r.endpoints.some((e) => e.includes('/passki.v1.PasskiService')))).toBe(true);
  });

  test('renderLlmsTxt and /.well-known/x402.json advertise Passki AI gateway, Brave Leo BYOM, and paid x402 rails', async () => {
    const { renderLlmsTxt } = await import('../handle-profile.js');
    const llms = renderLlmsTxt();
    expect(llms).toContain('https://passki.xyz/api/ai/v1/chat/completions');
    expect(llms).toContain('https://passki.xyz/api/ai/v1/openrouter/chat/completions');
    expect(llms).toContain('https://passki.xyz/.well-known/x402.json');

    const root = resolve(import.meta.dir, '../../..');
    const indexSrc = readFileSync(resolve(root, 'src/server/index.ts'), 'utf8');
    expect(indexSrc).toContain("id: 'paid-ai-multi-model'");
    expect(indexSrc).toContain("id: 'paid-ai-deepseek'");
    expect(indexSrc).toContain("id: 'paid-ai-prepaid-pass'");
    expect(indexSrc).toContain('app.onError(');
  });
});
