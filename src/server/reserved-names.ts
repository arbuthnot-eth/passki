/**
 * Names nobody can take for free under passki.eth / passki.xyz.
 *
 * Brand labels: claims are free and unlimited, so without this anyone could
 * hold `coinbase.passki.eth` + `coinbase@passki.xyz` and phish as the brand.
 * A brand label is NOT inherited from SuiNS either (whoever bought `brave.sui`
 * is not Brave). The brand can still claim it by signing in with its own X
 * account (the X claim uses the verified handle as the label), or the
 * operator can release it by hand.
 */
export const BRAND_RESERVED_LABELS: ReadonlySet<string> = new Set([
  // Browsers / Brave
  'brave', 'brave-software', 'bat', 'basic-attention-token', 'chrome', 'firefox', 'safari',
  // Sui ecosystem
  'sui', 'suins', 'mysten', 'mysten-labs', 'mystenlabs', 'walrus', 'ika', 'deepbook', 'slush', 'suiet',
  // Chains / naming
  'ethereum', 'eth', 'ens', 'ensdomains', 'bitcoin', 'btc', 'solana', 'sol', 'base',
  // Wallets / exchanges / stablecoins
  'coinbase', 'metamask', 'phantom', 'rabby', 'rainbow', 'ledger', 'trezor', 'binance', 'kraken',
  'circle', 'usdc', 'tether', 'usdt', 'uniswap', 'opensea', 'paypal', 'stripe', 'visa', 'mastercard',
  // Big tech / AI
  'google', 'apple', 'microsoft', 'amazon', 'meta', 'facebook', 'instagram', 'twitter', 'github',
  'cloudflare', 'openai', 'chatgpt', 'anthropic', 'claude',
]);

/**
 * Role and phishing-bait labels: never claimable, by anyone. Role mailboxes
 * (RFC 2142) must stay with the domain operator once mail is routed.
 */
export const ROLE_RESERVED_LABELS: ReadonlySet<string> = new Set([
  'postmaster', 'abuse', 'hostmaster', 'webmaster', 'noreply', 'no-reply', 'mailer-daemon',
  'billing', 'official', 'verify', 'verification', 'login', 'signin', 'auth', 'account', 'accounts',
  'wallet', 'help', 'helpdesk', 'staff', 'moderator', 'owner',
]);

export function isBrandReserved(label: string): boolean {
  return BRAND_RESERVED_LABELS.has(label.trim().toLowerCase());
}
