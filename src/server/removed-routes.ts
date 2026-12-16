/** Routes that must never come back (dead-iusd-removed.test.ts + ultron-signing-removed.test.ts enforce it). iUSD mint/burn has been bricked since 2026-04 (TreasuryCap deleted); these paths could only lose user funds. */
export const REMOVED_ROUTES: readonly string[] = [
  '/api/iusd/attest', '/api/iusd/mint', '/api/iusd/mint-deposit', '/api/iusd/swap',
  '/api/cache/yield-rotate', '/api/cache/sweep-fees', '/api/cache/swap-sui-for-deep',
  '/api/cache/create-iusd-pool', '/api/cache/seed-iusd-pool', '/api/cache/seed-iusd-pool-v3',
  '/api/cache/jupiter-swap', '/api/cache/recover-owned-bm', '/api/cache/iusd-sol-mint', '/api/cache/create-iusd-sol-mint',
  '/api/cache/bam-mint-iusd-sol', '/api/cache/bam-mint-v2', '/api/cache/kamino-deposit', '/api/cache/kamino-deposit-usdc',
  '/api/cache/lend', '/api/cache/attest-collateral', '/api/cache/attest-sol-collateral', '/api/cache/force-dispatch-sol',
  '/api/cache/redeem-iusd', '/api/cache/send-iusd', '/api/cache/send-iusd-v2', '/api/cache/realize-yield',
  '/api/cache/zero-dust-record', '/api/cache/ultron-transfer-iusd', '/api/ignite', '/api/cache/acquire-ns',
  // Ultron signed sol@ultron / legacy raw-key Solana moves on the server. Gone: owners sign their own Passki dWallets.
  '/api/cache/withdraw-sol-ultron', '/api/cache/sweep-sol-ultron', '/api/cache/ultron-sol-probe',
  // Ultron-only or unused admin routes: ultron signing for callers, setup, sweeps, rumbles, cache internals.
  '/api/cache/helius-webhook-delete', '/api/cache/helius-webhook-list', '/api/cache/helius-webhook-register', '/api/cache/kamino-positions',
  '/api/cache/migrate', '/api/cache/pre-rumble', '/api/cache/quest-fill', '/api/cache/recover-shared-bm',
  '/api/cache/refund-stranded-ns', '/api/cache/rescan-deposits', '/api/cache/reset-sol-cursor', '/api/cache/rumble-ultron-seed',
  '/api/cache/shade-create', '/api/cache/shade-purge-stale', '/api/cache/shade-reschedule', '/api/cache/squid-stats',
  '/api/cache/state', '/api/cache/ultron-roster', '/api/cache/ultron-split-sui', '/api/cache/unwind-ssui',
  '/api/cache/whelm-ultron-fungibles', '/api/cache/whelm-ultron-objects', '/api/ultron/read-dwallet', '/api/ultron/wasm-spike',
  '/api/cache/refill-sui', '/api/cache/start', '/api/ultron/accept-share', '/api/ultron/sign',
  // iUSD is gone from Passki, and with it the SOL deposits and iUSD-funded Shade orders that only it could pay for.
  '/api/cache/shade-proxy', '/api/cache/shade-cancel', '/api/cache/shade-cancel-stable', '/api/cache/shade-list',
  '/api/cache/deposit-intent', '/api/cache/deposit-status', '/api/sol-webhook', '/api/agility/status/:address',
  // Shade and Quest are dropped. Quest paid out of ultron's own funds with no check that anyone had paid in.
  '/api/cache/initiate', '/api/cache/quest-bounty', '/api/cache/quest-bounties', '/api/cache/rumble',
  '/api/shade/poke/:address', '/api/shade/status/:address', '/api/shade/orders/:address', '/api/shade/schedule/:address',
];
