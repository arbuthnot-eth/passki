/**
 * Usage counter: one Workers Analytics Engine data point per thing that happened, so we can
 * tell whether anyone uses Passki. Holds no address, IP, user agent or name label.
 *
 *   blob1 = event   (signin | name_claim | pass_buy | paid_call | pass_call | license)
 *   blob2 = detail  (sign-in method, parent name, model id or license item)
 *   blob3 = rail    (base-x402 | suipay | sui-x402 | '')
 *   double1 = amount in US dollars (0 when free or not paid in USDC)
 *
 * Read it with `node scripts/usage-stats.ts` (Analytics Engine SQL API).
 */

export const USAGE_EVENTS = ['signin', 'name_claim', 'pass_buy', 'paid_call', 'pass_call', 'license'] as const;
export type UsageEvent = typeof USAGE_EVENTS[number];

export interface UsageDataset {
  writeDataPoint(p: { blobs: string[]; doubles: number[]; indexes: string[] }): void;
}

export interface UsageEnv {
  USAGE_STATS?: UsageDataset;
}

const clip = (s: string | undefined) => (s ?? '').slice(0, 64);

/** Record one event. Never throws: counting must not break a request. */
export function recordUsage(
  ds: UsageDataset | undefined,
  event: UsageEvent,
  detail?: string,
  rail?: string,
  usd = 0,
): void {
  if (!ds) return;
  const amount = Number.isFinite(usd) && usd > 0 ? usd : 0;
  try {
    ds.writeDataPoint({ blobs: [event, clip(detail), clip(rail)], doubles: [amount], indexes: [event] });
  } catch { /* stats never fail a request */ }
}

/** USDC base units (6 decimals) to dollars. */
export const usdcMicrosToUsd = (micros: bigint | number | string): number => Number(micros) / 1e6;
