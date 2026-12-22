import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { renderDemoPageHtml } from '../demo-page.js';

describe('/demo 60-second live due-diligence workbench', () => {
  test('renders all four live protocol proofs with safe text rendering', () => {
    const html = renderDemoPageHtml();
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('/api/kya/jwks/juno-agent');
    expect(html).toContain('/api/agent-human/agent/');
    expect(html).toContain('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214');
    expect(html).toContain('/api/capabilities.json');
    expect(html).toContain('/api/receipts/batch/');
    expect(html).toContain('honoAgent');
    expect(html).toContain('Run All 4 Live Proofs');
    expect(html).toContain('href="/ai"');
    expect(html).toContain('href="/?buy=deepseek"');
    expect(html).toContain('cloudflareProvider');
    // Never inject API responses via innerHTML.
    expect(html).not.toContain('.innerHTML');
  });

  test('is wired into src/server/index.ts and wrangler.jsonc run_worker_first', () => {
    const serverSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const wrangler = readFileSync(new URL('../../../wrangler.jsonc', import.meta.url), 'utf8');
    expect(serverSrc).toContain("app.get('/demo'");
    expect(wrangler).toContain('"/demo"');
  });
});
