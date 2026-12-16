/**
 * Ask the server to bring every expired Thunder escrow home now, instead of waiting for its 10-minute timer.
 * Recall is permissionless after expiry and always refunds the original sender. Never throws.
 */
export async function pokeIouSweeper(): Promise<{ scanned?: number; recalled?: number; failed?: number; error?: string }> {
  try {
    const r = await fetch('/api/iou/sweep', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!r.ok) return { error: `HTTP ${r.status}` };
    return await r.json() as { scanned?: number; recalled?: number; failed?: number };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
