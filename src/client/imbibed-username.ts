// imbibed.eth universal username — claim flow in the passki settings panel.
//
// A signed-in user picks `<name>.imbibed.eth`. The claim is authenticated
// with the `.SKI` sign-in proof already stored for their Sui address (no
// extra wallet prompt, no Ethereum transaction, no gas). Records published:
//   784 SUI → the signed-in Sui account (forced server-side)
//   60/0/501 → the user's Ika dWallet ETH / BTC / SOL addresses, when known
//   xyz.walrus.blob → optional Walrus memory blob ID
//   xyz.atlas.endpoint → the Atlas agent endpoint
// Resolution: any ENS client, via ENSv2 → OffchainResolver → passki.xyz.

export const IMBIBED_DEFAULT_ATLAS = 'https://atlas.imbibed.workers.dev';

export interface IkaAddrs { eth?: string; btc?: string; sol?: string }

/** Request body for POST /api/ens/imbibed/claim. Pure, for tests. */
export function buildClaimBody(owner: string, label: string, addrs: IkaAddrs, walrusBlob?: string) {
  const text: Record<string, string> = { 'xyz.atlas.endpoint': IMBIBED_DEFAULT_ATLAS };
  const blob = walrusBlob?.trim();
  if (blob) text['xyz.walrus.blob'] = blob;
  const records: Record<string, unknown> = { text };
  for (const k of ['eth', 'btc', 'sol'] as const) if (addrs[k]) records[k] = addrs[k];
  return { owner, label: label.trim().toLowerCase(), records };
}

/** Client-side mirror of the server's label rule, for instant feedback. */
export function looksClaimable(label: string): boolean {
  const s = label.trim().toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(s) && s.slice(2, 4) !== '--';
}

export function imbibedUsernameGroupHtml(address: string | undefined | null): string {
  if (!address) return '';
  return `
      <div class="wk-settings-group" id="wk-imbibed-group">
        <span class="wk-settings-group-label">Username · imbibed.eth</span>
        <div class="wk-settings-row">
          <span class="wk-imbibed-field">
            <input class="wk-imbibed-input" id="wk-imbibed-label" type="text" inputmode="latin" autocomplete="off" spellcheck="false" maxlength="63" placeholder="yourname" aria-label="Username">
            <span class="wk-imbibed-suffix">.imbibed.eth</span>
          </span>
          <button class="wk-settings-value wk-imbibed-button" id="wk-imbibed-claim" type="button" disabled>Claim</button>
        </div>
        <div class="wk-settings-row">
          <input class="wk-imbibed-input wk-imbibed-input--wide" id="wk-imbibed-walrus" type="text" autocomplete="off" spellcheck="false" maxlength="43" placeholder="Walrus memory blob ID (optional)" aria-label="Walrus blob ID">
        </div>
        <div class="wk-imbibed-status" id="wk-imbibed-status" aria-live="polite">Free. No gas. Works in any ENS wallet.</div>
      </div>`;
}

interface WireOpts {
  address: string;
  addrs: () => IkaAddrs;
  headers: (address: string) => Record<string, string>;
  toast: (msg: string) => void;
  fetchFn?: typeof fetch;
}

export function wireImbibedUsername(o: WireOpts): void {
  const input = document.getElementById('wk-imbibed-label') as HTMLInputElement | null;
  const walrus = document.getElementById('wk-imbibed-walrus') as HTMLInputElement | null;
  const btn = document.getElementById('wk-imbibed-claim') as HTMLButtonElement | null;
  const status = document.getElementById('wk-imbibed-status');
  if (!input || !btn || !status) return;
  const f = o.fetchFn ?? fetch;
  const say = (t: string) => { status.textContent = t; };
  let owned: string | null = null;
  let seq = 0;

  void (async () => {
    try {
      const r = await f(`/api/ens/imbibed/owner/${encodeURIComponent(o.address)}`);
      const j = (await r.json()) as { names?: Array<{ label: string; name: string; records?: { text?: Record<string, string> } }> };
      const first = j.names?.[0];
      if (first) {
        owned = first.label;
        input.value = first.label;
        if (walrus && first.records?.text?.['xyz.walrus.blob']) walrus.value = first.records.text['xyz.walrus.blob'];
        btn.textContent = 'Update';
        btn.disabled = false;
        say(`You are ${first.name}`);
      }
    } catch { /* offline: leave the form usable */ }
  })();

  input.addEventListener('input', () => {
    const label = input.value.trim().toLowerCase();
    const mine = owned !== null && label === owned;
    btn.textContent = mine ? 'Update' : 'Claim';
    if (!looksClaimable(label)) {
      btn.disabled = true;
      say(label ? '3–63 letters, numbers or inner hyphens' : 'Free. No gas. Works in any ENS wallet.');
      return;
    }
    if (mine) { btn.disabled = false; say(`You are ${label}.imbibed.eth`); return; }
    const my = ++seq;
    btn.disabled = true;
    say('Checking…');
    setTimeout(async () => {
      if (my !== seq) return;
      try {
        const r = await f(`/api/ens/imbibed/name/${encodeURIComponent(label)}`);
        const j = (await r.json()) as { available?: boolean; reason?: string };
        if (my !== seq) return;
        btn.disabled = !j.available;
        say(j.available ? `${label}.imbibed.eth is available` : j.reason === 'invalid or reserved' ? 'That name is reserved' : 'Taken');
      } catch {
        if (my === seq) say('Could not check right now');
      }
    }, 250);
  });

  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const headers = o.headers(o.address);
    if (!headers['x-ski-owner-proof']) { say('Sign in again to claim a name'); return; }
    const body = buildClaimBody(o.address, input.value, o.addrs(), walrus?.value);
    btn.disabled = true;
    say('Saving…');
    try {
      const r = await f('/api/ens/imbibed/claim', { method: 'POST', headers, body: JSON.stringify(body) });
      const j = (await r.json()) as { ok?: boolean; name?: string; label?: string; error?: string };
      if (j.ok && j.name) {
        owned = j.label ?? body.label;
        btn.textContent = 'Update';
        say(`You are ${j.name}`);
        o.toast(`\u2713 ${j.name}`);
      } else {
        say(j.error ?? 'Could not claim that name');
      }
    } catch {
      say('Could not reach passki');
    } finally {
      btn.disabled = false;
    }
  });
}
