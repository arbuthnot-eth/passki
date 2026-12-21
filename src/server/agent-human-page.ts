/** /agent-human/:name — a person approves an agent with a passkey, or takes the approval back. */
export function renderAgentHumanPageHtml(label: string): string {
  // label comes from sanitizeAgentCardPaliasLabel: lowercase letters, digits and hyphens only.
  const name = label + '.passki.eth';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Approve ${name} · Passki</title><meta name="robots" content="noindex">
<link rel="icon" href="/assets/diamond-192.png" type="image/png">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:22px;font:16px/1.55 Inter,system-ui,-apple-system,sans-serif;color:#e6edf9;background:#05070d}
main{width:100%;max-width:460px;padding:28px;border-radius:18px;background:#0b1120;border:1px solid rgba(148,180,255,.16)}
h1{font-size:1.4rem;line-height:1.25;margin:0 0 6px;overflow-wrap:anywhere}
p{color:#a9b7d0;margin:10px 0}.addr{font:12px ui-monospace,monospace;color:#7f90b0;overflow-wrap:anywhere}
button{width:100%;min-height:48px;margin-top:12px;border:0;border-radius:12px;font:inherit;font-weight:600;cursor:pointer;background:#4da2ff;color:#04101f}
button.alt{background:transparent;color:#cfe0ff;border:1px solid rgba(148,180,255,.3)}button:disabled{opacity:.5;cursor:default}
button:focus-visible{outline:3px solid #cfe0ff;outline-offset:2px}[hidden]{display:none}#msg{min-height:1.5em}#msg.err{color:#fca5a5}
</style></head><body><main>
<h1 id="title">${name}</h1><p id="lede">Loading…</p><p class="addr" id="addr"></p>
<button id="go" hidden></button><button id="make" class="alt" hidden>Create a passkey for approvals</button>
<p id="msg" role="status" aria-live="polite"></p>
<noscript><p>This page needs JavaScript to use your passkey.</p></noscript>
</main><script>
(() => {
  const NAME = ${JSON.stringify(name)}, LABEL = ${JSON.stringify(label)}, linkId = location.hash.slice(1);
  const $ = (id) => document.getElementById(id), go = $('go'), make = $('make');
  const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const say = (t, err) => { $('msg').textContent = t; $('msg').className = err ? 'err' : ''; };
  const show = (title, lede) => { $('title').textContent = title; $('lede').textContent = lede; go.hidden = make.hidden = true; $('addr').textContent = ''; };
  const api = async (path, body) => {
    const r = await fetch('/api/agent-human/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong. Try again.'), { reason: j.reason });
    return j;
  };
  let created = null;
  const ask = async (challenge, rpId) => {
    const c = await navigator.credentials.get({ publicKey: { challenge: dec(challenge), rpId, userVerification: 'required', allowCredentials: created ? [{ type: 'public-key', id: created.rawId }] : [] } });
    const r = c.response;
    return { credentialId: enc(c.rawId), clientDataJSON: enc(r.clientDataJSON), authenticatorData: enc(r.authenticatorData), signature: enc(r.signature), ...(created ? { publicKey: created.key } : {}) };
  };
  const run = (f) => async () => {
    go.disabled = make.disabled = true; say('Waiting for your passkey…');
    try { await f(); } catch (e) {
      if (e.reason === 'unknown_passkey') { make.hidden = false; say('Passki doesn’t know that passkey yet. Create one for approvals below.', true); }
      else say(e.name === 'NotAllowedError' ? 'Your passkey wasn’t used. Try again when you’re ready.' : e.message, true);
    }
    go.disabled = make.disabled = false;
  };
  const status = async () => {
    const s = await api('agent/' + LABEL);
    if (!s.humanApproved) return show(NAME, 'No one has approved this agent with a passkey.');
    show(NAME, 'A person approved this agent with their passkey on ' + new Date(s.approvedAt).toLocaleDateString() + '. This doesn’t show who they are.');
    go.textContent = 'Remove my approval'; go.className = 'alt'; go.hidden = false;
    go.onclick = run(async () => { await api('unlink', { agentPalias: NAME, assertion: await ask(s.unlinkChallenge, s.rpId) }); show(NAME, 'Your approval was removed.'); say(''); });
  };
  const request = async () => {
    const q = await api('request/' + encodeURIComponent(linkId));
    if (q.agentPalias !== NAME) throw new Error('This link is for a different agent.');
    show('Approve ' + NAME + '?', 'Only approve an agent you run. Others will see that a person approved it, but not who you are.');
    $('addr').textContent = q.agentAddress;
    go.textContent = 'Approve with passkey'; go.hidden = make.hidden = false;
    const approve = async () => { await api('approve', { linkId, assertion: await ask(q.challenge, q.rpId) }); history.replaceState(null, '', location.pathname); created = null; await status(); say('Approved.'); };
    go.onclick = run(approve);
    make.onclick = run(async () => {
      const c = await navigator.credentials.create({ publicKey: {
        challenge: dec(q.challenge), rp: { id: q.rpId, name: 'Passki' }, attestation: 'none', pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'Passki agent approvals', displayName: 'Passki agent approvals' },
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      } });
      const key = c.response.getPublicKey && c.response.getPublicKey();
      if (!key) throw new Error('This browser can’t share the new passkey’s public key. Try another browser.');
      created = { rawId: c.rawId, key: enc(key) }; make.hidden = true; go.textContent = 'Approve with my new passkey';
      say('Passkey created. Confirm once more to approve.');
      await approve();
    });
  };
  if (!window.PublicKeyCredential) return show(NAME, 'This browser doesn’t support passkeys.');
  (linkId ? request() : status()).catch((e) => { show(NAME, ''); say(e.message, true); });
})();
</script></body></html>`;
}
