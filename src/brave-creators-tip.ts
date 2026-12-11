/**
 * Public tip & Brave Pay routing for passki.xyz.
 *
 * `creators.brave.com/c/passki` 404s until a custom Shareable URL slug and
 * payout crypto address are activated in the Brave Creators dashboard
 * (domain verification itself is already live at
 * `/.well-known/brave-rewards-verification.txt`).
 *
 * Until the external Brave Creators custom slug is live, `GET /tip` routes
 * users to `/brave-pay#tip` — a working, CSP-safe tipping & Brave Pay hub
 * supporting 1-click Brave Wallet Base USDC tips, direct Sui/EVM copy, and
 * Brave Browser address-bar Rewards tips — zero 404s.
 */
export const BRAVE_CREATORS_TIP_PATH = '/tip';

export const BRAVE_CREATORS_TIP_SLUG = 'passki';

export const BRAVE_CREATORS_TIP_URL =
  `https://creators.brave.com/c/${BRAVE_CREATORS_TIP_SLUG}`;

/** Live on-site tip destination served by GET /tip (zero 404). */
export const PASSKI_TIP_LANDING_PATH = '/brave-pay#tip';

export const PASSKI_TIP_EVM_ADDRESS =
  '0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d';

export const PASSKI_TIP_SUI_ADDRESS =
  '0x3db42086e9271787046859d60af7933fa7ea70148df37c9fd693195533eabb57';
