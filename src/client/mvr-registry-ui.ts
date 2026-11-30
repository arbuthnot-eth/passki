// Contract Registry (MVR + ENS) panel.
//
// Always-available lookup for `@org/pkg` and `contract.org.eth`, plus a
// one-click Public Resolver `multicall` builder prefilled with the live
// Sui Testnet `personal_vault` package. Mounted from `initUI`.

import {
  EXAMPLE_ENS_NAME,
  EXAMPLE_REGISTER_INPUT,
  EXAMPLE_SUI_PACKAGE_ID,
  ENS_PUBLIC_RESOLVER,
  buildRegisterContractRecord,
  parseContractIdentifier,
  resolveMultichainContract,
  type MultichainResolution,
  type RegisterContractPayload,
} from './ens-mvr.js';

export interface MvrRegistryMountOpts {
  showToast?: (msg: string) => void;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function trunc(addr: string, left = 10, right = 8): string {
  if (addr.length <= left + right + 1) return addr;
  return `${addr.slice(0, left)}\u2026${addr.slice(-right)}`;
}

function toast(opts: MvrRegistryMountOpts | undefined, msg: string) {
  if (opts?.showToast) opts.showToast(msg);
}

async function copyText(text: string, opts?: MvrRegistryMountOpts, ok = 'Copied'): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(opts, ok);
  } catch {
    toast(opts, 'Copy failed');
  }
}

function chainExplorer(kind: string, address: string): string | null {
  if (kind === 'sui') return `https://suiscan.xyz/mainnet/object/${address}`;
  if (kind === 'eth') return `https://etherscan.io/address/${address}`;
  if (kind === 'base') return `https://basescan.org/address/${address}`;
  if (kind === 'arbitrum') return `https://arbiscan.io/address/${address}`;
  if (kind === 'optimism') return `https://optimistic.etherscan.io/address/${address}`;
  if (kind === 'polygon') return `https://polygonscan.com/address/${address}`;
  if (kind === 'sol') return `https://solscan.io/account/${address}`;
  if (kind === 'btc') return `https://mempool.space/address/${address}`;
  return null;
}

const CHAIN_ROWS: Array<{ key: keyof MultichainResolution['addresses']; label: string; coin: string; cls: string }> = [
  { key: 'sui', label: 'Sui Move', coin: '784', cls: 'mvr-chain--sui' },
  { key: 'eth', label: 'Ethereum', coin: '60', cls: 'mvr-chain--eth' },
  { key: 'base', label: 'Base', coin: '2147492101', cls: 'mvr-chain--base' },
  { key: 'arbitrum', label: 'Arbitrum', coin: '2147525809', cls: 'mvr-chain--arb' },
  { key: 'optimism', label: 'Optimism', coin: '2147483658', cls: 'mvr-chain--op' },
  { key: 'polygon', label: 'Polygon', coin: '2147483785', cls: 'mvr-chain--matic' },
  { key: 'sol', label: 'Solana', coin: '501', cls: 'mvr-chain--sol' },
  { key: 'btc', label: 'Bitcoin', coin: '0', cls: 'mvr-chain--btc' },
];

function renderAddresses(result: MultichainResolution): string {
  const rows = CHAIN_ROWS.map(({ key, label, coin, cls }) => {
    const rec = result.addresses[key];
    if (!rec) return '';
    const href = chainExplorer(key, rec.address);
    const src = rec.source === 'mvr' ? 'MVR' : rec.source === 'ens-text' ? 'mvr.sui' : 'ENS';
    const net = rec.network ? ` \u00b7 ${rec.network}` : '';
    const link = href
      ? `<a href="${esc(href)}" target="_blank" rel="noopener" class="mvr-addr" title="${esc(rec.address)}">${esc(trunc(rec.address))}</a>`
      : `<span class="mvr-addr" title="${esc(rec.address)}">${esc(trunc(rec.address))}</span>`;
    return `<div class="mvr-row ${cls}">
      <span class="mvr-chain">${esc(label)} <span class="mvr-cointype">${esc(coin)}</span></span>
      ${link}
      <button type="button" class="mvr-copy" data-copy="${esc(rec.address)}" title="Copy address">\u2398</button>
      <span class="mvr-src">${esc(src)}${esc(net)}</span>
    </div>`;
  }).join('');

  const alts = result.suiAlternates.map((a) => {
    const src = a.source === 'mvr' ? `MVR${a.network ? ' ' + a.network : ''}` : 'ENS 784';
    return `<div class="mvr-row mvr-row--alt">
      <span class="mvr-chain">Sui alt</span>
      <span class="mvr-addr" title="${esc(a.address)}">${esc(trunc(a.address))}</span>
      <button type="button" class="mvr-copy" data-copy="${esc(a.address)}" title="Copy address">\u2398</button>
      <span class="mvr-src">${esc(src)}</span>
    </div>`;
  }).join('');

  const metaKeys: Array<[string, string | undefined]> = [
    ['version', result.version ?? result.texts['mvr.version']],
    ['walrus', result.texts['mvr.walrus']],
    ['abi', result.texts['mvr.abi']],
    ['idl', result.texts['mvr.idl']],
    ['git', result.texts['mvr.git']],
  ];
  const meta = metaKeys.filter(([, v]) => v).map(([k, v]) => {
    const href = k === 'git' && v!.startsWith('http') ? v : (k === 'walrus' ? `https://aggregator.walrus-mainnet.h2o-nodes.com/v1/blobs/${v}` : null);
    const body = href
      ? `<a href="${esc(href)}" target="_blank" rel="noopener" class="mvr-addr">${esc(trunc(v!, 16, 10))}</a>`
      : `<span class="mvr-addr" title="${esc(v!)}">${esc(trunc(v!, 16, 10))}</span>`;
    return `<div class="mvr-row mvr-row--meta">
      <span class="mvr-chain">${esc(k)}</span>
      ${body}
      <button type="button" class="mvr-copy" data-copy="${esc(v!)}" title="Copy">\u2398</button>
    </div>`;
  }).join('');

  if (!rows && !meta) {
    return `<div class="mvr-empty">No contract records found for ${esc(result.parsed.mvrName || result.ensName || result.query)}.</div>`;
  }
  return `${rows}${alts}${meta}`;
}

function panelTemplate(): string {
  return `<section class="mvr-panel" id="ski-mvr-registry" hidden>
    <div class="mvr-header">
      <div class="mvr-title-block">
        <h2 class="mvr-title">Contract Registry</h2>
        <p class="mvr-tag">MVR + ENS universal names</p>
      </div>
      <button type="button" class="mvr-close" id="ski-mvr-close" aria-label="Close registry">&times;</button>
    </div>
    <p class="mvr-lead">Resolve <code>@org/pkg</code> or <code>contract.org.eth</code> across Sui Move, EVM, and Solana. Publish a single ENS <code>multicall</code> to bind every chain under one name.</p>
    <form class="mvr-search" id="ski-mvr-search" autocomplete="off">
      <input class="mvr-input" id="ski-mvr-q" name="q" type="text" spellcheck="false" placeholder="@deepbook/core or pkg.org.eth" inputmode="url">
      <button class="mvr-btn mvr-btn--go" id="ski-mvr-go" type="submit">Resolve</button>
    </form>
    <div class="mvr-status" id="ski-mvr-status" hidden></div>
    <div class="mvr-results" id="ski-mvr-results" hidden></div>

    <details class="mvr-publish" id="ski-mvr-publish">
      <summary>Publish under an ENS universal name</summary>
      <p class="mvr-lead mvr-lead--tight">Generates Public Resolver <code>multicall(setAddr + setText)</code> calldata. Prefills the live Sui Testnet <code>personal_vault</code> package as a worked example. You sign and submit from your ENS manager wallet \u2014 passki never holds that key.</p>
      <form class="mvr-form" id="ski-mvr-form">
        <label class="mvr-field">ENS name
          <input class="mvr-input" name="ensName" value="${esc(EXAMPLE_ENS_NAME)}" spellcheck="false">
        </label>
        <label class="mvr-field">Sui Move package (784)
          <input class="mvr-input" name="suiPackageId" value="${esc(EXAMPLE_SUI_PACKAGE_ID)}" spellcheck="false">
        </label>
        <div class="mvr-grid">
          <label class="mvr-field">Ethereum (60)
            <input class="mvr-input" name="eth" placeholder="0x\u2026" spellcheck="false">
          </label>
          <label class="mvr-field">Base
            <input class="mvr-input" name="base" placeholder="0x\u2026" spellcheck="false">
          </label>
          <label class="mvr-field">Arbitrum
            <input class="mvr-input" name="arbitrum" placeholder="0x\u2026" spellcheck="false">
          </label>
          <label class="mvr-field">Optimism
            <input class="mvr-input" name="optimism" placeholder="0x\u2026" spellcheck="false">
          </label>
          <label class="mvr-field">Polygon
            <input class="mvr-input" name="polygon" placeholder="0x\u2026" spellcheck="false">
          </label>
          <label class="mvr-field">Solana program (501)
            <input class="mvr-input" name="sol" placeholder="Base58 program id" spellcheck="false">
          </label>
          <label class="mvr-field">Bitcoin (0)
            <input class="mvr-input" name="btc" placeholder="bc1\u2026 or 1\u2026" spellcheck="false">
          </label>
          <label class="mvr-field">mvr.version
            <input class="mvr-input" name="version" value="${esc(EXAMPLE_REGISTER_INPUT.texts?.version ?? '1')}" spellcheck="false">
          </label>
          <label class="mvr-field">mvr.walrus
            <input class="mvr-input" name="walrus" placeholder="Walrus blob id" spellcheck="false">
          </label>
          <label class="mvr-field">mvr.abi
            <input class="mvr-input" name="abi" placeholder="ABI / source hash" spellcheck="false">
          </label>
          <label class="mvr-field">mvr.idl
            <input class="mvr-input" name="idl" placeholder="Solana IDL pointer" spellcheck="false">
          </label>
          <label class="mvr-field mvr-field--wide">mvr.git
            <input class="mvr-input" name="git" value="${esc(EXAMPLE_REGISTER_INPUT.texts?.git ?? '')}" spellcheck="false">
          </label>
        </div>
        <div class="mvr-actions">
          <button class="mvr-btn mvr-btn--go" type="submit">Generate multicall</button>
          <button class="mvr-btn" type="button" id="ski-mvr-example">Reset example</button>
        </div>
      </form>
      <div class="mvr-payload" id="ski-mvr-payload" hidden></div>
    </details>
  </section>`;
}

function setOpen(open: boolean) {
  const panel = document.getElementById('ski-mvr-registry');
  const toggle = document.getElementById('ski-mvr-toggle');
  if (panel) {
    if (open) panel.removeAttribute('hidden');
    else panel.setAttribute('hidden', '');
  }
  toggle?.classList.toggle('ski-mvr-toggle--active', open);
  toggle?.setAttribute('aria-expanded', open ? 'true' : 'false');
  try { localStorage.setItem('ski:mvr-open', open ? '1' : '0'); } catch {}
  if (open) {
    const input = document.getElementById('ski-mvr-q') as HTMLInputElement | null;
    input?.focus();
    if (location.hash !== '#mvr' && location.hash !== '#registry') {
      // leave the URL alone unless the user already used a hash
    }
  }
}

function isOpen(): boolean {
  const panel = document.getElementById('ski-mvr-registry');
  return !!panel && !panel.hasAttribute('hidden');
}

function renderStatus(el: HTMLElement, msg: string, kind: 'info' | 'error' | 'ok' = 'info') {
  el.hidden = !msg;
  el.className = `mvr-status mvr-status--${kind}`;
  el.textContent = msg;
}

function renderPayload(host: HTMLElement, payload: RegisterContractPayload, opts?: MvrRegistryMountOpts) {
  host.hidden = false;
  const json = JSON.stringify({ to: payload.to, data: payload.data, ensName: payload.ensName, node: payload.node }, null, 2);
  host.innerHTML = `<div class="mvr-payload-head">
      <span>${esc(payload.description)}</span>
    </div>
    <div class="mvr-payload-row"><span class="mvr-chain">to</span><span class="mvr-addr" title="${esc(payload.to)}">${esc(payload.to)}</span>
      <button type="button" class="mvr-copy" data-copy="${esc(payload.to)}">\u2398</button></div>
    <div class="mvr-payload-row"><span class="mvr-chain">node</span><span class="mvr-addr" title="${esc(payload.node)}">${esc(trunc(payload.node, 12, 10))}</span>
      <button type="button" class="mvr-copy" data-copy="${esc(payload.node)}">\u2398</button></div>
    <textarea class="mvr-calldata" id="ski-mvr-calldata" readonly spellcheck="false">${esc(payload.data)}</textarea>
    <div class="mvr-actions">
      <button type="button" class="mvr-btn mvr-btn--go" data-copy-calldata="1">Copy calldata</button>
      <button type="button" class="mvr-btn" data-copy-json="1">Copy tx JSON</button>
      <button type="button" class="mvr-btn" data-send-eth="1">Send with Ethereum wallet</button>
    </div>`;
  host.querySelector('[data-copy-calldata]')?.addEventListener('click', () => copyText(payload.data, opts, 'Calldata copied'));
  host.querySelector('[data-copy-json]')?.addEventListener('click', () => copyText(json, opts, 'Tx JSON copied'));
  host.querySelector('[data-send-eth]')?.addEventListener('click', async () => {
    const eth = (window as Window & { ethereum?: { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> } }).ethereum;
    if (!eth) {
      toast(opts, 'No window.ethereum \u2014 connect MetaMask, Phantom, or Brave Wallet');
      return;
    }
    try {
      const accounts = await eth.request({ method: 'eth_requestAccounts' }) as string[];
      const from = accounts?.[0];
      if (!from) throw new Error('no account');
      const chainId = await eth.request({ method: 'eth_chainId' }) as string;
      if (chainId !== '0x1') {
        try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] }); }
        catch { toast(opts, 'Switch your Ethereum wallet to mainnet'); return; }
      }
      const hash = await eth.request({
        method: 'eth_sendTransaction',
        params: [{ from, to: ENS_PUBLIC_RESOLVER, data: payload.data }],
      });
      toast(opts, `Submitted ${String(hash).slice(0, 12)}\u2026`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/reject|denied/i.test(msg)) toast(opts, `Send failed: ${msg.slice(0, 120)}`);
    }
  });
}

function readForm(form: HTMLFormElement): Parameters<typeof buildRegisterContractRecord>[0] {
  const v = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value.trim() || undefined;
  return {
    ensName: v('ensName') || '',
    suiPackageId: v('suiPackageId'),
    evm: {
      eth: v('eth'),
      base: v('base'),
      arbitrum: v('arbitrum'),
      optimism: v('optimism'),
      polygon: v('polygon'),
    },
    solanaProgramId: v('sol'),
    btcAddress: v('btc'),
    texts: {
      version: v('version'),
      walrus: v('walrus'),
      abi: v('abi'),
      idl: v('idl'),
      git: v('git'),
    },
  };
}

function ensureToggle(): HTMLButtonElement {
  let btn = document.getElementById('ski-mvr-toggle') as HTMLButtonElement | null;
  if (btn) return btn;
  btn = document.createElement('button');
  btn.id = 'ski-mvr-toggle';
  btn.type = 'button';
  btn.className = 'ski-mvr-toggle';
  btn.title = 'Contract Registry (MVR + ENS)';
  btn.setAttribute('aria-label', 'Contract Registry');
  btn.setAttribute('aria-expanded', 'false');
  btn.textContent = 'MVR';
  const left = document.querySelector('.ski-header-left');
  const header = document.querySelector('.ski-header');
  const tools = document.getElementById('ski-tools-toggle');
  if (left) left.insertBefore(btn, tools ?? left.firstChild);
  else if (tools?.parentElement) tools.parentElement.insertBefore(btn, tools);
  else if (header) header.insertBefore(btn, header.firstChild);
  else document.body.appendChild(btn);
  return btn;
}

async function resolveViaWorkerOrClient(q: string): Promise<MultichainResolution> {
  try {
    const res = await fetch(`/api/mvr/resolve?q=${encodeURIComponent(q)}`, { headers: { accept: 'application/json' } });
    if (res.ok) return await res.json() as MultichainResolution;
    // Fall through to the client resolver on 404-style worker misses in local dev.
    if (res.status !== 404) {
      const body = await res.json().catch(() => ({})) as { error?: string };
      if (res.status === 400) throw new Error(body.error || 'invalid identifier');
    }
  } catch (err) {
    if (err instanceof TypeError) {
      // Network / missing worker — use the isomorphic client path.
    } else if (err instanceof Error && /invalid identifier/.test(err.message)) {
      throw err;
    }
  }
  return resolveMultichainContract(q);
}

export function mountMvrRegistry(opts: MvrRegistryMountOpts = {}): void {
  if (document.getElementById('ski-mvr-registry')) return;

  const toggle = ensureToggle();
  const mount = document.querySelector('main.page') || document.body;
  mount.insertAdjacentHTML('beforeend', panelTemplate());

  const panel = document.getElementById('ski-mvr-registry')!;
  const status = document.getElementById('ski-mvr-status') as HTMLElement;
  const results = document.getElementById('ski-mvr-results') as HTMLElement;
  const search = document.getElementById('ski-mvr-search') as HTMLFormElement;
  const form = document.getElementById('ski-mvr-form') as HTMLFormElement;
  const payloadHost = document.getElementById('ski-mvr-payload') as HTMLElement;

  toggle.addEventListener('click', () => setOpen(!isOpen()));
  document.getElementById('ski-mvr-close')?.addEventListener('click', () => setOpen(false));

  panel.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest('[data-copy]') as HTMLElement | null;
    if (!btn) return;
    const value = btn.getAttribute('data-copy');
    if (value) copyText(value, opts, 'Copied');
  });

  search.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const q = (document.getElementById('ski-mvr-q') as HTMLInputElement).value.trim();
    if (!q) return;
    try {
      parseContractIdentifier(q);
    } catch (err) {
      renderStatus(status, err instanceof Error ? err.message : 'invalid identifier', 'error');
      results.hidden = true;
      return;
    }
    renderStatus(status, `Resolving ${q}\u2026`, 'info');
    results.hidden = true;
    const go = document.getElementById('ski-mvr-go') as HTMLButtonElement;
    go.disabled = true;
    try {
      const resolved = await resolveViaWorkerOrClient(q);
      const titleBits = [resolved.parsed.mvrName, resolved.ensName].filter(Boolean) as string[];
      const unique = titleBits.filter((v, i, a) => a.indexOf(v) === i);
      const header = unique.length
        ? `<div class="mvr-resolved-name">${unique.map(esc).join(' <span class="mvr-dot">\u00b7</span> ')}</div>`
        : '';
      const errs = resolved.errors.length
        ? `<div class="mvr-errors">${resolved.errors.map((e) => esc(e)).join('<br>')}</div>`
        : '';
      results.innerHTML = header + renderAddresses(resolved) + errs;
      results.hidden = false;
      const found = Object.keys(resolved.addresses).length + Object.keys(resolved.texts).length;
      renderStatus(status, found ? `Resolved ${found} record${found === 1 ? '' : 's'}.` : 'No records set.', found ? 'ok' : 'info');
    } catch (err) {
      renderStatus(status, err instanceof Error ? err.message : 'resolve failed', 'error');
    } finally {
      go.disabled = false;
    }
  });

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    try {
      const payload = buildRegisterContractRecord(readForm(form));
      renderPayload(payloadHost, payload, opts);
      toast(opts, payload.description);
    } catch (err) {
      payloadHost.hidden = false;
      payloadHost.innerHTML = `<div class="mvr-empty">${esc(err instanceof Error ? err.message : 'build failed')}</div>`;
    }
  });

  document.getElementById('ski-mvr-example')?.addEventListener('click', () => {
    const set = (name: string, value: string) => {
      const el = form.elements.namedItem(name) as HTMLInputElement | null;
      if (el) el.value = value;
    };
    set('ensName', EXAMPLE_ENS_NAME);
    set('suiPackageId', EXAMPLE_SUI_PACKAGE_ID);
    set('version', EXAMPLE_REGISTER_INPUT.texts?.version ?? '1');
    set('git', EXAMPLE_REGISTER_INPUT.texts?.git ?? '');
    set('eth', ''); set('base', ''); set('arbitrum', ''); set('optimism', '');
    set('polygon', ''); set('sol', ''); set('btc', ''); set('walrus', ''); set('abi', ''); set('idl', '');
    payloadHost.hidden = true;
    payloadHost.innerHTML = '';
  });

  const wantOpen = (() => {
    const hash = location.hash.replace('#', '').toLowerCase();
    if (hash === 'mvr' || hash === 'registry') return true;
    try { return localStorage.getItem('ski:mvr-open') === '1'; } catch { return false; }
  })();
  if (wantOpen) setOpen(true);

  window.addEventListener('hashchange', () => {
    const hash = location.hash.replace('#', '').toLowerCase();
    if (hash === 'mvr' || hash === 'registry') setOpen(true);
  });
}
