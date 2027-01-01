/** Owner settings for a callable name. Passkey sign-in via /login.js. */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderCallSchemaHtml(label: string, schema: { name: string; description: string; handler: string; priceUsdcMicros: number; priceMist: number; payeeBinding?: { palias?: string } }): string {
  const safe = esc(label);
  const usdc = schema.priceUsdcMicros ? `${(schema.priceUsdcMicros / 1e6).toFixed(3)} USDC` : '';
  const sui = schema.priceMist ? `${(schema.priceMist / 1e9).toFixed(3)} SUI` : '';
  const price = [usdc, sui].filter(Boolean).join(' / ');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Call ${safe}.passki.eth</title>
<link rel="icon" href="/assets/diamond-192.png" type="image/png">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;font:16px/1.55 Inter,system-ui,sans-serif;color:#f1f5f9;background:#0d0b0e}
main{max-width:720px;margin:0 auto;padding:28px 18px 64px} a{color:#f29bd4}
.card{padding:18px;border-radius:16px;background:#1a161b;border:1px solid rgba(210,211,214,.22);margin-top:14px}
.muted{color:#a2a4aa} code,pre{font-family:ui-monospace,Menlo,monospace;overflow-wrap:anywhere}
pre{background:#120f13;padding:12px;border-radius:12px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
</style></head><body><main>
<p><a href="/u/${safe}">${safe}.passki.eth</a> · <a href="/call/${safe}/settings">Owner settings</a> · <a href="/me">Dashboard</a></p>
<h1>Call my agent</h1>
<p>${esc(schema.description)}</p>
<div class="card">
  <p>Price: <strong>${esc(price || 'set by the owner')}</strong>. Payment goes to the name owner. Agents POST JSON and read the 402 <code>payeeBinding</code>.</p>
  <p class="muted">payeeBinding palias: ${esc(schema.payeeBinding?.palias || schema.name)}</p>
  <p class="muted">Machine schema: send <code>Accept: application/json</code> to this URL, or POST with a prompt.</p>
  <pre>curl -i -X POST https://passki.xyz/call/${safe} -H 'content-type: application/json' -H 'accept: application/json' -d '{"prompt":"hello"}'</pre>
</div>
</main></body></html>`;
}

export function renderCallableSettingsHtml(label: string): string {
  const safe = esc(label);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Call settings · ${safe}.passki.eth</title>
  <link rel="icon" href="/assets/diamond-192.png" type="image/png" />
  <script src="/login.js"></script>
  <style>
    :root { --bg:#0b090b; --panel:#151216; --line:rgba(162,164,170,.18); --text:#eef2f7; --muted:#9b9da4; --silver:#d2d3d6; --pink:#f29bd4; --pink-deep:#c4278a; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font:15px/1.55 Inter,system-ui,-apple-system,sans-serif; }
    a { color:var(--pink); text-decoration:none; } a:hover { text-decoration:underline; }
    .wrap { max-width:720px; margin:0 auto; padding:22px 18px 80px; }
    header { display:flex; justify-content:space-between; align-items:center; gap:12px; margin-bottom:28px; }
    .brand { color:#fff; font-weight:700; }
    h1 { font-size:clamp(1.6rem,4vw,2.2rem); letter-spacing:-.03em; margin:0 0 8px; }
    .lede { color:var(--silver); margin:0 0 22px; }
    form, .card { border:1px solid var(--line); border-radius:14px; padding:16px; background:var(--panel); }
    label { display:block; font-size:.78rem; color:var(--muted); margin:12px 0 4px; }
    input, select, textarea { width:100%; background:#0b090b; color:var(--text); border:1px solid var(--line); border-radius:10px; padding:10px 12px; font:inherit; }
    textarea { min-height:88px; }
    .row { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
    button { margin-top:16px; background:var(--pink-deep); color:#fff; border:1px solid rgba(210,211,214,.45); border-radius:10px; padding:10px 14px; font-weight:700; cursor:pointer; }
    button.alt { background:transparent; color:var(--silver); }
    .status { min-height:1.2em; color:var(--pink); margin-top:10px; }
    .hint { color:var(--muted); font-size:.85rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <a class="brand" href="/">passki.xyz</a>
      <nav><a href="/u/${safe}">Profile</a> · <a href="/call/${safe}">Call page</a> · <a href="/me">Dashboard</a></nav>
    </header>
    <h1>Call settings</h1>
    <p class="lede">Make <strong>${safe}.passki.eth</strong> a paid endpoint. Callers pay your address. Passki never holds the money.</p>
    <p class="hint" id="public-price">Loading the current public price…</p>
    <p class="hint">Sign in with the passkey that owns this name, then save.</p>
    <p><button type="button" class="alt" id="signin">Sign in with passkey</button></p>
    <form id="cfg" hidden>
      <label>Description</label>
      <input id="description" maxlength="280" required />
      <div class="row">
        <div><label>USDC price (micros, 1000000 = $1)</label><input id="usdc" type="number" min="0" step="1" /></div>
        <div><label>SUI price (MIST, 1000000000 = 1 SUI)</label><input id="mist" type="number" min="0" step="1" /></div>
      </div>
      <label>Handler</label>
      <select id="handler">
        <option value="ai">ai — answer as this name</option>
        <option value="forward">forward — HTTPS URL</option>
        <option value="static">static — fixed content</option>
      </select>
      <div id="ai-fields">
        <label>Model</label>
        <select id="model"></select>
        <label>System prompt</label>
        <textarea id="system"></textarea>
      </div>
      <div id="forward-fields" hidden>
        <label>HTTPS URL</label>
        <input id="forward" placeholder="https://example.com/agent" />
      </div>
      <div id="static-fields" hidden>
        <label>Fixed JSON content</label>
        <textarea id="static">{"ok":true}</textarea>
      </div>
      <label>Input schema (JSON)</label>
      <textarea id="inputSchema">{"type":"object","required":["prompt"],"properties":{"prompt":{"type":"string"}}}</textarea>
      <label>Output schema (JSON)</label>
      <textarea id="outputSchema">{"type":"object","properties":{"answer":{"type":"string"}}}</textarea>
      <button type="submit">Save</button>
      <div class="status" id="status"></div>
    </form>
  </div>
  <script>
    const NAME = ${JSON.stringify(label)};
    const status = document.getElementById('status');
    const form = document.getElementById('cfg');
    let login = null;
    const models = ['deepseek-v4.1-flash-1214','glm-5.3','inkling-2-small','qwen3.8-27b','gpt-oss-120b','claude-haiku-5.5','claude-sonnet-5.6','claude-opus-5.6','gpt-5.6-luna','gpt-5.6-terra','grok-4.7','gemma-4-26b-a4b-it','gemma-4-31b-it','glm-5.4'];
    const modelSel = document.getElementById('model');
    models.forEach((m) => { const o = document.createElement('option'); o.value = m; o.textContent = m; modelSel.appendChild(o); });
    function showHandler() {
      const h = document.getElementById('handler').value;
      document.getElementById('ai-fields').hidden = h !== 'ai';
      document.getElementById('forward-fields').hidden = h !== 'forward';
      document.getElementById('static-fields').hidden = h !== 'static';
    }
    document.getElementById('handler').onchange = showHandler;
    async function loadPublic() {
      const r = await fetch('/api/call/' + NAME + '/config');
      if (!r.ok) {
        document.getElementById('public-price').textContent = 'This name is not callable yet. Sign in as the owner to set a price.';
        return;
      }
      const j = await r.json();
      document.getElementById('description').value = j.description || '';
      document.getElementById('usdc').value = j.priceUsdcMicros || 0;
      document.getElementById('mist').value = j.priceMist || 0;
      document.getElementById('handler').value = j.handler || 'ai';
      if (j.model) modelSel.value = j.model;
      if (j.input) document.getElementById('inputSchema').value = JSON.stringify(j.input, null, 2);
      if (j.output) document.getElementById('outputSchema').value = JSON.stringify(j.output, null, 2);
      showHandler();
      const usdc = j.priceUsdcMicros ? (j.priceUsdcMicros / 1e6).toFixed(3) + ' USDC' : '';
      const sui = j.priceMist ? (j.priceMist / 1e9).toFixed(3) + ' SUI' : '';
      document.getElementById('public-price').textContent = 'Current public price: ' + ([usdc, sui].filter(Boolean).join(' / ') || 'not set') + '. Callers pay this name owner.';
    }
    document.getElementById('signin').onclick = async () => {
      status.textContent = 'Waiting for your passkey…';
      try {
        const ch = await (await fetch('/api/call/' + NAME + '/challenge')).json();
        login = await Passki.signIn({ nonce: ch.nonce });
        if ((login.name || '').toLowerCase() !== NAME + '.passki.eth') throw new Error('Sign in as ' + NAME + '.passki.eth');
        login.nonce = ch.nonce;
        form.hidden = false;
        status.textContent = 'Signed in as ' + login.name;
        await loadPublic();
      } catch (e) { status.textContent = (e && (e.message === 'closed' || e.message === 'cancelled')) ? 'Sign-in cancelled.' : (e.message || String(e)); }
    };
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      if (!login) { status.textContent = 'Sign in first.'; return; }
      let inputSchema, outputSchema, staticContent;
      try {
        inputSchema = JSON.parse(document.getElementById('inputSchema').value);
        outputSchema = JSON.parse(document.getElementById('outputSchema').value);
        staticContent = JSON.parse(document.getElementById('static').value);
      } catch { status.textContent = 'Schema and static content must be JSON.'; return; }
      const handler = document.getElementById('handler').value;
      const config = {
        enabled: true,
        description: document.getElementById('description').value,
        priceUsdcMicros: Number(document.getElementById('usdc').value || 0),
        priceMist: Number(document.getElementById('mist').value || 0),
        handler, inputSchema, outputSchema,
        model: modelSel.value,
        systemPrompt: document.getElementById('system').value,
        forwardUrl: document.getElementById('forward').value,
        staticContent,
      };
      const r = await fetch('/api/call/' + NAME + '/config', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: login.message, signature: login.signature, nonce: login.nonce, config }),
      });
      const j = await r.json().catch(() => ({}));
      status.textContent = r.ok ? 'Saved.' : (j.error || 'Save failed');
    };
    loadPublic();
  </script>
</body>
</html>`;
}
