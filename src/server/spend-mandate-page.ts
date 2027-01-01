/** /mandates — the owner signs a spend mandate with a passkey, sees spend vs cap, and revokes. */
export function renderMandatesPageHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Spend mandates · Passki</title>
<link rel="icon" href="/assets/diamond-192.png" type="image/png">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;padding:28px 18px 48px;font:16px/1.55 Inter,system-ui,-apple-system,sans-serif;color:#e6edf9;background:#090709}
main{width:100%;max-width:720px;margin:0 auto}
h1{font-size:1.6rem;margin:0 0 6px;color:#fff}
h2{font-size:1.05rem;margin:28px 0 10px;color:#e6e6e8}
p,label{color:#b9bbc0}a{color:#f29bd4}
.card{padding:22px;border-radius:18px;background:#171318;border:1px solid rgba(242,155,212,.16);margin-top:16px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media(max-width:640px){.row{grid-template-columns:1fr}}
input,select{width:100%;margin-top:4px;padding:10px 12px;border-radius:10px;border:1px solid rgba(184,185,190,.28);background:#090709;color:#ededee;font:inherit}
input[type=checkbox]{width:auto;margin:0 6px 0 0;padding:0;accent-color:#f29bd4}
.cats{display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;color:#e6e6e8}
.cats label{display:flex;align-items:center;color:#e6e6e8}
.card h2{margin-top:0}
button{min-height:46px;margin-top:14px;padding:0 16px;border:0;border-radius:12px;font:inherit;font-weight:600;cursor:pointer;background:#f29bd4;color:#131013}
button.alt{background:transparent;color:#e6e6e8;border:1px solid rgba(242,155,212,.3)}
button:disabled{opacity:.5;cursor:default}
.muted{color:#92959d;font:12px ui-monospace,monospace;overflow-wrap:anywhere}
.bar{height:8px;border-radius:99px;background:#2a242c;overflow:hidden;margin-top:6px}
.bar>span{display:block;height:100%;background:#f29bd4}
.item{padding:14px 0;border-top:1px solid rgba(184,185,190,.12)}
.item:first-child{border-top:0}
#msg{min-height:1.5em}#msg.err{color:#fca5a5}
</style></head><body><main>
<p><a href="/">passki.xyz</a> · <a href="/me">Dashboard</a> · <a href="/developers">Developers</a></p>
<h1>Spend mandates</h1>
<p>Sign a budget for your agent with your passkey. The agent can spend only inside that mandate, and you can revoke it any time. Link a Sui Agent Payments (SuiPay) grant to back the mandate with a cap that Sui mainnet enforces. These are loss-capped agent accounts, not bank accounts, and they are not FDIC insured.</p>
<section class="card">
  <div class="row">
    <label>Your name<input id="owner" placeholder="your name" autocomplete="username"></label>
    <label>Agent name<input id="agent" placeholder="agent name"></label>
  </div>
  <div class="row">
    <label>Asset<select id="asset"><option>USDC</option><option>SUI</option></select></label>
    <label>Expires<input id="expires" type="datetime-local"></label>
  </div>
  <div class="row">
    <label>Daily cap (1 USDC = 1000000)<input id="daily" inputmode="numeric" placeholder="1000000 = 1 USDC"></label>
    <label>Total cap (1 USDC = 1000000)<input id="total" inputmode="numeric" placeholder="10000000 = 10 USDC"></label>
  </div>
    <label>Allowed payees (comma-separated names or 0x addresses)<input id="payees" placeholder="name.passki.eth"></label>
  <div class="cats">
    <label><input type="checkbox" name="cat" value="ai" checked> AI</label>
    <label><input type="checkbox" name="cat" value="search"> Search</label>
    <label><input type="checkbox" name="cat" value="license" checked> License</label>
    <label><input type="checkbox" name="cat" value="call"> Call</label>
    <label><input type="checkbox" name="cat" value="inbox"> Inbox</label>
  </div>
  <button id="sign">Sign mandate with passkey</button>
  <button id="make" class="alt" hidden>Create a passkey for mandates</button>
  <p id="msg" role="status" aria-live="polite"></p>
</section>
<section class="card">
  <h2>Your mandates</h2>
  <button id="load" class="alt">Load mandates</button>
  <div id="list"></div>
</section>
<p class="muted"><a href="/">passki.xyz</a> · <a href="/llms.txt">llms.txt</a> · USDC uses 6 decimals (1000000 = 1 USDC). SUI uses MIST.</p>
<noscript><p>This page needs JavaScript to use your passkey.</p></noscript>
</main>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const say = (t, err) => { $('msg').textContent = t; $('msg').className = err ? 'err' : ''; };
  const api = async (path, body) => {
    const r = await fetch('/api/mandates' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong. Try again.'), { reason: j.reason, status: r.status });
    return j;
  };
  const labelOf = (v) => String(v || '').trim().toLowerCase().replace(/^@/, '').replace(/\\.passki\\.eth$/, '');
  const nonce = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  let created = null;
  const ask = async (challenge, rpId) => {
    const c = await navigator.credentials.get({ publicKey: { challenge: dec(challenge), rpId, userVerification: 'required', allowCredentials: created ? [{ type: 'public-key', id: created.rawId }] : [] } });
    const r = c.response;
    return { credentialId: enc(c.rawId), clientDataJSON: enc(r.clientDataJSON), authenticatorData: enc(r.authenticatorData), signature: enc(r.signature), ...(created ? { publicKey: created.key } : {}) };
  };
  const canon = (v) => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  };
  const sha256b64url = async (s) => {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
    return enc(hash);
  };
  const buildMandate = async () => {
    const owner = labelOf($('owner').value), agent = labelOf($('agent').value);
    if (!owner || !agent) throw new Error('Enter your name and the agent name.');
    const cats = [...document.querySelectorAll('input[name=cat]:checked')].map((e) => e.value).sort();
    if (!cats.length) throw new Error('Pick at least one category.');
    const payees = $('payees').value.split(',').map((s) => s.trim()).filter(Boolean);
    if (!payees.length) throw new Error('Add at least one payee.');
    const dailyCap = String($('daily').value || '').trim();
    const totalCap = String($('total').value || '').trim();
    if (!/^[1-9][0-9]*$/.test(dailyCap) || !/^[1-9][0-9]*$/.test(totalCap)) throw new Error('Daily cap and total cap must be positive integers in base units.');
    const pqRes = await fetch('/api/pq/name/' + agent);
    const pq = await pqRes.json().catch(() => ({}));
    if (!pq.pqAddress) throw new Error('That agent has no ML-DSA-65 key bound yet.');
    const expires = $('expires').value ? new Date($('expires').value).toISOString() : new Date(Date.now() + 7 * 86400000).toISOString();
    return {
      version: 'passki-spend-mandate/v1',
      ownerPalias: owner + '.passki.eth',
      agentPalias: agent + '.passki.eth',
      agentKeyId: String(pq.pqAddress).toLowerCase(),
      asset: $('asset').value,
      dailyCap, totalCap,
      allowedPayees: payees,
      allowedCategories: cats,
      expiresAt: expires,
      nonce: nonce(),
    };
  };
  const render = (data) => {
    const list = $('list');
    list.replaceChildren();
    if (!data.mandates.length) { const empty = document.createElement('p'); empty.textContent = 'No mandates yet.'; list.appendChild(empty); return; }
    for (const m of data.mandates) {
      const dailyPct = Math.min(100, Number(m.spentToday) * 100 / Number(m.mandate.dailyCap || 1));
      const totalPct = Math.min(100, Number(m.spentTotal) * 100 / Number(m.mandate.totalCap || 1));
      const el = document.createElement('div');
      el.className = 'item';
      const title = document.createElement('strong'); title.textContent = m.mandate.agentPalias;
      el.appendChild(title);
      el.appendChild(document.createTextNode(' · ' + m.status));
      const meta = document.createElement('div'); meta.className = 'muted'; meta.textContent = m.mandateId + ' · expires ' + m.mandate.expiresAt;
      el.appendChild(meta);
      const today = document.createElement('div'); today.textContent = 'Today ' + m.spentToday + ' / ' + m.mandate.dailyCap + ' ' + m.mandate.asset;
      el.appendChild(today);
      const dailyBar = document.createElement('div'); dailyBar.className = 'bar';
      const dailyFill = document.createElement('span'); dailyFill.style.width = dailyPct + '%'; dailyBar.appendChild(dailyFill); el.appendChild(dailyBar);
      const total = document.createElement('div'); total.textContent = 'Total ' + m.spentTotal + ' / ' + m.mandate.totalCap + ' ' + m.mandate.asset;
      el.appendChild(total);
      const totalBar = document.createElement('div'); totalBar.className = 'bar';
      const totalFill = document.createElement('span'); totalFill.style.width = totalPct + '%'; totalBar.appendChild(totalFill); el.appendChild(totalBar);
      const allow = document.createElement('div'); allow.className = 'muted'; allow.textContent = 'payees ' + m.mandate.allowedPayees.join(', ') + ' · ' + m.mandate.allowedCategories.join(', ');
      el.appendChild(allow);
      if (m.status === 'active') {
        const btn = document.createElement('button');
        btn.className = 'alt'; btn.textContent = 'Revoke';
        btn.onclick = async () => {
          btn.disabled = true; say('Waiting for your passkey…');
          try {
            const payload = { version: 'passki-spend-mandate/v1', action: 'revoke', mandateId: m.mandateId, ownerPalias: m.mandate.ownerPalias, mandateHash: m.mandateHash };
            const assertion = await ask(await sha256b64url(canon(payload)), data.rpId);
            await api('/' + m.mandateId + '/revoke', { ownerPalias: m.mandate.ownerPalias, assertion });
            say('Revoked.'); await load();
          } catch (e) { say(e.name === 'NotAllowedError' ? 'Your passkey wasn’t used.' : e.message, true); }
          btn.disabled = false;
        };
        el.appendChild(btn);
      }
      const acct = document.createElement('div');
      const acctLink = document.createElement('a');
      acctLink.href = '/accounts/' + labelOf(m.mandate.agentPalias);
      acctLink.textContent = 'Agent account';
      acct.appendChild(acctLink);
      el.appendChild(acct);
      const grantBox = document.createElement('div');
      grantBox.className = 'muted';
      const sg = m.suipayGrant;
      if (sg && sg.state) {
        const st = sg.state;
        grantBox.textContent = 'SuiPay grant ' + sg.grantId + ' · ' + (st.found ? (st.active ? 'active' : 'not active') + ' · budget ' + (st.totalBudget == null ? 'none' : st.totalBudget) + ' · spent ' + st.totalSpent + ' · per payment ' + (st.maxPerPayment == null ? 'none' : st.maxPerPayment) + ' · expires ' + (st.expiresAt || 'never') : (st.error || 'not found')) + ' (USDC base units)';
      } else {
        grantBox.textContent = 'No SuiPay grant linked. Linking one puts the cap on Sui mainnet.';
      }
      el.appendChild(grantBox);
      if (m.status === 'active') {
        const gi = document.createElement('input');
        gi.placeholder = 'SuiPay grant object id (0x…)';
        gi.spellcheck = false;
        if (sg) gi.value = sg.grantId;
        el.appendChild(gi);
        const gb = document.createElement('button');
        gb.className = 'alt'; gb.textContent = sg ? 'Change grant' : 'Link SuiPay grant';
        const linkGrant = async (grantId) => {
          gb.disabled = true; say('Waiting for your passkey…');
          try {
            const prep = await api('/' + m.mandateId + '/suipay-grant/challenge', { ownerPalias: m.mandate.ownerPalias, grantId });
            const assertion = await ask(prep.challenge, prep.rpId);
            await api('/' + m.mandateId + '/suipay-grant', { ownerPalias: m.mandate.ownerPalias, grantId, assertion });
            say(grantId ? 'SuiPay grant linked.' : 'SuiPay grant unlinked.'); await load();
          } catch (e) { say(e.name === 'NotAllowedError' ? 'Your passkey wasn’t used.' : e.message, true); }
          gb.disabled = false;
        };
        gb.onclick = () => linkGrant(gi.value.trim() || null);
        el.appendChild(gb);
        if (sg) {
          const ub = document.createElement('button');
          ub.className = 'alt'; ub.textContent = 'Unlink grant';
          ub.onclick = () => linkGrant(null);
          el.appendChild(ub);
        }
      }
      list.appendChild(el);
    }
  };
  const load = async () => {
    const owner = labelOf($('owner').value);
    if (!owner) throw new Error('Enter your name.');
    render(await api('/owner/' + owner));
  };
  $('load').onclick = () => load().catch((e) => say(e.message, true));
  $('sign').onclick = async () => {
    $('sign').disabled = true; say('Waiting for your passkey…');
    try {
      const draft = await buildMandate();
      const prepared = await api('/challenge', { mandate: draft });
      const assertion = await ask(prepared.challenge, prepared.rpId);
      await api('', { mandate: prepared.mandate, assertion });
      created = null; $('make').hidden = true; say('Mandate signed.'); await load();
    } catch (e) {
      if (e.reason === 'unknown_passkey') { $('make').hidden = false; say('Passki doesn’t know that passkey yet. Create one for mandates below.', true); }
      else say(e.name === 'NotAllowedError' ? 'Your passkey wasn’t used. Try again when you’re ready.' : e.message, true);
    }
    $('sign').disabled = false;
  };
  $('make').onclick = async () => {
    $('make').disabled = true; say('Waiting for your passkey…');
    try {
      const draft = await buildMandate();
      const prepared = await api('/challenge', { mandate: draft });
      const c = await navigator.credentials.create({ publicKey: {
        challenge: dec(prepared.challenge), rp: { id: prepared.rpId, name: 'Passki' }, attestation: 'none', pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'Passki spend mandates', displayName: 'Passki spend mandates' },
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      } });
      const key = c.response.getPublicKey && c.response.getPublicKey();
      if (!key) throw new Error('This browser can’t share the new passkey’s public key. Try another browser.');
      created = { rawId: c.rawId, key: enc(key) }; $('make').hidden = true;
      say('Passkey created. Sign the mandate once more to confirm.');
    } catch (e) { say(e.name === 'NotAllowedError' ? 'Your passkey wasn’t used.' : e.message, true); }
    $('make').disabled = false;
  };
  if (!window.PublicKeyCredential) say('This browser doesn’t support passkeys.', true);
})();
</script>
</body></html>`;
}
