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
Token: 25dcbfab16bc18ac32edf9b2390e8fcd26e4d16613d9b3403c667514735ddcbe
`;
