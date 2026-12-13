/**
 * Per-wallet passki.eth name cache helpers.
 *
 * The cached name is keyed by address and must only ever be read for the
 * currently connected address — never via `ski:last-address`, or a previous
 * wallet's name bleeds into the next session.
 */

export interface StringStorage {
  getItem(k: string): string | null;
}

export interface PasskiEthLookupRecord {
  parent?: string;
  fullName?: string;
}

/** Cached passki.eth name for exactly this address ('' if none). */
export function cachedPasskiEthName(
  address: string | null | undefined,
  storage: StringStorage,
): string {
  if (!address) return '';
  try {
    return (
      storage.getItem(`ski:passki-eth:${address}`) ||
      storage.getItem(`ski:passki-eth:${address.toLowerCase()}`) ||
      ''
    );
  } catch {
    return '';
  }
}

/**
 * Name to show after a `/api/ens/by-address/` lookup.
 * `null` result = failed lookup → keep `current`. A successful lookup with no
 * record clears the name.
 */
export function passkiEthNameAfterLookup(
  current: string,
  result: { records?: PasskiEthLookupRecord[] } | null,
): string {
  if (!result) return current;
  const records = result.records ?? [];
  const rec = records.find((r) => r.parent === 'passki.eth') || records[0];
  return rec?.fullName || '';
}
