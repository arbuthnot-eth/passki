/**
 * 60-Second Live Technical Due-Diligence Workbench (`GET /demo`).
 *
 * Runs four real, read-only live checks directly against Passki's production endpoints
 * (RFC 9421 ML-DSA-65 KYA, HTTP 402 SuiPay MPP challenge decoding, 19-capability
 * Cloudflare Code-Mode MCP catalog, and anchored selective-disclosure PQ receipt verification)
 * with zero signup, zero external scripts, and strict `textContent`-only rendering.
 */
export function renderDemoPageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Passki — 60-Second Live Agent Stack Proof</title>
<meta name="description" content="Verify Passki live in 60 seconds: RFC 9421 ML-DSA-65 KYA, HTTP 402 SuiPay MPP, Cloudflare Code-Mode MCP, and selective-disclosure post-quantum receipts." />
<style>
  :root {
    --bg: #070b14;
    --panel: #0d1424;
    --panel-2: #111b30;
    --border: rgba(148, 163, 184, 0.16);
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --green: #34d399;
    --amber: #fbbf24;
    --red: #f87171;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: var(--sans);
    background: radial-gradient(1200px 600px at 20% -10%, rgba(56, 189, 248, 0.12), transparent 60%), var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 36px 20px 72px; }
  header { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 28px; }
  h1 { margin: 0 0 8px; font-size: clamp(1.6rem, 3vw, 2.25rem); letter-spacing: -0.02em; }
  .sub { margin: 0; color: var(--muted); max-width: 680px; font-size: 0.98rem; }
  .bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  button, .btn-link {
    font: inherit;
    font-weight: 600;
    font-size: 0.9rem;
    padding: 10px 16px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--panel-2);
    color: var(--text);
    cursor: pointer;
    text-decoration: none;
    transition: border-color .15s, transform .08s;
  }
  button.primary {
    background: linear-gradient(135deg, #0284c7, #0ea5e9);
    border-color: rgba(56, 189, 248, 0.5);
    color: #fff;
  }
  button:hover, .btn-link:hover { border-color: var(--accent); }
  button:active { transform: translateY(1px); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(440px, 1fr)); gap: 18px; }
  @media (max-width: 520px) { .grid { grid-template-columns: 1fr; } }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .card h2 { margin: 0; font-size: 1.05rem; letter-spacing: -0.01em; }
  .badge {
    font-family: var(--mono);
    font-size: 0.75rem;
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid var(--border);
    color: var(--muted);
    background: rgba(15, 23, 42, 0.8);
  }
  .badge.pass { color: var(--green); border-color: rgba(52, 211, 153, 0.4); }
  .badge.warn { color: var(--amber); border-color: rgba(251, 191, 36, 0.4); }
  .badge.fail { color: var(--red); border-color: rgba(248, 113, 113, 0.4); }
  .desc { margin: 0; font-size: 0.88rem; color: var(--muted); }
  .row { display: flex; gap: 8px; flex-wrap: wrap; }
  input {
    flex: 1;
    min-width: 180px;
    padding: 8px 11px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: #060a12;
    color: var(--text);
    font-family: var(--mono);
    font-size: 0.84rem;
  }
  pre {
    margin: 0;
    padding: 12px;
    border-radius: 10px;
    background: #050810;
    border: 1px solid rgba(148, 163, 184, 0.12);
    font-family: var(--mono);
    font-size: 0.78rem;
    overflow: auto;
    max-height: 280px;
    white-space: pre-wrap;
    word-break: break-word;
    color: #cbd5e1;
  }
  .snippet { margin-top: 24px; }
  footer { margin-top: 28px; color: var(--muted); font-size: 0.85rem; display: flex; flex-wrap: wrap; gap: 14px; justify-content: space-between; }
  footer a { color: var(--accent); text-decoration: none; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Passki — 60-Second Live Stack Proof</h1>
        <p class="sub">Zero signup, zero keys. Every button below hits live production endpoints on Cloudflare Workers + Sui Mainnet and inspects the real cryptographic payloads.</p>
      </div>
      <div class="bar">
        <button id="run-all" class="primary" type="button">Run All 4 Live Proofs</button>
        <a class="btn-link" href="/ai">Try DeepSeek 1214</a>
        <a class="btn-link" href="/?buy=deepseek">Buy 100 Calls ($0.50)</a>
        <a class="btn-link" href="/developers">Developer Docs</a>
        <a class="btn-link" href="https://github.com/arbuthnot-eth/passki" target="_blank" rel="noreferrer">GitHub</a>
      </div>
    </header>

    <section class="grid">
      <article class="card">
        <div class="card-head">
          <h2>1. RFC 9421 ML-DSA-65 KYA &amp; Human Approval</h2>
          <span id="kya-status" class="badge">idle</span>
        </div>
        <p class="desc">Fetches live post-quantum ML-DSA-65 JWKS and passkey human-approval attestation for an agent palias.</p>
        <div class="row">
          <input id="kya-agent" value="juno-agent" aria-label="Agent handle" />
          <button id="run-kya" type="button">Check KYA</button>
        </div>
        <pre id="kya-out">Click "Check KYA" to inspect /api/kya/jwks/juno-agent and /api/agent-human/agent/juno-agent.</pre>
      </article>

      <article class="card">
        <div class="card-head">
          <h2>2. HTTP 402 SuiPay MPP Challenge (DeepSeek V4.1 Flash 1214)</h2>
          <span id="suipay-status" class="badge">idle</span>
        </div>
        <p class="desc">Probes Passki&rsquo;s live $0.005 USDC DeepSeek V4.1 Flash 1214 route on Cloudflare Workers AI and decodes the real <code>WWW-Authenticate: Payment</code> offer + KYA boundary headers.</p>
        <div class="row">
          <button id="run-suipay" type="button">Probe 402 Challenge</button>
        </div>
        <pre id="suipay-out">Click "Probe 402 Challenge" to inspect GET terms + POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214.</pre>
      </article>

      <article class="card">
        <div class="card-head">
          <h2>3. Cloudflare Code-Mode MCP Catalog</h2>
          <span id="cap-status" class="badge">idle</span>
        </div>
        <p class="desc">Loads <code>/api/capabilities.json</code> and filters the compact search+execute index used by hosted <code>/mcp</code>.</p>
        <div class="row">
          <input id="cap-query" placeholder="Filter capabilities (e.g. deepseek, stealth, kya)" aria-label="Filter capabilities" />
          <button id="run-cap" type="button">Load Catalog</button>
        </div>
        <pre id="cap-out">Click "Load Catalog" to inspect /api/capabilities.json.</pre>
      </article>

      <article class="card">
        <div class="card-head">
          <h2>4. Selective-Disclosure Anchored PQ Receipt</h2>
          <span id="receipt-status" class="badge">idle</span>
        </div>
        <p class="desc">Verifies a Merkle-rooted, ML-DSA-65 signed mainnet receipt batch anchored on Passki without leaking stealth identity.</p>
        <div class="row">
          <input id="receipt-id" value="rb-20261221T082950Z-a319693503cbb37c" aria-label="Receipt batch ID" />
          <button id="run-receipt" type="button">Verify Batch</button>
        </div>
        <pre id="receipt-out">Click "Verify Batch" to inspect /api/receipts/batch/&lt;id&gt;.</pre>
      </article>
    </section>

    <section class="card snippet">
      <div class="card-head">
        <h2>Drop-in Verification on Cloudflare Workers / Hono (<code>@passki/verify</code>)</h2>
        <span class="badge pass">0 deps · MIT</span>
      </div>
      <pre>import { Hono } from 'hono';
import { honoAgent } from '@passki/verify'; // or curl -fsSLO https://passki.xyz/passki-verify.mjs

const app = new Hono();
app.use('/api/*', honoAgent({ origin: 'https://your-site.example', human: true, maxAutonomousUsd: 5 }));
app.get('/api/whoami', (c) => c.json(c.get('agent'))); // { name, agentUrl, human, decision, reusable }</pre>
    </section>

    <footer>
      <span>Passki — Mainnet Beta (MIT) · Zero server-held user or agent private keys</span>
      <span><a href="/ai">/ai</a> · <a href="/api/capabilities.json">/api/capabilities.json</a> · <a href="/llms.txt">/llms.txt</a> · <a href="/check/brando.passki.eth">/check</a></span>
    </footer>
  </div>

<script>
(function () {
  var origin = window.location.origin;
  var catalogCache = null;

  function setStatus(id, label, cls) {
    var el = document.getElementById(id);
    if (!el) return;
    el.textContent = label;
    el.className = 'badge' + (cls ? ' ' + cls : '');
  }

  function setOut(id, value) {
    var el = document.getElementById(id);
    if (!el) return;
    el.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  }

  function decodeBase64Url(str) {
    var pad = str.replace(/-/g, '+').replace(/_/g, '/');
    while (pad.length % 4) pad += '=';
    return JSON.parse(atob(pad));
  }

  async function runKya() {
    var handle = (document.getElementById('kya-agent').value || 'juno-agent').trim();
    setStatus('kya-status', 'checking…', 'warn');
    try {
      var t0 = performance.now();
      var [jwksRes, humanRes] = await Promise.all([
        fetch(origin + '/api/kya/jwks/' + encodeURIComponent(handle)),
        fetch(origin + '/api/agent-human/agent/' + encodeURIComponent(handle)),
      ]);
      var jwks = await jwksRes.json();
      var human = await humanRes.json().catch(function () { return null; });
      var ms = Math.round(performance.now() - t0);
      setStatus('kya-status', jwksRes.ok ? ('PASS · ' + ms + 'ms') : ('HTTP ' + jwksRes.status), jwksRes.ok ? 'pass' : 'fail');
      setOut('kya-out', { jwksStatus: jwksRes.status, keys: jwks.keys ? jwks.keys.map(function (k) { return { kid: k.kid, alg: k.alg, kty: k.kty, use: k.use }; }) : jwks, humanApproval: human });
    } catch (e) {
      setStatus('kya-status', 'error', 'fail');
      setOut('kya-out', String(e));
    }
  }

  async function runSuiPay() {
    setStatus('suipay-status', 'probing…', 'warn');
    try {
      var t0 = performance.now();
      var endpoint = origin + '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214';
      var [termsRes, res] = await Promise.all([
        fetch(endpoint),
        fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'ping', reasoning_effort: 'low' }),
        }),
      ]);
      var ms = Math.round(performance.now() - t0);
      var terms = await termsRes.json().catch(function () { return null; });
      var www = res.headers.get('www-authenticate') || '';
      var match = www.match(/request="([^"]+)"/);
      var decoded = match ? decodeBase64Url(match[1]) : null;
      var body = await res.json().catch(function () { return null; });
      var ok = res.status === 402 && decoded != null;
      setStatus('suipay-status', ok ? ('402 LIVE · ' + ms + 'ms') : ('HTTP ' + res.status), ok ? 'pass' : 'warn');
      setOut('suipay-out', {
        httpStatus: res.status,
        cloudflareProvider: terms && terms.passki ? {
          provider: terms.passki.provider,
          upstreamModel: terms.passki.upstreamModel,
          license: terms.passki.license,
          available: terms.available,
          pass: terms.pass ? { calls: terms.pass.calls, priceUsd: terms.pass.priceUsd, validDays: terms.pass.validDays } : null,
        } : null,
        kyaBoundary: {
          decision: res.headers.get('x-passki-kya-decision'),
          agent: res.headers.get('x-passki-kya-agent'),
          riskScore: res.headers.get('x-passki-kya-risk-score'),
        },
        offer: body,
        decodedSuiPayChallenge: decoded,
      });
    } catch (e) {
      setStatus('suipay-status', 'error', 'fail');
      setOut('suipay-out', String(e));
    }
  }

  function renderCatalogFilter() {
    if (!catalogCache) return;
    var q = (document.getElementById('cap-query').value || '').trim().toLowerCase();
    var list = catalogCache.capabilities || [];
    var filtered = q ? list.filter(function (c) {
      return JSON.stringify(c).toLowerCase().indexOf(q) !== -1;
    }) : list;
    setOut('cap-out', {
      version: catalogCache.version,
      total: list.length,
      matched: filtered.length,
      capabilities: filtered.map(function (c) {
        return { id: c.id, category: c.category, priceUsd: c.priceUsd, endpoints: (c.endpoints || []).map(function (e) { return e.method + ' ' + e.path; }) };
      }),
    });
  }

  async function runCatalog() {
    setStatus('cap-status', 'loading…', 'warn');
    try {
      var t0 = performance.now();
      var res = await fetch(origin + '/api/capabilities.json');
      catalogCache = await res.json();
      var ms = Math.round(performance.now() - t0);
      var count = (catalogCache.capabilities || []).length;
      setStatus('cap-status', res.ok ? (count + ' CAPS · ' + ms + 'ms') : ('HTTP ' + res.status), res.ok ? 'pass' : 'fail');
      renderCatalogFilter();
    } catch (e) {
      setStatus('cap-status', 'error', 'fail');
      setOut('cap-out', String(e));
    }
  }

  async function runReceipt() {
    var batchId = (document.getElementById('receipt-id').value || '').trim();
    setStatus('receipt-status', 'verifying…', 'warn');
    try {
      var t0 = performance.now();
      var res = await fetch(origin + '/api/receipts/batch/' + encodeURIComponent(batchId));
      var data = await res.json();
      var ms = Math.round(performance.now() - t0);
      var ok = res.ok && data && (data.verified === true || data.ok === true);
      setStatus('receipt-status', ok ? ('VERIFIED · ' + ms + 'ms') : ('HTTP ' + res.status), ok ? 'pass' : 'fail');
      setOut('receipt-out', data);
    } catch (e) {
      setStatus('receipt-status', 'error', 'fail');
      setOut('receipt-out', String(e));
    }
  }

  document.getElementById('run-kya').addEventListener('click', runKya);
  document.getElementById('run-suipay').addEventListener('click', runSuiPay);
  document.getElementById('run-cap').addEventListener('click', runCatalog);
  document.getElementById('cap-query').addEventListener('input', renderCatalogFilter);
  document.getElementById('run-receipt').addEventListener('click', runReceipt);
  document.getElementById('run-all').addEventListener('click', function () {
    Promise.all([runKya(), runSuiPay(), runCatalog(), runReceipt()]);
  });
})();
</script>
</body>
</html>`;
}
