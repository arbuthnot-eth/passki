/**
 * Compact x402 v2 `extensions.bazaar` discovery metadata and palias payee binding.
 * Kept small so the base64 PAYMENT-REQUIRED header stays well under 8 KB.
 */

export const PASSKI_PAYEE_PALIAS = 'brando.passki.eth';
export const PAYMENT_REQUIRED_MAX_BYTES = 8192;

export interface BazaarHttpInput {
  type: 'http';
  method: string;
  queryParams?: Record<string, string>;
  bodyType?: 'json';
  body?: Record<string, unknown>;
}

export interface BazaarExtension {
  info: {
    input: BazaarHttpInput;
    output: { type: 'json'; example: Record<string, unknown> };
  };
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema';
    type: 'object';
    required: ['input'];
    properties: { input: { type: 'object' }; output: { type: 'object' } };
  };
}

export interface PayeeBindingExtra {
  palias: string;
  payeeBinding: {
    palias: string;
    resolve: string;
    spec: 'passki-palias-v1';
  };
  erc8004: {
    spec: 'ERC-8478';
    palias: string;
    note: 'Resolve the palias, then check payTo against the registered wallet for this network.';
  };
}

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizePayeePalias(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim().toLowerCase().replace(/^@+/, '');
  if (raw.endsWith('.passki.eth')) raw = raw.slice(0, -'.passki.eth'.length);
  if (!LABEL_RE.test(raw) || raw.length < 1 || raw.length > 63) return null;
  return raw + '.passki.eth';
}

export function paliasResolveUrl(palias: string): string {
  const full = normalizePayeePalias(palias);
  if (!full) throw new Error('invalid palias for payee binding');
  return 'https://passki.xyz/api/agent/resolve/' + full.slice(0, -'.passki.eth'.length);
}

export function payeeBindingExtra(palias: string): PayeeBindingExtra {
  const full = normalizePayeePalias(palias);
  if (!full) throw new Error('invalid palias for payee binding');
  return {
    palias: full,
    payeeBinding: { palias: full, resolve: paliasResolveUrl(full), spec: 'passki-palias-v1' },
    erc8004: {
      spec: 'ERC-8478',
      palias: full,
      note: 'Resolve the palias, then check payTo against the registered wallet for this network.',
    },
  };
}

export function bazaarForHttp(opts: {
  method: string;
  queryParams?: Record<string, string>;
  body?: Record<string, unknown>;
  outputExample?: Record<string, unknown>;
}): BazaarExtension {
  const method = opts.method.trim().toUpperCase();
  const input: BazaarHttpInput = { type: 'http', method };
  if (opts.queryParams && Object.keys(opts.queryParams).length) input.queryParams = opts.queryParams;
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    input.bodyType = 'json';
    input.body = opts.body ?? { prompt: 'hello' };
  }
  return {
    info: {
      input,
      output: { type: 'json', example: opts.outputExample ?? { ok: true } },
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      required: ['input'],
      properties: { input: { type: 'object' }, output: { type: 'object' } },
    },
  };
}

export function methodFromResourceUrl(resourceUrl: string, fallback = 'GET'): string {
  try {
    const path = new URL(resourceUrl).pathname;
    if (path.startsWith('/api/ai/') || path.startsWith('/api/search/') || path.startsWith('/api/mint/') || path.startsWith('/call/')) return 'POST';
  } catch { /* keep fallback */ }
  return fallback;
}

/** Attach bazaar metadata. Does not invent a palias binding. */
export function attachBazaar<T extends Record<string, unknown>>(
  challenge: T,
  bazaar: BazaarExtension,
): T & { extensions: { bazaar: BazaarExtension } } {
  return { ...challenge, extensions: { bazaar } };
}

export function paymentRequiredHeaderBytes(headerValue: string): number {
  return new TextEncoder().encode(headerValue).length;
}

export function assertPaymentRequiredHeaderSize(headerValue: string): void {
  if (paymentRequiredHeaderBytes(headerValue) >= PAYMENT_REQUIRED_MAX_BYTES) {
    throw new Error('PAYMENT-REQUIRED header exceeds 8 KB');
  }
}
