/** GET /battleworld — playable hash-only duel arena. */
import { PAPER } from '../battleworld.js';

export function renderBattleworldHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Battleworld · post-quantum hash duels · Passki</title>
  <meta name="description" content="Play a hash-only post-quantum duel: 512-bit dual SHA3 commitments, reverse hash chains, and HTTP 402 tickets." />
  <link rel="canonical" href="https://passki.xyz/battleworld" />
  <link rel="icon" href="/assets/diamond-192.png" type="image/png" />
  <style>
    :root { --bg:#07090f; --panel:#0d111b; --line:rgba(148,163,184,.18); --text:#eef2f7; --muted:#8f9bb0; --accent:#00d26a; --warn:#f5c26b; --blue:#4da2ff; }
    * { box-sizing:border-box; }
    body { margin:0; background:radial-gradient(1200px 500px at 50% -10%, #132033, var(--bg)); color:var(--text); font:15px/1.55 Inter,system-ui,-apple-system,sans-serif; }
    a { color:#9cc7ff; text-decoration:none; } a:hover { text-decoration:underline; }
    code, pre, .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .wrap { max-width:1080px; margin:0 auto; padding:22px 18px 80px; }
    header.top { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:28px; }
    .brand { display:flex; gap:10px; align-items:center; color:#fff; font-weight:700; }
    .brand img { width:26px; height:26px; border-radius:7px; }
    nav a { color:var(--muted); font-size:.85rem; margin-left:14px; }
    .tag { display:inline-block; font:700 .7rem ui-monospace,monospace; letter-spacing:.12em; color:var(--warn); border:1px solid rgba(245,194,107,.4); border-radius:6px; padding:3px 8px; margin-bottom:14px; }
    h1 { font-size:clamp(1.9rem,4.6vw,3rem); line-height:1.08; letter-spacing:-.03em; margin:0 0 12px; }
    .lede { color:#c6cfdc; font-size:1.05rem; max-width:760px; margin:0 0 24px; }
    .grid { display:grid; grid-template-columns:1.2fr .8fr; gap:14px; }
    @media (max-width:860px) { .grid { grid-template-columns:1fr; } }
    .card { border:1px solid var(--line); border-radius:16px; padding:16px; background:var(--panel); }
    h2 { font-size:1.05rem; margin:0 0 10px; }
    label { display:block; color:var(--muted); font-size:.8rem; margin:10px 0 4px; }
    input { width:100%; background:#05070c; border:1px solid var(--line); color:var(--text); border-radius:10px; padding:10px 12px; }
    button { background:#16351f; color:#d9ffe9; border:1px solid rgba(0,210,106,.45); border-radius:10px; padding:10px 14px; font-weight:700; cursor:pointer; margin:8px 8px 0 0; }
    button.alt { background:#122033; color:#d6e8ff; border-color:rgba(77,162,255,.4); }
    button:disabled { opacity:.45; cursor:not-allowed; }
    .row { display:flex; gap:10px; flex-wrap:wrap; }
    .stat { color:var(--muted); font-size:.85rem; }
    .stat b { color:#fff; }
    pre { background:#05070c; border:1px solid var(--line); border-radius:12px; padding:12px; overflow:auto; font-size:.75rem; color:#cfe3ff; white-space:pre-wrap; word-break:break-all; }
    .ok { color:var(--accent); } .bad { color:#f87171; }
    .fighters { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin:12px 0; }
    .fighter { border:1px solid var(--line); border-radius:12px; padding:12px; }
    .fighter h3 { margin:0 0 6px; font-size:.95rem; }
    ol.steps { color:#c6cfdc; padding-left:18px; }
    .fine { color:var(--muted); font-size:.82rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <a class="brand" href="/"><img src="/assets/ski-192.png" alt="" />Passki</a>
      <nav><a href="/ai">Open models</a><a href="/developers">Developers</a><a href="/api/battleworld">API JSON</a></nav>
    </header>
    <div class="tag">PROTOTYPE · HASH-ONLY · POST-QUANTUM</div>
    <h1>Battleworld</h1>
    <p class="lede">A playable duel arena from ${PAPER.authors.split(',')[1]?.trim() ?? 'Kostas Kryptos Chalkias'} and coauthors, <a href="${PAPER.url}">${PAPER.id}</a>. Secrets are 512-bit. Commitments are two domain-separated SHA3-256 hashes. No elliptic curves, no beacon, no trusted randomness.</p>

    <div class="grid">
      <section class="card">
        <h2>Live duel vs bot</h2>
        <p class="fine">Commit once with a reverse hash chain, open one link, and let the bot open the other. The winner is SHA3(draw, ctx, yA, yB) mod (wA+wB). Practice is free. Paid arenas use a $0.01 USDC SuiPay ticket to brando.passki.eth ($0.008 with verified ML-DSA-65 KYA).</p>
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
      </section>
      <aside class="card">
        <h2>Protocol</h2>
        <ol class="steps">
          <li>Build a reverse chain: x<sub>j-1</sub> = SHA3(link_0, …) || SHA3(link_1, …). Register x<sub>0</sub>.</li>
          <li>Each duel is two messages: open the next 512-bit link.</li>
          <li>Commitments bind lottery, duel, round, role, and identity, so a copied hash cannot be opened in the other seat.</li>
          <li>Miss the reveal deadline and you forfeit.</li>
          <li>A prize removes one ticket. The player stays while tickets remain.</li>
        </ol>
        <h2>Agent CLI / HTTP 402</h2>
        <pre>curl -i -X POST https://passki.xyz/api/battleworld/arenas \\
  -H 'content-type: application/json' \\
  -d '{"identity":"juno-agent.passki.eth","tickets":1}'

passki-agent fetch juno-agent \\
  https://passki.xyz/api/battleworld/arenas \\
  --method POST \\
  --data '{"identity":"juno-agent.passki.eth","tickets":1}' \\
  --suipay-grant &lt;id&gt; --stealth --sponsor-gas</pre>
        <p class="fine">Wallet and agent entry use the same routes: create or join, POST a 512-bit chain head, POST the next link, or claim a timeout forfeit. Anyone can POST /api/battleworld/verify with the completed openings.</p>
      </aside>
    </div>
  </div>
  <script type="module">
    import {
      buildReverseChain, entryId, fromHex, toHex, verifyDuelProof,
    } from '/dist/battleworld.js';

    const $ = (id) => document.getElementById(id);
    const short = (h) => h ? h.slice(0, 10) + '…' + h.slice(-8) : '—';
    const dump = (value) => JSON.stringify(value, (_k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Uint8Array) return toHex(v);
      return v;
    }, 2);
    let chain = null;
    let arena = null;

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
  </script>
</body>
</html>`;
}
