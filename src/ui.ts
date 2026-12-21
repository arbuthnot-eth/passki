/**
 * .SKI UI — Renders the wallet widget matching the production design:
 *
 *  Disconnected:  [ ◆ SKI ] (green logo, connect button)
 *
 *  Connected:     [ 🟣 𝕏  brando.sui  424.4 💧 ]  [ ■ SKI ]
 *                   icons   name       balance       profile
 *
 * Profile button is blue when SuiNS name exists, black otherwise.
 */

// @ts-ignore — bun resolves JSON imports at build time
import { version as SKI_VERSION } from '../package.json';
import { suiPaySettingsGroupHtml, bindSuiPaySettings } from './client/suipay-ui.js';
import { agentVaultSettingsGroupHtml, bindAgentVaultSettings } from './client/agent-vault-ui.js';
import { BRAVE_CREATORS_TIP_PATH } from './brave-creators-tip.js';
import { buildSigninPadHtml, type SigninPadView } from './signin-pad.js';
import { balancePillHtml } from './balance-pill.js';
import { legendIdxForDisplayed } from './legend-select.js';
import { chainTabsFor, effectiveNetworkView } from './chain-tabs.js';
import { cachedPasskiEthName, passkiEthNameAfterLookup } from './client/identity-cache.js';
import {
  BRAVE_PASSKEY_WALLET_NAME,
  IMPORTED_LOCAL_WALLET_NAME,
  canExtractImportedLocalSecret,
  isBravePasskeyPQ,
  nextStormPasskeyName,
  signWithPqPasskey,
  getPqPasskeyAddress,
  signTxWithPqPasskey,
  addPqAliasAccount,
  findPqAliasAccount,
  registerBravePasskeyWallet,
} from './brave-passkey.js';

import {
  subscribe,
  getState,
  getSuiWallets,
  connect,
  disconnect,
  deactivate,
  activateAccount,
  signPersonalMessage,
  signAndExecuteTransaction,
  signTransaction,
  autoReconnect,
  preloadStoredWallet,
  onWalletsChanged,
  type WalletState,
} from './wallet.js';
import { rosterHealth, chainIsRostered, type RosterHealth } from './client/roster-health.js';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { grpcClient, grpcUrl, GQL_URL, raceExecuteTransaction } from './rpc.js';
export { grpcClient };
import {
  getSponsorState,
  isSponsorActive,
  isSponsoredAddress,
  activateSponsor,
  deactivateSponsor,
  subscribeSponsor,
  addSponsoredEntry,
  removeSponsoredEntry,
  getActiveSponsoredList,
  resolveNameToAddress,
} from './sponsor.js';
import { fetchOwnedDomains, buildBurnExpiredDomainTx, buildSubnameTx, buildRegisterSplashNsTx, buildConsolidateToUsdcTx, buildSendTx, buildSelfSwapTx, buildSwapTx, buildTransferNftTx, fetchDomainPriceUsd, checkDomainStatus, buildSetDefaultNsTx, buildSetTargetAddressTx, buildSubnameTxBytes, lookupNftOwner, buildKioskPurchaseTx, buildTradeportPurchaseTx, buildSwapAndPurchaseTx, resolveSuiNSName, fetchTradeportListing, type OwnedDomain, type DomainStatusResult, type TradeportListing } from './suins.js';
import { canAffordMint, standardNamePriceUsd } from './name-price.js';
import { pokeIouSweeper } from './client/iou-sweep.js';
import { isRetiredCoin } from './client/retired-coins.js';
import { buildSuiamiMessage, createSuiamiProof, type SuiamiProof } from './suiami.js';
import { ethToTron } from './client/chains.js';
import {
  scanRelinquishInventory,
  buildRelinquishSweepTx,
  buildClientAliasActionMsg,
  fetchAliasVault,
  type RelinquishInventory,
  type AliasVaultApiRecord,
} from './client/alias-relinquish.js';
import SKI_SVG_TEXT from '../public/assets/ski.svg';
import SUI_DROP_SVG_TEXT from '../public/assets/sui-drop.svg';
import SUI_SKI_QR_SVG_TEXT from '../public/assets/sui-ski-qr.svg';


// ─── Storage helpers (safe localStorage access) ────────────────────
function lsGet(key: string): string | null { try { return localStorage.getItem(key); } catch { return null; } }
function lsSet(key: string, value: string): void { try { localStorage.setItem(key, value); } catch {} }
function lsRemove(key: string): void { try { localStorage.removeItem(key); } catch {} }
function ssGet(key: string): string | null { try { return sessionStorage.getItem(key); } catch { return null; } }
function ssSet(key: string, value: string): void { try { sessionStorage.setItem(key, value); } catch {} }
function ssRemove(key: string): void { try { sessionStorage.removeItem(key); } catch {} }


// ─── Timing config ──────────────────────────────────────────────────
// All debounce/polling/timeout durations in one place.
const TOAST_ANIMATION_MS        = 180;      // toast slide-out before DOM removal
const TOAST_DISMISS_MS          = 12_000;   // auto-dismiss after this long
const ACTION_TOAST_DISMISS_MS   = 10_000;   // retry-action toast dismiss
const COPY_FEEDBACK_MS          = 2_200;    // "Copied" label reset
const COPY_ADDR_FEEDBACK_MS     = 1_800;    // address copy toast
const SWAP_QUOTE_DEBOUNCE_MS    = 500;      // delay before fetching swap quote
const PORTFOLIO_REFRESH_MED_MS  = 2_000;    // medium balance refresh after tx
const PORTFOLIO_REFRESH_LONG_MS = 5_000;    // delayed balance refresh after tx
const TOKEN_PRICE_CACHE_TTL_MS  = 3_600_000; // 1 hour — token price localStorage cache
const TOKEN_PRICE_STALE_MS      = 5 * 60 * 1000; // 5 min — refetch threshold
const OWNED_DOMAINS_CACHE_MS    = 10 * 60 * 1000; // 10 min — nsOwnedDomains refresh
const THUNDER_POLL_MS           = 5_000;    // thunder signal count polling
const NFT_POPOVER_HIDE_MS       = 300;      // delay before hiding NFT popover
const DROPDOWN_DISMISS_MS       = 150;      // @ autocomplete dropdown blur dismiss
const HYDRATING_SAFETY_MS       = 1_500;    // max wait for hydration before proceeding
const LONG_PRESS_MS             = 2_200;    // long-press to open suiscan
const ADDR_RESTORE_MS           = 1_200;    // address restore after DOM update
const MODAL_REOPEN_MS           = 180;      // modal reopen after disconnect

/** Sign a sponsored transaction: user signs, then fetch sponsor sig, submit both.
 *  Falls back to signAndExecuteTransaction for WaaP (signTransaction is broken).
 *  `skipSuinsGate`: pass true for permissionless ops (thunder vault claim/recall)
 *  so zero-SUI recipients without a SuiNS name can still redeem. */
async function signAndExecuteSponsoredTx(txBytes: Uint8Array, skipSuinsGate = false): Promise<{ digest: string }> {
  // WaaP: signTransaction is broken (iframe re-serialization), skip sponsorship
  const ws = getState();
  if (/waap/i.test(ws.walletName || '')) {
    return signAndExecuteTransaction(txBytes);
  }
  // 1. User signs
  const { signature: userSig } = await signTransaction(txBytes);

  // 2. Get sponsor signature from keeper
  const b64 = btoa(String.fromCharCode(...txBytes));
  const res = await fetch('/api/sponsor-gas', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      txBytes: b64,
      // Omit senderAddress to bypass SuiNS ownership check — used for
      // permissionless claim/recall so anyone can redeem without SUI.
      ...(skipSuinsGate ? {} : { senderAddress: getState().address }),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Sponsor signing failed' })) as { error?: string };
    throw new Error(err.error ?? 'Gas sponsorship failed');
  }
  const { sponsorSig } = await res.json() as { sponsorSig: string };

  // 3. Submit with both signatures
  const result = await (grpcClient as unknown as { core: { executeTransaction: (r: { transaction: Uint8Array; signatures: string[] }) => Promise<Record<string, unknown>> } }).core.executeTransaction({
    transaction: txBytes,
    signatures: [userSig, sponsorSig],
  });

  const digest = (result as any)?.digest ?? (result as any)?.Transaction?.digest ?? '';
  return { digest };
}

// ─── Assets ──────────────────────────────────────────────────────────

export const SUI_DROP_URI = `data:image/svg+xml,${encodeURIComponent(SUI_DROP_SVG_TEXT)}`;
const BTC_ICON_SVG = `<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#f7931a" stroke="white" stroke-width="2.5"/><text x="20" y="20" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="22" font-weight="700" fill="white">\u20BF</text></svg>`;
const BTC_ICON_URI = `data:image/svg+xml,${encodeURIComponent(BTC_ICON_SVG)}`;
const SKI_SVG_URI     = `data:image/svg+xml,${encodeURIComponent(SKI_SVG_TEXT)}`;
const SUI_SKI_QR_URI  = `data:image/svg+xml,${encodeURIComponent(SUI_SKI_QR_SVG_TEXT)}`;
const NS_ICON_URI     = 'https://coin-images.coingecko.com/coins/images/40110/small/NS_coin.png';
const WAL_ICON_URI    = 'https://coin-images.coingecko.com/coins/images/54914/small/Walrus_Token_Full_Color_200x200.png';
const AU_ICON_URI     = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAMAAABEpIrGAAABdFBMVEX//////5n//6r/zGb/zHf/3Xf/3Yj/7ojuzGbuu1Xu3Xf/7nfu7pnuu0TdqlXMqlW7mUSqiESqmUTdu2bu3Zn/7pm7iDN3VSJEMxEiIhEiIiIzMyJVVSKZiETdzHfu7rsRERERESJERCKZmVXu7oj//8zMmVVVMyIRIiIiIjMzMzNEMyKId0TuzHfuu2YiESJERDNVVTO7mWb/7qruzIhERERVVUR3ZkSZiFXdzGbdu1UzIiJmRDNmVTNVRDMzM0RVRES7iEQzIhFmVUT/3ZnMu4hEMzO7qlV3VTMiERGqiFXu3YiIZjPMqmZ3ZlVVRCJmRCLdu3e7mVWqmVXdzJm7qogzMxHMmUSZZjOqdzPuu4iIZkS7qneqiDOIZiLdqkRVMxEiEQDuu3eZd0SIdzOZdzPdu0RmRBHMqkTuzFVmVSLMu2Z3ZjPdzIjdu4h3ZiLdqneId1WqmWYREQDdzFURIhH/3WaIiES7qkR3d0Tu3WbMzIjjISF8AAAAAXRSTlMAQObYZgAAAo5JREFUOMt1k/tXEkEcxRdw37YDDoSzFM1SCbHsioYpQ1iN+SDEdYk084GmWBjZw6Kif75ZWBU9eX/Zc773M3f2nO8djhtWIOiJu0GhEd6TIPCi+B9bkmRZDoU8RFFUcfSaLfCSfEvWQDgyBqCiqqIYiA77Mc+/HR9HTHrizt0kA4L3hv2RkBZH2NB9pe4/CAQfXhDCiBSaSGNsZAb2o2zWzI0GA7GkD1i2PWFO6hnDJxiQn5p+LPLWwC/YNmC+7kVkfGDmyeycYhWJHwDjzC89Lc/rfYIBz2ae5+8WIfADXlBdzywUXi6WLn4im18ylwkIewEQrrBh5ZUlVFPGJZEtrWqARRSgBkw2ozVJ4lewPrm0Nq/r5sJaXncAYBEW1CKIAetuPSK8RgaebbwpVdbdxry+EQZgk0sS7S0D0BZcTb9z0wbedndKOA2ho6NdTQOcS7Q9Bjibzf2D+vtDhI+kWgnvE2KiSksjgIN9ALWOm/H9LVszcU4CJfxhAJA+0GyxBX08bluWLUs5fGTXEjhOYApXIgT2gTA1TgjZzeUOgfSJdmBt/CAOoYnpsg80TTxnaRRj3El+niqfuuGtCdcdxw4hMMJxhBx/odNft1EmYyztLH5LfD8tuHXXNc+OIIRe12Q5TClFbJmGgahu6PNlh6YcRAHsLwOyLu6dYWOg869ROWixAG8XnC3L5ISt2hjWZGUFwiL0C91u/yijn8MErnSKxaJ13ig+1FV+UXxpY5RLWpZQPC+lqPKq+ttB2Bdy6oqixKqXtQ4G1G63PdZJbVCacP4sK1Xmx66+SrXb6/WkYjJpKYKgVMXh84NreKUnKYIoilWlGotdf3qe2LXsYF9R7iZFo43G3yuTf1cDfbPrlphDAAAAAElFTkSuQmCC';

// ─── Passki header title — "ℙ𝔸𝕊𝕊𝕂𝕀 ◆ 𝕏𝕐ℤ"
// Unicode Mathematical Double-Struck alphabet (same block as the X logo's
// 𝕏 U+1D54F) renders the wordmark natively on modern platforms without
// a custom font. The `.` slot is our branded SKI diamond SVG, vantablack
// with forced-color-adjust defenses so it survives Windows High Contrast
// and dark-mode extensions. aria-label on the container keeps screen
// readers and SEO sane: they hear "PASSKI.XYZ" (plain ASCII) while
// sighted users see the double-struck wordmark.
const PASSKI_TITLE_HTML = '<span class="ski-title-passki" aria-hidden="true">PASSKI</span><span class="ski-title-diamond" aria-hidden="true"><svg viewBox="0 0 47 47" width="1em" height="1em" style="forced-color-adjust:none;-webkit-forced-color-adjust:none;color-scheme:light"><polygon points="23.5,2.5 44.5,23.5 23.5,44.5 2.5,23.5" fill="#000000" stroke="#ffffff" stroke-width="4" style="forced-color-adjust:none;-webkit-forced-color-adjust:none;fill:#000000!important"/></svg></span><span class="ski-title-xyz" aria-hidden="true">XYZ</span><span class="sr-only">PASSKI.XYZ</span>';

// ─── Social provider icons (inline SVG, ships in the bundle) ─────────
// Used in legend col-4 to replace wallet logos for social-login wallets.

const _fca = `style="forced-color-adjust:none;-webkit-forced-color-adjust:none"`;

/** X (Twitter) — black rounded-square, white X path */
const SOCIAL_ICON_X = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="X"><rect width="38" height="38" rx="8" fill="#000"/><svg x="7" y="7" width="24" height="24" viewBox="0 0 24 24"><path fill="#fff" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-4.714-6.231-5.401 6.231H2.747l7.73-8.835-8.162-10.665h7.555l4.259 5.63 4.115-5.63zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg></svg>`;

/** Google — white rounded-square, four-color G */
const SOCIAL_ICON_GOOGLE = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="Google"><rect width="38" height="38" rx="8" fill="#fff"/><svg x="7" y="7" width="24" height="24" viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg></svg>`;

/** Discord — blurple rounded-square, white Clyde icon */
const SOCIAL_ICON_DISCORD = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="Discord"><rect width="38" height="38" rx="8" fill="#5865F2"/><svg x="4" y="8" width="30" height="22" viewBox="0 0 127.14 96.36"><path fill="#fff" d="M107.7,8.07A105.15,105.15,0,0,0,81.47,0a72.06,72.06,0,0,0-3.36,6.83A97.68,97.68,0,0,0,49,6.83,72.37,72.37,0,0,0,45.64,0,105.89,105.89,0,0,0,19.39,8.09C2.79,32.65-1.71,56.6.54,80.21h0A105.73,105.73,0,0,0,32.71,96.36,77.7,77.7,0,0,0,39.6,85.25a68.42,68.42,0,0,1-10.85-5.18c.91-.66,1.8-1.34,2.66-2a75.57,75.57,0,0,0,64.32,0c.87.71,1.76,1.39,2.66,2a68.68,68.68,0,0,1-10.87,5.19,77,77,0,0,0,6.89,11.1A105.25,105.25,0,0,0,126.6,80.22h0C129.24,52.84,122.09,29.11,107.7,8.07ZM42.45,65.69C36.18,65.69,31,60,31,53s5-12.74,11.43-12.74S54,46,53.89,53,48.84,65.69,42.45,65.69Zm42.24,0C78.41,65.69,73.25,60,73.25,53s5-12.74,11.44-12.74S96.23,46,96.12,53,91.08,65.69,84.69,65.69Z"/></svg></svg>`;

/** Email — dark rounded-square, white envelope */
const SOCIAL_ICON_EMAIL = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="Email"><rect width="38" height="38" rx="8" fill="#1e293b"/><svg x="7" y="10" width="24" height="18" viewBox="0 0 24 18"><rect x="0.75" y="0.75" width="22.5" height="16.5" rx="1.5" fill="none" stroke="#fff" stroke-width="1.5"/><polyline points="0.75,0.75 12,10 23.25,0.75" fill="none" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg></svg>`;

/** GitHub — dark slate rounded-square, white Octocat */
const SOCIAL_ICON_GITHUB = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="GitHub"><rect width="38" height="38" rx="8" fill="#24292e"/><svg x="7" y="7" width="24" height="24" viewBox="0 0 24 24"><path fill="#fff" fill-rule="evenodd" d="M12 .297a12 12 0 00-3.793 23.387c.6.11.82-.26.82-.577v-2.03c-3.338.724-4.042-1.61-4.042-1.61-.546-1.386-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.085 1.838 1.238 1.838 1.238 1.07 1.834 2.807 1.304 3.492.997.108-.776.418-1.305.762-1.605-2.665-.304-5.467-1.333-5.467-5.932 0-1.31.468-2.38 1.236-3.22-.124-.304-.536-1.524.118-3.176 0 0 1.008-.322 3.3 1.23a11.49 11.49 0 016.003 0c2.292-1.552 3.3-1.23 3.3-1.23.654 1.652.242 2.872.118 3.176.77.84 1.235 1.91 1.235 3.22 0 4.61-2.807 5.625-5.48 5.922.43.372.814 1.103.814 2.222v3.293c0 .322.218.694.825.577A12 12 0 0012 .297"/></svg></svg>`;

/** Phone Number — teal rounded-square, crisp classic telephone handset */
const SOCIAL_ICON_PHONE = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="Phone Number"><rect width="38" height="38" rx="8" fill="#0f766e"/><svg x="7" y="7" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg></svg>`;

/** Passkeys / Samsung Pass / Biometrics — deep-indigo rounded-square, crisp passkey key */
const SOCIAL_ICON_PASSKEY = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="Passkey / Samsung Pass"><rect width="38" height="38" rx="8" fill="#1d4ed8"/><svg x="7" y="7" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M10.85 12.15L19 4"/><path d="M18 5l2 2"/><path d="M15 8l2 2"/></svg></svg>`;

/** WalletConnect — official blue rounded-square, white wave mark */
const SOCIAL_ICON_WALLETCONNECT = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="WalletConnect"><rect width="38" height="38" rx="8" fill="#3b99fc"/><svg x="5" y="10" width="28" height="18" viewBox="0 0 300 185"><path fill="#fff" d="M61.44 36.26c48.91-47.88 128.21-47.88 177.12 0l5.89 5.76a6.04 6.04 0 010 8.67l-20.14 19.72a3.16 3.16 0 01-4.43 0l-8.1-7.93c-34.12-33.4-89.44-33.4-123.56 0l-8.68 8.5a3.16 3.16 0 01-4.43 0L54.97 51.26a6.04 6.04 0 010-8.67l6.47-6.33zm218.77 40.76l17.92 17.55a6.04 6.04 0 010 8.67l-80.82 79.13a6.32 6.32 0 01-8.85 0l-57.36-56.16a1.58 1.58 0 00-2.21 0l-57.36 56.16a6.32 6.32 0 01-8.85 0L1.87 103.24a6.04 6.04 0 010-8.67l17.92-17.55a6.32 6.32 0 018.85 0l57.36 56.16a1.58 1.58 0 002.21 0l57.36-56.16a6.32 6.32 0 018.85 0l57.36 56.16a1.58 1.58 0 002.21 0l57.36-56.16a6.32 6.32 0 018.85 0z"/></svg></svg>`;

/** Import Key / Seed — emerald rounded-square, download-into-wallet icon */
const SOCIAL_ICON_IMPORT = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="Import Key or Seed"><rect width="38" height="38" rx="8" fill="#14532d"/><svg x="7" y="7" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#86efac" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2"/></svg></svg>`;

/** Extract Key / Seed — amber rounded-square, export-key arrow icon */
const SOCIAL_ICON_EXTRACT = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" ${_fca} aria-label="Extract Key or Seed"><rect width="38" height="38" rx="8" fill="#451a03"/><svg x="7" y="7" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fbbf24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3"/><path d="M7 8l5-5 5 5"/><path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2"/></svg></svg>`;

/** Map a wallet name to its social provider inline SVG, or null for standard wallets. */
function socialIconSvg(walletName: string): string | null {
  if (/waap/i.test(walletName)) {
    const ws = getState();
    if (ws.address) return waapProviderIcon(ws.address);
    return null;
  }
  if (/google/i.test(walletName)) return SOCIAL_ICON_GOOGLE;
  if (/discord/i.test(walletName)) return SOCIAL_ICON_DISCORD;
  return null;
}

/** Detect which social provider a WaaP account used. Checks label first, then localStorage keys. */
function detectWaapProvider(label: string): 'google' | 'x' | 'email' | 'phone' | 'discord' | 'github' | null {
  // Check label first
  if (label) {
    if (/google/i.test(label) || /@gmail\./i.test(label)) return 'google';
    if (/^@/.test(label.trim()) || /x\.com|twitter/i.test(label)) return 'x';
    if (/discord/i.test(label)) return 'discord';
    if (/github/i.test(label)) return 'github';
    if (/^\+?\d[\d\s()-]{6,}$/.test(label.trim())) return 'phone';
    if (/@/.test(label)) return 'email';
  }
  // Fallback: scan localStorage for OAuth provider clues left by WaaP
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = (localStorage.key(i) || '').toLowerCase();
      if (key.startsWith('ski:')) continue;
      const val = (localStorage.getItem(localStorage.key(i)!) || '').toLowerCase();
      if (key.includes('google') || val.includes('google') || val.includes('accounts.google')) return 'google';
      if (key.includes('twitter') || val.includes('twitter') || val.includes('api.x.com')) return 'x';
      if (key.includes('discord') || val.includes('discord')) return 'discord';
      if (key.includes('github') || val.includes('github')) return 'github';
    }
  } catch {}
  return null;
}

/** Persist the verified WaaP login provider for a given address. */
function storeWaapProvider(address: string, provider: 'google' | 'x' | 'discord' | 'github' | 'email' | 'phone' | null): void {
  if (!provider || !address) return;
  try { localStorage.setItem(`ski:waap-provider:${address}`, provider); } catch {}
}

/** Get a small inline SVG for the WaaP provider badge (14x14) */
function _waapProviderBadgeSvg(address: string | null): string {
  if (!address) return '';
  try {
    const stored = localStorage.getItem(`ski:waap-provider:${address}`);
    if (stored === 'google') return '<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg>';
    if (stored === 'x') return '<svg width="24" height="24" viewBox="0 0 24 24" fill="white"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>';
    if (stored === 'discord') return '<svg width="24" height="24" viewBox="0 0 24 24" fill="#5865F2"><path d="M20.317 4.37a19.791 19.791 0 00-4.885-1.515.074.074 0 00-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 00-5.487 0 12.64 12.64 0 00-.617-1.25.077.077 0 00-.079-.037A19.736 19.736 0 003.677 4.37a.07.07 0 00-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 00.031.057 19.9 19.9 0 005.993 3.03.078.078 0 00.084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 00-.041-.106 13.107 13.107 0 01-1.872-.892.077.077 0 01-.008-.128 10.2 10.2 0 00.372-.292.074.074 0 01.077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 01.078.01c.12.098.246.198.373.292a.077.077 0 01-.006.127 12.299 12.299 0 01-1.873.892.077.077 0 00-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 00.084.028 19.839 19.839 0 006.002-3.03.077.077 0 00.032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 00-.031-.03z"/></svg>';
    if (stored === 'github') return '<svg width="24" height="24" viewBox="0 0 24 24" fill="white"><path fill-rule="evenodd" d="M12 .297a12 12 0 00-3.793 23.387c.6.11.82-.26.82-.577v-2.03c-3.338.724-4.042-1.61-4.042-1.61-.546-1.386-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.085 1.838 1.238 1.838 1.238 1.07 1.834 2.807 1.304 3.492.997.108-.776.418-1.305.762-1.605-2.665-.304-5.467-1.333-5.467-5.932 0-1.31.468-2.38 1.236-3.22-.124-.304-.536-1.524.118-3.176 0 0 1.008-.322 3.3 1.23a11.49 11.49 0 016.003 0c2.292-1.552 3.3-1.23 3.3-1.23.654 1.652.242 2.872.118 3.176.77.84 1.235 1.91 1.235 3.22 0 4.61-2.807 5.625-5.48 5.922.43.372.814 1.103.814 2.222v3.293c0 .322.218.694.825.577A12 12 0 0012 .297"/></svg>';
    if (stored === 'phone') return '<svg width="24" height="24" viewBox="0 0 24 26" fill="none" stroke="white" stroke-width="1.8"><rect x="5" y="2" width="14" height="22" rx="3"/><line x1="10" y1="5.2" x2="14" y2="5.2" stroke-linecap="round"/><circle cx="12" cy="20.2" r="1.2" fill="white" stroke="none"/></svg>';
    if (stored === 'email') return '<svg width="24" height="18" viewBox="0 0 24 18" fill="none" stroke="white" stroke-width="2"><rect x="1" y="1" width="22" height="16" rx="2"/><polyline points="1,1 12,10 23,1"/></svg>';
  } catch {}
  return '';
}

/** Return the social provider icon SVG for a WaaP address, or a neutral Passki diamond mark when unknown. */
function waapProviderIcon(address: string | null): string {
  if (address) {
    try {
      const stored = localStorage.getItem(`ski:waap-provider:${address}`);
      if (stored === 'google') return SOCIAL_ICON_GOOGLE;
      if (stored === 'x') return SOCIAL_ICON_X;
      if (stored === 'discord') return SOCIAL_ICON_DISCORD;
      if (stored === 'github') return SOCIAL_ICON_GITHUB;
      if (stored === 'phone') return SOCIAL_ICON_PHONE;
      if (stored === 'email') return SOCIAL_ICON_EMAIL;
    } catch {}
  }
  // Unknown provider — neutral Passki diamond mark (no WaaP logo, never assume X)
  return `<svg width="30" height="30" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg"><rect width="38" height="38" rx="8" fill="#0f172a"/><polygon points="19,8 30,19 19,30 8,19" fill="none" stroke="#e2e8f0" stroke-width="2.6"/></svg>`;
}

// ─── App-level state (beyond wallet connection) ──────────────────────

export interface AppState {
  sui: number;
  usd: number | null;
  stableUsd: number;
  nsBalance: number;
  suinsName: string;
  /** Free off-chain `.passki.eth` subname owned by this address ($0 gas, no SuiNS required). */
  passkiEthName: string;
  ikaWalletId: string;
  btcAddress: string;
  ethAddress: string;
  solAddress: string;
  solBalance: number;
  /** Native BTC balance for the user's dWallet-derived BTC address. */
  btcBalance: number;
  /** Native ETH balance for the user's dWallet-derived ETH address. */
  ethBalance: number;
  /** USDC (ERC-20 mainnet) balance for the user's dWallet-derived ETH address. */
  ethUsdc: number;
  /** USDT-TRC20 balance for the user's dWallet-derived TRON address. */
  tronUsdt: number;
  skiMenuOpen: boolean;
  copied: boolean;
  splashSponsor: boolean;
}

// Last known totals for this wallet, so the panel matches the (cached) pill on first paint.
// Display only — sends wait for live balances (_balancesLive).
const _cachedTotals: { sui?: number; usd?: number | null; stableUsd?: number } = (() => {
  try {
    const a = getState().address || localStorage.getItem('ski:last-address') || '';
    const raw = a ? localStorage.getItem(`ski:balances:${a}`) : null;
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
})();
/** Which address live balances last arrived for ('' = still showing cached totals). */
let _liveBalancesFor = '';
const _balancesLive = () => !!_liveBalancesFor && _liveBalancesFor === (getState().address || '');

const app: AppState = {
  sui: typeof _cachedTotals.sui === 'number' ? _cachedTotals.sui : 0,
  usd: typeof _cachedTotals.usd === 'number' ? _cachedTotals.usd : null,
  stableUsd: typeof _cachedTotals.stableUsd === 'number' ? _cachedTotals.stableUsd : 0,
  nsBalance: 0,
  suinsName: (() => { try { const a = getState().address || localStorage.getItem('ski:last-address') || ''; return a ? (localStorage.getItem(`ski:suins:${a}`) || '') : ''; } catch { return ''; } })(),
  // Only the connected address's own cached name — never ski:last-address (a previous wallet's name would bleed through).
  passkiEthName: (() => { try { return cachedPasskiEthName(getState().address, localStorage); } catch { return ''; } })(),
  ikaWalletId: (() => { try { const a = getState().address || localStorage.getItem('ski:last-address') || ''; return a ? (localStorage.getItem(`ski:has-ika:${a}`) || '') : ''; } catch { return ''; } })(),
  btcAddress: (() => { try { const a = getState().address || localStorage.getItem('ski:last-address') || ''; if (!a) return ''; const c = localStorage.getItem(`ski:ika-addrs:${a}`); return c ? (JSON.parse(c).btc || '') : ''; } catch { return ''; } })(),
  ethAddress: (() => { try { const a = getState().address || localStorage.getItem('ski:last-address') || ''; if (!a) return ''; const c = localStorage.getItem(`ski:ika-addrs:${a}`); return c ? (JSON.parse(c).eth || '') : ''; } catch { return ''; } })(),
  solAddress: (() => { try { const a = getState().address || localStorage.getItem('ski:last-address') || ''; if (!a) return ''; const c = localStorage.getItem(`ski:ika-addrs:${a}`); return c ? (JSON.parse(c).sol || '') : ''; } catch { return ''; } })(),
  solBalance: 0,
  btcBalance: 0,
  ethBalance: 0,
  ethUsdc: 0,
  tronUsdt: 0,
  skiMenuOpen: (() => { try { return localStorage.getItem('ski:lift') === '1'; } catch { return false; } })(),
  copied: false,
  splashSponsor: false,
};

export function getAppState() { return app; }
export function updateAppState(patch: Partial<AppState>) {
  Object.assign(app, patch);
  render();
}

// ─── DOM ─────────────────────────────────────────────────────────────

const els = {
  widget:    document.getElementById('ski-wallet') || document.getElementById('wallet-widget'),
  profile:   document.getElementById('ski-profile') || document.getElementById('wk-widget'),
  skiDot:    document.getElementById('ski-dot') || document.getElementById('ski-dot-btn'),
  skiBtn:    document.getElementById('ski-btn') || document.getElementById('wallet-ski-btn'),
  skiMenu:   document.getElementById('ski-menu') || document.getElementById('ski-menu-root'),
  modal:     document.getElementById('ski-modal'),
  signStage: document.getElementById('ski-sign'),
};

// ─── Helpers ─────────────────────────────────────────────────────────

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function truncAddr(addr: string): string {
  if (!addr || addr.length <= 16) return addr;
  // First 6 + last 6 meaningful chars (after the 0x prefix when present)
  const head = addr.startsWith('0x') ? 8 : 6;
  return addr.slice(0, head) + '\u2026' + addr.slice(-6);
}

function fmtSui(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 0.01) return '< 0.01';
  if (n < 100) return n.toFixed(2).replace(/\.?0+$/, '');
  if (n < 10_000) return n.toFixed(1);
  if (n < 1_000_000) return (n / 1_000).toFixed(1) + 'k';
  return (n / 1_000_000).toFixed(1) + 'M';
}

function fmtUsd(n: number | null): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '';
  if (n < 0.01) return '< $0.01';
  if (n < 100) return '$' + n.toFixed(2);
  if (n < 10_000) return '$' + n.toFixed(0);
  if (n < 1_000_000) return '$' + (n / 1_000).toFixed(1) + 'k';
  return '$' + (n / 1_000_000).toFixed(1) + 'M';
}

/** 3-decimal HTML for the SKI menu balance — integer part full-size, decimals smaller. */
function fmtMenuBalHtml(n: number | null): string {
  if (n == null || !Number.isFinite(n) || n < 0) return '--';
  let whole: string, frac: string, suffix = '';
  if (n < 1_000) {
    const s = n.toFixed(3);
    const dot = s.indexOf('.');
    whole = s.slice(0, dot); frac = s.slice(dot);
  } else if (n < 1_000_000) {
    const s = (n / 1_000).toFixed(3);
    const dot = s.indexOf('.');
    whole = s.slice(0, dot); frac = s.slice(dot); suffix = 'k';
  } else {
    const s = (n / 1_000_000).toFixed(3);
    const dot = s.indexOf('.');
    whole = s.slice(0, dot); frac = s.slice(dot); suffix = 'M';
  }
  return `<span class="wk-bal-whole">${esc(whole)}</span><span class="wk-bal-decimals">${esc(frac)}${esc(suffix)}</span>`;
}

function fmtStable(n: number): string {
  if (!n || !Number.isFinite(n) || n <= 0) return '';
  if (n < 0.01) return '< $0.01';
  return '$' + n.toFixed(2);
}

// ─── Toast ───────────────────────────────────────────────────────────

let toastSeq = 0;

export function showToast(msg: string, isHtml = false, persistent = false) {
  const text = msg.trim();
  if (!text) return;
  if (isHtml) {
    showCopyableToast(text, text.replace(/<[^>]*>/g, ''), 8000, persistent);
  } else {
    showCopyableToast(text, text, 8000, persistent);
  }
}

const _addrRestoreTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/** Toggle-select an address row: highlight with chain color, deselect others, copy + flash "Copied ✓". */
function toggleAddrRow(el: HTMLElement, fullAddr: string, color: string) {
  const isSelected = el.getAttribute('data-addr-selected') === '1';
  // Deselect all siblings — restore any stuck "Copied ✓" immediately
  const parent = el.parentElement;
  if (parent) {
    parent.querySelectorAll('[data-addr-selected="1"]').forEach(sib => {
      const s = sib as HTMLElement;
      s.style.removeProperty('--addr-sel-bg');
      s.style.removeProperty('--addr-sel-color');
      s.removeAttribute('data-addr-selected');
      // Restore original HTML if it was showing "Copied ✓"
      const orig = s.getAttribute('data-orig-html');
      if (orig) { s.innerHTML = orig; s.removeAttribute('data-orig-html'); }
      const timer = _addrRestoreTimers.get(s);
      if (timer) { clearTimeout(timer); _addrRestoreTimers.delete(s); }
    });
  }
  if (isSelected) return; // was selected → now deselected
  // Select this row
  el.setAttribute('data-addr-selected', '1');
  el.style.setProperty('--addr-sel-bg', `${color}25`);
  el.style.setProperty('--addr-sel-color', color);
  navigator.clipboard.writeText(fullAddr).catch(() => {});
  // Flash "Copied ✓" then restore
  const origHtml = el.getAttribute('data-orig-html') || el.innerHTML;
  el.setAttribute('data-orig-html', origHtml);
  const iconEl = el.querySelector('img, .ski-idle-addr-icon, .ski-idle-addr-icon--inline');
  if (iconEl) {
    el.innerHTML = `${(iconEl as HTMLElement).outerHTML} Copied <span style="color:${color}">\u2713</span>`;
  } else {
    const label = (el.textContent || '').split(' ')[0] || '';
    el.innerHTML = `${label} Copied <span style="color:${color}">\u2713</span>`;
  }
  _addrRestoreTimers.set(el, setTimeout(() => {
    el.innerHTML = origHtml;
    el.removeAttribute('data-orig-html');
    _addrRestoreTimers.delete(el);
  }, ADDR_RESTORE_MS));
}

function showCopyableToast(display: string, fullText: string, durationMs = 8000, persistent = false) {
  const text = display.trim();
  if (!text) return;
  let root = document.getElementById('app-toast-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'app-toast-root';
    root.className = 'app-toast-root';
    document.body.appendChild(root);
  }
  const toast = document.createElement('div');
  const id = 'app-toast-' + ++toastSeq;
  toast.className = 'app-toast app-toast--copyable';
  toast.id = id;
  toast.setAttribute('role', 'status');

  const msgEl = document.createElement('div');
  msgEl.className = 'app-toast-copy-msg';
  msgEl.textContent = text;
  toast.appendChild(msgEl);

  const hint = document.createElement('div');
  hint.className = 'app-toast-copy-hint';
  hint.textContent = persistent ? 'click to dismiss' : 'click to copy';
  toast.appendChild(hint);

  root.appendChild(toast);
  requestAnimationFrame(() => document.getElementById(id)?.classList.add('show'));

  let copied = false;
  let removed = false;
  let revertTimer: ReturnType<typeof setTimeout> | null = null;
  const initialHintText = persistent ? 'click to dismiss' : 'click to copy';
  const remove = () => {
    if (removed) return;
    removed = true;
    if (revertTimer) { clearTimeout(revertTimer); revertTimer = null; }
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), TOAST_ANIMATION_MS);
  };
  const _autoTimer = persistent ? null : setTimeout(remove, 4500);
  const revertToInitial = () => {
    copied = false;
    revertTimer = null;
    hint.textContent = initialHintText;
    hint.style.color = '';
  };
  toast.addEventListener('click', () => {
    if (copied) {
      if (_autoTimer) clearTimeout(_autoTimer);
      if (revertTimer) { clearTimeout(revertTimer); revertTimer = null; }
      remove();
      return;
    }
    copied = true;
    navigator.clipboard.writeText(fullText).catch(() => {});
    hint.textContent = '\u2713 Copied \u2014 click again within 3s to dismiss';
    hint.style.color = '#4ade80';
    revertTimer = setTimeout(revertToInitial, 3000);
  });
}

const SUINS_REG_TYPE = '0xd22b24490e0bae52676651b4f56660a5ff8022a2576e0089f79b3c88d44e08f0::suins_registration::SuinsRegistration';

function _extractNftId(effects: unknown): string {
  if (!effects || typeof effects !== 'object') return '';
  const eff = effects as Record<string, unknown>;
  const created = (eff.created ?? eff.createdObjects ?? []) as Array<Record<string, unknown>>;
  for (const obj of created) {
    const ref = (obj.reference ?? obj) as Record<string, unknown>;
    const id = (ref.objectId ?? ref.objectID ?? obj.objectId ?? '') as string;
    const type = (obj.objectType ?? obj.type ?? ref.objectType ?? '') as string;
    if (id && type.includes('SuinsRegistration')) return id;
    if (id && !type) return id;
  }
  return '';
}

function showMintToast(name: string, digest: string, effects?: unknown) {
  const bare = name.replace(/\.sui$/i, '');
  const nftId = _extractNftId(effects);
  const display = `<span class="app-toast-mint-check">\u2713</span> ${bare} SUIAMI proof generated`;
  const full = [
    `${bare}.sui minted`,
    `Digest: ${digest || '(pending)'}`,
    nftId ? `NFT: ${nftId}` : '',
  ].filter(Boolean).join('\n');

  let root = document.getElementById('app-toast-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'app-toast-root';
    root.className = 'app-toast-root';
    document.body.appendChild(root);
  }
  const toast = document.createElement('div');
  const id = 'app-toast-' + ++toastSeq;
  toast.className = 'app-toast app-toast--copyable';
  toast.id = id;
  toast.setAttribute('role', 'status');

  const msgEl = document.createElement('div');
  msgEl.className = 'app-toast-copy-msg';
  msgEl.innerHTML = display;
  toast.appendChild(msgEl);

  const hint = document.createElement('div');
  hint.className = 'app-toast-copy-hint';
  hint.textContent = 'click to copy';
  toast.appendChild(hint);

  root.appendChild(toast);
  requestAnimationFrame(() => document.getElementById(id)?.classList.add('show'));

  let copied = false;
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), TOAST_ANIMATION_MS);
  };
  let revertTimer: ReturnType<typeof setTimeout> | null = null;
  const revertToInitial = () => {
    copied = false;
    revertTimer = null;
    hint.textContent = 'click to copy';
    hint.style.color = '';
    hint.style.opacity = '';
  };
  toast.addEventListener('click', () => {
    if (copied) {
      if (revertTimer) { clearTimeout(revertTimer); revertTimer = null; }
      remove();
      return;
    }
    copied = true;
    navigator.clipboard.writeText(full).catch(() => {});
    hint.textContent = '\u2713 Copied \u2014 click again within 3s to dismiss';
    hint.style.color = '#4ade80';
    hint.style.opacity = '1';
    revertTimer = setTimeout(revertToInitial, 3000);
  });
}

const BACKPACK_CHROME_URL  = 'https://chromewebstore.google.com/detail/backpack/aflkmfhebedbjioipglgcbcmnbpgliof';
const BACKPACK_IOS_URL     = 'https://apps.apple.com/us/app/backpack-buy-sol-btc-crypto/id6445964121';
const BACKPACK_ANDROID_URL = 'https://play.google.com/store/apps/details?id=app.backpack.mobile';

function getBackpackSmartUrl(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return BACKPACK_IOS_URL;
  if (/Android/i.test(ua)) return BACKPACK_ANDROID_URL;
  return BACKPACK_CHROME_URL;
}

export function showBackpackLockedToast() {
  const walletIcon = getState().walletIcon;
  const smartUrl = getBackpackSmartUrl();

  let root = document.getElementById('app-toast-root-top');
  if (!root) {
    root = document.createElement('div');
    root.id = 'app-toast-root-top';
    root.className = 'app-toast-root app-toast-root--top';
    document.body.appendChild(root);
  }

  const toast = document.createElement('div');
  const id = 'app-toast-' + ++toastSeq;
  toast.className = 'app-toast app-toast--action app-toast--backpack';
  toast.id = id;
  toast.setAttribute('role', 'status');

  // Logo — smart-routes to the right store for this device
  if (walletIcon) {
    const link = document.createElement('a');
    link.href = smartUrl;
    link.target = '_blank';
    link.rel = 'noopener';
    link.className = 'app-toast-wallet-icon-link';
    link.title = 'Get Backpack';
    link.addEventListener('click', (e) => e.stopPropagation());
    const img = document.createElement('img');
    img.className = 'app-toast-wallet-icon';
    img.src = walletIcon;
    img.alt = 'Backpack';
    img.width = 47;
    img.height = 47;
    link.appendChild(img);
    toast.appendChild(link);
  }

  // Body: message + store links
  const body = document.createElement('div');
  body.className = 'app-toast-backpack-body';
  const msg = document.createElement('span');
  msg.textContent = 'Lockin to Backpack app or extension';
  body.appendChild(msg);
  const storeLinks = document.createElement('div');
  storeLinks.className = 'app-toast-store-links';
  const stores = [
    { label: 'Chrome', url: BACKPACK_CHROME_URL },
    { label: 'App Store', url: BACKPACK_IOS_URL },
    { label: 'Google Play', url: BACKPACK_ANDROID_URL },
  ];
  stores.forEach(({ label, url }) => {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.className = 'app-toast-store-link';
    a.textContent = label;
    a.addEventListener('click', (e) => e.stopPropagation());
    storeLinks.appendChild(a);
  });
  body.appendChild(storeLinks);
  toast.appendChild(body);

  root.appendChild(toast);
  requestAnimationFrame(() => document.getElementById(id)?.classList.add('show'));
  const remove = () => { toast.classList.remove('show'); setTimeout(() => toast.remove(), TOAST_ANIMATION_MS); };
  setTimeout(remove, TOAST_DISMISS_MS);
  toast.addEventListener('click', remove);
}

export function showToastWithRetry(msg: string, retryLabel: string, retryFn: () => void) {
  const text = msg.trim();
  if (!text) return;
  let root = document.getElementById('app-toast-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'app-toast-root';
    root.className = 'app-toast-root';
    document.body.appendChild(root);
  }
  const toast = document.createElement('div');
  const id = 'app-toast-' + ++toastSeq;
  toast.className = 'app-toast app-toast--action';
  toast.id = id;
  toast.setAttribute('role', 'status');
  const textSpan = document.createElement('span');
  textSpan.textContent = text;
  toast.appendChild(textSpan);
  const btn = document.createElement('button');
  btn.className = 'app-toast-retry';
  btn.textContent = retryLabel;
  toast.appendChild(btn);
  root.appendChild(toast);
  requestAnimationFrame(() => document.getElementById(id)?.classList.add('show'));
  const remove = () => { toast.classList.remove('show'); setTimeout(() => toast.remove(), TOAST_ANIMATION_MS); };
  btn.addEventListener('click', (e) => { e.stopPropagation(); remove(); retryFn(); });
  setTimeout(remove, ACTION_TOAST_DISMISS_MS); // longer window for action toasts
  toast.addEventListener('click', remove);
}

// ─── SKI SVG dot variant ─────────────────────────────────────────────

let _skiSvgText: string | null = SKI_SVG_TEXT;

type SkiDotVariant = 'green-circle' | 'blue-square' | 'black-diamond' | 'red-hexagon' | 'orange-triangle';

/**
 * Generic SVG string builder. Renames all internal IDs to `{idPrefix}-*` so
 * multiple instances of the same SVG can coexist in the DOM without conflicts.
 * Pre-applies dot variant and lift visibility via string substitution so the
 * rendered SVG is correct on frame 0 — no post-render DOM swap needed.
 */
function _buildSkiSvg(
  svgId: string,
  cssClass: string,
  idPrefix: string,
  variant: SkiDotVariant,
  showLift: boolean,
): string {
  if (!_skiSvgText) return '';

  let s = _skiSvgText
    .replace('<svg ', `<svg id="${svgId}" class="${cssClass}" `)
    // First black path is the SKI shadow silhouette — tag it so consumers
    // can hide it when overlaying a live balance (otherwise the dark SKI
    // letter shapes ghost through the overlaid number).
    .replace('<path fill="#010101" opacity="1.000000" stroke="none"', `<path id="${idPrefix}-shadow" fill="#010101" opacity="1.000000" stroke="none"`)
    .replace('id="ski-lift"',       showLift ? `id="${idPrefix}-lift"` : `id="${idPrefix}-lift" style="display:none"`)
    .replace('id="ski-text"',       `id="${idPrefix}-text"`)
    .replace('id="ski-dot-outer"',  `id="${idPrefix}-dot-outer"`)
    .replace('id="ski-dot-inner"',  `id="${idPrefix}-dot-inner"`)
    .replace('id="ski-dot-circle"', `id="${idPrefix}-dot-circle"`)
    .replace('id="ski-dot-square"', `id="${idPrefix}-dot-square"`);

  // Crop to the bottom half of the SVG (the lift/slope lives in the top half)
  if (!showLift) {
    s = s.replace('viewBox="0 0 1214 847"', 'viewBox="0 460 1214 387"');
  }

  if (variant === 'green-circle') {
    s = s
      .replace(`id="${idPrefix}-dot-outer" fill="#FFFFFF"`,
        `id="${idPrefix}-dot-outer" style="display:none" fill="#FFFFFF"`)
      .replace(`id="${idPrefix}-dot-inner" fill="#010101" opacity="1.000000" stroke="none"`,
        `id="${idPrefix}-dot-inner" style="display:none" fill="#010101" opacity="1.000000" stroke="none"`)
      .replace(`id="${idPrefix}-dot-circle"`, `id="${idPrefix}-dot-circle" fill="#22c55e"`)
      .replace(new RegExp(`(<circle id="${idPrefix}-dot-circle"[^>]*?) style="display:none"(/>)`), '$1$2');
  } else if (variant === 'blue-square') {
    s = s
      .replace(`id="${idPrefix}-dot-outer" fill="#FFFFFF"`,
        `id="${idPrefix}-dot-outer" style="display:none" fill="#FFFFFF"`)
      .replace(`id="${idPrefix}-dot-inner" fill="#010101" opacity="1.000000" stroke="none"`,
        `id="${idPrefix}-dot-inner" style="display:none" fill="#010101" opacity="1.000000" stroke="none"`)
      .replace(`id="${idPrefix}-dot-square"`, `id="${idPrefix}-dot-square" fill="#4da2ff"`)
      .replace(new RegExp(`(<rect id="${idPrefix}-dot-square"[^>]*?) style="display:none"(/>)`), '$1$2');
  }
  // black-diamond: outer/inner visible by default in source; circle/square already hidden
  return s;
}

// Modal SVG — uses 'ski' prefix so IDs match what updateSkiDot() looks up
function getInlineSkiSvg(): string {
  const ws = getState();
  let variant: SkiDotVariant;
  let dotOverlay = '';

  if (balView === 'sui') {
    variant = 'blue-square';
  } else {
    variant = 'green-circle';
    dotOverlay = `<text x="184" y="658" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="200" font-weight="700" fill="white" pointer-events="none">$</text>`;
  }

  let svg = _buildSkiSvg('ski-modal-svg', 'ski-modal-logo', 'ski', variant, _skiLiftVisible);
  if (!svg) {
    return `<a href="https://passki.xyz" target="_blank" rel="noopener" id="ski-modal-brand-link" class="ski-modal-brand-link">
      <img src="${SKI_SVG_URI}" class="ski-modal-logo" id="ski-modal-svg-fallback">
    </a>`;
  }

  let extraOverlay = '';
  const _showSui = activeDetailAddr ? activeDetailSui : app.sui;
  const _showUsd = activeDetailAddr ? activeDetailUsd : app.usd;
  if (activeDetailAddr || (ws.address && app.suinsName)) {
    // Hide SKI letter paths AND the dark letter-shadow path beneath them so
    // the balance number sits on a clean background instead of ghosting
    // over the original "SKI" silhouette.
    svg = svg.replace('id="ski-text"', 'id="ski-text" style="display:none"');
    svg = svg.replace('id="ski-shadow"', 'id="ski-shadow" style="display:none"');
    const rawBal = balView === 'usd'
      ? ((fmtUsd(_showUsd) || '').replace(/^\$/, '') || '--')
      : fmtSui(_showSui);
    // Push the number further right so the $-circle doesn't clip the whole-dollars digit
    const balX = 360;
    const balW = 1180 - balX;
    // Size the WHOLE-dollar digits to fill the available width; cents render smaller + green
    const dotIdx = rawBal.indexOf('.');
    const wholeStr = dotIdx >= 0 ? rawBal.slice(0, dotIdx) : rawBal;
    const decStr = dotIdx >= 0 ? rawBal.slice(dotIdx) : '';
    // Estimate full visual width as whole@fontSize + dec@0.55*fontSize; solve for fontSize
    const wholeUnits = wholeStr.length * 0.52;
    const decUnits = decStr.length * 0.52 * 0.55;
    const fontSize = Math.max(200, Math.min(380, Math.floor(balW / Math.max(0.5, wholeUnits + decUnits))));
    const decFont = Math.round(fontSize * 0.55);
    const textY = Math.min(672, 840 - Math.round(fontSize / 2));
    const decTspan = decStr
      ? `<tspan font-size="${decFont}" fill="#22c55e" stroke="#22c55e">${esc(decStr)}</tspan>`
      : '';
    extraOverlay = `<defs><filter id="ski-bal-glow" x="-15%" y="-15%" width="130%" height="130%"><feGaussianBlur stdDeviation="10" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs><text x="${balX}" y="${textY}" text-anchor="start" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="${fontSize}" font-weight="800" fill="white" stroke="white" stroke-width="6" paint-order="stroke fill" filter="url(#ski-bal-glow)" pointer-events="none">${esc(wholeStr)}${decTspan}</text>`;
  }

  const overlays = dotOverlay + extraOverlay;
  if (overlays) svg = svg.replace('</svg>', overlays + '</svg>');
  return `<a href="https://passki.xyz" target="_blank" rel="noopener" id="ski-modal-brand-link" class="ski-modal-brand-link">${svg}</a>`;
}

// Pill button SVG — 'ski-pill' prefix, lift always hidden
function getPillSkiSvg(variant: SkiDotVariant): string {
  return _buildSkiSvg('ski-pill-svg', 'wk-pill-ski-logo', 'ski-pill', variant, false);
}

// SKI button SVG — 'ski-btn' prefix, lift always hidden
function getSkiBtnSvg(variant: SkiDotVariant): string {
  return _buildSkiSvg('ski-btn-svg', 'wk-ski-btn-logo', 'ski-btn', variant, false);
}

let _skiLiftVisible = true;

export function setSkiLift(show: boolean) {
  _skiLiftVisible = show;
  const fin = document.getElementById('ski-lift') as SVGElement | null;
  if (fin) fin.style.display = show ? '' : 'none';
}

// ─── Dynamic favicon ─────────────────────────────────────────────────

let _faviconVariant: SkiDotVariant | null = null;
let _diamondPng: string | null = null;

/** Render the black diamond shape to a canvas and return a PNG data URL.
 *  Cached after first call. Phantom ignores SVG favicons and caches hosted
 *  PNGs aggressively — a data-URL PNG bypasses both problems. */
function buildDiamondPng(): string {
  if (_diamondPng) return _diamondPng;
  const size = 192;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const half = size / 2;
  ctx.fillStyle = '#1a1a2e';
  ctx.beginPath();
  ctx.moveTo(half, 8);
  ctx.lineTo(size - 8, half);
  ctx.lineTo(half, size - 8);
  ctx.lineTo(8, half);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 10;
  ctx.stroke();
  _diamondPng = canvas.toDataURL('image/png');
  return _diamondPng;
}

const SUI_DROP_PATH = `M240.057 159.914C255.698 179.553 265.052 204.39 265.052 231.407C265.052 258.424 255.414 284.019 239.362 303.768L237.971 305.475L237.608 303.31C237.292 301.477 236.929 299.613 236.502 297.749C228.46 262.421 202.265 232.134 159.148 207.597C130.029 191.071 113.361 171.195 108.985 148.586C106.157 133.972 108.258 119.294 112.318 106.717C116.379 94.1569 122.414 83.6187 127.549 77.2831L144.328 56.7754C147.267 53.1731 152.781 53.1731 155.719 56.7754L240.073 159.914H240.057ZM266.584 139.422L154.155 1.96703C152.007 -0.655678 147.993 -0.655678 145.845 1.96703L33.4316 139.422L33.0683 139.881C12.3868 165.555 0 198.181 0 233.698C0 316.408 67.1635 383.461 150 383.461C232.837 383.461 300 316.408 300 233.698C300 198.181 287.613 165.555 266.932 139.896L266.568 139.438L266.584 139.422ZM60.3381 159.472L70.3866 147.164L70.6868 149.439C70.9237 151.24 71.2239 153.041 71.5715 154.858C78.0809 189.001 101.322 217.456 140.173 239.496C173.952 258.724 193.622 280.828 199.278 305.064C201.648 315.176 202.059 325.129 201.032 333.835L200.969 334.372L200.479 334.609C185.233 342.05 168.09 346.237 149.984 346.237C86.4546 346.237 34.9484 294.826 34.9484 231.391C34.9484 204.153 44.4439 179.142 60.3065 159.44L60.3381 159.472Z`;

function updateFavicon(variant: SkiDotVariant) {
  if (variant === _faviconVariant) return;
  _faviconVariant = variant;

  let shape: string;
  if (variant === 'green-circle') {
    shape = `<circle cx="50" cy="50" r="38" fill="#22c55e" stroke="white" stroke-width="10"/>`;
  } else if (variant === 'blue-square') {
    shape = `<rect x="6" y="6" width="88" height="88" rx="18" fill="#4da2ff" stroke="white" stroke-width="8"/><g transform="translate(24,16) scale(0.175)" fill="white"><path fill-rule="evenodd" clip-rule="evenodd" d="${SUI_DROP_PATH}"/></g>`;
  } else {
    shape = `<polygon points="50,6 94,50 50,94 6,50" fill="#000000" stroke="white" stroke-width="10"/>`;
  }
  const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${shape}</svg>`;
  const url = 'data:image/svg+xml,' + encodeURIComponent(svgStr);
  const link = document.getElementById('ski-favicon') as HTMLLinkElement | null;
  if (link) { link.type = 'image/svg+xml'; link.href = url; }
}

window.addEventListener('ski:pre-sign', (e) => {
  const variant = (e as CustomEvent).detail?.variant as SkiDotVariant | undefined;
  if (variant) {
    _faviconVariant = null; // force update even if variant hasn't changed
    updateFavicon(variant);
  }
  // For wallets that read link tags at sign time (not just at page load),
  // ensure apple-touch-icon is the diamond PNG data URL to bypass any cache.
  const pngUrl = buildDiamondPng();
  if (pngUrl) {
    const touch = document.querySelector('link[rel="apple-touch-icon"]') as HTMLLinkElement | null;
    if (touch) touch.href = pngUrl;
  }
});

function updateSkiDot(variant: SkiDotVariant, suinsName?: string) {
  // In USD mode, a connected-with-SuiNS user still shows the green circle
  if (variant === 'blue-square' && balView === 'usd') variant = 'green-circle';

  const outer  = document.getElementById('ski-dot-outer')  as SVGElement | null;
  const inner  = document.getElementById('ski-dot-inner')  as SVGElement | null;
  const circle = document.getElementById('ski-dot-circle') as SVGElement | null;
  const square = document.getElementById('ski-dot-square') as SVGElement | null;
  const link   = document.getElementById('ski-modal-brand-link') as HTMLAnchorElement | null;
  const fin    = document.getElementById('ski-lift')         as SVGElement | null;

  if (outer)  outer.style.display  = variant === 'black-diamond' ? '' : 'none';
  if (inner)  inner.style.display  = variant === 'black-diamond' ? '' : 'none';
  if (circle) circle.style.display = variant === 'green-circle'  ? '' : 'none';
  if (square) square.style.display = variant === 'blue-square'   ? '' : 'none';

  if (circle && variant === 'green-circle') circle.setAttribute('fill', '#22c55e');
  if (square && variant === 'blue-square')  square.setAttribute('fill', '#4da2ff');

  if (fin) fin.style.display = _skiLiftVisible ? '' : 'none';

  if (link) {
    link.href = suinsName
      ? `https://passki.xyz/u/${encodeURIComponent(suinsName.replace(/\.sui$/, ''))}`
      : 'https://passki.xyz';
  }

  const titleEl = document.querySelector('.ski-modal-title') as HTMLElement | null;
  if (titleEl) titleEl.innerHTML = PASSKI_TITLE_HTML;
}

// ─── Hydration guard (suppress disconnected flash on reload) ─────────

let _hydrating = false;

// ─── Wallet Modal ────────────────────────────────────────────────────

let modalOpen = (() => {
  try {
    const lift = localStorage.getItem('ski:lift');
    if (lift === '2') return true;
    // Open the Passki screen by default for fresh / logged-out visitors
    // unless they explicitly closed it (`ski:lift === '0'`).
    const hasSession = Boolean(localStorage.getItem('ski:last-wallet'));
    if (!hasSession && lift !== '0') return true;
    return false;
  } catch {
    return true;
  }
})();
let headerCyclerUnmount: (() => void) | null = null;
const suinsCache: Record<string, string> = {}; // address -> name
// Active detail slot: tracks which address + balance is shown in the modal detail
let activeDetailAddr = ''; // currently shown addr in detail slot
let activeDetailSui = 0; // SUI balance of that addr
let activeDetailUsd: number | null = null; // USD balance of that addr
interface DetailMultiBalEntry {
  totalUsd: number;
  stablesUsd: number;
  ensName: string | null;
  chainCount: number;
  tooltip: string;
  ts: number;
}
const _detailMultiBalCache = new Map<string, DetailMultiBalEntry>();

function _buildMultiBalTooltip(j: {
  ensName?: string | null;
  stablesUsd?: number;
  chains?: Record<string, { totalUsd?: number } | undefined>;
}): string {
  const parts: string[] = [];
  if (j.ensName) parts.push(j.ensName);
  for (const [k, label] of [['sui', 'SUI'], ['eth', 'ETH'], ['base', 'Base'], ['sol', 'SOL'], ['btc', 'BTC']] as const) {
    const c = j.chains?.[k];
    if (c && typeof c.totalUsd === 'number' && c.totalUsd > 0) {
      parts.push(`${label} $${c.totalUsd.toFixed(2)}`);
    }
  }
  if (typeof j.stablesUsd === 'number' && j.stablesUsd > 0) {
    parts.push(`Stables $${j.stablesUsd.toFixed(2)}`);
  }
  return parts.join(' \u00b7 ') || 'Total across SUI, ETH, Base, SOL & BTC';
}

function _formatDetailMultiBalHtml(entry: DetailMultiBalEntry): string {
  return balancePillHtml(entry.totalUsd, entry.tooltip);
}

// Per-element generation counter — ensures async DOM updates from showKeyDetail don't
// stomp each other when multiple detail elements (legend top + right pane) are live.
const elementGenerations = new WeakMap<HTMLElement, number>();

/** Format milliseconds remaining as "Xd", "Xh", or "< 1h". */
function fmtTimeLeft(expiresAt: string): string {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return 'expired';
  const days = Math.floor(ms / 86_400_000);
  if (days > 0) return `${days}d`;
  const hrs = Math.floor(ms / 3_600_000);
  return hrs > 0 ? `${hrs}h` : '< 1h';
}

// One-time QR cache clear — old white-bg SVGs cached under ski:qr:*
try {
  if (!localStorage.getItem('ski:qr:v8')) {
    const keys = Object.keys(localStorage).filter(k => k.startsWith('ski:qr:'));
    keys.forEach(k => localStorage.removeItem(k));
    localStorage.setItem('ski:qr:v8', '1');
  }
} catch {}

/** Generate (or return cached) QR SVG for a URL. Stored in localStorage. */
async function getQrSvg(url: string, color?: string, light = '#ffffff'): Promise<string> {
  const dark = color ?? '#60a5fa';
  const key = light === '#ffffff' ? `ski:qr:${dark}:${url}` : `ski:qr:${dark}:${light}:${url}`;
  try { const cached = localStorage.getItem(key); if (cached) return cached; } catch {}
  const mod = await import('qrcode');
  const QRCode = (mod as unknown as { default: typeof mod }).default ?? mod;
  const svg = await (QRCode as { toString: (url: string, opts: object) => Promise<string> })
    .toString(url, { type: 'svg', margin: 1, color: { dark, light }, errorCorrectionLevel: 'M' });
  try { localStorage.setItem(key, svg); } catch {}
  return svg;
}

/** Generate a QR SVG for a Sui address with a center logo. Uses 'H' error correction to tolerate the overlay.
 *  mode='sui' → blue QR + Sui drop; mode='usd' → green QR + $ sign; mode='bw' → white QR + diamond */
async function _getAddrQrSvg(addr: string, mode: 'sui' | 'usd' | 'bw' | 'btc' | 'sol' | 'eth' | 'tron' = 'sui', bg = '#ffffff'): Promise<string> {
  const dark = mode === 'btc' ? '#f7931a' : mode === 'sol' ? '#9945FF' : mode === 'usd' ? '#4ade80' : mode === 'bw' ? '#ffffff' : mode === 'eth' ? '#627eea' : mode === 'tron' ? '#FF0013' : '#60a5fa';
  // Solana QR uses purple modules (#9945FF) with the gradient logo in center
  const key = bg === '#ffffff' ? `ski:qr:addr:${mode}:${addr}` : `ski:qr:addr:${mode}:${bg}:${addr}`;
  try { const cached = localStorage.getItem(key); if (cached) return cached; } catch {}
  const mod = await import('qrcode');
  const QRCode = (mod as unknown as { default: typeof mod }).default ?? mod;
  let svg: string = await (QRCode as { toString: (url: string, opts: object) => Promise<string> })
    .toString(addr, { type: 'svg', margin: 1, color: { dark, light: bg }, errorCorrectionLevel: 'H' });
  const vbMatch = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  if (vbMatch) {
    const vw = Number(vbMatch[1]), vh = Number(vbMatch[2]);
    const logoSize = Math.round(vw * 0.22);
    const cx = vw / 2, cy = vh / 2;
    const r = logoSize / 2;
    let logoSvg: string;
    const br = r * 1.15; // slightly bigger logo for presence
    if (mode === 'usd') {
      const fill = '#22c55e';
      logoSvg = `<circle cx="${cx}" cy="${cy}" r="${br + 1}" fill="white"/><circle cx="${cx}" cy="${cy}" r="${br}" fill="${fill}"/><text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="${br * 1.3}" font-weight="700" fill="white">$</text>`;
    } else if (mode === 'btc') {
      const fill = '#f7931a';
      logoSvg = `<circle cx="${cx}" cy="${cy}" r="${br + 1}" fill="white"/><circle cx="${cx}" cy="${cy}" r="${br}" fill="${fill}"/><text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="${br * 1.3}" font-weight="700" fill="white">\u20BF</text>`;
    } else if (mode === 'sol') {
      // Solana official gradient #00FFA3 → #DC1FFF with real parallelogram paths
      const s = br * 2;
      const ox = cx - br;
      const oy = cy - br;
      logoSvg = `<defs><linearGradient id="qr-sol-g" x1="0.59" y1="0.18" x2="0.29" y2="0.74" gradientUnits="objectBoundingBox"><stop stop-color="#00FFA3"/><stop offset="1" stop-color="#DC1FFF"/></linearGradient></defs><circle cx="${cx}" cy="${cy}" r="${br + 1}" fill="#0B1022"/><g transform="translate(${ox},${oy}) scale(${s / 48})"><path d="M32.437 21.745a.47.47 0 00-.577-.245H11.909c-.364 0-.546.45-.289.714l3.943 4.041a.47.47 0 00.577.245H36.091c.364 0 .546-.451.289-.714l-3.943-4.041z" fill="url(#qr-sol-g)"/><path d="M15.563 29.268a.47.47 0 01.576-.244h19.952c.364 0 .546.449.289.711l-3.943 4.022a.47.47 0 01-.576.243H11.909c-.364 0-.546-.449-.289-.711l3.943-4.021z" fill="url(#qr-sol-g)"/><path d="M15.563 14.244A.47.47 0 0116.139 14h19.952c.364 0 .546.449.289.711l-3.943 4.021a.47.47 0 01-.576.244H11.909c-.364 0-.546-.449-.289-.711l3.943-4.021z" fill="url(#qr-sol-g)"/></g>`;
    } else if (mode === 'eth') {
      const fill = '#627eea';
      logoSvg = `<circle cx="${cx}" cy="${cy}" r="${br + 1}" fill="white"/><circle cx="${cx}" cy="${cy}" r="${br}" fill="${fill}"/><text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="${br * 1.5}" font-weight="700" fill="white">\u039E</text>`;
    } else if (mode === 'tron') {
      // Actual TRON triangle logo paths (viewBox ~512). Scale to fit br*2 diameter.
      const fill = '#FF0013';
      const s = (br * 2 * 0.62) / 512;
      const ox = cx - (512 * s) / 2;
      const oy = cy - (512 * s) / 2;
      logoSvg = `<circle cx="${cx}" cy="${cy}" r="${br + 1}" fill="white"/><circle cx="${cx}" cy="${cy}" r="${br}" fill="${fill}"/><g transform="translate(${ox},${oy}) scale(${s})" fill="white"><path d="M378.8 0H4.5L167.1 340.7 505 121.1 378.8 0zM182.7 261.8L71.1 44.4h270.5L182.7 261.8zM204.1 294.5L454.4 147l-112.7 344.4L204.1 294.5z"/></g>`;
    } else if (mode === 'bw') {
      const d = br * 0.75;
      logoSvg = `<circle cx="${cx}" cy="${cy}" r="${br + 1}" fill="white"/><polygon points="${cx},${cy - d} ${cx + d},${cy} ${cx},${cy + d} ${cx - d},${cy}" fill="#1a1a2e" stroke="white" stroke-width="${d * 0.2}"/>`;
    } else {
      // SUI mode — Sui drop centered on the disc (path viewBox 300x384).
      const pathW = 300, pathH = 384;
      const scale = (br * 2 * 0.62) / pathH;
      const ox = cx - (pathW * scale) / 2;
      const oy = cy - (pathH * scale) / 2;
      logoSvg = `<circle cx="${cx}" cy="${cy}" r="${br + 1}" fill="white"/><circle cx="${cx}" cy="${cy}" r="${br}" fill="#4da2ff"/><g transform="translate(${ox},${oy}) scale(${scale})" fill="white"><path fill-rule="evenodd" clip-rule="evenodd" d="${SUI_DROP_PATH}"/></g>`;
    }
    svg = svg.replace('</svg>', `${logoSvg}</svg>`);
  }
  try { localStorage.setItem(key, svg); } catch {}
  return svg;
}

/** Profile-picture indicator for a key. Clicking toggles Splash gas sponsorship for that address.
 *  - Blue square (has SuiNS): amber glow ring when Splash is active for this address.
 *  - Black diamond (no SuiNS): white sui-drop appears inside when Splash is active.
 */
function keyPfpHtml(addr: string, suinsName: string | null): string {
  const splashOn = isSponsoredAddress(addr);
  const splashClass = splashOn ? ' ski-key-pfp--splash' : '';
  const splashTitle = splashOn ? `Splash active — click to remove` : `Splash — click to activate`;
  const escaped = esc(addr);
  if (suinsName) {
    const bare = suinsName.replace(/\.sui$/, '');
    return `<button type="button" class="ski-key-pfp ski-key-pfp--blue${splashClass}" data-splash-addr="${escaped}" title="${splashTitle} for ${esc(bare)}.sui"><img src="${SUI_DROP_URI}" class="ski-key-pfp-drop" alt=""></button>`;
  }
  const dropOverlay = splashOn ? `<img src="${SUI_DROP_URI}" class="ski-key-pfp-splash-drop" alt="" aria-hidden="true">` : '';
  return `<button type="button" class="ski-key-pfp ski-key-pfp--diamond${splashClass}" data-splash-addr="${escaped}" title="${splashTitle}"><svg width="47" height="47" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><polygon points="23.5,2.5 44.5,23.5 23.5,44.5 2.5,23.5" fill="#3a3a5e" stroke="#ffffff" stroke-width="4"/></svg>${dropOverlay}</button>`;
}

/** Subname creator column rendered inside each secondary key card. */
function subnameColHtml(addr: string): string {
  return `<div class="ski-subname-col" data-subname-target="${esc(addr)}">
    <input type="text" class="ski-subname-input" placeholder="sublabel" maxlength="50" spellcheck="false" autocomplete="off">
    <span class="ski-subname-dot">.</span>
    <select class="ski-subname-select" title="Parent domain"><option value="">\u2026</option></select>
    <button type="button" class="ski-subname-btn" title="Mint subname">
      <img src="${SKI_SVG_URI}" alt="" class="ski-subname-btn-icon" aria-hidden="true">
    </button>
  </div>`;
}

/** Copy the primary pfp shape from the connected-key header into the brand slot. */
function syncBrandPfp(connKeyEl: HTMLElement) {
  const slot = document.getElementById('ski-brand-pfp');
  if (!slot) return;
  const pfpCol = connKeyEl.querySelector<HTMLElement>('.ski-detail-active-pfp, .ski-detail-key-column, .ski-detail-key-column--in-wrap');
  if (pfpCol) slot.innerHTML = pfpCol.innerHTML;
}


function showKeyDetail(w: Wallet, detailEl: HTMLElement, connectedAddr: string) {
  const gen = (elementGenerations.get(detailEl) ?? 0) + 1;
  elementGenerations.set(detailEl, gen);
  // Persist live accounts to storage — merge so previously seen addresses are retained
  const liveAddrs = w.accounts.map((a: { address: string }) => normalizeSuiAddress(a.address));
  if (liveAddrs.length) {
    try {
      const existing: string[] = JSON.parse(localStorage.getItem(`ski:wallet-keys:${w.name}`) || '[]');
      const merged = [...new Set([...existing, ...liveAddrs])];
      localStorage.setItem(`ski:wallet-keys:${w.name}`, JSON.stringify(merged));
    } catch {}
  }

  // Always show the full merged set — stored includes all previously seen addresses
  const storedAddrs: string[] = (() => {
    try { return JSON.parse(localStorage.getItem(`ski:wallet-keys:${w.name}`) || '[]'); } catch { return []; }
  })();
  let displayAddrs = storedAddrs.length ? storedAddrs : liveAddrs;

  // Prefer the explicitly selected legend-row address when it belongs to this wallet.
  // Otherwise fall back to the wallet's current live account, then the connected addr.
  const normalizedDisplayAddrs = new Set(displayAddrs.map((addr: string) => normalizeSuiAddress(addr)));
  const selectedAddr = connectedAddr ? normalizeSuiAddress(connectedAddr) : '';
  const liveAddr = liveAddrs[0] ? normalizeSuiAddress(liveAddrs[0]) : '';
  const activeAddr = selectedAddr && normalizedDisplayAddrs.has(selectedAddr)
    ? selectedAddr
    : liveAddr && normalizedDisplayAddrs.has(liveAddr)
      ? liveAddr
      : '';
  if (activeAddr) {
    displayAddrs = [
      activeAddr,
      ...displayAddrs.filter((a: string) => normalizeSuiAddress(a) !== activeAddr),
    ];
  }

  // Update active detail balance for the modal logo SVG
  // Use the addr that was passed in (the legend-clicked address or connected addr)
  // to determine which balance to show — this is the address the user selected.
  const _detailAddr0 = connectedAddr || displayAddrs[0] || '';
  if (_detailAddr0 && _detailAddr0 !== activeDetailAddr) {
    activeDetailAddr = _detailAddr0;
    // Use connected wallet's live balance if this is the connected wallet address
    const _wsAddr = getState().address || '';
    if (_detailAddr0.toLowerCase() === _wsAddr.toLowerCase()) {
      activeDetailSui = app.sui;
      activeDetailUsd = app.usd;
    } else {
      // Load from localStorage cache first for instant display
      try {
        const raw = localStorage.getItem(`ski:balances:${_detailAddr0}`);
        if (raw) {
          const c = JSON.parse(raw) as { sui?: number; usd?: number | null };
          activeDetailSui = c.sui ?? 0;
          activeDetailUsd = c.usd ?? null;
        } else { activeDetailSui = 0; activeDetailUsd = null; }
      } catch { activeDetailSui = 0; activeDetailUsd = null; }
      // Async fetch live balance for non-connected address
      const _fetchAddr = _detailAddr0;
      (async () => {
        try {
          const [suiRes, usdcRes, price] = await Promise.all([
            grpcClient.core.getBalance({ owner: _fetchAddr }).catch(() => null),
            grpcClient.core.getBalance({ owner: _fetchAddr, coinType: USDC_TYPE }).catch(() => null),
            fetchSuiPrice(),
          ]);
          if (activeDetailAddr !== _fetchAddr) return; // switched away
          const sui = Number(suiRes?.balance?.balance ?? 0) / 1e9;
          const stable = Number(usdcRes?.balance?.balance ?? 0) / 1e6;
          const usd = price != null ? sui * price + stable : (stable > 0 ? stable : null);
          activeDetailSui = sui;
          activeDetailUsd = usd;
          // Don't cache usd here — refreshPortfolio computes the full total including all tokens.
          // This detail fetch only knows SUI+USDC, so caching its usd would undercount.
          try { localStorage.setItem(`ski:balances:${_fetchAddr}`, JSON.stringify({ sui, stableUsd: stable, t: Date.now() })); } catch {}
          renderModalLogo();
        } catch {}
      })();
    }
    renderModalLogo();
  }

  // Update dot variant — check in-memory cache then localStorage so shape is correct on first render
  if (!displayAddrs.length) {
    updateSkiDot('green-circle');
  } else {
    const cachedName = displayAddrs.map((addr: string) =>
      suinsCache[addr] || (() => { try { return localStorage.getItem(`ski:suins:${addr}`) || ''; } catch { return ''; } })()
    ).find(Boolean);
    updateSkiDot(cachedName ? 'blue-square' : 'black-diamond', cachedName || undefined);
  }

  const DOCS = 'https://docs.sui.io/standards/wallet-standard';
  const LEGACY: Record<string, string> = {
    'signTransactionBlock': 'Legacy — use signTransaction',
    'signAndExecuteTransactionBlock': 'Legacy — use signAndExecuteTransaction',
  };

  const networks = w.chains.filter((c: string) => c.startsWith('sui:'));
  const suiFeatures = Object.keys(w.features)
    .filter((f: string) => f.startsWith('sui:'))
    .map((f: string) => f.replace(/^sui:/, ''));

  const accountChains = new Set(w.accounts.flatMap((a: { chains: readonly string[] }) => [...a.chains]));

  const networksHtml = networks.map((c: string) => {
    const label = c.replace(/^sui:/, '');
    const isActive = accountChains.has(c);
    return `<span class="ski-network-tag${isActive ? ' active' : ''}">${esc(label)}</span>`;
  }).join('');

  const current = suiFeatures.filter((f: string) => !LEGACY[f]);
  const legacy = suiFeatures.filter((f: string) => LEGACY[f]);

  const currentHtml = current.map((f: string) =>
    `<a href="${DOCS}#sui${f.toLowerCase()}" target="_blank" rel="noopener" class="ski-feature-tag">${esc(f)}</a>`
  ).join('');

  const legacyHtml = legacy.map((f: string) =>
    `<a href="${DOCS}#sui${f.toLowerCase()}" target="_blank" rel="noopener" class="ski-feature-tag legacy" title="${esc(LEGACY[f]!)}">${esc(f)}</a>`
  ).join('');

  const sectionHtml = (label: string, count: number, content: string) =>
    `<details class="ski-collapsible-section">
      <summary class="ski-section-summary">
        <span class="ski-section-label">${label}</span>
        <span class="ski-section-count">${count}</span>
        <span class="ski-section-line"></span>
      </summary>
      <div class="ski-feature-list">${content}</div>
    </details>`;

  const retiredSection = legacy.length ? sectionHtml('Legacy', legacy.length, legacyHtml) : '';

  // Build a key card (used for secondary keys; ai is always > 0 in practice)
  const keyCardHtml = (addr: string, ai: number): string => {
    const suinsName: string | null = suinsCache[addr] || (() => { try { return localStorage.getItem(`ski:suins:${addr}`); } catch { return null; } })() || null;
    const scanUrl = `https://suiscan.xyz/mainnet/account/${esc(addr)}`;
    const cls = ai === 0 ? 'ski-detail-active-key' : 'ski-detail-addr-wrap';
    return `<div class="${cls}" data-addr-idx="${ai}" data-full-addr="${esc(addr)}">
      <div class="ski-detail-addr-main">
        ${keyPfpHtml(addr, suinsName)}
        <div class="ski-detail-key-text">
          <span class="ski-detail-suins-slot"></span>
          <div class="ski-detail-addr-row">
            <a href="${esc(scanUrl)}" target="_blank" rel="noopener" class="ski-detail-addr-text" title="${esc(addr)}">${esc(truncAddr(addr))}</a>
            <button class="ski-copy-btn" title="Copy address">\u2398</button>
          </div>
        </div>
      </div>
      ${ai > 0 ? subnameColHtml(addr) : ''}
    </div>`;
  };

  const addr0 = displayAddrs[0] ?? '';
  if (detailEl.id === 'ski-modal-detail') syncLegendSelection(addr0, w.name);
  const suinsName0: string | null = addr0 ? (suinsCache[addr0] || (() => { try { return localStorage.getItem(`ski:suins:${addr0}`); } catch { return null; } })() || null) : null;
  const scanUrl0 = addr0 ? `https://suiscan.xyz/mainnet/account/${addr0}` : '';
  const activePfpHtml = addr0
    ? keyPfpHtml(addr0, suinsName0)
    : '<div class="ski-key-pfp ski-key-pfp--green-circle"><svg width="47" height="47" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="23.5" cy="23.5" r="21" fill="#22c55e" stroke="#ffffff" stroke-width="5"/></svg></div>';
  const nameInputHtml = `<input class="ski-create-waap-name-input" type="text" value="name" tabindex="0" onclick="event.stopPropagation()" onfocus="if(this.value==='name')this.value=''" onblur="if(!this.value)this.value='name'"><span class="ski-create-waap-tld">.sui</span>`;
  // Two-column detail pane:
  //   Left  — WaaP logo with blue-square pfp overlapping top-left and
  //           provider badge overlapping top-right; big name below;
  //           flat LOCK IN button below that
  //   Right — QR with truncated hex + copy underneath
  const addrUnderQrHtml = addr0
    ? `<div class="ski-detail-addr-under-qr">
        <a href="${esc(scanUrl0)}" target="_blank" rel="noopener" class="ski-detail-addr-text" title="${esc(addr0)}">${esc(truncAddr(addr0))}</a>
        <button class="ski-copy-btn" title="Copy address">\u2398</button>
      </div>`
    : '';
  const activeQrHtml = addr0
    ? `<div class="ski-detail-qr-col">
        <div class="ski-detail-qr" id="ski-detail-qr" data-qr-addr="${esc(addr0)}" title="Receive on Sui: ${esc(addr0)}"></div>
        ${addrUnderQrHtml}
      </div>`
    : '';
  const bareName0 = (suinsName0 || '').replace(/\.sui$/i, '');
  // Name block: SuiNS name up top; `.whelm.eth` subname slot underneath,
  // empty until the async roster check resolves.
  const bigNameHtml = bareName0
    ? `<div class="ski-detail-name-block">
        <div class="ski-detail-name-big"><span class="ski-detail-name-shape" aria-hidden="true">${_shapeOnlySvg('blue-square', 24)}</span><span class="ski-detail-name-text">${esc(bareName0)}</span><span class="ski-detail-name-tld">.sui</span></div>
        <div class="ski-detail-whelm-slot" id="ski-detail-whelm-slot" data-bare="${esc(bareName0)}"></div>
      </div>`
    : `<div class="ski-detail-name-big-input"><span class="ski-detail-name-shape" aria-hidden="true">${_shapeOnlySvg('black-diamond', 24)}</span>${nameInputHtml}</div>`;
  const providerBadgeHtml = /waap/i.test(w.name) && addr0
    ? `<div class="ski-detail-provider-badge" aria-hidden="true">${waapProviderIcon(addr0)}</div>`
    : '';
  const canExtractKey = Boolean(
    addr0 && (
      (w.name === BRAVE_PASSKEY_WALLET_NAME && isBravePasskeyPQ(addr0)) ||
      (w.name === IMPORTED_LOCAL_WALLET_NAME && canExtractImportedLocalSecret(addr0))
    ),
  );
  const extractBtnHtml = canExtractKey
    ? `<button type="button" class="ski-detail-extract-btn" data-detail-extract-key="true" data-extract-wallet="${esc(w.name)}" data-extract-addr="${esc(addr0)}" title="Extract private key or 24-word seed" aria-label="Extract private key or seed">${SOCIAL_ICON_EXTRACT}</button>`
    : '';
  const lockInBtnHtml = canExtractKey
    ? `<div class="ski-detail-lockin-row"><button type="button" class="ski-detail-lockin-btn" data-detail-lockin="true" data-lockin-addr="${esc(addr0)}" aria-label="Lock In">LOCKIN</button>${extractBtnHtml}</div>`
    : `<button type="button" class="ski-detail-lockin-btn" data-detail-lockin="true" data-lockin-addr="${esc(addr0)}" aria-label="Lock In">LOCKIN</button>`;

  const otherKeysHtml = displayAddrs.slice(1).map((addr: string, i: number) => keyCardHtml(addr, i + 1)).join('');

  const isConnected = displayAddrs[0] === connectedAddr;
  void isConnected; // balance now shown in modal logo SVG
  const balanceCyclerHtml = '';

  // Wallet logo — doubles as the Splash-all toggle for external wallets.
  // WaaP accounts show only their verified login provider badge (no WaaP logo).
  const isWaapWallet = /waap/i.test(w.name);
  const walletLogoHtml = (!isWaapWallet && w.icon) ? (() => {
              const splashAuth = getSponsorState().auth;
              const activated = !!(splashAuth?.walletName === w.name && new Date(splashAuth.expiresAt).getTime() > Date.now());
              return `<div class="ski-detail-icon-wrap${activated ? ' ski-detail-icon-wrap--activated' : ''}"${!activated ? ` title="Splash all keys in ${esc(w.name)}"` : ''}>
                <img src="${esc(w.icon)}" alt="" class="ski-detail-icon">
                <div class="ski-detail-icon-overlay" aria-hidden="true">
                  <img src="${SUI_DROP_URI}" class="ski-detail-icon-overlay-drop" alt="">
                </div>
                <div class="ski-detail-icon-revoke-overlay" aria-hidden="true">
                  <svg width="34" height="34" viewBox="0 0 22 22" fill="none" xmlns="http://www.w3.org/2000/svg"><line x1="3" y1="3" x2="19" y2="19" stroke="#ffffff" stroke-width="3.5" stroke-linecap="round"/><line x1="19" y1="3" x2="3" y2="19" stroke="#ffffff" stroke-width="3.5" stroke-linecap="round"/></svg>
                </div>
                ${activated ? `<div class="ski-revoke-tooltip" aria-hidden="true">Withdraw <span class="ski-revoke-tooltip-name">${esc(w.name)}</span> Splash <img src="${SUI_DROP_URI}" class="ski-revoke-tooltip-drop" alt=""></div>` : ''}
              </div>`;
            })() : '';

  const splitBadgesInnerHtml = isWaapWallet
    ? (providerBadgeHtml || activePfpHtml)
    : `${walletLogoHtml || activePfpHtml}${providerBadgeHtml}`;

  // With an address the name/logo/LOCKIN live in the QR card below and this
  // card hides. Without one (green circle / fresh blank state), show the full
  // New Passki 3×(2×2) lockin launchpad instead of an empty QR placeholder.
  const newPasskiEmptyHtml = `
    <div class="ski-detail-header ski-detail-header--keyed ski-detail-header--green ski-detail-header--split ski-detail-header--create-waap" data-detail-wallet="${esc(w.name || 'WaaP')}" data-detail-create-waap="true" aria-label="Create a new passki">
      <div class="ski-detail-qr-col ski-detail-qr-col--pad">${buildNewPasskiPadHtml(w.name || 'WaaP')}</div>
    </div>`;
  detailEl.innerHTML = activeQrHtml
    ? `<div class="ski-detail-header ski-detail-header--keyed" data-detail-wallet="${esc(w.name)}" hidden></div>`
    : newPasskiEmptyHtml;

  // Render the shared split row (QR / diamond on the LEFT, .sui name + symbol/multi-chain balance + LOCKIN on the RIGHT)
  // just above the legend rows so the QR aligns over the shape column and name/symbol align over the row names.
  const showPrivate = Boolean(addr0 && w.name === BRAVE_PASSKEY_WALLET_NAME && isBravePasskeyPQ(addr0));
  const privateSlotHtml = showPrivate ? `<div class="ski-private-receive" id="ski-private-receive-slot"></div>` : '';
  const qrSplitSlot = document.getElementById('ski-qr-split-slot');
  if (qrSplitSlot) {
    const cachedBal = addr0 ? _detailMultiBalCache.get(addr0.toLowerCase()) : undefined;
    const initBalHtml = cachedBal ? _formatDetailMultiBalHtml(cachedBal) : '';
    const badgesHtml = `<div class="ski-qr-split-badges">${splitBadgesInnerHtml}<div class="ski-detail-multi-bal" id="ski-detail-multi-bal" data-bal-addr="${esc(addr0)}">${initBalHtml}</div></div>`;
    qrSplitSlot.innerHTML = activeQrHtml
      ? `<div class="ski-qr-split${bareName0 ? '' : ' ski-qr-split--black'}">${activeQrHtml}<div class="ski-qr-split-left">${badgesHtml}${bigNameHtml}${lockInBtnHtml}</div>${privateSlotHtml}</div>`
      : '';
    const prSlot = showPrivate ? document.getElementById('ski-private-receive-slot') : null;
    if (prSlot && addr0) {
      const owner = addr0;
      void Promise.all([import('./client/private-receive.js'), import('./brave-passkey.js')]).then(([pr, bp]) => {
        if (!prSlot.isConnected) return;
        pr.mountPrivateReceive(prSlot, { owner, ensName: app.passkiEthName || '', withSecret: bp.pqPasskeySecretFor(owner), toast: showToast });
      }).catch(() => {});
    }
    const nameEl = qrSplitSlot.querySelector<HTMLElement>('.ski-detail-name-big');
    if (nameEl) {
      const fit = () => fitOneLine(nameEl, 11);
      requestAnimationFrame(fit);
      document.fonts?.ready.then(fit).catch(() => {});
    }
    if (addr0 && /^0x[0-9a-fA-F]{64}$/.test(addr0)) {
      const targetAddrLc = addr0.toLowerCase();
      const fresh = cachedBal && (Date.now() - cachedBal.ts) < 30_000;
      if (!fresh) {
        const qs = new URLSearchParams({ address: targetAddrLc });
        if (bareName0) qs.set('name', bareName0.toLowerCase());
        try {
          const ikaRaw = localStorage.getItem(`ski:ika-addrs:${addr0}`) || localStorage.getItem(`ski:ika-addrs:${targetAddrLc}`);
          if (ikaRaw) {
            const ikaParsed = JSON.parse(ikaRaw) as { eth?: string; sol?: string; btc?: string };
            if (ikaParsed.eth) qs.set('eth', ikaParsed.eth);
            if (ikaParsed.sol) qs.set('sol', ikaParsed.sol);
            if (ikaParsed.btc) qs.set('btc', ikaParsed.btc);
          }
        } catch {}
        fetch(`/api/ens/balance?${qs.toString()}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((j: {
            ok?: boolean;
            ensName?: string | null;
            totalUsd?: number;
            stablesUsd?: number;
            chains?: Record<string, { totalUsd?: number } | undefined>;
          } | null) => {
            if (!j?.ok || typeof j.totalUsd !== 'number') return;
            const entry: DetailMultiBalEntry = {
              totalUsd: j.totalUsd,
              stablesUsd: typeof j.stablesUsd === 'number' ? j.stablesUsd : 0,
              ensName: j.ensName || null,
              chainCount: Object.values(j.chains ?? {}).filter((c) => (c?.totalUsd ?? 0) > 0).length,
              tooltip: _buildMultiBalTooltip(j),
              ts: Date.now(),
            };
            _detailMultiBalCache.set(targetAddrLc, entry);
            const slot = document.getElementById('ski-detail-multi-bal');
            if (slot && slot.dataset.balAddr?.toLowerCase() === targetAddrLc) {
              slot.innerHTML = _formatDetailMultiBalHtml(entry);
            }
          })
          .catch(() => {});
      }
    }
  }

  // LOCKIN: connect this wallet if needed, then sign the .SKI session.
  document.querySelectorAll<HTMLButtonElement>('#ski-qr-split-slot [data-detail-lockin], #ski-modal-detail [data-detail-lockin]').forEach((btn) => {
    syncLockinButton(btn);
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation(); // don't fall through to the header's connect-only click
      void lockInWallet(w, btn.dataset.lockinAddr || '');
    };
  });

  // Extract Key / Seed on existing extractable Passkis (PQ ML-DSA-65 Passkey or Imported Local Key).
  document.querySelectorAll<HTMLButtonElement>('#ski-qr-split-slot [data-detail-extract-key]').forEach((btn) => {
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const splitCard = btn.closest<HTMLElement>('.ski-qr-split');
      const targetAddr = btn.dataset.extractAddr || addr0;
      if (!splitCard || !targetAddr) return;
      const isLocal = w.name === IMPORTED_LOCAL_WALLET_NAME;
      splitCard.innerHTML = `<div class="ski-detail-extract-panel">
        <div class="ski-np-subhead">
          <button type="button" class="ski-np-back" data-detail-extract-back="true" aria-label="Back">&larr;</button>
          <span class="ski-np-subtitle">Extract · ${esc(bareName0 || `${targetAddr.slice(0, 6)}…${targetAddr.slice(-4)}`)}</span>
          <span class="ski-np-subbadge">${isLocal ? 'Local' : 'PQ ML-DSA-65'}</span>
        </div>
        <div class="ski-detail-extract-body" id="ski-detail-extract-body">
          <div class="ski-np-extract-out">${isLocal ? 'Loading key from memory…' : 'Confirm biometric passkey to unlock suiprivkey1… & 24-word seed (30s auto-wipe)…'}</div>
        </div>
        <div class="ski-detail-extract-foot">
          <button type="button" class="ski-np-action" data-detail-extract-retry="true">${isLocal ? 'Reveal Key' : 'Verify Passkey'}</button>
        </div>
      </div>`;

      const restoreCard = () => { showKeyDetail(w, detailEl, connectedAddr); };
      splitCard.querySelector<HTMLButtonElement>('[data-detail-extract-back]')?.addEventListener('click', (be) => {
        be.preventDefault();
        be.stopPropagation();
        restoreCard();
      });

      const runExtract = async () => {
        const bodyEl = splitCard.querySelector<HTMLElement>('#ski-detail-extract-body');
        if (!bodyEl) return;
        bodyEl.innerHTML = `<div class="ski-np-extract-out">${isLocal ? 'Reading local key…' : 'Waiting for passkey verification…'}</div>`;
        try {
          const mod = await import('./brave-passkey.js');
          const res = isLocal
            ? mod.extractImportedLocalSecret(targetAddr)
            : await mod.extractBravePasskeySecret(targetAddr);
          if (!bodyEl.isConnected) return;
          const seedBtn = res.mnemonic24
            ? `<button type="button" class="ski-np-action" data-copy-secret="${esc(res.mnemonic24)}">Copy 24-Word Seed</button>`
            : '';
          bodyEl.innerHTML = `<div class="ski-np-row${seedBtn ? ' ski-np-row--2' : ''}">
              <button type="button" class="ski-np-action ski-np-action--primary" data-copy-secret="${esc(res.suiprivkey)}">Copy suiprivkey1…</button>
              ${seedBtn}
            </div>
            <div class="ski-np-extract-out">Unlocked locally (${esc(res.scheme)}). Auto-clears in 30s.</div>`;
          showToast('Key unlocked locally (auto-clears in 30s)');
          setTimeout(() => {
            if (bodyEl.isConnected) {
              bodyEl.innerHTML = `<div class="ski-np-extract-out">Cleared after 30s for safety.</div>`;
            }
          }, 30_000);
        } catch (err) {
          if (bodyEl.isConnected) {
            bodyEl.innerHTML = `<div class="ski-np-extract-out">${esc(_errMsg(err))}</div>`;
          }
        }
      };

      splitCard.querySelector<HTMLButtonElement>('[data-detail-extract-retry]')?.addEventListener('click', (re) => {
        re.preventDefault();
        re.stopPropagation();
        void runExtract();
      });
      void runExtract();
    };
  });

  // Async: if a `<bareName>.whelm.eth` subname is bound in the SUIAMI
  // roster, inject it under the SuiNS name so the user sees both handles.
  if (bareName0) {
    void (async () => {
      try {
        const { readRosterByEns } = await import('./suins.js');
        const ensName = `${bareName0.toLowerCase()}.whelm.eth`;
        const rec = await readRosterByEns(ensName);
        if (!rec) return;
        const slot = document.getElementById('ski-detail-whelm-slot');
        if (!slot || slot.dataset.bare !== bareName0) return; // pane swapped since
        slot.innerHTML = `<span class="ski-detail-whelm-eth" title="${esc(ensName)} bound in SUIAMI roster">${esc(bareName0)}<span class="ski-detail-whelm-eth-tld">.whelm.eth</span></span>`;
      } catch {}
    })();
  }

  // Render other keys (black diamonds) into the slot below the legend
  const otherKeysSlot = document.getElementById('ski-other-keys-slot');
  if (otherKeysSlot) {
    otherKeysSlot.innerHTML = otherKeysHtml ? `<div class="ski-detail-row">${otherKeysHtml}</div>` : '';
    // Collapsed by default
    otherKeysSlot.classList.remove('ski-other-keys--open');
    // Bind copy buttons in other keys
    otherKeysSlot.querySelectorAll('.ski-copy-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = (btn as HTMLElement).closest('[data-full-addr]');
        const addr = row?.getAttribute('data-full-addr') || '';
        if (addr) navigator.clipboard?.writeText(addr).then(() => {
          (btn as HTMLElement).textContent = '\u2713';
          setTimeout(() => { (btn as HTMLElement).textContent = '\u2398'; }, 1500);
        });
      });
    });
  }

  // Add/remove expand arrows on legend rows matching this wallet provider
  const hasOtherKeys = displayAddrs.length > 1;
  document.querySelectorAll<HTMLElement>('.ski-legend-keys-arrow').forEach(el => el.remove());
  if (hasOtherKeys) {
    document.querySelectorAll<HTMLElement>(`.ski-legend-row[data-legend-wallet="${CSS.escape(w.name)}"]`).forEach(row => {
      const iconEl = row.querySelector('.ski-legend-wallet-icon');
      if (!iconEl) return;
      const arrow = document.createElement('button');
      arrow.className = 'ski-legend-keys-arrow';
      arrow.type = 'button';
      arrow.setAttribute('aria-label', 'Toggle other keys');
      arrow.textContent = '\u25B8';
      arrow.addEventListener('click', (e) => {
        e.stopPropagation();
        const slot = document.getElementById('ski-other-keys-slot');
        if (!slot) return;
        slot.classList.toggle('ski-other-keys--open');
        const open = slot.classList.contains('ski-other-keys--open');
        document.querySelectorAll<HTMLElement>('.ski-legend-keys-arrow').forEach(a => {
          a.classList.toggle('ski-legend-keys-arrow--open', open);
        });
      });
      row.style.position = 'relative';
      row.appendChild(arrow);
    });
  }

  // Render wallet detail sections inside the settings gear drawer
  const gearSlot = document.getElementById('ski-gear-slot');
  if (gearSlot) {
    gearSlot.innerHTML = (networks.length || current.length || retiredSection)
      ? `<div class="ski-gear-sections" id="ski-gear-sections">
          ${networks.length ? sectionHtml('Networks', networks.length, networksHtml) : ''}
          ${current.length ? sectionHtml('Features', current.length, currentHtml) : ''}
          ${retiredSection}
        </div>`
      : '';
  }

  // Unified click handler — splash toggle AND subname mint.
  // Uses onclick (not addEventListener) so repeated showKeyDetail calls don't stack listeners.
  detailEl.onclick = async (e: MouseEvent) => {
    const el = e.target as HTMLElement;

    // ── Splash toggle ───────────────────────────────────────────────────
    const splashBtn = el.closest('[data-splash-addr]') as HTMLButtonElement | null;
    if (splashBtn) {
      e.preventDefault();
      const addr = splashBtn.getAttribute('data-splash-addr');
      if (!addr) return;
      const ws = getState();
      if (!ws.wallet || !ws.account) { showToast('Connect a wallet first'); return; }
      splashBtn.disabled = true;
      try {
        if (!isSponsorActive()) {
          await activateSponsor(ws.wallet, ws.account, addr);
          await addSponsoredEntry(addr);
          showToast('<img src="${SUI_DROP_URI}" class="toast-drop" aria-hidden="true"> Splash active', true);
        } else if (isSponsoredAddress(addr)) {
          removeSponsoredEntry(addr);
          showToast('Splash removed for this address');
        } else {
          await addSponsoredEntry(addr);
          showToast('<img src="${SUI_DROP_URI}" class="toast-drop" aria-hidden="true"> Splash added', true);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed';
        if (!msg.toLowerCase().includes('reject')) showToast(msg);
      } finally {
        splashBtn.disabled = false;
      }
      // Refresh splash state on all key shape buttons in-place (detail + other keys)
      const splashRoot = detailEl.closest('.ski-modal') ?? detailEl;
      splashRoot.querySelectorAll<HTMLButtonElement>('[data-splash-addr]').forEach((btn) => {
        const a = btn.getAttribute('data-splash-addr')!;
        const on = isSponsoredAddress(a);
        btn.classList.toggle('ski-key-pfp--splash', on);
        btn.setAttribute('title', on ? 'Splash active — click to remove' : 'Splash — click to activate');
        if (btn.classList.contains('ski-key-pfp--diamond')) {
          const existing = btn.querySelector('.ski-key-pfp-splash-drop');
          if (on && !existing) {
            const img = document.createElement('img');
            img.src = SUI_DROP_URI;
            img.className = 'ski-key-pfp-splash-drop';
            img.setAttribute('aria-hidden', 'true');
            btn.appendChild(img);
          } else if (!on && existing) {
            existing.remove();
          }
        }
      });
      return;
    }

    // ── Subname mint ────────────────────────────────────────────────────
    const subnameBtn = el.closest('.ski-subname-btn') as HTMLButtonElement | null;
    if (subnameBtn) {
      e.preventDefault();
      const col = subnameBtn.closest<HTMLElement>('.ski-subname-col');
      const targetAddr = col?.dataset.subnameTarget ?? '';
      const sel = col?.querySelector<HTMLSelectElement>('.ski-subname-select');
      const inp = col?.querySelector<HTMLInputElement>('.ski-subname-input');
      const parentId = sel?.value ?? '';
      const label = (inp?.value ?? '').trim().toLowerCase();
      const selectedOpt = sel?.options[sel.selectedIndex];

      if (!parentId) { showToast('Select a parent domain'); return; }
      if (!label) { showToast('Enter a subdomain label'); return; }
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label)) {
        showToast('Label: lowercase letters, digits, hyphens only');
        return;
      }

      const ws = getState();
      if (!ws.wallet || !ws.account) { showToast('Connect a wallet first'); return; }

      const signAndExec = (ws.wallet.features['sui:signAndExecuteTransaction'] as {
        signAndExecuteTransaction: (args: {
          transaction: Uint8Array;
          account: WalletAccount;
          chain: string;
        }) => Promise<{ digest?: string }>;
      } | undefined)?.signAndExecuteTransaction;
      if (!signAndExec) { showToast('Wallet does not support signAndExecuteTransaction'); return; }

      const parentDomain: OwnedDomain = {
        objectId: parentId,
        name: selectedOpt?.dataset.domainName ?? selectedOpt?.text ?? '',
        kind: (selectedOpt?.dataset.kind ?? 'nft') as 'nft' | 'cap',
        allowLeaf: selectedOpt?.dataset.allowLeaf !== 'false',
        allowNode: selectedOpt?.dataset.allowNode === 'true',
      };
      const subnameType: 'leaf' | 'node' = parentDomain.allowLeaf ? 'leaf' : 'node';

      subnameBtn.disabled = true;
      try {
        // Crown fee: resolve parent domain target, always charge 1 SUI
        const parentName = parentDomain.name.endsWith('.sui') ? parentDomain.name : `${parentDomain.name}.sui`;
        const parentTarget = await resolveNameToAddress(parentName);
        const feeRecipient = parentTarget ?? ws.address;
        const tx = buildSubnameTx(parentDomain, label, targetAddr, subnameType, undefined, feeRecipient);
        const txBytes = await tx.build({ client: grpcClient });
        const chain = ws.account.chains.find((c: string) => c.startsWith('sui:')) ?? 'sui:mainnet';
        await signAndExec({ transaction: txBytes, account: ws.account, chain });
        const cleanParent = (selectedOpt?.dataset.domainName ?? '').replace(/\.sui$/, '');
        showToast(`Subname created — ${label}.${cleanParent}.sui`);
        if (inp) inp.value = '';
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed';
        if (!msg.toLowerCase().includes('reject')) showToast(msg);
      } finally {
        subnameBtn.disabled = false;
      }
      return;
    }
  };

  // Share the same click handler on the other-keys slot (splash toggle + subname mint)
  if (otherKeysSlot) otherKeysSlot.onclick = detailEl.onclick;

  // Copy button under the QR (split row, outside detailEl). The slot is
  // re-rendered via innerHTML each time, so listeners don't stack.
  document.querySelectorAll('#ski-qr-split-slot .ski-copy-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const addr = (document.getElementById('ski-detail-qr') as HTMLElement | null)?.dataset.qrAddr || '';
      if (addr) navigator.clipboard?.writeText(addr).then(() => {
        (btn as HTMLElement).textContent = '\u2713';
        setTimeout(() => { (btn as HTMLElement).textContent = '\u2398'; }, 1500);
      });
    });
  });

  // Bind copy buttons
  detailEl.querySelectorAll('.ski-copy-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = (btn as HTMLElement).closest('[data-full-addr]');
      const addr = row?.getAttribute('data-full-addr') || '';
      if (addr) navigator.clipboard?.writeText(addr).then(() => {
        (btn as HTMLElement).textContent = '\u2713';
        setTimeout(() => { (btn as HTMLElement).textContent = '\u2398'; }, 1500);
      });
    });
  });

  // Populate QR code for the active key's receive address
  // QR lives in #ski-qr-split-slot, outside detailEl — look it up on document.
  const qrEl = document.getElementById('ski-detail-qr') as HTMLElement | null;
  if (qrEl) {
    const qrAddr = qrEl.dataset.qrAddr;
    if (qrAddr) {
      if (suinsName0) {
        _getAddrQrSvg(qrAddr, 'sui').then(svg => {
          qrEl.innerHTML = svg;
        }).catch(() => {});
      } else {
        // Black-diamond card (no SuiNS name yet): full-size black diamond on a transparent slot.
        qrEl.innerHTML = `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><polygon points="50,3 97,50 50,97 3,50" fill="#000000" stroke="#ffffff" stroke-width="4" stroke-linejoin="miter"/></svg>`;
      }
    }
  }

  // Wallet icon wrap: sponsor the extension using the keyed-in wallet (or revoke if active)
  const walletIconWrapEl = document.querySelector<HTMLElement>('#ski-qr-split-slot .ski-detail-icon-wrap') ?? detailEl.querySelector<HTMLElement>('.ski-detail-icon-wrap');
  if (walletIconWrapEl) {
    walletIconWrapEl.addEventListener('click', async (e) => {
      e.stopPropagation();
      // Already activated → revoke
      if (walletIconWrapEl.classList.contains('ski-detail-icon-wrap--activated')) {
        deactivateSponsor();
        showToast('Splash revoked');
        render();
        if (modalOpen) renderModal();
        return;
      }

      // Use the currently keyed-in wallet as the gas sponsor — not the viewed extension
      const ws = getState();
      if (!ws.wallet || !ws.account) { showToast('Sign in first'); return; }

      // Silently enumerate accounts in the viewed extension (beneficiaries)
      let accounts: readonly WalletAccount[] = w.accounts;
      if (!accounts.length && 'standard:connect' in w.features) {
        try {
          const cf = w.features['standard:connect'] as {
            connect: (i?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }>;
          };
          ({ accounts } = await cf.connect({ silent: true }));
        } catch {}
      }
      if (!accounts.length) { showToast('No accounts found'); return; }

      walletIconWrapEl.style.opacity = '0.5';
      const allEntries = accounts.map((a) => ({
        address: a.address,
        name: suinsCache[a.address] || (() => { try { return localStorage.getItem(`ski:suins:${a.address}`); } catch { return null; } })() || null,
      }));

      try {
        // Activate the keyed-in wallet as sponsor — skipped if auth is already in memory
        if (!isSponsorActive()) {
          await activateSponsor(ws.wallet, ws.account, undefined, allEntries);
        }
        // Enroll every known address across all wallet extensions as a beneficiary
        const n = enrollAllKnownAddresses();
        walletIconWrapEl.classList.add('ski-detail-icon-wrap--activated');
        showToast(`<img src="${SUI_DROP_URI}" class="toast-drop" aria-hidden="true"> Splash \u00b7 ${n} key${n !== 1 ? 's' : ''} covered`, true);
        render();
        if (detailEl) showKeyDetail(w, detailEl, connectedAddr);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed';
        if (!msg.toLowerCase().includes('reject')) showToast(msg);
      } finally {
        walletIconWrapEl.style.opacity = '';
      }
    });
  }

  // Resolve SuiNS names for all displayed addresses
  displayAddrs.forEach((addr: string, ai: number) => {
    const renderName = (name: string) => {
      const wrap = detailEl.querySelector(`[data-addr-idx="${ai}"]`);
      const slot = wrap?.querySelector('.ski-detail-suins-slot');
      if (slot) {
        const bare = name.replace(/\.sui$/, '');
        const suiSkiUrl = `https://${bare}.passki.xyz`;
        slot.innerHTML = `<span class="ski-suins-qr-wrap"><a href="${esc(suiSkiUrl)}" target="_blank" rel="noopener" class="ski-detail-suins">${esc(bare)}</a><span class="ski-suins-qr-popup" hidden></span></span>`;
        const qrPopup = slot.querySelector<HTMLElement>('.ski-suins-qr-popup');
        if (qrPopup) {
          getQrSvg(suiSkiUrl).then((svg) => { qrPopup.innerHTML = svg; }).catch(() => {});
          const qrWrap = qrPopup.parentElement!;
          qrWrap.addEventListener('mouseenter', () => qrPopup.removeAttribute('hidden'));
          qrWrap.addEventListener('mouseleave', () => qrPopup.setAttribute('hidden', ''));
        }
      }
    };
    if (suinsCache[addr]) {
      renderName(suinsCache[addr]);
    } else {
      try {
        const stored = localStorage.getItem(`ski:suins:${addr}`);
        if (stored) { suinsCache[addr] = stored; renderName(stored); }
      } catch {}
    }
    lookupSuiNS(addr).then((name: string | null) => {
      if (name && elementGenerations.get(detailEl) === gen) {
        suinsCache[addr] = name;
        try { localStorage.setItem(`ski:suins:${addr}`, name); } catch {}
        renderName(name);
        // Upgrade pfp from diamond to blue-square now that we have a SuiNS name
        const wrap = detailEl.querySelector(`[data-addr-idx="${ai}"]`);
        const pfpEl = wrap?.querySelector('.ski-key-pfp');
        if (pfpEl && !pfpEl.classList.contains('ski-key-pfp--blue')) {
          const tmp = document.createElement('div');
          tmp.innerHTML = keyPfpHtml(addr, name);
          const newPfp = tmp.firstElementChild;
          if (newPfp) pfpEl.replaceWith(newPfp);
        }
        // Upgrade inline pfp next to name/address
        if (ai === 0) {
          const activePfpEl = detailEl.querySelector('.ski-detail-active-pfp .ski-key-pfp');
          if (activePfpEl && !activePfpEl.classList.contains('ski-key-pfp--blue')) {
            const tmp2 = document.createElement('div');
            tmp2.innerHTML = keyPfpHtml(addr, name);
            const newActivePfp = tmp2.firstElementChild;
            if (newActivePfp) activePfpEl.replaceWith(newActivePfp);
          }
        }
        updateSkiDot('blue-square', name);
      } else if (name) {
        suinsCache[addr] = name;
        try { localStorage.setItem(`ski:suins:${addr}`, name); } catch {}
      }
    });
  });

  // Populate subname domain dropdowns with domains owned by the connected address.
  // Only secondary key cards have .ski-subname-col elements.
  if (detailEl.querySelector('.ski-subname-col')) {
    const fetchGen = gen;
    fetchOwnedDomains(getState().address || normalizeSuiAddress(connectedAddr)).then((domains: OwnedDomain[]) => {
      if (fetchGen !== elementGenerations.get(detailEl)) return;
      detailEl.querySelectorAll<HTMLSelectElement>('.ski-subname-select').forEach((sel) => {
        if (domains.length) {
          sel.innerHTML = domains.map((d) => {
            const bare = d.name.replace(/\.sui$/, '');
            const suffix = d.kind === 'cap'
              ? (d.allowLeaf && d.allowNode ? ' [cap]' : d.allowLeaf ? ' [leaf cap]' : ' [node cap]')
              : '';
            return `<option value="${esc(d.objectId)}"
              data-domain-name="${esc(d.name)}"
              data-kind="${d.kind}"
              data-allow-leaf="${d.allowLeaf}"
              data-allow-node="${d.allowNode}"
            >${esc(bare)}${suffix}</option>`;
          }).join('');
        } else {
          sel.innerHTML = '<option value="" disabled>No domains</option>';
          sel.disabled = true;
          const btn = sel.closest('.ski-subname-col')?.querySelector<HTMLButtonElement>('.ski-subname-btn');
          if (btn) btn.disabled = true;
        }
      });
    });
  }
}

// ─── Layout preference ───────────────────────────────────────────────

export type ModalLayout = 'splash' | 'list' | 'layout2';

function getModalLayout(): ModalLayout {
  try { return (localStorage.getItem('ski:modal-layout') as ModalLayout) || 'splash'; } catch { return 'splash'; }
}

/**
 * Programmatically set the modal layout.
 *  'splash'  — Splash legend view with layout toggle (default)
 *  'list'    — Wallet list view with layout toggle
 *  'layout2' — Wallet list, no Splash settings strip (clean embed mode)
 */
export function setModalLayout(mode: ModalLayout): void {
  try { localStorage.setItem('ski:modal-layout', mode); } catch {}
  if (modalOpen) renderModal();
}

/** Shape badge for the wallet-list layout (right-side indicator per row). */
function walletListShape(w: Wallet): string {
  const liveAddrs = w.accounts.map((a: { address: string }) => a.address);
  const addrs = liveAddrs.length ? liveAddrs : (() => {
    try { return JSON.parse(localStorage.getItem(`ski:wallet-keys:${w.name}`) || '[]') as string[]; } catch { return [] as string[]; }
  })();
  const hasSuins = addrs.some((addr) => suinsCache[addr] || !!localStorage.getItem(`ski:suins:${addr}`));
  const hasAddrs = addrs.length > 0;
  const splashState = getSponsorState();
  const isBeneficiary = addrs.some((addr) => isSponsoredAddress(addr) && splashState.auth?.address !== addr);
  const dropOverlay = isBeneficiary
    ? `<span class="splash-drop-badge"><img src="${SUI_DROP_URI}" class="splash-drop-img" alt=""></span>` : '';
  const isSponsor = !!(splashState.auth?.walletName === w.name && new Date(splashState.auth.expiresAt).getTime() > Date.now());
  const sponsorClass = isSponsor ? ' ski-list-shape--sponsor' : '';
  const deviceClass = app.splashSponsor ? ' ski-list-shape--device-sponsor' : '';
  const hoverDrop = (isSponsor || app.splashSponsor)
    ? `<img src="${SUI_DROP_URI}" alt="" class="ski-list-shape-hover-drop">` : '';
  if (hasSuins) {
    return `<span class="ski-list-shape ski-list-shape--blue${sponsorClass}${deviceClass}">${hoverDrop}${dropOverlay}</span>`;
  } else if (hasAddrs) {
    return `<span class="ski-list-shape ski-list-shape--diamond${sponsorClass}${deviceClass}"><svg width="23" height="23" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><polygon points="23.5,2.5 44.5,23.5 23.5,44.5 2.5,23.5" fill="#3a3a5e" stroke="#ffffff" stroke-width="4"/></svg>${hoverDrop}${dropOverlay}</span>`;
  }
  // WaaP: always black diamond even before first connect
  if (/waap/i.test(w.name)) {
    return `<span class="ski-list-shape ski-list-shape--diamond${sponsorClass}${deviceClass}"><svg width="23" height="23" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><polygon points="23.5,2.5 44.5,23.5 23.5,44.5 2.5,23.5" fill="#3a3a5e" stroke="#ffffff" stroke-width="4"/></svg>${hoverDrop}${dropOverlay}</span>`;
  }
  // Green circle — no known addresses. Google/Discord: wrap with social X badge.
  const greenSvg = `<svg width="23" height="23" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><circle cx="23.5" cy="23.5" r="21" fill="#22c55e" stroke="#ffffff" stroke-width="5"/></svg>`;
  if (/google/i.test(w.name) || /discord/i.test(w.name)) {
    return `<span class="ski-list-shape-group"><span class="ski-waap-x ski-list-shape-x" aria-hidden="true">𝕏</span><span class="ski-list-shape ski-list-shape--green${deviceClass}">${greenSvg}${hoverDrop}</span></span>`;
  }
  return `<span class="ski-list-shape ski-list-shape--green${deviceClass}">${greenSvg}${hoverDrop}</span>`;
}

/** Legend shown at the bottom-left of the modal: sponsor → covered keys.
 *  When no Splash is active, shows unconnected wallet options for discovery. */
function buildSplashLegend(): string {
  const auth = getSponsorState().auth;
  const splashActive = !!(auth && new Date(auth.expiresAt).getTime() > Date.now());

  const DROP_G = `<g transform="translate(11,3) scale(0.088)" fill="white"><path fill-rule="evenodd" clip-rule="evenodd" d="${SUI_DROP_PATH}"/></g>`;
  const LEGEND_DIAMOND = `<svg width="38" height="38" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><polygon points="23.5,2.5 44.5,23.5 23.5,44.5 2.5,23.5" fill="#000000" stroke="#ffffff" stroke-width="5"/></svg>`;
  const LEGEND_BLUE    = `<svg width="38" height="38" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><rect x="2" y="2" width="43" height="43" rx="6" fill="#4da2ff" stroke="#ffffff" stroke-width="5"/></svg>`;
  // Tightened viewBox so the visible green circle fills ~85% of the 38px
  // container (was ~70% with the old 47-unit viewBox), matching the visual
  // size of adjacent wallet icons. Stroke trimmed to 3 so the white border
  // doesn't dominate at the smaller relative scale.
  const LEGEND_GREEN   = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><circle cx="19" cy="19" r="16" fill="#22c55e" stroke="#ffffff" stroke-width="3"/></svg>`;
  const LEGEND_DIAMOND_DROP = `<svg width="38" height="38" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><polygon points="23.5,2.5 44.5,23.5 23.5,44.5 2.5,23.5" fill="#000000" stroke="#ffffff" stroke-width="5"/>${DROP_G}</svg>`;
  const LEGEND_BLUE_DROP    = `<svg width="38" height="38" viewBox="0 0 47 47" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><rect x="2" y="2" width="43" height="43" rx="6" fill="#4da2ff" stroke="#ffffff" stroke-width="5"/>${DROP_G}</svg>`;
  const LEGEND_GREEN_DROP   = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="forced-color-adjust:none;-webkit-forced-color-adjust:none"><circle cx="19" cy="19" r="16" fill="#22c55e" stroke="#ffffff" stroke-width="3"/><g transform="translate(0 -4.5) scale(0.81)">${DROP_G}</g></svg>`;
  const connectedAddr = getState().address;

  const allWallets = getSuiWallets();
  if (!allWallets.length) return '';

  const isGreen = (w: Wallet) => {
    const stored: string[] = (() => { try { return JSON.parse(localStorage.getItem(`ski:wallet-keys:${w.name}`) || '[]') as string[]; } catch { return []; } })();
    return w.accounts.length === 0 && stored.length === 0;
  };

  let rowIdx = 0;

  const wrapScroll = (items: string) =>
    `<div class="ski-legend-scroll">${items}</div>`;

  // Build the dedicated "New Passki" row for the green tier (no WaaP logo).
  // Always available immediately on boot even before WaaP's async preflight finishes.
  const buildWaapCreateRow = () => {
    const waapWallet = allWallets.find(w => /waap/i.test(w.name));
    const wName = waapWallet?.name || 'WaaP';
    const html = `<div class="ski-legend-row ski-legend-row--create-waap" data-legend-idx="${rowIdx}" data-legend-wallet="${esc(wName)}" data-legend-create-waap="true" tabindex="0" role="option" aria-selected="false"><span class="ski-legend-shape">${LEGEND_GREEN}</span><span class="ski-legend-row-mid"><span class="ski-legend-name ski-legend-name--wallet">New Passki</span></span></div>`;
    rowIdx++;
    return html;
  };

  // Without Splash: one row per stored address (with SuiNS + hex), green circle for unused wallets.
  // Sorted: diamond (addr, no SuiNS) → blue square (addr + SuiNS) → green circle (never used).
  // WaaP without address is omitted from regular entries; the dedicated
  // WaaP row below keeps it pinned as the first green-tier action.
  if (!splashActive) {
    type Entry = { walletName: string; icon: string; address: string | null; suinsName: string | null; tier: 0 | 1 | 2 };
    const entries: Entry[] = [];
    for (const w of allWallets) {
      const liveAddrs = (w.accounts as unknown as { address: string }[]).map((a) => a.address);
      const stored: string[] = (() => { try { return JSON.parse(localStorage.getItem(`ski:wallet-keys:${w.name}`) || '[]') as string[]; } catch { return []; } })();
      const addrs = [...new Set([...liveAddrs, ...stored])];
      if (addrs.length === 0) {
        // Unused wallets (Backpack, Phantom, etc.) live inside the 1-tap New Passki launchpad —
        // keep only the single green New Passki row in the legend.
        continue;
      } else {
        for (const addr of addrs) {
          const suinsName = suinsCache[addr] || (() => { try { return localStorage.getItem(`ski:suins:${addr}`); } catch { return null; } })() || null;
          entries.push({ walletName: w.name, icon: w.icon || '', address: addr, suinsName, tier: suinsName ? 1 : 0 });
        }
      }
    }
    const lastKeyinAddr = (() => { try { return localStorage.getItem('ski:last-keyin-addr'); } catch { return null; } })();
    entries.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      // Within the same tier, last-used address floats to top (becomes group head)
      if (lastKeyinAddr) {
        const aLast = a.address === lastKeyinAddr ? 0 : 1;
        const bLast = b.address === lastKeyinAddr ? 0 : 1;
        if (aLast !== bLast) return aLast - bLast;
      }
      const aW = /waap/i.test(a.walletName) ? 0 : 1;
      const bW = /waap/i.test(b.walletName) ? 0 : 1;
      if (aW !== bW) return aW - bW;
      return a.walletName.localeCompare(b.walletName);
    });
    const buildEntryRow = (e: Entry) => {
      const isConn = !!(e.address && e.address === connectedAddr);
      const shapeHtml = e.tier === 0
        ? (isConn ? LEGEND_DIAMOND_DROP : LEGEND_DIAMOND)
        : e.tier === 1
          ? (isConn ? LEGEND_BLUE_DROP : LEGEND_BLUE)
          : (isConn ? LEGEND_GREEN_DROP : LEGEND_GREEN);
      const social = socialIconSvg(e.walletName);
      const hasSuins = !!e.suinsName;
      const nameHtml = hasSuins
        ? (() => { const bare = e.suinsName!.replace(/\.sui$/, ''); return `<a href="https://passki.xyz/u/${encodeURIComponent(bare)}" target="_blank" rel="noopener" class="ski-legend-name">${esc(bare)}</a>`; })()
        : `<span class="ski-legend-name ski-legend-name--empty"></span>`;
      // Blue square (has SuiNS): show only name, no hex address
      // Black diamond (no SuiNS): show hex address
      const addrCell = hasSuins
        ? ''
        : e.address
          ? `<span class="ski-legend-addr" data-copy-addr="${esc(e.address)}" data-scan-addr="${esc(e.address)}" title="${esc(e.address)}">${esc(truncAddr(e.address))}</span>`
          : `<span class="ski-legend-name ski-legend-name--wallet">${esc(e.walletName)}</span>`;
      const iconCell = /waap/i.test(e.walletName) && e.address
        ? `<span class="ski-legend-wallet-icon ski-legend-social-icon">${waapProviderIcon(e.address)}</span>`
        : social
          ? `<span class="ski-legend-wallet-icon ski-legend-social-icon">${social}</span>`
          : (e.icon ? `<img class="ski-legend-wallet-icon" src="${esc(e.icon)}" alt="${esc(e.walletName)}">` : `<span></span>`);
      const addrAttr = e.address ? ` data-legend-addr="${esc(e.address)}"` : '';
      return `<div class="ski-legend-row" data-legend-idx="${rowIdx++}" data-legend-wallet="${esc(e.walletName)}"${addrAttr} tabindex="0" role="option" aria-selected="false"><span class="ski-legend-shape">${shapeHtml}</span>${iconCell}<span class="ski-legend-row-mid">${nameHtml}</span>${addrCell}</div>`;
    };

    // Group entries by tier with collapsible arrows
    const ARROW = `<button class="ski-legend-group-arrow" type="button" aria-label="Expand group">\u25B8</button>`;
    const tierGroups = new Map<number, Entry[]>();
    for (const e of entries) { const arr = tierGroups.get(e.tier) ?? []; arr.push(e); tierGroups.set(e.tier, arr); }
    let allHtml = '';
    for (const tier of [0, 1, 2]) {
      const group = tierGroups.get(tier);
      const extraBefore = tier === 2 ? buildWaapCreateRow() : '';
      if (!group || group.length === 0) {
        if (extraBefore) allHtml += extraBefore;
        continue;
      }
      const rowsHtml = group.map(buildEntryRow);
      if (extraBefore) rowsHtml.unshift(extraBefore);
      if (rowsHtml.length === 1) {
        allHtml += rowsHtml[0];
      } else {
        const hasBlueSquare = tierGroups.has(1) && (tierGroups.get(1)!.length > 0);
        // Blue-square groups (tier 1) always expanded; tier 2 opens when no blue-square exists
        const openClass = legendGroupOpen(`tier-${tier}`, (tier === 1) || (tier === 2 && !hasBlueSquare)) ? ' ski-legend-group--open' : '';
        allHtml += `<div class="ski-legend-group${openClass}" data-legend-group="tier-${tier}"><div class="ski-legend-group-head">${ARROW}${rowsHtml[0]}</div><div class="ski-legend-group-body"><div class="ski-legend-group-inner">${rowsHtml.slice(1).join('')}</div></div></div>`;
      }
    }
    return `<div class="ski-splash-legend">
    <div class="ski-legend-targets">${wrapScroll(allHtml)}</div>
  </div>`;
  }

  // Splash active — single green New Passki row at bottom (detected external wallets live in its launchpad)
  const walletRows = buildWaapCreateRow();

  // Splash is active — build full legend with sponsor header and covered addresses
  const name = suinsCache[auth!.address] || (() => { try { return localStorage.getItem(`ski:suins:${auth!.address}`); } catch { return null; } })();
  const sponsorDisplay = name ?? truncAddr(auth!.address);

  // Build address → wallet map for icon lookup
  const addrToWallet = new Map<string, Wallet>();
  for (const w of allWallets) {
    for (const acc of w.accounts) addrToWallet.set(acc.address, w);
    const stored: string[] = (() => { try { return JSON.parse(localStorage.getItem(`ski:wallet-keys:${w.name}`) || '[]') as string[]; } catch { return []; } })();
    for (const addr of stored) { if (!addrToWallet.has(addr)) addrToWallet.set(addr, w); }
  }

  const list = (auth!.sponsoredList ?? []).filter((e) => new Date(e.expiresAt).getTime() > Date.now());

  type LegendEntry = { entry: typeof list[0]; primaryName: string | null; tier: 0 | 1 | 2 };
  const annotated: LegendEntry[] = list.map((e) => {
    const primaryName = e.suinsName
      || suinsCache[e.address]
      || (() => { try { return localStorage.getItem(`ski:suins:${e.address}`); } catch { return null; } })()
      || null;
    const tier: 0 | 1 | 2 = !e.address ? 2 : primaryName ? 1 : 0;
    return { entry: e, primaryName, tier };
  });
  annotated.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    // Within same tier: WaaP-associated entries first
    const aWallet = addrToWallet.get(a.entry.address);
    const bWallet = addrToWallet.get(b.entry.address);
    const aW = aWallet && /waap/i.test(aWallet.name) ? 0 : 1;
    const bW = bWallet && /waap/i.test(bWallet.name) ? 0 : 1;
    return aW - bW;
  });

  const buildSponsoredRow = ({ entry: e, primaryName, tier }: LegendEntry) => {
    const isConn2 = !!(e.address && e.address === connectedAddr);
    const shapeHtml = tier === 2
      ? (isConn2 ? LEGEND_GREEN_DROP : LEGEND_GREEN)
      : tier === 1
        ? (isConn2 ? LEGEND_BLUE_DROP : LEGEND_BLUE)
        : (isConn2 ? LEGEND_DIAMOND_DROP : LEGEND_DIAMOND);
    const nameHtml = primaryName
      ? (() => { const bare = primaryName.replace(/\.sui$/, ''); return `<a href="https://passki.xyz/u/${encodeURIComponent(bare)}" target="_blank" rel="noopener" class="ski-legend-name">${esc(bare)}</a>`; })()
      : `<span class="ski-legend-name ski-legend-name--empty"></span>`;
    const wIcon = addrToWallet.get(e.address);
    const addrCell = `<span class="ski-legend-addr" data-copy-addr="${esc(e.address)}" data-scan-addr="${esc(e.address)}" title="${esc(e.address)}">${esc(truncAddr(e.address))}</span>`;
    const isWaapIcon = Boolean(wIcon && /waap/i.test(wIcon.name));
    const social = wIcon ? socialIconSvg(wIcon.name) : null;
    const iconCell = isWaapIcon && e.address
      ? `<span class="ski-legend-wallet-icon ski-legend-social-icon">${waapProviderIcon(e.address)}</span>`
      : social
        ? `<span class="ski-legend-wallet-icon ski-legend-social-icon">${social}</span>`
        : (!isWaapIcon && wIcon?.icon ? `<img class="ski-legend-wallet-icon" src="${esc(wIcon.icon)}" alt="${esc(wIcon.name)}">` : `<span></span>`);
    const walletAttr = wIcon ? ` data-legend-wallet="${esc(wIcon.name)}"` : '';
    const html = `<div class="ski-legend-row" data-legend-idx="${rowIdx}" data-legend-addr="${esc(e.address)}"${walletAttr} tabindex="0" role="option" aria-selected="false"><span class="ski-legend-shape">${shapeHtml}</span><span class="ski-legend-row-mid">${nameHtml}</span>${addrCell}${iconCell}</div>`;
    rowIdx++;
    return html;
  };

  // Group sponsored entries by tier with collapsible arrows
  const ARROW_S = `<button class="ski-legend-group-arrow" type="button" aria-label="Expand group">\u25B8</button>`;
  const sTierGroups = new Map<number, LegendEntry[]>();
  for (const le of annotated) { const arr = sTierGroups.get(le.tier) ?? []; arr.push(le); sTierGroups.set(le.tier, arr); }
  let sponsoredHtml = '';
  for (const tier of [0, 1, 2]) {
    const group = sTierGroups.get(tier);
    if (!group || group.length === 0) continue;
    const rowsHtml = group.map(buildSponsoredRow);
    if (rowsHtml.length === 1) {
      sponsoredHtml += rowsHtml[0];
    } else {
      const openClass = legendGroupOpen(`sponsored-${tier}`, tier === 2) ? ' ski-legend-group--open' : '';
      sponsoredHtml += `<div class="ski-legend-group${openClass}" data-legend-group="sponsored-${tier}"><div class="ski-legend-group-head">${ARROW_S}${rowsHtml[0]}</div><div class="ski-legend-group-body"><div class="ski-legend-group-inner">${rowsHtml.slice(1).join('')}</div></div></div>`;
    }
  }

  const targetsHtml = annotated.length === 0 && !walletRows
    ? `<span class="ski-legend-target ski-legend-target--open">all keys</span>`
    : wrapScroll(sponsoredHtml + walletRows);

  return `<div class="ski-splash-legend">
    <div class="ski-legend-header">
      <img src="${SUI_DROP_URI}" alt="" class="ski-legend-drop">
      <span class="ski-legend-sponsor">${esc(sponsorDisplay)}</span>
      <span class="ski-legend-verb">covers</span>
    </div>
    <div class="ski-legend-targets">${targetsHtml}</div>
  </div>`;
}

let activeLegendIdx = -1;
// Long-press detail lock: when true, hover doesn't update the right pane
let detailLocked = false;
let lockedWallet: Wallet | null = null;
// Remember which SKI modal row was selected before handing off to WaaP so
// closing WaaP (×) brings the user right back to the open SKI modal on that row.
let _waapReturnTarget: { createWaap?: boolean; addr?: string } | null = null;

function isWaapCancelError(err: unknown): boolean {
  const msg = _errMsg(err).toLowerCase();
  return /cancel|close|reject|abort|dismiss|no accounts authorized/.test(msg);
}

function restoreModalAfterWaapDismiss(): void {
  const target = _waapReturnTarget;
  _waapReturnTarget = null;
  if (!target) return;
  if (getState().status === 'connected' && /waap/i.test(getState().walletName)) return;
  openModal();
  requestAnimationFrame(() => {
    let row: HTMLElement | null = null;
    if (target.createWaap) {
      row = document.querySelector<HTMLElement>('.ski-legend-row[data-legend-create-waap="true"]');
    } else if (target.addr) {
      const targetNorm = normalizeSuiAddress(target.addr);
      row = Array.from(document.querySelectorAll<HTMLElement>('.ski-legend-row[data-legend-addr]'))
        .find((el) => el.dataset.legendAddr && normalizeSuiAddress(el.dataset.legendAddr) === targetNorm) ?? null;
    }
    if (row && row.dataset.legendIdx !== undefined) {
      activateLegendRow(Number(row.dataset.legendIdx));
    }
  });
}

window.addEventListener('ski:wallet-connected', () => {
  _waapReturnTarget = null;
});
window.addEventListener('ski:waap-modal-closed', () => {
  if (!_waapReturnTarget) return;
  setTimeout(() => {
    if (_waapReturnTarget && getState().status !== 'connected') {
      restoreModalAfterWaapDismiss();
    }
  }, 260);
});

/** A legend group's expanded state: what the user left it at, else the default. */
function legendGroupOpen(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(`ski:legend-open:${key}`);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch {}
  return fallback;
}

/** The login the menu has selected. Kept as the login itself: row numbers shift when another wallet loads. */
let selectedLogin: { addr: string; wallet: string; create?: boolean } | null = null;

/** Highlight exactly one legend row (or none). */
function highlightLegendRow(row: HTMLElement | null | undefined): void {
  document.querySelectorAll<HTMLElement>('.ski-legend-row').forEach((r) => {
    r.classList.toggle('active', r === row);
    r.setAttribute('aria-selected', r === row ? 'true' : 'false');
  });
  activeLegendIdx = row ? Number(row.dataset.legendIdx) : -1;
}

/** Highlight the selected login's row. Also run after every legend re-render. */
function markLegendSelection(): void {
  if (!selectedLogin) return;
  const rows = Array.from(document.querySelectorAll<HTMLElement>('.ski-legend-row'));
  if (selectedLogin.create) { highlightLegendRow(rows.find((r) => r.dataset.legendCreateWaap)); return; }
  const idx = legendIdxForDisplayed(
    rows.map((r) => ({ idx: Number(r.dataset.legendIdx), wallet: r.dataset.legendWallet, addr: r.dataset.legendAddr })),
    selectedLogin.addr, selectedLogin.wallet,
  );
  highlightLegendRow(rows.find((r) => r.dataset.legendIdx === String(idx)));
}

/** Select the login the detail card shows, so the highlighted row and the card always agree. */
function syncLegendSelection(displayedAddr: string, walletName: string): void {
  if (!displayedAddr) return; // no login on the card: keep the row the user picked
  selectedLogin = { addr: displayedAddr, wallet: walletName };
  markLegendSelection();
}

const WALLET_ICON_SLUSH = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg"><rect width="38" height="38" rx="8" fill="#0f172a"/><path d="M24.2 13.4c-1.1-1.3-2.9-2-5.1-2-3.4 0-5.8 1.8-5.8 4.4 0 2.5 1.8 3.7 5.2 4.4l1.5.3c2.2.5 3.1 1.1 3.1 2.2 0 1.4-1.5 2.4-3.7 2.4-2.1 0-3.7-.9-4.5-2.3l-2.3 1.4c1.2 2.1 3.6 3.4 6.7 3.4 3.9 0 6.6-2 6.6-5 0-2.5-1.6-4-5.2-4.7l-1.5-.3c-2.2-.4-3.1-1-3.1-2 0-1.1 1.1-1.9 3-1.9 1.5 0 2.7.5 3.4 1.4l1.7-1.7z" fill="#38bdf8"/></svg>`;
const WALLET_ICON_PHANTOM = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg"><rect width="38" height="38" rx="8" fill="#ab9ff2"/><path d="M19.4 9.5c-5.9 0-10.7 4.7-10.7 10.6 0 4.9 3.2 8.4 7.3 8.4 2.7 0 4.8-1.4 5.9-3.1.2 1.4 1.3 2.3 2.7 2.3 2.4 0 4.8-2.6 4.8-6.9 0-6.2-4.4-11.3-10-11.3zm-3.2 10.7c-.9 0-1.6-.9-1.6-2s.7-2 1.6-2 1.6.9 1.6 2-.7 2-1.6 2zm5.6 0c-.9 0-1.6-.9-1.6-2s.7-2 1.6-2 1.6.9 1.6 2-.7 2-1.6 2z" fill="#ffffff"/></svg>`;
const WALLET_ICON_BACKPACK = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg"><rect width="38" height="38" rx="8" fill="#18181b"/><path d="M15.2 11.5a3.8 3.8 0 017.6 0h1.4c2.8 0 5 2.2 5 5v9.8a2.7 2.7 0 01-2.7 2.7H11.5a2.7 2.7 0 01-2.7-2.7v-9.8c0-2.8 2.2-5 5-5h1.4zm1.8 0h4a2 2 0 00-4 0zm2 4.7a2.6 2.6 0 100 5.2 2.6 2.6 0 000-5.2zm-6.4 8.3v1.8h12.8v-1.8H12.6z" fill="#ef4444"/></svg>`;
const WALLET_ICON_SUIET = `<svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg"><rect width="38" height="38" rx="8" fill="#0ea5e9"/><path d="M19 8.5c-2.6 4.1-7.5 9.1-7.5 13.7a7.5 7.5 0 0015 0c0-4.6-4.9-9.6-7.5-13.7zm-2.4 13.6a1.4 1.4 0 110-2.8 1.4 1.4 0 010 2.8zm4.8 0a1.4 1.4 0 110-2.8 1.4 1.4 0 010 2.8z" fill="#ffffff"/></svg>`;

function detectWalletBrowserEnv() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isMobile = /Android|iPhone|iPad|iPod/i.test(ua);
  const navBrave = typeof navigator !== 'undefined'
    ? Boolean((navigator as { brave?: { isBrave?: unknown } }).brave?.isBrave)
    : false;
  const isBrave = navBrave || /\bBrave\b/i.test(ua);
  const extWallets = getSuiWallets().filter(
    (w) =>
      !/waap/i.test(w.name) &&
      w.name !== BRAVE_PASSKEY_WALLET_NAME &&
      w.name !== IMPORTED_LOCAL_WALLET_NAME,
  );
  const isWalletExplorer = isMobile && extWallets.length > 0;
  const isRegularMobile = isMobile && !isWalletExplorer;
  const isBraveMobile = isRegularMobile && isBrave;
  return { isMobile, isBrave, isWalletExplorer, isRegularMobile, isBraveMobile, extWallets };
}

/** Passkey-first sign-in pad — ranked by usage; see src/signin-pad.ts. */
function buildNewPasskiPadHtml(waapWalletName: string, view?: SigninPadView): string {
  const env = detectWalletBrowserEnv();
  return buildSigninPadHtml({
    waapWalletName,
    view,
    extWallets: env.extWallets.map((w) => ({ name: w.name, icon: w.icon })),
    isMobile: env.isMobile,
    walletHeading: env.isWalletExplorer ? 'In-App Wallet' : env.isRegularMobile ? 'Open In' : 'Wallet',
    icons: {
      passkey: SOCIAL_ICON_PASSKEY, google: SOCIAL_ICON_GOOGLE, x: SOCIAL_ICON_X, discord: SOCIAL_ICON_DISCORD,
      github: SOCIAL_ICON_GITHUB, email: SOCIAL_ICON_EMAIL, phone: SOCIAL_ICON_PHONE,
      slush: WALLET_ICON_SLUSH, backpack: WALLET_ICON_BACKPACK, suiet: WALLET_ICON_SUIET,
    },
  });
}

/** Anonymous, fire-and-forget count of which sign-in method was picked (method name only). */
function recordSigninChoice(method: string): void {
  try { navigator.sendBeacon('/api/signin-stat', JSON.stringify({ method })); } catch { /* never block sign-in */ }
}

/** `picked`: the user chose this row, so remember it. False when the menu chooses one itself on opening. */
function activateLegendRow(idx: number, picked = true) {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('.ski-legend-row'));
  const row = rows.find(r => r.dataset.legendIdx === String(idx));
  if (!row) return;
  selectedLogin = { addr: row.dataset.legendAddr || '', wallet: row.dataset.legendWallet || '', create: !!row.dataset.legendCreateWaap };
  highlightLegendRow(row);
  const walletName = row.dataset.legendWallet;
  if (picked && walletName) {
    try {
      localStorage.setItem('ski:last-keyin', walletName);
      if (row.dataset.legendAddr) localStorage.setItem('ski:last-keyin-addr', row.dataset.legendAddr);
    } catch {}
  }
  const detailEl = document.getElementById('ski-modal-detail');

  // The hovered legend address (if any) is passed as connectedAddr so it floats to top
  const hoverAddr = row.dataset.legendAddr || getState().address;

  if (detailEl) detailEl.classList.remove('ski-detail--key-hover');
  // "New Passki" row → passkey-first sign-in pad (passkey, Google, More, wallet, import)
  if (row.dataset.legendCreateWaap && detailEl) {
    const wallet = walletName ? getSuiWallets().find((w) => w.name === walletName) : null;
    const wName = walletName || wallet?.name || 'WaaP';
    const padHtml = buildNewPasskiPadHtml(wName);
    detailEl.innerHTML = `
      <div class="ski-detail-header ski-detail-header--keyed ski-detail-header--green ski-detail-header--split ski-detail-header--create-waap" data-detail-wallet="${esc(walletName || '')}" data-detail-create-waap="true" aria-label="Create a new passki">
        <div class="ski-detail-qr-col ski-detail-qr-col--pad">${padHtml}</div>
      </div>`;
    const qrSlot = document.getElementById('ski-qr-split-slot');
    if (qrSlot) qrSlot.innerHTML = '';
    activeDetailAddr = '';
    activeDetailSui = 0;
    activeDetailUsd = null;
    updateSkiDot('green-circle');
    renderModalLogo();
    return;
  }
  if (walletName) {
    const wallet = getSuiWallets().find((w) => w.name === walletName);
    if (wallet && detailEl) showKeyDetail(wallet, detailEl, hoverAddr);
  }
}

// ─── Balance cycler ──────────────────────────────────────────────────
//
// buildBalanceCyclerRows() renders the inner HTML for the cycler.
// mountBalanceCycler(el) mounts it onto any external element and keeps
// it in sync with the live portfolio via the externalCyclers registry
// (updated on every render() call).

function buildBalanceCyclerRows(): string {
  if (balView === 'usd') {
    const usdText = fmtUsd(app.usd);
    return `<div class="ski-header-bal-primary ski-header-bal-usd">${esc(usdText || '--')}</div>`;
  }
  const suiText = fmtSui(app.sui);
  return `<div class="ski-header-bal-primary ski-header-bal-sui">${esc(suiText)}<img src="${SUI_DROP_URI}" class="ski-header-bal-sui-icon" alt="SUI" aria-label="SUI"></div>`;
}

function buildDetailBalanceCyclerHtml(): string {
  return `<button type="button" id="ski-detail-balance-cycler" class="ski-detail-balance-cycler ski-balance-cycler" title="Toggle SUI / USD">${buildBalanceCyclerRows()}</button>`;
}

/** Single source of truth: update every balance display in unison. */
function syncBalanceDisplays() {
  const detailEl = document.getElementById('ski-detail-balance-cycler');
  if (detailEl) detailEl.innerHTML = buildBalanceCyclerRows();
  externalCyclers.forEach((el) => {
    if (document.contains(el)) el.innerHTML = buildBalanceCyclerRows();
    else externalCyclers.delete(el);
  });
  renderSkiBtn();
  renderModalLogo();
  renderSkiMenu();
}

// Registry of externally mounted cycler elements
const externalCyclers = new Set<HTMLElement>();

/**
 * Mount a live SUI/USD balance cycler onto any element.
 * The element becomes a styled, clickable toggle that auto-updates
 * whenever the portfolio refreshes.
 *
 * @returns unmount function — call it to detach and clean up
 */
export function mountBalanceCycler(el: HTMLElement): () => void {
  el.classList.add('ski-balance-cycler');
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.setAttribute('title', 'Toggle SUI / USD');
  el.innerHTML = buildBalanceCyclerRows();
  externalCyclers.add(el);

  function toggle(e: Event) {
    e.stopPropagation();
    balView = balView === 'sui' ? 'usd' : 'sui';
    try { localStorage.setItem('ski:bal-pref', balView); } catch {}
    syncBalanceDisplays();
  }
  function onKey(e: KeyboardEvent) { if (e.key === 'Enter' || e.key === ' ') toggle(e); }

  el.addEventListener('click', toggle);
  el.addEventListener('keydown', onKey as EventListener);

  return () => {
    externalCyclers.delete(el);
    el.removeEventListener('click', toggle);
    el.removeEventListener('keydown', onKey as EventListener);
    el.classList.remove('ski-balance-cycler');
    el.removeAttribute('role');
    el.removeAttribute('tabindex');
    el.removeAttribute('title');
  };
}

/** The deterministic lockin message — no nonce, so the same wallet always produces the same signature → same thunder key. */
function _thunderLockinMessage(address: string): string {
  return [`Lock in`, '', address].join('\n');
}

/** Shrink an element's font until its text fits on one line (down to `min` px). */
function fitOneLine(el: HTMLElement, min: number): void {
  if (!el.isConnected) return;
  el.style.fontSize = '';
  let size = parseFloat(getComputedStyle(el).fontSize) || 24;
  while (el.scrollWidth > el.clientWidth + 0.5 && size > min) {
    size -= 1;
    el.style.fontSize = `${size}px`;
  }
}

/** A stored, unexpired .SKI sign-in for this address. */
function hasLiveSkiSession(address: string): boolean {
  try {
    const s = JSON.parse(localStorage.getItem(`ski:session:${address}`) || 'null') as { expiresAt?: string } | null;
    return !!s?.expiresAt && new Date(s.expiresAt).getTime() > Date.now();
  } catch { return false; }
}

function isLockedIn(address: string): boolean {
  const ws = getState();
  if (!address || ws.status !== 'connected' || !ws.address) return false;
  return normalizeSuiAddress(ws.address) === normalizeSuiAddress(address) && hasLiveSkiSession(ws.address);
}

function syncLockinButton(btn: HTMLElement): void {
  const locked = isLockedIn(btn.dataset.lockinAddr || '');
  btn.classList.toggle('ski-detail-lockin-btn--locked', locked);
  btn.textContent = locked ? 'LOCKED IN' : 'LOCKIN';
  btn.setAttribute('aria-label', locked ? 'Locked in' : 'Lock In');
}

// Refresh every LOCKIN button when a session is signed or restored.
window.addEventListener('ski:locked-in', () => {
  document.querySelectorAll<HTMLElement>('[data-detail-lockin]').forEach(syncLockinButton);
});

/**
 * LOCKIN: make `wallet` the connected wallet (if it isn't), then sign the
 * .SKI session message. That signature is the owner proof the server checks
 * for the session agent, so "locked in" means the
 * device can actually prove it controls the address.
 */
async function lockInWallet(wallet: Wallet, address: string): Promise<void> {
  const ws = getState();
  const connectedHere = ws.status === 'connected' && ws.walletName === wallet.name
    && (!address || (!!ws.address && normalizeSuiAddress(ws.address) === normalizeSuiAddress(address)));
  if (connectedHere) {
    if (hasLiveSkiSession(ws.address)) { showToast('Already locked in'); return; }
    window.dispatchEvent(new CustomEvent('ski:request-signin'));
    return;
  }
  // Not connected to this wallet yet: connect, then sign once it reports in.
  // ski.ts already restores a stored session on connect (and auto-prompts
  // Keystone), so only ask for a fresh signature when neither applies.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onConnected = (ev: Event) => {
    window.removeEventListener('ski:wallet-connected', onConnected);
    if (timer) clearTimeout(timer);
    const a = (ev as CustomEvent<{ address?: string }>).detail?.address;
    if (!a || hasLiveSkiSession(a)) return;
    if (/keystone/i.test(getState().walletName || '')) return;
    window.dispatchEvent(new CustomEvent('ski:request-signin'));
  };
  window.addEventListener('ski:wallet-connected', onConnected);
  timer = setTimeout(() => window.removeEventListener('ski:wallet-connected', onConnected), 120_000);
  if (/waap/i.test(wallet.name)) await tryWaapProofConnect(wallet, address || undefined);
  else await selectWallet(wallet);
}

async function lockInIdentity(): Promise<void> {
  const ws = getState();
  if (ws.status !== 'connected' || !ws.address) return;
  const name = app.suinsName
    ? app.suinsName.replace(/\.sui$/, '') + '.sui'
    : truncAddr(ws.address);
  // Deterministic message — no random nonce. The signature is the thunder
  // encryption key seed, so it must be reproducible across sessions.
  const message = _thunderLockinMessage(ws.address);
  try {
    const result = await signPersonalMessage(new TextEncoder().encode(message));
    // Detect WaaP auth method from account label
    const isWaap = /waap/i.test(ws.walletName || '');
    const waapProvider = isWaap && ws.account?.label
      ? detectWaapProvider(ws.account.label)
      : null;
    // Cache proof locally (7-day expiry)
    const issuedAt = new Date().toISOString();
    const proof = {
      address: ws.address,
      suinsName: app.suinsName || null,
      signature: result.signature,
      message,
      issuedAt,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      walletName: ws.walletName || null,
      waapProvider,
    };
    try { localStorage.setItem('ski:session', JSON.stringify(proof)); } catch {}
    if (waapProvider) storeWaapProvider(ws.address, waapProvider);
    showToast(`Locked in as ${esc(name)}`);
    render();
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (!msg.toLowerCase().includes('reject')) showToast(msg || 'Signing failed');
  }
}

function renderModal(): void {
  if (!els.modal) return;
  const connectedName = getState().walletName;

  if (!modalOpen) {
    els.modal.innerHTML = '';
    return;
  }

  // Align modal right edge with the SKI button's right edge, top below the header
  const anchorEl = els.skiBtn || els.skiDot || els.widget;
  const anchorRect = anchorEl?.getBoundingClientRect();
  const modalRight = anchorRect
    ? Math.max(0, document.documentElement.clientWidth - anchorRect.right) // not innerWidth: that counts the scrollbar
    : 16;
  const modalTop = anchorRect
    ? Math.round(anchorRect.bottom + 8)
    : 61;
  // Match modal width to the SKI button bar width (left edge to right edge of bar)
  const barEl = els.widget || els.profile;
  const barWidth = barEl ? barEl.getBoundingClientRect().width : 0;
  const skiBtn = els.skiBtn || els.skiDot;
  const skiBtnRect = skiBtn?.getBoundingClientRect();
  // Width = from left edge of profile/widget to right edge of SKI button
  const totalBarWidth = (skiBtnRect && barEl)
    ? Math.round(skiBtnRect.right - barEl.getBoundingClientRect().left)
    : barWidth;
  const modalWidth = Math.max(totalBarWidth, 300);
  const widthStyle = modalWidth > 0 ? `width:${modalWidth}px;` : '';
  const modalPos = `right:${modalRight}px;top:${modalTop}px;${widthStyle}`;

  const wallets = getSuiWallets().sort((a, b) => {
    const aW = /waap/i.test(a.name) ? 0 : 1;
    const bW = /waap/i.test(b.name) ? 0 : 1;
    if (aW !== bW) return aW - bW;
    return a.name.localeCompare(b.name);
  });

  if (!wallets.length) {
    els.modal.innerHTML = `
      <div class="ski-modal-overlay open" id="ski-modal-overlay">
        <div class="ski-modal" style="animation:ski-modal-in .2s ease;${modalPos}">
          <div class="ski-modal-header">
            <div class="ski-modal-header-left">
              ${getInlineSkiSvg()}
              <div class="ski-modal-titles">
                <h2 class="ski-modal-title">${PASSKI_TITLE_HTML}</h2>
                <p class="ski-modal-tagline">once, everywhere</p>
              </div>
            </div>
            <button id="ski-modal-close">&times;</button>
          </div>
          <div class="ski-no-wallets">
            <p class="ski-no-wallets-msg">No Sui wallets detected.</p>
            <p class="ski-no-wallets-sub">Install a Sui wallet extension to get started.</p>
          </div>
        </div>
      </div>`;
    document.getElementById('ski-modal-close')?.addEventListener('click', closeModal);
    document.getElementById('ski-modal-overlay')?.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).id === 'ski-modal-overlay') closeModal();
    });
    return;
  }

  const layout = getModalLayout();
  const legendHtml = layout === 'splash' ? buildSplashLegend() : '';
  const leftColHtml = layout === 'splash'
    ? `<div class="ski-modal-legend-col${connectedName || legendHtml ? ' ski-modal-legend-col--live' : ''}">
          <div id="ski-legend-slot">${legendHtml}</div>
        </div>`
    : `<div class="ski-modal-legend-col ski-modal-legend-col--live">
          <div class="ski-modal-wallets">
            ${wallets.map((w) => {
              const social = socialIconSvg(w.name);
              const iconHtml = social
                ? `<span style="width:38px;height:38px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center">${social}</span>`
                : (w.icon ? `<img src="${esc(w.icon)}" alt="" style="width:38px;height:38px;border-radius:8px;flex-shrink:0">` : '<span style="width:38px;height:38px;flex-shrink:0"></span>');
              return `<button class="wk-dd-item${w.name === connectedName ? ' active' : ''}" data-wallet-name="${esc(w.name)}" type="button">
              ${iconHtml}
              <span class="ski-walletlist-name">${esc(w.name)}</span>
              ${walletListShape(w)}
            </button>`;
            }).join('')}
          </div>
        </div>`;

  // layout2 = clean embed mode — no settings strip
  // Splash slider lives tucked inside the settings gear drawer to keep the modal footer minimal.
  const settingsDrawer = layout !== 'layout2' ? `<div class="ski-settings-drawer" id="ski-settings-drawer" hidden>
      <div class="ski-settings-drawer-row">
        <span class="ski-settings-drawer-label">Splash view</span>
        <label class="ski-layout-toggle" title="${layout === 'splash' ? 'Switch to wallet list' : 'Switch to splash view'}">
          <input type="checkbox" id="ski-layout-check"${layout === 'splash' ? ' checked' : ''}>
          <span class="ski-layout-track"><span class="ski-layout-thumb"></span></span>
          <span class="ski-layout-label">Splash</span>
        </label>
      </div>
      <div id="ski-gear-slot"></div>
    </div>` : `<div id="ski-gear-slot"></div>`;

  const settingsStrip = layout !== 'layout2' ? `<div class="ski-modal-settings-strip">
      <div class="ski-gear-row" id="ski-gear-row-strip">
        <button class="ski-gear-btn" id="ski-gear-btn" type="button" title="Settings" aria-label="Settings" aria-expanded="false">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </button>
      </div>
    </div>` : '';

  // Splash button for the brand column header (activate / deactivate)
  const ws = getState();
  const isWaapHeader = /waap/i.test(ws.walletName) && !!ws.walletIcon && !!ws.address;
  const sponsorAuth = getSponsorState().auth;
  const isActiveSponsor = isSponsorActive() && sponsorAuth?.address === ws.address;
  let headerSplashHtml = '';
  if (ws.walletName) {
    if (isActiveSponsor) {
      const msLeft = new Date(sponsorAuth!.expiresAt).getTime() - Date.now();
      const daysLeft = Math.max(1, Math.ceil(msLeft / (24 * 60 * 60 * 1000)));
      headerSplashHtml = `<span class="ski-header-splash ski-header-splash--on">
          <button class="ski-header-splash-drop-btn" id="ski-header-splash-off" type="button" aria-label="Revoke Splash">
            <img src="${SUI_DROP_URI}" class="ski-header-splash-drop" aria-hidden="true">
          </button>
          <span class="ski-header-splash-days">${daysLeft}d</span>
        </span>`;
    } else if (!isSponsorActive()) {
      headerSplashHtml = `<span class="ski-header-splash">
          <button class="ski-header-splash-drop-btn" id="ski-header-splash-on" type="button" aria-label="Enable Splash">
            <img src="${SUI_DROP_URI}" class="ski-header-splash-drop" aria-hidden="true">
          </button>
        </span>`;
    }
  }

  els.modal.innerHTML = `
    <div class="ski-modal-overlay open" id="ski-modal-overlay">
      <div class="ski-modal" style="animation:ski-modal-in .2s ease;${modalPos}">
        <div class="ski-modal-header">
          <div class="ski-modal-header-brand">
            <div class="ski-modal-header-brand-top">
              <div class="ski-modal-header-left">
                <div class="ski-brand-logo-row">
                  <div class="ski-logo-btn-wrap">
                    <button type="button" id="ski-logo-btn" class="ski-logo-btn" title="Scan to open passki.xyz" aria-label="Show QR code for passki.xyz">
                      ${getInlineSkiSvg()}
                    </button>
                    <div id="ski-brand-pfp" class="ski-brand-pfp">${ws.address ? keyPfpHtml(ws.address, app.suinsName || null) : ''}</div>
                    <div id="ski-brand-balance" class="ski-brand-balance"></div>
                    <div id="ski-qr-popup" class="ski-qr-popup" hidden>
                      <img src="${SUI_SKI_QR_URI}" alt="passki.xyz QR code" class="ski-qr-img">
                      <span class="ski-qr-url">passki.xyz</span>
                    </div>
                  </div>
                </div>
                <div class="ski-modal-titles">
                  <h2 class="ski-modal-title">${app.suinsName ? PASSKI_TITLE_HTML : 'SKI'}</h2>
                  <p class="ski-modal-tagline">once, everywhere${headerSplashHtml}</p>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="ski-modal-col ski-modal-detail" id="ski-modal-detail"></div>
        <div class="ski-modal-body">
          <div id="ski-qr-split-slot"></div>
          ${leftColHtml}
          <div id="ski-other-keys-slot"></div>
        </div>
        ${settingsDrawer}
        ${settingsStrip}
      </div>
    </div>
  `;

  document.getElementById('ski-modal-close')?.addEventListener('click', closeModal);
  document.getElementById('ski-modal-overlay')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id === 'ski-modal-overlay') closeModal();
  });
  // Mount balance cycler on the brand balance slot
  headerCyclerUnmount?.();
  const headerBalEl = document.getElementById('ski-brand-balance');
  if (headerBalEl) headerCyclerUnmount = mountBalanceCycler(headerBalEl);

  // SKI logo → toggle USD/SUI balance view when connected with SuiNS; QR popup otherwise
  const logoBtn = document.getElementById('ski-logo-btn');
  const qrPopup = document.getElementById('ski-qr-popup');
  logoBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (getState().address && app.suinsName) {
      balView = balView === 'usd' ? 'sui' : 'usd';
      try { localStorage.setItem('ski:bal-pref', balView); } catch {}
      syncBalanceDisplays();
      return;
    }
    if (!qrPopup) return;
    const hidden = qrPopup.hasAttribute('hidden');
    qrPopup.toggleAttribute('hidden', !hidden);
  });
  // Close QR popup on outside click
  document.addEventListener('click', function closeQr(e) {
    if (!qrPopup || qrPopup.hasAttribute('hidden')) { document.removeEventListener('click', closeQr); return; }
    if (!qrPopup.contains(e.target as Node) && e.target !== logoBtn) {
      qrPopup.setAttribute('hidden', '');
      document.removeEventListener('click', closeQr);
    }
  });

  // Populate the detail pane immediately — no placeholder flash.
  // If connected, show that wallet; otherwise show the first blue-square
  // (has SuiNS name) wallet so the detail pane isn't empty.
  const connectedWallet = connectedName ? getSuiWallets().find((w) => w.name === connectedName) : null;
  const initialDetailEl = document.getElementById('ski-modal-detail');
  if (initialDetailEl && connectedWallet) {
    showKeyDetail(connectedWallet, initialDetailEl, getState().address);
  } else if (initialDetailEl && !connectedWallet) {
    // Find the first wallet+address that has a cached SuiNS name (blue square),
    // then fall back to first with any address (black diamond),
    // then fall back to WaaP (green circle).
    const allW = getSuiWallets();
    let defaultWallet: Wallet | null = null;
    let defaultAddr = '';
    let fallbackWallet: Wallet | null = null;
    let fallbackAddr = '';
    for (const w of allW) {
      const liveAddrs = (w.accounts as unknown as { address: string }[]).map((a) => a.address);
      const stored: string[] = (() => { try { return JSON.parse(localStorage.getItem(`ski:wallet-keys:${w.name}`) || '[]') as string[]; } catch { return []; } })();
      for (const addr of [...new Set([...liveAddrs, ...stored])]) {
        if (!fallbackWallet) { fallbackWallet = w; fallbackAddr = addr; }
        const name = (() => { try { return localStorage.getItem(`ski:suins:${addr}`); } catch { return null; } })();
        if (name) { defaultWallet = w; defaultAddr = addr; break; }
      }
      if (defaultWallet) break;
    }
    const pick = defaultWallet || fallbackWallet || allW.find(w => /waap/i.test(w.name)) || null;
    const pickAddr = defaultWallet ? defaultAddr : fallbackWallet ? fallbackAddr : '';
    if (pick) showKeyDetail(pick, initialDetailEl, pickAddr);
  }

  // Settings gear toggle — reveals Splash slider + wallet details drawer
  document.getElementById('ski-gear-btn')?.addEventListener('click', () => {
    const drawer = document.getElementById('ski-settings-drawer');
    const btn = document.getElementById('ski-gear-btn');
    if (!drawer) return;
    const open = !drawer.hidden;
    drawer.hidden = open;
    btn?.setAttribute('aria-expanded', String(!open));
    btn?.classList.toggle('active', !open);
  });

  // Layout toggle — persists preference and re-renders
  document.getElementById('ski-layout-check')?.addEventListener('change', (e) => {
    const splash = (e.target as HTMLInputElement).checked;
    try { localStorage.setItem('ski:modal-layout', splash ? 'splash' : 'list'); } catch {}
    renderModal();
  });

  // Header Splash drop — activate
  document.getElementById('ski-header-splash-on')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    try {
      const { wallet, account } = getState();
      if (!wallet || !account) throw new Error('No wallet connected');
      await activateSponsor(wallet, account);
      showToast('<img src="${SUI_DROP_URI}" class="toast-drop" aria-hidden="true"> Splash active &middot; 7 days', true);
      render();
      renderModal();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed';
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
      btn.disabled = false;
    }
  });

  // Header Splash button — revoke
  document.getElementById('ski-header-splash-off')?.addEventListener('click', () => {
    deactivateSponsor();
    showToast('Splash deactivated');
    render();
    renderModal();
  });

  if (layout === 'splash') {
    // Activate the legend row for the last key-in, connected wallet, or first row
    requestAnimationFrame(() => {
      const rows = Array.from(document.querySelectorAll<HTMLElement>('.ski-legend-row'));
      if (!rows.length) return;
      // Find the target row by last-keyin or connected wallet, then read its data-legend-idx
      let targetRow = rows[0];
      const lastKeyin = (() => { try { return localStorage.getItem('ski:last-keyin'); } catch { return null; } })();
      const lastKeyinAddr = (() => { try { return localStorage.getItem('ski:last-keyin-addr'); } catch { return null; } })();
      if (lastKeyin) {
        // Same address and wallet, else that wallet, else that address
        const sameAddr = lastKeyinAddr ? rows.filter(r => r.dataset.legendAddr === lastKeyinAddr) : [];
        const byAddr = sameAddr.find(r => r.dataset.legendWallet === lastKeyin);
        const byName = rows.find(r => r.dataset.legendWallet === lastKeyin);
        targetRow = byAddr || byName || sameAddr[0] || targetRow;
      } else if (connectedName) {
        const found = rows.find(r => r.dataset.legendWallet === connectedName);
        if (found) targetRow = found;
      }
      const targetIdx = parseInt(targetRow.dataset.legendIdx || '0', 10);
      activateLegendRow(targetIdx, false);
      // Populate right pane immediately ONLY when targetRow is NOT the New Passki
      // launchpad (otherwise showKeyDetail would clobber the 2×2 squares pad).
      const detailEl = document.getElementById('ski-modal-detail');
      if (detailEl && !targetRow.dataset.legendCreateWaap) {
        const wName = targetRow.dataset.legendWallet;
        const w = wName ? getSuiWallets().find((w) => w.name === wName) : null;
        if (w && wName !== connectedName) showKeyDetail(w, detailEl, targetRow.dataset.legendAddr || getState().address);
        else if (connectedName) {
          const cw = getSuiWallets().find((w) => w.name === connectedName);
          if (cw) showKeyDetail(cw, detailEl, getState().address);
        }
      }
    });
  } else {
    // List / layout2: show the connected wallet's detail immediately
    requestAnimationFrame(() => {
      const detailEl = document.getElementById('ski-modal-detail');
      const first = connectedName
        ? getSuiWallets().find((w) => w.name === connectedName) ?? getSuiWallets()[0]
        : getSuiWallets()[0];
      if (first && detailEl) showKeyDetail(first, detailEl, getState().address);
      document.querySelector<HTMLElement>(`.wk-dd-item[data-wallet-name="${CSS.escape(first?.name ?? '')}"]`)?.focus();
    });
  }
}

export function openModal(focusFirst = false) {
  // Close the SKI menu if open — modal and menu are mutually exclusive
  if (app.skiMenuOpen) { app.skiMenuOpen = false; }
  // Close the idle overlay if open — also mutually exclusive with modal
  if (_idleOverlay) {
    _idleOverlay.remove(); document.getElementById('ski-idle-card')?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active'); document.querySelector<HTMLElement>('.ski-header')?.style.removeProperty('--ski-header-w'); document.getElementById('wk-dd-ns-section')?.classList.remove('wk-dd-ns-section--elevated');
    try { localStorage.removeItem('ski:idle-open'); } catch {}
  }
  modalOpen = true;
  try { localStorage.setItem('ski:lift', '2'); } catch {}
  els.widget?.classList.add('ski-modal-active');
  _renderDotBtn();
  renderModal();
  // Defer portfolio refresh so its render() callback doesn't double-render the modal
  if (getState().address) requestAnimationFrame(() => refreshPortfolio(true));
  if (focusFirst) {
    requestAnimationFrame(() => {
      const active = document.querySelector<HTMLElement>('.ski-legend-row.active')
        ?? document.querySelector<HTMLElement>('.ski-legend-row');
      active?.focus();
    });
  }
}

function closeModal() {
  modalOpen = false;
  try { localStorage.setItem('ski:lift', '0'); } catch {}
  detailLocked = false;
  lockedWallet = null;
  activeDetailAddr = '';
  activeDetailSui = 0;
  activeDetailUsd = null;
  headerCyclerUnmount?.();
  headerCyclerUnmount = null;
  els.widget?.classList.remove('ski-modal-active');
  if (els.modal) els.modal.innerHTML = '';
  _renderDotBtn();
}

/**
 * Soft-deactivate the current wallet without calling its standard:disconnect.
 * Used internally when we want to switch away while keeping that wallet dormant.
 */
function deactivateCurrent(): void {
  const { walletName } = getState();
  if (/waap/i.test(walletName)) {
    deactivate(); // keep WaaP OAuth session alive
  } else if (getState().wallet) {
    // fire-and-forget full disconnect for non-WaaP wallets
    disconnect().catch(() => {});
  }
}

/**
 * WaaP-specific connect path: check for a fingerprint-encrypted cached proof
 * first.  If the same device previously authenticated as a WaaP address:
 *   1. If WaaP still has the account in-memory (dormant session) → activate
 *      directly, zero modals.
 *   2. If in-memory is empty but we have an OAuth snapshot → restore those
 *      localStorage keys and try a silent connect (WaaP finds its own session).
 *   3. If both fail → fall back to normal selectWallet() (OAuth modal opens).
 */
function getStoredWaapProviderMethod(address?: string): 'twitter' | 'google' | 'discord' | 'github' | 'email' | 'phone' | null {
  if (!address) return null;
  try {
    const raw = localStorage.getItem(`ski:waap-provider:${address}`);
    if (raw === 'x' || raw === 'twitter') return 'twitter';
    if (raw === 'google' || raw === 'discord' || raw === 'github' || raw === 'email' || raw === 'phone') return raw;
  } catch {}
  return null;
}

async function tryWaapProofConnect(wallet: Wallet, targetAddress?: string): Promise<void> {
  type RawAccount = { address: string; chains: readonly string[]; label?: string };
  const targetNorm = targetAddress ? normalizeSuiAddress(targetAddress) : null;

  // Fast path: WaaP already has the requested account in-memory — activate directly, zero network calls.
  const liveAccounts = wallet.accounts as unknown as RawAccount[];
  const liveMatch = targetNorm
    ? liveAccounts.find((a) => normalizeSuiAddress(a.address) === targetNorm)
    : liveAccounts[0];
  if (liveMatch) {
    closeModal();
    deactivateCurrent();
    activateAccount(wallet, liveMatch as import('@wallet-standard/base').WalletAccount);
    return;
  }

  let knownMethod = getStoredWaapProviderMethod(targetAddress);

  try {
    const [{ getDeviceId }, { getWaapProof, restoreWaapOAuth }] = await Promise.all([
      import('./fingerprint.js'),
      import('./waap-proof.js'),
    ]);
    const { visitorId } = await getDeviceId();
    const proof = await getWaapProof(visitorId);

    if (proof && (!targetNorm || normalizeSuiAddress(proof.address) === targetNorm)) {
      // Restore verified provider tag from device proof if localStorage was cleared.
      if (!knownMethod && proof.provider) {
        const p = proof.provider;
        if (p === 'x' || p === 'google' || p === 'discord' || p === 'github' || p === 'email' || p === 'phone') {
          storeWaapProvider(proof.address, p);
          knownMethod = p === 'x' ? 'twitter' : p;
        }
      }
      // Path 1: WaaP already has the account (session is dormant/alive in-memory).
      const cached = liveAccounts.find(
        (a) => normalizeSuiAddress(a.address) === normalizeSuiAddress(proof.address),
      );
      if (cached) {
        closeModal();
        deactivateCurrent();
        activateAccount(wallet, cached as import('@wallet-standard/base').WalletAccount);
        return;
      }

      // Path 2: Restore OAuth snapshot so WaaP can find its session for signing
      if (proof.oauthSnapshot) {
        restoreWaapOAuth(proof.oauthSnapshot);
      }
      closeModal();
      deactivateCurrent();
      try {
        await connect(wallet);
        return;
      } catch (err) {
        showToast('Reconnecting: ' + _errMsg(err));
        // Silent connect failed — fall through to locked/single-option login below
      }
    }
  } catch { /* fingerprint or import failure — fall through */ }

  // Relogin / account-switch flow:
  // If switching away from a different live WaaP account, sign out the iframe first so
  // WaaP doesn't return the wrong session. If this account has a verified provider tag,
  // lock WaaP to ONLY that 1 login option so relogging is 1-tap and accurate.
  _waapReturnTarget = { addr: targetAddress || '' };
  closeModal();
  const { logoutWaaPSession, configureWaaPLoginMethod } = await import('./waap.js');
  if (targetNorm && liveAccounts.length > 0) {
    try { await disconnect(); } catch {}
    await logoutWaaPSession();
  }
  const { locked, tag } = await configureWaaPLoginMethod(knownMethod ?? 'all');
  try {
    await connect(wallet, { skipSilent: true });
    _waapReturnTarget = null;
    const nextState = getState();
    if (locked && tag && nextState.status === 'connected' && nextState.address && /waap/i.test(nextState.walletName)) {
      storeWaapProvider(nextState.address, tag);
      render();
    }
  } catch (err) {
    restoreModalAfterWaapDismiss();
    if (!isWaapCancelError(err)) showToast('Failed to connect: ' + _errMsg(err));
  } finally {
    void configureWaaPLoginMethod('all');
  }
}

/** Extract a human-readable error message from any thrown value. */
function _errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try { return JSON.stringify(err); } catch { return String(err); }
}

async function selectWallet(wallet: Wallet) {
  // WaaP shortcut: if WaaP already has accounts in-memory, activate directly
  // instead of going through connect() which can throw in already-connected state.
  if (/waap/i.test(wallet.name) && wallet.accounts.length > 0) {
    closeModal();
    deactivateCurrent();
    activateAccount(wallet, wallet.accounts[0]);
    return;
  }

  closeModal();
  try {
    // When switching away from WaaP, use deactivate() (soft) rather than
    // disconnect() so WaaP's OAuth session stays alive for dormant reuse.
    // For all other wallets, do a full disconnect.
    const current = getState();
    if (current.wallet) {
      if (/waap/i.test(current.walletName)) {
        deactivate();
      } else {
        try { await disconnect(); } catch {}
      }
    }
    // Skip silent connect — this is always an explicit user action, so
    // go straight to the wallet's approval UI (Phantom popup, etc.).
    // autoReconnect() still uses silent for page-load restore.
    await connect(wallet, { skipSilent: true });
  } catch (err) {
    showToast('Failed to connect: ' + _errMsg(err));
  }
}

// ─── Portfolio (gRPC balance fetch + GraphQL SuiNS) ──────────────────

const USDC_TYPE   = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const NS_TYPE     = '0x5145494a5f5100e645e4b0aa950fa6b68f614e8c59e17bc5ded3495123a79178::ns::NS';
const WAL_TYPE    = '0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL';
// Known stablecoin coinTypes (grouped under $ icon)
const STABLE_TYPES = new Set([
  USDC_TYPE,
]);
// Extract short token name from coinType: "0xabc::module::NAME" → "NAME"
function coinShortName(coinType: string): string {
  const parts = coinType.split('::');
  return parts.length >= 3 ? parts[parts.length - 1] : coinType.slice(0, 8);
}
// Decimals per coinType — fetched on-chain and cached
// One-time purge of stale coin caches, bumped each time a cached
// field's interpretation changes. v7 purges cached wallet balances
// that previously included a retired coin.
try {
  if (!localStorage.getItem('ski:dec:v7')) {
    localStorage.removeItem('ski:decimals');
    localStorage.removeItem('ski:coin-meta');
    localStorage.removeItem('ski:token-prices');
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('ski:balances:') || k.startsWith('ski:card-bal:')) localStorage.removeItem(k);
    }
    localStorage.setItem('ski:dec:v7', '1');
    localStorage.removeItem('ski:dec:v6');
    localStorage.removeItem('ski:dec:v5');
  }
} catch {}
const _decimalsCache: Record<string, number> = {
  ...(() => { try { const c = JSON.parse(localStorage.getItem('ski:decimals') ?? '{}'); return typeof c === 'object' ? c : {}; } catch { return {}; } })(),
  // Hardcoded values always win
  [USDC_TYPE]: 6,
  [NS_TYPE]: 6,
  '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP': 6,
};
/** For showing a balance. Spending goes through spendDecimals, which never guesses. */
function coinDecimals(coinType: string): number {
  return _decimalsCache[coinType] ?? 9;
}
function spendDecimals(coinType: string): number {
  const d = /::sui::SUI$/.test(coinType) ? 9 : _decimalsCache[coinType];
  if (d === undefined) throw new Error('Still loading this coin. Try again in a moment.');
  return d;
}
const _coinMetaCache: Record<string, { name?: string; symbol?: string; iconUrl?: string }> = (() => {
  try { return JSON.parse(localStorage.getItem('ski:coin-meta') ?? '{}'); } catch { return {}; }
})();

async function _fetchMissingDecimals(coinTypes: string[]) {
  const unknown = coinTypes.filter(ct => !(ct in _decimalsCache) || !(ct in _coinMetaCache));
  if (!unknown.length) return;
  await Promise.all(unknown.map(async ct => {
    try {
      const r = await fetch(grpcUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'suix_getCoinMetadata', params: [ct] }),
      });
      const d = await r.json() as { result?: { decimals?: number; name?: string; symbol?: string; iconUrl?: string } };
      if (d.result) {
        if (d.result.decimals != null) _decimalsCache[ct] = d.result.decimals;
        _coinMetaCache[ct] = { name: d.result.name, symbol: d.result.symbol, iconUrl: d.result.iconUrl };
      }
    } catch {}
  }));
  try { localStorage.setItem('ski:decimals', JSON.stringify(_decimalsCache)); } catch {}
  try { localStorage.setItem('ski:coin-meta', JSON.stringify(_coinMetaCache)); } catch {}
}
/** Wallet coin balances for display */
export interface WalletCoin { symbol: string; balance: number; coinType: string; isStable: boolean }
let walletCoins: WalletCoin[] = [];
type CoinChip = { icon: string; val: number; html: string; key: string; colorCls: string; tooltip?: string };
const _coinChipsCache: CoinChip[] = [];
let selectedCoinSymbol: string | null = (() => {
  try { return (localStorage.getItem('ski:bal-pref') as string) === 'sui' ? null : 'USD'; } catch { return 'USD'; }
})();
let _userManuallySelectedCoin = false;
let pendingSendAmount = '';

// ─── Single-balance send ─────────────────────────────────────────────
// Liquid funds = USDC + SUI (minus a small gas reserve), shown and spent as
// one dollar balance. A send takes USDC first, then SUI, in one transaction.
const _SEND_SUI_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
const _SEND_SUI_GAS_RESERVE = 0.05; // SUI kept back for gas
function _liquidSources(): { usdcType: string | null; usdc: number; sui: number; suiPrice: number } {
  const usdcCoin = walletCoins.find(c => c.isStable && /::usdc::USDC$/.test(c.coinType) && c.balance > 0);
  const suiPrice = suiPriceCache?.price ?? 0;
  return {
    usdcType: usdcCoin?.coinType ?? null,
    usdc: usdcCoin?.balance ?? 0,
    sui: Math.max(0, app.sui - _SEND_SUI_GAS_RESERVE),
    suiPrice,
  };
}
/** Total spendable dollars across USDC + SUI. */
function _liquidUsd(): number {
  const l = _liquidSources();
  return l.usdc + l.sui * l.suiPrice;
}
/** Split a dollar amount into USDC-then-SUI parts (base units). Null if short. */
function _planLiquidSend(usd: number): Array<{ coinType: string; amount: bigint; symbol: string }> | null {
  const l = _liquidSources();
  if (usd <= 0) return null;
  const parts: Array<{ coinType: string; amount: bigint; symbol: string }> = [];
  let remaining = usd;
  if (l.usdcType && l.usdc > 0) {
    const fromUsdc = Math.min(remaining, l.usdc);
    parts.push({ coinType: l.usdcType, amount: BigInt(Math.floor(fromUsdc * 1e6 + 1e-3)), symbol: 'USDC' });
    remaining -= fromUsdc;
  }
  if (remaining > 0.000001) {
    if (l.suiPrice <= 0) return null;
    const suiNeeded = remaining / l.suiPrice;
    if (suiNeeded > l.sui * 1.0001) return null;
    const suiAmt = Math.min(suiNeeded, l.sui);
    parts.push({ coinType: _SEND_SUI_TYPE, amount: BigInt(Math.ceil(suiAmt * 1e9)), symbol: 'SUI' });
  }
  return parts.filter(p => p.amount > 0n);
}

// ─── Swap output ────────────────────────────────────────────────────
const SWAP_OUT_OPTIONS = [
  { key: 'usd',  label: 'USD',  coinType: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC', decimals: 6 },
  { key: 'sui',  label: 'SUI',  coinType: '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI', decimals: 9 },
  { key: 'gold', label: 'Gold', coinType: '0x9d297676e7a4b771ab023291377b2adfaa4938fb9080b8d12430e4b108b836a9::xaum::XAUM', decimals: 9 },
] as const;
let swapOutputKey: string = (() => { try { return localStorage.getItem('ski:swap-out') || 'usd'; } catch { return 'usd'; } })();
function _persistSwapOutput() { try { localStorage.setItem('ski:swap-out', swapOutputKey); } catch {} }
let _swapQuotes: Record<string, { returnAmount: string; quote: unknown }> = {}; // key → quote
let _swapQuoteTimer: ReturnType<typeof setTimeout> | null = null;
let _swapSelectOpen = false;
const _BF_AGG = 'https://aggregator.api.sui-prod.bluefin.io';
const _BF_SOURCES = 'deepbook_v3,bluefin,momentum,cetus,aftermath,flowx,flowx_v3,kriya,kriya_v3,turbos';

function _getSwapInCoinType(): string {
  const sym = selectedCoinSymbol ?? 'SUI';
  if (sym === 'USD' || sym === 'USDC') return SWAP_OUT_OPTIONS[0].coinType;
  if (sym === 'SUI') return SWAP_OUT_OPTIONS[1].coinType;
  const wc = walletCoins.find(c => c.symbol === sym);
  return wc?.coinType ?? SWAP_OUT_OPTIONS[1].coinType;
}
function _getSwapInDecimals(): number {
  const ct = _getSwapInCoinType();
  return coinDecimals(ct);
}

async function _fetchSwapQuote(amountInDecimal: string, tokenIn: string, tokenOut: string) {
  const params = new URLSearchParams({ amount: amountInDecimal, from: tokenIn, to: tokenOut, sources: _BF_SOURCES });
  const res = await fetch(`${_BF_AGG}/v2/quote?${params}`);
  if (!res.ok) return null;
  const q = await res.json() as { returnAmount?: string; [k: string]: unknown };
  if (!q.returnAmount || Number(q.returnAmount) <= 0) return null;
  return { returnAmount: q.returnAmount!, quote: q };
}

function _fmtUsd(amt: number): string {
  if (amt <= 0) return '0';
  if (amt < 100) return amt.toFixed(2);
  if (amt < 10_000) return amt.toFixed(0);
  return (amt / 1_000).toFixed(1) + 'k';
}

const _SWAP_ICONS: Record<string, string> = {
  usd: '<svg viewBox="0 0 20 20" width="22" height="22"><circle cx="10" cy="10" r="9" fill="#22c55e" stroke="#fff" stroke-width="1.5"/><text x="10" y="10" text-anchor="middle" dominant-baseline="central" font-size="11" font-weight="700" fill="#fff">$</text></svg>',
  sui: `<img src="${SUI_DROP_URI}" width="22" height="22" style="vertical-align:middle" alt="SUI">`,
  gold: `<img src="${AU_ICON_URI}" width="22" height="22" style="vertical-align:middle;border-radius:50%" alt="Au">`,
};

function _quoteToUsd(key: string, returnAmount: string): string {
  const amt = Number(returnAmount);
  if (amt <= 0) return '';
  if (key === 'usd') return `$${_fmtUsd(amt)}`;
  if (key === 'sui') {
    const p = suiPriceCache?.price ?? 0;
    return p > 0 ? `$${_fmtUsd(amt * p)}` : `${_fmtUsd(amt)} SUI`;
  }
  if (key === 'gold') {
    const p = getTokenPrice('XAUM') ?? 0;
    return p > 0 ? `$${_fmtUsd(amt * p)}` : `${_fmtUsd(amt)} XAUm`;
  }
  return _fmtUsd(amt);
}

function _renderSwapSelect() {
  const el = document.getElementById('wk-swap-select');
  if (!el) return;
  const inType = _getSwapInCoinType();
  const selected = SWAP_OUT_OPTIONS.find(o => o.key === swapOutputKey)!;
  const selectedQuote = _swapQuotes[swapOutputKey];
  const selDisplay = selectedQuote ? _quoteToUsd(swapOutputKey, selectedQuote.returnAmount) : '';
  const isSame = selected.coinType === inType;
  let optionsHtml = '';
  const _outUsdTip = (key: string, label: string) => {
    const chip = _coinChipsCache.find(c => c.colorCls === `wk-coin-item--${key}`);
    if (chip && chip.val > 0) {
      const usd = chip.val < 100 ? chip.val.toFixed(2) : chip.val < 10_000 ? chip.val.toFixed(0) : (chip.val / 1_000).toFixed(1) + 'k';
      return `$${usd} ${label}`;
    }
    if (key === 'sui' && app.sui > 0) {
      const p = suiPriceCache?.price ?? 0;
      const usd = p > 0 ? app.sui * p : 0;
      return usd > 0 ? `$${usd < 100 ? usd.toFixed(2) : usd.toFixed(0)} ${label}` : label;
    }
    return label;
  };
  if (_swapSelectOpen) {
    optionsHtml = '<div class="wk-swap-options">';
    for (const o of SWAP_OUT_OPTIONS) {
      const activeCls = o.key === swapOutputKey ? ' wk-swap-opt--active' : '';
      optionsHtml += `<button class="wk-swap-opt wk-swap-opt--${o.key}${activeCls}" data-key="${esc(o.key)}" type="button" title="${esc(_outUsdTip(o.key, o.label))}">${_SWAP_ICONS[o.key] ?? ''}</button>`;
    }
    optionsHtml += '</div>';
  }

  el.innerHTML = `<button class="wk-swap-trigger wk-swap-trigger--${swapOutputKey}" type="button" id="wk-swap-trigger" title="${esc(_outUsdTip(swapOutputKey, selected.label))}">${_SWAP_ICONS[swapOutputKey] ?? ''}</button>${optionsHtml}`;
}

function _updateSwapEstimates() {
  // Update all option labels with latest quotes
  _renderSwapSelect();
}

function _usdToTokenAmount(usdVal: number): number {
  const sym = selectedCoinSymbol ?? 'SUI';
  if (sym === 'USD' || sym === 'USDC') return usdVal;
  // Any stable coin (AUSD, etc.) is 1:1 with USD
  const coin = walletCoins.find(c => c.symbol === sym);
  if (coin?.isStable) return usdVal;
  if (sym === 'SUI') {
    const p = suiPriceCache?.price ?? 0;
    return p > 0 ? usdVal / p : 0;
  }
  const tp = getTokenPrice(sym);
  return tp && tp > 0 ? usdVal / tp : 0;
}

function _debounceSwapQuote() {
  if (_swapQuoteTimer) clearTimeout(_swapQuoteTimer);
  _swapQuotes = {};
  _updateSwapEstimates();
  const val = pendingSendAmount;
  if (!val || Number(val) <= 0) return;
  const usdVal = Number(val);
  const tokenAmount = _usdToTokenAmount(usdVal);
  if (tokenAmount <= 0) return;
  const inType = _getSwapInCoinType();
  const amtDec = String(BigInt(Math.floor(tokenAmount * Math.pow(10, _getSwapInDecimals()))));
  _swapQuoteTimer = setTimeout(async () => {
    const fetches = SWAP_OUT_OPTIONS.filter(o => o.coinType !== inType).map(async o => {
      try {
        const q = await _fetchSwapQuote(amtDec, inType, o.coinType);
        if (q) _swapQuotes[o.key] = q;
      } catch {}
    });
    await Promise.all(fetches);
    _updateSwapEstimates();
  }, SWAP_QUOTE_DEBOUNCE_MS);
}

function _isStableCoin(coinType: string): boolean {
  const name = coinShortName(coinType).toUpperCase();
  return name === 'USDC' || name === 'USDT' || name === 'DAI' || name === 'AUSD' || name === 'BUCK' || name === 'USDY';
}

function normalizeSuiAddress(addr: string): string {
  let hex = addr.startsWith('0x') ? addr.slice(2) : addr;
  hex = hex.padStart(64, '0');
  return '0x' + hex;
}

async function lookupSuiNS(address: string, opts?: { authoritativeOnly?: boolean; probe?: { ok: boolean; owned: string[] } }): Promise<string | null> {
  try {
    const normalized = normalizeSuiAddress(address);
    // Single round-trip: primary + owned SuinsRegistration NFTs.
    // If the user set a default, we return it. Otherwise we pick any
    // name NFT they hold — longest-expiry first, preferring names
    // whose NameRecord target actually resolves to the address (the
    // intended reverse lookup) but falling back to any owned name.
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `query($a:SuiAddress!){
          address(address:$a){
            defaultNameRecord { domain }
            objects(filter:{ type: "0xd22b24490e0bae52676651b4f56660a5ff8022a2576e0089f79b3c88d44e08f0::suins_registration::SuinsRegistration" }, first: 50) {
              nodes { contents { json } }
            }
          }
        }`,
        variables: { a: normalized },
      }),
    });
    const json = await res.json() as {
      data?: {
        address?: {
          defaultNameRecord?: { domain?: string };
          objects?: { nodes?: Array<{ contents?: { json?: Record<string, unknown> } }> };
        };
      };
    };
    const def = json?.data?.address?.defaultNameRecord?.domain;
    // Report what the address actually owns, so callers can drop a cached
    // name that doesn't belong to it.
    if (opts?.probe && json?.data?.address) {
      opts.probe.ok = true;
      for (const n of json.data.address.objects?.nodes ?? []) {
        const d = n?.contents?.json?.['domain_name'];
        if (typeof d === 'string') opts.probe.owned.push(d.endsWith('.sui') ? d : `${d}.sui`);
      }
    }
    if (def && typeof def === 'string') return def;

    // authoritativeOnly: refuse to fall back to heuristic paths. The
    // caller (usually refreshPortfolio, writing into app.suinsName)
    // would rather keep the prior-known primary than let a 120s poll
    // that randomly misses defaultNameRecord overwrite with a
    // fallback-ordered alternative (e.g. superteam beating brando).
    if (opts?.authoritativeOnly) return null;

    // Fallback: scan owned SuinsRegistration NFTs. Pick the one with
    // the latest expiration that hasn't already expired. Non-expiring
    // entries sort last. This captures names where the user just
    // hasn't bothered to run `set_default`.
    const nodes = json?.data?.address?.objects?.nodes ?? [];
    const now = Date.now();
    const candidates: Array<{ name: string; expiry: number }> = [];
    for (const n of nodes) {
      const j = n?.contents?.json;
      if (!j) continue;
      const domain = j['domain_name'] as string | undefined;
      const exp = Number(j['expiration_timestamp_ms'] ?? 0);
      if (!domain) continue;
      if (exp > 0 && exp < now) continue;
      candidates.push({ name: domain.endsWith('.sui') ? domain : `${domain}.sui`, expiry: exp || Infinity });
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.expiry - a.expiry);
      return candidates[0].name;
    }

    // Last-resort fallback: client-local cache first, then the
    // global server-side NameIndex. Catches the "target of a name
    // with no primary and no owned NFT" case. The global index is
    // populated by every visitor whenever their client resolves
    // `@name → address` anywhere in the app, so once anyone has ever
    // touched the name, all future visitors see it rendered properly.
    try {
      const { getTargetReverseName, fetchGlobalTargetReverse, rememberTargetReverse } = await import('./client/thunder.js');
      const local = getTargetReverseName(normalized);
      if (local) return `${local}.sui`;
      const globalNames = await fetchGlobalTargetReverse(normalized);
      if (globalNames.length > 0) {
        // Mirror the global hit into the local cache so subsequent
        // renders skip the network round-trip for this address.
        rememberTargetReverse(normalized, globalNames[0]);
        return `${globalNames[0]}.sui`;
      }
    } catch {}
    return null;
  } catch {
    return null;
  }
}

/**
 * Enroll every known wallet address as a Splash gas beneficiary.
 * Sweeps live accounts and localStorage-remembered addresses across all
 * registered wallet extensions, skipping the active sponsor's own address.
 * Returns the number of unique addresses queued. No-op if no sponsor is active.
 */
export function enrollAllKnownAddresses(): number {
  if (!isSponsorActive()) return 0;
  const sponsorAddr = getSponsorState().auth!.address;
  const seen = new Set<string>();
  for (const w of getSuiWallets()) {
    const live = (w.accounts as unknown as { address: string }[]).map((a) => a.address);
    const remembered: string[] = (() => {
      try { return JSON.parse(localStorage.getItem(`ski:wallet-keys:${w.name}`) || '[]'); } catch { return []; }
    })();
    for (const addr of [...live, ...remembered]) {
      if (addr && addr !== sponsorAddr && !seen.has(addr)) {
        seen.add(addr);
        addSponsoredEntry(addr).catch(() => {});
      }
    }
  }
  return seen.size;
}

let lastPortfolioMs = 0;
let portfolioInFlight = false;
let _lastMutationMs = (() => { try { return Number(sessionStorage.getItem('ski:last-mutation') ?? 0); } catch { return 0; } })();
function _setMutationMs() { _lastMutationMs = Date.now(); try { sessionStorage.setItem('ski:last-mutation', String(_lastMutationMs)); } catch {} }

// SUI/USD price cache — refreshed at most once every 5 minutes; seeded from localStorage so mobile survives Binance failures
let suiPriceCache: { price: number; fetchedAt: number } | null = (() => {
  try {
    const raw = localStorage.getItem('ski:sui-price');
    if (raw) {
      const p = JSON.parse(raw) as { price: number; fetchedAt: number };
      if (p.price > 0) return p; // use regardless of age — better than nothing
    }
  } catch {}
  return null;
})();

// Balance display preference: 'sui' shows SUI primary, 'usd' shows USD primary
let balView: 'sui' | 'usd' = (() => {
  try { return (localStorage.getItem('ski:bal-pref') as 'sui' | 'usd') || 'usd'; } catch { return 'usd'; }
})();
let _dwalletCheckInFlight = false;
type NetworkKey = 'sui' | 'btc' | 'sol' | 'eth';
let networkView: NetworkKey = (() => {
  try { const v = localStorage.getItem('ski:network-pref'); return v === 'btc' || v === 'sol' || v === 'eth' ? v : 'sui'; } catch { return 'sui'; }
})();

let _networkSelectOpen = false;
/** Hex address under the chain QR — hidden until the QR is tapped. */
let _chainAddrShown = false;
const _NETWORK_ICON_SUI = `<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17" fill="#4da2ff" stroke="white" stroke-width="3"/><g transform="translate(20,20) scale(0.065)" fill="white"><path d="M-85-85C-50-130 0-100 0-70C0-40-50-50-50-20C-50 10 0 0 40-30" stroke="white" stroke-width="30" fill="none" stroke-linecap="round"/></g></svg>`;
const _NETWORK_ICON_BTC = BTC_ICON_SVG;
const SOL_ICON_SVG = `<svg viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#0B1022" stroke="white" stroke-width="2.5"/><g transform="translate(-0.5,0.5) scale(0.85)"><path d="M32.437 21.745a.47.47 0 00-.577-.245H11.909c-.364 0-.546.45-.289.714l3.943 4.041a.47.47 0 00.577.245H36.091c.364 0 .546-.451.289-.714l-3.943-4.041z" fill="url(#sol1)"/><path d="M15.563 29.268a.47.47 0 01.576-.244h19.952c.364 0 .546.449.289.711l-3.943 4.022a.47.47 0 01-.576.243H11.909c-.364 0-.546-.449-.289-.711l3.943-4.021z" fill="url(#sol2)"/><path d="M15.563 14.244A.47.47 0 0116.139 14h19.952c.364 0 .546.449.289.711l-3.943 4.021a.47.47 0 01-.576.244H11.909c-.364 0-.546-.449-.289-.711l3.943-4.021z" fill="url(#sol3)"/></g><defs><linearGradient id="sol1" x1="28.4" y1="8.49" x2="14.03" y2="35.32" gradientUnits="userSpaceOnUse"><stop stop-color="#00FFA3"/><stop offset="1" stop-color="#DC1FFF"/></linearGradient><linearGradient id="sol2" x1="28.4" y1="8.51" x2="14.14" y2="35.27" gradientUnits="userSpaceOnUse"><stop stop-color="#00FFA3"/><stop offset="1" stop-color="#DC1FFF"/></linearGradient><linearGradient id="sol3" x1="28.4" y1="8.51" x2="14.14" y2="35.27" gradientUnits="userSpaceOnUse"><stop stop-color="#00FFA3"/><stop offset="1" stop-color="#DC1FFF"/></linearGradient></defs></svg>`;
const ETH_ICON_SVG = `<svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#627eea" stroke="white" stroke-width="2.5"/><g transform="translate(10,3.5) scale(0.037)"><path d="M269.9 325.2L0 447.8l269.9 159.6 270-159.6z" fill="#fff" opacity="0.6"/><path d="M0.1 447.8l269.9 159.6V0z" fill="#fff" opacity="0.45"/><path d="M270 0v607.4l269.9-159.6z" fill="#fff" opacity="0.8"/><path d="M0 499l269.9 380.4V658.5z" fill="#fff" opacity="0.45"/><path d="M269.9 658.5v220.9L540 499z" fill="#fff" opacity="0.8"/></g></svg>`;
const _NETWORK_OPTIONS: Array<{ key: NetworkKey; label: string; icon: string }> = [
  { key: 'sui', label: 'Sui', icon: `<img src="${SUI_DROP_URI}" class="wk-dd-address-network-icon" alt="Sui">` },
  { key: 'btc', label: 'Bitcoin', icon: `<img src="${BTC_ICON_URI}" class="wk-dd-address-network-icon" alt="BTC">` },
  { key: 'sol', label: 'Solana', icon: `<span class="wk-dd-address-network-icon">${SOL_ICON_SVG}</span>` },
  { key: 'eth', label: 'Ethereum (+ Base & every EVM chain)', icon: `<span class="wk-dd-address-network-icon">${ETH_ICON_SVG}</span>` },
];

/** IKA dWallet addresses this wallet actually has (from Rumble). */
function _ikaAddrs() { return { btc: app.btcAddress || '', eth: app.ethAddress || '', sol: app.solAddress || '' }; }
/** Chain shown beside the QR — a saved BTC/SOL/ETH choice falls back to Sui until that address exists. */
function _netView(): NetworkKey { return effectiveNetworkView(networkView, _ikaAddrs()); }

const _SQUID_TAB_HTML = `<button class="wk-dd-network-opt wk-dd-network-opt--squid" data-network-rumble="true" type="button" title="Rumble: get your own Bitcoin, Ethereum &amp; Solana addresses" aria-label="Rumble: get Bitcoin, Ethereum and Solana addresses"><span class="wk-dd-address-network-icon wk-dd-squid-icon" aria-hidden="true">\ud83e\udd91</span></button>`;

function _renderNetworkSelect() {
  const el = document.getElementById('wk-network-select');
  if (!el) return;
  // Vertical chain tabs beside the QR — Sui on top; BTC/SOL/ETH only once Rumble has
  // created those addresses, otherwise one squid tab that starts Rumble.
  el.setAttribute('role', 'tablist');
  el.setAttribute('aria-orientation', 'vertical');
  // The Sui tab follows the balance view: green $ in USD mode, Sui drop in SUI mode
  const usdIcon = `<span class="wk-dd-address-network-icon"><svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17" fill="#22c55e" stroke="white" stroke-width="3"/><text x="20" y="20" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="22" font-weight="700" fill="white">$</text></svg></span>`;
  const active = _netView();
  el.innerHTML = chainTabsFor(_ikaAddrs()).map((key) => {
    if (key === 'squid') return _SQUID_TAB_HTML;
    const o = _NETWORK_OPTIONS.find((x) => x.key === key)!;
    const on = o.key === active;
    const isUsd = o.key === 'sui' && balView === 'usd';
    const icon = isUsd ? usdIcon : o.icon;
    const label = isUsd ? 'Sui (USD)' : o.label;
    return `<button class="wk-dd-network-opt wk-dd-network-opt--${isUsd ? 'usd' : o.key}${on ? ' wk-dd-network-opt--active' : ''}" data-network="${o.key}" type="button" role="tab" aria-selected="${on}" title="${label}">${icon}</button>`;
  }).join('');
}

// Token price cache — maps symbol → { price, fetchedAt }
// CoinGecko IDs for known Sui tokens
const _COINGECKO_IDS: Record<string, string> = { NS: 'suins-token', WAL: 'walrus-2', DEEP: 'deep', XAUM: 'matrixdock-gold', IKA: 'ika', SOL: 'solana', BTC: 'bitcoin', ETH: 'ethereum' };
// Conservative default prices so dust filtering works before live prices arrive.
// These are intentionally LOW — better to undervalue and filter dust than overvalue and show it.
const _DEFAULT_TOKEN_PRICES: Record<string, number> = { NS: 0.018, WAL: 0.069, DEEP: 0.026, XAUM: 4492, IKA: 0.003, SOL: 82, BTC: 100000, ETH: 3500 };
let tokenPriceCache: Record<string, { price: number; fetchedAt: number }> = (() => {
  try {
    const raw = localStorage.getItem('ski:token-prices');
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, { price: number; fetchedAt: number }>;
      // Filter out stale entries (> 1 hour)
      const now = Date.now();
      for (const k of Object.keys(parsed)) {
        if (!parsed[k]?.price || now - parsed[k].fetchedAt > TOKEN_PRICE_CACHE_TTL_MS) delete parsed[k];
      }
      return parsed;
    }
  } catch {}
  return {};
})();

function getTokenPrice(symbol: string): number | null { return tokenPriceCache[symbol]?.price ?? _DEFAULT_TOKEN_PRICES[symbol] ?? null; }
function getNsTokenPrice(): number | null { return getTokenPrice('NS'); }
/** SUI/USD with a sane fallback chain: live cache → static default → 0.
 *  Used anywhere a card or aggregator would otherwise zero out SUI
 *  value on a fresh render before suiPriceCache finishes seeding. */
/** True when this wallet's USDC and SUI can mint a name at `priceUsd`. */
function _canAffordMint(priceUsd: number): boolean {
  const usdc = walletCoins.find(c => c.symbol === 'USDC')?.balance ?? 0;
  return canAffordMint({ sui: app.sui, suiPrice: suiPriceCache?.price, usdc, priceUsd });
}
function getSuiPriceWithFallback(): number { return suiPriceCache?.price || 0; }

/** Fetch prices for all non-SUI, non-stable tokens via CoinGecko + DexScreener fallback. */
async function fetchTokenPrices(): Promise<void> {
  const now = Date.now();
  // Skip if all known tokens are fresh
  const stale = Object.keys(_COINGECKO_IDS).filter(s => !tokenPriceCache[s] || now - tokenPriceCache[s].fetchedAt > TOKEN_PRICE_STALE_MS);
  if (!stale.length) return;

  const cacheToken = (symbol: string, p: number) => {
    tokenPriceCache[symbol] = { price: p, fetchedAt: Date.now() };
  };
  const persist = () => {
    try { localStorage.setItem('ski:token-prices', JSON.stringify(tokenPriceCache)); } catch {}
  };

  // CoinGecko: fetch all known tokens in one call
  const cgIds = Object.entries(_COINGECKO_IDS).filter(([s]) => stale.includes(s));
  const cgIdStr = cgIds.map(([, id]) => id).join(',');
  try {
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=sui,${cgIdStr}&vs_currencies=usd`);
    if (r.ok) {
      const d = await r.json() as Record<string, { usd?: number }>;
      // Opportunistically update SUI price
      const suiP = d.sui?.usd;
      if (suiP && Number.isFinite(suiP) && suiP > 0 && (!suiPriceCache || Date.now() - suiPriceCache.fetchedAt > 60_000)) {
        suiPriceCache = { price: suiP, fetchedAt: Date.now() };
        try { localStorage.setItem('ski:sui-price', JSON.stringify(suiPriceCache)); } catch {}
      }
      for (const [symbol, cgId] of cgIds) {
        const p = d[cgId]?.usd;
        if (p && Number.isFinite(p) && p > 0) cacheToken(symbol, p);
      }
    }
  } catch {}

  // DexScreener fallback for any still-missing tokens
  const dexTargets: [string, string][] = [
    ['NS', NS_TYPE],
    ['WAL', WAL_TYPE],
  ];
  for (const [symbol, coinType] of dexTargets) {
    if (tokenPriceCache[symbol] && now - tokenPriceCache[symbol].fetchedAt < TOKEN_PRICE_STALE_MS) continue;
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${coinType}`);
      if (r.ok) {
        const d = await r.json() as { pairs?: Array<{ priceUsd?: string }> };
        const p = parseFloat(d.pairs?.[0]?.priceUsd ?? '');
        if (Number.isFinite(p) && p > 0) cacheToken(symbol, p);
      }
    } catch {}
  }

  persist();
}

async function fetchSuiPrice(): Promise<number | null> {
  const now = Date.now();
  if (suiPriceCache && now - suiPriceCache.fetchedAt < TOKEN_PRICE_STALE_MS) return suiPriceCache.price;

  const persist = (p: number) => {
    suiPriceCache = { price: p, fetchedAt: now };
    try { localStorage.setItem('ski:sui-price', JSON.stringify(suiPriceCache)); } catch {}
    return p;
  };

  const valid = (p: unknown): number => {
    const n = typeof p === 'string' ? parseFloat(p) : Number(p);
    if (!Number.isFinite(n) || n <= 0) throw new Error('invalid');
    return n;
  };

  // Race all sources simultaneously — fastest valid response wins
  const sources: Promise<number>[] = [
    fetch('https://api.binance.com/api/v3/ticker/price?symbol=SUIUSDT')
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((d: { price: string }) => valid(d.price)),
    fetch('https://api.coinbase.com/v2/prices/SUI-USD/spot')
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((d: { data?: { amount?: string } }) => valid(d.data?.amount)),
    fetch('https://api.bybit.com/v5/market/tickers?category=spot&symbol=SUIUSDT')
      .then(r => r.ok ? r.json() : Promise.reject())
      .then((d: { result?: { list?: Array<{ lastPrice: string }> } }) => valid(d.result?.list?.[0]?.lastPrice)),
  ];

  try {
    return persist(await Promise.any(sources));
  } catch { /* all failed — use stale cache */ }

  return suiPriceCache?.price ?? null;
}

/** Total portfolio value denominated in SUI. Falls back to raw SUI if no price. */
function getTotalSui(): number {
  const price = suiPriceCache?.price;
  if (!price || price <= 0) return app.sui;
  let totalUsd = app.sui * price + app.stableUsd;
  for (const c of walletCoins) {
    if (c.symbol === 'SUI' || c.isStable) continue;
    const tp = getTokenPrice(c.symbol);
    if (tp != null && tp > 0) totalUsd += c.balance * tp;
  }
  return totalUsd / price;
}

// Same-origin proxy (server relays to Helius with HELIUS_API_KEY) first.
// Public fallbacks kept as a lifeline if the proxy is down, but the
// browser should basically always be hitting /api/sol-rpc in practice
// since mainnet-beta 403s most origins and publicnode is rate-limited.
const SOL_RPCS = [
  '/api/sol-rpc',
  'https://solana-rpc.publicnode.com',
];

/** Fetch SOL balance for the IKA dWallet Solana address. Races multiple Solana RPCs. */
async function _fetchSolBalance(): Promise<void> {
  if (!app.solAddress) return;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [app.solAddress] });
  try {
    const result = await Promise.any(
      SOL_RPCS.map(url =>
        fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
          .then(r => r.json())
          .then((data: any) => {
            const lamports = data?.result?.value;
            if (typeof lamports !== 'number') throw new Error('no balance');
            return lamports;
          })
      ),
    );
    app.solBalance = result / 1e9;
  } catch { /* non-blocking */ }
}

/** Fetch native BTC balance from mempool.space via /api/balance/btc proxy. */
async function _fetchBtcBalance(): Promise<void> {
  if (!app.btcAddress) return;
  try {
    const r = await fetch(`/api/balance/btc/${encodeURIComponent(app.btcAddress)}`);
    if (!r.ok) return;
    const j = await r.json() as { sats?: number };
    if (typeof j.sats === 'number') app.btcBalance = j.sats / 1e8;
  } catch { /* non-blocking */ }
}

/** Fetch ETH native + USDC ERC-20 balance via Alchemy proxy. */
async function _fetchEthBalance(): Promise<void> {
  if (!app.ethAddress) return;
  try {
    const r = await fetch(`/api/balance/eth/${encodeURIComponent(app.ethAddress)}`);
    if (!r.ok) return;
    const j = await r.json() as { wei?: string; usdcRaw?: string };
    if (j.wei) {
      try { app.ethBalance = Number(BigInt(j.wei)) / 1e18; } catch {}
    }
    if (j.usdcRaw) {
      try { app.ethUsdc = Number(BigInt(j.usdcRaw)) / 1e6; } catch {}
    }
  } catch { /* non-blocking */ }
}

/** Fetch USDT-TRC20 balance via TronGrid proxy. TRX itself is rarely held. */
async function _fetchTronBalance(): Promise<void> {
  if (!app.ethAddress) return; // TRON addr derived from ETH
  const tronAddr = ethToTron(app.ethAddress);
  if (!tronAddr) return;
  try {
    const r = await fetch(`/api/balance/tron/${encodeURIComponent(tronAddr)}`);
    if (!r.ok) return;
    const j = await r.json() as { sun?: number; usdtRaw?: string };
    if (j.usdtRaw) {
      try { app.tronUsdt = Number(BigInt(j.usdtRaw)) / 1e6; } catch {}
    }
  } catch { /* non-blocking */ }
}

export async function refreshPortfolio(force = false) {
  const ws = getState();
  if (!ws.address) return;
  const now = Date.now();
  if (!force && portfolioInFlight) return;
  if (!force && now - lastPortfolioMs < 15_000) return;
  portfolioInFlight = true;
  lastPortfolioMs = now;
  const fetchedFor = ws.address; // capture before any await
  const nsProbe = { ok: false, owned: [] as string[] };

  try {
    // gRPC for all balances + SUI price + token prices + SuiNS + SOL/BTC/ETH/TRON balances in parallel
    const [allBalResult, suinsName, suiPrice] = await Promise.all([
      grpcClient.core.listBalances({ owner: fetchedFor }).catch(() => null),
      lookupSuiNS(fetchedFor, { authoritativeOnly: true, probe: nsProbe }),
      fetchSuiPrice(),
      fetchTokenPrices(),
      _fetchSolBalance(),
      _fetchBtcBalance(),
      _fetchEthBalance(),
      _fetchTronBalance(),
    ]);

    // Wallet switched while fetch was in-flight — discard stale result
    if (getState().address !== fetchedFor) return;

    // Preserve the last known-good portfolio when the balance call fails.
    // Treating a failed fetch as an empty balance set causes the open SKI menu
    // to redraw with incorrect totals a few seconds after initial render.
    if (!allBalResult?.balances) return;

    // Fetch decimals for any unknown coin types before parsing
    const balances = allBalResult?.balances ?? [];
    const coinTypes = balances.map(b => b.coinType).filter(Boolean);
    await _fetchMissingDecimals(coinTypes);
    // Re-check: the wallet can switch during that await too, and everything
    // below writes into the shared app state (name, balances).
    if (getState().address !== fetchedFor) return;

    let nextSui = 0;
    let nextNsBalance = 0;
    let stableTotal = 0;
    const newCoins: WalletCoin[] = [];
    for (const b of balances) {
      if (isRetiredCoin(b.coinType)) continue; // still in some wallets, worth nothing here
      const raw = Number(b.balance ?? 0);
      if (!Number.isFinite(raw) || raw <= 0) continue;
      const dec = coinDecimals(b.coinType);
      const bal = raw / Math.pow(10, dec);
      const isStable = _isStableCoin(b.coinType);
      if (isStable) stableTotal += bal;
      const symbol = b.coinType === '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
        ? 'SUI' : coinShortName(b.coinType);
      newCoins.push({ symbol, balance: bal, coinType: b.coinType, isStable });
      // Populate known app fields
      if (symbol === 'SUI') nextSui = bal;
      else if (symbol === 'NS') nextNsBalance = bal;
    }
    app.sui = nextSui;
    app.nsBalance = nextNsBalance;
    app.stableUsd = stableTotal;
    walletCoins = newCoins;
    appBalanceFetched = true;

    // Total USD = SUI value + stablecoins + all token values
    const suiUsd = suiPrice != null ? app.sui * suiPrice : null;
    let tokensUsd = 0;
    for (const c of newCoins) {
      if (c.symbol === 'SUI' || c.isStable) continue;
      const tp = getTokenPrice(c.symbol);
      if (tp != null && tp > 0) tokensUsd += c.balance * tp;
    }
    // Include Solana native SOL balance in total
    const solPrice = getTokenPrice('SOL');
    const solUsd = (solPrice && app.solBalance > 0) ? app.solBalance * solPrice : 0;
    // Cross-chain: BTC + ETH native + ERC-20 USDC + USDT-TRC20 (each $1 peg).
    const btcPrice = getTokenPrice('BTC');
    const ethPrice = getTokenPrice('ETH');
    const btcUsd = (btcPrice && app.btcBalance > 0) ? app.btcBalance * btcPrice : 0;
    const ethUsd = (ethPrice && app.ethBalance > 0) ? app.ethBalance * ethPrice : 0;
    const ethUsdcUsd = app.ethUsdc > 0 ? app.ethUsdc : 0;
    const tronUsdtUsd = app.tronUsdt > 0 ? app.tronUsdt : 0;
    const crossChainUsd = btcUsd + ethUsd + ethUsdcUsd + tronUsdtUsd;
    if (suiUsd != null) {
      app.usd = suiUsd + app.stableUsd + tokensUsd + solUsd + crossChainUsd;
    } else if (app.usd == null) {
      const nonNullTotal = app.stableUsd + tokensUsd + solUsd + crossChainUsd;
      app.usd = nonNullTotal > 0 ? nonNullTotal : null;
    }

    // Keep active detail balance in sync if it's showing the connected wallet
    if (activeDetailAddr && activeDetailAddr.toLowerCase() === fetchedFor.toLowerCase()) {
      activeDetailSui = app.sui;
      activeDetailUsd = app.usd;
    }

    if (suinsName) {
      app.suinsName = suinsName;
      try { localStorage.setItem(`ski:suins:${fetchedFor}`, suinsName); } catch {}
    } else if (nsProbe.ok && app.suinsName) {
      // No primary on-chain. Keep the prior name only if this address still
      // owns it (the default lookup is occasionally flaky); otherwise it's
      // left over from another wallet or a lookup, so drop it.
      const bare = (n: string) => n.replace(/\.sui$/i, '').toLowerCase();
      const cur = bare(app.suinsName);
      if (!nsProbe.owned.some((n) => bare(n) === cur)) {
        app.suinsName = '';
        delete suinsCache[fetchedFor];
        try { localStorage.removeItem(`ski:suins:${fetchedFor}`); } catch {}
      }
    }

    // Cache summary totals for instant display on next page load
    // Do NOT cache walletCoins — individual token chips should always come from live data
    try {
      localStorage.setItem(`ski:balances:${fetchedFor}`, JSON.stringify({
        sui: app.sui,
        stableUsd: app.stableUsd,
        usd: app.usd,
        t: Date.now(),
      }));
    } catch {}
    _liveBalancesFor = fetchedFor;
  } catch { /* keep existing */ }
  finally {
    portfolioInFlight = false;
    const nsInputActive = document.activeElement?.id === 'wk-ns-label-input';
    render();
    // Only notify card when balance includes SUI (complete, not partial)
    if (app.usd != null) window.dispatchEvent(new Event('ski:balance-updated'));
    if (nsInputActive) {
      skipNextFocusClear = true;
      requestAnimationFrame(() => {
        const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      });
    }
  }
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    refreshPortfolio();
  }, 120_000);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// ─── Copy Address ────────────────────────────────────────────────────

let copiedTimer: ReturnType<typeof setTimeout> | null = null;

function copyAddress() {
  // Copy the address for the currently selected network
  const addr = _netView() === 'btc'
    ? (app.btcAddress || app.ethAddress || getState().address)
    : _netView() === 'sol' ? (app.solAddress || getState().address)
    : _netView() === 'eth' ? (app.ethAddress || getState().address)
    : getState().address;
  if (!addr) return;
  navigator.clipboard?.writeText(addr).then(() => {
    if (copiedTimer) clearTimeout(copiedTimer);
    app.copied = true;
    render();
    copiedTimer = setTimeout(() => { app.copied = false; copiedTimer = null; render(); }, COPY_FEEDBACK_MS);
  }).catch(() => {});
}

// ─── Profile link ────────────────────────────────────────────────────

function getPrimaryHandleBare(): string {
  if (app.suinsName) return app.suinsName.replace(/\.sui$/i, '');
  if (app.passkiEthName) return app.passkiEthName.replace(/\.passki\.eth$/i, '');
  return '';
}

function skiHref(): string {
  const bare = getPrimaryHandleBare();
  if (bare) {
    return 'https://passki.xyz/u/' + encodeURIComponent(bare);
  }
  return 'https://passki.xyz';
}

// ─── Render: Widget Pill ─────────────────────────────────────────────

// Registry of externally mounted profile widgets (same pattern as externalCyclers)
const externalProfiles = new Set<HTMLElement>();

function _renderProfileEl(el: HTMLElement) {
  const ws = getState();

  // Disconnected: hide profile — SKI button handles connect
  if (!ws.address) {
    el.innerHTML = '';
    return;
  }

  // During hydration the shell cache already shows the correct profile —
  // skip re-render to avoid a flash (icon reload, layout shift).
  if (_hydrating && el.innerHTML.length > 0) return;

  // Connected: [icon(s)] [name/addr] [balance]
  const bareHandle = getPrimaryHandleBare();
  const hasHandle = !!bareHandle;
  const label = hasHandle ? bareHandle : truncAddr(ws.address);
  const labelClass = hasHandle ? 'wk-widget-title' : 'wk-widget-title is-address';

  // Wallet icon + optional social badge (badge is a sibling, not inside the clipped icon span)
  // The WaaP badge displays the locally-stored social provider (X / Google /
  // Discord / GitHub). When the badge SVG isn't ready yet — fresh session,
  // cleared cache, or the user hasn't reconnected since we started caching
  // providers — we render `?` as a placeholder that opens the provider
  // picker on click. Track that "WaaP is connected but provider unknown"
  // state so we can suppress the .sui.ski link until it's set.
  let iconHtml = '';
  let waapProviderReady = true;
  const isWaap = /waap/i.test(ws.walletName || '');
  const iconSrc = isWaap ? '/assets/waap-icon.svg' : ws.walletIcon;
  if (iconSrc) {
    const social = socialIconSvg(ws.walletName);
    const badgeSvg = isWaap ? _waapProviderBadgeSvg(ws.address) : '';
    if (isWaap && !badgeSvg) waapProviderReady = false;
    const badge = isWaap
      ? `<span class="ski-waap-x ski-waap-x--picker" data-provider-picker title="Change login method">${badgeSvg || '?'}</span>`
      : social ? `<span class="ski-waap-x">𝕏</span>` : '';
    iconHtml = `<span class="wk-widget-icon-wrap"><span class="wk-widget-method-icon${social || isWaap ? ' wk-widget-method-icon--social' : ''}"><img src="${esc(iconSrc)}" alt="${esc(ws.walletName)}" decoding="sync"></span>${badge}</span>`;
  }

  // IKA status populated from on-chain query, not localStorage

  // Only emit the .sui.ski link when BOTH the user has a SuiNS name AND
  // the identity is fully set up (WaaP provider known, or non-WaaP wallet).
  // If the WaaP badge is `?` the widget renders as a button — still in the
  // grid as a clickable choice (opens the provider picker via the badge),
  // but does NOT navigate to name.sui.ski before the social login is set.
  const profileReady = hasHandle && waapProviderReady;
  const skiUrl = profileReady ? `https://passki.xyz/u/${encodeURIComponent(label)}` : '';
  // Squid 🦑 is always rendered so the layout doesn't jump. Dimmed + greyscale
  // when the user has no IKA wallet yet — a visible-but-muted hint to Rumble.
  const squidDim = app.ikaWalletId ? '' : ';opacity:0.35;filter:grayscale(1)';
  const squidTitle = app.ikaWalletId ? 'Rumbled' : 'Rumble to provision cross-chain wallets';
  const innerHtml = `${iconHtml}
        <span class="wk-widget-label-wrap">
          <span class="${labelClass}">
            <span class="wk-widget-primary-name">${esc(label)}<span title="${squidTitle}" style="display:inline-block;width:1.1em;text-align:center${squidDim}">\ud83e\udd91</span></span>
          </span>
        </span>`;

  el.innerHTML = profileReady
    ? `<div class="wk-widget">
      <a class="wk-widget-btn connected" href="${skiUrl}" target="_blank" rel="noopener" title="${esc(label)}.passki.xyz">
        ${innerHtml}
      </a>
    </div>`
    : `<div class="wk-widget">
      <button class="wk-widget-btn connected" type="button" title="Open profile">
        ${innerHtml}
      </button>
    </div>`;
}

function renderWidget() {
  if (els.profile) _renderProfileEl(els.profile);
  externalProfiles.forEach((el) => {
    if (document.contains(el)) _renderProfileEl(el);
    else externalProfiles.delete(el);
  });
}

/**
 * Mount a live profile widget onto any element.
 * Shows the wallet icon, SuiNS name (or truncated address), and Ika badge.
 * Empty when disconnected.
 *
 * @returns unmount function — call it to detach and clean up
 */
export function mountProfile(el: HTMLElement): () => void {
  _renderProfileEl(el);
  externalProfiles.add(el);
  return () => { externalProfiles.delete(el); };
}

// ─── Render: Profile .SKI button ─────────────────────────────────────

function hasValidSkiSession(address: string): boolean {
  try {
    const raw = localStorage.getItem('ski:session');
    if (!raw) return false;
    const s = JSON.parse(raw) as { address: string; expiresAt: string };
    return s.address === address && new Date(s.expiresAt).getTime() > Date.now();
  } catch { return false; }
}

// Cross-chain `.eth` / `.passki.eth` summed balance (SUI + SOL + ETH + Base + BTC + all stables)
let ensMultiChainAddr = '';
let ensMultiChainName = '';
let ensMultiChainTotalUsd: number | null = null;
let ensMultiChainStablesUsd: number | null = null;
let ensMultiChainTooltip = '';
let ensMultiChainFetchedAt = 0;
let ensMultiChainInFlight: Promise<void> | null = null;

function resetEnsMultiChainBalance() {
  ensMultiChainAddr = '';
  ensMultiChainName = '';
  ensMultiChainTotalUsd = null;
  ensMultiChainStablesUsd = null;
  ensMultiChainTooltip = '';
  ensMultiChainFetchedAt = 0;
}

/**
 * Automatically plug `<label>.passki.eth` ENS records (SUI + IKA ETH/Base/SOL/BTC + URL)
 * right after setting a primary `.sui` name. Costs $0 ETH (1 off-chain Passki signature).
 */
async function _autoPlugPasskiEthForPrimary(domain: string, ownerAddress: string): Promise<void> {
  const ownerSui = normalizeSuiAddress(ownerAddress).toLowerCase();
  const bare = domain.replace(/\.sui$/i, '').trim().toLowerCase().replace(/_/g, '-').replace(/[^a-z0-9-]/g, '');
  if (bare.length < 3 || bare.length > 48) return;

  let cachedIka: { eth?: string; sol?: string; btc?: string } = {};
  try {
    const raw = localStorage.getItem(`ski:ika-addrs:${ownerAddress}`) || localStorage.getItem(`ski:ika-addrs:${ownerSui}`);
    if (raw) cachedIka = JSON.parse(raw) as { eth?: string; sol?: string; btc?: string };
  } catch {}

  const chains: Record<string, string> = { sui: ownerSui };
  const ethVal = (app.ethAddress || cachedIka.eth || '').trim().toLowerCase();
  const solVal = (app.solAddress || cachedIka.sol || '').trim();
  const btcVal = (app.btcAddress || cachedIka.btc || '').trim();
  if (ethVal) {
    chains.eth = ethVal;
    chains.base = ethVal;
  }
  if (solVal) chains.sol = solVal;
  if (btcVal) chains.btc = btcVal;
  const texts: Record<string, string> = { url: `https://passki.xyz/u/${bare}` };

  const fullName = `${bare}.passki.eth`;
  const timestamp = Date.now();
  const lines = [
    'Passki ENS Claim',
    `Name: ${fullName}`,
    `Owner: ${ownerSui}`,
    `Timestamp: ${timestamp}`,
    `Chains: ${Object.entries(chains).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',')}`,
    `Texts: ${Object.entries(texts).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',')}`,
  ];
  try {
    showToast(`Sign once to plug ${fullName} ENS records ($0 ETH)\u2026`);
    const signed = await signPersonalMessage(new TextEncoder().encode(lines.join('\n')));
    const res = await fetch('/api/ens/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        label: bare,
        parent: 'passki.eth',
        ownerSui,
        timestamp,
        signature: signed.signature,
        chains,
        texts,
      }),
    });
    const data = (await res.json()) as { ok?: boolean; error?: string; record?: unknown };
    if (!res.ok || !data.ok || !data.record) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    window.dispatchEvent(new CustomEvent('ski:ens-record-updated', { detail: { record: data.record } }));
    void refreshEnsMultiChainBalance(true);
    const plugged = Object.keys(chains).map((k) => k.toUpperCase()).join('/');
    showToast(`\u2713 ${fullName} plugged (${plugged}) \u2014 $0 ETH`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes('reject')) {
      showToast(`ENS plug skipped: ${msg} (tap .passki.eth anytime)`);
    }
  }
}

export async function refreshEnsMultiChainBalance(force = false): Promise<void> {
  const ws = getState();
  const addr = ws.address?.toLowerCase() || '';
  if (!addr || !/^0x[0-9a-f]{64}$/.test(addr)) return;
  if (ensMultiChainAddr && ensMultiChainAddr !== addr) resetEnsMultiChainBalance();
  if (!force && ensMultiChainFetchedAt && Date.now() - ensMultiChainFetchedAt < 20_000) return;
  if (ensMultiChainInFlight) return ensMultiChainInFlight;

  ensMultiChainInFlight = (async () => {
    try {
      const qs = new URLSearchParams({ address: addr });
      if (app.ethAddress) qs.set('eth', app.ethAddress);
      if (app.solAddress) qs.set('sol', app.solAddress);
      if (app.btcAddress) qs.set('btc', app.btcAddress);
      const res = await fetch(`/api/ens/balance?${qs.toString()}`);
      if (!res.ok) return;
      const j = (await res.json()) as {
        ok?: boolean;
        ensName?: string | null;
        totalUsd?: number;
        stablesUsd?: number;
        chains?: Record<string, { totalUsd?: number; stablesUsd?: number } | undefined>;
      };
      if (!j.ok || getState().address?.toLowerCase() !== addr) return;
      ensMultiChainAddr = addr;
      ensMultiChainName = j.ensName || '';
      ensMultiChainTotalUsd = typeof j.totalUsd === 'number' ? j.totalUsd : null;
      ensMultiChainStablesUsd = typeof j.stablesUsd === 'number' ? j.stablesUsd : null;
      ensMultiChainFetchedAt = Date.now();
      const parts: string[] = [];
      if (ensMultiChainName) parts.push(ensMultiChainName);
      for (const [k, label] of [['sui', 'SUI'], ['eth', 'ETH'], ['base', 'Base'], ['sol', 'SOL'], ['btc', 'BTC']] as const) {
        const c = j.chains?.[k];
        if (c && typeof c.totalUsd === 'number' && c.totalUsd > 0) {
          parts.push(`${label} $${c.totalUsd.toFixed(2)}`);
        }
      }
      if (typeof j.stablesUsd === 'number' && j.stablesUsd > 0) {
        parts.push(`Stables $${j.stablesUsd.toFixed(2)}`);
      }
      ensMultiChainTooltip = parts.join(' \u00b7 ');
      renderSkiBtn();
    } catch {
      // Non-fatal — keep local Sui balance
    } finally {
      ensMultiChainInFlight = null;
    }
  })();
  return ensMultiChainInFlight;
}

// Registry of externally mounted ski buttons (same pattern as externalCyclers)
const externalSkiBtns = new Set<HTMLElement>();
const externalDotBtns = new Set<HTMLElement>();

function _renderSkiBtnEl(el: HTMLElement) {
  const ws = getState();

  if (!ws.address) {
    el.innerHTML = getSkiBtnSvg(_hydrating ? 'black-diamond' : 'green-circle');
    el.title = 'Open SKI menu';
    return;
  }

  // During hydration the shell cache is already correct — skip re-render
  if (_hydrating && el.innerHTML.length > 0) return;

  const currentAddr = ws.address.toLowerCase();
  const multiUsd = ensMultiChainAddr === currentAddr ? ensMultiChainTotalUsd : null;
  const multiName = ensMultiChainAddr === currentAddr ? ensMultiChainName : '';
  const hasNamedOrMulti = Boolean(
    app.suinsName ||
    multiName ||
    (multiUsd !== null && multiUsd > 0),
  );
  el.classList.toggle('ski-menu-open', app.skiMenuOpen);
  el.classList.toggle('ski-bal-usd', balView === 'usd');

  if (hasNamedOrMulti) {
    const dotSvg = balView === 'usd'
      ? `<svg class="ski-btn-price-icon" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17" fill="#22c55e" stroke="white" stroke-width="3"/><text x="20" y="20" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="22" font-weight="700" fill="white">$</text></svg>`
      : `<svg class="ski-btn-price-icon" viewBox="0 0 40 40" aria-hidden="true"><rect x="1" y="1" width="38" height="38" rx="6" fill="#4da2ff" stroke="white" stroke-width="2"/><g transform="translate(10,7) scale(0.067)" fill="white"><path fill-rule="evenodd" clip-rule="evenodd" d="${SUI_DROP_PATH}"/></g></svg>`;
    // Prefer the cross-chain .eth sum (SUI + SOL + ETH + Base + BTC + stables) when loaded,
    // never dropping below local app.usd (which may include tokens not in the stable/native set).
    const effectiveUsd = multiUsd !== null
      ? Math.max(multiUsd, app.usd ?? 0)
      : app.usd;
    const rawUsd = fmtUsd(effectiveUsd);
    const fmtBalSplit = (raw: string) => {
      const dot = raw.indexOf('.');
      if (dot < 0) return `<span class="ski-btn-bal-whole">${esc(raw)}</span>`;
      return `<span class="ski-btn-bal-whole">${esc(raw.slice(0, dot))}</span><span class="ski-btn-bal-dec">.${esc(raw.slice(dot + 1))}</span>`;
    };
    const balLabel = balView === 'usd'
      ? `<span class="ski-btn-price-label ski-btn-price-label--usd">${fmtBalSplit(rawUsd ? rawUsd.replace(/^\$/, '') : '--')}</span>`
      : `<span class="ski-btn-price-label">${fmtBalSplit(fmtSui(getTotalSui()))}</span>`;
    el.innerHTML = `<span class="ski-btn-dot" title="SKI Menu" aria-label="Switch USD/SUI">${dotSvg}</span>${balLabel}`;
    el.title = ensMultiChainAddr === currentAddr && ensMultiChainTooltip
      ? ensMultiChainTooltip
      : 'Open SKI menu';
    return;
  }

  el.innerHTML = getSkiBtnSvg('black-diamond');
  el.title = 'Open SKI menu';
}

function _shapeWithDropSvg(variant: SkiDotVariant, sizePx: number): string {
  const base = _shapeOnlySvg(variant, sizePx);
  // Insert a white sui-drop <g> before the closing </svg>
  const scale = sizePx * 0.0019;
  const tx = sizePx * 0.22;
  const ty = sizePx * 0.1;
  const dropG = `<g transform="translate(${tx},${ty}) scale(${scale})" fill="white"><path fill-rule="evenodd" clip-rule="evenodd" d="${SUI_DROP_PATH}"/></g>`;
  return base.replace('</svg>', `${dropG}</svg>`);
}

function _renderDotBtn() {
  const btn = els.skiDot;
  if (!btn) return;
  const ws = getState();
  if (!ws.address) { btn.style.display = 'none'; return; }
  btn.style.display = '';
  const variant: SkiDotVariant = app.suinsName ? 'blue-square' : 'black-diamond';
  btn.innerHTML = (modalOpen && variant === 'blue-square') ? _shapeWithDropSvg(variant, 31) : _shapeOnlySvg(variant, 31);
  btn.classList.toggle('ski-dot--modal-open', modalOpen);
  btn.title = modalOpen ? 'Close SKI modal' : 'Open SKI modal';
}

function _renderDotBtnEl(el: HTMLElement) {
  const ws = getState();
  if (!ws.address) { el.style.display = 'none'; return; }
  if (_hydrating && el.innerHTML.length > 0) return;
  el.style.display = '';
  const variant: SkiDotVariant = app.suinsName ? 'blue-square' : 'black-diamond';
  el.innerHTML = (modalOpen && variant === 'blue-square') ? _shapeWithDropSvg(variant, 31) : _shapeOnlySvg(variant, 31);
}

/**
 * Measure header buttons BEFORE compact is applied, decide once, latch.
 * Removes compact first so we measure at full size, then re-applies if needed.
 * Only re-measures on resize — never on render (avoids feedback loop).
 */
let _compactLatched: boolean | null = null;
function _measureCompact() {
  const header = document.querySelector('.ski-header') as HTMLElement | null;
  const wallet = document.getElementById('ski-wallet');
  if (!header || !wallet) return;
  // Remove compact to measure at full size
  header.classList.remove('ski-header--compact');
  requestAnimationFrame(() => {
    // Measure just the 3 buttons (dot + profile + balance) inside ski-wallet
    const btns = wallet.querySelectorAll('.ski-btn, .wk-widget');
    let totalW = 0;
    for (const btn of btns) {
      const r = btn.getBoundingClientRect();
      if (r.width > 0) totalW += r.width;
    }
    const gap = parseFloat(getComputedStyle(wallet).gap || '0');
    const visible = Array.from(btns).filter(b => b.getBoundingClientRect().width > 0).length;
    totalW += gap * Math.max(0, visible - 1);
    _compactLatched = window.innerWidth < totalW * 1.3;
    header.classList.toggle('ski-header--compact', _compactLatched);
  });
}
window.addEventListener('resize', _measureCompact);

function renderSkiBtn() {
  if (els.skiBtn) {
    els.skiBtn.style.display = '';
    _renderSkiBtnEl(els.skiBtn);
  }
  _renderDotBtn();
  externalSkiBtns.forEach((el) => {
    if (document.contains(el)) _renderSkiBtnEl(el);
    else externalSkiBtns.delete(el);
  });
  externalDotBtns.forEach((el) => {
    if (document.contains(el)) _renderDotBtnEl(el);
    else externalDotBtns.delete(el);
  });
  // Measure once on first render, then only on resize
  if (_compactLatched === null) _measureCompact();
  else {
    const header = document.querySelector('.ski-header');
    header?.classList.toggle('ski-header--compact', _compactLatched);
  }
}

/**
 * Mount a live SKI button onto any element.
 * The element gets the same styling and behaviour as the built-in SKI button:
 * it shows connection state, balance, and opens the SKI menu on click.
 *
 * @returns unmount function — call it to detach and clean up
 */
export function mountSkiButton(el: HTMLElement): () => void {
  el.classList.add('ski-btn');
  _renderSkiBtnEl(el);
  externalSkiBtns.add(el);

  function handleClick(e: MouseEvent) {
    e.stopPropagation();
    if (!getState().address) {
      if (modalOpen) { closeModal(); return; }
      openModal();
      return;
    }
    // Connected: only toggle SKI menu — close modal first if open
    if (modalOpen) closeModal();
    if (app.skiMenuOpen) { app.skiMenuOpen = false; try { localStorage.setItem('ski:lift', '0'); } catch {} render(); return; }
    app.skiMenuOpen = true;
    try { localStorage.setItem('ski:lift', '1'); } catch {}
    render();
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (modalOpen) { closeModal(); return; }
      openModal(true);
    }
  }

  el.addEventListener('click', handleClick);
  el.addEventListener('keydown', handleKeydown);

  return () => {
    externalSkiBtns.delete(el);
    el.removeEventListener('click', handleClick);
    el.removeEventListener('keydown', handleKeydown);
    el.classList.remove('ski-btn');
  };
}

/**
 * Mount a live dot status button onto any element.
 * Shows a blue square (SuiNS name set) or black diamond (connected, no name),
 * and is hidden while disconnected. Clicking opens the SKI modal.
 *
 * @returns unmount function — call it to detach and clean up
 */
export function mountDotButton(el: HTMLElement): () => void {
  el.classList.add('ski-btn', 'ski-dot');
  _renderDotBtnEl(el);
  externalDotBtns.add(el);

  function handleClick(e: MouseEvent) {
    e.stopPropagation();
    if (modalOpen) { closeModal(); return; }
    if (app.skiMenuOpen) { app.skiMenuOpen = false; try { localStorage.setItem('ski:lift', '0'); } catch {} render(); }
    openModal();
  }

  el.addEventListener('click', handleClick);

  return () => {
    externalDotBtns.delete(el);
    el.removeEventListener('click', handleClick);
    el.classList.remove('ski-btn', 'ski-dot');
  };
}

// ─── NS registration row (SKI menu) ─────────────────────────────────

let appBalanceFetched = false; // true once live or cached balance is available
let skipNextFocusClear = false; // set before programmatic re-focus to avoid wiping user's typed value
let nsLabel = (() => {
  try {
    // The card and input are driven *purely* by the user's last
    // searched/typed label. No auto-populate from the wallet's
    // primary — the card follows intent, not identity. If the
    // user was looking at `great.sui` and reloads, they land back
    // on great. If they had nothing typed, the card stays blank
    // until they type or click something.
    //
    // Previously this fell back to the connected wallet's primary
    // from `ski:suins:${address}`, which turned every fresh session
    // into a self-card and clobbered any trade-in-progress on
    // refresh. Removed the fallback entirely.
    const saved = localStorage.getItem('ski:ns-label') || '';
    if (saved) return saved;
    // No primary + no saved label → empty. The target row below
    // will surface the connected wallet's hex address as the
    // default display, so the user sees their own identity
    // immediately instead of a random bootstrap name.
    return '';
  } catch { return ''; }
})();
const NS_LOOKUP_DEBOUNCE_MS = 450;   // delay after last keystroke before querying
const NS_LOOKUP_POLL_MS     = 15_000; // periodic recheck interval for active label

let nsPriceUsd: number | null = null;
let nsPriceFetchFor = '';
let nsPriceDebounce: ReturnType<typeof setTimeout> | null = null;
let _nsValidityInterval: ReturnType<typeof setInterval> | null = null;
let nsAvail: null | 'available' | 'taken' | 'owned' | 'grace' = null;
let nsGraceEndMs = 0;
let nsTargetAddress: string | null = null; // resolved address for the current label (if registered)
let nsNftOwner: string | null = null; // NFT owner address (fallback when targetAddress is null)
// Restore cached resolution state for instant overlay render on refresh
try {
  const _rc = sessionStorage.getItem('ski:ns-resolve');
  if (_rc) {
    const _cached = JSON.parse(_rc);
    if (_cached.label && _cached.avail) {
      nsPriceFetchFor = _cached.label;
      nsAvail = _cached.avail;
      nsTargetAddress = _cached.target ?? null;
    }
  }
} catch {}
let nsLastDigest = ''; // digest from last successful registration; shown in route area
let nsSubnameParent: OwnedDomain | null = null; // when set, we're in subname-creation mode
let nsShowTargetInput = false; // target-address inline editor open
let nsNewTargetAddr = ''; // value in the target-address input
let nsTransferInputOpen = false; // transfer-recipient inline editor open
let nsTransferRecipient = ''; // value in the transfer-recipient input
// Thunder counts disabled — pending v4 migration (#63). Always empty.
let _thunderCounts: Record<string, number> = {};

// Sableye — module handle for synchronous roster lookup. Populated
// after warmSableye() resolves. Null until then → roster renders with
// default blue squares and picks up black diamonds on next open.
let _sableyeMod: { hasSableye: (n: string) => boolean } | null = null;

/** Transfer tx digests known to be settled (claimed or recalled).
 *  Populated by the click handler + the background settlement poll.
 *  Persisted to localStorage so re-renders, reloads, and cross-session
 *  views all paint settled bubbles gray from the start without a
 *  network round-trip. Updated with the CLAIM tx digest too once the
 *  recipient successfully claims, so the bubble can stamp a link to
 *  the settlement record. */
const _settledTxDigests: Set<string> = (() => {
  try {
    const raw = localStorage.getItem('ski:iou-settled:v1');
    if (raw) return new Set<string>(JSON.parse(raw));
  } catch {}
  return new Set<string>();
})();
/** Map deposit-tx digest → claim/recall-tx digest, so settled bubbles
 *  can stamp a link to the *settlement* tx rather than the deposit. */
const _settlementTxDigests: Record<string, string> = (() => {
  try {
    const raw = localStorage.getItem('ski:iou-settlement:v1');
    if (raw) return JSON.parse(raw);
  } catch {}
  return {};
})();
function _persistSettled(): void {
  try { localStorage.setItem('ski:iou-settled:v1', JSON.stringify([..._settledTxDigests])); } catch {}
  try { localStorage.setItem('ski:iou-settlement:v1', JSON.stringify(_settlementTxDigests)); } catch {}
}
function _markSettled(depositDigest: string, settlementDigest?: string): void {
  if (!depositDigest) return;
  _settledTxDigests.add(depositDigest);
  if (settlementDigest) _settlementTxDigests[depositDigest] = settlementDigest;
  _persistSettled();
}
let _thunderPollTimer: ReturnType<typeof setInterval> | null = null;
let _thunderDecryptBusy = false;
let _thunderConvoTarget = ''; // current conversation counterparty (prevents re-render flicker)
let _thunderConvoOpen = (() => {
  // Default closed — only open when user explicitly clicks Thunder
  try {
    return localStorage.getItem('ski:thunder-card-open') === '1';
  } catch { return false; }
})();

const _selectedThunderTs = new Set<number>();

/** Aggregate pending (on-chain, not yet decrypted) signal count across ALL owned names */
function _totalThunderCount(): number {
  let total = 0;
  for (const d of nsOwnedDomains) {
    if (d.kind !== 'nft') continue;
    const bare = d.name.replace(/\.sui$/, '').toLowerCase();
    total += _thunderCounts[bare] ?? 0;
  }
  return total;
}

/** Update the idle overlay thunder send button badge */
function _updateIdleThunderBadge(): void {
  if (!_idleOverlay) return;
  const sendBtn = _idleOverlay.querySelector('#ski-idle-thunder-send') as HTMLButtonElement | null;
  if (!sendBtn) return;
  const total = _totalThunderCount();
  if (total > 0) {
    sendBtn.innerHTML = `\u26c8\ufe0f<span class="ski-idle-thunder-count">${total}</span>`;
    sendBtn.className = 'ski-idle-quick-btn ski-idle-quick-btn--storm ski-idle-thunder-send ski-idle-thunder-send--quest';
    sendBtn.title = `Quest ${total} thunder${total > 1 ? 's' : ''} across all names`;
    sendBtn.dataset.questMode = '1';
    sendBtn.dataset.questAll = '1';
    sendBtn.disabled = false;
  } else if (sendBtn.dataset.questAll === '1') {
    sendBtn.innerHTML = '\u26c8\ufe0f';
    sendBtn.className = 'ski-idle-quick-btn ski-idle-quick-btn--storm ski-idle-thunder-send';
    sendBtn.title = `Open Storm to ${nsLabel || ''}`;
    delete sendBtn.dataset.questMode;
    delete sendBtn.dataset.questAll;
    sendBtn.disabled = false;
  }
}

/** Toggle card + conversation open/closed. */
function _toggleThunderConvo() {
  const convoEl = document.getElementById('wk-thunder-convo');
  const cardEl = document.getElementById('ski-nft-inline');
  const quickBtn = document.getElementById('wk-thunder-quick');
  if (!convoEl) return;
  _thunderConvoOpen = !_thunderConvoOpen;
  if (_thunderConvoOpen) {
    if (cardEl) cardEl.removeAttribute('hidden');
    convoEl.removeAttribute('hidden');
    quickBtn?.classList.add('wk-thunder-quick--active');
    const cardDomain = cardEl?.dataset.domain;
    if (cardDomain) _renderConversation(cardDomain);
  } else {
    convoEl.setAttribute('hidden', '');
    if (cardEl) cardEl.setAttribute('hidden', '');
    quickBtn?.classList.remove('wk-thunder-quick--active');
  }
  try { localStorage.setItem('ski:thunder-card-open', _thunderConvoOpen ? '1' : '0'); } catch {}
}

/** In-memory SUIAMI roster cache keyed by lowercased Sui address.
 *  `null` means a verified lookup came back empty (no entry / network
 *  blip) and we should retry after the TTL, rather than pummeling the
 *  GraphQL endpoint every bubble. */
const _suiamiAddrCache = new Map<string, { name: string; verified: boolean; expires: number }>();
const SUIAMI_CACHE_TTL_MS = 5 * 60 * 1000;

/** Enrich Thunder bubbles post-render: swap truncated addresses for
 *  SUIAMI names and un-hide the verified tick when `verified: true`
 *  comes back from the roster. Dedupes by address so N bubbles from
 *  the same sender cost one lookup. Silent on failure — bubbles just
 *  stay address-only, which matches pre-change behavior. */
async function _enrichThunderBubblesWithSuiami(container: HTMLElement) {
  const nodes = Array.from(
    container.querySelectorAll<HTMLElement>('.wk-thunder-bubble-sender[data-sender-addr]'),
  );
  if (!nodes.length) return;
  const byAddr = new Map<string, HTMLElement[]>();
  for (const node of nodes) {
    const addr = node.dataset.senderAddr?.toLowerCase();
    if (!addr) continue;
    const list = byAddr.get(addr) ?? [];
    list.push(node);
    byAddr.set(addr, list);
  }
  const now = Date.now();
  const needLookup: string[] = [];
  for (const addr of byAddr.keys()) {
    const cached = _suiamiAddrCache.get(addr);
    if (!cached || cached.expires < now) needLookup.push(addr);
  }

  if (needLookup.length > 0) {
    const { readRosterByAddress } = await import('./suins.js');
    await Promise.all(needLookup.map(async (addr) => {
      try {
        const record = await readRosterByAddress(addr);
        _suiamiAddrCache.set(addr, {
          name: record?.name ?? '',
          verified: !!record?.verified,
          expires: Date.now() + SUIAMI_CACHE_TTL_MS,
        });
      } catch {
        _suiamiAddrCache.set(addr, { name: '', verified: false, expires: Date.now() + 30_000 });
      }
    }));
  }

  for (const [addr, elList] of byAddr) {
    const entry = _suiamiAddrCache.get(addr);
    if (!entry) continue;
    for (const el of elList) {
      const textEl = el.querySelector<HTMLElement>('.wk-thunder-bubble-sender-text');
      const badge = el.querySelector<HTMLElement>('.wk-thunder-bubble-verified');
      if (entry.name && textEl) {
        textEl.textContent = entry.name;
        el.dataset.sender = entry.name;
      }
      if (badge) {
        if (entry.verified) badge.removeAttribute('hidden');
        else badge.setAttribute('hidden', '');
      }
    }
  }
}

/** Render the conversation view for a counterparty in the thunder received area. */
async function _renderConversation(counterparty: string, force = false) {
  const bare = counterparty.replace(/\.sui$/, '').toLowerCase();
  if (!bare) return;

  // Resolve both sides to addresses — storm group IDs are address-keyed
  // so primary SuiNS rotations can't orphan history.
  const ws = getState();
  const myAddrLc = (ws.address || '').toLowerCase();
  if (!myAddrLc) return;
  const { lookupRecipientAddressCached, makeThunderGroupId } = await import('./client/thunder.js');
  const counterpartyAddr = await lookupRecipientAddressCached(bare);
  if (!counterpartyAddr) return;
  const groupId = makeThunderGroupId(myAddrLc, counterpartyAddr);
  let doMessages: Array<{ text: string; senderAddress: string; createdAt: number; messageId: string }> = [];
  try {
    const { getThunders } = await import('./client/thunder.js');
    const { messages } = await getThunders({ groupRef: { uuid: groupId }, limit: 50 });
    doMessages = messages;
  } catch { /* empty */ }

  // Re-query DOM after async — elements may have been rebuilt by renderSkiMenu
  const receivedEl = document.getElementById('wk-thunder-received');
  const thunderRowEl = document.getElementById('wk-thunder-convo');
  if (!receivedEl || !thunderRowEl) return;

  const myAddr = ws.address?.toLowerCase() || '';
  const rows = doMessages.map(m => {
    const isOut = m.senderAddress.toLowerCase() === myAddr;
    const senderDisplay = isOut ? '' : m.senderAddress.slice(0, 8);
    const senderAddrLc = m.senderAddress.toLowerCase();
    const cls = isOut ? 'wk-thunder-bubble--out' : 'wk-thunder-bubble--in';
    const selCls = _selectedThunderTs.has(m.createdAt) ? ' wk-thunder-bubble--selected' : '';
    // Sender label carries the full address in data-sender-addr so the
    // post-render SUIAMI resolver can find the bubble without having to
    // re-query the DO. The visible text is the truncated preview; it
    // gets overwritten with the SUIAMI name once the roster lookup
    // lands. The verified tick is hidden until `verified: true` comes
    // back from the chain.
    const label = isOut ? '' : (senderDisplay
      ? `<span class="wk-thunder-bubble-sender" data-sender="${esc(senderDisplay)}" data-sender-addr="${esc(senderAddrLc)}"><span class="wk-thunder-bubble-sender-text">${esc(senderDisplay)}</span><span class="wk-thunder-bubble-verified" hidden title="SUIAMI verified \u2014 dWallet-backed identity">\u2713</span></span> `
      : '');
    // Render @mentions as clickable
    const msgHtml = esc(m.text).replace(/@([a-z0-9-]{3,63})(\.sui)?/gi, (_, name: string) => {
      const b = name.toLowerCase();
      return `<span class="wk-thunder-mention" data-mention="${b}">@${b}</span>`;
    });
    return `<div class="wk-thunder-bubble ${cls}${selCls}" data-ts="${m.createdAt}">${label}<span class="wk-thunder-bubble-msg">${msgHtml}</span><span class="wk-thunder-bubble-copy" data-copy="${esc(m.text)}" title="Copy">\u2398</span></div>`;
  }).join('');

  const deleteBtn = _selectedThunderTs.size > 0
    ? `<button class="wk-thunder-delete-btn" id="wk-thunder-delete" type="button">\u2715 ${_selectedThunderTs.size}</button>`
    : '';

  receivedEl.innerHTML = rows + deleteBtn;

  // ── SUIAMI enrichment — resolve each unique sender's roster entry in
  // the background and patch the rendered bubbles with SUIAMI name +
  // verified mark. Runs deduped across a conversation so N bubbles
  // from the same sender cost exactly one GraphQL roundtrip.
  void _enrichThunderBubblesWithSuiami(receivedEl);

  // Show decrypt bar OR reply input — never both
  const unquestedEl = document.getElementById('wk-thunder-unquested');
  const replyWrap = document.getElementById('wk-thunder-reply-wrap');
  const _questDomain = document.getElementById('ski-nft-inline')?.dataset.domain?.toLowerCase() || bare;
  const unquestedCount = _thunderCounts[_questDomain] ?? 0;
  // Strike is disabled pending Thunder v4 migration (#63) — always show reply input
  if (unquestedEl) unquestedEl.setAttribute('hidden', '');
  if (replyWrap) replyWrap.removeAttribute('hidden');

  _thunderConvoTarget = bare;
  try { localStorage.setItem('ski:thunder-card-open', '1'); } catch {}
  try { sessionStorage.setItem('ski:thunder-convo', bare); } catch {}
  receivedEl.scrollTop = receivedEl.scrollHeight;

  // Bind bubble click → toggle selection
  receivedEl.querySelectorAll('.wk-thunder-bubble').forEach(el => {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const ts = Number((el as HTMLElement).dataset.ts);
      if (_selectedThunderTs.has(ts)) _selectedThunderTs.delete(ts);
      else _selectedThunderTs.add(ts);
      _renderConversation(bare, true);
    });
  });

  // Bind sender name click → populate input
  receivedEl.querySelectorAll('.wk-thunder-bubble-sender').forEach(el => {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const sender = (el as HTMLElement).dataset.sender;
      if (!sender) return;
      nsLabel = sender;
      const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
      if (inp) inp.value = sender;
      skipNextFocusClear = true;
      fetchAndShowNsPrice(sender);
      document.getElementById('wk-send-btn')?.dispatchEvent(new CustomEvent('ns-status-change'));
    });
  });

  // Bind copy button on bubbles
  receivedEl.querySelectorAll('.wk-thunder-bubble-copy').forEach(el => {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const text = (el as HTMLElement).dataset.copy || '';
      navigator.clipboard.writeText(text).then(() => showToast('Copied')).catch(() => {});
    });
  });

  // Bind @mention click → populate input + add as contact
  receivedEl.querySelectorAll('.wk-thunder-mention').forEach(el => {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const name = (el as HTMLElement).dataset.mention;
      if (!name) return;
      nsLabel = name;
      const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
      if (inp) inp.value = name;
      skipNextFocusClear = true;
      _addThunderContact(name);
      fetchAndShowNsPrice(name);
      document.getElementById('wk-send-btn')?.dispatchEvent(new CustomEvent('ns-status-change'));
    });
  });

  // Bind delete button
  document.getElementById('wk-thunder-delete')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (_selectedThunderTs.size === 0) return;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = '\u2026';

    const count = _selectedThunderTs.size;
    _selectedThunderTs.clear();
    _thunderConvoTarget = '';
    _renderConversation(bare, true);
    _syncNftCardToInput();
    showToast(`\u26a1 ${count} thunder${count > 1 ? 's' : ''} deleted`);
  });

  // Bind Quest button — decrypt unquested on-chain signals for the CARD domain (our owned name)
  document.getElementById('wk-thunder-quest')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (_thunderDecryptBusy) return;
    _thunderDecryptBusy = true;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = '\u2026';
    try {
      // Quest signals on the card's domain (our owned name), not the conversation counterparty
      const cardDomain = document.getElementById('ski-nft-inline')?.dataset.domain?.toLowerCase() || '';
      if (!cardDomain) { showToast('No card domain'); return; }
      // Receipt callback: send recipient's SUIAMI back to sender as proof of delivery
      const _sendReceiptCb = async (senderName: string, _senderSuiami: string) => {
        try {
          const myName = app.suinsName?.replace(/\.sui$/, '') || '';
          if (!myName) return;
          const { buildSuiamiMessage, createSuiamiProof } = await import('./suiami.js');
          const myNft = nsOwnedDomains.find(d => d.name.replace(/\.sui$/, '').toLowerCase() === myName.toLowerCase() && d.kind === 'nft');
          if (!myNft) return;
          const raw = buildSuiamiMessage(myName, ws.address, myNft.objectId);
          const msgBytes = new TextEncoder().encode(JSON.stringify(raw));
          const { signature } = await signPersonalMessage(msgBytes);
          const proof = createSuiamiProof(raw, btoa(String.fromCharCode(...msgBytes)), signature);
          // Read receipt — send via new SDK (best-effort). Group ID is
          // address-keyed; resolve the original sender's name to address.
          const { sendThunder, lookupRecipientAddressCached, makeThunderGroupId } = await import('./client/thunder.js');
          try {
            const _senderAddr = await lookupRecipientAddressCached(senderName);
            if (!_senderAddr || !ws.address) return;
            await sendThunder({
              groupRef: { uuid: makeThunderGroupId(ws.address, _senderAddr) },
              text: `\u2713 read by ${myName}.sui`,
            });
          } catch { /* receipt best-effort, may fail if no group exists yet */ }
        } catch { /* receipt is best-effort */ }
      };
      // Fetch and decrypt messages via SDK (replaces on-chain quest/strike)
      const { getThunders } = await import('./client/thunder.js');
      const ws = getState();
      if (!ws.address) return;
      const count = _thunderCounts[cardDomain] ?? 0;
      if (count === 0) return;

      const groupUuid = `thunder-${cardDomain}`;
      const { messages } = await getThunders({

        groupRef: { uuid: groupUuid },
      });
      _thunderCounts[cardDomain] = 0;
      try { localStorage.setItem('ski:thunder-counts', JSON.stringify(_thunderCounts)); } catch {}
      _patchNsOwnedList();
      _thunderConvoTarget = '';
      _renderConversation(cardDomain, true);
      _syncNftCardToInput();
      if (messages.length > 0) {
        // Fill input with the sender's address for easy reply
        const first = messages[0];
        const replyTarget = first.senderAddress;
        if (replyTarget) {
          nsLabel = replyTarget;
          const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
          if (inp) inp.value = replyTarget;
          skipNextFocusClear = true;
          fetchAndShowNsPrice(replyTarget);
        }
        showToast(`\u26a1 ${messages.length} thunder${messages.length > 1 ? 's' : ''} quested`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Quest failed';
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
    } finally {
      _thunderDecryptBusy = false;
    }
  });
}

/** Restore conversation on menu render — handled by _syncNftCardToInput now. */
function _restoreConversation() {
  // _syncNftCardToInput handles conversation restore based on card domain + unquested state
}


interface ThunderComposeDraft {
  raw: string;
  message: string;
  recipients: string[];
  source: 'mention' | 'context' | 'signal' | 'local' | 'none';
  sourceLabel: string;
  warning?: string;
  error?: string;
  /** Parsed dollar amount from @name$amount syntax (e.g. @storm$5 → 5) */
  amount?: number;
  /** Validation error for the amount (insufficient balance, invalid format) */
  amountError?: string;
}

function _dedupeThunderRecipients(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const bare = value.trim().toLowerCase();
    if (!bare || seen.has(bare)) continue;
    seen.add(bare);
    out.push(bare);
  }
  return out;
}

function _resolveThunderFallbackRecipient(): { name: string; source: ThunderComposeDraft['source']; sourceLabel: string } | null {
  // Card is the ultimate authority — this is who the user is looking at (including self)
  const cardName = _idleOverlay?.querySelector('.ski-idle-card-name')?.textContent?.trim().replace(/\.sui$/, '').toLowerCase() || '';
  const ownName = (app.suinsName || '').replace(/\.sui$/, '').toLowerCase();
  if (cardName) {
    return {
      name: cardName,
      source: 'context',
      sourceLabel: `card target @${cardName}.sui`,
    };
  }

  // Priority 2: the name input label (fallback if card doesn't resolve)
  const currentLabel = nsLabel.trim().toLowerCase();
  if (currentLabel && currentLabel !== ownName && (nsAvail === 'taken' || nsAvail === 'grace')) {
    return {
      name: currentLabel,
      source: 'context',
      sourceLabel: `current target @${currentLabel}.sui`,
    };
  }

  const topChain = Object.entries(_thunderCounts)
    .filter(([, count]) => count > 0)
    .sort(([, a], [, b]) => b - a)[0]?.[0] || '';
  if (topChain) {
    return {
      name: topChain,
      source: 'signal',
      sourceLabel: `top active thunder @${topChain}.sui`,
    };
  }

  return null;
}

function _parseThunderCompose(raw: string): ThunderComposeDraft | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const mentions: string[] = [];
  let parsedAmount: number | undefined;
  // Match @name with optional $amount attached. Accepts micropayments:
  //   @brando$5        → $5
  //   @brando$10.50    → $10.50
  //   @brando$.0001    → $0.0001 (sub-cent — dot-first form)
  //   @brando$0.0001   → $0.0001 (leading-zero form)
  // Regex: $ followed by (digits+optional-decimal-fraction) OR (dot+digits).
  // Allows up to 8 decimal places for true micropayments; amounts with
  // more precision get truncated at parseFloat time.
  const mentionPattern = /(^|[^a-z0-9_-])@([a-z0-9-]{3,63})(?:\$(\d+(?:\.\d{1,8})?|\.\d{1,8}))?(?![a-z0-9-])/gi;
  let cleaned = trimmed.replace(mentionPattern, (_match, prefix: string, name: string, amt: string | undefined) => {
    mentions.push(name.toLowerCase());
    if (amt !== undefined && amt !== '') {
      // Normalize ".0001" → "0.0001" so parseFloat handles it
      // uniformly (parseFloat already accepts both, but be
      // explicit for downstream comparisons/serialization).
      const normalized = amt.startsWith('.') ? `0${amt}` : amt;
      const val = parseFloat(normalized);
      if (!isNaN(val) && val > 0) parsedAmount = val;
    }
    return prefix ?? ' ';
  });
  cleaned = cleaned
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  let recipients = _dedupeThunderRecipients(mentions);
  let source: ThunderComposeDraft['source'] = recipients.length > 0 ? 'mention' : 'none';
  let sourceLabel = recipients.length > 0 ? 'parsed locally from @mentions' : 'parsed locally before encryption';
  let warning: string | undefined;

  if (recipients.length === 0) {
    const fallback = _resolveThunderFallbackRecipient();
    if (fallback) {
      recipients = [fallback.name];
      source = fallback.source;
      sourceLabel = fallback.sourceLabel;
      warning = 'recipient inferred locally';
    }
  }

  if (recipients.length === 0) {
    return {
      raw: trimmed,
      message: cleaned,
      recipients,
      source,
      sourceLabel: 'no recipient detected',
      error: 'Add @name or open a target name first.',
      amount: parsedAmount,
    };
  }

  // Validate amount against available balance
  let amountError: string | undefined;
  if (parsedAmount !== undefined) {
    const suiPrice = suiPriceCache?.price ?? 0;
    const suiBalUsd = app.sui * suiPrice;
    const totalUsd = suiBalUsd + app.stableUsd;
    if (parsedAmount > totalUsd) {
      amountError = `Insufficient balance ($${Math.floor(totalUsd)} available)`;
    } else if (parsedAmount <= 0) {
      amountError = 'Amount must be positive';
    }
  }

  return {
    raw: trimmed,
    message: cleaned,
    recipients,
    source,
    sourceLabel,
    warning,
    amount: parsedAmount,
    amountError,
  };
}

let nsOwnedDomains: OwnedDomain[] = []; // all SuiNS objects owned by the wallet
const _preRumbledNames = new Set<string>(
  JSON.parse(localStorage.getItem('ski:pre-rumbled') || '[]'),
);
let nsOwnedFetchedFor = ''; // wallet address we last fetched for (cache key)
let nsRealOwnerAddr = ''; // discovered on-chain owner address (WaaP wallets differ from wallet address)
// Eagerly load cached owned domains so ownership checks work before async fetch
try {
  const _eagerAddr = (() => { try { const s = localStorage.getItem('ski:session'); return s ? JSON.parse(s).address : ''; } catch { return ''; } })();
  if (_eagerAddr) {
    const _eagerCached = (() => { try { const raw = localStorage.getItem(`ski:owned-domains:${_eagerAddr}`); return raw ? JSON.parse(raw) : null; } catch { return null; } })();
    if (_eagerCached && Array.isArray(_eagerCached)) nsOwnedDomains = _eagerCached;
  }
} catch {}
let nsKioskListing: { kioskId: string; nftId: string; priceMist: string } | null = null; // on-chain kiosk listing for current label
let nsTradeportListing: TradeportListing | null = null; // Tradeport marketplace listing for current label
let nsExpirationMs = 0; // expiration timestamp for current searched name (any name, not just owned)
// Restore cached listing data for instant overlay render on refresh
try {
  const _rc = sessionStorage.getItem('ski:ns-resolve');
  if (_rc) {
    const _cached = JSON.parse(_rc);
    if (_cached.kiosk) nsKioskListing = _cached.kiosk;
    if (_cached.tp) nsTradeportListing = _cached.tp;
  }
} catch {}
/** Get the active marketplace listing — prefer on-chain kiosk, fall back to Tradeport. */
function _nsListing(): { priceMist: string; seller?: string; source: 'kiosk' | 'tradeport' } | null {
  if (nsKioskListing) return { priceMist: nsKioskListing.priceMist, source: 'kiosk' };
  if (nsTradeportListing) return { priceMist: nsTradeportListing.priceMist, seller: nsTradeportListing.seller, source: 'tradeport' };
  return null;
}
let _iouSweepPoked = false; // the expired-escrow recall runs once per page load
let nsRosterOpen = false; // always start collapsed
// Target address row: hidden until the ▾ arrow beside the name is toggled.
let nsRouteOpen = false;
function _persistRouteOpen() { /* not persisted — always starts hidden */ }
// Suiami-verify cache is keyed by wallet address so switching Phantom
// accounts doesn't carry a verified chip from a prior wallet into the
// new session (the "arbuthnot.sui shows up for unrelated wallets" bug).
let _suiamiVerifyHtml = (() => {
  try {
    const savedAddr = localStorage.getItem('ski:suiami-addr') || '';
    const currAddr = (getState().address || '').toLowerCase();
    if (!savedAddr || savedAddr !== currAddr) return '';
    return localStorage.getItem('ski:suiami-html') || '';
  } catch { return ''; }
})();
let _suiamiProofToken = (() => {
  try {
    const savedAddr = localStorage.getItem('ski:suiami-addr') || '';
    const currAddr = (getState().address || '').toLowerCase();
    if (!savedAddr || savedAddr !== currAddr) return '';
    return localStorage.getItem('ski:suiami-token') || '';
  } catch { return ''; }
})();
function _cacheSuiamiProof() {
  try {
    localStorage.setItem('ski:suiami-html', _suiamiVerifyHtml);
    localStorage.setItem('ski:suiami-token', _suiamiProofToken);
    localStorage.setItem('ski:suiami-addr', (getState().address || '').toLowerCase());
  } catch {}
}
function _persistRosterOpen() { try { sessionStorage.setItem('ski:roster-open', nsRosterOpen ? '1' : '0'); } catch {} }
/** Toggle the NS roster; when opening, collapse the balance/coins section. */
function _toggleRoster() {
  nsRosterOpen = !nsRosterOpen;
  _persistRosterOpen();
  // Closing the roster drops any peeked (someone else's) roster
  if (!nsRosterOpen && _rosterViewAddr) _clearRosterView(false);
  const list = document.getElementById('wk-ns-owned-list');
  if (list) list.classList.toggle('wk-ns-owned-list--hidden', !nsRosterOpen);
  if (!nsRosterOpen) _patchNsOwnedList();
  // Keep the address-row Roster/Hide button label in step
  if (document.getElementById('wk-ns-roster-peek-btn')) _patchNsRoute();
  // Close balance section when roster opens
  if (nsRosterOpen && coinChipsOpen) {
    coinChipsOpen = false;
    _persistCoinChipsOpen();
    document.getElementById('wk-coins-collapse')?.classList.toggle('wk-qr-collapse--hidden', true);
    document.getElementById('wk-send-btn')?.dispatchEvent(new CustomEvent('ns-status-change'));
  }
}
// Peek roster — show another address's roster (e.g. the owner of the name
// typed into the input) instead of the signed-in wallet's. Cleared when the
// input empties, so the roster falls back to the keyed-in user.
let _rosterViewAddr: string | null = null;
let _rosterViewLabel = '';
let _rosterViewDomains: OwnedDomain[] | null = null; // null = loading
let _rosterViewSeq = 0;
function _rosterViewActive(): boolean {
  if (!_rosterViewAddr) return false;
  if (!nsLabel.trim()) { _clearRosterView(false); return false; }
  return true;
}
function _clearRosterView(patch = true) {
  if (!_rosterViewAddr) return;
  _rosterViewAddr = null;
  _rosterViewLabel = '';
  _rosterViewDomains = null;
  _rosterViewSeq++;
  if (patch) { _patchNsOwnedList(); _patchNsRoute(); }
}
/** Show/hide the roster of `addr` (the resolved owner of the typed name). */
function _toggleRosterView(addr: string, label: string) {
  const walletLc = (getState().address || '').toLowerCase();
  const addrLc = addr.toLowerCase();
  // Own address → plain roster toggle
  if (addrLc === walletLc) { _clearRosterView(); _toggleRoster(); _patchNsRoute(); return; }
  if (_rosterViewAddr && _rosterViewAddr.toLowerCase() === addrLc && nsRosterOpen) {
    _clearRosterView(false);
    _toggleRoster();
    _patchNsOwnedList();
    _patchNsRoute();
    return;
  }
  _rosterViewAddr = addr;
  _rosterViewLabel = label;
  _rosterViewDomains = null;
  const seq = ++_rosterViewSeq;
  if (!nsRosterOpen) _toggleRoster();
  _patchNsOwnedList();
  _patchNsRoute();
  fetchOwnedDomains(addr).then(domains => {
    if (seq !== _rosterViewSeq) return;
    _rosterViewDomains = domains;
    _patchNsOwnedList();
  }).catch(() => {
    if (seq !== _rosterViewSeq) return;
    _rosterViewDomains = [];
    _patchNsOwnedList();
  });
}
let nsSectionOpen = (() => {
  try {
    const stored = sessionStorage.getItem('ski:ns-section-open');
    if (stored !== null) return stored === '1';
    // Default: open for black diamond (no SuiNS name) so target address is visible
    const addr = JSON.parse(localStorage.getItem('ski:session') ?? '{}')?.address;
    const cachedName = addr ? localStorage.getItem(`ski:suins:${addr}`) : null;
    return !cachedName;
  } catch { return false; }
})();
function _persistNsSectionOpen() { try { sessionStorage.setItem('ski:ns-section-open', nsSectionOpen ? '1' : '0'); } catch {} }
// Balance section: open by default, closed only if the user closed it
// themselves (remembered across loads). Other flows that collapse it
// (roster, Thunder, collapse-all) only close it for this page view.
let coinChipsOpen = (() => { try { return localStorage.getItem('ski:coins-open') !== '0'; } catch { return true; } })();
function _persistCoinChipsOpen() { try { sessionStorage.setItem('ski:coins-open', coinChipsOpen ? '1' : '0'); } catch {} }
let addrSectionOpen = (() => {
  try {
    const stored = sessionStorage.getItem('ski:addr-open');
    if (stored !== null) return stored === '1';
    // Default: open for black diamond (no SuiNS), closed for blue square (has SuiNS)
    const addr = JSON.parse(localStorage.getItem('ski:session') ?? '{}')?.address;
    const cachedName = addr ? localStorage.getItem(`ski:suins:${addr}`) : null;
    return !cachedName;
  } catch { return false; }
})();
function _persistAddrSectionOpen() {
  // For blue-square users (has SuiNS name), don't persist — always reset to closed on re-open
  const addr = (() => { try { return JSON.parse(localStorage.getItem('ski:session') ?? '{}')?.address; } catch { return null; } })();
  const hasName = addr ? !!localStorage.getItem(`ski:suins:${addr}`) : !!app.suinsName;
  if (hasName) { try { sessionStorage.removeItem('ski:addr-open'); } catch {} return; }
  try { sessionStorage.setItem('ski:addr-open', addrSectionOpen ? '1' : '0'); } catch {}
}
// Legacy alias — kept in sync with addrSectionOpen
let balSectionOpen = addrSectionOpen;
let skiSettingsOpen = false;
let skiTreasuryOpen = false;
function _saveRosterScroll() { try { const g = document.querySelector('.wk-ns-owned-grid') as HTMLElement | null; if (g) localStorage.setItem('ski:roster-scroll', String(g.scrollLeft)); } catch {} }
function _restoreRosterScroll() { try { const g = document.querySelector('.wk-ns-owned-grid') as HTMLElement | null; const v = localStorage.getItem('ski:roster-scroll'); if (g && v) g.scrollLeft = Number(v); } catch {} }

// ─── Wishlist (black-diamond names the user is watching) ─────────────
let nsWishlist: string[] = (() => {
  try { const v = localStorage.getItem('ski:ns-wishlist'); return v ? JSON.parse(v) : []; } catch { return []; }
})();

function _addToWishlist(label: string) {
  const bare = label.replace(/\.sui$/, '').toLowerCase();
  if (!bare || nsWishlist.includes(bare)) return;
  nsWishlist.push(bare);
  try { localStorage.setItem('ski:ns-wishlist', JSON.stringify(nsWishlist)); } catch {}
}

function _removeFromWishlist(label: string) {
  const bare = label.replace(/\.sui$/, '').toLowerCase();
  nsWishlist = nsWishlist.filter(n => n !== bare);
  try { localStorage.setItem('ski:ns-wishlist', JSON.stringify(nsWishlist)); } catch {}
}

/** Auto-add a thunder recipient as a wishlist contact if not already in roster. */
function _addThunderContact(name: string) {
  const bare = name.replace(/\.sui$/, '').toLowerCase();
  const inRoster = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === bare);
  if (inRoster) return;
  _addToWishlist(bare);
  _patchNsOwnedList();
}

// ─── Owned domains localStorage cache ────────────────────────────────
function _cacheOwnedDomains(addr: string, domains: OwnedDomain[]) {
  try {
    const data = { ts: Date.now(), domains };
    localStorage.setItem(`ski:ns-owned:${addr}`, JSON.stringify(data));
  } catch { /* quota exceeded — ignore */ }
}

function _loadCachedOwnedDomains(addr: string): OwnedDomain[] | null {
  try {
    const raw = localStorage.getItem(`ski:ns-owned:${addr}`);
    if (!raw) return null;
    const data = JSON.parse(raw) as { ts: number; domains: OwnedDomain[] };
    // Cache valid for 10 minutes
    if (Date.now() - data.ts > OWNED_DOMAINS_CACHE_MS) return null;
    return data.domains;
  } catch { return null; }
}
let ns5CharPriceUsd: number | null = null; // loaded once per visit, reused for all 5+ char names

/**
 * If a checkDomainStatus result reveals an NFT owner for a self-target domain,
 * store it as the real on-chain owner address (for WaaP wallets where wallet ≠ owner).
 */
function _maybeDiscoverRealOwner(result: DomainStatusResult) {
  const walletAddr = getState().address;
  if (!walletAddr) return;
  const walletLower = walletAddr.toLowerCase();

  // Check if this domain belongs to us (via target address OR NFT owner)
  const isOurs = (result.targetAddress && result.targetAddress.toLowerCase() === walletLower) ||
    (result.nftOwner && result.nftOwner.toLowerCase() === walletLower);

  if (isOurs) {
    if (!nsRealOwnerAddr && result.nftOwner) {
      nsRealOwnerAddr = result.nftOwner;
      nsOwnedFetchedFor = '';
      _fetchOwnedDomains();
    }
    if (nsAvail === 'taken') nsAvail = 'owned';
  }
}

/** Discover the real on-chain owner address using a known SuiNS name. */
async function _discoverRealOwner() {
  if (nsRealOwnerAddr) return;
  const ws = getState();
  if (!ws.address) return;
  const name = app.suinsName || suinsCache[ws.address];
  if (!name) return;
  try {
    const owner = await lookupNftOwner(name);
    if (owner && owner.toLowerCase() !== ws.address.toLowerCase()) {
      nsRealOwnerAddr = owner;
      nsOwnedFetchedFor = '';
      _fetchOwnedDomains();
      // Re-check current domain if one is being viewed
      if (nsLabel.length >= 3 && isValidNsLabel(nsLabel)) {
        nsPriceFetchFor = '';
        fetchAndShowNsPrice(nsLabel);
      }
    }
  } catch {}
}

async function fetchAndShowNsPrice(label: string, opts?: { force?: boolean }) {
  if (label.length < 3) {
    nsPriceUsd = null; nsPriceFetchFor = ''; nsAvail = null; nsGraceEndMs = 0;
    _patchNsPrice(); _patchNsStatus();
    return;
  }
  // Lombre Mega Drain — `opts.force` skips the cache short-circuit so
  // click-to-refresh / visibilitychange / online whips can always get
  // fresh status, even when price is already cached.
  if (!opts?.force && label === nsPriceFetchFor && nsPriceUsd != null && nsAvail != null) return;
  nsPriceFetchFor = label;
  if (nsAvail !== 'owned') { nsAvail = null; _patchNsStatus(); }
  // Clear sessionStorage cache after first fetch — it was only for instant first render
  try { sessionStorage.removeItem('ski:ns-resolve'); } catch {}

  /** Apply status + Tradeport listing results to module state and re-render. */
  const _applyStatusAndListing = (sr: DomainStatusResult | null, tp: TradeportListing | null) => {
    nsAvail = sr?.avail ?? null;
    nsGraceEndMs = sr?.graceEndMs ?? 0;
    nsExpirationMs = sr?.expirationMs ?? 0;
    nsTargetAddress = sr?.targetAddress ?? null;
    nsNftOwner = sr?.nftOwner ?? null;
    // If domain is owned by connected wallet, override 'taken' → 'owned'.
    // Race GraphQL nftOwner against JSON-RPC resolveNameServiceNames to
    // resolve stale GraphQL indexing (e.g. after transferring a name).
    if (nsAvail === 'taken') {
      const bareLabel = (nsPriceFetchFor ?? '').toLowerCase();
      const inRoster = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === bareLabel);
      const ws = getState();
      const ownerMatch = sr?.nftOwner && ws.address && normalizeSuiAddress(sr.nftOwner) === normalizeSuiAddress(ws.address);
      if (inRoster || ownerMatch) nsAvail = 'owned';
      // Cross-check: if GraphQL says we own it, verify via JSON-RPC
      // (faster indexing, authoritative for ownership after transfers)
      if (nsAvail === 'owned' && ownerMatch && !inRoster && ws.address) {
        fetch('https://sui-rpc.publicnode.com', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'suix_resolveNameServiceNames', params: [ws.address] }),
        }).then(r => r.json()).then((d: any) => {
          const ownedNames: string[] = d?.result?.data ?? [];
          const stillOwns = ownedNames.some(n => n.replace(/\.sui$/, '').toLowerCase() === bareLabel);
          if (!stillOwns && nsAvail === 'owned' && (nsPriceFetchFor ?? '').toLowerCase() === bareLabel) {
            nsAvail = 'taken';
            nsNftOwner = null;
            // Remove from local roster if stale
            const staleIdx = nsOwnedDomains.findIndex(od => od.name.replace(/\.sui$/, '').toLowerCase() === bareLabel);
            if (staleIdx >= 0) nsOwnedDomains.splice(staleIdx, 1);
            // Clear cached resolution so reload doesn't restore stale 'owned'
            try { sessionStorage.removeItem('ski:ns-resolve'); } catch {}
            try {
              const _owKey = `ski:ns-owned:${ws.address}`;
              const _owRaw = localStorage.getItem(_owKey);
              if (_owRaw) {
                const _owData = JSON.parse(_owRaw) as any[];
                const _filtered = _owData.filter((d: any) => (d.name || '').replace(/\.sui$/, '').toLowerCase() !== bareLabel);
                localStorage.setItem(_owKey, JSON.stringify(_filtered));
              }
            } catch {}
            _patchNsStatus();
            _patchNsPrice();
            _patchNsRoute();
            _patchNsOwnedList();
          }
        }).catch(() => {});
      }
      // Not in the local roster yet — force a fresh owned-domains fetch
      if (nsAvail === 'taken' && !inRoster && ws.address) {
        nsOwnedFetchedFor = '';
        void _fetchOwnedDomains();
      }
    }
    nsKioskListing = sr?.kioskId
      ? { kioskId: sr.kioskId, nftId: sr.kioskNftId!, priceMist: sr.kioskListingPriceMist! }
      : null;
    nsTradeportListing = tp;
    // Cache resolution state for instant overlay render on refresh
    try {
      const _cache: any = { avail: nsAvail, target: nsTargetAddress, label: nsPriceFetchFor };
      if (nsKioskListing) _cache.kiosk = nsKioskListing;
      if (nsTradeportListing) _cache.tp = nsTradeportListing;
      sessionStorage.setItem('ski:ns-resolve', JSON.stringify(_cache));
    } catch {}
    // Save resolved label to localStorage — but only if it still matches the
    // current input. Prevents stale intermediate fetches (e.g. "crow") from
    // clobbering the label the user actually typed (e.g. "crowd").
    try { if (nsPriceFetchFor && nsPriceFetchFor === nsLabel) localStorage.setItem('ski:ns-label', nsPriceFetchFor); } catch {}
    if (sr) _maybeDiscoverRealOwner(sr);
    // Clear stale amount if name isn't actionable (no mint, no listing to buy)
    const actionable = nsAvail === 'available' || nsAvail === 'grace' || nsKioskListing || nsTradeportListing;
    if (!actionable && pendingSendAmount) {
      pendingSendAmount = '';
      const _ai = document.getElementById('wk-send-amount') as HTMLInputElement | null;
      if (_ai) { _ai.value = ''; _ai.classList.remove('wk-send-amount--over'); }
      document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
      const _ac = document.getElementById('wk-send-clear');
      if (_ac) _ac.style.display = 'none';
      const _sb = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
      if (_sb) _sb.disabled = true;
    }
    _patchNsPrice();
    _patchNsStatus();
    _patchNsRoute();
    // Auto-expand target row when user owns the name
    if (nsAvail === 'owned' || nsAvail === 'taken') {
      const ws = getState();
      const isOwned = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === (nsLabel || '').toLowerCase()) ||
        (nsTargetAddress && ws.address && nsTargetAddress.toLowerCase() === ws.address.toLowerCase());
      if (isOwned) {
        const routeEl = document.getElementById('wk-ns-route');
        void routeEl; // stays as the ▾ arrow left it
      }
    }
    _syncNftCardToInput();
  };

  if (label.length >= 5) {
    if (ns5CharPriceUsd != null) {
      // Already loaded — show instantly, only fetch availability + Tradeport listing
      nsPriceUsd = ns5CharPriceUsd;
      _patchNsPrice();
      const ws = getState();
      const _extra = nsRealOwnerAddr ? [nsRealOwnerAddr] : undefined;
      const [statusResult, tpResult] = await Promise.allSettled([
        checkDomainStatus(label, ws.address || undefined, _extra),
        fetchTradeportListing(label),
      ]);
      if (nsPriceFetchFor !== label) return;
      _applyStatusAndListing(
        statusResult.status === 'fulfilled' ? statusResult.value : null,
        tpResult.status === 'fulfilled' ? tpResult.value : null,
      );
      return;
    }
    // First 5+ char lookup — fetch price once, then cache it
    const ws = getState();
    const _extra = nsRealOwnerAddr ? [nsRealOwnerAddr] : undefined;
    const [priceResult, statusResult, tpResult] = await Promise.allSettled([
      fetchDomainPriceUsd(label),
      checkDomainStatus(label, ws.address || undefined, _extra),
      fetchTradeportListing(label),
    ]);
    if (nsPriceFetchFor !== label) return;
    if (priceResult.status === 'fulfilled') {
      ns5CharPriceUsd = priceResult.value;
    }
    nsPriceUsd = priceResult.status === 'fulfilled' ? priceResult.value : null;
    _applyStatusAndListing(
      statusResult.status === 'fulfilled' ? statusResult.value : null,
      tpResult.status === 'fulfilled' ? tpResult.value : null,
    );
    return;
  }

  // 3–4 char names have variable pricing — fetch all in parallel
  const ws = getState();
  const _extra = nsRealOwnerAddr ? [nsRealOwnerAddr] : undefined;
  const [priceResult, statusResult, tpResult] = await Promise.allSettled([
    fetchDomainPriceUsd(label),
    checkDomainStatus(label, ws.address || undefined, _extra),
    fetchTradeportListing(label),
  ]);
  if (nsPriceFetchFor !== label) return;
  nsPriceUsd = priceResult.status === 'fulfilled' ? priceResult.value : null;
  _applyStatusAndListing(
    statusResult.status === 'fulfilled' ? statusResult.value : null,
    tpResult.status === 'fulfilled' ? tpResult.value : null,
  );
}

function _patchNsPrice() {
  _syncRosterViewToInput();
  const chip = document.getElementById('wk-ns-price-chip');
  if (chip) chip.innerHTML = _nsPriceHtml();
  // Show clear button when price/listing populates the row
  const nsClearBtn = document.getElementById('wk-ns-clear-btn');
  if (nsClearBtn && nsLabel) nsClearBtn.style.display = '';
  _patchNsRoute();
}

function _nsRouteHtml(): string {
  // Subname mode: show parent badge + unpin
  if (nsSubnameParent) {
    const parentBare = nsSubnameParent.name.replace(/\.sui$/, '');
    return `<span class="wk-ns-route"><span class="wk-ns-subname-badge">${esc(parentBare)}.sui</span><button id="wk-ns-unpin-btn" class="wk-ns-unpin-btn" type="button" title="Exit subname mode">\u2715</button></span>`;
  }

  // After a successful registration, show the tx digest instead of the route indicator
  if (nsLastDigest) {
    const short = nsLastDigest.slice(0, 8) + '…' + nsLastDigest.slice(-4);
    return `<span class="wk-ns-route"><a class="wk-ns-digest" id="wk-ns-digest-link" href="https://suiscan.xyz/mainnet/tx/${nsLastDigest}" target="_blank" rel="noopener" title="View on SuiScan" style="cursor:pointer;color:inherit;text-decoration:none">${short} \u2197</a></span>`;
  }

  const walletAddr = getState().address?.toLowerCase() ?? '';
  const walletAddrRaw = getState().address ?? '';
  const resolvedAddr = nsTargetAddress ?? nsNftOwner;
  const isOwnerAddr = resolvedAddr
    ? resolvedAddr.toLowerCase() === walletAddr
    : false;

  // Check early if the current label is an owned NFT (used for display fallback + click logic)
  const bareLabel = nsLabel.toLowerCase();
  const isOwnedName = nsAvail === 'owned' || nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === bareLabel && d.kind === 'nft');

  // Resolve the display address: target → nft owner → wallet (for available/idle/owned)
  let displayAddr = nsTargetAddress ?? nsNftOwner;
  if (!displayAddr && walletAddrRaw) {
    // Fall back to wallet address for idle, available, or owned names (no target set yet)
    if (!nsLabel || nsLabel.length < 3 || nsAvail === 'available' || nsAvail === null || isOwnedName) {
      displayAddr = walletAddrRaw;
    }
  }

  // Always show the row — dim placeholder when no wallet connected
  if (!displayAddr) {
    return `<div class="wk-ns-target-row wk-ns-target-row--dim wk-ns-target-row--toggle" title="Show names"><span class="wk-ns-target-icon">\u25ce</span><span class="wk-ns-target-addr">\u2014</span></div>`;
  }

  // Show "resolving…" spinner when a valid label is typed but availability not yet known
  if (nsLabel && nsLabel.length >= 3 && nsAvail === null && !nsTargetAddress) {
    return `<div class="wk-ns-target-row wk-ns-target-row--loading"><span class="wk-ns-target-icon">\u25ce</span><span class="wk-ns-target-addr">resolving\u2026</span></div>`;
  }

  // Expand to the full hex address when the user is looking at
  // the idle / no-label state — their own wallet is what the
  // bar shows, and they deserve to see it in full. Collapse to
  // the short form only when a specific name is being resolved
  // (so other names' targets stay compact).
  const shortAddr = truncAddr(displayAddr);

  // Check if current name is listed in a kiosk (Tradeport)
  const isKioskName = nsOwnedDomains.some(d => d.inKiosk && d.name.replace(/\.sui$/, '').toLowerCase() === bareLabel);

  // Color by color name — purple = self-target (address points to your wallet)
  // dim = no name typed yet (idle placeholder showing wallet address)
  let colorClass = 'wk-ns-target-row--blue'; // default: blue (taken by someone else)
  if (!nsLabel || nsLabel.length < 3 || nsAvail === null) colorClass = 'wk-ns-target-row--dim';
  else if (_nsListing()) colorClass = 'wk-ns-target-row--orange'; // marketplace listing (purchasable)
  else if (isKioskName) colorClass = 'wk-ns-target-row--orange';
  else if (nsAvail === 'grace') colorClass = 'wk-ns-target-row--red';
  else if (isOwnerAddr || isOwnedName) colorClass = 'wk-ns-target-row--purple';
  else if (nsAvail === 'available') colorClass = 'wk-ns-target-row--green';

  // Owned names: icon opens target editor; whole row is copyable
  const canEditTarget = isOwnerAddr || isOwnedName;
  const iconId = canEditTarget ? ' id="wk-ns-target-edit-btn"' : '';
  const iconTitle = canEditTarget ? ' title="Change target address"' : '';

  let extra = '';
  if (nsAvail === 'grace') extra = `<span class="wk-ns-target-grace">${_graceEndDate()}</span>`;

  // Transfer input mode — replace target row with recipient input
  if (nsTransferInputOpen && canEditTarget) {
    return `<div class="wk-ns-target-row wk-ns-target-row--green wk-ns-target-row--transfer-input">
      <input id="wk-ns-transfer-input" class="wk-ns-transfer-input" type="text" value="${esc(nsTransferRecipient)}" placeholder="name.sui or 0x\u2026" spellcheck="false" autocomplete="off">
      <button id="wk-ns-transfer-submit" class="wk-ns-transfer-submit" type="button" title="Transfer NFT">\u2192</button>
      <button id="wk-ns-transfer-cancel" class="wk-ns-transfer-cancel" type="button" title="Cancel">\u2715</button>
    </div>`;
  }

  // Set target address input mode
  if (nsShowTargetInput && canEditTarget) {
    return `<div class="wk-ns-target-row wk-ns-target-row--yellow wk-ns-target-row--transfer-input">
      <input id="wk-ns-set-target-input" class="wk-ns-transfer-input" type="text" value="${esc(nsNewTargetAddr)}" placeholder="0x\u2026 target address" spellcheck="false" autocomplete="off">
      <button id="wk-ns-set-target-submit" class="wk-ns-set-target-submit" type="button" title="Set target address">\u2713</button>
      <button id="wk-ns-set-target-cancel" class="wk-ns-set-target-cancel" type="button" title="Cancel">\u2715</button>
    </div>`;
  }

  const isDim = colorClass === 'wk-ns-target-row--dim';
  const rowCls = isDim ? 'wk-ns-target-row--toggle' : 'wk-ns-target-row--copy';
  const rowTitle = isDim ? 'Show names' : `Copy Target ${shortAddr}`;
  const transferBtn = canEditTarget ? `<button id="wk-ns-transfer-btn" class="wk-ns-transfer-btn" type="button" title="Transfer ${esc(nsLabel)}.sui NFT">\u27a4</button>` : '';
  // Roster show/hide — right of the address; for someone else's name it
  // shows THEIR roster (cleared back to yours when the input empties).
  const _peekIsOther = !isOwnerAddr && !isOwnedName && displayAddr.toLowerCase() !== walletAddr;
  const _peekOpen = nsRosterOpen && (_peekIsOther
    ? (_rosterViewActive() && _rosterViewAddr!.toLowerCase() === displayAddr.toLowerCase())
    : !_rosterViewActive());
  const _peekWho = _peekIsOther && nsLabel ? `${esc(nsLabel)}.sui` : 'your';
  const rosterBtn = isDim ? '' : `<button id="wk-ns-roster-peek-btn" class="wk-ns-roster-peek-btn${_peekOpen ? ' wk-ns-roster-peek-btn--open' : ''}" type="button" data-peek-addr="${esc(displayAddr)}" aria-pressed="${_peekOpen}" title="${_peekOpen ? 'Hide' : 'Show'} ${_peekWho}${_peekIsOther ? '\u2019s' : ''} roster">${_shapeOnlySvg('blue-square', 10)}<span>${_peekOpen ? 'Hide' : 'Roster'}</span></button>`;
  // When owned, the leading icon becomes the yellow set-target button (no separate setTargetBtn needed)
  const leadingIcon = canEditTarget
    ? `<button id="wk-ns-set-target-btn" class="wk-ns-set-target-btn" type="button" title="Change target address">\u25ce</button>`
    : `<span class="wk-ns-target-icon">\u25ce</span>`;
  return `<div class="wk-ns-target-row ${colorClass} ${rowCls}"${isDim ? '' : ` data-copy-target="${esc(displayAddr)}"`} title="${rowTitle}">${leadingIcon}<span class="wk-ns-target-addr">${shortAddr}</span>${rosterBtn}${extra}${transferBtn}</div>`;
}

type RosterSortMode = 'exp-asc' | 'exp-desc' | 'az' | 'za';
type RosterFilterMode = 'active' | 'expired';
function _rosterSortLabel(): string {
  return _rosterSort === 'az' || _rosterSort === 'za' ? 'A\u2013Z' : 'Days';
}
function _rosterSortTitle(): string {
  return _rosterSort === 'az' ? 'A to Z' : _rosterSort === 'za' ? 'Z to A' : _rosterSort === 'exp-desc' ? 'latest expiry first' : 'soonest expiry first';
}

let _rosterSort: RosterSortMode = (() => {
  try {
    const v = localStorage.getItem('ski:roster-sort');
    if (v === 'exp-asc' || v === 'exp-desc' || v === 'az' || v === 'za') return v;
  } catch {}
  return 'exp-asc';
})();

// Expired names are filtered out on every load; the Exp pill shows them
// for this page view only (not persisted).
let _rosterFilter: RosterFilterMode = 'active';
try { localStorage.removeItem('ski:roster-filter'); } catch {}

interface HistoricalDomainEntry {
  name: string;
  objectId?: string;
  expirationMs?: number;
}

function _rosterRemovedKey(addr: string): string {
  return `ski:roster-removed:${addr.toLowerCase()}`;
}
function _rosterHistoryKey(addr: string): string {
  return `ski:roster-history:${addr.toLowerCase()}`;
}
function _loadRosterRemoved(addr: string): Set<string> {
  if (!addr) return new Set();
  try {
    const arr = JSON.parse(localStorage.getItem(_rosterRemovedKey(addr)) || '[]');
    return new Set(Array.isArray(arr) ? arr.map((x: unknown) => String(x).toLowerCase()) : []);
  } catch { return new Set(); }
}
function _markDomainRemovedFromHistory(addr: string, bareName: string): void {
  if (!addr || !bareName) return;
  const key = bareName.replace(/\.sui$/i, '').toLowerCase();
  const removed = _loadRosterRemoved(addr);
  removed.add(key);
  try { localStorage.setItem(_rosterRemovedKey(addr), JSON.stringify([...removed])); } catch {}
  try {
    const hist: HistoricalDomainEntry[] = JSON.parse(localStorage.getItem(_rosterHistoryKey(addr)) || '[]');
    const filtered = Array.isArray(hist)
      ? hist.filter(h => h.name.replace(/\.sui$/i, '').toLowerCase() !== key)
      : [];
    localStorage.setItem(_rosterHistoryKey(addr), JSON.stringify(filtered));
  } catch {}
}
function _syncRosterHistory(addr: string, liveDomains: OwnedDomain[]): OwnedDomain[] {
  if (!addr) return liveDomains;
  const now = Date.now();
  const removed = _loadRosterRemoved(addr);
  let hist: HistoricalDomainEntry[] = [];
  try {
    const parsed = JSON.parse(localStorage.getItem(_rosterHistoryKey(addr)) || '[]');
    if (Array.isArray(parsed)) hist = parsed;
  } catch {}
  const byBare = new Map<string, HistoricalDomainEntry>();
  for (const h of hist) {
    const b = String(h.name || '').replace(/\.sui$/i, '').toLowerCase();
    if (b && !removed.has(b)) byBare.set(b, h);
  }
  const liveBare = new Set<string>();
  for (const d of liveDomains) {
    const b = d.name.replace(/\.sui$/i, '').toLowerCase();
    liveBare.add(b);
    if (!removed.has(b) && d.kind === 'nft') {
      byBare.set(b, { name: d.name, objectId: d.objectId, expirationMs: d.expirationMs });
    }
  }
  try { localStorage.setItem(_rosterHistoryKey(addr), JSON.stringify([...byBare.values()])); } catch {}
  const merged: OwnedDomain[] = liveDomains
    .filter(d => {
      const b = d.name.replace(/\.sui$/i, '').toLowerCase();
      const isExp = Boolean(d.expired || (d.expirationMs && d.expirationMs < now));
      return !(isExp && removed.has(b));
    })
    .map(d => ({
      ...d,
      expired: Boolean(d.expired || (d.expirationMs && d.expirationMs < now)),
    }));
  // Include historical names that expired & disappeared from wallet unless deliberately removed
  for (const [b, h] of byBare.entries()) {
    if (liveBare.has(b) || removed.has(b)) continue;
    if (h.expirationMs && h.expirationMs < now) {
      merged.push({
        name: h.name.endsWith('.sui') ? h.name : `${h.name}.sui`,
        objectId: '',
        kind: 'nft',
        allowLeaf: false,
        allowNode: false,
        expirationMs: h.expirationMs,
        expired: true,
      });
    }
  }
  return merged;
}

/** Read-only roster for a peeked address (owner of the typed name). */
function _rosterViewListHtml(): string {
  const now = Date.now();
  const addr = _rosterViewAddr || '';
  const who = _rosterViewLabel ? `${_rosterViewLabel}.sui` : `${addr.slice(0, 6)}\u2026${addr.slice(-4)}`;
  const domains = (_rosterViewDomains ?? []).map(d => ({
    ...d,
    expired: Boolean(d.expired || (d.expirationMs && d.expirationMs < now)),
  }));
  const activeCount = domains.filter(d => !d.expired).length;
  const expiredCount = domains.length - activeCount;
  const filtered = domains.filter(d => _rosterFilter === 'active' ? !d.expired : _rosterFilter === 'expired' ? d.expired : true);
  const sorted = [...filtered].sort((a, b) => {
    const aB = a.name.replace(/\.sui$/, '').toLowerCase();
    const bB = b.name.replace(/\.sui$/, '').toLowerCase();
    if (_rosterSort === 'az') return aB.localeCompare(bB);
    if (_rosterSort === 'za') return bB.localeCompare(aB);
    const desc = _rosterSort === 'exp-desc';
    const ea = a.expirationMs ?? (desc ? -Infinity : Infinity);
    const eb = b.expirationMs ?? (desc ? -Infinity : Infinity);
    if (ea !== eb) return desc ? eb - ea : ea - eb;
    return aB.localeCompare(bB);
  });
  // The typed name leads the row, like your primary does in your roster
  const leadBare = _rosterViewLabel.toLowerCase();
  let leadHtml = '';
  const chips: string[] = [];
  for (const d of sorted) {
    const bare = d.name.replace(/\.sui$/, '');
    const shape: SkiDotVariant = d.expired ? 'red-hexagon' : d.kind === 'cap' ? 'black-diamond' : 'blue-square';
    let expiryHtml = '';
    if (d.expirationMs && !d.expired) {
      const daysLeft = Math.max(0, Math.ceil((d.expirationMs - now) / 86_400_000));
      let cls = 'wk-ns-owned-expiry';
      if (daysLeft <= 30) cls += ' wk-ns-owned-expiry--urgent';
      else if (daysLeft <= 90) cls += ' wk-ns-owned-expiry--warn';
      expiryHtml = `<span class="${cls}">${daysLeft}d</span>`;
    }
    const badge = d.inKiosk ? '<span class="wk-ns-owned-kiosk">listed</span>' : d.kind === 'cap' ? '<span class="wk-ns-owned-cap">cap</span>' : '';
    const isLead = !d.expired && bare.toLowerCase() === leadBare;
    const cls = `wk-ns-owned-chip${d.inKiosk ? ' wk-ns-owned-chip--kiosk' : ''}${isLead ? ' wk-ns-owned-chip--primary' : ''}${d.expired ? ' wk-ns-owned-chip--expired' : ''}`;
    const title = d.expired ? `${d.name} (expired)` : d.name;
    const html = `<button class="${cls}" data-domain="${esc(bare)}"${d.expired ? ' data-expired="1"' : ''} type="button" title="${esc(title)}">${_shapeOnlySvg(shape, 12)}<span class="wk-ns-owned-chip-name">${esc(bare)}</span>${badge}${expiryHtml}</button>`;
    if (isLead && _rosterFilter !== 'expired') leadHtml = html; else chips.push(html);
  }
  const loading = _rosterViewDomains === null;
  const header = `<div class="wk-ns-owned-header wk-ns-owned-header--peek">
    <span class="wk-ns-owned-title">${_shapeOnlySvg('blue-square', 14)}<span class="wk-ns-owned-label">${esc(who)}</span><span class="wk-ns-owned-peek-tag">Roster</span></span>
    <span class="wk-ns-owned-tally wk-ns-owned-tally--static" title="${activeCount} active${expiredCount ? `, ${expiredCount} expired` : ''}">${loading ? '\u2026' : activeCount}</span>
  </div>`;
  const controlsHtml = `<div class="wk-ns-roster-controls" role="toolbar" aria-label="Sort and filter roster">
    <button type="button" class="wk-ns-roster-ctl wk-ns-roster-ctl--sort" data-roster-sort="mode" title="Sort by ${_rosterSort === 'az' || _rosterSort === 'za' ? 'name' : 'days left'} (click for ${_rosterSort === 'az' || _rosterSort === 'za' ? 'days left' : 'name'})">${_rosterSortLabel()}</button>
    <button type="button" class="wk-ns-roster-ctl wk-ns-roster-ctl--rev" data-roster-sort="reverse" title="Order: ${_rosterSortTitle()} (click to reverse)">${_rosterSort === 'exp-desc' || _rosterSort === 'za' ? '\u2193' : '\u2191'}</button>
    <button type="button" class="wk-ns-roster-ctl${_rosterFilter === 'expired' ? ' wk-ns-roster-ctl--active' : ''}${expiredCount > 0 ? ' wk-ns-roster-ctl--exp' : ''}" data-roster-filter="toggle-expired" aria-pressed="${_rosterFilter === 'expired'}" title="${_rosterFilter === 'expired' ? 'Back to active names' : 'Show expired names'}">Exp${expiredCount > 0 ? ` ${expiredCount}` : ''}</button>
  </div>`;
  const empty = loading
    ? `<div class="wk-ns-roster-empty">Loading ${esc(who)}\u2026</div>`
    : chips.length === 0 && !leadHtml
      ? `<div class="wk-ns-roster-empty">${domains.length === 0 ? `No names held by ${esc(who)}` : 'No matching names'}</div>`
      : '';
  return `<div class="wk-ns-owned-inner wk-ns-owned-inner--peek">${header}<div class="wk-ns-owned-primary-row">${leadHtml}${controlsHtml}</div><div class="wk-ns-owned-grid">${chips.join('')}${empty}</div></div>`;
}

function _nsOwnedListHtml(): string {
  if (_rosterViewActive()) return _rosterViewListHtml();
  const now = Date.now();
  const wsAddr = getState().address || '';
  const allDomains = _syncRosterHistory(wsAddr, nsOwnedDomains);
  const activeCount = allDomains.filter(d => !d.expired).length;
  const expiredCount = allDomains.filter(d => d.expired).length;

  // Apply expired/active filter
  const filteredDomains = allDomains.filter(d => {
    if (_rosterFilter === 'active') return !d.expired;
    if (_rosterFilter === 'expired') return Boolean(d.expired);
    return true;
  });

  // Sort according to user's selected mode (A-Z, Z-A, Exp asc, Exp desc)
  const sorted = [...filteredDomains].sort((a, b) => {
    const aB = a.name.replace(/\.sui$/, '').toLowerCase();
    const bB = b.name.replace(/\.sui$/, '').toLowerCase();
    if (_rosterSort === 'az') return aB.localeCompare(bB);
    if (_rosterSort === 'za') return bB.localeCompare(aB);
    if (_rosterSort === 'exp-desc') {
      const ea = a.expirationMs ?? -Infinity;
      const eb = b.expirationMs ?? -Infinity;
      if (ea !== eb) return eb - ea;
      return aB.localeCompare(bB);
    }
    // Default 'exp-asc': soonest expiry first (expired & near-expiry at top, no-expiry last)
    const ea = a.expirationMs ?? Infinity;
    const eb = b.expirationMs ?? Infinity;
    if (ea !== eb) return ea - eb;
    return aB.localeCompare(bB);
  });

  // Filter wishlist: exclude names already in owned/expired list
  const ownedNames = new Set(allDomains.map(d => d.name.replace(/\.sui$/, '').toLowerCase()));
  const wishItems = _rosterFilter === 'expired' ? [] : nsWishlist.filter(w => !ownedNames.has(w));

  const totalAll = allDomains.length + nsWishlist.filter(w => !ownedNames.has(w)).length;
  if (totalAll === 0) return '';

  // Filter query from current input — ONLY dim non-matches when at least one
  // roster item actually matches the input (prevents unowned searches like
  // "splash" or "superteam" from dimming the entire roster!).
  const filterQ = nsLabel.trim().toLowerCase();
  const hasFilter = filterQ.length > 0 && !nsSubnameParent;
  const anyMatches = hasFilter && (
    sorted.some(d => d.name.replace(/\.sui$/, '').toLowerCase().includes(filterQ)) ||
    wishItems.some(w => w.includes(filterQ))
  );

  // Build chip data with match info
  const primaryBare = app.suinsName ? app.suinsName.replace(/\.sui$/, '').toLowerCase() : '';
  type ChipEntry = { html: string; matches: boolean };
  let primaryChipHtml = '';
  const chipEntries: ChipEntry[] = [];
  for (const d of sorted) {
    const bare = d.name.replace(/\.sui$/, '');
    const isExpired = Boolean(d.expired || (d.expirationMs && d.expirationMs < now));
    const isPrimary = !isExpired && Boolean(primaryBare && bare.toLowerCase() === primaryBare);
    const matches = !anyMatches || bare.toLowerCase().includes(filterQ);
    const shape: SkiDotVariant = isExpired ? 'red-hexagon' : d.kind === 'cap' ? 'black-diamond' : 'blue-square';
    const shapeSvg = _shapeOnlySvg(shape, 12);
    let expiryHtml = '';
    let expiredDaysAgo = 0;
    if (d.expirationMs) {
      if (isExpired) {
        expiredDaysAgo = Math.max(1, Math.floor((now - d.expirationMs) / 86_400_000));
      } else {
        const daysLeft = Math.max(0, Math.ceil((d.expirationMs - now) / 86_400_000));
        let cls = 'wk-ns-owned-expiry';
        if (daysLeft <= 30) cls += ' wk-ns-owned-expiry--urgent';
        else if (daysLeft <= 90) cls += ' wk-ns-owned-expiry--warn';
        expiryHtml = `<span class="${cls}">${daysLeft}d</span>`;
      }
    }
    let badge = '';
    if (d.inKiosk) badge = '<span class="wk-ns-owned-kiosk">listed</span>';
    else if (d.kind === 'cap') badge = '<span class="wk-ns-owned-cap">cap</span>';
    let thunderHtml = '';
    const _tcOn = _thunderCounts[bare.toLowerCase()] ?? 0;
    if (_tcOn > 0 && !isExpired) {
      const pulseCls = ' wk-ns-thunder-badge--pulse';
      thunderHtml = `<span class="wk-ns-thunder-badge${pulseCls}" data-thunder-count="${_tcOn}" data-domain="${esc(bare)}" title="${_tcOn} thunder${_tcOn > 1 ? 's' : ''}">\u26c8\ufe0f${_tcOn > 1 ? _tcOn : ''}</span>`;
    }
    let expiredActionHtml = '';
    if (isExpired) {
      if (d.objectId) {
        const isSub = bare.includes('.');
        expiredActionHtml = `<span class="wk-ns-expired-burn" data-burn-expired="${esc(d.objectId)}" data-burn-domain="${esc(bare)}" data-burn-sub="${isSub ? '1' : '0'}" title="Burn expired SuiNS NFT on-chain (reclaims SUI rebate) &amp; remove from roster">\u{1F525}</span>`;
      } else {
        expiredActionHtml = `<span class="wk-ns-expired-rm" data-rm-expired="${esc(bare)}" title="Remove expired name from roster history">\u2715</span>`;
      }
    }
    const kioskCls = d.inKiosk ? ' wk-ns-owned-chip--kiosk' : '';
    const primaryCls = isPrimary ? ' wk-ns-owned-chip--primary' : '';
    const expiredCls = isExpired ? ' wk-ns-owned-chip--expired' : '';
    const dimCls = anyMatches && !matches && _tcOn <= 0 ? ' wk-ns-owned-chip--dim' : '';
    const titleStr = isExpired
      ? `${d.name} (expired${expiredDaysAgo ? ` ${expiredDaysAgo}d ago` : ''} — ${d.objectId ? 'click flame to burn NFT & reclaim SUI rebate' : 'expired history entry'})`
      : d.name;
    const html = `<button class="wk-ns-owned-chip${kioskCls}${primaryCls}${expiredCls}${dimCls}" data-domain="${esc(bare)}"${isExpired ? ' data-expired="1"' : ''} type="button" title="${esc(titleStr)}">${shapeSvg}<span class="wk-ns-owned-chip-name">${esc(bare)}</span>${badge}${expiryHtml}${thunderHtml}${expiredActionHtml}</button>`;
    if (isPrimary && _rosterFilter !== 'expired') {
      primaryChipHtml = html;
    } else {
      chipEntries.push({ html, matches });
    }
  }

  // Wishlist chips (black-diamond)
  for (const w of wishItems) {
    const matches = !anyMatches || w.includes(filterQ);
    const wishSvg = _shapeOnlySvg('black-diamond', 12);
    const dimCls = anyMatches && !matches ? ' wk-ns-owned-chip--dim' : '';
    chipEntries.push({
      html: `<button class="wk-ns-owned-chip wk-ns-owned-chip--wish${dimCls}" data-domain="${esc(w)}" data-wish="1" type="button" title="${esc(w)}.sui">${wishSvg}<span class="wk-ns-owned-chip-name">${esc(w)}</span><span class="wk-ns-wish-rm" data-wish-rm="${esc(w)}" title="Remove">\u2715</span></button>`,
      matches,
    });
  }

  if (anyMatches) chipEntries.sort((a, b) => (a.matches === b.matches ? 0 : a.matches ? -1 : 1));
  const chips = chipEntries.map(e => e.html);

  // Estimate yearly renewal cost for ACTIVE non-cap domains only
  let yearlyUsd = 0;
  for (const d of allDomains) {
    if (d.kind === 'cap' || d.expired) continue;
    const bare = d.name.replace(/\.sui$/, '');
    const len = bare.length;
    yearlyUsd += len === 3 ? 500 : len === 4 ? 100 : 10;
  }
  const savingsUsd = Math.round(yearlyUsd * 0.25);

  const monthlyUsd = (yearlyUsd / 12);
  const monthlySavings = (savingsUsd / 12);
  const _statsVisible = (() => { try { return localStorage.getItem('ski:roster-stats') !== '0'; } catch { return true; } })();
  let statsHtml = '';
  if (yearlyUsd > 0) {
    statsHtml = `<div class="wk-ns-owned-stats" id="wk-roster-stats"${_statsVisible ? '' : ' hidden'}><span class="wk-ns-owned-renewal">$${monthlyUsd.toFixed(2)}/mo</span><span class="wk-ns-owned-savings">-$${monthlySavings.toFixed(2)}/mo</span></div>`;
  }
  // Color shape (blue square if named, black diamond if unnamed) + Roster label
  const rosterShape: SkiDotVariant = (primaryChipHtml || app.suinsName) ? 'blue-square' : 'black-diamond';
  const header = `<div class="wk-ns-owned-header">
    <span class="wk-ns-owned-title">${_shapeOnlySvg(rosterShape, 14)}<span class="wk-ns-owned-label">Roster</span></span>
    ${statsHtml}<button class="wk-ns-owned-tally" id="wk-roster-tally" type="button" title="Toggle cost stats" onclick="event.stopPropagation();var s=document.getElementById('wk-roster-stats');if(s){var v=s.hasAttribute('hidden');if(v)s.removeAttribute('hidden');else s.setAttribute('hidden','');try{localStorage.setItem('ski:roster-stats',v?'1':'0')}catch(e){}}">${activeCount}</button>
  </div>`;

  // Sort & Filter toolbar placed inline next to the primary name chip
  const controlsHtml = `<div class="wk-ns-roster-controls" role="toolbar" aria-label="Sort and filter roster">
    <button type="button" class="wk-ns-roster-ctl wk-ns-roster-ctl--sort" data-roster-sort="mode" title="Sort by ${_rosterSort === 'az' || _rosterSort === 'za' ? 'name' : 'days left'} (click for ${_rosterSort === 'az' || _rosterSort === 'za' ? 'days left' : 'name'})">${_rosterSortLabel()}</button>
    <button type="button" class="wk-ns-roster-ctl wk-ns-roster-ctl--rev" data-roster-sort="reverse" title="Order: ${_rosterSortTitle()} (click to reverse)">${_rosterSort === 'exp-desc' || _rosterSort === 'za' ? '\u2193' : '\u2191'}</button>
    <button type="button" class="wk-ns-roster-ctl${_rosterFilter === 'expired' ? ' wk-ns-roster-ctl--active' : ''}${expiredCount > 0 ? ' wk-ns-roster-ctl--exp' : ''}" data-roster-filter="toggle-expired" aria-pressed="${_rosterFilter === 'expired'}" title="${_rosterFilter === 'expired' ? 'Back to active names' : 'Show expired names'}">Exp${expiredCount > 0 ? ` ${expiredCount}` : ''}</button>
  </div>`;

  const primaryRowHtml = `<div class="wk-ns-owned-primary-row">${primaryChipHtml}${controlsHtml}</div>`;
  const emptyGridHtml = chips.length === 0 && !primaryChipHtml
    ? `<div class="wk-ns-roster-empty">${_rosterFilter === 'expired' ? 'No expired names' : 'No matching names'}</div>`
    : '';
  return `<div class="wk-ns-owned-inner">${header}${primaryRowHtml}<div class="wk-ns-owned-grid">${chips.join('')}${emptyGridHtml}</div></div>`;
}

/** Clear the NS input and reset price/status when opening the roster. */
function _clearNsInput() {
  const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
  if (inp) inp.value = '';
  nsLabel = '';
  nsPriceUsd = null;
  nsAvail = null;
  nsGraceEndMs = 0;
  nsTargetAddress = null;
  nsNftOwner = null;
  nsLastDigest = '';
  nsKioskListing = null; nsTradeportListing = null;
  nsPriceFetchFor = '';
  if (nsPriceDebounce) clearTimeout(nsPriceDebounce);
  // Clear amount + red styling when listing was populating it
  pendingSendAmount = '';
  const amtInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
  if (amtInput) { amtInput.value = ''; amtInput.classList.remove('wk-send-amount--over'); }
  document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
  document.querySelector('.wk-ns-dot-sui')?.classList.remove('wk-ns-dot-sui--insufficient');
  const clearBtn = document.getElementById('wk-send-clear');
  if (clearBtn) clearBtn.style.display = 'none';
  _patchNsPrice();
  _patchNsStatus();
  _patchNsRoute();
  _patchNsOwnedList();
  _syncNftCardToInput();
}

const _rosterQrCache = new Map<string, string>();

// Glaceon Lv.30 #141 — attachment blob-URL cache. Keyed by
// `${messageId}:${attachIdx}` so re-renders reuse the decoded Blob URL
// without re-fetching or re-decrypting via the Seal handle. Images are
// auto-loaded on bubble paint; files load on click. Callers should
// revokeObjectURL when a bubble is discarded, but we also rely on the
// browser reclaiming blobs when the page unloads.
const _attachBlobCache = new Map<string, { url: string; mime: string; fileName: string }>();

/** Populate #wk-roster-qr if it has a data-qr-addr (cache miss). Caches SVG in memory for sync inline on next render. */
function _loadRosterQr() {
  const qrSlot = document.getElementById('wk-roster-qr');
  if (!qrSlot) return;
  const addr = qrSlot.dataset.qrAddr; // only set on cache-miss divs
  if (!addr) return; // already rendered inline from cache
  const color = qrSlot.dataset.qrColor;
  const cacheKey = `${color ?? 'blue'}:${addr}`;
  getQrSvg(addr, color).then(svg => {
    _rosterQrCache.set(cacheKey, svg);
    if (document.getElementById('wk-roster-qr')) qrSlot.innerHTML = svg;
  }).catch(() => {});
}

function _patchNsOwnedList() {
  const el = document.getElementById('wk-ns-owned-list');
  if (!el) return;
  _saveRosterScroll();
  el.innerHTML = _nsOwnedListHtml();
  _attachOwnedGridWheel();
  _attachNftPopoverListeners();
  _restoreRosterScroll();
  _loadRosterQr();
}

/** Attach horizontal wheel-scroll to the owned names grid. */
function _attachOwnedGridWheel() {
  const grid = document.querySelector('.wk-ns-owned-grid') as HTMLElement | null;
  if (!grid) return;
  grid.addEventListener('wheel', (e) => {
    if (grid.scrollWidth > grid.clientWidth) {
      e.preventDefault();
      grid.scrollLeft += e.deltaY || e.deltaX;
    }
  }, { passive: false });
  grid.addEventListener('scroll', _saveRosterScroll, { passive: true });
}

// ─── NFT Card Popover (hover on roster chips) ────────────────────────

let _nftPopover: HTMLElement | null = null;
let _nftPopoverHideTimer: ReturnType<typeof setTimeout> | null = null;
let _nftPopoverPinned = false;
// Default-collapsed per-session so the card shows just the
// domain row on load. Users can expand it by clicking the
// card. Prevents low-signal / slow / sometimes-wrong balance
// lookups from dominating the first impression of a name.
let _nftCardExpanded = (() => { try { return sessionStorage.getItem('ski:nft-card-expanded') === '1'; } catch { return false; } })();
let _lastNftCardDomain: string = (() => { try { return sessionStorage.getItem('ski:nft-card-domain') ?? ''; } catch { return ''; } })();

function _ensureNftPopover(): HTMLElement {
  // Use the inline slot inside the roster
  const inline = document.getElementById('ski-nft-inline');
  if (inline) { _nftPopover = inline; return inline; }
  if (_nftPopover) return _nftPopover;
  // Fallback — shouldn't happen, but create a hidden div
  const el = document.createElement('div');
  el.id = 'ski-nft-inline';
  el.className = 'ski-nft-inline';
  el.setAttribute('hidden', '');
  _nftPopover = el;
  return el;
}

function _hideNftPopover(immediate = false) {
  if (_nftPopoverHideTimer) { clearTimeout(_nftPopoverHideTimer); _nftPopoverHideTimer = null; }
  if (_nftPopoverPinned && !immediate) return;
  if (immediate) { _nftPopoverPinned = false; _nftPopover?.setAttribute('hidden', ''); return; }
  _nftPopoverHideTimer = setTimeout(() => {
    _nftPopover?.setAttribute('hidden', '');
  }, NFT_POPOVER_HIDE_MS);
}

function _showNftPopover(_chip: HTMLElement, _domainBare: string) {
  // Name card retired — the identity QR (.passki.eth form) now lives under
  // the top .sui label. Callers stay wired; this just keeps it hidden.
  _hideNftPopover(true);
}

/** Sync NFT card to the input box value; fall back to most-thundered chip.
 *  Also manages conversation open/closed state on hard refresh. */
// Cache of (addr → primary .sui bare) resolved via reverseLookupName.
// Persisted across syncs so card re-renders don't re-hit the network.
// `null` means "resolved, no primary" — we don't retry those.
const _cardPrimaryCache = new Map<string, string | null>();

function _syncNftCardToInput(forceShow = false) {
  const inputBare = nsLabel.trim().replace(/\.sui$/, '').toLowerCase();
  let domain = '';
  if (inputBare) {
    // Show card for any resolved name (owned or taken) — not just owned
    const isResolved = nsAvail === 'owned' || nsAvail === 'taken' || nsAvail === 'grace';
    const isOwned = nsAvail === 'owned' || nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === inputBare);
    if (isResolved || isOwned) domain = inputBare;
  }
  // Don't auto-show card on background syncs — only on explicit user interaction
  if (!domain && !forceShow) { _hideNftPopover(true); return; }
  if (domain) {
    // ── Card reflects the primary .sui of the owner/target ──
    // When the user types `umbra` we don't want the card to show
    // umbra in isolation — we want it to show the canonical identity
    // for whoever OWNS or TARGETS umbra. Resolve owner/target's
    // primary .sui and swap it in as the card's domain. Falls back
    // to the typed name if no primary exists or the resolve is in
    // flight.
    const primaryAddr = (nsTargetAddress || nsNftOwner || '').toLowerCase();
    let cardDomain = domain;
    if (primaryAddr) {
      const cached = _cardPrimaryCache.get(primaryAddr);
      if (cached === undefined) {
        // First time seeing this address — render with the typed
        // name now, fire an async resolve, then re-render with the
        // primary once the resolve settles.
        (async () => {
          try {
            const { reverseLookupName } = await import('./client/thunder-stack.js');
            const primary = await reverseLookupName(primaryAddr);
            _cardPrimaryCache.set(primaryAddr, primary || null);
            // Only re-render if the user is still looking at the
            // same input — they may have typed something else.
            if (nsLabel.trim().replace(/\.sui$/, '').toLowerCase() === inputBare) {
              _syncNftCardToInput(forceShow);
            }
          } catch {
            _cardPrimaryCache.set(primaryAddr, null);
          }
        })();
      } else if (cached) {
        cardDomain = cached;
      }
    }
    // Try to find the chip, but show card even without one
    const grid = document.querySelector('.wk-ns-owned-grid') as HTMLElement | null;
    const chip = grid?.querySelector<HTMLElement>(`.wk-ns-owned-chip[data-domain="${cardDomain}"]`)
      || grid?.querySelector<HTMLElement>(`.wk-ns-owned-chip[data-domain="${domain}"]`);
    _showNftPopover(chip || document.getElementById('ski-nft-inline')!, cardDomain);
    _nftPopoverPinned = true;
  } else {
    _hideNftPopover(true);
  }

  // Manage conversation visibility
  const convoEl = document.getElementById('wk-thunder-convo');
  if (!convoEl || !domain) return;
  const quickBtn = document.getElementById('wk-thunder-quick');
  if (false) {
    // Auto-open disabled — Thunder defaults to closed (#63)
    _thunderConvoOpen = true;
    convoEl.removeAttribute('hidden');
    quickBtn?.classList.add('wk-thunder-quick--active');
    _renderConversation(domain);
  } else if (_thunderConvoOpen) {
    convoEl.removeAttribute('hidden');
    quickBtn?.classList.add('wk-thunder-quick--active');
    _renderConversation(domain);
  } else {
    convoEl.setAttribute('hidden', '');
    quickBtn?.classList.remove('wk-thunder-quick--active');
  }
}

function _attachNftPopoverListeners() {
  const grid = document.querySelector('.wk-ns-owned-grid') as HTMLElement | null;
  if (!grid) return;

  // Initial card — sync to input or most-thundered
  _syncNftCardToInput();

  // Click: thunderbolt decrypt OR pin/unpin inline card
  grid.addEventListener('click', async (e) => {
    // Thunderbolt click — decrypt next pending Thunder
    const thunderBadge = (e.target as HTMLElement).closest<HTMLElement>('.wk-ns-thunder-badge');
    const badgeDomain = thunderBadge?.dataset.domain?.toLowerCase();
    const badgeCount = badgeDomain ? (_thunderCounts[badgeDomain] ?? 0) : 0;
    if (thunderBadge && badgeDomain && badgeCount > 0) {
      e.stopPropagation();
      if (_thunderDecryptBusy) return;
      _thunderDecryptBusy = true;
      try {
        const { getThunders } = await import('./client/thunder.js');
        const ws = getState();
        if (!ws.address) return;

        const groupUuid = `thunder-${badgeDomain}`;
        const { messages } = await getThunders({
  
          groupRef: { uuid: groupUuid },
        });

        if (messages.length === 0) { showToast('No thunders found'); _thunderCounts[badgeDomain] = 0; _patchNsOwnedList(); return; }

        const first = messages[0];
        const senderName = first.senderAddress.slice(0, 8) + '\u2026';
        const extra = messages.length > 1 ? ` (+${messages.length - 1} more)` : '';
        showToast(`\u26a1 ${senderName}: ${first.text}${extra}`);

        // Set input to sender's address for reply
        const senderBare = first.senderAddress.slice(0, 8);
        if (senderBare) {
          nsLabel = senderBare;
          const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
          if (inp) inp.value = senderBare;
          skipNextFocusClear = true;
          fetchAndShowNsPrice(senderBare);
        }

        // Show conversation with the sender
        _thunderConvoTarget = ''; // force re-render
        _renderConversation(senderBare || nsLabel.trim());

        // All struck — clear count for this name
        _thunderCounts[badgeDomain] = 0;
        try { localStorage.setItem('ski:thunder-counts', JSON.stringify(_thunderCounts)); } catch {}
        _patchNsOwnedList();
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Decrypt failed';
        if (!msg.toLowerCase().includes('reject')) showToast(msg);
      } finally {
        _thunderDecryptBusy = false;
      }
      return;
    }

    // Chip clicks set the input (handled by outer listener) — card syncs via _syncNftCardToInput
  });
}

/** Fetch owned SuiNS domains for the connected wallet (cached per address). */
async function _fetchOwnedDomains() {
  const ws = getState();
  if (!ws.address) return;
  const fetchAddr = nsRealOwnerAddr || ws.address;
  if (nsOwnedFetchedFor === fetchAddr) return; // already fetched
  nsOwnedFetchedFor = fetchAddr;

  // Try localStorage cache first for instant render
  const cached = _loadCachedOwnedDomains(fetchAddr);
  if (cached) {
    nsOwnedDomains = cached;
    _patchNsOwnedList();
  }

  // Always fetch fresh in background and update
  try {
    const fresh = await fetchOwnedDomains(fetchAddr);
    nsOwnedDomains = fresh;
    _cacheOwnedDomains(fetchAddr, fresh);
    _patchNsOwnedList();
    // Re-check ownership for current label (may have just been purchased)
    if (nsAvail === 'taken' && nsLabel) {
      const _bareCheck = nsLabel.trim().toLowerCase();
      if (fresh.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === _bareCheck)) {
        nsAvail = 'owned';
        _patchNsStatus();
        window.dispatchEvent(new Event('ski:ownership-changed'));
      }
    }

    // Auto pre-rumble any owned names not yet provisioned (covers Tradeport buys, gifts, etc.)
    for (const d of fresh) {
      if (d.kind !== 'nft') continue;
      const bare = d.name.replace(/\.sui$/i, '').toLowerCase();
      if (_preRumbledNames.has(bare)) continue;
      _preRumbledNames.add(bare);
      try { localStorage.setItem('ski:pre-rumbled', JSON.stringify([..._preRumbledNames])); } catch {}
      window.dispatchEvent(new CustomEvent('ski:name-acquired', { detail: { name: bare } }));
    }
  } catch {
    // Silently fail — cached data (if any) still showing
  }
}

/** Input emptied → peeked roster falls back to the keyed-in user's roster. */
function _syncRosterViewToInput() {
  if (_rosterViewAddr && !nsLabel.trim()) _clearRosterView(false), _patchNsOwnedList();
}

function _patchNsRoute() {
  _syncRosterViewToInput();
  const el = document.getElementById('wk-ns-route');
  if (!el) return;
  if (_suiamiVerifyHtml) { el.innerHTML = _suiamiVerifyHtml; return; }
  el.innerHTML = _nsRouteHtml();
}

// Standalone shape SVGs matching ski.svg dot variants exactly:
// - stroke-width = 10% of size (matches ski.svg proportions: sw30 on 310/304 elements)
// - blue square: #4da2ff, no rounded corners (ski.svg rect has no rx)
// - green circle: #22c55e
// - black diamond: white outer polygon + black inner polygon (replicates dot-outer/dot-inner layering)
function _shapeOnlySvg(variant: SkiDotVariant, sizePx = 22): string {
  const s = sizePx;
  const sw = Math.max(1.5, s * 0.10);
  const half = s / 2;
  const pad = sw / 2 + 0.5;
  const ns = `xmlns="http://www.w3.org/2000/svg"`;
  const base = `width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" ${ns} style="display:block"`;
  if (variant === 'green-circle') {
    const r = half - pad;
    return `<svg ${base}><circle cx="${half}" cy="${half}" r="${r}" fill="#22c55e" stroke="white" stroke-width="${sw}"/></svg>`;
  }
  if (variant === 'blue-square') {
    const inner = s - pad * 2;
    const rx = Math.max(2, Math.round(s * 0.16));
    const tsw = Math.max(1, Math.round(s * 0.07));
    return `<svg ${base}><rect x="${pad}" y="${pad}" width="${inner}" height="${inner}" rx="${rx}" fill="#4da2ff" stroke="white" stroke-width="${tsw}"/></svg>`;
  }
  if (variant === 'orange-triangle') {
    const top = pad + 1;
    const bot = s - pad;
    return `<svg ${base}><polygon points="${half},${top} ${s - pad},${bot} ${pad},${bot}" fill="#f97316" stroke="white" stroke-width="${sw}" stroke-linejoin="round"/></svg>`;
  }
  if (variant === 'red-hexagon') {
    const r = half - pad;
    const pts = Array.from({ length: 6 }, (_, i) => {
      const a = (Math.PI / 3) * i;
      return `${half + r * Math.cos(a)},${half + r * Math.sin(a)}`;
    }).join(' ');
    return `<svg ${base}><polygon points="${pts}" fill="#ef4444" stroke="white" stroke-width="${sw}"/></svg>`;
  }
  // black-diamond: dark fill with white outline — visible on both dark and light backgrounds
  const dPath = `M${half},${pad} L${s - pad},${half} L${half},${s - pad} L${pad},${half}Z`;
  return `<svg ${base}><path d="${dPath}" fill="#1a1a2e" stroke="#ffffff" stroke-width="${sw}"/></svg>`;
}

function _nsStatusSvg(variant: SkiDotVariant): string {
  return _shapeOnlySvg(variant);
}

/** True if label is a syntactically valid SuiNS name (lowercase alphanum + hyphens, no leading/trailing hyphen). */
function isValidNsLabel(label: string): boolean {
  return label.length >= 3 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label);
}

/** Derive the status icon variant from current nsLabel + nsAvail state. */
function _nsVariant(): SkiDotVariant {
  const label = nsLabel.trim();
  // Invalid or empty label → always black diamond
  if (!label || !isValidNsLabel(label)) return 'black-diamond';
  if (nsAvail === 'available') return 'green-circle';
  if (nsAvail === 'grace') return 'red-hexagon';
  if (nsAvail === 'taken' || nsAvail === 'owned') return 'blue-square';
  // Pending (nsAvail === null) — check owned roster first
  const bareLabel = label.toLowerCase();
  const inRoster = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === bareLabel);
  if (inRoster) return 'blue-square';
  // Unknown — show black diamond until resolution completes (don't assume available)
  return 'black-diamond';
}

function _patchNsStatus() {
  const icon = document.getElementById('wk-ns-status');
  if (!icon) return;
  const variant = _nsVariant();
  icon.innerHTML = _nsStatusSvg(variant);
  try { localStorage.setItem('ski:ns-variant', variant); } catch {}
  const sec = document.getElementById('wk-dd-ns-section');
  const isOwned = nsAvail === 'owned';
  const isGrace = nsAvail === 'grace';
  // --available: only when confirmed available (not pending)
  const looksAvailable = nsAvail === 'available';
  const walletAddrLower = getState().address?.toLowerCase() ?? '';
  const isSelfTarget = walletAddrLower !== '' && (
    (!!nsTargetAddress && nsTargetAddress.toLowerCase() === walletAddrLower) ||
    (!!nsNftOwner && nsNftOwner.toLowerCase() === walletAddrLower) ||
    nsAvail === 'owned'
  );
  sec?.classList.toggle('wk-dd-ns-section--available',    looksAvailable);
  sec?.classList.toggle('wk-dd-ns-section--owned',        nsAvail === 'owned');
  sec?.classList.toggle('wk-dd-ns-section--taken',        nsAvail === 'taken');
  sec?.classList.toggle('wk-dd-ns-section--grace',        isGrace);
  sec?.classList.toggle('wk-dd-ns-section--self-target',  isSelfTarget);
  icon.style.cursor = (isSelfTarget || isOwned) ? 'pointer' : 'default';
  icon.title = isSelfTarget ? `Set ${nsLabel.trim()}.sui as primary name` : isOwned ? `Manage ${nsLabel.trim()}.sui` : '';
  const btn = document.getElementById('wk-dd-ns-register') as HTMLButtonElement | null;
  const sendBtnNs = document.getElementById('wk-send-btn') as HTMLElement | null;
  if (btn) {
    const isPurple = isOwned || isSelfTarget;

    if (isGrace) {
      // Nobody can register the name until the grace period ends
      btn.disabled = true;
      btn.textContent = '\u2192';
      btn.title = `${nsLabel.trim()}.sui is in its grace period`;
      btn.style.display = 'none';
      if (sendBtnNs) sendBtnNs.style.display = 'none';
    } else if (_nsListing()) {
      // Marketplace listing — let wk-send-btn handle BUY mode, hide register button
      btn.disabled = true;
      btn.style.display = 'none';
      if (sendBtnNs) sendBtnNs.style.display = '';
    } else {
      // Non-grace states — standard behavior
      // Always hide the old register button — MINT/SEND/SUIAMI buttons handle all actions
      btn.disabled = true;
      btn.textContent = '\u2192';
      btn.style.display = 'none';
      if (sendBtnNs) sendBtnNs.style.display = '';
      if (variant === 'black-diamond') btn.title = 'Invalid SuiNS name';
      else if (isPurple && !nsSubnameParent) btn.title = 'Already registered';
    }
  }
  _patchNsRoute();
  // Notify send button mode may need updating
  document.getElementById('wk-send-btn')?.dispatchEvent(new Event('ns-status-change'));
}

/** Format grace countdown: "12d" when ≥1 day, "5h 23m" when <1 day. */
function _graceCountdown(): string {
  const ms = nsGraceEndMs - Date.now();
  if (ms <= 0) return '0m';
  const totalMin = Math.floor(ms / 60000);
  const days = Math.floor(totalMin / 1440);
  if (days >= 1) return `${days}d`;
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
}

/** Format grace end in EST compactly, e.g. "Mar5 3:42p". */
function _graceEndDate(): string {
  if (!nsGraceEndMs) return '';
  const tz = 'America/New_York';
  const d = new Date(nsGraceEndMs);
  const mo = d.toLocaleDateString('en-US', { month: 'short', timeZone: tz });
  const day = d.toLocaleDateString('en-US', { day: 'numeric', timeZone: tz });
  const h = +d.toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: tz });
  const m = d.toLocaleString('en-US', { minute: '2-digit', timeZone: tz });
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  const ap = h < 12 ? 'a' : 'p';
  return `${mo} ${day} ${h12}:${m}${ap}`;
}

function _nsPriceHtml(): string {
  if (nsLabel.length < 3) return '';
  const variant = _nsVariant();
  if (variant === 'black-diamond') return ''; // invalid label — no spinner
  // Marketplace listing — show price in USD
  const _activeListing = _nsListing();
  if (_activeListing && (nsAvail === 'taken' || nsAvail === 'grace')) {
    const sui = Number(BigInt(_activeListing.priceMist)) / 1e9;
    const fee = _activeListing.source === 'tradeport' ? sui * 0.03 : 0;
    const totalSui = sui + fee;
    const usdVal = suiPriceCache ? (totalSui * suiPriceCache.price) : null;
    const priceText = usdVal != null ? `<span class="wk-ns-price-minus">-$</span>${usdVal.toFixed(2)}` : `<span class="wk-ns-price-minus">-</span>${fmtSui(totalSui)} SUI`;
    return `<span class="wk-ns-price-val wk-ns-kiosk-pill">${priceText}</span>`;
  }
  // Grace period (no marketplace listing) — registration cost
  if (nsAvail === 'grace') {
    if (nsPriceUsd != null) {
      if (balView === 'sui' && suiPriceCache) {
        const sui = nsPriceUsd / suiPriceCache.price * 1.05;
        return `<span class="wk-ns-price-val wk-ns-grace-pill"><span class="wk-ns-price-minus">-</span>${fmtSui(sui)}<img src="${SUI_DROP_URI}" class="wk-ns-price-drop" alt="SUI" aria-hidden="true"></span>`;
      }
      return `<span class="wk-ns-price-val wk-ns-grace-pill"><span class="wk-ns-price-minus">-$</span>${nsPriceUsd.toFixed(2)}</span>`;
    }
    return `<span class="wk-ns-price-val wk-ns-grace-pill">${_graceCountdown()}</span>`;
  }
  // Don't show price for owned or self-target names — they can't be re-registered
  if (nsAvail === 'owned') return '';
  const _walletAddr = getState().address?.toLowerCase() ?? '';
  if (nsTargetAddress && nsTargetAddress.toLowerCase() === _walletAddr) return '';
  // Show price as cost — red -$ prefix
  const displayPrice = nsPriceUsd ?? standardNamePriceUsd(nsLabel);
  const priceNum = displayPrice < 10 ? displayPrice.toFixed(2) : displayPrice.toFixed(0);
  if (balView === 'sui' && suiPriceCache && suiPriceCache.price > 0) {
    const sui = displayPrice / suiPriceCache.price;
    return `<span class="wk-ns-price-val"><span class="wk-ns-price-minus">-</span>${fmtSui(sui)}<img src="${SUI_DROP_URI}" class="wk-ns-price-drop" alt="SUI" aria-hidden="true"></span>`;
  }
  return `<span class="wk-ns-price-val"><span class="wk-ns-price-minus">-$</span>${priceNum}</span>`;
}

// ─── Sign Message ───────────────────────────────────────────────────

const DEFAULT_MESSAGE = 'Hiroshima was an elegant implementation';
let signMessageText = DEFAULT_MESSAGE;
let lastSignResult: { signature: string; bytes: string } | null = null;

function renderSignStage() {
  if (!els.signStage) return;
  const ws = getState();
  const toggleBtn = document.getElementById('ski-tools-toggle');

  if (!ws.address) {
    els.signStage.style.display = 'none';
    els.signStage.innerHTML = '';
    lastSignResult = null;
    if (toggleBtn) toggleBtn.style.display = 'none';
    return;
  }

  if (toggleBtn) toggleBtn.style.display = '';
  // Respect collapsed state — still render content but keep hidden
  if (els.signStage.classList.contains('ski-sign--collapsed')) {
    // Content already rendered or will be on expand — skip display override
  } else {
    els.signStage.style.display = '';
  }

  // ─── Splash card ─────────────────────────────────────────────────────
  const sponsorState = getSponsorState();
  const isActiveSponsor = isSponsorActive() && sponsorState.auth?.address === ws.address;
  const hasOtherSponsor = isSponsorActive() && sponsorState.auth?.address !== ws.address;

  let sponsorCardHtml = '';
  if (isActiveSponsor) {
    const activeList = getActiveSponsoredList();

    const listRowsHtml = activeList.map((e) => {
      const primaryName = suinsCache[e.address]
        || (() => { try { return localStorage.getItem(`ski:suins:${e.address}`); } catch { return null; } })()
        || e.suinsName
        || null;
      const expiry = fmtTimeLeft(e.expiresAt);
      const addrLine = primaryName ? `<div class="splash-item-addr">${esc(truncAddr(e.address))}</div>` : '';
      return `<div class="splash-list-item" data-entry-addr="${esc(e.address)}">
        <div class="splash-item-name">${esc(primaryName ?? truncAddr(e.address))}</div>
        ${addrLine}
        <div class="splash-item-footer">
          <span class="splash-list-expiry">${esc(expiry)}</span>
          <button class="splash-list-remove" type="button" data-remove-addr="${esc(e.address)}">Remove</button>
        </div>
      </div>`;
    }).join('');

    const emptyHint = activeList.length === 0
      ? `<div class="splash-list-empty">No restrictions — any wallet may use Splash.</div>`
      : '';

    sponsorCardHtml = `
      <div class="splash-card splash-card--active">
        <div class="splash-header-row">
          <img src="${SUI_DROP_URI}" class="splash-icon-drop" aria-hidden="true">
          <span class="splash-title">Splash</span>
          <button class="splash-btn splash-btn--deactivate" id="splash-deactivate-btn" type="button">Deactivate</button>
        </div>
        <div class="splash-list">
          ${emptyHint}
          ${listRowsHtml}
        </div>
        <div class="splash-add-row">
          <input
            id="splash-add-input"
            class="splash-input"
            type="text"
            placeholder="add .sui name or address\u2026"
            autocomplete="off"
            spellcheck="false"
          />
          <button class="splash-btn splash-btn--add" id="splash-add-btn" type="button">+ Add</button>
        </div>
      </div>`;
  } else if (hasOtherSponsor) {
    // Beneficiary view — omit the card entirely
    sponsorCardHtml = '';
  } else {
    // No active sponsor — offer to activate Splash.
    sponsorCardHtml = `
      <div class="splash-card splash-card--inactive">
        <img src="${SUI_DROP_URI}" class="splash-icon-drop" aria-hidden="true">
        <span class="splash-title">Splash</span>
        <button class="splash-btn splash-btn--activate" id="splash-activate-btn" type="button">Activate &middot; 7 days</button>
      </div>`;
  }

  // ─── Sign message card ───────────────────────────────────────────────
  const resultHtml = lastSignResult
    ? `<div class="sign-result">
        <div class="sign-result-label">Signature</div>
        <div class="sign-result-value">${esc(lastSignResult.signature)}</div>
      </div>`
    : '';

  els.signStage.innerHTML = `
    ${sponsorCardHtml}
    <div class="sign-card">
      <textarea class="sign-textarea" id="sign-msg-input" rows="2" spellcheck="false">${esc(signMessageText)}</textarea>
      <div class="sign-action-row">
        <button class="sign-btn" id="sign-msg-btn" type="button">Sign Message</button>
        ${resultHtml}
      </div>
    </div>`;

  // ─── Splash button bindings ───────────────────────────────────────────
  document.getElementById('splash-deactivate-btn')?.addEventListener('click', () => {
    deactivateSponsor();
    showToast('Splash deactivated');
    render();
    if (modalOpen) renderModal();
  });

  // Per-entry remove buttons
  els.signStage.querySelectorAll<HTMLButtonElement>('.splash-list-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      const addr = btn.getAttribute('data-remove-addr') ?? '';
      if (addr) {
        removeSponsoredEntry(addr);
        showToast('Removed from Splash list');
      }
    });
  });

  document.getElementById('splash-add-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    const input = document.getElementById('splash-add-input') as HTMLInputElement | null;
    const raw = input?.value.trim() ?? '';
    if (!raw) return;

    btn.disabled = true;
    btn.textContent = 'Resolving\u2026';
    try {
      const entry = await addSponsoredEntry(raw);
      const label = entry.suinsName ?? truncAddr(entry.address);
      showToast(`<img src="${SUI_DROP_URI}" class="toast-drop" aria-hidden="true"> Added ${esc(label)} to Splash`, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed';
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
      btn.disabled = false;
      btn.textContent = '+ Add';
    }
  });

  document.getElementById('splash-activate-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'Activating\u2026';
    try {
      const { wallet, account } = getState();
      if (!wallet || !account) throw new Error('No wallet connected');
      await activateSponsor(wallet, account);
      showToast('<img src="${SUI_DROP_URI}" class="toast-drop" aria-hidden="true"> Splash active &middot; 7 days', true);
      render();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed';
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
      btn.disabled = false;
      btn.textContent = 'Activate \u00b7 7 days';
      renderSignStage();
    }
  });

  // ─── Sign message bindings ───────────────────────────────────────────
  document.getElementById('sign-msg-input')?.addEventListener('input', (e) => {
    signMessageText = (e.target as HTMLTextAreaElement).value;
  });

  const doSign = async () => {
    const btn = document.getElementById('sign-msg-btn') as HTMLButtonElement;
    if (btn) { btn.disabled = true; btn.textContent = 'Signing\u2026'; }
    try {
      const bytes = new TextEncoder().encode(signMessageText);
      const result = await signPersonalMessage(bytes);
      lastSignResult = result;
      showToast('Message signed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Signing failed';
      if (msg.includes('UserKeyring not found')) {
        showBackpackLockedToast();
      } else if (!msg.toLowerCase().includes('reject')) {
        showToast(msg);
      } else {
        showToast('Signing cancelled');
      }
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Sign Message'; }
    renderSignStage();
  };

  document.getElementById('sign-msg-btn')?.addEventListener('click', doSign);

}

// ─── SKI Menu actions ─────────────────────────────────────────────────

function menuCopyAddress(e: Event) {
  e.stopPropagation();
  copyAddress();
}

function _treasuryPanelHtml(): string {
  const solPrice = getTokenPrice('SOL') ?? 82;
  const solUsd = app.solBalance > 0 ? (app.solBalance * solPrice).toFixed(2) : '0.00';
  const totalRevenue = app.usd != null ? (app.usd * 0.05).toFixed(2) : '0.00'; // 5% of portfolio as proxy

  return `
    <div class="wk-settings-header">
      <button class="wk-settings-back" id="wk-treasury-back" type="button">\u2190</button>
      <span class="wk-settings-title">Cache</span>
    </div>
    <div class="wk-treasury-body">
      <div class="wk-treasury-section">
        <div class="wk-treasury-label">Reserve Health</div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Senior (peg floor)</span>
          <span class="wk-treasury-val wk-treasury-val--green">60%</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Junior (growth)</span>
          <span class="wk-treasury-val wk-treasury-val--yellow">40%</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Collateral Ratio</span>
          <span class="wk-treasury-val">150%+</span>
        </div>
      </div>
      <div class="wk-treasury-section">
        <div class="wk-treasury-label">Yield Sources</div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">NAVI Lending</span>
          <span class="wk-treasury-val">SUI ~3.5%</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Kamino (Solana)</span>
          <span class="wk-treasury-val">xStocks collateral</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Scallop</span>
          <span class="wk-treasury-val">USDC ~4.5%</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">DeepBook Maker</span>
          <span class="wk-treasury-val">Rebates</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Full Sail LP</span>
          <span class="wk-treasury-val">oSAIL + fees</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Aftermath afSUI</span>
          <span class="wk-treasury-val">Staking + farms</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Flash Arb (NAVI)</span>
          <span class="wk-treasury-val">0% fee arb</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">USD1 (WL Markets)</span>
          <span class="wk-treasury-val">T-bills + lending</span>
        </div>
      </div>
      <div class="wk-treasury-section">
        <div class="wk-treasury-label">Cross-Chain (IKA dWallet)</div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">SOL Balance</span>
          <span class="wk-treasury-val">${app.solBalance > 0 ? app.solBalance.toFixed(4) : '—'} SOL ($${solUsd})</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Chains</span>
          <span class="wk-treasury-val">Sui · Sol · ETH · BTC · Base</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Assets</span>
          <span class="wk-treasury-val">20 across 6 chains</span>
        </div>
      </div>
      <div class="wk-treasury-section">
        <div class="wk-treasury-label">Revenue Streams</div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Thunder free thunders</span>
          <span class="wk-treasury-val wk-treasury-val--yellow">\u26a1 live</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Registration 5%</span>
          <span class="wk-treasury-val wk-treasury-val--yellow">\u26a1 live</span>
        </div>
        <div class="wk-treasury-row">
          <span class="wk-treasury-key">Swap spread 0.1%</span>
          <span class="wk-treasury-val">pending</span>
        </div>
      </div>
    </div>`;
}

// ─── Post-quantum username (passki.pq) ───────────────────────────────
type PqNameInfo = { ok: boolean; name?: string; bound?: boolean; pqAddress?: string | null; owner?: string; error?: string };
let _pqInfo: PqNameInfo | null = null;

function _pqRenderStatus(msg?: string) {
  const st = document.getElementById('wk-pq-status');
  const bind = document.getElementById('wk-pq-bind') as HTMLButtonElement | null;
  const unbind = document.getElementById('wk-pq-unbind') as HTMLButtonElement | null;
  if (!st || !bind || !unbind) return;
  const me = getState().address?.toLowerCase() || '';
  const info = _pqInfo;
  const mine = !!info?.ok && info.owner?.toLowerCase() === me;
  if (msg) st.textContent = msg;
  else if (!info) st.textContent = 'checking\u2026';
  else if (!info.ok) st.textContent = 'claim .passki.eth first';
  else if (info.bound && info.pqAddress) { st.textContent = `\u269b ${truncAddr(info.pqAddress)}`; st.title = info.pqAddress; }
  else st.textContent = 'no PQ key';
  if (info?.ok && !mine && !msg) st.textContent = 'owned by another wallet';
  bind.hidden = !mine;
  bind.textContent = info?.bound ? 'Rebind' : 'Bind passkey key';
  unbind.hidden = !(mine && info?.bound);
}

async function _loadPqBinding() {
  const bare = getPrimaryHandleBare();
  if (!bare || !document.getElementById('wk-pq-group')) return;
  try {
    const r = await fetch(`/api/pq/name/${encodeURIComponent(bare)}`, { cache: 'no-store' });
    _pqInfo = (await r.json()) as PqNameInfo;
  } catch { _pqInfo = { ok: false, error: 'lookup failed' }; }
  _pqRenderStatus();
}

async function _pqBind(bind: boolean) {
  const ws = getState();
  const bare = getPrimaryHandleBare();
  if (!ws.address || !bare) return;
  const owner = ws.address.toLowerCase();
  const fullName = `${bare}.passki.eth`;
  const timestamp = Date.now();
  const msgFor = (pqAddress: string | null) => [
    'Passki Post-Quantum Key Binding',
    `Name: ${fullName.toLowerCase()}`,
    `Owner: ${owner}`,
    `PQ: ${pqAddress ? `ml-dsa-65:${pqAddress.toLowerCase()}` : 'none'}`,
    `Timestamp: ${timestamp}`,
  ].join('\n');
  try {
    let pqAddress: string | null = null;
    let pqSignature: string | undefined;
    let message: Uint8Array = new TextEncoder().encode(msgFor(null));
    if (bind) {
      _pqRenderStatus('passkey\u2026');
      const pq = await signWithPqPasskey((addr) => new TextEncoder().encode(msgFor(addr)));
      pqAddress = pq.pqAddress; pqSignature = pq.signature; message = pq.message;
    }
    _pqRenderStatus('sign in wallet\u2026');
    const ownerSig = await signPersonalMessage(message);
    const res = await fetch('/api/ens/pq-bind', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: bare, parent: 'passki.eth', ownerSui: owner, pqAddress, timestamp, ownerSignature: ownerSig.signature, pqSignature }),
    });
    const data = (await res.json()) as { ok?: boolean; error?: string };
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    showToast(bind ? `\u269b ${fullName} is now post-quantum` : `PQ key removed from ${fullName}`);
    await _loadPqBinding();
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    _pqRenderStatus();
    if (!/cancel|abort|NotAllowed|reject/i.test(m)) showToast(m.slice(0, 120));
  }
}

// ─── Post-quantum wallet (Sui address alias, 0x2::address_alias) ─────
let _pqwAliases: string[] | null = null;
const _pqwKey = (addr: string) => `ski:pq-alias:${addr.toLowerCase()}`;

function _pqwRender(msg?: string) {
  const st = document.getElementById('wk-pqw-status');
  const make = document.getElementById('wk-pqw-make') as HTMLButtonElement | null;
  const prove = document.getElementById('wk-pqw-prove') as HTMLButtonElement | null;
  const me = getState().address?.toLowerCase();
  if (!st || !make || !prove || !me) return;
  const mine = (() => { try { return localStorage.getItem(_pqwKey(me)); } catch { return null; } })();
  const list = _pqwAliases;
  const pq = list ? (mine && list.includes(mine) ? mine : list.find((a) => a !== me) || null) : null;
  const use = document.getElementById('wk-pqw-use') as HTMLButtonElement | null;
  const aliasAcct = findPqAliasAccount(me);
  const usable = !!pq && !!aliasAcct && aliasAcct.signerAddress?.toLowerCase() === pq;
  const signingWithPq = usable && getState().walletName === BRAVE_PASSKEY_WALLET_NAME;
  if (msg) st.textContent = msg;
  else if (!list) st.textContent = 'checking\u2026';
  else if (signingWithPq) { st.textContent = '\u269b signing with passkey'; st.title = `PQ key ${pq}`; }
  else if (pq) { st.textContent = `\u269b PQ alias ${truncAddr(pq)}`; st.title = list.join('\n'); }
  else st.textContent = 'classical key only';
  make.hidden = !list || !!pq;
  prove.hidden = !pq;
  prove.dataset.pq = pq || '';
  if (use) use.hidden = !usable || signingWithPq;
}

/** Switch this session to the passkey alias account: same address, every signature ML-DSA-65. */
async function _pqWalletUse() {
  const me = getState().address?.toLowerCase();
  if (!me) return;
  try {
    const w = registerBravePasskeyWallet();
    if (!w) throw new Error('Passkeys are not available in this browser');
    _pqwRender('switching\u2026');
    await connect(w, { preferAddress: me });
    if (getState().address?.toLowerCase() !== me) throw new Error('Passkey account did not match this wallet');
    showToast('\u269b This wallet now signs with your post-quantum passkey');
    render();
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    _pqwRender();
    if (!/cancel|abort|NotAllowed|reject/i.test(m)) showToast(m.slice(0, 140));
  }
}

async function _loadPqWallet() {
  const me = getState().address;
  if (!me || !document.getElementById('wk-pq-wallet-group')) return;
  try {
    const { fetchAliasStatus } = await import('./client/pq-alias.js');
    const st = await fetchAliasStatus(me);
    _pqwAliases = st.enabled ? st.aliases : [me.toLowerCase()];
    if (st.enabled && !findPqAliasAccount(me)) {
      for (const a of st.aliases) { try { addPqAliasAccount(me, a, getPrimaryHandleBare() || undefined); break; } catch {} }
    }
  } catch { _pqwAliases = null; _pqwRender('lookup failed'); return; }
  _pqwRender();
}

async function _pqwWaitFor(pred: (aliases: string[] | null) => boolean, ms = 20000): Promise<boolean> {
  const me = getState().address!;
  const { fetchAliasStatus } = await import('./client/pq-alias.js');
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const st = await fetchAliasStatus(me).catch(() => null);
    if (st && pred(st.enabled ? st.aliases : null)) { _pqwAliases = st.enabled ? st.aliases : null; return true; }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

async function _pqWalletMake() {
  const me = getState().address?.toLowerCase();
  if (!me) return;
  try {
    const { fetchAliasStatus, buildEnableAliasesTx, buildAddAliasTx, MAX_ADDRESS_ALIASES } = await import('./client/pq-alias.js');
    _pqwRender('passkey\u2026');
    const pqAddress = (await getPqPasskeyAddress()).toLowerCase();
    let st = await fetchAliasStatus(me);
    if (!st.enabled) {
      _pqwRender('approve 1 of 2\u2026');
      await signAndExecuteTransaction(buildEnableAliasesTx(me));
      _pqwRender('confirming\u2026');
      if (!(await _pqwWaitFor((a) => !!a))) throw new Error('Alias list not visible yet — try again in a moment');
      st = await fetchAliasStatus(me);
    }
    if (!st.aliases.includes(pqAddress)) {
      if (st.aliases.length >= MAX_ADDRESS_ALIASES) throw new Error(`Sui allows ${MAX_ADDRESS_ALIASES} aliases; remove one first`);
      _pqwRender(st.enabled ? 'approve\u2026' : 'approve 2 of 2\u2026');
      await signAndExecuteTransaction(buildAddAliasTx(me, pqAddress));
      _pqwRender('confirming\u2026');
      if (!(await _pqwWaitFor((a) => !!a && a.includes(pqAddress)))) throw new Error('Alias not visible yet — refresh Settings in a moment');
    }
    try { localStorage.setItem(_pqwKey(me), pqAddress); } catch {}
    try { addPqAliasAccount(me, pqAddress, getPrimaryHandleBare() || undefined); } catch {}
    _pqwRender();
    showToast('\u269b Your wallet now accepts post-quantum signatures');
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    _pqwRender();
    if (!/cancel|abort|NotAllowed|reject/i.test(m)) showToast(m.slice(0, 140));
  }
}

/** Execute a 1-MIST self-transfer whose sender is the classical address, signed ONLY by the PQ key. */
async function _pqWalletProve() {
  const me = getState().address?.toLowerCase();
  const pq = (document.getElementById('wk-pqw-prove') as HTMLButtonElement | null)?.dataset.pq;
  if (!me || !pq) return;
  try {
    const { buildPqAliasProofTx } = await import('./client/pq-alias.js');
    _pqwRender('building\u2026');
    const bytes = await buildPqAliasProofTx(me).build({ client: grpcClient as never });
    _pqwRender('passkey\u2026');
    const sig = await signTxWithPqPasskey(bytes, pq);
    _pqwRender('executing\u2026');
    const res = await raceExecuteTransaction(bytes, [sig]);
    _pqwRender();
    const st = document.getElementById('wk-pqw-status');
    if (st) st.innerHTML = `\u2713 <a href="https://suiscan.xyz/mainnet/tx/${esc(res.digest)}" target="_blank" rel="noopener" style="color:#86efac">PQ-signed tx \u2197</a>`;
    showToast('\u2713 Transaction signed only by your post-quantum key');
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    _pqwRender();
    if (!/cancel|abort|NotAllowed|reject/i.test(m)) showToast(m.slice(0, 140));
  }
}

function _skiSettingsHtml(): string {
  const ws = getState();
  const addrShort2 = ws.address ? `${ws.address.slice(0, 6)}\u2026${ws.address.slice(-4)}` : '\u2014';
  return `
    <div class="wk-settings-header">
      <button class="wk-settings-back" id="wk-settings-back" type="button" title="Back">\u2190</button>
      <span class="wk-settings-title">Settings</span>
    </div>
    <div class="wk-settings-body">
      <div class="wk-settings-group">
        <span class="wk-settings-group-label">Display</span>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Balance</span>
          <span class="wk-settings-value">${balView === 'usd' ? 'USD' : 'SUI'}</span>
        </div>
      </div>
      <div class="wk-settings-group">
        <span class="wk-settings-group-label">Wallet</span>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Address</span>
          <span class="wk-settings-value wk-settings-value--mono">${addrShort2}</span>
        </div>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Provider</span>
          <span class="wk-settings-value">${ws.walletName || 'Unknown'}</span>
        </div>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Session</span>
          <button type="button" class="wk-settings-button wk-settings-button--danger" data-disconnect-action="true">Deactivate</button>
        </div>
      </div>
      ${ws.address ? `
      <div class="wk-settings-group" id="wk-pq-wallet-group">
        <span class="wk-settings-group-label">Post-quantum wallet</span>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Signer</span>
          <span class="wk-settings-value wk-settings-value--mono" id="wk-pqw-status">checking\u2026</span>
        </div>
        <div class="wk-pq-actions">
          <button type="button" class="wk-settings-button wk-pq-go" id="wk-pqw-make" hidden>Make wallet PQ</button>
          <button type="button" class="wk-settings-button wk-pq-go" id="wk-pqw-use" hidden>Sign with passkey</button>
          <button type="button" class="wk-settings-button" id="wk-pqw-prove" hidden>Prove it on-chain</button>
        </div>
        <p class="wk-alias-hint" id="wk-pqw-hint">Adds your passkey's ML-DSA-65 key as a Sui address alias, so it can sign for <strong>${truncAddr(ws.address)}</strong> \u2014 same address, same coins, names and NFTs. Two wallet approvals the first time. Your current login keeps working.</p>
      </div>` : ''}
      ${ws.address && getPrimaryHandleBare() ? `
      <div class="wk-settings-group" id="wk-pq-group">
        <span class="wk-settings-group-label">Post-quantum username</span>
        <div class="wk-settings-row">
          <span class="wk-settings-label">${esc(getPrimaryHandleBare())}.passki.eth</span>
          <span class="wk-settings-value wk-settings-value--mono" id="wk-pq-status">checking\u2026</span>
        </div>
        <div class="wk-pq-actions">
          <button type="button" class="wk-settings-button" id="wk-pq-bind" hidden>Bind passkey key</button>
          <button type="button" class="wk-settings-button wk-settings-button--danger" id="wk-pq-unbind" hidden>Unbind</button>
        </div>
        <p class="wk-alias-hint" id="wk-pq-hint">Ties an ML-DSA-65 (NIST FIPS 204) key from your passkey to your name, so any app can check a quantum-safe signature against <strong>${esc(getPrimaryHandleBare())}.passki.eth</strong>. The key's 0x07 address is also a live Sui mainnet account that can sign transactions.</p>
      </div>` : ''}
      ${ws.address ? `
      <div class="wk-settings-group" id="wk-alias-group">
        <span class="wk-settings-group-label">Passki Alias &amp; Relinquish</span>
        <p class="wk-alias-hint">Control one Passki Alias from several logins (WaaP, PQ Passkey, Slush), or relinquish all DWalletCaps, SuiNS NFTs &amp; coins to a fresh Sui key.</p>
        <div class="wk-alias-list" id="wk-alias-list">
          <div class="wk-alias-hint">Open Settings to load linked aliases\u2026</div>
        </div>
        <div class="wk-alias-form">
          <div class="wk-alias-input-row">
            <input id="wk-alias-new-addr" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="0x\u2026 or name.sui to link" autocomplete="off" spellcheck="false" />
            <select id="wk-alias-new-provider" class="wk-alias-select" title="Login provider">
              <option value="passkey-pq">Passkey PQ</option>
              <option value="waap">WaaP</option>
              <option value="slush">Slush</option>
              <option value="passki">Other</option>
            </select>
          </div>
          <div class="wk-alias-actions">
            <input id="wk-alias-new-label" class="wk-alias-input" type="text" placeholder="Label (optional, e.g. Phone PQ)" autocomplete="off" />
            <button id="wk-alias-link-btn" class="wk-settings-button wk-settings-button--primary" type="button">Link Login</button>
          </div>
        </div>
        <hr class="wk-relinquish-divider" />
        <div class="wk-alias-form">
          <div class="wk-alias-input-row">
            <input id="wk-relinquish-addr" class="wk-alias-input wk-alias-input--mono" type="text" placeholder="Fresh 0x\u2026 or name.sui (new owner)" autocomplete="off" spellcheck="false" />
            <button id="wk-relinquish-scan" class="wk-settings-button wk-settings-button--subtle" type="button">Scan</button>
          </div>
          <div class="wk-relinquish-preview" id="wk-relinquish-preview" style="display:none"></div>
          <div class="wk-alias-actions">
            <label class="wk-alias-check">
              <input id="wk-relinquish-sweep-sui" type="checkbox" checked />
              <span>Sweep remaining SUI</span>
            </label>
            <button id="wk-relinquish-go" class="wk-settings-button wk-settings-button--danger" type="button">Relinquish &amp; Sweep</button>
          </div>
        </div>
      </div>` : ''}
      ${ws.address ? suiPaySettingsGroupHtml() : ''}
      ${ws.address ? agentVaultSettingsGroupHtml() : ''}
      ${_skiAdminGroupHtml()}
      <div class="wk-settings-group">
        <span class="wk-settings-group-label">About</span>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Live Workbench</span>
          <a href="/brave" target="_blank" rel="noopener" class="wk-settings-value wk-settings-tip" title="Live Multichain, EIP-5564 Stealth &amp; ML-DSA-65 Workbench">/brave &#8599;</a>
        </div>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Architecture</span>
          <a href="https://github.com/arbuthnot-eth/passki/blob/master/ARCHITECTURE.md" target="_blank" rel="noopener" class="wk-settings-value wk-settings-tip" title="Technical Architecture &amp; Due Diligence">Read &#8599;</a>
        </div>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Passki</span>
          <a href="https://www.npmjs.com/package/passki" target="_blank" rel="noopener" class="wk-settings-value wk-settings-tip" title="Passki on npm">passki.xyz &#8599;</a>
        </div>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Manifesto</span>
          <a href="/manifesto" target="_blank" rel="noopener" class="wk-settings-value wk-settings-tip" title="The Passki Manifesto">Read &#8599;</a>
        </div>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Brave Hub</span>
          <a href="/brave-pay#search" target="_blank" rel="noopener" class="wk-settings-value wk-settings-tip" title="Live Brave Search x402 & Brave Pay Hub">Search &amp; Pay &#8599;</a>
        </div>
        <div class="wk-settings-row">
          <span class="wk-settings-label">Support</span>
          <a href="${BRAVE_CREATORS_TIP_PATH}" target="_blank" rel="noopener" class="wk-settings-value wk-settings-tip" title="Tip Passki with Brave Wallet, Base USDC, or Sui">Tip with Brave</a>
        </div>
      </div>
    </div>`;
}

// Client-side mirror of ADMIN_ADDRESSES in src/server/ultron-policy.ts
// — server still enforces the real check.
const _SKI_ADMIN_ADDRS = new Set([
  '0x3db42086e9271787046859d60af7933fa7ea70148df37c9fd693195533eabb57', // plankton.sui
  '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28', // brando.sui (WaaP)
  '0xbec4fec9d1639fbe5e8ab93bf2475d6907f6534a78407912e618e94195afa057', // brando.sui (Phantom)
  '0x3ca0da71d19d9a1837ad3da155f03aab776aa33963864064eb81569f10e5222b', // superteam.sui
  '0xcfaa404fdfac8383951af402f47fe4cb76caa0b067bc3002ecec8c1bfccd5c9a', // invalid.eth Sui side
]);
function _skiAdminGroupHtml(): string {
  const ws = getState();
  const isAdmin = ws.address && _SKI_ADMIN_ADDRS.has(ws.address.toLowerCase());

  // ENS-side tools gated to admins only. Earlier scoping had them open to
  // any connected wallet — too cluttered for normal users. The ETH signature
  // is still the real auth (our server never touches ENS flows), but UI
  // visibility should match intended audience.
  const ensGroup = isAdmin ? `
      <div class="wk-settings-group">
        <span class="wk-settings-group-label">ENS · passki.eth</span>
        <div class="wk-settings-row wk-settings-row--button">
          <span class="wk-settings-label">My ETH addr</span>
          <button class="wk-settings-value wk-settings-button" id="wk-show-eth-addr" type="button" title="Read window.ethereum active account + copy to clipboard">Show ETH addr</button>
        </div>
        <div class="wk-settings-row wk-settings-row--button">
          <span class="wk-settings-label">Delegate to Ultron</span>
          <button class="wk-settings-value wk-settings-button" id="wk-delegate-whelm-eth" type="button" title="One-time: approve eth@ultron to manage passki.eth">Delegate passki.eth</button>
        </div>
        <div class="wk-settings-row wk-settings-row--button">
          <span class="wk-settings-label">Resolver</span>
          <button class="wk-settings-value wk-settings-button" id="wk-deploy-resolver" type="button" title="Deploy OffchainResolver.sol on Ethereum mainnet (~$0.25 gas)">Deploy Resolver</button>
        </div>
        <div class="wk-settings-row wk-settings-row--button">
          <span class="wk-settings-label">Bind passki.eth</span>
          <button class="wk-settings-value wk-settings-button" id="wk-bind-whelm-eth" type="button" title="Bind passki.eth to the deployed OffchainResolver">Bind passki.eth</button>
        </div>
      </div>` : '';

  const adminGroup = isAdmin ? `
      <div class="wk-settings-group">
        <span class="wk-settings-group-label">Admin</span>
        <div class="wk-settings-row wk-settings-row--button">
          <span class="wk-settings-label">Paymaster Squid</span>
          <button class="wk-settings-value wk-settings-button" id="wk-rumble-paymaster-squid" type="button" title="Mint the dedicated secp256k1 dWallet that signs paymasterAndData for Weavile stealth sweeps (rotated weekly). Weavile Assurance Move 6.">Rumble Paymaster Squid</button>
        </div>
        <div class="wk-settings-row wk-settings-row--button">
          <span class="wk-settings-label">Send Sheet</span>
          <button class="wk-settings-value wk-settings-button" id="wk-open-send-sheet" type="button" title="Open the Beldum Body Slam send bottom-sheet (hidden from idle until shipped)">Open Send Sheet</button>
        </div>
      </div>` : '';

  return ensGroup + adminGroup;
}

function menuLockin() {
  // Show the idle overlay immediately instead of opening the modal
  window.dispatchEvent(new CustomEvent('ski:show-idle'));
}

function menuDisconnect() {
  handleDisconnect(false);
}

function menuToggleBalance(e: Event) {
  e.stopPropagation();
  balView = (e.target as HTMLInputElement).checked ? 'usd' : 'sui';
  try { localStorage.setItem('ski:bal-pref', balView); } catch {}
  syncBalanceDisplays();
  // Sui chain tab + QR follow the balance view ($ vs SUI)
  _renderNetworkSelect();
  const chainQr = document.getElementById('wk-dd-chain-qr') as HTMLElement | null;
  if (chainQr && _netView() === 'sui' && chainQr.dataset.qrAddr) {
    chainQr.dataset.qrMode = balView;
    _getAddrQrSvg(chainQr.dataset.qrAddr, balView, '#070b18').then(svg => {
      if (document.getElementById('wk-dd-chain-qr') === chainQr && chainQr.dataset.qrMode === balView) chainQr.innerHTML = svg;
    }).catch(() => {});
  }
}

// ─── Render: SKI Menu ────────────────────────────────────────────────

function renderSkiMenu() {
  if (!els.skiMenu) return;
  const ws = getState();

  if (!ws.address || !app.skiMenuOpen) {
    els.skiMenu.innerHTML = '';
    return;
  }

  // dWallet addresses populated from on-chain query below — no localStorage cache

  // Auto-detect dWallet on menu render (non-blocking, updates cache)
  if ((!app.btcAddress || !app.solAddress) && ws.address && !_dwalletCheckInFlight) {
    _dwalletCheckInFlight = true;
    const _ikaQueryAddr = ws.address;
    import('./client/ika.js').then(({ getCrossChainStatus }) =>
      getCrossChainStatus(ws.address)
    ).then((status) => {
      _dwalletCheckInFlight = false;
      // Wallet switched during query — discard stale result
      if (getState().address !== _ikaQueryAddr) return;
      let changed = false;
      if (status.btcAddress && status.btcAddress !== app.btcAddress) {
        app.btcAddress = status.btcAddress;
        app.ethAddress = status.ethAddress;
        app.ikaWalletId = status.dwalletId;
        changed = true;
      }
      if (status.solAddress && status.solAddress !== app.solAddress) {
        app.solAddress = status.solAddress;
        changed = true;
      }
      // Explicit confirmation of no IKA → clear cached squid
      if (!status.ika && app.ikaWalletId) {
        app.ikaWalletId = '';
        try { localStorage.removeItem(`ski:has-ika:${ws.address}`); } catch {}
        changed = true;
      }
      if (changed) {
        // Cache IKA status for instant restore on next page load
        if (app.ikaWalletId && ws.address) {
          try { localStorage.setItem(`ski:has-ika:${ws.address}`, app.ikaWalletId); } catch {}
          try { localStorage.setItem(`ski:ika-addrs:${ws.address}`, JSON.stringify({ btc: app.btcAddress, eth: app.ethAddress, sol: app.solAddress })); } catch {}
        }
        // Cross-chain addresses just became available — trigger a fresh
        // portfolio refresh so the BTC/ETH/TRON balance fetchers run.
        // First refreshPortfolio on wallet connect had empty addresses.
        refreshPortfolio(true).catch(() => {});
        render();
      }
    }).catch(() => { _dwalletCheckInFlight = false; });
  }

  // Network-aware address: switches immediately on network selector change
  const _netAddr = (): { addr: string; scan: string; explorer: string; cls: string } => {
    if (_netView() === 'btc' && app.btcAddress) return {
      addr: app.btcAddress,
      scan: `https://mempool.space/address/${app.btcAddress}`,
      explorer: 'View on Mempool',
      cls: 'wk-dd-address-banner--btc',
    };
    if (_netView() === 'btc' && app.ethAddress) return {
      addr: app.ethAddress,
      scan: `https://etherscan.io/address/${app.ethAddress}`,
      explorer: 'View on Etherscan',
      cls: 'wk-dd-address-banner--eth',
    };
    if (_netView() === 'eth' && app.ethAddress) return {
      addr: app.ethAddress,
      scan: `https://etherscan.io/address/${app.ethAddress}`,
      explorer: 'View on Etherscan',
      cls: 'wk-dd-address-banner--eth',
    };
    if (_netView() === 'sol' && app.solAddress) return {
      addr: app.solAddress,
      scan: `https://solscan.io/account/${app.solAddress}`,
      explorer: 'View on Solscan',
      cls: 'wk-dd-address-banner--sol',
    };
    return {
      addr: ws.address,
      scan: `https://suiscan.xyz/mainnet/account/${ws.address}`,
      explorer: 'View on Suiscan',
      cls: '',
    };
  };
  const { addr: displayAddr, scan: scanUrl, explorer: explorerTitle, cls: addrBannerCls } = _netAddr();
  const needsDWallet = (_netView() === 'btc' && !app.btcAddress && !app.ethAddress)
    || (_netView() === 'sol' && !app.solAddress)
    || (_netView() === 'eth' && !app.ethAddress);
  // Chain QR shown under the address (collapses with it)
  const _chainQrMode: 'sui' | 'usd' | 'btc' | 'sol' | 'eth' = _netView() === 'btc' ? (app.btcAddress ? 'btc' : 'eth') : _netView() === 'sui' ? balView : _netView();
  const chainQrHtml = needsDWallet || !displayAddr ? '' : `<div class="wk-dd-chain-qr" id="wk-dd-chain-qr" data-qr-addr="${esc(displayAddr)}" data-qr-mode="${_chainQrMode}" title="Tap to ${_chainAddrShown ? 'hide' : 'show'} the address"></div>`;

  const addrShort = truncAddr(displayAddr);

  const dotSvg = balView === 'usd'
    ? `<button type="button" class="wk-popout-bal-icon-btn" id="wk-consolidate-btn" title="Consolidate tokens to USDC"><svg class="wk-popout-bal-icon" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17" fill="#22c55e" stroke="white" stroke-width="3"/><text x="20" y="20" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="22" font-weight="700" fill="white">$</text></svg></button>`
    : `<img src="${SUI_DROP_URI}" class="wk-popout-bal-icon" alt="SUI" aria-hidden="true">`;
  const balValHtml = balView === 'usd'
    ? `<span class="wk-popout-bal-val wk-popout-bal-val--usd">${fmtMenuBalHtml(app.usd)}</span>`
    : `<span class="wk-popout-bal-val wk-popout-bal-val--sui">${fmtMenuBalHtml(getTotalSui())}</span>`;
  const balToggleHtml = `<div class="wk-popout-balance">
        <span class="wk-popout-bal-display">${dotSvg}${balValHtml}</span><span id="wk-ns-price-chip" class="wk-ns-price-chip">${_nsPriceHtml()}</span>
        <span class="wk-popout-bal-arrow" aria-hidden="true">\u25B8</span>
        <label class="ski-layout-toggle wk-popout-bal-toggle" title="Toggle USD / SUI">
          <input type="checkbox" id="wk-bal-toggle"${balView === 'usd' ? ' checked' : ''}>
          <span class="ski-layout-track"><span class="ski-layout-thumb"></span></span>
        </label>
      </div>`;

  // Per-coin balances shown below the name badge — 2 decimal places
  const _fmtCoin2 = (n: number): string => {
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M';
    if (n >= 1_000) return (n / 1_000).toFixed(2) + 'k';
    return n.toFixed(2);
  };
  const _fmtCoinHtml = (n: number, fracCls: string): string => {
    const s = _fmtCoin2(n);
    const dot = s.indexOf('.');
    if (dot < 0) return `<span class="wk-coin-whole">${esc(s)}</span>`;
    return `<span class="wk-coin-whole">${esc(s.slice(0, dot))}</span><span class="wk-coin-frac ${fracCls}">${esc(s.slice(dot))}</span>`;
  };
  const suiDropIcon = `<img src="${SUI_DROP_URI}" class="wk-popout-coin-icon" alt="SUI">`;
  const stableIcon = `<svg class="wk-popout-coin-icon" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17" fill="#22c55e" stroke="white" stroke-width="3"/><text x="20" y="20" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="20" font-weight="700" fill="white">$</text></svg>`;
  const defaultIcon = (letter: string) => `<svg class="wk-popout-coin-icon" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17" fill="#6366f1" stroke="white" stroke-width="3"/><text x="20" y="20" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="16" font-weight="700" fill="white">${esc(letter)}</text></svg>`;
  const _usdMode = balView === 'usd';
  const _suiP = suiPriceCache?.price ?? 0;
  // Get USD value for a coin
  const _coinUsd = (symbol: string, bal: number, isStable: boolean): number => {
    if (isStable) return bal;
    if (symbol === 'SUI') return _suiP > 0 ? bal * _suiP : 0;
    const tp = getTokenPrice(symbol);
    return tp != null && tp > 0 ? bal * tp : 0;
  };
  const _fmtUsdChipHtml = (usd: number, showDollar = false, fracCls = 'wk-coin-frac--usd'): string => {
    const s = usd < 10_000 ? usd.toFixed(2) : (usd / 1_000).toFixed(1) + 'k';
    const prefix = showDollar ? '$' : '';
    const dot = s.indexOf('.');
    if (dot < 0) return `<span class="wk-coin-whole">${esc(prefix + s)}</span>`;
    return `<span class="wk-coin-whole">${esc(prefix + s.slice(0, dot))}</span><span class="wk-coin-frac ${fracCls}">${esc(s.slice(dot))}</span>`;
  };
  _coinChipsCache.length = 0;
  const _fallbackSuiUsd = (() => {
    if (!_usdMode || _suiP > 0 || app.usd == null || app.sui <= 0) return null;
    let otherUsd = 0;
    for (const c of walletCoins) {
      if (c.symbol === 'SUI') continue;
      otherUsd += _coinUsd(c.symbol, c.balance, c.isStable);
    }
    const residual = app.usd - otherUsd;
    return residual > 0 ? residual : null;
  })();
  let hasSuiChip = false;
  for (const c of walletCoins) {
    let usd = _coinUsd(c.symbol, c.balance, c.isStable);
    if (_usdMode && c.symbol === 'SUI' && usd <= 0 && _fallbackSuiUsd != null) {
      usd = _fallbackSuiUsd;
    }
    // In USD mode, filter out coins worth less than $0.10 (except SUI — always show gas token)
    if (_usdMode && usd < 0.01 && c.symbol !== 'SUI') continue;
    // Filter dust amounts regardless of mode
    if (!c.isStable && c.symbol !== 'SUI' && c.balance < 0.001 && usd < 0.01) continue;
    const isSui = c.symbol === 'SUI';
    if (isSui) hasSuiChip = true;
    // Use on-chain icon if available, else known icons, else default letter
    const meta = _coinMetaCache[c.coinType];
    const metaIcon = meta?.iconUrl ? `<img src="${esc(meta.iconUrl)}" class="wk-popout-coin-icon" alt="${esc(c.symbol)}">` : null;
    const ikaIcon = `<svg class="wk-popout-coin-icon" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="#EE2B5B"/><g transform="translate(6,3) scale(0.29)" stroke="white" stroke-width="5.7" fill="none"><path d="M72.662 71.076V46.717C72.662 33.265 61.756 22.359 48.304 22.359C34.851 22.359 23.945 33.265 23.945 46.717V71.076"/><path d="M72.663 62.956V72.428C72.663 77.66 76.904 81.901 82.136 81.901C87.367 81.901 91.608 77.66 91.608 72.428V62.956"/><path d="M58.297 95.641V81.207C58.297 75.688 53.823 71.214 48.304 71.214C42.785 71.214 38.311 75.688 38.311 81.207V95.641"/><path d="M5 62.956V72.428C5 77.66 9.241 81.901 14.473 81.901C19.704 81.901 23.945 77.66 23.945 72.428V62.956"/><path d="M48.307 57.542C52.791 57.542 56.426 53.906 56.426 49.422C56.426 44.938 52.791 41.303 48.307 41.303C43.823 41.303 40.188 44.938 40.188 49.422C40.188 50.254 40.313 51.057 40.545 51.813C41.182 50.403 42.6 49.422 44.247 49.422C46.489 49.422 48.307 51.239 48.307 53.482C48.307 55.129 47.326 56.547 45.916 57.184C46.672 57.416 47.475 57.542 48.307 57.542Z" fill="white"/></g></svg>`;
    const icon = isSui ? suiDropIcon
      : c.symbol === 'NS' ? `<img src="${NS_ICON_URI}" class="wk-popout-coin-icon" alt="NS">`
      : c.symbol === 'WAL' ? `<img src="${WAL_ICON_URI}" class="wk-popout-coin-icon" alt="WAL">`
      : c.symbol === 'XAUM' ? `<img src="${AU_ICON_URI}" class="wk-popout-coin-icon" alt="Au">`
      : c.symbol === 'IKA' ? ikaIcon
      : c.isStable ? stableIcon
      : metaIcon ?? defaultIcon(c.symbol.charAt(0));
    const colorCls = isSui ? 'wk-coin-item--sui' : c.isStable ? 'wk-coin-item--usd' : c.symbol === 'XAUM' ? 'wk-coin-item--gold' : c.symbol === 'IKA' ? 'wk-coin-item--ika' : 'wk-coin-item--other';
    // Tooltip: amount, token name, (price per token)
    const tp = isSui ? _suiP : getTokenPrice(c.symbol);
    const tokenName = c.symbol;
    const balFmt = c.balance < 0.001 ? c.balance.toExponential(2) : c.balance < 1 ? c.balance.toFixed(6) : c.balance < 1000 ? c.balance.toFixed(4) : c.balance.toFixed(2);
    const priceFmt = !c.isStable && tp != null && tp > 0 ? ` ($${tp < 0.01 ? tp.toFixed(6) : tp < 1 ? tp.toFixed(4) : tp < 100 ? tp.toFixed(2) : _fmtUsd(tp)})` : '';
    const tooltip = `${balFmt} ${tokenName}${priceFmt}`;
    const fracCls = isSui ? 'wk-coin-frac--sui' : c.isStable ? 'wk-coin-frac--usd' : c.symbol === 'XAUM' ? 'wk-coin-frac--gold' : c.symbol === 'IKA' ? 'wk-coin-frac--ika' : 'wk-coin-frac--other';
    if (_usdMode) {
      _coinChipsCache.push({ icon, val: usd, html: _fmtUsdChipHtml(usd, !c.isStable, fracCls), key: c.symbol.toLowerCase(), colorCls, tooltip });
    } else {
      _coinChipsCache.push({ icon, val: c.balance, html: _fmtCoinHtml(c.balance, fracCls), key: c.symbol.toLowerCase(), colorCls, tooltip });
    }
  }
  // Preserve the SUI chip even if the live balance list or price fetch is temporarily incomplete.
  if (!hasSuiChip && app.sui > 0) {
    const suiBal = app.sui < 1 ? app.sui.toFixed(6) : app.sui < 1000 ? app.sui.toFixed(4) : app.sui.toFixed(2);
    const suiTip = `${suiBal} SUI ($${_suiP > 0 ? _suiP.toFixed(2) : '?'})`;
    if (_usdMode) {
      const suiUsd = _suiP > 0 ? app.sui * _suiP : _fallbackSuiUsd;
      if (suiUsd != null && suiUsd >= 0.10) {
        _coinChipsCache.push({ icon: suiDropIcon, val: suiUsd, html: _fmtUsdChipHtml(suiUsd, true, 'wk-coin-frac--sui'), key: 'sui', colorCls: 'wk-coin-item--sui', tooltip: suiTip });
      }
    } else {
      _coinChipsCache.push({ icon: suiDropIcon, val: app.sui, html: _fmtCoinHtml(app.sui, 'wk-coin-frac--sui'), key: 'sui', colorCls: 'wk-coin-item--sui', tooltip: suiTip });
    }
  }
  // Always show stable chip if user has stablecoins and no stable chip was added from walletCoins
  const hasStableChip = _coinChipsCache.some(c => c.colorCls === 'wk-coin-item--usd');
  if (!hasStableChip && app.stableUsd > 0) {
    const stableBal = app.stableUsd < 1 ? app.stableUsd.toFixed(4) : app.stableUsd.toFixed(2);
    _coinChipsCache.push({ icon: stableIcon, val: app.stableUsd, html: _usdMode ? _fmtUsdChipHtml(app.stableUsd) : _fmtCoinHtml(app.stableUsd, 'wk-coin-frac--usd'), key: 'usd', colorCls: 'wk-coin-item--usd', tooltip: `${stableBal} USDC` });
  }

  _coinChipsCache.sort((a, b) => b.val - a.val);
  // Auto-select: if 'USD' (balView default), match the first stablecoin chip; otherwise highest value
  if (selectedCoinSymbol === 'USD' && _coinChipsCache.length) {
    const stableChip = _coinChipsCache.find(c => c.colorCls === 'wk-coin-item--usd');
    if (stableChip) selectedCoinSymbol = stableChip.key.toUpperCase();
  }
  if (!selectedCoinSymbol && _coinChipsCache.length) {
    selectedCoinSymbol = _coinChipsCache[0].key.toUpperCase();
  }
  // Auto-select highest-value token if none selected
  if (!selectedCoinSymbol && _coinChipsCache.length) {
    selectedCoinSymbol = _coinChipsCache[0].key.toUpperCase();
  }
  let _selKey = selectedCoinSymbol?.toLowerCase() ?? '';
  let _selIdx = _coinChipsCache.findIndex(c => c.key === _selKey);
  if (_selIdx < 0 && _coinChipsCache.length) {
    // Selected coin no longer exists — reset to highest value
    _selIdx = 0;
    selectedCoinSymbol = _coinChipsCache[0].key.toUpperCase();
    _selKey = _coinChipsCache[0].key;
  } else if (_selIdx >= 0 && _coinChipsCache[_selIdx].val < 0.01 && _coinChipsCache.length) {
    // Selected coin value dropped below $0.01 — switch to highest value
    _selIdx = 0;
    selectedCoinSymbol = _coinChipsCache[0].key.toUpperCase();
    _selKey = _coinChipsCache[0].key;
  } else if (!_userManuallySelectedCoin && _coinChipsCache.length && _selIdx !== 0) {
    // User hasn't manually picked — keep selecting highest-value token as data loads
    _selIdx = 0;
    selectedCoinSymbol = _coinChipsCache[0].key.toUpperCase();
    _selKey = _coinChipsCache[0].key;
  }
  const _selChip = _selIdx >= 0 ? _coinChipsCache[_selIdx] : _coinChipsCache[0];
  const _canCycle = _coinChipsCache.length > 1;
  const _arrowDisabled = _canCycle ? '' : ' disabled';
  const _prevIdx = _canCycle ? ((_selIdx - 1 + _coinChipsCache.length) % _coinChipsCache.length) : _selIdx;
  const _nextIdx = _canCycle ? ((_selIdx + 1) % _coinChipsCache.length) : _selIdx;
  const _prevChip = _coinChipsCache[_prevIdx];
  const _nextChip = _coinChipsCache[_nextIdx];
  const _prevColor = _prevChip?.colorCls?.replace('wk-coin-item--', '') ?? '';
  const _nextColor = _nextChip?.colorCls?.replace('wk-coin-item--', '') ?? '';
  const _chipUsdTip = (c: typeof _prevChip) => {
    if (!c) return '';
    const sym = c.key.toUpperCase();
    const usd = _usdMode ? c.val : (() => {
      if (c.colorCls === 'wk-coin-item--usd') return c.val;
      if (c.colorCls === 'wk-coin-item--sui') return _suiP > 0 ? c.val * _suiP : 0;
      const tp = getTokenPrice(sym); return tp && tp > 0 ? c.val * tp : 0;
    })();
    return usd > 0 ? `$${usd < 100 ? usd.toFixed(2) : usd < 10_000 ? usd.toFixed(0) : (usd / 1_000).toFixed(1) + 'k'} ${sym}` : sym;
  };
  const _prevTip = _chipUsdTip(_prevChip);
  const _nextTip = _chipUsdTip(_nextChip);
  // Build coin picker grid (ALL coins, selected one gets highlight)
  const _coinGridItems = _coinChipsCache.map((c, i) => {
    const color = c.colorCls?.replace('wk-coin-item--', '') ?? '';
    const isSelected = i === _selIdx;
    const selCls = isSelected ? ' wk-coin-grid-item--active' : '';
    const usdTip = _chipUsdTip(c);
    return `<button class="wk-coin-grid-item wk-coin-grid-item--${color}${selCls}" data-coin-pick="${esc(c.key)}" type="button" title="${esc(usdTip)}">${c.icon}<span class="wk-coin-grid-val">${c.html}</span></button>`;
  }).join('');
  const _coinGridHtml = _coinGridItems ? `<div id="wk-coin-grid" class="wk-coin-grid wk-coin-grid--hidden">${_coinGridItems}</div>` : '';

  const coinBreakdownHtml = _selChip ? `<div class="wk-coin-breakdown-wrap"><div class="wk-coin-breakdown"><button class="wk-coin-arrow wk-coin-arrow--left wk-coin-arrow--to-${_prevColor}" id="wk-coin-prev" type="button"${_arrowDisabled} title="${esc(_prevTip)}">\u2039</button><span class="wk-coin-item ${_selChip.colorCls} wk-coin-item--selected" data-coin="${esc(_selChip.key)}" id="wk-coin-selected" title="${esc(_selChip.tooltip ?? _selChip.key)}">${_selChip.icon}<span class="wk-coin-val">${_selChip.html}</span></span><button class="wk-coin-arrow wk-coin-arrow--right wk-coin-arrow--to-${_nextColor}" id="wk-coin-next" type="button"${_arrowDisabled} title="${esc(_nextTip)}">\u203A</button></div>${_coinGridHtml}</div>` : '';

  const _nsInitVariant = (() => {
    const live = _nsVariant();
    if (live !== 'black-diamond') return live;
    // On first render, roster hasn't loaded yet — use cached variant if label matches
    try { const cached = localStorage.getItem('ski:ns-variant'); if (cached && nsLabel) return cached as SkiDotVariant; } catch {}
    return live;
  })();
  const _nsInitLooksAvailable = nsAvail === 'available';
  const _nsInitWalletAddr = getState().address?.toLowerCase() ?? '';
  const _nsInitSelfTarget = _nsInitWalletAddr !== '' && (
    (!!nsTargetAddress && nsTargetAddress.toLowerCase() === _nsInitWalletAddr) ||
    (!!nsNftOwner && nsNftOwner.toLowerCase() === _nsInitWalletAddr) ||
    nsAvail === 'owned'
  );
  const _nsInitSectionClass = (nsAvail === 'grace' ? ' wk-dd-ns-section--grace'
    : nsAvail === 'taken' ? ' wk-dd-ns-section--taken'
    : nsAvail === 'owned' ? ' wk-dd-ns-section--owned'
    : _nsInitLooksAvailable ? ' wk-dd-ns-section--available'
    : '') + (_nsInitSelfTarget ? ' wk-dd-ns-section--self-target' : '');
  const _subnameMode = !!nsSubnameParent;
  const _parentBare = nsSubnameParent ? nsSubnameParent.name.replace(/\.sui$/, '') : '';
  const _dotSuiText = _subnameMode ? `.${_parentBare}.sui` : '.sui';
  const _inputPlaceholder = _subnameMode ? 'subname' : 'name';
  const _registerTitle = _subnameMode
    ? (nsLabel ? `Create ${esc(nsLabel)}.${_parentBare}.sui` : 'Create subname')
    : (_nsListing() ? (() => { const _l = _nsListing()!; const _s = Number(BigInt(_l.priceMist)) / 1e9; const _f = _l.source === 'tradeport' ? _s * 0.03 : 0; const _t = _s + _f; const _u = suiPriceCache ? (_t * suiPriceCache.price) : null; return `Trade ${_u != null ? `$${_u.toFixed(2)}` : `${_t.toFixed(2)} SUI`} for ${esc(nsLabel)}.sui`; })()
      : nsAvail === 'grace' ? `${esc(nsLabel)}.sui is in its grace period`
      : _nsInitVariant === 'black-diamond' && nsLabel ? 'Invalid SuiNS name'
      : nsLabel ? `Mint ${esc(nsLabel)}.sui` : 'Mint .sui');
  const _registerDisabled = _subnameMode ? false : _nsListing() ? false : _nsInitVariant === 'black-diamond';
  const _inputHtml = _subnameMode
    ? `<input id="wk-ns-label-input" class="wk-ns-label-input" type="text" value="${esc(nsLabel)}" maxlength="63" spellcheck="false" autocomplete="off" placeholder="${_inputPlaceholder}">`
    : `<div class="wk-ns-input-wrap"><input id="wk-ns-label-input" class="wk-ns-label-input" type="text" value="${esc(nsLabel)}" maxlength="63" spellcheck="false" autocomplete="off" placeholder="${_inputPlaceholder}"><button id="wk-ns-clear-btn" class="wk-ns-clear-btn" type="button" title="Clear" style="${nsLabel ? '' : 'display:none'}">\u2715</button><button id="wk-ns-pin-btn" class="wk-ns-pin-btn${nsRouteOpen ? ' wk-ns-pin-btn--open' : ''}" type="button" title="${nsRouteOpen ? 'Hide' : 'Show'} target address">${nsRouteOpen ? '\u25b4' : '\u25be'}</button></div>`;
  const _nsRouteInitHtml = _suiamiVerifyHtml || _nsRouteHtml();
  const nsRowHtml = `
      <div id="wk-dd-ns-section" class="wk-dd-ns-section${_nsInitSectionClass}${_subnameMode ? ' wk-dd-ns-section--subname' : ''}${nsSectionOpen ? '' : ' wk-dd-ns-section--collapsed'}">
        <div class="wk-dd-ns-domain-row">
          <span id="wk-ns-status" class="wk-ns-status">${_nsStatusSvg(_subnameMode ? 'blue-square' : _nsInitVariant)}</span>
          ${_inputHtml}
          <span class="wk-ns-dot-sui">${esc(_dotSuiText)}</span>
          <button id="wk-thunder-quick" class="wk-thunder-quick" type="button" title="Thunder" hidden>\u26a1</button><button id="wk-send-btn" class="wk-send-btn wk-send-btn--suiami" type="button" title="SUIAMI" disabled>SUIAMI</button>
          <button id="wk-dd-ns-register" class="wk-dd-ns-register-btn" type="button"${_registerDisabled ? ' disabled' : ''} title="${_registerTitle}" style="display:none">\u2192</button>
        </div>
        <div id="wk-ns-route" class="wk-ns-route-wrap${nsRouteOpen ? '' : ' wk-ns-route-wrap--hidden'}">${_nsRouteInitHtml}</div>
        <div id="ski-nft-inline" class="ski-nft-inline" hidden></div>
        <div id="wk-ns-owned-list" class="wk-ns-owned-list${nsRosterOpen ? '' : ' wk-ns-owned-list--hidden'}">${_nsOwnedListHtml()}</div>
      </div>`;

  // Unified menu header — holds handle (or short addr) + inline ⚙ & ✕ with zero extra bottom row
  const nameBadgeHtml = (() => {
    const cornerTrayHtml = `<div class="wk-dd-corner-tray" id="wk-dd-corner-tray" hidden>
              <button class="wk-dd-item wk-dd-ski" id="wk-dd-switch" type="button">Lockin</button>
              <button class="wk-dd-item wk-dd-settings" id="wk-dd-settings" type="button" title="Settings">Settings</button>
              <button class="wk-dd-item wk-dd-treasury-btn" id="wk-dd-treasury-btn" type="button" title="Treasury">\ud83c\udfdb\ufe0f</button>
              <button class="wk-dd-item disconnect" data-disconnect-action="true" type="button" title="Deactivate (sign out)">Deactivate</button>
            </div>`;
    const actionsHtml = `<span class="wk-popout-name-actions">
              <button type="button" class="wk-popout-name-gear" id="wk-dd-corner-btn" title="More (Lockin, Settings, Treasury, Deactivate)" aria-expanded="false" aria-controls="wk-dd-corner-tray">\u2699</button>
              <button type="button" class="wk-popout-name-x" id="wk-dd-disconnect" data-disconnect-action="true" title="Deactivate (sign out)" aria-label="Deactivate">\u2715</button>
            </span>`;
    const bare = getPrimaryHandleBare();
    if (bare) {
      return `<div class="wk-popout-name-badge">
            <svg viewBox="0 0 100 100" width="16" height="16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="flex-shrink:0"><rect x="6" y="6" width="88" height="88" rx="10" fill="#4da2ff" stroke="#ffffff" stroke-width="6"/></svg>
            <span class="wk-popout-name-text" title="${esc(bare)}.passki.eth \u00b7 resolves in any ENS wallet">${esc(bare)}<span class="wk-popout-name-tld">.passki.eth</span></span>
            <a href="/u/${encodeURIComponent(bare)}" target="_blank" rel="noopener" class="wk-popout-name-link" title="Flex &amp; share ${esc(bare)}.passki.eth profile">\u2197</a>
            ${actionsHtml}
          </div>${cornerTrayHtml}`;
    }
    return `<div class="wk-popout-name-badge wk-popout-name-badge--claim-free" id="wk-dd-claim-free-handle" title="Claim a free universal .passki.eth handle ($0 ETH, no SuiNS needed)">
          ${_shapeOnlySvg('green-circle', 14)}
          <span class="wk-popout-name-text wk-popout-name-text--claim">Claim <span class="wk-popout-name-tld">.passki.eth</span> <span class="wk-popout-free-pill">Free</span></span>
          ${actionsHtml}
        </div>${cornerTrayHtml}`;
  })();

  const settingsHtml = _skiSettingsHtml();
  els.skiMenu.innerHTML = `
      <div class="wk-dropdown wk-dropdown--large open">
        <div class="wk-dd-slider${skiSettingsOpen ? ' wk-dd-slider--settings' : ''}">
          <div class="wk-dd-panel wk-dd-panel--main">
            ${nameBadgeHtml}
            <div id="wk-bal-collapse" class="wk-badge-collapse${addrSectionOpen ? '' : ' wk-badge-collapse--hidden'}">
              <div class="wk-badge-collapse-inner">
                <div class="wk-dd-chain-panel">
                <div id="wk-network-select" class="wk-dd-network-select wk-dd-chain-tabs"></div>
                <div class="wk-dd-chain-main">
                ${chainQrHtml}
                <div class="wk-dd-address-row${chainQrHtml && !_chainAddrShown ? ' wk-dd-address-row--hidden' : ''}" id="wk-dd-chain-addr-row">
                  ${needsDWallet
                    ? `<button class="wk-dd-address-banner wk-dd-address-banner--${_netView() === 'sol' ? 'sol' : 'btc'} wk-dd-dwallet-setup" id="wk-dd-dwallet-setup" type="button" title="${_netView() === 'sol' ? 'Create a dWallet to get a Solana address' : 'Create a dWallet to get BTC + ETH addresses'}">
                        <span class="wk-dd-address-text">Create \u2192</span>
                      </button>`
                    : `<button class="wk-dd-address-banner${app.copied ? ' copied' : ''}${addrBannerCls ? ' ' + addrBannerCls : ''}" id="wk-dd-copy" type="button" title="${esc(displayAddr)}">
                        <span class="wk-dd-address-text">${esc(app.copied ? 'Copied! \u2713' : addrShort)}</span>
                      </button>
                      <a href="${esc(scanUrl)}" target="_blank" rel="noopener" class="wk-dd-explorer-btn" title="${esc(explorerTitle)}">\u2197</a>`}
                </div>
                </div>
                </div>
              </div>
            </div>
            ${balToggleHtml}
            <div id="wk-coins-collapse" class="wk-qr-collapse-wrap wk-send-simple${coinChipsOpen ? '' : ' wk-qr-collapse--hidden'}">
              <div class="wk-send-simple-row">
                <div class="wk-send-row">
                  <span class="wk-send-dollar">$</span>
                  <div class="wk-send-amount-wrap">
                    <input id="wk-send-amount" class="wk-send-amount" type="text" inputmode="decimal" pattern="[0-9]*\\.?[0-9]*" placeholder="0.00" spellcheck="false" autocomplete="off" value="${esc(pendingSendAmount)}">
                    <button id="wk-send-clear" class="wk-send-input-clear" type="button" title="Clear" style="${pendingSendAmount && Number(pendingSendAmount) > 0 ? '' : 'display:none'}">\u2715</button>
                  </div>
                </div>
                <button id="wk-send-all" class="wk-send-all wk-send-all--${balView}" type="button" title="Use full balance">All</button>
              </div>
            </div>
            ${nsRowHtml}
            <!-- Thunder bar hidden pending v4 migration (#63) -->
            <!-- passki.eth is bound on mainnet to OffchainResolver 0x02cb45e7…e0c5 (one-time, owner-only).
                 Re-bind from the console if ever needed: deployAndBindPasskiEthOneShot() -->
          </div>
          <div class="wk-dd-panel wk-dd-panel--settings">
            ${settingsHtml}
          </div>
          <div class="wk-dd-panel wk-dd-panel--treasury">
            ${_treasuryPanelHtml()}
          </div>
        </div>
      </div>`;

  document.getElementById('wk-dd-copy')?.addEventListener('click', menuCopyAddress);
  document.getElementById('wk-dd-dwallet-setup')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.querySelector('.wk-dd-address-text')!.textContent = 'Creating\u2026';
    // Ika button → create sheet: the user's own wallet pays (optionally after bringing USDC over from Solana).
    const setLabel = (msg: string) => { const t = btn.querySelector('.wk-dd-address-text'); if (t) t.textContent = msg; };
    let active = false;
    try {
      const [{ provisionDWallet, Curve }, { openIkaCreateSheet }, wallet] = await Promise.all([
        import('./client/ika.js'), import('./client/ika-create-sheet.js'), import('./wallet.js'),
      ]);
      const isWaap = /waap/i.test(getState().walletName);
      const isSolana = _netView() === 'sol';
      // provisionDWallet gets the wallet's address exactly as later signing uses it (it keys the share-encryption seed);
      // only the bridge recipient is normalized to the full 0x + 64 hex form.
      const rawAddress = getState().address;
      if (!rawAddress) throw new Error('Connect a Sui wallet first');
      await openIkaCreateSheet(normalizeSuiAddress(rawAddress), isSolana ? 'ed25519' : 'secp256k1', {
        address: () => getState().address,
        signAndExecute: (txBytes) => wallet.signAndExecuteTransaction(txBytes),
        toast: (m: string) => showToast(m),
      }, async (sheetStatus) => {
        const status = await provisionDWallet(rawAddress, {
          signTransaction: (txBytes: Uint8Array) => wallet.signTransaction(txBytes),
          signAndExecuteTransaction: (txBytes: Uint8Array) => wallet.signAndExecuteTransaction(txBytes),
          isWaap,
          requestedCurve: isSolana ? Curve.ED25519 : Curve.SECP256K1,
          onStatus: (msg: string) => { sheetStatus(msg); setLabel(msg); },
        });
        if (!status.ika) { showToast('Your dWallet was created and is still activating: it will show up here shortly.'); return; }
        active = true;
        updateAppState({ ikaWalletId: status.dwalletId, btcAddress: status.btcAddress, ethAddress: status.ethAddress, solAddress: status.solAddress });
        showToast(isSolana ? 'dWallet active \u2014 Solana address ready' : 'dWallet active \u2014 BTC + ETH addresses ready');
      });
    } catch (err) {
      console.error('[ika:dkg] FAILED:', err);
      showToast(err instanceof Error ? err.message : 'Failed');
    }
    btn.disabled = false;
    if (!active) setLabel('Create \u2192');
  });
  document.getElementById('wk-dd-switch')?.addEventListener('click', menuLockin);
  document.getElementById('wk-dd-thunder')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (_thunderConvoOpen) {
      // Close everything
      _toggleThunderConvo();
      return;
    }
    // Open — pick domain, show card, open convo, focus input
    let domain = nsLabel.trim().replace(/\.sui$/, '').toLowerCase();
    if (!domain) {
      const top = Object.entries(_thunderCounts).filter(([, c]) => c > 0).sort(([, a], [, b]) => b - a)[0];
      if (top) domain = top[0];
    }
    if (domain) {
      nsLabel = domain;
      const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
      if (inp) inp.value = domain;
      skipNextFocusClear = true;
      const grid = document.querySelector('.wk-ns-owned-grid') as HTMLElement | null;
      const chip = grid?.querySelector<HTMLElement>(`.wk-ns-owned-chip[data-domain="${domain}"]`);
      _showNftPopover(chip || document.getElementById('ski-nft-inline')!, domain);
      _nftPopoverPinned = true;
    }
    _toggleThunderConvo();
    // Show reply input + focus
    const replyWrap = document.getElementById('wk-thunder-reply-wrap');
    if (replyWrap?.hasAttribute('hidden')) replyWrap.removeAttribute('hidden');
    const msgInput = document.getElementById('wk-thunder-msg') as HTMLInputElement | null;
    if (msgInput) { msgInput.value = ''; msgInput.focus(); }
  });
  document.querySelectorAll('[data-disconnect-action]').forEach((el) => {
    el.addEventListener('click', (e) => { e.stopPropagation(); menuDisconnect(); });
  });
  document.getElementById('wk-dd-claim-free-handle')?.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t.closest('.wk-popout-name-actions')) return;
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('ski:open-passki-eth-claim'));
  });
  document.getElementById('wk-dd-corner-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const tray = document.getElementById('wk-dd-corner-tray');
    const btn = e.currentTarget as HTMLElement;
    if (!tray) return;
    const open = tray.hasAttribute('hidden');
    tray.toggleAttribute('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
    btn.classList.toggle('wk-dd-corner-btn--open', open);
  });
  document.getElementById('wk-bal-toggle')?.addEventListener('change', menuToggleBalance);
  _renderNetworkSelect();
  document.getElementById('wk-network-select')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const t = e.target as HTMLElement;
    const opt = t.closest<HTMLElement>('.wk-dd-network-opt');
    if (opt?.dataset.networkRumble) {
      // Squid tab: start Rumble (IKA DKG) from the card's Rumble button.
      const startRumble = () => {
        const btn = document.getElementById('ski-idle-rumble') as HTMLButtonElement | null;
        if (btn) { btn.click(); return true; }
        return false;
      };
      if (!startRumble()) {
        window.dispatchEvent(new Event('ski:show-idle'));
        setTimeout(() => { if (!startRumble()) showToast('Rumble is already done or unavailable for this wallet'); }, 400);
      }
      return;
    }
    if (opt?.dataset.network) {
      networkView = opt.dataset.network as NetworkKey;
      try { localStorage.setItem('ski:network-pref', networkView); } catch {}
      _networkSelectOpen = false;
      _renderNetworkSelect();
      render(); // re-render to update address row for network switch
      return;
    }
    if (t.closest('#wk-network-trigger') || t.closest('.wk-dd-network-trigger')) {
      _networkSelectOpen = !_networkSelectOpen;
      _renderNetworkSelect();
    }
  });

  // Coin chip selection — independent of balView
  // Coin chip arrow navigation
  function _selectCoinByIndex(idx: number) {
    if (!_coinChipsCache.length) return;
    _userManuallySelectedCoin = true;
    const wrapped = ((idx % _coinChipsCache.length) + _coinChipsCache.length) % _coinChipsCache.length;
    const chip = _coinChipsCache[wrapped];
    selectedCoinSymbol = chip.key.toUpperCase();
    // Zero out amount on coin change — but NOT when a listing is active (price is fixed)
    const hasListing = !!(nsKioskListing || nsTradeportListing);
    if (!hasListing) {
      const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
      if (amountInput) {
        pendingSendAmount = '';
        amountInput.value = '';
        const sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
        if (sendBtn) sendBtn.disabled = true;
      }
    }
    _debounceSwapQuote();
    _updateSendBtnMode();
    _checkAmountOverBalance();
    renderSkiMenu();
  }
  document.getElementById('wk-coin-prev')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const gridWasOpen = !document.getElementById('wk-coin-grid')?.classList.contains('wk-coin-grid--hidden');
    const cur = _coinChipsCache.findIndex(c => c.key === (selectedCoinSymbol?.toLowerCase() ?? ''));
    _selectCoinByIndex(cur - 1);
    if (gridWasOpen) {
      const grid = document.getElementById('wk-coin-grid');
      if (grid) grid.classList.remove('wk-coin-grid--hidden');
    }
  });
  document.getElementById('wk-coin-next')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const gridWasOpen = !document.getElementById('wk-coin-grid')?.classList.contains('wk-coin-grid--hidden');
    const cur = _coinChipsCache.findIndex(c => c.key === (selectedCoinSymbol?.toLowerCase() ?? ''));
    _selectCoinByIndex(cur + 1);
    if (gridWasOpen) {
      const grid = document.getElementById('wk-coin-grid');
      if (grid) grid.classList.remove('wk-coin-grid--hidden');
    }
  });

  // Toggle coin picker grid when clicking selected chip
  document.getElementById('wk-coin-selected')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const grid = document.getElementById('wk-coin-grid');
    if (grid) grid.classList.toggle('wk-coin-grid--hidden');
  });

  // Pick coin from grid
  document.getElementById('wk-coin-grid')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-coin-pick]');
    if (!btn) return;
    const key = btn.dataset.coinPick;
    if (!key) return;
    const idx = _coinChipsCache.findIndex(c => c.key === key);
    if (idx >= 0) _selectCoinByIndex(idx);
    const grid = document.getElementById('wk-coin-grid');
    if (grid) grid.classList.add('wk-coin-grid--hidden');
  });

  // Close coin grid when clicking elsewhere
  document.addEventListener('click', () => {
    const grid = document.getElementById('wk-coin-grid');
    if (grid && !grid.classList.contains('wk-coin-grid--hidden')) {
      grid.classList.add('wk-coin-grid--hidden');
    }
  });

  // Consolidate alt tokens → USDC
  document.getElementById('wk-consolidate-btn')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    const ws2 = getState();
    if (!ws2.address) return;
    // Switch output selector to USDC and update all UI before the wallet popup
    if (balView === 'usd') {
      swapOutputKey = 'usd';
      _persistSwapOutput();
      _renderSwapSelect();
      _updateSendBtnMode();
    }
    // Let the UI repaint before the wallet popup blocks
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    // Check for eligible non-stable, non-SUI tokens
    // SUI counts too (the builder keeps 0.5 SUI for gas and converts the rest)
    const eligible = walletCoins.filter(c => !c.isStable && c.symbol !== 'SUI' && c.balance > 0);
    if (!eligible.length && app.sui <= 0.55) { showToast('Nothing to convert to USDC'); return; }

    btn.disabled = true;
    try {
      const USDC_CT = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
      const swappedSymbols: string[] = [];
      let swappedTotalUsd = 0;
      const notes: string[] = []; // why a token was left alone

      // 1. Try main consolidation (NS, WAL, XAUM, SUI)
      try {
        const result = await buildConsolidateToUsdcTx(ws2.address, undefined, true);
        if (result.swaps.length > 0) {
          if (result.sponsorAddress) {
            await signAndExecuteSponsoredTx(result.txBytes);
          } else {
            await signAndExecuteTransaction(result.txBytes);
          }
          for (const s of result.swaps) {
            swappedTotalUsd += s.usd ?? s.amount * (getTokenPrice(s.symbol) ?? 0);
            swappedSymbols.push(s.symbol);
          }
        }
        notes.push(...result.skipped);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes('reject')) return; // the user said no: don't ask again for the other tokens
        notes.push(msg);
      }

      // 2. Swap remaining tokens individually via buildSwapTx
      const SUI_CT = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
      for (const c of eligible) {
        if (['NS', 'WAL', 'XAUM', 'IKA'].includes(c.symbol)) continue; // already handled above
        if (c.coinType === USDC_CT) continue;
        const decimals = _decimalsCache[c.coinType];
        if (decimals === undefined) continue; // unknown decimals could sell 1,000 times too much
        const amountMist = BigInt(Math.floor(c.balance * Math.pow(10, decimals)));
        if (amountMist <= 0n) continue;
        try {
          // Try direct to USDC
          const swap = await buildSwapTx(ws2.address, c.coinType, USDC_CT, amountMist);
          await signAndExecuteTransaction(swap.txBytes);
          const tp = c.symbol === 'SUI' ? (suiPriceCache?.price ?? 0) : (getTokenPrice(c.symbol) ?? 0);
          swappedTotalUsd += tp > 0 ? c.balance * tp : 0;
          swappedSymbols.push(c.symbol);
        } catch {
          try {
            // Fallback: route through SUI (token→SUI, then SUI→USDC)
            const swap1 = await buildSwapTx(ws2.address, c.coinType, SUI_CT, amountMist);
            await signAndExecuteTransaction(swap1.txBytes);
            // Now swap the received SUI to USDC
            const suiBal = await grpcClient.core.getBalance({ owner: ws2.address });
            const suiAvail = Number(suiBal?.balance?.balance ?? 0);
            const keepForGas = 500_000_000; // 0.5 SUI
            if (suiAvail > keepForGas) {
              const swapAmt = BigInt(suiAvail - keepForGas);
              if (swapAmt > 0n) {
                const swap2 = await buildSwapTx(ws2.address, SUI_CT, USDC_CT, swapAmt);
                await signAndExecuteTransaction(swap2.txBytes);
              }
            }
            const tp = c.symbol === 'SUI' ? (suiPriceCache?.price ?? 0) : (getTokenPrice(c.symbol) ?? 0);
          swappedTotalUsd += tp > 0 ? c.balance * tp : 0;
          swappedSymbols.push(c.symbol);
          } catch (err2) {
            const msg2 = err2 instanceof Error ? err2.message : String(err2);
            if (!msg2.includes('reject')) showToast(`Failed to swap ${c.symbol}: ${msg2}`);
          }
        }
      }

      if (swappedSymbols.length > 0) {
        const symbols = [...new Set(swappedSymbols)].join(' + ');
        showToast([`Consolidated ${symbols} \u2192 $${_fmtUsd(swappedTotalUsd)} USDC \u2713`, ...notes].join('\n'));
      } else {
        showToast(notes.join('\n') || 'No eligible tokens to consolidate');
      }
      // Clear stale cache + re-render immediately, then delayed refresh for indexer
      _setMutationMs();
      if (ws2.address) try { localStorage.removeItem(`ski:balances:${ws2.address}`); } catch {}
      walletCoins = [];
      app.nsBalance = 0;
      appBalanceFetched = false;
      renderSkiMenu();
      setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
      setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_LONG_MS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
    } finally {
      btn.disabled = false;
    }
  });

  // Convert vertical scroll anywhere in the menu to horizontal scroll on coin breakdown
  const coinBreakdownEl = document.querySelector('.wk-coin-breakdown') as HTMLElement | null;
  if (coinBreakdownEl && coinBreakdownEl.scrollWidth > coinBreakdownEl.clientWidth) {
    els.skiMenu.addEventListener('wheel', (e) => {
      if (!coinBreakdownEl || coinBreakdownEl.scrollWidth <= coinBreakdownEl.clientWidth) return;
      e.preventDefault();
      coinBreakdownEl.scrollLeft += (e as WheelEvent).deltaY;
    }, { passive: false });
  }

  // Settings slide-in + Key Aliasing / Relinquish bindings
  bindSuiPaySettings({ getAddress: () => getState().address, signAndExecute: (tx) => signAndExecuteTransaction(tx) });
  bindAgentVaultSettings({ getAddress: () => getState().address, signAndExecute: (tx) => signAndExecuteTransaction(tx) });
  let _cachedRelinquishInv: RelinquishInventory | null = null;

  const _readIkaAddrsForAlias = (addr: string) => {
    const out: { eth?: string; base?: string; sol?: string; btc?: string; sui?: string } = { sui: addr };
    let cached: { eth?: string; sol?: string; btc?: string } = {};
    try {
      const raw = localStorage.getItem(`ski:ika-addrs:${addr}`);
      if (raw) cached = JSON.parse(raw) as { eth?: string; sol?: string; btc?: string };
    } catch {}
    const eth = app.ethAddress || cached.eth || '';
    const sol = app.solAddress || cached.sol || '';
    const btc = app.btcAddress || cached.btc || '';
    if (eth) { out.eth = eth; out.base = eth; }
    if (sol) out.sol = sol;
    if (btc) out.btc = btc;
    return out;
  };

  const _resolveInputSuiAddr = async (raw: string): Promise<string> => {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error('Enter a 0x\u2026 Sui address or name.sui');
    if (trimmed.startsWith('0x') && /^0x[0-9a-fA-F]{1,64}$/.test(trimmed)) {
      return normalizeSuiAddress(trimmed).toLowerCase();
    }
    const resolved = await resolveNameToAddress(trimmed.endsWith('.sui') ? trimmed : `${trimmed}.sui`);
    if (!resolved) throw new Error(`Could not resolve "${trimmed}" to a Sui address`);
    return normalizeSuiAddress(resolved).toLowerCase();
  };

  const _renderAliasVaultList = (vault: AliasVaultApiRecord | null, activeAddr: string) => {
    const listEl = document.getElementById('wk-alias-list');
    if (!listEl) return;
    const normActive = normalizeSuiAddress(activeAddr).toLowerCase();
    if (!vault || vault.aliases.length === 0) {
      listEl.innerHTML = `<div class="wk-alias-row">
        <div class="wk-alias-row-info">
          <span class="wk-alias-badge wk-alias-badge--primary">Active</span>
          <span class="wk-alias-addr" title="${esc(normActive)}">${esc(normActive.slice(0, 8))}\u2026${esc(normActive.slice(-6))}</span>
        </div>
        <span class="wk-settings-value">1 login</span>
      </div>`;
      return;
    }
    listEl.innerHTML = vault.aliases.map((al) => {
      const isPrimary = al.address.toLowerCase() === vault.primaryAddress.toLowerCase();
      const isSelf = al.address.toLowerCase() === normActive;
      const canRevoke = vault.aliases.length > 1;
      const short = `${al.address.slice(0, 8)}\u2026${al.address.slice(-6)}`;
      const badgeLabel = al.label || al.provider || (isPrimary ? 'Primary' : 'Alias');
      const handoffs = (vault.shareHandoffs ?? []).filter((h) => h.aliasAddress.toLowerCase() === al.address.toLowerCase());
      const shareLabel: Record<string, string> = { 'pending-key': 'waiting for its sign-in', 'key-published': 'ready for its share', 're-encrypted': 'share sent', accepted: 'holds share' };
      const shareNote = handoffs.map((h) => `${h.curve === 'ed25519' ? 'SOL' : 'ETH/BTC'}: ${shareLabel[h.status] ?? h.status}`).join(' \u00b7 ');
      return `<div class="wk-alias-row">
        <div class="wk-alias-row-info">
          <span class="wk-alias-badge${isPrimary ? ' wk-alias-badge--primary' : ''}">${esc(badgeLabel)}</span>
          <span class="wk-alias-addr" title="${esc(al.address)}">${esc(short)}${isSelf ? ' (you)' : ''}</span>
          ${shareNote ? `<span class="wk-settings-value" title="dWallet key share handoff">${esc(shareNote)}</span>` : ''}
        </div>
        ${canRevoke ? `<button type="button" class="wk-settings-button" data-alias-revoke="${esc(al.address)}">Revoke</button>` : `<span class="wk-settings-value">sole key</span>`}
      </div>`;
    }).join('');

    listEl.querySelectorAll<HTMLButtonElement>('[data-alias-revoke]').forEach((btn) => {
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const targetAddr = btn.dataset.aliasRevoke || '';
        const cur = getState().address;
        if (!cur || !targetAddr) return;
        if (!confirm(`Revoke login alias ${targetAddr.slice(0, 10)}\u2026${targetAddr.slice(-6)}?`)) return;
        btn.disabled = true;
        btn.textContent = '\u2026';
        try {
          const ts = Date.now();
          const msg = buildClientAliasActionMsg({ action: 'revoke', actorAddress: cur, targetAddress: targetAddr, timestamp: ts });
          const { signature } = await signPersonalMessage(new TextEncoder().encode(msg));
          const res = await fetch('/api/alias/revoke', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ actorAddress: cur, targetAddress: targetAddr, timestamp: ts, signature }),
          });
          const j = (await res.json()) as { ok?: boolean; vault?: AliasVaultApiRecord; error?: string };
          if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
          showToast('Alias revoked');
          _renderAliasVaultList(j.vault ?? null, cur);
          // If the revoked login could also send as this address (Sui address alias), offer to remove that too.
          try {
            const { fetchAliasStatus, buildRemoveAliasTx } = await import('./client/pq-alias.js');
            const st = await fetchAliasStatus(cur);
            const t = targetAddr.toLowerCase();
            if (st.enabled && st.aliases.includes(t) && st.aliases.length > 1
              && confirm('That login can still sign Sui transactions as this address (Sui address alias), so it could still use your DWalletCap. Remove it now?')) {
              await signAndExecuteTransaction(buildRemoveAliasTx(cur, t));
              showToast('Sui address alias removed');
            }
          } catch (e) {
            showToast(`Could not remove the Sui address alias: ${e instanceof Error ? e.message : String(e)}`, false, true);
          }
        } catch (err) {
          showToast(`Revoke failed: ${err instanceof Error ? err.message : String(err)}`, false, true);
          btn.disabled = false;
          btn.textContent = 'Revoke';
        }
      });
    });
  };

  // Multi-login dWallet access: publish this login's Ika key / re-encrypt the share to a linked
  // login / accept a share sent here. Seeds and shares stay in this tab's memory.
  let _shareHandoffBusy = false;
  const _runShareHandoffsNow = async (vault: AliasVaultApiRecord | null, ask: boolean) => {
    const cur = getState().address;
    if (!cur || !vault || _shareHandoffBusy) return;
    const [{ planShareHandoffs }, { runShareHandoffs }] = await Promise.all([import('./client/ika-share-handoff.js'), import('./client/alias-share-flow.js')]);
    const plan = planShareHandoffs(vault, cur);
    const steps = [
      ...plan.publish.map((c) => `register this login's ${c} dWallet key`),
      ...plan.reEncrypt.map((h) => `hand the ${h.curve} dWallet share to ${h.aliasAddress.slice(0, 8)}\u2026`),
      ...plan.accept.map((h) => `accept the ${h.curve} dWallet share sent to this login`),
    ];
    if (!steps.length) return;
    if (ask && !confirm(`Linked logins: ${steps.join('; ')}. Your wallet will ask you to sign. Continue?`)) return;
    _shareHandoffBusy = true;
    try {
      const r = await runShareHandoffs({
        me: cur,
        vault,
        signPersonalMessage,
        signAndExecute: (b) => signAndExecuteTransaction(b) as Promise<{ digest: string }>,
        onStatus: (m) => showToast(m),
      });
      const done = r.published.length + r.reEncrypted.length + r.accepted.length;
      if (done) showToast(`\u2713 dWallet share handoff: ${done} step${done === 1 ? '' : 's'} done`);
      if (r.errors.length) showToast(r.errors[0], false, true);
      _renderAliasVaultList(await fetchAliasVault(cur), cur);
    } catch (e) {
      showToast(`Share handoff failed: ${e instanceof Error ? e.message : String(e)}`, false, true);
    } finally {
      _shareHandoffBusy = false;
    }
  };

  const _loadAliasVaultIntoSettings = async () => {
    const cur = getState().address;
    if (!cur) return;
    const vault = await fetchAliasVault(cur);
    _renderAliasVaultList(vault, cur);
    void _runShareHandoffsNow(vault, true);
  };

  document.getElementById('wk-dd-settings')?.addEventListener('click', () => {
    skiSettingsOpen = true;
    document.querySelector('.wk-dd-slider')?.classList.add('wk-dd-slider--settings');
    void _loadAliasVaultIntoSettings();
    void _loadPqBinding();
    void _loadPqWallet();
  });
  if (skiSettingsOpen) {
    void _loadAliasVaultIntoSettings();
    void _loadPqBinding();
    void _loadPqWallet();
  }
  document.getElementById('wk-pqw-make')?.addEventListener('click', (e) => { e.stopPropagation(); void _pqWalletMake(); });
  document.getElementById('wk-pqw-prove')?.addEventListener('click', (e) => { e.stopPropagation(); void _pqWalletProve(); });
  document.getElementById('wk-pqw-use')?.addEventListener('click', (e) => { e.stopPropagation(); void _pqWalletUse(); });
  document.getElementById('wk-pq-bind')?.addEventListener('click', (e) => { e.stopPropagation(); void _pqBind(true); });
  document.getElementById('wk-pq-unbind')?.addEventListener('click', (e) => { e.stopPropagation(); void _pqBind(false); });
  document.getElementById('wk-settings-back')?.addEventListener('click', () => {
    skiSettingsOpen = false;
    document.querySelector('.wk-dd-slider')?.classList.remove('wk-dd-slider--settings');
  });

  // Link a second login alias (WaaP / PQ Passkey / Slush) to this vault
  document.getElementById('wk-alias-link-btn')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const cur = getState().address;
    if (!cur) return;
    const addrInput = document.getElementById('wk-alias-new-addr') as HTMLInputElement | null;
    const provSelect = document.getElementById('wk-alias-new-provider') as HTMLSelectElement | null;
    const labelInput = document.getElementById('wk-alias-new-label') as HTMLInputElement | null;
    const btn = ev.currentTarget as HTMLButtonElement;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Signing\u2026';
    try {
      const targetAddr = await _resolveInputSuiAddr(addrInput?.value || '');
      const provider = provSelect?.value || 'passki';
      const label = (labelInput?.value || '').trim();
      const ts = Date.now();
      const msg = buildClientAliasActionMsg({
        action: 'link',
        actorAddress: cur,
        targetAddress: targetAddr,
        timestamp: ts,
        provider,
      });
      const { signature } = await signPersonalMessage(new TextEncoder().encode(msg));
      const actorProvider = (getState().walletName || 'passki').toLowerCase().includes('passkey')
        ? 'passkey-pq'
        : (getState().walletName || '').toLowerCase().includes('waap') ? 'waap' : 'sui';
      const res = await fetch('/api/alias/link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          actorAddress: cur,
          newAliasAddress: targetAddr,
          provider,
          label: label || provider,
          actorProvider,
          actorLabel: getState().walletName || 'Active',
          ensName: app.suinsName ? `${app.suinsName.replace(/\.sui$/i, '')}.passki.eth` : null,
          ikaAddresses: _readIkaAddrsForAlias(cur),
          timestamp: ts,
          signature,
        }),
      });
      const j = (await res.json()) as { ok?: boolean; vault?: AliasVaultApiRecord; error?: string };
      if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
      if (addrInput) addrInput.value = '';
      if (labelInput) labelInput.value = '';
      showToast(`Linked ${targetAddr.slice(0, 8)}\u2026${targetAddr.slice(-4)} to this Passki Alias. It gets a copy of your dWallet share after it signs in here once.`);
      _renderAliasVaultList(j.vault ?? null, cur);
      void _runShareHandoffsNow(j.vault ?? null, true);
    } catch (err) {
      showToast(`Link failed: ${err instanceof Error ? err.message : String(err)}`, false, true);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // Scan owned DWalletCaps, SuiNS NFTs, SubnameCaps, Coins & SUI for Relinquish
  const _runRelinquishScan = async (): Promise<RelinquishInventory | null> => {
    const cur = getState().address;
    if (!cur) return null;
    const previewEl = document.getElementById('wk-relinquish-preview');
    if (previewEl) {
      previewEl.style.display = 'block';
      previewEl.textContent = 'Scanning DWalletCaps, SuiNS NFTs & coins\u2026';
    }
    const inv = await scanRelinquishInventory(cur);
    _cachedRelinquishInv = inv;
    const suiFmt = (Number(inv.suiBalanceMist) / 1e9).toFixed(3);
    if (previewEl) {
      previewEl.style.display = 'block';
      previewEl.innerHTML =
        `<strong>${inv.dwalletCaps.length}</strong> IKA DWalletCap${inv.dwalletCaps.length === 1 ? '' : 's'} \u00b7 `
        + `<strong>${inv.suinsNfts.length}</strong> SuiNS NFT${inv.suinsNfts.length === 1 ? '' : 's'} \u00b7 `
        + `<strong>${inv.subnameCaps.length}</strong> SubnameCap${inv.subnameCaps.length === 1 ? '' : 's'}<br/>`
        + `<strong>${inv.otherCoins.length}</strong> Token coin${inv.otherCoins.length === 1 ? '' : 's'} \u00b7 `
        + `<strong>${suiFmt} SUI</strong>`;
    }
    return inv;
  };

  document.getElementById('wk-relinquish-scan')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const btn = ev.currentTarget as HTMLButtonElement;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '\u2026';
    try {
      await _runRelinquishScan();
    } catch (err) {
      showToast(`Scan failed: ${err instanceof Error ? err.message : String(err)}`, false, true);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // Relinquish Control & Sweep All Assets to a fresh Sui key (WaaP or PQ Passkey)
  document.getElementById('wk-relinquish-go')?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const cur = getState().address;
    if (!cur) return;
    const addrInput = document.getElementById('wk-relinquish-addr') as HTMLInputElement | null;
    const sweepSuiCb = document.getElementById('wk-relinquish-sweep-sui') as HTMLInputElement | null;
    const btn = ev.currentTarget as HTMLButtonElement;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Preparing\u2026';
    try {
      const newOwner = await _resolveInputSuiAddr(addrInput?.value || '');
      if (newOwner === normalizeSuiAddress(cur).toLowerCase()) {
        throw new Error('New owner must be a different Sui address');
      }
      const inv = _cachedRelinquishInv && _cachedRelinquishInv.owner.toLowerCase() === normalizeSuiAddress(cur).toLowerCase()
        ? _cachedRelinquishInv
        : await _runRelinquishScan();
      if (!inv) throw new Error('Could not load wallet inventory');
      const sweepSui = sweepSuiCb ? sweepSuiCb.checked : true;
      const suiFmt = (Number(inv.suiBalanceMist) / 1e9).toFixed(3);
      const totalObjs = inv.dwalletCaps.length + inv.suinsNfts.length + inv.subnameCaps.length + inv.otherCoins.length;
      const confirmed = confirm(
        `RELINQUISH CONTROL & SWEEP ALL ASSETS?\n\n`
        + `Destination: ${newOwner}\n\n`
        + `This atomic Sui PTB will permanently transfer:\n`
        + `\u2022 ${inv.dwalletCaps.length} IKA DWalletCap(s) (ETH/Base/SOL/BTC custody)\n`
        + `\u2022 ${inv.suinsNfts.length} SuiNS NFT(s) & ${inv.subnameCaps.length} SubnameCap(s)\n`
        + `\u2022 ${inv.otherCoins.length} non-SUI Coin object(s)\n`
        + (sweepSui ? `\u2022 Remaining SUI (${suiFmt} SUI minus gas)\n\n` : `\u2022 SUI stays on current wallet\n\n`)
        + `All prior keys on this Passki Alias will be revoked and ${newOwner.slice(0, 10)}\u2026${newOwner.slice(-6)} will become the sole controller.\n\n`
        + `Proceed?`,
      );
      if (!confirmed) return;

      btn.textContent = 'Building PTB\u2026';
      const { txBytes } = await buildRelinquishSweepTx(cur, newOwner, inv, sweepSui);
      btn.textContent = 'Sweeping\u2026';
      const execRes = await signAndExecuteTransaction(txBytes);
      const digest = execRes?.digest || '';

      // Update Passki Alias registry so old key loses alias privileges immediately
      btn.textContent = 'Syncing Alias\u2026';
      try {
        const ts = Date.now();
        const msg = buildClientAliasActionMsg({
          action: 'relinquish',
          actorAddress: cur,
          targetAddress: newOwner,
          timestamp: ts,
          provider: 'passki',
          sweepDigest: digest || undefined,
        });
        const { signature } = await signPersonalMessage(new TextEncoder().encode(msg));
        const res = await fetch('/api/alias/relinquish', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            actorAddress: cur,
            newOwnerAddress: newOwner,
            newOwnerProvider: 'passki',
            newOwnerLabel: 'Relinquished Owner',
            ensName: app.suinsName ? `${app.suinsName.replace(/\.sui$/i, '')}.passki.eth` : null,
            ikaAddresses: _readIkaAddrsForAlias(cur),
            sweepDigest: digest || null,
            timestamp: ts,
            signature,
          }),
        });
        const j = (await res.json()) as { ok?: boolean; vault?: AliasVaultApiRecord };
        if (j.ok) _renderAliasVaultList(j.vault ?? null, cur);
      } catch (syncErr) {
        console.warn('[SKI-ALIAS] on-chain sweep succeeded, vault sync warning:', syncErr);
      }

      _cachedRelinquishInv = null;
      showToast(`Relinquished ${totalObjs} asset(s)${sweepSui ? ' + SUI' : ''} to ${newOwner.slice(0, 8)}\u2026${newOwner.slice(-4)}!`);
      setTimeout(() => { void refreshPortfolio(true); }, PORTFOLIO_REFRESH_MED_MS);
    } catch (err) {
      showToast(`Relinquish failed: ${err instanceof Error ? err.message : String(err)}`, false, true);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });


  // Admin — Rumble Paymaster Squid (Weavile Assurance Move 6)
  // Mints the dedicated secp256k1 dWallet that signs paymasterAndData
  // for Weavile stealth sweeps. Owner = ultron.sui; brando initiates
  // the DKG as the connected admin but never owns the DWalletCap.
  document.getElementById('wk-rumble-paymaster-squid')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    const original = btn.textContent;
    if (!confirm(
      'Rumble Paymaster Squid?\n\n'
      + 'Mints a NEW secp256k1 dWallet owned by ultron.sui, dedicated to signing '
      + 'paymasterAndData for Weavile gas-sponsored sweeps. ~2 SUI gas.\n\n'
      + 'On success you will get a dwalletId + ETH address. Paste the dwalletId '
      + 'into PAYMASTER_SIGNER_DWALLET in src/server/agents/ultron-signing-agent.ts '
      + 'and redeploy.\n\n'
      + 'Continue?',
    )) return;
    btn.disabled = true;
    btn.textContent = 'Rumbling\u2026';
    try {
      window.dispatchEvent(new CustomEvent('ski:rumble-paymaster-squid'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Paymaster squid rumble error: ${msg}`, false, true);
    } finally {
      // Re-enable optimistically; the ski:rumble-paymaster-squid-complete
      // listener below will re-toast the final state.
      setTimeout(() => { btn.disabled = false; btn.textContent = original; }, 800);
    }
  });

  // Window listener is once-only — the binder runs on every Settings
  // open, so guard against duplicate subscription (prior bug = 7 toasts).
  if (!(window as unknown as { _skiPaymasterSquidBound?: boolean })._skiPaymasterSquidBound) {
    (window as unknown as { _skiPaymasterSquidBound: boolean })._skiPaymasterSquidBound = true;
    window.addEventListener('ski:rumble-paymaster-squid-complete', (ev) => {
      const detail = (ev as CustomEvent).detail as {
        dwalletId?: string;
        ethAddress?: string;
        error?: string;
        persisted?: boolean;
        persistError?: string;
      } | undefined;
      if (!detail || detail.error) {
        showToast(`Paymaster squid failed: ${detail?.error ?? 'unknown'}`, false, true);
        return;
      }
      const short = (s?: string) => s ? `${s.slice(0, 10)}\u2026${s.slice(-6)}` : '';
      if (detail.persisted) {
        showToast(
          `\u2713 Paymaster squid: ${short(detail.ethAddress)} \u2014 persisted to ultron DO`,
          false,
          true,
        );
      } else if (detail.persistError) {
        showToast(
          `Paymaster squid minted (${short(detail.ethAddress)}) but persist failed: ${detail.persistError}. dwalletId copied.`,
          false,
          true,
        );
        try { navigator.clipboard?.writeText(detail.dwalletId ?? ''); } catch { /* clipboard blocked */ }
      }
      console.log('[paymaster squid] dwalletId:', detail.dwalletId, 'ethAddress:', detail.ethAddress, 'persisted:', !!detail.persisted);
    });
  }


  // Admin — Open Send Sheet (Beldum Body Slam preview, hidden from idle)
  // The Send button was removed from the idle bottom row (not ready for
  // primary UX) but the sheet, resolvers, and handlers stay wired. This
  // admin row shows the idle overlay and triggers the same click path.
  document.getElementById('wk-open-send-sheet')?.addEventListener('click', (e) => {
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('ski:show-idle'));
    // Defer until idle overlay has rendered, then click the hidden send button
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const sendBtn = document.getElementById('ski-idle-send') as HTMLButtonElement | null;
      if (sendBtn) sendBtn.click();
      else showToast('Send sheet unavailable — idle overlay missing');
    }));
  });

  // Admin — Deploy OffchainResolver (ENS CCIP-read resolver for whelm.eth)
  // Main-panel "Deploy whelm.eth resolver" — one-shot deploy + bind via Phantom
  document.getElementById('wk-dd-whelm-deploy')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Connecting EVM wallet…';
    try {
      const fn = (window as unknown as {
        deployAndBindWhelmEthOneShot?: () => Promise<{
          ok?: boolean;
          error?: string;
          resolverAddress?: string;
          deployTx?: string;
          bindTx?: string;
        }>;
      }).deployAndBindWhelmEthOneShot;
      if (!fn) {
        showToast('deployAndBindWhelmEthOneShot helper not loaded');
        return;
      }
      const result = await fn();
      if (result.ok && result.resolverAddress) {
        showToast(`✓ passki.eth → ${result.resolverAddress.slice(0, 10)}…`, false, true);
      } else if (result.error) {
        showToast(`Deploy + bind failed: ${result.error.slice(0, 100)}`, false, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Deploy + bind error: ${msg}`, false, true);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  document.getElementById('wk-deploy-resolver')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Signing\u2026';
    try {
      const fn = (window as unknown as {
        deployOffchainResolver?: (opts?: { dryRun?: boolean }) => Promise<{
          ok?: boolean;
          tx?: string;
          address?: string;
          predictedAddress?: string;
          error?: string;
        }>;
      }).deployOffchainResolver;
      if (!fn) {
        showToast('deployOffchainResolver helper not loaded');
        return;
      }
      const result = await fn();
      if (result.error) {
        showToast(`Deploy failed: ${result.error}`, false, true);
        return;
      }
      const addr = result.address ?? result.predictedAddress;
      if (addr) {
        localStorage.setItem('ski:offchain-resolver-addr', addr);
        showToast(`\u2713 Resolver: ${addr.slice(0, 10)}\u2026 (saved — now click Bind whelm.eth)`, false, true);
      } else {
        showToast('Deploy submitted; no address returned', false, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Deploy error: ${msg}`, false, true);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Admin — Bind whelm.eth to the deployed OffchainResolver
  document.getElementById('wk-bind-whelm-eth')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    const original = btn.textContent;
    const saved = localStorage.getItem('ski:offchain-resolver-addr');
    const addr = saved ?? (prompt('Deployed OffchainResolver address (0x…):') ?? '').trim();
    if (!addr || !/^0x[0-9a-fA-F]{40}$/.test(addr)) {
      showToast('Need a valid 0x…40-hex resolver address. Deploy first or paste manually.');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Signing\u2026';
    try {
      const fn = (window as unknown as {
        bindWhelmEthResolver?: (
          addr: string,
          opts?: { ensName?: string; dryRun?: boolean },
        ) => Promise<{ ok?: boolean; tx?: string; error?: string }>;
      }).bindWhelmEthResolver;
      if (!fn) {
        showToast('bindWhelmEthResolver helper not loaded');
        return;
      }
      const result = await fn(addr);
      if (result.error) {
        showToast(`Bind failed: ${result.error}`, false, true);
        return;
      }
      if (result.tx) {
        showToast(`\u2713 whelm.eth \u2192 ${addr.slice(0, 10)}\u2026 (tx ${result.tx.slice(0, 10)}\u2026)`, false, true);
      } else {
        showToast('Bind submitted; no tx hash returned', false, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Bind error: ${msg}`, false, true);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Admin — Show current window.ethereum account (Phantom ETH side)
  document.getElementById('wk-show-eth-addr')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Reading\u2026';
    try {
      const getPhantomEth = (window as unknown as {
        getPhantomEth?: () => Promise<{ request: (args: { method: string; params?: unknown[] }) => Promise<unknown> } | null>;
      }).getPhantomEth;
      const eth = getPhantomEth ? await getPhantomEth() : null;
      if (!eth) {
        showToast('No Phantom ETH provider — unlock Phantom or disable conflicting wallet extensions (e.g. Me / Backpack).', false, true);
        return;
      }
      const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
      const addr = accounts?.[0];
      if (!addr) {
        showToast('No ETH account returned from Phantom', false, true);
        return;
      }
      const WRAPPED_OWNER = '0xa964b8b83290b60f27d57a8b9e07862ceb5e1bc1';
      const matches = addr.toLowerCase() === WRAPPED_OWNER;
      try { await navigator.clipboard.writeText(addr); } catch {}
      const note = matches
        ? ' \u2713 matches whelm.eth wrapped owner — Delegate will work'
        : ` \u26A0\uFE0F does NOT match whelm.eth owner (${WRAPPED_OWNER.slice(0, 10)}\u2026). Switch Phantom account.`;
      showToast(`ETH: ${addr}${note}  (copied)`, false, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`ETH read failed: ${msg}`, false, true);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Admin — Delegate whelm.eth management to eth@ultron via NameWrapper
  document.getElementById('wk-delegate-whelm-eth')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget as HTMLButtonElement;
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Signing\u2026';
    try {
      const fn = (window as unknown as {
        delegateWhelmEthManagement?: (opts?: { operator?: string; dryRun?: boolean }) => Promise<{
          ok?: boolean;
          tx?: string;
          operator?: string;
          error?: string;
        }>;
      }).delegateWhelmEthManagement;
      if (!fn) {
        showToast('delegateWhelmEthManagement helper not loaded');
        return;
      }
      const result = await fn();
      if (result.error) {
        showToast(`Delegate failed: ${result.error}`, false, true);
        return;
      }
      if (result.tx) {
        showToast(`\u2713 whelm.eth mgmt \u2192 ${(result.operator ?? '').slice(0, 10)}\u2026 (now run Bind whelm.eth from any admin wallet)`, false, true);
      } else {
        showToast('Delegate submitted; no tx hash returned', false, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Delegate error: ${msg}`, false, true);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // Treasury slide-in
  document.getElementById('wk-dd-treasury-btn')?.addEventListener('click', () => {
    skiTreasuryOpen = true;
    skiSettingsOpen = false;
    const slider = document.querySelector('.wk-dd-slider');
    slider?.classList.remove('wk-dd-slider--settings');
    slider?.classList.add('wk-dd-slider--treasury');
  });
  document.getElementById('wk-treasury-back')?.addEventListener('click', () => {
    skiTreasuryOpen = false;
    document.querySelector('.wk-dd-slider')?.classList.remove('wk-dd-slider--treasury');
  });

  // Toggle send button between send/swap mode and SuiAMI mode
  function _updateSendBtnMode() {
    const btn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (!btn) return;
    const sec = document.getElementById('wk-dd-ns-section');
    const isSelfTarget = sec?.classList.contains('wk-dd-ns-section--self-target') ?? false;
    const isOwned = sec?.classList.contains('wk-dd-ns-section--owned') ?? false;
    const hasLabel = nsLabel.trim().length > 0;
    const isAvailable = sec?.classList.contains('wk-dd-ns-section--available') ?? false;
    const isTaken = sec?.classList.contains('wk-dd-ns-section--taken') ?? false;
    const hasListing = !!(nsKioskListing || nsTradeportListing);

    // Determine mode priority
    const mintMode = isAvailable && hasLabel;
    const suiamiGreen = !hasLabel && !!app.suinsName; // empty input = sign own identity
    const suiamiPurple = (isSelfTarget || isOwned) && hasLabel; // owned name in input
    const suiamiMode = suiamiGreen || suiamiPurple;
    const inEqualsOut = _getSwapInCoinType() === (SWAP_OUT_OPTIONS.find(o => o.key === swapOutputKey)?.coinType ?? '');
    const selfTarget = isSelfTarget || isOwned || (!hasLabel && !!app.suinsName);
    const sendingToOther = hasLabel && !isSelfTarget && !isOwned && nsTargetAddress != null;
    // Market mode: listed names always show BUY regardless of coin chips state
    const marketMode = !suiamiMode && !mintMode && hasListing && hasLabel;
    const resolving = !suiamiMode && !mintMode && !marketMode && hasLabel && !nsAvail;
    const hasAmount = !!pendingSendAmount && Number(pendingSendAmount) > 0;
    // SWAP: input ≠ output AND target is self (or empty) AND has amount
    const swapMode = coinChipsOpen && !mintMode && !marketMode && !resolving && !inEqualsOut && !sendingToOther && hasAmount;
    // SUIAMI: input = output AND target is self
    const suiamiSendMode = coinChipsOpen && !mintMode && !marketMode && !resolving && inEqualsOut && selfTarget && !sendingToOther && hasAmount;
    // THUNDER: viewing someone else's taken name, no amount, coins NOT open
    const thunderMode = !coinChipsOpen && !mintMode && !marketMode && !resolving && !suiamiMode
      && hasLabel && isTaken && !isOwned && nsTargetAddress != null && !hasAmount;
    // SEND: sending to someone else (any token combo), colored by output
    // Also activates when coins are open with a recipient (even without amount — disabled send)
    const sendMode = !thunderMode && !mintMode && !marketMode && !resolving && sendingToOther && !(swapMode || suiamiSendMode);

    btn.classList.remove('wk-send-btn--suiami', 'wk-send-btn--suiami-active', 'wk-send-btn--suiami-green', 'wk-send-btn--send', 'wk-send-btn--market', 'wk-send-btn--resolving', 'wk-send-btn--mint', 'wk-send-btn--swap-usd', 'wk-send-btn--swap-sui', 'wk-send-btn--swap-gold', 'wk-send-btn--thunder');
    if (mintMode) btn.classList.add('wk-send-btn--mint');
    else if (swapMode) btn.classList.add(`wk-send-btn--swap-${swapOutputKey}`);
    else if (suiamiSendMode) btn.classList.add(`wk-send-btn--swap-${swapOutputKey}`); // SUIAMI colored by output
    else if (sendMode) btn.classList.add(`wk-send-btn--swap-${swapOutputKey}`); // SEND colored by output
    else if (thunderMode) btn.classList.add('wk-send-btn--thunder');
    else if (suiamiGreen) btn.classList.add('wk-send-btn--suiami-green');
    else if (suiamiPurple) btn.classList.add('wk-send-btn--suiami-active');
    else if (marketMode) btn.classList.add('wk-send-btn--market');
    else if (resolving) btn.classList.add('wk-send-btn--resolving');
    // Hide price chip when sending, swapping, or name is taken (not mintable)
    const priceChip = document.getElementById('wk-ns-price-chip');
    if (priceChip) priceChip.style.display = ((sendMode || swapMode) && !mintMode) || (isTaken && !isOwned && !hasListing) ? 'none' : '';
    // ⚡ mini button: show when unquested signals exist, conversation is open, or has history
    const quickBtn = document.getElementById('wk-thunder-quick') as HTMLButtonElement | null;
    if (quickBtn) {
      const hasUnquested = Object.values(_thunderCounts).some(c => c > 0);
      const showQuick = hasUnquested || _thunderConvoOpen;
      if (showQuick) { quickBtn.removeAttribute('hidden'); } else { quickBtn.setAttribute('hidden', ''); }
    }
    // Conversation is now controlled by card click (_toggleThunderConvo), not input mode

    // Auto-configure swap for minting: set amount to mint price (with NS discount)
    if (mintMode && coinChipsOpen) {
      const mintPrice = nsPriceUsd ?? standardNamePriceUsd(nsLabel);
      // Check affordability
      const canAfford = _canAffordMint(mintPrice);
      // Always auto-fill amount with mint price (even if can't afford — user sees the cost)
      const mintCost = _fmtUsd(mintPrice);
      const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
      // Only auto-fill if amount is empty (don't overwrite user edits or re-fill after clear)
      if (amountInput && !amountInput.value && !pendingSendAmount) {
        pendingSendAmount = mintCost;
        amountInput.value = mintCost;
        amountInput.classList.toggle('wk-send-amount--over', !canAfford);
        document.querySelector('.wk-send-dollar')?.classList.toggle('wk-send-dollar--over', !canAfford);
        const clr = document.getElementById('wk-send-clear');
        if (clr) clr.style.display = '';
      }
    }
    // Check if MINT should be red (can't afford)
    if (mintMode) {
      const mintPrice = nsPriceUsd ?? standardNamePriceUsd(nsLabel);
      const canAfford = _canAffordMint(mintPrice);
      btn.classList.toggle('wk-send-btn--cant-afford', !canAfford);
    } else {
      btn.classList.remove('wk-send-btn--cant-afford');
    }
    const dotSui = document.querySelector('.wk-ns-dot-sui') as HTMLElement | null;
    if (dotSui) {
      dotSui.classList.toggle('wk-ns-dot-sui--send', sendMode || swapMode);
      dotSui.classList.toggle('wk-ns-dot-sui--suiami', suiamiPurple);
      dotSui.classList.toggle('wk-ns-dot-sui--mint', mintMode);
    }
    if (mintMode) {
      btn.disabled = false;
      btn.textContent = 'MINT';
      btn.title = `Mint ${nsLabel.trim()}.sui`;
    } else if (swapMode) {
      btn.textContent = 'SWAP';
      const inSym = selectedCoinSymbol ?? 'SUI';
      const outOpt = SWAP_OUT_OPTIONS.find(o => o.key === swapOutputKey);
      const outLabel = outOpt ? outOpt.label : swapOutputKey.toUpperCase();
      const val = pendingSendAmount;
      const amtStr = val && Number(val) > 0 ? `$${_fmtUsd(Number(val))} ` : '';
      const selKey = selectedCoinSymbol?.toLowerCase() ?? '';
      const selChip = _coinChipsCache.find(c => c.key === selKey) ?? _coinChipsCache[0];
      const selVal = selChip?.val ?? 0;
      const swapOver = Number(val) > 0 && selVal > 0 && Number(val) > selVal * 1.01;
      if (swapOver) {
        btn.title = `Insufficient ${inSym} \u2014 need $${_fmtUsd(Number(val))}`;
        btn.disabled = true;
        btn.classList.add('wk-send-btn--cant-afford');
      } else {
        btn.title = `Swap ${inSym} to ${amtStr}${outLabel}`;
        btn.disabled = !val || Number(val) <= 0;
        btn.classList.remove('wk-send-btn--cant-afford');
      }
    } else if (suiamiSendMode) {
      btn.disabled = false;
      btn.textContent = 'SUIAMI';
      btn.title = 'SuiAMI — SUI-Authenticated Message Identity';
    } else if (sendMode) {
      btn.textContent = 'SEND';
      const sendSym = selectedCoinSymbol ?? 'SUI';
      const val = pendingSendAmount;
      const sendAmtStr = val && Number(val) > 0 ? `$${_fmtUsd(Number(val))} ` : '';
      const sendTarget = nsLabel.trim() ? `${nsLabel.trim()}.sui` : '';
      const sendSelKey = selectedCoinSymbol?.toLowerCase() ?? '';
      const sendSelChip = _coinChipsCache.find(c => c.key === sendSelKey) ?? _coinChipsCache[0];
      const sendSelVal = sendSelChip?.val ?? 0;
      const sendOver = Number(val) > 0 && sendSelVal > 0 && Number(val) > sendSelVal * 1.01;
      if (sendOver) {
        btn.title = `Insufficient ${sendSym} \u2014 need $${_fmtUsd(Number(val))}`;
        btn.disabled = true;
        btn.classList.add('wk-send-btn--cant-afford');
      } else {
        btn.title = `Send ${sendAmtStr}${sendSym}${sendTarget ? ` to ${sendTarget}` : ''}`;
        btn.disabled = !val || Number(val) <= 0;
        btn.classList.remove('wk-send-btn--cant-afford');
      }
    } else if (thunderMode) {
      btn.disabled = false;
      btn.textContent = 'Thunder';
      btn.title = `Thunder \u2014 encrypt a thunder to ${nsLabel.trim()}.sui`;
    } else if (suiamiMode) {
      btn.disabled = false;
      btn.textContent = 'SUIAMI';
      btn.title = 'SuiAMI — SUI-Authenticated Message Identity';
    } else if (marketMode) {
      const listing = _nsListing();
      if (listing) {
        const suiAmt = Number(BigInt(listing.priceMist)) / 1e9;
        const fee = listing.source === 'tradeport' ? suiAmt * 0.03 : 0;
        const totalSui = suiAmt + fee;
        const usdVal = suiPriceCache ? (totalSui * suiPriceCache.price) : null;
        const priceStr = usdVal != null ? `$${usdVal.toFixed(2)}` : `${totalSui.toFixed(2)} SUI`;
        // Check if selected balance + output token balance covers the listing price
        // The swap flow uses: selected token → SUI + output token → SUI
        const tradeSelKey = selectedCoinSymbol?.toLowerCase() ?? '';
        const tradeSelChip = _coinChipsCache.find(c => c.key === tradeSelKey) ?? _coinChipsCache[0];
        const tradeSelVal = tradeSelChip?.val ?? 0;
        const tradeOutOpt = SWAP_OUT_OPTIONS.find(o => o.key === swapOutputKey);
        const tradeOutChip = tradeOutOpt ? _coinChipsCache.find(c => c.colorCls === `wk-coin-item--${tradeOutOpt.key}`) : null;
        const tradeOutVal = tradeOutChip?.val ?? (swapOutputKey === 'sui' ? (app.sui * (suiPriceCache?.price ?? 0)) : 0);
        const tradeAvailable = tradeSelVal + tradeOutVal;
        const canAfford = usdVal != null ? tradeAvailable >= usdVal * 0.95 : true;
        btn.disabled = !canAfford;
        btn.classList.toggle('wk-send-btn--cant-afford', !canAfford);
        document.querySelector('.wk-ns-dot-sui')?.classList.toggle('wk-ns-dot-sui--insufficient', !canAfford);
        document.getElementById('wk-ns-price-chip')?.classList.toggle('wk-ns-price-chip--insufficient', !canAfford);
        if (canAfford) {
          btn.textContent = 'TRADE';
          btn.title = `Trade ${priceStr} for ${nsLabel.trim()}.sui`;
        } else {
          btn.textContent = 'TRADE';
          btn.title = `Insufficient balance \u2014 need ${priceStr} for ${nsLabel.trim()}.sui`;
        }
        // Auto-fill amount with listing price
        const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
        if (amountInput && usdVal != null) {
          const listingAmt = Math.ceil(usdVal * 100) / 100;
          pendingSendAmount = listingAmt.toFixed(2);
          amountInput.value = pendingSendAmount;
          amountInput.classList.toggle('wk-send-amount--over', !canAfford);
          document.querySelector('.wk-send-dollar')?.classList.toggle('wk-send-dollar--over', !canAfford);
          const clr = document.getElementById('wk-send-clear');
          if (clr) clr.style.display = '';
        }
      } else {
        btn.disabled = false;
        btn.textContent = '\u2192';
        btn.title = 'Trade on marketplace';
      }
    } else if (resolving) {
      btn.disabled = true;
      btn.textContent = 'SUIAMI';
      btn.classList.add('wk-send-btn--suiami');
      btn.title = 'Resolving\u2026';
    } else {
      // Default: blacked-out SUIAMI
      btn.disabled = true;
      btn.textContent = 'SUIAMI';
      btn.classList.add('wk-send-btn--suiami');
      btn.title = 'SuiAMI';
    }
    btn.style.display = '';
  }
  function _checkAmountOverBalance() {
    const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (!amountInput) return;
    const val = Number(pendingSendAmount);
    // In market/trade mode, use selected + output token balance
    const hasListing = !!(nsKioskListing || nsTradeportListing);
    const selKey = selectedCoinSymbol?.toLowerCase() ?? '';
    const selChip = _coinChipsCache.find(c => c.key === selKey) ?? _coinChipsCache[0];
    const selVal = selChip?.val ?? 0;
    const maxVal = hasListing ? (() => {
      const outOpt = SWAP_OUT_OPTIONS.find(o => o.key === swapOutputKey);
      const outChip = outOpt ? _coinChipsCache.find(c => c.colorCls === `wk-coin-item--${outOpt.key}`) : null;
      const outVal = outChip?.val ?? (swapOutputKey === 'sui' ? (app.sui * (suiPriceCache?.price ?? 0)) : 0);
      return selVal + outVal;
    })() : _liquidUsd();
    const isOver = val > 0 && maxVal > 0 && val > maxVal * 1.01;
    amountInput.classList.toggle('wk-send-amount--over', isOver);
    document.querySelector('.wk-send-dollar')?.classList.toggle('wk-send-dollar--over', isOver);
  }

  _updateSendBtnMode();
  _checkAmountOverBalance();
  document.getElementById('wk-send-btn')?.addEventListener('ns-status-change', _updateSendBtnMode);

  // Marketplace purchase handler (kiosk or Tradeport) — single PTB, one signature
  async function _handleMarketplacePurchase(ws2: { address: string }, btn: HTMLButtonElement | null, label: string) {
    if (btn) { btn.disabled = true; btn.textContent = '\u2026'; }
    try {
      // Determine selected coin info
      const SUI_COIN_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
      const inCoinType = _getSwapInCoinType();
      const outOpt = SWAP_OUT_OPTIONS.find(o => o.key === swapOutputKey);
      const outCoinType = outOpt?.coinType ?? null;
      const suiP = suiPriceCache?.price ?? 0;

      // Get selected balance
      const selKey = selectedCoinSymbol?.toLowerCase() ?? '';
      const wc = walletCoins.find(c => c.symbol === (selectedCoinSymbol ?? '') || c.symbol.toLowerCase() === selKey);
      let selBal = wc?.balance ?? 0;
      if (selBal <= 0) {
        const selChip = _coinChipsCache.find(c => c.key === selKey);
        const selUsd = selChip?.val ?? 0;
        if (selUsd > 0 && suiP > 0) {
          if (selKey === 'usd' || selKey === 'usdc') selBal = selUsd;
          else if (selKey === 'sui') selBal = selUsd / suiP;
          else { const tp = getTokenPrice(selectedCoinSymbol ?? ''); selBal = tp && tp > 0 ? selUsd / tp : 0; }
        }
      }

      // Build purchase descriptor
      const purchase = nsKioskListing
        ? { type: 'kiosk' as const, kioskId: nsKioskListing.kioskId, nftId: nsKioskListing.nftId, priceMist: nsKioskListing.priceMist }
        : { type: 'tradeport' as const, nftTokenId: nsTradeportListing!.nftTokenId, priceMist: nsTradeportListing!.priceMist, listingId: nsTradeportListing!.listingId };

      if (btn) btn.textContent = 'TRADE';
      const selTokenPrice = getTokenPrice(selectedCoinSymbol ?? '') ?? undefined;
      const txBytes = await buildSwapAndPurchaseTx(
        ws2.address,
        purchase,
        inCoinType !== SUI_COIN_TYPE ? inCoinType : null,
        selBal,
        outCoinType !== SUI_COIN_TYPE ? outCoinType : null,
        suiP,
        selTokenPrice,
      );
      if (btn) btn.textContent = '\u270f';
      const { digest } = await signAndExecuteTransaction(txBytes);

      nsAvail = 'owned'; nsTargetAddress = ws2.address; nsLastDigest = digest ?? ''; nsKioskListing = null; nsTradeportListing = null;
      _patchNsStatus(); _patchNsRoute();
      const domain = `${label}.sui`;
      app.suinsName = app.suinsName || domain;
      suinsCache[ws2.address] = app.suinsName;
      try { localStorage.setItem(`ski:suins:${ws2.address}`, app.suinsName); } catch {}
      updateSkiDot('blue-square', app.suinsName);
      nsOwnedFetchedFor = ''; _fetchOwnedDomains();
      walletCoins = []; appBalanceFetched = false;
      renderSkiMenu();
      setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
      showToast(`${label}.sui purchased \u2713`);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (!raw.toLowerCase().includes('reject')) {
        const { display, full } = parseNsError(raw);
        showCopyableToast(display, full);
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'TRADE'; }
    }
  }

  // ⚡ quick button — toggle thunder card + conversation
  document.getElementById('wk-thunder-quick')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (_thunderConvoOpen) {
      // Close — just toggle off
      _toggleThunderConvo();
      return;
    }
    // Opening — collapse balance, zero amount, set up domain, then open
    if (coinChipsOpen) {
      coinChipsOpen = false;
      _persistCoinChipsOpen();
      const coinsEl = document.getElementById('wk-coins-collapse');
      if (coinsEl) coinsEl.classList.add('wk-qr-collapse--hidden');
    }
    pendingSendAmount = '';
    const _ai = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (_ai) { _ai.value = ''; _ai.classList.remove('wk-send-amount--over'); }
    document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
    const _ac = document.getElementById('wk-send-clear');
    if (_ac) _ac.style.display = 'none';
    // Use current input name if present, else most-thundered, else most-messaged
    let domain = nsLabel.trim().replace(/\.sui$/, '').toLowerCase();
    if (!domain) {
      const top = Object.entries(_thunderCounts)
        .filter(([, c]) => c > 0)
        .sort(([, a], [, b]) => b - a)[0];
      if (top) domain = top[0];
    }
    if (!domain) return;
    nsLabel = domain;
    const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
    if (inp) inp.value = domain;
    skipNextFocusClear = true;
    // Show card directly (don't use _syncNftCardToInput which may fight the toggle)
    const grid = document.querySelector('.wk-ns-owned-grid') as HTMLElement | null;
    const chip = grid?.querySelector<HTMLElement>(`.wk-ns-owned-chip[data-domain="${domain}"]`);
    _showNftPopover(chip || document.getElementById('ski-nft-inline')!, domain);
    _nftPopoverPinned = true;
    fetchAndShowNsPrice(domain);
    _updateSendBtnMode();
    // Open
    _toggleThunderConvo();
    if (_thunderConvoOpen) {
      const cardDomain = document.getElementById('ski-nft-inline')?.dataset.domain?.toLowerCase() || '';
      const hasUnquested = (_thunderCounts[cardDomain] ?? 0) > 0;
      if (!hasUnquested) {
        const msgInput = document.getElementById('wk-thunder-msg') as HTMLInputElement | null;
        if (msgInput) msgInput.focus();
      }
    }
  });

  // Send / Swap / Mint / SuiAMI
  document.getElementById('wk-send-btn')?.addEventListener('click', async () => {
    const sec = document.getElementById('wk-dd-ns-section');

    // BUY/TRADE mode: marketplace listing OR button says TRADE — use /api/infer
    const _btnEl = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    const _isTrade = (nsKioskListing || nsTradeportListing || _btnEl?.textContent === 'TRADE') && nsLabel.trim().length > 0;
    if (_isTrade) {
      const ws2 = getState();
      if (!ws2.address) return;
      const btn = _btnEl;
      const label = nsLabel.trim();
      if (btn) { btn.disabled = true; btn.textContent = '\u2026'; }
      try {
        // Route through /api/infer — server reads real on-chain balances
        const inferRes = await fetch('/api/infer', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ label, address: ws2.address }),
        });
        const infer = await inferRes.json() as any;

        if (infer.error) { showToast(infer.error); return; }

        // Ultron already bought — no user signature needed
        if (infer.purchased?.digest) {
          nsAvail = 'owned'; nsKioskListing = null; nsTradeportListing = null;
          app.suinsName = app.suinsName || `${label}.sui`;
          showToast(`\u26a1 ${label}.sui acquired via cache`);
          _patchNsStatus(); renderSkiMenu();
          setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
          return;
        }

        if (infer.tx?.base64) {
          const bytes = Uint8Array.from(atob(infer.tx.base64), ch => ch.charCodeAt(0));
          if (btn) btn.textContent = '\u270f';
          const _isWaaP = /waap/i.test(getState().walletName || '');
            const { digest } = (!_isWaaP && isSponsorActive()) ? await signAndExecuteSponsoredTx(bytes) : await signAndExecuteTransaction(bytes);
          nsAvail = 'owned'; nsKioskListing = null; nsTradeportListing = null;
          app.suinsName = app.suinsName || `${label}.sui`;
          showToast(`${label}.sui purchased \u2713`);
          _patchNsStatus(); renderSkiMenu();
          setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
        } else {
          // Try local marketplace handler as fallback
          if (nsKioskListing || nsTradeportListing) {
            await _handleMarketplacePurchase(ws2, btn, label);
          } else {
            const reason = infer.recommended?.reason ?? 'No listing found';
            const bals = infer.balances;
            showToast(`${reason} (SUI: $${bals?.sui?.usd?.toFixed(2) ?? '?'}, USDC: $${bals?.usdc?.usd?.toFixed(2) ?? '?'})`);
          }
        }
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        if (!raw.toLowerCase().includes('reject')) showToast(raw.slice(0, 150));
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'TRADE'; }
      }
      return;
    }

    // MINT mode: available name — show loading state and trigger registration
    const isAvailable = sec?.classList.contains('wk-dd-ns-section--available') ?? false;
    if (isAvailable && nsLabel.trim().length > 0) {
      const mintBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
      if (mintBtn) { mintBtn.disabled = true; mintBtn.textContent = '\u2026'; }
      const regBtn = document.getElementById('wk-dd-ns-register') as HTMLButtonElement | null;
      if (regBtn) {
        regBtn.disabled = false;
        regBtn.click();
        regBtn.disabled = true;
      }
      return;
    }

    // SuiAMI mode: if the button literally says SUIAMI, it's a SUIAMI click
    const _btnEl2 = document.getElementById('wk-send-btn');
    const _btnText = _btnEl2?.textContent?.trim() ?? '';
    const isSelfTarget = sec?.classList.contains('wk-dd-ns-section--self-target') ?? false;
    const isOwned = sec?.classList.contains('wk-dd-ns-section--owned') ?? false;
    const suiamiName = nsLabel.trim().length > 0 ? nsLabel.trim() : (app.suinsName ?? '');
    const inEqualsOut = _getSwapInCoinType() === (SWAP_OUT_OPTIONS.find(o => o.key === swapOutputKey)?.coinType ?? '');
    const isSwapOrSend = coinChipsOpen && !inEqualsOut; // swap takes priority
    const isSendMode = coinChipsOpen && inEqualsOut && nsLabel.trim().length > 0 && !isSelfTarget && !isOwned; // sending to other
    const _hasListing = !!(nsKioskListing || nsTradeportListing);
    const suiamiClick = !_hasListing && (_btnText === 'SUIAMI' || (!isSwapOrSend && !isSendMode && (((isSelfTarget || isOwned) && nsLabel.trim().length > 0) || (!nsLabel.trim() && !!app.suinsName))));
    if (suiamiClick) {
      const ws2 = getState();
      if (!ws2.address) return;
      const sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
      if (!sendBtn) return;
      const bare = suiamiName.replace(/\.sui$/, '');

      sendBtn.disabled = true;
      sendBtn.textContent = '\u2026';
      // Clear any previous verification result
      _suiamiVerifyHtml = '';
      const routeEl0 = document.getElementById('wk-ns-route');
      if (routeEl0) { routeEl0.innerHTML = ''; delete routeEl0.dataset.suiami; }
      try {
        // Resolve NFT ID: paginate through SuinsRegistration objects, match by domain_name
        let nftId = '';
        try {
          let cursor: string | null = null;
          const target = `${bare}.sui`;
          for (let page = 0; page < 10 && !nftId; page++) {
            const objRes = await fetch(grpcUrl, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'suix_getOwnedObjects', params: [ws2.address, { filter: { StructType: '0xd22b24490e0bae52676651b4f56660a5ff8022a2576e0089f79b3c88d44e08f0::suins_registration::SuinsRegistration' }, options: { showContent: true } }, cursor, 50] }),
            });
            const objData = await objRes.json() as { result?: { data?: Array<{ data?: { objectId?: string; content?: { fields?: Record<string, unknown> } } }>; nextCursor?: string; hasNextPage?: boolean } };
            const match = objData.result?.data?.find(o => {
              const fields = o.data?.content?.fields ?? {};
              return fields.domain_name === target || fields.name === target || fields.domain_name === bare || fields.name === bare;
            });
            if (match?.data?.objectId) { nftId = match.data.objectId; break; }
            if (!objData.result?.hasNextPage) break;
            cursor = objData.result?.nextCursor ?? null;
          }
        } catch {}
        if (!nftId) { showToast(`No SuiNS NFT found for ${bare}.sui`); return; }

        // Build and sign
        const message = buildSuiamiMessage(bare, ws2.address, nftId, {
          btc: app.btcAddress || undefined,
          sol: app.solAddress || undefined,
          eth: app.ethAddress || undefined,
        });
        const msgBytes = new TextEncoder().encode(JSON.stringify(message, null, 2));
        const { bytes, signature } = await signPersonalMessage(msgBytes);
        const proof = createSuiamiProof(message, bytes, signature);

        // 1. Copy to clipboard (retry after focus returns from wallet popup)
        const _copyProof = async () => {
          try {
            await navigator.clipboard.writeText(proof.token);
            return true;
          } catch {
            // Fallback: textarea copy
            try {
              const ta = document.createElement('textarea');
              ta.value = proof.token;
              ta.style.cssText = 'position:fixed;left:-9999px';
              document.body.appendChild(ta);
              ta.select();
              document.execCommand('copy');
              document.body.removeChild(ta);
              return true;
            } catch { return false; }
          }
        };
        // Clipboard copy deferred — user can tap toast to copy manually

        // 2. Emit custom event
        window.dispatchEvent(new CustomEvent('suiami:signed', {
          detail: { proof: proof.token, message: proof.message, signature: proof.signature, name: bare, address: ws2.address },
        }));

        // 3. POST to server and show verification result
        // 3. POST to server and show verification result
        const routeEl = document.getElementById('wk-ns-route');
        try {
          const verifyRes = await fetch('/api/suiami/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: proof.token }),
          });
          const v = await verifyRes.json() as { valid?: boolean; ownershipVerified?: boolean; nameVerified?: boolean; onChainError?: string };
          // Show result in route area
          if (v.valid) {
            _suiamiVerifyHtml = `<span class="wk-ns-route wk-suiami-verified">\u2713 verified ${esc(bare)}.sui</span>`;
            _suiamiProofToken = proof.token;
            _cacheSuiamiProof();
            // Auto-update any visible squids SUIAMI button → copyable proof
            const _updateSuiamiBtn = () => {
              document.querySelectorAll('.ski-idle-addr-suiami').forEach(btn => {
                btn.className = 'ski-idle-addr-suiami ski-idle-addr-suiami--verified';
                btn.innerHTML = '\u2713 SUIAMI';
                btn.setAttribute('title', 'Click to copy SUIAMI proof');
              });
            };
            _updateSuiamiBtn();
            // Retry after a tick in case DOM is mid-render
            setTimeout(_updateSuiamiBtn, 100);
          } else {
            const reason = v.onChainError || (!v.ownershipVerified ? 'NFT not owned by signer' : !v.nameVerified ? 'Name mismatch' : 'Verification failed');
            _suiamiVerifyHtml = `<span class="wk-ns-route wk-suiami-failed">\u2717 ${esc(reason)}</span>`;
          }
          if (routeEl) {
            nsRouteOpen = true;
            _persistRouteOpen();
            routeEl.classList.remove('wk-ns-route-wrap--hidden');
            routeEl.innerHTML = _suiamiVerifyHtml;
          }
          const _skiNet = (() => { try { return localStorage.getItem('ski:network-pref') || 'sui'; } catch { return 'sui'; } })();
          showToast(`${_skiNet}@${bare} \u2014 SUIAMI verified \u2713`);
        } catch {
          // Server verify failed but proof was signed — still valid locally
          _suiamiVerifyHtml = `<span class="wk-ns-route wk-suiami-verified">\u2713 ${esc(bare)}.sui</span>`;
          _suiamiProofToken = proof.token;
          _cacheSuiamiProof();
          const _updateBtn = () => document.querySelectorAll('.ski-idle-addr-suiami').forEach(btn => {
            btn.className = 'ski-idle-addr-suiami ski-idle-addr-suiami--verified';
            btn.innerHTML = '\u2713 SUIAMI';
            btn.setAttribute('title', 'Click to copy SUIAMI proof');
          });
          _updateBtn();
          setTimeout(_updateBtn, 100);
          const _skiNet2 = (() => { try { return localStorage.getItem('ski:network-pref') || 'sui'; } catch { return 'sui'; } })();
          showToast(`${_skiNet2}@${bare} \u2014 SUIAMI proof signed \u2713`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.toLowerCase().includes('reject')) showToast(msg);
      } finally {
        _updateSendBtnMode();
      }
      return;
    }

    // Thunder mode — signal to recipient (from main input box, not conversation reply)
    const _actionBtn = document.getElementById('wk-send-btn');
    const thunderBtn = _actionBtn?.classList.contains('wk-send-btn--thunder') || _actionBtn?.textContent?.trim() === 'Thunder';
    if (thunderBtn) {
      let recipientName = nsLabel.trim();
      // If input is empty, populate with most-thundered owned name
      if (!recipientName) {
        const top = Object.entries(_thunderCounts)
          .filter(([, c]) => c > 0)
          .sort(([, a], [, b]) => b - a)[0];
        if (top) {
          recipientName = top[0];
          nsLabel = recipientName;
          const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
          if (inp) inp.value = recipientName;
          skipNextFocusClear = true;
          _syncNftCardToInput();
          fetchAndShowNsPrice(recipientName);
        }
        if (!recipientName) return;
      }
      const ws3 = getState();
      if (!ws3.address) return;
      // Show card + reply input only (no conversation history)
      if (!_thunderConvoOpen) {
        const grid = document.querySelector('.wk-ns-owned-grid') as HTMLElement | null;
        const chip = grid?.querySelector<HTMLElement>(`.wk-ns-owned-chip[data-domain="${recipientName}"]`);
        _showNftPopover(chip || document.getElementById('ski-nft-inline')!, recipientName);
        _nftPopoverPinned = true;
        // Open convo area but clear history bubbles
        _thunderConvoOpen = true;
        const convoEl = document.getElementById('wk-thunder-convo');
        const cardEl = document.getElementById('ski-nft-inline');
        const quickBtn = document.getElementById('wk-thunder-quick');
        if (cardEl) cardEl.removeAttribute('hidden');
        if (convoEl) convoEl.removeAttribute('hidden');
        quickBtn?.classList.add('wk-thunder-quick--active');
        try { localStorage.setItem('ski:thunder-card-open', '1'); } catch {}
      }
      // Clear conversation bubbles — just show reply input
      const received = document.getElementById('wk-thunder-received');
      if (received) received.innerHTML = '';
      const replyWrap = document.getElementById('wk-thunder-reply-wrap');
      if (replyWrap?.hasAttribute('hidden')) replyWrap.removeAttribute('hidden');
      const msgInput = document.getElementById('wk-thunder-msg') as HTMLInputElement | null;
      if (msgInput) { msgInput.value = ''; msgInput.focus(); }
      return;
    }

    const ws2 = getState();
    if (!ws2.address) return;
    const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    const sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (!amountInput || !sendBtn) return;
    const amountStr = amountInput.value.trim();
    if (!amountStr || Number(amountStr) <= 0) { showToast('Enter an amount'); return; }

    // One dollar balance: pay from USDC first, then SUI, in one transaction
    const usdAmount = Number(amountStr);
    const recipientAddr = nsTargetAddress ?? nsNftOwner ?? ws2.address;
    if (!recipientAddr) { showToast('Set a recipient address first'); return; }
    if (normalizeSuiAddress(recipientAddr) === normalizeSuiAddress(ws2.address)) {
      showToast('That\u2019s your own address \u2014 type a name to send to');
      return;
    }
    if (!_balancesLive()) { showToast('Balance still loading \u2014 one moment'); return; }
    const plan = _planLiquidSend(usdAmount);
    if (!plan || !plan.length) {
      showToast(`Not enough \u2014 $${_liquidUsd().toFixed(2)} available to send`);
      return;
    }

    sendBtn.disabled = true;
    sendBtn.textContent = '\u2026';
    try {
      {
        const { buildSendMultiTx } = await import('./suins.js');
        const txBytes = await buildSendMultiTx(ws2.address, recipientAddr, plan);
        await signAndExecuteTransaction(txBytes);
        const short = recipientAddr.slice(0, 8) + '\u2026' + recipientAddr.slice(-6);
        showToast(`Sent $${amountStr} to ${short} \u2713`);
      }
      amountInput.value = '';
      pendingSendAmount = '';
      _swapQuotes = {};
      _updateSwapEstimates();
      _setMutationMs();
      if (ws2.address) try { localStorage.removeItem(`ski:balances:${ws2.address}`); } catch {}
      walletCoins = [];
      appBalanceFetched = false;
      renderSkiMenu();
      setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
      setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_LONG_MS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
    } finally {
      sendBtn.textContent = '\u2192';
      const curVal = amountInput.value.trim();
      sendBtn.disabled = !curVal || Number(curVal) <= 0;
    }
  });

  // Enable/disable send button based on amount input + fetch swap quote
  document.getElementById('wk-send-amount')?.addEventListener('input', () => {
    const sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (!sendBtn || !amountInput) return;
    // Strip non-numeric characters (allow digits and one decimal point)
    const filtered = amountInput.value.replace(/[^0-9.]/g, '').replace(/(\..*?)\./g, '$1');
    if (filtered !== amountInput.value) amountInput.value = filtered;
    const val = filtered.trim();
    pendingSendAmount = val;
    sendBtn.disabled = !val || Number(val) <= 0;
    const clearBtn = document.getElementById('wk-send-clear');
    if (clearBtn) clearBtn.style.display = val && Number(val) > 0 ? '' : 'none';
    _updateSendBtnMode();
    _checkAmountOverBalance();
    _debounceSwapQuote();
  });

  // Select all on focus so typing replaces the value
  document.getElementById('wk-send-amount')?.addEventListener('focus', (e) => {
    (e.target as HTMLInputElement).select();
  });

  // ALL button — fill with selected chip's actual balance, floored to nearest cent
  document.getElementById('wk-send-all')?.addEventListener('click', () => {
    const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (!amountInput) return;
    // All = every liquid dollar (USDC + SUI less the gas reserve)
    if (!_balancesLive() || !(suiPriceCache?.price)) { showToast('Balance still loading \u2014 one moment'); return; }
    const rawVal = _liquidUsd();
    if (rawVal <= 0) { showToast('Nothing available to send'); return; }
    // Floor to nearest cent
    const floored = Math.floor(rawVal * 100) / 100;
    pendingSendAmount = floored.toFixed(2);
    amountInput.value = pendingSendAmount;
    const sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (sendBtn) sendBtn.disabled = false;
    _updateSendBtnMode();
    _debounceSwapQuote();
  });

  // 1 button — set $1
  document.getElementById('wk-send-one')?.addEventListener('click', () => {
    const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (!amountInput) return;
    pendingSendAmount = '1.00';
    amountInput.value = '1.00';
    const sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (sendBtn) sendBtn.disabled = false;
    const clearBtn = document.getElementById('wk-send-clear');
    if (clearBtn) clearBtn.style.display = '';
    _updateSendBtnMode();
    _debounceSwapQuote();
  });

  // 0.01 button — set minimum amount
  document.getElementById('wk-send-min')?.addEventListener('click', () => {
    const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (!amountInput) return;
    pendingSendAmount = '0.01';
    amountInput.value = '0.01';
    const sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (sendBtn) sendBtn.disabled = false;
    const clearBtn = document.getElementById('wk-send-clear');
    if (clearBtn) clearBtn.style.display = '';
    _updateSendBtnMode();
    _debounceSwapQuote();
  });

  // Clear button — zero out amount
  document.getElementById('wk-send-clear')?.addEventListener('click', () => {
    const amountInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (!amountInput) return;
    _clearNsInput();
    pendingSendAmount = '';
    amountInput.value = '';
    amountInput.classList.remove('wk-send-amount--over');
    const clearBtn = document.getElementById('wk-send-clear');
    if (clearBtn) clearBtn.style.display = 'none';
    const sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (sendBtn) sendBtn.disabled = true;
    _updateSendBtnMode();
    _checkAmountOverBalance();
    _debounceSwapQuote();
    amountInput.focus();
  });

  // NS clear button — clear name input
  document.getElementById('wk-ns-clear-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    // Clear name input first
    _clearNsInput();
    // Then clear amount
    pendingSendAmount = '';
    const _ai = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (_ai) { _ai.value = ''; _ai.classList.remove('wk-send-amount--over'); }
    document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
    const _ac = document.getElementById('wk-send-clear');
    if (_ac) _ac.style.display = 'none';
    const _sb = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (_sb) _sb.disabled = true;
    const nsClearBtn = document.getElementById('wk-ns-clear-btn');
    if (nsClearBtn) nsClearBtn.style.display = 'none';
    _updateSendBtnMode();
  });

  // Custom swap output select
  _renderSwapSelect();
  _debounceSwapQuote();
  document.getElementById('wk-swap-select')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const t = e.target as HTMLElement;
    const opt = t.closest<HTMLElement>('.wk-swap-opt');
    if (opt?.dataset.key) {
      swapOutputKey = opt.dataset.key;
      _persistSwapOutput();
      _swapSelectOpen = false;
      _renderSwapSelect();
      _debounceSwapQuote();
      _updateSendBtnMode();
      return;
    }
    if (t.closest('#wk-swap-trigger') || t.closest('.wk-swap-trigger')) {
      _swapSelectOpen = !_swapSelectOpen;
      _renderSwapSelect();
    }
  });
  // Close swap/network selects when clicking outside
  document.addEventListener('click', () => {
    if (_swapSelectOpen) { _swapSelectOpen = false; _renderSwapSelect(); }
    if (_networkSelectOpen) { _networkSelectOpen = false; _renderNetworkSelect(); }
  });

  // Toggle token chips when clicking the balance row
  document.querySelector('.wk-popout-balance')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('.wk-popout-bal-toggle')) return;
    if ((e.target as HTMLElement).closest('.wk-popout-bal-icon-btn')) return;
    coinChipsOpen = !coinChipsOpen;
    _persistCoinChipsOpen();
    try { localStorage.setItem('ski:coins-open', coinChipsOpen ? '1' : '0'); } catch {}
    document.getElementById('wk-coins-collapse')?.classList.toggle('wk-qr-collapse--hidden', !coinChipsOpen);
    _updateSendBtnMode();
  });

  // Toggle address section when clicking QR code or name badge
  const _toggleAddresses = () => {
    addrSectionOpen = !addrSectionOpen;
    _persistAddrSectionOpen();
    document.getElementById('wk-bal-collapse')?.classList.toggle('wk-badge-collapse--hidden', !addrSectionOpen);
  };

  document.getElementById('wk-addr-qr')?.addEventListener('click', _toggleAddresses);

  // Toggle addresses when clicking name badge
  document.querySelector('.wk-popout-name-badge')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('.wk-popout-name-link, .wk-popout-name-x')) return;
    e.preventDefault();
    _toggleAddresses();
  });

  // ─── Address QR code — network-aware ────────────────────────────────
  const addrQrSlot = document.getElementById('wk-addr-qr');
  if (addrQrSlot && ws.address) {
    const hasBtc = _netView() === 'btc' && !!app.btcAddress;
    const hasSol = _netView() === 'sol' && !!app.solAddress;
    const qrAddr = hasBtc ? app.btcAddress : hasSol ? app.solAddress : ws.address;
    const qrMode: 'sui' | 'usd' | 'bw' | 'btc' | 'sol' = hasBtc ? 'btc' : hasSol ? 'sol' : balView;
    _getAddrQrSvg(qrAddr, qrMode).then(svg => {
      if (document.getElementById('wk-addr-qr')) addrQrSlot.innerHTML = svg;
    }).catch(() => {});
  }

  // ─── Chain QR under the address (follows the network selector) ─────
  {
    const chainQr = document.getElementById('wk-dd-chain-qr') as HTMLElement | null;
    const qAddr = chainQr?.dataset.qrAddr || '';
    const qMode = (chainQr?.dataset.qrMode || 'sui') as 'sui' | 'usd' | 'btc' | 'sol' | 'eth';
    if (chainQr && qAddr) {
      // Dark field, chain-colored modules (matches the menu's dark theme)
      _getAddrQrSvg(qAddr, qMode, '#070b18').then(svg => {
        if (document.getElementById('wk-dd-chain-qr') === chainQr) chainQr.innerHTML = svg;
      }).catch(() => {});
      // Tap the QR to reveal / hide the hex address below it
      chainQr.addEventListener('click', (e) => {
        e.stopPropagation();
        _chainAddrShown = !_chainAddrShown;
        document.getElementById('wk-dd-chain-addr-row')?.classList.toggle('wk-dd-address-row--hidden', !_chainAddrShown);
        chainQr.title = `Tap to ${_chainAddrShown ? 'hide' : 'show'} the address`;
      });
    }
  }

  // ─── NS domain row bindings ─────────────────────────────────────────
  _loadRosterQr(); // populate QR from initial _nsOwnedListHtml render
  _attachOwnedGridWheel();
  _attachNftPopoverListeners();
  _restoreRosterScroll();
  _restoreConversation();
  const nsInput = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
  nsInput?.addEventListener('click', (e) => e.stopPropagation());
  function _togglePasteBtn() {}
  nsInput?.addEventListener('focus', (e) => {
    e.stopPropagation();
    if (skipNextFocusClear) { skipNextFocusClear = false; return; }
    nsInput.value = '';
    nsInput.placeholder = 'name';
    nsLabel = '';
    nsAvail = null;
    nsTargetAddress = null;
    nsNftOwner = null;
    nsPriceUsd = null;
    nsPriceFetchFor = '';
    _suiamiVerifyHtml = '';
    _suiamiProofToken = '';
    try { localStorage.removeItem('ski:suiami-html'); localStorage.removeItem('ski:suiami-token'); } catch {}
    // Clear amount
    pendingSendAmount = '';
    const _ai = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (_ai) { _ai.value = ''; _ai.classList.remove('wk-send-amount--over'); }
    document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
    const _ac = document.getElementById('wk-send-clear');
    if (_ac) _ac.style.display = 'none';
    const _sb = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (_sb) _sb.disabled = true;
    _patchNsStatus();
    _patchNsPrice();
    _patchNsRoute();
    _togglePasteBtn();
  });
  nsInput?.addEventListener('paste', (e) => {
    const pasted = e.clipboardData?.getData('text')?.trim();
    if (pasted && /^0x[0-9a-fA-F]{20,64}$/.test(pasted)) {
      e.preventDefault();
      nsTargetAddress = pasted;
      // Show full hex in the input with black diamond, no .sui/price/arrow
      nsLabel = pasted;
      nsInput.value = pasted;
      nsAvail = null;
      nsPriceUsd = null;
      nsPriceFetchFor = '';
      try { localStorage.setItem('ski:ns-label', ''); } catch {}
      _patchNsRoute();
      _patchNsStatus();
      _patchNsPrice();
      // Hide .sui and price chip for hex display
      const dotSui = document.querySelector('.wk-ns-dot-sui') as HTMLElement | null;
      const priceChip = document.getElementById('wk-ns-price-chip');
      const regBtn = document.getElementById('wk-dd-ns-register') as HTMLElement | null;
      const sendBtnNs = document.getElementById('wk-send-btn') as HTMLElement | null;
      if (dotSui) dotSui.style.display = 'none';
      if (priceChip) priceChip.style.display = 'none';
      if (regBtn) regBtn.style.display = 'none';
      if (sendBtnNs) sendBtnNs.style.display = '';
      // Reverse-resolve — if found, replace hex with the SuiNS name
      lookupSuiNS(pasted).then((name: string | null) => {
        if (name) {
          const bare = name.replace(/\.sui$/, '');
          nsLabel = bare;
          try { localStorage.setItem('ski:ns-label', bare); } catch {}
          const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
          if (inp) inp.value = bare;
          // Restore .sui, price, arrow — _patchNsStatus will handle button visibility
          if (dotSui) dotSui.style.display = '';
          if (priceChip) priceChip.style.display = '';
          fetchAndShowNsPrice(bare);
        }
      });
    }
  });
  nsInput?.addEventListener('blur', () => {
    const val = nsInput.value.trim().toLowerCase().replace(/\.sui$/, '');
    // Don't clear hex addresses — they're valid targets shown in the input
    if (/^0x[0-9a-f]{20,64}$/i.test(val)) return;
    if (val && !isValidNsLabel(val)) {
      nsInput.value = '';
      nsLabel = '';
      nsAvail = null;
      nsTargetAddress = null;
      nsNftOwner = null;
      nsPriceUsd = null;
      nsPriceFetchFor = '';
      try { localStorage.setItem('ski:ns-label', ''); } catch {}
      _patchNsPrice();
      _patchNsStatus();
      // Restore hidden elements — _patchNsStatus handles register/send button visibility
      const dotSui = document.querySelector('.wk-ns-dot-sui') as HTMLElement | null;
      const priceChip = document.getElementById('wk-ns-price-chip');
      if (dotSui) dotSui.style.display = '';
      if (priceChip) priceChip.style.display = '';
    }
  });
  nsInput?.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      const regBtn = document.getElementById('wk-dd-ns-register') as HTMLElement | null;
      if (regBtn && regBtn.style.display !== 'none') {
        regBtn.click();
      } else {
        document.getElementById('wk-send-btn')?.click();
      }
    }
  });
  // Enter in conversation reply input or inline ⚡ button → send signal
  const _thunderSendFromConvo = async () => {
    const msgInput = document.getElementById('wk-thunder-msg') as HTMLInputElement | null;
    const msg = msgInput?.value.trim();
    if (!msg) return;
    // Determine recipient: card domain (for replies to owned names) or input box (for new conversations)
    const cardDomain = document.getElementById('ski-nft-inline')?.dataset.domain?.toLowerCase();
    const recipientName = cardDomain || nsLabel.trim().replace(/\.sui$/, '').toLowerCase();
    if (!recipientName) return;
    const ws = getState();
    if (!ws.address) return;
    const sendBtn = document.getElementById('wk-thunder-send') as HTMLButtonElement | null;
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '\u2026'; }
    try {
      const { sendThunder, lookupRecipientAddressCached, makeThunderGroupId } = await import('./client/thunder.js');
      const senderName = app.suinsName || '';
      const _logName = senderName || ws.address;
      let _txOk = false;
      try {
        const _recipAddr = await lookupRecipientAddressCached(recipientName);
        if (!_recipAddr) throw new Error(`Couldn't resolve ${recipientName}.sui to an address`);
        const groupUuid = makeThunderGroupId(ws.address, _recipAddr);
        await sendThunder({
          groupRef: { uuid: groupUuid },
          text: msg,
        });
        _txOk = true;
      } catch (txErr) {
        throw txErr;
      }
      if (_txOk) {
        showToast(`\u26a1 Thunder to ${recipientName} sent`);
        if (msgInput) msgInput.value = '';
        _thunderConvoTarget = '';
        _renderConversation(recipientName);
        _syncNftCardToInput();
        // Auto-add recipient as wishlist chip if not in roster
        _addThunderContact(recipientName);
        // Auto-add @mentioned names as contacts
        const mentions = msg.match(/@([a-z0-9-]{3,63})(?:\.sui)?/gi);
        if (mentions) {
          for (const m of mentions) {
            const bare = m.slice(1).replace(/\.sui$/i, '').toLowerCase();
            if (bare) _addThunderContact(bare);
          }
        }
        // Refocus reply input for next message
        if (msgInput) msgInput.focus();
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Thunder failed';
      if (!errMsg.toLowerCase().includes('reject')) showToast(errMsg);
    } finally {
      if (sendBtn) { sendBtn.textContent = '\u26a1'; sendBtn.disabled = false; }
    }
  };
  document.getElementById('wk-thunder-msg')?.addEventListener('keydown', (e) => {
    // Backspace on @name tag — delete the whole name at once, leave just @
    if (e.key === 'Backspace') {
      const inp = e.target as HTMLInputElement;
      const val = inp.value;
      const pos = inp.selectionStart ?? val.length;
      const before = val.slice(0, pos);
      const tagMatch = before.match(/@([a-z0-9-]{1,63})(\s?)$/i);
      if (tagMatch) {
        e.preventDefault();
        const tagStart = pos - tagMatch[0].length;
        inp.value = val.slice(0, tagStart + 1) + val.slice(pos);
        inp.setSelectionRange(tagStart + 1, tagStart + 1);
        return;
      }
    }
    if (e.key === 'Enter') { e.preventDefault(); _thunderSendFromConvo(); }
  });
  document.getElementById('wk-thunder-send')?.addEventListener('click', (e) => {
    e.stopPropagation();
    _thunderSendFromConvo();
  });

  nsInput?.addEventListener('input', (e) => {
    _togglePasteBtn();
    const val = (e.target as HTMLInputElement).value.trim().toLowerCase();

    // Detect Sui hex address typed/pasted into the name input
    if (/^0x[0-9a-f]+$/i.test(val)) {
      // Full 66-char Sui address — set as target, switch to SEND mode
      if (val.length === 66 && /^0x[0-9a-f]{64}$/i.test(val)) {
        nsTargetAddress = val;
        nsLabel = val;
        nsAvail = null;
        nsPriceUsd = null;
        nsPriceFetchFor = '';
        try { localStorage.setItem('ski:ns-label', ''); } catch {}
        _patchNsRoute();
        _patchNsStatus();
        _patchNsPrice();
        // Hide .sui and price chip for hex display
        const dotSui = document.querySelector('.wk-ns-dot-sui') as HTMLElement | null;
        const priceChip = document.getElementById('wk-ns-price-chip');
        const regBtn = document.getElementById('wk-dd-ns-register') as HTMLElement | null;
        const sendBtnNs = document.getElementById('wk-send-btn') as HTMLElement | null;
        if (dotSui) dotSui.style.display = 'none';
        if (priceChip) priceChip.style.display = 'none';
        if (regBtn) regBtn.style.display = 'none';
        if (sendBtnNs) sendBtnNs.style.display = '';
        // Reverse-resolve — if found, replace hex with the SuiNS name
        const _hexVal = val;
        lookupSuiNS(_hexVal).then((name: string | null) => {
          if (name && nsLabel === _hexVal) {
            const bare = name.replace(/\.sui$/, '');
            nsLabel = bare;
            try { localStorage.setItem('ski:ns-label', bare); } catch {}
            const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
            if (inp) inp.value = bare;
            if (dotSui) dotSui.style.display = '';
            if (priceChip) priceChip.style.display = '';
            fetchAndShowNsPrice(bare);
          }
        });
      }
      // Partial hex (< 66 chars) — skip, let paste handler or further typing complete it
      return;
    }

    nsLabel = val;
    const nsClearBtn = document.getElementById('wk-ns-clear-btn');
    if (nsClearBtn) nsClearBtn.style.display = val ? '' : 'none';
    if (nsSubnameParent) {
      // Subname mode — no price fetch, just update register button title
      const parentBare = nsSubnameParent.name.replace(/\.sui$/, '');
      const btn = document.getElementById('wk-dd-ns-register') as HTMLButtonElement | null;
      if (btn) btn.title = val ? `Create ${val}.${parentBare}.sui` : 'Create subname';
      return;
    }
    const validLabel = isValidNsLabel(val);
    // Don't save partial typing to localStorage — wait for debounced resolution
    // try { if (validLabel) localStorage.setItem('ski:ns-label', val); } catch {}
    // Clear all price/availability state on name change
    // Don't show optimistic price if the name is in our owned roster
    const _inRoster = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === val);
    nsPriceUsd = (validLabel && val.length >= 5 && ns5CharPriceUsd != null && !_inRoster) ? ns5CharPriceUsd : null;
    nsAvail = _inRoster ? 'owned' : null;
    nsGraceEndMs = 0;
    nsTargetAddress = null;
    pendingSendAmount = '';
    const _amtInput = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (_amtInput) { _amtInput.value = ''; _amtInput.classList.remove('wk-send-amount--over'); }
    document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
    const _amtClear = document.getElementById('wk-send-clear');
    if (_amtClear) _amtClear.style.display = 'none';
    const _sendBtn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
    if (_sendBtn) _sendBtn.disabled = true;
    nsNftOwner = null;
    nsLastDigest = '';
    nsKioskListing = null; nsTradeportListing = null;
    _patchNsPrice();
    _patchNsStatus();
    _patchNsRoute();
    _patchNsOwnedList();
    _syncNftCardToInput();
    const btn = document.getElementById('wk-dd-ns-register') as HTMLButtonElement | null;
    if (btn) btn.title = !validLabel && val ? 'Invalid SuiNS name' : val ? `Mint ${val}.sui` : 'Mint .sui';
    if (nsPriceDebounce) clearTimeout(nsPriceDebounce);
    if (validLabel) nsPriceDebounce = setTimeout(() => fetchAndShowNsPrice(val), NS_LOOKUP_DEBOUNCE_MS);
  });

  // Periodic validity recheck for the active label
  if (_nsValidityInterval) clearInterval(_nsValidityInterval);
  _nsValidityInterval = setInterval(() => {
    const label = nsLabel.trim().toLowerCase();
    if (label && isValidNsLabel(label) && !nsSubnameParent) {
      fetchAndShowNsPrice(label);
    }
  }, NS_LOOKUP_POLL_MS);

  // Toggle roster visibility when clicking domain-row outside the input/buttons
  document.querySelector('.wk-dd-ns-domain-row')?.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    // Don't toggle if the user clicked the input, register button, pin button, or price chip
    if (t.closest('#wk-ns-label-input') || t.closest('#wk-dd-ns-register') || t.closest('#wk-ns-pin-btn') || t.closest('#wk-ns-price-chip') || t.closest('#wk-send-btn')) return;
    _toggleRoster();
  });

  document.getElementById('wk-ns-route')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const target = e.target as HTMLElement;
    if (target.id === 'wk-ns-digest-link') {
      return;
    }
    // Roster show/hide for the displayed address (theirs or yours)
    const peekBtn = target.closest<HTMLElement>('#wk-ns-roster-peek-btn');
    if (peekBtn) {
      const addr = peekBtn.dataset.peekAddr || '';
      if (addr) _toggleRosterView(addr, nsLabel.trim().toLowerCase().replace(/\.sui$/, ''));
      return;
    }
    // Target address text — click to copy
    if (target.closest('.wk-ns-target-addr')) {
      const addr = nsTargetAddress ?? nsNftOwner ?? getState().address;
      if (addr) {
        navigator.clipboard.writeText(addr).catch(() => {});
        const addrEl = target.closest('.wk-ns-target-row')?.querySelector('.wk-ns-target-addr') as HTMLElement | null;
        if (addrEl) {
          const orig = addrEl.textContent;
          addrEl.textContent = 'Copied! \u2713';
          setTimeout(() => { if (addrEl) addrEl.textContent = orig; }, 1500);
        }
      }
      return;
    }
    // Target icon — click to toggle roster
    if (target.closest('#wk-ns-target-edit-btn') || target.closest('.wk-ns-target-icon')) {
      _toggleRoster();
      return;
    }
    // Grace date span — click to toggle roster
    if (target.closest('.wk-ns-target-grace')) {
      _toggleRoster();
      return;
    }
    // Dim target row — click to toggle roster (names list) instead of copy
    const dimRow = target.closest<HTMLElement>('.wk-ns-target-row--dim');
    if (dimRow) {
      _toggleRoster();
      return;
    }
    // Whole target row — click to copy address
    const copyRow = target.closest<HTMLElement>('[data-copy-target]');
    if (copyRow?.dataset.copyTarget) {
      const addr = copyRow.dataset.copyTarget;
      navigator.clipboard.writeText(addr).catch(() => {});
      const addrSpan = copyRow.querySelector('.wk-ns-target-addr');
      if (addrSpan) {
        const orig = addrSpan.textContent || '';
        addrSpan.textContent = 'Copied \u2713';
        copyRow.classList.add('wk-ns-target-row--copied');
        setTimeout(() => { addrSpan.textContent = orig; copyRow.classList.remove('wk-ns-target-row--copied'); }, 1800);
      }
    }
    // Transfer button — open recipient input
    if (target.id === 'wk-ns-transfer-btn') {
      e.stopPropagation();
      nsTransferInputOpen = true;
      nsTransferRecipient = '';
      _patchNsRoute();
      setTimeout(() => {
        const inp = document.getElementById('wk-ns-transfer-input') as HTMLInputElement | null;
        if (inp) inp.focus();
      }, 50);
      return;
    }
    // Transfer cancel
    if (target.id === 'wk-ns-transfer-cancel') {
      e.stopPropagation();
      nsTransferInputOpen = false;
      nsTransferRecipient = '';
      _patchNsRoute();
      return;
    }
    // Set target address button
    if (target.id === 'wk-ns-set-target-btn') {
      e.stopPropagation();
      nsShowTargetInput = true;
      nsNewTargetAddr = '';
      _patchNsRoute();
      setTimeout(() => {
        const inp = document.getElementById('wk-ns-set-target-input') as HTMLInputElement | null;
        if (inp) inp.focus();
      }, 50);
      return;
    }
    // Set target cancel
    if (target.id === 'wk-ns-set-target-cancel') {
      e.stopPropagation();
      nsShowTargetInput = false;
      nsNewTargetAddr = '';
      _patchNsRoute();
      return;
    }
    // Set target submit
    if (target.id === 'wk-ns-set-target-submit') {
      e.stopPropagation();
      const addr = nsNewTargetAddr.trim();
      if (!addr || (!addr.startsWith('0x') && !addr.includes('.sui'))) { showToast('Invalid address'); return; }
      const ws2 = getState();
      if (!ws2.address) return;
      const label = nsLabel.trim();
      if (!label) return;
      const btn = target as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = '\u2026';
      (async () => {
        try {
          const resolvedAddr = addr.includes('.sui') ? await resolveNameToAddress(addr.replace(/\.sui$/, '')) : addr;
          if (!resolvedAddr) { showToast('Could not resolve address'); btn.disabled = false; btn.textContent = '\u2713'; return; }
          // Guard: kiosked NFTs can't be mutated directly — the PTB
          // would fail at execution. Tell the user to delist first.
          const _domainFull = `${label}.sui`;
          const _kiosked = nsOwnedDomains.find(d => d.name === _domainFull && d.kind === 'nft' && d.inKiosk);
          if (_kiosked) {
            showToast(`${_domainFull} is listed in a kiosk — delist first`);
            btn.disabled = false;
            btn.textContent = '\u2713';
            return;
          }
          const txBytes = await buildSetTargetAddressTx(ws2.address, _domainFull, resolvedAddr, nsRealOwnerAddr || undefined);
          await signAndExecuteTransaction(txBytes);
          nsTargetAddress = resolvedAddr;
          nsShowTargetInput = false;
          nsNewTargetAddr = '';
          _patchNsRoute();
          showToast(`Target set to ${resolvedAddr.slice(0, 8)}\u2026`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (!msg.toLowerCase().includes('reject')) showToast(msg || 'Failed');
          btn.disabled = false;
          btn.textContent = '\u2713';
        }
      })();
      return;
    }
    // Target cancel
    if (target.id === 'wk-ns-target-cancel') {
      nsShowTargetInput = false;
      nsNewTargetAddr = '';
      nsTransferInputOpen = false;
      nsTransferRecipient = '';
      _patchNsRoute();
    }
    // Unpin subname mode
    if (target.id === 'wk-ns-unpin-btn') {
      const parentBare = nsSubnameParent?.name.replace(/\.sui$/, '') ?? '';
      nsSubnameParent = null;
      nsLabel = parentBare;
      nsAvail = null;
      nsPriceUsd = null;
      nsPriceFetchFor = '';
      nsLastDigest = '';
      renderSkiMenu();
      if (parentBare) fetchAndShowNsPrice(parentBare);
    }
  });

  // Target-address submit (inside route area)
  document.getElementById('wk-ns-route')?.addEventListener('input', (e) => {
    const target = e.target as HTMLElement;
    if (target.id === 'wk-ns-target-input') {
      nsNewTargetAddr = (target as HTMLInputElement).value.trim();
    }
    if (target.id === 'wk-ns-transfer-input') {
      nsTransferRecipient = (target as HTMLInputElement).value.trim();
    }
    if (target.id === 'wk-ns-set-target-input') {
      nsNewTargetAddr = (target as HTMLInputElement).value.trim();
    }
  });
  document.getElementById('wk-ns-route')?.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement;
    if (target.id === 'wk-ns-set-target-input' && (e as KeyboardEvent).key === 'Enter') {
      e.preventDefault();
      document.getElementById('wk-ns-set-target-submit')?.click();
    }
    if (target.id === 'wk-ns-set-target-input' && (e as KeyboardEvent).key === 'Escape') {
      nsShowTargetInput = false;
      nsNewTargetAddr = '';
      _patchNsRoute();
    }
    if (target.id === 'wk-ns-target-input' && (e as KeyboardEvent).key === 'Enter') {
      e.preventDefault();
      document.getElementById('wk-ns-target-submit')?.click();
    }
    if (target.id === 'wk-ns-target-input' && (e as KeyboardEvent).key === 'Escape') {
      nsShowTargetInput = false;
      nsNewTargetAddr = '';
      nsTransferInputOpen = false;
      nsTransferRecipient = '';
      _patchNsRoute();
    }
    if (target.id === 'wk-ns-transfer-input' && (e as KeyboardEvent).key === 'Enter') {
      e.preventDefault();
      document.getElementById('wk-ns-transfer-submit')?.click();
    }
    if (target.id === 'wk-ns-transfer-input' && (e as KeyboardEvent).key === 'Escape') {
      nsTransferInputOpen = false;
      nsTransferRecipient = '';
      _patchNsRoute();
    }
  });
  // Target-submit uses click delegation on route area (button is created dynamically by _patchNsRoute)
  let _targetSubmitBusy = false;
  document.getElementById('wk-ns-route')?.addEventListener('click', async (ev) => {
    const t = ev.target as HTMLElement;
    if (t.id !== 'wk-ns-target-submit') return;
    ev.stopPropagation();
    if (_targetSubmitBusy) return;
    const ws2 = getState();
    if (!ws2.address) return;
    let addr = nsNewTargetAddr.trim();
    if (!addr) return;
    const submitBtn = document.getElementById('wk-ns-target-submit') as HTMLButtonElement | null;
    _targetSubmitBusy = true;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '\u2026'; }
    try {
      // Resolve SuiNS name to address if input isn't a hex address
      if (!/^0x[0-9a-fA-F]{1,64}$/.test(addr)) {
        const namePart = addr.replace(/\.sui$/i, '').toLowerCase();
        if (namePart.length < 3 || !/^[a-z0-9-]+$/.test(namePart)) {
          showToast('Enter a valid Sui address (0x…) or SuiNS name');
          return;
        }
        const resolved = await resolveSuiNSName(namePart);
        if (!resolved) {
          showToast(`${namePart}.sui doesn't resolve to an address`);
          return;
        }
        addr = resolved;
      }

      const label = nsLabel.trim();
      const isOwnedDomain = label && nsAvail === 'owned';

      // If editing an owned domain's target, submit on-chain tx
      if (isOwnedDomain) {
        const domain = label.endsWith('.sui') ? label : `${label}.sui`;
        const txBytes = await buildSetTargetAddressTx(ws2.address, domain, addr, nsRealOwnerAddr || undefined);
        await signAndExecuteTransaction(txBytes);
        showToast(`Target set to ${addr.slice(0, 6)}\u2026${addr.slice(-4)} \u2713`);
      }

      // Update target address state
      nsTargetAddress = addr;
      nsShowTargetInput = false;
      nsNewTargetAddr = '';
      nsTransferInputOpen = false;
      nsTransferRecipient = '';
      _patchNsRoute();
      _patchNsStatus();

      // Reverse-resolve the address to find its primary SuiNS name
      if (addr.toLowerCase() !== ws2.address.toLowerCase()) {
        lookupSuiNS(addr).then((name: string | null) => {
          if (name) {
            const bare = name.replace(/\.sui$/, '');
            nsLabel = bare;
            try { localStorage.setItem('ski:ns-label', bare); } catch {}
            const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
            if (inp) inp.value = bare;
            // Trigger availability check for the resolved name
            fetchAndShowNsPrice(bare);
          }
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed';
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
    } finally {
      _targetSubmitBusy = false;
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = '\u2192'; }
    }
  });

  // Transfer-submit uses click delegation (button is created dynamically by _patchNsRoute)
  let _transferSubmitBusy = false;
  document.getElementById('wk-ns-route')?.addEventListener('click', async (ev) => {
    const t = ev.target as HTMLElement;
    if (t.id !== 'wk-ns-transfer-submit') return;
    ev.stopPropagation();
    if (_transferSubmitBusy) return;
    const ws2 = getState();
    if (!ws2.address) return;
    let addr = nsTransferRecipient.trim();
    if (!addr) { showToast('Enter a recipient address or name'); return; }
    const submitBtn = document.getElementById('wk-ns-transfer-submit') as HTMLButtonElement | null;
    _transferSubmitBusy = true;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '\u2026'; }
    try {
      // Resolve SuiNS name to address if input isn't a hex address
      if (!/^0x[0-9a-fA-F]{64}$/.test(addr)) {
        const namePart = addr.replace(/\.sui$/i, '').toLowerCase();
        if (namePart.length < 3 || !/^[a-z0-9-]+$/.test(namePart)) {
          showToast('Enter a valid Sui address (0x\u2026) or SuiNS name');
          return;
        }
        const resolved = await resolveSuiNSName(namePart);
        if (!resolved) {
          showToast(`${namePart}.sui doesn't resolve to an address`);
          return;
        }
        addr = resolved;
      }

      const label = nsLabel.trim();
      const domain = label.endsWith('.sui') ? label : `${label}.sui`;
      const { tx: transferTx } = await buildTransferNftTx(ws2.address, domain, addr);
      await signAndExecuteTransaction(transferTx);

      const short = addr.slice(0, 6) + '\u2026' + addr.slice(-4);
      showToast(`Transferred ${domain} to ${short} \u2713`);

      // Clean up state
      nsTransferInputOpen = false;
      nsTransferRecipient = '';
      nsOwnedFetchedFor = ''; // force re-fetch owned domains
      nsOwnedDomains = nsOwnedDomains.filter(d => d.name !== domain);
      _cacheOwnedDomains(ws2.address, nsOwnedDomains);
      nsAvail = null;
      nsTargetAddress = null;
      nsNftOwner = null;
      _patchNsRoute();
      _patchNsStatus();
      _patchNsOwnedList();

      // Background refresh
      fetchOwnedDomains(ws2.address).then(domains => {
        nsOwnedDomains = domains;
        nsOwnedFetchedFor = ws2.address;
        _cacheOwnedDomains(ws2.address, domains);
        _patchNsOwnedList();
      }).catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Transfer failed';
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
    } finally {
      _transferSubmitBusy = false;
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = '\u2192'; }
    }
  });

  // Pin button — enter subname mode
  document.getElementById('wk-ns-pin-btn')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const ws2 = getState();
    if (!ws2.address) return;
    const label = nsLabel.trim();
    const pinBtn = document.getElementById('wk-ns-pin-btn');

    // Double-click on an owned name → subname flow (single click just toggles)
    if (label && (e as MouseEvent).detail >= 2) {
      if (pinBtn) pinBtn.style.opacity = '0.4';
      try {
        const domain = label.endsWith('.sui') ? label : `${label}.sui`;
        const owned = await fetchOwnedDomains(nsRealOwnerAddr || ws2.address);
        const found = owned.find(d => d.name === domain && d.kind === 'nft');
        if (!found) { showToast(`No NFT found for ${domain}`); return; }
        nsSubnameParent = found;
        nsLabel = '';
        nsPriceUsd = null;
        nsAvail = null;
        nsGraceEndMs = 0;
        nsPriceFetchFor = '';
        nsLastDigest = '';
        renderSkiMenu();
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed';
        showToast(msg);
      } finally {
        if (pinBtn) pinBtn.style.opacity = '';
      }
      return;
    }

    // Single click → show / hide the target address row
    nsRouteOpen = !nsRouteOpen;
    if (pinBtn) {
      pinBtn.textContent = nsRouteOpen ? '\u25b4' : '\u25be';
      pinBtn.title = nsRouteOpen ? 'Hide target address (double-click an owned name for subnames)' : 'Show target address';
      pinBtn.classList.toggle('wk-ns-pin-btn--open', nsRouteOpen);
    }
    if (nsRouteOpen) _patchNsRoute();
    document.getElementById('wk-ns-route')?.classList.toggle('wk-ns-route-wrap--hidden', !nsRouteOpen);
  });

  document.getElementById('wk-ns-status')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const ws2 = getState();
    if (!ws2.address) return;
    const label = nsLabel.trim();

    // Green circle (available) → toggle target address row
    if (nsAvail === 'available' && label) return; // target row is the ▾ arrow's job

    // For non-owned, non-self-target names: toggle target address row
    const isSelfTarget = !!nsTargetAddress && nsTargetAddress.toLowerCase() === ws2.address.toLowerCase();
    if (!isSelfTarget && nsAvail !== 'owned') return; // target row is the ▾ arrow's job
    if (!label) return;
    const domain = label.endsWith('.sui') ? label : `${label}.sui`;
    const icon = document.getElementById('wk-ns-status');
    if (icon) icon.style.opacity = '0.4';
    try {
      if (icon) icon.style.opacity = '0.1';
      const { bytes: setDefaultBytes } = await buildSetDefaultNsTx(ws2.address, domain);
      const result = await signAndExecuteTransaction(setDefaultBytes);
      // Verify the tx actually landed
      if (!result.digest) throw new Error('Transaction returned no digest');
      const eff = result.effects as Record<string, unknown> | undefined;
      const st = eff?.status as { status?: string; error?: string } | undefined;
      if (st?.status === 'failure') throw new Error(st.error || 'Transaction failed on-chain');
      app.suinsName = domain;
      suinsCache[ws2.address] = domain;
      try { localStorage.setItem(`ski:suins:${ws2.address}`, domain); } catch {}
      nsLastDigest = '';
      updateSkiDot('blue-square', domain);
      renderWidget();
      renderSkiBtn();
      renderSkiMenu();
      updateFavicon('blue-square');
      showToast(`${domain} set as primary \u2713 (${result.digest.slice(0, 8)})`);
      // Notify idle overlay to update card with new primary + trigger resize
      window.dispatchEvent(new CustomEvent('ski:primary-changed', { detail: { name: domain } }));
      window.dispatchEvent(new Event('resize'));
      void _autoPlugPasskiEthForPrimary(domain, ws2.address);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed';
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
    } finally {
      if (icon) icon.style.opacity = '';
    }
  });

  function parseNsError(raw: string): { display: string; full: string } {
    const lower = raw.toLowerCase();

    // Compute the REAL required amount from the current state. If
    // there's an active marketplace listing, the user is buying, not
    // registering, and the required amount is the listing price +
    // Tradeport's 3% fee. Otherwise it is the SuiNS
    // registration price.
    const listing = nsTradeportListing || nsKioskListing;
    const op = listing ? 'purchase' : 'registration';
    let requiredUsd = nsPriceUsd ?? standardNamePriceUsd(nsLabel);
    if (listing) {
      try {
        const suiAmt = Number(BigInt(listing.priceMist)) / 1e9;
        const fee = listing.source === 'tradeport' ? suiAmt * 0.03 : 0;
        const totalSui = suiAmt + fee;
        if (suiPriceCache?.price) requiredUsd = totalSui * suiPriceCache.price;
      } catch { /* keep the registration price */ }
    }
    const requiredStr = `~$${requiredUsd.toFixed(2)}`;

    const isInsufficientBalance =
      lower.includes('insufficientcoinbalance') ||
      lower.includes('insufficient coin balance') ||
      lower.includes('insufficient_coin_balance');

    if (isInsufficientBalance) {
      return {
        display:
          `Insufficient balance — not enough funds to complete the ${op}.\n\n` +
          `You need SUI for gas fees plus ${requiredStr} worth of:\n` +
          '  \u2022 USDC\n' +
          '  \u2022 SUI (swapped via DeepBook)\n\n' +
          'Add funds to your wallet and try again.',
        full: raw,
      };
    }

    if (lower.includes('transaction resolution failed')) {
      const inner = raw.replace(/transaction resolution failed[:\s]*/i, '').trim();
      if (inner.toLowerCase().includes('insufficient')) {
        return {
          display:
            `Insufficient balance — the wallet could not resolve enough funds for the ${op}.\n\n` +
            `Make sure you have SUI for gas plus enough NS, USDC, or SUI (${requiredStr}) for the domain.\n\n` +
            `Detail: ${inner}`,
          full: raw,
        };
      }
      return {
        display:
          `Transaction failed during preparation: ${inner}\n\n` +
          'This may be a temporary network issue. Verify your wallet has sufficient SUI, USDC, or NS and try again.',
        full: raw,
      };
    }

    if (lower.includes('insufficientgas') || lower.includes('insufficient gas')) {
      const splashAuth = getSponsorState().auth;
      const splashActive = !!(splashAuth && new Date(splashAuth.expiresAt).getTime() > Date.now());
      const splashTip = splashActive ? '' : '\n\nTip: Activate Splash (below) for free gas sponsorship.';
      return {
        display: `Insufficient gas \u2014 not enough SUI to pay transaction fees. Add SUI to your wallet and try again.${splashTip}`,
        full: raw,
      };
    }

    if (lower.includes('objectnotfound') || lower.includes('object not found')) {
      return {
        display:
          'A required on-chain object was not found. The domain may already be registered, or there was a network issue. Refresh and try again.',
        full: raw,
      };
    }

    if (lower.includes('moveabort') || lower.includes('move_abort')) {
      return {
        display:
          `The SuiNS contract rejected this registration.\n\nThe domain may already be registered or the payment amount was incorrect.\n\nDetail: ${raw}`,
        full: raw,
      };
    }

    return { display: raw, full: raw };
  }

  document.getElementById('wk-dd-ns-register')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = document.getElementById('wk-dd-ns-register') as HTMLButtonElement | null;
    const ws2 = getState();
    if (!ws2.address) { showToast('Connect a wallet first'); return; }
    const label = nsLabel.trim();
    if (!label) { showToast(nsSubnameParent ? 'Enter a subname label' : 'Enter a domain label'); return; }

    // ── Subname mode: create leaf subname ──
    if (nsSubnameParent) {
      const parentBare = nsSubnameParent.name.replace(/\.sui$/, '');
      const fullName = `${label}.${parentBare}.sui`;
      if (btn) { btn.disabled = true; btn.textContent = '\u2026'; }
      try {
        // Resolve who the parent domain points to — crown fee always goes to them
        const parentTarget = await resolveNameToAddress(`${parentBare}.sui`);
        const feeRecipient = parentTarget ?? ws2.address;
        const tx = await buildSubnameTxBytes(ws2.address, nsSubnameParent, label, ws2.address, 'leaf', feeRecipient);
        if (btn) btn.textContent = '\u270f';
        await signAndExecuteTransaction(tx);
        showToast(`${fullName} created \u2713`);
        // Clear input for another subname
        nsLabel = '';
        const input = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
        if (input) input.value = '';
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed';
        if (!msg.toLowerCase().includes('reject')) showToast(msg);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '\u2192'; }
      }
      return;
    }

    // ── Marketplace purchase (kiosk or Tradeport) ──
    if (_nsListing()) {
      if (btn) { btn.disabled = true; btn.textContent = '\u2026'; }
      try {
        const listing = _nsListing()!;
        const priceMist = BigInt(listing.priceMist);
        const feeMist = listing.source === 'tradeport' ? priceMist * 300n / 10000n : 0n;
        const totalSuiMist = priceMist + feeMist;

        // Check if we need to swap from selected balance to SUI first
        const inCoinType = _getSwapInCoinType();
        const SUI_COIN_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
        if (inCoinType !== SUI_COIN_TYPE) {
          // Swap selected token → SUI (enough to cover purchase + gas buffer)
          const gasBuf = 50_000_000n; // 0.05 SUI gas buffer
          const swapAmount = totalSuiMist + gasBuf;
          // Convert SUI amount needed to input token amount via price
          const suiP = suiPriceCache?.price ?? 0;
          if (suiP <= 0) throw new Error('SUI price unavailable — cannot estimate swap');
          const suiNeeded = Number(swapAmount) / 1e9;
          const inputDecimals = spendDecimals(inCoinType);
          let inputAmount: bigint;
          const USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
          if (inCoinType === USDC_TYPE) {
            // USDC → SUI: use SUI price directly
            inputAmount = BigInt(Math.ceil(suiNeeded * suiP * 1.02 * (10 ** inputDecimals)));
          } else {
            // Other token → SUI: use token price
            const sym = selectedCoinSymbol ?? '';
            const tp = getTokenPrice(sym);
            if (!tp || tp <= 0) throw new Error(`${sym} price unavailable — cannot estimate swap`);
            const usdNeeded = suiNeeded * suiP;
            inputAmount = BigInt(Math.ceil((usdNeeded / tp) * 1.02 * (10 ** inputDecimals)));
          }
          if (btn) btn.textContent = 'SWAP';
          const swapResult = await buildSwapTx(ws2.address, inCoinType, SUI_COIN_TYPE, inputAmount);
          await signAndExecuteTransaction(swapResult.txBytes);
          showToast('Swapped to SUI \u2713');
          // Brief pause for chain state to propagate
          await new Promise(r => setTimeout(r, 1500));
        }

        // Build and execute purchase transaction
        if (btn) btn.textContent = 'TRADE';
        let purchaseTx: Uint8Array;
        const domain = `${label}.sui`;
        if (nsKioskListing) {
          purchaseTx = await buildKioskPurchaseTx(ws2.address, nsKioskListing.kioskId, nsKioskListing.nftId, nsKioskListing.priceMist, domain);
        } else {
          purchaseTx = await buildTradeportPurchaseTx(ws2.address, nsTradeportListing!.nftTokenId, nsTradeportListing!.priceMist, domain, nsTradeportListing!.listingId);
        }
        if (btn) btn.textContent = '\u270f';
        const { digest } = await signAndExecuteTransaction(purchaseTx);

        // Post-purchase: update to owned state (target + default set in same PTB)
        nsAvail = 'owned'; nsTargetAddress = ws2.address; nsLastDigest = digest ?? ''; nsKioskListing = null; nsTradeportListing = null;
        _patchNsStatus(); _patchNsRoute();
        app.suinsName = domain;
        suinsCache[ws2.address] = domain;
        try { localStorage.setItem(`ski:suins:${ws2.address}`, domain); } catch {}
        updateSkiDot('blue-square', domain);
        _userManuallySelectedCoin = false;
        nsOwnedFetchedFor = ''; _fetchOwnedDomains();
        walletCoins = []; appBalanceFetched = false;
        renderSkiMenu();
        setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
        _preRumbledNames.add(label.toLowerCase());
        try { localStorage.setItem('ski:pre-rumbled', JSON.stringify([..._preRumbledNames])); } catch {}
        window.dispatchEvent(new CustomEvent('ski:name-acquired', { detail: { name: label } }));
        window.dispatchEvent(new CustomEvent('ski:primary-changed', { detail: { name: domain } }));
        showToast(`${domain} purchased + set as primary \u2713`);
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        if (!raw.toLowerCase().includes('reject')) {
          const { display, full } = parseNsError(raw);
          showCopyableToast(display, full);
        }
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'TRADE'; }
      }
      return;
    }

    if (nsAvail === 'grace') {
      showToast(`${label}.sui is in its grace period`);
      return;
    }

    // ── Normal mode: register domain ──
    const domain = label.endsWith('.sui') ? label : `${label}.sui`;
    if (btn) { btn.disabled = true; btn.textContent = '\u2026'; }

    // Mirror signing state onto the idle overlay MINT button so users
    // see feedback while the wallet popup is awaiting their signature.
    // Hover reveals a Cancel affordance that resets UI state (the wallet
    // popup itself must still be dismissed by the user — WaaP/Phantom
    // don't honor AbortController).
    const idleBtn = document.getElementById('ski-idle-action') as HTMLButtonElement | null;
    let signingCancelled = false;
    let signingTimeout: number | null = null;
    const resetSigning = () => {
      if (!idleBtn || idleBtn.dataset.signing !== '1') return;
      delete idleBtn.dataset.signing;
      idleBtn.className = idleBtn.dataset.signingPrevClass || 'ski-idle-ns-action ski-idle-ns-action--mint';
      idleBtn.textContent = idleBtn.dataset.signingPrevText || 'MINT';
      delete idleBtn.dataset.signingPrevClass;
      delete idleBtn.dataset.signingPrevText;
      if (signingTimeout != null) { window.clearTimeout(signingTimeout); signingTimeout = null; }
      idleBtn.removeEventListener('click', onCancelClick, true);
    };
    const onCancelClick = (ev: Event) => {
      if (!idleBtn || idleBtn.dataset.signing !== '1') return;
      ev.stopPropagation();
      ev.preventDefault();
      signingCancelled = true;
      resetSigning();
      showToast('Mint cancelled — dismiss the wallet popup if still open');
    };
    if (idleBtn) {
      idleBtn.dataset.signingPrevText = idleBtn.textContent || 'MINT';
      idleBtn.dataset.signingPrevClass = idleBtn.className;
      idleBtn.dataset.signing = '1';
      idleBtn.className = 'ski-idle-ns-action ski-idle-ns-action--signing';
      idleBtn.innerHTML = '<span class="ski-signing-text">Signing\u2026</span><span class="ski-signing-cancel">Cancel</span>';
      idleBtn.disabled = false;
      idleBtn.title = 'Signing — hover to cancel';
      idleBtn.addEventListener('click', onCancelClick, true);
      signingTimeout = window.setTimeout(() => { resetSigning(); }, 30000);
    }

    try {
      // Force fresh price — stale localStorage price causes insufficient coin splits
      const freshPrice = await fetchSuiPrice() ?? suiPriceCache?.price;
      const result = await buildRegisterSplashNsTx(ws2.address, domain, freshPrice, !app.suinsName, selectedCoinSymbol ?? undefined);
      if (signingCancelled) throw new Error('cancelled');
      if (btn) btn.textContent = '\u270f';
      let digest: string;
      let regEffects: unknown;
      if (result.sponsorAddress) {
        const { digest: d, effects: e } = await signAndExecuteSponsoredTx(result.txBytes);
        digest = d;
        regEffects = e;
      } else {
        const { digest: d, effects: e } = await signAndExecuteTransaction(result.txBytes);
        digest = d;
        regEffects = e;
      }
      if (signingCancelled) throw new Error('cancelled');
      // Update NS row: blue square status + show tx digest
      nsAvail = 'owned';
      nsTargetAddress = ws2.address;
      nsLastDigest = digest ?? '';
      _patchNsStatus();
      _patchNsRoute();
      // Immediately upgrade dot-btn and suins cache to blue square
      app.suinsName = app.suinsName || domain;
      suinsCache[ws2.address] = app.suinsName;
      try { localStorage.setItem(`ski:suins:${ws2.address}`, app.suinsName); } catch {}
      updateSkiDot('blue-square', app.suinsName);
      nsOwnedFetchedFor = ''; // force re-fetch of owned domains list
      _fetchOwnedDomains();
      showMintToast(domain, digest, regEffects);
      if (ws2.address) try { localStorage.removeItem(`ski:balances:${ws2.address}`); } catch {}
      refreshPortfolio(true);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (!raw.toLowerCase().includes('reject') && raw !== 'cancelled') {
        const { display, full } = parseNsError(raw);
        showCopyableToast(display, full);
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '\u2192'; }
      resetSigning();
    }
  });

  // Apply cached 5+ char price immediately so no spinner on menu open
  if (nsLabel.length >= 5 && ns5CharPriceUsd != null && nsPriceUsd == null) {
    nsPriceUsd = ns5CharPriceUsd;
    _patchNsPrice();
  }
  // Kick availability check (and price if not cached yet)
  if (nsLabel.length >= 3 && nsPriceFetchFor !== nsLabel) fetchAndShowNsPrice(nsLabel);

  // Discover real on-chain owner for WaaP wallets, then fetch owned SuiNS domains
  _discoverRealOwner();
  _fetchOwnedDomains();

  // Thunder polling disabled — pending v4 migration to Sui Stack Messaging SDK (#63)
  if (_thunderPollTimer) { clearInterval(_thunderPollTimer); _thunderPollTimer = null; }
  _thunderCounts = {};
  try { localStorage.removeItem('ski:thunder-counts'); } catch {}

  if (!_iouSweepPoked && ws.address) {
    _iouSweepPoked = true;
    // Aggressive recall: poke the server-side iou-sweeper so any
    // expired Thunder IOU / ShieldedVault outbound from this wallet
    // (or anyone) comes home immediately instead of waiting up to
    // 10 min for the cron. Fire-and-forget — logs result on success.
    pokeIouSweeper().then((r) => {
      if (r.recalled && r.recalled > 0) {
        showToast(`Recalled ${r.recalled} expired Thunder escrow${r.recalled > 1 ? 's' : ''}`);
      }
    }).catch(() => {});
  }

  // Owned domain list — click to populate input or remove wishlist
  document.getElementById('wk-ns-owned-list')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const t = e.target as HTMLElement;

    // Header click (except tally button) → toggle roster
    if (t.closest('.wk-ns-owned-header') && !t.closest('#wk-roster-tally')) {
      _toggleRoster();
      return;
    }

    // Roster sort controls (A-Z / Z-A, Exp ↑ / Exp ↓)
    const sortBtn = t.closest('[data-roster-sort]') as HTMLElement | null;
    if (sortBtn) {
      e.preventDefault();
      e.stopPropagation();
      const kind = sortBtn.dataset.rosterSort;
      const _rev = _rosterSort === 'exp-desc' || _rosterSort === 'za';
      const _alpha = _rosterSort === 'az' || _rosterSort === 'za';
      if (kind === 'mode') {
        // switch sort key, keep the current direction
        _rosterSort = _alpha ? (_rev ? 'exp-desc' : 'exp-asc') : (_rev ? 'za' : 'az');
      } else if (kind === 'reverse') {
        // flip direction of whatever the sort is
        _rosterSort = _alpha ? (_rev ? 'az' : 'za') : (_rev ? 'exp-asc' : 'exp-desc');
      } else if (kind === 'alpha') {
        _rosterSort = _rosterSort === 'az' ? 'za' : 'az';
      } else if (kind === 'exp') {
        _rosterSort = _rosterSort === 'exp-asc' ? 'exp-desc' : 'exp-asc';
      }
      try { localStorage.setItem('ski:roster-sort', _rosterSort); } catch {}
      _patchNsOwnedList();
      return;
    }

    // Roster filter controls (All / Active / Expired)
    const filterBtn = t.closest('[data-roster-filter]') as HTMLElement | null;
    if (filterBtn) {
      e.preventDefault();
      e.stopPropagation();
      const mode = filterBtn.dataset.rosterFilter;
      if (mode === 'toggle-expired') {
        _rosterFilter = _rosterFilter === 'expired' ? 'active' : 'expired';
        _patchNsOwnedList();
      }
      return;
    }

    // Burn expired SuiNS registration NFT on-chain & remove from roster history
    const burnBtn = t.closest('[data-burn-expired]') as HTMLElement | null;
    if (burnBtn) {
      e.preventDefault();
      e.stopPropagation();
      const nftId = burnBtn.dataset.burnExpired || '';
      const bare = burnBtn.dataset.burnDomain || '';
      const isSub = burnBtn.dataset.burnSub === '1';
      const ws2 = getState();
      if (!ws2.address || !nftId) return;
      if (!confirm(`Burn expired ${bare}.sui registration NFT on-chain (reclaims SUI storage rebate) and remove from your roster?`)) return;
      try {
        showToast(`Burning expired ${bare}.sui NFT\u2026`);
        const txBytes = await buildBurnExpiredDomainTx(ws2.address, nftId, isSub);
        await signAndExecuteTransaction(txBytes);
        nsOwnedDomains = nsOwnedDomains.filter(d => d.objectId !== nftId);
        _cacheOwnedDomains(ws2.address, nsOwnedDomains);
        _markDomainRemovedFromHistory(ws2.address, bare);
        _patchNsOwnedList();
        showToast(`Burned ${bare}.sui NFT & reclaimed SUI rebate`);
      } catch (err) {
        showToast('Burn failed: ' + _errMsg(err));
      }
      return;
    }

    // Remove historical expired domain (no on-chain NFT remaining)
    const rmExpBtn = t.closest('[data-rm-expired]') as HTMLElement | null;
    if (rmExpBtn) {
      e.preventDefault();
      e.stopPropagation();
      const bare = rmExpBtn.dataset.rmExpired || '';
      const ws2 = getState();
      if (ws2.address && bare) {
        _markDomainRemovedFromHistory(ws2.address, bare);
        _patchNsOwnedList();
        showToast(`Removed ${bare}.sui from expired history`);
      }
      return;
    }

    // Wishlist remove button
    const rmBtn = t.closest('.wk-ns-wish-rm') as HTMLElement | null;
    if (rmBtn) {
      e.preventDefault();
      const label = rmBtn.dataset.wishRm;
      if (label) { _removeFromWishlist(label); _patchNsOwnedList(); }
      return;
    }
    const btn = t.closest('.wk-ns-owned-chip') as HTMLElement | null;
    if (!btn) return;

    const domain = btn.dataset.domain;
    if (!domain) return;
    // Set NS state directly — chip is from our roster so it's owned
    nsLabel = domain;
    try { localStorage.setItem('ski:ns-label', domain); } catch {}
    nsPriceUsd = null;
    nsPriceFetchFor = '';
    nsGraceEndMs = 0;
    const _chipInRoster = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === domain.toLowerCase());
    nsAvail = _chipInRoster ? 'owned' : null;
    nsTargetAddress = null;
    nsNftOwner = null;
    nsLastDigest = '';
    nsKioskListing = null; nsTradeportListing = null;
    nsSubnameParent = null;
    // Clear stale amount from previous name
    if (_chipInRoster) {
      pendingSendAmount = '';
      const _ai = document.getElementById('wk-send-amount') as HTMLInputElement | null;
      if (_ai) { _ai.value = ''; _ai.classList.remove('wk-send-amount--over'); }
      document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
      const _ac = document.getElementById('wk-send-clear');
      if (_ac) _ac.style.display = 'none';
    }
    // Set input value and keep it set across re-renders
    skipNextFocusClear = true;
    const _setInput = () => {
      const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
      if (inp && inp.value !== domain) inp.value = domain;
    };
    _setInput();
    _patchNsPrice();
    _patchNsStatus();
    _patchNsRoute();
    // Don't re-render the roster — just update dim classes in-place to avoid re-sorting.
    // Never dim chips that have pending thunder — they need to stay prominent.
    const allChips = document.querySelectorAll('.wk-ns-owned-chip');
    allChips.forEach(c => {
      const cd = (c as HTMLElement).dataset.domain?.toLowerCase() ?? '';
      const hasThunder = (_thunderCounts[cd] ?? 0) > 0;
      c.classList.toggle('wk-ns-owned-chip--dim', !hasThunder && cd !== domain.toLowerCase() && domain.length > 0);
    });
    _updateSendBtnMode();
    _setInput();
    _syncNftCardToInput();
    // Re-set after microtask and animation frame in case of async re-renders
    Promise.resolve().then(_setInput);
    requestAnimationFrame(_setInput);
    setTimeout(_setInput, 50);
    setTimeout(_setInput, 200);
    fetchAndShowNsPrice(domain);
  });

  // Horizontal wheel scroll + NFT popover for owned names grid
  _attachOwnedGridWheel();
  _attachNftPopoverListeners();

  // ☀️ sun button — fresh on-chain scan + decrypt all signals across all owned names
  document.getElementById('ski-nft-inline')?.addEventListener('click', async (e) => {
    const sunEl = (e.target as HTMLElement).closest('#ski-nft-sun');
    if (!sunEl) return; // not the sun — fall through to card click below
    e.stopPropagation();
    if (_thunderDecryptBusy) return;
    _thunderDecryptBusy = true;
    (sunEl as HTMLElement).style.opacity = '0.4';
    try {
      const { getThunders } = await import('./client/thunder.js');
      const ws = getState();
      if (!ws.address) return;
      const _myLog = app.suinsName || ws.address;
      let totalDecrypted = 0;
      let lastSender = '';
      const namesWithThunder = Object.entries(_thunderCounts).filter(([, c]) => c > 0);
      if (namesWithThunder.length === 0) {
        showToast('\u2600\ufe0f Nothing to purge');
      } else {
        for (const [name] of namesWithThunder) {
          const groupUuid = `thunder-${name}`;
          const { messages } = await getThunders({
    
            groupRef: { uuid: groupUuid },
          });
          for (const m of messages) {
            lastSender = m.senderAddress;
          }
          totalDecrypted += messages.length;
          _thunderCounts[name] = 0;
        }
        if (totalDecrypted > 0) showToast(`\u2600\ufe0f ${totalDecrypted} thunder${totalDecrypted > 1 ? 's' : ''} purged`);
      }
      try { localStorage.setItem('ski:thunder-counts', JSON.stringify(_thunderCounts)); } catch {}
      _patchNsOwnedList();
      _syncNftCardToInput();
      if (lastSender) {
        nsLabel = lastSender;
        const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
        if (inp) inp.value = lastSender;
        skipNextFocusClear = true;
        fetchAndShowNsPrice(lastSender);
      }
      if (_thunderConvoOpen) {
        _thunderConvoTarget = '';
        const cardDomain = document.getElementById('ski-nft-inline')?.dataset.domain;
        if (cardDomain) _renderConversation(cardDomain, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Decrypt failed';
      if (!msg.toLowerCase().includes('reject')) showToast(msg);
    } finally {
      _thunderDecryptBusy = false;
      (sunEl as HTMLElement).style.opacity = '';
    }
  });

  // NFT card click → populate input with card domain + toggle conversation
  document.getElementById('ski-nft-inline')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('a')) return;
    if ((e.target as HTMLElement).closest('#ski-nft-sun')) return; // handled above
    e.stopPropagation();
    const domain = document.getElementById('ski-nft-inline')?.dataset.domain?.toLowerCase();
    if (domain) {
      // Simulate chip click: set input, update all status immediately
      nsLabel = domain;
      const inp = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
      if (inp) inp.value = domain;
      skipNextFocusClear = true;
      const isOwned = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === domain);
      nsAvail = isOwned ? 'owned' : null;
      nsPriceUsd = null;
      nsPriceFetchFor = '';
      nsGraceEndMs = 0;
      nsTargetAddress = null;
      nsNftOwner = null;
      nsLastDigest = '';
      nsKioskListing = null; nsTradeportListing = null;
      pendingSendAmount = '';
      const _ai = document.getElementById('wk-send-amount') as HTMLInputElement | null;
      if (_ai) { _ai.value = ''; _ai.classList.remove('wk-send-amount--over'); }
      document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
      const _ac = document.getElementById('wk-send-clear');
      if (_ac) _ac.style.display = 'none';
      _patchNsPrice();
      _patchNsStatus();
      _patchNsRoute();
      _updateSendBtnMode();
      fetchAndShowNsPrice(domain);
    }
    _toggleThunderConvo();
  });

  // Dismiss button on NFT card — clears name, card, thunder input, amount
  document.getElementById('ski-nft-inline')?.addEventListener('click', (e) => {
    const dismiss = (e.target as HTMLElement).closest('#ski-nft-dismiss');
    if (!dismiss) return;
    e.stopPropagation();
    _clearNsInput();
    pendingSendAmount = '';
    const _ai = document.getElementById('wk-send-amount') as HTMLInputElement | null;
    if (_ai) { _ai.value = ''; _ai.classList.remove('wk-send-amount--over'); }
    document.querySelector('.wk-send-dollar')?.classList.remove('wk-send-dollar--over');
    const _ac = document.getElementById('wk-send-clear');
    if (_ac) _ac.style.display = 'none';
    const nsClearBtn = document.getElementById('wk-ns-clear-btn');
    if (nsClearBtn) nsClearBtn.style.display = 'none';
    // Clear thunder convo target + input
    _thunderConvoTarget = '';
    _thunderConvoOpen = false;
    const thunderInput = document.getElementById('wk-thunder-reply') as HTMLInputElement | null;
    if (thunderInput) thunderInput.value = '';
    _patchNsPrice();
    _patchNsStatus();
    _patchNsRoute();
    _updateSendBtnMode();
    _syncNftCardToInput();
    _toggleThunderConvo();
  });

}

// ─── Disconnect handler ──────────────────────────────────────────────

async function handleDisconnect(reopenModal = false) {
  _clearRosterView(false);
  app.skiMenuOpen = false;
  try { localStorage.setItem('ski:lift', '0'); } catch {}
  app.copied = false;
  nsOwnedDomains = [];
  nsOwnedFetchedFor = '';
  nsRealOwnerAddr = '';
  nsSubnameParent = null;
  nsShowTargetInput = false;
  nsTransferInputOpen = false;
  nsTransferRecipient = '';
  _thunderCounts = {};
  _thunderDecryptBusy = false;
  _thunderConvoOpen = false;
  try { localStorage.removeItem('ski:thunder-card-open'); } catch {}
  try { localStorage.removeItem('ski:ns-variant'); } catch {}
  try { sessionStorage.removeItem('ski:thunder-convo'); } catch {}
  _thunderConvoTarget = '';
  if (_thunderPollTimer) { clearInterval(_thunderPollTimer); _thunderPollTimer = null; }
  nsRosterOpen = false; _persistRosterOpen();
  try { localStorage.removeItem('ski:roster-scroll'); } catch {}
  closeModal();
  render();
  try { await disconnect(); } catch { /* already gone */ }
  if (reopenModal) setTimeout(() => openModal(true), 180);
}

// Update the SKI logo button's dot in the open modal without re-rendering the modal
function renderModalLogo() {
  const logoBtn = document.getElementById('ski-logo-btn');
  if (!logoBtn) return;
  logoBtn.innerHTML = getInlineSkiSvg();
}

// ─── Master render ───────────────────────────────────────────────────

function render() {
  renderWidget();
  renderSkiBtn();
  renderSignStage();
  renderSkiMenu();

  // Update favicon to match current wallet state
  const ws = getState();
  updateFavicon(!ws.address ? 'green-circle' : (app.suinsName ? 'blue-square' : 'black-diamond'));

  // Live-update all balance cycler instances and modal logo without full re-render
  const detailCyclerEl = document.getElementById('ski-detail-balance-cycler');
  if (detailCyclerEl) detailCyclerEl.innerHTML = buildBalanceCyclerRows();
  externalCyclers.forEach((el) => {
    if (document.contains(el)) { el.innerHTML = buildBalanceCyclerRows(); }
    else { externalCyclers.delete(el); }
  });
  renderModalLogo();

  // Scale the header to fit viewport width on mobile.
  // Measures the actual bounding box of first-to-last child to detect overflow.
  requestAnimationFrame(() => {
    const header = (els.widget as HTMLElement | null)?.closest('.ski-header') as HTMLElement | null;
    if (!header) return;
    // Reset previous zoom
    header.style.zoom = '';
    const children = header.children;
    if (!children.length) return;
    const first = children[0].getBoundingClientRect();
    const last = children[children.length - 1].getBoundingClientRect();
    const contentWidth = last.right - first.left;
    const vw = window.innerWidth;
    if (contentWidth > vw - 8) { // 4px margin each side
      header.style.zoom = `${((vw - 8) / contentWidth).toFixed(4)}`;
    }
  });

  // Cache rendered shell so the inline boot script can restore it on next load,
  // eliminating the FOUC between HTML parse and JS bundle execution.
  try {
    if (ws.address) {
      const shell: Record<string, string> = {};
      if (els.skiBtn) shell.btn = els.skiBtn.innerHTML;
      if (els.skiDot) shell.dot = els.skiDot.innerHTML;
      if (els.skiDot) shell.dotD = els.skiDot.style.display;
      if (els.profile) shell.pro = els.profile.innerHTML;
      if (els.skiMenu) shell.menu = els.skiMenu.innerHTML;
      localStorage.setItem('ski:shell:v2', JSON.stringify(shell));
    } else {
      localStorage.removeItem('ski:shell:v2');
    }
  } catch {}

  // NOTE: Do NOT call renderModal() here — it does a full innerHTML rebuild which
  // causes visible flash/jitter. The modal manages its own updates via targeted
  // DOM patches (balance cyclers, renderModalLogo, showKeyDetail, buildSplashLegend).
  // Only call renderModal() explicitly for structural changes (layout toggle,
  // wallet install, splash activate/deactivate).

  // Bind pill click
  const pill = document.getElementById('wallet-pill-btn');
  pill?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (modalOpen) { closeModal(); return; }
    if (!getState().address) { openModal(); return; }
    const href = skiHref();
    if (app.suinsName) {
      // Connected with a SuiNS name → open profile in new tab
      window.open(href, '_blank', 'noopener,noreferrer');
    } else {
      // Connected without a SuiNS name → open the modal so they
      // can register one. Previously this branch did a hard
      // location.reload() which restarted the idle video and
      // every other reactive component, creating visible jitter.
      // The modal is the right surface for this state.
      openModal();
    }
  });
}

// ─── Global event bindings ───────────────────────────────────────────

let _idleOverlay: HTMLElement | null = null;
let _idleOverlayClickFn: ((e: Event) => void) | null = null;
let _idleDocClickFn: ((e: Event) => void) | null = null;
let _idleVideoBlobUrl: string | null = null;

function bindEvents() {
  els.skiDot?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (_idleOverlay) { _idleOverlay.remove(); document.getElementById('ski-idle-card')?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active'); document.querySelector<HTMLElement>('.ski-header')?.style.removeProperty('--ski-header-w'); document.getElementById('wk-dd-ns-section')?.classList.remove('wk-dd-ns-section--elevated'); try { localStorage.removeItem('ski:idle-open'); } catch {} return; }
    if (modalOpen) { closeModal(); return; }
    if (app.skiMenuOpen) { app.skiMenuOpen = false; try { localStorage.setItem('ski:lift', '0'); } catch {} render(); }
    openModal();
  });

  els.skiBtn?.addEventListener('click', (e) => {
    e.stopPropagation();

    if (!getState().address) {
      // Pre-login cycle: nothing → modal → idle overlay → nothing
      if (_idleOverlay) {
        _idleOverlay.remove(); document.getElementById('ski-idle-card')?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active'); document.querySelector<HTMLElement>('.ski-header')?.style.removeProperty('--ski-header-w'); document.getElementById('wk-dd-ns-section')?.classList.remove('wk-dd-ns-section--elevated');
        try { localStorage.removeItem('ski:idle-open'); } catch {}
        return;
      }
      if (modalOpen) {
        closeModal();
        _showIdleOverlay();
        return;
      }
      openModal();
      return;
    }
    if (modalOpen) closeModal();

    // Three-state cycle: menu → overlay → menu(collapsed) → overlay → ...
    if (_idleOverlay) {
      // Overlay open → close it, open SKI menu collapsed
      _idleOverlay.remove(); document.getElementById('ski-idle-card')?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active'); document.querySelector<HTMLElement>('.ski-header')?.style.removeProperty('--ski-header-w'); document.getElementById('wk-dd-ns-section')?.classList.remove('wk-dd-ns-section--elevated');
      try { localStorage.removeItem('ski:idle-open'); } catch {}
      // Collapse all sections
      addrSectionOpen = false; _persistAddrSectionOpen();
      coinChipsOpen = false; _persistCoinChipsOpen();
      nsRosterOpen = false; _persistRosterOpen();
      _thunderConvoOpen = false;
      _thunderConvoTarget = '';
      _nftPopoverPinned = false;
      try { localStorage.setItem('ski:thunder-card-open', '0'); } catch {}
      try { sessionStorage.removeItem('ski:thunder-convo'); } catch {}
      app.skiMenuOpen = true;
      try { localStorage.setItem('ski:lift', '1'); } catch {}
      render();
    } else if (app.skiMenuOpen) {
      // Menu open → close it, open overlay
      app.skiMenuOpen = false;
      try { localStorage.setItem('ski:lift', '0'); } catch {}
      render();
      _showIdleOverlay();
    } else {
      // Nothing open → open SKI menu
      app.skiMenuOpen = true;
      try { localStorage.setItem('ski:lift', '1'); } catch {}
      render();
    }
  });

  els.skiBtn?.addEventListener('keydown', (e) => {
    const key = (e as KeyboardEvent).key;
    if (key === 'Enter' || key === ' ' || key === 'ArrowDown') {
      e.preventDefault();
      if (getState().address) {
        if (!_idleOverlay) {
          _showIdleOverlay();
          setTimeout(() => {
            const ti = document.getElementById('ski-idle-thunder') as HTMLInputElement | null;
            if (ti) ti.focus();
          }, 100);
        }
        return;
      }
      if (modalOpen) { closeModal(); return; }
      openModal(true);
    }
  });

  // WaaP provider picker — click the badge to choose Google/X/Email/Discord
  document.addEventListener('click', (e) => {
    const badge = (e.target as HTMLElement).closest('[data-provider-picker]') as HTMLElement | null;
    if (!badge) {
      // Close any open picker
      document.querySelector('.ski-provider-picker')?.remove();
      return;
    }
    e.stopPropagation();
    // Toggle picker
    const existing = document.querySelector('.ski-provider-picker');
    if (existing) { existing.remove(); return; }
    const ws = getState();
    if (!ws.address) return;
    const rect = badge.getBoundingClientRect();
    const picker = document.createElement('div');
    picker.className = 'ski-provider-picker';
    picker.style.cssText = `position:fixed;top:${rect.bottom + 4}px;right:${document.documentElement.clientWidth - rect.right}px;z-index:99999;display:grid;grid-template-columns:repeat(3,1fr);gap:4px;padding:6px;background:rgba(10,14,28,0.95);border:1px solid rgba(255,255,255,0.15);border-radius:8px;backdrop-filter:blur(8px)`;
    const providers = [
      { id: 'google', label: 'Google', icon: SOCIAL_ICON_GOOGLE },
      { id: 'x', label: 'X', icon: SOCIAL_ICON_X },
      { id: 'discord', label: 'Discord', icon: SOCIAL_ICON_DISCORD },
      { id: 'email', label: 'Email', icon: SOCIAL_ICON_EMAIL },
    ];
    for (const p of providers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = p.label;
      btn.style.cssText = 'all:unset;cursor:pointer;width:32px;height:32px;display:flex;align-items:center;justify-content:center;border-radius:6px;transition:background 0.1s';
      btn.innerHTML = p.icon.replace(/width="\d+"/, 'width="24"').replace(/height="\d+"/, 'height="24"');
      btn.addEventListener('mouseenter', () => { btn.style.background = 'rgba(255,255,255,0.1)'; });
      btn.addEventListener('mouseleave', () => { btn.style.background = ''; });
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        try { localStorage.setItem(`ski:waap-provider:${ws.address}`, p.id); } catch {}
        picker.remove();
        renderWidget();
        renderSkiBtn();
      });
      picker.appendChild(btn);
    }
    document.body.appendChild(picker);
  });

  document.addEventListener('keydown', (e) => {
    const key = (e as KeyboardEvent).key;
    if (key === 'ArrowDown' && !modalOpen && document.activeElement !== els.skiBtn) {
      e.preventDefault();
      els.skiBtn?.focus();
      return;
    }
    if (key !== 'Escape') return;
    if (getState().address) {
      e.preventDefault();
      handleDisconnect(false);
    } else if (modalOpen) {
      e.preventDefault();
      closeModal();
      els.skiBtn?.focus();
    }
  });

  // Track whether the page has focus — ignore the click that restores focus
  let _hadFocus = document.hasFocus();
  window.addEventListener('blur', () => { _hadFocus = false; });
  window.addEventListener('focus', () => {
    setTimeout(() => { _hadFocus = true; }, 200);
    if (getState().address) refreshPortfolio(true);
  });

  document.addEventListener('click', (e) => {
    if (!app.skiMenuOpen) return;
    if (!_hadFocus) return; // click was just to bring focus back to the window
    if (els.skiDot?.contains(e.target as Node)) return;
    if (els.skiBtn?.contains(e.target as Node)) return;
    if (els.skiMenu?.contains(e.target as Node)) return;
    if ((e.target as HTMLElement).closest?.('#ski-nft-popover')) return;
    if ((e.target as HTMLElement).closest?.('.app-toast')) return;
    app.skiMenuOpen = false;
    try { localStorage.setItem('ski:lift', '0'); } catch {}
    render();
  });
  document.addEventListener('visibilitychange', () => {
    if (getState().address && document.visibilityState === 'visible') refreshPortfolio(true);
  });

  // Idle screensaver — show SKI pixel art over menu
  let _idleTimer: ReturnType<typeof setTimeout> | null = null;
  const IDLE_MS = 300_000; // 5 minutes — screensaver triggers after true idle
  // Snorlax #144 — every _showIdleOverlay() call re-attaches window
  // listeners that close over that mount's `_cardCurrentName` and
  // other local state. Without a generation guard, old listeners
  // from prior mounts survive the remount and fire on later events
  // (balance poll, ownership-changed, etc.) with stale captured
  // names — clobbering the current card back to a previously-typed
  // name. Listeners now capture `_myGen` at mount time and early-
  // return unless `_idleOverlayGen` still matches.
  let _idleOverlayGen = 0;

  const _showIdleOverlay = () => {
      // Ensure modal is closed — idle overlay and modal are mutually exclusive
      if (modalOpen) closeModal();
      if (_idleOverlay) { _idleOverlay.remove(); document.getElementById('ski-idle-card')?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active'); document.querySelector<HTMLElement>('.ski-header')?.style.removeProperty('--ski-header-w'); document.getElementById('wk-dd-ns-section')?.classList.remove('wk-dd-ns-section--elevated'); }
      const _myGen = ++_idleOverlayGen;
      const _isStaleIdleMount = () => _idleOverlayGen !== _myGen;
      // Ensure menu is open
      if (!app.skiMenuOpen && getState().address) {
        app.skiMenuOpen = true;
        try { localStorage.setItem('ski:lift', '1'); } catch {}
        render();
      }
      // Position overlay to span from first to last visible header button
      const headerBtns = Array.from(document.querySelectorAll('.ski-header > *')).filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (!headerBtns.length) return;
      let minL = Infinity, maxR = -Infinity, maxB = -Infinity;
      for (const btn of headerBtns) {
        const r = btn.getBoundingClientRect();
        if (r.left < minL) minL = r.left;
        if (r.right > maxR) maxR = r.right;
        if (r.bottom > maxB) maxB = r.bottom;
      }
      const headerRect = { left: minL, right: maxR, bottom: maxB, width: maxR - minL };

      _idleOverlay = document.createElement('div');
      _idleOverlay.className = 'ski-idle-overlay';
      document.body.classList.add('ski-idle-active');
      // Always start with 'ski-idle' layout — the poster is
      // ski-idle.gif, so CSS must match until the real video loads.
      // _loadIdleBg defers data-bg for non-default backgrounds
      // until the video's canplay event fires.
      _idleOverlay.dataset.bg = 'ski-idle';
      const _headerEl = document.querySelector('.ski-header') as HTMLElement;
      const headerBox = _headerEl?.getBoundingClientRect();
      const width = headerRect.width;
      const rightOffset = headerBox ? headerBox.right - headerRect.right : 0;
      _idleOverlay.style.position = 'absolute';
      _idleOverlay.style.right = `${rightOffset}px`;
      _idleOverlay.style.left = 'auto';
      _idleOverlay.style.top = '100%';
      _idleOverlay.style.marginTop = '0';
      _idleOverlay.style.width = `${width}px`;
      // Build card + NS input for the idle overlay — mirrors full SKI menu NS row
      const _idleCardDomain = document.getElementById('ski-nft-inline')?.dataset.domain || _lastNftCardDomain || '';
      const _idleVariant: SkiDotVariant = (nsAvail === 'owned' || nsAvail === 'taken') ? 'blue-square' : nsAvail === 'available' ? 'green-circle' : 'black-diamond';
      // Input populates from the last-searched label only — the card
      // and input follow user intent, never auto-fill from the
      // wallet's primary. Blank is the correct default state.
      //
      // Invalid/too-short persisted values are cleared so stale
      // single-char junk doesn't resurrect across sessions.
      // Always start refreshed sessions with an empty input. Button
      // defaults to SUIAMI targeting the user's primary name; no stale
      // labels from prior sessions resurrect as a TRADE/MINT/black-diamond.
      const _idleInputVal = '';
      nsLabel = '';
      try { localStorage.removeItem('ski:ns-label'); } catch {}

      // Rumble button hides when the connected wallet is already rumbled
      // AND has a verified SUIAMI proof — the primary squids-provisioning
      // entry point becomes noise for fully-keyed users. Those users can
      // still reach Rumble (re-mint / rotate) via the wallet-kind settings.
      const _rumbleDone = !!app.ikaWalletId && _suiamiVerifyHtml.includes('verified');

      _idleOverlay.innerHTML = `
        <div class="ski-idle-media">
          <a class="ski-idle-version" href="https://www.npmjs.com/package/passki" target="_blank" rel="noopener noreferrer">v${SKI_VERSION}</a>
          <video class="ski-idle-img" autoplay loop muted playsinline></video>
          <div class="ski-idle-ns-row">
            <span class="wk-ns-status" id="ski-idle-status" title="Set as default / show addresses" style="cursor:pointer">${_nsStatusSvg(_idleVariant)}</span>
            <div class="ski-idle-ns-input-wrap">
              <input class="ski-idle-ns-input" id="ski-idle-ns" type="text" value="${esc(_idleInputVal)}" placeholder="name" spellcheck="false" autocomplete="off" maxlength="63" title="Search SuiNS names">
              <span class="wk-ns-dot-sui" title=".sui namespace">.sui</span>
            </div>
            <button class="ski-idle-ns-action" id="ski-idle-action" type="button" disabled title="SUIAMI? I AM ${esc(app.suinsName?.replace(/\.sui$/, '') || 'you')}">SUIAMI</button>
            <button class="ski-idle-ns-clear" id="ski-idle-clear" type="button" style="${_idleInputVal ? '' : 'display:none'}" title="Clear">\u2715</button>
            <button class="ski-idle-storm-purge" id="ski-idle-storm-purge" type="button" title="Clear all messages in this storm" hidden>\u2715</button>
          </div>
          <div class="ski-idle-thunder-convo" id="ski-idle-thunder-convo" hidden></div>
          <div class="ski-idle-context" id="ski-idle-price" hidden>
            <svg class="ski-idle-context-icon" viewBox="0 0 16 16" width="14" height="14"><rect x="1" y="1" width="14" height="14" rx="2" fill="#4da2ff" stroke="#fff" stroke-width="1.2"/></svg>
            <span class="ski-idle-context-text" id="ski-idle-price-text"></span>
          </div>
          <div class="ski-idle-addr-row" id="ski-idle-addr" hidden></div>
          <div class="ski-idle-roster-panel" id="ski-idle-roster" hidden></div>
          <div class="ski-idle-card-row">
            <div id="ski-idle-card" class="ski-idle-card"></div>
            <button class="ski-idle-card-dismiss" id="ski-idle-card-dismiss" type="button" title="Clear">\u2715</button>
          </div>
          <div class="ski-idle-ns-sweep" id="ski-idle-ns-sweep" hidden><button class="ski-idle-ns-sweep-btn" id="ski-idle-ns-sweep-btn" type="button" title="Swap NS to USDC in your wallet"><span class="ski-idle-ns-sweep-icon">\u{1F9F9}</span><span class="ski-idle-ns-sweep-label">Cache $<span id="ski-idle-ns-sweep-amt">0</span> NS</span></button></div>
          <div class="ski-idle-thunder-quick-amts" id="ski-idle-thunder-quick-amts">
            <div class="ski-idle-thunder-quick-amts-top">
              <button class="ski-idle-thunder-quick-amt" data-amt="0.01" type="button" title="Send $0.01">$0.01</button>
              <button class="ski-idle-thunder-quick-amt" data-amt="1" type="button" title="Send $1">$1</button>
              <button class="ski-idle-thunder-quick-amt" data-amt="7.5" type="button" title="Send $7.50">$7.50</button>
            </div>
            <div class="ski-idle-thunder-quick-amts-bottom">
              <button class="ski-idle-thunder-quick-amt ski-idle-thunder-quick-amt--recall" id="ski-idle-recall-btn" type="button" title="Recall all unclaimed vaults">\u21A9</button>
            </div>
          </div>
          <div class="ski-idle-thunder-row">
            <div class="ski-idle-quick-actions" id="ski-idle-quick-actions">
              <button class="ski-idle-quick-btn ski-idle-quick-btn--green" type="button" title="Green circle" data-action="green"><svg width="16" height="16" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="#22c55e" stroke="white" stroke-width="1.5"/></svg></button>
              <button class="ski-idle-quick-btn ski-idle-quick-btn--squid" type="button" title="Squids" data-action="rumble">\ud83e\udd91</button>
              <button class="ski-idle-thunder-at-amount ski-idle-quick-btn ski-idle-quick-btn--amount" id="ski-idle-thunder-at-amount" type="button" title="Attach amount">$</button>
              <button class="ski-idle-quick-btn ski-idle-quick-btn--attach" id="ski-idle-thunder-attach" type="button" title="Attach files">\ud83d\udcce</button>
              <input id="ski-idle-thunder-file-input" type="file" multiple accept="*/*" style="display:none">
            </div>
            <div class="ski-idle-thunder-input-wrap">
              <input class="ski-idle-thunder-input" id="ski-idle-thunder" type="text" placeholder="" spellcheck="false" autocomplete="off" title="Send an encrypted thunder">
              <button class="ski-idle-thunder-clear" id="ski-idle-thunder-clear" type="button" title="Clear" style="display:none" hidden>\u2715</button>
              <div class="ski-idle-thunder-mirror" id="ski-idle-thunder-mirror" aria-hidden="true"></div>
              <div class="ski-idle-thunder-send-group">
                <button class="ski-idle-quick-btn ski-idle-quick-btn--storm" id="ski-idle-thunder-send" type="button" title="">\u26c8\ufe0f</button>
              </div>
            </div>
          </div>
          <div class="ski-idle-thunder-attach-chips" id="ski-idle-thunder-attach-chips" hidden></div>
        </div>
        <div class="ski-idle-bottom-row">
          <a href="https://x.com/intent/follow?screen_name=brando_sui" target="_blank" rel="noopener" class="ski-idle-follow" title="Follow @brando_sui on X"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" style="flex-shrink:0"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg> Follow</a>
          <a href="${BRAVE_CREATORS_TIP_PATH}" target="_blank" rel="noopener" class="ski-idle-follow ski-idle-tip" title="Support passki on Brave Creators">Tip with Brave</a>
          ${_rumbleDone ? '' : `<button class="ski-idle-rumble" id="ski-idle-rumble" type="button" title="Rumble Your Squids">\ud83e\udd91 Rumble</button>`}
          <button class="ski-idle-rumble ski-idle-sweep" id="ski-idle-sweep" type="button" title="Next step to get your USDC onto Sui" hidden style="display:none"></button>
          <button class="ski-idle-send" id="ski-idle-send" type="button" title="Send via *.whelm.eth" hidden style="display:none">\u2708\ufe0f Send</button>
          <button class="ski-idle-next" id="ski-idle-next" type="button" title="Guest Manager">\u203a</button>
        </div>
        <div class="ski-send-sheet" id="ski-send-sheet" hidden aria-hidden="true">
          <div class="ski-send-sheet-backdrop" id="ski-send-sheet-backdrop"></div>
          <div class="ski-send-sheet-panel">
            <div class="ski-send-sheet-grab"></div>
            <div class="ski-send-sheet-title">Send</div>
            <label class="ski-send-label" for="ski-send-recipient">To</label>
            <input class="ski-send-input" id="ski-send-recipient" type="text" placeholder="hermes.whelm.eth / ultron.sui / 0x\u2026" spellcheck="false" autocomplete="off">
            <div class="ski-send-resolved" id="ski-send-resolved"></div>
            <label class="ski-send-label" for="ski-send-amount">Amount</label>
            <div class="ski-send-amount-row">
              <input class="ski-send-input ski-send-input--amount" id="ski-send-amount" type="number" step="0.000000001" min="0" placeholder="0.0" inputmode="decimal" autocomplete="off">
              <div class="ski-send-coin-pills">
                <button class="ski-send-coin-pill ski-send-coin-pill--active" type="button" data-coin="SUI">SUI</button>
                <button class="ski-send-coin-pill" type="button" data-coin="USDC">USDC</button>
                <button class="ski-send-coin-pill" type="button" data-coin="WAL">WAL</button>
              </div>
            </div>
            <div class="ski-send-recent" id="ski-send-recent"></div>
            <div class="ski-send-actions">
              <button class="ski-send-cancel" id="ski-send-cancel" type="button">Cancel</button>
              <button class="ski-send-go" id="ski-send-go" type="button" disabled>Send</button>
            </div>
          </div>
        </div>
        <div class="ski-send-sheet ski-eth-sheet" id="ski-passki-eth-sheet" hidden aria-hidden="true">
          <div class="ski-send-sheet-backdrop" id="ski-eth-sheet-backdrop"></div>
          <div class="ski-send-sheet-panel ski-eth-sheet-panel">
            <div class="ski-send-sheet-grab"></div>
            <div class="ski-eth-sheet-head">
              <span class="ski-send-sheet-title" style="margin:0;">Free .passki.eth</span>
              <span class="ski-np-subbadge">$0 gas · CCIP-Read</span>
              <button class="ski-eth-sheet-x" id="ski-eth-sheet-close" type="button" aria-label="Close">&times;</button>
            </div>
            <button class="ski-eth-x-btn" id="ski-eth-x-claim" type="button">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
              <span>Claim with X (verify @handle)</span>
            </button>
            <div class="ski-eth-label-row">
              <input class="ski-send-input ski-eth-input" id="ski-eth-label" type="text" placeholder="username" maxlength="63" spellcheck="false" autocomplete="off" aria-label="Subname label">
              <span class="ski-eth-suffix">.passki.eth</span>
              <button class="ski-eth-claim-btn" id="ski-eth-claim-btn" type="button">Claim Free</button>
            </div>
            <div class="ski-eth-records-grid">
              <input class="ski-send-input ski-eth-rec-input" id="ski-eth-rec-eth" type="text" placeholder="ETH / Base (0x…)" spellcheck="false" autocomplete="off" aria-label="ETH or Base address">
              <input class="ski-send-input ski-eth-rec-input" id="ski-eth-rec-sol" type="text" placeholder="Solana address" spellcheck="false" autocomplete="off" aria-label="Solana address">
              <input class="ski-send-input ski-eth-rec-input" id="ski-eth-rec-btc" type="text" placeholder="Bitcoin (bc1…)" spellcheck="false" autocomplete="off" aria-label="Bitcoin address">
              <input class="ski-send-input ski-eth-rec-input" id="ski-eth-rec-x" type="text" placeholder="X handle (@user)" spellcheck="false" autocomplete="off" aria-label="X handle">
            </div>
            <div class="ski-eth-status" id="ski-eth-status">Sets official ENS addr() for SUI, ETH, SOL &amp; BTC with 1 free Passki signature.</div>
            <div class="ski-send-actions">
              <button class="ski-send-cancel" id="ski-eth-cancel" type="button">Close</button>
              <button class="ski-send-go" id="ski-eth-save-records" type="button">Save Records</button>
            </div>
          </div>
        </div>
      `;

      // Append immediately so video starts loading and overlay is visible
      // while we bind the ~2000 lines of event handlers below.
      const headerEl = document.querySelector('.ski-header') as HTMLElement;
      (headerEl || document.body).appendChild(_idleOverlay);

      // Name lookup fires after event binding (line ~10275) so _updateIdleStatus is in scope

      // NS input on idle — full SKI menu behavior
      const _idleNsInput = _idleOverlay.querySelector('#ski-idle-ns') as HTMLInputElement | null;
      const _idleStatusEl = _idleOverlay.querySelector('#ski-idle-status');
      const _idleClearBtn = _idleOverlay.querySelector('#ski-idle-clear') as HTMLButtonElement | null;
      const _idleActionBtn = _idleOverlay.querySelector('#ski-idle-action') as HTMLButtonElement | null;
      const _idleStormPurgeBtn = _idleOverlay.querySelector('#ski-idle-storm-purge') as HTMLButtonElement | null;
      const _idleThunderSend = _idleOverlay.querySelector('#ski-idle-thunder-send') as HTMLButtonElement | null;
      let _idleDebounce: ReturnType<typeof setTimeout> | null = null;
      let _thunderComposeDraft: ThunderComposeDraft | null = null;
      let _thunderComposeConfirmedRaw = '';
      let _thunderComposeStage: 'idle' | 'preview' | 'confirmed' | 'sending' = 'idle';

      // Track Storm existence per groupId (shared between action button + compose preview)
      const _stormExistsCache: Record<string, boolean | 'checking'> = (() => {
        try { const c = sessionStorage.getItem('ski:storm-cache:v2'); return c ? JSON.parse(c) : {}; } catch { return {}; }
      })();
      const _markStormExists = (gid: string) => {
        _stormExistsCache[gid] = true;
        try { sessionStorage.setItem('ski:storm-cache:v2', JSON.stringify(Object.fromEntries(Object.entries(_stormExistsCache).filter(([,v]) => v === true)))); } catch {}
      };
      const _checkStormExists = (groupId: string) => {
        if (_stormExistsCache[groupId] !== undefined) return;
        _stormExistsCache[groupId] = 'checking';
        import('./client/thunder.js').then(({ stormExists }) => {
          stormExists(groupId).then(exists => {
            _stormExistsCache[groupId] = exists;
            if (exists) try { sessionStorage.setItem('ski:storm-cache:v2', JSON.stringify(Object.fromEntries(Object.entries(_stormExistsCache).filter(([,v]) => v === true)))); } catch {}
            _renderThunderComposePreview();
            _updateIdleStatus();
          }).catch(() => { _stormExistsCache[groupId] = false; _renderThunderComposePreview(); _updateIdleStatus(); });
        }).catch(() => {});
      };

      // NS cache banner: show whenever the user holds non-dust NS.
      // Label reads "Cache $X NS" where $X is the live USD market
      // value of the wallet's NS **token** holdings — what a sweep
      // through the DeepBook NS/USDC pool would actually return.
      //
      // Prior bug: multiplied nsBalance by `nsPriceUsd`, which is the
      // DOMAIN REGISTRATION price of whatever name the user is
      // currently viewing. Two unrelated units — e.g. 6.6 NS tokens ×
      // $10 "superteam.sui" registration = $66 phantom. Dollars shown
      // would change just by searching a different name.
      //
      // Correct source: getTokenPrice('NS') — the NS token's market
      // price, same function that feeds the portfolio's tokensUsd
      // aggregate at ui.ts:3158.
      const _updateNsSweepBanner = () => {
        const banner = _idleOverlay?.querySelector('#ski-idle-ns-sweep') as HTMLElement | null;
        const amtEl = _idleOverlay?.querySelector('#ski-idle-ns-sweep-amt') as HTMLElement | null;
        if (!banner || !amtEl) return;
        const ns = app.nsBalance ?? 0;
        const nsTokenUsd = getTokenPrice('NS') ?? 0;
        const usd = ns * nsTokenUsd;
        // USD dust floor: < $1 of NS isn't worth a sweep tx's gas.
        // Hides the banner entirely for dust holdings.
        if (usd < 1) {
          banner.setAttribute('hidden', '');
          return;
        }
        amtEl.textContent = Math.round(usd).toLocaleString();
        banner.removeAttribute('hidden');
      };

      const _idleNsSweepBtn = _idleOverlay.querySelector('#ski-idle-ns-sweep-btn') as HTMLButtonElement | null;
      _idleNsSweepBtn?.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (_idleNsSweepBtn.disabled) return;
        _idleNsSweepBtn.disabled = true;
        const origHtml = _idleNsSweepBtn.innerHTML;
        _idleNsSweepBtn.innerHTML = '<span class="ski-idle-ns-sweep-icon">\u23f3</span><span class="ski-idle-ns-sweep-label">Sweeping\u2026</span>';
        try {
          const helper = (window as unknown as { ski?: { sweepNsToCache?: () => Promise<{ swept: number; digest: string | null } | null> } }).ski?.sweepNsToCache;
          if (!helper) throw new Error('Sweep helper unavailable');
          const r = await helper();
          if (r && r.digest) {
            showToast(`\u{1F9F9} Swapped ${r.swept} NS to USDC`);
            _idleNsSweepBtn.innerHTML = '<span class="ski-idle-ns-sweep-icon">\u2705</span><span class="ski-idle-ns-sweep-label">Swept</span>';
            setTimeout(() => {
              const banner = _idleOverlay?.querySelector('#ski-idle-ns-sweep') as HTMLElement | null;
              banner?.setAttribute('hidden', '');
              if (_idleNsSweepBtn) {
                _idleNsSweepBtn.innerHTML = origHtml;
                _idleNsSweepBtn.disabled = false;
              }
            }, 2000);
            // Force a balance refresh so app.nsBalance reflects the sweep
            setTimeout(() => { try { void (window as any).ski?.refreshBalances?.(); } catch {} }, 3000);
          } else {
            showToast('Nothing to sweep');
            _idleNsSweepBtn.innerHTML = origHtml;
            _idleNsSweepBtn.disabled = false;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/reject|cancel/i.test(msg)) showToast(`Sweep failed: ${msg.slice(0, 100)}`);
          _idleNsSweepBtn.innerHTML = origHtml;
          _idleNsSweepBtn.disabled = false;
        }
      });

      // Lombre — keep the squid button + Rumble CTA in sync with SUIAMI
      // roster health. Fires on wallet-state change (new address) and
      // after a successful rumble. Adds `is-rumbled` / `is-incomplete`
      // classes so the CSS drives the vantablack-inverted state and
      // the exclamation pip.
      let _lastRosterHealthAddr: string | null = null;
      let _lastRosterHealth: RosterHealth | null = null;
      const ROW_CHAIN_CLASSES: Array<{ sel: string; chain: string }> = [
        { sel: '.ski-idle-addr-line--btc', chain: 'btc' },
        { sel: '.ski-idle-addr-line--sol', chain: 'sol' },
        { sel: '.ski-idle-addr-line--eth', chain: 'eth' },
        { sel: '.ski-idle-addr-line--base', chain: 'base' },
        { sel: '.ski-idle-addr-line--tron', chain: 'tron' },
      ];
      const _applyAddrRowBadges = (h: RosterHealth) => {
        for (const { sel, chain } of ROW_CHAIN_CLASSES) {
          const rows = document.querySelectorAll<HTMLElement>(sel);
          const rostered = chainIsRostered(h, chain);
          for (const row of rows) {
            // Skip dark placeholder rows (viewing another identity without
            // a SUIAMI proof) — those don't carry a real address.
            if (row.classList.contains('ski-idle-addr-dark')) {
              row.classList.remove('is-rostered', 'is-unpublished');
              continue;
            }
            row.classList.toggle('is-rostered', rostered);
            row.classList.toggle('is-unpublished', !rostered);
          }
        }
      };
      let _applyingRosterHealth = false;
      const _applyRosterHealthClasses = (h: RosterHealth) => {
        // Reentrancy guard — this function mutates subtree (innerHTML of
        // the SUIAMI chip), which the MutationObserver is watching;
        // without the flag, a single call ends up re-entering via the
        // observer in an infinite loop the moment the chip's content
        // changes.
        if (_applyingRosterHealth) return;
        _applyingRosterHealth = true;
        try {
          const squidBtns = document.querySelectorAll<HTMLElement>('.ski-idle-quick-btn--squid');
          const rumbleBtn = document.getElementById('ski-idle-rumble');
          for (const btn of squidBtns) {
            btn.classList.toggle('is-incomplete', h.incomplete);
            btn.classList.toggle('is-rumbled', h.rumbled);
          }
          if (rumbleBtn) rumbleBtn.classList.toggle('is-incomplete', h.incomplete);
          const targetHtml = h.incomplete ? '\u{1F58B} SCRIBE SUIAMI' : '✓ SUIAMI';
          const targetTitle = h.incomplete
            ? `Scribe ${h.missingChains.join(', ')} to roster`
            : 'Click to copy SUIAMI proof';
          const suiamiChips = document.querySelectorAll<HTMLElement>('.ski-idle-addr-suiami');
          for (const chip of suiamiChips) {
            if (chip.classList.contains('ski-idle-addr-suiami--join')) continue;
            chip.classList.toggle('is-incomplete', h.incomplete);
            // Idempotent writes — only touch innerHTML/title if they
            // differ from target. Doubles as a second safety net against
            // the observer loop even if the reentrancy flag races.
            if (chip.innerHTML !== targetHtml) chip.innerHTML = targetHtml;
            if (chip.getAttribute('title') !== targetTitle) chip.setAttribute('title', targetTitle);
          }
          _applyAddrRowBadges(h);
        } finally {
          _applyingRosterHealth = false;
        }
      };
      // Expose so the addr-row renderer can re-apply badges after it
      // overwrites innerHTML (badges are CSS pseudo-elements but the
      // is-rostered / is-unpublished classes live on the parent line,
      // which gets blown away on re-render).
      (window as unknown as { __skiReapplyRosterBadges?: () => void })
        .__skiReapplyRosterBadges = () => {
          if (_lastRosterHealth) _applyAddrRowBadges(_lastRosterHealth);
        };
      const _syncRosterHealth = async (force = false) => {
        const ws = getState();
        const addr = ws.address;
        if (!addr) {
          _lastRosterHealthAddr = null;
          _lastRosterHealth = null;
          _applyRosterHealthClasses({ found: false, capCount: 0, publishedChains: [], missingChains: [], incomplete: false, rumbled: false });
          return;
        }
        if (!force && addr === _lastRosterHealthAddr && _lastRosterHealth) return;
        _lastRosterHealthAddr = addr;
        try {
          const h = await rosterHealth(addr);
          if (getState().address !== addr) return;
          _lastRosterHealth = h;
          _applyRosterHealthClasses(h);
        } catch { /* keep prior state on error */ }
      };
      subscribe(() => { void _syncRosterHealth(); });
      window.addEventListener('ski:rumble-complete', () => { void _syncRosterHealth(true); });
      window.addEventListener('ski:roster-updated', () => { void _syncRosterHealth(true); });
      // Network-resume whip: on tab visibility + online, revalidate so
      // external changes (another device rumbled the same identity)
      // reflect without a reload.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void _syncRosterHealth(true);
      });
      window.addEventListener('online', () => { void _syncRosterHealth(true); });
      // Low-freq polling whip — idempotent and cheap (single RPC hit).
      setInterval(() => { if (document.visibilityState === 'visible') void _syncRosterHealth(true); }, 60_000);
      // MutationObserver whip — reapply row badges every time the addr-
      // row markup is rebuilt. Covers all 6 innerHTML render paths
      // (own wallet, dark placeholder, SUIAMI-reveal, detail pane, etc.)
      // without touching each call site. Idempotent: re-running the
      // class toggles against the cached health is free.
      // Observe the whole overlay subtree (or document.body as fallback).
      // .ski-idle-addr-row elements are swapped in/out as the addr card
      // re-renders, so observing those nodes directly misses the later
      // chip creation. Watching a stable root with subtree:true catches
      // every markup swap and keeps the SUIAMI chip / row classes in
      // sync immediately — no 60s polling wait.
      const _reapplyObserver = new MutationObserver((muts) => {
        if (!_lastRosterHealth) return;
        // Only react to changes that touched addr/chip nodes — avoids
        // re-running on every unrelated DOM tweak.
        for (const m of muts) {
          const target = m.target as Element | null;
          const added = Array.from(m.addedNodes) as Element[];
          if (
            (target?.closest?.('.ski-idle-addr-row, .ski-idle-addr-suiami')) ||
            added.some((n) => n.nodeType === 1 && (
              (n as Element).matches?.('.ski-idle-addr-line, .ski-idle-addr-suiami') ||
              (n as Element).querySelector?.('.ski-idle-addr-line, .ski-idle-addr-suiami')
            ))
          ) {
            _applyRosterHealthClasses(_lastRosterHealth);
            return;
          }
        }
      });
      const _observeRoot = _idleOverlay ?? document.body;
      _reapplyObserver.observe(_observeRoot, { childList: true, subtree: true });
      // The SUIAMI chip starts Rumble when some addresses aren't published yet.
      const _runScribeAll = () => {
        if (!getState().address) { showToast('Connect wallet first'); return; }
        const rumbleBtn = document.getElementById('ski-idle-rumble') as HTMLButtonElement | null;
        if (rumbleBtn) rumbleBtn.click();
        else showToast('Some of your addresses are not published yet');
      };
      document.addEventListener('click', (ev) => {
        const t = ev.target as HTMLElement | null;
        if (!t) return;
        const chip = t.closest('.ski-idle-addr-suiami.is-incomplete') as HTMLElement | null;
        if (!chip) return;
        ev.stopPropagation();
        ev.preventDefault();
        _runScribeAll();
      }, true);
      void _syncRosterHealth();

      // Lombre Mega Drain — label status self-heal whips.
      // Fixes the stale `nsAvail` case where the initial lookup fails
      // or gets overwritten mid-flight and the status diamond shows
      // the "unknown" variant indefinitely.
      const _refreshLabelStatus = () => {
        const label = (nsLabel || '').trim().toLowerCase();
        if (label.length < 3) return;
        void fetchAndShowNsPrice(label, { force: true });
      };
      // Click the status diamond to force refresh.
      if (_idleStatusEl) {
        _idleStatusEl.addEventListener('click', (e) => {
          e.stopPropagation();
          _refreshLabelStatus();
        });
        (_idleStatusEl as HTMLElement).style.cursor = 'pointer';
      }
      // Tab becomes visible or network comes back → force refresh any
      // typed-but-stale label. Same two listeners the roster health uses
      // but scoped to the NS label path.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') _refreshLabelStatus();
      });
      window.addEventListener('online', _refreshLabelStatus);

      const _updateIdleStatus = () => {
        if (!_idleStatusEl || !_idleActionBtn) return;
        _updateNsSweepBanner();
        const label = nsLabel.trim();
        const validLabel = isValidNsLabel(label);
        const ws = getState();
        const inRoster = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === label);
        // Also detect ownership via resolved NFT owner matching connected wallet
        const ownerMatch = nsNftOwner && ws.address && normalizeSuiAddress(nsNftOwner) === normalizeSuiAddress(ws.address);
        const isOwned = validLabel && (inRoster || ownerMatch || nsAvail === 'owned');
        const hasListing = validLabel && !!(nsKioskListing || nsTradeportListing);
        // Invalid label → black diamond, no action
        const variant: SkiDotVariant = !validLabel ? 'black-diamond'
          : (hasListing && !isOwned) ? 'orange-triangle'
          : (nsAvail === 'owned' || nsAvail === 'taken') ? 'blue-square'
          : nsAvail === 'available' ? 'green-circle'
          : nsAvail === 'grace' ? 'red-hexagon'
          : 'black-diamond';
        _idleStatusEl.innerHTML = _nsStatusSvg(variant);
        // Dynamic tooltip
        if (validLabel && isOwned) {
          const _addr = ws.address ?? '';
          const _shortAddr = _addr ? `${_addr.slice(0, 6)}...${_addr.slice(-4)}` : '';
          (_idleStatusEl as HTMLElement).title = `Set ${label}.sui as primary name for ${_shortAddr}`;
        } else if (validLabel && (nsAvail === 'taken' || nsAvail === 'grace')) {
          const _tAddr = nsTargetAddress || nsNftOwner || '';
          const _shortT = _tAddr ? `${_tAddr.slice(0, 6)}...${_tAddr.slice(-4)}` : '';
          (_idleStatusEl as HTMLElement).title = _shortT ? `${label}.sui resolves to ${_shortT}` : `${label}.sui`;
        } else {
          (_idleStatusEl as HTMLElement).title = validLabel ? `${label}.sui` : '';
        }

        const _iamName = label || app.suinsName?.replace(/\.sui$/, '') || 'you';
        if (!label || !validLabel) {
          _idleActionBtn.textContent = 'SUIAMI';
          _idleActionBtn.className = 'ski-idle-ns-action ski-idle-ns-action--suiami';
          _idleActionBtn.title = `SUIAMI? I AM ${_iamName}`;
          _idleActionBtn.disabled = !app.suinsName;
        } else if (hasListing && !isOwned) {
          const listing = _nsListing();
          if (listing) {
            const suiAmt = Number(BigInt(listing.priceMist)) / 1e9;
            const fee = listing.source === 'tradeport' ? suiAmt * 0.03 : 0;
            const totalSui = suiAmt + fee;
            const usdVal = suiPriceCache ? (totalSui * suiPriceCache.price) : null;
            const priceStr = usdVal != null ? `$${usdVal.toFixed(2)}` : `${totalSui.toFixed(2)} SUI`;
            const _totalSpendable = (app.usd ?? 0);
            const canAfford = usdVal != null ? _totalSpendable >= usdVal : false;
            _idleActionBtn.textContent = 'TRADE';
            _idleActionBtn.className = canAfford
              ? 'ski-idle-ns-action ski-idle-ns-action--trade'
              : 'ski-idle-ns-action ski-idle-ns-action--trade-unaffordable';
            _idleActionBtn.title = canAfford
              ? `Trade ${priceStr} for ${label}.sui`
              : `Insufficient balance — ${priceStr}`;
            _idleActionBtn.disabled = !canAfford;
          }
        } else if (nsAvail === 'available') {
          const _mintCost = nsPriceUsd ?? standardNamePriceUsd(label);
          if (_canAffordMint(_mintCost)) {
            _idleActionBtn.textContent = 'MINT';
            _idleActionBtn.className = 'ski-idle-ns-action ski-idle-ns-action--mint';
            _idleActionBtn.title = `Mint ${label}.sui`;
            _idleActionBtn.disabled = false;
  
          } else {
            _idleActionBtn.textContent = 'MINT';
            _idleActionBtn.className = 'ski-idle-ns-action ski-idle-ns-action--trade-unaffordable';
            _idleActionBtn.title = `You need $${_mintCost.toFixed(2)} in USDC or SUI, plus a little SUI for the network fee`;
            _idleActionBtn.disabled = true;
          }
        } else if (nsAvail === 'grace') {
          _idleActionBtn.textContent = 'Grace';
          _idleActionBtn.className = 'ski-idle-ns-action ski-idle-ns-action--suiami';
          _idleActionBtn.title = `${label}.sui is in its grace period`;
          _idleActionBtn.disabled = true;
        } else if (nsAvail === 'taken' && !isOwned) {
          // Check if Storm exists for this conversation. Group ID is
          // address-keyed (nsTargetAddress resolved during the NS lookup);
          // empty string falls through to an inert gid that won't hit
          // the storm-exists cache. Uses the same short-hash format as
          // makeThunderGroupId so sync previews match async sends.
          const _meHex = (getState().address || '').toLowerCase().replace(/^0x/, '').slice(0, 14);
          const _tgtHex = (nsTargetAddress || '').toLowerCase().replace(/^0x/, '').slice(0, 14);
          const _gid = (_meHex && _tgtHex) ? `t-${[_meHex, _tgtHex].sort().join('')}` : '';
          const _hasStorm = _stormExistsCache[_gid] === true;
          if (_gid && !_stormExistsCache[_gid]) _checkStormExists(_gid);
          _idleActionBtn.textContent = _hasStorm ? 'Storm \u26a1' : 'Storm';
          _idleActionBtn.className = _hasStorm ? 'ski-idle-ns-action ski-idle-ns-action--thunder' : 'ski-idle-ns-action ski-idle-ns-action--storm';
          _idleActionBtn.title = _hasStorm ? `Seal-encrypted Storm with ${label}` : `Open Storm with ${label} (creates on first message)`;
          _idleActionBtn.disabled = false;
        } else if (isOwned) {
          // Ownership doesn't imply identity. If I own the NFT but
          // the target address is a DIFFERENT wallet, @name sends
          // route to that wallet — so this is a Storm-with-another-
          // wallet, not a SUIAMI self-claim. Only paint SUIAMI when
          // the target actually resolves back to me (or isn't set).
          const _myAddrLc = (ws.address || '').toLowerCase();
          const _tgtLc = (nsTargetAddress || '').toLowerCase();
          const _targetIsSelf = !_tgtLc || _tgtLc === _myAddrLc;
          if (!_targetIsSelf) {
            // Cross-wallet: build the deterministic pair-keyed storm
            // gid from (me, target) and surface the same Storm button
            // we use for 'taken && !isOwned'. Opaque, not transparent.
            const _meHex = _myAddrLc.replace(/^0x/, '').slice(0, 14);
            const _tgtHex = _tgtLc.replace(/^0x/, '').slice(0, 14);
            const _gid = (_meHex && _tgtHex) ? `t-${[_meHex, _tgtHex].sort().join('')}` : '';
            const _hasStorm = _stormExistsCache[_gid] === true;
            if (_gid && !_stormExistsCache[_gid]) _checkStormExists(_gid);
            _idleActionBtn.textContent = _hasStorm ? 'Storm \u26a1' : 'Storm';
            _idleActionBtn.className = _hasStorm ? 'ski-idle-ns-action ski-idle-ns-action--thunder' : 'ski-idle-ns-action ski-idle-ns-action--storm';
            _idleActionBtn.title = _hasStorm ? `Seal-encrypted Storm with ${label}` : `Open Storm with ${label} (creates on first message)`;
            _idleActionBtn.disabled = false;
          } else {
            const _hasProof = _suiamiVerifyHtml.includes('verified');
            _idleActionBtn.textContent = _hasProof ? 'SUIAMI \u2713' : 'SUIAMI';
            _idleActionBtn.className = 'ski-idle-ns-action ski-idle-ns-action--suiami-active';
            _idleActionBtn.title = _hasProof ? `SUIAMI verified \u2014 ${_iamName}.sui` : `SUIAMI? I AM ${_iamName}`;
            _idleActionBtn.disabled = false;
          }
        } else {
          _idleActionBtn.textContent = 'SUIAMI';
          _idleActionBtn.className = 'ski-idle-ns-action ski-idle-ns-action--suiami';
          _idleActionBtn.title = `SUIAMI? I AM ${_iamName}`;
          _idleActionBtn.disabled = true;
        }

        // Update price row
        const priceRow = _idleOverlay?.querySelector('#ski-idle-price') as HTMLElement | null;
        const priceText = _idleOverlay?.querySelector('#ski-idle-price-text') as HTMLElement | null;
        if (priceRow && priceText) {
          if (!label || (!nsPriceUsd && !hasListing)) {
            priceRow.hidden = true;
          } else if (hasListing && !isOwned) {
            const listing = _nsListing();
            if (listing) {
              const suiAmt = Number(BigInt(listing.priceMist)) / 1e9;
              const fee = listing.source === 'tradeport' ? suiAmt * 0.03 : 0;
              const totalSui = suiAmt + fee;
              const usdVal = suiPriceCache ? (totalSui * suiPriceCache.price) : null;
              const _canAfford = usdVal != null ? (app.usd ?? 0) >= usdVal : false;
              if (_canAfford) {
                priceText.textContent = usdVal != null ? `$${usdVal.toFixed(2)}` : `${totalSui.toFixed(2)} SUI`;
                priceText.style.color = '';
              } else {
                priceText.innerHTML = usdVal != null
                  ? `<span style="color:#ef4444">$</span>${usdVal.toFixed(2)}`
                  : `${totalSui.toFixed(2)} SUI`;
                priceText.style.color = '';
              }
              priceRow.hidden = false;
              // Listed-not-owned: forward hover/click to the TRADE action
              // button instead of doing the owned-state Transfer morph.
              priceRow.dataset.mode = 'listed';
              priceRow.style.cursor = 'pointer';
              priceRow.onmouseenter = () => _idleActionBtn?.classList.add('ski-idle-ns-action--hot');
              priceRow.onmouseleave = () => _idleActionBtn?.classList.remove('ski-idle-ns-action--hot');
              priceRow.onclick = (ev) => { ev.stopPropagation(); _idleActionBtn?.click(); };
            }
          } else if (nsAvail === 'available' && nsPriceUsd) {
            priceText.textContent = `$${Math.round(nsPriceUsd)}`;
            priceRow.hidden = false;
          } else if (isOwned) {
            const _icon = priceRow.querySelector('.ski-idle-context-icon') as HTMLElement | null;
            priceText.textContent = 'Owned';
            priceRow.hidden = false;
            priceRow.style.cursor = 'pointer';
            priceRow.dataset.mode = 'owned';
            // Hover: morph to green "Transfer" pill
            priceRow.onmouseenter = () => {
              if (priceRow.dataset.mode === 'transfer-input') return;
              priceText.textContent = 'Transfer';
              priceText.style.color = '#fff';
              priceRow.style.background = 'rgba(34,197,94,0.25)';
              priceRow.style.padding = '2px 10px';
              priceRow.style.borderRadius = '10px';
              priceRow.style.border = '1px solid rgba(34,197,94,0.5)';
              if (_icon) _icon.style.display = 'none';
            };
            priceRow.onmouseleave = () => {
              if (priceRow.dataset.mode === 'transfer-input') return;
              priceText.textContent = 'Owned';
              priceText.style.color = '';
              priceRow.style.background = '';
              priceRow.style.padding = '';
              priceRow.style.borderRadius = '';
              priceRow.style.border = '';
              if (_icon) _icon.style.display = '';
            };
            priceRow.onclick = (ev) => {
              ev.stopPropagation();
              if (priceRow.dataset.mode === 'transfer-input') return;
              priceRow.dataset.mode = 'transfer-input';
              priceRow.onmouseenter = null;
              priceRow.onmouseleave = null;
              const _blueSquareSvg = `<svg viewBox="0 0 16 16" width="12" height="12" style="flex-shrink:0"><rect x="1" y="1" width="14" height="14" rx="2" fill="#4da2ff" stroke="#fff" stroke-width="1.2"/></svg>`;
              const _blackDiamondSvg = `<svg viewBox="0 0 16 16" width="12" height="12" style="flex-shrink:0"><polygon points="8,1 15,8 8,15 1,8" fill="#1e1e2e" stroke="#fff" stroke-width="1.2"/></svg>`;
              const _emptySvg = `<svg viewBox="0 0 16 16" width="12" height="12" style="flex-shrink:0;opacity:0.3"><circle cx="8" cy="8" r="6" fill="none" stroke="#64748b" stroke-width="1.2" stroke-dasharray="3 2"/></svg>`;
              // Show transfer input row in the context area
              priceRow.style.background = 'rgba(10,10,15,0.85)';
              priceRow.style.padding = '3px 6px';
              priceRow.style.borderRadius = '8px';
              priceRow.style.border = '1px solid rgba(34,197,94,0.3)';
              priceRow.innerHTML = `<span id="ski-transfer-shape">${_emptySvg}</span><input id="ski-transfer-target" type="text" placeholder="name.sui or 0x..." spellcheck="false" autocomplete="off" style="all:unset;flex:1;font-size:0.7rem;color:#fff;min-width:0"><button id="ski-transfer-cancel" type="button" style="all:unset;cursor:pointer;color:rgba(255,255,255,0.35);font-size:0.55rem;padding:0 2px">\u2715</button>`;
              const _tInp = priceRow.querySelector('#ski-transfer-target') as HTMLInputElement;
              const _shape = priceRow.querySelector('#ski-transfer-shape') as HTMLElement;
              _tInp?.addEventListener('click', (e) => e.stopPropagation());
              // Morph SUIAMI → disabled Transfer button
              if (_idleActionBtn) {
                _idleActionBtn.textContent = 'Transfer';
                _idleActionBtn.className = 'ski-idle-ns-action ski-idle-ns-action--suiami';
                _idleActionBtn.style.background = 'rgba(34,197,94,0.2)';
                _idleActionBtn.style.borderColor = 'rgba(34,197,94,0.5)';
                _idleActionBtn.style.color = '#4ade80';
                _idleActionBtn.disabled = true;
              }
              // Update shape + enable Transfer as user types
              _tInp?.addEventListener('input', (e) => {
                e.stopPropagation();
                const v = (_tInp.value || '').trim();
                if (v.startsWith('0x') && v.length >= 42) {
                  _shape.innerHTML = _blackDiamondSvg;
                  if (_idleActionBtn) _idleActionBtn.disabled = false;
                } else if (v.length >= 3 && !v.startsWith('0x')) {
                  _shape.innerHTML = _blueSquareSvg;
                  if (_idleActionBtn) _idleActionBtn.disabled = false;
                } else {
                  _shape.innerHTML = _emptySvg;
                  if (_idleActionBtn) _idleActionBtn.disabled = true;
                }
              });
              _tInp?.focus();
              // Restore function
              const _restoreInput = () => {
                priceRow.dataset.mode = 'owned';
                priceRow.style.background = '';
                priceRow.style.padding = '';
                priceRow.style.borderRadius = '';
                priceRow.style.border = '';
                priceRow.innerHTML = `<svg class="ski-idle-context-icon" viewBox="0 0 16 16" width="14" height="14"><rect x="1" y="1" width="14" height="14" rx="2" fill="#4da2ff" stroke="#fff" stroke-width="1.2"/></svg><span class="ski-idle-context-text" id="ski-idle-price-text">Owned</span>`;
                if (_idleActionBtn) {
                  _idleActionBtn.style.background = '';
                  _idleActionBtn.style.borderColor = '';
                  _idleActionBtn.style.color = '';
                  _idleActionBtn.onclick = null;
                }
                _updateIdleStatus();
              };
              // Cancel
              priceRow.querySelector('#ski-transfer-cancel')?.addEventListener('click', (ce) => { ce.stopPropagation(); _restoreInput(); });
              // Keyboard
              _tInp?.addEventListener('keydown', (ke) => {
                ke.stopPropagation();
                if (ke.key === 'Escape') { _restoreInput(); return; }
                if (ke.key === 'Enter') { ke.preventDefault(); _doTransfer(_restoreInput); }
              });
              // Transfer button click
              if (_idleActionBtn) {
                _idleActionBtn.onclick = (be) => { be.stopPropagation(); _doTransfer(_restoreInput); };
              }
              // Transfer
              const _doTransfer = async (restore: () => void) => {
                const target = (priceRow.querySelector('#ski-transfer-target') as HTMLInputElement)?.value?.trim() || '';
                if (!target) return;
                if (_idleActionBtn) { _idleActionBtn.disabled = true; _idleActionBtn.textContent = '\u2026'; }
                try {
                  const ws = getState();
                  if (!ws.address) throw new Error('No wallet');
                  let targetAddr = target;
                  if (!target.startsWith('0x')) {
                    const bare = target.replace(/\.sui$/, '');
                    const resolveRes = await fetch('https://sui-rpc.publicnode.com', {
                      method: 'POST', headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'suix_resolveNameServiceAddress', params: [`${bare}.sui`] }),
                    });
                    const resolveData = await resolveRes.json() as { result?: string };
                    if (!resolveData.result) throw new Error(`${bare}.sui not found`);
                    targetAddr = resolveData.result;
                  }
                  const { tx: transferTx } = await buildTransferNftTx(ws.address, label, targetAddr);
                  const result = await signAndExecuteTransaction(transferTx);
                  if (!result.digest) throw new Error('No digest');
                  showToast(`${label}.sui transferred to ${target} \u2713`);
                  const _transferredIdx = nsOwnedDomains.findIndex(d => d.name.replace(/\.sui$/, '').toLowerCase() === label);
                  if (_transferredIdx >= 0) nsOwnedDomains.splice(_transferredIdx, 1);
                  nsAvail = 'taken';
                  nsNftOwner = targetAddr;
                  nsTargetAddress = targetAddr;
                  restore();
                  priceRow.hidden = true;
                  priceRow.onmouseenter = null;
                  priceRow.onmouseleave = null;
                  priceRow.onclick = null;
                  _updateIdleCard(label);
                  setTimeout(() => refreshPortfolio(true), 2000);
                } catch (err) {
                  const msg = err instanceof Error ? err.message : 'Transfer failed';
                  if (!msg.toLowerCase().includes('reject')) showToast(msg);
                  if (_idleActionBtn) { _idleActionBtn.disabled = false; _idleActionBtn.textContent = 'Transfer'; }
                }
              };
            };
          } else {
            priceRow.hidden = true;
          }
        }
      };

      // Track storms the user has explicitly closed via the Storm
      // button so the auto-open path doesn't immediately re-open them.
      // Keyed by bare name (lowercase). Cleared when a fresh open is
      // intentionally triggered (Storm button / quick-action lightning).
      const _userClosedStorms = new Set<string>();

      const _renderThunderComposePreview = () => {
        const raw = _idleThunderInput?.value.trim() || '';
        const draft = _parseThunderCompose(raw);
        _thunderComposeDraft = draft;
        const isQuestMode = _idleThunderSend?.dataset.questMode === '1';

        // Purge button visibility — runs on EVERY preview cycle,
        // regardless of which branch below we end up in. The button
        // only makes sense when the convo is open with at least one
        // bubble to purge. (Was previously gated inside the empty-
        // input branch, so if preview ran while the convo was still
        // loading, the button stayed hidden indefinitely.)
        if (_idleStormPurgeBtn) {
          const _convoOpenForPurge = !!(_idleOverlay?.querySelector('#ski-idle-thunder-convo:not([hidden])'));
          const _hasBubblesForPurge = !!(_idleOverlay?.querySelector('#ski-idle-thunder-convo .ski-idle-bubble'));
          const _showPurge = _convoOpenForPurge && _hasBubblesForPurge;
          if (_showPurge) _idleStormPurgeBtn.removeAttribute('hidden');
          else _idleStormPurgeBtn.setAttribute('hidden', '');
          // Hide clear button when purge is visible to avoid duplicate ×
          if (_idleClearBtn) _idleClearBtn.style.display = _showPurge ? 'none' : '';
        }

        if (!raw || !draft) {
          _thunderComposeConfirmedRaw = '';
          _thunderComposeStage = 'idle';
          if (_idleThunderSend && !isQuestMode) {
            const _curTarget = (nsLabel || '').toLowerCase();
            const _curMeHex = (getState().address || '').toLowerCase().replace(/^0x/, '').slice(0, 14);
            const _curTgtHex = (nsTargetAddress || '').toLowerCase().replace(/^0x/, '').slice(0, 14);
            const _curGid = _curMeHex && _curTgtHex ? `t-${[_curMeHex, _curTgtHex].sort().join('')}` : '';
            if (_curGid) _checkStormExists(_curGid);
            const _curHasStorm = _curGid ? _stormExistsCache[_curGid] === true : true;
            const _convoVisible = !!(_idleOverlay?.querySelector('#ski-idle-thunder-convo:not([hidden])'));
            // Purge button visibility is handled at the top of this
            // function — runs unconditionally on every preview cycle.
            // Auto-open the storm when we know it exists on-chain and
            // the convo isn't already visible. User-closed convos are
            // tracked separately so we don't fight a manual close.
            if (_curHasStorm && !_convoVisible && _curTarget && !_userClosedStorms.has(_curTarget)) {
              _expandIdleConvo(_curTarget).catch(() => {});
            }
            // Icon depends on whether the storm is open in the UI. If
            // the convo panel is already visible and decrypted, the
            // button represents "thunder" (ready to fire) — ⚡ bolt +
            // "Thunder <name>" tooltip. Otherwise ⛈️ "open storm".
            _idleThunderSend.innerHTML = _convoVisible ? '\u26a1' : '\u26c8\ufe0f';
            _idleThunderSend.title = _convoVisible
              ? `Thunder ${_curTarget}`
              : (_curHasStorm ? `Open Storm to ${_curTarget}` : `Create Storm with ${_curTarget}`);
            _idleThunderSend.disabled = false;
            // Input always enabled — $ transfers don't need a Storm
            if (_idleThunderInput) {
              _idleThunderInput.disabled = false;
              _idleThunderInput.placeholder = '';
            }
          }
          return;
        }

        if (draft.raw !== _thunderComposeConfirmedRaw && _thunderComposeStage !== 'sending') {
          _thunderComposeStage = 'preview';
        } else if (_thunderComposeStage !== 'sending') {
          _thunderComposeStage = 'confirmed';
        }

        // Check if Storm exists for the current conversation. Address-
        // keyed, short-hash form matching makeThunderGroupId.
        const _meHex = (getState().address || '').toLowerCase().replace(/^0x/, '').slice(0, 14);
        const firstRecip = (draft.recipients[0] || '').toLowerCase();
        const _tgtHex = (firstRecip && firstRecip === (nsLabel || '').toLowerCase())
          ? (nsTargetAddress || '').toLowerCase().replace(/^0x/, '').slice(0, 14)
          : '';
        const groupId = (_meHex && _tgtHex) ? `t-${[_meHex, _tgtHex].sort().join('')}` : '';
        if (groupId) _checkStormExists(groupId);
        const hasStorm = groupId ? _stormExistsCache[groupId] === true : false;
        const stormChecking = groupId ? _stormExistsCache[groupId] === 'checking' : false;

        if (_idleThunderSend && !isQuestMode && _thunderComposeStage !== 'sending') {
          // Balance check — insufficient funds turns amount red
          const userBal = app.usd ?? 0;
          const overBudget = draft.amount !== undefined && draft.amount > userBal;

          if (draft.amount !== undefined && firstRecip) {
            // Amount mode — paper airplane, details in tooltip
            _idleThunderSend.innerHTML = '\u27A4';
            _idleThunderSend.title = overBudget ? `Insufficient balance ($${Math.round(userBal)} available)` : draft.amountError || `Send $${draft.amount} to ${firstRecip}`;
            _idleThunderSend.disabled = !!draft.error || !!draft.amountError || overBudget;
          } else if (_thunderComposeStage === 'confirmed') {
            _idleThunderSend.innerHTML = draft.amount !== undefined ? '\u27A4' : '\u26a1 Send';
            _idleThunderSend.title = draft.amount !== undefined ? `Send $${draft.amount} to ${firstRecip}` : draft.amountError || 'Encrypt and send Thunder';
            _idleThunderSend.disabled = !!draft.error || !!draft.amountError;
          } else if (!hasStorm && !stormChecking && groupId && _stormExistsCache[groupId] === false) {
            _idleThunderSend.innerHTML = '\u26c8\ufe0f';
            const _myN = (app.suinsName || '').replace(/\.sui$/, '');
            _idleThunderSend.title = `Encrypt a Storm between ${_myN} and ${firstRecip}`;
            _idleThunderSend.disabled = !!draft.error;
          } else {
            _idleThunderSend.innerHTML = '\u26a1';
            _idleThunderSend.title = draft.error ? 'Need a recipient (@name)' : draft.amountError || `Open Storm to ${firstRecip || nsLabel || ''}`;
            _idleThunderSend.disabled = !!draft.error || !!draft.amountError;
          }
          const isAmtMode = draft.amount !== undefined && !!firstRecip;
          _idleThunderSend.classList.toggle('ski-idle-thunder-send--amt', isAmtMode && !overBudget && !draft.amountError);
          _idleThunderSend.classList.toggle('ski-idle-thunder-send--amt-error', isAmtMode && (!!draft.amountError || overBudget));
          // Toggle red mode on input when over budget
          _idleThunderInputEl?.classList.toggle('ski-idle-thunder-input--over', overBudget);
        }
      };

      // Pause GIF while typing, resume on blur
      const _gifImg = _idleOverlay.querySelector('.ski-idle-img') as HTMLVideoElement | null;
      const _pauseGif = () => { if (_gifImg) try { _gifImg.pause(); } catch {} };
      const _resumeGif = () => { if (_gifImg) try { _gifImg.play(); } catch {} };
      const _freezeGif = () => {
        if (_gifImg) try { _gifImg.pause(); } catch {}
        _idleOverlay?.querySelector('#ski-idle-thunder-convo')?.classList.add('ski-idle-thunder-convo--frozen');
      };
      const _unfreezeGif = () => {
        if (_gifImg) try { _gifImg.play(); } catch {}
        _idleOverlay?.querySelector('#ski-idle-thunder-convo')?.classList.remove('ski-idle-thunder-convo--frozen');
      };


      let _cardCacheKey = ''; // tracks what's currently rendered to avoid redundant updates
      let _cardBalCache: { addr: string; usd: number; ts: number } | null = null;
      let _cardCurrentName = ''; // tracks which name the card is showing
      // When a storm conversation is actively open, this holds the
      // counterparty's bare name. The card uses it as the authority
      // so the wallet/balance displayed match who the user is
      // messaging — NOT the user's own primary name. Cleared when
      // the storm is closed / dismissed.
      let _activeStormCounterparty = '';
      // And their resolved 0x address (from SuiNS target) so the
      // card's balance fetch hits the right wallet even when
      // nsTargetAddress / nsNftOwner point at an unrelated name.
      let _activeStormCounterpartyAddr = '';
      const _CARD_BAL_TTL = 60_000; // 1 min in-memory cache
      const _CARD_BAL_PERSIST_TTL = 30 * 60 * 1000; // 30 min localStorage cache
      // v2 bump: v1 entries baked with the SUI-price=0 bug need to be
      // invalidated so recalled funds reappear without waiting for the
      // 30-min persist TTL.
      const _CARD_BAL_KEY = (label: string) => `ski:card-bal:v2:${label.toLowerCase()}`;
      const _loadCardBalPersisted = (label: string): { usd: number; addr: string } | null => {
        try {
          const raw = localStorage.getItem(_CARD_BAL_KEY(label));
          if (!raw) return null;
          const parsed = JSON.parse(raw) as { usd: number; addr: string; ts: number };
          if (typeof parsed?.usd !== 'number' || Date.now() - (parsed.ts ?? 0) > _CARD_BAL_PERSIST_TTL) return null;
          return { usd: parsed.usd, addr: parsed.addr || '' };
        } catch { return null; }
      };
      const _saveCardBalPersisted = (label: string, usd: number, addr: string) => {
        try { localStorage.setItem(_CARD_BAL_KEY(label), JSON.stringify({ usd, addr, ts: Date.now() })); } catch {}
      };

      interface ClaimedPasskiEthRecord {
        parent: string;
        label: string;
        fullName: string;
        ownerSui: string;
        xHandle: string | null;
        chains: { eth?: string; base?: string; btc?: string; sol?: string; sui?: string };
        texts: { 'com.twitter'?: string; description?: string; avatar?: string; url?: string };
      }
      let _claimedPasskiEth: ClaimedPasskiEthRecord | null = null;

      const _buildClientEnsClaimMsg = (params: {
        action: 'claim' | 'update';
        fullName: string;
        ownerSui: string;
        timestamp: number;
        chains?: Record<string, string | undefined>;
        texts?: Record<string, string | undefined>;
        /** Chains removed (update only); must match the server's buildEnsClaimMessage. */
        clear?: string[];
      }): string => {
        const lines = [
          `Passki ENS ${params.action === 'claim' ? 'Claim' : 'Record Update'}`,
          `Name: ${params.fullName.toLowerCase()}`,
          `Owner: ${params.ownerSui.toLowerCase()}`,
          `Timestamp: ${params.timestamp}`,
        ];
        const chainEntries = Object.entries(params.chains ?? {})
          .filter(([, v]) => Boolean(v))
          .sort(([a], [b]) => a.localeCompare(b));
        if (chainEntries.length > 0) {
          lines.push(`Chains: ${chainEntries.map(([k, v]) => `${k}=${v}`).join(',')}`);
        }
        const textEntries = Object.entries(params.texts ?? {})
          .filter(([, v]) => Boolean(v))
          .sort(([a], [b]) => a.localeCompare(b));
        if (textEntries.length > 0) {
          lines.push(`Texts: ${textEntries.map(([k, v]) => `${k}=${v}`).join(',')}`);
        }
        if (params.clear?.length) lines.push(`Clear: ${[...params.clear].sort().join(',')}`);
        return lines.join('\n');
      };

      const _openPasskiEthSheet = (prefillLabel = '') => {
        const sheet = _idleOverlay?.querySelector('#ski-passki-eth-sheet') as HTMLElement | null;
        if (!sheet) return;
        const labelInp = sheet.querySelector('#ski-eth-label') as HTMLInputElement | null;
        const ethInp = sheet.querySelector('#ski-eth-rec-eth') as HTMLInputElement | null;
        const solInp = sheet.querySelector('#ski-eth-rec-sol') as HTMLInputElement | null;
        const btcInp = sheet.querySelector('#ski-eth-rec-btc') as HTMLInputElement | null;
        const xInp = sheet.querySelector('#ski-eth-rec-x') as HTMLInputElement | null;
        const statusEl = sheet.querySelector('#ski-eth-status') as HTMLElement | null;
        const wsAddr = getState().address || '';
        let cachedIka: { eth?: string; sol?: string; btc?: string } = {};
        if (wsAddr) {
          try {
            const raw = localStorage.getItem(`ski:ika-addrs:${wsAddr}`);
            if (raw) cachedIka = JSON.parse(raw) as { eth?: string; sol?: string; btc?: string };
          } catch {}
        }
        const cleanPrefill = prefillLabel.trim().toLowerCase().replace(/\.sui$|\.passki\.eth$/i, '').replace(/_/g, '-');
        if (labelInp) labelInp.value = _claimedPasskiEth?.label || cleanPrefill || (_idleNsInput?.value || '').trim();
        if (ethInp) ethInp.value = _claimedPasskiEth?.chains?.eth || app.ethAddress || cachedIka.eth || '';
        if (solInp) solInp.value = _claimedPasskiEth?.chains?.sol || app.solAddress || cachedIka.sol || '';
        if (btcInp) btcInp.value = _claimedPasskiEth?.chains?.btc || app.btcAddress || cachedIka.btc || '';
        if (xInp) xInp.value = _claimedPasskiEth?.xHandle || _claimedPasskiEth?.texts?.['com.twitter'] || '';
        if (statusEl) {
          if (_claimedPasskiEth) {
            statusEl.innerHTML = `\u2713 Active: <strong>${esc(_claimedPasskiEth.fullName)}</strong> ($0 ETH) \u00b7 <a href="/api/ens/profile/${encodeURIComponent(_claimedPasskiEth.label)}" target="_blank" rel="noopener" style="color:#86efac;text-decoration:underline;">View live ENS JSON \u2197</a>`;
          } else {
            statusEl.textContent = 'Set official ENS records for SUI, ETH/Base, SOL & BTC with 1 Passki signature — $0 ETH required.';
          }
        }
        sheet.removeAttribute('hidden');
        sheet.setAttribute('aria-hidden', 'false');
        if (labelInp && !labelInp.value) labelInp.focus();
      };

      const _closePasskiEthSheet = () => {
        const sheet = _idleOverlay?.querySelector('#ski-passki-eth-sheet') as HTMLElement | null;
        if (!sheet) return;
        sheet.setAttribute('hidden', '');
        sheet.setAttribute('aria-hidden', 'true');
      };

      const _syncIdleNeedsNamePulse = () => {
        const needsName = Boolean(getState().address && !app.suinsName && !_claimedPasskiEth && !(_idleNsInput?.value || '').trim());
        _idleOverlay?.querySelector('.ski-idle-ns-input-wrap')?.classList.toggle('ski-idle-ns-input-wrap--needs-name', needsName);
        _idleOverlay?.querySelector('#ski-idle-ens-cta')?.classList.toggle('ski-idle-card-ens-cta--pulse', needsName);
      };

      const _focusIdleNameInput = (showHint = false) => {
        const nsRow = _idleOverlay?.querySelector('.ski-idle-ns-row') as HTMLElement | null;
        if (nsRow) {
          nsRow.classList.remove('ski-idle-ns-row--pulse');
          void nsRow.offsetWidth;
          nsRow.classList.add('ski-idle-ns-row--pulse');
        }
        // Clear any blocking Rumble progress overlay so the user sees the input & availability clearly
        const addrRow = _idleOverlay?.querySelector('#ski-idle-addr') as HTMLElement | null;
        if (addrRow && !addrRow.hasAttribute('hidden') && addrRow.querySelector('.ski-rumble-step--skip')) {
          addrRow.setAttribute('hidden', '');
          _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active');
        }
        if (_idleNsInput) {
          _idleNsInput.focus();
          _idleNsInput.select();
        }
        if (showHint) {
          showToast('Type a name for .sui or click Claim .passki.eth for a free multi-chain .eth name');
        }
      };

      const _renderIdleEnsCta = (card: HTMLElement, previewLabel = '') => {
        const dismissBtn = _idleOverlay?.querySelector('#ski-idle-card-dismiss') as HTMLElement | null;
        if (dismissBtn) dismissBtn.style.display = previewLabel ? '' : 'none';
        const cleanPreview = previewLabel.trim().toLowerCase().replace(/\.sui$/, '');
        const claimedName = _claimedPasskiEth?.fullName || '';
        const key = `cta:passki-eth:${cleanPreview}:${claimedName}`;
        if (_cardCacheKey === key) {
          _syncIdleNeedsNamePulse();
          return;
        }
        _cardCacheKey = key;
        _cardCurrentName = '';
        const needsPulse = Boolean(getState().address && !app.suinsName && !claimedName && !cleanPreview);
        const textHtml = cleanPreview
          ? `Claim <strong>${esc(cleanPreview)}.passki.eth</strong>`
          : claimedName
            ? `<strong>${esc(claimedName)}</strong>`
            : `Claim <strong>name.passki.eth</strong>`;
        const pillHtml = cleanPreview
          ? `Free \u2192`
          : claimedName
            ? `Records`
            : `\uD835\uDD4F Free`;
        card.innerHTML = `<button class="ski-idle-card-ens-cta${needsPulse ? ' ski-idle-card-ens-cta--pulse' : ''}" id="ski-idle-ens-cta" type="button" data-ens-preview="${esc(cleanPreview)}" title="Claim free .passki.eth subname & set SUI, ETH, SOL, BTC records">
          <span class="ski-idle-card-ens-diamond" aria-hidden="true">${_shapeOnlySvg(claimedName ? 'blue-square' : cleanPreview ? 'green-circle' : 'black-diamond', 18)}</span>
          <span class="ski-idle-card-ens-text">${textHtml}</span>
          <span class="ski-idle-card-ens-pill">${pillHtml}</span>
        </button>`;
        _syncIdleNeedsNamePulse();
      };

      const _updateIdleCard = (name: string) => {
        const card = _idleOverlay?.querySelector('#ski-idle-card') as HTMLElement | null;
        if (!card) return;
        const dismissBtn = _idleOverlay?.querySelector('#ski-idle-card-dismiss') as HTMLElement | null;
        // Active storm override: when the user is in an open
        // conversation, the card ALWAYS shows the counterparty so
        // the SUIAMI balance / identity matches who they're
        // messaging — not the wallet owner. This legitimately
        // diverges from `name` / `nsLabel`, which might point at
        // the user's own primary after a focus change.
        if (_activeStormCounterparty) {
          name = _activeStormCounterparty;
        }
        if (!name && !app.suinsName) {
          _renderIdleEnsCta(card);
          return;
        }
        // Show primary name card when: name matches connected wallet's primary, or no active search
        const isOwnName = !_activeStormCounterparty && name.toLowerCase() === (app.suinsName?.replace(/\.sui$/, '') || '').toLowerCase();
        // Determine effective display name and collapse roster if it changed.
        // When a storm is open, the counterparty ALWAYS wins — don't
        // fall back to the user's own primary even if nsAvail says
        // 'available' (which can happen mid-search).
        const _effectiveName = _activeStormCounterparty
          ? _activeStormCounterparty.toLowerCase()
          : ((isOwnName || nsAvail === 'available' || (!nsAvail && !name))
              ? (app.suinsName?.replace(/\.sui$/, '') || '').toLowerCase()
              : name.toLowerCase());
        if (_effectiveName && _effectiveName !== _cardCurrentName) {
          _cardCurrentName = _effectiveName;
          _rosterCache = null;
          const rp = _idleOverlay?.querySelector('#ski-idle-roster') as HTMLElement | null;
          if (rp && !rp.hasAttribute('hidden')) rp.setAttribute('hidden', '');
          // Storm visibility is owned by _expandIdleConvo — don't hide it
          // here. The card's "effective name" often resolves to the primary
          // name of the target's owner address, which legitimately differs
          // from the typed label used to key the storm. Mismatching those
          // two was nuking the convo milliseconds after it opened.
        }
        if (!_activeStormCounterparty && (isOwnName || nsAvail === 'available' || (!nsAvail && !name))) {
          const primaryName = app.suinsName?.replace(/\.sui$/, '') || '';
          if (!primaryName) {
            _renderIdleEnsCta(card, name);
            return;
          }
          if (dismissBtn) dismissBtn.style.display = '';
          const totalUsd = app.usd ?? 0;
          const primaryTotal = (_thunderCounts[primaryName.toLowerCase()] ?? 0);
          const hasExpiry = !!nsOwnedDomains.find(d => d.name.replace(/\.sui$/, '').toLowerCase() === primaryName.toLowerCase())?.expirationMs;
          const hasPasskiEth = Boolean(_claimedPasskiEth);
          const cacheKey = `own:${primaryName}:${Math.round(totalUsd)}:${primaryTotal}:${hasExpiry ? 1 : 0}:${hasPasskiEth ? _claimedPasskiEth!.fullName : ''}`;
          if (cacheKey === _cardCacheKey) return; // no change
          // Don't lock cache if data is still loading (balance=0, no expiry)
          _cardCacheKey = (totalUsd > 0 || hasExpiry) ? cacheKey : '';
          const badgeHtml = primaryTotal > 0 ? `\u26c8\ufe0f${primaryTotal}` : '';
          const primaryOwned = nsOwnedDomains.find(d => d.name.replace(/\.sui$/, '').toLowerCase() === primaryName.toLowerCase());
          // Always show the balance, even at $0, so the user gets
          // ground truth on the target address instead of a silent
          // blank. Below $1 we keep two decimals so it reads as
          // real money (e.g. "$0.03") rather than "$0".
          const _bal = Math.max(0, totalUsd);
          const _balLabel = _bal >= 1 ? Math.round(_bal).toLocaleString() : _bal.toFixed(2);
          const balHtml = `<span class="ski-idle-card-bal"><span class="ski-idle-card-bal-icon">$</span><span class="ski-idle-card-bal-whole">${_balLabel}</span></span> `;
          const ensBadgeLabel = hasPasskiEth ? '\u2713 .passki.eth' : '.passki.eth';
          const ensBadgeTitle = hasPasskiEth
            ? `Manage ${_claimedPasskiEth!.fullName} multi-chain ENS records ($0 ETH)`
            : `Set ${primaryName}.passki.eth ENS records for SUI/ETH/SOL/BTC ($0 ETH)`;
          const ensBadge = `<button class="ski-idle-card-ens-badge" data-open-passki-eth="${esc(primaryName)}" type="button" title="${esc(ensBadgeTitle)}">${ensBadgeLabel}</button>`;
          const _atBtn = `<button class="ski-idle-card-at" id="ski-idle-thunder-at" type="button" title=""><svg width="22" height="22" viewBox="0 0 20 20"><rect x="2" y="2" width="16" height="16" rx="3" fill="#4da2ff" stroke="white" stroke-width="1.8"/></svg></button>`;
          const _recallBtn = `<button class="ski-idle-card-recall" id="ski-idle-recall-vaults" type="button" title="Recall all unclaimed vaults">\u21A9</button>`;
          card.innerHTML = `${_atBtn}<span class="ski-idle-card-name" title="Populate input">${esc(primaryName)}</span>${ensBadge}${balHtml}${badgeHtml ? ` <span class="ski-idle-card-badges">${badgeHtml}</span>` : ''}${_recallBtn}`;
          return;
        }
        if (dismissBtn) dismissBtn.style.display = '';
        // Persist as authoritative domain
        _lastNftCardDomain = name;
        try { sessionStorage.setItem('ski:nft-card-domain', name); } catch {}
        try { localStorage.setItem('ski:ns-label', name); } catch {}
        const _tcTotal = _thunderCounts[name.toLowerCase()] ?? 0;
        const badgeHtml = _tcTotal > 0 ? `\u26c8\ufe0f${_tcTotal}` : '';
        const ownedEntry = nsOwnedDomains.find(d => d.name.replace(/\.sui$/, '').toLowerCase() === name.toLowerCase());
        const expMs = ownedEntry?.expirationMs ?? nsExpirationMs;
        // Use cached balance if available. In-memory cache wins if fresh;
        // otherwise fall back to the persisted localStorage cache keyed by
        // name (30 min TTL) so restored overlays paint a real number
        // instantly while the async GQL refresh runs in the background.
        const _resolvedAddr = nsTargetAddress || nsNftOwner || '';
        const _inMemFresh = !!(_cardBalCache && _cardBalCache.addr === _resolvedAddr && (Date.now() - _cardBalCache.ts) < _CARD_BAL_TTL);
        let cachedBal = _inMemFresh ? _cardBalCache!.usd : -1;
        let _cacheIsStale = false;
        if (cachedBal < 0) {
          const _persisted = _loadCardBalPersisted(name);
          if (_persisted) { cachedBal = _persisted.usd; _cacheIsStale = true; }
        }
        const cacheKey = `other:${name}:${_tcTotal}:${Math.round(cachedBal)}`;
        if (cacheKey === _cardCacheKey && _inMemFresh) return; // fresh in-memory render, no change
        _cardCacheKey = cacheKey;

        // Always render the balance slot, even at $0 / unknown, so
        // the user gets ground truth (and the async pass can fill
        // it in-place on the #ski-idle-card-bal element).
        const _cb = Math.max(0, cachedBal);
        const _cbLabel = cachedBal < 0 ? '\u2026' : (_cb >= 1 ? Math.round(_cb).toLocaleString() : _cb.toFixed(2));
        const cachedBalHtml = `<span class="ski-idle-card-bal-icon">$</span><span class="ski-idle-card-bal-whole">${_cbLabel}</span>`;
        const _atBtn2 = `<button class="ski-idle-card-at" id="ski-idle-thunder-at" type="button" title=""><svg width="22" height="22" viewBox="0 0 20 20"><rect x="2" y="2" width="16" height="16" rx="3" fill="#4da2ff" stroke="white" stroke-width="1.8"/></svg></button>`;
        card.innerHTML = `${_atBtn2}<span class="ski-idle-card-name" title="Populate input">${esc(name)}</span><span class="ski-idle-card-bal" id="ski-idle-card-bal">${cachedBalHtml}</span>${badgeHtml ? ` <span class="ski-idle-card-badges">${badgeHtml}</span>` : ''}`;

        // Skip the fetch only when in-memory cache is still fresh. A
        // persisted (localStorage) hit always triggers a background refresh
        // so the displayed number converges on the truth.
        if (cachedBal >= 0 && !_cacheIsStale) return;
        (async () => {
          try {
            const _listing = _nsListing();
            // Prefer the active storm counterparty address so the
            // balance matches who the user is actually messaging,
            // even when the globals (nsTargetAddress / nsNftOwner)
            // still point at the last search bar resolution.
            let addr = (_activeStormCounterparty && _activeStormCounterpartyAddr)
              ? _activeStormCounterpartyAddr
              : (_listing?.seller || nsTargetAddress || nsNftOwner);
            if (!addr) return;
            const r2 = await fetch('https://graphql.mainnet.sui.io/graphql', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ query: `{ address(address: "${addr}") { balances { nodes { coinType { repr } totalBalance } } } }` }),
            });
            const gql2 = await r2.json() as any;
            let totalUsd = 0;
            const price = getSuiPriceWithFallback();
            const SUI_CT = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
            const USDC_CT = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
            const IKA_CT = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';
            const DEEP_CT = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';
            for (const b of (gql2?.data?.address?.balances?.nodes ?? [])) {
              const ct = b.coinType?.repr ?? '';
              const raw = BigInt(b.totalBalance ?? '0');
              if (ct === SUI_CT) totalUsd += (Number(raw) / 1e9) * price;
              else if (ct === USDC_CT) totalUsd += Number(raw) / 1e6;
              else if (ct === IKA_CT) totalUsd += (Number(raw) / 1e9) * 0.003;
              else if (ct === DEEP_CT) totalUsd += (Number(raw) / 1e6) * 0.03;
            }
            const ws = getState();
            if (ws.address && addr?.toLowerCase() === ws.address.toLowerCase()) {
              if (app.solBalance > 0) totalUsd += app.solBalance * (getTokenPrice('SOL') ?? 83);
            }
            // Cache the balance (memory + persisted)
            _cardBalCache = { addr, usd: totalUsd, ts: Date.now() };
            _saveCardBalPersisted(name, totalUsd, addr);
            // Update balance in-place (no full rebuild). Always
            // render — even zero and sub-dollar amounts — so the
            // user sees the truth about the resolved target wallet.
            const balEl = _idleOverlay?.querySelector('#ski-idle-card-bal');
            if (balEl) {
              const _t = Math.max(0, totalUsd);
              const _tLabel = _t >= 1 ? Math.round(_t).toLocaleString() : _t.toFixed(2);
              balEl.innerHTML = `<span class="ski-idle-card-bal-icon">$</span><span class="ski-idle-card-bal-whole">${_tLabel}</span>`;
            }
            _cardCacheKey = `other:${name}:${_tcTotal}:${Math.round(totalUsd)}`;
          } catch {}
        })();
      };

      // Dismiss button — clear everything & reset to clickable name.sui → .onsui.eth prompt
      _idleOverlay.querySelector('#ski-idle-card-dismiss')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (_idleNsInput) { _idleNsInput.value = ''; _idleNsInput.dispatchEvent(new Event('input', { bubbles: true })); }
        nsLabel = '';
        _lastNftCardDomain = '';
        try {
          sessionStorage.removeItem('ski:nft-card-domain');
          sessionStorage.removeItem('ski:idle-convo');
          localStorage.removeItem('ski:idle-convo');
          localStorage.removeItem('ski:ns-label');
        } catch {}
        const _clearBtn = _idleOverlay?.querySelector('#ski-idle-clear') as HTMLElement | null;
        if (_clearBtn) _clearBtn.style.display = 'none';
        const mainInput = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
        if (mainInput) mainInput.value = '';
        const thunderInp = _idleOverlay?.querySelector('#ski-idle-thunder') as HTMLInputElement | null;
        if (thunderInp) thunderInp.value = '';
        const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        if (convoEl) convoEl.setAttribute('hidden', '');
        nsAvail = null;
        nsTargetAddress = null;
        nsNftOwner = null;
        _activeStormCounterparty = '';
        _activeStormCounterpartyAddr = '';
        _cardCacheKey = '';
        _updateIdleStatus();
        _updateIdleCard('');
      });

      // Click card → set name.sui (onsui.eth) OR copy .onsui.eth OR populate name input OR open roster OR recall vaults
      _idleOverlay.querySelector('#ski-idle-card')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        // Clickable "Claim name.passki.eth" CTA → open free .passki.eth claim & multi-chain records sheet
        const ensCta = (e.target as HTMLElement).closest<HTMLElement>('#ski-idle-ens-cta');
        if (ensCta) {
          const preview = ensCta.dataset.ensPreview || '';
          _openPasskiEthSheet(preview);
          return;
        }
        // Open free .passki.eth claim & multi-chain ENS records sheet ($0 ETH)
        const openPasskiEthBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-open-passki-eth]');
        if (openPasskiEthBtn) {
          const prefill = openPasskiEthBtn.dataset.openPasskiEth || '';
          _openPasskiEthSheet(prefill);
          return;
        }
        // Copy <name>.onsui.eth ENS mirror badge
        const copyOnsuiBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-copy-onsui]');
        if (copyOnsuiBtn) {
          const ensName = copyOnsuiBtn.dataset.copyOnsui || '';
          if (ensName) {
            navigator.clipboard?.writeText(ensName).then(() => {
              showToast(`Copied ${ensName} (ENS mirror)`);
            }).catch(() => showToast(ensName));
          }
          return;
        }
        // Blue square → toggle roster
        if ((e.target as HTMLElement).closest('#ski-idle-thunder-at')) {
          _toggleRoster();
          return;
        }
        // Recall button → scan + batch-recall all user's vaults
        if ((e.target as HTMLElement).closest('#ski-idle-recall-vaults')) {
          const ws = getState();
          if (!ws.address) { showToast('Connect wallet first'); return; }
          const btn = (e.target as HTMLElement).closest('#ski-idle-recall-vaults') as HTMLButtonElement;
          btn.disabled = true;
          btn.textContent = '\u2026';
          try {
            showToast('\u{1F50D} Scanning for recallable vaults\u2026');
            const res = await fetch('/api/recall-vaults', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ address: ws.address }),
            });
            const data = await res.json() as { vaults?: any[]; count?: number; totalSui?: number; description?: string; error?: string; message?: string };
            if (data.error) { showToast(data.error); return; }
            if (!data.count || !data.vaults?.length) { showToast(data.message || 'No vaults to recall'); return; }
            showToast(`\u21A9 ${data.description}`);
            const { Transaction: Tx } = await import('@mysten/sui/transactions');
            const { SuiGraphQLClient: Gql } = await import('@mysten/sui/graphql');
            const { normalizeSuiAddress: norm } = await import('@mysten/sui/utils');
            const _PKG = '0x3b1dcced3f585157f48afd14a84f42e65ee57dd38be9dd73d7d94a0a1b690782';
            const _CLOCK = '0x0000000000000000000000000000000000000000000000000000000000000006';
            const _g = new Gql({ url: 'https://graphql.mainnet.sui.io/graphql', network: 'mainnet' });
            const _tx = new Tx();
            _tx.setSender(norm(ws.address));
            for (const v of data.vaults!) {
              _tx.moveCall({ target: `${_PKG}::shielded::recall`, arguments: [_tx.sharedObjectRef({ objectId: v.objectId, initialSharedVersion: v.isv, mutable: true }), _tx.sharedObjectRef({ objectId: _CLOCK, initialSharedVersion: 1, mutable: false })] });
            }
            const _gpR = await _g.query({ query: '{ epoch { referenceGasPrice } }' });
            _tx.setGasPrice(Number((_gpR.data as any)?.epoch?.referenceGasPrice ?? 750));
            _tx.setGasBudget(50_000_000);
            const _scR = await fetch('https://graphql.mainnet.sui.io/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: `query($a:SuiAddress!){ address(address:$a){ objects(filter:{type:"0x2::coin::Coin<0x2::sui::SUI>"}, first:3){ nodes{ address version digest } } } }`, variables: { a: ws.address } }) });
            const _sc2 = (await _scR.json() as any)?.data?.address?.objects?.nodes ?? [];
            if (_sc2.length > 0) _tx.setGasPayment([{ objectId: _sc2[0].address, version: String(_sc2[0].version), digest: _sc2[0].digest }]);
            const { digest } = await signAndExecuteTransaction(_tx);
            showToast(`\u2713 ${data.count} vault${(data.count ?? 0) > 1 ? 's' : ''} recalled (${(data.totalSui ?? 0).toFixed(2)} SUI)`);
            setTimeout(() => refreshPortfolio(true), 3000);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.toLowerCase().includes('reject')) showToast(msg.slice(0, 200));
          } finally {
            btn.disabled = false;
            btn.textContent = '\u21A9';
          }
          return;
        }
        const nameEl = _idleOverlay?.querySelector('.ski-idle-card-name') as HTMLElement | null;
        if (!nameEl || !_idleNsInput) return;
        const name = nameEl.textContent?.replace(/\.sui$/, '').trim() || '';
        if (!name) return;
        _idleNsInput.value = name;
        nsLabel = name;
        const _clearBtn = _idleOverlay?.querySelector('#ski-idle-clear') as HTMLElement | null;
        if (_clearBtn) _clearBtn.style.display = name ? '' : 'none';
        const mainInput = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
        if (mainInput) mainInput.value = name;
        nsAvail = null;
        _updateIdleStatus();
        // Tag the name in thunder input for quick messaging
        const thunderInp = _idleOverlay?.querySelector('#ski-idle-thunder') as HTMLInputElement | null;
        if (thunderInp && (!thunderInp.value || thunderInp.value.startsWith('@'))) thunderInp.value = `@${name} `;
        fetchAndShowNsPrice(name).then(() => { _updateIdleStatus(); _updateIdleCard(name); _expandIdleConvo(name); });
      });

      _idleNsInput?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (_idleNsInput?.value) {
          const len = _idleNsInput.value.length;
          _idleNsInput.setSelectionRange(len, len);
        }
      });
      _idleNsInput?.addEventListener('keydown', (e) => e.stopPropagation());
      _idleNsInput?.addEventListener('focus', () => {
        if (_idleNsInput) {
          _idleNsInput.value = '';
          const clearBtn = _idleOverlay?.querySelector('#ski-idle-clear') as HTMLElement | null;
          if (clearBtn) clearBtn.style.display = 'none';
          // Fire 'input' so state (nsLabel, listings, price pill, action
          // button) resets to the user's primary-name SUIAMI mode instead
          // of clinging to the previous name's TRADE/orange-triangle state.
          _idleNsInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      _idleNsInput?.addEventListener('blur', () => {
        _unfreezeGif();
        const val = _idleNsInput!.value.trim().toLowerCase().replace(/\.sui$/, '');
        if (val && val.length >= 3 && isValidNsLabel(val)) {
          setTimeout(() => _updateIdleCard(val), 150);
        }
      });

      const _idleThunderInputEl = _idleOverlay.querySelector('#ski-idle-thunder') as HTMLInputElement | null;
      const _thunderRow = _idleOverlay.querySelector('.ski-idle-thunder-row') as HTMLElement | null;
      const _thunderMirror = _idleOverlay.querySelector('#ski-idle-thunder-mirror') as HTMLElement | null;
      const _thunderClearBtn = _idleOverlay.querySelector('#ski-idle-thunder-clear') as HTMLElement | null;
      const _updateThunderRowActive = () => {
        const val = _idleThunderInputEl?.value ?? '';
        const active = _idleThunderInputEl === document.activeElement || !!val;
        _thunderRow?.classList.toggle('ski-idle-thunder-row--active', active);
        // Clear button hidden permanently — user wanted it out.
        // The paperclip chip row + the name-input X cover the clear
        // affordance elsewhere; keeping the thunder-input free of
        // in-row dismiss buttons prevents accidental nukes mid-type.
        if (_thunderClearBtn) _thunderClearBtn.style.display = 'none';
        // Icon swap:
        //   - valid amount AND not over budget → ▶ green play (send transfer)
        //   - text present (no amount) → ⚡ bolt (send thunder)
        //   - empty + storm convo already open → ⚡ bolt (ready to thunder)
        //   - empty + storm closed → ⛈️ cloud (open storm)
        // Skip when in quest mode or mid-send — those paths set their own content.
        const _sendBtnEl = _idleThunderSend as HTMLElement | null;
        // Compute amount validity up-front so the icon swap and the
        // color mirror below share the same parse.
        const hasAmount = val.includes('$');
        const hasAt = val.includes('@');
        const _amtMatch = hasAmount ? val.match(/\$(\d+(?:\.\d*)?|\.\d+)/) : null;
        const parsedAmt = _amtMatch ? parseFloat(_amtMatch[1].startsWith('.') ? `0${_amtMatch[1]}` : _amtMatch[1]) : NaN;
        const overBudget = hasAmount && !isNaN(parsedAmt) && parsedAmt > (app.usd ?? 0);
        // Green-ready state: any `$` in the input that isn't over
        // budget flips the button green, matching the input
        // border's --amount class. Intent is the trigger, not a
        // fully-parsed amount — user can finish typing digits
        // with the button already glowing at them. Partial amounts
        // (just `@name$`) still fail at send time with a clean
        // 'invalid amount' toast rather than a cryptic parse error.
        const validAmount = hasAmount && !overBudget;
        if (_sendBtnEl && !_sendBtnEl.dataset.questMode && !_sendBtnEl.querySelector('.ski-idle-thunder-spinner')) {
          const _hasSendableText = val.replace(/@[a-z0-9-]+/gi, '').trim().length > 0;
          const _convoOpen = !!(_idleOverlay?.querySelector('#ski-idle-thunder-convo:not([hidden])'));
          // ▶ U+25B6 BLACK RIGHT-POINTING TRIANGLE — used as the
          // "ready to send a validated transfer" marker. CSS
          // colors it green via the --amount class below.
          const _nextIcon = validAmount
            ? '\u25B6'
            : (_hasSendableText || _convoOpen) ? '\u26a1' : '\u26c8\ufe0f';
          if (!_sendBtnEl.innerHTML.includes(_nextIcon)) {
            _sendBtnEl.innerHTML = _nextIcon;
          }
          _sendBtnEl.classList.toggle('ski-idle-thunder-send--amount', validAmount);
          _sendBtnEl.classList.toggle('ski-idle-thunder-send--over', overBudget);
          if (validAmount) {
            _sendBtnEl.title = !isNaN(parsedAmt) && parsedAmt > 0
              ? `Send $${parsedAmt} · press Enter`
              : 'Type an amount · press Enter to send';
          }
        }
        // Quick-amount chip row: ALWAYS visible. Target name
        // is resolved at click time from the card / NS bar /
        // active storm counterparty — no show/hide logic.
        const _quickAmtRow = _idleOverlay?.querySelector('#ski-idle-thunder-quick-amts') as HTMLElement | null;
        if (_quickAmtRow) {
          const _cardOrInputName = _cardCurrentName
            || _activeStormCounterparty
            || nsLabel.trim().toLowerCase()
            || (app.suinsName?.replace(/\.sui$/, '') || '');
          _quickAmtRow.dataset.targetName = _cardOrInputName;
        }
        // Color modes: green (valid amount), red (over budget), yellow (thunder only)
        const needsMirror = hasAmount || hasAt;
        _idleThunderInputEl?.classList.toggle('ski-idle-thunder-input--amount', hasAmount && !overBudget);
        _idleThunderInputEl?.classList.toggle('ski-idle-thunder-input--over', overBudget);
        _idleThunderInputEl?.classList.toggle('ski-idle-thunder-input--mirror', needsMirror && !hasAmount);
        // @ color: green=valid amount, red=over budget, gold=thunder only
        const atColor = overBudget ? '#ef4444' : hasAmount ? '#22c55e' : '#FFB800';
        const amtColor = overBudget ? '#ef4444' : '#22c55e';
        if (_thunderMirror) {
          if (needsMirror) {
            _thunderMirror.innerHTML = val.replace(/(@)([a-z0-9-]*)|(\$\d*(?:\.\d*)?|\$\.\d+)|(\$)/g, (m, atSign, nameBody, amt, dollar) => {
              if (atSign !== undefined) return `<span style="color:${atColor}">${esc(atSign)}</span><span style="color:#fff">${esc(nameBody || '')}</span>`;
              if (amt) return `<span style="color:${amtColor}">${esc(amt)}</span>`;
              if (dollar) return `<span style="color:${amtColor}">${esc(dollar)}</span>`;
              return esc(m);
            });
          } else {
            _thunderMirror.innerHTML = '';
          }
        }
      };
      _thunderClearBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (_idleThunderInputEl) { _idleThunderInputEl.value = ''; _idleThunderInputEl.focus(); }
        _updateThunderRowActive();
        _renderThunderComposePreview();
      });
      _idleThunderInputEl?.addEventListener('focus', () => {
        _freezeGif();
        _updateThunderRowActive();
        // Always cursor-to-end on focus. Prevents the native
        // "select-all" focus behavior on tab-in and guarantees the
        // user can keep typing from wherever they left off.
        const el = _idleThunderInputEl;
        if (el) {
          const len = el.value.length;
          try { el.setSelectionRange(len, len); } catch {}
        }
      });
      _idleThunderInputEl?.addEventListener('blur', () => {
        const val = _idleThunderInputEl?.value?.trim() ?? '';
        // Clear if only @mention with no actual message
        if (val && /^@[a-z0-9-]+\s*$/i.test(val)) {
          _idleThunderInputEl!.value = '';
        }
        if (!_idleThunderInputEl?.value) _unfreezeGif();
        _updateThunderRowActive();
      });
      _idleThunderInputEl?.addEventListener('input', _updateThunderRowActive);

      // ─── Thunder tag locking ─────────────────────────────────────────
      // The `@name ` prefix at the start of the thunder input is an
      // atomic tag. The cursor can never sit inside or before it and
      // backspace at the tag boundary deletes the whole tag in a single
      // keystroke — matching the mental model of a chip, not plain text.
      const _thunderTagMatch = (): { name: string; len: number } | null => {
        const val = _idleThunderInputEl?.value ?? '';
        // Match just the `@name` prefix — the tag boundary is after
        // the last hyphen/alnum of the name, regardless of what
        // follows ($amount, space, more text, nothing). Previous
        // `(\s|$)` trailing anchor was failing to match `@justy$1`
        // entirely, which silently disabled the cursor lock whenever
        // the user typed an amount.
        const m = val.match(/^@([a-z0-9-]{1,63})/i);
        if (!m) return null;
        return { name: m[1].toLowerCase(), len: m[0].length };
      };
      const _clampCursorPastTag = () => {
        const el = _idleThunderInputEl;
        if (!el) return;
        const tag = _thunderTagMatch();
        if (!tag) return;
        const start = el.selectionStart ?? 0;
        const end = el.selectionEnd ?? 0;
        if (start < tag.len || end < tag.len) {
          try { el.setSelectionRange(Math.max(start, tag.len), Math.max(end, tag.len)); } catch {}
        }
      };
      /** On focus/click into the input, always move the cursor to
       *  the end of whatever's already typed. Prevents accidental
       *  middle-of-word insertions and never clears the existing
       *  content on click. The keydown handler further down still
       *  enforces the @name tag boundary for cursor movement. */
      const _focusAtEnd = () => {
        const el = _idleThunderInputEl;
        if (!el) return;
        const len = el.value.length;
        try { el.setSelectionRange(len, len); } catch {}
      };
      _idleThunderInputEl?.addEventListener('click', _focusAtEnd);
      _idleThunderInputEl?.addEventListener('mouseup', _focusAtEnd);
      _idleThunderInputEl?.addEventListener('keyup', _clampCursorPastTag);
      _idleThunderInputEl?.addEventListener('select', _clampCursorPastTag);
      _idleThunderInputEl?.addEventListener('keydown', (ev) => {
        const el = _idleThunderInputEl;
        if (!el) return;
        const tag = _thunderTagMatch();
        if (!tag) return;
        const start = el.selectionStart ?? 0;
        const end = el.selectionEnd ?? 0;
        // Backspace at or inside the tag boundary → delete the whole tag
        if (ev.key === 'Backspace' && start === end && start <= tag.len) {
          ev.preventDefault();
          el.value = el.value.slice(tag.len);
          try { el.setSelectionRange(0, 0); } catch {}
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return;
        }
        // Arrow-left / Home past the tag boundary → clamp
        if ((ev.key === 'ArrowLeft' || ev.key === 'Home') && start <= tag.len && end <= tag.len) {
          ev.preventDefault();
          try { el.setSelectionRange(tag.len, tag.len); } catch {}
        }
      });

      // Sync tag → name input + card. When the storm target tag is
      // present, mirror it into the top NS search bar so the card shows
      // the primary reverse resolution of that name. Debounced via the
      // name input's own handler — we just set .value and dispatch.
      let _lastSyncedThunderTag = '';
      const _syncThunderTagToNameInput = () => {
        const tag = _thunderTagMatch();
        const tagName = tag?.name ?? '';
        if (tagName === _lastSyncedThunderTag) return;
        _lastSyncedThunderTag = tagName;
        if (!tagName || !_idleNsInput) return;
        if (_idleNsInput.value.trim().toLowerCase() !== tagName) {
          _idleNsInput.value = tagName;
          _idleNsInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      };
      _idleThunderInputEl?.addEventListener('input', _syncThunderTagToNameInput);

      // @ button — insert @tag and focus thunder input for autocomplete
      // ── Idle roster cache ──
      type _RosterEntry = { name: string; expirationMs: number; primary?: boolean };
      let _rosterCache: { addr: string; names: _RosterEntry[]; ts: number } | null = null;
      const _ROSTER_TTL = 5 * 60 * 1000; // 5 min cache
      let _rosterWheelBound = false;

      const _renderRosterChip = ({ name, expirationMs, primary }: _RosterEntry) => {
        // Sableye Lv.50 — black diamond for privately interacted names.
        // Synchronous lookup against the warmed cache; falls back to
        // the default blue square if cache hasn't loaded yet (the next
        // roster open will pick up the right glyph).
        const _bare = name.replace(/\.sui$/, '').toLowerCase();
        const _isPrivate = (() => {
          try { return _sableyeMod?.hasSableye?.(_bare) === true; } catch { return false; }
        })();
        const shape = _shapeOnlySvg(_isPrivate ? 'black-diamond' : 'blue-square', 14);
        let expiryTag = '';
        let itemCls = '';
        if (primary) itemCls += ' ski-idle-roster-item--primary';
        if (expirationMs > 0) {
          const daysLeft = Math.ceil((expirationMs - Date.now()) / 86_400_000);
          if (daysLeft <= 0) {
            itemCls += ' ski-idle-roster-item--expired';
            expiryTag = `<span class="ski-idle-roster-expiry ski-idle-roster-expiry--urgent">EXP</span>`;
          } else {
            const colorCls = daysLeft > 730 ? 'ski-idle-roster-expiry--white'
              : daysLeft > 180 ? 'ski-idle-roster-expiry--blue'
              : daysLeft > 90 ? 'ski-idle-roster-expiry--green'
              : daysLeft > 30 ? 'ski-idle-roster-expiry--warn'
              : 'ski-idle-roster-expiry--urgent';
            expiryTag = `<span class="ski-idle-roster-expiry ${colorCls}">${daysLeft}D</span>`;
          }
        }
        return `<button class="ski-idle-roster-item${itemCls}" data-name="${esc(name)}" type="button">${shape} ${esc(name)}${expiryTag}</button>`;
      };

      const _populateRoster = (rosterPanel: HTMLElement, names: _RosterEntry[], targetAddr: string) => {
        if (names.length === 0) {
          rosterPanel.innerHTML = '<div class="ski-idle-roster-empty">No names found</div>';
        } else {
          // Split: primary into its own top row, others into the grid below.
          const primaryEntry = names.find(n => n.primary);
          const otherEntries = names.filter(n => !n.primary);
          const otherChipsHtml = otherEntries.map(n => _renderRosterChip(n)).join('');
          const primaryRowHtml = primaryEntry
            ? `<div class="ski-idle-roster-primary-row">${_renderRosterChip(primaryEntry)}</div>`
            : '';
          const gridHtml = `<div class="ski-idle-roster-grid">${otherChipsHtml}</div>`;
          rosterPanel.innerHTML = primaryRowHtml + gridHtml;
        }

        // Bind horizontal wheel scroll (once)
        if (!_rosterWheelBound) {
          _rosterWheelBound = true;
          // After Eevee Charm V the panel itself is a flex column —
          // its primary row + grid stack vertically. The actual
          // horizontal-scrolling element is the inner .ski-idle-roster-grid,
          // not the outer panel. Look up the grid on each wheel event
          // (re-render replaces the inner HTML each time the roster opens)
          // and scroll IT instead. Vertical wheel deltas + horizontal wheel
          // deltas both feed scrollLeft so trackpad and mouse wheel work.
          rosterPanel.addEventListener('wheel', (we) => {
            const grid = rosterPanel.querySelector('.ski-idle-roster-grid') as HTMLElement | null;
            if (!grid) return;
            if (grid.scrollWidth > grid.clientWidth) {
              we.preventDefault();
              const wEv = we as WheelEvent;
              const delta = Math.abs(wEv.deltaX) > Math.abs(wEv.deltaY) ? wEv.deltaX : wEv.deltaY;
              grid.scrollLeft += delta;
            }
          }, { passive: false });
          // Touch swipe → horizontal scroll on the grid. Mobile users can't
          // use the wheel; this catches them. Tracks the X delta from
          // touchstart and applies it to grid.scrollLeft each touchmove.
          let _touchStartX = 0;
          let _touchStartScroll = 0;
          let _touchTargetGrid: HTMLElement | null = null;
          rosterPanel.addEventListener('touchstart', (te) => {
            _touchTargetGrid = rosterPanel.querySelector('.ski-idle-roster-grid');
            if (!_touchTargetGrid) return;
            _touchStartX = (te as TouchEvent).touches[0]?.clientX ?? 0;
            _touchStartScroll = _touchTargetGrid.scrollLeft;
          }, { passive: true });
          rosterPanel.addEventListener('touchmove', (te) => {
            if (!_touchTargetGrid) return;
            const x = (te as TouchEvent).touches[0]?.clientX ?? 0;
            _touchTargetGrid.scrollLeft = _touchStartScroll - (x - _touchStartX);
          }, { passive: true });
        }

        // Click a name → lazy resolve as 'taken', set state directly, no network calls
        rosterPanel.querySelectorAll('.ski-idle-roster-item').forEach(btn => {
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const name = (btn as HTMLElement).dataset.name || '';
            if (!name) return;
            // Toggle active state
            rosterPanel.querySelectorAll('.ski-idle-roster-item').forEach(b => b.classList.remove('ski-idle-roster-item--active'));
            btn.classList.add('ski-idle-roster-item--active');
            // Populate the idle NS input
            if (_idleNsInput) {
              _idleNsInput.value = name;
              _idleNsInput.dispatchEvent(new Event('input'));
            }
            // Lazy resolve: set state directly — we know it's taken, owned by targetAddr
            const entry = names.find(n => n.name === name);
            nsLabel = name;
            nsPriceFetchFor = name;
            nsTargetAddress = targetAddr;
            nsNftOwner = targetAddr;
            nsExpirationMs = entry?.expirationMs ?? 0;
            nsKioskListing = null;
            nsTradeportListing = null;
            // Check if it's actually ours
            const ws = getState();
            const isOurs = ws.address && normalizeSuiAddress(targetAddr) === normalizeSuiAddress(ws.address);
            nsAvail = isOurs ? 'owned' : 'taken';
            _patchNsStatus();
            _patchNsPrice();
            _updateIdleStatus();
            // Card shows the primary SuiNS, not the clicked chip
            const primaryName = names.find(n => n.primary)?.name ?? name;
            _updateIdleCard(primaryName);
            // Keep roster open
            rosterPanel.removeAttribute('hidden');
          });
        });
      };

      const _toggleRoster = async () => {
        const rosterPanel = _idleOverlay?.querySelector('#ski-idle-roster') as HTMLElement | null;
        if (!rosterPanel) return;

        // Toggle roster panel
        if (!rosterPanel.hasAttribute('hidden')) {
          rosterPanel.setAttribute('hidden', '');
          _unfreezeGif();
          return;
        }

        // Close squids/addr rows if open
        const _addrRow = _idleOverlay?.querySelector('#ski-idle-addr') as HTMLElement | null;
        if (_addrRow && !_addrRow.hasAttribute('hidden')) { _addrRow.setAttribute('hidden', ''); try { sessionStorage.setItem('ski:idle-squids', '0'); } catch {} }
        _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active');
        const _convoPanel = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        if (_convoPanel && !_convoPanel.hasAttribute('hidden')) { _convoPanel.setAttribute('hidden', ''); _convoPanel.innerHTML = ''; }

        _freezeGif();
        const targetAddr = nsTargetAddress || nsNftOwner || getState().address || '';
        rosterPanel.removeAttribute('hidden');

        // Use cache if valid
        if (_rosterCache && _rosterCache.addr === targetAddr && (Date.now() - _rosterCache.ts) < _ROSTER_TTL) {
          const _atBtn = _idleOverlay?.querySelector('#ski-idle-thunder-at') as HTMLElement | null;
          if (_atBtn) _atBtn.title = `SKI Roster: ${_rosterCache.names.length} names`;
          _populateRoster(rosterPanel, _rosterCache.names, targetAddr);
          return;
        }

        // Show loading, then fetch
        rosterPanel.innerHTML = '<div class="ski-idle-roster-empty" style="opacity:0.4">\u2026</div>';

        let targetNames: _RosterEntry[] = [];
        if (targetAddr) {
          try {
            const [domains, primaryRes] = await Promise.all([
              fetchOwnedDomains(targetAddr),
              fetch('https://graphql.mainnet.sui.io/graphql', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ query: `query($a:SuiAddress!){ address(address:$a){ defaultNameRecord{domain} } }`, variables: { a: targetAddr } }),
              }).then(r => r.json() as Promise<{ data?: { address?: { defaultNameRecord?: { domain: string } | null } } }>).catch(() => null),
            ]);
            const primaryDomain = (primaryRes?.data?.address?.defaultNameRecord?.domain ?? '').replace(/\.sui$/, '').toLowerCase();
            for (const d of domains) {
              const bare = d.name.replace(/\.sui$/, '').toLowerCase();
              if (bare) targetNames.push({ name: bare, expirationMs: d.expirationMs ?? 0, primary: bare === primaryDomain });
            }
            targetNames.sort((a, b) => a.primary ? -1 : b.primary ? 1 : a.name.localeCompare(b.name));
          } catch {}
        }

        // Cache the result and update tooltip
        _rosterCache = { addr: targetAddr, names: targetNames, ts: Date.now() };
        const _atBtn = _idleOverlay?.querySelector('#ski-idle-thunder-at') as HTMLElement | null;
        if (_atBtn) _atBtn.title = `SKI Roster: ${targetNames.length} names`;
        _populateRoster(rosterPanel, targetNames, targetAddr);
      };
      _idleNsInput?.addEventListener('input', () => {
        // Skip NS lookup when in transfer mode — input is a recipient, not a name search
        if (_idleNsInput!.dataset.transferMode === '1') return;
        const val = (_idleNsInput!.value || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
        _idleNsInput!.value = val;
        // Typing a new name is an intentional switch — any "user closed"
        // flag from a previous target shouldn't carry over. Clear on
        // label change so the auto-opener fires for the new storm.
        if (val !== nsLabel) _userClosedStorms.clear();
        // If the typed name doesn't match the currently-open storm
        // counterparty, close that storm: clear the override so the
        // card snaps to the new name, and hide the decrypted convo
        // so messages from the old conversation don't bleed into
        // the new context.
        if (_activeStormCounterparty && val !== _activeStormCounterparty) {
          _activeStormCounterparty = '';
          _activeStormCounterpartyAddr = '';
          const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
          if (convoEl) {
            convoEl.setAttribute('hidden', '');
            convoEl.innerHTML = '';
          }
          _idleThunderSend?.classList.remove('ski-idle-thunder-send--convo-open');
          _cardCacheKey = '';
        }
        nsLabel = val;
        try { localStorage.setItem('ski:ns-label', val); } catch {}
        if (_idleClearBtn) _idleClearBtn.style.display = val ? '' : 'none';
        // Pause video when typing, resume when empty
        const _vid = _idleOverlay?.querySelector('.ski-idle-img') as HTMLVideoElement | null;
        if (_vid) { if (val) try { _vid.pause(); } catch {} else try { _vid.play(); } catch {} }
        const mainInput = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
        if (mainInput) mainInput.value = val;
        // Reset state — mirror main input behavior
        const validLabel = isValidNsLabel(val);
        const _inRoster = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === val);
        nsPriceUsd = (validLabel && val.length >= 5 && ns5CharPriceUsd != null && !_inRoster) ? ns5CharPriceUsd : null;
        nsAvail = _inRoster ? 'owned' : null;
        nsGraceEndMs = 0;
        nsTargetAddress = null;
        nsKioskListing = null; nsTradeportListing = null;
        nsExpirationMs = 0;
        nsNftOwner = null;
        _updateIdleStatus();
        _cardCacheKey = '';
        _updateIdleCard(val || '');
        _syncIdleNeedsNamePulse();
        _renderThunderComposePreview();
        // Debounce fetch to avoid SuiNS rate limits
        if (_idleDebounce) clearTimeout(_idleDebounce);
        if (val.length >= 3 && validLabel) {
          _idleDebounce = setTimeout(() => {
            fetchAndShowNsPrice(val).then(async () => {
              _updateIdleStatus();
              // Resolve primary SuiNS of the target address for the card
              let _addr = nsTargetAddress || nsNftOwner;
              // Fallback: if no target/owner, look up NFT owner
              if (!_addr && nsAvail === 'taken') {
                try {
                  const { lookupNftOwner: _lno } = await import('./suins.js');
                  const owner = await _lno(val);
                  if (owner) { _addr = owner; nsNftOwner = owner; }
                } catch {}
              }
              // Always show the name the user typed — NOT the
              // reverse-resolved primary of the target address.
              // "usd1" should stay "usd1", not flip to "usd"
              // just because the target wallet's primary is
              // different. The typed name IS the intent.
              _updateIdleCard(val);
              _renderThunderComposePreview();
              _expandIdleConvo(val);
              // Re-poll after 3s if input unchanged
              setTimeout(() => {
                if (nsLabel.trim().toLowerCase() === val) {
                  _cardCacheKey = '';
                  _updateIdleCard(val);
                }
              }, 3000);
            });
          }, NS_LOOKUP_DEBOUNCE_MS);
        }
      });

      // Clear button
      _idleClearBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (_idleNsInput) _idleNsInput.value = '';
        nsLabel = '';
        nsAvail = null;
        if (_idleClearBtn) _idleClearBtn.style.display = 'none';
        _updateIdleStatus();
        _renderThunderComposePreview();
        const _vid2 = _idleOverlay?.querySelector('.ski-idle-img') as HTMLVideoElement | null;
        if (_vid2) try { _vid2.play(); } catch {}
        _idleNsInput?.focus();
      });

      // Action button — handle directly from overlay, don't dismiss
      _idleActionBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const label = nsLabel.trim();
        const btnText = _idleActionBtn!.textContent || '';

        // ── SUIAMI batch claim/recall (green action button) ────
        // Fires when the settlement poll found live vaults in the
        // current storm and flipped the button class. Only acts
        // on vaults from THIS storm's convo bubbles.
        if (_idleActionBtn!.classList.contains('ski-idle-ns-action--suiami')) {
          const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
          if (!convoEl) return;
          _idleActionBtn!.disabled = true;
          _idleActionBtn!.textContent = '\u2026';
          try {
            const { fetchThunderSponsorInfo } = await import('./client/thunder.js');
            const { Transaction } = await import('@mysten/sui/transactions');
            const { SuiGraphQLClient } = await import('@mysten/sui/graphql');
            const { normalizeSuiAddress } = await import('@mysten/sui/utils');
            const ws = getState();
            if (!ws.address) throw new Error('Connect wallet');
            const THUNDER_IOU_PKG = '0x5a80b9753d6ccce11dc1f9a5039d9430d3e43a216f82f957ef11df9cb5c4dc79';
            const THUNDER_SHIELDED_PKG = '0x3b1dcced3f585157f48afd14a84f42e65ee57dd38be9dd73d7d94a0a1b690782';
            const liveBubs = Array.from(convoEl.querySelectorAll<HTMLElement>(
              '.ski-idle-bubble--transfer[data-vault-id]:not(.ski-idle-bubble--transfer-settled)',
            ));
            if (liveBubs.length === 0) { showToast('Nothing to claim'); return; }
            const tx = new Transaction();
            tx.setSender(normalizeSuiAddress(ws.address));
            const sponsor = await fetchThunderSponsorInfo();
            if (sponsor) {
              tx.setGasOwner(sponsor.sponsorAddress);
              tx.setGasPayment(sponsor.gasCoins.map(c => ({ objectId: c.objectId, version: c.version, digest: c.digest })));
            }
            let claimCount = 0;
            for (const b of liveBubs) {
              const vaultId = b.dataset.vaultId || '';
              const vaultIsv = Number(b.dataset.vaultIsv || '0');
              const vaultKind = b.dataset.vaultKind || 'legacy';
              const role = b.dataset.iouRole || 'recipient';
              if (!vaultId || !vaultIsv) continue;
              const ref = tx.sharedObjectRef({ objectId: vaultId, initialSharedVersion: vaultIsv, mutable: true });
              const pkg = vaultKind === 'shielded' ? THUNDER_SHIELDED_PKG : THUNDER_IOU_PKG;
              const mod = vaultKind === 'shielded' ? 'shielded' : 'iou';
              const fn = role === 'sender' ? 'recall' : 'claim';
              tx.moveCall({ target: `${pkg}::${mod}::${fn}`, arguments: [ref, tx.object('0x6')] });
              claimCount++;
            }
            if (claimCount === 0) { showToast('No vaults found'); return; }
            showToast(`\u26a1 Claiming ${claimCount} transfer${claimCount > 1 ? 's' : ''}\u2026`);
            const txBytes = await tx.build({ client: grpcClient as never });
            const _isWaaP = /waap/i.test(ws.walletName || '');
            const { digest } = (!_isWaaP && sponsor)
              ? await signAndExecuteSponsoredTx(txBytes)
              : await signAndExecuteTransaction(txBytes);
            for (const b of liveBubs) {
              b.classList.add('ski-idle-bubble--transfer-settled');
              const txd = b.dataset.tx || '';
              if (txd) _markSettled(txd);
            }
            showToast(`\u2713 ${claimCount} transfer${claimCount > 1 ? 's' : ''} claimed`);
            _idleActionBtn!.className = 'ski-idle-ns-action ski-idle-ns-action--storm';
            _idleActionBtn!.textContent = 'Storm';
            setTimeout(() => refreshPortfolio(true), 3000);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.toLowerCase().includes('reject')) showToast(msg.slice(0, 200));
          } finally {
            _idleActionBtn!.disabled = false;
          }
          return;
        }

        if (btnText === 'SUIAMI') {
          const name = label || (app.suinsName?.replace(/\.sui$/, '') || '');
          if (!name) return;
          window.dispatchEvent(new CustomEvent('ski:request-suiami', { detail: { name } }));
        } else if (btnText === 'TRADE') {
          // TRADE on a listed name = direct marketplace purchase using SUI.
          // Tradeport/kiosk listings mean the NFT is owned and kiosk-wrapped;
          // /api/infer's resolver sometimes returns `nameStatus: available`
          // for these (it can't see through the wrap), which used to make
          // us fall through to the NS registration path and abort with
          // "Rumble Balance" errors. Short-circuit that: if we resolved
          // a listing while rendering, buy it directly — no infer, no NS.
          e.stopPropagation();
          const ws = getState();
          if (!ws.address) { showToast('Connect wallet first'); return; }
          _idleActionBtn!.disabled = true;
          _idleActionBtn!.textContent = '\u2026';

          if (nsTradeportListing || nsKioskListing) {
            try {
              const domain = `${label}.sui`;
              const priceMistStr = (nsKioskListing ?? nsTradeportListing)!.priceMist;
              const priceSui = Number(BigInt(priceMistStr)) / 1e9;
              // Refresh SUI price so the displayed USD matches the
              // card and nothing gets computed against a stale cache.
              const freshSuiP = (await fetchSuiPrice()) ?? suiPriceCache?.price ?? 0;
              if (!freshSuiP || freshSuiP <= 0) {
                showToast('SUI price unavailable — try again in a moment');
                return;
              }
              // Match the card affordability math at ~10200: source
              // includes the 3% Tradeport fee so the toast aligns
              // with "Trade $X" displayed on the button title.
              const fee = nsTradeportListing ? priceSui * 0.03 : 0;
              const totalSui = priceSui + fee;
              const priceUsd = totalSui * freshSuiP;
              showToast(`\u{1F6CD}\u{FE0F} Buying ${domain} for ${totalSui.toFixed(2)} SUI (~$${priceUsd.toFixed(2)})\u2026`);
              const purchase = nsKioskListing
                ? { type: 'kiosk' as const, kioskId: nsKioskListing.kioskId, nftId: nsKioskListing.nftId, priceMist: priceMistStr }
                : { type: 'tradeport' as const, nftTokenId: nsTradeportListing!.nftTokenId, priceMist: priceMistStr };

              // Check the wallet can cover it, in SUI plus USDC swapped in the same transaction.
              const USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
              const addrN = (await import('@mysten/sui/utils')).normalizeSuiAddress(ws.address);
              // Race multiple public RPC endpoints per call so a rate-limited or
              // flaky node can't falsely report a zero balance.
              const rpcEndpoints = [
                'https://sui-rpc.publicnode.com',
                'https://sui-mainnet-endpoint.blockvision.org',
                'https://rpc.ankr.com/sui',
              ];
              const raceRpc = async (method: string, params: unknown[]): Promise<any> => {
                const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
                const attempts = rpcEndpoints.map(async (url) => {
                  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
                  if (!res.ok) throw new Error(`${url} ${res.status}`);
                  const j = await res.json();
                  if (j?.error || j?.result == null) throw new Error(`${url} rpc error`);
                  return j.result;
                });
                return await Promise.any(attempts);
              };
              let suiBal = 0n, usdcBal = 0n;
              try {
                const [suiR, usdcR] = await Promise.all([
                  raceRpc('suix_getBalance', [addrN, '0x2::sui::SUI']),
                  raceRpc('suix_getBalance', [addrN, USDC_TYPE]),
                ]);
                suiBal = BigInt((suiR as { totalBalance?: string })?.totalBalance ?? '0');
                usdcBal = BigInt((usdcR as { totalBalance?: string })?.totalBalance ?? '0');
              } catch {
                showToast('RPC unavailable — try again in a moment');
                return;
              }

              // Compute SUI shortfall, then USDC needed to swap to cover it.
              const listMist = BigInt(priceMistStr);
              const priceMistBig = purchase.type === 'tradeport' ? (listMist * 10300n) / 10000n : listMist; // 3% Tradeport fee
              const gasBuf = 100_000_000n; // 0.1 SUI
              const suiAccum = suiBal > gasBuf ? suiBal - gasBuf : 0n;
              const suiShortfall = suiAccum < priceMistBig ? (priceMistBig - suiAccum) : 0n;
              const suiShortfallWithBuf = suiShortfall + (suiShortfall * 200n / 10000n); // 2% slippage
              const usdcNeededForSwap = BigInt(Math.ceil((Number(suiShortfallWithBuf) / 1e9) * freshSuiP * 1e6));

              if (usdcBal < usdcNeededForSwap) {
                showToast(`Not enough balance: you need about $${(Number(usdcNeededForSwap - usdcBal) / 1e6).toFixed(2)} more in USDC or SUI`);
                return;
              }

              const txBytes = await buildSwapAndPurchaseTx(ws.address, purchase, null, 0, USDC_TYPE, freshSuiP);
              _idleActionBtn!.textContent = '\u270f';
              const { digest } = await signAndExecuteTransaction(txBytes);
              nsAvail = 'owned'; nsTargetAddress = ws.address; nsLastDigest = digest ?? '';
              nsKioskListing = null; nsTradeportListing = null;
              app.suinsName = app.suinsName || domain;
              suinsCache[ws.address] = app.suinsName;
              try { localStorage.setItem(`ski:suins:${ws.address}`, app.suinsName); } catch {}
              try { localStorage.setItem('ski:ns-label', label); } catch {}
              updateSkiDot('blue-square', app.suinsName);
              nsOwnedFetchedFor = '';
              _fetchOwnedDomains();
              _patchNsStatus();
              _patchNsRoute();
              showToast(`\u{1F6CD}\u{FE0F} ${domain} traded for ${totalSui.toFixed(2)} SUI (~$${priceUsd.toFixed(2)}) \u2713`);
              _updateIdleStatus();
              _updateIdleCard(label);
              _preRumbledNames.add(label.toLowerCase());
              try { localStorage.setItem('ski:pre-rumbled', JSON.stringify([..._preRumbledNames])); } catch {}
              window.dispatchEvent(new CustomEvent('ski:name-acquired', { detail: { name: label } }));
              try { localStorage.removeItem(`ski:balances:${ws.address}`); } catch {}
              setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);

              // ── Auto-follow-up: configure records on the newly acquired name ──
              //
              // Tradeport v2 `listings::buy` is `return: []` — the NFT is
              // transferred internally inside the Move call, so the buy PTB
              // has no NFT handle to chain setTargetAddress onto. A second
              // transaction is the only way to point the new name at the
              // buyer's wallet; without it anyone resolving `${domain}` via
              // SuiNS will still hit the seller.
              //
              // Critical realization: we don't need to parse objectChanges
              // to find the new NFT's object id. The listing's `nftTokenId`
              // (for Tradeport) or `nftId` (for kiosk) IS the object id of
              // the SuinsRegistration — the tx just transfers it to us, the
              // object identity doesn't change. The earlier version of this
              // follow-up tried to find the NFT by scanning the tx's object
              // changes and failed because the Tradeport kiosk-unwrap path
              // doesn't emit a `recipient` field in the shape the scanner
              // expected. Using the listing id directly bypasses the whole
              // parsing problem.
              //
              // Fire-and-forget so a follow-up failure (user rejects, roster
              // aborts, propagation lag, etc.) never rolls back or blocks
              // the trade. If it fails the user still owns the name; they
              // can run window.configureNameRecords('${label}') from the
              // browser console to retry (exposed from src/ski.ts).
              //
              // Privacy: the SUIAMI Roster entry written here only exposes
              // (name → sui address) on-chain — the BTC/ETH/SOL squid data
              // lives Seal-encrypted in a referenced Walrus blob, reusing
              // the buyer's existing blob when present so no extra payload
              // is uploaded and no new decryption surface is created.
              const newNftId = purchase.type === 'kiosk' ? purchase.nftId : purchase.nftTokenId;
              (async () => {
                try {
                  showToast(`\u{1F527} Configuring ${domain} records\u2026`);
                  // Small propagation beat so the new owner indexes settle
                  // before the configure PTB references the NFT object.
                  await new Promise(r => setTimeout(r, 2000));
                  const { buildPostTradeConfigureTx, fetchExistingSquidConfig } = await import('./suins.js');
                  const existingCfg = await fetchExistingSquidConfig(ws.address);
                  const cfgBytes = await buildPostTradeConfigureTx({
                    sender: ws.address,
                    nftId: newNftId,
                    domain,
                    walrusBlobId: existingCfg?.walrusBlobId,
                    sealNonce: existingCfg?.sealNonce,
                    writeRoster: true,
                  });
                  await signAndExecuteTransaction(cfgBytes);
                  const hasSquids = !!(existingCfg?.walrusBlobId);
                  showToast(
                    hasSquids
                      ? `\u2713 ${domain} records set \u2014 SUIAMI squids linked`
                      : `\u2713 ${domain} points at your wallet`,
                  );
                } catch (cfgErr) {
                  const msg = cfgErr instanceof Error ? cfgErr.message : String(cfgErr);
                  console.warn('[trade-configure] follow-up failed:', msg);
                  if (!msg.toLowerCase().includes('reject') && !msg.toLowerCase().includes('cancel')) {
                    showCopyableToast(`${domain} configure failed \u2014 run configureNameRecords('${label}') in console to retry`, msg);
                  }
                }
              })();
            } catch (err) {
              const raw = err instanceof Error ? err.message : String(err);
              console.warn('[SKI-Trade] purchase failed:', raw);
              if (!raw.toLowerCase().includes('reject')) {
                showCopyableToast(raw.slice(0, 200), raw);
              }
            } finally {
              _idleActionBtn!.disabled = false;
              // Re-evaluate the button based on current state instead of
              // pinning it to 'TRADE' — after a successful purchase
              // `nsAvail === 'owned'` and the listings are cleared, so the
              // mode handler will swap it to SUIAMI automatically.
              _updateSendBtnMode();
            }
            return;
          }

          try {
            // No resolved listing — fall back to /api/infer.
            const inferRes = await fetch('/api/infer', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ label, address: ws.address }),
            });
            const infer = await inferRes.json() as {
              recommended?: { action: string; confidence: number; reason: string; route?: string };
              tx?: { base64: string; description: string } | null;
              balances?: { sui?: { usd: number }; usdc?: { usd: number }; total_usd?: number };
              listing?: { priceMist: string; priceUsd?: number | null } | null;
              nameStatus?: 'available' | 'taken';
              purchased?: { digest: string };
              error?: string;
            };

            if (infer.error) { showToast(infer.error); return; }

            // Ultron already bought — no user signature needed
            if (infer.purchased?.digest) {
              nsAvail = 'owned'; nsKioskListing = null; nsTradeportListing = null;
              app.suinsName = app.suinsName || `${label}.sui`;
              suinsCache[ws.address] = app.suinsName;
              try { localStorage.setItem(`ski:suins:${ws.address}`, app.suinsName); } catch {}
              updateSkiDot('blue-square', app.suinsName);
              nsOwnedFetchedFor = '';
              _fetchOwnedDomains();
              _patchNsStatus();
              _patchNsRoute();
              showToast(`\u26a1 ${label}.sui acquired via cache`);
              _updateIdleStatus();
              _updateIdleCard(label);
              _preRumbledNames.add(label.toLowerCase());
              try { localStorage.setItem('ski:pre-rumbled', JSON.stringify([..._preRumbledNames])); } catch {}
              window.dispatchEvent(new CustomEvent('ski:name-acquired', { detail: { name: label } }));
              try { localStorage.removeItem(`ski:balances:${ws.address}`); } catch {}
              setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
              return;
            }

            if (infer.tx?.base64) {
              _idleActionBtn!.textContent = '\u270f';
              const b64 = infer.tx.base64;
              const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
              const _isWaaP = /waap/i.test(getState().walletName || '');
            const { digest } = (!_isWaaP && isSponsorActive()) ? await signAndExecuteSponsoredTx(bytes) : await signAndExecuteTransaction(bytes);
              nsAvail = 'owned'; nsKioskListing = null; nsTradeportListing = null;
              nsLastDigest = digest ?? '';
              app.suinsName = app.suinsName || `${label}.sui`;
              suinsCache[ws.address] = app.suinsName;
              try { localStorage.setItem(`ski:suins:${ws.address}`, app.suinsName); } catch {}
              updateSkiDot('blue-square', app.suinsName);
              nsOwnedFetchedFor = '';
              _fetchOwnedDomains();
              _patchNsStatus();
              _patchNsRoute();
              showToast(`${label}.sui purchased \u2713`);
              _updateIdleStatus();
              _updateIdleCard(label);
              _preRumbledNames.add(label.toLowerCase());
              try { localStorage.setItem('ski:pre-rumbled', JSON.stringify([..._preRumbledNames])); } catch {}
              window.dispatchEvent(new CustomEvent('ski:name-acquired', { detail: { name: label } }));
              try { localStorage.removeItem(`ski:balances:${ws.address}`); } catch {}
              setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
            } else if (infer.nameStatus === 'available' && !infer.listing && label) {
              // Fresh registration — /api/infer doesn't yet build
              // register PTBs. Fall through to the client builder.
              //
              // Gate on `!infer.listing` so Tradeport-listed names
              // (which the SuiNS resolver sometimes reports as
              // unresolved when the NFT is kiosk-wrapped) never
              // fall through to this MINT path and mint-spam NS.
              _idleActionBtn!.textContent = '\u270f';
              showToast(`\u26a1 Registering ${label}.sui`);
              const freshPrice = await fetchSuiPrice() ?? suiPriceCache?.price;
              const preferred = (infer.balances?.usdc?.usd ?? 0) >= (nsPriceUsd ?? standardNamePriceUsd(label)) ? 'USDC' : 'SUI';
              const regResult = await buildRegisterSplashNsTx(ws.address, `${label}.sui`, freshPrice, true, preferred);
              if (regResult?.txBytes) {
                const _isWaaP = /waap/i.test(getState().walletName || '');
                const { digest, effects: tradeEff } = (!_isWaaP && regResult.sponsorAddress)
                  ? await signAndExecuteSponsoredTx(regResult.txBytes)
                  : await signAndExecuteTransaction(regResult.txBytes);
                nsAvail = 'owned';
                nsTargetAddress = ws.address;
                app.suinsName = app.suinsName || `${label}.sui`;
                suinsCache[ws.address] = app.suinsName;
                try { localStorage.setItem(`ski:suins:${ws.address}`, app.suinsName); } catch {}
                updateSkiDot('blue-square', app.suinsName);
                _patchNsPrice();
                _patchNsStatus();
                nsOwnedFetchedFor = '';
                _fetchOwnedDomains();
                _updateIdleStatus();
                _updateIdleCard(label);
                showMintToast(`${label}.sui`, digest, tradeEff);
                setTimeout(() => refreshPortfolio(true), PORTFOLIO_REFRESH_MED_MS);
              } else {
                showToast('Could not build registration transaction');
              }
            } else {
              const reason = infer.recommended?.reason ?? 'Could not build transaction';
              const bals = infer.balances;
              showToast(`${reason}${bals ? ` (SUI: $${bals.sui?.usd?.toFixed(2)}, USDC: $${bals.usdc?.usd?.toFixed(2)})` : ''}`);
            }
          } catch (err) {
            const raw = err instanceof Error ? err.message : String(err);
            if (!raw.toLowerCase().includes('reject')) showToast(raw.slice(0, 150));
          } finally {
            _idleActionBtn!.disabled = false;
            if (nsAvail !== 'owned') _idleActionBtn!.textContent = 'TRADE';
            else _updateIdleStatus();
          }
        } else if (btnText === 'MINT') {
          // Mint directly from the idle overlay — no SKI menu pop-open.
          // Opening the menu mid-mint shoves the balance/identity pills
          // onto the SKI side of the screen and buries the "Signing…"
          // feedback under the modal.
          e.stopPropagation();
          if (!label) return;
          const ws = getState();
          if (!ws.address) { showToast('Connect wallet first'); return; }
          const domain = label.endsWith('.sui') ? label : `${label}.sui`;
          const prevText = _idleActionBtn!.textContent || 'MINT';
          const prevClass = _idleActionBtn!.className;
          _idleActionBtn!.className = 'ski-idle-ns-action ski-idle-ns-action--signing';
          _idleActionBtn!.innerHTML = '<span class="ski-signing-text">Signing…</span>';
          _idleActionBtn!.disabled = true;
          try {
            const freshPrice = await fetchSuiPrice() ?? suiPriceCache?.price;
            const result = await buildRegisterSplashNsTx(ws.address, domain, freshPrice, !app.suinsName, selectedCoinSymbol ?? undefined);
            const { digest, effects: mintEff } = result.sponsorAddress
              ? await signAndExecuteSponsoredTx(result.txBytes)
              : await signAndExecuteTransaction(result.txBytes);
            nsAvail = 'owned';
            nsTargetAddress = ws.address;
            nsLastDigest = digest ?? '';
            app.suinsName = app.suinsName || domain;
            suinsCache[ws.address] = app.suinsName;
            try { localStorage.setItem(`ski:suins:${ws.address}`, app.suinsName); } catch {}
            updateSkiDot('blue-square', app.suinsName);
            nsOwnedFetchedFor = '';
            _fetchOwnedDomains();
            _patchNsStatus();
            _patchNsRoute();
            showMintToast(domain, digest, mintEff);
            _preRumbledNames.add(label.toLowerCase());
            try { localStorage.setItem('ski:pre-rumbled', JSON.stringify([..._preRumbledNames])); } catch {}
            window.dispatchEvent(new CustomEvent('ski:name-acquired', { detail: { name: label } }));
            try { localStorage.removeItem(`ski:balances:${ws.address}`); } catch {}
            refreshPortfolio(true);
            _updateIdleStatus();
            _updateIdleCard(label);
          } catch (err) {
            const raw = err instanceof Error ? err.message : String(err);
            if (!raw.toLowerCase().includes('reject')) {
              const { display, full } = parseNsError(raw);
              showCopyableToast(display, full);
            }
            _idleActionBtn!.className = prevClass;
            _idleActionBtn!.textContent = prevText;
          } finally {
            _idleActionBtn!.disabled = false;
          }
        } else if (btnText === 'Storm') {
          // Toggle Storm convo — open/close conversation with history.
          // Mirror the lightning quick-action: always pre-fill the thunder
          // input with the @tag and focus it, and keep the send button
          // pressed while the convo is visible.
          const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
          if (convoEl && !convoEl.hasAttribute('hidden')) {
            convoEl.setAttribute('hidden', '');
            _idleThunderSend?.classList.remove('ski-idle-thunder-send--convo-open');
            try { sessionStorage.removeItem('ski:idle-convo'); localStorage.removeItem('ski:idle-convo'); } catch {}
            // Mark as user-closed so the preview auto-opener leaves it alone.
            if (label) _userClosedStorms.add(label.toLowerCase());
            // Icon flips back to ⛈️ once the convo is closed.
            _renderThunderComposePreview?.();
          } else if (label) {
            // Intentional open — clear the user-closed flag so the
            // preview auto-opener doesn't fight the button.
            _userClosedStorms.delete(label.toLowerCase());
            _expandIdleConvo(label).catch(() => {});
            // Force the convo visible even if the fetch is still in flight.
            if (convoEl && convoEl.hasAttribute('hidden')) convoEl.removeAttribute('hidden');
            _idleThunderSend?.classList.add('ski-idle-thunder-send--convo-open');
            // Focus only — recipient is implicit from the open storm,
            // auto-prefixed at send time. No @tag clutter in the input.
            const thunderInput = _idleOverlay?.querySelector('#ski-idle-thunder') as HTMLInputElement | null;
            if (thunderInput) {
              thunderInput.focus();
              _renderThunderComposePreview();
            }
          }
        }
      });

      _updateIdleStatus();
      // Always update card + fetch availability + Tradeport listing when overlay opens with a name
      _updateIdleStatus(); // immediate render from cached state
      const _initLabel = nsLabel.trim();
      if (_initLabel.length >= 3 && isValidNsLabel(_initLabel)) {
        // Show card immediately — don't wait for nsAvail to load.
        // On hard refresh, nsAvail is empty until fetchAndShowNsPrice
        // resolves, which made the card stick on the wallet's primary
        // while the input showed the restored label. Commit the card
        // to the restored label up front; the fetch will refine it.
        _updateIdleCard(_initLabel);
        // Force re-fetch even if cached — ensures _updateIdleStatus sees fresh ownership
        nsPriceFetchFor = '';
        fetchAndShowNsPrice(_initLabel).then(async () => {
          _updateIdleStatus();
          // Resolve primary SuiNS of target address for card (same as input debounce)
          let _addr = nsTargetAddress || nsNftOwner;
          if (!_addr && nsAvail === 'taken') {
            try { const { lookupNftOwner: _lno } = await import('./suins.js'); const o = await _lno(_initLabel); if (o) { _addr = o; nsNftOwner = o; } } catch {}
          }
          // Always use the typed/restored label — don't
          // reverse-resolve to the target's primary name (which
          // may differ, e.g. "usd" vs "usd1"). The card should
          // reflect what the user searched, not who owns it.
          _updateIdleCard(_initLabel);
        });
        // Auto-open conversation unconditionally on overlay mount with a
        // pre-filled name. Storm is top-priority UI: if a label is loaded,
        // show the convo without waiting for the user to click the Storm
        // button. _expandIdleConvo safely hides itself if there are no
        // messages and no existing bubbles.
        const _pendingCount = _thunderCounts[_initLabel.toLowerCase()] ?? 0;
        _expandIdleConvo(_initLabel);
        // Activate quest mode based on aggregate count across ALL owned names
        const _totalPending = _totalThunderCount();
        if (_totalPending > 0) {
          const sendBtn = _idleOverlay?.querySelector('#ski-idle-thunder-send') as HTMLButtonElement | null;
          if (sendBtn) {
            sendBtn.innerHTML = `\u26c8\ufe0f<span class="ski-idle-thunder-count">${_totalPending}</span>`;
            sendBtn.className = 'ski-idle-quick-btn ski-idle-quick-btn--storm ski-idle-thunder-send ski-idle-thunder-send--quest';
            sendBtn.title = `Quest ${_totalPending} thunder${_totalPending > 1 ? 's' : ''} across all names`;
            sendBtn.dataset.questMode = '1';
            sendBtn.dataset.questAll = '1';
          }
          const thunderInput = _idleOverlay?.querySelector('#ski-idle-thunder') as HTMLInputElement | null;
          if (thunderInput && !thunderInput.value) thunderInput.placeholder = `${_totalPending} thunder${_totalPending > 1 ? 's' : ''} waiting...`;
          // Auto-expand conversation for name with most signals
          if (!_pendingCount) {
            const topName = nsOwnedDomains
              .filter(d => d.kind === 'nft')
              .map(d => ({ bare: d.name.replace(/\.sui$/, '').toLowerCase(), count: _thunderCounts[d.name.replace(/\.sui$/, '').toLowerCase()] ?? 0 }))
              .sort((a, b) => b.count - a.count)[0];
            if (topName && topName.count > 0) _expandIdleConvo(topName.bare);
          }
        }
      }

      // Sweep button: shows the next step toward USDC on Sui (see client/sweep-action.ts), hidden when there is none.
      {
        const sweepBtn = _idleOverlay.querySelector('#ski-idle-sweep') as HTMLButtonElement | null;
        let action: import('./client/sweep-action.js').SweepAction | null = null;
        const refreshSweep = async () => {
          const ws = getState();
          if (!sweepBtn || !ws.address) return;
          try {
            const [{ nextSweepAction }, { createSolSweepReader }, { getCrossChainStatus }] = await Promise.all([import('./client/sweep-action.js'), import('./client/sol-sweep.js'), import('./client/ika.js')]);
            const st = await getCrossChainStatus(ws.address);
            const dw = st.solDWalletId && st.solAddress ? st.solAddress : '';
            const dwalletUsdcMicro = dw ? await createSolSweepReader().usdcBalance(dw) : 0n;
            action = nextSweepAction({ solDWallet: dw, dwalletUsdcMicro });
          } catch (err) { console.warn('[sweep] status check failed', err); action = null; }
          if (sweepBtn.classList.contains('is-busy')) return;
          sweepBtn.textContent = action ? `\u{1F9F9} ${action.label}` : '';
          sweepBtn.hidden = !action;
          sweepBtn.style.display = action ? '' : 'none';
        };
        sweepBtn?.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!action || sweepBtn.classList.contains('is-busy')) return;
          sweepBtn.classList.add('is-busy');
          sweepBtn.textContent = '\u23F3 Working\u2026';
          const w = window as unknown as { sweepSolToSui: () => Promise<unknown> };
          try {
            await w.sweepSolToSui();
          } finally {
            sweepBtn.classList.remove('is-busy');
            setTimeout(() => { void refreshSweep(); }, 4_000);
          }
        });
        void refreshSweep();
        setInterval(() => { if (document.visibilityState === 'visible') void refreshSweep(); }, 60_000);
      }

      // Idle-screen quick actions
      _idleOverlay.querySelector('#ski-idle-quick-actions')?.addEventListener('click', async (e) => {
        // Green circle — reset everything to primary
        const greenBtn = (e.target as HTMLElement).closest('[data-action="green"]');
        if (greenBtn) {
          e.stopPropagation();
          // Close squids
          const addrRow = _idleOverlay?.querySelector('#ski-idle-addr') as HTMLElement | null;
          if (addrRow && !addrRow.hasAttribute('hidden')) { addrRow.setAttribute('hidden', ''); try { sessionStorage.setItem('ski:idle-squids', '0'); } catch {} }
          _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active');
          // Close roster
          const rp = _idleOverlay?.querySelector('#ski-idle-roster') as HTMLElement | null;
          if (rp && !rp.hasAttribute('hidden')) rp.setAttribute('hidden', '');
          // Restore to primary SuiNS name
          const _primaryName = (app.suinsName || '').replace(/\.sui$/, '');
          if (_primaryName && _idleNsInput) {
            _idleNsInput.value = _primaryName;
            nsLabel = _primaryName;
            try { localStorage.setItem('ski:ns-label', _primaryName); } catch {}
            nsPriceFetchFor = '';
            _cardCacheKey = '';
            nsAvail = null; nsTargetAddress = null; nsNftOwner = null;
            nsKioskListing = null; nsTradeportListing = null;
            fetchAndShowNsPrice(_primaryName).then(() => {
              _updateIdleStatus();
              _updateIdleCard(_primaryName);
              _expandIdleConvo(_primaryName);
            });
          } else {
            // No primary name — just clear
            if (_idleNsInput) { _idleNsInput.value = ''; _idleNsInput.dispatchEvent(new Event('input')); }
            nsLabel = '';
            try { localStorage.removeItem('ski:ns-label'); } catch {}
            nsAvail = null; nsTargetAddress = null; nsNftOwner = null;
            nsKioskListing = null; nsTradeportListing = null;
            _cardCacheKey = '';
            _updateIdleStatus();
            _updateIdleCard('');
          }
          const clearBtn = _idleOverlay?.querySelector('#ski-idle-clear') as HTMLElement | null;
          if (clearBtn) clearBtn.style.display = _primaryName ? '' : 'none';
          _updateThunderRowActive();
          _renderThunderComposePreview();
          _unfreezeGif();
          return;
        }
      });

      // Squid quick-action → toggle the cached squids rows. Never auto-fires
      // the Rumble DKG flow — that needs its own explicit button + signature.
      // Clicking the squid simply shows/hides the already-rendered addrRow,
      // and closes any competing panels (storm convo, roster, rumble panel).
      _idleOverlay.querySelector('#ski-idle-quick-actions')?.addEventListener('click', (e) => {
        const squid = (e.target as HTMLElement).closest('[data-action="rumble"]');
        if (!squid) return;
        e.stopPropagation();
        const squidBtn = _idleOverlay?.querySelector('.ski-idle-quick-btn--squid');
        const addrRow = _idleOverlay?.querySelector('#ski-idle-addr') as HTMLElement | null;
        const convo = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        const rp = _idleOverlay?.querySelector('#ski-idle-roster') as HTMLElement | null;
        const rumblePanel = _idleOverlay?.querySelector('#ski-idle-rumble-panel') as HTMLElement | null;

        // Close competing panels whenever we interact with squids.
        if (convo && !convo.hasAttribute('hidden')) { convo.setAttribute('hidden', ''); convo.innerHTML = ''; }
        if (rp && !rp.hasAttribute('hidden')) rp.setAttribute('hidden', '');
        if (rumblePanel && !rumblePanel.hasAttribute('hidden')) rumblePanel.setAttribute('hidden', '');

        if (addrRow) {
          if (!addrRow.hasAttribute('hidden')) {
            // Currently open → close
            addrRow.setAttribute('hidden', '');
            squidBtn?.classList.remove('ski-idle-quick-btn--active');
            try { sessionStorage.setItem('ski:idle-squids', '0'); } catch {}
            _unfreezeGif();
          } else {
            // Currently closed → open. If empty, delegate to the full
            // Rumble button: when cached addresses exist it renders
            // instantly and never fires DKG. If no cache + no addresses,
            // it'll prompt to Rumble — same end state as a fresh user.
            if (!addrRow.innerHTML.trim()) {
              const rumbleBtn = _idleOverlay?.querySelector('#ski-idle-rumble') as HTMLButtonElement | null;
              if (rumbleBtn) { rumbleBtn.click(); return; }
            }
            addrRow.removeAttribute('hidden');
            squidBtn?.classList.add('ski-idle-quick-btn--active');
            try { sessionStorage.setItem('ski:idle-squids', '1'); } catch {}
            _freezeGif();
          }
        }
      });

      // Storm-actions + send-group delegate same rumble handlers
      // $ button in storm mode — insert $ after last @name tag
      // Helper: set `@name$` (or `@name$amount`) into the thunder
      // input and reliably park the cursor AFTER the `$`. Browsers
      // will sometimes restore the prior selection after a
      // programmatic `.focus()`, so we re-apply the selection on a
      // stack of deferral tiers (sync → microtask → rAF → macrotask)
      // to guarantee the cursor lands at the end no matter what the
      // browser, input-click handler, or focus handler tries next.
      const _setThunderInputWithCursorAtEnd = (fullValue: string) => {
        // Live-query the input each call — handler closure may
        // reference an orphaned element after a menu re-render.
        const el = (document.getElementById('ski-idle-thunder') as HTMLInputElement | null)
          ?? _idleThunderInputEl;
        if (!el) return;
        const applyEnd = () => {
          const len = el.value.length;
          try { el.setSelectionRange(len, len); } catch {}
        };
        el.value = fullValue;
        el.focus();
        applyEnd();                       // sync
        el.dispatchEvent(new Event('input', { bubbles: true }));
        queueMicrotask(applyEnd);         // after input listeners
        requestAnimationFrame(applyEnd);  // after browser focus
        setTimeout(applyEnd, 0);          // macrotask belt-and-braces
        setTimeout(applyEnd, 60);         // after debounced side-effects
      };

      _idleOverlay.querySelector('#ski-idle-thunder-at-amount')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const cardName = _cardCurrentName || nsLabel.trim().toLowerCase() || (app.suinsName?.replace(/\.sui$/, '') || '');
        if (!cardName) return;
        _setThunderInputWithCursorAtEnd(`@${cardName}$`);
      });

      // Recall button — scans for ShieldedVault objects where
      // the user is sender, builds the recall PTB CLIENT-SIDE
      // (avoids v2→v1 BCS mismatch on WaaP), and signs.
      _idleOverlay.querySelector('#ski-idle-recall-btn')?.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const ws = getState();
        if (!ws.address) { showToast('Connect wallet first'); return; }
        const btn = ev.target as HTMLButtonElement;
        btn.disabled = true;
        btn.textContent = '\u2026';
        try {
          showToast('\u{1F50D} Scanning for recallable vaults\u2026');
          const res = await fetch('/api/recall-vaults', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ address: ws.address }),
          });
          const data = await res.json() as { vaults?: any[]; count?: number; totalSui?: number; txBase64?: string; description?: string; error?: string; message?: string };
          if (data.error) { showToast(data.error); return; }
          if (!data.count || !data.vaults?.length) { showToast(data.message || 'No vaults to recall'); return; }
          showToast(`\u21A9 ${data.description}`);

          // Build PTB client-side then pre-build to bytes
          // with our own GraphQL client. WaaP needs Uint8Array
          // (not Transaction) — passing a v2 Transaction object
          // causes WaaP to try v1 .build() which reads the
          // non-existent gasConfig.price field.
          // Build with explicit sharedObjectRef — avoids the
          // GraphQL resolver's dry-run which doesn't propagate
          // ctx.sender() correctly for entry functions that
          // check sender ownership (triggers ENotExpired).
          const { Transaction } = await import('@mysten/sui/transactions');
          const { SuiGraphQLClient } = await import('@mysten/sui/graphql');
          const { normalizeSuiAddress } = await import('@mysten/sui/utils');
          const PKG = '0x3b1dcced3f585157f48afd14a84f42e65ee57dd38be9dd73d7d94a0a1b690782';
          const CLOCK = '0x0000000000000000000000000000000000000000000000000000000000000006';
          const GQL = 'https://graphql.mainnet.sui.io/graphql';
          const _gql = new SuiGraphQLClient({ url: GQL, network: 'mainnet' });

          // Fetch ISV + gas price + sender coins in parallel
          // Batch ALL vaults with explicit sharedObjectRef —
          // avoids the GraphQL resolver's dry-run which fails
          // on recall's ctx.sender() assert. Server provides
          // ISV + version + digest for each vault. Build
          // WITHOUT client so no simulation runs.
          const tx = new Transaction();
          tx.setSender(normalizeSuiAddress(ws.address));
          for (const v of data.vaults!) {
            tx.moveCall({
              target: `${PKG}::shielded::recall`,
              arguments: [
                tx.sharedObjectRef({ objectId: v.objectId, initialSharedVersion: v.isv, mutable: true }),
                tx.sharedObjectRef({ objectId: CLOCK, initialSharedVersion: 1, mutable: false }),
              ],
            });
          }
          // Fetch gas price + sender coins for offline build
          const _gpRes = await _gql.query({ query: '{ epoch { referenceGasPrice } }' });
          tx.setGasPrice(Number((_gpRes.data as any)?.epoch?.referenceGasPrice ?? 750));
          tx.setGasBudget(50_000_000);
          const _scRes = await fetch(GQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: `query($a:SuiAddress!){ address(address:$a){ objects(filter:{type:"0x2::coin::Coin<0x2::sui::SUI>"}, first:3){ nodes{ address version digest } } } }`, variables: { a: ws.address } }) });
          const _sc = (await _scRes.json() as any)?.data?.address?.objects?.nodes ?? [];
          if (_sc.length > 0) tx.setGasPayment([{ objectId: _sc[0].address, version: String(_sc[0].version), digest: _sc[0].digest }]);
          const txBytes = await tx.build();
          const result = await signAndExecuteTransaction(txBytes);
          showToast(`\u2713 ${data.count} vault${(data.count ?? 0) > 1 ? 's' : ''} recalled (${(data.totalSui ?? 0).toFixed(2)} SUI)`);
          setTimeout(() => refreshPortfolio(true), 3000);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.toLowerCase().includes('reject')) showToast(msg.slice(0, 200));
        } finally {
          btn.disabled = false;
          btn.textContent = '\u21A9';
        }
      });

      // Quick-amount chips with popout:
      //   • $0.01 anchors right (row-reverse) and is always visible.
      //   • First tap on $0.01 pops out $1 + $7.50 to its left.
      //   • Second tap on $0.01 (while expanded) sends $0.01 and collapses.
      //   • Tapping $1 or $7.50 sends and collapses.
      //   • Clicking anywhere outside the quick-amt row while expanded collapses.
      const _topRow = _idleOverlay?.querySelector('.ski-idle-thunder-quick-amts-top') as HTMLElement | null;
      const EXPANDED_CLS = 'ski-idle-thunder-quick-amts-top--expanded';

      const _qaSend = (amt: string) => {
        const name = _cardCurrentName
          || _activeStormCounterparty
          || nsLabel.trim().toLowerCase()
          || (app.suinsName?.replace(/\.sui$/, '') || '');
        if (!name) { showToast('Search a name first'); return; }
        const value = `@${name}$${amt}`;
        _setThunderInputWithCursorAtEnd(value);
        setTimeout(() => {
          _thunderComposeStage = 'confirmed';
          _thunderComposeConfirmedRaw = value;
          _sendIdleThunder();
        }, 120);
      };

      // True when no one is picked to send to: nothing typed, or the user's own name.
      // The quick amounts then ask for a name instead of doing anything with money.
      const _isSelfCardContext = (): boolean => {
        if (_activeStormCounterparty) return false;
        const typed = nsLabel.trim().replace(/\.sui$/, '').toLowerCase();
        if (!typed) return true;
        const primary = (app.suinsName || '').replace(/\.sui$/, '').toLowerCase();
        return !!primary && typed === primary;
      };

      const _qaNoRecipient = (_amt: string) => { showToast('Type a name first, then pick an amount'); };

      let _qaOutsideHandler: ((ev: Event) => void) | null = null;
      const _qaCollapse = () => {
        _topRow?.classList.remove(EXPANDED_CLS);
        if (_qaOutsideHandler) {
          document.removeEventListener('click', _qaOutsideHandler, true);
          _qaOutsideHandler = null;
        }
      };
      const _qaExpand = () => {
        _topRow?.classList.add(EXPANDED_CLS);
        // Bind on next tick so the current click doesn't immediately collapse us.
        setTimeout(() => {
          _qaOutsideHandler = (ev: Event) => {
            const target = ev.target as HTMLElement | null;
            if (!target) return;
            if (target.closest('#ski-idle-thunder-quick-amts')) return;
            _qaCollapse();
          };
          document.addEventListener('click', _qaOutsideHandler, true);
        }, 0);
      };

      _idleOverlay.querySelectorAll<HTMLButtonElement>('.ski-idle-thunder-quick-amt').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const amt = btn.dataset.amt ?? '';
          if (!amt) return;
          const isExpanded = _topRow?.classList.contains(EXPANDED_CLS) ?? false;
          const action = _isSelfCardContext() ? _qaNoRecipient : _qaSend;
          // $0.01 — first click expands, second click (while expanded) fires.
          if (amt === '0.01') {
            if (isExpanded) {
              _qaCollapse();
              void action('0.01');
            } else {
              _qaExpand();
            }
            return;
          }
          // $1 / $7.50 — fire + collapse (only reachable while expanded).
          _qaCollapse();
          void action(amt);
        });
      });

      // Hover text: says who-first when there is nobody to send to.
      const _updateQaTitles = () => {
        const noRecipient = _isSelfCardContext();
        _idleOverlay?.querySelectorAll<HTMLButtonElement>('.ski-idle-thunder-quick-amt').forEach((btn) => {
          const amt = btn.dataset.amt ?? '';
          if (!amt || btn.id === 'ski-idle-recall-btn') return;
          btn.title = noRecipient ? `Type a name to send $${amt}` : `Send $${amt}`;
        });
      };
      _updateQaTitles();
      // Keep titles in sync with context changes. Cheap — runs a few
      // querySelectorAlls and attribute writes per event.
      window.addEventListener('ski:balance-updated', () => {
        if (_isStaleIdleMount()) return;
        _updateQaTitles();
        // MINT depends on what the wallet holds. Leave the button alone while it is doing anything else.
        if (_idleActionBtn?.textContent === 'MINT' && _idleActionBtn.dataset.signing !== '1') _updateIdleStatus();
      });

      // Hang the helper off the overlay so the identity card's
      // quick-amount buttons (rendered via _showNftPopover) can
      // reuse it without needing another closure.
      (_idleOverlay as any)._setThunderInputWithCursorAtEnd = _setThunderInputWithCursorAtEnd;

      // Diamond click → toggle target address row (own addresses or Roster lookup for others)
      _idleOverlay.querySelector('#ski-idle-status')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ws = getState();
        if (!ws.address) return;
        const viewingName = _idleNsInput?.value?.trim().toLowerCase() || '';
        const ownName = (app.suinsName || '').replace(/\.sui$/, '').toLowerCase();

        if (!viewingName) return;
        const isOwnName = nsAvail === 'owned' || nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === viewingName);

        if (!isOwnName && nsAvail === 'grace') { showToast(`${viewingName}.sui is in its grace period`); return; }
        if (!isOwnName) { showToast('You don\u2019t own this name'); return; }
        if (viewingName === ownName) { showToast(`${viewingName}.sui is already your default`); return; }

        // Set as default SuiNS name — same as SKI menu
        const domain = viewingName.endsWith('.sui') ? viewingName : `${viewingName}.sui`;
        const statusEl = _idleOverlay?.querySelector('#ski-idle-status') as HTMLElement | null;
        if (statusEl) statusEl.style.opacity = '0.3';
        try {
          const { bytes: setDefaultBytes } = await buildSetDefaultNsTx(ws.address, domain);
          const result = await signAndExecuteTransaction(setDefaultBytes);
          if (!result.digest) throw new Error('Transaction returned no digest');
          const eff = result.effects as Record<string, unknown> | undefined;
          const st = eff?.status as { status?: string; error?: string } | undefined;
          if (st?.status === 'failure') throw new Error(st.error || 'Transaction failed on-chain');
          app.suinsName = domain;
          suinsCache[ws.address] = domain;
          try { localStorage.setItem(`ski:suins:${ws.address}`, domain); } catch {}
          updateSkiDot('blue-square', domain);
          renderWidget();
          renderSkiBtn();
          showToast(`${domain} set as primary \u2713`);
          _rosterCache = null;
          _updateIdleCard(domain.replace(/\.sui$/, ''));
          _updateIdleStatus();
          // Trigger layout recalculation
          window.dispatchEvent(new Event('resize'));
          void _autoPlugPasskiEthForPrimary(domain, ws.address);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed';
          if (!msg.toLowerCase().includes('reject')) showToast(msg);
        } finally {
          if (statusEl) statusEl.style.opacity = '';
        }
      });

      // Address rows + QR are handled exclusively by the Rumble/squids button below

      // Rumble button → dispatch ski:rumble event
      _idleOverlay.querySelector('#ski-idle-rumble')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.add('ski-idle-quick-btn--active');
        const ws = getState();
        if (!ws.address) { showToast('Connect wallet first'); _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active'); return; }
        const btn = e.currentTarget as HTMLButtonElement;
        btn.disabled = true;
        btn.innerHTML = '\ud83e\udd91 ...';

        // Show rumble panel in the convo area
        const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        if (convoEl) {
          convoEl.removeAttribute('hidden');
          convoEl.innerHTML = '<div class="ski-idle-rumble-panel" id="ski-idle-rumble-panel"></div>';
        }
        const panel = _idleOverlay?.querySelector('#ski-idle-rumble-panel') as HTMLElement | null;

        const addStep = (label: string, status: 'pending' | 'active' | 'done' | 'skip') => {
          if (!panel) return;
          const colors = { pending: 'rgba(255,255,255,0.3)', active: '#FFB800', done: '#22c55e', skip: '#ef4444' };
          const icons = { pending: '\u25cb', active: '\u26a1', done: '\u2713', skip: '\u2022' };
          const step = document.createElement('div');
          step.className = 'ski-idle-rumble-step';
          step.style.cssText = `color:${colors[status]};font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:0.7rem;font-weight:600;padding:3px 6px;display:flex;align-items:center;gap:6px`;
          step.innerHTML = `<span style="font-size:0.8rem">${icons[status]}</span> ${esc(label)}`;
          step.dataset.status = status;
          panel.appendChild(step);
          if (convoEl) convoEl.scrollTop = convoEl.scrollHeight;
          return step;
        };

        const updateStep = (step: HTMLElement | undefined, status: 'done' | 'skip' | 'active', newLabel?: string) => {
          if (!step) return;
          const colors = { active: '#FFB800', done: '#22c55e', skip: '#ef4444' };
          const icons = { active: '\u26a1', done: '\u2713', skip: '\u2022' };
          step.style.color = colors[status];
          step.dataset.status = status;
          const iconSpan = step.querySelector('span');
          if (iconSpan) iconSpan.textContent = icons[status];
          if (newLabel) {
            step.innerHTML = `<span style="font-size:0.8rem">${icons[status]}</span> ${newLabel}`;
          }
        };

        try {
          // Check cache first — instant if addresses already known
          const cachedBtc = app.btcAddress || '';
          const cachedEth = app.ethAddress || '';
          const cachedSol = app.solAddress || '';

          // All chains cached → show instantly, no RPC
          if (cachedBtc && cachedSol) {
            const status = { btcAddress: cachedBtc, ethAddress: cachedEth, solAddress: cachedSol };
            // Hide rumble panel, show address row instead
            if (convoEl) convoEl.setAttribute('hidden', '');
            const addrRow = _idleOverlay?.querySelector('#ski-idle-addr') as HTMLElement | null;
            if (addrRow) {
              if (!addrRow.hasAttribute('hidden')) {
                addrRow.setAttribute('hidden', '');
                _unfreezeGif();
              } else {
                // Squids always shows the user's OWN dWallet addresses,
                // regardless of which name card is currently displayed.
                // Viewing another person's chains is a separate SUIAMI flow.
                const addr = ws.address || '';
                const short = `${addr.slice(0, 6)}\u2026${addr.slice(-6)}`;
                const cachedBaseAddr = status.ethAddress; // same EVM address
                const cachedTronAddr = status.ethAddress ? ethToTron(status.ethAddress) : '';
                const suiIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline"><svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#22c55e" stroke="white" stroke-width="2.5"/><text x="20" y="20" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="22" font-weight="700" fill="white">$</text></svg></span>`;
                const btcIcon = `<img src="${BTC_ICON_URI}" class="ski-idle-addr-icon" alt="BTC">`;
                const solIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline">${SOL_ICON_SVG}</span>`;
                const ethIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline"><svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#627eea" stroke="white" stroke-width="2.5"/><g transform="translate(10,3.5) scale(0.037)"><path d="M269.9 325.2L0 447.8l269.9 159.6 270-159.6z" fill="#fff" opacity="0.6"/><path d="M0.1 447.8l269.9 159.6V0z" fill="#fff" opacity="0.45"/><path d="M270 0v607.4l269.9-159.6z" fill="#fff" opacity="0.8"/><path d="M0 499l269.9 380.4V658.5z" fill="#fff" opacity="0.45"/><path d="M269.9 658.5v220.9L540 499z" fill="#fff" opacity="0.8"/></g></svg></span>`;
                const baseIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline"><svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#0052FF" stroke="white" stroke-width="2.5"/><g transform="translate(11,10.5) scale(0.475)"><path d="M19.1 0C8.6 0 0 8.5 0 19s8.6 19 19.1 19c9 0 16.6-6.2 18.6-14.6H24.8c-1.7 3.4-5.2 5.7-9.2 5.7-5.7 0-10.3-4.7-10.3-10.4 0-5.7 4.6-10.4 10.3-10.4 3.8 0 7.1 2.1 8.9 5.2h13.1C35.5 6 27.9 0 19.1 0z" fill="white"/></g></svg></span>`;
                const tronIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline"><svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#FF0013" stroke="white" stroke-width="2.5"/><g transform="translate(7.5,11) scale(0.046)"><path d="M378.8 0H4.5L167.1 340.7 505 121.1 378.8 0zM182.7 261.8L71.1 44.4h270.5L182.7 261.8zM204.1 294.5L454.4 147l-112.7 344.4L204.1 294.5z" fill="white"/></g></svg></span>`;

                // Per-row USD balances
                const _suiUsd2 = app.sui * (suiPriceCache?.price ?? 0) + app.stableUsd;
                const _solUsd2 = app.solBalance > 0 ? app.solBalance * (getTokenPrice('SOL') ?? 83) : 0;
                const _fmtBal2 = (v: number) => {
                  if (!Number.isFinite(v) || v < 0) return '';
                  const num = v >= 0.50 ? Math.round(v).toLocaleString() : v > 0 ? v.toFixed(2) : '0';
                  return `<span class="ski-idle-addr-bal"><span class="ski-idle-addr-bal-sign">$</span><span class="ski-idle-addr-bal-num">${num}</span></span>`;
                };

                // Resolve cross-chain addresses: own wallet first, then cached IKA for any address
                const _isOwnAddr = ws.address && addr.toLowerCase() === ws.address.toLowerCase();
                const _hasSuiamiProof = _suiamiVerifyHtml.includes('verified');
                let _btc = '', _eth = '', _sol = '';
                if (_isOwnAddr) {
                  _btc = status.btcAddress || '';
                  _eth = status.ethAddress || '';
                  _sol = status.solAddress || '';
                } else {
                  // Look up cached IKA addresses for this address
                  try {
                    const cached = localStorage.getItem(`ski:ika-addrs:${addr}`);
                    if (cached) { const p = JSON.parse(cached); _btc = p.btc || ''; _eth = p.eth || ''; _sol = p.sol || ''; }
                  } catch {}
                }
                const _baseAddr = _eth; // same EVM address
                const _tronAddr = _eth ? ethToTron(_eth) : '';
                const suiLine = `<span class="ski-idle-addr-line ski-idle-addr-line--sui" title="${addr}">${suiIcon} <span class="ski-idle-addr-hex">${short}</span>${_isOwnAddr ? _fmtBal2(_suiUsd2) : ''}</span>`;

                // --- Cross-chain rows: dark placeholders when viewing others without SUIAMI ---
                if (!_isOwnAddr && !_hasSuiamiProof) {
                  // Dark blurred placeholder rows for cross-chain addresses
                  const _darkText = `<span class="ski-idle-addr-dark-text">\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022</span>`;
                  const darkBtc = `<span class="ski-idle-addr-line ski-idle-addr-dark">${btcIcon} ${_darkText}</span>`;
                  const darkSol = `<span class="ski-idle-addr-line ski-idle-addr-dark">${solIcon} ${_darkText}</span>`;
                  const darkEth = `<span class="ski-idle-addr-line ski-idle-addr-dark">${ethIcon} ${_darkText}</span>`;
                  const darkTron = `<span class="ski-idle-addr-line ski-idle-addr-dark">${tronIcon} ${_darkText}</span>`;
                  const _myName = (app.suinsName || '').replace(/\.sui$/, '') || 'you';
                  const revealQr = `<div class="ski-idle-addr-qr ski-idle-addr-reveal-qr" data-qr-addr="${esc(addr)}"></div>`;
                  const revealBtn = `<button class="ski-idle-addr-suiami ski-idle-addr-suiami--join" type="button" title="SUIAMI? I AM ${esc(_myName)}">SUIAMI REVEAL</button>`;
                  addrRow.innerHTML = `${suiLine}<div class="ski-idle-addr-reveal-wrap">${darkBtc}${darkSol}${darkEth}${darkTron}${revealQr}${revealBtn}</div>`;
                  // Populate QR async
                  const _revealQrEl = addrRow.querySelector('.ski-idle-addr-reveal-qr');
                  if (_revealQrEl) _getAddrQrSvg(addr, 'usd').then(svg => { _revealQrEl.innerHTML = svg; });
                } else if (!_isOwnAddr && _hasSuiamiProof) {
                  // Viewing someone else with SUIAMI proof — fetch from on-chain roster
                  const btcLine = _btc ? `<span class="ski-idle-addr-line ski-idle-addr-line--btc" title="${_btc}">${btcIcon} ${_btc.slice(0, 6)}\u2026${_btc.slice(-6)}</span>` : '';
                  const solLine = _sol ? `<span class="ski-idle-addr-line ski-idle-addr-line--sol" title="${_sol}">${solIcon} ${_sol.slice(0, 6)}\u2026${_sol.slice(-6)}</span>` : '';
                  const baseChip = _baseAddr ? `<span class="ski-idle-addr-l2-chip" data-l2="base" title="Base L2">${baseIcon}</span>` : '';
                  const ethLine = _eth ? `<span class="ski-idle-addr-line ski-idle-addr-line--eth" title="${_eth}">${ethIcon} ${_eth.slice(0, 6)}\u2026${_eth.slice(-6)}${baseChip}</span>` : '';
                  const baseLine = _baseAddr ? `<span class="ski-idle-addr-line ski-idle-addr-line--base" style="padding-left:1.2em;display:none" title="${_baseAddr}">${baseIcon} ${_baseAddr.slice(0, 6)}\u2026${_baseAddr.slice(-6)}</span>` : '';
                  const tronLine = _tronAddr ? `<span class="ski-idle-addr-line ski-idle-addr-line--tron" title="${_tronAddr}">${tronIcon} ${_tronAddr.slice(0, 6)}\u2026${_tronAddr.slice(-6)}</span>` : '';
                  const suiamiLine = `<button class="ski-idle-addr-suiami ski-idle-addr-suiami--verified" type="button" title="Click to copy SUIAMI proof">\u2713 SUIAMI</button>`;
                  addrRow.innerHTML = `${suiLine}${btcLine}${solLine}${ethLine}${baseLine}${tronLine}${suiamiLine}`;
                  // Async fetch from on-chain roster to fill in missing cross-chain addresses
                  (async () => {
                    try {
                      const { readRosterByAddress } = await import('./suins.js');
                      const roster = await readRosterByAddress(addr);
                      if (!roster) return;
                      let rBtc = roster.chains?.['btc'] || '';
                      let rEth = roster.chains?.['eth'] || '';
                      let rSol = roster.chains?.['sol'] || '';
                      // If roster has a walrus_blob_id, fetch the blob for richer data
                      if (roster.walrus_blob_id) {
                        try {
                          const { fetchRosterBlob } = await import('./client/roster.js');
                          const blob = await fetchRosterBlob<Record<string, any>>(roster.walrus_blob_id);
                          if (blob) {
                            rBtc = rBtc || blob.btc || blob.btcAddress || '';
                            rEth = rEth || blob.eth || blob.ethAddress || '';
                            rSol = rSol || blob.sol || blob.solAddress || '';
                          }
                        } catch {}
                      }
                      if (!rBtc && !rEth && !rSol && !roster.verified) return;
                      // Cache for future use
                      try { localStorage.setItem(`ski:ika-addrs:${addr}`, JSON.stringify({ btc: rBtc, eth: rEth, sol: rSol })); } catch {}
                      // Re-render cross-chain rows with roster data
                      const rBase = rEth;
                      const rTron = rEth ? ethToTron(rEth) : '';
                      const rBtcLine = rBtc ? `<span class="ski-idle-addr-line ski-idle-addr-line--btc" title="${rBtc}">${btcIcon} ${rBtc.slice(0, 6)}\u2026${rBtc.slice(-6)}</span>` : '';
                      const rSolLine = rSol ? `<span class="ski-idle-addr-line ski-idle-addr-line--sol" title="${rSol}">${solIcon} ${rSol.slice(0, 6)}\u2026${rSol.slice(-6)}</span>` : '';
                      const rBaseChip = rBase ? `<span class="ski-idle-addr-l2-chip" data-l2="base" title="Base L2">${baseIcon}</span>` : '';
                      const rEthLine = rEth ? `<span class="ski-idle-addr-line ski-idle-addr-line--eth" title="${rEth}">${ethIcon} ${rEth.slice(0, 6)}\u2026${rEth.slice(-6)}${rBaseChip}</span>` : '';
                      const rBaseLine = rBase ? `<span class="ski-idle-addr-line ski-idle-addr-line--base" style="padding-left:1.2em;display:none" title="${rBase}">${baseIcon} ${rBase.slice(0, 6)}\u2026${rBase.slice(-6)}</span>` : '';
                      const rTronLine = rTron ? `<span class="ski-idle-addr-line ski-idle-addr-line--tron" title="${rTron}">${tronIcon} ${rTron.slice(0, 5)}\u2026${rTron.slice(-5)} <span style="opacity:0.5;font-size:0.75rem">USDT</span></span>` : '';
                      // Update SUIAMI button with dWallet badge if roster is verified
                      let rSuiamiLine = suiamiLine;
                      if (roster.verified) {
                        rSuiamiLine = `<button class="ski-idle-addr-suiami ski-idle-addr-suiami--verified ski-idle-addr-suiami--dwallet" type="button" title="dWallet-attested identity">\u2713 SUIAMI \u2b21</button>`;
                      }
                      addrRow.innerHTML = `${suiLine}${rBtcLine}${rSolLine}${rEthLine}${rBaseLine}${rTronLine}${rSuiamiLine}`;
                    } catch {}
                  })();
                } else {
                  // Own wallet — show all addresses directly with USD balances
                  const _btcUsd2 = (getTokenPrice('BTC') ?? 0) * app.btcBalance;
                  const _ethTotalUsd2 = ((getTokenPrice('ETH') ?? 0) * app.ethBalance) + app.ethUsdc;
                  const _tronUsd2 = app.tronUsdt;
                  const _shortStr = (s: string) => `${s.slice(0, 6)}\u2026${s.slice(-6)}`;
                  const btcLine = _btc ? `<span class="ski-idle-addr-line ski-idle-addr-line--btc" title="${_btc}">${btcIcon} <span class="ski-idle-addr-hex">${_shortStr(_btc)}</span>${_fmtBal2(_btcUsd2)}</span>` : '';
                  const solLine = _sol ? `<span class="ski-idle-addr-line ski-idle-addr-line--sol" title="${_sol}">${solIcon} <span class="ski-idle-addr-hex">${_shortStr(_sol)}</span>${_fmtBal2(_solUsd2)}</span>` : '';
                  const baseChip = _baseAddr ? `<span class="ski-idle-addr-l2-chip" data-l2="base" title="Base L2">${baseIcon}</span>` : '';
                  const ethLine = _eth ? `<span class="ski-idle-addr-line ski-idle-addr-line--eth" title="${_eth}">${ethIcon} <span class="ski-idle-addr-hex">${_shortStr(_eth)}</span>${baseChip}${_fmtBal2(_ethTotalUsd2)}</span>` : '';
                  const baseLine = _baseAddr ? `<span class="ski-idle-addr-line ski-idle-addr-line--base" style="padding-left:1.2em;display:none" title="${_baseAddr}">${baseIcon} <span class="ski-idle-addr-hex">${_shortStr(_baseAddr)}</span></span>` : '';
                  const tronLine = _tronAddr ? `<span class="ski-idle-addr-line ski-idle-addr-line--tron" title="${_tronAddr}">${tronIcon} <span class="ski-idle-addr-hex">${_shortStr(_tronAddr)}</span>${_fmtBal2(_tronUsd2)}</span>` : '';
                  const suiamiLine = `<button class="ski-idle-addr-suiami ski-idle-addr-suiami--verified" type="button" title="Click to copy SUIAMI proof">\u2713 SUIAMI</button>`;
                  const qrTop = `<div class="ski-idle-addr-qr-top" id="ski-idle-addr-qr-top" style="--addr-qr-color:#4da2ff"></div>`;
                  addrRow.innerHTML = `${qrTop}${suiLine}${btcLine}${solLine}${ethLine}${baseLine}${tronLine}${suiamiLine}`;
                  // Render initial QR (sui) + wire chain-row clicks to swap it.
                  const _qrEl = addrRow.querySelector('#ski-idle-addr-qr-top') as HTMLElement | null;
                  const _setQr = (mode: 'usd' | 'sui' | 'btc' | 'sol' | 'eth' | 'tron', qaddr: string, color: string) => {
                    if (!_qrEl || !qaddr) return;
                    _qrEl.style.setProperty('--addr-qr-color', color);
                    _getAddrQrSvg(qaddr, mode).then(svg => { if (_qrEl) _qrEl.innerHTML = svg; }).catch(() => {});
                  };
                  // Highlight a chain row in its chain color + deselect siblings.
                  const _selectChainRow = (el: HTMLElement | null, color: string) => {
                    if (!el) return;
                    addrRow.querySelectorAll('.ski-idle-addr-line[data-addr-selected="1"]').forEach(s => {
                      const h = s as HTMLElement;
                      h.style.removeProperty('--addr-sel-bg');
                      h.style.removeProperty('--addr-sel-color');
                      h.removeAttribute('data-addr-selected');
                    });
                    el.setAttribute('data-addr-selected', '1');
                    el.style.setProperty('--addr-sel-bg', `${color}25`);
                    el.style.setProperty('--addr-sel-color', color);
                  };
                  _setQr('usd', addr, '#22c55e');
                  _selectChainRow(addrRow.querySelector('.ski-idle-addr-line--sui'), '#22c55e');
                  // Click the QR to expand/shrink it.
                  _qrEl?.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    _qrEl.classList.toggle('ski-idle-addr-qr-top--expanded');
                  });
                  // Each chain row clickable → update QR + highlight row + copy.
                  const _wireQr = (sel: string, mode: 'usd' | 'sui' | 'btc' | 'sol' | 'eth' | 'tron', qaddr: string, color: string) => {
                    const el = addrRow.querySelector(sel) as HTMLElement | null;
                    if (!el || !qaddr) return;
                    el.addEventListener('click', (ev) => {
                      ev.stopPropagation();
                      ev.preventDefault();
                      _setQr(mode, qaddr, color);
                      _selectChainRow(el, color);
                      navigator.clipboard.writeText(qaddr).catch(() => {});
                    }, true);
                  };
                  // Hover swap: hex → chain@name (or name.sui for sui row).
                  const _bareName = (app.suinsName || '').replace(/\.sui$/, '');
                  const _wireHover = (sel: string, label: string) => {
                    if (!_bareName || !label) return;
                    const el = addrRow.querySelector(sel) as HTMLElement | null;
                    if (!el) return;
                    const hexEl = el.querySelector('.ski-idle-addr-hex') as HTMLElement | null;
                    if (!hexEl) return;
                    const orig = hexEl.textContent || '';
                    el.addEventListener('mouseenter', () => { hexEl.textContent = label; });
                    el.addEventListener('mouseleave', () => { hexEl.textContent = orig; });
                  };
                  _wireHover('.ski-idle-addr-line--sui', `${_bareName}.sui`);
                  _wireHover('.ski-idle-addr-line--btc', `btc@${_bareName}`);
                  _wireHover('.ski-idle-addr-line--sol', `sol@${_bareName}`);
                  _wireHover('.ski-idle-addr-line--eth', `eth@${_bareName}`);
                  _wireHover('.ski-idle-addr-line--tron', `tron@${_bareName}`);
                  _wireQr('.ski-idle-addr-line--sui', 'usd', addr, '#22c55e');
                  _wireQr('.ski-idle-addr-line--btc', 'btc', _btc, '#f7931a');
                  _wireQr('.ski-idle-addr-line--sol', 'sol', _sol, '#9945FF');
                  _wireQr('.ski-idle-addr-line--eth', 'eth', _eth, '#627eea');
                  _wireQr('.ski-idle-addr-line--tron', 'tron', _tronAddr, '#FF0013');
                }

                addrRow.removeAttribute('hidden');
                _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.add('ski-idle-quick-btn--active');
                _freezeGif();
                // Wire up SUIAMI button — copy proof if verified, or request SUIAMI if reveal prompt
                addrRow.querySelector('.ski-idle-addr-suiami')?.addEventListener('click', (ev) => {
                  ev.stopPropagation();
                  if (!_isOwnAddr && !_hasSuiamiProof) {
                    // "SUIAMI to reveal" button — dispatch request event
                    window.dispatchEvent(new CustomEvent('ski:request-suiami', {
                      detail: { name: app.suinsName?.replace(/\.sui$/, '') || '' }
                    }));
                  } else if (_suiamiProofToken) {
                    navigator.clipboard.writeText(_suiamiProofToken).then(() => showToast('SUIAMI proof copied')).catch(() => {});
                  }
                });
                addrRow.querySelectorAll('.ski-idle-addr-line').forEach(el => {
                  el.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    const h = el as HTMLElement;
                    const full = h.title || '';
                    const c = h.classList.contains('ski-idle-addr-line--btc') ? '#f7931a' : h.classList.contains('ski-idle-addr-line--sol') ? '#c084fc' : h.classList.contains('ski-idle-addr-line--eth') ? '#818cf8' : h.classList.contains('ski-idle-addr-line--base') ? '#0052FF' : h.classList.contains('ski-idle-addr-line--tron') ? '#FF0013' : '#22c55e';
                    toggleAddrRow(h, full, c);
                  });
                });
                // L2 chip → uncollapse Base row
                addrRow.querySelectorAll('.ski-idle-addr-l2-chip').forEach(chip => {
                  chip.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    const baseRow = addrRow.querySelector('.ski-idle-addr-line--base') as HTMLElement | null;
                    if (!baseRow) return;
                    const visible = baseRow.style.display !== 'none';
                    baseRow.style.display = visible ? 'none' : '';
                    (chip as HTMLElement).style.opacity = visible ? '1' : '0.4';
                  });
                });
                const _closeAddr = (ev: Event) => {
                  if (addrRow.contains(ev.target as Node)) return;
                  addrRow.setAttribute('hidden', '');
                  _unfreezeGif();
                  _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active');
                  _idleOverlay?.removeEventListener('click', _closeAddr);
                  document.removeEventListener('click', _closeAddrDoc);
                };
                const _closeAddrDoc = (ev: Event) => {
                  if (_idleOverlay?.contains(ev.target as Node)) return;
                  addrRow.setAttribute('hidden', '');
                  _unfreezeGif();
                  _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active');
                  document.removeEventListener('click', _closeAddrDoc);
                  _idleOverlay?.removeEventListener('click', _closeAddr);
                };
                setTimeout(() => {
                  _idleOverlay?.addEventListener('click', _closeAddr);
                  document.addEventListener('click', _closeAddrDoc);
                }, 50);
              }
            }
            btn.disabled = false;
            btn.innerHTML = '\ud83e\udd91 Rumble';
            return;
          }

          // Not all chains cached — RPC check then provision
          const checkStep = addStep('Checking existing dWallets...', 'active');
          const { getCrossChainStatus } = await import('./client/ika.js');
          const status = await getCrossChainStatus(ws.address);
          updateStep(checkStep, 'done', 'dWallet status loaded');

          // Show what exists
          const secpStep = addStep(
            status.btcAddress ? `secp256k1 already active` : 'secp256k1 — needs provisioning',
            status.btcAddress ? 'skip' : 'pending',
          );
          const edStep = addStep(
            status.solAddress ? `ed25519 already active` : 'ed25519 — needs provisioning',
            status.solAddress ? 'skip' : 'pending',
          );

          // Step 2: Provision if needed
          if (!status.btcAddress || !status.solAddress) {
            // If card shows a different name, resolve its address and send DWalletCap there
            const _cardName = _idleOverlay?.querySelector('.ski-idle-card-name')?.textContent?.trim().replace(/\.sui$/, '') || '';
            const _ownName = (app.suinsName || '').replace(/\.sui$/, '');
            let targetRumble: string | undefined;
            if (_cardName && _cardName !== _ownName) {
              const _resolved = nsTargetAddress || nsNftOwner;
              if (_resolved) targetRumble = _resolved;
            }
            // Fast-fail: check SuiNS name before starting Rumble — make clickable & autofocus name.sui
            if (!app.suinsName) {
              const failStep = addStep('\u2715 SuiNS name required \u2014 click to set name.sui \u2192', 'skip');
              failStep.style.cursor = 'pointer';
              failStep.addEventListener('click', (fe) => {
                fe.stopPropagation();
                _focusIdleNameInput(true);
              });
              _focusIdleNameInput(false);
              btn.disabled = false;
              btn.innerHTML = '\ud83e\udd91 Rumble';
              return;
            }

            const provStep = addStep(targetRumble ? `Rumble → ${_cardName}.sui...` : 'Rumble starting...', 'active');

            // Register listeners BEFORE dispatching — ski:rumble may resolve synchronously
            await new Promise<void>((resolve) => {
              const onProgress = ((ev: CustomEvent) => {
                const stage = ev.detail as string;
                if (stage.includes('secp256k1')) updateStep(secpStep, stage.includes('fail') ? 'skip' : 'active', stage);
                else if (stage.includes('ed25519')) updateStep(edStep, stage.includes('fail') ? 'skip' : 'active', stage);
                else if (stage === 'Done!') {
                  updateStep(provStep, 'done', 'Rumble complete');
                } else if (stage.includes('Failed') || stage.includes('failed')) {
                  updateStep(provStep, 'skip', stage);
                }
              }) as EventListener;

              const onComplete = ((ev: CustomEvent) => {
                window.removeEventListener('ski:rumble-progress', onProgress);
                window.removeEventListener('ski:rumble-complete', onComplete as EventListener);
                const result = ev.detail;
                if (result?.error) {
                  updateStep(provStep, 'skip', result.error);
                } else {
                  if (result?.btcAddress) updateStep(secpStep, 'done', `secp256k1 \u2713 BTC + ETH`);
                  if (result?.solAddress) updateStep(edStep, 'done', `ed25519 \u2713 SOL`);
                  if (!result?.btcAddress && !result?.solAddress) updateStep(provStep, 'skip', 'Rumble failed \u2014 no chains provisioned');
                }
                resolve();
              }) as EventListener;

              window.addEventListener('ski:rumble-progress', onProgress);
              window.addEventListener('ski:rumble-complete', onComplete as EventListener);
              // Dispatch AFTER listeners are registered — ski:rumble may resolve synchronously
              window.dispatchEvent(new CustomEvent('ski:rumble', { detail: { targetRumble } }));
              setTimeout(() => resolve(), 300_000);
            });
          }

          // Step 3: Final summary — expandable chain addresses
          const final = await getCrossChainStatus(ws.address);
          const chains: string[] = [];
          if (final.btcAddress) { chains.push('BTC'); updateStep(secpStep, 'done', `secp256k1 \u2713 BTC + ETH`); }
          if (final.ethAddress) chains.push('ETH');
          if (final.solAddress) { chains.push('SOL'); updateStep(edStep, 'done', `ed25519 \u2713 SOL`); }

          // Persist to app state + cache so future overlay opens hit the
          // cached render path. Then re-trigger the cached render now so
          // the user sees the hex address row immediately, not just the
          // rumble status panel.
          if (final.btcAddress || final.solAddress || final.ethAddress) {
            if (final.btcAddress) app.btcAddress = final.btcAddress;
            if (final.ethAddress) app.ethAddress = final.ethAddress;
            if (final.solAddress) app.solAddress = final.solAddress;
            try {
              localStorage.setItem(`ski:ika-addrs:${ws.address}`, JSON.stringify({
                btc: app.btcAddress, eth: app.ethAddress, sol: app.solAddress,
              }));
            } catch {}
            // Trigger a balance refresh now that addresses are live.
            refreshPortfolio(true).catch(() => {});
            // Render addresses directly into the addrRow as monospace chips
            const addrRow = _idleOverlay?.querySelector('#ski-idle-addr') as HTMLElement | null;
            if (addrRow) {
              const addr = ws.address || '';
              const short = `${addr.slice(0, 6)}\u2026${addr.slice(-6)}`;
              const _btc = final.btcAddress || '';
              const _sol = final.solAddress || '';
              const _eth = final.ethAddress || '';
              const suiIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline"><svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#22c55e" stroke="white" stroke-width="2.5"/><text x="20" y="20" text-anchor="middle" dominant-baseline="central" font-family="Inter,system-ui,sans-serif" font-size="22" font-weight="700" fill="white">$</text></svg></span>`;
              const btcIcon = `<img src="${BTC_ICON_URI}" class="ski-idle-addr-icon" alt="BTC">`;
              const solIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline">${SOL_ICON_SVG}</span>`;
              const ethIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline"><svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#627eea" stroke="white" stroke-width="2.5"/><path d="M20 8 L13 21 L20 25 Z" fill="#fff" opacity="0.6"/><path d="M20 8 L27 21 L20 25 Z" fill="#fff"/><path d="M20 26 L13 22 L20 32 Z" fill="#fff" opacity="0.6"/><path d="M20 26 L27 22 L20 32 Z" fill="#fff"/></svg></span>`;
              const tronIcon = `<span class="ski-idle-addr-icon ski-idle-addr-icon--inline"><svg viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="17.5" fill="#FF0013" stroke="white" stroke-width="2.5"/><g transform="translate(7.5,11) scale(0.046)"><path d="M378.8 0H4.5L167.1 340.7 505 121.1 378.8 0zM182.7 261.8L71.1 44.4h270.5L182.7 261.8zM204.1 294.5L454.4 147l-112.7 344.4L204.1 294.5z" fill="white"/></g></svg></span>`;
              const _tron = _eth ? ethToTron(_eth) : '';
              const _fmtBalFb = (v: number) => {
                if (!Number.isFinite(v) || v < 0) return '';
                const num = v >= 0.50 ? Math.round(v).toLocaleString() : v > 0 ? v.toFixed(2) : '0';
                return `<span class="ski-idle-addr-bal"><span class="ski-idle-addr-bal-sign">$</span><span class="ski-idle-addr-bal-num">${num}</span></span>`;
              };
              const _solUsd2Fb = (getTokenPrice('SOL') ?? 0) * app.solBalance;
              const _btcUsd2Fb = (getTokenPrice('BTC') ?? 0) * app.btcBalance;
              const _ethUsd2Fb = ((getTokenPrice('ETH') ?? 0) * app.ethBalance) + app.ethUsdc;
              const _tronUsd2Fb = app.tronUsdt;
              const suiLine = `<span class="ski-idle-addr-line ski-idle-addr-line--sui" title="${addr}">${suiIcon} <span class="ski-idle-addr-hex">${short}</span></span>`;
              const btcLine = _btc ? `<span class="ski-idle-addr-line ski-idle-addr-line--btc" title="${_btc}">${btcIcon} <span class="ski-idle-addr-hex">${_btc.slice(0, 6)}\u2026${_btc.slice(-6)}</span>${_fmtBalFb(_btcUsd2Fb)}</span>` : '';
              const solLine = _sol ? `<span class="ski-idle-addr-line ski-idle-addr-line--sol" title="${_sol}">${solIcon} <span class="ski-idle-addr-hex">${_sol.slice(0, 6)}\u2026${_sol.slice(-6)}</span>${_fmtBalFb(_solUsd2Fb)}</span>` : '';
              const ethLine = _eth ? `<span class="ski-idle-addr-line ski-idle-addr-line--eth" title="${_eth}">${ethIcon} <span class="ski-idle-addr-hex">${_eth.slice(0, 6)}\u2026${_eth.slice(-6)}</span>${_fmtBalFb(_ethUsd2Fb)}</span>` : '';
              const tronLine = _tron ? `<span class="ski-idle-addr-line ski-idle-addr-line--tron" title="${_tron}">${tronIcon} <span class="ski-idle-addr-hex">${_tron.slice(0, 6)}\u2026${_tron.slice(-6)}</span>${_fmtBalFb(_tronUsd2Fb)}</span>` : '';
              const qrTop = `<div class="ski-idle-addr-qr-top" id="ski-idle-addr-qr-top" style="--addr-qr-color:#4da2ff"></div>`;
              addrRow.innerHTML = `${qrTop}${suiLine}${btcLine}${solLine}${ethLine}${tronLine}`;
              const _qrEl = addrRow.querySelector('#ski-idle-addr-qr-top') as HTMLElement | null;
              const _setQr = (mode: 'usd' | 'sui' | 'btc' | 'sol' | 'eth' | 'tron', qaddr: string, color: string) => {
                if (!_qrEl || !qaddr) return;
                _qrEl.style.setProperty('--addr-qr-color', color);
                _getAddrQrSvg(qaddr, mode).then(svg => { if (_qrEl) _qrEl.innerHTML = svg; }).catch(() => {});
              };
              const _selectChainRow = (el: HTMLElement | null, color: string) => {
                if (!el || !addrRow) return;
                addrRow.querySelectorAll('.ski-idle-addr-line[data-addr-selected="1"]').forEach(s => {
                  const h = s as HTMLElement;
                  h.style.removeProperty('--addr-sel-bg');
                  h.style.removeProperty('--addr-sel-color');
                  h.removeAttribute('data-addr-selected');
                });
                el.setAttribute('data-addr-selected', '1');
                el.style.setProperty('--addr-sel-bg', `${color}25`);
                el.style.setProperty('--addr-sel-color', color);
              };
              _setQr('usd', addr, '#22c55e');
              _selectChainRow(addrRow.querySelector('.ski-idle-addr-line--sui'), '#22c55e');
              _qrEl?.addEventListener('click', (ev) => {
                ev.stopPropagation();
                _qrEl.classList.toggle('ski-idle-addr-qr-top--expanded');
              });
              const _wireQr = (sel: string, mode: 'usd' | 'sui' | 'btc' | 'sol' | 'eth' | 'tron', qaddr: string, color: string) => {
                const el = addrRow.querySelector(sel) as HTMLElement | null;
                if (!el || !qaddr) return;
                el.addEventListener('click', (ev) => {
                  ev.stopPropagation();
                  ev.preventDefault();
                  _setQr(mode, qaddr, color);
                  _selectChainRow(el, color);
                  navigator.clipboard.writeText(qaddr).catch(() => {});
                }, true);
              };
              // Hover swap: hex → chain@name (or name.sui).
              const _bareName = (app.suinsName || '').replace(/\.sui$/, '');
              const _wireHover = (sel: string, label: string) => {
                if (!_bareName || !label) return;
                const el = addrRow.querySelector(sel) as HTMLElement | null;
                if (!el) return;
                const hexEl = el.querySelector('.ski-idle-addr-hex') as HTMLElement | null;
                if (!hexEl) return;
                const orig = hexEl.textContent || '';
                el.addEventListener('mouseenter', () => { hexEl.textContent = label; });
                el.addEventListener('mouseleave', () => { hexEl.textContent = orig; });
              };
              _wireHover('.ski-idle-addr-line--sui', `${_bareName}.sui`);
              _wireHover('.ski-idle-addr-line--btc', `btc@${_bareName}`);
              _wireHover('.ski-idle-addr-line--sol', `sol@${_bareName}`);
              _wireHover('.ski-idle-addr-line--eth', `eth@${_bareName}`);
              _wireHover('.ski-idle-addr-line--tron', `tron@${_bareName}`);
              _wireQr('.ski-idle-addr-line--sui', 'usd', addr, '#22c55e');
              _wireQr('.ski-idle-addr-line--btc', 'btc', _btc, '#f7931a');
              _wireQr('.ski-idle-addr-line--sol', 'sol', _sol, '#9945FF');
              _wireQr('.ski-idle-addr-line--eth', 'eth', _eth, '#627eea');
              _wireQr('.ski-idle-addr-line--tron', 'tron', _tron, '#FF0013');
              addrRow.removeAttribute('hidden');
              _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.add('ski-idle-quick-btn--active');
              try { sessionStorage.setItem('ski:idle-squids', '1'); } catch {}
              addrRow.querySelectorAll('.ski-idle-addr-line').forEach(el => {
                el.addEventListener('click', (ev) => {
                  ev.stopPropagation();
                  const h = el as HTMLElement;
                  const full = h.title || '';
                  const c = h.classList.contains('ski-idle-addr-line--btc') ? '#f7931a'
                    : h.classList.contains('ski-idle-addr-line--sol') ? '#c084fc'
                    : h.classList.contains('ski-idle-addr-line--eth') ? '#818cf8'
                    : h.classList.contains('ski-idle-addr-line--tron') ? '#FF0013'
                    : '#22c55e';
                  toggleAddrRow(h, full, c);
                });
              });
            }
          }

          const summaryStep = addStep(`Squids Rumbled \ud83e\udd91 ${chains.join(' + ') || 'no chains'}`, 'done');
          if (summaryStep) {
            summaryStep.style.cursor = 'pointer';
            summaryStep.title = 'Tap to show addresses';
            summaryStep.addEventListener('click', () => {
              // Toggle address expansion
              let addrDiv = panel?.querySelector('.ski-idle-rumble-addrs') as HTMLElement | null;
              if (addrDiv) { addrDiv.remove(); return; }
              addrDiv = document.createElement('div');
              addrDiv.className = 'ski-idle-rumble-addrs';
              addrDiv.style.cssText = 'display:flex;flex-direction:column;gap:3px;padding:4px 0 2px 20px';
              // Detect native SOL wallet (Phantom, Backpack, Solflare)
              const nativeSol = localStorage.getItem('ski:sol-native') || '';
              const addrs: { chain: string; label: string; addr: string; color: string }[] = [
                { chain: 'btc', label: 'btc@', addr: final.btcAddress || '', color: '#f7931a' },
                { chain: 'eth', label: 'eth@', addr: final.ethAddress || '', color: '#818cf8' },
                { chain: 'sol', label: 'sol@ dWallet', addr: final.solAddress || '', color: '#c084fc' },
              ];
              if (nativeSol) {
                addrs.push({ chain: 'sol', label: 'sol@ native', addr: nativeSol, color: '#14f195' });
              }
              for (const a of addrs) {
                if (!a.addr) continue;
                const row = document.createElement('div');
                row.style.cssText = `font-family:ui-monospace,monospace;font-size:0.6rem;font-weight:600;color:${a.color};cursor:pointer;padding:2px 4px;border-radius:3px;border:1px solid ${a.color}33;background:${a.color}15`;
                row.textContent = `${a.label} ${a.addr.slice(0, 6)}\u2026${a.addr.slice(-6)}`;
                row.title = a.addr;
                row.addEventListener('click', (ev) => { ev.stopPropagation(); toggleAddrRow(row, a.addr, a.color); });
                addrDiv!.appendChild(row);
              }

              // "Link SOL wallet" button — connect Phantom/Backpack/Solflare
              if (!nativeSol) {
                const linkBtn = document.createElement('button');
                linkBtn.style.cssText = 'font-family:ui-monospace,monospace;font-size:0.6rem;font-weight:700;color:#14f195;cursor:pointer;padding:3px 8px;border-radius:4px;border:1px solid rgba(20,241,149,0.4);background:rgba(20,241,149,0.12);margin-top:2px;align-self:flex-start';
                linkBtn.textContent = '+ Link SOL wallet';
                linkBtn.title = 'Connect Phantom, Backpack, or Solflare';
                linkBtn.addEventListener('click', async (ev) => {
                  ev.stopPropagation();
                  try {
                    // Try Phantom → Backpack → Solflare
                    const provider = (window as any).phantom?.solana ?? (window as any).solana ?? (window as any).backpack ?? (window as any).solflare;
                    if (!provider) { showToast('No Solana wallet found \u2014 install Phantom or Backpack'); return; }
                    linkBtn.textContent = 'Connecting...';
                    const resp = await provider.connect();
                    const pubkey = resp?.publicKey?.toString?.() || resp?.publicKey?.toBase58?.() || '';
                    if (!pubkey) { showToast('Could not get SOL address'); linkBtn.textContent = '+ Link SOL wallet'; return; }
                    localStorage.setItem('ski:sol-native', pubkey);
                    showToast(`\u2713 SOL linked: ${pubkey.slice(0, 6)}...${pubkey.slice(-4)}`);
                    // Add the row inline
                    const newRow = document.createElement('div');
                    newRow.style.cssText = 'font-family:ui-monospace,monospace;font-size:0.6rem;font-weight:600;color:#14f195;cursor:pointer;padding:2px 4px;border-radius:3px;border:1px solid rgba(20,241,149,0.2);background:rgba(20,241,149,0.08)';
                    newRow.textContent = `sol@ native ${pubkey.slice(0, 6)}\u2026${pubkey.slice(-6)}`;
                    newRow.title = pubkey;
                    newRow.addEventListener('click', (e2) => { e2.stopPropagation(); toggleAddrRow(newRow, pubkey, '#14f195'); });
                    linkBtn.replaceWith(newRow);
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : 'SOL connect failed');
                    linkBtn.textContent = '+ Link SOL wallet';
                  }
                });
                addrDiv.appendChild(linkBtn);
              }

              summaryStep.after(addrDiv);
              if (convoEl) convoEl.scrollTop = convoEl.scrollHeight;
            });
          }
        } catch (err) {
          addStep(`Error: ${err instanceof Error ? err.message : 'unknown'}`, 'skip');
        } finally {
          btn.disabled = false;
          btn.innerHTML = '\ud83e\udd91 Rumble';
        }
      });

      // ── Beldum Body Slam — Send via *.whelm.eth ────────────────────
      // Wires the bottom-sheet Send panel. Reuses the existing
      // `sendWhelm` hook (console-exposed on window) so there's zero
      // new crypto / server work — just UI plumbing.
      const sendSheet = _idleOverlay.querySelector('#ski-send-sheet') as HTMLElement | null;
      const recipientInput = _idleOverlay.querySelector('#ski-send-recipient') as HTMLInputElement | null;
      const amountInput = _idleOverlay.querySelector('#ski-send-amount') as HTMLInputElement | null;
      const resolvedEl = _idleOverlay.querySelector('#ski-send-resolved') as HTMLElement | null;
      const goBtn = _idleOverlay.querySelector('#ski-send-go') as HTMLButtonElement | null;
      const cancelBtn = _idleOverlay.querySelector('#ski-send-cancel') as HTMLButtonElement | null;
      const backdrop = _idleOverlay.querySelector('#ski-send-sheet-backdrop') as HTMLElement | null;
      const coinPillsEl = _idleOverlay.querySelector('.ski-send-coin-pills') as HTMLElement | null;
      const recentEl = _idleOverlay.querySelector('#ski-send-recent') as HTMLElement | null;

      let selectedCoin: 'SUI' | 'USDC' | 'WAL' = 'SUI';
      let resolvedAddr: string | null = null;
      let resolveInFlight = 0; // monotonic guard against stale async updates


      const RECENT_KEY = 'ski:send:recent';
      function loadRecent(): string[] {
        try { return (JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') as string[]).slice(0, 5); }
        catch { return []; }
      }
      function pushRecent(name: string): void {
        const dedup = [name, ...loadRecent().filter(n => n !== name)].slice(0, 5);
        try { localStorage.setItem(RECENT_KEY, JSON.stringify(dedup)); } catch { /* quota */ }
      }

      function renderRecent(): void {
        if (!recentEl) return;
        const list = loadRecent();
        if (list.length === 0) { recentEl.innerHTML = ''; return; }
        recentEl.innerHTML = list
          .map(n => `<button class="ski-send-recent-pill" type="button" data-name="${esc(n)}">${esc(n)}</button>`)
          .join('');
        recentEl.querySelectorAll<HTMLButtonElement>('.ski-send-recent-pill').forEach(pill => {
          pill.addEventListener('click', () => {
            if (recipientInput) { recipientInput.value = pill.dataset.name || ''; recipientInput.dispatchEvent(new Event('input')); }
          });
        });
      }

      function openSendSheet(): void {
        if (!sendSheet) return;
        sendSheet.hidden = false;
        sendSheet.setAttribute('aria-hidden', 'false');
        renderRecent();
        setTimeout(() => recipientInput?.focus(), 50);
        document.body.style.overflow = 'hidden';
      }
      function closeSendSheet(): void {
        if (!sendSheet) return;
        sendSheet.hidden = true;
        sendSheet.setAttribute('aria-hidden', 'true');
        document.body.style.overflow = '';
        if (recipientInput) recipientInput.value = '';
        if (amountInput) amountInput.value = '';
        if (resolvedEl) { resolvedEl.textContent = ''; resolvedEl.className = 'ski-send-resolved'; }
        resolvedAddr = null;
        if (goBtn) goBtn.disabled = true;
      }

      function parseRecipient(raw: string): { bare: string; kind: 'whelm' | 'sui' | 'addr' | 'bare' } | null {
        const s = raw.trim().toLowerCase();
        if (!s) return null;
        if (/^0x([0-9a-f]{40}|[0-9a-f]{64})$/.test(s)) return { bare: s, kind: 'addr' }; // Base or Sui
        if (s.endsWith('.whelm.eth')) return { bare: s.replace(/\.whelm\.eth$/, ''), kind: 'whelm' };
        if (s.endsWith('.sui')) return { bare: s.replace(/\.sui$/, ''), kind: 'sui' };
        return { bare: s, kind: 'bare' };
      }

      // 0x + 40 hex is an EVM address; Sui addresses have 64. Checksums are verified before any quote.
      const isBaseRecipient = (raw: string) => /^0x[0-9a-f]{40}$/i.test(raw.trim());

      async function resolveAndPreview(raw: string): Promise<void> {
        if (!resolvedEl) return;
        const ticket = ++resolveInFlight;
        const parsed = parseRecipient(raw);
        if (!parsed) { resolvedEl.textContent = ''; resolvedEl.className = 'ski-send-resolved'; resolvedAddr = null; updateGoBtn(); return; }
        if (isBaseRecipient(raw)) {
          const ok = selectedCoin === 'USDC';
          resolvedAddr = ok ? raw.trim() : null;
          resolvedEl.textContent = ok ? `\u2192 ${raw.trim().slice(0, 10)}\u2026${raw.trim().slice(-6)} on Base` : 'Only USDC can be sent to a Base address';
          resolvedEl.className = `ski-send-resolved ski-send-resolved--${ok ? 'ok' : 'err'}`;
          updateGoBtn();
          return;
        }
        if (parsed.kind === 'addr') {
          resolvedAddr = parsed.bare;
          resolvedEl.textContent = `\u2192 ${parsed.bare.slice(0, 10)}\u2026${parsed.bare.slice(-6)} (direct)`;
          resolvedEl.className = 'ski-send-resolved ski-send-resolved--ok';
          updateGoBtn();
          return;
        }
        resolvedEl.textContent = `resolving ${parsed.bare}\u2026`;
        resolvedEl.className = 'ski-send-resolved';
        try {
          const chainAt = (window as unknown as { chainAt?: (id: string) => Promise<string> }).chainAt;
          if (!chainAt) throw new Error('chainAt not loaded');
          const addr = await chainAt(`sui@${parsed.bare}`);
          if (ticket !== resolveInFlight) return; // superseded
          if (!addr || !addr.startsWith('0x')) {
            resolvedEl.textContent = `no sui address in SUIAMI for ${parsed.bare}`;
            resolvedEl.className = 'ski-send-resolved ski-send-resolved--err';
            resolvedAddr = null;
          } else {
            resolvedAddr = addr;
            resolvedEl.textContent = `\u2192 ${addr.slice(0, 10)}\u2026${addr.slice(-6)}`;
            resolvedEl.className = 'ski-send-resolved ski-send-resolved--ok';
          }
        } catch (err) {
          if (ticket !== resolveInFlight) return;
          resolvedEl.textContent = `resolve failed: ${err instanceof Error ? err.message : String(err)}`;
          resolvedEl.className = 'ski-send-resolved ski-send-resolved--err';
          resolvedAddr = null;
        }
        updateGoBtn();
      }

      function updateGoBtn(): void {
        if (!goBtn || !amountInput) return;
        const amt = parseFloat(amountInput.value);
        goBtn.disabled = !(resolvedAddr && amt > 0 && isFinite(amt));
      }

      let resolveDebounce: ReturnType<typeof setTimeout> | null = null;
      recipientInput?.addEventListener('input', () => {
        if (resolveDebounce) clearTimeout(resolveDebounce);
        resolveDebounce = setTimeout(() => {
          resolveAndPreview(recipientInput.value);
        }, 300);
      });
      amountInput?.addEventListener('input', updateGoBtn);

      coinPillsEl?.querySelectorAll<HTMLButtonElement>('.ski-send-coin-pill').forEach(pill => {
        pill.addEventListener('click', () => {
          coinPillsEl.querySelectorAll('.ski-send-coin-pill').forEach(p => p.classList.remove('ski-send-coin-pill--active'));
          pill.classList.add('ski-send-coin-pill--active');
          selectedCoin = (pill.dataset.coin as typeof selectedCoin) || 'SUI';
          if (recipientInput && isBaseRecipient(recipientInput.value)) void resolveAndPreview(recipientInput.value);
        });
      });

      _idleOverlay.querySelector('#ski-idle-send')?.addEventListener('click', (e) => {
        e.stopPropagation();
        openSendSheet();
      });
      cancelBtn?.addEventListener('click', closeSendSheet);
      backdrop?.addEventListener('click', closeSendSheet);
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && sendSheet && !sendSheet.hidden) closeSendSheet();
      });

      goBtn?.addEventListener('click', async () => {
        if (!recipientInput || !amountInput || !goBtn) return;
        const rawRecipient = recipientInput.value.trim();
        const parsed = parseRecipient(rawRecipient);
        if (!parsed) { showToast('Recipient required'); return; }
        const amount = parseFloat(amountInput.value);
        if (!isFinite(amount) || amount <= 0) { showToast('Amount required'); return; }
        if (isBaseRecipient(rawRecipient)) {
          const from = getState().address;
          const { parseSendIntent } = await import('./client/send-intent.js');
          const intent = parseSendIntent(new URLSearchParams({ send: rawRecipient, amount: amountInput.value, coin: selectedCoin, chain: 'base' }));
          if (!from) { showToast('Sign in first'); return; }
          if (!intent) { showToast('Check the Base address and amount. The most you can send at once is 1,000 USDC.'); return; }
          closeSendSheet();
          await confirmSend(intent, from);
          return;
        }
        const { SEND_COIN_TYPES } = await import('./client/send-units.js');
        const coinType = SEND_COIN_TYPES[selectedCoin];
        const original = goBtn.textContent;
        goBtn.disabled = true;
        goBtn.textContent = 'Signing\u2026';
        try {
          const sendWhelm = (window as unknown as {
            sendWhelm?: (name: string, amount: number | string, opts?: { coinType?: string }) => Promise<{ ok: boolean; digest?: string; error?: string; unconfirmed?: boolean }>;
          }).sendWhelm;
          if (!sendWhelm) throw new Error('sendWhelm not loaded');
          const result = await sendWhelm(parsed.bare, amountInput.value.trim(), { coinType });
          if (result.ok) {
            showToast(`\u2713 Sent ${amount} ${selectedCoin} \u2192 ${parsed.bare}`);
            pushRecent(parsed.bare);
            closeSendSheet();
          } else if (result.unconfirmed) {
            closeSendSheet(); // it may have gone through, so don't leave Send one tap away
            showToast(result.error ?? 'Check your wallet activity before sending again');
          } else if (!(result.error || '').toLowerCase().match(/reject|cancel/)) {
            showToast(`Send failed: ${result.error ?? 'unknown'}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.toLowerCase().match(/reject|cancel/)) showToast(`Send failed: ${msg}`);
        } finally {
          goBtn.disabled = false;
          goBtn.textContent = original || 'Send';
        }
      });

      // Next page → Sneasel Guest Manager
      _idleOverlay.querySelector('#ski-idle-next')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!_idleOverlay) return;
        // Replace overlay content with guest manager page
        const mediaEl = _idleOverlay.querySelector('.ski-idle-media');
        const bottomRow = _idleOverlay.querySelector('.ski-idle-bottom-row');
        // Future: fetch SUIAMI roster GuestStealth dynamic fields owned
        // by ws.address and render one row per guest with chain + expiry
        // + a Revoke button (admin-gated). For now ship the shell so the
        // idle page stops pointing at dormant t2000 state.
        const guests: Array<{ label: string; name: string; chain: string; expiresMs: number }> = [];
        const rowsHtml = guests.length === 0
          ? `<div class="ski-idle-guest-empty">
              No guests yet.<br/>
              Open the console and run:<br/>
              <code>await guestPrivate('label', { cold: { chain: 'sol', address: '…' } })</code>
            </div>`
          : guests.map(g => {
              const days = Math.max(0, Math.ceil((g.expiresMs - Date.now()) / 86_400_000));
              return `<div class="ski-idle-guest-row">
                <span class="ski-idle-guest-name">${g.label}.${g.name}.whelm.eth</span>
                <span class="ski-idle-guest-chain">${g.chain}</span>
                <span class="ski-idle-guest-expires">${days}d</span>
              </div>`;
            }).join('');
        if (mediaEl) mediaEl.innerHTML = `
          <div class="ski-idle-guest">
            <div class="ski-idle-guest-header">\u2744\ufe0f Guest Manager</div>
            <div class="ski-idle-guest-list">${rowsHtml}</div>
          </div>
        `;
        // Swap next arrow to back arrow
        if (bottomRow) {
          const nextBtn = bottomRow.querySelector('#ski-idle-next');
          if (nextBtn) {
            nextBtn.textContent = '\u2039';
            nextBtn.setAttribute('title', 'Back');
            (nextBtn as HTMLElement).id = 'ski-idle-back';
            nextBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              // Rebuild the overlay
              _idleOverlay?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active');
              _showIdleOverlay();
            });
          }
        }
      });

      const _dismissIdle = (keepOverlay = false) => {
        if (!keepOverlay) { _idleOverlay?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active'); try { localStorage.removeItem('ski:idle-open'); } catch {} }
        _resetIdle();
      };
      const _triggerSuiami = () => {
        if (!getState().address) { _dismissIdle(); return; }
        if (!app.skiMenuOpen) {
          app.skiMenuOpen = true;
          try { localStorage.setItem('ski:lift', '1'); } catch {}
          render();
        }
        // Keep GIF visible — listen for SUIAMI completion to dismiss
        const _onSuiamiDone = () => {
          window.removeEventListener('suiami:signed', _onSuiamiDone);
          _dismissIdle();
        };
        window.addEventListener('suiami:signed', _onSuiamiDone);
        // Also dismiss after 30s timeout if signing is rejected/cancelled
        setTimeout(() => { window.removeEventListener('suiami:signed', _onSuiamiDone); _dismissIdle(); }, 30_000);

        // Click SUIAMI button once menu renders
        const _tryClickSuiami = (attempts = 0) => {
          if (attempts > 10) { _dismissIdle(); return; }
          const btn = document.getElementById('wk-send-btn') as HTMLButtonElement | null;
          if (btn && btn.textContent?.includes('SUIAMI')) {
            btn.disabled = false;
            btn.click();
          } else {
            setTimeout(() => _tryClickSuiami(attempts + 1), 200);
          }
        };
        setTimeout(_tryClickSuiami, 500);
      };
      // GIF click triggers SUIAMI (overlay stays), but not on buttons or focus-restore
      _idleOverlay.querySelector('.ski-idle-media')?.addEventListener('click', (e) => {
        e.stopPropagation();
        // Media area clicks do nothing — no accidental SUIAMI triggers
      });
      // Thunder input — doesn't dismiss, Enter confirms then sends
      const _freshQuestTs = new Set<number>(); // timestamps of messages quested this session
      const _idleThunderInput = _idleOverlay.querySelector('#ski-idle-thunder') as HTMLInputElement | null;

      // ─── Attachments: paste, drag-drop, paperclip picker ──────────────
      // Collected files live here until the user hits send. sendThunder's
      // `files` path routes through the SDK's AttachmentsManager → Seal
      // encrypt → Walrus upload, so nothing here touches raw bytes beyond
      // reading from the File object.
      type _PendingFile = { fileName: string; mimeType: string; data: Uint8Array; previewUrl?: string };
      const _pendingThunderFiles: _PendingFile[] = [];
      // Zapdos Lv.40 — align UI limits with the SDK's actual enforcement.
      // ATTACH_MAX_FILE_BYTES = 2 MB, ATTACH_MAX_FILES = 4, ATTACH_MAX_TOTAL_BYTES = 5 MB
      // in `src/client/thunder-stack.ts`. Reject large files at the UI
      // so the user sees the error before a 10 MB upload fails silently
      // in the SDK layer.
      const _MAX_ATTACH_BYTES = 2 * 1024 * 1024;
      const _MAX_ATTACH_COUNT = 4;
      const _MAX_ATTACH_TOTAL_BYTES = 5 * 1024 * 1024;
      const _attachChips = _idleOverlay.querySelector('#ski-idle-thunder-attach-chips') as HTMLElement | null;
      const _attachBtn = _idleOverlay.querySelector('#ski-idle-thunder-attach') as HTMLButtonElement | null;
      const _attachFileInput = _idleOverlay.querySelector('#ski-idle-thunder-file-input') as HTMLInputElement | null;

      /** Render the pending-attachment preview.
       *
       *  Primary surface: a draft bubble pinned to the bottom of the
       *  storm convo so the user sees exactly how the message will
       *  look when sent — text + attachments, mixed layout, inline
       *  media previews — before they hit the send button. For
       *  images, we reuse the existing File's object URL so the
       *  thumbnail is instant (no decrypt roundtrip). For video /
       *  audio we wire a local <video>/<audio> element to the same
       *  URL so the creator can verify it plays before sending.
       *
       *  Fallback surface: the top chips row (#ski-idle-thunder-attach-chips)
       *  for cases where the storm convo isn't open yet (e.g. the
       *  user pasted before opening the convo). Same data, more
       *  compact visual. Hidden otherwise.
       */
      const _renderAttachChips = () => {
        const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        const hasConvo = !!convoEl && !convoEl.hasAttribute('hidden');

        // Hide the top chip row in either case — the draft bubble
        // in the convo replaces it as the primary preview surface,
        // and if the convo is closed we just don't paint anything
        // (the paperclip icon in the action row already indicates
        // pending files via the quick-action state).
        if (_attachChips) {
          _attachChips.innerHTML = '';
          _attachChips.setAttribute('hidden', '');
        }

        // Draft bubble inside the convo, pinned to the bottom.
        if (hasConvo && convoEl) {
          // Remove any existing draft; if no pending files, stop.
          convoEl.querySelector('#ski-idle-thunder-draft')?.remove();
          if (_pendingThunderFiles.length === 0) return;

          // Live text from the input so the draft mirrors the
          // current message body — not just the attachments.
          const _liveText = (_idleThunderInput?.value || '').trim();
          const _textLine = _liveText
            ? `<span class="ski-idle-bubble-text">${esc(_liveText)}</span>`
            : '';

          const _rows = _pendingThunderFiles.map((f, i) => {
            const sizeLabel = f.data.byteLength >= 1024 * 1024
              ? `${(f.data.byteLength / (1024 * 1024)).toFixed(1)} MB`
              : f.data.byteLength >= 1024
                ? `${(f.data.byteLength / 1024).toFixed(0)} KB`
                : `${f.data.byteLength} B`;
            const isImg = f.mimeType.startsWith('image/');
            const isVid = f.mimeType.startsWith('video/');
            const isAud = f.mimeType.startsWith('audio/');
            const icon = isImg ? '\u{1F5BC}\u{FE0F}'
              : isVid ? '\u25B6\uFE0F'
              : isAud ? '\u{1F3B5}'
              : f.mimeType.includes('pdf') ? '\u{1F4D1}'
              : '\u{1F4CE}';
            // Images get an instant thumbnail via the existing
            // previewUrl (set on file add). Video/audio get a ready
            // inline player pointed at the same URL. Other types
            // stay as the icon + meta row.
            const _thumbOrIcon = isImg && f.previewUrl
              ? `<img class="ski-idle-bubble-attach-thumb" src="${esc(f.previewUrl)}" alt="${esc(f.fileName)}">`
              : icon;
            const _playerOrNothing = (isVid || isAud) && f.previewUrl
              ? `<${isVid ? 'video' : 'audio'} class="ski-idle-attach-player ski-idle-attach-player--${isVid ? 'video' : 'audio'}" controls preload="metadata" src="${esc(f.previewUrl)}" data-no-bubble-click="1"></${isVid ? 'video' : 'audio'}>`
              : '';
            const _rowCls = (isVid || isAud) && f.previewUrl
              ? 'ski-idle-attach-row ski-idle-attach-row--loaded'
              : 'ski-idle-attach-row';
            if ((isVid || isAud) && f.previewUrl) {
              // Loaded-style draft row: inline player + filename label.
              return `<div class="${_rowCls}" data-draft-idx="${i}">${_playerOrNothing}<span class="ski-idle-attach-row-label">\u{1F512} ${esc(f.fileName)} \u00b7 ${sizeLabel}<button class="ski-idle-attach-remove" type="button" data-draft-remove="${i}" title="Remove">\u2715</button></span></div>`;
            }
            return `<div class="${_rowCls}" data-draft-idx="${i}"><span class="ski-idle-bubble-attach-icon">${_thumbOrIcon}</span><span class="ski-idle-bubble-attach-meta"><span class="ski-idle-bubble-attach-name">${esc(f.fileName)}</span><span class="ski-idle-bubble-attach-size">${sizeLabel}</span></span><span class="ski-idle-bubble-attach-seal" title="Will be Seal-encrypted on send">\u{1F512}</span><button class="ski-idle-attach-remove" type="button" data-draft-remove="${i}" title="Remove">\u2715</button></div>`;
          }).join('');

          const _draft = document.createElement('div');
          _draft.id = 'ski-idle-thunder-draft';
          _draft.className = 'ski-idle-bubble ski-idle-bubble--out ski-idle-bubble--mixed ski-idle-bubble--draft';
          _draft.innerHTML = `${_textLine}${_rows}<span class="ski-idle-bubble-draft-hint">draft \u00b7 tap \u26a1 to send</span>`;
          convoEl.appendChild(_draft);
          convoEl.scrollTop = convoEl.scrollHeight;

          // Wire the × remove buttons to drop files from the
          // pending array and re-render.
          _draft.querySelectorAll<HTMLButtonElement>('[data-draft-remove]').forEach(btn => {
            btn.addEventListener('click', (e) => {
              e.stopPropagation();
              const idx = Number(btn.dataset.draftRemove);
              if (Number.isFinite(idx) && _pendingThunderFiles[idx]) {
                const f = _pendingThunderFiles[idx];
                if (f.previewUrl) { try { URL.revokeObjectURL(f.previewUrl); } catch {} }
                _pendingThunderFiles.splice(idx, 1);
                _renderAttachChips();
              }
            });
          });
        }
      };

      const _clearPendingFiles = () => {
        for (const f of _pendingThunderFiles) {
          if (f.previewUrl) { try { URL.revokeObjectURL(f.previewUrl); } catch {} }
        }
        _pendingThunderFiles.length = 0;
        _renderAttachChips();
      };

      const _addPendingFile = async (file: File): Promise<void> => {
        if (_pendingThunderFiles.length >= _MAX_ATTACH_COUNT) {
          showToast(`Max ${_MAX_ATTACH_COUNT} attachments`);
          return;
        }
        if (file.size > _MAX_ATTACH_BYTES) {
          showToast(`${file.name} > 2 MB — too big`);
          return;
        }
        const runningTotal = _pendingThunderFiles.reduce((n, p) => n + p.data.byteLength, 0);
        if (runningTotal + file.size > _MAX_ATTACH_TOTAL_BYTES) {
          showToast(`Attachments total > 5 MB — drop one first`);
          return;
        }
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const mimeType = file.type || 'application/octet-stream';
        // Object-URL preview for anything the browser can natively
        // render in the draft bubble: images for the thumbnail, video
        // and audio for the inline player. Revoked on clear.
        const canPreview = mimeType.startsWith('image/')
          || mimeType.startsWith('video/')
          || mimeType.startsWith('audio/');
        const previewUrl = canPreview ? URL.createObjectURL(file) : undefined;
        _pendingThunderFiles.push({
          fileName: file.name || `paste-${Date.now()}`,
          mimeType,
          data: bytes,
          previewUrl,
        });
        _renderAttachChips();
      };

      // Paperclip → open native file picker
      _attachBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        _attachFileInput?.click();
      });
      _attachFileInput?.addEventListener('change', async () => {
        const files = _attachFileInput?.files;
        if (!files || files.length === 0) return;
        for (const f of Array.from(files)) await _addPendingFile(f);
        _attachFileInput!.value = ''; // allow re-picking the same file
      });

      // Paste into the thunder input → scan clipboardData for files.
      // Common flow: screenshot to clipboard, click input, paste.
      _idleThunderInput?.addEventListener('paste', async (e) => {
        const items = e.clipboardData?.items;
        if (!items || items.length === 0) return;
        const files: File[] = [];
        for (const it of Array.from(items)) {
          if (it.kind === 'file') {
            const f = it.getAsFile();
            if (f) files.push(f);
          }
        }
        if (files.length === 0) return;
        // Files present — block the default text paste only if there's
        // no text at all in the clipboard (pure image paste).
        const hasText = Array.from(items).some(it => it.kind === 'string' && it.type === 'text/plain');
        if (!hasText) e.preventDefault();
        for (const f of files) await _addPendingFile(f);
      });

      // Drag-drop onto the thunder row
      const _thunderRowEl = _idleOverlay.querySelector('.ski-idle-thunder-row') as HTMLElement | null;
      _thunderRowEl?.addEventListener('dragover', (e) => {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault();
          _thunderRowEl?.classList.add('ski-idle-thunder-row--drop');
        }
      });
      _thunderRowEl?.addEventListener('dragleave', () => {
        _thunderRowEl?.classList.remove('ski-idle-thunder-row--drop');
      });
      _thunderRowEl?.addEventListener('drop', async (e) => {
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        _thunderRowEl?.classList.remove('ski-idle-thunder-row--drop');
        for (const f of Array.from(e.dataTransfer.files)) await _addPendingFile(f);
      });

      // Chip remove button
      _attachChips?.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest<HTMLElement>('.ski-idle-attach-remove');
        if (!btn) return;
        e.stopPropagation();
        const idx = Number(btn.dataset.idx);
        if (Number.isFinite(idx) && _pendingThunderFiles[idx]) {
          const f = _pendingThunderFiles[idx];
          if (f.previewUrl) { try { URL.revokeObjectURL(f.previewUrl); } catch {} }
          _pendingThunderFiles.splice(idx, 1);
          _renderAttachChips();
        }
      });

      const _sendIdleThunder = async () => {
        const sendBtn = _idleThunderSend;

        // Immediately show spinner to prevent "Send" flash
        if (sendBtn && sendBtn.dataset.questMode !== '1') {
          sendBtn.innerHTML = '<span class="ski-idle-thunder-spinner"></span>';
          sendBtn.disabled = true;
        }

        // Quest mode: decrypt pending signals across all owned names
        if (sendBtn?.dataset.questMode === '1') {
          sendBtn.innerHTML = '\u2026';
          sendBtn.disabled = true;
          try {
            const ws = getState();
            if (!ws.address) return;
            const { getThunders } = await import('./client/thunder.js');

            // Build list of all names with pending signals
            const toQuest: { name: string; count: number }[] = [];
            if (sendBtn.dataset.questAll === '1') {
              for (const d of nsOwnedDomains) {
                if (d.kind !== 'nft') continue;
                const bare = d.name.replace(/\.sui$/, '').toLowerCase();
                const c = _thunderCounts[bare] ?? 0;
                if (c > 0) toQuest.push({ name: bare, count: c });
              }
            } else {
              const questName = sendBtn.dataset.questName || '';
              if (!questName) { sendBtn.innerHTML = '\u26c8\ufe0f'; sendBtn.disabled = false; return; }
              toQuest.push({ name: questName, count: _thunderCounts[questName.toLowerCase()] ?? 1 });
            }

            if (toQuest.length === 0) { showToast('No thunders to quest'); sendBtn.innerHTML = '\u26c8\ufe0f'; sendBtn.disabled = false; return; }

            let totalDecrypted = 0;

            for (const { name } of toQuest) {
              try {
                const groupUuid = `thunder-${name}`;
                const { messages } = await getThunders({
    
                  groupRef: { uuid: groupUuid },
                });
                for (const m of messages) {
                  _freshQuestTs.add(Date.now());
                }
                totalDecrypted += messages.length;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (!msg.toLowerCase().includes('reject')) showToast(`${name}: ${msg}`);
              }
            }

            // Zero out counts for quested names
            for (const { name } of toQuest) {
              _thunderCounts[name] = 0;
            }
            try { localStorage.setItem('ski:thunder-counts', JSON.stringify(_thunderCounts)); } catch {}
            if (toQuest.length > 0) _expandIdleConvo(toQuest[0].name);

            // Reset button via badge updater
            _updateIdleThunderBadge();
            sendBtn.disabled = false;
            _renderThunderComposePreview();
            if (totalDecrypted > 0) showToast(`\u26a1 ${totalDecrypted} thunder${totalDecrypted > 1 ? 's' : ''} purged`);
          } catch (err) {
            sendBtn.innerHTML = '\u26c8\ufe0f';
            sendBtn.disabled = false;
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.toLowerCase().includes('reject')) showToast(msg);
          }
          return;
        }

        let raw = _idleThunderInput?.value.trim() || '';
        // Glaceon Lv.30 #141 Hail — allow attachment-only sends. If
        // the user has staged one or more attachments, skip the
        // empty-text short-circuit so the send flow can run with
        // just the files. Still requires either raw text OR pending
        // files — totally empty send still returns.
        const _hasStagedAttachments = _pendingThunderFiles.length > 0;
        if (!raw && !_hasStagedAttachments) return;
        const ws = getState();
        if (!ws.address) return;
        try {
          // If an open-storm convo already targets a specific counterparty
          // and the user's text has no @tag, prepend the counterparty as the
          // implicit recipient. This lets users type bare messages inside an
          // open storm without repeating @name on every line. Also covers
          // the attachment-only case where raw starts empty — we need a
          // recipient tag for the parser even though the user didn't type
          // text.
          const _openStormTarget = (() => {
            const convoOpen = _idleOverlay?.querySelector('#ski-idle-thunder-convo:not([hidden])');
            if (!convoOpen) return '';
            return (nsLabel || '').replace(/\.sui$/, '').toLowerCase();
          })();
          if (_openStormTarget && !/(?:^|[^a-z0-9_-])@[a-z0-9-]{3,63}/i.test(raw)) {
            raw = raw ? `@${_openStormTarget} ${raw}` : `@${_openStormTarget}`;
          }
          const draft = _parseThunderCompose(raw);
          if (!draft || draft.error || draft.recipients.length === 0) {
            _thunderComposeConfirmedRaw = '';
            _thunderComposeStage = 'preview';
            _renderThunderComposePreview();
            showToast(draft?.error || 'No recipient — use @name');
            return;
          }
          // Auto-send when intent is clear: has $ (payment), or explicit @mention with message body
          // Two-tap only when ambiguous: inferred recipient, no message body, or unusual chars
          const _hasExplicitMention = /(?:^|[^a-z0-9_-])@[a-z0-9-]{3,63}/i.test(raw);
          const _hasClearIntent = /\$/.test(raw) || (_hasExplicitMention && draft.message.length > 0);
          const _isAmbiguous = draft.source !== 'mention' || draft.message.length === 0;
          const _needsConfirm = _isAmbiguous && !_hasClearIntent;

          if (_needsConfirm && (_thunderComposeConfirmedRaw !== draft.raw || _thunderComposeStage !== 'confirmed')) {
            _thunderComposeConfirmedRaw = draft.raw;
            _thunderComposeStage = 'confirmed';
            _renderThunderComposePreview();
            return;
          }

          const { sendThunder, lookupRecipientAddress } = await import('./client/thunder.js');
          const senderName = (app.suinsName || '').replace(/\.sui$/, '').toLowerCase();
          const recipients = draft.recipients;
          const msgText = draft.message;
          // User typed an amount that's invalid — over budget, zero,
          // or malformed. Fail the send outright instead of silently
          // dropping the `$amount` and falling through to a free
          // text thunder. The user's intent was a transfer, not a
          // message with cash-like characters in it.
          if (draft.amount !== undefined && draft.amountError) {
            if (sendBtn) {
              sendBtn.innerHTML = '\u26c8\ufe0f';
              sendBtn.disabled = false;
              sendBtn.className = 'ski-idle-quick-btn ski-idle-quick-btn--storm ski-idle-thunder-send';
              sendBtn.title = `Open Storm to ${nsLabel || ''}`;
            }
            _thunderComposeStage = 'confirmed';
            showToast(draft.amountError);
            return;
          }
          const transferAmtUsd = (draft.amount && !draft.amountError) ? draft.amount : undefined;
          const origBtnHtml = sendBtn?.innerHTML || '\u26c8\ufe0f';

          // Show loading spinner on send button — freeze GIF to show convo
          _freezeGif();
          let _cancelled = false;
          if (sendBtn) {
            _thunderComposeStage = 'sending';
            sendBtn.innerHTML = '<span class="ski-idle-thunder-spinner"></span>';
            sendBtn.className = 'ski-idle-quick-btn ski-idle-quick-btn--storm ski-idle-thunder-send ski-idle-thunder-send--loading';
            sendBtn.title = 'Cancel';
            const _onCancel = (ev: Event) => { ev.stopPropagation(); _cancelled = true; sendBtn.innerHTML = origBtnHtml; sendBtn.className = 'ski-idle-quick-btn ski-idle-quick-btn--storm ski-idle-thunder-send'; sendBtn.title = `Open Storm to ${nsLabel || ''}`; sendBtn.removeEventListener('click', _onCancel); };
            sendBtn.addEventListener('click', _onCancel);
          }

          const { lookupRecipientAddressCached, makeThunderGroupId } = await import('./client/thunder.js');
          const _myAddrForSend = getState().address || '';

          // Universal gas pre-flight: drip 0.02 SUI from ultron if
          // the user is low on gas, then POLL for the coin and pin
          // it as explicit gas payment on the send tx. This unlocks
          // **true micropayments** — a user with $0.03 total no
          // longer reserves dollars of their own SUI for gas, their
          // full balance is available for thunder value, gas comes
          // from the drip coin directly.
          //
          // The poll is critical: tx.build's auto-gas-select queries
          // GraphQL for user coins, which races the indexer. A drip
          // that landed on-chain seconds ago may not be visible yet
          // to the build, causing an 'insufficient SUI balance'
          // rejection. Pinning the coin explicitly via
          // setGasPayment skips that query entirely.
          let _dripGasCoin: { objectId: string; version: string; digest: string } | null = null;
          let _dripHappened = false;
          if (_myAddrForSend) {
            try {
              const dripRes = await fetch('/api/fund-gas', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ address: _myAddrForSend }),
              });
              const dripJson = await dripRes.json().catch(() => ({})) as {
                skipped?: boolean; digest?: string; error?: string;
              };
              if (dripRes.ok && dripJson.digest) {
                _dripHappened = true;
                await new Promise(r => setTimeout(r, 1500));
              }
            } catch { /* best-effort */ }
            // Poll for the user's largest SUI coin (up to 10s).
            // The drip may have landed a moment ago; indexer lag
            // means it might take a beat to show up on the first
            // query.
            //
            // Only pin when a drip actually happened — otherwise
            // tx.build's auto-gas-select sees the user's existing
            // coins just fine, and pinning a specific coin ref
            // risks going stale (concurrent refreshes / prior tx
            // mutations produced "Object 0x… not found"
            // regressions on regular $-sends).
            const _pollDeadline = _dripHappened ? Date.now() + 10_000 : 0;
            while (Date.now() < _pollDeadline) {
              try {
                const _cr = await fetch('https://graphql.mainnet.sui.io/graphql', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ query: `{
                    address(address: "${_myAddrForSend}") {
                      objects(filter: { type: "0x2::coin::Coin<0x2::sui::SUI>" }, first: 10) {
                        nodes { address version digest contents { json } }
                      }
                    }
                  }` }),
                });
                const _cj = await _cr.json() as { data?: { address?: { objects?: { nodes?: Array<{ address: string; version: string; digest: string; contents?: { json?: { balance?: string } } }> } } } };
                const _coinNodes = _cj?.data?.address?.objects?.nodes ?? [];
                let best: typeof _coinNodes[number] | null = null;
                let bestBal = 0n;
                for (const n of _coinNodes) {
                  const bal = BigInt(n.contents?.json?.balance ?? '0');
                  if (bal > bestBal) { bestBal = bal; best = n; }
                }
                // Need at least 5M mist (0.005 SUI) to cover even
                // the smallest realistic gas budget.
                if (best && bestBal >= 5_000_000n) {
                  _dripGasCoin = { objectId: best.address, version: best.version, digest: best.digest };
                  break;
                }
              } catch { /* poll again */ }
              await new Promise(r => setTimeout(r, 600));
            }
          }
          let _completedCount = 0;
          try {
            for (const recip of recipients) {
              if (_cancelled) break;
              // Resolve the recipient to an address first — the group ID
              // is pinned to the address pair, never the names.
              const _recipAddrForGid = await lookupRecipientAddressCached(recip);
              if (!_recipAddrForGid || !_myAddrForSend) {
                showToast(`Cannot resolve address for ${recip}`);
                continue;
              }
              const groupUuid = makeThunderGroupId(_myAddrForSend, _recipAddrForGid);

              if (transferAmtUsd) {
                // $amount transfer: split SUI from the user's own coin into a
                // shielded vault; the recipient claims it.
                const recipAddr = await lookupRecipientAddress(recip);
                if (!recipAddr) { showToast(`Cannot resolve address for ${recip}`); continue; }
                const suiPrice = suiPriceCache?.price ?? 0;
                if (suiPrice <= 0) { showToast('Cannot determine SUI price'); continue; }

                // Decide route: can we afford this as a SUI split?
                // Shielded deposit does NOT swap — it escrows SUI
                // directly — so there's no pool-slippage buffer to
                // reserve. Strict conversion $amount / SUI price,
                // plus a ~0.05 SUI gas-reservation headroom. The
                // old 5% buffer was stale from an earlier SUI→USDC
                // swap version of the shielded path.
                const requiredSui = (transferAmtUsd / suiPrice) + 0.05;
                const userSui = app.sui || 0;

                const _hasTransferAttachments = _pendingThunderFiles.length > 0;

                if (userSui < requiredSui) {
                  showToast(`Not enough SUI to send $${transferAmtUsd} this way. To send USDC, use Send.`);
                  continue;
                }

                // SUI-native shielded path. Pure escrow (no
                // swap), so amountMist = $amount ÷ SUI price —
                // no slippage buffer. 1k-mist floor keeps
                // micropayments above the vault's EZeroAmount.
                const suiAmount = transferAmtUsd / suiPrice;
                let amountMist = BigInt(Math.ceil(suiAmount * 1e9));
                if (amountMist < 1000n) amountMist = 1000n;
                const transfer = { recipientAddress: recipAddr, amountMist };
                if (_cancelled) break;
                await sendThunder({
                  groupRef: { uuid: groupUuid },
                  text: draft.raw || msgText,
                  recipientAddress: recipAddr,
                  senderName,
                  recipientName: recip,
                  transfer,
                  intentUsd: transferAmtUsd,
                  gasPayment: _dripGasCoin ? [_dripGasCoin] : undefined,
                  files: _hasTransferAttachments
                    ? _pendingThunderFiles.map(f => ({
                        fileName: f.fileName,
                        mimeType: f.mimeType,
                        data: f.data,
                      }))
                    : undefined,
                  signAndExecute: async (txOrBytes: any) => {
                    if (sendBtn) sendBtn.innerHTML = `\u26a1 $${transferAmtUsd}\u2026`;
                    showToast(`\u26a1 Sending $${transferAmtUsd} to ${recip}`);
                    const result = await signAndExecuteTransaction(txOrBytes);
                    _markStormExists(groupUuid);
                    return result;
                  },
                });
              } else {
                // Seal-encrypt + send. Always pass signAndExecute so sendThunder
                // can build a creation PTB if its dynamic on-chain check finds
                // the Storm missing — we never trust the session cache for
                // correctness, only as a UX hint for which toast to show.
                const _sendText = msgText || draft.raw || '';
                const _hasAttachments = _pendingThunderFiles.length > 0;
                if (!_sendText.trim() && !_hasAttachments) continue;
                const recipAddr = await lookupRecipientAddress(recip);
                const _cacheSaysExists = _stormExistsCache[groupUuid] === true;
                // Non-WaaP wallets get ultron-sponsored gas for thunder
                // storm creation — SuiNS holders don't burn their own
                // SUI just to open a conversation. WaaP stays on the
                // user-pays path because its signTransaction is broken.
                const _sponsorThunder = !/waap/i.test(getState().walletName || '');
                await sendThunder({
                  groupRef: { uuid: groupUuid },
                  text: _sendText,
                  recipientAddress: recipAddr || undefined,
                  senderName,
                  recipientName: recip,
                  sponsored: _sponsorThunder,
                  files: _hasAttachments
                    ? _pendingThunderFiles.map(f => ({
                        fileName: f.fileName,
                        mimeType: f.mimeType,
                        data: f.data,
                      }))
                    : undefined,
                  signAndExecute: async (txOrBytes: any) => {
                    showToast(_cacheSaysExists
                      ? `\u26a1 Sending to ${recip}`
                      : `\u26c8\ufe0f Creating encrypted Storm with ${recip}`);
                    const bytes = txOrBytes instanceof Uint8Array ? txOrBytes : txOrBytes;
                    const result = _sponsorThunder && bytes instanceof Uint8Array
                      ? await signAndExecuteSponsoredTx(bytes)
                      : await signAndExecuteTransaction(bytes);
                    _markStormExists(groupUuid);
                    _updateIdleStatus();
                    return result;
                  },
                });
                _markStormExists(groupUuid);
              }
              _addThunderContact(recip);
              _completedCount++;
            }
            if (_cancelled) {
              if (sendBtn) {
                sendBtn.innerHTML = origBtnHtml;
                sendBtn.className = 'ski-idle-quick-btn ski-idle-quick-btn--storm ski-idle-thunder-send';
                sendBtn.title = `Open Storm to ${nsLabel || ''}`;
              }
              _thunderComposeStage = 'confirmed';
              _renderThunderComposePreview();
              return;
            }
            // Only fire the "sent" toast if at least one recipient
            // actually completed. When every recipient bailed out
            // via `continue` (e.g. "Not enough USDC"), the loop
            // still reaches this block but nothing went on-chain.
            if (_completedCount === 0) {
              _thunderComposeStage = 'confirmed';
              _renderThunderComposePreview();
              return;
            }
            // Success: clear the input completely. Re-query from the live
            // DOM — the closure-captured _idleThunderInput can be stale if
            // the overlay was re-rendered, and setting its .value wouldn't
            // touch the element the user is actually typing in.
            const _liveInput = _idleOverlay?.querySelector('#ski-idle-thunder') as HTMLInputElement | null;
            if (_liveInput) {
              _liveInput.value = '';
              _liveInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            _clearPendingFiles();
            const names = recipients.join(', ');
            if (transferAmtUsd) {
              showToast(`$${transferAmtUsd} Thunder to ${names} sent`);
              // Refresh balance after spending — 2s delay for tx indexing
              setTimeout(() => refreshPortfolio(true), 2000);
            } else {
              showToast(`\u26a1 Thunder to ${names} sent`);
            }
            _thunderComposeConfirmedRaw = '';
            _thunderComposeStage = 'idle';
            _renderThunderComposePreview();
            // Optimistic: append sent message to convo immediately, with a
            // confirmed ✓ status indicator so the user has a visual hook
            // beyond the toast. The convo poll picks up server-side state
            // on its own cadence.
            _freezeGif();
            const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
            if (convoEl) {
              const _sentBubble = document.createElement('div');
              _sentBubble.className = 'ski-idle-bubble ski-idle-bubble--out ski-idle-bubble--sent';
              const _textSpan = document.createElement('span');
              _textSpan.className = 'ski-idle-bubble-text';
              _textSpan.textContent = msgText || draft.raw || '';
              const _check = document.createElement('span');
              _check.className = 'ski-idle-bubble-check';
              _check.textContent = '\u2713';
              _check.title = 'Sent';
              _sentBubble.appendChild(_textSpan);
              _sentBubble.appendChild(_check);
              convoEl.appendChild(_sentBubble);
              convoEl.removeAttribute('hidden');
              convoEl.scrollTop = convoEl.scrollHeight;

              // Re-expand the convo targeting the actual recipient. If the
              // user had a previous storm open (e.g. devrel) and just sent
              // an explicit @superteam message, the header was pinned to
              // the old counterparty — this re-renders with the new bare
              // so the identity cards and fetched history match who we
              // actually messaged. _expandIdleConvo preserves existing
              // optimistic bubbles (harvests .ski-idle-bubble outerHTML
              // before re-rendering), so our just-appended ✓ bubble
              // survives the re-render even if the DO fetch lags.
              const _freshRecipient = recipients[0];
              if (_freshRecipient) {
                try { sessionStorage.setItem('ski:idle-convo', _freshRecipient.toLowerCase()); } catch {}
                try { localStorage.setItem('ski:idle-convo', _freshRecipient.toLowerCase()); } catch {}
                _expandIdleConvo(_freshRecipient).catch(() => {});
              }
            }
          } catch (txErr) {
            const { humanizeThunderError } = await import('./client/thunder.js');
            const humanized = humanizeThunderError(txErr);
            _thunderComposeStage = 'confirmed';
            _renderThunderComposePreview();
            // Special case: insufficient gas on a transfer attempt.
            // Transfers need an on-chain PTB; plain text thunders
            // don't. Offer to re-send as free text by stripping the
            // $amount from the input, so the user isn't dead-ended.
            if (humanized.kind === 'insufficient-gas' && transferAmtUsd) {
              const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
              const failBubble = document.createElement('div');
              failBubble.className = 'ski-idle-bubble ski-idle-bubble--out ski-idle-bubble--failed';
              failBubble.textContent = `\u26a0\ufe0f Gas short — click to send as free text`;
              failBubble.title = `${humanized.message}\n\nClick to strip the $${transferAmtUsd} and retry as a text-only thunder.`;
              failBubble.style.cursor = 'pointer';
              if (convoEl) { convoEl.appendChild(failBubble); convoEl.removeAttribute('hidden'); convoEl.scrollTop = convoEl.scrollHeight; }
              failBubble.addEventListener('click', () => {
                failBubble.remove();
                // Strip any $amount tokens from the composed raw text.
                const stripped = raw.replace(/\$(?:\d+(?:\.\d+)?|\.\d+)/g, '').replace(/\s+/g, ' ').trim();
                if (_idleThunderInput) _idleThunderInput.value = stripped;
                _thunderComposeConfirmedRaw = stripped;
                _thunderComposeStage = 'confirmed';
                _renderThunderComposePreview();
                _sendIdleThunder();
              }, { once: true });
              showToast(humanized.message);
            } else if (!humanized.silent) {
              // Show failed bubble with retry (same raw)
              const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
              const failBubble = document.createElement('div');
              failBubble.className = 'ski-idle-bubble ski-idle-bubble--out ski-idle-bubble--failed';
              failBubble.textContent = msgText;
              // Tooltip surfaces both the human message and the raw error for debugging.
              const rawMsg = txErr instanceof Error ? txErr.message : String(txErr ?? '');
              failBubble.title = `${humanized.message}\n\n${rawMsg}`;
              failBubble.style.cursor = 'pointer';
              if (convoEl) { convoEl.appendChild(failBubble); convoEl.removeAttribute('hidden'); convoEl.scrollTop = convoEl.scrollHeight; }
              failBubble.addEventListener('click', () => {
                failBubble.remove();
                if (_idleThunderInput) _idleThunderInput.value = raw;
                _thunderComposeConfirmedRaw = raw;
                _thunderComposeStage = 'confirmed';
                _renderThunderComposePreview();
                _sendIdleThunder();
              }, { once: true });
              showToast(humanized.message);
            }
          } finally {
            if (sendBtn) { sendBtn.innerHTML = origBtnHtml; sendBtn.className = 'ski-idle-quick-btn ski-idle-quick-btn--storm ski-idle-thunder-send'; sendBtn.title = `Open Storm to ${nsLabel || ''}`; }
            _renderThunderComposePreview();
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Thunder failed';
          if (!errMsg.toLowerCase().includes('reject')) showToast(errMsg);
        }
      };
      let _convoPollTimer: ReturnType<typeof setInterval> | null = null;
      let _convoStreamHandle: { close(): void } | null = null;
      let _convoLastCount = 0;

      // Storm is top-priority UI. When a convo opens, close every
      // competing panel (squids addr row, roster, rumble provisioning
      // panel) so the user's attention isn't split across stacked UIs.
      // Regular function declaration so it hoists alongside the async
      // function _expandIdleConvo below. `const` arrow functions live
      // in TDZ until the declaration line runs; if _renderThunderComposePreview
      // fires during setup and calls _expandIdleConvo (via the auto-open
      // path), we hit "Cannot access _closeCompetingPanels before
      // initialization" because the const line hasn't executed yet.
      function _closeCompetingPanels() {
        // Squids row is intentionally NOT closed here — storm + squids
        // coexist so the user keeps sight of their own addresses while
        // a conversation opens in the background.
        const rp = _idleOverlay?.querySelector('#ski-idle-roster') as HTMLElement | null;
        const rumblePanel = _idleOverlay?.querySelector('#ski-idle-rumble-panel') as HTMLElement | null;
        if (rp && !rp.hasAttribute('hidden')) rp.setAttribute('hidden', '');
        if (rumblePanel && !rumblePanel.hasAttribute('hidden')) rumblePanel.setAttribute('hidden', '');
      }
      // ─── Thunder history stale-while-revalidate cache ────────────────
      // Decrypted messages are cached in localStorage (AES-GCM encrypted)
      // keyed by groupId so re-opening a storm paints instantly from the
      // last known state, with a background fetch refreshing the view if
      // anything changed. The AES key is a non-extractable CryptoKey
      // persisted in IndexedDB — raw key material never leaves the
      // browser's crypto store, so a localStorage dump yields ciphertext
      // alone with no way to recover plaintext.
      // Zapdos Lv.30 Drill Peck — attachment metadata survives cache
      // round-trip so reopened storms render chips/thumbs immediately.
      // We persist refs only (storageId, fileName, mimeType, fileSize);
      // decrypted bytes are re-fetched via the SDK's Seal handle on
      // click. Bytes live in Walrus, not localStorage.
      type _ThunderAttachmentRef = {
        fileName?: string;
        mimeType?: string;
        fileSize?: number;
        wire?: { storageId?: string };
      };
      type _ThunderEntry = {
        text: string;
        senderAddress: string;
        createdAt: number;
        messageId: string;
        attachments?: _ThunderAttachmentRef[];
      };
      const _THUNDER_HIST_KEY = (gid: string) => `ski:thunder-hist:v2:${gid}`;
      const _THUNDER_HIST_TTL = 24 * 60 * 60 * 1000;
      const _IDB_NAME = 'ski-crypto';
      const _IDB_STORE = 'keys';
      const _IDB_KEY_ID = 'thunder-hist-aes';

      let _histKeyPromise: Promise<CryptoKey | null> | null = null;
      const _openHistIdb = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
        const req = indexedDB.open(_IDB_NAME, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(_IDB_STORE); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const _idbGet = (db: IDBDatabase, k: string) => new Promise<unknown>((resolve, reject) => {
        const tx = db.transaction(_IDB_STORE, 'readonly');
        const req = tx.objectStore(_IDB_STORE).get(k);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const _idbPut = (db: IDBDatabase, k: string, v: unknown) => new Promise<void>((resolve, reject) => {
        const tx = db.transaction(_IDB_STORE, 'readwrite');
        tx.objectStore(_IDB_STORE).put(v, k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      const _getHistKey = (): Promise<CryptoKey | null> => {
        if (_histKeyPromise) return _histKeyPromise;
        _histKeyPromise = (async () => {
          try {
            const db = await _openHistIdb();
            let key = await _idbGet(db, _IDB_KEY_ID) as CryptoKey | undefined;
            if (!key) {
              key = await crypto.subtle.generateKey(
                { name: 'AES-GCM', length: 256 },
                false, // non-extractable — raw bits stay in the browser crypto store
                ['encrypt', 'decrypt'],
              );
              await _idbPut(db, _IDB_KEY_ID, key);
            }
            return key;
          } catch { return null; }
        })();
        _histKeyPromise.catch(() => { _histKeyPromise = null; });
        return _histKeyPromise;
      };
      const _bytesToB64 = (u8: Uint8Array): string => btoa(String.fromCharCode(...u8));
      const _b64ToBytes = (b64: string): Uint8Array => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

      const _loadThunderHist = async (gid: string): Promise<_ThunderEntry[] | null> => {
        try {
          const raw = localStorage.getItem(_THUNDER_HIST_KEY(gid));
          if (!raw) return null;
          const env = JSON.parse(raw) as { ts: number; iv: string; ct: string };
          if (!env?.iv || !env?.ct) return null;
          if (Date.now() - env.ts > _THUNDER_HIST_TTL) return null;
          const key = await _getHistKey();
          if (!key) return null;
          const iv = _b64ToBytes(env.iv);
          const ct = _b64ToBytes(env.ct);
          const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
          const entries = JSON.parse(new TextDecoder().decode(pt)) as _ThunderEntry[];
          return Array.isArray(entries) ? entries : null;
        } catch { return null; }
      };
      const _saveThunderHist = async (gid: string, entries: _ThunderEntry[]): Promise<void> => {
        try {
          const key = await _getHistKey();
          if (!key) return;
          const trimmed = entries.slice(-20);
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const pt = new TextEncoder().encode(JSON.stringify(trimmed));
          const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt);
          localStorage.setItem(_THUNDER_HIST_KEY(gid), JSON.stringify({
            ts: Date.now(),
            iv: _bytesToB64(iv),
            ct: _bytesToB64(new Uint8Array(ct)),
          }));
        } catch {}
      };

      /**
       * Remember a partner for the incoming-thunder watcher. Stored
       * as { bare, addr, groupId, lastSeenMs } keyed by the partner's
       * bare name in localStorage under ski:thunder-partners:<myAddr>.
       * The watcher polls this list every few seconds to detect new
       * inbound messages while no convo is open, so storms can
       * auto-pop without the user typing a name.
       */
      type _ThunderPartner = { bare: string; addr: string; groupId: string; lastSeenMs: number };
      const _PARTNERS_KEY = (myAddr: string) => `ski:thunder-partners:${myAddr.toLowerCase()}`;
      const _loadPartners = (myAddr: string): Record<string, _ThunderPartner> => {
        try {
          const raw = localStorage.getItem(_PARTNERS_KEY(myAddr));
          return raw ? JSON.parse(raw) : {};
        } catch { return {}; }
      };
      const _savePartners = (myAddr: string, partners: Record<string, _ThunderPartner>) => {
        try { localStorage.setItem(_PARTNERS_KEY(myAddr), JSON.stringify(partners)); } catch {}
      };
      const _rememberPartner = (p: _ThunderPartner) => {
        const myAddr = (getState().address || '').toLowerCase();
        if (!myAddr) return;
        const partners = _loadPartners(myAddr);
        const existing = partners[p.bare];
        // Preserve a higher lastSeen if the caller passed a stale one,
        // e.g. repeated opens of the same convo.
        partners[p.bare] = {
          ...p,
          lastSeenMs: Math.max(existing?.lastSeenMs || 0, p.lastSeenMs || 0),
        };
        _savePartners(myAddr, partners);
      };
      const _setPartnerLastSeen = (bare: string, lastSeenMs: number) => {
        const myAddr = (getState().address || '').toLowerCase();
        if (!myAddr) return;
        const partners = _loadPartners(myAddr);
        if (!partners[bare]) return;
        partners[bare].lastSeenMs = Math.max(partners[bare].lastSeenMs || 0, lastSeenMs);
        _savePartners(myAddr, partners);
      };

      /**
       * Incoming-thunder watcher. Polls every partner's Timestream
       * DO every ~4 seconds for the newest message. When a new
       * inbound thunder lands (createdAt > lastSeenMs AND senderAddress
       * is NOT the current user), auto-open that partner's storm
       * unless the user already has a different convo open (in
       * which case we just bump the partner's lastSeenMs so the
       * next overlay mount detects nothing stale). Self-cleans when
       * the overlay is torn down.
       */
      let _incomingWatcherTimer: ReturnType<typeof setInterval> | null = null;
      const _startIncomingWatcher = () => {
        if (_incomingWatcherTimer) clearInterval(_incomingWatcherTimer);
        const tick = async () => {
          if (!_idleOverlay) {
            if (_incomingWatcherTimer) { clearInterval(_incomingWatcherTimer); _incomingWatcherTimer = null; }
            return;
          }
          const myAddr = (getState().address || '').toLowerCase();
          if (!myAddr) return;
          const partners = _loadPartners(myAddr);
          const partnerList = Object.values(partners);
          if (partnerList.length === 0) return;
          // Limit to the 8 most-recently-seen partners to keep the
          // tick cheap even for heavy users.
          partnerList.sort((a, b) => (b.lastSeenMs || 0) - (a.lastSeenMs || 0));
          const toPoll = partnerList.slice(0, 8);
          await Promise.all(toPoll.map(async (p) => {
            try {
              const res = await fetch(`/api/timestream/${encodeURIComponent(p.groupId)}/fetch`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ limit: 5, address: myAddr }),
              });
              if (!res.ok) return;
              const data = await res.json() as { messages: Array<{ senderAddress?: string; createdAt?: number; timestamp?: number }> };
              const msgs = data.messages || [];
              if (msgs.length === 0) return;
              // Find the newest inbound message (not from me).
              let newestInbound = 0;
              for (const m of msgs) {
                const sa = (m.senderAddress || '').toLowerCase();
                if (sa === myAddr) continue;
                const ts = m.createdAt ?? m.timestamp ?? 0;
                if (ts > newestInbound) newestInbound = ts;
              }
              if (newestInbound <= (p.lastSeenMs || 0)) return;
              // New inbound detected. Bump lastSeen regardless so we
              // don't re-fire on the next tick.
              _setPartnerLastSeen(p.bare, newestInbound);
              // If a convo is already open on a different partner,
              // don't interrupt. Just let the bump above stick.
              const _currentConvoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
              const _convoOpen = !!(_currentConvoEl && !_currentConvoEl.hasAttribute('hidden'));
              const _currentBare = (_idleNsInput?.value || '').toLowerCase();
              if (_convoOpen && _currentBare && _currentBare !== p.bare) return;
              // Auto-open: populate the name input + expand the convo.
              if (_idleNsInput && _idleNsInput.value !== p.bare) {
                _idleNsInput.value = p.bare;
                nsLabel = p.bare;
                try { localStorage.setItem('ski:ns-label', p.bare); } catch {}
                const _clearBtn = _idleOverlay?.querySelector('#ski-idle-clear') as HTMLElement | null;
                if (_clearBtn) _clearBtn.style.display = p.bare ? '' : 'none';
                nsAvail = null;
                nsTargetAddress = p.addr;
                _updateIdleStatus();
              }
              _userClosedStorms.delete(p.bare);
              _expandIdleConvo(p.bare).catch(() => {});
              showToast(`\u26a1 New thunder from @${p.bare}`);
            } catch { /* network blip — retry next tick */ }
          }));
        };
        _incomingWatcherTimer = setInterval(tick, 4000);
        // Fire once immediately so a fresh overlay mount catches
        // anything that arrived while the page was closed.
        tick().catch(() => {});
      };

      async function _expandIdleConvo(counterparty: string) {
        _closeCompetingPanels();
        const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        if (!convoEl) return;

        // Paint the loader IMMEDIATELY so the user sees storm-opening
        // feedback even while we're waiting on an async wallet address
        // or SuiNS resolution. Without this, hard refresh races the
        // wallet reconnect and the storm appears to never open at all.
        const _hasBubblesBeforeAddr = convoEl.querySelectorAll('.ski-idle-bubble').length > 0;
        if (!_hasBubblesBeforeAddr) {
          convoEl.innerHTML = `<div class="ski-idle-convo-loading"><span class="ski-idle-convo-loading-spinner"></span><span class="ski-idle-convo-loading-text">Opening Storm\u2026</span></div>`;
          convoEl.removeAttribute('hidden');
          _idleThunderSend?.classList.add('ski-idle-thunder-send--loading');
          _idleThunderSend?.classList.add('ski-idle-thunder-send--convo-open');
        }

        // Resolve both participants to addresses so the storm groupId is
        // pinned to immutable identity. Names are display-only — they can
        // rotate without orphaning history.
        const myName = (app.suinsName || '').replace(/\.sui$/, '').toLowerCase();
        const bare = counterparty.replace(/\.sui$/, '').toLowerCase();
        // On hard refresh the wallet address can take a moment to land
        // (dappkit reconnect is async). Wait up to ~3s for it before
        // giving up — otherwise the restore path silently bails and
        // leaves the storm closed. Normalize so leading-zero variants
        // (`0x2b…` vs `0x002b…`) compare equal; unnormalized Sui
        // addresses mis-classify own bubbles as incoming.
        let myAddr = (() => {
          const a = getState().address || '';
          try { return a ? normalizeSuiAddress(a).toLowerCase() : ''; } catch { return a.toLowerCase(); }
        })();
        if (!myAddr) {
          for (let i = 0; i < 30 && !myAddr; i++) {
            await new Promise(r => setTimeout(r, 100));
            const a = getState().address || '';
            try { myAddr = a ? normalizeSuiAddress(a).toLowerCase() : ''; }
            catch { myAddr = a.toLowerCase(); }
          }
        }
        if (!myAddr) {
          // Wallet never connected — clear the spinner so it
          // doesn't hang on "Opening Storm…" forever.
          convoEl.innerHTML = '';
          convoEl.setAttribute('hidden', '');
          _idleThunderSend?.classList.remove('ski-idle-thunder-send--loading');
          return;
        }
        let counterpartyAddr = '';
        try {
          const { lookupRecipientAddressCached } = await import('./client/thunder.js');
          counterpartyAddr = (await lookupRecipientAddressCached(bare)) || '';
        } catch {}
        if (!counterpartyAddr) {
          // Name doesn't resolve — no storm possible. Clear the
          // spinner and leave the convo hidden.
          convoEl.innerHTML = '';
          convoEl.setAttribute('hidden', '');
          _idleThunderSend?.classList.remove('ski-idle-thunder-send--loading');
          _idleThunderSend?.classList.remove('ski-idle-thunder-send--convo-open');
          return;
        }
        // Mark the storm as active so the card switches identity
        // to this counterparty and fetches THEIR balance at THEIR
        // resolved address — even though the wallet owner differs.
        _activeStormCounterparty = bare;
        _activeStormCounterpartyAddr = counterpartyAddr;
        // Force a card refresh keyed on the counterparty. The
        // existing cache key would otherwise keep us on the old
        // display.
        _cardCacheKey = '';
        _updateIdleCard(bare);
        const { makeThunderGroupId } = await import('./client/thunder.js');
        const groupId = makeThunderGroupId(myAddr, counterpartyAddr);

        // Stale-while-revalidate: paint cached history immediately so the
        // storm feels instant. The fetch below still runs in the background
        // and re-renders when fresh data arrives (or the cache expires).
        // Cached plaintext is AES-GCM-encrypted with a non-extractable key
        // held in IndexedDB — see _loadThunderHist / _getHistKey above.
        const _hadExistingBubbles = convoEl.querySelectorAll('.ski-idle-bubble').length > 0;
        if (!_hadExistingBubbles) {
          // Show loader first; if cache hit resolves quickly it replaces the loader.
          convoEl.innerHTML = `<div class="ski-idle-convo-loading"><span class="ski-idle-convo-loading-spinner"></span><span class="ski-idle-convo-loading-text">Opening Storm\u2026</span></div>`;
          convoEl.removeAttribute('hidden');
          _idleThunderSend?.classList.add('ski-idle-thunder-send--loading');
          _loadThunderHist(groupId).then(cached => {
            if (!cached || cached.length === 0) return;
            // Only paint cache if the convo is still open on the same target
            // and no real bubbles have arrived yet (fetch may have beat us).
            if (convoEl.hasAttribute('hidden')) return;
            if (convoEl.querySelectorAll('.ski-idle-bubble').length > 0) return;
            const _myAddrLc = (getState().address || '').toLowerCase();
            const _cachedBubbles = cached.slice(-20).map(m => {
              const isOut = m.senderAddress.toLowerCase() === _myAddrLc;
              const cls = isOut ? 'ski-idle-bubble--out' : 'ski-idle-bubble--in';
              return `<div class="ski-idle-bubble ${cls}" data-id="${esc(m.messageId)}">${esc(m.text)}</div>`;
            }).join('');
            convoEl.innerHTML = `<div class="ski-idle-convo-progress"><div class="ski-idle-convo-progress-fill"></div></div>${_cachedBubbles}`;
            _idleThunderSend?.classList.remove('ski-idle-thunder-send--loading');
          }).catch(() => {});
        }
        // Snap the send button into its pressed/active state immediately
        // so the user sees the storm is engaged without waiting for the
        // fetch round-trip. If the fetch comes back empty and the convo
        // closes itself, the class is removed on the failure path below.
        _idleThunderSend?.classList.add('ski-idle-thunder-send--convo-open');
        // Flip the icon to ⚡ "Thunder <name>" now that the convo is
        // visible — _renderThunderComposePreview reads the open state.
        _renderThunderComposePreview?.();

        let entries: _ThunderEntry[] = [];
        try {
          // Fetch via getThunders so Seal decryption + padding-strip runs.
          // The raw DO payload is Seal ciphertext — decoding it as text shows
          // binary garbage. getThunders handles the full envelope pipeline
          // including legacy (unencrypted) message fallback.
          const { getThunders } = await import('./client/thunder.js');
          const result = await getThunders({ groupRef: { uuid: groupId }, limit: 50 });
          entries = (result.messages || []).map((m: any) => ({
            text: m.text || '',
            senderAddress: m.senderAddress || '',
            createdAt: m.createdAt ?? Date.now(),
            messageId: m.messageId || `msg-${m.order}`,
            // Zapdos Lv.30 — preserve attachment metadata only (refs, no bytes).
            // Bytes live in Walrus + get re-fetched via SDK handle on click.
            // The ref shape matches what the bubble renderer reads at 14780.
            attachments: Array.isArray(m.attachments) && m.attachments.length > 0
              ? m.attachments.map((a: any) => ({
                  fileName: a.fileName,
                  mimeType: a.mimeType,
                  fileSize: a.fileSize,
                  wire: a.wire ? { storageId: a.wire.storageId } : undefined,
                }))
              : undefined,
          }));
        } catch { /* fallback to empty */ }
        // Always clear the loading class on the send button once the fetch
        // settles — the subsequent render replaces the convo innerHTML anyway.
        _idleThunderSend?.classList.remove('ski-idle-thunder-send--loading');

        // Harvest any optimistic bubbles already in the DOM — a transient
        // fetch failure (Seal session race, DO cold start) should never wipe
        // a just-sent message, AND the header/progress bar must still render.
        const existingBubbleHtml = Array.from(convoEl.querySelectorAll('.ski-idle-bubble'))
          .map(b => b.outerHTML)
          .join('');

        // Empty fetch with no optimistic bubbles is a VALID state — a fresh
        // storm with no history yet. Keep the convo open so the user can
        // start composing, persist the target for refresh, and keep the
        // send button in its pressed/active state. Only mark the storm as
        // actually existing once there's at least one real message.
        if (entries.length > 0) {
          _markStormExists(groupId);
        }
        // Always mirror the fresh fetch into the encrypted history cache
        // — even when empty. If we skipped the save for zero-length
        // fetches, deletes would silently resurrect on next hard refresh
        // because the stale cache entries would still paint on SWR.
        if (entries.length > 0) {
          _saveThunderHist(groupId, entries).catch(() => {});
        } else {
          try { localStorage.removeItem(_THUNDER_HIST_KEY(groupId)); } catch {}
        }
        _updateIdleStatus();
        try { sessionStorage.setItem('ski:idle-convo', bare); localStorage.setItem('ski:idle-convo', bare); } catch {}
        _idleThunderSend?.classList.add('ski-idle-thunder-send--convo-open');

        // Remember this partner + the newest thunder timestamp so the
        // incoming-thunder watcher can detect subsequent new messages
        // from them and auto-open the convo on overlay mount.
        const _newestTs = entries.length > 0
          ? entries.reduce((acc, m) => Math.max(acc, m.createdAt ?? 0), 0)
          : Date.now();
        _rememberPartner({
          bare,
          addr: counterpartyAddr,
          groupId,
          lastSeenMs: _newestTs,
        });

        // Real-time subscribe (Jolteon Lv. 25): open a WebSocket to the
        // TimestreamAgent DO. The DO broadcasts an event on every state
        // change (new thunder, edit, delete, purge) and we re-expand
        // the convo to re-render. Falls back to 2s polling if the WS
        // drops for more than 5s consecutive so delivery never stalls.
        _convoLastCount = entries.length;
        if (_convoPollTimer) clearInterval(_convoPollTimer);
        if (_convoStreamHandle) { try { _convoStreamHandle.close(); } catch {} _convoStreamHandle = null; }

        let _wsHealthy = false;
        let _wsDropAt = 0;
        const _startPollFallback = () => {
          if (_convoPollTimer) return;
          _convoPollTimer = setInterval(async () => {
            const _cEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
            if (!_cEl || _cEl.hasAttribute('hidden')) {
              if (_convoPollTimer) { clearInterval(_convoPollTimer); _convoPollTimer = null; }
              return;
            }
            try {
              const _pRes = await fetch(`/api/timestream/${encodeURIComponent(groupId)}/fetch`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limit: 50, address: getState().address || '' }),
              });
              if (!_pRes.ok) return;
              const _pData = await _pRes.json() as { messages: any[] };
              if (_pData.messages.length !== _convoLastCount) {
                _convoLastCount = _pData.messages.length;
                _expandIdleConvo(bare);
              }
            } catch {}
          }, 2000);
        };

        const _stopPollFallback = () => {
          if (_convoPollTimer) { clearInterval(_convoPollTimer); _convoPollTimer = null; }
        };

        try {
          const { subscribeThunderStream } = await import('./client/thunder.js');
          _convoStreamHandle = subscribeThunderStream({
            groupId,
            onOpen: () => {
              _wsHealthy = true;
              _wsDropAt = 0;
              _stopPollFallback();
            },
            onClose: () => {
              _wsHealthy = false;
              _wsDropAt = Date.now();
              // Start polling as a short-term safety net. The subscribe
              // handle will auto-reconnect in the background; once it
              // succeeds, onOpen kills the poll again.
              setTimeout(() => {
                if (!_wsHealthy && Date.now() - _wsDropAt >= 5000) _startPollFallback();
              }, 5000);
            },
            onEvent: (ev) => {
              // Guard: only re-render if the convo is still open on
              // the same target. Closed convo → ignore push.
              const _cEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
              if (!_cEl || _cEl.hasAttribute('hidden')) return;
              if (ev.kind === 'snapshot') {
                _convoLastCount = (ev.messages || []).length;
              } else if (ev.kind === 'thunder') {
                _convoLastCount++;
                _expandIdleConvo(bare);
              } else if (ev.kind === 'edit') {
                _expandIdleConvo(bare);
              } else if (ev.kind === 'delete') {
                _convoLastCount = Math.max(0, _convoLastCount - 1);
                _expandIdleConvo(bare);
              } else if (ev.kind === 'purge') {
                _convoLastCount = 0;
                // Wipe the convo + close. Other side purged.
                _cEl.innerHTML = '';
                _cEl.setAttribute('hidden', '');
                _idleThunderSend?.classList.remove('ski-idle-thunder-send--convo-open');
                try { localStorage.removeItem(_THUNDER_HIST_KEY(groupId)); } catch {}
                try { sessionStorage.removeItem('ski:idle-convo'); localStorage.removeItem('ski:idle-convo'); } catch {}
              } else if (ev.kind === 'rotated') {
                // Storm DEK was rotated on-chain by another client.
                // Bump the local keyver cache and re-fetch so any
                // subsequent sends use the new version and the
                // already-painted bubbles are re-verified against
                // the new EncryptionHistoryRef.
                import('./client/thunder.js').then(({ setCachedKeyVersion }) => {
                  try { setCachedKeyVersion(groupId, BigInt(ev.keyVersion || '0')); } catch {}
                }).catch(() => {});
                _expandIdleConvo(bare);
              }
            },
          });
        } catch (e) {
          console.warn('[thunder] subscribe failed, falling back to poll:', e);
          _startPollFallback();
        }

        // Render Timestream messages as bubbles with reverse lookup
        const ws = getState();
        void ws;
        // myAddr already bound at function entry for group-id resolution.

        // Resolve sender names via reverse lookup (batch, cached).
        // Every address — including the local user — goes through the
        // full reverseLookupName stack (primary → local target-reverse
        // → global NameIndex) so wallets with no SuiNS primary still
        // render as their target-reverse name instead of a hex prefix.
        const _rlCache: Record<string, string> = {};
        const _allAddrs = new Set<string>(entries.map(m => m.senderAddress.toLowerCase()));
        if (myAddr) _allAddrs.add(myAddr);
        if (_allAddrs.size > 0) {
          try {
            const { reverseLookupName } = await import('./client/thunder.js');
            await Promise.all([..._allAddrs].map(async addr => {
              const name = await reverseLookupName(addr);
              // Prefer app.suinsName for self when reverseLookupName
              // comes back empty — local state may know a name that
              // isn't on-chain yet (e.g. just-registered, not propagated).
              if (addr === myAddr && !name && myName) _rlCache[addr] = myName;
              else _rlCache[addr] = name || addr.slice(0, 8);
            }));
          } catch {
            if (myAddr) _rlCache[myAddr] = myName || myAddr.slice(0, 8);
          }
        }

        const hasStorm = _stormExistsCache[groupId] === true;
        // Text-based storm indicator. Z-notation brackets ⟬ ⟭ + monospace text
        // render reliably across browsers and read as "this is an encrypted
        // channel" without needing emoji glyphs.
        const stormLabel = hasStorm ? '\u27EC STORM \u27ED' : '\u27E8 open \u27E9';
        // ── Pre-classify entries into settled transfers (collapsed
        // into a one-line summary) vs. everything else (rendered
        // individually). Keeps the storm clean: ten settled $1
        // sends become one gray line "↑ $10 · 10 txs".
        const _recentEntries = entries.slice(-20);
        const _isTransferNote = (text: string) =>
          /^[\u{1F4B8}\u26A1]\s*(?:\$|\u00A5|\u20AC)/u.test(text)
          || /^@[a-z0-9-]+\s*\u2190\s*[\u{1F4B8}\u26A1]\s*\$/iu.test(text)
          || /^[\u{1F4B8}\u26A1].*\$\d+.*\bsent\b/iu.test(text);
        const _parseAmt = (text: string) => {
          const m = text.match(/\$(\d+(?:\.\d+)?)/);
          return m ? parseFloat(m[1]) : 0;
        };
        let _settledOutUsd = 0;
        let _settledInUsd = 0;
        let _settledCount = 0;
        const _settledIdxs = new Set<number>();
        let _lastSettledDigest = '';
        _recentEntries.forEach((m, i) => {
          if (!_isTransferNote(m.text)) return;
          const dMatch = m.text.match(/tx:([A-Za-z0-9]{40,60})/);
          const dig = dMatch ? dMatch[1] : '';
          if (!dig || !_settledTxDigests.has(dig)) return;
          const amt = _parseAmt(m.text);
          const isOut = m.senderAddress.toLowerCase() === myAddr;
          if (isOut) _settledOutUsd += amt; else _settledInUsd += amt;
          _settledCount++;
          _settledIdxs.add(i);
          _lastSettledDigest = dig;
        });

        const fetchedBubbles = _recentEntries.map((m, idx) => {
          // Skip individually-rendered settled transfers — they'll
          // be replaced by one collapsed summary line inserted at
          // the position of the FIRST settled bubble.
          if (_settledIdxs.has(idx)) {
            // Only the first settled index renders the summary line;
            // the rest are empty strings (filtered out below).
            const _isFirstSettled = idx === Math.min(..._settledIdxs);
            if (_isFirstSettled && _settledCount > 0) {
              const _parts: string[] = [];
              const _netOut = _settledOutUsd > _settledInUsd;
              if (_settledOutUsd > 0) _parts.push(`<span style="color:#ef4444">\u2191</span>$${_settledOutUsd % 1 === 0 ? _settledOutUsd : _settledOutUsd.toFixed(2)}`);
              if (_settledInUsd > 0) _parts.push(`<span style="color:#4ade80">\u2193</span>$${_settledInUsd % 1 === 0 ? _settledInUsd : _settledInUsd.toFixed(2)}`);
              _parts.push(`${_settledCount}tx`);
              const _summaryContent = _parts.join(' \u00b7 ');
              const _explorerUrl = _lastSettledDigest ? `https://suiscan.xyz/mainnet/tx/${_lastSettledDigest}` : '';
              return _explorerUrl
                ? `<a href="${_explorerUrl}" target="_blank" rel="noopener" class="ski-idle-bubble ski-idle-bubble--summary" title="${_settledCount} settled transfer${_settledCount > 1 ? 's' : ''}" style="text-decoration:none">${_summaryContent}</a>`
                : `<div class="ski-idle-bubble ski-idle-bubble--summary" title="${_settledCount} settled transfer${_settledCount > 1 ? 's' : ''}">${_summaryContent}</div>`;
            }
            return '';
          }

          const isOut = m.senderAddress.toLowerCase() === myAddr;
          const baseCls = isOut ? 'ski-idle-bubble--out' : 'ski-idle-bubble--in';
          const _isTransfer = _isTransferNote(m.text);
          const senderName = _rlCache[m.senderAddress.toLowerCase()] || m.senderAddress.slice(0, 8);
          const nameTag = !isOut ? `<span class="ski-idle-bubble-sender">${esc(senderName)}</span> ` : '';
          if (_isTransfer) {
            const _digestMatch = m.text.match(/tx:([A-Za-z0-9]{40,60})/);
            const _digest = _digestMatch ? _digestMatch[1] : '';
            const _isKnownSettled = _digest && _settledTxDigests.has(_digest);
            const cls = _isKnownSettled
              ? `ski-idle-bubble--transfer ski-idle-bubble--transfer-settled`
              : `ski-idle-bubble--transfer`;
            const _settlementDigest = _isKnownSettled ? (_settlementTxDigests[_digest] || '') : '';
            const _settlementPillHtml = _settlementDigest
              ? `<a class="ski-idle-bubble-claim-tx" href="https://suivision.xyz/txblock/${esc(_settlementDigest)}" target="_blank" rel="noopener noreferrer" data-no-bubble-click="1" title="Settlement tx — ${esc(_settlementDigest)}"> \u2713 ${esc(_settlementDigest.slice(0, 6))}\u2026</a>`
              : '';
            const _rawLabel = m.text.replace(/\s*\u00b7?\s*tx:[A-Za-z0-9]+\s*$/, '').trim();
            let _labelHtml = esc(_rawLabel).replace(/@([a-z0-9-]{3,63})/gi, (_m, name) => {
              const bare = String(name).toLowerCase();
              return `<span class="ski-idle-bubble-mention" data-populate-name="${esc(bare)}" data-no-bubble-click="1">@${esc(bare)}</span>`;
            });
            _labelHtml = _labelHtml.replace(/(\$\d+(?:\.\d{1,2})?)/, '<span class="ski-idle-bubble-amt">$1</span>');
            const _bareSender = (senderName || '').toLowerCase();
            const _transferNameTag = !isOut && _bareSender
              ? `<span class="ski-idle-bubble-sender" data-populate-name="${esc(_bareSender)}" data-no-bubble-click="1" title="Populate name input with @${esc(_bareSender)}">${esc(_bareSender)}</span>`
              : '';
            const _inner = `${_transferNameTag}${_labelHtml}${_settlementPillHtml}`;
            const _role = isOut ? 'sender' : 'recipient';
            const _bubbleTitle = _isKnownSettled
              ? 'Collected'
              : (_digest ? 'Click to claim / recall' : 'On-chain record (legacy)');
            return `<div class="ski-idle-bubble ${cls}" data-id="${esc(m.messageId)}" data-tx="${esc(_digest)}" data-iou-role="${_role}" title="${_bubbleTitle}">${_inner}</div>`;
          }
          // Regular (non-transfer) bubble with optional attachments.
          // One bubble per message, containing:
          //   - text line (if any)
          //   - one attachment row per file
          // Media types (image/*, video/*, audio/*) render an inline
          // player / thumbnail slot that loads on click — first click
          // decrypts the bytes via the SDK handle and swaps the icon
          // cell for a live <video>/<audio>/<img> element. The 🔒 pill
          // confirms Seal-encrypted end-to-end.
          const _attachments = Array.isArray((m as unknown as { attachments?: unknown[] }).attachments)
            ? (m as unknown as { attachments: Array<{ fileName?: string; mimeType?: string; fileSize?: number; wire?: { storageId?: string } }> }).attachments
            : [];
          if (_attachments.length === 0) {
            // Plain text bubble, no attachments — fast path.
            const _editedBadge = (m as unknown as { isEdited?: boolean }).isEdited
              ? ' <span class="ski-idle-bubble-edited" title="edited">(edited)</span>'
              : '';
            return `<div class="ski-idle-bubble ${baseCls}" data-id="${esc(m.messageId)}">${nameTag}${esc(m.text)}${_editedBadge}</div>`;
          }
          // Mixed / attachment-only bubble: one container with an
          // optional text line, then the attachment rows. Keeps the
          // message visually unified instead of fragmenting across
          // multiple bubbles.
          const _textLine = m.text
            ? `<span class="ski-idle-bubble-text">${esc(m.text)}</span>`
            : '';
          const _attachmentRows = _attachments.map((a, ai) => {
            const fileName = a.fileName || `file-${ai + 1}`;
            const mimeType = a.mimeType || 'application/octet-stream';
            const fileSize = Number(a.fileSize || 0);
            // Glaceon Lv.30 #141 Frost Breath — human size label.
            // "2.4 MB" / "847 KB" / "12 B". Preserves one decimal for
            // MB so a 2.4 MB PDF doesn't display as "2 MB".
            const sizeLabel = fileSize >= 1024 * 1024
              ? `${(fileSize / (1024 * 1024)).toFixed(1)} MB`
              : fileSize >= 1024
                ? `${Math.round(fileSize / 1024)} KB`
                : `${fileSize} B`;
            const isImg = mimeType.startsWith('image/');
            const isVid = mimeType.startsWith('video/') || mimeType === 'video/webm';
            const isAud = mimeType.startsWith('audio/');
            const isPdf = mimeType.includes('pdf');
            const isMedia = isImg || isVid || isAud;
            const icon = isImg ? '\u{1F5BC}\u{FE0F}'
              : isVid ? '\u25B6\uFE0F'
              : isAud ? '\u{1F3B5}'
              : isPdf ? '\u{1F4D1}'
              : '\u{1F4CE}';
            const storageId = a.wire?.storageId || '';
            const kindAttr = isImg ? 'image' : isVid ? 'video' : isAud ? 'audio' : 'file';
            const mediaCls = isMedia ? ' ski-idle-attach-row--media' : '';
            const playHintCls = isMedia ? ' ski-idle-attach-row--playable' : '';
            // Glaceon Lv.30 #141 Frost Breath — non-media files render
            // as a download chip. Truncate >24 chars so long names
            // don't break the bubble layout. The data-filename attr
            // keeps the full name for the download anchor.
            const chipCls = !isMedia ? ' ski-idle-attach-row--chip' : '';
            const displayName = !isMedia && fileName.length > 24
              ? `${fileName.slice(0, 21)}\u2026`
              : fileName;
            const titleText = isMedia
              ? `Seal-encrypted ${kindAttr} \u2014 click to play`
              : `Seal-encrypted ${isPdf ? 'PDF' : 'file'} \u2014 ${fileName} (${sizeLabel}) \u2014 click to download`;
            return `<div class="ski-idle-attach-row${mediaCls}${playHintCls}${chipCls}" data-attach-idx="${ai}" data-attach-storage="${esc(storageId)}" data-mime="${esc(mimeType)}" data-filename="${esc(fileName)}" data-kind="${kindAttr}" title="${esc(titleText)}"><span class="ski-idle-bubble-attach-icon">${icon}</span><span class="ski-idle-bubble-attach-meta"><span class="ski-idle-bubble-attach-name">${esc(displayName)}</span><span class="ski-idle-bubble-attach-size">${sizeLabel}</span></span><span class="ski-idle-bubble-attach-seal" title="Seal-encrypted \u00b7 decrypted locally">\u{1F512}</span></div>`;
          }).join('');
          return `<div class="ski-idle-bubble ${baseCls} ski-idle-bubble--mixed" data-id="${esc(m.messageId)}">${nameTag}${_textLine}${_attachmentRows}</div>`;
        }).join('');
        // If the fetch came back empty but we had optimistic bubbles, keep them.
        const bubbles = fetchedBubbles || existingBubbleHtml;
        const progress = `<div class="ski-idle-convo-progress"><div class="ski-idle-convo-progress-fill"></div></div>`;
        // Identity header — two party cards (self + counterparty). Tap a card to
        // expand a QR popover encoding https://<name>.sui.ski. Proofs live in
        // the chrome, not the scroll — no handshake messages are ever sent.
        const _selfName = (myName || '').toLowerCase();
        const _hasBothNames = !!_selfName && !!bare;
        // No header row rendered — the name search bar + card above the
        // convo already show who the storm is with, and the ⚡/Storm action
        // button in that same row indicates encryption state. The old
        // identity-card header was redundant duplication.
        // _hasBothNames and stormLabel are still computed upstream but
        // intentionally unused here.
        void _hasBothNames; void stormLabel;
        const header = '';
        convoEl.innerHTML = progress + header + bubbles;
        // Refresh the preview so the × purge button visibility picks
        // up the freshly painted bubbles (the button is gated on
        // convo-visible + at-least-one-bubble).
        _renderThunderComposePreview?.();
        // Glaceon Lv.30 #141 Icy Wind — auto-decrypt image attachments
        // inline. Images paint as a 240px <img> below the bubble text
        // without requiring a click. Cached blob URLs survive
        // re-renders so scrolling doesn't re-fetch. Click the image to
        // open full-size in a new tab.
        (async () => {
          try {
            const imgRows = Array.from(convoEl.querySelectorAll<HTMLElement>(
              '.ski-idle-attach-row[data-kind="image"]:not(.ski-idle-attach-row--loaded):not(.ski-idle-attach-row--loading)'
            ));
            if (imgRows.length === 0) return;
            // Group rows by message so we fetch each Thunder's
            // attachment handles at most once.
            const byMsg = new Map<string, HTMLElement[]>();
            for (const row of imgRows) {
              const bubEl = row.closest<HTMLElement>('.ski-idle-bubble');
              const msgId = bubEl?.dataset.id || '';
              if (!msgId) continue;
              const list = byMsg.get(msgId) || [];
              list.push(row);
              byMsg.set(msgId, list);
            }
            if (byMsg.size === 0) return;
            const { getThunders } = await import('./client/thunder.js');
            const fresh = await getThunders({ groupRef: { uuid: groupId }, limit: 50 });
            for (const [msgId, rows] of byMsg) {
              const srcMsg = fresh.messages.find((mm: { messageId: string }) => mm.messageId === msgId);
              const handles = (srcMsg as unknown as { attachments?: Array<{ data: () => Promise<Uint8Array> }> })?.attachments ?? [];
              for (const row of rows) {
                const idx = Number(row.dataset.attachIdx || '0') || 0;
                const fileName = row.dataset.filename || `image-${idx + 1}`;
                const mime = row.dataset.mime || 'image/png';
                const cacheKey = `${msgId}:${idx}`;
                let entry = _attachBlobCache.get(cacheKey);
                if (!entry) {
                  const handle = handles[idx];
                  if (!handle) continue;
                  row.classList.add('ski-idle-attach-row--loading');
                  try {
                    const bytes = await handle.data();
                    const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
                    entry = { url: URL.createObjectURL(blob), mime, fileName };
                    _attachBlobCache.set(cacheKey, entry);
                  } catch {
                    row.classList.remove('ski-idle-attach-row--loading');
                    continue;
                  }
                  row.classList.remove('ski-idle-attach-row--loading');
                }
                // Replace the row contents with an inline <img>. Click
                // opens the blob URL full-size in a new tab.
                row.innerHTML = `<img class="ski-idle-bubble-attach-inline" src="${entry.url}" alt="${esc(fileName)}" data-no-bubble-click="1" loading="lazy"><span class="ski-idle-attach-row-label">\u{1F512} ${esc(fileName)}</span>`;
                row.classList.add('ski-idle-attach-row--loaded');
                row.classList.add('ski-idle-attach-row--inline-image');
                const imgEl = row.querySelector<HTMLImageElement>('.ski-idle-bubble-attach-inline');
                if (imgEl) {
                  imgEl.addEventListener('click', (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    try { window.open(entry!.url, '_blank', 'noopener'); } catch {}
                  });
                }
              }
            }
          } catch { /* best-effort; click-to-reveal path still works */ }
        })();
        // Peer-side settlement detection: for every transfer bubble
        // with a stored tx digest, look up the on-chain vault object
        // and mark the bubble as settled if it's been consumed by a
        // claim or recall. Runs concurrently in the background —
        // doesn't block the render path.
        (async () => {
          try {
            const { lookupAnyVaultFromDigest, isVaultLive } = await import('./client/thunder.js');
            const _transferBubbles = Array.from(convoEl.querySelectorAll<HTMLElement>('.ski-idle-bubble--transfer[data-tx]'));
            await Promise.all(_transferBubbles.map(async (b) => {
              if (b.classList.contains('ski-idle-bubble--transfer-settled')) return;
              const tx = b.dataset.tx || '';
              if (!tx) return;
              if (_settledTxDigests.has(tx)) {
                b.classList.add('ski-idle-bubble--transfer-settled');
                return;
              }
              let vaultId = b.dataset.vaultId || '';
              let vaultIsv = b.dataset.vaultIsv || '';
              let vaultKind = b.dataset.vaultKind || '';
              if (!vaultId) {
                let ref = await lookupAnyVaultFromDigest(tx);
                if (!ref) {
                  await new Promise(r => setTimeout(r, 1500));
                  ref = await lookupAnyVaultFromDigest(tx);
                }
                if (!ref) return;
                vaultId = ref.objectId;
                vaultIsv = String(ref.initialSharedVersion);
                vaultKind = ref.kind;
                b.dataset.vaultId = vaultId;
                b.dataset.vaultIsv = vaultIsv;
                b.dataset.vaultKind = vaultKind;
              }
              const live = await isVaultLive(vaultId);
              if (!live) {
                b.classList.add('ski-idle-bubble--transfer-settled');
                _markSettled(tx);
              }
            }));

            // SUIAMI mode: count live (unresolved) transfer
            // vaults. If any exist, swap the Storm ACTION button
            // (next to the name input) to green "SUIAMI" so it's
            // the prominent call-to-action for batch claim/recall.
            const _liveBubbles = Array.from(convoEl.querySelectorAll<HTMLElement>(
              '.ski-idle-bubble--transfer[data-vault-id]:not(.ski-idle-bubble--transfer-settled)',
            ));
            const _actionBtn = _idleActionBtn as HTMLElement | null;
            if (_actionBtn && _liveBubbles.length > 0) {
              let _liveTotal = 0;
              for (const b of _liveBubbles) {
                const amtEl = b.querySelector('.ski-idle-bubble-amt');
                const m = (amtEl?.textContent || '').match(/\$(\d+(?:\.\d+)?)/);
                if (m) _liveTotal += parseFloat(m[1]);
              }
              const _label = _liveTotal > 0 ? `$${_liveTotal % 1 === 0 ? _liveTotal : _liveTotal.toFixed(2)}` : 'SUIAMI';
              _actionBtn.textContent = _label;
              _actionBtn.className = 'ski-idle-ns-action ski-idle-ns-action--suiami';
              _actionBtn.title = `Claim / recall ${_liveBubbles.length} transfer${_liveBubbles.length > 1 ? 's' : ''} ($${_liveTotal.toFixed(2)})`;
              _actionBtn.disabled = false;
            }

            // Fix 2: Show claimable amount pill on the idle card balance
            const _unclaimedIncoming = _liveBubbles.filter(b => b.classList.contains('ski-idle-bubble--in'));
            let _unclaimedUsd = 0;
            for (const b of _unclaimedIncoming) {
              const amtEl = b.querySelector('.ski-idle-bubble-amt');
              const m = (amtEl?.textContent || '').match(/\$(\d+(?:\.\d+)?)/);
              if (m) _unclaimedUsd += parseFloat(m[1]);
            }
            if (_unclaimedUsd > 0) {
              const cardBal = _idleOverlay?.querySelector('#ski-idle-card-bal') as HTMLElement | null;
              if (cardBal) {
                const existing = cardBal.querySelector('.ski-idle-claimable');
                if (existing) existing.remove();
                const pill = document.createElement('span');
                pill.className = 'ski-idle-claimable';
                pill.style.cssText = 'margin-left:4px;padding:1px 6px;border-radius:8px;background:rgba(251,191,36,0.2);color:#fbbf24;font-size:0.6rem;font-weight:700;cursor:pointer';
                pill.title = 'Click transfer bubbles in Storm to claim';
                pill.textContent = `+$${_unclaimedUsd % 1 === 0 ? _unclaimedUsd : _unclaimedUsd.toFixed(2)} claimable`;
                cardBal.appendChild(pill);
              }

              // Fix 3: Prepend a "Claim All" button to the convo
              const _existingClaimAll = convoEl.querySelector('.ski-idle-claim-all');
              if (!_existingClaimAll) {
                const claimAllBtn = document.createElement('button');
                claimAllBtn.className = 'ski-idle-bubble ski-idle-bubble--summary ski-idle-claim-all';
                claimAllBtn.style.cssText = 'cursor:pointer;background:rgba(251,191,36,0.15);border:1px solid rgba(251,191,36,0.3);color:#fbbf24;font-weight:700;width:100%;margin-bottom:6px';
                claimAllBtn.textContent = `\u26A1 Claim $${_unclaimedUsd % 1 === 0 ? _unclaimedUsd : _unclaimedUsd.toFixed(2)}`;
                claimAllBtn.addEventListener('click', async () => {
                  claimAllBtn.disabled = true;
                  claimAllBtn.textContent = 'Claiming\u2026';
                  const unclaimed = convoEl.querySelectorAll('.ski-idle-bubble--transfer.ski-idle-bubble--in:not(.ski-idle-bubble--transfer-settled)');
                  for (const bub of unclaimed) {
                    try { (bub as HTMLElement).click(); await new Promise(r => setTimeout(r, 4000)); } catch {}
                  }
                  claimAllBtn.textContent = '\u2713 Done';
                  setTimeout(() => claimAllBtn.remove(), 3000);
                });
                // Insert after the progress bar but before the bubbles
                const _progressBar = convoEl.querySelector('.ski-idle-convo-progress');
                if (_progressBar && _progressBar.nextSibling) {
                  convoEl.insertBefore(claimAllBtn, _progressBar.nextSibling);
                } else {
                  convoEl.prepend(claimAllBtn);
                }
                convoEl.scrollTop = convoEl.scrollHeight;
              }
            } else {
              // No unclaimed incoming — remove stale pill/button if present
              _idleOverlay?.querySelector('.ski-idle-claimable')?.remove();
              convoEl.querySelector('.ski-idle-claim-all')?.remove();
            }
          } catch (e) {
            console.warn('[iou] settlement poll failed:', e instanceof Error ? e.message : e);
          }
        })();
        // Wire the identity header: tap a party card → render a QR popover
        // encoding https://<name>.sui.ski. The popover is a sibling that lives
        // inside the convo container and traps clicks to dismiss itself.
        convoEl.querySelectorAll<HTMLButtonElement>('.ski-convo-party').forEach(btn => {
          btn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const name = btn.dataset.name || '';
            if (!name) return;
            // Dismiss any existing popover first.
            convoEl.querySelector('.ski-convo-qr-pop')?.remove();
            const pop = document.createElement('div');
            pop.className = 'ski-convo-qr-pop';
            pop.innerHTML = `<div class="ski-convo-qr-pop-name">${esc(name)}.sui</div><div class="ski-convo-qr-pop-slot">\u2026</div>`;
            convoEl.appendChild(pop);
            // Dismiss on outside click.
            const _dismiss = (e: Event) => {
              if (!pop.contains(e.target as Node)) { pop.remove(); document.removeEventListener('click', _dismiss, true); }
            };
            setTimeout(() => document.addEventListener('click', _dismiss, true), 0);
            try {
              // Dark modules on a white slot background — white-on-white is invisible.
              const svg = await getQrSvg(`https://${name}.passki.xyz`, '#0a0a0f');
              const slot = pop.querySelector('.ski-convo-qr-pop-slot') as HTMLElement | null;
              if (slot) slot.innerHTML = svg;
            } catch {
              const slot = pop.querySelector('.ski-convo-qr-pop-slot') as HTMLElement | null;
              if (slot) slot.textContent = 'QR unavailable';
            }
          });
        });
        convoEl.removeAttribute('hidden');
        convoEl.scrollTop = convoEl.scrollHeight;
        // Sync the cloud progress bar with scrollTop — only visible if the
        // convo overflows. Right edge = newest message.
        const _progressEl = convoEl.querySelector('.ski-idle-convo-progress') as HTMLElement | null;
        const _progressFill = convoEl.querySelector('.ski-idle-convo-progress-fill') as HTMLElement | null;
        const _syncProgress = () => {
          if (!_progressEl || !_progressFill) return;
          const range = convoEl.scrollHeight - convoEl.clientHeight;
          if (range <= 2) {
            // Nothing to scroll — hide the cloud entirely.
            _progressEl.classList.remove('ski-idle-convo-progress--needed');
            _progressFill.style.width = '0%';
            return;
          }
          _progressEl.classList.add('ski-idle-convo-progress--needed');
          const pct = Math.min(100, Math.max(0, (convoEl.scrollTop / range) * 100));
          _progressFill.style.width = `${pct}%`;
        };
        _syncProgress();
        convoEl.addEventListener('scroll', _syncProgress, { passive: true });
        // Recompute on next frame in case layout hasn't settled (fonts, QR svg).
        requestAnimationFrame(_syncProgress);

        // Aggressive auto-claim: when a recipient loads a storm, fire the
        // existing per-bubble click flow for every unsettled transfer
        // addressed to them. The click handler below already handles the
        // full Seal-decrypt + buildShieldedClaimTx + sign + submit path,
        // plus the settled-paint update — we just dispatch the clicks so
        // the user doesn't have to.
        //
        // Rate-limited: 800ms stagger between claims so we don't flood
        // the wallet with concurrent sign prompts. Skips anything
        // already settled, already recall-armed, or expired (those go
        // through the server sweeper instead).
        setTimeout(() => {
          const claimable = Array.from(convoEl.querySelectorAll<HTMLElement>(
            '.ski-idle-bubble--transfer[data-iou-role="recipient"]:not(.ski-idle-bubble--transfer-settled):not(.ski-idle-bubble--recall-armed)',
          ));
          if (claimable.length === 0) return;
          try { console.log(`[thunder] auto-claiming ${claimable.length} incoming transfer(s)`); } catch {}
          let delay = 0;
          for (const b of claimable) {
            setTimeout(() => {
              try {
                b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
              } catch {}
            }, delay);
            delay += 800;
          }
        }, 400);

        // Double-click an out-bubble to edit the text. Transfer bubbles,
        // attachment-mixed bubbles, and incoming bubbles are skipped —
        // only the plain text the sender wrote is mutable. Delegates
        // once on convoEl so we don't touch the dense per-bubble click
        // handler below. Sender auth is enforced server-side; the DO's
        // /update handler rejects anyone who isn't the original sender.
        if (!(convoEl as unknown as { _skiEditBound?: boolean })._skiEditBound) {
          (convoEl as unknown as { _skiEditBound: boolean })._skiEditBound = true;
          convoEl.addEventListener('dblclick', async (ev) => {
            const target = ev.target as HTMLElement | null;
            const bub = target?.closest<HTMLElement>('.ski-idle-bubble--out');
            if (!bub) return;
            if (bub.classList.contains('ski-idle-bubble--transfer')) return;
            if (bub.classList.contains('ski-idle-bubble--mixed')) return;
            const msgId = bub.dataset.id || '';
            if (!msgId) return;
            ev.preventDefault();
            ev.stopPropagation();
            const _currentText = (bub.textContent || '').replace(/\s*\(edited\)\s*$/, '').trim();
            const next = window.prompt('Edit thunder', _currentText);
            if (next == null) return; // user cancelled
            const trimmed = next.trim();
            if (!trimmed || trimmed === _currentText) return;
            try {
              const { editThunder } = await import('./client/thunder-stack.js');
              // groupUuid is captured from the enclosing convo-open
              // closure and matches the storm we're viewing.
              await editThunder({ groupRef: { uuid: groupUuid }, messageId: msgId, text: trimmed });
              // Optimistic patch — replace text + append (edited)
              bub.innerHTML = `${esc(trimmed)} <span class="ski-idle-bubble-edited" title="edited">(edited)</span>`;
              showToast('Thunder edited \u2713');
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              showToast(`Edit failed: ${msg.slice(0, 120)}`);
            }
          });
        }

        // Click-to-delete: tap once = confirm (red), tap again = strike/delete
        // Incoming signals on owned names → on-chain strike (rebate → treasury)
        // Outgoing or local-only → local delete
        let _deleteBusy = false;

        convoEl.querySelectorAll('.ski-idle-bubble').forEach(bubble => {
          bubble.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            // Attachment rows inside a mixed bubble: click-to-play
            // for media (image/video/audio) or click-to-download for
            // everything else. The row becomes an inline <img>,
            // <video controls>, or <audio controls> element on first
            // click, using bytes pulled from the SDK AttachmentHandle
            // (which Seal-decrypts on resolve — so the 🔒 pill is
            // guaranteed accurate).
            if ((bubble as HTMLElement).classList.contains('ski-idle-bubble--mixed')) {
              const _target = ev.target as HTMLElement | null;
              // Clicking the text line does nothing (delete confirm
              // only applies to pure-text bubbles; mixed bubbles are
              // treated as immutable until we wire a per-attachment
              // delete).
              if (_target?.classList.contains('ski-idle-bubble-text')) return;
              const _row = _target?.closest<HTMLElement>('.ski-idle-attach-row');
              if (!_row) return;
              ev.preventDefault();
              ev.stopImmediatePropagation();
              // Already loaded / playing? Let the native media
              // controls handle the click.
              if (_row.classList.contains('ski-idle-attach-row--loaded')) return;
              if (_row.classList.contains('ski-idle-attach-row--loading')) return;

              const _bubEl = bubble as HTMLElement;
              const _msgId = _bubEl.dataset.id || '';
              const _idxStr = _row.dataset.attachIdx || '0';
              const _fileName = _row.dataset.filename || 'attachment';
              const _mime = _row.dataset.mime || 'application/octet-stream';
              const _kind = _row.dataset.kind || 'file';
              const _idx = Number(_idxStr) || 0;
              const _cacheKey = `${_msgId}:${_idx}`;
              _row.classList.add('ski-idle-attach-row--loading');
              try {
                // Glaceon Lv.30 #141 Frost Breath — reuse cached blob
                // URL on repeat clicks so downloads don't re-decrypt
                // or re-hit the Seal key-server threshold quorum.
                let url: string;
                const _cached = _attachBlobCache.get(_cacheKey);
                if (_cached) {
                  url = _cached.url;
                } else {
                  const { getThunders } = await import('./client/thunder.js');
                  const { messages } = await getThunders({ groupRef: { uuid: groupId }, limit: 50 });
                  const srcMsg = messages.find((mm: { messageId: string }) => mm.messageId === _msgId);
                  const handles = (srcMsg as unknown as { attachments?: Array<{ data: () => Promise<Uint8Array> }> })?.attachments ?? [];
                  const handle = handles[_idx];
                  if (!handle) throw new Error('Attachment handle not found');
                  const bytes = await handle.data();
                  const blob = new Blob([bytes as unknown as BlobPart], { type: _mime });
                  url = URL.createObjectURL(blob);
                  _attachBlobCache.set(_cacheKey, { url, mime: _mime, fileName: _fileName });
                }
                if (_kind === 'image') {
                  // Replace the icon cell with the decoded <img>.
                  const iconSlot = _row.querySelector('.ski-idle-bubble-attach-icon');
                  if (iconSlot) {
                    iconSlot.innerHTML = `<img class="ski-idle-bubble-attach-thumb" src="${url}" alt="${esc(_fileName)}">`;
                  }
                  _row.classList.add('ski-idle-attach-row--loaded');
                } else if (_kind === 'video') {
                  // Inline <video> player. Append below the meta
                  // row and start playback. Stops existing click
                  // intercepts with data-no-bubble-click.
                  _row.innerHTML = `<video class="ski-idle-attach-player ski-idle-attach-player--video" controls preload="metadata" src="${url}" data-no-bubble-click="1"></video><span class="ski-idle-attach-row-label">\u{1F512} ${esc(_fileName)}</span>`;
                  _row.classList.add('ski-idle-attach-row--loaded');
                  const vid = _row.querySelector('video');
                  if (vid instanceof HTMLVideoElement) {
                    try { await vid.play(); } catch { /* autoplay blocked, user can press play */ }
                  }
                } else if (_kind === 'audio') {
                  _row.innerHTML = `<audio class="ski-idle-attach-player ski-idle-attach-player--audio" controls preload="metadata" src="${url}" data-no-bubble-click="1"></audio><span class="ski-idle-attach-row-label">\u{1F512} ${esc(_fileName)}</span>`;
                  _row.classList.add('ski-idle-attach-row--loaded');
                  const aud = _row.querySelector('audio');
                  if (aud instanceof HTMLAudioElement) {
                    try { await aud.play(); } catch { /* autoplay blocked, user can press play */ }
                  }
                } else {
                  // Generic download trigger. Blob URL is cached in
                  // _attachBlobCache so re-clicks are instant and
                  // don't re-decrypt; the URL is released on page
                  // unload rather than per-click.
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = _fileName;
                  document.body.appendChild(a);
                  a.click();
                  document.body.removeChild(a);
                }
                showToast(`\u{1F512} ${_fileName} decrypted`);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (!/reject|cancel/i.test(msg)) showToast(`Load failed: ${msg.slice(0, 120)}`);
              } finally {
                _row.classList.remove('ski-idle-attach-row--loading');
              }
              return;
            }
            // Transfer bubbles route to IOU claim / recall / explorer.
            // Clicking is NOT a delete — transfers are immutable by
            // design. The action depends on whether the caller is the
            // recipient (claim before expiry) or the sender (recall
            // after expiry). On failure of either, fall back to
            // opening the explorer view of the tx.
            if ((bubble as HTMLElement).classList.contains('ski-idle-bubble--transfer')) {
              // If the click landed on an inline populate-name tag
              // (sender badge or @mention pill inside the label),
              // populate the name input + card with that name
              // instead of triggering the claim/recall flow.
              // Mirrors the card-click handler's direct-state-set
              // pattern — dispatching an `input` event cascades
              // through multiple listeners and was clearing the
              // field in the own-name case.
              const _target = ev.target as HTMLElement | null;
              const _popEl = _target?.closest<HTMLElement>('[data-populate-name]');
              if (_popEl) {
                ev.preventDefault();
                ev.stopImmediatePropagation();
                const _popName = (_popEl.dataset.populateName || '').toLowerCase();
                if (_popName && _idleNsInput) {
                  _idleNsInput.value = _popName;
                  nsLabel = _popName;
                  try { localStorage.setItem('ski:ns-label', _popName); } catch {}
                  const _clearBtnEl = _idleOverlay?.querySelector('#ski-idle-clear') as HTMLElement | null;
                  if (_clearBtnEl) _clearBtnEl.style.display = _popName ? '' : 'none';
                  const _mainInput = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
                  if (_mainInput) _mainInput.value = _popName;
                  nsAvail = null;
                  nsTargetAddress = null;
                  nsKioskListing = null;
                  nsTradeportListing = null;
                  _updateIdleStatus();
                  // Kick off the async resolver + card refresh +
                  // auto-open storm for the newly targeted name.
                  fetchAndShowNsPrice(_popName).then(() => {
                    _updateIdleStatus();
                    _updateIdleCard(_popName);
                    _expandIdleConvo(_popName).catch(() => {});
                  }).catch(() => {});
                }
                return;
              }
              if (_target && _target.closest('[data-no-bubble-click="1"]')) {
                return;
              }
              ev.preventDefault();
              const _bubEl = bubble as HTMLElement;
              const _txDigest = _bubEl.dataset.tx || '';
              const _role = _bubEl.dataset.iouRole || '';
              // Settled bubbles are read-only. No arm, no claim, no
              // explorer redirect. The only active element is the
              // green ✓ settlement pill, which carries
              // data-no-bubble-click and is handled above. This
              // enforces the "once settled, always gray, no reveal"
              // contract — the decrypted storm note is still visible
              // to members (that's unchanged, same Seal gate) but
              // nothing new about the on-chain vault leaks from
              // clicking.
              if (_bubEl.classList.contains('ski-idle-bubble--transfer-settled')
                  || (_txDigest && _settledTxDigests.has(_txDigest))) {
                return;
              }

              // Sender-side recall uses a two-click confirm pattern:
              //   1st click → paint red, arm for 3s (no tx yet)
              //   2nd click → fire recall, on success delete bubble
              //   timeout  → auto-reset to live state, no tx, no nav
              // First-click-only prevents accidental click-to-recall
              // and there is NO navigation to the explorer at any
              // point during this dance — clicking a live or armed
              // bubble is always an action, never a link.
              if (_role === 'sender' && !_bubEl.classList.contains('ski-idle-bubble--recall-armed')) {
                _bubEl.classList.add('ski-idle-bubble--transfer-recalling', 'ski-idle-bubble--recall-armed');
                _bubEl.title = 'Click again to recall \u00b7 resets in 3s';
                const _revertTimer = setTimeout(() => {
                  _bubEl.classList.remove('ski-idle-bubble--transfer-recalling', 'ski-idle-bubble--recall-armed');
                  _bubEl.title = '';
                }, 3000);
                // Stash timer handle so the second click can clear it.
                (_bubEl as unknown as { _recallRevertTimer?: ReturnType<typeof setTimeout> })._recallRevertTimer = _revertTimer;
                return;
              }
              // Second click on an armed bubble — clear the timer and
              // fall through to the recall flow below.
              if (_role === 'sender' && _bubEl.classList.contains('ski-idle-bubble--recall-armed')) {
                const t = (_bubEl as unknown as { _recallRevertTimer?: ReturnType<typeof setTimeout> })._recallRevertTimer;
                if (t) { clearTimeout(t); (_bubEl as unknown as { _recallRevertTimer?: ReturnType<typeof setTimeout> })._recallRevertTimer = undefined; }
                _bubEl.title = '';
              }

              // Recipient: optimistic gray paint immediately.
              if (_role === 'recipient') {
                _bubEl.classList.add('ski-idle-bubble--transfer-settled');
              }
              const _openExplorer = () => {
                if (_txDigest) window.open(`https://suivision.xyz/txblock/${_txDigest}`, '_blank', 'noopener,noreferrer');
              };
              if (!_txDigest) { _openExplorer(); return; }
              // Look up the vault from the tx effects, detect whether
              // it's legacy iou::Iou or the new shielded::ShieldedVault,
              // then dispatch to the right claim/recall helpers.
              (async () => {
                try {
                  const { lookupAnyVaultFromDigest, buildClaimIouTx, buildRecallIouTx, fetchThunderSponsorInfo } = await import('./client/thunder.js');
                  const ref = await lookupAnyVaultFromDigest(_txDigest);
                  if (!ref) {
                    // Vault already consumed. Clear any transient
                    // paint states (red armed, or optimistic gray)
                    // and land on the terminal settled look. Do NOT
                    // open the explorer — clicking a live bubble is
                    // an action, not a link. The stamped claim-tx
                    // pill (if any) is the one user-visible affordance
                    // that navigates to Suivision.
                    _bubEl.classList.remove('ski-idle-bubble--transfer-recalling', 'ski-idle-bubble--recall-armed');
                    _bubEl.classList.add('ski-idle-bubble--transfer-settled');
                    // Persist so the next convo re-render keeps the
                    // gray paint instead of flashing back to green.
                    _markSettled(_txDigest);
                    showToast('Escrow already settled');
                    return;
                  }
                  const _isShielded = ref.kind === 'shielded';

                  // Two code paths for "recipient has no SUI":
                  //   Non-WaaP → dual-sig sponsor flow (signTransaction
                  //              works, ultron signs as gas owner).
                  //   WaaP     → drip 0.02 SUI from ultron first so
                  //              signAndExecuteTransaction works normally.
                  //              /api/fund-gas is a no-op if already funded.
                  const _isWaaPClaim = /waap/i.test(getState().walletName || '');
                  const _claimSponsor = _isWaaPClaim ? null : await fetchThunderSponsorInfo();
                  if (_isWaaPClaim) {
                    try {
                      const dripRes = await fetch('/api/fund-gas', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ address: getState().address }),
                      });
                      const dripJson = await dripRes.json().catch(() => ({})) as {
                        skipped?: boolean; digest?: string; error?: string;
                      };
                      if (dripRes.ok && dripJson.digest) {
                        // Give the fullnode a beat to index the drip
                        // before the user tries to spend the coin.
                        await new Promise(r => setTimeout(r, 1500));
                      } else if (!dripRes.ok && dripJson.error && !/cooldown|already/i.test(dripJson.error)) {
                        console.warn('[thunder] gas drip failed:', dripJson.error);
                      }
                    } catch { /* best-effort; fall through to user-pays */ }
                  }

                  if (_role === 'recipient') {
                    showToast(_isShielded ? '\u23f3 Claiming shielded\u2026' : '\u23f3 Claiming IOU\u2026');
                    try {
                      let bytes: Uint8Array;
                      // Captured by the shielded branch; used by the
                      // optimistic balance credit on success.
                      let _claimedMist = 0n;
                      if (_isShielded) {
                        // Shielded claim needs the opening (r, amount)
                        // recovered from the Seal-encrypted blob stored
                        // on the vault. Fetch the vault JSON, decrypt,
                        // then build the claim PTB. For this MVP the
                        // opening blob on the vault stores
                        //   nonce(12) || ciphertext
                        // which the SDK's decrypt path knows how to
                        // unwrap; the opening itself is a 40-byte
                        // fixed-layout blob we encoded client-side.
                        const { getThunderClient } = await import('./client/thunder-stack.js');
                        const { decodeOpening, buildShieldedClaimTx } = await import('./client/thunder-iou-shielded.js');
                        const client = getThunderClient();
                        const view = await (client as any).messaging.view.getObject({ objectId: ref.objectId });
                        const sealed = view?.content?.fields?.sealed_opening ?? view?.fields?.sealed_opening ?? [];
                        const sealedBytes = new Uint8Array(Array.isArray(sealed) ? sealed : []);
                        if (sealedBytes.length < 12) throw new Error('Shielded vault missing sealed_opening');
                        const nonce = sealedBytes.slice(0, 12);
                        const ciphertext = sealedBytes.slice(12);
                        const kv = await client.messaging.view.getCurrentKeyVersion({ uuid: groupId });
                        const plaintext = await (client as any).messaging.encryption.decrypt({
                          uuid: groupId,
                          envelope: { ciphertext, nonce, keyVersion: BigInt(kv as any) },
                        });
                        // Strip the pad/length prefix and parse as base64 opening blob.
                        const view2 = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
                        const openingLen = view2.getUint32(0, true);
                        const openingB64 = new TextDecoder().decode(plaintext.slice(4, 4 + openingLen));
                        const { blinding, amountMist } = decodeOpening(openingB64);
                        _claimedMist = amountMist;
                        bytes = await buildShieldedClaimTx({
                          sender: getState().address || '',
                          vaultObjectId: ref.objectId,
                          vaultInitialSharedVersion: ref.initialSharedVersion,
                          blinding,
                          amountMist,
                          sponsor: _claimSponsor ?? undefined,
                        });
                      } else {
                        bytes = await buildClaimIouTx(ref.objectId, ref.initialSharedVersion, _claimSponsor ?? undefined);
                        // Legacy IOU — parse amount from the visible
                        // bubble text ("$X.XX") as a best-effort credit.
                        const amtText = _bubEl.querySelector('.ski-idle-bubble-amt')?.textContent || '';
                        const amtMatch = amtText.match(/\$([\d.]+)/);
                        if (amtMatch) {
                          const usd = parseFloat(amtMatch[1]);
                          const suiPrice = getSuiPriceWithFallback();
                          if (usd > 0 && suiPrice > 0) {
                            _claimedMist = BigInt(Math.floor((usd / suiPrice) * 1e9));
                          }
                        }
                      }
                      const r = _claimSponsor
                        ? await signAndExecuteSponsoredTx(bytes, true)
                        : await signAndExecuteTransaction(bytes);
                      const claimDigest = (r as any)?.digest || '';
                      showToast(claimDigest ? `\u2705 Claimed — ${claimDigest.slice(0, 10)}\u2026` : '\u2705 Claimed');
                      // Paint the bubble as settled + stamp the claim
                      // tx digest in so the user can click through to
                      // the on-chain settlement record. Persisted via
                      // _markSettled so re-renders keep both the gray
                      // paint and the stamped pill.
                      _bubEl.classList.add('ski-idle-bubble--transfer-settled');
                      _markSettled(_txDigest, claimDigest || undefined);
                      // Optimistic balance: credit the user's liquid
                      // SUI immediately so the SKI menu / card / total
                      // USD all reflect the claimed amount without
                      // waiting on the indexer. refreshPortfolio still
                      // runs in the background to reconcile with the
                      // real on-chain state, but the user never sees
                      // the gap.
                      try {
                        const _amtSui = Number(_claimedMist) / 1e9;
                        app.sui += _amtSui;
                        const _suiPrice = getSuiPriceWithFallback();
                        if (typeof app.usd === 'number') {
                          app.usd += _amtSui * _suiPrice;
                        }
                        // Invalidate the per-card balance cache for
                        // every address so any card rendered next
                        // picks up fresh data. Keyed by lowercase
                        // address across both render paths (NFT
                        // hover card + idle-overlay card).
                        for (const k of Object.keys(_cardBalCache)) delete _cardBalCache[k];
                        try {
                          for (const k of Object.keys(localStorage)) {
                            if (k.startsWith('ski:card-bal:')) localStorage.removeItem(k);
                          }
                        } catch {}
                        // Re-render SKI menu + any visible card so
                        // the new balance lands immediately.
                        render();
                        if (nsLabel) _updateIdleCard(nsLabel);
                      } catch { /* non-fatal — indexer path still runs below */ }
                      // Indexer-reconciled refresh. Force-bypass the
                      // 15s throttle. Fires twice — once immediately
                      // (catches any balances not covered by the
                      // optimistic path like stables) and once at
                      // 2500ms (catches slow-indexing fullnodes).
                      refreshPortfolio(true).catch(() => {});
                      setTimeout(() => refreshPortfolio(true).catch(() => {}), 2500);
                      if (claimDigest) {
                        _bubEl.dataset.tx = claimDigest;
                        _bubEl.dataset.claimTx = claimDigest;
                        const textSpan = _bubEl.querySelector('.ski-idle-bubble-text') as HTMLElement | null
                          ?? _bubEl;
                        // Append a compact claim-tx pill to the end of
                        // the bubble text. The anchor opens Suivision.
                        const claimLink = document.createElement('a');
                        claimLink.className = 'ski-idle-bubble-claim-tx';
                        claimLink.href = `https://suivision.xyz/txblock/${claimDigest}`;
                        claimLink.target = '_blank';
                        claimLink.rel = 'noopener noreferrer';
                        claimLink.dataset.noBubbleClick = '1';
                        claimLink.textContent = ` \u2713 ${claimDigest.slice(0, 6)}\u2026`;
                        claimLink.title = `Claim tx — ${claimDigest}`;
                        textSpan.appendChild(claimLink);
                      }
                    } catch (err) {
                      // Claim failed — roll back the optimistic gray
                      // paint so the user can see the escrow is still
                      // live and retry.
                      _bubEl.classList.remove('ski-idle-bubble--transfer-settled');
                      const msg = err instanceof Error ? err.message : String(err);
                      if (/reject|cancel/i.test(msg)) return;
                      showToast(`Claim failed: ${msg.slice(0, 120)}`);
                    }
                  } else {
                    // Sender-side click. After the v2 contract upgrade,
                    // the sender can recall anytime (no TTL wait). The
                    // optimistic red paint above stays on during the tx;
                    // on success we swap red → gray (settled); on
                    // failure we roll back to the live (green) state.
                    showToast(_isShielded ? '\u21a9\ufe0f Recalling\u2026' : '\u21a9\ufe0f Recalling IOU\u2026');
                    try {
                      let bytes: Uint8Array;
                      if (_isShielded) {
                        const { buildShieldedRecallTx } = await import('./client/thunder-iou-shielded.js');
                        bytes = await buildShieldedRecallTx({
                          sender: getState().address || '',
                          vaultObjectId: ref.objectId,
                          vaultInitialSharedVersion: ref.initialSharedVersion,
                          sponsor: _claimSponsor ?? undefined,
                        });
                      } else {
                        bytes = await buildRecallIouTx(ref.objectId, ref.initialSharedVersion, _claimSponsor ?? undefined);
                      }
                      const r = _claimSponsor
                        ? await signAndExecuteSponsoredTx(bytes, true)
                        : await signAndExecuteTransaction(bytes);
                      const digest = (r as any)?.digest || '';
                      showToast(digest ? `\u21a9\ufe0f Recalled — ${digest.slice(0, 10)}\u2026` : '\u21a9\ufe0f Recalled');
                      // Recall success: balance returned. Persist the
                      // settled state so the next re-render paints the
                      // bubble gray (rather than flashing green) until
                      // the DO drops the message from history, then
                      // animate it out for this render.
                      _markSettled(_txDigest, digest || undefined);
                      _bubEl.classList.remove('ski-idle-bubble--recall-armed');
                      _bubEl.classList.add('ski-idle-bubble--recall-done');
                      setTimeout(() => { try { _bubEl.remove(); } catch {} }, 320);
                    } catch (err) {
                      // Roll back the red paint so the bubble flips back
                      // to its live (green) state and the user can retry.
                      _bubEl.classList.remove('ski-idle-bubble--transfer-recalling', 'ski-idle-bubble--recall-armed');
                      const msg = err instanceof Error ? err.message : String(err);
                      if (/reject|cancel/i.test(msg)) return;
                      if (/abort code:\s*2/i.test(msg) || /ENotExpired/i.test(msg)) {
                        // Legacy (pre-upgrade) IOU — only recallable post-TTL.
                        showToast('Legacy escrow — waiting for TTL to recall');
                      } else {
                        showToast(`Recall failed: ${msg.slice(0, 120)}`);
                      }
                    }
                  }
                } catch (e) {
                  console.warn('[iou] click handler threw:', e);
                  showToast('Escrow action failed');
                }
              })();
              return;
            }
            ev.preventDefault();
            if (_deleteBusy) return;
            const msgId = (bubble as HTMLElement).dataset.id || '';
            if (!msgId) return;
            const isIncoming = (bubble as HTMLElement).classList.contains('ski-idle-bubble--in');

            // First tap: confirm (red)
            if (!(bubble as HTMLElement).classList.contains('ski-idle-bubble--confirm-delete')) {
              (bubble as HTMLElement).classList.add('ski-idle-bubble--confirm-delete');
              setTimeout(() => (bubble as HTMLElement).classList.remove('ski-idle-bubble--confirm-delete'), 3000);
              return;
            }

            _deleteBusy = true;
            const bare = counterparty.replace(/\.sui$/, '').toLowerCase();
            const isOwned = nsOwnedDomains.some(d => d.name.replace(/\.sui$/, '').toLowerCase() === bare)
              || (app.suinsName?.replace(/\.sui$/, '').toLowerCase() === bare);

            try {
              if (isIncoming && isOwned) {
                // On-chain strike: delete all signals up to this one + route rebate to treasury
                const ws = getState();
                if (!ws.address) { _deleteBusy = false; return; }
                const nftEntry = nsOwnedDomains.find(d => d.name.replace(/\.sui$/, '').toLowerCase() === bare);
                if (!nftEntry) { _deleteBusy = false; return; }

                // Count how many incoming bubbles are at or before this one (FIFO order)
                const allBubbles = Array.from(convoEl.querySelectorAll('.ski-idle-bubble--in'));
                const idx = allBubbles.indexOf(bubble);
                const strikeCount = idx >= 0 ? idx + 1 : 1;

                (bubble as HTMLElement).textContent = '\u2026';
                // Delete signals locally (SDK handles off-chain message lifecycle)

                // Delete all struck bubbles from DO (awaited) + DOM.
                // Include senderAddress so the DO participant check
                // passes, and await so we know the deletes actually
                // landed before we stop polling.
                const _myAddrForStrike = getState().address || '';
                for (let i = 0; i <= idx; i++) {
                  const b = allBubbles[i] as HTMLElement;
                  const bId = b.dataset.id || '';
                  try {
                    const _r = await fetch(`/api/timestream/${encodeURIComponent(groupId)}/delete`, {
                      method: 'POST',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ messageId: bId, senderAddress: _myAddrForStrike }),
                    });
                    if (!_r.ok) console.warn('[thunder] strike delete rejected:', _r.status, bId);
                  } catch (e) { console.warn('[thunder] strike delete threw:', e); }
                  b.remove();
                }
                // Prune the local encrypted history cache too so hard
                // refresh can't resurrect struck messages from SWR.
                try {
                  const cached = await _loadThunderHist(groupId);
                  if (cached) {
                    const struckIds = new Set(allBubbles.slice(0, idx + 1).map(b => (b as HTMLElement).dataset.id || ''));
                    const pruned = cached.filter(m => !struckIds.has(m.messageId));
                    if (pruned.length > 0) await _saveThunderHist(groupId, pruned);
                    else try { localStorage.removeItem(_THUNDER_HIST_KEY(groupId)); } catch {}
                  }
                } catch {}

                // Update counts
                _thunderCounts[bare] = 0;
                try { localStorage.setItem('ski:thunder-counts', JSON.stringify(_thunderCounts)); } catch {}

                showToast(`\u26a1 ${strikeCount} struck \u2014 rebate \u2192 treasury`);
              } else {
                // Delete from DO + remove from DOM. Check the response
                // so silent 403/500 failures don't leave the message
                // alive on the DO while the UI pretends it's gone.
                let _delOk = false;
                try {
                  const _delRes = await fetch(`/api/timestream/${encodeURIComponent(groupId)}/delete`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ messageId: msgId, senderAddress: getState().address || '' }),
                  });
                  _delOk = _delRes.ok;
                  if (!_delRes.ok) {
                    const _txt = await _delRes.text().catch(() => '');
                    console.warn('[thunder] delete rejected by DO:', _delRes.status, _txt);
                    showToast(`Delete failed (${_delRes.status}) — message stays`);
                  }
                } catch (e) {
                  console.warn('[thunder] delete fetch threw:', e);
                  showToast('Delete network failed');
                }
                // Also drop the message from the local encrypted history
                // cache so the next hard-refresh SWR paint doesn't
                // resurrect it. Without this, the cache can outlive the
                // DO entry and repopulate the UI on cold load.
                if (_delOk) {
                  try {
                    const cached = await _loadThunderHist(groupId);
                    if (cached) {
                      const pruned = cached.filter(m => m.messageId !== msgId);
                      if (pruned.length > 0) await _saveThunderHist(groupId, pruned);
                      else try { localStorage.removeItem(_THUNDER_HIST_KEY(groupId)); } catch {}
                    }
                  } catch {}
                  (bubble as HTMLElement).remove();
                }
              }
              _freshQuestTs.delete(0);
            } catch (err) {
              const msg = err instanceof Error ? err.message : '';
              // Signal already gone on-chain (struck/expired) — just clean up locally
              if (msg.includes('dynamic_field') || msg.includes('borrow_child_object') || msg.includes('abort code: 1')) {
                (bubble as HTMLElement).remove();
                showToast('Thunder already cleared');
              } else if (!msg.toLowerCase().includes('reject')) {
                showToast(msg || 'Strike failed');
                (bubble as HTMLElement).classList.remove('ski-idle-bubble--confirm-delete');
              }
            }
            _deleteBusy = false;
          });
        });
      }
      // @ autocomplete for thunder input
      let _atDropdown: HTMLElement | null = null;
      let _atSelectedIdx = 0;
      const _getAtCandidates = (): { contacts: string[]; owned: string[] } => {
        const ownedSet = new Set<string>();
        for (const d of nsOwnedDomains) {
          const bare = d.name.replace(/\.sui$/, '').toLowerCase();
          if (bare) ownedSet.add(bare);
        }
        if (app.suinsName) ownedSet.add(app.suinsName.replace(/\.sui$/, '').toLowerCase());

        const contactSet = new Set<string>();
        for (const n of Object.keys(_thunderCounts)) {
          const bare = n.toLowerCase();
          if (!ownedSet.has(bare)) contactSet.add(bare);
        }

        return {
          contacts: [...contactSet].sort(),
          owned: [...ownedSet].sort(),
        };
      };
      const _showAtDropdown = (filter: string) => {
        _dismissAtDropdown();
        const { contacts, owned } = _getAtCandidates();
        const f = filter.toLowerCase();
        const filteredContacts = contacts.filter(n => n.startsWith(f)).slice(0, 6);
        const filteredOwned = owned.filter(n => n.startsWith(f)).slice(0, 4);
        if (!filteredContacts.length && !filteredOwned.length) return;
        _atDropdown = document.createElement('div');
        _atDropdown.className = 'ski-idle-at-dropdown';
        _atSelectedIdx = 0;

        const leftHtml = filteredContacts.map(n =>
          `<div class="ski-idle-at-option ski-idle-at-option--contact" data-name="${n}">@${n}</div>`
        ).join('');
        const rightHtml = filteredOwned.map(n =>
          `<div class="ski-idle-at-option ski-idle-at-option--owned" data-name="${n}">@${n}</div>`
        ).join('');

        _atDropdown.innerHTML = `<div class="ski-idle-at-cols">`
          + `<div class="ski-idle-at-col ski-idle-at-col--left">${leftHtml || '<div class="ski-idle-at-empty">no contacts</div>'}</div>`
          + `<div class="ski-idle-at-col ski-idle-at-col--right">${rightHtml || '<div class="ski-idle-at-empty">no names</div>'}</div>`
          + `</div>`;

        // Mark first option active
        const allOpts = _atDropdown.querySelectorAll('.ski-idle-at-option');
        if (allOpts[0]) allOpts[0].classList.add('ski-idle-at-option--active');

        _atDropdown.querySelectorAll('.ski-idle-at-option').forEach(el => {
          el.addEventListener('mousedown', (ev) => {
            ev.preventDefault();
            _insertAtName((el as HTMLElement).dataset.name || '');
          });
        });
        const thunderRow = _idleOverlay?.querySelector('.ski-idle-thunder-row');
        if (thunderRow) thunderRow.appendChild(_atDropdown);
      };
      const _dismissAtDropdown = () => { _atDropdown?.remove(); _atDropdown = null; };
      const _insertAtName = (name: string) => {
        if (!_idleThunderInput) return;
        const val = _idleThunderInput.value;
        const cursor = _idleThunderInput.selectionStart ?? val.length;
        const before = val.slice(0, cursor);
        const atIdx = before.lastIndexOf('@');
        if (atIdx === -1) return;
        const after = val.slice(cursor);
        _idleThunderInput.value = before.slice(0, atIdx) + '@' + name + ' ' + after;
        _idleThunderInput.selectionStart = _idleThunderInput.selectionEnd = atIdx + name.length + 2;
        _dismissAtDropdown();
        _idleThunderInput.focus();
        // Populate the NS name input with the tagged name
        const idleNsInput = _idleOverlay?.querySelector('#ski-idle-ns') as HTMLInputElement | null;
        if (idleNsInput) { idleNsInput.value = name; nsLabel = name; }
        const mainNsInput = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
        if (mainNsInput) mainNsInput.value = name;
        // Freeze GIF and expand conversation history for tagged name
        _freezeGif();
        _expandIdleConvo(name);
        _renderThunderComposePreview();
      };

      _idleThunderInput?.addEventListener('click', (e) => e.stopPropagation());
      _idleThunderInput?.addEventListener('input', () => {
        const val = _idleThunderInput!.value;
        const cursor = _idleThunderInput!.selectionStart ?? val.length;
        const before = val.slice(0, cursor);
        const atIdx = before.lastIndexOf('@');
        if (atIdx !== -1 && !before.slice(atIdx).includes(' ')) {
          const partial = before.slice(atIdx + 1);
          _showAtDropdown(partial);
        } else {
          _dismissAtDropdown();
        }
        // Sync last completed @tag to NS name input + resolve
        const tags = [...val.matchAll(/@([a-z0-9-]{3,63})/gi)].map(m => m[1].toLowerCase());
        if (tags.length > 0) {
          const latest = tags[tags.length - 1];
          const idleNsInput = _idleOverlay?.querySelector('#ski-idle-ns') as HTMLInputElement | null;
          if (idleNsInput && idleNsInput.value !== latest) {
            idleNsInput.value = latest;
            nsLabel = latest;
            const clearBtn = _idleOverlay?.querySelector('#ski-idle-clear') as HTMLElement | null;
            if (clearBtn) clearBtn.style.display = latest ? '' : 'none';
            nsAvail = null;
            _updateIdleStatus();
            if (latest.length >= 3 && isValidNsLabel(latest)) {
              // Debounce to avoid SuiNS rate limits during @tag typing
              if (_idleDebounce) clearTimeout(_idleDebounce);
              _idleDebounce = setTimeout(() => {
                fetchAndShowNsPrice(latest).then(() => { _updateIdleStatus(); _updateIdleCard(latest); });
              }, NS_LOOKUP_DEBOUNCE_MS);
            }
          }
          const mainNsInput = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
          if (mainNsInput && mainNsInput.value !== latest) mainNsInput.value = latest;
        }
        _renderThunderComposePreview();
      });
      _idleThunderInput?.addEventListener('blur', () => {
        setTimeout(_dismissAtDropdown, 150);
        // Clear input on blur if it only contains @tag(s) and/or whitespace — restore quick buttons
        setTimeout(() => {
          if (!_idleThunderInput) return;
          const v = _idleThunderInput.value.replace(/@\S*/g, '').trim();
          if (!v) { _idleThunderInput.value = ''; _renderThunderComposePreview(); }
        }, 200);
      });
      _idleThunderInput?.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (_atDropdown) {
          const opts = _atDropdown.querySelectorAll('.ski-idle-at-option');
          if (e.key === 'ArrowDown') { e.preventDefault(); _atSelectedIdx = Math.min(_atSelectedIdx + 1, opts.length - 1); opts.forEach((o, i) => o.classList.toggle('ski-idle-at-option--active', i === _atSelectedIdx)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); _atSelectedIdx = Math.max(_atSelectedIdx - 1, 0); opts.forEach((o, i) => o.classList.toggle('ski-idle-at-option--active', i === _atSelectedIdx)); }
          else if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); const sel = opts[_atSelectedIdx] as HTMLElement; if (sel) _insertAtName(sel.dataset.name || ''); else if (e.key === 'Enter') { _thunderComposeStage = 'confirmed'; _thunderComposeConfirmedRaw = _idleThunderInput?.value || ''; _sendIdleThunder(); } return; }
          else if (e.key === 'Escape') { _dismissAtDropdown(); return; }
        }
        // Backspace on @name tag — delete the whole name at once, leave just @
        if (e.key === 'Backspace' && _idleThunderInput) {
          const val = _idleThunderInput.value;
          const pos = _idleThunderInput.selectionStart ?? val.length;
          // Find the @tag the cursor is inside or at the end of
          const before = val.slice(0, pos);
          const tagMatch = before.match(/@([a-z0-9-]{1,63})(\s?)$/i);
          if (tagMatch) {
            e.preventDefault();
            const tagStart = pos - tagMatch[0].length;
            // Delete the name part, keep the @
            _idleThunderInput.value = val.slice(0, tagStart + 1) + val.slice(pos);
            _idleThunderInput.setSelectionRange(tagStart + 1, tagStart + 1);
            return;
          }
        }
        if (e.key === 'Enter') { e.preventDefault(); _thunderComposeStage = 'confirmed'; _thunderComposeConfirmedRaw = _idleThunderInput?.value || ''; _sendIdleThunder(); }
      });
      _idleThunderSend?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const convoEl = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        const hasText = _idleThunderInput?.value.trim();
        const cardName = _idleOverlay?.querySelector('.ski-idle-card-name')?.textContent?.trim().replace(/\.sui$/, '') || '';

        // If there's already text in the input, this click is a send.
        if (hasText) { _sendIdleThunder(); return; }

        // No text → "Open Storm" behavior: ensure the convo is visible and
        // focus the thunder input pre-filled with @name so the user can type
        // immediately. Clicking ⚡ never closes the convo anymore — it always
        // moves toward "ready to compose".
        if (_idleThunderSend?.dataset.questMode) { _sendIdleThunder(); return; }

        if (convoEl && cardName) {
          // Intentional open via the ⚡ quick action — clear any user-closed flag.
          _userClosedStorms.delete(cardName.toLowerCase());
          if (convoEl.hasAttribute('hidden')) {
            _expandIdleConvo(cardName);
            if (convoEl.hasAttribute('hidden')) {
              convoEl.removeAttribute('hidden');
              convoEl.innerHTML = '';
            }
          }
          _idleThunderSend?.classList.add('ski-idle-thunder-send--convo-open');
          // Don't pre-fill the thunder input with an @tag — the convo is
          // open and the implicit recipient is resolved from the visible
          // storm at send time. Just focus so the user can type straight
          // into a clean input.
          if (_idleThunderInput) {
            _idleThunderInput.focus();
            _updateThunderRowActive?.();
            _renderThunderComposePreview?.();
          }
          return;
        }

        _sendIdleThunder();
      });
      // Clean up previous listeners (prevents accumulation on overlay recreate)
      if (_idleOverlayClickFn && _idleOverlay) _idleOverlay.removeEventListener('click', _idleOverlayClickFn);
      if (_idleDocClickFn) document.removeEventListener('click', _idleDocClickFn);
      // Nothing in the overlay dismisses it — only successful action or header button
      // Unfreeze GIF if click lands outside any input
      _idleOverlayClickFn = (e: Event) => {
        e.stopPropagation();
        const t = e.target as HTMLElement;
        if (!t.closest('input') && !t.closest('button') && !t.closest('.ski-idle-at-dropdown')) {
          // Don't unfreeze if thunder input has content
          if (!_idleThunderInputEl?.value) _unfreezeGif();
        }
        // Click outside rumble panel → collapse it + deactivate squid button
        if (!t.closest('#ski-idle-rumble-panel') && !t.closest('#ski-idle-rumble') && !t.closest('.ski-idle-rumble-addrs') && !t.closest('[data-action="rumble"]')) {
          const convo = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
          const panel = _idleOverlay?.querySelector('#ski-idle-rumble-panel') as HTMLElement | null;
          if (panel && convo) {
            convo.setAttribute('hidden', ''); convo.innerHTML = '';
            _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active');
          }
        }
      };
      _idleOverlay.addEventListener('click', _idleOverlayClickFn);
      // Click outside the idle overlay entirely → collapse rumble section
      _idleDocClickFn = (e: Event) => {
        if (!_idleOverlay) return;
        if (_idleOverlay.contains(e.target as Node)) return;
        const convo = _idleOverlay.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        const panel = _idleOverlay.querySelector('#ski-idle-rumble-panel') as HTMLElement | null;
        if (panel && convo) {
          convo.setAttribute('hidden', ''); convo.innerHTML = '';
          _idleOverlay.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active');
        }
      };
      document.addEventListener('click', _idleDocClickFn);
      // Global Enter key → trigger action button from anywhere while overlay is open
      const _idleGlobalEnter = (e: Event) => {
        if (!_idleOverlay) return; // overlay gone — no-op
        const ke = e as KeyboardEvent;
        if (ke.key !== 'Enter') return;
        // Don't hijack Enter from the thunder input (that sends a signal)
        if ((document.activeElement as HTMLElement)?.id === 'ski-idle-thunder') return;
        if (_idleActionBtn && !_idleActionBtn.disabled) {
          e.preventDefault();
          _idleActionBtn.click();
        }
      };
      document.addEventListener('keydown', _idleGlobalEnter);

      // Listen for name acquisition (trade/mint) → refresh overlay to SUIAMI
      const _onNameAcquired = (e: Event) => {
        const name = (e as CustomEvent).detail?.name;
        if (!name) return;
        // Update state
        nsAvail = 'owned';
        nsKioskListing = null;
        nsTradeportListing = null;
        // Full rebuild — colors, shapes, and registration state all change
        setTimeout(() => window.dispatchEvent(new Event('ski:show-idle')), 600);
      };
      window.addEventListener('ski:name-acquired', _onNameAcquired);

      // Primary SuiNS changed — update card + invalidate roster cache
      window.addEventListener('ski:primary-changed', (e) => {
        if (_isStaleIdleMount()) return;
        const name = ((e as CustomEvent).detail?.name ?? '').replace(/\.sui$/, '');
        if (name) {
          _rosterCache = null;
          _cardCacheKey = ''; // force refresh
          _updateIdleCard(name);
          _updateIdleStatus();
        }
      });

      // SUIAMI proof signed (from any path) — update squids button + refresh panel
      window.addEventListener('suiami:signed', (e) => {
        const detail = (e as CustomEvent).detail;
        if (detail?.proof) {
          _suiamiProofToken = detail.proof;
          _suiamiVerifyHtml = `<span class="wk-ns-route wk-suiami-verified">\u2713 ${detail.name || ''}.sui</span>`;
          _cacheSuiamiProof();
          document.querySelectorAll('.ski-idle-addr-suiami').forEach(btn => {
            btn.className = 'ski-idle-addr-suiami ski-idle-addr-suiami--verified';
            btn.innerHTML = '\u2713 SUIAMI';
            btn.setAttribute('title', 'Click to copy SUIAMI proof');
          });
          // If the squids panel (#ski-idle-addr) is currently open, close and reopen to refresh with new SUIAMI state
          const _addrPanel = _idleOverlay?.querySelector('#ski-idle-addr') as HTMLElement | null;
          if (_addrPanel && !_addrPanel.hasAttribute('hidden')) {
            // Close: hide the panel
            _addrPanel.setAttribute('hidden', '');
            _idleOverlay?.querySelector('.ski-idle-quick-btn--squid')?.classList.remove('ski-idle-quick-btn--active');
            // Reopen after a brief tick so the squid button click re-renders with updated proof state
            setTimeout(() => {
              const _squidBtn = _idleOverlay?.querySelector('[data-action="rumble"]') as HTMLElement | null;
              _squidBtn?.click();
            }, 100);
          }
        }
      });

      // Balance or owned domains updated — refresh card with new data
      // Ownership changed (e.g. purchased name now in roster)
      window.addEventListener('ski:ownership-changed', () => {
        if (_isStaleIdleMount()) return;
        _updateIdleStatus();
        _cardCacheKey = '';
        const cardName = app.suinsName?.replace(/\.sui$/, '') || nsLabel || '';
        if (cardName) _updateIdleCard(cardName);
      });

      window.addEventListener('ski:balance-updated', () => {
        if (_isStaleIdleMount()) return;
        _cardCacheKey = ''; // invalidate so it re-renders with new balance
        // Use current card name (not primary) to avoid overwriting resolved card
        const cardName = _cardCurrentName || app.suinsName?.replace(/\.sui$/, '') || '';
        if (cardName) _updateIdleCard(cardName);
      });

      _updateIdleThunderBadge();

      // Restore squids panel if it was open
      try {
        if (sessionStorage.getItem('ski:idle-squids') === '1') {
          setTimeout(() => {
            (_idleOverlay?.querySelector('[data-action="rumble"]') as HTMLElement)?.click();
          }, 300);
        }
      } catch {}

      // Never resurrect a stale third-party name (e.g. from a prior session or
      // another wallet) onto the idle card by default. Start clean so unnamed
      // wallets see the clickable "Set name.sui → .onsui.eth" CTA and named
      // wallets see their own primary name.
      _lastNftCardDomain = '';
      _activeStormCounterparty = '';
      _activeStormCounterpartyAddr = '';
      try {
        sessionStorage.removeItem('ski:nft-card-domain');
        sessionStorage.removeItem('ski:idle-convo');
        localStorage.removeItem('ski:idle-convo');
      } catch {}

      // Close the SKI menu so it doesn't show behind the overlay
      if (app.skiMenuOpen) {
        app.skiMenuOpen = false;
        try { localStorage.setItem('ski:lift', '0'); } catch {}
        render();
      }

      // Bind `.passki.eth` Free Claim + Multi-Chain Records Sheet
      {
        const ethSheet = _idleOverlay.querySelector('#ski-passki-eth-sheet') as HTMLElement | null;
        if (ethSheet) {
          ethSheet.querySelector('#ski-eth-sheet-backdrop')?.addEventListener('click', (ev) => { ev.stopPropagation(); _closePasskiEthSheet(); });
          ethSheet.querySelector('#ski-eth-sheet-close')?.addEventListener('click', (ev) => { ev.stopPropagation(); _closePasskiEthSheet(); });
          ethSheet.querySelector('#ski-eth-cancel')?.addEventListener('click', (ev) => { ev.stopPropagation(); _closePasskiEthSheet(); });

          const collectFormRecords = (ownerSui: string) => {
            const ethVal = (ethSheet.querySelector('#ski-eth-rec-eth') as HTMLInputElement | null)?.value.trim() || '';
            const solVal = (ethSheet.querySelector('#ski-eth-rec-sol') as HTMLInputElement | null)?.value.trim() || '';
            const btcVal = (ethSheet.querySelector('#ski-eth-rec-btc') as HTMLInputElement | null)?.value.trim() || '';
            const xVal = ((ethSheet.querySelector('#ski-eth-rec-x') as HTMLInputElement | null)?.value.trim() || '').replace(/^@+/, '');
            const chains: Record<string, string> = { sui: ownerSui.toLowerCase() };
            if (ethVal) {
              chains.eth = ethVal.toLowerCase();
              chains.base = ethVal.toLowerCase();
            }
            if (solVal) chains.sol = solVal;
            if (btcVal) chains.btc = btcVal;
            const texts: Record<string, string> = {};
            if (xVal) texts['com.twitter'] = xVal;
            // A field the owner emptied removes that record (e.g. an address whose dWallet can never sign).
            const had = _claimedPasskiEth?.chains ?? {};
            const clear: string[] = [];
            if (!ethVal) { if (had.eth) clear.push('eth'); if (had.base) clear.push('base'); }
            if (!solVal && had.sol) clear.push('sol');
            if (!btcVal && had.btc) clear.push('btc');
            return { chains, texts, clear };
          };

          ethSheet.querySelector('#ski-eth-x-claim')?.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const ws = getState();
            if (!ws.address) {
              showToast('Connect a Passki first to claim your X .passki.eth subname');
              openModal();
              return;
            }
            const statusEl = ethSheet.querySelector('#ski-eth-status') as HTMLElement | null;
            try {
              const stRes = await fetch('/api/ens/status');
              const st = (await stRes.json()) as { xOAuthConfigured?: boolean };
              if (!st.xOAuthConfigured) {
                if (statusEl) {
                  statusEl.textContent = 'X OAuth client not configured yet — type your @handle below & click Claim Free (works right now with 1 Passki signature!).';
                }
                showToast('Type your handle & click Claim Free (or add X_CLIENT_ID secret for 1-click X OAuth)');
                (ethSheet.querySelector('#ski-eth-label') as HTMLInputElement | null)?.focus();
                return;
              }
            } catch {}
            window.location.href = `/api/x/auth?address=${encodeURIComponent(ws.address)}&parent=passki.eth`;
          });

          const submitSignedEns = async (action: 'claim' | 'update') => {
            const ws = getState();
            if (!ws.address) {
              showToast('Connect a Passki first');
              openModal();
              return;
            }
            const statusEl = ethSheet.querySelector('#ski-eth-status') as HTMLElement | null;
            const labelInp = ethSheet.querySelector('#ski-eth-label') as HTMLInputElement | null;
            const rawLabel = (labelInp?.value || _claimedPasskiEth?.label || '').trim()
              .replace(/^@+/, '')
              .replace(/\.passki\.eth$/i, '')
              .toLowerCase()
              .replace(/_/g, '-')
              .replace(/[^a-z0-9-]/g, '');
            if (rawLabel.length < 3) {
              if (statusEl) statusEl.textContent = 'Enter at least 3 characters (letters, numbers, hyphens).';
              labelInp?.focus();
              return;
            }
            const fullName = `${rawLabel}.passki.eth`;
            const formRecords = collectFormRecords(ws.address);
            const { chains, texts } = formRecords;
            const clear = action === 'update' ? formRecords.clear : [];
            const timestamp = Date.now();
            const msg = _buildClientEnsClaimMsg({
              action,
              fullName,
              ownerSui: ws.address,
              timestamp,
              chains,
              texts,
              clear,
            });
            if (statusEl) statusEl.textContent = `Sign with Passki to ${action === 'claim' ? 'claim' : 'update'} ${fullName}…`;
            try {
              const signed = await signPersonalMessage(new TextEncoder().encode(msg));
              const res = await fetch(action === 'claim' ? '/api/ens/claim' : '/api/ens/records', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  label: rawLabel,
                  parent: 'passki.eth',
                  ownerSui: ws.address,
                  timestamp,
                  signature: signed.signature,
                  chains,
                  texts,
                  clear,
                }),
              });
              const data = (await res.json()) as { ok?: boolean; error?: string; record?: ClaimedPasskiEthRecord };
              if (!res.ok || !data.ok || !data.record) {
                throw new Error(data.error || `HTTP ${res.status}`);
              }
              _claimedPasskiEth = data.record;
              app.passkiEthName = data.record.fullName;
              try { localStorage.setItem(`ski:passki-eth:${ws.address.toLowerCase()}`, data.record.fullName); } catch {}
              renderWidget();
              renderSkiMenu();
              if (statusEl) {
                statusEl.innerHTML = `\u2713 <strong>${esc(data.record.fullName)}</strong> saved ($0 ETH)! <a href="/api/ens/profile/${encodeURIComponent(data.record.label)}" target="_blank" rel="noopener" style="color:#86efac;text-decoration:underline;">View live ENS JSON \u2197</a>`;
              }
              showToast(`\u2713 ${data.record.fullName} ${action === 'claim' ? 'claimed' : 'updated'}!`);
              _cardCacheKey = '';
              _updateIdleCard('');
              void refreshEnsMultiChainBalance(true);
            } catch (err) {
              const m = err instanceof Error ? err.message : String(err);
              if (statusEl) statusEl.textContent = m;
              showToast(m);
            }
          };

          ethSheet.querySelector('#ski-eth-claim-btn')?.addEventListener('click', (ev) => {
            ev.stopPropagation();
            void submitSignedEns('claim');
          });
          ethSheet.querySelector('#ski-eth-save-records')?.addEventListener('click', (ev) => {
            ev.stopPropagation();
            void submitSignedEns(_claimedPasskiEth ? 'update' : 'claim');
          });
        }
      }

      // Check OAuth return query params (?claimed=… or ?x_claim_error=…) and load any existing `.passki.eth` subname
      try {
        const u = new URL(window.location.href);
        const claimParam = u.searchParams.get('claim');
        const claimedParam = u.searchParams.get('claimed');
        const xParam = u.searchParams.get('x');
        const xErrParam = u.searchParams.get('x_claim_error');
        if (claimParam) {
          const cleanClaim = claimParam.trim().replace(/^@+/, '').replace(/\.(passki\.eth|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '');
          if (cleanClaim.length >= 3) {
            setTimeout(() => _openPasskiEthSheet(cleanClaim), 250);
          }
          u.searchParams.delete('claim');
          window.history.replaceState({}, '', u.pathname + u.search + u.hash);
        } else if (claimedParam) {
          showToast(`\u2713 Claimed ${claimedParam}${xParam ? ` (@${xParam})` : ''}!`);
          u.searchParams.delete('claimed');
          u.searchParams.delete('x');
          window.history.replaceState({}, '', u.pathname + u.search + u.hash);
        } else if (xErrParam) {
          showToast(xErrParam === 'oauth_unconfigured'
            ? 'Use Claim Free with Passki signature (X_CLIENT_ID not set yet)'
            : `X claim: ${xErrParam}`);
          u.searchParams.delete('x_claim_error');
          window.history.replaceState({}, '', u.pathname + u.search + u.hash);
        }
      } catch {}

      {
        const onEnsUpdated = (ev: Event) => {
          if (_isStaleIdleMount()) { window.removeEventListener('ski:ens-record-updated', onEnsUpdated); return; }
          const rec = (ev as CustomEvent<{ record?: ClaimedPasskiEthRecord }>).detail?.record;
          if (rec) {
            _claimedPasskiEth = rec;
            app.passkiEthName = rec.fullName;
            const curA = getState().address;
            if (curA) { try { localStorage.setItem(`ski:passki-eth:${curA.toLowerCase()}`, rec.fullName); } catch {} }
            renderWidget();
            renderSkiMenu();
            _cardCacheKey = '';
            _updateIdleCard(nsLabel || '');
          }
        };
        const onOpenClaim = () => {
          if (_isStaleIdleMount()) { window.removeEventListener('ski:open-passki-eth-claim', onOpenClaim); return; }
          _openPasskiEthSheet('');
        };
        window.addEventListener('ski:ens-record-updated', onEnsUpdated);
        window.addEventListener('ski:open-passki-eth-claim', onOpenClaim);

        const initAddr = getState().address;
        if (initAddr && /^0x[0-9a-fA-F]{64}$/.test(initAddr)) {
          fetch(`/api/ens/by-address/${encodeURIComponent(initAddr)}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((j: { records?: ClaimedPasskiEthRecord[] } | null) => {
              if (_isStaleIdleMount()) return;
              // Wallet switched while the lookup was in flight — this result isn't ours.
              if (getState().address !== initAddr) return;
              // Failed lookup (j === null) keeps the current name; a successful one with
              // no record clears a stale name left over from another wallet.
              if (!j) return;
              const rec = j.records?.find((r) => r.parent === 'passki.eth') || j.records?.[0] || null;
              _claimedPasskiEth = rec;
              const next = passkiEthNameAfterLookup(app.passkiEthName, j);
              if (app.passkiEthName !== next) {
                app.passkiEthName = next;
                const key = `ski:passki-eth:${initAddr.toLowerCase()}`;
                try { if (next) localStorage.setItem(key, next); else localStorage.removeItem(key); } catch {}
                renderWidget();
                renderSkiMenu();
              }
              _cardCacheKey = '';
              _updateIdleCard(nsLabel || '');
            })
            .catch(() => {});
        }
      }

      // Render initial idle card: own primary SuiNS name if owned, otherwise clickable Claim .passki.eth CTA
      _cardCacheKey = '';
      _updateIdleCard('');
      _syncIdleNeedsNamePulse();
      // Auto-focus name.sui input when a connected wallet doesn't have a SuiNS name yet
      // (skip auto-popping mobile soft keyboards on coarse pointers; pulsing CTA stays 1-tap away).
      if (getState().address && !app.suinsName && _idleNsInput) {
        const isFinePointer = typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches;
        if (isFinePointer) {
          requestAnimationFrame(() => {
            if (_idleNsInput && document.contains(_idleNsInput) && !_idleNsInput.value) {
              _idleNsInput.focus({ preventScroll: true });
            }
          });
        }
      }

      // Auto-clear the SKI menu name input
      const mainNsInput = document.getElementById('wk-ns-label-input') as HTMLInputElement | null;
      if (mainNsInput) mainNsInput.value = '';

      // Elevate the real SKI menu NS row above the overlay
      const nsSection = document.getElementById('wk-dd-ns-section');
      if (nsSection) nsSection.classList.add('wk-dd-ns-section--elevated');

      try { localStorage.setItem('ski:idle-open', '1'); } catch {}

      // Idle background videos — user-cyclable list. Click the video to swap
      // to the next one; choice is persisted in localStorage. New videos can
      // be added by appending to IDLE_BACKGROUNDS without any other changes.
      // Drop stale caches from previous bundles (silent transcodes) so users
      // don't keep playing an audioless copy after we ship an audio version.
      if ('caches' in self) {
        caches.keys().then(keys => {
          for (const k of keys) {
            if (k.startsWith('ski-media-') && k !== 'ski-media-v3') {
              caches.delete(k).catch(() => {});
            }
          }
        }).catch(() => {});
      }
      const _idleVideo = _idleOverlay.querySelector('video.ski-idle-img') as HTMLVideoElement | null;
      const IDLE_BACKGROUNDS: Array<{ id: string; webm: string; mp4: string; label: string }> = [
        { id: 'basmr',    webm: '/assets/basmr.webm',    mp4: '/assets/basmr.mp4',    label: 'BASMR' },
        { id: 'ski-idle', webm: '/assets/ski-idle.webm', mp4: '/assets/ski-idle.mp4', label: 'SKI Idle' },
      ];
      let _bgLoadGen = 0;
      const _loadIdleBg = async (bg: typeof IDLE_BACKGROUNDS[number]) => {
        if (!_idleVideo) return;
        const gen = ++_bgLoadGen;
        // ski-idle: set data-bg immediately (matches poster).
        // Other backgrounds: defer until canplay so the poster
        // (ski-idle.gif) doesn't show with the wrong CSS layout.
        // Generation counter prevents stale listeners from firing.
        if (bg.id === 'ski-idle') {
          if (_idleOverlay) _idleOverlay.dataset.bg = 'ski-idle';
        } else {
          const _onCanPlay = () => {
            if (gen === _bgLoadGen && _idleOverlay) _idleOverlay.dataset.bg = bg.id;
            _idleVideo.removeEventListener('canplay', _onCanPlay);
          };
          _idleVideo.addEventListener('canplay', _onCanPlay);
        }
        try { localStorage.setItem('ski:idle-bg', bg.id); } catch {}
        if ('caches' in self) {
          try {
            const cache = await caches.open('ski-media-v3');
            const cached = await cache.match(bg.webm);
            if (cached) {
              const blob = await cached.blob();
              if (_idleVideoBlobUrl) URL.revokeObjectURL(_idleVideoBlobUrl);
              _idleVideoBlobUrl = URL.createObjectURL(blob);
              _idleVideo.src = _idleVideoBlobUrl;
              _idleVideo.load();
            } else {
              // First visit for this bg — fall back to direct src and warm the cache.
              _idleVideo.innerHTML = `<source src="${bg.webm}" type="video/webm"><source src="${bg.mp4}" type="video/mp4">`;
              _idleVideo.load();
              try {
                const resp = await fetch(bg.webm);
                if (resp.ok) await cache.put(bg.webm, resp.clone());
              } catch {}
            }
          } catch {
            _idleVideo.innerHTML = `<source src="${bg.webm}" type="video/webm"><source src="${bg.mp4}" type="video/mp4">`;
            _idleVideo.load();
          }
        } else {
          _idleVideo.innerHTML = `<source src="${bg.webm}" type="video/webm"><source src="${bg.mp4}" type="video/mp4">`;
          _idleVideo.load();
        }
      };
      // Resolve current choice from localStorage (default to first entry).
      let _currentBgIdx = 0;
      try {
        const saved = localStorage.getItem('ski:idle-bg');
        if (saved) {
          const idx = IDLE_BACKGROUNDS.findIndex(b => b.id === saved);
          if (idx >= 0) _currentBgIdx = idx;
        }
      } catch {}
      void _loadIdleBg(IDLE_BACKGROUNDS[_currentBgIdx]);

      // ── Audio: muted-by-default (autoplay constraint), unmute on first
      // user gesture, persist preference. Browsers block autoplay-with-sound
      // unconditionally, so the <video> element keeps the `muted` attribute
      // until the user interacts; once unmuted we remember the choice and
      // restore it on subsequent overlay opens.
      // Audio is on by default. Browsers still block unmuted autoplay
      // without a user gesture, so playback starts muted and flips to
      // unmuted on the very first pointerdown/keydown/touchstart anywhere
      // on the page. The only way to persist "off" is to click the mute
      // toggle — that writes '0' to localStorage and subsequent loads
      // honor it.
      let _userPrefersAudio = true;
      try {
        const _saved = localStorage.getItem('ski:idle-bg-audio');
        if (_saved === '0') _userPrefersAudio = false;
      } catch {}
      const _setMuted = (muted: boolean) => {
        if (!_idleVideo) return;
        _idleVideo.muted = muted;
        if (!muted) _idleVideo.volume = 1;
        // Update the toggle's visual state.
        const icon = _idleOverlay?.querySelector('.ski-idle-audio-toggle') as HTMLElement | null;
        if (icon) {
          icon.textContent = muted ? '\u{1F507}' : '\u{1F50A}';
          icon.classList.toggle('ski-idle-audio-toggle--on', !muted);
          icon.title = muted ? 'Unmute \u2192 BASMR' : 'Mute \u2192 SKI';
        }
      };
      const _tryUnmuteOnGesture = () => {
        if (!_userPrefersAudio || !_idleVideo) return;
        _setMuted(false);
        // Some browsers also pause on src reload — kick playback in case.
        _idleVideo.play().catch(() => { /* still gated, will retry on next gesture */ });
      };
      _setMuted(true); // always start muted so autoplay works
      // Optimistic unmute attempt right now — on high-engagement sites
      // (e.g. a previous visit) browsers may allow it with no gesture.
      // play() throws silently if blocked; no harm in trying.
      if (_userPrefersAudio && _idleVideo) {
        requestAnimationFrame(() => {
          if (!_idleVideo) return;
          _idleVideo.muted = false;
          _idleVideo.play().then(() => { _setMuted(false); }).catch(() => {
            // Blocked — re-mute and wait for a gesture.
            _idleVideo!.muted = true;
          });
        });
      }
      // First gesture anywhere on the page lifts the mute. Listening at
      // the document level so any movement or tap unblocks audio — not
      // just clicks inside the overlay. Mousemove is included because
      // most browsers accept a pointer movement inside the document as
      // "user activation" for autoplay purposes.
      const _unmuteEvents = ['pointerdown', 'pointermove', 'mousemove', 'keydown', 'touchstart'] as const;
      const _unmuteOnce = (ev: Event) => {
        void ev;
        if (!_userPrefersAudio || !_idleVideo) return;
        if (!_idleVideo.muted) return; // already unmuted
        _setMuted(false);
        _idleVideo.play().catch(() => { /* still gated, next gesture will try again */ });
      };
      for (const _ev of _unmuteEvents) {
        document.addEventListener(_ev, _unmuteOnce, { passive: true });
      }

      // Unified audio/video toggle — muted = ski-idle, unmuted = BASMR.
      // One button controls both scene and sound.
      const _audioToggle = document.createElement('button');
      _audioToggle.className = 'ski-idle-audio-toggle';
      _audioToggle.type = 'button';
      _audioToggle.title = 'Unmute \u2192 BASMR';
      _audioToggle.textContent = '\u{1F507}';
      _idleOverlay?.appendChild(_audioToggle);

      // Session countdown clock — sits next to the mute button, ticks down
      // from the .SKI sign-in signature's `expiresAt`. Hidden when there's
      // no active session (signed out / visitor mode). Updates once per
      // second so the last hour reads MM:SS in real time, and drops back
      // to days/hours formatting above the one-hour mark.
      const _sessionClock = document.createElement('button');
      _sessionClock.type = 'button';
      _sessionClock.className = 'ski-idle-session-clock ski-idle-session-clock--empty';
      _sessionClock.textContent = '\u{1F991}';
      _sessionClock.title = 'Click to sign a SUIAMI session';
      // Renew the session: one wallet signature → a fresh 30-minute key.
      // The current key stays valid until the new one is signed, so a
      // cancelled prompt never logs the user out early.
      const _renewSession = async () => {
        if (_sessionClock.classList.contains('ski-idle-session-clock--busy')) return;
        _sessionClock.classList.add('ski-idle-session-clock--busy');
        const prevText = _sessionClock.textContent;
        _sessionClock.textContent = '...';
        try {
          const { refreshSealSession, getLastSealRefreshError } = await import('./client/thunder-stack.js');
          const ok = await refreshSealSession();
          if (ok) {
            showToast('Session renewed \u2014 30 minutes');
          } else {
            _sessionClock.textContent = prevText ?? '\u{1F991}';
            showToast(`Session not renewed \u2014 ${getLastSealRefreshError() || 'signature failed'}`);
          }
        } catch {
          _sessionClock.textContent = prevText ?? '\u{1F991}';
          showToast('Session not renewed \u2014 signature failed');
        } finally {
          _sessionClock.classList.remove('ski-idle-session-clock--busy');
          _tickSessionClock();
        }
      };
      _sessionClock.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void _renewSession();
      });
      _idleOverlay?.appendChild(_sessionClock);
      // The "30-minute signature" users see is the Seal session key that
      // gates Thunder/SUIAMI decrypt, minted via wallet-signed personal
      // message and cached at `ski:seal-sk:v4:<addr>` with a fixed 30-min
      // TTL. Expiry = creationTimeMs + ttlMin * 60_000. Only the connected
      // address counts — other cached accounts' sessions don't apply.
      const _readSessionExpiry = (): number => {
        try {
          const addr = getState().address;
          if (!addr) return 0;
          const raw = localStorage.getItem(`ski:seal-sk:v4:${addr.toLowerCase()}`);
          if (!raw) return 0;
          const v = JSON.parse(raw) as { creationTimeMs?: number; ttlMin?: number };
          if (typeof v?.creationTimeMs === 'number' && typeof v?.ttlMin === 'number') {
            return v.creationTimeMs + v.ttlMin * 60_000;
          }
        } catch { /* storage unavailable or malformed */ }
        return 0;
      };
      const _fmtSessionLeft = (ms: number): string => {
        if (ms <= 0) return '0:00';
        const sec = Math.floor(ms / 1000);
        if (sec < 3600) {
          const m = Math.floor(sec / 60);
          const s = sec % 60;
          return `${m}:${String(s).padStart(2, '0')}`;
        }
        const hr = Math.floor(sec / 3600);
        if (hr < 24) return `${hr}h ${Math.floor((sec % 3600) / 60)}m`;
        return `${Math.floor(hr / 24)}d ${hr % 24}h`;
      };
      // One "about to expire" nudge per session key, with a Renew button.
      let _nudgedForExpiry = 0;
      const SESSION_NUDGE_MS = 2 * 60 * 1000;
      const _tickSessionClock = () => {
        if (_sessionClock.classList.contains('ski-idle-session-clock--busy')) return;
        const expiresAt = _readSessionExpiry();
        const ms = expiresAt ? expiresAt - Date.now() : 0;
        // Always keep the bubble visible (ski-clock motif). If no session or
        // expired, show the squid so the element still reads as a clock.
        _sessionClock.hidden = false;
        if (ms > 0) {
          const until = new Date(expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
          _sessionClock.textContent = _fmtSessionLeft(ms);
          _sessionClock.title = `Session active until ${until} \u2014 click to renew for 30 minutes`;
          _sessionClock.classList.remove('ski-idle-session-clock--empty');
          const isWarn = ms < 10 * 60 * 1000;
          _sessionClock.classList.toggle('ski-idle-session-clock--fresh', !isWarn);
          _sessionClock.classList.toggle('ski-idle-session-clock--warn', isWarn);
          _sessionClock.classList.toggle('ski-idle-session-clock--crit', ms < 5 * 60 * 1000);
          if (ms < SESSION_NUDGE_MS && _nudgedForExpiry !== expiresAt && document.visibilityState === 'visible') {
            _nudgedForExpiry = expiresAt;
            showToastWithRetry('Your session expires in under 2 minutes', 'Renew', () => { void _renewSession(); });
          }
        } else {
          _sessionClock.textContent = '\u{1F991}';
          _sessionClock.title = getState().address
            ? 'No active session \u2014 click to sign in for 30 minutes'
            : 'Connect a wallet to start a session';
          _sessionClock.classList.add('ski-idle-session-clock--empty');
          _sessionClock.classList.remove('ski-idle-session-clock--fresh');
          _sessionClock.classList.remove('ski-idle-session-clock--warn');
          _sessionClock.classList.remove('ski-idle-session-clock--crit');
        }
        _sessionClock.setAttribute('aria-label', _sessionClock.title);
      };
      _tickSessionClock();
      setInterval(_tickSessionClock, 1000);
      _audioToggle.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (!_idleVideo) return;
        const goingToUnmuted = _idleVideo.muted;
        if (goingToUnmuted) {
          // Unmute → switch to BASMR
          const basmrIdx = IDLE_BACKGROUNDS.findIndex(b => b.id === 'basmr');
          if (basmrIdx >= 0 && _currentBgIdx !== basmrIdx) {
            _currentBgIdx = basmrIdx;
            void _loadIdleBg(IDLE_BACKGROUNDS[basmrIdx]);
          }
          _setMuted(false);
          _userPrefersAudio = true;
          try { await _idleVideo.play(); } catch {}
        } else {
          // Mute → switch to ski-idle
          const skiIdx = IDLE_BACKGROUNDS.findIndex(b => b.id === 'ski-idle');
          if (skiIdx >= 0 && _currentBgIdx !== skiIdx) {
            _currentBgIdx = skiIdx;
            void _loadIdleBg(IDLE_BACKGROUNDS[skiIdx]);
          }
          _setMuted(true);
          _userPrefersAudio = false;
        }
        try { localStorage.setItem('ski:idle-bg-audio', _userPrefersAudio ? '1' : '0'); } catch {}
      });

      // ─── Storm purge (×) — bulk-clear all messages in the open storm ──
      // First click: arms the purge (all bubbles turn red, button goes
      //   red, 3-second disarm timer starts).
      // Second click (within the window): deletes every visible message
      //   from the DO + prunes the local encrypted cache + closes the
      //   convo. The storm group itself is NOT archived — just its
      //   message history is wiped.
      let _purgeArmedTimer: ReturnType<typeof setTimeout> | null = null;
      const _disarmPurge = () => {
        const _convoElDisarm = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        _convoElDisarm?.classList.remove('ski-idle-thunder-convo--purge-armed');
        _idleStormPurgeBtn?.classList.remove('ski-idle-storm-purge--armed');
        if (_purgeArmedTimer) { clearTimeout(_purgeArmedTimer); _purgeArmedTimer = null; }
      };
      _idleStormPurgeBtn?.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const convoElPurge = _idleOverlay?.querySelector('#ski-idle-thunder-convo') as HTMLElement | null;
        if (!convoElPurge || convoElPurge.hasAttribute('hidden')) return;
        // Transfer bubbles are immutable (on-chain record), excluded
        // from both the armed visual state and the fire step.
        const allBubbles = Array.from(convoElPurge.querySelectorAll<HTMLElement>('.ski-idle-bubble'));
        const deletableBubbles = allBubbles.filter(b => !b.classList.contains('ski-idle-bubble--transfer'));
        const transferBubbles = allBubbles.filter(b => b.classList.contains('ski-idle-bubble--transfer'));
        if (deletableBubbles.length === 0) {
          showToast(transferBubbles.length > 0 ? 'Only transfer records remain — those are immutable' : 'Nothing to purge');
          return;
        }

        // First click — arm.
        if (!_idleStormPurgeBtn.classList.contains('ski-idle-storm-purge--armed')) {
          convoElPurge.classList.add('ski-idle-thunder-convo--purge-armed');
          _idleStormPurgeBtn.classList.add('ski-idle-storm-purge--armed');
          if (_purgeArmedTimer) clearTimeout(_purgeArmedTimer);
          _purgeArmedTimer = setTimeout(_disarmPurge, 3000);
          return;
        }

        // Second click — fire. Delete non-transfer bubbles one by one
        // via the single-delete endpoint so the DO keeps every
        // transfer record intact. (We can't use the bulk /purge-all
        // endpoint here because the DO stores ciphertext and has no
        // way to distinguish transfers from regular thunders.)
        _disarmPurge();
        const _bare = (nsLabel || '').toLowerCase();
        const _myAddrPurge = getState().address || '';
        const _myHexPurge = _myAddrPurge.toLowerCase().replace(/^0x/, '').slice(0, 14);
        const _tgtHexPurge = (nsTargetAddress || '').toLowerCase().replace(/^0x/, '').slice(0, 14);
        if (!_myHexPurge || !_tgtHexPurge) return;
        const _purgeGid = `t-${[_myHexPurge, _tgtHexPurge].sort().join('')}`;
        _idleStormPurgeBtn.disabled = true;
        _idleStormPurgeBtn.textContent = '\u2026';
        let _purgedCount = 0;
        let _failed = 0;
        for (const b of deletableBubbles) {
          const bid = b.dataset.id || '';
          if (!bid) continue;
          try {
            const r = await fetch(`/api/timestream/${encodeURIComponent(_purgeGid)}/delete`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ messageId: bid, senderAddress: _myAddrPurge }),
            });
            if (r.ok) {
              b.remove();
              _purgedCount++;
            } else {
              _failed++;
              console.warn('[thunder] purge-delete rejected:', r.status, bid);
            }
          } catch (e) {
            _failed++;
            console.warn('[thunder] purge-delete threw:', e);
          }
        }
        const _ok = _purgedCount > 0;

        if (_ok) {
          // Prune the local encrypted history cache: keep transfer
          // notes, drop everything else. Mirror the server-side state.
          try {
            const cached = await _loadThunderHist(_purgeGid);
            if (cached) {
              const keepers = cached.filter(m =>
                /^[\u{1F4B8}\u26A1]\s*\$/u.test(m.text)
                || /^@[a-z0-9-]+\s*\u2190\s*[\u{1F4B8}\u26A1]\s*\$/iu.test(m.text)
                || /^[\u{1F4B8}\u26A1].*\$\d+.*\bsent\b/iu.test(m.text));
              if (keepers.length > 0) await _saveThunderHist(_purgeGid, keepers);
              else try { localStorage.removeItem(_THUNDER_HIST_KEY(_purgeGid)); } catch {}
            }
          } catch {}
          // Only close the convo if there are no transfer bubbles
          // sticking around as immutable receipts.
          if (transferBubbles.length === 0) {
            convoElPurge.setAttribute('hidden', '');
            convoElPurge.innerHTML = '';
            _idleThunderSend?.classList.remove('ski-idle-thunder-send--convo-open');
            try { sessionStorage.removeItem('ski:idle-convo'); localStorage.removeItem('ski:idle-convo'); } catch {}
            if (_bare) _userClosedStorms.add(_bare);
          }
          const _kept = transferBubbles.length;
          const _keptMsg = _kept > 0 ? ` — ${_kept} transfer${_kept > 1 ? 's' : ''} preserved` : '';
          const _failedMsg = _failed > 0 ? ` (${_failed} failed)` : '';
          showToast(`\u{1F9F9} Purged ${_purgedCount}${_keptMsg}${_failedMsg}`);
        } else {
          showToast('Purge failed — messages still on DO');
        }
        _idleStormPurgeBtn.disabled = false;
        _idleStormPurgeBtn.textContent = '\u2715';
        _renderThunderComposePreview?.();
      });

      // Auto-resolve pre-filled name on overlay open (e.g. restored from
      // localStorage on refresh). Also auto-open storm so the convo is
      // visible without a click — no signature needed because the Seal
      // session key was warmed on wallet connect.
      if (_idleNsInput?.value && _idleNsInput.value.length >= 3 && isValidNsLabel(_idleNsInput.value)) {
        fetchAndShowNsPrice(_idleNsInput.value).catch(() => {});
        _expandIdleConvo(_idleNsInput.value).catch(() => {});
      }

      // Start the incoming-thunder watcher so storms from tracked
      // partners auto-pop when new inbound messages arrive while
      // the overlay is idle or viewing a different target.
      _startIncomingWatcher();

      // When the wallet connects AFTER the overlay has already
      // mounted (the common hard-refresh race), re-run the auto-open
      // path. The first _expandIdleConvo from the restore block above
      // may have bailed because the wallet address wasn't available
      // yet; this retries once the address lands. Also re-runs the
      // preview so the × purge button visibility and icon state sync
      // with the freshly resolved storm-exists check.
      const _onWalletForOverlay = () => {
        try {
          const _curName = (_idleNsInput?.value || '').toLowerCase();
          if (_curName && _curName.length >= 3 && isValidNsLabel(_curName)) {
            _expandIdleConvo(_curName).catch(() => {});
          }
          _renderThunderComposePreview?.();
        } catch {}
      };
      // `once: true` so the listener auto-removes after the first
      // wallet-connected event following overlay mount. Prevents
      // accumulation across re-mounts without needing manual cleanup.
      window.addEventListener('ski:wallet-connected', _onWalletForOverlay, { once: true });

      // Match header width to overlay width
      requestAnimationFrame(() => {
        if (!_idleOverlay) return;
        const overlayW = _idleOverlay.offsetWidth;
        if (overlayW > 0) {
          const hdr = document.querySelector('.ski-header') as HTMLElement;
          if (hdr) hdr.style.setProperty('--ski-header-w', `${overlayW + 16}px`); // +16 for header padding
        }
      });

  };

  const _resetIdle = () => {
    if (_idleTimer) { clearTimeout(_idleTimer); _idleTimer = null; }
    if (_idleOverlay) return;
    // Never auto-open the idle overlay when not logged in.
    if (!getState().address) return;
    _idleTimer = setTimeout(() => {
      if (!getState().address) return;
      _showIdleOverlay();
    }, IDLE_MS);
  };

  // Listen for manual trigger (Lockin button)
  window.addEventListener('ski:show-idle', () => {
    if (_idleOverlay) { _idleOverlay.remove(); document.getElementById('ski-idle-card')?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active'); document.querySelector<HTMLElement>('.ski-header')?.style.removeProperty('--ski-header-w'); document.getElementById('wk-dd-ns-section')?.classList.remove('wk-dd-ns-section--elevated'); }
    _showIdleOverlay();
  });

  // Start idle timer once connected; kill it on disconnect so overlay never reappears logged out.
  window.addEventListener('ski:wallet-connected', () => {
    _resetIdle();
  });
  window.addEventListener('ski:wallet-disconnected', () => {
    if (_idleTimer) { clearTimeout(_idleTimer); _idleTimer = null; }
    import('./client/thunder.js').then(({ resetThunderClient }) => resetThunderClient()).catch(() => {});
  });

  ['mousemove', 'keydown', 'click', 'touchstart', 'scroll'].forEach(evt => {
    document.addEventListener(evt, _resetIdle, { passive: true });
  });
  // Restore overlay only when actually logged in (never from a stale cached address while logged out).
  if (localStorage.getItem('ski:idle-open') === '1') {
    if (getState().address) {
      _showIdleOverlay();
    } else {
      const _restoreOnConnect = () => {
        window.removeEventListener('ski:wallet-connected', _restoreOnConnect);
        if (!_idleOverlay && getState().address) _showIdleOverlay();
      };
      window.addEventListener('ski:wallet-connected', _restoreOnConnect);
    }
  } else {
    _resetIdle();
  }
}

// ─── Init ────────────────────────────────────────────────────────────

/**
 * Confirm dialog for a send link, or for USDC to a Base address from the Send sheet.
 */
async function confirmSend(intent: import('./client/send-intent.js').SendIntent, from: string): Promise<void> {
  const [{ showSendIntentDialog }, { planTopUp, quoteSuiToBase, sendUsdcSuiToBase, waitForBase }, { signAndConfirm }] = await Promise.all([
    import('./client/send-intent.js'), import('./client/usdc-out.js'), import('./client/sign-once.js'),
  ]);
  await showSendIntentDialog({
    intent,
    from,
    toast: showToast,
    send: async (to, coinType, amount) => {
      const bytes = await buildSendTx(from, to, coinType, amount);
      return (await signAndConfirm(bytes, (b) => signAndExecuteTransaction(b))).digest;
    },
    base: {
      quote: async (amount, to) => {
        const [quote, topUp] = await Promise.all([quoteSuiToBase(amount, to), planTopUp(grpcClient, from, amount)]);
        return { ...quote, topUp };
      },
      send: async (to, q) => (await sendUsdcSuiToBase({
        sender: from, recipient: to, amountMicro: q.amountMicro, shownFeeMicro: q.feeMicro, topUp: q.topUp,
        signAndExecute: (b) => signAndExecuteTransaction(b),
      })).digest,
      wait: (digest) => waitForBase(digest),
    },
  });
}

/**
 * Run a send link stored by ski.ts (?send=<name|0x>&amount=&coin=), if any and
 * if a wallet is connected. Reads and clears the stored link in one step, so it
 * runs at most once even when called from both the connect hook and ski.ts.
 */
export async function runPendingSendIntent(): Promise<void> {
  const ws = getState();
  if (ws.status !== 'connected' || !ws.address) return;
  let raw: string | null = null;
  try { raw = sessionStorage.getItem('ski:send-intent'); sessionStorage.removeItem('ski:send-intent'); } catch {}
  if (!raw) return;
  try {
    const { parseSendIntent } = await import('./client/send-intent.js');
    const intent = parseSendIntent(new URLSearchParams(raw));
    if (!intent) return;
    await confirmSend(intent, ws.address);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Send link failed');
  }
}

export function initUI() {
  // Purge stale keys from previous versions — prevents ghost UI (old cards, thunder badges)
  try {
    localStorage.removeItem('ski:shell');           // v1 shell cache — superseded by ski:shell:v2
    localStorage.removeItem('ski:thunder-card-open');
    localStorage.removeItem('ski:thunder-counts');  // thunder polling disabled (#63)
    // Clear cached addr QR SVGs (had white background, now transparent)
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k?.startsWith('ski:qr:addr:')) keys.push(k); }
    for (const k of keys) localStorage.removeItem(k);
  } catch {}

  bindEvents();


  // Tools panel toggle (Splash + Sign Message)
  const _toolsToggle = document.getElementById('ski-tools-toggle');
  if (_toolsToggle) {
    // Restore collapsed state
    const collapsed = (() => { try { return localStorage.getItem('ski:tools-collapsed') !== '0'; } catch { return true; } })();
    if (collapsed && els.signStage) {
      els.signStage.classList.add('ski-sign--collapsed');
      els.signStage.style.display = 'none';
    }
    _toolsToggle.classList.toggle('ski-tools-toggle--active', !collapsed);
    _toolsToggle.addEventListener('click', () => {
      if (!els.signStage) return;
      const isCollapsed = els.signStage.classList.toggle('ski-sign--collapsed');
      _toolsToggle.classList.toggle('ski-tools-toggle--active', !isCollapsed);
      if (isCollapsed) {
        els.signStage.style.display = 'none';
      } else {
        els.signStage.style.display = '';
      }
      try { localStorage.setItem('ski:tools-collapsed', isCollapsed ? '1' : '0'); } catch {}
    });
  }

  // Subscribe to wallet state changes
  let _lastSubscribedAddr = '';
  let _lastSubscribedStatus = '';
  subscribe((ws: WalletState) => {
    // Only clear hydrating on terminal states
    if (ws.status === 'connected' || ws.status === 'disconnected') _hydrating = false;

    // Skip redundant updates — Phantom re-emits connected state periodically
    const sameState = ws.status === _lastSubscribedStatus && ws.address === _lastSubscribedAddr;
    _lastSubscribedStatus = ws.status ?? '';
    _lastSubscribedAddr = ws.address ?? '';
    if (sameState && ws.status === 'connected') return; // no-op re-emit

    if (ws.status === 'connected' && ws.address) {
      void refreshEnsMultiChainBalance(false);
      // Persist this address under the wallet name so it survives disconnect/switch
      if (ws.walletName) {
        try {
          const key = `ski:wallet-keys:${ws.walletName}`;
          const existing: string[] = JSON.parse(localStorage.getItem(key) || '[]');
          const normalized = normalizeSuiAddress(ws.address);
          if (!existing.includes(normalized)) {
            localStorage.setItem(key, JSON.stringify([...existing, normalized]));
          }
        } catch {}
        // Detect WaaP social provider from account label — only overwrite if detected
        // Never clear a user-set provider (from the picker) on failed auto-detection
        if (/waap/i.test(ws.walletName) && ws.address) {
          const label = ws.account?.label || '';
          const detected = label ? detectWaapProvider(label) : null;
          if (detected) {
            try { localStorage.setItem(`ski:waap-provider:${ws.address}`, detected); } catch {}
          }
        }
      }
      // Always clear first so a previously connected wallet's data never bleeds through
      app.suinsName = '';
      app.passkiEthName = cachedPasskiEthName(ws.address, localStorage);
      app.ikaWalletId = '';
      app.btcAddress = '';
      app.ethAddress = '';
      app.solAddress = '';
      // Restore cached IKA squid status instantly (avoids button width jump)
      try {
        const hasIka = localStorage.getItem(`ski:has-ika:${ws.address}`);
        if (hasIka) app.ikaWalletId = hasIka;
      } catch {}
      // Restore this address's cached SuiNS name instantly (will refresh from network)
      try {
        const cached = localStorage.getItem(`ski:suins:${ws.address}`);
        if (cached) app.suinsName = cached;
      } catch {}
      // Restore cached IKA dWallet addresses instantly
      try {
        const ikaAddrs = localStorage.getItem(`ski:ika-addrs:${ws.address}`);
        if (ikaAddrs) {
          const parsed = JSON.parse(ikaAddrs);
          if (parsed.btc) app.btcAddress = parsed.btc;
          if (parsed.eth) app.ethAddress = parsed.eth;
          if (parsed.sol) app.solAddress = parsed.sol;
        }
      } catch {}

      startPolling();
      refreshPortfolio(true);

      // Dispatch event for other modules (fingerprint, session agent)
      window.dispatchEvent(new CustomEvent('ski:wallet-connected', {
        detail: { address: ws.address, walletName: ws.walletName },
      }));

      // Lapras Lv.10 (#150) auto-populate reverted — the card + NS
      // input are now driven purely by what the user types/searches.
      // The previous behavior of adopting the wallet's primary on
      // new-address connect was clobbering in-progress trades and
      // was a misfeature in practice. Issue reopened for follow-up.

      // Initialize Thunder Timestream client (Seal 2-of-3 + Timestream DO).
      // Immediately warm the Seal session key so the first convo open doesn't
      // stall on a signature round-trip — on refresh this restores from
      // localStorage with zero prompts.
      import('./client/thunder.js').then(({ initThunderClient, warmThunderSession, createStorm, stormExists }) => {
        initThunderClient({
          address: ws.address,
          signPersonalMessage: async (msg: Uint8Array) => signPersonalMessage(msg),
          // SDK paths that call signer.signAndExecuteTransaction
          // (notably sendMessage with attachments) delegate through
          // this passthrough to the connected wallet's standard
          // sign+exec API, so attachments work on every wallet the
          // rest of the app supports.
          signAndExecuteTransaction: async (txOrBytes: unknown) => {
            const r = await signAndExecuteTransaction(txOrBytes as never);
            return { digest: r.digest, effects: r.effects };
          },
        });
        warmThunderSession().catch(() => {});

        // Magneton Lv.10 Thunder Wave (#153) — silently create the
        // user's `thunder-ultron` relay Storm if it doesn't already
        // exist. Once live, every future conversation can piggyback
        // through this one Storm without paying pair-creation gas.
        //
        // Silent: no toast, no modal, no visible creation prompt.
        // Sponsored by ultron for non-WaaP wallets (zero SUI cost).
        // Idempotent: stormExists cache hit short-circuits repeats.
        // Per-session guard: only attempt once per wallet connect.
        const _magnetonSessionKey = `ski:magneton-lv10:${ws.address}`;
        const _magnetonAlreadyTried = (() => {
          try { return sessionStorage.getItem(_magnetonSessionKey) === '1'; } catch { return false; }
        })();
        if (!_magnetonAlreadyTried) {
          try { sessionStorage.setItem(_magnetonSessionKey, '1'); } catch {}
          // Wait a tick so warmThunderSession can establish Seal
          // before we try to create a Storm.
          setTimeout(async () => {
            try {
              const RELAY_UUID = 'thunder-ultron';
              const exists = await stormExists(RELAY_UUID);
              if (exists) return;
              const ULTRON_ADDR = '0xa84cebfde3f0522cd893263d5208a633cd226a1585249b32f02d77438094b3c3';
              const tx = createStorm({
                uuid: RELAY_UUID,
                name: 'ultron relay',
                members: [ws.address, ULTRON_ADDR],
              });
              const _isWaaP = /waap/i.test(getState().walletName || '');
              // Pre-build to bytes (+augment) for the non-WaaP sponsored path;
              // pass the unbuilt Transaction for WaaP per feedback_waap_holy_grail.
              if (!_isWaaP && isSponsorActive()) {
                const bytes = await tx.build({ client: grpcClient as never });
                await signAndExecuteSponsoredTx(bytes);
              } else {
                await signAndExecuteTransaction(tx as never);
              }
              console.log('[magneton] Lv.10 Thunder Wave: thunder-ultron relay Storm created');
            } catch (err) {
              // Silent per-spec — log only. Retry on next wallet-connect.
              console.warn('[magneton] Lv.10 Thunder Wave: storm creation deferred —', err instanceof Error ? err.message : err);
              try { sessionStorage.removeItem(_magnetonSessionKey); } catch {}
            }
          }, 1500);
        }
      }).catch(() => {});

      // Sableye — warm the encrypted private-interaction cache.
      // See issue #145. One Chronicom fetch + local AES-GCM decrypt.
      // The ski:thunder-sent event fires from sendThunder; ui records
      // the counterparty immediately so the roster flips to black
      // diamond on next render.
      import('./client/sableye.js').then(async ({ warmSableye, noteCounterparty, drainXchainLog, hasSableye }) => {
        _sableyeMod = { hasSableye };
        await warmSableye(ws.address).catch(() => {});
        window.addEventListener('ski:thunder-sent', (ev) => {
          const name = ((ev as CustomEvent).detail?.recipientName ?? '') as string;
          if (name) noteCounterparty(name, 'sui');
        });
        // Lv.30 Knock Off — drain the server-side xchain webhook log
        // and map fromAddresses back to SuiNS bare names via the
        // existing reverse-lookup cache. Processed items are dropped
        // from the server log on next warm, so this is at-least-once.
        const pending = drainXchainLog();
        if (pending.length > 0) {
          try {
            const { reverseLookupName } = await import('./client/thunder.js');
            for (const entry of pending) {
              try {
                const name = await reverseLookupName(entry.fromAddress);
                if (name) {
                  const chain = entry.chain === 'sol' || entry.chain === 'eth' || entry.chain === 'btc'
                    ? entry.chain : 'sui';
                  noteCounterparty(name, chain);
                }
              } catch { /* per-entry best-effort */ }
            }
          } catch { /* reverseLookup unavailable */ }
        }
      }).catch(() => {});

      // Send link (?send=…) stored by ski.ts: confirm dialog, then sign.
      runPendingSendIntent();

      // Restore idle overlay if it was open before refresh
      if (!_idleOverlay && localStorage.getItem('ski:idle-open') === '1') {
        window.dispatchEvent(new Event('ski:show-idle'));
      }
    }

    if (ws.status === 'disconnected') {
      stopPolling();
      resetEnsMultiChainBalance();
      // Remove idle overlay so it doesn't float over the closed menu
      if (_idleOverlay) { _idleOverlay.remove(); document.getElementById('ski-idle-card')?.remove(); _idleOverlay = null; document.body.classList.remove('ski-idle-active'); document.querySelector<HTMLElement>('.ski-header')?.style.removeProperty('--ski-header-w'); document.getElementById('wk-dd-ns-section')?.classList.remove('wk-dd-ns-section--elevated'); }
      try { localStorage.setItem('ski:idle-open', '0'); } catch {}
      app.sui = 0;
      app.usd = null;
      app.stableUsd = 0;
      _liveBalancesFor = '';
      app.nsBalance = 0;
      app.suinsName = '';
      app.passkiEthName = '';
      app.ikaWalletId = '';
      app.btcAddress = '';
      app.ethAddress = '';
      app.solAddress = '';
      app.skiMenuOpen = false;
      try { localStorage.setItem('ski:lift', '0'); } catch {}
      app.copied = false;
      // Keep ski:suins-name and ski:session so data persists through disconnect

      window.dispatchEvent(new CustomEvent('ski:wallet-disconnected'));
    }

    render();
  });

  // Re-render when sponsor state changes (badge, ski-sign card, legend)
  subscribeSponsor(() => {
    render();
    const slot = document.getElementById('ski-legend-slot');
    if (slot) {
      const next = buildSplashLegend();
      if (slot.innerHTML !== next) { slot.innerHTML = next; markLegendSelection(); }
    }
    // Refresh active card (sponsor state affects splash toggle display)
    const detailEl = document.getElementById('ski-modal-detail');
    const ws = getState();
    if (detailEl && ws.walletName) {
      const wallet = getSuiWallets().find((w) => w.name === ws.walletName);
      if (wallet) showKeyDetail(wallet, detailEl, ws.address);
    }
  });

  // Delegated: wallet-list row hover → highlight only (no detail update)
  els.modal?.addEventListener('mouseover', (e) => {
    if (!modalOpen) return;
    const btn = (e.target as HTMLElement).closest<HTMLElement>('.wk-dd-item[data-wallet-name]');
    if (!btn) return;
    document.querySelectorAll('.wk-dd-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });

  // Long-press (2200ms) on any row to lock/unlock the detail pane
  let longPressTimer: ReturnType<typeof setTimeout> | null = null;
  let longPressX = 0;
  let longPressY = 0;
  let longPressFired = false; // suppresses the click that fires after pointerup

  els.modal?.addEventListener('pointerdown', (e) => {
    longPressFired = false;

    // Addr cell long-press → open suiscan (distinct from row long-press → lock detail)
    const addrTarget = (e.target as HTMLElement).closest<HTMLElement>('[data-scan-addr]');
    if (addrTarget?.dataset.scanAddr) {
      const addr = addrTarget.dataset.scanAddr;
      longPressX = e.clientX; longPressY = e.clientY;
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        longPressFired = true;
        window.open(`https://suiscan.xyz/mainnet/account/${addr}`, '_blank', 'noopener');
      }, LONG_PRESS_MS);
      return;
    }

    const row = (e.target as HTMLElement).closest<HTMLElement>('.ski-legend-row, .wk-dd-item[data-wallet-name]');
    if (!row) return;
    longPressX = e.clientX; longPressY = e.clientY;
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      longPressFired = true;
      const wName = row.dataset.legendWallet ?? row.dataset.walletName ?? null;
      const wallet = wName ? (getSuiWallets().find((w) => w.name === wName) ?? null) : null;
      const clearLocked = () => {
        document.querySelectorAll<HTMLElement>('.ski-legend-row--locked, .wk-dd-item--locked').forEach((el) => {
          el.classList.remove('ski-legend-row--locked', 'wk-dd-item--locked');
        });
      };
      if (detailLocked && lockedWallet === wallet) {
        detailLocked = false; lockedWallet = null; clearLocked();
      } else {
        detailLocked = true; lockedWallet = wallet; clearLocked();
        row.classList.add(row.classList.contains('wk-dd-item') ? 'wk-dd-item--locked' : 'ski-legend-row--locked');
        if (wallet) {
          const detailEl = document.getElementById('ski-modal-detail');
          if (detailEl) showKeyDetail(wallet, detailEl, getState().address);
        }
      }
    }, LONG_PRESS_MS);
  });

  const cancelLongPress = (e: PointerEvent) => {
    if (!longPressTimer) return;
    if (e.type === 'pointermove') {
      const d = Math.sqrt((e.clientX - longPressX) ** 2 + (e.clientY - longPressY) ** 2);
      if (d < 5) return;
    }
    clearTimeout(longPressTimer); longPressTimer = null;
  };
  els.modal?.addEventListener('pointerup', cancelLongPress as EventListener);
  els.modal?.addEventListener('pointermove', cancelLongPress as EventListener);
  els.modal?.addEventListener('pointercancel', cancelLongPress as EventListener);

  // Delegated: legend row click → connect (skip anchor clicks)
  // Also handles wallet-list row clicks and balance toggle
  els.modal?.addEventListener('click', (e) => {
    if (longPressFired) { longPressFired = false; return; } // long-press consumed this click

    // Provider chip inside the NEW PASSKI picker → pick a social + launch WaaP
    const providerChip = (e.target as HTMLElement).closest<HTMLElement>('[data-waap-provider]');
    if (providerChip) {
      e.preventDefault();
      e.stopPropagation();
      const provider = providerChip.dataset.waapProvider as 'twitter' | 'google' | 'discord' | 'github';
      const walletName = providerChip.dataset.walletName;
      const wallet = walletName ? getSuiWallets().find((w) => w.name === walletName) : null;
      if (!wallet || !provider) return;
      // Cache the pick so next page load constrains WaaP to this provider.
      try { localStorage.setItem('ski:waap-preferred-provider', provider); } catch {}
      // WaaP is now always registered with the full social list, so no
      // reload is needed when switching providers — connect directly and
      // the in-iframe picker shows all 4 buttons. We cache the pick so
      // the UI pre-highlights it next time, but there's no single-button
      // optimization anymore: a single-entry allowedSocials triggers
      // WaaP's server-side auto-redirect which breaks the OAuth chain on
      // Android (x.com↔twitter.com deep-link interception).
      void (async () => {
        closeModal();
        try { await disconnect(); } catch {}
        try {
          for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (k && !k.startsWith('ski:')) localStorage.removeItem(k);
          }
        } catch {}
        try { await connect(wallet, { skipSilent: true }); }
        catch (err) { showToast('Failed to connect: ' + _errMsg(err)); }
      })();
      return;
    }

    // Frictionless New Passki launchpad tiles (WaaP socials/email/phone, external wallets, WalletConnect, Import)
    const npCatBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-cat]');
    if (npCatBtn) {
      e.preventDefault();
      e.stopPropagation();
      const cat = npCatBtn.dataset.newPasskiCat as SigninPadView | undefined;
      const padHost = npCatBtn.closest<HTMLElement>('.ski-detail-qr-col--pad');
      const wName = npCatBtn.dataset.waapWallet || 'WaaP';
      if (padHost && (cat === 'more' || cat === 'wallet')) {
        padHost.innerHTML = buildNewPasskiPadHtml(wName, cat);
      }
      return;
    }

    const npBackBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-back]');
    if (npBackBtn) {
      e.preventDefault();
      e.stopPropagation();
      const padHost = npBackBtn.closest<HTMLElement>('.ski-detail-qr-col--pad');
      const wName = npBackBtn.dataset.waapWallet || 'WaaP';
      if (padHost) padHost.innerHTML = buildNewPasskiPadHtml(wName);
      return;
    }

    const npWaapTile = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-waap]');
    if (npWaapTile) {
      e.preventDefault();
      e.stopPropagation();
      recordSigninChoice(npWaapTile.dataset.newPasskiWaap || '');
      const rawMethod = npWaapTile.dataset.newPasskiWaap || '';
      const wName = npWaapTile.dataset.waapWallet || 'WaaP';
      const wallet = getSuiWallets().find((w) => w.name === wName || /waap/i.test(w.name));
      if (!wallet) { showToast('WaaP still loading — try again'); return; }
      const method = (
        rawMethod === 'twitter' ||
        rawMethod === 'google' ||
        rawMethod === 'discord' ||
        rawMethod === 'github' ||
        rawMethod === 'email' ||
        rawMethod === 'phone'
      ) ? rawMethod : 'all';
      void (async () => {
        _waapReturnTarget = { createWaap: true };
        closeModal();
        const prevWs = getState();
        const wasWaapConnected = Boolean(prevWs.status === 'connected' && /waap/i.test(prevWs.walletName));
        if (prevWs.status === 'connected') {
          try { await disconnect(); } catch {}
        }
        const { logoutWaaPSession, configureWaaPLoginMethod, purgeWaaPState, registerWaaP } = await import('./waap.js');
        // Only issue SILK_METHOD.logout if WaaP actually had a live session; firing
        // an unnecessary logout right before Email/Phone OTP causes 409 DEVICE_SESSION_CONFLICT.
        await logoutWaaPSession(wasWaapConnected);
        // Lock WaaP to ONLY the chosen method so the user cannot pick a different one
        // and we only record the provider tag when that lock succeeded.
        const { locked, tag } = await configureWaaPLoginMethod(method);
        const attemptConnect = async (targetWallet: Wallet) => {
          await connect(targetWallet, { skipSilent: true });
        };
        try {
          await attemptConnect(wallet);
          _waapReturnTarget = null;
          const nextState = getState();
          if (nextState.status === 'connected' && nextState.address && /waap/i.test(nextState.walletName)) {
            // Preserve the account in WaaP's known-key list so it displays accurately on the login screen.
            try {
              const key = `ski:wallet-keys:${wallet.name}`;
              const prev: string[] = JSON.parse(localStorage.getItem(key) || '[]');
              if (!prev.includes(nextState.address)) {
                localStorage.setItem(key, JSON.stringify([...prev, nextState.address]));
              }
            } catch {}
            if (locked && tag) {
              storeWaapProvider(nextState.address, tag);
            }
            render();
          }
        } catch (err) {
          const msg = _errMsg(err);
          if (/DEVICE_SESSION_CONFLICT|INVALID_DEVICE_SESSION|\b409\b/i.test(msg)) {
            // Auto-recover from stale WaaP device session conflict with a clean iframe re-init.
            showToast('Refreshing WaaP session…');
            try {
              await purgeWaaPState();
              await registerWaaP();
              const freshWaap = getSuiWallets().find((w) => /waap/i.test(w.name));
              if (freshWaap) {
                const retryCfg = await configureWaaPLoginMethod(method);
                await attemptConnect(freshWaap);
                _waapReturnTarget = null;
                const retryState = getState();
                if (retryState.status === 'connected' && retryState.address && retryCfg.locked && retryCfg.tag) {
                  storeWaapProvider(retryState.address, retryCfg.tag);
                }
                render();
                return;
              }
            } catch (retryErr) {
              restoreModalAfterWaapDismiss();
              if (!isWaapCancelError(retryErr)) showToast('Failed to connect: ' + _errMsg(retryErr));
              return;
            }
          }
          restoreModalAfterWaapDismiss();
          if (!isWaapCancelError(err)) showToast('Failed to connect: ' + msg);
        } finally {
          // Restore the full WaaP picker for future generic LOCKIN flows.
          void configureWaaPLoginMethod('all');
        }
      })();
      return;
    }

    const npBraveInput = (e.target as HTMLElement).closest<HTMLInputElement>('#ski-np-brave-label');
    if (npBraveInput) {
      e.stopPropagation();
      return;
    }

    const npBraveTile = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-brave]');
    if (npBraveTile) {
      e.preventDefault();
      e.stopPropagation();
      recordSigninChoice('passkey');
      const padHost = npBraveTile.closest<HTMLElement>('.ski-detail-qr-col--pad');
      const wName = npBraveTile.dataset.waapWallet || 'WaaP';
      const suggested = nextStormPasskeyName();
      if (padHost) {
        padHost.innerHTML = `<div class="ski-new-passki-pad ski-np-subpanel">
          <div class="ski-np-subhead">
            <button type="button" class="ski-np-back" data-new-passki-back="true" data-waap-wallet="${esc(wName)}" aria-label="Back">&larr;</button>
            <span>Passkey · Brave</span>
            <span class="ski-np-subbadge">PQ ML-DSA-65</span>
          </div>
          <input type="text" class="ski-np-name-input" id="ski-np-brave-label" value="${esc(suggested)}" placeholder="Passkey name…" maxlength="48" spellcheck="false" autocomplete="off" aria-label="Passkey name">
          <div class="ski-np-row ski-np-row--brave">
            <button type="button" class="ski-np-action ski-np-action--primary" data-new-passki-brave-create="true">New Passkey</button>
            <button type="button" class="ski-np-action" data-new-passki-brave-recover="true">Existing</button>
            <a class="ski-np-action" href="/brave-pay" rel="noopener">Pay &#8599;</a>
          </div>
        </div>`;
        const inp = padHost.querySelector<HTMLInputElement>('#ski-np-brave-label');
        inp?.addEventListener('keydown', (ke) => {
          ke.stopPropagation();
          if (ke.key === 'Enter') {
            ke.preventDefault();
            padHost.querySelector<HTMLButtonElement>('[data-new-passki-brave-create]')?.click();
          }
        });
      }
      return;
    }

    const npBraveCreate = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-brave-create]');
    if (npBraveCreate) {
      e.preventDefault();
      e.stopPropagation();
      const labelInput = document.getElementById('ski-np-brave-label') as HTMLInputElement | null;
      const customLabel = labelInput?.value || '';
      void (async () => {
        try {
          const { createBravePasskeyAccount } = await import('./brave-passkey.js');
          const { wallet, address, scheme, label } = await createBravePasskeyAccount(customLabel);
          showToast(scheme === 'MLDSA65' ? `Created ${label} (PQ ML-DSA-65)` : `Created ${label} (SIP-9)`);
          await lockInWallet(wallet, address);
        } catch (err) {
          showToast('Passkey failed: ' + _errMsg(err));
        }
      })();
      return;
    }

    const npBraveRecover = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-brave-recover]');
    if (npBraveRecover) {
      e.preventDefault();
      e.stopPropagation();
      void (async () => {
        try {
          showToast('Verify passkey to recover PQ ML-DSA-65 Sui address…');
          const { recoverBravePasskeyAccount } = await import('./brave-passkey.js');
          const { wallet, address, scheme } = await recoverBravePasskeyAccount();
          showToast(scheme === 'MLDSA65' ? 'Recovered PQ ML-DSA-65 Sui passkey!' : 'Recovered SIP-9 Sui passkey!');
          await lockInWallet(wallet, address);
        } catch (err) {
          showToast('Passkey recovery failed: ' + _errMsg(err));
        }
      })();
      return;
    }

    const npExtTile = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-ext]');
    if (npExtTile) {
      e.preventDefault();
      e.stopPropagation();
      recordSigninChoice('wallet');
      const extName = npExtTile.dataset.newPasskiExt || '';
      const extWallet = getSuiWallets().find((w) => w.name === extName);
      if (extWallet) void lockInWallet(extWallet, '');
      return;
    }

    const npOpenUrlTile = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-open-url]');
    if (npOpenUrlTile) {
      e.preventDefault();
      e.stopPropagation();
      recordSigninChoice('wallet');
      const url = npOpenUrlTile.dataset.newPasskiOpenUrl || '';
      if (url) {
        if (npOpenUrlTile.dataset.openMobile === '1') {
          window.location.href = url;
        } else {
          window.open(url, '_blank', 'noopener');
        }
      }
      return;
    }

    const npKeyInput = (e.target as HTMLElement).closest<HTMLElement>('#ski-np-import-secret, #ski-np-import-pq, .ski-np-pq-toggle');
    if (npKeyInput) {
      e.stopPropagation();
      return;
    }

    const npImportTile = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-import]');
    if (npImportTile) {
      e.preventDefault();
      e.stopPropagation();
      recordSigninChoice('import');
      const padHost = npImportTile.closest<HTMLElement>('.ski-detail-header--create-waap')?.querySelector<HTMLElement>('.ski-detail-qr-col--pad')
        ?? npImportTile.closest<HTMLElement>('.ski-detail-qr-col--pad');
      const wName = npImportTile.dataset.waapWallet || 'WaaP';
      if (padHost) {
        padHost.innerHTML = `<div class="ski-new-passki-pad ski-np-subpanel">
          <div class="ski-np-subhead">
            <button type="button" class="ski-np-back" data-new-passki-back="true" data-waap-wallet="${esc(wName)}" aria-label="Back">&larr;</button>
            <span>Import Key / Seed</span>
            <label class="ski-np-pq-toggle" style="margin-left:auto;"><input type="checkbox" id="ski-np-import-pq"><span>PQ ML-DSA-65</span></label>
          </div>
          <input type="password" class="ski-np-name-input" id="ski-np-import-secret" placeholder="Paste suiprivkey1… or 12/24-word seed phrase" spellcheck="false" autocomplete="off" aria-label="Private key or seed phrase">
          <div class="ski-np-row">
            <button type="button" class="ski-np-action ski-np-action--primary" data-new-passki-import-go="true">Load Locally (Memory Only)</button>
            <button type="button" class="ski-np-action" data-new-passki-waap="import" data-waap-wallet="${esc(wName)}">WaaP</button>
          </div>
        </div>`;
        const inp = padHost.querySelector<HTMLInputElement>('#ski-np-import-secret');
        inp?.addEventListener('keydown', (ke) => {
          ke.stopPropagation();
          if (ke.key === 'Enter') {
            ke.preventDefault();
            padHost.querySelector<HTMLButtonElement>('[data-new-passki-import-go]')?.click();
          }
        });
      }
      return;
    }

    const npImportGo = (e.target as HTMLElement).closest<HTMLElement>('[data-new-passki-import-go]');
    if (npImportGo) {
      e.preventDefault();
      e.stopPropagation();
      const inp = document.getElementById('ski-np-import-secret') as HTMLInputElement | null;
      const pqBox = document.getElementById('ski-np-import-pq') as HTMLInputElement | null;
      const secret = inp?.value || '';
      const preferPQ = Boolean(pqBox?.checked);
      if (inp) inp.value = '';
      void (async () => {
        try {
          const { importEphemeralSuiKey } = await import('./brave-passkey.js');
          const { wallet, address, scheme } = await importEphemeralSuiKey(secret, preferPQ);
          showToast(`Loaded ${scheme} key locally (memory only)`);
          await lockInWallet(wallet, address);
        } catch (err) {
          showToast('Import failed: ' + _errMsg(err));
        }
      })();
      return;
    }

    const npCopySecret = (e.target as HTMLElement).closest<HTMLElement>('[data-copy-secret]');
    if (npCopySecret) {
      e.preventDefault();
      e.stopPropagation();
      const val = npCopySecret.dataset.copySecret || '';
      if (val) {
        navigator.clipboard.writeText(val).then(() => {
          showToast('Copied to clipboard — store safely offline');
        }).catch(() => showToast('Copy blocked by browser'));
      }
      return;
    }

    // Detail pane keyed header click → connect wallet + lock-in (BEFORE anchor check
    // so clicks on the address link inside the header trigger connection, not Suiscan)
    const clickedDetailHeader = (e.target as HTMLElement).closest<HTMLElement>('.ski-detail-header--keyed');
    const detailPane = document.getElementById('ski-modal-detail');
    if (clickedDetailHeader && detailPane?.contains(clickedDetailHeader)) {
      e.preventDefault(); // prevent anchor navigation inside header
      // Use lockedWallet if available, otherwise read wallet name from the detail header
      const wallet = lockedWallet
        ?? (() => {
          const wName = clickedDetailHeader.dataset.detailWallet;
          return wName ? getSuiWallets().find((w) => w.name === wName) ?? null : null;
        })();
      if (wallet) {
        // "+ new WaaP" detail pane → swap content for provider picker.
        // Picker only opens when the user clicks the provider-logo element
        // (data-waap-open-picker). Clicking elsewhere on the header connects
        // directly using the cached preferred provider (or falls through to
        // the picker if none is set yet).
        // New Passki: always a fresh WaaP sign-in. Don't reuse the current
        // WaaP session or the saved provider; WaaP shows its own picker so
        // the user decides how to log in.
        // New Passki card is a non-clickable launchpad container — users pick an
        // explicit tile (Socials, Manual/Passkey/Brave, Wallets, or Import Key)
        // instead of triggering a generic WaaP popup on empty-space taps.
        if (clickedDetailHeader.dataset.detailCreateWaap) {
          return;
        }
        if (/waap/i.test(wallet.name)) void tryWaapProofConnect(wallet, activeDetailAddr || undefined);
        else {
          // Connect only — lockin deferred to first Thunder send/decrypt
          void selectWallet(wallet);
        }
      }
      return;
    }

    if ((e.target as HTMLElement).closest('a')) return;

    // Copy-on-click for address cells — short click copies, long-press opens suiscan
    const addrSpan = (e.target as HTMLElement).closest<HTMLElement>('[data-copy-addr]');
    if (addrSpan?.dataset.copyAddr) {
      const addr = addrSpan.dataset.copyAddr;
      navigator.clipboard.writeText(addr).catch(() => {});
      const orig = addrSpan.textContent || '';
      addrSpan.textContent = 'Copied';
      addrSpan.classList.add('ski-legend-addr--copied');
      setTimeout(() => { addrSpan.textContent = orig; addrSpan.classList.remove('ski-legend-addr--copied'); }, 1500);
      return;
    }

    // Balance cycler toggle: switch between SUI-primary and USD-primary
    if ((e.target as HTMLElement).closest('#ski-detail-balance-cycler')) {
      balView = balView === 'sui' ? 'usd' : 'sui';
      try { localStorage.setItem('ski:bal-pref', balView); } catch {}
      syncBalanceDisplays();
      return;
    }

    // Group toggle: arrow, area left of arrow, or first row's shape — all toggle the group
    const _toggleTarget = e.target as HTMLElement;
    const arrowBtn = _toggleTarget.closest<HTMLElement>('.ski-legend-group-arrow');
    const headEl = _toggleTarget.closest<HTMLElement>('.ski-legend-group-head');
    // Click on shape of the head row (first shape in group)
    const headShape = headEl && _toggleTarget.closest<HTMLElement>('.ski-legend-shape');
    // Click landed on the head element itself to the left of child content (padding area)
    const isHeadPadding = headEl && _toggleTarget === headEl;
    if (arrowBtn || headShape || isHeadPadding) {
      const group = (arrowBtn || headEl)?.closest('.ski-legend-group');
      if (group) {
        const open = group.classList.toggle('ski-legend-group--open');
        const key = (group as HTMLElement).dataset.legendGroup;
        if (key) try { localStorage.setItem(`ski:legend-open:${key}`, open ? '1' : '0'); } catch {}
      }
      // The arrow only expands/collapses; it doesn't change the selection.
      if (arrowBtn) return;
      // Also activate the head row as the active wallet
      const headRow = (arrowBtn || headEl)?.closest('.ski-legend-group-head')?.querySelector<HTMLElement>('.ski-legend-row');
      if (headRow) {
        const idx = parseInt(headRow.dataset.legendIdx || '-1', 10);
        if (idx >= 0) activateLegendRow(idx);
      }
      return;
    }

    // "Create WaaP" row click → just activate it in the detail selector (don't open OAuth yet)
    const createWaapRow = (e.target as HTMLElement).closest<HTMLElement>('[data-legend-create-waap]');
    if (createWaapRow) {
      const idx = parseInt(createWaapRow.dataset.legendIdx || '-1', 10);
      if (idx >= 0) activateLegendRow(idx);
      return;
    }

    // Legend row click → show detail pane; if no keys stored, connect directly
    const legendRow = (e.target as HTMLElement).closest<HTMLElement>('.ski-legend-row');
    if (legendRow) {
      const idx = parseInt(legendRow.dataset.legendIdx || '-1', 10);
      if (idx >= 0) activateLegendRow(idx);
      return;
    }
    // Wallet-list row click → show wallet in detail pane (active card)
    const listBtn = (e.target as HTMLElement).closest<HTMLElement>('.wk-dd-item[data-wallet-name]');
    if (listBtn?.dataset.walletName) {
      const wallet = getSuiWallets().find((w) => w.name === listBtn.dataset.walletName);
      const detailEl = document.getElementById('ski-modal-detail');
      if (wallet && detailEl) showKeyDetail(wallet, detailEl, getState().address);
    }
  });

  // Delegated: keyboard navigation on legend rows
  els.modal?.addEventListener('keydown', (e) => {
    if (!modalOpen) return;
    const allRows = Array.from(document.querySelectorAll<HTMLElement>('.ski-legend-row'));
    // Only include visible (uncollapsed) rows: exclude rows inside a collapsed group body
    const rows = allRows.filter(r => {
      const body = r.closest('.ski-legend-group-body');
      if (!body) return true; // not inside a group body → always visible
      return !!body.closest('.ski-legend-group--open');
    });
    if (!rows.length) return;
    const ke = e as KeyboardEvent;
    // Find current position in visible rows by data-legend-idx
    const curVisIdx = rows.findIndex(r => parseInt(r.dataset.legendIdx || '-1', 10) === activeLegendIdx);
    if (ke.key === 'ArrowDown') {
      e.preventDefault();
      const nextVis = (curVisIdx + 1) % rows.length;
      const nextIdx = parseInt(rows[nextVis]?.dataset.legendIdx || '-1', 10);
      if (nextIdx >= 0) activateLegendRow(nextIdx);
      rows[nextVis]?.focus();
    } else if (ke.key === 'ArrowUp') {
      e.preventDefault();
      const prevVis = (curVisIdx - 1 + rows.length) % rows.length;
      const prevIdx = parseInt(rows[prevVis]?.dataset.legendIdx || '-1', 10);
      if (prevIdx >= 0) activateLegendRow(prevIdx);
      rows[prevVis]?.focus();
    } else if (ke.key === 'Escape') {
      closeModal();
    } else if (ke.key === 'Enter') {
      const row = rows[curVisIdx];
      if (row?.dataset.legendWallet && row.dataset.legendAddr) {
        // Keyed row (has address) — connect directly
        const wallet = getSuiWallets().find((w) => w.name === row.dataset.legendWallet);
        if (wallet) {
          if (/waap/i.test(wallet.name)) void tryWaapProofConnect(wallet, row.dataset.legendAddr);
          else selectWallet(wallet);
        }
      } else if (row?.dataset.legendWallet) {
        // Green circle / no-address row — simulate detail header click to open wallet provider
        const header = document.querySelector<HTMLElement>('.ski-detail-header--keyed');
        header?.click();
      }
    }
  });

  // Patch legend when wallets change — debounced to avoid flash as accounts trickle in.
  // Never does a full renderModal() — only patches the legend slot in-place to avoid flash.
  let _walletChangeTimer: ReturnType<typeof setTimeout> | null = null;
  onWalletsChanged(() => {
    if (_walletChangeTimer) clearTimeout(_walletChangeTimer);
    _walletChangeTimer = setTimeout(() => {
      _walletChangeTimer = null;
      if (modalOpen) {
        const slot = document.getElementById('ski-legend-slot');
        if (slot) {
          const next = buildSplashLegend();
          if (slot.innerHTML !== next) { slot.innerHTML = next; markLegendSelection(); }
        }
        const detailEl = document.getElementById('ski-modal-detail');
        const ws = getState();
        if (detailEl && ws.walletName) {
          const wallets = getSuiWallets();
          const wallet = wallets.find((w) => w.name === ws.walletName);
          if (wallet) showKeyDetail(wallet, detailEl, ws.address);
        }
      }
    }, 500);
  });

  // Pre-populate wallet state from localStorage for instant first render.
  // This lets the button show the connected state before autoReconnect() completes.
  const preloaded = preloadStoredWallet();
  if (preloaded) {
    _hydrating = true;
    try {
      const cachedName = localStorage.getItem(`ski:suins:${preloaded.address}`);
      if (cachedName) app.suinsName = cachedName;
    } catch {}
    try {
      const raw = localStorage.getItem(`ski:balances:${preloaded.address}`);
      // Skip stale cached balances if a mutation (swap/consolidation) happened recently
      const recentMutation = _lastMutationMs > 0 && Date.now() - _lastMutationMs < 30_000;
      if (raw && !recentMutation) {
        const b = JSON.parse(raw) as { sui?: number; stableUsd?: number; usd?: number | null; t?: number; ns?: number; nsBalance?: number };
        if (typeof b.sui === 'number') app.sui = b.sui;
        if (typeof b.stableUsd === 'number') app.stableUsd = b.stableUsd;
        if (b.usd !== undefined) app.usd = b.usd;
        // Don't load cached walletCoins — chips only show live data
        appBalanceFetched = true;
        // Purge legacy ns/nsBalance fields from cache
        if ('ns' in b || 'nsBalance' in b) {
          try { localStorage.setItem(`ski:balances:${preloaded.address}`, JSON.stringify({ sui: b.sui, stableUsd: b.stableUsd, usd: b.usd, t: b.t })); } catch {}
        }
      }
    } catch {}
  } else {
    // Fallback: suppress disconnected flash for dapp-kit wallets
    try {
      if (localStorage.getItem('mysten-dapp-kit:selected-wallet-and-address')) {
        _hydrating = true;
      }
    } catch {}
  }

  // Initial render — already shows connected state if preloaded
  render();

  // Restore modal if it was open before refresh
  if (modalOpen) {
    els.widget?.classList.add('ski-modal-active');
    renderModal();
  }

  // Auto-reconnect to last wallet (fills in real wallet object + icon)
  // Stay in the signed-in view until the restore settles (WaaP can take
  // several seconds to boot), then render the real state.
  autoReconnect().catch(() => false).then(() => {
    if (_hydrating) { _hydrating = false; render(); }
  });

  // Eagerly warm the 5+ char NS price cache so the menu never shows a spinner
  if (ns5CharPriceUsd == null) {
    fetchDomainPriceUsd('splash').then((p) => {
      ns5CharPriceUsd = p;
      // If the menu is already open with a 5+ char label, patch immediately
      if (app.skiMenuOpen && nsLabel.length >= 5 && nsPriceUsd == null) {
        nsPriceUsd = p;
        _patchNsPrice();
      }
    }).catch(() => {});
  }
  // Safety: clear hydrating if the restore never settles
  setTimeout(() => { if (_hydrating) { _hydrating = false; render(); } }, 35000);
}

// ── One-off cleanup utility (console) ─────────────────────────────────
// Usage: skiCleanupCaps(['0x3710...8491', '0x7b39...beee'])
(window as any).skiCleanupCaps = async (capIds: string[]) => {
  const { burnDWalletCaps } = await import('./client/ika.js');
  const wallet = await import('./wallet.js');
  const ws = getState();
  if (!ws.address) { console.error('Not connected'); return; }
  console.log('[cleanup] Burning caps:', capIds);
  const digest = await burnDWalletCaps(ws.address, capIds, {
    signAndExecuteTransaction: (txBytes: Uint8Array) => wallet.signAndExecuteTransaction(txBytes),
  });
  console.log('[cleanup] Done! Digest:', digest);
  return digest;
};
