/**
 * WaaP (Wallet as a Protocol) provider registration.
 * Registers WaaP as a default Sui Wallet Standard provider so it
 * appears in the SKI modal without any extra wallet extension.
 *
 * Docs: https://docs.waap.xyz/guides-sui/start
 */

import { initWaaPSui, SILK_METHOD } from '@human.tech/waap-sdk';
import type { SocialProvider, AuthenticationMethod } from '@human.tech/waap-interface-core';
import { registerWallet } from '@wallet-standard/wallet';

export type WaapLoginMethod = 'twitter' | 'google' | 'discord' | 'github' | 'email' | 'phone';
export type WaapProviderTag = 'x' | 'google' | 'discord' | 'github' | 'email' | 'phone';

export interface WaapLoginConfigPlan {
  config: {
    styles: { darkMode: true };
    authenticationMethods: Array<'social' | 'email' | 'phone'>;
    allowedSocials: SocialProvider[];
  };
  /** True only when WaaP is strictly locked to a single method so the resulting account's provider is guaranteed. */
  locked: boolean;
  /** Canonical provider tag to record on connect, or null when the full picker is shown. */
  tag: WaapProviderTag | null;
}

const ALL_AUTH_METHODS: Array<'social' | 'email' | 'phone'> = ['social', 'email', 'phone'];
const ALL_SOCIALS: SocialProvider[] = ['twitter', 'google', 'discord', 'github'];

/**
 * Pure planner for WaaP's runtime `set_custom_config` payload.
 * On Android, single-social `twitter` triggers WaaP's server-side redirect that
 * gets hijacked by the installed X app, so Android X falls back to the full picker
 * (`locked: false, tag: null`) and never guesses the resulting provider.
 */
export function buildWaapLoginConfig(
  method: WaapLoginMethod | 'all',
  isAndroid = false,
): WaapLoginConfigPlan {
  if (method === 'all' || (method === 'twitter' && isAndroid)) {
    return {
      config: {
        styles: { darkMode: true },
        authenticationMethods: [...ALL_AUTH_METHODS],
        allowedSocials: [...ALL_SOCIALS],
      },
      locked: false,
      tag: null,
    };
  }
  if (method === 'email') {
    return {
      config: {
        styles: { darkMode: true },
        authenticationMethods: ['email'],
        allowedSocials: [],
      },
      locked: true,
      tag: 'email',
    };
  }
  if (method === 'phone') {
    return {
      config: {
        styles: { darkMode: true },
        authenticationMethods: ['phone'],
        allowedSocials: [],
      },
      locked: true,
      tag: 'phone',
    };
  }
  return {
    config: {
      styles: { darkMode: true },
      authenticationMethods: ['social'],
      allowedSocials: [method],
    },
    locked: true,
    tag: method === 'twitter' ? 'x' : method,
  };
}

const WAAP_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMjgiIGhlaWdodD0iMTI4Ij48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj48c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjNjM2NmYxIi8+PHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNvbG9yPSIjYTg1NWY3Ii8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+PHJlY3Qgd2lkdGg9IjEyOCIgaGVpZ2h0PSIxMjgiIGZpbGw9InVybCgjZykiIHJ4PSIyNCIvPjxnIHRyYW5zZm9ybT0idHJhbnNsYXRlKDE0LDE0KSBzY2FsZSgxKSI+PHBhdGggZmlsbC1ydWxlPSJldmVub2RkIiBjbGlwLXJ1bGU9ImV2ZW5vZGQiIGQ9Ik02Mi4xOCAwQzY3LjYzIDAgNzEuNjUgMy4xIDc0LjQ4IDcuMDljMi41OCAzLjY0IDQuMzcgOC4yNiA1LjY0IDEyLjc3IDQuNTEgMS4yNiA5LjEzIDMuMDQgMTIuNzcgNS42MiAzLjk5IDIuODMgNy4xIDYuODUgNy4xIDEyLjMgMCA1LjAyLTIuNTUgOS4wNy02Ljg4IDEyLjIgNC4zMyAzLjEzIDYuODggNy4xOCA2Ljg5IDEyLjIgMCA1LjQ1LTMuMSA5LjQ3LTcuMDkgMTIuMy0zLjY0IDIuNTgtOC4yNiA0LjM3LTEyLjc3IDUuNjQtMS4yNiA0LjUyLTMuMDQgOS4xNC01LjYyIDEyLjc4LTIuODMgMy45OS02Ljg1IDcuMS0xMi4zIDcuMS01LjAyIDAtOS4wNy0yLjU1LTEyLjItNi44OC0zLjEzIDQuMzMtNy4xOCA2Ljg4LTEyLjIgNi44OS01LjQ1IDAtOS40Ny0zLjEtMTIuMy03LjA5LTIuNTgtMy42NC00LjM3LTguMjYtNS42NC0xMi43Ny00LjUxLTEuMjYtOS4xMy0zLjA1LTEyLjc3LTUuNjJDMy4xMiA3MS42OSAwIDY3LjY3IDAgNjIuMjJjMC01LjAyIDIuNTUtOS4wNyA2Ljg5LTEyLjJDMi41NiA0Ni44OSAwIDQyLjg0IDAgMzcuODIgMCAzMi4zNyAzLjEgMjguMzUgNy4wOSAyNS41MmMzLjY0LTIuNTggOC4yNi00LjM3IDEyLjc3LTUuNjQgMS4yNi00LjUyIDMuMDQtOS4xNCA1LjYyLTEyLjc4QzI4LjMxIDMuMTEgMzIuMzMgMC4wMSAzNy43OCAwLjAxYzUuMDIgMCA5LjA3IDIuNTUgMTIuMiA2Ljg4QzUzLjExIDIuNTYgNTcuMTYgMCA2Mi4xOCAwem0wIDUuNjJjLTMuMjcgMC02LjMyIDEuODQtOS4wMyA2Ljc2LTEuMzcgMi40OC00Ljk1IDIuNDgtNi4zMiAwLTIuNzItNC45Mi01Ljc4LTYuNzYtOS4wNC02Ljc2LTMuMDEgMC01LjUyIDEuNjMtNy43MiA0LjczLTIuMjMgMy4xNC0zLjg5IDcuNS01LjA0IDEyLjEtLjMzIDEuMjUtMS4zIDIuMjItMi41NCAyLjU1LTQuNiAxLjIxLTguOTUgMi44Ny0xMi4xIDUuMUM3LjI0IDMyLjMgNS42MiAzNC44MSA1LjYyIDM3LjgyYzAgMy4yNyAxLjg0IDYuMzIgNi43NiA5LjA0IDIuNDggMS4zNyAyLjQ4IDQuOTUgMCA2LjMyLTQuOTIgMi43Mi02Ljc2IDUuNzgtNi43NiA5LjA0IDAgMy4wMSAxLjYzIDUuNTIgNC43MyA3LjcyIDMuMTQgMi4yMyA3LjUgMy44OSAxMi4xIDUuMDggMS4xNy4zIDIuMSAxLjE4IDIuNDggMi4zMWwuMDcuMjMuMjMuODZjMS4xOSA0LjI4IDIuNzggOC4yOSA0Ljg3IDExLjI0IDIuMiAzLjEgNC43MSA0LjcyIDcuNzIgNC43MiAzLjI3IDAgNi4zMi0xLjg0IDkuMDQtNi43N2wuMTMtLjIyYzEuNDEtMi4xOCA0LjY0LTIuMTggNi4wNSAwbC4xMy4yMi4yNi40NWMyLjY1IDQuNTggNS42MiA2LjMxIDguNzggNi4zMSAzLjAxIDAgNS41Mi0xLjYzIDcuNzItNC43MiAyLjIzLTMuMTQgMy44OS03LjUgNS4wOC0xMi4xLjMzLTEuMjUgMS4zLTIuMjIgMi41NC0yLjU1IDQuNi0xLjIxIDguOTUtMi44NyAxMi4xLTUuMSAzLjEtMi4yIDQuNzItNC43MSA0LjcyLTcuNzIgMC0zLjI3LTEuODQtNi4zMi02Ljc3LTkuMDQtMi40OC0xLjM3LTIuNDgtNC45NSAwLTYuMzJsLjQ1LS4yNmM0LjU4LTIuNjUgNi4zMS01LjYyIDYuMzEtOC43OCAwLTMuMDEtMS42My01LjUyLTQuNzMtNy43Mi0zLjE0LTIuMjMtNy41LTMuODktMTIuMS01LjA0LTEuMjUtLjMyLTIuMjItMS4zLTIuNTQtMi41NC0xLjIxLTQuNi0yLjg3LTguOTUtNS4xLTEyLjEtMi4yLTMuMS00LjcxLTQuNzItNy43Mi00LjcyeiIgZmlsbD0id2hpdGUiLz48cGF0aCBkPSJNNjIuNjcgNjMuMTVjLjk1LTEuMjMgMi43MS0xLjQ2IDMuOTQtLjUxIDEuMjMuOTUgMS40NiAyLjcxLjUxIDMuOTQtMy4xOSA0LjE1LTguOTggNi45Ni0xNS4xNSA3LjQ4LTYuMjcuNTMtMTMuMjYtMS4yNy0xOC44NS02Ljc5LTEuMS0xLjA5LTEuMTEtMi44Ny0uMDItMy45NyAxLjA5LTEuMSAyLjg3LTEuMTEgMy45Ny0uMDIgNC4yNyA0LjIxIDkuNTcgNS42IDE0LjQzIDUuMTkgNC45Ni0uNDIgOS4xNC0yLjY3IDExLjE3LTUuMzJ6IiBmaWxsPSJ3aGl0ZSIvPjxwYXRoIGQ9Ik0zOS42NiAzMC44NGMxLjQ0IDAgMi41NS43MyAzLjI4IDEuNDguNzIuNzQgMS4yNCAxLjY3IDEuNjIgMi41OS43NiAxLjg1IDEuMTcgNC4yMSAxLjE3IDYuNjcgMCAyLjQ2LS40IDQuODMtMS4xNiA2LjY4LS4zOC45Mi0uOSAxLjg1LTEuNjIgMi41OS0uNzMuNzUtMS44NCAxLjQ4LTMuMjggMS40OC0xLjQ0IDAtMi41NS0uNzItMy4yOC0xLjQ3LS43Mi0uNzQtMS4yNC0xLjY3LTEuNjItMi41OS0uNzYtMS44NS0xLjE3LTQuMjEtMS4xNy02LjY3IDAtMi40Ni40LTQuODMgMS4xNi02LjY4LjM4LS45Mi45LTEuODUgMS42Mi0yLjU5LjczLS43NSAxLjg0LTEuNDggMy4yOC0xLjQ4eiIgZmlsbD0id2hpdGUiLz48cGF0aCBkPSJNNjAuMzMgMzAuODRsLjI3LjAxYzEuMzEuMDggMi4zMy43NiAzLjAxIDEuNDcuNzIuNzQgMS4yNCAxLjY3IDEuNjIgMi41OS43NiAxLjg1IDEuMTcgNC4yMSAxLjE3IDYuNjcgMCAyLjQ2LS40IDQuODMtMS4xNiA2LjY4LS4zOC45Mi0uOSAxLjg1LTEuNjIgMi41OS0uNzMuNzUtMS44NCAxLjQ4LTMuMjggMS40OC0xLjQ0IDAtMi41NS0uNzItMy4yOC0xLjQ3LS43Mi0uNzQtMS4yNC0xLjY3LTEuNjItMi41OS0uNzYtMS44NS0xLjE3LTQuMjEtMS4xNy02LjY3IDAtMi40Ni40LTQuODMgMS4xNi02LjY4LjM4LS45Mi45LTEuODUgMS42Mi0yLjU5LjczLS43NSAxLjg0LTEuNDggMy4yOC0xLjQ4eiIgZmlsbD0id2hpdGUiLz48L2c+PC9zdmc+Cg==' as `data:image/svg+xml;base64,${string}`;

let registered = false;
let waapWallet: ReturnType<typeof initWaaPSui> | null = null;
let currentProvider: SocialProvider | null = null;

/** Get the WaaP wallet instance (null if not registered) */
export function getWaaPWallet() { return waapWallet; }

/** Send a control RPC (`logout` / `set_custom_config`) to the live WaaP iframe with a 3s guard. */
async function sendWaapIframeControl(method: string, params: unknown[] = []): Promise<boolean> {
  if (!waapWallet) return false;
  const internal = waapWallet as unknown as {
    walletMessageManager?: { pingIframe?: () => Promise<unknown> };
    postRequestAndWait?: (req: {
      method: string;
      params?: unknown[];
      interactionRequired?: boolean;
    }) => Promise<unknown>;
  };
  if (!internal.walletMessageManager?.pingIframe || !internal.postRequestAndWait) return false;
  try {
    await Promise.race([
      internal.walletMessageManager.pingIframe().then(() =>
        internal.postRequestAndWait!({ method, params, interactionRequired: false }),
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ]);
    return true;
  } catch (err) {
    console.warn(`[.SKI] WaaP control ${method} failed:`, err);
    return false;
  }
}

/**
 * Sign out of WaaP's `waap.xyz` iframe session (`SILK_METHOD.logout`) ONLY when
 * an active WaaP session actually exists, and wait briefly for WaaP's server-side
 * device-session rotation to settle so an immediate `sui_connect` (especially
 * Email/Phone OTP) never collides with HTTP 409 `DEVICE_SESSION_CONFLICT`.
 */
export async function logoutWaaPSession(force = false): Promise<void> {
  const hasLiveAccounts = Boolean(waapWallet?.accounts && waapWallet.accounts.length > 0);
  if (!force && !hasLiveAccounts) return;
  try { await waapWallet?.disconnect(); } catch {}
  const sent = await sendWaapIframeControl(SILK_METHOD.logout, []);
  if (sent) {
    await new Promise<void>((resolve) => setTimeout(resolve, 350));
  }
}

/**
 * Lock (or restore) the WaaP iframe's allowed login method before calling `connect()`.
 * Returns `{ locked, tag }` — `tag` is non-null ONLY when WaaP is strictly restricted
 * to a single login method so Passki can record the provider accurately.
 */
export async function configureWaaPLoginMethod(
  method: WaapLoginMethod | 'all',
): Promise<{ locked: boolean; tag: WaapProviderTag | null }> {
  const isAndroid = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
  const plan = buildWaapLoginConfig(method, isAndroid);
  const sent = await sendWaapIframeControl(SILK_METHOD.set_custom_config, [plan.config]);
  if (!sent) return { locked: false, tag: null };
  return { locked: plan.locked, tag: plan.tag };
}

/** Return the SocialProvider this page registered WaaP with (null = full list). */
export function getCurrentWaapProvider(): SocialProvider | null { return currentProvider; }

/**
 * Force a fresh WaaP registration. Use after a sign-personal-message timeout
 * — the underlying iframe may have failed to load from waap.xyz, leaving the
 * postMessage channel pointing at the wrong origin. Tearing down and
 * re-registering forces a new iframe load and clears the broken state.
 */
export async function reinitWaaP(providerHint?: SocialProvider): Promise<void> {
  console.log('[.SKI] forcing WaaP re-registration', providerHint ? `(social=${providerHint})` : '');
  // Try to clear any existing WaaP iframes the SDK injected.
  if (typeof document !== 'undefined') {
    document.querySelectorAll('iframe[src*="waap.xyz"], iframe[src*="silk-wallet"]').forEach(el => {
      try { el.remove(); } catch {}
    });
  }
  waapWallet = null;
  registered = false;
  await registerWaaP(providerHint);
}

/**
 * Nuclear reset: clear every WaaP-related client-side state, not just
 * the iframe. Use when WaaP sign-in is stuck with INVALID_DEVICE_SESSION
 * or similar "stale session" errors that a reinit alone can't recover.
 *
 * Nukes:
 *   - localStorage keys matching /waap|silk|wallet.?connect/i
 *   - sessionStorage keys matching the same
 *   - The <origin>-connected marker so dappkit doesn't auto-reconnect
 *   - All injected WaaP iframes
 *   - In-memory registration state so the next register creates a fresh iframe
 *
 * Does NOT clear indexedDB — CryptoKeys for Seal session encryption live
 * there and are orthogonal to WaaP's auth state.
 */
export async function purgeWaaPState(): Promise<void> {
  console.log('[.SKI] nuclear WaaP state reset');
  if (typeof document !== 'undefined') {
    document.querySelectorAll('iframe[src*="waap.xyz"], iframe[src*="silk-wallet"]').forEach(el => {
      try { el.remove(); } catch {}
    });
  }
  if (typeof localStorage !== 'undefined') {
    const keysToDrop: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (/waap|silk|walletconnect|\borigin\b.*connected/i.test(k)) keysToDrop.push(k);
    }
    // Also hit the dappkit "which wallet" marker explicitly so the next
    // connect doesn't try to auto-resume WaaP with a dead session.
    keysToDrop.push(`${location.origin}-connected`);
    keysToDrop.push('dappkit-wallet');
    for (const k of keysToDrop) {
      try { localStorage.removeItem(k); } catch {}
    }
    console.log('[.SKI] purged', keysToDrop.length, 'localStorage keys');
  }
  if (typeof sessionStorage !== 'undefined') {
    const keysToDrop: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (!k) continue;
      if (/waap|silk|walletconnect/i.test(k)) keysToDrop.push(k);
    }
    for (const k of keysToDrop) {
      try { sessionStorage.removeItem(k); } catch {}
    }
  }
  waapWallet = null;
  registered = false;
}

export async function registerWaaP(providerHint?: SocialProvider): Promise<void> {
  if (registered || typeof window === 'undefined') return;
  registered = true;
  console.log('[.SKI] WaaP registration starting…', providerHint ? `social=${providerHint}` : '');

  // Preflight: bail early if WaaP servers are unreachable. Wrapped in a
  // 3-second timeout because the underlying `fetch` has no built-in
  // timeout — if waap.xyz is stalling (slow, partially broken, or
  // reverse-proxy hung), a plain fetch waits forever and leaves
  // registration in limbo: not failed, not succeeded, just never done.
  // When the preflight times out we still try initWaaPSui — the SDK has
  // its own iframe-creation path and might succeed even when the
  // HEAD probe doesn't come back.
  try {
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 3000);
    try {
      await fetch('https://waap.xyz/iframe', {
        method: 'HEAD',
        mode: 'no-cors',
        signal: controller.signal,
      });
      console.log('[.SKI] WaaP preflight ok');
    } finally {
      clearTimeout(abortTimer);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[.SKI] WaaP preflight failed/timed out, attempting registration anyway:', msg);
    // Don't bail — let initWaaPSui try on its own. The preflight is a
    // nice-to-have, not a hard gate. The old code returned early here
    // which meant any transient network hiccup permanently broke WaaP
    // registration for the page.
  }

  try {
    // Always pass the FULL social list. Passing a single entry triggers
    // WaaP's server-side auto-redirect mode which fires the iframe straight
    // at /api/auth/callback/<provider> → x.com/twitter.com OAuth. On Android
    // that redirect chain gets hijacked by installed apps (X / legacy
    // Twitter) and the OAuth state cookie drops, causing an endless login
    // loop. Keeping the in-iframe picker as the first step means the flow
    // stays same-origin until the user taps a provider, dodging the deep-
    // link interception. `providerHint` is retained only for currentProvider
    // bookkeeping and UI pre-selection.
    const authMethods: AuthenticationMethod[] = ['social', 'email', 'phone'];
    const socials: SocialProvider[] = ['twitter', 'google', 'discord', 'github'];
    const wallet = initWaaPSui({
      useStaging: false,
      config: {
        styles: { darkMode: true },
        authenticationMethods: authMethods,
        allowedSocials: socials,
      },
    });
    waapWallet = wallet;
    currentProvider = providerHint ?? null;
    // Notify the SKI modal when the user closes WaaP's overlay (× button)
    // so we can immediately cancel any pending connect() and return to SKI.
    (wallet as unknown as { ui?: { on?: (ev: string, fn: () => void) => void } }).ui?.on?.('hide_modal', () => {
      window.dispatchEvent(new CustomEvent('ski:waap-modal-closed'));
    });
    // Override the built-in icon with our custom branded SVG
    Object.defineProperty(wallet, 'icon', { value: WAAP_ICON, writable: false, enumerable: true, configurable: true });
    registerWallet(wallet as unknown as Parameters<typeof registerWallet>[0]);
    console.log('[.SKI] WaaP wallet registered', providerHint ? `(social=${providerHint})` : '(full picker)');
  } catch (err) {
    registered = false;
    console.warn('[.SKI] WaaP registration failed:', err);
  }
}
