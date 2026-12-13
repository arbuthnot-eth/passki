// Shared by scripts/check-no-private-keys.mjs (build gate) and src/server/no-raw-keys.test.ts.
// A raw signing key on the Worker is forbidden whatever it is called: *_PRIVATE_KEY, *_SPONSOR_KEY, *_SIGNER_KEY, ...

/** Legacy keys being phased out (ultron, Shade keeper, ENS gateway signer). Never add to this list. */
export const LEGACY_KEY_NAMES = new Set(['ULTRON_PRIVATE_KEY', 'SHADE_KEEPER_PRIVATE_KEY', 'ENS_SIGNER_PRIVATE_KEY']);

/** Names that hold signing material, in config or as env bindings. API keys (HELIUS_API_KEY) and HMAC secrets don't match. */
export const KEY_NAME = '[A-Z0-9_]*?(?:_PRIVATE_KEY|_KEYPAIR|_SECRET_KEY|_SPONSOR_KEY|_SIGNER_KEY|_SIGNING_KEY|_SEED|_MNEMONIC)';

/**
 * Every mention of a signing-key-shaped name in source text: env.X, (env as any).X, env['X'], const { X } = env, ...
 * Matching the bare name (not just `env.X`) means a cast, a bracket or a destructure cannot slip past the gate.
 */
export function findKeyRefs(text) {
  // Blank out comments (same length, so indexes and line numbers stay right); `://` in URLs is not a comment.
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  text = text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[^:])\/\/[^\n]*/g, (m, pre) => pre + blank(m.slice(pre.length)));
  const re = new RegExp(`(?<![A-Za-z0-9_])(${KEY_NAME})(?![A-Za-z0-9_])`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(text)) !== null) out.push({ name: m[1], index: m.index });
  return out;
}
