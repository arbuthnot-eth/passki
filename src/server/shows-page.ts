/** GET /shows — verified-human retention leaderboard and demo series. */
import { DEMO_SERIES } from './shows-retention.js';

export function renderShowsPageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Shows ranked by who comes back · Passki</title>
  <meta name="description" content="Verified-human retention: passkey viewers attest they watched, and series rank by who returns for episode 2. Bots cannot fake a passkey return." />
  <link rel="canonical" href="https://passki.xyz/shows" />
  <link rel="icon" href="/assets/diamond-192.png" type="image/png" />
  <style>
    :root { --bg:#0b090b; --panel:#151216; --line:rgba(162,164,170,.18); --text:#eef2f7; --muted:#9b9da4; --pink:#f29bd4; --silver:#d2d3d6; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font:15px/1.55 Inter,system-ui,-apple-system,sans-serif; }
    a { color:var(--pink); text-decoration:none; } a:hover { text-decoration:underline; }
    .wrap { max-width:1040px; margin:0 auto; padding:22px 18px 80px; }
    header.top { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:28px; }
    .brand { display:flex; gap:10px; align-items:center; color:#fff; font-weight:700; }
    .brand img { width:26px; height:26px; border-radius:7px; }
    nav a { color:var(--muted); font-size:.85rem; margin-left:14px; }
    h1 { font-size:clamp(1.8rem,4.4vw,2.8rem); line-height:1.08; letter-spacing:-.03em; margin:0 0 12px; }
    .lede { color:#cfd0d3; max-width:720px; margin:0 0 24px; }
    h2 { font-size:1.1rem; margin:28px 0 12px; }
    .panel { border:1px solid var(--line); border-radius:14px; padding:16px; background:var(--panel); margin-bottom:12px; }
    .table-scroll { overflow-x:auto; -webkit-overflow-scrolling:touch; }
    table { width:100%; min-width:640px; border-collapse:collapse; font-size:.88rem; }
    th, td { text-align:left; padding:9px 8px; border-bottom:1px solid var(--line); }
    th { color:var(--muted); font-size:.75rem; text-transform:uppercase; letter-spacing:.06em; }
    button, .btn { background:#c4278a; color:#fff; border:0; border-radius:10px; padding:10px 14px; font-weight:700; cursor:pointer; }
    button.alt { background:transparent; color:var(--pink); border:1px solid rgba(242,155,212,.4); }
    .muted { color:var(--muted); }
    .ep { display:flex; justify-content:space-between; gap:12px; align-items:center; padding:10px 0; border-bottom:1px solid var(--line); flex-wrap:wrap; }
    code, pre { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    pre { background:#090709; border:1px solid var(--line); border-radius:12px; padding:14px; overflow:auto; font-size:.8rem; color:#e6e6e8; max-width:100%; white-space:pre-wrap; overflow-wrap:anywhere; }
    #status { min-height:1.4em; color:var(--silver); }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <a class="brand" href="/"><img src="/assets/ski-192.png" alt="" />Passki</a>
      <nav>
        <a href="/developers">Developers</a>
        <a href="/me">Dashboard</a>
        <a href="/mandates">Mandates</a>
        <a href="/llms.txt">llms.txt</a>
      </nav>
    </header>
    <h1>Rank shows by who comes back</h1>
    <p class="lede">A view counts only when a person signs in with a passkey and attests they watched. One palias, one view per episode. Series rank by the Wilson lower bound of episode 1 to episode 2 returns, so a tiny perfect sample cannot beat a large solid one.</p>
    <p id="status" class="muted">Loading leaderboard…</p>
    <p class="muted">On a phone, swipe the table sideways to see the score.</p>
    <div class="panel table-scroll">
      <table>
        <thead><tr><th>Series</th><th>Creator</th><th>Ep1 viewers</th><th>Returned for Ep2</th><th>Score</th></tr></thead>
        <tbody id="board"></tbody>
      </table>
    </div>
    <h2>Demo series</h2>
    <div class="panel" id="demo"></div>
    <h2>Embed on another platform</h2>
    <pre>&lt;script src="https://passki.xyz/login.js"&gt;&lt;/script&gt;
&lt;script src="https://passki.xyz/shows.js"&gt;&lt;/script&gt;
&lt;script&gt;
  PasskiShows.leaderboard().then(console.log);
  // After the player reports ≥ 70% watched:
  PasskiShows.attest({ seriesId: '${DEMO_SERIES.id}', episodeId: 'ep1', watchPercent: 80 });
&lt;/script&gt;</pre>
    <p class="muted">Public JSON: <a href="/api/shows/leaderboard">/api/shows/leaderboard</a> · <a href="/api/shows/${DEMO_SERIES.id}/stats">/api/shows/${DEMO_SERIES.id}/stats</a> · <a href="/api/capabilities.json">capabilities</a></p>
  </div>
  <script src="/login.js"></script>
  <script src="/shows.js"></script>
  <script>
  (function () {
    var status = document.getElementById('status');
    var board = document.getElementById('board');
    var demo = document.getElementById('demo');
    function cell(text) { var td = document.createElement('td'); td.textContent = text; return td; }
    function say(msg) { status.textContent = msg; }
    PasskiShows.leaderboard().then(function (j) {
      board.textContent = '';
      var rows = (j && j.series) || [];
      if (!rows.length) { say('No series yet.'); return; }
      rows.forEach(function (s) {
        var tr = document.createElement('tr');
        var name = document.createElement('td');
        var a = document.createElement('a');
        a.href = '/api/shows/' + encodeURIComponent(s.id);
        a.textContent = s.title || s.id;
        name.appendChild(a);
        tr.appendChild(name);
        tr.appendChild(cell(s.creator || ''));
        tr.appendChild(cell(String(s.uniqueEp1 || 0)));
        var ret = s.ep1ToEp2 || {};
        tr.appendChild(cell((ret.returned || 0) + ' / ' + (ret.fromViewers || 0)));
        tr.appendChild(cell((Number(s.score) || 0).toFixed(3)));
        board.appendChild(tr);
      });
      say('Leaderboard uses the Wilson lower bound of verified episode 1 to episode 2 returns.');
    }).catch(function (e) { say(e.message || 'Could not load leaderboard'); });

    PasskiShows.series('${DEMO_SERIES.id}').then(function (j) {
      demo.textContent = '';
      var h = document.createElement('p');
      h.textContent = (j.title || '${DEMO_SERIES.title}') + ' · ' + (j.creator || '');
      demo.appendChild(h);
      (j.episodes || []).forEach(function (ep) {
        var row = document.createElement('div');
        row.className = 'ep';
        var left = document.createElement('div');
        left.textContent = 'Ep' + ep.index + ' · ' + ep.title + (ep.gated ? ' · paid unlock' : '');
        row.appendChild(left);
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = ep.gated ? 'alt' : '';
        btn.textContent = ep.gated ? 'Paid unlock counts as a return' : 'Attest watched';
        btn.onclick = function () {
          if (ep.gated) {
            say('Episode ' + ep.index + ' is paid. Sign in with a passkey and pay to unlock; a paid unlock counts as a return.');
            return;
          }
          say('Waiting for passkey…');
          PasskiShows.attest({ seriesId: '${DEMO_SERIES.id}', episodeId: ep.id, watchPercent: 80 }).then(function (r) {
            say(r.ok ? ('Counted ' + r.palias + ' for ' + ep.id + (r.counted ? '' : ' (already counted)')) : (r.error || 'Could not attest'));
          }).catch(function (e) { say(e && (e.message === 'closed' || e.message === 'cancelled') ? 'Sign-in cancelled.' : (e.message || 'Sign-in cancelled.')); });
        };
        row.appendChild(btn);
        demo.appendChild(row);
      });
    }).catch(function () {});
  })();
  </script>
</body>
</html>`;
}
