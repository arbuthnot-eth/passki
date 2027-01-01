/**
 * Passki agent accounts (passki-agent-account/v1): a loss-capped account view for one agent.
 *
 * Combines, for an agent palias:
 *   1. the on-chain loss cap: a linked Sui Agent Payments (SuiPay) grant on Sui mainnet, or the testnet agent_vault;
 *   2. recourse: what can be recovered, and how (refund windows, disputes, reply credits);
 *   3. post-quantum identity: the ML-DSA-65 key bound to the agent's name;
 *   4. a plain statement of guarantees, including that the account is not FDIC insured.
 *
 * The `providers` slot is where a future Mysten agent-account or insurance provider can be listed. It is empty today.
 *
 *   GET /accounts/:agent        HTML page
 *   GET /api/accounts/:agent    JSON
 */
import { sanitizeAgentCardPaliasLabel } from './agent-card.js';
import type { SpendMandateDeps } from './spend-mandate.js';
import { grantLinkView, type GrantInspector } from './suipay-grant-link.js';

export const AGENT_ACCOUNT_VERSION = 'passki-agent-account/v1';
const DAY_MS = 86_400_000;

export const NOT_FDIC_INSURED =
  'Not FDIC insured. No bank, deposit insurance, or insurance policy backs this account. ' +
  'FDIC insurance covers deposits at insured banks; under the FDIC GENIUS Act rule effective January 18, 2027, ' +
  'people holding stablecoins are not insured on a pass-through basis. The protection here is a spending cap enforced by code.';

export interface AgentAccountDeps {
  mandates: SpendMandateDeps;
  lookupPq: (label: string) => Promise<{ claimed: boolean; pqAddress: string | null }>;
  inspectGrant?: GrantInspector;
  now?: () => Date;
}

export async function buildAgentAccount(rawAgent: string, deps: AgentAccountDeps) {
  const label = sanitizeAgentCardPaliasLabel(rawAgent);
  if (!label) return null;
  const palias = label + '.passki.eth';
  let pq: { claimed: boolean; pqAddress: string | null } = { claimed: false, pqAddress: null };
  try { pq = await deps.lookupPq(label); } catch { /* registry unavailable */ }

  let mandate: Record<string, unknown> | null = null;
  let grant: Awaited<ReturnType<typeof grantLinkView>> = null;
  const md = deps.mandates;
  if (md.storeForOwner && md.index) {
    const hit = await md.index.lookup(label).catch(() => null);
    if (hit) {
      const store = md.storeForOwner(hit.ownerLabel);
      const rec = await store.get(hit.mandateId).catch(() => null);
      if (rec) {
        const nowMs = (deps.now?.() ?? new Date()).getTime();
        const ticks = await store.ticks(rec.mandateId, nowMs - DAY_MS).catch(() => []);
        const spentToday = ticks.reduce((n, t) => n + BigInt(t.amount), 0n);
        const expired = nowMs >= Date.parse(rec.body.expiresAt);
        mandate = {
          mandateId: rec.mandateId,
          status: rec.status === 'revoked' ? 'revoked' : expired ? 'expired' : 'active',
          ownerPalias: rec.body.ownerPalias,
          asset: rec.body.asset,
          dailyCap: rec.body.dailyCap,
          totalCap: rec.body.totalCap,
          spentTotal: rec.spentTotal,
          spentToday: spentToday.toString(),
          allowedPayees: rec.body.allowedPayees,
          allowedCategories: rec.body.allowedCategories,
          expiresAt: rec.body.expiresAt,
          enforcedBy: 'Passki server, when the signed agent pays a Passki endpoint or passki-agent checks before paying',
        };
        grant = await grantLinkView({ ...md, storeForOwner: () => store }, rec, deps.inspectGrant).catch(() => null);
      }
    }
  }

  const g = grant?.state;
  const onchainActive = !!g?.found && !!g.active;
  return {
    ok: true,
    version: AGENT_ACCOUNT_VERSION,
    kind: 'loss-capped agent account',
    agent: { palias, label, registered: pq.claimed },
    identity: {
      keyType: pq.pqAddress ? 'ML-DSA-65' : null,
      postQuantum: !!pq.pqAddress,
      address: pq.pqAddress,
      note: pq.pqAddress
        ? 'The agent signs with an ML-DSA-65 key (FIPS 204), a post-quantum signature scheme. This protects the identity and signatures, not the funds.'
        : 'No ML-DSA-65 key is bound to this name.',
      suipayDelegateNote:
        'Sui Agent Payments grant settlement is documented for Ed25519 delegate keys. Whether an ML-DSA-65 address can be a SuiPay grant delegate has not been confirmed on mainnet.',
    },
    lossCap: {
      onchain: grant
        ? {
            provider: 'sui-agent-payments',
            network: 'sui:mainnet',
            grantId: grant.grantId,
            linkedAt: grant.linkedAt,
            state: g,
            enforcedBy: 'Sui mainnet: spend_account checks the grant budget, per-payment cap, expiry, pause and revoke on every settlement',
          }
        : null,
      offchainMandate: mandate,
      testnetVault: {
        module: 'passki_alias::agent_vault',
        network: 'sui:testnet',
        packageId: '0x0ea0afdc6554ae9b24877ad88c7d4b345c56ffaa5887bd9f91348e515e9b2c67',
        mainnet: false,
        note: "Passki's own vault contract is published on Sui testnet only. Mainnet loss caps use a SuiPay grant instead.",
      },
      summary: onchainActive
        ? 'On-chain cap active: the linked SuiPay grant limits what this agent can spend, even if Passki is down or compromised.'
        : grant
          ? 'A SuiPay grant is linked but is not active (paused, revoked, expired, or unreadable).'
          : mandate
            ? 'Only the passkey mandate caps this agent, and Passki enforces it off chain. Link a SuiPay grant for an on-chain cap.'
            : "No mandate and no linked grant: nothing caps this agent's spending.",
    },
    recourse: {
      suipayRefundVault: {
        available: false,
        note: "Sui Agent Payments can hold a payment in a refund vault when the seller's offer is signed as refundable. Passki's own paid endpoints do not offer refundable terms, so Passki payments settle straight to the payee.",
      },
      paidInboxReplyCredit: {
        available: true,
        note: "Inbox postage goes to the owner's Sui address. If the owner replies, the sender gets a one-time credit for the next message. It is a credit, not a transfer back.",
      },
      disputes: {
        available: true,
        endpoint: '/api/recourse/agent/' + label,
        note: 'A signed dispute records the claim and evidence. "refunded" is recorded only when Sui mainnet shows the merchant sending the USDC back. Passki holds no funds and pays nothing out.',
      },
      ownerControls: 'The owner can revoke the mandate with a passkey, and can pause or revoke the SuiPay grant and withdraw the spend account in Sui Agent Payments.',
    },
    guarantees: {
      cappedByCode: [
        "With an active linked SuiPay grant, Sui rejects any settlement over the grant's remaining budget or per-payment cap, after expiry, or while paused or revoked.",
        'With a passkey mandate, Passki refuses payments outside the mandate on its own paid endpoints (403), and passki-agent refuses them before paying elsewhere.',
      ],
      notCapped: [
        "Without a linked grant, the mandate is enforced by Passki's server and the agent software, not by Sui.",
        'Funds the agent sends outside these rails, or from a key the owner gave it directly, are not capped.',
        'A seller that takes payment and does not deliver is not prevented by a spending cap.',
      ],
      recoverable: [
        'Unspent funds in a SuiPay spend account can be withdrawn by the owner.',
        'A refundable SuiPay offer can be refunded from its refund vault during the refund window, if the seller offers one.',
        'Inbox reply credits and recorded disputes, as described under recourse.',
      ],
      insurance: { fdicInsured: false, insured: false, statement: NOT_FDIC_INSURED },
    },
    providers: [] as Array<{ id: string; kind: 'agent-account' | 'insurance'; name: string; status: string }>,
    links: {
      page: 'https://passki.xyz/accounts/' + label,
      mandates: 'https://passki.xyz/mandates',
      dashboard: 'https://passki.xyz/me',
      suipayConsole: 'https://www.sui.io/agentpayments',
    },
  };
}

export async function handleAgentAccountApi(rawAgent: string, deps: AgentAccountDeps): Promise<Response> {
  const acct = await buildAgentAccount(rawAgent, deps);
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' };
  if (!acct) return new Response(JSON.stringify({ ok: false, error: 'invalid agent name' }), { status: 400, headers });
  return new Response(JSON.stringify(acct, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2), { status: 200, headers });
}

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function usdc(v: unknown): string {
  if (typeof v !== 'string' || !/^\d+$/.test(v)) return '—';
  const n = BigInt(v);
  return (Number(n / 1000n) / 1000).toFixed(3).replace(/\.?0+$/, '') + ' USDC';
}

export async function handleAgentAccountPage(rawAgent: string, deps: AgentAccountDeps): Promise<Response> {
  const a = await buildAgentAccount(rawAgent, deps);
  if (!a) return new Response('Invalid agent name', { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const m = a.lossCap.offchainMandate as Record<string, any> | null;
  const oc = a.lossCap.onchain;
  const g = oc?.state;
  const li = (xs: string[]) => xs.map((x) => '<li>' + esc(x) + '</li>').join('');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(a.agent.palias)} · agent account · Passki</title>
<meta name="description" content="Loss-capped agent account: on-chain spending cap, recourse, post-quantum identity, and what is and is not guaranteed. Not FDIC insured.">
<link rel="icon" href="/assets/diamond-192.png" type="image/png">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;padding:28px 18px 48px;font:16px/1.55 Inter,system-ui,-apple-system,sans-serif;color:#e6edf9;background:#090709}
main{width:100%;max-width:760px;margin:0 auto}
h1{font-size:clamp(1.4rem,4vw,1.9rem);margin:0 0 6px;color:#fff;overflow-wrap:anywhere}
h2{font-size:1.05rem;margin:0 0 10px;color:#e6e6e8}
p,li{color:#b9bbc0}a{color:#f29bd4}
.card{padding:20px;border-radius:18px;background:#171318;border:1px solid rgba(242,155,212,.16);margin-top:16px}
.warn{border-color:rgba(252,165,165,.45)}
dl{display:grid;grid-template-columns:minmax(0,180px) minmax(0,1fr);gap:6px 14px;margin:0}
dt{color:#92959d}dd{margin:0;overflow-wrap:anywhere;color:#e6e6e8}
@media(max-width:560px){dl{grid-template-columns:1fr}dd{margin-bottom:6px}}
.mono{font:13px ui-monospace,monospace;overflow-wrap:anywhere}
.pill{display:inline-block;padding:2px 10px;border-radius:99px;border:1px solid rgba(242,155,212,.35);font-size:.85rem;color:#f29bd4}
ul{padding-left:18px;margin:6px 0}
</style></head><body><main>
<p><a href="/">passki.xyz</a> · <a href="/me">Dashboard</a> · <a href="/mandates">Mandates</a> · <a href="/developers">Developers</a></p>
<h1>${esc(a.agent.palias)}</h1>
<p><span class="pill">Loss-capped agent account</span></p>
<p>${esc(a.lossCap.summary)}</p>

<section class="card"><h2>1 · On-chain loss cap</h2>
${g && oc ? `<dl>
<dt>SuiPay grant</dt><dd class="mono">${esc(oc.grantId)}</dd>
<dt>State</dt><dd>${g.found ? (g.active ? 'active' : 'not active') + (g.paused ? ' · paused' : '') + (g.revoked ? ' · revoked' : '') : esc(g.error ?? 'not found')}</dd>
<dt>Budget</dt><dd>${g.totalBudget == null ? 'no total budget set' : usdc(g.totalBudget)} · spent ${usdc(g.totalSpent)} · remaining ${g.remainingBudget == null ? '—' : usdc(g.remainingBudget)}</dd>
<dt>Per-payment cap</dt><dd>${g.maxPerPayment == null ? 'none set on the grant' : usdc(g.maxPerPayment)}</dd>
<dt>Expires</dt><dd>${esc(g.expiresAt ?? 'no expiry')}</dd>
<dt>Delegate</dt><dd class="mono">${esc(g.delegate ?? '—')}${g.delegateMatchesAgentKey === false ? " (not this agent's ML-DSA-65 key)" : g.delegateMatchesAgentKey ? " (this agent's ML-DSA-65 key)" : ''}</dd>
</dl><p>${esc(oc.enforcedBy)}.</p>` : '<p>No SuiPay grant is linked to this agent\'s mandate. The owner can link one on <a href="/mandates">/mandates</a>.</p>'}
<h2 style="margin-top:18px">Passkey mandate (off chain)</h2>
${m ? `<dl>
<dt>Status</dt><dd>${esc(m.status)}</dd>
<dt>Owner</dt><dd>${esc(m.ownerPalias)}</dd>
<dt>Daily cap</dt><dd>${esc(m.dailyCap)} ${esc(m.asset)} · spent today ${esc(m.spentToday)}</dd>
<dt>Total cap</dt><dd>${esc(m.totalCap)} ${esc(m.asset)} · spent ${esc(m.spentTotal)}</dd>
<dt>Categories</dt><dd>${esc((m.allowedCategories as string[]).join(', '))}</dd>
<dt>Expires</dt><dd>${esc(m.expiresAt)}</dd>
</dl>` : '<p>No active passkey mandate for this agent.</p>'}
<p>${esc(a.lossCap.testnetVault.note)}</p>
</section>

<section class="card"><h2>2 · Recourse</h2><ul>
<li>${esc(a.recourse.suipayRefundVault.note)}</li>
<li>${esc(a.recourse.paidInboxReplyCredit.note)}</li>
<li>${esc(a.recourse.disputes.note)} <a href="${esc(a.recourse.disputes.endpoint)}">Disputes</a></li>
<li>${esc(a.recourse.ownerControls)}</li>
</ul></section>

<section class="card"><h2>3 · Post-quantum identity</h2><dl>
<dt>Key type</dt><dd>${esc(a.identity.keyType ?? 'none bound')}</dd>
<dt>Address</dt><dd class="mono">${esc(a.identity.address ?? '—')}</dd>
</dl><p>${esc(a.identity.note)}</p><p>${esc(a.identity.suipayDelegateNote)}</p></section>

<section class="card warn"><h2>4 · What is guaranteed</h2>
<p><strong>Not FDIC insured.</strong> ${esc(NOT_FDIC_INSURED.replace('Not FDIC insured. ', ''))}</p>
<h2 style="margin-top:14px">Capped by code</h2><ul>${li(a.guarantees.cappedByCode)}</ul>
<h2 style="margin-top:14px">Not capped</h2><ul>${li(a.guarantees.notCapped)}</ul>
<h2 style="margin-top:14px">Recoverable</h2><ul>${li(a.guarantees.recoverable)}</ul>
<p>No outside agent-account or insurance provider is connected. If one becomes available, it will be listed here.</p>
</section>
<p class="mono"><a href="/api/accounts/${esc(a.agent.label)}">JSON</a></p>
</main></body></html>`;
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
