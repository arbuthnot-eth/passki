/** /me — owner dashboard: settings and recent receipts across call, inbox, shows, and license. */
export function renderOwnerDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Your Passki · owner dashboard</title>
  <meta name="description" content="See your name, call price, inbox postage, spend mandates, shows, and recent earnings in one place.">
  <link rel="canonical" href="https://passki.xyz/me">
  <link rel="icon" href="/assets/diamond-192.png" type="image/png">
  <style>
    :root{color-scheme:dark}*{box-sizing:border-box}
    body{margin:0;min-height:100vh;font:16px/1.55 Inter,system-ui,sans-serif;color:#f1f5f9;
      background:radial-gradient(60% 50% at 85% -5%,rgba(242,155,212,.18),transparent 70%),#0d0b0e}
    a{color:#f29bd4} main{max-width:760px;margin:0 auto;padding:28px 18px 72px}
    header{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:22px}
    .brand{color:#fff;font-weight:700;text-decoration:none}
    nav a{color:#a2a4aa;margin-left:12px;font-size:.85rem;text-decoration:none}
    h1{margin:0 0 8px;font-size:clamp(1.7rem,4vw,2.3rem);letter-spacing:-.03em}
    .lede{color:#d2d3d6;margin:0 0 18px}
    .card{padding:18px;border-radius:16px;background:#1a161b;border:1px solid rgba(210,211,214,.22);margin:12px 0}
    .card h2{margin:0 0 8px;font-size:1.05rem}
    .muted{color:#a2a4aa;font-size:.9rem}
    button{min-height:44px;padding:0 16px;border:0;border-radius:10px;background:#c4278a;color:#fff;font-weight:700;cursor:pointer}
    .row{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
    .row a{display:inline-flex;align-items:center;min-height:38px;padding:0 12px;border-radius:10px;border:1px solid rgba(242,155,212,.35);text-decoration:none}
    ul{margin:8px 0 0;padding-left:18px;color:#d2d3d6}
    #status{min-height:1.4em}
  </style>
</head>
<body>
<main>
  <header>
    <a class="brand" href="/">passki.xyz</a>
    <nav>
      <a href="/developers">Developers</a>
      <a href="/shows">Shows</a>
      <a href="/mandates">Mandates</a>
      <a href="/llms.txt">llms.txt</a>
    </nav>
  </header>
  <h1>Your Passki</h1>
  <p class="lede">Sign in with the passkey that owns your name. This page lists call price, inbox postage, spend mandates, shows, and recent license receipts.</p>
  <p><button type="button" id="signin">Sign in with Passki</button></p>
  <p id="status" class="muted" role="status">Not signed in.</p>
  <div id="dash" hidden>
    <section class="card">
      <h2 id="who">Your name</h2>
      <div class="row" id="owner-links"></div>
    </section>
    <section class="card"><h2>Call my agent</h2><p id="call" class="muted">Loading…</p></section>
    <section class="card"><h2>Inbox</h2><p id="inbox" class="muted">Loading…</p></section>
    <section class="card"><h2>Spend mandates</h2><div id="mandates" class="muted">Loading…</div></section>
    <section class="card"><h2>Agent accounts</h2><p class="muted">Loss-capped agent accounts: on-chain SuiPay grant caps, recourse, and post-quantum identity. Not FDIC insured.</p><div id="accounts" class="muted">Loading…</div></section>
    <section class="card"><h2>Shows</h2><div id="shows" class="muted">Loading…</div></section>
    <section class="card"><h2>License receipts</h2><div id="license" class="muted">Loading…</div></section>
  </div>
</main>
<script src="/login.js"></script>
<script>
(() => {
  const status = document.getElementById('status');
  const dash = document.getElementById('dash');
  const say = (t) => { status.textContent = t; };
  const labelOf = (name) => String(name || '').toLowerCase().replace(/\\.passki\\.eth$/, '');
  const link = (href, text) => { const a = document.createElement('a'); a.href = href; a.textContent = text; return a; };
  const line = (text) => { const p = document.createElement('p'); p.className = 'muted'; p.textContent = text; return p; };
  async function load(name) {
    const label = labelOf(name);
    document.getElementById('who').textContent = label + '.passki.eth';
    const links = document.getElementById('owner-links');
    links.replaceChildren(
      link('/u/' + label, 'Public profile'),
      link('/call/' + label + '/settings', 'Call price'),
      link('/inbox/' + label, 'Inbox'),
      link('/mandates', 'Mandates'),
      link('/shows', 'Shows'),
    );
    dash.hidden = false;
    const call = await fetch('/api/call/' + label + '/config').then((r) => r.ok ? r.json() : null).catch(() => null);
    document.getElementById('call').textContent = call
      ? ((call.priceUsdcMicros ? (call.priceUsdcMicros / 1e6).toFixed(3) + ' USDC' : '') + (call.priceUsdcMicros && call.priceMist ? ' / ' : '') + (call.priceMist ? (call.priceMist / 1e9).toFixed(3) + ' SUI' : '') + ' · ' + (call.description || 'callable'))
      : 'This name is not callable yet. Set a price in call settings.';
    const inbox = await fetch('/api/email/inbox/' + label + '/summary').then((r) => r.json()).catch(() => null);
    const postage = inbox && inbox.summary && inbox.summary.postageUsdc ? ('$' + (Number(inbox.summary.postageUsdc) / 1e6).toFixed(2) + ' postage') : 'postage not loaded';
    document.getElementById('inbox').textContent = inbox && inbox.summary
      ? (label + '@passki.xyz · ' + postage + ' · ' + inbox.summary.held + ' held · ' + inbox.summary.delivered + ' delivered')
      : 'Inbox summary unavailable.';
    const mandates = await fetch('/api/mandates/owner/' + label).then((r) => r.json()).catch(() => null);
    const mBox = document.getElementById('mandates');
    mBox.replaceChildren();
    const list = (mandates && mandates.mandates) || [];
    if (!list.length) mBox.appendChild(line('No spend mandates yet.'));
    list.forEach((m) => mBox.appendChild(line((m.mandate && m.mandate.agentPalias) + ' · ' + m.status + ' · spent ' + m.spentTotal + ' / ' + (m.mandate && m.mandate.totalCap))));
    list.forEach((m) => {
      const sg = m.suipayGrant;
      if (!sg) return;
      const st = sg.state || {};
      mBox.appendChild(line('SuiPay grant ' + sg.grantId + ' · ' + (st.found ? (st.active ? 'active' : 'not active') + ' · remaining ' + (st.remainingBudget == null ? 'no total budget' : st.remainingBudget) + ' · per payment ' + (st.maxPerPayment == null ? 'none' : st.maxPerPayment) : (st.error || 'not found'))));
    });
    const aBox = document.getElementById('accounts');
    aBox.replaceChildren();
    if (!list.length) aBox.appendChild(line('No agents have a mandate from this name yet.'));
    list.forEach((m) => {
      const agent = labelOf(m.mandate && m.mandate.agentPalias);
      const p = document.createElement('p'); p.className = 'muted';
      p.appendChild(link('/accounts/' + agent, agent + '.passki.eth agent account'));
      p.appendChild(document.createTextNode(' · mandate ' + m.status + (m.suipayGrant ? ' · SuiPay grant linked' : ' · no on-chain grant linked')));
      aBox.appendChild(p);
    });
    const shows = await fetch('/api/shows').then((r) => r.json()).catch(() => null);
    const sBox = document.getElementById('shows');
    sBox.replaceChildren();
    const mine = ((shows && shows.series) || []).filter((s) => String(s.creator || '').toLowerCase() === label + '.passki.eth');
    if (!mine.length) sBox.appendChild(line('No series registered for this name.'));
    for (const s of mine) {
      const stats = await fetch('/api/shows/' + encodeURIComponent(s.id) + '/stats').then((r) => r.json()).catch(() => null);
      sBox.appendChild(line((s.title || s.id) + (stats && stats.snapshot ? ' · score ' + Number(stats.snapshot.score || 0).toFixed(3) : '')));
    }
    const ledger = await fetch('/api/license/' + label + '/ledger').then((r) => r.ok ? r.json() : null).catch(() => null);
    const lBox = document.getElementById('license');
    lBox.replaceChildren();
    if (!ledger) lBox.appendChild(line('No license ledger for this name.'));
    else {
      lBox.appendChild(line((ledger.count || 0) + ' receipts · ' + (ledger.totalPaidMist || '0') + ' MIST paid in'));
      (ledger.receipts || []).slice(0, 8).forEach((r) => lBox.appendChild(line((r.itemId || r.id || 'receipt') + ' · ' + (r.paidMist || r.paid || ''))));
    }
  }
  document.getElementById('signin').onclick = async () => {
    say('Waiting for Passki…');
    try {
      const login = await Passki.signIn({ nonce: crypto.randomUUID().replace(/-/g, '').slice(0, 16) });
      const name = login.name || '';
      if (!name) throw new Error('This login has no Passki name yet. Claim a name first.');
      say('Signed in as ' + name);
      await load(name);
    } catch (e) {
      say(e && (e.message === 'closed' || e.message === 'cancelled') ? 'Sign-in cancelled.' : (e.message || 'Sign-in failed'));
    }
  };
})();
</script>
</body>
</html>`;
}
