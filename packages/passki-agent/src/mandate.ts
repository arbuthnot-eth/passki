/**
 * Passkey-signed spend mandates: the agent reads its mandate and refuses to pay outside it.
 *
 *   GET  /api/mandates/agent/:agent
 *   POST /api/mandates/check
 */
import {
  buildMandateAgentUrl, buildMandateCheckUrl, sanitizeAgentLabel, sanitizeMandateAmount,
  sanitizeMandateAsset, sanitizeMandateCategory, sanitizeMandatePayee, sanitizeSuiAddress,
} from './outbound-safe.js';

function labelOf(name: string): string | null {
  let raw = name.trim().toLowerCase();
  if (raw.startsWith('@')) raw = raw.slice(1);
  if (raw.endsWith('.passki.eth')) raw = raw.slice(0, -'.passki.eth'.length);
  return sanitizeAgentLabel(raw);
}

export const SPEND_MANDATE_VERSION = 'passki-spend-mandate/v1';

export type MandateCategory = 'ai' | 'search' | 'license' | 'call' | 'inbox';
export type MandateAsset = 'USDC' | 'SUI';

export interface AgentMandateView {
  ok: boolean;
  agentPalias: string;
  mandate: null | {
    version: string;
    ownerPalias: string;
    agentPalias: string;
    agentKeyId: string;
    asset: MandateAsset;
    dailyCap: string;
    totalCap: string;
    allowedPayees: string[];
    allowedCategories: MandateCategory[];
    expiresAt: string;
    nonce: string;
  };
  mandateId?: string;
  status?: string;
  spentTotal?: string;
  spentToday?: string;
  remainingDaily?: string;
  remainingTotal?: string;
}

export interface MandateCheckRequest {
  agentPalias: string;
  asset: MandateAsset;
  amount: string;
  payee: string;
  category: MandateCategory;
  agentKeyId?: string;
}

export function categoryForUrl(url: string): MandateCategory | null {
  try {
    const path = new URL(url, 'https://passki.xyz').pathname;
    if (path.startsWith('/api/license/')) return 'license';
    if (path.startsWith('/api/ai/')) return 'ai';
    if (path.startsWith('/call/')) return 'call';
    if (path.startsWith('/api/email/') || path.startsWith('/pay/email')) return 'inbox';
    if (path.includes('search') || path.includes('brave')) return 'search';
  } catch { /* ignore */ }
  return null;
}

export async function fetchAgentMandate(agentPalias: string, opts: { api?: string; fetch?: typeof fetch } = {}): Promise<AgentMandateView> {
  const url = buildMandateAgentUrl(opts.api, agentPalias);
  if (!url) return { ok: true, agentPalias, mandate: null };
  const f = opts.fetch ?? fetch;
  const res = await f(url);
  const body = await res.json().catch(() => ({})) as AgentMandateView;
  // A missing or non-mandate response means this agent has no mandate on file.
  if (!res.ok || !body || typeof body !== 'object') return { ok: true, agentPalias, mandate: null };
  return body;
}

export async function checkAgentMandate(req: MandateCheckRequest, opts: { api?: string; fetch?: typeof fetch } = {}): Promise<{ allowed: boolean; reason?: string; error?: string; status: number; body: Record<string, unknown> }> {
  const agentPalias = labelOf(req.agentPalias);
  const amount = sanitizeMandateAmount(req.amount);
  const payee = sanitizeMandatePayee(req.payee);
  const category = sanitizeMandateCategory(req.category);
  const asset = sanitizeMandateAsset(req.asset);
  const agentKeyId = req.agentKeyId ? sanitizeSuiAddress(req.agentKeyId) : undefined;
  if (!agentPalias || !amount || !payee || !category || !asset || (req.agentKeyId && !agentKeyId)) {
    return { allowed: false, error: 'mandate check fields are invalid', status: 400, body: { ok: false, allowed: false, error: 'mandate check fields are invalid' } };
  }
  const safe = { agentPalias, asset, amount, payee, category, ...(agentKeyId ? { agentKeyId } : {}) };
  const f = opts.fetch ?? fetch;
  const res = await f(buildMandateCheckUrl(opts.api), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(safe),
  });
  const body = await res.json() as Record<string, unknown>;
  return { allowed: res.ok && body.allowed === true, reason: typeof body.reason === 'string' ? body.reason : undefined, error: typeof body.error === 'string' ? body.error : undefined, status: res.status, body };
}

/** Refuse to pay when a mandate exists and this spend is outside it. No mandate: allow. */
export async function assertPaymentWithinMandate(
  agent: { fullName: string | null; address: string },
  payment: { url: string; amount: bigint | string; asset: string; payTo: string },
  opts: { api?: string; fetch?: typeof fetch; catalogCategory?: string } = {},
): Promise<void> {
  if (!agent.fullName || !labelOf(agent.fullName)) return;
  const view = await fetchAgentMandate(agent.fullName, opts);
  if (!view.mandate) return;
  let category = categoryForUrl(payment.url);
  if (!category && isSuiPayCatalogUrl(payment.url)) {
    // Sui Agent Payments catalog services are outside Passki. Use the category the owner named for catalog payments;
    // otherwise allow only when the mandate allows every category. Payee, caps and expiry are still checked below.
    const named = sanitizeMandateCategory(opts.catalogCategory ?? process.env.PASSKI_SUIPAY_CATALOG_CATEGORY);
    const allowed = view.mandate.allowedCategories ?? [];
    const all: MandateCategory[] = ['ai', 'search', 'license', 'call', 'inbox'];
    if (named && allowed.includes(named)) category = named;
    else if (!named && all.every((c) => allowed.includes(c))) category = allowed[0] ?? null;
    if (!category) throw new Error('spend mandate refused this payment: catalog service category is not allowed by this mandate (set PASSKI_SUIPAY_CATALOG_CATEGORY to an allowed category)');
  }
  if (!category) throw new Error('spend mandate refused this payment: route category is not allowed by this mandate');
  const asset = sanitizeMandateAsset(payment.asset);
  if (!asset) throw new Error('spend mandate refused this payment: payment asset is not allowed by this mandate');
  const checked = await checkAgentMandate({
    agentPalias: agent.fullName,
    agentKeyId: agent.address,
    asset,
    amount: String(payment.amount),
    payee: payment.payTo,
    category,
  }, opts);
  if (!checked.allowed) {
    throw new Error('spend mandate refused this payment: ' + (checked.error || checked.reason || 'outside mandate'));
  }
}

/** https URLs on the Sui Agent Payments gateway or console. */
export function isSuiPayCatalogUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'suipay-gateway.sui.io' || u.hostname === 'sui.io' || u.hostname.endsWith('.sui.io'));
  } catch { return false; }
}
