/**
 * Brave Creators publisher verification for passki.xyz.
 * Kept in sync with public/.well-known/brave-rewards-verification.txt
 * (tests compare the two byte-for-byte). Served by the Worker because
 * wrangler.jsonc run_worker_first includes /.well-known/*.
 */
export const BRAVE_REWARDS_VERIFICATION_PATH =
  '/.well-known/brave-rewards-verification.txt';

export const BRAVE_REWARDS_VERIFICATION_BODY = `This is a Brave Creators publisher verification file.

Domain: passki.xyz
Token: c6d1077a99885a181bf735b5ca10b2c6866c67a89be290eacf8ad504485f34f9
`;
