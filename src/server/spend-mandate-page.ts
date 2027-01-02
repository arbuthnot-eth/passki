export interface MandatePrefill {
  owner?: string;
  agent?: string;
  asset?: 'USDC' | 'SUI';
  expires?: string;
  expiresFromDays?: number;
  daily?: string;
  total?: string;
  payees?: string;
  cats?: string[];
  invalid: string[];
  present: boolean;
}

/** Parse /mandates query parameters. Self-contained: its source is also embedded in the page script. */
export function parseMandatePrefill(search: string, nowMs: number): MandatePrefill {
  const out: MandatePrefill = { invalid: [], present: false };
  const q = new URLSearchParams(search.length > 4000 ? '' : search);
  const invalid = (k: string) => { if (out.invalid.indexOf(k) < 0) out.invalid.push(k); };
  if (search.length > 4000) { out.present = true; invalid('query'); return out; }
  const get = (k: string): string | null => {
    const all = q.getAll(k);
    if (!all.length) return null;
    out.present = true;
    if (all.length > 1) { invalid(k); return null; }
    return all[0]!.trim();
  };
  const name = (v: string): string | null => {
    let n = v.toLowerCase();
    if (n.charAt(0) === '@') n = n.slice(1);
    if (n.endsWith('.passki.eth')) n = n.slice(0, -('.passki.eth'.length));
    return /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(n) ? n : null;
  };
  const pad = (n: number) => (n < 10 ? '0' : '') + n;
  const local = (d: Date) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());

  const owner = get('owner');
  if (owner !== null) { const n = name(owner); if (n) out.owner = n; else invalid('owner'); }
  const agent = get('agent');
  if (agent !== null) { const n = name(agent); if (n) out.agent = n; else invalid('agent'); }

  const asset = get('asset');
  if (asset !== null) {
    const a = asset.toUpperCase();
    if (a === 'USDC' || a === 'SUI') out.asset = a; else invalid('asset');
  }

  const days = get('days');
  const expires = get('expires');
  let expiry: Date | null = null;
  let dayCount: number | null = null;
  const parseDays = (v: string): Date | null => {
    if (!/^[1-9][0-9]{0,3}$/.test(v) || Number(v) > 3650) return null;
    dayCount = Number(v);
    return new Date(nowMs + dayCount * 86400000);
  };
  const parseIso = (v: string): Date | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(v);
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const cal = new Date(Date.UTC(y, mo - 1, d));
    if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return null;
    if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || (m[6] !== undefined && Number(m[6]) > 59))) return null;
    const t = new Date(v);
    return Number.isFinite(t.getTime()) && t.getTime() > nowMs ? t : null;
  };
  if (q.has('days') && q.has('expires')) {
    invalid('days'); invalid('expires');
  } else if (days !== null) {
    expiry = parseDays(days);
    if (!expiry) invalid('days');
  } else if (expires !== null) {
    expiry = /^[0-9]+$/.test(expires) ? parseDays(expires) : parseIso(expires);
    if (!expiry) invalid('expires');
  }
  if (expiry) {
    out.expires = local(expiry);
    if (dayCount !== null) out.expiresFromDays = dayCount;
  }

  const amount = (k: 'daily' | 'total') => {
    const v = get(k);
    if (v === null) return;
    if (/^[1-9][0-9]{0,19}$/.test(v)) out[k] = v; else invalid(k);
  };
  amount('daily'); amount('total');
  if (out.daily && out.total && BigInt(out.daily) > BigInt(out.total)) {
    delete out.daily; delete out.total;
    invalid('daily'); invalid('total');
  }

  const payees = get('payees');
  if (payees !== null) {
    const list: string[] = [];
    let ok = true;
    for (const raw of payees.split(',')) {
      const p = raw.trim();
      if (!p || p.length > 128 || !/^[A-Za-z0-9._:@-]+$/.test(p)) { ok = false; break; }
      const normalized = /^0x[0-9a-fA-F]{1,64}$/.test(p) ? p.toLowerCase() : p;
      if (list.indexOf(normalized) < 0) list.push(normalized);
    }
    if (ok && list.length >= 1 && list.length <= 32) out.payees = list.join(', '); else invalid('payees');
  }

  const cats = get('cats');
  if (cats !== null) {
    const allowed = ['ai', 'search', 'license', 'call', 'inbox'];
    const list: string[] = [];
    let ok = true;
    for (const raw of cats.split(',')) {
      const c = raw.trim().toLowerCase();
      if (allowed.indexOf(c) < 0) { ok = false; break; }
      if (list.indexOf(c) < 0) list.push(c);
    }
    if (ok && list.length) out.cats = list; else invalid('cats');
  }
  return out;
}

function clientPrefillParser(): string {
  // The Worker bundle keeps function names by wrapping functions in a __name helper; give the browser a local copy.
  return 'const parseMandatePrefill = (() => { const __name = (fn) => fn; return ' + parseMandatePrefill.toString() + '; })();';
}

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
#mandate-summary{color:#fff;font-weight:600;margin:16px 0 0;overflow-wrap:anywhere}
#prefill-warning{color:#fca5a5;margin:8px 0 0}
#msg{min-height:1.5em}#msg.err{color:#fca5a5}
</style></head><body><main>
<p><a href="/">passki.xyz</a> · <a href="/me">Dashboard</a> · <a href="/developers">Developers</a></p>
<h1>Spend mandates</h1>
<p>Sign a budget for your agent by signing in with Passki. That login is the same one the dashboard uses, including WaaP with X. The agent can spend only inside that mandate, and you can revoke it any time. Link a Sui Agent Payments (SuiPay) grant to back the mandate with a cap that Sui mainnet enforces. These are loss-capped agent accounts, not bank accounts, and they are not FDIC insured.</p>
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
  <p id="prefill-warning" role="alert" hidden></p>
  <p id="mandate-summary" hidden></p>
  <button id="sign">Sign in with Passki</button>
  <p id="msg" role="status" aria-live="polite"></p>
</section>
<section class="card">
  <h2>Your mandates</h2>
  <button id="load" class="alt">Load mandates</button>
  <div id="list"></div>
</section>
<p class="muted"><a href="/">passki.xyz</a> · <a href="/llms.txt">llms.txt</a> · USDC uses 6 decimals (1000000 = 1 USDC). SUI uses MIST.</p>
<noscript><p>This page needs JavaScript to sign in with Passki.</p></noscript>
</main>
<script src="/login.js"></script>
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
    let prefillGuard = () => null;
  ${clientPrefillParser()}
  let prepared = null;
  let prepareSeq = 0;
  const prepare = async () => {
    const seq = ++prepareSeq;
    prepared = null;
    try {
      const draft = await buildMandate();
      const next = await api('/challenge', { mandate: draft });
      if (seq === prepareSeq) prepared = next;
    } catch (e) {
      if (seq === prepareSeq) prepared = { error: e.message };
    }
  };
  const PENDING_KEY = 'passki:mandate:pending';
  const snapshotForm = () => ({
    owner: $('owner').value, agent: $('agent').value, asset: $('asset').value,
    expires: $('expires').value, daily: $('daily').value, total: $('total').value,
    payees: $('payees').value,
    cats: [...document.querySelectorAll('input[name=cat]:checked')].map((c) => c.value),
  });
  const restoreForm = (f) => {
    if (!f || typeof f !== 'object') return;
    for (const k of ['owner', 'agent', 'asset', 'expires', 'daily', 'total', 'payees']) {
      if (typeof f[k] === 'string' && $(k)) $(k).value = f[k];
    }
    if (Array.isArray(f.cats)) {
      for (const c of [...document.querySelectorAll('input[name=cat]')]) c.checked = f.cats.includes(c.value);
    }
  };
  const signInBound = (nonce, pending) => {
    if (!window.Passki) return Promise.reject(new Error('Sign in with Passki did not load. Reload the page.'));
    if (pending && typeof window.Passki.signInRedirect === 'function') {
      try { sessionStorage.setItem(PENDING_KEY, JSON.stringify({ ...pending, loginNonce: nonce, form: snapshotForm() })); } catch {}
      window.Passki.signInRedirect({ nonce, returnTo: location.href });
      return new Promise(() => {});
    }
    if (!window.Passki.signIn) return Promise.reject(new Error('Sign in with Passki did not load. Reload the page.'));
    return window.Passki.signIn({ nonce });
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
    const guard = prefillGuard();
    if (guard) throw new Error(guard);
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
        btn.className = 'alt'; btn.textContent = 'Sign in with Passki to revoke';
        btn.onclick = async () => {
          btn.disabled = true; say('Waiting for Sign in with Passki…');
          try {
            if (!m.revokeLoginNonce) throw new Error('Reload your mandates and try again.');
            const login = await signInBound(m.revokeLoginNonce, { action: 'revoke', mandateId: m.mandateId, ownerPalias: m.mandate.ownerPalias });
            await api('/' + m.mandateId + '/revoke', { ownerPalias: m.mandate.ownerPalias, login: { message: login.message, signature: login.signature } });
            say('Revoked.'); await load();
          } catch (e) { say(e && e.message === 'closed' ? 'Sign in was closed. Try again when you’re ready.' : e.message, true); }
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
        gb.className = 'alt'; gb.textContent = sg ? 'Sign in with Passki to change grant' : 'Sign in with Passki to link grant';
        const grantNonce = { link: null, unlink: null };
        const refreshGrantNonce = async () => {
          try {
            const prep = await api('/' + m.mandateId + '/suipay-grant/challenge', { ownerPalias: m.mandate.ownerPalias, grantId: gi.value.trim() || null });
            grantNonce.link = prep.loginNonce;
          } catch (e) { grantNonce.link = null; }
        };
        const refreshUnlinkNonce = async () => {
          if (!sg) return;
          try {
            const prep = await api('/' + m.mandateId + '/suipay-grant/challenge', { ownerPalias: m.mandate.ownerPalias, grantId: null });
            grantNonce.unlink = prep.loginNonce;
          } catch (e) { grantNonce.unlink = null; }
        };
        gi.addEventListener('input', () => { grantNonce.link = null; refreshGrantNonce(); });
        refreshGrantNonce();
        refreshUnlinkNonce();
        const linkGrant = async (grantId, nonce) => {
          gb.disabled = true; say('Waiting for Sign in with Passki…');
          try {
            if (!nonce) throw new Error('Wait a moment, then try again.');
            const login = await signInBound(nonce, { action: 'grant', mandateId: m.mandateId, ownerPalias: m.mandate.ownerPalias, grantId });
            await api('/' + m.mandateId + '/suipay-grant', { ownerPalias: m.mandate.ownerPalias, grantId, login: { message: login.message, signature: login.signature } });
            say(grantId ? 'SuiPay grant linked.' : 'SuiPay grant unlinked.'); await load();
          } catch (e) { say(e && e.message === 'closed' ? 'Sign in was closed. Try again when you’re ready.' : e.message, true); }
          gb.disabled = false;
        };
        gb.onclick = () => linkGrant(gi.value.trim() || null, grantNonce.link);
        el.appendChild(gb);
        if (sg) {
          const ub = document.createElement('button');
          ub.className = 'alt'; ub.textContent = 'Sign in with Passki to unlink grant';
          ub.onclick = () => linkGrant(null, grantNonce.unlink);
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
  $('sign').onclick = () => {
    const guard = prefillGuard();
    if (guard) { say(guard, true); return; }
    if (!prepared || !prepared.loginNonce) {
      say((prepared && prepared.error) || 'Preparing the mandate. Tap Sign in with Passki again in a moment.', true);
      prepare();
      return;
    }
    const ready = prepared;
    $('sign').disabled = true; say('Waiting for Sign in with Passki…');
    signInBound(ready.loginNonce, { action: 'create', mandate: ready.mandate }).then(async (login) => {
      await api('', { mandate: ready.mandate, login: { message: login.message, signature: login.signature } });
      say('Mandate signed.'); await load(); await prepare();
    }).catch((e) => {
      say(e && e.message === 'closed' ? 'Sign in was closed. Try again when you’re ready.' : (e && e.message) || 'Sign in failed.', true);
    }).finally(() => { $('sign').disabled = false; });
  };
  const card = $('sign').parentElement;
  let prepTimer = 0;
  const schedulePrepare = () => { prepared = null; clearTimeout(prepTimer); prepTimer = setTimeout(prepare, 250); };
  card.addEventListener('input', schedulePrepare);
  card.addEventListener('change', schedulePrepare);
  // Query prefill only fills the form. Signing still needs the button click and a Sign in with Passki login for the owner.
  (() => {
    const pre = parseMandatePrefill(location.search, Date.now());
    if (!pre.present) return;
    const typed = { owner: pre.owner, agent: pre.agent, asset: pre.asset, expires: pre.expires, daily: pre.daily, total: pre.total, payees: pre.payees };
    for (const k of Object.keys(typed)) {
      if (typed[k] !== undefined) $(k).value = typed[k];
    }
    const cats = [...document.querySelectorAll('input[name=cat]')];
    if (pre.cats || pre.invalid.includes('cats')) {
      for (const c of cats) c.checked = !!pre.cats && pre.cats.includes(c.value);
    }
    const warn = $('prefill-warning');
    if (pre.invalid.length) {
      warn.textContent = 'Ignored invalid values in this link: ' + pre.invalid.join(', ') + '. Check the form before signing.';
      warn.hidden = false;
    }
    if (pre.invalid.includes('asset') || pre.invalid.includes('query')) {
      const choose = document.createElement('option');
      choose.value = ''; choose.textContent = 'Choose an asset'; choose.disabled = true;
      $('asset').prepend(choose);
      $('asset').value = '';
    }
    let expiryBlocked = pre.invalid.includes('days') || pre.invalid.includes('expires') || pre.invalid.includes('query');
    const summary = $('mandate-summary');
    const money = (v, asset, daily) => {
      if (!/^[1-9][0-9]*$/.test(v)) return null;
      const n = BigInt(v);
      const decimals = asset === 'SUI' ? 9 : 6;
      const base = 10n ** BigInt(decimals);
      const whole = (n / base).toString();
      let frac = (n % base).toString().padStart(decimals, '0').replace(/0+$/, '');
      if (asset === 'SUI') return whole + (frac ? '.' + frac : '') + ' SUI';
      if (asset !== 'USDC') return null;
      if (!frac && !daily) return '$' + whole;
      while (frac.length < 2) frac += '0';
      return '$' + whole + '.' + frac;
    };
    const update = () => {
      if ($('expires').value) expiryBlocked = false;
      const agent = labelOf($('agent').value);
      const asset = $('asset').value;
      const total = money($('total').value.trim(), asset, false);
      const daily = money($('daily').value.trim(), asset, true);
      const pay = $('payees').value.split(',').map((x) => x.trim()).filter(Boolean);
      const exp = $('expires').value;
      if (!agent || !total || !daily || !pay.length) { summary.hidden = true; return; }
      let duration = 'for 7 days';
      if (exp) {
        if (pre.expiresFromDays && exp === pre.expires) duration = 'for ' + pre.expiresFromDays + (pre.expiresFromDays === 1 ? ' day' : ' days');
        else duration = 'until ' + new Date(exp).toLocaleString();
      } else if (expiryBlocked) duration = '(choose an expiry)';
      summary.textContent = agent + ' may spend up to ' + total + ' total, ' + daily + '/day, only to ' + pay.join(', ') + ', ' + duration;
      summary.hidden = false;
    };
    const card = $('sign').parentElement;
    card.addEventListener('input', update);
    card.addEventListener('change', update);
    prefillGuard = () => {
      if (!$('asset').value) return 'Choose an asset before signing.';
      if (expiryBlocked && !$('expires').value) return 'Choose an expiry before signing.';
      return null;
    };
    update();
  })();
  const resumeRedirectLogin = async () => {
    let pending = null;
    try {
      const raw = sessionStorage.getItem(PENDING_KEY);
      if (raw) { sessionStorage.removeItem(PENDING_KEY); pending = JSON.parse(raw); }
    } catch {}
    const result = window.Passki && typeof window.Passki.consumeRedirectResult === 'function'
      ? window.Passki.consumeRedirectResult()
      : null;
    if (pending && pending.form) restoreForm(pending.form);
    if (!pending || !result) { prepare(); return; }
    if (result.error) {
      say(result.error === 'cancelled' || result.error === 'closed' ? 'Sign in was cancelled. Try again when you’re ready.' : String(result.error), true);
      prepare();
      return;
    }
    if (!result.message || !result.signature || result.nonce !== pending.loginNonce) {
      say('Sign in did not match this mandate. Try again.', true);
      prepare();
      return;
    }
    $('sign').disabled = true;
    say('Finishing your mandate…');
    try {
      const login = { message: result.message, signature: result.signature };
      if (pending.action === 'create') {
        await api('', { mandate: pending.mandate, login });
        say('Mandate signed.');
      } else if (pending.action === 'revoke') {
        await api('/' + pending.mandateId + '/revoke', { ownerPalias: pending.ownerPalias, login });
        say('Revoked.');
      } else if (pending.action === 'grant') {
        await api('/' + pending.mandateId + '/suipay-grant', { ownerPalias: pending.ownerPalias, grantId: pending.grantId, login });
        say(pending.grantId ? 'SuiPay grant linked.' : 'SuiPay grant unlinked.');
      }
      await load();
    } catch (e) {
      say((e && e.message) || 'Could not finish mandate.', true);
    } finally {
      $('sign').disabled = false;
      prepare();
    }
  };
  resumeRedirectLogin();
})();
</script>
</body></html>`;
}
