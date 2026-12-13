import { test, expect } from 'bun:test';
// IKA signing (protocol params + sign message) runs far past the default CPU budget:
// the sol@ultron withdrawal died with "Durable Object exceeded its CPU time limit".
test('worker CPU limit is raised to the 5-minute maximum for IKA signing', async () => {
  const raw = await Bun.file(new URL('../../wrangler.jsonc', import.meta.url)).text();
  const m = raw.match(/"limits"\s*:\s*\{[^}]*"cpu_ms"\s*:\s*(\d+)/);
  expect(Number(m?.[1] ?? 0)).toBe(300000);
});
