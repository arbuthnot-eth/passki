/**
 * Mobile-first Real-World Spend (`/spend`, `/spend/:handle`) & Paid-to-Delete-Spam Inbox (`/inbox`, `/inbox/:handle`).
 *
 * Connects the closed-loop Passki economy directly to live production endpoints:
 *   - `GET /api/cryptorefills/catalog` (10,500+ real-world brands across 180+ countries)
 *   - `GET /api/cryptorefills/resolve` (live ENSv2 `.passki.eth` & `.eth` resolution + BAT/USDC balances)
 *   - `POST /api/onramp/guest-order` (Peer zkTLS Cash App/Venmo -> Samsung/Google/Apple Wallet tap-to-pay)
 *   - `GET /api/email/inbox/:handle/summary` (live PasskiX402Hub anti-spam bond & allowlist telemetry)
 */

import { escapeHtml } from './handle-profile.js';

export function renderSpendPageHtml(rawHandle?: string | null): string {
  const handle = (rawHandle || 'brando').trim().replace(/^@+/, '').replace(/\.(passki\.eth|passki\.xyz|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'brando';
  const safeHandle = escapeHtml(handle);
  const safeEns = escapeHtml(`${handle}.passki.eth`);
  const safeEmail = escapeHtml(`${handle}@passki.xyz`);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>Spend ${safeEns} — 10,500+ Real-World Stores &amp; Samsung Wallet Tap-to-Pay</title>
  <meta name="description" content="Spend your Passki USDC or BAT instantly at 10,500+ real-world stores (Target, Walmart, Amazon, Starbucks, Uber, eSIMs) with Seal-encrypted barcode delivery to ${safeEmail} or tap-to-pay via Samsung Wallet + Peer zkTLS.">
  <link rel="canonical" href="https://passki.xyz/spend/${encodeURIComponent(handle)}">
  <link rel="icon" href="https://passki.xyz/assets/ski-192.png" type="image/png">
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
        <a href="/inbox/${encodeURIComponent(handle)}">Paid Inbox</a>
        <a href="/u/${encodeURIComponent(handle)}">${safeEns}</a>
        <a href="/brave">Workbench</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero">
      <div class="kicker">Samsung &amp; Phone Checkout &middot; 10,500+ Brands &middot; 180+ Countries</div>
      <h1>Spend straight from your handle at real-world checkouts</h1>
      <p class="lead">Pull up an instant store barcode in 10 seconds using USDC or BAT (PINs delivered Seal-encrypted to <strong>${safeEmail}</strong> &mdash; ready to scan at checkout or save to Samsung Wallet), or cash out to your Cash App card in Samsung Wallet via zero-KYC Peer zkTLS.</p>
      <form class="identity-bar" id="ident-form">
        <input id="ident-input" type="text" value="${safeEns}" autocomplete="off" spellcheck="false" aria-label="Your Passki or ENS handle" />
        <span class="pill" id="ident-delivery">Delivery: ${safeEmail}</span>
        <button type="submit" class="btn sm blue">Load Handle</button>
      </form>
      <div class="status" id="ident-status">Resolving ${safeEns} live balances &amp; encrypted inbox…</div>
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
        <div style="font-family:var(--mono);font-size:0.74rem;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#86efac" id="quotes-title">Live Quotes</div>
        <div id="quotes-list"></div>
      </div>
    </section>

    <section class="samsung-card">
      <div>
        <h2>Tap ANY Physical Terminal With Samsung Wallet Today</h2>
        <p>Swipe up Samsung Wallet &rarr; tap your Cash App Visa card at any grocery store or coffee shop. Use zero-KYC <strong>Peer zkTLS</strong> to move Passki USDC straight to your <code>$cashtag</code> in minutes — zero bank wait.</p>
      </div>
      <button type="button" class="btn primary" id="btn-samsung-peer">Cash Out to Cash App / Samsung Wallet &rarr;</button>
    </section>

    <footer>
      <a href="/">passki.xyz</a> &middot; <a href="/inbox/${encodeURIComponent(handle)}">Paid-to-Delete-Spam Inbox</a> &middot; <a href="/privacy">Privacy</a> &middot; <a href="/brave">Workbench</a>
    </footer>
  </main>

  <script>
    (function () {
      var identForm = document.getElementById('ident-form');
      var identInput = document.getElementById('ident-input');
      var identDelivery = document.getElementById('ident-delivery');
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

      var currentName = ${JSON.stringify(`${handle}.passki.eth`)};
      var currentEmail = ${JSON.stringify(`${handle}@passki.xyz`)};

      function loadHandle(name) {
        currentName = (name || 'brando.passki.eth').trim();
        var bare = currentName.replace(/^@+/, '').replace(/\\.(passki\\.eth|passki\\.xyz|sui|eth)$/i, '').toLowerCase();
        currentEmail = (bare || 'brando') + '@passki.xyz';
        if (identDelivery) identDelivery.textContent = 'Seal Inbox: ' + currentEmail;
        if (identStatus) identStatus.textContent = 'Resolving ' + currentName + ' via ENSv2 + live balances…';
        fetch('/api/cryptorefills/resolve?name=' + encodeURIComponent(currentName))
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.ok) {
              if (identStatus) identStatus.textContent = (j && j.error) || 'Could not resolve handle';
              return;
            }
            if (j.texts && j.texts.email) {
              currentEmail = j.texts.email;
              if (identDelivery) identDelivery.textContent = 'Seal Inbox: ' + currentEmail;
            }
            var parts = [];
            if (j.addresses && j.addresses.base) parts.push('Base ' + j.addresses.base.slice(0, 8) + '…');
            if (j.addresses && j.addresses.sol) parts.push('SOL ' + j.addresses.sol.slice(0, 6) + '…');
            if (j.addresses && j.addresses.sui) parts.push('SUI ' + j.addresses.sui.slice(0, 8) + '…');
            if (identStatus) identStatus.textContent = '✓ Resolved ' + j.name + (parts.length ? ' · ' + parts.join(' · ') : '') + ' · Voucher PINs encrypted to ' + currentEmail;
          })
          .catch(function () {
            if (identStatus) identStatus.textContent = 'Ready with ' + currentName + ' · Delivery: ' + currentEmail;
          });
      }

      function renderQuotes(brandName, quotes, coin) {
        if (!quotesBox || !quotesList || !quotesTitle) return;
        quotesBox.style.display = 'block';
        quotesTitle.textContent = brandName + ' · Live ' + coin + ' Quotes → ' + currentEmail;
        if (!Array.isArray(quotes) || quotes.length === 0) {
          quotesList.innerHTML = '<div class="quote-row"><div><div class="q-title">Open ' + brandName + ' directly on CryptoRefills</div><div class="q-sub">Use ' + currentEmail + ' for Seal-encrypted barcode delivery</div></div><a class="btn sm primary" href="https://www.cryptorefills.com/buy?q=' + encodeURIComponent(brandName) + '" target="_blank" rel="noopener">Open Store &#8599;</a></div>';
          return;
        }
        quotesList.innerHTML = quotes.slice(0, 8).map(function (q) {
          var title = q.name || (brandName + (q.value ? ' $' + q.value : ''));
          var price = q.price ? (q.price + ' ' + (q.coin || coin)) : (q.value ? '$' + q.value : 'Live rate');
          var buyUrl = 'https://www.cryptorefills.com/buy?q=' + encodeURIComponent(brandName);
          return '<div class="quote-row">'
            + '<div><div class="q-title">' + title + '</div><div class="q-sub">' + price + ' · PIN delivered to ' + currentEmail + '</div></div>'
            + '<a class="btn sm primary" href="' + buyUrl + '" target="_blank" rel="noopener">Get Barcode &#8599;</a>'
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
            if (catalogStatus) catalogStatus.textContent = '✓ Found ' + brands.length + ' live brand' + (brands.length === 1 ? '' : 's') + ' in ' + j.countryCode + ' (zero KYC · x402 ' + j.coin + ')';
            brandsGrid.innerHTML = brands.map(function (b, idx) {
              var isSel = b.brand === j.selectedBrand || (!j.selectedBrand && idx === 0);
              var range = b.min && b.max ? ('$' + b.min + ' – $' + b.max) : (b.category || 'Instant Digital Card');
              return '<div class="brand-tile' + (isSel ? ' selected' : '') + '" data-brand="' + b.brand.replace(/"/g, '&quot;') + '">'
                + '<div class="brand-top">'
                + (b.logoUrl ? '<img class="brand-logo" src="' + b.logoUrl + '" alt="" loading="lazy" />' : '')
                + '<div><div class="brand-name">' + b.brand + '</div><div class="brand-cat">' + (b.category || 'giftcard') + ' · ' + b.countryCode + '</div></div>'
                + '</div>'
                + '<div class="brand-range">' + (b.outOfStock ? 'Out of stock' : range) + '</div>'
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
          var bare = currentName.replace(/^@+/, '').replace(/\\.(passki\\.eth|passki\\.xyz|sui|eth)$/i, '').toLowerCase() || 'brando';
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

      loadHandle(currentName);
      searchCatalog('Amazon');
    })();
  </script>
</body>
</html>`;
}

export function renderInboxPageHtml(rawHandle?: string | null): string {
  const handle = (rawHandle || 'brando').trim().replace(/^@+/, '').replace(/\.(passki\.eth|passki\.xyz|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'brando';
  const safeHandle = escapeHtml(handle);
  const safeEmail = escapeHtml(`${handle}@passki.xyz`);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>${safeEmail} — Get Paid to Delete Spam (Passki x402 Inbox)</title>
  <meta name="description" content="Anti-spam x402 inbox for ${safeEmail}: strangers attach a refundable USDC bond. Real friends get refunded in 1 click ($0 cost); spammers pay you when you hit Delete.">
  <link rel="canonical" href="https://passki.xyz/inbox/${encodeURIComponent(handle)}">
  <link rel="icon" href="https://passki.xyz/assets/ski-192.png" type="image/png">
  <style>
    * { box-sizing: border-box; }
    :root {
      --bg: #060913; --surface: #0d1324; --surface-2: #080d1a;
      --border: rgba(148, 163, 184, 0.2); --text: #f1f5f9; --muted: #94a3b8;
      --green: #34d399; --blue: #4da2ff; --red: #f87171;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    body {
      margin: 0; min-height: 100vh;
      background:
        radial-gradient(880px 460px at 14% 0%, rgba(77, 162, 255, 0.16), transparent 58%),
        radial-gradient(760px 500px at 88% 92%, rgba(52, 211, 153, 0.14), transparent 58%),
        var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      line-height: 1.55;
    }
    .top {
      position: sticky; top: 0; z-index: 20; backdrop-filter: blur(16px);
      background: rgba(6, 9, 19, 0.86); border-bottom: 1px solid var(--border);
    }
    .top-in { max-width: 900px; margin: 0 auto; padding: 11px 16px; display: flex; align-items: center; justify-content: space-between; }
    .brand { display: inline-flex; align-items: center; gap: 8px; color: #fff; text-decoration: none; font-family: var(--mono); font-weight: 700; font-size: 0.86rem; }
    .sq { width: 13px; height: 13px; border-radius: 3px; background: var(--blue); border: 1.5px solid #fff; }
    .nav { display: flex; gap: 12px; font-size: 0.8rem; }
    .nav a { color: var(--muted); text-decoration: none; }
    .nav a:hover { color: #fff; }
    main { max-width: 900px; margin: 0 auto; padding: 24px 16px 72px; display: flex; flex-direction: column; gap: 18px; }
    .hero {
      padding: 24px; border-radius: 20px;
      background: linear-gradient(155deg, rgba(15, 23, 42, 0.92), rgba(15, 23, 42, 0.68));
      border: 1px solid rgba(77, 162, 255, 0.34);
    }
    .kicker { font-family: var(--mono); font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: var(--green); margin-bottom: 6px; }
    h1 { margin: 0 0 8px; font-size: clamp(1.65rem, 4.5vw, 2.45rem); letter-spacing: -0.03em; line-height: 1.1; }
    .lead { margin: 0 0 16px; color: #cbd5e1; font-size: 0.95rem; max-width: 680px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(155px, 1fr)); gap: 10px; }
    .stat { padding: 14px; border-radius: 14px; background: var(--surface-2); border: 1px solid var(--border); }
    .stat-k { font-family: var(--mono); font-size: 0.68rem; text-transform: uppercase; color: var(--muted); }
    .stat-v { font-size: 1.35rem; font-weight: 900; color: #fff; margin-top: 3px; }
    .stat-v.green { color: var(--green); }
    .card { padding: 20px; border-radius: 18px; background: var(--surface); border: 1px solid var(--border); }
    .card h2 { margin: 0 0 6px; font-size: 1.05rem; }
    .card p { margin: 0 0 14px; font-size: 0.84rem; color: var(--muted); }
    .mail-list { display: flex; flex-direction: column; gap: 10px; }
    .mail-row {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      padding: 14px; border-radius: 14px; background: var(--surface-2); border: 1px solid var(--border);
    }
    .mail-row.done { opacity: 0.55; }
    .mail-from { font-family: var(--mono); font-size: 0.74rem; color: #93c5fd; }
    .mail-subj { font-size: 0.92rem; font-weight: 800; color: #fff; margin: 2px 0; }
    .mail-bond { font-family: var(--mono); font-size: 0.74rem; color: var(--green); }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .btn {
      padding: 8px 13px; border-radius: 10px; border: 1px solid var(--border);
      background: rgba(30, 41, 59, 0.85); color: #fff; font-size: 0.78rem; font-weight: 700; cursor: pointer; text-decoration: none;
    }
    .btn.pocket { background: linear-gradient(135deg, #16a34a, #22c55e); color: #03150a; border-color: rgba(134, 239, 172, 0.6); font-weight: 800; }
    .btn.refund { background: rgba(59, 130, 246, 0.16); border-color: rgba(96, 165, 250, 0.45); color: #bfdbfe; }
    .loop-bar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      margin-top: 14px; padding: 14px 16px; border-radius: 14px;
      background: rgba(16, 185, 129, 0.1); border: 1px solid rgba(52, 211, 153, 0.4);
    }
    footer { text-align: center; font-size: 0.76rem; color: #64748b; font-family: var(--mono); }
    footer a { color: #94a3b8; text-decoration: none; }
  </style>
</head>
<body>
  <header class="top">
    <div class="top-in">
      <a class="brand" href="/"><span class="sq"></span><span>${safeEmail}</span></a>
      <nav class="nav">
        <a href="/spend/${encodeURIComponent(handle)}">Spend at 10,500+ Stores</a>
        <a href="/u/${encodeURIComponent(handle)}">Profile</a>
        <a href="/brave">Workbench</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero">
      <div class="kicker">Cloudflare Email Routing &times; PasskiX402Hub &times; Seal Encryption</div>
      <h1>Get paid cents to delete spam</h1>
      <p class="lead">Unknown senders emailing <strong>${safeEmail}</strong> must attach a refundable USDC anti-spam bond ($0 gas on Sui). Real humans get refunded automatically when you reply; spammers pay you when you hit Delete.</p>
      <div class="stats">
        <div class="stat"><div class="stat-k">Live DO Held Bonds</div><div class="stat-v" id="st-held">…</div></div>
        <div class="stat"><div class="stat-k">Delivered / Allowlisted</div><div class="stat-v" id="st-deliv">…</div></div>
        <div class="stat"><div class="stat-k">Default Spam Bond</div><div class="stat-v green">$0.05 – $0.25</div></div>
        <div class="stat"><div class="stat-k">Earned Deleting Spam</div><div class="stat-v green" id="st-earned">$0.00</div></div>
      </div>
    </section>

    <section class="card">
      <h2>Try the Paid-to-Delete-Spam Loop</h2>
      <p>Experience how <code>EmailPaywallEngine</code> turns spam into instant spending balance (live telemetry from <code>GET /api/email/inbox/${safeHandle}/summary</code> loaded above):</p>
      <div class="mail-list" id="mail-list"></div>
      <div class="loop-bar">
        <div><strong id="loop-msg">Delete a spammer above to earn USDC, or reply to refund a real human ($0 cost).</strong></div>
        <a class="btn pocket" href="/spend/${encodeURIComponent(handle)}">Spend Earnings at 10,500+ Stores &rarr;</a>
      </div>
    </section>

    <footer>
      <a href="/">passki.xyz</a> &middot; <a href="/spend/${encodeURIComponent(handle)}">Spend at Stores</a> &middot; <a href="/privacy">Privacy</a> &middot; <a href="/manifesto">Manifesto</a>
    </footer>
  </main>

  <script>
    (function () {
      var handle = ${JSON.stringify(handle)};
      var stHeld = document.getElementById('st-held');
      var stDeliv = document.getElementById('st-deliv');
      var stEarned = document.getElementById('st-earned');
      var mailList = document.getElementById('mail-list');
      var loopMsg = document.getElementById('loop-msg');

      fetch('/api/email/inbox/' + encodeURIComponent(handle) + '/summary')
        .then(function (r) { return r.json(); })
        .then(function (j) {
          var s = (j && j.summary) || {};
          if (stHeld) stHeld.textContent = String(s.heldCount ?? s.held ?? 0);
          if (stDeliv) stDeliv.textContent = String((s.deliveredCount ?? s.delivered ?? 0) + ' / ' + (s.allowlistCount ?? 0));
        })
        .catch(function () {
          if (stHeld) stHeld.textContent = '0';
          if (stDeliv) stDeliv.textContent = '0 / 0';
        });

      var earnedCents = 0;
      var items = [
        { id: 'm1', from: 'blast@cold-leads-ai.io', subj: 'Quick 15-min synergy call to 10x your funnel?', bondCents: 25, state: 'held' },
        { id: 'm2', from: 'promo@crypto-airdrop-claim.xyz', subj: 'URGENT: Claim your exclusive allocation now', bondCents: 25, state: 'held' },
        { id: 'm3', from: 'alex@brave.com', subj: 'Reviewing your brave-core multichain ENS PR #41748', bondCents: 25, state: 'held' }
      ];

      function render() {
        mailList.innerHTML = items.map(function (m) {
          var amt = '$' + (m.bondCents / 100).toFixed(2);
          var btns = m.state === 'held'
            ? '<button type="button" class="btn pocket" data-act="pocket" data-id="' + m.id + '">Delete &amp; Pocket ' + amt + '</button>'
              + '<button type="button" class="btn refund" data-act="refund" data-id="' + m.id + '">Reply &amp; Refund ' + amt + '</button>'
            : '<span style="font-family:var(--mono);font-size:0.75rem;color:' + (m.state === 'pocketed' ? '#4ade80' : '#93c5fd') + '">'
              + (m.state === 'pocketed' ? '✓ Deleted · Pocketed ' + amt + ' USDC' : '✓ Allowlisted · Refunded ' + amt + ' ($0 cost)') + '</span>';
          return '<div class="mail-row' + (m.state !== 'held' ? ' done' : '') + '">'
            + '<div><div class="mail-from">' + m.from + '</div><div class="mail-subj">' + m.subj + '</div><div class="mail-bond">x402 Bond Attached: ' + amt + ' Sui USDC</div></div>'
            + '<div class="actions">' + btns + '</div></div>';
        }).join('');

        mailList.querySelectorAll('[data-act]').forEach(function (b) {
          b.addEventListener('click', function () {
            var id = b.getAttribute('data-id');
            var act = b.getAttribute('data-act');
            items.forEach(function (m) {
              if (m.id !== id || m.state !== 'held') return;
              if (act === 'pocket') {
                m.state = 'pocketed';
                earnedCents += m.bondCents;
                if (stEarned) stEarned.textContent = '$' + (earnedCents / 100).toFixed(2);
                if (loopMsg) loopMsg.textContent = 'You pocketed $' + (earnedCents / 100).toFixed(2) + ' USDC deleting spam — ready to spend at 10,500+ stores.';
              } else {
                m.state = 'refunded';
                if (loopMsg) loopMsg.textContent = 'Refunded ' + m.from + ' and allowlisted them — future emails are free ($0.00).';
              }
            });
            render();
          });
        });
      }
      render();
    })();
  </script>
</body>
</html>`;
}
