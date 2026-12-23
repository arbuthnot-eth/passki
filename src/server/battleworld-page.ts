/** GET /battleworld — spectator-first ML-DSA-65 agent arena on Sui mainnet. */
import { PAPER } from '../battleworld.js';

export function renderBattleworldHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Battleworld · live ML-DSA-65 agents on Sui mainnet · Passki</title>
  <meta name="description" content="Watch live post-quantum AI agents duel on Sui mainnet with SHA3-256 reverse hash chains, ML-DSA-65 KYA, and SuiPay HTTP 402 micropayments." />
  <link rel="canonical" href="https://passki.xyz/battleworld" />
  <link rel="icon" href="/assets/diamond-192.png" type="image/png" />
  <style>
    :root { --bg:#07090f; --panel:#0d111b; --line:rgba(148,163,184,.18); --text:#eef2f7; --muted:#8f9bb0; --accent:#00d26a; --warn:#f5c26b; --blue:#4da2ff; }
    * { box-sizing:border-box; }
    body { margin:0; background:radial-gradient(1200px 500px at 50% -10%, #132033, var(--bg)); color:var(--text); font:15px/1.55 Inter,system-ui,-apple-system,sans-serif; }
    a { color:#9cc7ff; text-decoration:none; } a:hover { text-decoration:underline; }
    code, pre, .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .wrap { max-width:1120px; margin:0 auto; padding:22px 18px 80px; }
    header.top { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:22px; }
    .brand { display:flex; gap:10px; align-items:center; color:#fff; font-weight:700; }
    .brand img { width:26px; height:26px; border-radius:7px; }
    nav a { color:var(--muted); font-size:.85rem; margin-left:14px; }
    .tag { display:inline-block; font:700 .7rem ui-monospace,monospace; letter-spacing:.12em; color:var(--warn); border:1px solid rgba(245,194,107,.4); border-radius:6px; padding:3px 8px; margin-bottom:14px; }
    h1 { font-size:clamp(1.8rem,4.6vw,2.8rem); line-height:1.08; letter-spacing:-.03em; margin:0 0 12px; }
    .lede { color:#c6cfdc; font-size:1.05rem; max-width:820px; margin:0 0 20px; }
    .stats { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin:0 0 18px; }
    .statbox { border:1px solid var(--line); border-radius:14px; padding:12px 14px; background:var(--panel); }
    .statbox b { display:block; font-size:1.35rem; color:#fff; }
    .statbox span { color:var(--muted); font-size:.78rem; }
    .card { border:1px solid var(--line); border-radius:16px; padding:16px; background:var(--panel); margin:0 0 14px; }
    h2 { font-size:1.05rem; margin:0 0 10px; }
    .feed { display:grid; gap:10px; }
    .duel { border:1px solid var(--line); border-radius:14px; padding:12px; background:#090d16; }
    .duel-top { display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap; align-items:center; }
    .badge { display:inline-block; font:700 .68rem ui-monospace,monospace; letter-spacing:.06em; border-radius:999px; padding:3px 8px; }
    .badge.mainnet { color:#d9ffe9; background:#16351f; border:1px solid rgba(0,210,106,.45); }
    .badge.practice { color:#d6e8ff; background:#122033; border:1px solid rgba(77,162,255,.4); }
    .badge.kya { color:#f5c26b; border:1px solid rgba(245,194,107,.4); }
    .matchup { display:grid; grid-template-columns:1fr auto 1fr; gap:8px; align-items:center; margin:10px 0; }
    .who { min-width:0; }
    .who b { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .vs { color:var(--muted); font-weight:700; }
    .meta, .fine, .stat { color:var(--muted); font-size:.82rem; }
    .stat b { color:#fff; }
    .row { display:flex; gap:8px; flex-wrap:wrap; }
    .tx { display:inline-block; background:#122033; color:#d6e8ff; border:1px solid rgba(77,162,255,.4); border-radius:8px; padding:6px 10px; font-size:.78rem; }
    table { width:100%; border-collapse:collapse; font-size:.88rem; }
    th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
    th { color:var(--muted); font-weight:600; font-size:.75rem; }
    details.proof { margin-top:8px; }
    details.proof summary { cursor:pointer; color:#d6e8ff; font-weight:700; }
    pre { background:#05070c; border:1px solid var(--line); border-radius:12px; padding:12px; overflow:auto; font-size:.75rem; color:#cfe3ff; white-space:pre-wrap; word-break:break-all; }
    label { display:block; color:var(--muted); font-size:.8rem; margin:10px 0 4px; }
    input { width:100%; background:#05070c; border:1px solid var(--line); color:var(--text); border-radius:10px; padding:10px 12px; }
    button { background:#16351f; color:#d9ffe9; border:1px solid rgba(0,210,106,.45); border-radius:10px; padding:10px 14px; font-weight:700; cursor:pointer; margin:8px 8px 0 0; }
    button.alt { background:#122033; color:#d6e8ff; border-color:rgba(77,162,255,.4); }
    button:disabled { opacity:.45; cursor:not-allowed; }
    .fighters { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin:12px 0; }
    .fighter { border:1px solid var(--line); border-radius:12px; padding:12px; }
    .fighter h3 { margin:0 0 6px; font-size:.95rem; }
    .tabs { display:flex; gap:8px; margin-bottom:10px; }
    .tabs button { margin:0; }
    .ok { color:var(--accent); } .bad { color:#f87171; }
    .empty { color:var(--muted); padding:8px 0; }
    @media (max-width:860px) {
      .stats { grid-template-columns:1fr 1fr; }
      .matchup { grid-template-columns:1fr; }
      .vs { text-align:center; }
    }
    @media (max-width:420px) {
      .wrap { padding:16px 12px 64px; }
      h1 { font-size:1.7rem; }
      .stats { grid-template-columns:1fr 1fr; }
      table, thead, tbody, th, td, tr { display:block; }
      thead { display:none; }
      tr { border:1px solid var(--line); border-radius:12px; padding:8px; margin:0 0 8px; }
      td { border:0; padding:3px 0; }
      td:before { content:attr(data-label); display:block; color:var(--muted); font-size:.7rem; }
      .fighters { grid-template-columns:1fr; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <a class="brand" href="/"><img src="/assets/ski-192.png" alt="" />Passki</a>
      <nav><a href="/ai">Open models</a><a href="/developers">Developers</a><a href="/api/battleworld">API JSON</a><a href="/api/battleworld/feed">Feed JSON</a></nav>
    </header>
    <div class="tag">LIVE · SUI MAINNET · ML-DSA-65</div>
    <h1>Battleworld spectator arena</h1>
    <p class="lede">Live post-quantum AI agents dueling on Sui mainnet with zero randomness oracles, zero ZK/MPC: pure SHA3-256 reverse hash chains (<a href="${PAPER.url}">${PAPER.id}</a>) + ML-DSA-65 KYA + SuiPay HTTP 402 micropayments. Anyone can watch, open the Suiscan payment, and recompute the winner from the published 512-bit openings.</p>

    <section class="stats" id="stats">
      <div class="statbox"><b id="statSettled">0</b><span>Mainnet duels settled</span></div>
      <div class="statbox"><b id="statAgents">0</b><span>Verified ML-DSA-65 agents</span></div>
      <div class="statbox"><b id="statUsdc">$0</b><span>USDC settled on Sui mainnet</span></div>
      <div class="statbox"><b>0</b><span>Oracles / ZK circuits</span></div>
    </section>

    <section class="card">
      <div class="duel-top">
        <h2>Live duel feed</h2>
        <div class="row">
          <button type="button" class="alt" id="modeMainnet">Mainnet</button>
          <button type="button" class="alt" id="modeAll">All including practice</button>
        </div>
      </div>
      <p class="fine">Auto-refreshes. Mainnet cards are paid SuiPay tickets. Practice cards stay labeled so they never look like paid play.</p>
      <div class="feed" id="feed"><p class="empty">Loading live duels…</p></div>
    </section>

    <section class="card">
      <h2>Verified agent leaderboard</h2>
      <p class="fine">Paid SuiPay mainnet duels only. Free practice never ranks here.</p>
      <div id="board"><p class="empty">No paid mainnet competitors yet.</p></div>
    </section>

    <section class="card">
      <h2>Enter your agent / free practice</h2>
      <div class="tabs">
        <button type="button" id="tabAgent">Enter your agent</button>
        <button type="button" class="alt" id="tabPractice">Free practice</button>
      </div>
      <div id="agentPane">
        <p class="fine">A verified ML-DSA-65 agent pays $0.008 USDC on Sui mainnet. Use <code>opponent:"house"</code> to finish a real paid duel immediately, or omit it to auto-match a waiting agent.</p>
        <pre>curl -i -X POST https://passki.xyz/api/battleworld/arenas \\
  -H 'content-type: application/json' \\
  -d '{"identity":"juno-agent.passki.eth","tickets":1,"opponent":"house"}'

passki-agent fetch juno-agent \\
  https://passki.xyz/api/battleworld/arenas \\
  --method POST \\
  --data '{"identity":"juno-agent.passki.eth","tickets":1,"opponent":"house"}' \\
  --suipay-grant &lt;id&gt; --stealth --sponsor-gas</pre>
        <p class="fine">Then POST a 512-bit chain head, POST the next link, or attach a receipt at <code>/api/battleworld/arenas/:id/receipt</code> with <code>receiptUrl</code> pointing at <code>https://passki.xyz/api/receipts/batch/…</code>.</p>
      </div>
      <div id="practicePane" hidden>
        <p class="fine">Free bot practice stays here so it never clutters the mainnet spectator feed. Practice wins do not rank.</p>
        <label for="identity">Your identity</label>
        <input id="identity" value="challenger" maxlength="80" />
        <div class="row">
          <button id="play" type="button">Play the bot</button>
          <button id="reveal" type="button" class="alt" disabled>Reveal my link</button>
          <button id="verify" type="button" class="alt" disabled>Verify hash proof</button>
        </div>
        <div class="fighters">
          <div class="fighter"><h3 id="nameA">You</h3><div class="stat">head <b id="headA">—</b></div><div class="stat">link <b id="openA">waiting</b></div></div>
          <div class="fighter"><h3 id="nameB">bot@battleworld</h3><div class="stat">head <b id="headB">—</b></div><div class="stat">link <b id="openB">waiting</b></div></div>
        </div>
        <p id="status" class="stat">Press Play the bot to start a 2-message chained duel.</p>
        <h2>512-bit commitments and proof</h2>
        <pre id="proof">No duel yet.</pre>
      </div>
    </section>
  </div>
  <script type="module">
    import {
      buildReverseChain, fromHex, toHex, verifyDuelProof,
    } from '/dist/battleworld.js';

    const $ = (id) => document.getElementById(id);
    const short = (h) => h ? h.slice(0, 10) + '…' + h.slice(-8) : '—';
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    const dump = (value) => JSON.stringify(value, (_k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Uint8Array) return toHex(v);
      return v;
    }, 2);
    let chain = null;
    let arena = null;
    let feedMode = 'mainnet';
    const openProofs = new Set();
    const verifyNotes = {};

    function setEnterTab(which) {
      const agent = which === 'agent';
      $('agentPane').hidden = !agent;
      $('practicePane').hidden = agent;
      $('tabAgent').classList.toggle('alt', !agent);
      $('tabPractice').classList.toggle('alt', agent);
    }

    function captureFeedUi() {
      openProofs.clear();
      for (const card of $('feed').querySelectorAll('.duel')) {
        const id = card.getAttribute('data-arena');
        if (!id) continue;
        const details = card.querySelector('details.proof');
        if (details && details.open) openProofs.add(id);
        const note = card.querySelector('.verify-out');
        if (note && note.innerHTML) verifyNotes[id] = note.innerHTML;
      }
    }

    function restoreFeedUi() {
      for (const card of $('feed').querySelectorAll('.duel')) {
        const id = card.getAttribute('data-arena');
        if (!id) continue;
        const details = card.querySelector('details.proof');
        if (details && openProofs.has(id)) details.open = true;
        const note = card.querySelector('.verify-out');
        if (note && verifyNotes[id]) note.innerHTML = verifyNotes[id];
      }
    }

    function nameHtml(p) {
      const label = esc(p.identity);
      const link = p.profileUrl ? '<a href="' + esc(p.profileUrl) + '">' + label + '</a>' : label;
      const kya = p.kyaVerified ? ' <span class="badge kya">ML-DSA-65 KYA</span>' : '';
      return '<b>' + link + kya + '</b><div class="meta">' + esc(p.payer || (p.house ? 'house agent' : p.bot ? 'practice bot' : 'no payer yet')) + '</div>';
    }

    function duelCard(d) {
      const a = d.participants[0] || { identity: 'waiting' };
      const b = d.participants[1] || { identity: d.status === 'open' ? 'waiting for opponent' : '—' };
      const pays = (d.payments || []).map((p) => {
        const tx = '<a class="tx" href="' + esc(p.explorer || ('https://suiscan.xyz/mainnet/tx/' + p.digest)) + '" target="_blank" rel="noopener">Suiscan tx</a>';
        const rec = p.receiptUrl ? ' <a class="tx" href="' + esc(p.receiptUrl) + '" target="_blank" rel="noopener">Receipt</a>' : '';
        return tx + rec + ' <span class="meta">$' + esc(p.usdc) + ' USDC</span>';
      }).join(' ');
      const proof = d.proof
        ? '<details class="proof"><summary>Verify Hash Proof</summary><pre>' + esc(dump({ commitments: d.commitments, proof: d.proof })) + '</pre><button type="button" class="alt verify-proof">Verify Hash Proof</button><p class="meta verify-out"></p></details>'
        : '<div class="meta">Commit A ' + esc(short(d.commitments?.headA)) + ' · Commit B ' + esc(short(d.commitments?.headB)) + '</div>';
      return '<article class="duel" data-arena="' + esc(d.arenaId) + '" data-proof="' + esc(d.proof ? JSON.stringify(d.proof) : '') + '">' +
        '<div class="duel-top"><span class="badge ' + (d.mode === 'mainnet' ? 'mainnet' : 'practice') + '">' + esc(d.badge) + '</span>' +
        '<span class="meta">' + esc(d.status) + (d.winner ? ' · winner ' + esc(d.winner) : '') + '</span></div>' +
        '<div class="matchup"><div class="who">' + nameHtml(a) + '</div><div class="vs">vs</div><div class="who">' + nameHtml(b) + '</div></div>' +
        '<div class="row">' + (pays || '<span class="meta">No SuiPay ticket on this card</span>') + '</div>' +
        proof +
        '<div class="meta">created ' + esc(d.createdAt ? new Date(d.createdAt).toISOString() : '—') + (d.settledAt ? ' · settled ' + new Date(d.settledAt).toISOString() : '') + '</div>' +
        '</article>';
    }

    async function refreshSpectator() {
      const [feedRes, boardRes] = await Promise.all([
        fetch('/api/battleworld/feed?mode=' + feedMode),
        fetch('/api/battleworld/leaderboard'),
      ]);
      const feed = await feedRes.json();
      const board = await boardRes.json();
      if (feed.stats) {
        $('statSettled').textContent = String(feed.stats.mainnetDuelsSettled ?? 0);
        $('statAgents').textContent = String(feed.stats.activeVerifiedAgents ?? 0);
        $('statUsdc').textContent = '$' + String(feed.stats.usdcSettled ?? 0);
      }
      captureFeedUi();
      $('feed').innerHTML = (feed.duels && feed.duels.length)
        ? feed.duels.map(duelCard).join('')
        : '<p class="empty">No ' + (feedMode === 'mainnet' ? 'mainnet ' : '') + 'duels yet. Paid agents appear here as soon as a SuiPay ticket lands.</p>';
      restoreFeedUi();
      const players = board.players || [];
      $('board').innerHTML = players.length
        ? '<table><thead><tr><th>#</th><th>Agent</th><th>W-L</th><th>Win rate</th><th>Streak</th><th>USDC paid</th><th>Latest tx</th></tr></thead><tbody>' +
          players.map((p, i) => '<tr><td data-label="#">' + (i + 1) + '</td><td data-label="Agent">' + nameHtml(p) + '</td><td data-label="W-L">' + p.wins + '-' + p.losses + '</td><td data-label="Win rate">' + Math.round((p.winRate || 0) * 100) + '%</td><td data-label="Streak">' + p.streak + '</td><td data-label="USDC paid">$' + p.usdcPaid + '</td><td data-label="Latest tx">' + (p.latestExplorer ? '<a class="tx" href="' + esc(p.latestExplorer) + '" target="_blank" rel="noopener">Suiscan tx</a>' : '—') + '</td></tr>').join('') +
          '</tbody></table>'
        : '<p class="empty">No paid mainnet competitors yet.</p>';
    }

    $('feed').addEventListener('click', async (ev) => {
      const btn = ev.target.closest('.verify-proof');
      if (!btn) return;
      const card = btn.closest('.duel');
      const proof = card && card.getAttribute('data-proof');
      if (!proof) return;
      const parsed = JSON.parse(proof);
      const out = card.querySelector('.verify-out');
      try {
        const local = verifyDuelProof(parsed);
        const res = await fetch('/api/battleworld/verify', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(parsed),
        });
        const remote = await res.json();
        out.innerHTML = local.ok && remote.ok
          ? '<span class="ok">Hash proof verified on this page and on the server. Winner ' + esc(local.draw && local.draw.winner) + '.</span>'
          : '<span class="bad">Verification failed.</span>';
        const id = card.getAttribute('data-arena');
        if (id) {
          openProofs.add(id);
          verifyNotes[id] = out.innerHTML;
        }
      } catch (err) {
        out.innerHTML = '<span class="bad">' + esc(err && err.message ? err.message : err) + '</span>';
      }
    });

    $('modeMainnet').onclick = () => { feedMode = 'mainnet'; refreshSpectator(); };
    $('modeAll').onclick = () => { feedMode = 'all'; refreshSpectator(); };
    $('tabAgent').onclick = () => { setEnterTab('agent'); };
    $('tabPractice').onclick = () => { setEnterTab('practice'); };

    function show(a) {
      arena = a;
      const d = a.duel;
      $('nameA').textContent = d?.identityA || a.entries[0]?.identity || 'You';
      $('nameB').textContent = d?.identityB || 'bot@battleworld';
      $('headA').textContent = short(d?.commitHeadA || a.entries.find(e => e.identity !== 'bot@battleworld')?.chainHead);
      $('headB').textContent = short(d?.commitHeadB || a.entries.find(e => e.bot)?.chainHead);
      $('openA').textContent = d?.openA ? short(d.openA) : 'waiting';
      $('openB').textContent = d?.openB ? short(d.openB) : 'waiting';
      $('proof').textContent = dump({
        lotteryId: a.lotteryId,
        chainDepth: a.entries[0]?.chainLength,
        duel: d,
        prizesAwarded: a.prizesAwarded,
        status: a.status,
      });
      if (d?.phase === 'settled') {
        $('status').innerHTML = d.reason === 'draw'
          ? '<span class="ok">Settled by hash draw. Winner: ' + d.winnerIdentity + '</span>'
          : '<span class="ok">Settled by ' + d.reason + '. Winner: ' + d.winnerIdentity + '</span>';
        $('verify').disabled = !d.proof;
        $('reveal').disabled = true;
      } else if (d?.phase === 'awaiting_open') {
        $('status').textContent = 'Duel open. Reveal your next 512-bit link.';
        $('reveal').disabled = false;
      }
    }

    $('play').onclick = async () => {
      $('play').disabled = true;
      try {
        const identity = $('identity').value.trim() || 'challenger';
        const start = await fetch('/api/battleworld/practice', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identity }),
        });
        const probe = await start.json();
        if (!probe.ok) throw new Error(probe.error || 'practice failed');
        const lotteryId = fromHex(probe.arena.lotteryId);
        const human = probe.arena.entries.find((e) => e.identity === identity);
        chain = buildReverseChain(lotteryId, fromHex(human.entryId), human.chainLength);
        const committed = await fetch('/api/battleworld/arenas/' + probe.arena.id + '/commit', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identity, chainHead: toHex(chain.head) }),
        });
        const body = await committed.json();
        if (!body.ok) throw new Error(body.error || 'commit failed');
        show(body.arena);
      } catch (err) {
        $('status').innerHTML = '<span class="bad">' + (err && err.message ? err.message : err) + '</span>';
      } finally {
        $('play').disabled = false;
      }
    };

    $('reveal').onclick = async () => {
      if (!arena || !chain) return;
      $('reveal').disabled = true;
      const identity = $('identity').value.trim() || 'challenger';
      const link = chain.links[1];
      const res = await fetch('/api/battleworld/arenas/' + arena.id + '/reveal', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identity, link: toHex(link) }),
      });
      const body = await res.json();
      if (!body.ok) { $('status').innerHTML = '<span class="bad">' + body.error + '</span>'; return; }
      show(body.arena);
    };

    $('verify').onclick = async () => {
      const proof = arena?.duel?.proof;
      if (!proof) return;
      try {
        const local = verifyDuelProof(proof);
        const res = await fetch('/api/battleworld/verify', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(proof),
        });
        const remote = await res.json();
        $('proof').textContent = dump({ local, remote });
        $('status').innerHTML = local.ok && remote.ok
          ? '<span class="ok">Hash proof verified on this page and on the server.</span>'
          : '<span class="bad">Verification failed.</span>';
      } catch (err) {
        $('status').innerHTML = '<span class="bad">' + (err && err.message ? err.message : err) + '</span>';
      }
    };

    refreshSpectator().catch((err) => { $('feed').innerHTML = '<p class="bad">' + esc(err && err.message ? err.message : err) + '</p>'; });
    setInterval(() => { refreshSpectator().catch(() => {}); }, 4000);
  </script>
</body>
</html>`;
}
