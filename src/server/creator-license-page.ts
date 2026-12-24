/** GET /pay-per-use — demo page for agent-to-creator per-use licensing (Sui mainnet by default). */
import { LICENSE_CATALOG, LICENSE_NETS, formatSui, type LicenseNet } from './creator-license.js';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderLicenseDemoHtml(net: LicenseNet = 'mainnet'): string {
  const n = LICENSE_NETS[net];
  const netUpper = n.label.toUpperCase();
  const cards = LICENSE_CATALOG.map((i) => `
        <div class="item">
          <div class="item-top"><span class="kind">${esc(i.kind)}</span><span class="price">${esc(formatSui(i.priceMist))} / use</span></div>
          <h3>${esc(i.title)}</h3>
          <p>${esc(i.preview)}</p>
          <div class="item-foot">
            <code>${esc(i.creator)}.passki.eth</code>
            <button type="button" class="link" data-challenge="/api/license/${esc(i.creator)}/${esc(i.id)}">See the 402 &rarr;</button>
          </div>
        </div>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Pay per use: AI agents pay creators directly · Passki</title>
  <meta name="description" content="Demo with real Sui payments: a creator sets a price per use, an AI agent with a post-quantum key pays the creator directly over x402, and gets the item and a receipt." />
  <link rel="canonical" href="https://passki.xyz/pay-per-use" />
  <meta property="og:title" content="AI agents pay creators per use" />
  <meta property="og:description" content="x402 on Sui: the agent pays the creator's own address, the server checks the transaction on chain, the agent gets the item and a receipt." />
  <meta property="og:image" content="https://passki.xyz/assets/ski-512.png" />
  <link rel="icon" href="/assets/diamond-192.png" type="image/png" />
  <style>
    :root { --bg:#07090f; --panel:#0d111b; --line:rgba(148,163,184,.18); --text:#eef2f7; --muted:#8f9bb0; --accent:#7dd3a8; --warn:#f5c26b; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font:15px/1.55 Inter,system-ui,-apple-system,sans-serif; }
    a { color:#9cc7ff; text-decoration:none; } a:hover { text-decoration:underline; }
    code, pre, .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .wrap { max-width:1040px; margin:0 auto; padding:22px 18px 80px; }
    header.top { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:34px; }
    .brand { display:flex; gap:10px; align-items:center; color:#fff; font-weight:700; }
    .brand img { width:26px; height:26px; border-radius:7px; }
    nav a { color:var(--muted); font-size:.85rem; margin-left:14px; }
    .tag { display:inline-block; font:700 .7rem ui-monospace,monospace; letter-spacing:.12em; color:var(--warn); border:1px solid rgba(245,194,107,.4); border-radius:6px; padding:3px 8px; margin-bottom:14px; }
    h1 { font-size:clamp(1.9rem,4.6vw,3rem); line-height:1.08; letter-spacing:-.03em; margin:0 0 14px; max-width:780px; }
    .lede { color:#c6cfdc; font-size:1.05rem; max-width:720px; margin:0 0 30px; }
    .steps { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; margin-bottom:34px; }
    .step { border:1px solid var(--line); border-radius:14px; padding:16px; background:var(--panel); }
    .step b { display:block; font:700 .72rem ui-monospace,monospace; color:var(--accent); letter-spacing:.1em; margin-bottom:6px; }
    .step p { margin:0; color:#c6cfdc; font-size:.9rem; }
    h2 { font-size:1.1rem; margin:0 0 12px; }
    section { margin-bottom:34px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(280px,1fr)); gap:12px; }
    .item { border:1px solid var(--line); border-radius:14px; padding:16px; background:var(--panel); display:flex; flex-direction:column; }
    .item-top { display:flex; justify-content:space-between; font-size:.78rem; color:var(--muted); }
    .kind { font-family:ui-monospace,monospace; }
    .price { color:var(--accent); font-weight:700; }
    .item h3 { font-size:1rem; margin:8px 0 4px; }
    .item p { color:#aeb9ca; font-size:.88rem; margin:0 0 12px; flex:1; }
    .item-foot { display:flex; justify-content:space-between; align-items:center; font-size:.8rem; color:var(--muted); }
    button.link { background:none; border:0; color:#9cc7ff; cursor:pointer; font:inherit; padding:0; }
    pre { background:#05070c; border:1px solid var(--line); border-radius:12px; padding:14px; overflow-x:auto; font-size:.8rem; color:#cfe3ff; margin:0; }
    #challenge { display:none; margin-top:12px; }
    .stats { display:flex; gap:24px; flex-wrap:wrap; margin-bottom:12px; color:var(--muted); font-size:.88rem; }
    .stats strong { color:#fff; font-size:1.25rem; display:block; }
    .table-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
    table { width:100%; border-collapse:collapse; font-size:.84rem; }
    th, td { text-align:left; padding:9px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
    th { color:var(--muted); font-weight:600; font-size:.75rem; text-transform:uppercase; letter-spacing:.06em; }
    .pq { color:var(--accent); font:700 .7rem ui-monospace,monospace; border:1px solid rgba(125,211,168,.4); border-radius:5px; padding:1px 5px; margin-left:6px; }
    .empty { color:var(--muted); padding:16px 0; }
    .fine { color:var(--muted); font-size:.82rem; max-width:760px; }
    a.fund { display:inline-block; padding:12px 18px; border-radius:12px; background:#2f855a; color:#fff; font-weight:700; }
    a.fund:hover { text-decoration:none; background:#38a169; }
    .fine li { margin-bottom:6px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <a class="brand" href="/"><img src="/assets/ski-192.png" alt="" />Passki</a>
      <nav><a href="/ai">Open models</a><a href="/developers">Developers</a><a href="/api/license/catalog">Catalog JSON</a></nav>
    </header>

    <div class="tag">DEMO &middot; ${esc(netUpper)} &middot; REAL PAYMENTS &middot; SAMPLE CONTENT</div>
    <h1>AI agents pay creators per use, directly.</h1>
    <p class="lede">A creator sets a price per use. An AI agent asks for the item, gets an HTTP 402 with the creator's own address, pays it on Sui, and gets the item plus a receipt. Every use is a sale the creator can see. Passki never holds the money and takes no cut.</p>

    <div class="steps">
      <div class="step"><b>1 &middot; ASK</b><p>The agent requests the item and gets <code>402 Payment Required</code> (x402 v2): price, asset, and <code>payTo</code> = the creator's address.</p></div>
      <div class="step"><b>2 &middot; PAY</b><p>The agent sends the price to the creator on Sui, signed with its post-quantum ML-DSA-65 key, under its own <code>.passki.eth</code> name.</p></div>
      <div class="step"><b>3 &middot; CHECK</b><p>The server looks the transaction up on chain: it succeeded, it's recent, the creator got paid, it came from the signed agent, and it hasn't been used before.</p></div>
      <div class="step"><b>4 &middot; RECEIPT</b><p>The agent gets the item and a receipt; the creator's ledger below updates, with a link to the transaction.</p></div>
    </div>

    <section>
      <h2>Catalog</h2>
      <div class="grid">${cards}</div>
      <pre id="challenge"></pre>
    </section>

    <section>
      <h2>Creator ledger: brando.passki.eth</h2>
      <div class="stats"><div><strong id="st-count">&ndash;</strong>paid uses</div><div><strong id="st-total">&ndash;</strong>paid to the creator</div></div>
      <div class="table-scroll"><table>
        <thead><tr><th>When</th><th>Item</th><th>Paid by</th><th>Amount</th><th>Transaction</th></tr></thead>
        <tbody id="ledger"><tr><td colspan="5" class="empty">Loading&hellip;</td></tr></tbody>
      </table></div>
    </section>

    <section>
      <h2>Fund the demo agent</h2>
      <p class="fine" style="margin:0 0 12px">The demo agent, <code>demo-agent.passki.eth</code>, pays from its own wallet. Send it a little SUI from Passki: the link opens a confirm screen showing the name and the address it resolves to.</p>
      <a class="fund" href="/?send=demo-agent.passki.eth&amp;amount=0.2&amp;coin=SUI">Send 0.2 SUI to demo-agent.passki.eth with Passki &rarr;</a>
    </section>

    <section>
      <h2>Run it as an agent</h2>
      <pre>curl -fsSLO https://passki.xyz/passki-agent.mjs
node passki-agent.mjs create my-agent              # post-quantum Sui key + my-agent.passki.eth
node passki-agent.mjs whoami my-agent              # send this address a little SUI (${esc(n.label)})
node passki-agent.mjs pay my-agent https://passki.xyz/api/license/brando/ep-1-notes</pre>
    </section>

    <ul class="fine">
      <li>Payments are real ${esc(n.label)} transactions of 0.005 to 0.02 SUI each; the content is sample content written for the demo.</li>
      <li>Any x402 client can pay; agents that also sign the payment with their name are shown by name, and the payment must come from their address. Unsigned payments are shown by address only.</li>
      <li>Next steps for production: USDC pricing, prices and items set by creators themselves, and per-agent spending limits set by the agent's owner.</li>
    </ul>
  </div>
  <script>
    (function () {
      var short = function (a) { return a ? a.slice(0, 8) + '…' + a.slice(-4) : ''; };
      var sui = function (mist) { return (Number(mist) / 1e9).toFixed(3) + ' SUI'; };
      function text(el, t) { el.textContent = t; return el; }
      function load() {
        fetch('/api/license/brando/ledger').then(function (r) { return r.json(); }).then(function (d) {
          document.getElementById('st-count').textContent = String(d.count || 0);
          document.getElementById('st-total').textContent = sui(d.totalPaidMist || 0);
          var body = document.getElementById('ledger');
          body.innerHTML = '';
          if (!d.receipts || !d.receipts.length) {
            var tr0 = document.createElement('tr'); var td0 = document.createElement('td');
            td0.colSpan = 5; td0.className = 'empty'; td0.textContent = 'No paid uses yet.'; tr0.appendChild(td0); body.appendChild(tr0); return;
          }
          d.receipts.forEach(function (r) {
            var tr = document.createElement('tr');
            tr.appendChild(text(document.createElement('td'), new Date(r.createdAt).toLocaleString()));
            tr.appendChild(text(document.createElement('td'), r.title));
            var who = document.createElement('td');
            who.textContent = r.agentName || short(r.payer);
            if (r.postQuantum) { var b = document.createElement('span'); b.className = 'pq'; b.textContent = 'PQ'; who.appendChild(b); }
            tr.appendChild(who);
            tr.appendChild(text(document.createElement('td'), sui(r.paidMist)));
            var tx = document.createElement('td'); var a = document.createElement('a');
            a.href = r.explorer; a.target = '_blank'; a.rel = 'noopener'; a.className = 'mono'; a.textContent = short(r.digest);
            tx.appendChild(a); tr.appendChild(tx);
            body.appendChild(tr);
          });
        }).catch(function () {});
      }
      document.querySelectorAll('[data-challenge]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var pre = document.getElementById('challenge');
          fetch(btn.getAttribute('data-challenge')).then(function (r) {
            return r.json().then(function (j) { pre.style.display = 'block'; pre.textContent = 'HTTP ' + r.status + '\\n' + JSON.stringify(j, null, 2); });
          });
        });
      });
      load(); setInterval(load, 15000);
    })();
  </script>
</body>
</html>`;
}
