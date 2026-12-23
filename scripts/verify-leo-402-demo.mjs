#!/usr/bin/env node
/**
 * Live post-deploy verifier for Passki's Brave Leo BYOM + dual-rail HTTP 402 demo.
 *
 * Read-only / zero-spend: proves every public surface needed before filing the
 * upstream Brave Leo 402 issue works live on https://passki.xyz (or any origin).
 *
 * Usage:
 *   node scripts/verify-leo-402-demo.mjs
 *   node scripts/verify-leo-402-demo.mjs --origin https://passki.xyz --require-base
 *   node scripts/verify-leo-402-demo.mjs --json
 */
import { pathToFileURL } from 'node:url';

const DEFAULT_ORIGIN = 'https://passki.xyz';
const PROBE_PASS_HASH = 'a'.repeat(64);

function decodeBase64Json(headerValue) {
  if (!headerValue) return null;
  try {
    return JSON.parse(Buffer.from(headerValue.trim(), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function findBaseUsdcAccept(decoded) {
  const accepts = Array.isArray(decoded?.accepts) ? decoded.accepts : [];
  return accepts.find((a) => a && a.network === 'eip155:8453' && a.scheme === 'exact') ?? null;
}

export async function verifyLeoDemo(origin = DEFAULT_ORIGIN, opts = {}) {
  const fetchImpl = opts.fetch ?? fetch;
  const requireBase = Boolean(opts.requireBase);
  const skipStream = Boolean(opts.skipStream);
  const base = origin.replace(/\/+$/, '');
  const checks = [];

  // 1. GET /api/ai/v1/models — Brave Leo BYOM metadata, streaming flag, privacy flag
  try {
    const res = await fetchImpl(`${base}/api/ai/v1/models`);
    const body = await res.json().catch(() => null);
    const hasModel = Array.isArray(body?.data) && body.data.some((m) => m?.id === 'deepseek-v4.1-flash-1214');
    const streaming = body?.passki?.streaming === true;
    const byom = typeof body?.passki?.prepaidPass?.braveLeoByom === 'string';
    const maxBytes = body?.passki?.prepaidPass?.maxPromptBytes;
    const zeroRetention = body?.passki?.privacy?.storesPrompts === false;
    const ok = res.ok && hasModel && streaming && byom && maxBytes === 16000 && zeroRetention;
    checks.push({
      id: 'models_byom_metadata',
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? `deepseek-v4.1-flash-1214, streaming=true, maxPromptBytes=${maxBytes}, storesPrompts=false`
        : `HTTP ${res.status}, hasModel=${hasModel}, streaming=${streaming}, byom=${byom}, maxBytes=${maxBytes}, zeroRetention=${zeroRetention}`,
    });
  } catch (err) {
    checks.push({ id: 'models_byom_metadata', status: 'fail', detail: String(err?.message || err) });
  }

  // 2. GET /privacy — Brave Leo BYOM data-handling disclosure
  try {
    const res = await fetchImpl(`${base}/privacy`);
    const html = await res.text();
    const ok = res.ok && html.includes('Brave Leo') && html.includes('does not store');
    checks.push({
      id: 'privacy_disclosure',
      status: ok ? 'pass' : 'fail',
      detail: ok ? 'HTTP 200 with Brave Leo zero-retention disclosure' : `HTTP ${res.status}, missing Brave Leo disclosure text`,
    });
  } catch (err) {
    checks.push({ id: 'privacy_disclosure', status: 'fail', detail: String(err?.message || err) });
  }

  // 3. POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214 — 402 with SuiPay MPP + optional Base x402 v2
  try {
    const res = await fetchImpl(`${base}/api/ai/v1/openrouter/deepseek-v4.1-flash-1214`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'Say hi.' }),
    });
    const wwwAuth = res.headers.get('www-authenticate') || '';
    const payReq = res.headers.get('payment-required');
    const decoded = decodeBase64Json(payReq);
    const baseAccept = findBaseUsdcAccept(decoded);
    const hasSuiPay = res.status === 402 && /Payment\b/i.test(wwwAuth) && /method="sui"/i.test(wwwAuth);
    const hasBase = Boolean(baseAccept && String(baseAccept.amount) === '5000');
    await res.body?.cancel();
    if (!hasSuiPay) {
      checks.push({
        id: 'paid_ai_402_rails',
        status: 'fail',
        detail: `expected HTTP 402 with SuiPay WWW-Authenticate, got HTTP ${res.status}`,
      });
    } else if (hasBase) {
      checks.push({
        id: 'paid_ai_402_rails',
        status: 'pass',
        detail: `HTTP 402 dual-rail: SuiPay MPP + Base USDC x402 v2 ($0.005 -> ${baseAccept.payTo})`,
      });
    } else {
      checks.push({
        id: 'paid_ai_402_rails',
        status: requireBase ? 'fail' : 'warn',
        detail: 'HTTP 402 SuiPay MPP live, but PAYMENT-REQUIRED (Base eip155:8453) absent — deploy master and set AI_BASE_PAYOUT_ADDRESS',
      });
    }
  } catch (err) {
    checks.push({ id: 'paid_ai_402_rails', status: 'fail', detail: String(err?.message || err) });
  }

  // 4. POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash — 402 for $0.50 100-call prepaid pass
  try {
    const res = await fetchImpl(`${base}/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/${PROBE_PASS_HASH}`, {
      method: 'POST',
    });
    const wwwAuth = res.headers.get('www-authenticate') || '';
    const payReq = res.headers.get('payment-required');
    const decoded = decodeBase64Json(payReq);
    const baseAccept = findBaseUsdcAccept(decoded);
    const hasSuiPay = res.status === 402 && /Payment\b/i.test(wwwAuth);
    const hasBase = Boolean(baseAccept && String(baseAccept.amount) === '500000');
    await res.body?.cancel();
    if (!hasSuiPay) {
      checks.push({
        id: 'prepaid_pass_402_rails',
        status: 'fail',
        detail: `expected HTTP 402 for $0.50 pass, got HTTP ${res.status}`,
      });
    } else if (hasBase) {
      checks.push({
        id: 'prepaid_pass_402_rails',
        status: 'pass',
        detail: `HTTP 402 $0.50 pass dual-rail: SuiPay MPP + Base USDC x402 v2 (-> ${baseAccept.payTo})`,
      });
    } else {
      checks.push({
        id: 'prepaid_pass_402_rails',
        status: requireBase ? 'fail' : 'warn',
        detail: 'HTTP 402 $0.50 pass SuiPay live, Base USDC x402 v2 absent (set AI_BASE_PAYOUT_ADDRESS)',
      });
    }
  } catch (err) {
    checks.push({ id: 'prepaid_pass_402_rails', status: 'fail', detail: String(err?.message || err) });
  }

  // 5. POST /api/ai/v1/chat/completions (stream: true) — OpenAI SSE chunks for Brave Leo BYOM
  if (!skipStream) {
    try {
      const res = await fetchImpl(`${base}/api/ai/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash-1214',
          stream: true,
          max_tokens: 64,
          messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        }),
      });
      const ct = res.headers.get('content-type') || '';
      const text = await res.text();
      const isSse = res.status === 200 && ct.includes('text/event-stream');
      const hasChunk = text.includes('"object":"chat.completion.chunk"');
      const hasDone = text.includes('data: [DONE]');
      if (res.status === 429) {
        checks.push({ id: 'leo_byom_sse_stream', status: 'warn', detail: 'HTTP 429 daily free quota hit on this IP (pass a prepaid pass to verify streaming)' });
      } else {
        const ok = isSse && hasChunk && hasDone;
        checks.push({
          id: 'leo_byom_sse_stream',
          status: ok ? 'pass' : 'fail',
          detail: ok
            ? 'HTTP 200 text/event-stream with OpenAI chat.completion.chunk frames + [DONE]'
            : `HTTP ${res.status}, content-type=${ct}, hasChunk=${hasChunk}, hasDone=${hasDone}`,
        });
      }
    } catch (err) {
      checks.push({ id: 'leo_byom_sse_stream', status: 'fail', detail: String(err?.message || err) });
    }
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, origin: base, checkedAt: new Date().toISOString(), checks };
}

function parseCliArgs(argv) {
  let origin = DEFAULT_ORIGIN;
  let requireBase = false;
  let json = false;
  let skipStream = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--origin' && argv[i + 1]) origin = argv[++i];
    else if (arg === '--require-base') requireBase = true;
    else if (arg === '--json') json = true;
    else if (arg === '--skip-stream') skipStream = true;
  }
  return { origin, requireBase, json, skipStream };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = await verifyLeoDemo(opts.origin, opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Passki Brave Leo + HTTP 402 Live Check (${report.origin})`);
    for (const c of report.checks) {
      const badge = c.status === 'pass' ? 'PASS' : c.status === 'warn' ? 'WARN' : 'FAIL';
      console.log(`  [${badge}] ${c.id}: ${c.detail}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}
