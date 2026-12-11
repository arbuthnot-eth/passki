/**
 * Signed-request scheme for Passki's open-model gateway (`/api/ai/v1`).
 *
 * An agent proves it controls a .passki.eth name by signing, as a Sui personal
 * message with the name's key (ML-DSA-65 for @passki/agent, flag 0x07):
 *
 *   passki-ai:v1:<label>:<address>:<timestamp ms>:<sha256 hex of the exact request body>
 *
 * and sending X-Passki-Name, X-Passki-Address, X-Passki-Timestamp and
 * X-Passki-Signature. The server checks the signature against the address and
 * that the address owns the name (same rule as Sign in with Passki). Binding
 * the body hash means captured headers can't be reused for a different prompt;
 * the server also refuses the same signature twice and timestamps older than
 * AI_SIGNATURE_MAX_SKEW_MS. Shared by the server and @passki/agent.
 */

export const AI_SIGNATURE_MAX_SKEW_MS = 5 * 60_000;

export function buildAiRequestMessage(label: string, address: string, timestampMs: number, bodySha256Hex: string): string {
  return `passki-ai:v1:${label}:${address.toLowerCase()}:${timestampMs}:${bodySha256Hex}`;
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
