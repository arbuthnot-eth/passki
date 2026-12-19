/**
 * "SuiPay Agent Grants" section of the Passki Settings drawer.
 * Lets the signed-in owner inspect their SuiPay Account<USDC> / Grant<USDC>, create and fund an account,
 * create a policy + grant for an agent address in one transaction, pause / resume / revoke, withdraw,
 * and copy the accountId / grantId config snippet for @passki/agent.
 * Every write is signed by the connected wallet through signAndExecuteTransaction (no raw keys).
 */
import {
  buildCreateAccountTx, buildFundAccountTx, buildWithdrawToOwnerTx, buildAccountLifecycleTx, buildGrantLifecycleTx,
  buildCreatePolicyAndGrantTx, buildCreateOpenRecipientGrantTx, findSuiPayAccountsByOwner, findSuiPayGrants,
  type SuiPayAccount, type SuiPayGrant,
} from '../suipay.js';

export interface SuiPayUiDeps {
  getAddress: () => string | null | undefined;
  signAndExecute: (tx: unknown) => Promise<{ digest: string }>;
}

const USDC = 1_000_000n;

export function suiPaySettingsGroupHtml(): string {
  return '<div class="wk-settings-group" id="wk-suipay-group">'
    + '<span class="wk-settings-group-label">SuiPay Agent Grants</span>'
    + '<p class="wk-alias-hint">Sui Agent Payments on Sui mainnet: fund a shared spend account and give an agent a budget-limited grant. The agent pays SuiPay HTTP 402 endpoints from the grant; you can pause, revoke or withdraw at any time. Signed by your connected wallet.</p>'
    + '<div class="wk-alias-actions"><button id="wk-suipay-refresh" class="wk-settings-button wk-settings-button--subtle" type="button">Load my SuiPay accounts</button></div>'
    + '<div id="wk-suipay-state" class="wk-alias-hint">Not loaded.</div>'
    + '<hr class="wk-relinquish-divider" />'
    + '<div class="wk-alias-form">'
    + '<div class="wk-alias-input-row">'
    + '<input id="wk-suipay-fund-amt" class="wk-alias-input" type="text" inputmode="decimal" placeholder="USDC amount, e.g. 5" autocomplete="off" />'
    + '<button id="wk-suipay-create" class="wk-settings-button wk-settings-button--primary" type="button">Create &amp; fund account</button>'
    + '</div>'
    + '<div class="wk-alias-input-row">'
    + '<select id="wk-suipay-account" class="wk-alias-select" title="SuiPay account"></select>'
    + '<button id="wk-suipay-fund" class="wk-settings-button" type="button">Fund</button>'
    + '<button id="wk-suipay-withdraw" class="wk-settings-button" type="button">Withdraw</button>'
    + '</div>'
    + '<div class="wk-alias-actions">'
    + '<button id="wk-suipay-acct-pause" class="wk-settings-button wk-settings-button--subtle" type="button">Pause account</button>'
    + '<button id="wk-suipay-acct-resume" class="wk-settings-button wk-settings-button--subtle" type="button">Resume account</button>'
    + '<button id="wk-suipay-acct-revoke" class="wk-settings-button wk-settings-button--danger" type="button">Revoke &amp; refund</button>'
    + '</div></div>'
    + '<hr class="wk-relinquish-divider" />'
    + '<div class="wk-alias-form">'
    + '<div class="wk-alias-input-row"><input id="wk-suipay-agent" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="Agent (delegate) Sui address 0x\u2026" autocomplete="off" spellcheck="false" /></div>'
    + '<div class="wk-alias-input-row">'
    + '<input id="wk-suipay-budget" class="wk-alias-input" type="text" inputmode="decimal" placeholder="Budget (USDC)" autocomplete="off" />'
    + '<input id="wk-suipay-cap" class="wk-alias-input" type="text" inputmode="decimal" placeholder="Per-payment cap (USDC)" autocomplete="off" />'
    + '<input id="wk-suipay-days" class="wk-alias-input" type="text" inputmode="numeric" placeholder="Expires in days" autocomplete="off" />'
    + '</div>'
    + '<div class="wk-alias-input-row">'
    + '<select id="wk-suipay-scope" class="wk-alias-select" title="Grant scope"><option value="policy">Policy: only listed targets</option><option value="open">Open: any recipient</option></select>'
    + '</div>'
    + '<div class="wk-alias-input-row"><input id="wk-suipay-target" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="Offer target_hash (64 hex) from the SuiPay 402" autocomplete="off" spellcheck="false" /></div>'
    + '<div class="wk-alias-input-row"><input id="wk-suipay-recipient" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="Target payee 0x\u2026 (offer payTo)" autocomplete="off" spellcheck="false" /></div>'
    + '<div class="wk-alias-actions"><button id="wk-suipay-grant" class="wk-settings-button wk-settings-button--primary" type="button">Create policy + grant</button></div>'
    + '</div>'
    + '<div id="wk-suipay-grants" class="wk-alias-list"></div>'
    + '<p class="wk-alias-hint" id="wk-suipay-msg" role="status"></p>'
    + '</div>';
}

/** Parse a decimal USDC string into 6-decimal base units. */
export function parseUsdcAmount(s: string): bigint {
  const t = String(s ?? '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(t)) throw new Error('Enter a USDC amount like 5 or 0.25');
  const [w, f = ''] = t.split('.');
  const v = BigInt(w) * USDC + BigInt((f + '000000').slice(0, 6));
  if (v <= 0n) throw new Error('Amount must be greater than 0');
  return v;
}

export function fmtUsdc(v: bigint | null | undefined): string {
  if (v == null) return 'unlimited';
  const n = BigInt(v);
  const f = (n % USDC).toString().padStart(6, '0').replace(/0+$/, '');
  return (n / USDC).toString() + (f ? '.' + f : '');
}

export function suiPayAgentSnippet(accountId: string, grantId: string): string {
  return 'PASSKI_SUIPAY_ACCOUNT=' + accountId + '\nPASSKI_SUIPAY_GRANT=' + grantId
    + '\n# or MCP: passki_suipay_fetch { "url": "...", "accountId": "' + accountId + '", "grantId": "' + grantId + '" }';
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const short = (a: string) => (a && a.length > 14 ? a.slice(0, 8) + '\u2026' + a.slice(-6) : a);

export function bindSuiPaySettings(deps: SuiPayUiDeps): void {
  const $ = (id: string) => document.getElementById(id) as HTMLInputElement | null;
  if (!$('wk-suipay-group')) return;
  let accounts: SuiPayAccount[] = [];
  let grants: SuiPayGrant[] = [];
  const msg = (t: string) => { const el = $('wk-suipay-msg'); if (el) el.textContent = t; };
  const me = () => { const a = deps.getAddress(); if (!a) throw new Error('Connect a wallet first'); return a; };
  const selectedAccount = () => { const v = $('wk-suipay-account')?.value; if (!v) throw new Error('Pick a SuiPay account first (Load my SuiPay accounts)'); return v; };

  const render = () => {
    const sel = $('wk-suipay-account') as unknown as HTMLSelectElement | null;
    const prev = sel?.value;
    if (sel) {
      sel.innerHTML = accounts.map((a) => '<option value="' + esc(a.id) + '">' + esc(short(a.id) + ' \u00b7 ' + fmtUsdc(a.balance) + ' USDC' + (a.revoked ? ' \u00b7 revoked' : a.paused ? ' \u00b7 paused' : '')) + '</option>').join('');
      if (prev && accounts.some((a) => a.id === prev)) sel.value = prev;
    }
    const st = $('wk-suipay-state');
    if (st) st.textContent = accounts.length ? accounts.length + ' SuiPay account' + (accounts.length === 1 ? '' : 's') + ', ' + grants.length + ' grant' + (grants.length === 1 ? '' : 's') + '.' : 'No SuiPay account yet. Create & fund one below.';
    const gl = $('wk-suipay-grants');
    if (gl) {
      gl.innerHTML = grants.map((g) => {
        const status = g.revoked ? 'revoked' : g.paused ? 'paused' : (g.expiresAtMs !== 0n && g.expiresAtMs <= BigInt(Date.now()) ? 'expired' : 'active');
        return '<div class="wk-alias-form" data-grant="' + esc(g.id) + '">'
          + '<div class="wk-alias-hint"><strong>Grant ' + esc(short(g.id)) + '</strong> \u00b7 ' + status + ' \u00b7 agent ' + esc(short(g.delegate))
          + '<br/>spent ' + esc(fmtUsdc(g.totalSpent)) + ' / ' + esc(fmtUsdc(g.totalBudget)) + ' USDC \u00b7 cap ' + esc(fmtUsdc(g.maxPerPayment))
          + (g.expiresAtMs ? ' \u00b7 expires ' + esc(new Date(Number(g.expiresAtMs)).toLocaleString()) : '') + '</div>'
          + '<div class="wk-alias-actions">'
          + (g.revoked ? '' : g.paused
            ? '<button class="wk-settings-button wk-settings-button--subtle" type="button" data-sp-act="resume">Resume</button>'
            : '<button class="wk-settings-button wk-settings-button--subtle" type="button" data-sp-act="pause">Pause</button>')
          + (g.revoked ? '' : '<button class="wk-settings-button wk-settings-button--danger" type="button" data-sp-act="revoke">Revoke</button>')
          + '<button class="wk-settings-button" type="button" data-sp-act="copy">Copy agent config</button>'
          + '</div></div>';
      }).join('') || '<div class="wk-alias-hint">No grants yet.</div>';
    }
  };

  const load = async () => {
    const a = me();
    msg('Loading SuiPay state from Sui mainnet\u2026');
    accounts = await findSuiPayAccountsByOwner(a);
    const byOwner = await findSuiPayGrants({ owner: a });
    const extra: SuiPayGrant[] = [];
    for (const acc of accounts) for (const g of await findSuiPayGrants({ accountId: acc.id })) if (!byOwner.some((x) => x.id === g.id) && !extra.some((x) => x.id === g.id)) extra.push(g);
    grants = [...byOwner, ...extra];
    render();
    msg('');
  };

  const run = async (label: string, build: () => unknown) => {
    try {
      const tx = build();
      msg(label + ': confirm in your wallet\u2026');
      const r = await deps.signAndExecute(tx);
      msg(label + ' done: ' + r.digest);
      for (let i = 0; i < 3; i++) { await new Promise((res) => setTimeout(res, 1500)); try { await load(); } catch { /* indexing lag */ } }
    } catch (e) {
      msg(label + ' failed: ' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const on = (id: string, fn: () => void) => $(id)?.addEventListener('click', fn);
  on('wk-suipay-refresh', () => { load().catch((e) => msg('Load failed: ' + (e instanceof Error ? e.message : String(e)))); });
  on('wk-suipay-create', () => run('Create account', () => buildCreateAccountTx({ sender: me(), funding: parseUsdcAmount($('wk-suipay-fund-amt')?.value ?? '') })));
  on('wk-suipay-fund', () => run('Fund account', () => buildFundAccountTx({ sender: me(), accountId: selectedAccount(), amount: parseUsdcAmount($('wk-suipay-fund-amt')?.value ?? '') })));
  on('wk-suipay-withdraw', () => run('Withdraw', () => buildWithdrawToOwnerTx({ sender: me(), accountId: selectedAccount(), amount: parseUsdcAmount($('wk-suipay-fund-amt')?.value ?? '') })));
  on('wk-suipay-acct-pause', () => run('Pause account', () => buildAccountLifecycleTx({ sender: me(), accountId: selectedAccount(), action: 'pause' })));
  on('wk-suipay-acct-resume', () => run('Resume account', () => buildAccountLifecycleTx({ sender: me(), accountId: selectedAccount(), action: 'resume' })));
  on('wk-suipay-acct-revoke', () => { if (confirm('Revoke this SuiPay account and refund its remaining balance to you?')) void run('Revoke account', () => buildAccountLifecycleTx({ sender: me(), accountId: selectedAccount(), action: 'revoke' })); });
  on('wk-suipay-grant', () => run('Create grant', () => {
    const sender = me();
    const accountId = selectedAccount();
    const delegate = ($('wk-suipay-agent')?.value ?? '').trim();
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(delegate)) throw new Error('Enter the agent Sui address (0x\u2026)');
    const budgetRaw = ($('wk-suipay-budget')?.value ?? '').trim();
    const capRaw = ($('wk-suipay-cap')?.value ?? '').trim();
    const daysRaw = ($('wk-suipay-days')?.value ?? '').trim();
    const days = daysRaw ? Number(daysRaw) : 0;
    if (daysRaw && (!Number.isFinite(days) || days <= 0)) throw new Error('Expiry must be a positive number of days');
    const expiresAtMs = days ? BigInt(Date.now() + Math.round(days * 86_400_000)) : 0n;
    const grant = { delegate, totalBudget: budgetRaw ? parseUsdcAmount(budgetRaw) : null, maxPerPayment: capRaw ? parseUsdcAmount(capRaw) : null, expiresAtMs };
    if (($('wk-suipay-scope')?.value ?? 'policy') === 'open') {
      if (!expiresAtMs) throw new Error('Open-recipient grants need an expiry in days');
      return buildCreateOpenRecipientGrantTx({ sender, accountId, grant });
    }
    const targetHash = ($('wk-suipay-target')?.value ?? '').trim().replace(/^0x/, '');
    if (!/^[0-9a-fA-F]{64}$/.test(targetHash)) throw new Error('Enter the 64-hex target_hash from the SuiPay 402 offer');
    const recipient = ($('wk-suipay-recipient')?.value ?? '').trim();
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(recipient)) throw new Error('Enter the target payee address');
    const cap = grant.maxPerPayment ?? (budgetRaw ? parseUsdcAmount(budgetRaw) : null);
    if (!cap) throw new Error('Set a per-payment cap or a budget');
    const totalCap = grant.totalBudget ?? cap;
    return buildCreatePolicyAndGrantTx({
      sender, accountId,
      policy: { targets: [{ targetHash, recipient, maxPerPayment: cap }], totalCap, maxPerPayment: cap, expiresAtMs },
      grant,
    });
  }));

  $('wk-suipay-grants')?.addEventListener('click', async (ev) => {
    const btn = (ev.target as HTMLElement).closest('[data-sp-act]') as HTMLElement | null;
    if (!btn) return;
    const grantId = (btn.closest('[data-grant]') as HTMLElement | null)?.dataset.grant;
    const g = grants.find((x) => x.id === grantId);
    if (!g) return;
    const act = btn.dataset.spAct;
    if (act === 'copy') {
      const snip = suiPayAgentSnippet(g.accountId, g.id);
      try { await navigator.clipboard.writeText(snip); msg('Agent config copied:\n' + snip); } catch { msg(snip); }
      return;
    }
    if (act === 'revoke' && !confirm('Revoke this grant? The agent will no longer be able to spend from it.')) return;
    if (act === 'pause' || act === 'resume' || act === 'revoke') void run(act[0].toUpperCase() + act.slice(1) + ' grant', () => buildGrantLifecycleTx({ sender: me(), grantId: g.id, action: act }));
  });
}

