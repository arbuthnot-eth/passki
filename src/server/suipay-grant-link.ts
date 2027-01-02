/**
 * Link a passkey-signed spend mandate to a Sui Agent Payments (SuiPay) on-chain grant.
 *
 * The grant is the on-chain loss cap: Sui enforces its total budget, per-payment cap, expiry, pause and revoke
 * in spend_account::settle_policy_payment, independent of Passki's servers. Passki only reads the grant and
 * shows its state next to the mandate. Linking needs the owner's passkey, like revoking.
 *
 *   POST /api/mandates/:id/suipay-grant/challenge  { ownerPalias, grantId | null }  -> passkey challenge
 *   POST /api/mandates/:id/suipay-grant            { ownerPalias, grantId | null, assertion }
 *   GET  /api/mandates/:id/suipay-grant?owner=<owner>
 */
import { agentCardCanonicalJson, json, readJsonBody, sanitizeAgentCardPaliasLabel } from './agent-card.js';
import { verifyPasskeyAssertion, type PasskeyAssertion, type RelyingParty } from './agent-human.js';
import { SPEND_MANDATE_VERSION, authorizeMandateOwner, mandateLoginNonce, type SpendMandateDeps, type SpendMandateRecord, type SpendMandateStoreApi } from './spend-mandate.js';
import { inspectSuiPayGrant, SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC } from '../suipay.js';
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';

const MANDATE_ID_RE = /^md-[a-z0-9]{24}$/;
const GRANT_ID_RE = /^0x[0-9a-fA-F]{64}$/;

export interface SuiPayGrantState {
  grantId: string;
  found: boolean;
  network: 'sui:mainnet';
  packageId: string;
  accountId?: string;
  owner?: string;
  delegate?: string;
  asset?: 'USDC' | 'other';
  totalBudget?: string | null;
  totalSpent?: string;
  remainingBudget?: string | null;
  maxPerPayment?: string | null;
  expiresAt?: string | null;
  paused?: boolean;
  revoked?: boolean;
  active?: boolean;
  accountBalance?: string | null;
  scope?: 'policies' | 'open';
  policyTargets?: Array<{ recipient: string; maxPerPayment: string }>;
  /** Whether the grant's delegate is the agent's ML-DSA-65 address bound to its name. */
  delegateMatchesAgentKey?: boolean | null;
  error?: string;
}

export type GrantInspector = (grantId: string) => Promise<Awaited<ReturnType<typeof inspectSuiPayGrant>>>;

const s = (v: bigint | null | undefined) => (v == null ? null : v.toString());

export async function readGrantState(
  grantId: string,
  agentKeyId: string | null,
  inspect: GrantInspector = (id) => inspectSuiPayGrant(id),
): Promise<SuiPayGrantState> {
  const base = { grantId, network: 'sui:mainnet' as const, packageId: SUIPAY_MAINNET_PACKAGE };
  let r: Awaited<ReturnType<typeof inspectSuiPayGrant>>;
  try {
    r = await inspect(grantId);
  } catch {
    return { ...base, found: false, error: 'Could not read Sui mainnet; try again' };
  }
  if (!r) return { ...base, found: false, error: 'No SuiPay grant object with this id on Sui mainnet' };
  const g = r.grant;
  const usdc = normalizeStructTag(SUIPAY_USDC['sui:mainnet']);
  let asset: 'USDC' | 'other' = 'other';
  try { asset = normalizeStructTag(g.coinType) === usdc ? 'USDC' : 'other'; } catch { /* leave other */ }
  const targets = r.policies.flatMap((p) => p.targets.map((t) => ({ recipient: t.recipient, maxPerPayment: t.maxPerPayment.toString() })));
  return {
    ...base,
    found: true,
    accountId: g.accountId,
    owner: g.owner,
    delegate: g.delegate,
    asset,
    totalBudget: s(g.totalBudget),
    totalSpent: g.totalSpent.toString(),
    remainingBudget: s(r.remainingBudget),
    maxPerPayment: s(g.maxPerPayment),
    expiresAt: g.expiresAtMs === 0n ? null : new Date(Number(g.expiresAtMs)).toISOString(),
    paused: g.paused || !!r.account?.paused,
    revoked: g.revoked || !!r.account?.revoked,
    active: r.active,
    accountBalance: r.account ? r.account.balance.toString() : null,
    scope: g.scopeKind === 0 ? 'policies' : 'open',
    policyTargets: targets,
    delegateMatchesAgentKey: agentKeyId ? normalizeSuiAddress(g.delegate) === normalizeSuiAddress(agentKeyId) : null,
  };
}

export async function grantLinkView(
  deps: SpendMandateDeps,
  rec: SpendMandateRecord,
  inspect?: GrantInspector,
): Promise<null | { grantId: string; linkedAt: string; state: SuiPayGrantState }> {
  if (!deps.storeForOwner) return null;
  const store = deps.storeForOwner(rec.ownerLabel);
  if (!store.grantLink) return null;
  const link = await store.grantLink(rec.mandateId);
  if (!link) return null;
  return { ...link, state: await readGrantState(link.grantId, rec.body.agentKeyId, inspect) };
}

function relyingParty(url: string): RelyingParty {
  const u = new URL(url);
  return u.protocol === 'http:' && u.hostname === 'localhost' ? { rpId: 'localhost', origin: u.origin } : { rpId: 'passki.xyz', origin: 'https://passki.xyz' };
}

const sha256Hex = async (t: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const toB64url = (hex: string) => {
  const bytes = hex.match(/.{2}/g)!.map((h) => parseInt(h, 16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export async function grantLinkChallenge(rec: SpendMandateRecord, grantId: string | null): Promise<string> {
  return toB64url(await sha256Hex(agentCardCanonicalJson({
    version: SPEND_MANDATE_VERSION, action: grantId ? 'link-suipay-grant' : 'unlink-suipay-grant',
    mandateId: rec.mandateId, ownerPalias: rec.body.ownerPalias, mandateHash: rec.mandateHash, grantId,
  })));
}

function readAssertion(v: unknown): PasskeyAssertion | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const a = v as Record<string, unknown>;
  if (typeof a.credentialId !== 'string' || a.credentialId.length > 1400 || !/^[A-Za-z0-9_-]+$/.test(a.credentialId)) return null;
  if (typeof a.clientDataJSON !== 'string' || typeof a.authenticatorData !== 'string' || typeof a.signature !== 'string') return null;
  return a as unknown as PasskeyAssertion;
}

function parseGrantId(v: unknown): { ok: true; grantId: string | null } | { ok: false } {
  if (v === null || v === undefined || v === '') return { ok: true, grantId: null };
  if (typeof v === 'string' && GRANT_ID_RE.test(v.trim())) return { ok: true, grantId: normalizeSuiAddress(v.trim()) };
  return { ok: false };
}

async function loadOwned(deps: SpendMandateDeps, rawId: string, ownerRaw: unknown): Promise<{ error: Response; store?: undefined; rec?: undefined; owner?: undefined } | { error?: undefined; store: SpendMandateStoreApi; rec: SpendMandateRecord; owner: string }> {
  if (!deps.storeForOwner) return { error: json({ ok: false, error: 'storage unavailable' }, 503) };
  if (!MANDATE_ID_RE.test(rawId)) return { error: json({ ok: false, error: 'invalid mandate id' }, 400) };
  const owner = sanitizeAgentCardPaliasLabel(ownerRaw);
  if (!owner) return { error: json({ ok: false, error: 'invalid owner palias' }, 400) };
  const store = deps.storeForOwner(owner);
  const rec = await store.get(rawId);
  if (!rec || rec.ownerLabel !== owner) return { error: json({ ok: false, error: 'mandate not found' }, 404) };
  return { store, rec, owner };
}

export async function handleGrantLinkChallenge(req: Request, rawId: string, deps: SpendMandateDeps): Promise<Response> {
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const loaded = await loadOwned(deps, rawId, b.body.ownerPalias);
  if (loaded.error) return loaded.error;
  const g = parseGrantId(b.body.grantId);
  if (!g.ok) return json({ ok: false, error: 'grantId must be a 0x Sui object id, or null to unlink' }, 400);
  const challenge = await grantLinkChallenge(loaded.rec, g.grantId);
  const bindingHex = await sha256Hex(agentCardCanonicalJson({
    version: SPEND_MANDATE_VERSION, action: g.grantId ? 'link-suipay-grant' : 'unlink-suipay-grant',
    mandateId: loaded.rec.mandateId, ownerPalias: loaded.rec.body.ownerPalias, mandateHash: loaded.rec.mandateHash, grantId: g.grantId,
  }));
  return json({
    ok: true, mandateId: rawId, grantId: g.grantId,
    challenge, rpId: relyingParty(req.url).rpId,
    loginNonce: mandateLoginNonce(g.grantId ? 'link-suipay-grant' : 'unlink-suipay-grant', bindingHex),
  }, 200);
}

export async function handleGrantLink(req: Request, rawId: string, deps: SpendMandateDeps, inspect?: GrantInspector): Promise<Response> {
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const loaded = await loadOwned(deps, rawId, b.body.ownerPalias);
  if (loaded.error) return loaded.error;
  const { store, rec, owner } = loaded;
  const g = parseGrantId(b.body.grantId);
  if (!g.ok) return json({ ok: false, error: 'grantId must be a 0x Sui object id, or null to unlink' }, 400);
  const bindingHex = await sha256Hex(agentCardCanonicalJson({
    version: SPEND_MANDATE_VERSION, action: g.grantId ? 'link-suipay-grant' : 'unlink-suipay-grant',
    mandateId: rec.mandateId, ownerPalias: rec.body.ownerPalias, mandateHash: rec.mandateHash, grantId: g.grantId,
  }));
  const auth = await authorizeMandateOwner(
    b.body.login, owner,
    mandateLoginNonce(g.grantId ? 'link-suipay-grant' : 'unlink-suipay-grant', bindingHex),
    req.url, store, deps,
  );
  if (!auth.ok) return auth.res;
  if (!store.linkGrant || !store.unlinkGrant) return json({ ok: false, error: 'storage unavailable' }, 503);
  if (!g.grantId) {
    await store.unlinkGrant(rawId);
    return json({ ok: true, mandateId: rawId, suipayGrant: null }, 200);
  }
  if (rec.status !== 'active') return json({ ok: false, error: 'mandate is revoked' }, 409);
  const state = await readGrantState(g.grantId, rec.body.agentKeyId, inspect);
  if (!state.found) return json({ ok: false, error: state.error ?? 'grant not found', state }, state.error?.startsWith('Could not') ? 503 : 404);
  if (state.asset !== 'USDC') return json({ ok: false, error: 'only USDC SuiPay grants can back a mandate', state }, 409);
  const now = (deps.now?.() ?? new Date()).toISOString();
  await store.linkGrant(rawId, g.grantId, now);
  return json({ ok: true, mandateId: rawId, suipayGrant: { grantId: g.grantId, linkedAt: now, state } }, 200);
}

export async function handleGrantLinkGet(req: Request, rawId: string, deps: SpendMandateDeps, inspect?: GrantInspector): Promise<Response> {
  const loaded = await loadOwned(deps, rawId, new URL(req.url).searchParams.get('owner'));
  if (loaded.error) return loaded.error;
  return json({ ok: true, mandateId: rawId, suipayGrant: await grantLinkView(deps, loaded.rec, inspect) }, 200);
}
