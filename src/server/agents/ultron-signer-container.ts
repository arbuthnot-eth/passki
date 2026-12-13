import { Container } from '@cloudflare/containers';

// The two env secrets the signer reads (ultron's tx key, and the legacy keeper key its share seed derives from).
const SIGNER_KEYS = ['ULTRON_PRIVATE_KEY', 'SHADE_KEEPER_PRIVATE_KEY'] as const;
type SignerEnv = Partial<Record<(typeof SIGNER_KEYS)[number], string>>;

/**
 * ultron's IKA signer as a Cloudflare Container (4 GiB): the protocol-parameter build peaks near 1 GB,
 * which the 128 MB UltronSigningAgent Durable Object cannot hold. Code: container/ultron-signer/.
 * Only the admin-gated /api/cache/withdraw-sol-ultron route reaches it.
 */
export class UltronSignerContainer extends Container<SignerEnv> {
  defaultPort = 8080;
  sleepAfter = '10m';
  constructor(ctx: DurableObjectState, env: SignerEnv) {
    super(ctx as never, env);
    this.envVars = Object.fromEntries(SIGNER_KEYS.flatMap((k) => (env[k] ? [[k, env[k]!]] : [])));
  }
}
