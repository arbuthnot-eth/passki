/**
 * Links an agent to a human who approved it with a passkey (passki-agent-human/v1).
 *
 *   POST /api/agent-human/request            agent-signed: asks for a human's approval, valid 10 minutes
 *   POST /api/agent-human/request/view       what the human is asked to approve, and the passkey challenge (POST keeps the link id out of logs)
 *   POST /api/agent-human/approve            a passkey assertion with user verification creates the link
 *   GET  /api/agent-human/agent/:name        public: did a human approve this agent?
 *   POST /api/agent-human/unlink             removed by the agent's key or by the same passkey
 *
 * What a link shows: a passkey reported that it checked its user (fingerprint, face or PIN) and approved exactly this
 * agent key. It does not prove who they are, or that they are one unique person, and a determined operator can
 * emulate a passkey in software. So it is reported next to a KYA decision and never raises what an agent may do.
 */
import { p256 } from '@noble/curves/nist.js';
import {
  agentCardCanonicalJson, boundTo, checkIssuedAt, json, readJsonBody, sanitizeAgentCardPaliasLabel, verifyMlDsa65,
} from './agent-card.js';
import type { SqlStorageLike } from './agents/ens-subnames.js';

export const AGENT_HUMAN_VERSION = 'passki-agent-human/v1';
export const AGENT_HUMAN_REQUEST_PREFIX = 'Passki Agent Human Request v1\n';
export const AGENT_HUMAN_UNLINK_PREFIX = 'Passki Agent Human Unlink v1\n';
export const AGENT_HUMAN_REQUEST_TTL_MS = 10 * 60 * 1000;
const MEANING = 'A passkey approved this agent key and reported that it checked its user (fingerprint, face or PIN). It does not prove who they are, or that they are one unique person.';

export interface HumanLinkRequest { linkId: string; agentLabel: string; agentAddress: string; expiresAt: string }
export interface HumanLink { agentLabel: string; agentAddress: string; credentialId: string; approvedAt: string }
export type ApproveOutcome = { ok: true; link: HumanLink } | { ok: false; error: 'not_pending' | 'passkey_mismatch' };

export interface AgentHumanStoreApi {
  addRequest(r: HumanLinkRequest, nowIso: string): Promise<{ ok: boolean; error?: 'exists' | 'linked' }>;
  getRequest(linkId: string, nowIso: string): Promise<HumanLinkRequest | null>;
  getPasskey(credentialId: string): Promise<string | null>;
  approve(i: { linkId: string; credentialId: string; publicKey: string; nowIso: string }): Promise<ApproveOutcome>;
  getLink(agentLabel: string): Promise<HumanLink | null>;
  /** Removes the link only if it is still the one that was checked. */
  unlink(agentLabel: string, approvedAt: string): Promise<boolean>;
}

/** Durable Object SQLite storage. Every method is synchronous, so each step is atomic. */
export class AgentHumanStore {
  constructor(private readonly sql: SqlStorageLike) {
    sql.exec('CREATE TABLE IF NOT EXISTS human_passkeys (credential_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, created_at TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS human_link_requests (agent_label TEXT PRIMARY KEY, link_id TEXT NOT NULL UNIQUE, agent_address TEXT NOT NULL, expires_at TEXT NOT NULL)');
    // Kept until the signed request is too old to replay, so a used link id can never be opened again.
    sql.exec('CREATE TABLE IF NOT EXISTS human_link_used (link_id TEXT PRIMARY KEY, expires_at TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS human_links (agent_label TEXT PRIMARY KEY, agent_address TEXT NOT NULL, credential_id TEXT NOT NULL, approved_at TEXT NOT NULL)');
  }

  addRequest(r: HumanLinkRequest, nowIso: string): { ok: boolean; error?: 'exists' | 'linked' } {
    this.sql.exec('DELETE FROM human_link_requests WHERE expires_at <= ?', nowIso);
    this.sql.exec('DELETE FROM human_link_used WHERE expires_at <= ?', nowIso);
    if (this.sql.exec('SELECT 1 FROM human_link_used WHERE link_id = ?', r.linkId).toArray().length) return { ok: false, error: 'exists' };
    if (this.getLink(r.agentLabel)?.agentAddress === r.agentAddress) return { ok: false, error: 'linked' };
    this.sql.exec('INSERT INTO human_link_used (link_id, expires_at) VALUES (?, ?)', r.linkId, r.expiresAt);
    this.sql.exec('INSERT OR REPLACE INTO human_link_requests (agent_label, link_id, agent_address, expires_at) VALUES (?, ?, ?, ?)', r.agentLabel, r.linkId, r.agentAddress, r.expiresAt);
    return { ok: true };
  }

  getRequest(linkId: string, nowIso: string): HumanLinkRequest | null {
    const r = this.sql.exec('SELECT * FROM human_link_requests WHERE link_id = ? AND expires_at > ?', linkId, nowIso).toArray()[0] as Record<string, unknown> | undefined;
    return r ? { linkId, agentLabel: String(r.agent_label), agentAddress: String(r.agent_address), expiresAt: String(r.expires_at) } : null;
  }

  getPasskey(credentialId: string): string | null {
    const r = this.sql.exec('SELECT public_key FROM human_passkeys WHERE credential_id = ?', credentialId).toArray()[0] as Record<string, unknown> | undefined;
    return r ? String(r.public_key) : null;
  }

  approve(i: { linkId: string; credentialId: string; publicKey: string; nowIso: string }): ApproveOutcome {
    const r = this.getRequest(i.linkId, i.nowIso);
    if (!r) return { ok: false, error: 'not_pending' };
    const known = this.getPasskey(i.credentialId);
    if (known !== null && known !== i.publicKey) return { ok: false, error: 'passkey_mismatch' };
    if (known === null) this.sql.exec('INSERT INTO human_passkeys (credential_id, public_key, created_at) VALUES (?, ?, ?)', i.credentialId, i.publicKey, i.nowIso);
    this.sql.exec('INSERT OR REPLACE INTO human_links (agent_label, agent_address, credential_id, approved_at) VALUES (?, ?, ?, ?)', r.agentLabel, r.agentAddress, i.credentialId, i.nowIso);
    this.sql.exec('DELETE FROM human_link_requests WHERE link_id = ?', i.linkId);
    return { ok: true, link: { agentLabel: r.agentLabel, agentAddress: r.agentAddress, credentialId: i.credentialId, approvedAt: i.nowIso } };
  }

  getLink(agentLabel: string): HumanLink | null {
    const r = this.sql.exec('SELECT * FROM human_links WHERE agent_label = ?', agentLabel).toArray()[0] as Record<string, unknown> | undefined;
    return r ? { agentLabel, agentAddress: String(r.agent_address), credentialId: String(r.credential_id), approvedAt: String(r.approved_at) } : null;
  }

  unlink(agentLabel: string, approvedAt: string): boolean {
    const l = this.getLink(agentLabel);
    if (!l || l.approvedAt !== approvedAt) return false;
    this.sql.exec('DELETE FROM human_links WHERE agent_label = ?', agentLabel);
    // Keep no passkey that approves nothing.
    this.sql.exec('DELETE FROM human_passkeys WHERE credential_id = ? AND NOT EXISTS (SELECT 1 FROM human_links WHERE credential_id = ?)', l.credentialId, l.credentialId);
    return true;
  }
}

// ── passkey assertion ───────────────────────────────────────────────────────

const B64URL = /^[A-Za-z0-9_-]+$/;
const toB64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function fromB64url(s: unknown, max: number): Uint8Array | null {
  if (typeof s !== 'string' || s.length > max || !B64URL.test(s)) return null;
  try { return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)); } catch { return null; }
}
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource));
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** DER header of an uncompressed P-256 SubjectPublicKeyInfo, which is what browsers return for ES256 passkeys. */
const P256_SPKI = Uint8Array.from([0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00]);

export interface RelyingParty { rpId: string; origin: string }
export interface PasskeyAssertion { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string; publicKey?: string }

/** Verifies a WebAuthn assertion (ES256) for one challenge. User verification is required. Returns a reason on failure. */
export async function verifyPasskeyAssertion(a: PasskeyAssertion, publicKey: string, challenge: string, rp: RelyingParty): Promise<string | null> {
  const spki = fromB64url(publicKey, 200);
  if (!spki || spki.length !== 91 || !equal(spki.slice(0, 26), P256_SPKI)) return 'passkey must use ES256 (P-256)';
  const client = fromB64url(a.clientDataJSON, 4096);
  const auth = fromB64url(a.authenticatorData, 4096);
  const sig = fromB64url(a.signature, 200);
  if (!client || !auth || auth.length < 37 || !sig) return 'passkey response is malformed';
  let c: Record<string, unknown>;
  try { c = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(client)) as Record<string, unknown>; } catch { return 'passkey response is malformed'; }
  if (!c || c.type !== 'webauthn.get') return 'passkey response has the wrong type';
  if (c.challenge !== challenge) return 'passkey response is for something else';
  if (c.origin !== rp.origin || c.crossOrigin === true) return 'passkey response is from another site';
  if (!equal(auth.slice(0, 32), await sha256(new TextEncoder().encode(rp.rpId)))) return 'passkey belongs to another site';
  if ((auth[32]! & 0x01) === 0 || (auth[32]! & 0x04) === 0) return 'the passkey did not verify the person using it';
  const signed = new Uint8Array(auth.length + 32);
  signed.set(auth);
  signed.set(await sha256(client), auth.length);
  try {
    // Authenticators do not normalize S, so high-S signatures are valid here.
    if (p256.verify(sig, signed, spki.slice(26), { format: 'der', lowS: false })) return null;
  } catch { /* invalid point or encoding */ }
  return 'passkey signature is invalid';
}

// ── HTTP ────────────────────────────────────────────────────────────────────

export interface AgentHumanDeps {
  store: AgentHumanStoreApi | null;
  lookupPq: (label: string) => Promise<{ claimed: boolean; pqAddress: string | null }>;
  now?: () => Date;
}

/** Passkeys only work on passki.xyz itself, or localhost while developing. */
function relyingParty(url: string): RelyingParty {
  const u = new URL(url);
  return u.protocol === 'http:' && u.hostname === 'localhost' ? { rpId: 'localhost', origin: u.origin } : { rpId: 'passki.xyz', origin: 'https://passki.xyz' };
}

const bad = (error: string, status = 400, extra: Record<string, unknown> = {}) => json({ ok: false, error, ...extra }, status);
const linkIdOf = (v: unknown) => (typeof v === 'string' && /^hl-[a-z0-9]{24}$/.test(v) ? v : null);
const challengeFor = async (payload: Record<string, unknown>) => toB64url(await sha256(new TextEncoder().encode(agentCardCanonicalJson(payload))));
const approveChallenge = (r: HumanLinkRequest) => challengeFor({
  version: AGENT_HUMAN_VERSION, action: 'approve', linkId: r.linkId, agentPalias: r.agentLabel + '.passki.eth', agentAddress: r.agentAddress, expiresAt: r.expiresAt,
});
const unlinkChallenge = (l: HumanLink) => challengeFor({
  version: AGENT_HUMAN_VERSION, action: 'unlink', agentPalias: l.agentLabel + '.passki.eth', agentAddress: l.agentAddress, approvedAt: l.approvedAt,
});

function readAssertion(v: unknown): PasskeyAssertion | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const a = v as Record<string, unknown>;
  if (typeof a.credentialId !== 'string' || a.credentialId.length > 1400 || !B64URL.test(a.credentialId)) return null;
  if (typeof a.clientDataJSON !== 'string' || typeof a.authenticatorData !== 'string' || typeof a.signature !== 'string') return null;
  if (a.publicKey !== undefined && typeof a.publicKey !== 'string') return null;
  return a as unknown as PasskeyAssertion;
}

/** The link, only while the agent still uses the key the human approved. Throws when the registry cannot be read. */
export async function currentHumanLink(label: string, deps: AgentHumanDeps): Promise<HumanLink | null> {
  const link = await deps.store?.getLink(label);
  if (!link) return null;
  const reg = await deps.lookupPq(label);
  return reg.claimed && reg.pqAddress?.toLowerCase() === link.agentAddress ? link : null;
}

/** The signed fields of an agent request, checked against the key registered to the agent's name. */
async function agentSigned(url: string, body: Record<string, unknown>, prefix: string, action: string, deps: AgentHumanDeps, nowMs: number): Promise<{ label: string; address: string } | Response> {
  const label = sanitizeAgentCardPaliasLabel(body.agentPalias);
  if (body.version !== AGENT_HUMAN_VERSION || body.action !== action || body.signatureAlgorithm !== 'ML-DSA-65' || !label) return bad('not a valid ' + AGENT_HUMAN_VERSION + ' ' + action);
  // Signed for this site only, so a request sent to another host cannot be replayed here.
  if (body.audience !== relyingParty(url).origin) return bad('this request was signed for another site', 403);
  if (!checkIssuedAt(body.issuedAt, nowMs)) return bad('issuedAt must be within 5 minutes of now', 401);
  const { publicKey, signature, signatureAlgorithm: _, ...payload } = body;
  const sig = verifyMlDsa65(prefix, payload, publicKey, signature);
  if (!sig.ok) return bad(sig.error, sig.status);
  const bound = await boundTo(deps, label, sig.signerAddress);
  return bound.ok ? { label, address: sig.signerAddress.toLowerCase() } : bound.res;
}

export async function handleHumanLinkRequest(req: Request, deps: AgentHumanDeps): Promise<Response> {
  if (!deps.store) return bad('storage unavailable', 503);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const now = deps.now?.() ?? new Date();
  const linkId = linkIdOf(b.body.linkId);
  if (!linkId) return bad('linkId must be hl- and 24 lowercase letters or digits');
  const who = await agentSigned(req.url, b.body, AGENT_HUMAN_REQUEST_PREFIX, 'request', deps, now.getTime());
  if (who instanceof Response) return who;
  // From the signed time, so the id is remembered for as long as the signature could be replayed.
  const expiresAt = new Date(Date.parse(b.body.issuedAt as string) + AGENT_HUMAN_REQUEST_TTL_MS).toISOString();
  const r = await deps.store.addRequest({ linkId, agentLabel: who.label, agentAddress: who.address, expiresAt }, now.toISOString());
  if (!r.ok) return bad(r.error === 'linked' ? 'a human already approved this agent; unlink first' : 'this linkId was already used', 409);
  return json({ ok: true, linkId, agentPalias: who.label + '.passki.eth', expiresAt, approveUrl: new URL(req.url).origin + '/agent-human/' + who.label + '#' + linkId }, 201);
}

export async function handleHumanLinkRequestView(req: Request, deps: AgentHumanDeps): Promise<Response> {
  if (!deps.store) return bad('storage unavailable', 503);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const linkId = linkIdOf(b.body.linkId);
  const r = linkId ? await deps.store.getRequest(linkId, (deps.now?.() ?? new Date()).toISOString()) : null;
  if (!r) return bad('this approval request has expired or was already used', 404);
  return json({ ok: true, agentPalias: r.agentLabel + '.passki.eth', agentAddress: r.agentAddress, expiresAt: r.expiresAt, challenge: await approveChallenge(r), rpId: relyingParty(req.url).rpId }, 200);
}

export async function handleHumanLinkApprove(req: Request, deps: AgentHumanDeps): Promise<Response> {
  if (!deps.store) return bad('storage unavailable', 503);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const now = (deps.now?.() ?? new Date()).toISOString();
  const linkId = linkIdOf(b.body.linkId);
  const a = readAssertion(b.body.assertion);
  if (!linkId || !a) return bad('linkId and assertion are required');
  const r = await deps.store.getRequest(linkId, now);
  if (!r) return bad('this approval request has expired or was already used', 404);
  const publicKey = (await deps.store.getPasskey(a.credentialId)) ?? a.publicKey;
  if (!publicKey) return bad('Passki does not know this passkey yet; create one for approvals', 409, { reason: 'unknown_passkey' });
  const failed = await verifyPasskeyAssertion(a, publicKey, await approveChallenge(r), relyingParty(req.url));
  if (failed) return bad(failed, 403);
  const bound = await boundTo(deps, r.agentLabel, r.agentAddress);
  if (!bound.ok) return bound.res;
  const out = await deps.store.approve({ linkId, credentialId: a.credentialId, publicKey, nowIso: now });
  if (!out.ok) return bad(out.error === 'not_pending' ? 'this approval request has expired or was already used' : 'passkey does not match', 409);
  return json({ ok: true, ...humanLinkView(out.link) }, 200);
}

export function humanLinkView(link: HumanLink | null) {
  return link
    ? { humanApproved: true, assurance: 'passkey_user_verified', approvedAt: link.approvedAt, identityVerified: false, uniqueHuman: false, meaning: MEANING }
    : { humanApproved: false };
}

export async function handleHumanLinkGet(req: Request, rawName: string, deps: AgentHumanDeps): Promise<Response> {
  if (!deps.store) return bad('storage unavailable', 503);
  const label = sanitizeAgentCardPaliasLabel(rawName);
  if (!label) return bad('invalid agent name');
  let link: HumanLink | null;
  try { link = await currentHumanLink(label, deps); } catch { return bad('name registry unavailable', 503); }
  return json({
    ok: true, agentPalias: label + '.passki.eth', ...humanLinkView(link),
    ...(link ? { unlinkChallenge: await unlinkChallenge(link), rpId: relyingParty(req.url).rpId } : {}),
  }, 200);
}

export async function handleHumanUnlink(req: Request, deps: AgentHumanDeps): Promise<Response> {
  if (!deps.store) return bad('storage unavailable', 503);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  let label = sanitizeAgentCardPaliasLabel(b.body.agentPalias);
  if (!label) return bad('invalid agent name');
  let link: HumanLink | null;
  if (b.body.assertion !== undefined) {
    const a = readAssertion(b.body.assertion);
    if (!a) return bad('assertion is malformed');
    link = await deps.store.getLink(label);
    if (!link) return bad('no human link to remove', 404);
    const key = a.credentialId === link.credentialId ? await deps.store.getPasskey(a.credentialId) : null;
    if (!key) return bad('this is not the passkey that approved the agent', 403);
    const failed = await verifyPasskeyAssertion(a, key, await unlinkChallenge(link), relyingParty(req.url));
    if (failed) return bad(failed, 403);
  } else {
    const who = await agentSigned(req.url, b.body, AGENT_HUMAN_UNLINK_PREFIX, 'unlink', deps, (deps.now?.() ?? new Date()).getTime());
    if (who instanceof Response) return who;
    label = who.label;
    link = await deps.store.getLink(label);
    if (!link) return bad('no human link to remove', 404);
    // An old signed unlink must not remove an approval given after it.
    if (Date.parse(b.body.issuedAt as string) < Date.parse(link.approvedAt)) return bad('this request is older than the approval', 409);
  }
  if (!(await deps.store.unlink(label, link.approvedAt))) return bad('no human link to remove', 404);
  return json({ ok: true, agentPalias: label + '.passki.eth', humanApproved: false }, 200);
}
