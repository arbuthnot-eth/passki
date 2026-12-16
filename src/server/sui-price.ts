const SOURCES: Array<[url: string, read: (body: any) => unknown]> = [
  ['https://api.coinbase.com/v2/prices/SUI-USD/spot', b => b?.data?.amount],
  ['https://api.coingecko.com/api/v3/simple/price?ids=sui&vs_currencies=usd', b => b?.sui?.usd],
  ['https://coins.llama.fi/prices/current/coingecko:sui', b => b?.coins?.['coingecko:sui']?.price],
];

/** Live SUI price in dollars, or null when no source answers. Never guesses. */
export async function fetchSuiPriceUsd(fetchImpl: typeof fetch = fetch): Promise<number | null> {
  try {
    return await Promise.any(SOURCES.map(async ([url, read]) => {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(4000) });
      const price = Number(read(await res.json()));
      if (!res.ok || !Number.isFinite(price) || price <= 0) throw new Error('no price');
      return price;
    }));
  } catch {
    return null;
  }
}
