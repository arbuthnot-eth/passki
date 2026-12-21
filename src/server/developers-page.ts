/** /developers — Sign in with Passki: docs + live demo. */
export function renderDevelopersPageHtml(): string {
  const code = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const client = `<script src="https://passki.xyz/login.js"></script>
<button id="login">Sign in with Passki</button>
<script>
  login.onclick = async () => {
    const nonce = await (await fetch('/auth/nonce')).text();  // from YOUR server
    const login = await Passki.signIn({ nonce });
    await fetch('/auth/passki', { method: 'POST', body: JSON.stringify(login) });
  };
</script>`;
  const agentCli = `curl -fsSLO https://passki.xyz/passki-agent.mjs

# new post-quantum key + scout.passki.eth (key saved to ~/.passki/agents/scout.json)
node passki-agent.mjs create scout --description "Research agent"

# log in to a site that uses Sign in with Passki (the site gives the nonce)
node passki-agent.mjs sign-in scout --domain example.com --nonce 8f3k2m9q1z

# sign any message with the agent's post-quantum key
node passki-agent.mjs sign scout "hello"`;
  const verifyAgents = `// curl -fsSLO https://passki.xyz/passki-verify.mjs   (one file, no dependencies, no API key)
import { requireAgent } from './passki-verify.mjs';

export default {
  fetch: requireAgent((request, agent) => new Response('Hello ' + (agent.name ?? agent.agentUrl)), {
    origin: 'https://yourapp.com',  // your own address
    human: true,                    // only agents that a passkey approved
  }),
};`;
  const server = `// your server — check the nonce you issued, then:
const r = await fetch('https://passki.xyz/api/auth/verify', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ message, signature, domain: 'yourapp.com', nonce }),
}).then((r) => r.json());

if (r.ok) {
  // r.name        "brando.passki.eth"
  // r.address     the Sui address (same on every login, any device)
  // r.postQuantum true when signed with an ML-DSA-65 (NIST FIPS 204) key
  // r.scheme      "ml-dsa-65" | "ed25519" | "passkey" | "zklogin" | …
}`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in with Passki — developers</title>
<meta name="description" content="Add post-quantum username login to any site in two lines. Users sign in as name.passki.eth with a wallet, a passkey, or an ML-DSA-65 key.">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;font-family:Inter,system-ui,-apple-system,Segoe UI,sans-serif;color:#e6edf9;line-height:1.55;
background:radial-gradient(60% 50% at 85% -5%,rgba(77,162,255,.20),transparent 70%),radial-gradient(45% 40% at 5% 105%,rgba(99,102,241,.14),transparent 70%),#05070d;min-height:100vh}
main{max-width:860px;margin:0 auto;padding:64px 22px 80px}
.kicker{color:#60a5fa;font-weight:700;letter-spacing:.06em;font-size:.8rem;text-transform:uppercase}
h1{font-size:clamp(2rem,5vw,3.1rem);line-height:1.08;margin:.3em 0 .35em;letter-spacing:-.02em}
h1 em{font-style:normal;background:linear-gradient(135deg,#60a5fa,#22d3ee);-webkit-background-clip:text;background-clip:text;color:transparent}
.lede{font-size:1.1rem;color:#a9b7d0;max-width:640px}
.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;margin:34px 0}
.cell{padding:16px;border-radius:14px;background:rgba(255,255,255,.03);border:1px solid rgba(148,180,255,.12)}
.cell b{display:block;margin-bottom:4px}.cell span{color:#93a4c3;font-size:.9rem}
h2{font-size:1.25rem;margin:46px 0 12px}
pre{margin:0;padding:16px 18px;border-radius:14px;overflow:auto;background:#0a0f1c;border:1px solid rgba(148,180,255,.14);font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;color:#cfe0ff}
.demo{margin-top:26px;padding:22px;border-radius:16px;background:linear-gradient(180deg,#0d1424,#080c16);border:1px solid rgba(148,180,255,.16)}
button.pk{padding:12px 20px;border:0;border-radius:12px;cursor:pointer;font-weight:700;font-size:1rem;color:#04101f;background:linear-gradient(135deg,#3b82f6,#22d3ee)}
#out{margin-top:16px;font:13px/1.6 ui-monospace,monospace;white-space:pre-wrap;color:#a9b7d0}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:.78rem;font-weight:700}
.pq{background:rgba(34,211,238,.15);color:#a5f3fc;border:1px solid rgba(34,211,238,.4)}
.cl{background:rgba(255,255,255,.06);color:#cbd5e1;border:1px solid rgba(255,255,255,.12)}
a{color:#7dd3fc}
footer{margin-top:60px;color:#64748b;font-size:.85rem}
</style></head><body><main>
<div class="kicker">Sign in with Passki</div>
<h1>One username, every site.<br><em>Quantum-safe</em> when you want it.</h1>
<p class="lede">Let people sign in as <b>name.passki.eth</b> with whatever they already use: a Sui wallet, a passkey, social login, or an ML-DSA-65 post-quantum key on Sui mainnet. No passwords, no emails, no gas. Two lines to add.</p>
<div class="row">
<div class="cell"><b>Universal</b><span>The same name resolves through ENS on Ethereum and on Sui, so one login identity works across chains.</span></div>
<div class="cell"><b>Post-quantum</b><span>Logins signed with NIST FIPS 204 ML-DSA-65 come back flagged <code>postQuantum: true</code>.</span></div>
<div class="cell"><b>Key rotation built in</b><span>Users can add a passkey or PQ key to their Sui address (native address aliases). Their identity doesn't change.</span></div>
</div>
<div class="demo">
<button class="pk" id="demo" type="button">Sign in with Passki</button>
<div id="out">Try it: sign in with your Passki name. Nothing is spent.</div>
</div>
<h2>1 · Add the button</h2>
<pre>${code(client)}</pre>
<h2>2 · Verify on your server</h2>
<pre>${code(server)}</pre>
<h2>3 · Give an AI agent a Passki</h2>
<p class="lede" style="font-size:1rem">One command gives an agent a post-quantum Sui wallet (ML-DSA-65), a free <code>name.passki.eth</code>, and Sign in with Passki logins. The key is made and kept on the agent's machine; passki.xyz only sees signatures. Needs Node 20+.</p>
<pre>${code(agentCli)}</pre>
<p class="lede" style="font-size:1rem">Free names are limited to 3 new names per wallet and 10 per network per day. Brand names (Brave, Coinbase, Sui and others) are reserved for the brand's own X account. Source: <a href="https://github.com/arbuthnot-eth/passki/tree/master/packages/passki-agent">packages/passki-agent</a>.</p>
<h2>4 · Know which agents call your site</h2>
<p class="lede" style="font-size:1rem">Checks signed requests from Passki agents and from any agent using the open Web Bot Auth standard. Ordinary visitors are answered on your own server and nothing about them is sent to Passki. For a signed request, Passki receives the method, URL, body and a short fixed list of headers, never cookies or authorization headers. A valid signature tells you which agent it is, not that you should trust it.</p>
<pre>${code(verifyAgents)}</pre>
<p class="lede" style="font-size:1rem">Works in Cloudflare Workers, Next.js, Hono, Bun and Express. Guide: <a href="https://github.com/arbuthnot-eth/passki/tree/master/packages/passki-verify">packages/passki-verify</a>.</p>
<h2>What gets checked</h2>
<p class="lede" style="font-size:1rem">The message names your domain and nonce and expires after 10 minutes. The signature has to be valid for the address, either from the address's own key or from a key on its Sui alias list. The name must currently belong to that address: the SuiNS owner wins, otherwise the .passki.eth record. The popup only sends the result to the site that opened it.</p>
<footer>passki.xyz · <a href="/api/pq/name/brando">PQ name lookup API</a> · <a href="/">Get a name</a></footer>
</main>
<script src="/login.js"></script>
<script>
const out = document.getElementById('out');
document.getElementById('demo').onclick = async () => {
  out.textContent = 'Waiting for the Passki window…';
  try {
    const login = await Passki.signIn();
    out.textContent = 'Verifying…';
    const r = await Passki.verify(login);
    if (!r.ok) { out.textContent = '✗ ' + r.error; return; }
    out.innerHTML = '✓ Signed in as <b>' + r.name + '</b> ' + (r.postQuantum ? '<span class="badge pq">post-quantum · ' + r.scheme + '</span>' : '<span class="badge cl">' + r.scheme + '</span>') + '\\n' + JSON.stringify(r, null, 2).replace(/</g, '&lt;');
  } catch (e) { out.textContent = e.message === 'closed' || e.message === 'cancelled' ? 'Cancelled.' : '✗ ' + e.message; }
};
</script>
</body></html>`;
}
