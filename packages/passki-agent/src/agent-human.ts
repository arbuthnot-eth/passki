/**
 * Link an agent to a human who approves it with a passkey (passki-agent-human/v1, served by src/server/agent-human.ts).
 *
 *   requestHumanLink(agent, name)   agent-signed request; the human opens approveUrl within 10 minutes
 *   fetchHumanLink(name)            did a human approve this agent?
 *   unlinkHuman(agent, name)        the agent drops the link (the human can do the same on the approval page)
 *
 * It shows that a passkey approved this agent key, not who used it. Requests are signed for one API host only.
 */
import { parseMlDsa65SerializedSignature } from '../../../src/sui-pq.js';
import { requireHttpApiBase } from './outbound-safe.js';
import { agentCardCanonicalJson, type AgentCardClientOptions, type AgentCardHttpResult, type AgentCardSigner } from './agent-card.js';

const VERSION = 'passki-agent-human/v1';

async function call(opts: AgentCardClientOptions, path: string, body?: unknown): Promise<AgentCardHttpResult> {
  const url = new URL('/api/agent-human/' + path, requireHttpApiBase(opts.api ?? 'https://passki.xyz'));
  const res = await (opts.fetch ?? fetch)(url.href, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  let j: unknown;
  try { j = JSON.parse(await res.text()); } catch { throw new Error('human link response is not JSON (HTTP ' + res.status + ')'); }
  return { status: res.status, body: (j && typeof j === 'object' ? j : {}) as Record<string, unknown> };
}

function signed(agent: AgentCardSigner, prefix: string, action: string, name: string, opts: AgentCardClientOptions, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const payload = { version: VERSION, action, agentPalias: name, issuedAt: (opts.now?.() ?? new Date()).toISOString(),
    audience: new URL(requireHttpApiBase(opts.api ?? 'https://passki.xyz')).origin, ...extra };
  const { signature } = agent.signPersonalMessage(prefix + agentCardCanonicalJson(payload));
  const parsed = parseMlDsa65SerializedSignature(signature);
  if (!parsed) throw new Error('signer did not return an ML-DSA-65 signature');
  return { ...payload, signatureAlgorithm: 'ML-DSA-65', publicKey: btoa(String.fromCharCode(...parsed.publicKey)), signature };
}

export async function requestHumanLink(agent: AgentCardSigner, name: string, opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  // 32 letters and digits, so each random byte maps evenly.
  const linkId = 'hl-' + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  return call(opts, 'request', signed(agent, 'Passki Agent Human Request v1\n', 'request', name, opts, { linkId }));
}

export async function fetchHumanLink(name: string, opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  return call(opts, 'agent/' + encodeURIComponent(name));
}

export async function unlinkHuman(agent: AgentCardSigner, name: string, opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  return call(opts, 'unlink', signed(agent, 'Passki Agent Human Unlink v1\n', 'unlink', name, opts));
}
