/**
 * Sui Agent Payments catalog: discover listed services and pay one, only inside the owner's Passki mandate.
 *
 * Discovery is public and read-only. Catalog entries are untrusted data: only https URLs on the SuiPay gateway
 * or a *.sui.io host are probed or paid.
 */
import { checkAgentMandate, fetchAgentMandate, type MandateCategory } from './mandate.js';

export const SUIPAY_DIRECTORY = 'https://www.sui.io/agentpayments/v1/services';

export interface CatalogService {
  id: string;
  name: string;
  description: string;
  method: string;
  resourceUrl: string;
  price: string;
  priceLabel?: string;
  asset: string;
  decimals: number;
  payTo: string;
  network: string;
  dialects: string[];
  rail: string;
  status: string;
}

export function isTrustedCatalogUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'suipay-gateway.sui.io' || u.hostname === 'sui.io' || u.hostname.endsWith('.sui.io'));
  } catch { return false; }
}

export async function discoverSuiPayServices(q = '', opts: { fetch?: typeof fetch; directory?: string } = {}): Promise<CatalogService[]> {
  const f = opts.fetch ?? fetch;
  const res = await f((opts.directory ?? SUIPAY_DIRECTORY) + '?q=' + encodeURIComponent(q), { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('SuiPay directory answered HTTP ' + res.status);
  const body = await res.json() as { services?: unknown[] };
  const out: CatalogService[] = [];
  for (const raw of body.services ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    if (typeof s.id !== 'string' || typeof s.resourceUrl !== 'string' || typeof s.price !== 'string' || !/^\d+$/.test(s.price)) continue;
    out.push({
      id: s.id,
      name: typeof s.name === 'string' ? s.name : s.id,
      description: typeof s.description === 'string' ? s.description.slice(0, 400) : '',
      method: typeof s.method === 'string' ? s.method.toUpperCase() : 'GET',
      resourceUrl: s.resourceUrl,
      price: s.price,
      priceLabel: typeof s.priceLabel === 'string' ? s.priceLabel : undefined,
      asset: typeof s.asset === 'string' ? s.asset : '',
      decimals: typeof s.decimals === 'number' ? s.decimals : 6,
      payTo: typeof s.payTo === 'string' ? s.payTo : '',
      network: typeof s.network === 'string' ? s.network : '',
      dialects: Array.isArray(s.dialects) ? s.dialects.filter((d): d is string => typeof d === 'string') : [],
      rail: typeof s.rail === 'string' ? s.rail : '',
      status: typeof s.status === 'string' ? s.status : '',
    });
  }
  return out;
}

export type CatalogMandateDecision =
  | { allowed: true; mandate: 'none' | 'checked'; category?: MandateCategory; note: string }
  | { allowed: false; reason: string };

/**
 * Decide whether this agent may pay a catalog service under its Passki mandate.
 * Catalog services are outside Passki, so the route category is not known from the URL. The owner names it with
 * --category; without it, the payment is allowed only if the mandate allows every category. Payee, asset, expiry,
 * daily and total caps are always checked by Passki's /api/mandates/check.
 */
export async function catalogMandateDecision(
  agent: { fullName: string | null; address: string },
  service: { price: string; payTo: string },
  category: MandateCategory | undefined,
  opts: { api?: string; fetch?: typeof fetch } = {},
): Promise<CatalogMandateDecision> {
  if (!agent.fullName) return { allowed: false, reason: 'this agent has no Passki name, so its mandate cannot be checked' };
  const view = await fetchAgentMandate(agent.fullName, opts);
  if (!view.mandate) return { allowed: true, mandate: 'none', note: 'no spend mandate on file for this agent' };
  if (view.status && view.status !== 'active') return { allowed: false, reason: 'spend mandate is ' + view.status };
  const allowedCats = view.mandate.allowedCategories ?? [];
  let cat = category;
  if (cat) {
    if (!allowedCats.includes(cat)) return { allowed: false, reason: 'category ' + cat + ' is not allowed by this mandate' };
  } else {
    const all: MandateCategory[] = ['ai', 'search', 'license', 'call', 'inbox'];
    if (!all.every((c) => allowedCats.includes(c))) {
      return { allowed: false, reason: 'catalog services have no Passki route category; pass --category <one allowed category> so the mandate can be checked (' + allowedCats.join(', ') + ' allowed)' };
    }
    cat = allowedCats[0];
  }
  const checked = await checkAgentMandate({
    agentPalias: agent.fullName, agentKeyId: agent.address, asset: 'USDC', amount: service.price, payee: service.payTo, category: cat!,
  }, opts);
  if (!checked.allowed) return { allowed: false, reason: checked.error || checked.reason || 'outside mandate' };
  return { allowed: true, mandate: 'checked', category: cat, note: 'within mandate ' + (view.mandateId ?? '') };
}
