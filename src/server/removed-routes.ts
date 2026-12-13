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
];
