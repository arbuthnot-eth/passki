/**
 * "Agent Vaults" section of the Passki Settings drawer (passki_alias::agent_vault).
 * Lets the signed-in owner create a PasskiAlias heir, create an AgentVault for an agent with lease / TTL / spend
 * limits and an optional payTo allowlist, fund it (SUI or USDC), freeze / unfreeze / revoke the agent, reclaim funds
 * and retire a drained vault. Every write is signed by the connected wallet through signAndExecuteTransaction.
 * While passki_alias is unpublished on mainnet the panel explains that and only enables writes once a package id is set.
 */
import {
  PASSKI_ALIAS_MAINNET_PACKAGE, AGENT_VAULT_USDC, SUI_COIN_TYPE, AgentVaultNotPublishedError, isAgentVaultPublished,
  buildCreateAliasTx, buildCreateAgentVaultTx, buildDepositTx, buildHeirActionTx, buildReclaimTx, buildRetireTx, buildSweepTx,
  findPasskiAliasesCreatedBy, findAgentVaults, readAgentVault, readAgentVaultBalances, readPasskiAlias,
  agentVaultStatus, remainingWindowBudget, spentInWindow,
  type AgentVaultState, type VaultHeirAction,
} from '../agent-vault.js';

export interface AgentVaultUiDeps {
  getAddress: () => string | null | undefined;
  signAndExecute: (tx: unknown) => Promise<{ digest: string }>;
  /** Test hook / override for the package id; defaults to localStorage override, then PASSKI_ALIAS_MAINNET_PACKAGE. */
  packageId?: string | null;
}

export const AGENT_VAULT_PACKAGE_STORAGE_KEY = 'passki.agentVault.packageId';

const DECIMALS: Record<string, number> = { SUI: 9, USDC: 6 };

/** Parse a decimal coin amount ("1.5") into base units for the given decimals. */
export function parseCoinAmount(s: string, decimals: number): bigint {
  const t = String(s ?? '').trim();
  const re = new RegExp('^\\d+(\\.\\d{1,' + decimals + '})?$');
  if (!re.test(t)) throw new Error('Enter an amount like 1 or 0.25 (max ' + decimals + ' decimals)');
  const [w, f = ''] = t.split('.');
  const v = BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
  if (v <= 0n) throw new Error('Amount must be greater than 0');
  return v;
}

export function fmtCoinAmount(v: bigint, decimals: number): string {
  const unit = 10n ** BigInt(decimals);
  const n = BigInt(v);
  const f = (n % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
  return (n / unit).toString() + (f ? '.' + f : '');
}

/** Parse a duration like "30m", "12h", "7d" or a plain number of hours into milliseconds. */
export function parseDurationMs(s: string): bigint {
  const t = String(s ?? '').trim().toLowerCase();
  const m = t.match(/^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d)?$/);
  if (!m) throw new Error('Enter a duration like 30m, 12h or 7d');
  const mult = m[2] === 'm' || m[2] === 'min' ? 60_000 : m[2] === 'd' ? 86_400_000 : 3_600_000;
  const v = BigInt(Math.round(Number(m[1]) * mult));
  if (v <= 0n) throw new Error('Duration must be greater than 0');
  return v;
}

export function fmtDurationMs(ms: bigint): string {
  const n = Number(ms);
  if (n % 86_400_000 === 0) return n / 86_400_000 + 'd';
  if (n % 3_600_000 === 0) return n / 3_600_000 + 'h';
  if (n % 60_000 === 0) return n / 60_000 + 'm';
  return Math.round(n / 1000) + 's';
}

/** Split a comma / whitespace separated list of addresses. */
export function parseAddressList(s: string): string[] {
  return String(s ?? '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
}

export function agentVaultAgentSnippet(vaultId: string, heirAliasId: string, packageId: string | null): string {
  return 'PASSKI_ALIAS_PACKAGE=' + (packageId ?? '<passki_alias package id>') + '\nPASSKI_AGENT_VAULT=' + vaultId + '\nPASSKI_AGENT_VAULT_HEIR=' + heirAliasId
    + '\n# inspect: passki-agent vault-status ' + vaultId;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const short = (a: string) => (a && a.length > 14 ? a.slice(0, 8) + '\u2026' + a.slice(-6) : a);

export function agentVaultSettingsGroupHtml(): string {
  return '<div class="wk-settings-group" id="wk-av-group">'
    + '<span class="wk-settings-group-label">Agent Vaults</span>'
    + '<p class="wk-alias-hint">On-chain AgentVault (passki_alias): a shared vault whose heir is your PasskiAlias. Fund it for an agent with a per-payment cap, a rolling-window limit, a lease and a hard expiry. You can freeze, revoke or reclaim at any time; if the agent goes dark, anyone can sweep the funds back to your alias. Signed by your connected wallet.</p>'
    + '<div id="wk-av-deploy" class="wk-alias-hint"></div>'
    + '<div class="wk-alias-input-row"><input id="wk-av-package" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="passki_alias package id 0x\u2026 (after publishing)" autocomplete="off" spellcheck="false" /></div>'
    + '<div class="wk-alias-actions"><button id="wk-av-refresh" class="wk-settings-button wk-settings-button--subtle" type="button">Load my agent vaults</button></div>'
    + '<div id="wk-av-state" class="wk-alias-hint">Not loaded.</div>'
    + '<hr class="wk-relinquish-divider" />'
    + '<div class="wk-alias-form">'
    + '<div class="wk-alias-input-row">'
    + '<input id="wk-av-alias-name" class="wk-alias-input" type="text" placeholder="Heir alias label (optional, e.g. you.passki.eth)" autocomplete="off" />'
    + '<button id="wk-av-create-alias" class="wk-settings-button" type="button">Create heir alias</button>'
    + '</div>'
    + '<div class="wk-alias-input-row"><select id="wk-av-alias" class="wk-alias-select" title="Heir PasskiAlias"></select>'
    + '<input id="wk-av-alias-manual" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="or heir PasskiAlias object 0x\u2026" autocomplete="off" spellcheck="false" /></div>'
    + '<div class="wk-alias-input-row"><input id="wk-av-agent" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="Agent Sui address 0x\u2026" autocomplete="off" spellcheck="false" /></div>'
    + '<div class="wk-alias-input-row">'
    + '<select id="wk-av-coin" class="wk-alias-select" title="Coin for limits"><option value="USDC">Limits in USDC</option><option value="SUI">Limits in SUI</option></select>'
    + '<input id="wk-av-window-limit" class="wk-alias-input" type="text" inputmode="decimal" placeholder="Window limit" autocomplete="off" />'
    + '<input id="wk-av-cap" class="wk-alias-input" type="text" inputmode="decimal" placeholder="Per-payment cap" autocomplete="off" />'
    + '</div>'
    + '<div class="wk-alias-input-row">'
    + '<input id="wk-av-window" class="wk-alias-input" type="text" placeholder="Window (e.g. 1d)" autocomplete="off" />'
    + '<input id="wk-av-lease" class="wk-alias-input" type="text" placeholder="Lease (e.g. 6h)" autocomplete="off" />'
    + '<input id="wk-av-ttl" class="wk-alias-input" type="text" placeholder="Expires in (e.g. 30d)" autocomplete="off" />'
    + '</div>'
    + '<div class="wk-alias-input-row"><input id="wk-av-payto" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="Allowed payees 0x\u2026, comma separated (optional)" autocomplete="off" spellcheck="false" /></div>'
    + '<div class="wk-alias-actions"><button id="wk-av-create" class="wk-settings-button wk-settings-button--primary" type="button">Create agent vault</button></div>'
    + '</div>'
    + '<hr class="wk-relinquish-divider" />'
    + '<div class="wk-alias-form">'
    + '<div class="wk-alias-input-row"><select id="wk-av-vault" class="wk-alias-select" title="Agent vault"></select>'
    + '<input id="wk-av-vault-manual" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="or vault object 0x\u2026" autocomplete="off" spellcheck="false" /></div>'
    + '<div class="wk-alias-input-row">'
    + '<select id="wk-av-fund-coin" class="wk-alias-select" title="Coin"><option value="USDC">USDC</option><option value="SUI">SUI</option></select>'
    + '<input id="wk-av-amount" class="wk-alias-input" type="text" inputmode="decimal" placeholder="Amount" autocomplete="off" />'
    + '<button id="wk-av-deposit" class="wk-settings-button wk-settings-button--primary" type="button">Deposit</button>'
    + '<button id="wk-av-reclaim" class="wk-settings-button" type="button">Reclaim</button>'
    + '</div>'
    + '<div class="wk-alias-actions">'
    + '<button id="wk-av-reclaim-all" class="wk-settings-button" type="button">Reclaim all</button>'
    + '<button id="wk-av-retire" class="wk-settings-button wk-settings-button--subtle" type="button">Retire (must be empty)</button>'
    + '<button id="wk-av-sweep" class="wk-settings-button wk-settings-button--subtle" type="button" title="Permissionless once expired or lease lapsed: returns funds to the heir">Sweep dead vault to heir</button>'
    + '</div></div>'
    + '<div id="wk-av-vaults" class="wk-alias-list"></div>'
    + '<p class="wk-alias-hint" id="wk-av-msg" role="status"></p>'
    + '</div>';
}

type VaultRow = { state: AgentVaultState; balances: Array<{ coinType: string; amount: bigint }> };

export function renderAgentVaultRow(row: VaultRow, packageId: string | null, nowMs = Date.now()): string {
  const v = row.state;
  const status = agentVaultStatus(v, nowMs);
  const coinLabel = (t: string) => (t === SUI_COIN_TYPE ? 'SUI' : t === AGENT_VAULT_USDC['sui:mainnet'] ? 'USDC' : short(t));
  const bal = row.balances.length ? row.balances.map((b) => fmtCoinAmount(b.amount, DECIMALS[coinLabel(b.coinType)] ?? 0) + ' ' + coinLabel(b.coinType)).join(', ') : 'empty';
  return '<div class="wk-alias-form" data-vault="' + esc(v.id) + '" data-heir="' + esc(v.heirAliasId) + '">'
    + '<div class="wk-alias-hint"><strong>Vault ' + esc(short(v.id)) + '</strong> \u00b7 ' + esc(status) + ' \u00b7 agent ' + esc(short(v.agent))
    + '<br/>heir ' + esc(short(v.heirAliasId)) + ' \u00b7 balance ' + esc(bal) + ' \u00b7 caps held ' + esc(v.capCount.toString())
    + '<br/>window spent ' + esc(spentInWindow(v, nowMs).toString()) + ' / ' + esc(v.windowLimit.toString()) + ' (remaining ' + esc(remainingWindowBudget(v, nowMs).toString()) + ') \u00b7 per-tx cap ' + esc(v.perTxCap.toString())
    + '<br/>lease ' + esc(fmtDurationMs(v.leaseMs)) + ' \u00b7 lease ends ' + esc(new Date(Number(v.lastBeatMs + v.leaseMs)).toLocaleString()) + ' \u00b7 expires ' + esc(new Date(Number(v.expiresMs)).toLocaleString())
    + (v.payTo.length ? '<br/>payTo allowlist: ' + esc(v.payTo.map(short).join(', ')) : '') + '</div>'
    + '<div class="wk-alias-actions">'
    + (v.revoked ? '' : v.frozen
      ? '<button class="wk-settings-button wk-settings-button--subtle" type="button" data-av-act="unfreeze">Unfreeze</button>'
      : '<button class="wk-settings-button wk-settings-button--subtle" type="button" data-av-act="freeze">Freeze</button>')
    + (v.revoked ? '' : '<button class="wk-settings-button wk-settings-button--danger" type="button" data-av-act="revoke">Revoke agent</button>')
    + '<button class="wk-settings-button" type="button" data-av-act="copy">Copy agent config</button>'
    + '</div></div>';
}

export function bindAgentVaultSettings(deps: AgentVaultUiDeps): void {
  const $ = (id: string) => document.getElementById(id) as HTMLInputElement | null;
  if (!$('wk-av-group')) return;
  let aliases: string[] = [];
  let vaults: VaultRow[] = [];

  const storedPackage = () => { try { return localStorage.getItem(AGENT_VAULT_PACKAGE_STORAGE_KEY); } catch { return null; } };
  const packageId = (): string | null => {
    const typed = ($('wk-av-package')?.value ?? '').trim();
    return typed || deps.packageId || storedPackage() || PASSKI_ALIAS_MAINNET_PACKAGE;
  };
  const pkgInput = $('wk-av-package');
  if (pkgInput && !pkgInput.value) pkgInput.value = deps.packageId || storedPackage() || PASSKI_ALIAS_MAINNET_PACKAGE || '';

  const msg = (t: string) => { const el = $('wk-av-msg'); if (el) el.textContent = t; };
  const me = () => { const a = deps.getAddress(); if (!a) throw new Error('Connect a wallet first'); return a; };
  const coin = (id: string) => (($(id)?.value ?? 'USDC') === 'SUI' ? { type: SUI_COIN_TYPE, decimals: 9 } : { type: AGENT_VAULT_USDC['sui:mainnet'], decimals: 6 });

  const renderDeploy = () => {
    const el = $('wk-av-deploy');
    const p = packageId();
    if (el) el.textContent = isAgentVaultPublished(p)
      ? 'passki_alias package: ' + p
      : 'passki_alias is not published on Sui mainnet yet. You can prepare vaults here; transactions are enabled once the package id is set.';
  };

  const selectedAlias = () => {
    const manual = ($('wk-av-alias-manual')?.value ?? '').trim();
    const v = manual || $('wk-av-alias')?.value;
    if (!v) throw new Error('Pick or paste a heir PasskiAlias first (or create one)');
    return v;
  };
  const selectedVault = (): { vaultId: string; heirAliasId: string } => {
    const manual = ($('wk-av-vault-manual')?.value ?? '').trim();
    const id = manual || $('wk-av-vault')?.value;
    if (!id) throw new Error('Pick or paste an agent vault first');
    const row = vaults.find((r) => r.state.id.toLowerCase() === id.toLowerCase() || r.state.id === '0x' + id.replace(/^0x/, '').toLowerCase().padStart(64, '0'));
    if (row) return { vaultId: row.state.id, heirAliasId: row.state.heirAliasId };
    return { vaultId: id, heirAliasId: selectedAlias() };
  };

  const render = () => {
    const aliasSel = $('wk-av-alias') as unknown as HTMLSelectElement | null;
    if (aliasSel) {
      const prev = aliasSel.value;
      aliasSel.innerHTML = aliases.map((a) => '<option value="' + esc(a) + '">' + esc(short(a)) + '</option>').join('');
      if (prev && aliases.includes(prev)) aliasSel.value = prev;
    }
    const vSel = $('wk-av-vault') as unknown as HTMLSelectElement | null;
    if (vSel) {
      const prev = vSel.value;
      vSel.innerHTML = vaults.map((r) => '<option value="' + esc(r.state.id) + '">' + esc(short(r.state.id) + ' \u00b7 ' + agentVaultStatus(r.state)) + '</option>').join('');
      if (prev && vaults.some((r) => r.state.id === prev)) vSel.value = prev;
    }
    const st = $('wk-av-state');
    if (st) st.textContent = vaults.length || aliases.length
      ? aliases.length + ' heir alias' + (aliases.length === 1 ? '' : 'es') + ', ' + vaults.length + ' agent vault' + (vaults.length === 1 ? '' : 's') + '.'
      : 'No heir alias or agent vault yet. Create a heir alias below.';
    const list = $('wk-av-vaults');
    if (list) list.innerHTML = vaults.map((r) => renderAgentVaultRow(r, packageId())).join('') || '<div class="wk-alias-hint">No agent vaults yet.</div>';
  };

  const loadVault = async (id: string): Promise<VaultRow | null> => {
    const state = await readAgentVault(id, { packageId: packageId() });
    if (!state) return null;
    const balances = await readAgentVaultBalances(state).catch(() => []);
    return { state, balances };
  };

  const load = async () => {
    const a = me();
    renderDeploy();
    if (!isAgentVaultPublished(packageId())) { msg(new AgentVaultNotPublishedError().message); return; }
    msg('Loading agent vaults from Sui mainnet\u2026');
    const opts = { packageId: packageId() };
    aliases = await findPasskiAliasesCreatedBy(a, opts);
    const manualAlias = ($('wk-av-alias-manual')?.value ?? '').trim();
    if (manualAlias && !aliases.includes(manualAlias)) aliases.push(manualAlias);
    const refs = [...await findAgentVaults({ creator: a }, opts)];
    for (const al of aliases) for (const r of await findAgentVaults({ heirAliasId: al }, opts)) if (!refs.some((x) => x.vaultId === r.vaultId)) refs.push(r);
    for (const r of await findAgentVaults({ agent: a }, opts)) if (!refs.some((x) => x.vaultId === r.vaultId)) refs.push(r);
    const manualVault = ($('wk-av-vault-manual')?.value ?? '').trim();
    const ids = refs.map((r) => r.vaultId);
    if (manualVault && !ids.includes(manualVault)) ids.push(manualVault);
    const rows: VaultRow[] = [];
    for (const id of ids) { const row = await loadVault(id); if (row) rows.push(row);
      if (row && !aliases.includes(row.state.heirAliasId)) {
        const heir = await readPasskiAlias(row.state.heirAliasId, opts).catch(() => null);
        if (heir?.controllers.includes('0x' + a.replace(/^0x/, '').toLowerCase().padStart(64, '0'))) aliases.push(row.state.heirAliasId);
      }
    }
    vaults = rows;
    render();
    msg('');
  };

  const run = async (label: string, build: () => unknown) => {
    try {
      renderDeploy();
      const tx = build();
      const typed = ($('wk-av-package')?.value ?? '').trim();
      if (typed) { try { localStorage.setItem(AGENT_VAULT_PACKAGE_STORAGE_KEY, typed); } catch { /* ignore */ } }
      msg(label + ': confirm in your wallet\u2026');
      const r = await deps.signAndExecute(tx);
      msg(label + ' done: ' + r.digest);
      for (let i = 0; i < 3; i++) { await new Promise((res) => setTimeout(res, 1500)); try { await load(); } catch { /* indexing lag */ } }
    } catch (e) {
      msg(label + ' failed: ' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const on = (id: string, fn: () => void) => $(id)?.addEventListener('click', fn);
  $('wk-av-package')?.addEventListener('change', renderDeploy);
  on('wk-av-refresh', () => { load().catch((e) => msg('Load failed: ' + (e instanceof Error ? e.message : String(e)))); });
  on('wk-av-create-alias', () => run('Create heir alias', () => buildCreateAliasTx({ sender: me(), ensName: ($('wk-av-alias-name')?.value ?? '').trim(), packageId: packageId() })));
  on('wk-av-create', () => run('Create agent vault', () => {
    const c = coin('wk-av-coin');
    return buildCreateAgentVaultTx({
      sender: me(), heirAliasId: selectedAlias(), packageId: packageId(),
      policy: {
        agent: ($('wk-av-agent')?.value ?? '').trim(),
        windowLimit: parseCoinAmount($('wk-av-window-limit')?.value ?? '', c.decimals),
        perTxCap: parseCoinAmount($('wk-av-cap')?.value ?? '', c.decimals),
        windowMs: parseDurationMs($('wk-av-window')?.value ?? ''),
        leaseMs: parseDurationMs($('wk-av-lease')?.value ?? ''),
        ttlMs: parseDurationMs($('wk-av-ttl')?.value ?? ''),
        payTo: parseAddressList($('wk-av-payto')?.value ?? ''),
      },
    });
  }));
  on('wk-av-deposit', () => run('Deposit', () => { const c = coin('wk-av-fund-coin'); return buildDepositTx({ sender: me(), ...selectedVault(), coinType: c.type, amount: parseCoinAmount($('wk-av-amount')?.value ?? '', c.decimals), packageId: packageId() }); }));
  on('wk-av-reclaim', () => run('Reclaim', () => { const c = coin('wk-av-fund-coin'); return buildReclaimTx({ sender: me(), ...selectedVault(), coinType: c.type, amount: parseCoinAmount($('wk-av-amount')?.value ?? '', c.decimals), packageId: packageId() }); }));
  on('wk-av-reclaim-all', () => run('Reclaim all', () => buildHeirActionTx({ sender: me(), ...selectedVault(), action: 'reclaim_all', coinType: coin('wk-av-fund-coin').type, packageId: packageId() })));
  on('wk-av-retire', () => { if (confirm('Retire this agent vault? It must be empty (reclaim all balances and caps first).')) void run('Retire vault', () => buildRetireTx({ sender: me(), ...selectedVault(), packageId: packageId() })); });
  on('wk-av-sweep', () => run('Sweep vault', () => {
    const ref = { sender: me(), ...selectedVault(), packageId: packageId() };
    const c = coin('wk-av-fund-coin');
    const row = vaults.find((r) => r.state.id === ref.vaultId);
    if (row && row.state.balanceCount > 0n) return buildSweepTx({ ...ref, kind: 'balance', coinType: c.type });
    return buildSweepTx({ ...ref, kind: 'vault' });
  }));

  $('wk-av-vaults')?.addEventListener('click', async (ev) => {
    const btn = (ev.target as HTMLElement).closest('[data-av-act]') as HTMLElement | null;
    if (!btn) return;
    const card = btn.closest('[data-vault]') as HTMLElement | null;
    const vaultId = card?.dataset.vault;
    const heirAliasId = card?.dataset.heir;
    if (!vaultId || !heirAliasId) return;
    const act = btn.dataset.avAct;
    if (act === 'copy') {
      const snip = agentVaultAgentSnippet(vaultId, heirAliasId, isAgentVaultPublished(packageId()) ? packageId() : null);
      try { await navigator.clipboard.writeText(snip); msg('Agent config copied:\n' + snip); } catch { msg(snip); }
      return;
    }
    if (act === 'revoke' && !confirm('Revoke this agent? It can never spend from or heartbeat this vault again.')) return;
    if (act === 'freeze' || act === 'unfreeze' || act === 'revoke') {
      const action: VaultHeirAction = act;
      void run(act[0].toUpperCase() + act.slice(1) + ' vault', () => buildHeirActionTx({ sender: me(), vaultId, heirAliasId, action, packageId: packageId() }));
    }
  });

  renderDeploy();
}
