/**
 * Gift card catalog (`/spend`, `/spend/:handle`) and the planned bonded inbox status page (`/inbox`, `/inbox/:handle`).
 *
 * Connects the closed-loop Passki economy directly to live production endpoints:
 *   - `GET /api/cryptorefills/catalog` (CryptoRefills gift card / eSIM catalog + quotes; checkout happens on CryptoRefills)
 *   - `GET /api/cryptorefills/resolve` (live ENSv2 `.passki.eth` & `.eth` resolution + BAT/USDC balances)
 *   - `POST /api/onramp/guest-order` (opens Peer, a third-party zkTLS USDC <-> Cash App/Venmo service)
 *   - `GET /api/email/inbox/:handle/summary` (live PasskiX402Hub anti-spam bond & allowlist telemetry)
 */

import { escapeHtml } from './handle-profile.js';

export function renderSpendPageHtml(rawHandle?: string | null): string {
  // No default name: /spend on its own belongs to the visitor, not to any one account.
  const handle = (rawHandle || '').trim().replace(/^@+/, '').replace(/\.(passki\.eth|passki\.xyz|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const ens = handle ? `${handle}.passki.eth` : '';
  const safeEns = escapeHtml(ens);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>Gift cards &amp; cash-out${handle ? ` — ${safeEns}` : ' · Passki'}</title>
  <meta name="description" content="Browse CryptoRefills' live gift card and eSIM catalog with quotes in USDC or BAT, then check out on CryptoRefills. Or open Peer to trade USDC for a Cash App or Venmo balance.">
  <link rel="canonical" href="https://passki.xyz/spend${handle ? `/${encodeURIComponent(handle)}` : ''}">
  <link rel="icon" href="https://passki.xyz/assets/diamond-192.png" type="image/png">
  <style>
    * { box-sizing: border-box; }
    :root {
      --bg: #060913;
      --surface: #0d1324;
      --surface-2: #080d1a;
      --border: rgba(148, 163, 184, 0.2);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --blue: #4da2ff;
      --green: #34d399;
      --amber: #fbbf24;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    body {
      margin: 0; min-height: 100vh;
      background:
        radial-gradient(880px 460px at 15% 0%, rgba(52, 211, 153, 0.14), transparent 58%),
        radial-gradient(760px 500px at 88% 92%, rgba(77, 162, 255, 0.14), transparent 58%),
        var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .top {
      position: sticky; top: 0; z-index: 20; backdrop-filter: blur(16px);
      background: rgba(6, 9, 19, 0.86); border-bottom: 1px solid var(--border);
    }
    .top-in {
      max-width: 960px; margin: 0 auto; padding: 11px 16px;
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .brand { display: inline-flex; align-items: center; gap: 8px; color: #fff; text-decoration: none; font-family: var(--mono); font-weight: 700; font-size: 0.86rem; }
    .sq { width: 13px; height: 13px; border-radius: 3px; background: var(--green); border: 1.5px solid #fff; }
    .nav { display: flex; gap: 12px; font-size: 0.8rem; align-items: center; }
    .nav a { color: var(--muted); text-decoration: none; }
    .nav a:hover { color: #fff; }

    main { max-width: 960px; margin: 0 auto; padding: 22px 16px 72px; display: flex; flex-direction: column; gap: 18px; }

    .hero {
      padding: 22px; border-radius: 20px;
      background: linear-gradient(155deg, rgba(15, 23, 42, 0.92), rgba(15, 23, 42, 0.68));
      border: 1px solid rgba(52, 211, 153, 0.34);
    }
    .kicker { font-family: var(--mono); font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: var(--green); margin-bottom: 6px; }
    h1 { margin: 0 0 8px; font-size: clamp(1.55rem, 4.5vw, 2.35rem); letter-spacing: -0.03em; line-height: 1.1; }
    .lead { margin: 0 0 14px; color: #cbd5e1; font-size: 0.92rem; max-width: 680px; }

    .identity-bar {
      display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
      padding: 10px 12px; border-radius: 13px; background: var(--surface-2); border: 1px solid var(--border);
    }
    .identity-bar input {
      flex: 1; min-width: 170px; background: transparent; border: 0; color: #fff;
      font-family: var(--mono); font-size: 0.86rem; outline: none;
    }
    .pill {
      padding: 4px 10px; border-radius: 999px; font-family: var(--mono); font-size: 0.72rem; font-weight: 700;
      background: rgba(52, 211, 153, 0.12); border: 1px solid rgba(52, 211, 153, 0.38); color: #86efac;
    }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 9px 14px; border-radius: 11px; border: 1px solid var(--border);
      background: rgba(30, 41, 59, 0.85); color: #fff; font-size: 0.82rem; font-weight: 700;
      cursor: pointer; text-decoration: none;
    }
    .btn:hover { border-color: #93c5fd; }
    .btn.primary { background: linear-gradient(135deg, #16a34a, #22c55e); color: #03150a; border-color: rgba(134, 239, 172, 0.6); font-weight: 800; }
    .btn.blue { background: linear-gradient(135deg, #2563eb, #3b82f6); border-color: rgba(147, 197, 253, 0.5); }
    .btn.sm { padding: 6px 11px; font-size: 0.75rem; }

    .card {
      padding: 20px; border-radius: 18px; background: var(--surface); border: 1px solid var(--border);
    }
    .search-controls {
      display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px;
    }
    .search-controls input, .search-controls select {
      padding: 10px 12px; border-radius: 11px; border: 1px solid var(--border);
      background: var(--surface-2); color: #fff; font-size: 0.88rem; outline: none;
    }
    .search-controls input { flex: 1; min-width: 170px; }
    .search-controls input:focus { border-color: var(--green); }

    .quick-stores { display: flex; flex-wrap: wrap; gap: 7px; margin-bottom: 16px; }
    .store-chip {
      padding: 6px 12px; border-radius: 999px; border: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.72); color: #e2e8f0; font-size: 0.78rem; font-weight: 700; cursor: pointer;
    }
    .store-chip:hover, .store-chip.active { border-color: var(--green); background: rgba(52, 211, 153, 0.16); color: #fff; }

    .results-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
    .brand-tile {
      display: flex; flex-direction: column; justify-content: space-between; gap: 10px;
      padding: 14px; border-radius: 14px; background: var(--surface-2); border: 1px solid var(--border);
      cursor: pointer; transition: border-color 0.15s, transform 0.12s;
    }
    .brand-tile:hover, .brand-tile.selected { border-color: var(--green); transform: translateY(-1px); }
    .brand-top { display: flex; align-items: center; gap: 10px; }
    .brand-logo {
      width: 42px; height: 42px; border-radius: 10px; background: #fff; object-fit: contain; padding: 4px; flex-shrink: 0;
    }
    .brand-name { font-size: 0.92rem; font-weight: 800; color: #fff; }
    .brand-cat { font-family: var(--mono); font-size: 0.7rem; color: var(--muted); }
    .brand-range { font-family: var(--mono); font-size: 0.74rem; color: #86efac; }

    .quotes-box {
      margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border);
    }
    .quote-row {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
      padding: 12px 14px; border-radius: 12px; background: var(--surface-2); border: 1px solid var(--border); margin-top: 8px;
    }
    .q-title { font-size: 0.88rem; font-weight: 700; color: #fff; }
    .q-sub { font-family: var(--mono); font-size: 0.74rem; color: #93c5fd; }

    .samsung-card {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px;
      padding: 20px; border-radius: 18px;
      background: linear-gradient(135deg, rgba(37, 99, 235, 0.2), rgba(15, 23, 42, 0.92));
      border: 1px solid rgba(96, 165, 250, 0.42);
    }
    .samsung-card h2 { margin: 0 0 6px; font-size: 1.08rem; }
    .samsung-card p { margin: 0; font-size: 0.84rem; color: #cbd5e1; max-width: 620px; }
    .status { font-family: var(--mono); font-size: 0.78rem; color: #93c5fd; margin-top: 8px; min-height: 1.1em; }
    footer { text-align: center; font-size: 0.76rem; color: #64748b; font-family: var(--mono); }
    footer a { color: #94a3b8; text-decoration: none; }
  </style>
</head>
<body>
  <header class="top">
    <div class="top-in">
      <a class="brand" href="/"><span class="sq"></span><span>passki.xyz / spend</span></a>
      <nav class="nav">
        ${handle ? `<a href="/u/${encodeURIComponent(handle)}">${safeEns}</a>` : ''}
        <a href="/brave-pay">Brave Pay demo</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero">
      <div class="kicker">Gift cards &middot; eSIMs &middot; via CryptoRefills</div>
      <h1>Turn crypto into gift cards and everyday spending</h1>
      <p class="lead">Browse CryptoRefills' live catalog of gift cards and eSIMs with quotes in USDC or BAT, then check out on CryptoRefills. Passki shows the catalog; the purchase and delivery happen on CryptoRefills.</p>
      <form class="identity-bar" id="ident-form">
        <input id="ident-input" type="text" value="${safeEns}" placeholder="you.passki.eth" autocomplete="off" spellcheck="false" aria-label="Your Passki or ENS name" />
        <button type="submit" class="btn sm blue">Load Handle</button>
      </form>
      <div class="status" id="ident-status">${handle ? `Resolving ${safeEns}…` : 'Enter your name to see your addresses. You can browse the catalog without one.'}</div>
    </section>

    <section class="card">
      <form class="search-controls" id="store-form">
        <input id="store-q" type="text" value="Amazon" placeholder="Search any store (Target, Walmart, Starbucks, Uber, eSIM…)" />
        <select id="store-country" aria-label="Country">
          <option value="US" selected>US</option>
          <option value="CA">CA</option>
          <option value="GB">UK</option>
          <option value="DE">DE</option>
          <option value="AR">AR</option>
          <option value="MX">MX</option>
        </select>
        <select id="store-coin" aria-label="Payment token">
          <option value="USDC" selected>USDC (x402)</option>
          <option value="BAT">BAT</option>
        </select>
        <button type="submit" class="btn primary">Search Live Catalog</button>
      </form>

      <div class="quick-stores">
        <button type="button" class="store-chip active" data-q="Amazon">Amazon</button>
        <button type="button" class="store-chip" data-q="Target">Target</button>
        <button type="button" class="store-chip" data-q="Walmart">Walmart</button>
        <button type="button" class="store-chip" data-q="Starbucks">Starbucks</button>
        <button type="button" class="store-chip" data-q="Uber">Uber</button>
        <button type="button" class="store-chip" data-q="DoorDash">DoorDash</button>
        <button type="button" class="store-chip" data-q="Chipotle">Chipotle</button>
        <button type="button" class="store-chip" data-q="Apple">Apple</button>
        <button type="button" class="store-chip" data-q="eSIM">Global eSIM</button>
      </div>

      <div class="status" id="catalog-status">Querying live CryptoRefills MCP catalog…</div>
      <div class="results-grid" id="brands-grid"></div>
      <div class="quotes-box" id="quotes-box" style="display:none">
        <div style="font-family:var(--mono);font-size:0.74rem;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#86efac" id="quotes-title">Quotes</div>
        <div id="quotes-list"></div>
      </div>
    </section>

    <section class="samsung-card">
      <div>
        <h2>Cash out with Peer</h2>
        <p><strong>Peer</strong> is a third-party, peer-to-peer service that trades USDC for a Cash App or Venmo balance using zkTLS payment proofs. This opens Peer; you complete the trade there, then spend that balance however you normally would.</p>
      </div>
      <button type="button" class="btn primary" id="btn-samsung-peer">Open Peer &rarr;</button>
    </section>

    <footer>
      <a href="/">passki.xyz</a> &middot; <a href="/developers">Developers</a> &middot; <a href="/privacy">Privacy</a> &middot; <a href="/brave-pay">Brave Pay demo</a>
    </footer>
  </main>

  <script>
    (function () {
      var identForm = document.getElementById('ident-form');
      var identInput = document.getElementById('ident-input');
      var identStatus = document.getElementById('ident-status');
      var storeForm = document.getElementById('store-form');
      var storeQ = document.getElementById('store-q');
      var storeCountry = document.getElementById('store-country');
      var storeCoin = document.getElementById('store-coin');
      var catalogStatus = document.getElementById('catalog-status');
      var brandsGrid = document.getElementById('brands-grid');
      var quotesBox = document.getElementById('quotes-box');
      var quotesTitle = document.getElementById('quotes-title');
      var quotesList = document.getElementById('quotes-list');
      var btnSamsungPeer = document.getElementById('btn-samsung-peer');

      var currentName = ${JSON.stringify(ens)};

      function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
      }
      // Catalog amounts sometimes already carry a dollar sign.
      function usd(v) { return '$' + String(v).replace(/^\\$/, ''); }

      function loadHandle(name) {
        currentName = (name || '').trim();
        if (!currentName) {
          if (identStatus) identStatus.textContent = 'Enter your name to see your addresses. You can browse the catalog without one.';
          return;
        }
        if (identStatus) identStatus.textContent = 'Resolving ' + currentName + '…';
        fetch('/api/cryptorefills/resolve?name=' + encodeURIComponent(currentName))
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.ok) {
              if (identStatus) identStatus.textContent = (j && j.error) || 'Could not resolve handle';
              return;
            }
            var parts = [];
            if (j.addresses && j.addresses.base) parts.push('Base ' + j.addresses.base.slice(0, 8) + '…');
            if (j.addresses && j.addresses.sol) parts.push('SOL ' + j.addresses.sol.slice(0, 6) + '…');
            if (j.addresses && j.addresses.sui) parts.push('SUI ' + j.addresses.sui.slice(0, 8) + '…');
            if (identStatus) identStatus.textContent = '✓ ' + j.name + (parts.length ? ' · ' + parts.join(' · ') : '');
          })
          .catch(function () {
            if (identStatus) identStatus.textContent = 'Ready with ' + currentName;
          });
      }

      function renderQuotes(brandName, quotes, coin) {
        if (!quotesBox || !quotesList || !quotesTitle) return;
        quotesBox.style.display = 'block';
        quotesTitle.textContent = brandName + ' · ' + coin + ' quotes';
        if (!Array.isArray(quotes) || quotes.length === 0) {
          quotesList.innerHTML = '<div class="quote-row"><div><div class="q-title">Open ' + esc(brandName) + ' directly on CryptoRefills</div><div class="q-sub">Checkout and delivery on CryptoRefills</div></div><a class="btn sm primary" href="https://www.cryptorefills.com/buy?q=' + encodeURIComponent(brandName) + '" target="_blank" rel="noopener">Open Store &#8599;</a></div>';
          return;
        }
        quotesList.innerHTML = quotes.slice(0, 8).map(function (q) {
          var title = esc(q.name || (brandName + (q.value ? ' ' + usd(q.value) : '')));
          var price = esc(q.price ? (q.price + ' ' + (q.coin || coin)) : (q.value ? usd(q.value) : 'Live rate'));
          var buyUrl = 'https://www.cryptorefills.com/buy?q=' + encodeURIComponent(brandName);
          return '<div class="quote-row">'
            + '<div><div class="q-title">' + title + '</div><div class="q-sub">' + price + ' · checkout on CryptoRefills</div></div>'
            + '<a class="btn sm primary" href="' + buyUrl + '" target="_blank" rel="noopener">Buy on CryptoRefills &#8599;</a>'
            + '</div>';
        }).join('');
      }

      function searchCatalog(q, brandOverride) {
        var country = storeCountry ? storeCountry.value : 'US';
        var coin = storeCoin ? storeCoin.value : 'USDC';
        if (catalogStatus) catalogStatus.textContent = 'Querying live CryptoRefills MCP for "' + q + '" (' + country + ', ' + coin + ')…';
        var url = '/api/cryptorefills/catalog?q=' + encodeURIComponent(q) + '&country=' + encodeURIComponent(country) + '&coin=' + encodeURIComponent(coin);
        if (brandOverride) url += '&brand=' + encodeURIComponent(brandOverride);
        fetch(url)
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.ok) {
              if (catalogStatus) catalogStatus.textContent = (j && j.error) || 'Catalog temporarily busy — try another store.';
              return;
            }
            var brands = j.brands || [];
            if (catalogStatus) catalogStatus.textContent = '✓ Found ' + brands.length + ' live brand' + (brands.length === 1 ? '' : 's') + ' in ' + j.countryCode + ' · quotes in ' + j.coin;
            brandsGrid.innerHTML = brands.map(function (b, idx) {
              var isSel = b.brand === j.selectedBrand || (!j.selectedBrand && idx === 0);
              var range = b.min && b.max ? (usd(b.min) + ' – ' + usd(b.max)) : (b.category || 'Instant Digital Card');
              var logo = /^https:\\/\\//.test(String(b.logoUrl || '')) ? b.logoUrl : '';
              return '<div class="brand-tile' + (isSel ? ' selected' : '') + '" data-brand="' + esc(b.brand) + '">'
                + '<div class="brand-top">'
                + (logo ? '<img class="brand-logo" src="' + esc(logo) + '" alt="" loading="lazy" />' : '')
                + '<div><div class="brand-name">' + esc(b.brand) + '</div><div class="brand-cat">' + esc(b.category || 'giftcard') + ' · ' + esc(b.countryCode) + '</div></div>'
                + '</div>'
                + '<div class="brand-range">' + esc(b.outOfStock ? 'Out of stock' : range) + '</div>'
                + '</div>';
            }).join('');
            brandsGrid.querySelectorAll('[data-brand]').forEach(function (tile) {
              tile.addEventListener('click', function () {
                var bn = tile.getAttribute('data-brand');
                if (bn) searchCatalog(q, bn);
              });
            });
            renderQuotes(j.selectedBrand || q, j.quotes || [], j.coin || coin);
          })
          .catch(function () {
            if (catalogStatus) catalogStatus.textContent = 'Could not reach CryptoRefills MCP right now.';
          });
      }

      if (identForm) {
        identForm.addEventListener('submit', function (ev) {
          ev.preventDefault();
          loadHandle(identInput.value);
        });
      }
      if (storeForm) {
        storeForm.addEventListener('submit', function (ev) {
          ev.preventDefault();
          searchCatalog(storeQ.value.trim() || 'Amazon');
        });
      }
      document.querySelectorAll('[data-q]').forEach(function (c) {
        c.addEventListener('click', function () {
          document.querySelectorAll('[data-q]').forEach(function (x) { x.classList.toggle('active', x === c); });
          var q = c.getAttribute('data-q');
          if (storeQ) storeQ.value = q;
          searchCatalog(q);
        });
      });
      if (btnSamsungPeer) {
        btnSamsungPeer.addEventListener('click', function () {
          var bare = currentName.replace(/^@+/, '').replace(/\\.(passki\\.eth|passki\\.xyz|sui|eth)$/i, '').toLowerCase();
          // The USDC goes to this name, so it must be one the visitor typed.
          if (!bare) {
            if (identStatus) identStatus.textContent = 'Enter your Passki name first, so the USDC goes to you.';
            if (identInput) identInput.focus();
            return;
          }
          fetch('/api/onramp/guest-order', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ handle: bare, paymentMethod: 'peer_zktls', amountUsd: '25' })
          })
            .then(function (r) { return r.json(); })
            .then(function (j) {
              if (j && j.checkoutUrl) window.open(j.checkoutUrl, '_blank', 'noopener');
            });
        });
      }

      if (currentName) loadHandle(currentName);
      searchCatalog('Amazon');
    })();
  </script>
</body>
</html>`;
}

export function renderInboxPageHtml(rawHandle?: string | null): string {
  const handle = (rawHandle || 'you').trim().replace(/^@+/, '').replace(/\.(passki\.eth|passki\.xyz|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'you';
  const safeEmail = escapeHtml(`${handle}@passki.xyz`);
  // Honest status page: inbound mail is not routed to passki.xyz yet, so nothing here is live.
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>Passki Inbox — coming soon</title>
  <meta name="description" content="Planned: a ${safeEmail} inbox where strangers attach a small refundable USDC bond. Not live yet.">
  <meta name="robots" content="noindex">
  <link rel="canonical" href="https://passki.xyz/inbox/${encodeURIComponent(handle)}">
  <link rel="icon" href="https://passki.xyz/assets/diamond-192.png" type="image/png">
  <style>
    :root{color-scheme:dark}*{box-sizing:border-box}
    body{margin:0;min-height:100vh;font-family:Inter,system-ui,-apple-system,Segoe UI,sans-serif;color:#e6edf9;line-height:1.55;
      background:radial-gradient(60% 50% at 85% -5%,rgba(77,162,255,.18),transparent 70%),#05070d}
    main{max-width:640px;margin:0 auto;padding:72px 22px}
    .tag{display:inline-block;padding:3px 10px;border-radius:999px;font-size:.75rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase;
      color:#fde68a;background:rgba(250,204,21,.1);border:1px solid rgba(250,204,21,.35)}
    h1{font-size:2rem;margin:.5em 0 .3em}
    p{color:#a9b7d0}
    ol{color:#cbd5e1;padding-left:1.2em}li{margin:.4em 0}
    a{color:#7dd3fc}
  </style>
</head>
<body><main>
  <span class="tag">Coming soon</span>
  <h1>${safeEmail}</h1>
  <p>Planned: an inbox that charges strangers a little to reach you, so spam costs the sender instead of you. It isn't live yet. Mail sent to passki.xyz addresses isn't delivered anywhere today.</p>
  <ol>
    <li>Someone you haven't approved emails you and attaches a small USDC bond (about $0.05).</li>
    <li>You read it. If it's welcome, they get their bond back and you can approve them.</li>
    <li>If it's spam, you keep the bond.</li>
  </ol>
  <p>Your name already works today for <a href="/developers">signing in to sites</a> and for receiving payments on Sui, Ethereum, Solana and Bitcoin.</p>
  <p><a href="/">&larr; passki.xyz</a></p>
</main></body>
</html>`;
}
