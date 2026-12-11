/**
 * .SKI Wallet — Built from first principles on the Sui Wallet Standard.
 * Reference: https://docs.sui.io/standards/wallet-standard
 *
 * Uses @wallet-standard/app for wallet discovery and the standard
 * features API for connect/disconnect/sign operations.
 */

import { getWallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { createDAppKit } from '@mysten/dapp-kit-core';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { grpcUrl, raceExecuteTransaction } from './rpc.js';

// ─── DApp Kit (chain-aware signing for Backpack + hardware wallets) ───

const dappKit = createDAppKit({
  networks: ['sui:mainnet' as const],
  createClient: () => new SuiGrpcClient({ network: 'mainnet', baseUrl: grpcUrl }),
  autoConnect: false,
  slushWalletConfig: null,
  enableBurnerWallet: false,
});

// ─── Types ───────────────────────────────────────────────────────────

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';

export interface WalletState {
  status: ConnectionStatus;
  wallet: Wallet | null;
  account: WalletAccount | null;
  address: string;
  walletName: string;
  walletIcon: string;
}

type StateListener = (state: WalletState) => void;

// ─── State ───────────────────────────────────────────────────────────

const listeners: Set<StateListener> = new Set();
let currentState: WalletState = {
  status: 'disconnected',
  wallet: null,
  account: null,
  address: '',
  walletName: '',
  walletIcon: '',
};

let walletChangeUnsub: (() => void) | null = null;

function setState(patch: Partial<WalletState>) {
  currentState = { ...currentState, ...patch };
  listeners.forEach((fn) => fn(currentState));
}

export function subscribe(fn: StateListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getState(): WalletState {
  return currentState;
}

// ─── Wallet Discovery ────────────────────────────────────────────────

const walletsApi = getWallets();

// Static WaaP placeholder so the modal roster always shows WaaP rows
// even before the real SDK finishes loading.  Once the real WaaP wallet
// registers, getSuiWallets() returns the real one instead.
const WAAP_PLACEHOLDER_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMjgiIGhlaWdodD0iMTI4Ij48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj48c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjNjM2NmYxIi8+PHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNvbG9yPSIjYTg1NWY3Ii8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+PHJlY3Qgd2lkdGg9IjEyOCIgaGVpZ2h0PSIxMjgiIGZpbGw9InVybCgjZykiIHJ4PSIyNCIvPjxnIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE0LDE0KSBzY2FsZSgxKSI+PHBhdGggZmlsbC1ydWxlPSJldmVub2RkIiBjbGlwLXJ1bGU9ImV2ZW5vZGQiIGQ9Ik02Mi4xOCAwQzY3LjYzIDAgNzEuNjUgMy4xIDc0LjQ4IDcuMDljMi41OCAzLjY0IDQuMzcgOC4yNiA1LjY0IDEyLjc3IDQuNTEgMS4yNiA5LjEzIDMuMDQgMTIuNzcgNS42MiAzLjk5IDIuODMgNy4xIDYuODUgNy4xIDEyLjMgMCA1LjAyLTIuNTUgOS4wNy02Ljg4IDEyLjIgNC4zMyAzLjEzIDYuODggNy4xOCA2Ljg5IDEyLjIgMCA1LjQ1LTMuMSA5LjQ3LTcuMDkgMTIuMy0zLjY0IDIuNTgtOC4yNiA0LjM3LTEyLjc3IDUuNjQtMS4yNiA0LjUyLTMuMDQgOS4xNC01LjYyIDEyLjc4LTIuODMgMy45OS02Ljg1IDcuMS0xMi4zIDcuMS01LjAyIDAtOS4wNy0yLjU1LTEyLjItNi44OC0zLjEzIDQuMzMtNy4xOCA2Ljg4LTEyLjIgNi44OS01LjQ1IDAtOS40Ny0zLjEtMTIuMy03LjA5LTIuNTgtMy42NC00LjM3LTguMjYtNS42NC0xMi43Ny00LjUxLTEuMjYtOS4xMy0zLjA1LTEyLjc3LTUuNjJDMy4xMiA3MS42OSAwIDY3LjY3IDAgNjIuMjJjMC01LjAyIDIuNTUtOS4wNyA2Ljg5LTEyLjJDMi41NiA0Ni44OSAwIDQyLjg0IDAgMzcuODIgMCAzMi4zNyAzLjEgMjguMzUgNy4wOSAyNS41MmMzLjY0LTIuNTggOC4yNi00LjM3IDEyLjc3LTUuNjQgMS4yNi00LjUyIDMuMDQtOS4xNCA1LjYyLTEyLjc4QzI4LjMxIDMuMTEgMzIuMzMgMC4wMSAzNy43OCAwLjAxYzUuMDIgMCA5LjA3IDIuNTUgMTIuMiA2Ljg4QzUzLjExIDIuNTYgNTcuMTYgMCA2Mi4xOCAwem0wIDUuNjJjLTMuMjcgMC02LjMyIDEuODQtOS4wMyA2Ljc2LTEuMzcgMi40OC00Ljk1IDIuNDgtNi4zMiAwLTIuNzItNC45Mi01Ljc4LTYuNzYtOS4wNC02Ljc2LTMuMDEgMC01LjUyIDEuNjMtNy43MiA0LjczLTIuMjMgMy4xNC0zLjg5IDcuNS01LjA0IDEyLjEtLjMzIDEuMjUtMS4zIDIuMjItMi41NCAyLjU1LTQuNiAxLjIxLTguOTUgMi44Ny0xMi4xIDUuMUM3LjI0IDMyLjMgNS42MiAzNC44MSA1LjYyIDM3LjgyYzAgMy4yNyAxLjg0IDYuMzIgNi43NiA5LjA0IDIuNDggMS4zNyAyLjQ4IDQuOTUgMCA2LjMyLTQuOTIgMi43Mi02Ljc2IDUuNzgtNi43NiA5LjA0IDAgMy4wMSAxLjYzIDUuNTIgNC43MyA3LjcyIDMuMTQgMi4yMyA3LjUgMy44OSAxMi4xIDUuMDggMS4xNy4zIDIuMSAxLjE4IDIuNDggMi4zMWwuMDcuMjMuMjMuODZjMS4xOSA0LjI4IDIuNzggOC4yOSA0Ljg3IDExLjI0IDIuMiAzLjEgNC43MSA0LjcyIDcuNzIgNC43MiAzLjI3IDAgNi4zMi0xLjg0IDkuMDQtNi43N2wuMTMtLjIyYzEuNDEtMi4xOCA0LjY0LTIuMTggNi4wNSAwbC4xMy4yMi4yNi40NWMyLjY1IDQuNTggNS42MiA2LjMxIDguNzggNi4zMSAzLjAxIDAgNS41Mi0xLjYzIDcuNzItNC43MiAyLjIzLTMuMTQgMy44OS03LjUgNS4wOC0xMi4xLjMzLTEuMjUgMS4zLTIuMjIgMi41NC0yLjU1IDQuNi0xLjIxIDguOTUtMi44NyAxMi4xLTUuMSAzLjEtMi4yIDQuNzItNC43MSA0LjcyLTcuNzIgMC0zLjI3LTEuODQtNi4zMi02Ljc3LTkuMDQtMi40OC0xLjM3LTIuNDgtNC45NSAwLTYuMzJsLjQ1LS4yNmM0LjU4LTIuNjUgNi4zMS01LjYyIDYuMzEtOC43OCAwLTMuMDEtMS42My01LjUyLTQuNzMtNy43Mi0zLjE0LTIuMjMtNy41LTMuODktMTIuMS01LjA0LTEuMjUtLjMyLTIuMjItMS4zLTIuNTQtMi41NC0xLjIxLTQuNi0yLjg3LTguOTUtNS4xLTEyLjEtMi4yLTMuMS00LjcxLTQuNzItNy43Mi00LjcyeiIgZmlsbD0id2hpdGUiLz48cGF0aCBkPSJNNjIuNjcgNjMuMTVjLjk1LTEuMjMgMi43MS0xLjQ2IDMuOTQtLjUxIDEuMjMuOTUgMS40NiAyLjcxLjUxIDMuOTQtMy4xOSA0LjE1LTguOTggNi45Ni0xNS4xNSA3LjQ4LTYuMjcuNTMtMTMuMjYtMS4yNy0xOC44NS02Ljc5LTEuMS0xLjA5LTEuMTEtMi44Ny0uMDItMy45NyAxLjA5LTEuMSAyLjg3LTEuMTEgMy45Ny0uMDIgNC4yNyA0LjIxIDkuNTcgNS42IDE0LjQzIDUuMTkgNC45Ni0uNDIgOS4xNC0yLjY3IDExLjE3LTUuMzJ6IiBmaWxsPSJ3aGl0ZSIvPjxwYXRoIGQ9Ik0zOS42NiAzMC44NGMxLjQ0IDAgMi41NS43MyAzLjI4IDEuNDguNzIuNzQgMS4yNCAxLjY3IDEuNjIgMi41OS43NiAxLjg1IDEuMTcgNC4yMSAxLjE3IDYuNjcgMCAyLjQ2LS40IDQuODMtMS4xNiA2LjY4LS4zOC45Mi0uOSAxLjg1LTEuNjIgMi41OS0uNzMuNzUtMS44NCAxLjQ4LTMuMjggMS40OC0xLjQ0IDAtMi41NS0uNzItMy4yOC0xLjQ3LS43Mi0uNzQtMS4yNC0xLjY3LTEuNjItMi41OS0uNzYtMS44NS0xLjE3LTQuMjEtMS4xNy02LjY3IDAtMi40Ni40LTQuODMgMS4xNi02LjY4LjM4LS45Mi45LTEuODUgMS42Mi0yLjU5LjczLS43NSAxLjg0LTEuNDggMy4yOC0xLjQ4eiIgZmlsbD0id2hpdGUiLz48cGF0aCBkPSJNNjAuMzMgMzAuODRsLjI3LjAxYzEuMzEuMDggMi4zMy43NiAzLjAxIDEuNDcuNzIuNzQgMS4yNCAxLjY3IDEuNjIgMi41OS43NiAxLjg1IDEuMTcgNC4yMSAxLjE3IDYuNjcgMCAyLjQ2LS40IDQuODMtMS4xNiA2LjY4LS4zOC45Mi0uOSAxLjg1LTEuNjIgMi41OS0uNzMuNzUtMS44NCAxLjQ4LTMuMjggMS40OC0xLjQ0IDAtMi41NS0uNzItMy4yOC0xLjQ3LS43Mi0uNzQtMS4yNC0xLjY3LTEuNjItMi41OS0uNzYtMS44NS0xLjE3LTQuMjEtMS4xNy02LjY3IDAtMi40Ni40LTQuODMgMS4xNi02LjY4LjM4LS45Mi45LTEuODUgMS42Mi0yLjU5LjczLS43NSAxLjg0LTEuNDggMy4yOC0xLjQ4eiIgZmlsbD0id2hpdGUiLz48L2c+PC9zdmc+Cg==';
const waapPlaceholder: Wallet = {
  name: 'WaaP',
  version: '1.0.0' as const,
  icon: WAAP_PLACEHOLDER_ICON as `data:image/svg+xml;base64,${string}`,
  chains: ['sui:mainnet' as const],
  accounts: [],
  features: {
    'standard:connect': {
      version: '1.0.0',
      async connect() {
        // Placeholder — the real WaaP SDK will replace this once loaded.
        // Trigger lazy load so the next click will hit the real wallet.
        import('./waap.js').then(({ registerWaaP }) => registerWaaP()).catch(() => {});
        return { accounts: [] };
      },
    },
  },
};

// Static zkLogin placeholder so the modal roster shows a zkLogin row before
// the real zklogin.ts module finishes loading.  Clicking the placeholder
// triggers the lazy-load; once the real wallet registers, getSuiWallets()
// returns that one instead.
const ZKLOGIN_PLACEHOLDER_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMjgiIGhlaWdodD0iMTI4Ij48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj48c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjMDBkNGFhIi8+PHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNvbG9yPSIjMDA4OGZmIi8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+PHJlY3Qgd2lkdGg9IjEyOCIgaGVpZ2h0PSIxMjgiIGZpbGw9InVybCgjZykiIHJ4PSIyNCIvPjx0ZXh0IHg9IjY0IiB5PSI3OCIgdGV4dC1hbmNob3I9Im1pZGRsZSIgZm9udC1mYW1pbHk9Im1vbm9zcGFjZSIgZm9udC13ZWlnaHQ9ImJvbGQiIGZvbnQtc2l6ZT0iNDQiIGZpbGw9IndoaXRlIj5aSzwvdGV4dD48L3N2Zz4=';
const zkLoginPlaceholder: Wallet = {
  name: 'zkLogin',
  version: '1.0.0' as const,
  icon: ZKLOGIN_PLACEHOLDER_ICON as `data:image/svg+xml;base64,${string}`,
  chains: ['sui:mainnet' as const],
  accounts: [],
  features: {
    'standard:connect': {
      version: '1.0.0',
      async connect() {
        // Placeholder — the real zkLogin wallet replaces this once loaded.
        // Trigger lazy load so the next click hits the real wallet.
        import('./zklogin.js').then(({ registerZkLogin }) => registerZkLogin()).catch(() => {});
        return { accounts: [] };
      },
    },
  },
};

/** Get all Sui-compatible wallets currently registered */
export function getSuiWallets(): Wallet[] {
  const real = walletsApi.get().filter((w) => {
    const hasSuiChain = w.chains.some((c) => c.startsWith('sui:'));
    const hasConnect = 'standard:connect' in w.features;
    // Hide zkLogin from the modal roster — the flow is not production-ready.
    // The module stays in the bundle for when it lands; simply unlisted.
    const isZkLogin = /^zklogin$/i.test(w.name);
    return hasSuiChain && hasConnect && !isZkLogin;
  });
  // Include static WaaP placeholder if the real WaaP SDK hasn't registered yet
  if (!real.some(w => /waap/i.test(w.name))) {
    real.push(waapPlaceholder);
  }
  // zkLogin placeholder intentionally omitted — flow not production-ready.
  // Re-enable by restoring the push below when shipping zkLogin:
  //   if (!real.some(w => /^zklogin$/i.test(w.name))) real.push(zkLoginPlaceholder);
  void zkLoginPlaceholder;
  return real;
}

/** Listen for new wallets being registered */
export function onWalletsChanged(fn: () => void): () => void {
  const unsub1 = walletsApi.on('register', fn);
  const unsub2 = walletsApi.on('unregister', fn);
  return () => { unsub1(); unsub2(); };
}

// ─── Connect ─────────────────────────────────────────────────────────

export async function connect(wallet: Wallet, opts?: { skipSilent?: boolean; fromRestore?: boolean; preferAddress?: string }): Promise<WalletAccount> {
  setState({ status: 'connecting' });

  try {
    const connectFeature = wallet.features['standard:connect'] as {
      connect: (input?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }>;
    };

    // Try silent first (already authorized) — unless caller explicitly requests UI
    let accounts: readonly WalletAccount[] = [];
    if (!opts?.skipSilent) {
      ({ accounts } = await connectFeature.connect({ silent: true }));
    }

    if (accounts.length === 0) {
      // Request user authorization — race connect() against the wallet's own
      // change event so OAuth-redirect flows (e.g. WaaP + X) that resolve
      // connect() with empty accounts but later fire change with real accounts
      // still complete successfully.  Times out after 5 minutes so the UI can
      // never get permanently stuck.
      accounts = await new Promise<readonly WalletAccount[]>((resolve, reject) => {
        let settled = false;
        let changeUnsub: (() => void) | null = null;
        let waapCloseTimer: ReturnType<typeof setTimeout> | null = null;
        let safetyTimer: ReturnType<typeof setTimeout> | null = null;
        const isWaap = /waap/i.test(wallet.name);

        const cleanup = () => {
          if (changeUnsub) { changeUnsub(); changeUnsub = null; }
          if (waapCloseTimer) { clearTimeout(waapCloseTimer); waapCloseTimer = null; }
          if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null; }
          if (isWaap && typeof window !== 'undefined') {
            window.removeEventListener('ski:waap-modal-closed', onWaapModalClosed);
          }
        };
        const done = (accs: readonly WalletAccount[]) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(accs);
        };
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        const onWaapModalClosed = () => {
          if (settled) return;
          if (waapCloseTimer) clearTimeout(waapCloseTimer);
          // Give WaaP a short grace tick in case hide_modal fires just before
          // connect() resolves with freshly authenticated accounts.
          waapCloseTimer = setTimeout(() => {
            if (settled) return;
            const live = wallet.accounts;
            if (live && live.length > 0) done(live);
            else fail(new Error('WaaP sign-in cancelled'));
          }, 250);
        };
        if (isWaap && typeof window !== 'undefined') {
          window.addEventListener('ski:waap-modal-closed', onWaapModalClosed);
        }

        // Watch for accounts via change event (async OAuth flows)
        if ('standard:events' in wallet.features) {
          const eventsFeature = wallet.features['standard:events'] as {
            on: (event: 'change', listener: (e: { accounts?: readonly WalletAccount[] }) => void) => () => void;
          };
          changeUnsub = eventsFeature.on('change', (event) => {
            if (event.accounts && event.accounts.length > 0) done(event.accounts);
          });
        }

        connectFeature.connect()
          .then(({ accounts: a }) => {
            if (a.length > 0) done(a);
            else if (isWaap) onWaapModalClosed();
          })
          .catch(fail);

        // 5-minute safety timeout — prevents permanent overlay lock
        safetyTimer = setTimeout(() => fail(new Error('No accounts authorized')), 5 * 60 * 1000);
      });
    }

    // Pick the requested account (e.g. a PQ alias account for the same address), else the
    // last-used one on restore, else the wallet's first.
    const prefer = (opts?.preferAddress || (opts?.fromRestore ? (() => { try { return localStorage.getItem('ski:last-address'); } catch { return null; } })() : null) || '').toLowerCase();
    const account = (prefer && accounts.find((a) => a.address.toLowerCase() === prefer)) || accounts[0];

    // Listen for wallet changes (account switch, disconnect, etc.)
    if (walletChangeUnsub) walletChangeUnsub();
    if ('standard:events' in wallet.features) {
      const eventsFeature = wallet.features['standard:events'] as {
        on: (event: 'change', listener: (e: { accounts: readonly WalletAccount[] }) => void) => () => void;
      };
      walletChangeUnsub = eventsFeature.on('change', (event) => {
        if (event.accounts && currentState.wallet === wallet) {
          const updated = event.accounts[0];
          if (updated) {
            setState({
              account: updated,
              address: updated.address,
            });
          }
        }
      });
    }

    setState({
      status: 'connected',
      wallet,
      account,
      address: account.address,
      walletName: wallet.name,
      walletIcon: wallet.icon || '',
    });

    // Persist for auto-reconnect and instant preload
    try {
      localStorage.setItem('ski:last-wallet', wallet.name);
      localStorage.setItem('ski:last-address', account.address);
      if (wallet.icon) cacheWalletIcon(wallet.name, wallet.icon);
    } catch { /* storage unavailable */ }

    return account;
  } catch (err) {
    // Tell the wallet to clean up its own UI (closes WaaP Lit overlay etc.).
    // Not on a page-load restore: a transient failure there (iframe still
    // booting) must not tear down the wallet's own session and log you out.
    if (!opts?.fromRestore && 'standard:disconnect' in wallet.features) {
      try {
        (wallet.features['standard:disconnect'] as { disconnect: () => Promise<void> })
          .disconnect().catch(() => {});
      } catch { /* best effort */ }
    }
    setState({
      status: 'disconnected',
      wallet: null,
      account: null,
      address: '',
      walletName: '',
      walletIcon: '',
    });
    throw err;
  }
}

// ─── Disconnect ──────────────────────────────────────────────────────

export async function disconnect(): Promise<void> {
  const { wallet } = currentState;

  if (wallet && 'standard:disconnect' in wallet.features) {
    const disconnectFeature = wallet.features['standard:disconnect'] as {
      disconnect: () => Promise<void>;
    };
    try {
      await disconnectFeature.disconnect();
    } catch { /* some wallets don't support disconnect cleanly */ }
  }

  if (walletChangeUnsub) {
    walletChangeUnsub();
    walletChangeUnsub = null;
  }

  // Remove last-wallet so autoReconnect won't fire after an intentional disconnect.
  // Keep last-address (display data) so it survives through disconnect.
  try { localStorage.removeItem('ski:last-wallet'); } catch { /* */ }

  setState({
    status: 'disconnected',
    wallet: null,
    account: null,
    address: '',
    walletName: '',
    walletIcon: '',
  });
}

// ─── Icon caching ────────────────────────────────────────────────────

/**
 * Cache a wallet icon as a data URI in localStorage.
 * Remote URLs are fetched and converted to data URIs so the icon
 * renders instantly on hard refresh without waiting for a network request.
 */
function cacheWalletIcon(walletName: string, icon: string): void {
  if (!icon) return;
  try {
    // Already a data URI — store directly
    if (icon.startsWith('data:')) {
      localStorage.setItem(`ski:wallet-icon:${walletName}`, icon);
      return;
    }
    // Remote URL — fetch and convert to data URI in the background.
    // Don't overwrite an existing data URI with a remote URL — it would
    // cause a flash on the next hard refresh until the fetch completes.
    const existing = localStorage.getItem(`ski:wallet-icon:${walletName}`);
    if (!existing || !existing.startsWith('data:')) {
      localStorage.setItem(`ski:wallet-icon:${walletName}`, icon);
    }
    fetch(icon)
      .then(r => r.blob())
      .then(blob => {
        const reader = new FileReader();
        reader.onloadend = () => {
          if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
            try { localStorage.setItem(`ski:wallet-icon:${walletName}`, reader.result); } catch {}
          }
        };
        reader.readAsDataURL(blob);
      })
      .catch(() => {}); // keep the URL fallback
  } catch {}
}

// ─── Backpack + Uint8Array helpers ────────────────────────────────────

/**
 * Backpack routes signing through dapp-kit-core's internal keyring.
 * A silent reconnect primes the correct chain context; if the keyring
 * is locked a non-silent connect surfaces Backpack's unlock popup.
 */
async function withBackpackRetry<T>(fn: () => Promise<T>): Promise<T> {
  const { wallet } = currentState;
  if (!wallet || !/backpack/i.test(wallet.name)) return fn();
  const uiWallet = dappKit.stores.$wallets.get().find((w) => w.name === wallet.name);
  if (!uiWallet) return fn();

  await dappKit.connectWallet({ wallet: uiWallet, silent: true } as Parameters<typeof dappKit.connectWallet>[0]);
  try {
    return await fn();
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : '';
    if (errMsg.includes('UserKeyring not found')) {
      try {
        await dappKit.connectWallet({ wallet: uiWallet } as Parameters<typeof dappKit.connectWallet>[0]);
      } catch { /* user cancelled */ }
      return fn();
    }
    throw e;
  }
}

/** Augment Uint8Array with serialize/toJSON so Phantom/WaaP accept it as a tx arg. */
function augmentBytes(transaction: unknown): unknown {
  if (!(transaction instanceof Uint8Array)) return transaction;
  let b64 = '';
  for (let i = 0; i < transaction.length; i++) b64 += String.fromCharCode(transaction[i]);
  b64 = btoa(b64);
  const aug = transaction as Uint8Array & { serialize?: () => string; toJSON?: () => string };
  aug.serialize = () => b64;
  aug.toJSON = () => b64;
  return aug;
}

// ─── Sign Personal Message ───────────────────────────────────────────

export async function signPersonalMessage(message: Uint8Array): Promise<{
  bytes: string;
  signature: string;
}> {
  const { wallet, account } = currentState;
  if (!wallet || !account) throw new Error('No wallet connected');

  // Wallets sometimes hang indefinitely on signPersonalMessage. WaaP in
  // particular has two distinct failure modes:
  //   1. iframe message channel is in a bad state — the call hangs forever
  //   2. WaaP iframe shows its own error toast (e.g. "Backend error 400")
  //      but doesn't re-throw the rejection to our promise — also hangs
  // Both manifest as "no response" from our caller's perspective.
  //
  // Timeout history:
  //   - 30s (original): too long, user dismissed the toast before the
  //     retry path could fire on desktop
  //   - 5s (Eevee Charm IX): caused REGRESSION on MOBILE — fired before
  //     the user could context-switch to the wallet app and tap Confirm
  //     (mobile signing routinely takes 10-20s of context switch + scroll
  //     + tap time, vs ~2s on desktop click-to-confirm). The signature
  //     came back AFTER our timeout had already torn down the iframe.
  //   - 30s (current): mobile-tolerant. The "WaaP shows its own 400 toast
  //     and never resolves" case still recovers within 30s — the user
  //     dismissing the toast before then is acceptable (they get a clean
  //     error after, can retry). Mobile users with slow taps don't lose
  //     valid signatures.
  const isWaaP = /waap|silk/i.test(wallet.name);
  const timeoutMs = 30_000;
  const doSign = () => withBackpackRetry(() => {
    if (/backpack/i.test(wallet.name)) return dappKit.signPersonalMessage({ message });
    if (!('sui:signPersonalMessage' in wallet.features)) {
      throw new Error(`${wallet.name} does not support personal message signing`);
    }
    const feat = wallet.features['sui:signPersonalMessage'] as {
      signPersonalMessage: (input: { message: Uint8Array; account: WalletAccount }) => Promise<{ bytes: string; signature: string }>;
    };
    return feat.signPersonalMessage({ message, account });
  });
  const withTimeout = () => Promise.race([
    doSign(),
    new Promise<{ bytes: string; signature: string }>((_, reject) =>
      setTimeout(() => reject(new Error(`${wallet.name} signPersonalMessage timed out after ${timeoutMs / 1000}s`)), timeoutMs),
    ),
  ]);

  try {
    return await withTimeout();
  } catch (err) {
    if (!isWaaP) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = /timed out/i.test(msg);
    // WaaP's signing backend occasionally returns 400 with "Failed to
    // generate signature due to unknown server error" — usually a
    // stale iframe session state. Treat it the same as a timeout:
    // tear down the iframe, re-register, retry once.
    const isBackend400 = /backend error\s*\(400\)/i.test(msg)
      || /failed to generate signature/i.test(msg)
      || /unknown server error/i.test(msg);
    if (!isTimeout && !isBackend400) throw err;
    console.warn('[wallet] WaaP signPersonalMessage failed, reinit + retry:', msg);
    try {
      const { reinitWaaP } = await import('./waap.js');
      await reinitWaaP();
    } catch { /* best-effort */ }
    try {
      return await withTimeout();
    } catch (retryErr) {
      const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      // Surface a cleaner second-attempt failure so the upstream
      // toast doesn't parrot WaaP's opaque "unknown server error".
      if (/backend error\s*\(400\)/i.test(retryMsg) || /failed to generate signature/i.test(retryMsg)) {
        throw new Error('Wallet signing service is having trouble. Refresh the page and try again — if it persists, check your WaaP session.');
      }
      throw retryErr;
    }
  }
}

// ─── Signature padding ──────────────────────────────────────────────

/**
 * Fix under-padded secp256k1/secp256r1 signatures from WaaP.
 *
 * Sui signature: flag(1) + r(32) + s(32) + pubkey(33) = 98 bytes.
 * WaaP occasionally produces 97-byte sigs when r or s is only 31 bytes
 * (leading zero stripped, since RFC-6979 ECDSA outputs the integers
 * minimally-encoded). Sui's RPC rejects with "expected 64 bytes and got 63".
 *
 * We can't tell from the bytes alone which side is short, so we return
 * BOTH candidate paddings and let the executor try them in order.
 *
 *   r-pad: [flag] [0x00] [shortSig 63] [pubkey]   ← short side was r
 *   s-pad: [flag] [shortSig[0..32]] [0x00] [shortSig[32..63]] [pubkey]
 *                                          ← short side was s (insert before s)
 */
function _padShortEcdsaSigCandidates(sig: string): string[] {
  const raw = Uint8Array.from(atob(sig), c => c.charCodeAt(0));
  // secp256k1 flag=0x01, secp256r1 flag=0x02 — both have 33-byte compressed pubkey
  if (raw.length !== 97 || (raw[0] !== 0x01 && raw[0] !== 0x02)) return [sig];
  const flag = raw[0];
  const rawSig = raw.subarray(1, 64);   // 63 bytes (the short r||s)
  const pubkey = raw.subarray(64);       // 33 bytes

  const toB64 = (u: Uint8Array): string => {
    let s = '';
    for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return btoa(s);
  };

  // Candidate A — r was short: prepend 0x00 to rawSig (treat all 63 as s + r-low)
  // Layout: [flag][0x00][rawSig 63][pubkey 33]
  // After pad: r = 0x00 || rawSig[0..31] (32 bytes), s = rawSig[31..63] (32 bytes)
  const rPad = new Uint8Array(98);
  rPad[0] = flag;
  rPad.set(rawSig, 2);
  rPad.set(pubkey, 65);

  // Candidate B — s was short: r is rawSig[0..32] (32 bytes), insert 0x00 before s
  // Layout: [flag][rawSig[0..32]][0x00][rawSig[32..63]][pubkey]
  const sPad = new Uint8Array(98);
  sPad[0] = flag;
  sPad.set(rawSig.subarray(0, 32), 1);   // r (32 bytes) → [1..33]
  // sPad[33] = 0x00 (already zero) → s leading pad
  sPad.set(rawSig.subarray(32, 63), 34); // s low 31 bytes → [34..65]
  sPad.set(pubkey, 65);

  return [toB64(rPad), toB64(sPad)];
}

/** True when a wallet error message looks like a short-ECDSA-sig rejection from Sui. */
function _isShortSigError(msg: string): boolean {
  return /expected 64 bytes.*got 63|got 63.*expected 64|signature.*length|invalid signature/i.test(msg);
}

// ─── Execute signed tx via gRPC → JSON-RPC fallback ─────────────────

async function _executeSignedTx(bytesB64: string, signature: string): Promise<{ digest: string; effects?: unknown }> {
  const txBytes = Uint8Array.from(atob(bytesB64), c => c.charCodeAt(0));
  return raceExecuteTransaction(txBytes, [signature]);
}

// ─── Sign & Execute Transaction ──────────────────────────────────────

// dapp-kit-core returns a discriminated union { $kind, Transaction } — normalise to a flat result.
function normalizeTxResult(r: unknown): { digest: string; effects?: unknown } {
  const obj = r as Record<string, unknown>;
  // Nested gRPC-style response
  if (obj.$kind === 'Transaction' && obj.Transaction) {
    const tx = obj.Transaction as Record<string, unknown>;
    return { digest: tx.digest as string, effects: tx.effects };
  }
  // Flat Wallet Standard response
  return { digest: obj.digest as string, effects: obj.effects };
}

export async function signAndExecuteTransaction(transaction: unknown): Promise<{
  digest: string;
  effects?: unknown;
}> {
  const { wallet, account } = currentState;
  if (!wallet || !account) throw new Error('No wallet connected');

  return withBackpackRetry(async () => {
    if (/backpack/i.test(wallet.name)) {
      const r = await dappKit.signAndExecuteTransaction({ transaction } as Parameters<typeof dappKit.signAndExecuteTransaction>[0]);
      return normalizeTxResult(r);
    }

    // WaaP: pass pre-built bytes directly. WaaP SDK 1.2.4's resolveTransactionBytes
    // returns Uint8Array as-is (no re-serialization), so exact bytes reach the iframe.
    // Previously passed unbuilt Transaction so WaaP would rebuild with its v1 SDK,
    // but this causes WaaP to create a v1 SuiClient and call v2 Transaction.build()
    // which can diverge from the original bytes in edge cases. Passing exact bytes
    // is safer: the iframe signs the same bytes we built.
    if (/waap/i.test(wallet.name)) {
      const chain = account.chains.find((c) => c.startsWith('sui:')) ?? 'sui:mainnet';

      if ('sui:signAndExecuteTransaction' in wallet.features) {
        const execFeat = wallet.features['sui:signAndExecuteTransaction'] as {
          signAndExecuteTransaction: (input: { transaction: unknown; account: WalletAccount; chain: string; options?: { showEffects?: boolean } }) => Promise<{ digest: string; effects?: unknown }>;
        };
        // Pass bytes directly — WaaP SDK 1.2.4 resolveTransactionBytes returns
        // Uint8Array as-is, so exact pre-built bytes reach the iframe for signing.
        try {
          const r = await execFeat.signAndExecuteTransaction({
            transaction: transaction instanceof Uint8Array ? augmentBytes(transaction) : transaction,
            account, chain, options: { showEffects: true },
          });
          // WaaP may return empty digest even on success — treat as success
          return { digest: r.digest || '', effects: r.effects };
        } catch (waapErr: unknown) {
          const msg = waapErr instanceof Error ? waapErr.message : String(waapErr);

          // Short-ECDSA-sig fallback: WaaP secp256k1/r1 occasionally drops a
          // leading zero from r or s, producing a 63-byte raw sig. Sui rejects
          // with "expected 64 bytes and got 63". Re-sign in sign-only mode,
          // pad the candidate sigs, execute via our own transport.
          if (_isShortSigError(msg)) {
            console.warn('[.SKI] WaaP short-ECDSA-sig detected — falling back to sign-only + pad + execute.', msg);
            try {
              const signFeat = wallet.features['sui:signTransaction'] as {
                signTransaction: (input: { transaction: unknown; account: WalletAccount; chain: string }) => Promise<{ bytes: string; signature: string }>;
              } | undefined;
              if (!signFeat) throw waapErr;
              const signed = await signFeat.signTransaction({
                transaction: transaction instanceof Uint8Array ? augmentBytes(transaction) : transaction,
                account, chain,
              });
              // Use the bytes WaaP returned (= bytes WaaP actually signed),
              // not the bytes we sent — the iframe may have re-serialized.
              const txBytes = Uint8Array.from(atob(signed.bytes), c => c.charCodeAt(0));
              const candidates = _padShortEcdsaSigCandidates(signed.signature);
              let lastErr: unknown = waapErr;
              for (const sig of candidates) {
                try {
                  return await raceExecuteTransaction(txBytes, [sig]);
                } catch (e) { lastErr = e; }
              }
              throw lastErr;
            } catch (fallbackErr) {
              console.error('[.SKI] WaaP short-sig fallback failed.', fallbackErr);
              throw fallbackErr;
            }
          }

          // Surface WaaP-specific errors with actionable context
          if (msg.includes('Invalid') && msg.includes('signature')) {
            console.error('[.SKI] WaaP signing failed — likely a WaaP server-side session issue.', msg);
            console.error('[.SKI] Try: disconnect wallet, clear WaaP cookies, and reconnect.');
          }
          throw waapErr;
        }
      }

      throw new Error('WaaP transaction failed');
    }

    if (!('sui:signAndExecuteTransaction' in wallet.features)) {
      throw new Error(`${wallet.name} does not support signAndExecuteTransaction`);
    }
    const feat = wallet.features['sui:signAndExecuteTransaction'] as {
      signAndExecuteTransaction: (input: { transaction: unknown; account: WalletAccount; chain: string; options?: { showEffects?: boolean } }) => Promise<{ digest: string; effects?: unknown }>;
    };
    const chain = account.chains.find((c) => c.startsWith('sui:')) ?? 'sui:mainnet';
    return feat.signAndExecuteTransaction({ transaction: augmentBytes(transaction), account, chain, options: { showEffects: true } });
  });
}

/**
 * Sign a transaction WITHOUT executing — returns raw bytes + signature.
 * Useful when we want to execute via our own transport (bypasses WaaP server-side execution bugs).
 */
export async function signTransaction(transaction: unknown): Promise<{ bytes: string; signature: string }> {
  const { wallet, account } = currentState;
  if (!wallet || !account) throw new Error('No wallet connected');

  return withBackpackRetry(async () => {
    if (/backpack/i.test(wallet.name)) {
      return dappKit.signTransaction({ transaction } as Parameters<typeof dappKit.signTransaction>[0]);
    }
    if (!('sui:signTransaction' in wallet.features)) {
      throw new Error(`${wallet.name} does not support signTransaction`);
    }
    const feat = wallet.features['sui:signTransaction'] as {
      signTransaction: (input: { transaction: unknown; account: WalletAccount; chain: string }) => Promise<{ bytes: string; signature: string }>;
    };
    const chain = account.chains.find((c) => c.startsWith('sui:')) ?? 'sui:mainnet';
    return feat.signTransaction({ transaction: augmentBytes(transaction), account, chain });
  });
}

// ─── Deactivate (soft — keeps wallet OAuth session alive) ────────────

/**
 * Clear SKI's active-wallet state WITHOUT calling the wallet's
 * standard:disconnect feature.  Use this when switching AWAY from a wallet
 * you want to keep dormant (e.g. WaaP), so its OAuth session stays intact and
 * re-activation via activateAccount() can skip the OAuth modal entirely.
 *
 * Use the regular disconnect() only for explicit user-initiated sign-out.
 */
export function deactivate(): void {
  if (walletChangeUnsub) { walletChangeUnsub(); walletChangeUnsub = null; }
  // Keep last-wallet so autoReconnect can restore on reload
  setState({
    status: 'disconnected',
    wallet: null,
    account: null,
    address: '',
    walletName: '',
    walletIcon: '',
  });
}

// ─── Activate from cache (no connect() call) ─────────────────────────

/**
 * Directly activate a wallet account that is already known (e.g. from a
 * cached WaaP proof) without triggering the wallet's connect/OAuth flow.
 * Sets up the change-event listener and fires the normal state update so
 * the ski:wallet-connected event fires exactly as if connect() had succeeded.
 */
export function activateAccount(wallet: Wallet, account: WalletAccount): void {
  if (walletChangeUnsub) walletChangeUnsub();
  if ('standard:events' in wallet.features) {
    const eventsFeature = wallet.features['standard:events'] as {
      on: (event: 'change', listener: (e: { accounts: readonly WalletAccount[] }) => void) => () => void;
    };
    walletChangeUnsub = eventsFeature.on('change', (event) => {
      if (event.accounts && currentState.wallet === wallet) {
        const updated = event.accounts[0];
        if (updated) setState({ account: updated, address: updated.address });
      }
    });
  }

  setState({
    status: 'connected',
    wallet,
    account,
    address: account.address,
    walletName: wallet.name,
    walletIcon: wallet.icon || '',
  });

  try {
    localStorage.setItem('ski:last-wallet', wallet.name);
    localStorage.setItem('ski:last-address', account.address);
    if (wallet.icon) cacheWalletIcon(wallet.name, wallet.icon);
  } catch {}
}

// ─── Reconnect (open wallet popup) ───────────────────────────────────

/**
 * Trigger a non-silent wallet connect for the currently-connected wallet.
 * For Backpack this opens the unlock / password popup when the keyring is locked.
 */
export async function reconnectWallet(): Promise<void> {
  const { wallet } = currentState;
  if (!wallet || !('standard:connect' in wallet.features)) return;

  const connectFeature = wallet.features['standard:connect'] as {
    connect: (input?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }>;
  };

  // No silent flag → wallet shows its UI (unlock screen / account picker)
  await connectFeature.connect();
}

// ─── Preload from storage (instant UI before autoReconnect) ──────────

/**
 * Synchronously pre-populate wallet state from localStorage so the first
 * render can show the connected UI without waiting for autoReconnect().
 * Does NOT notify subscribers — this is a silent pre-hydration only.
 * autoReconnect() will overwrite with the real wallet object when ready.
 */
export function preloadStoredWallet(): { address: string; walletName: string } | null {
  try {
    const walletName = localStorage.getItem('ski:last-wallet') || '';
    const address = localStorage.getItem('ski:last-address') || '';
    if (!walletName || !address) return null;
    const walletIcon = localStorage.getItem(`ski:wallet-icon:${walletName}`) || '';
    currentState = { ...currentState, status: 'connecting', address, walletName, walletIcon };
    return { address, walletName };
  } catch {
    return null;
  }
}

// ─── Auto-Reconnect ──────────────────────────────────────────────────

export async function autoReconnect(): Promise<boolean> {
  let savedWallet: string;
  try {
    savedWallet = localStorage.getItem('ski:last-wallet') || '';
  } catch {
    return false;
  }
  if (!savedWallet) return false;

  // Check immediately first
  let match = getSuiWallets().find((w) => w.name === savedWallet);

  // If not found, wait for wallet extensions to register (they inject async)
  if (!match) {
    match = await new Promise<Wallet | undefined>((resolve) => {
      const unsub = walletsApi.on('register', () => {
        const found = getSuiWallets().find((w) => w.name === savedWallet);
        if (found) { unsub(); clearTimeout(timeout); resolve(found); }
      });
      // Give up after 8 seconds (extensions can inject late on a cold load)
      const timeout = setTimeout(() => { unsub(); resolve(undefined); }, 8000);
    });
  }

  if (!match) return false;

  // If we got the WaaP placeholder (no standard:events), wait for real SDK to register
  if (/waap/i.test(match.name) && !('standard:events' in match.features)) {
    const real = await new Promise<Wallet | undefined>((resolve) => {
      const unsub = walletsApi.on('register', () => {
        const found = walletsApi.get().find(
          (w) => /waap/i.test(w.name) && 'standard:events' in w.features,
        );
        if (found) { unsub(); clearTimeout(t); resolve(found); }
      });
      // WaaP registration = 3 s preflight + SDK import; 5 s was too tight and
      // left returning users logged out after a refresh.
      const t = setTimeout(() => { unsub(); resolve(undefined); }, 20000);
    });
    if (!real) return false;
    match = real;
  }

  // Restore WaaP OAuth snapshot for auto-reconnect so signing context is preserved
  if (/waap/i.test(match.name)) {
    try {
      const [{ getDeviceId }, { getWaapProof, restoreWaapOAuth }] = await Promise.all([
        import('./fingerprint.js') as Promise<{ getDeviceId: () => Promise<{ visitorId: string }> }>,
        import('./waap-proof.js') as Promise<{ getWaapProof: (id: string) => Promise<{ oauthSnapshot?: Record<string, string> } | null>; restoreWaapOAuth: (snap: Record<string, string>) => void }>,
      ]);
      const { visitorId } = await getDeviceId();
      const proof = await getWaapProof(visitorId);
      if (proof?.oauthSnapshot) restoreWaapOAuth(proof.oauthSnapshot);
    } catch { /* non-fatal */ }
  }

  // One retry: the wallet iframe may not be ready on the first attempt.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await connect(match, { fromRestore: true });
      return true;
    } catch {
      if (attempt === 0) await new Promise(r => setTimeout(r, 1500));
    }
  }
  return false;
}
