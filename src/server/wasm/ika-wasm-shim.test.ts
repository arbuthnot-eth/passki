import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// @ika.xyz/sdk 0.6 loads generate_secp_cg_keypair_from_seed_v2 from the
// WASM module. The Worker shim must re-export that binding or DKG/sign
// on the Node-compat path throws after init.
test('IKA Worker shim re-exports the 0.4 WASM v2 class-groups sampler', () => {
  const src = readFileSync(new URL('./ika-wasm-shim.ts', import.meta.url), 'utf8');
  expect(src).toContain('generate_secp_cg_keypair_from_seed_v2: webGlue.generate_secp_cg_keypair_from_seed_v2');
  expect(src).toContain('generate_secp_cg_keypair_from_seed_v2,');
});

test('existing dWallet recovery still uses fromRootSeedKey, not the V2 sampler', () => {
  const src = readFileSync(new URL('../../client/ika.ts', import.meta.url), 'utf8');
  expect(src).toContain('UserShareEncryptionKeys.fromRootSeedKey(');
  expect(src).not.toContain('fromRootSeedKeyV2');
});
