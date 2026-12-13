/**
 * Sign messages with the user's own IKA dWallet from the browser (2PC-MPC: the user's share is decrypted locally,
 * the IKA network adds its half). Two Sui transactions per batch, both from the user's wallet: one requests a
 * presign per message, one approves and requests every signature. No server and no Passki key involved.
 */
export interface PresignRef { presignId: string; capId: string }
export interface ReadyPresign extends PresignRef { presign: unknown }
export interface DWalletSignBackend {
  /** One Sui tx: request `n` presigns; returns the new presign + cap ids. */
  requestPresigns(n: number): Promise<PresignRef[]>;
  /** Wait for the network to complete them. */
  waitPresigns(refs: PresignRef[]): Promise<ReadyPresign[]>;
  /** One Sui tx: approve + request a signature for each message; returns sign session ids in input order. */
  requestSigns(items: Array<{ message: Uint8Array; presign: ReadyPresign }>): Promise<string[]>;
  /** Wait for each sign session and return the raw signatures (secp256k1: r||s) in input order. */
  waitSignatures(signIds: string[]): Promise<Uint8Array[]>;
  /** Optional: do slow one-time work (e.g. decrypting the user share) now, so requestSigns is quick. */
  prepare?(): Promise<void>;
}

export async function signMessagesWithDWallet(b: DWalletSignBackend, messages: Uint8Array[]): Promise<Uint8Array[]> {
  if (messages.length === 0) throw new Error('Nothing to sign');
  if (messages.some((m) => m.length === 0)) throw new Error('Cannot sign an empty message');
  const refs = await b.requestPresigns(messages.length);
  if (refs.length !== messages.length) throw new Error(`Expected ${messages.length} presigns, got ${refs.length}`);
  const ready = await b.waitPresigns(refs);
  const signIds = await b.requestSigns(messages.map((message, i) => ({ message, presign: ready[i] })));
  return b.waitSignatures(signIds);
}

type Share = { id: string; encryption_key_address: string; state?: { '@variant'?: string }; source_encrypted_user_secret_key_share_id?: string | null };

/** The user's share: encrypted to their own encryption key and signed by the key holder; originals before re-encryptions. */
export function pickUserShareId(shares: Share[], encryptionKeyAddress: string): string | null {
  const mine = shares.filter((s) => s.encryption_key_address.toLowerCase() === encryptionKeyAddress.toLowerCase() && s.state?.['@variant'] === 'KeyHolderSigned');
  mine.sort((a, b) => Number(!!a.source_encrypted_user_secret_key_share_id) - Number(!!b.source_encrypted_user_secret_key_share_id));
  return mine[0]?.id ?? null;
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** message hex → sign session id, from the sign tx's SignRequestEvents. */
export function signIdsByMessage(events: Array<{ type: string; json: any }>): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of events) {
    if (!/::coordinator_inner::SignRequestEvent>?$/.test(e.type)) continue;
    const d = e.json?.event_data;
    if (d?.sign_id && typeof d.message === 'string') m.set(toHex(b64(d.message)), d.sign_id);
  }
  return m;
}

/** New UnverifiedPresignCaps (each names its presign) from the presign tx's created objects. */
export function presignPairsFromCaps(created: Array<{ id: string; type: string; json: any }>): PresignRef[] {
  return created.filter((o) => /::coordinator_inner::UnverifiedPresignCap$/.test(o.type) && o.json?.presign_id)
    .map((o) => ({ presignId: o.json.presign_id as string, capId: o.id }));
}

export { toHex as bytesToHexLower };

/**
 * Which presign an ECDSA secp256k1 dWallet needs, mirroring the IKA SDK guard: imported-key or v1 zero-trust
 * dWallets take a per-dWallet presign (requestPresign); newer zero-trust ones take a global presign.
 */
export function presignMode(dWallet: { is_imported_key_dwallet?: boolean; state: Record<string, any> }, curve: 'secp256k1' | 'ed25519' = 'secp256k1'): 'dwallet' | 'global' {
  const out = dWallet.state?.Active?.public_output;
  if (!out) throw new Error('This dWallet is not active yet, so it cannot sign');
  if (curve === 'ed25519') return 'global'; // the SDK allows per-dWallet presigns only for ECDSA
  if (dWallet.is_imported_key_dwallet) return 'dwallet';
  return Number(out[0]) === 1 ? 'dwallet' : 'global';
}
