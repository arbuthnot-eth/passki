/**
 * Passki compact capability index + Cloudflare Code-Mode MCP tools.
 *
 * Inspired by Cloudflare's Code-Mode MCP pattern: instead of loading dozens of separate tool schemas into an
 * agent's context, expose the whole Passki API / CLI / MCP catalog as one compact index with two tools:
 *
 *   passki_search_capabilities  — keyword / category search returning exact endpoints, methods, $ pricing and
 *                                 auth / KYA requirements (a few hundred tokens)
 *   passki_execute_capability   — safe executor: "plan" (default) returns the exact request without sending it;
 *                                 "execute" performs only allowlisted, read-only public GET calls on passki.xyz
 *                                 (or relative /api/... paths). Strict SSRF guard: nothing else is ever fetched.
 *
 * Served as GET /api/capabilities.json and on the hosted /mcp server; mirrored by the passki-agent stdio MCP.
 */

export const CAPABILITIES_VERSION = 'passki-capabilities/v1';
export const PASSKI_ORIGIN = 'https://passki.xyz';

export type CapabilityCategory =
  | 'suipay'
  | 'stealth'
  | 'identity'
  | 'dwallet'
  | 'agent-cards'
  | 'kya'
  | 'receipts'
  | 'workers-ai'
  | 'x402'
  | 'meta';

export type ExecuteMode = 'read' | 'plan' | 'none';

export interface CapabilityParam {
  name: string;
  in: 'path' | 'query' | 'body';
  required?: boolean;
  /** Named validator applied before the value is placed in a URL or body. */
  check?: ParamCheck;
  example?: string;
  description?: string;
}

export interface CapabilityEndpoint {
  method: 'GET' | 'POST';
  path: string;
  params?: CapabilityParam[];
  /** read = allowlisted public GET that passki_execute_capability may call; plan = describe only. */
  execute: ExecuteMode;
  note?: string;
}

export interface Capability {
  id: string;
  category: CapabilityCategory;
  title: string;
  summary: string;
  endpoints: CapabilityEndpoint[];
  cli?: string[];
  mcp?: string[];
  /** Price per call in $ (human formatted, e.g. "$0.00", "$0.005 per query"). */
  priceUsd: string;
  auth: string;
  kya: string;
  keywords: string[];
}

const palias: CapabilityParam = { name: 'name', in: 'path', required: true, check: 'label', example: 'juno-agent', description: 'Palias label, e.g. juno-agent or juno-agent.passki.eth' };

export const CAPABILITIES: readonly Capability[] = [
  {
    id: 'capabilities.index', category: 'meta', title: 'Capability index',
    summary: 'This compact machine-readable catalog of the Passki stack.',
    endpoints: [{ method: 'GET', path: '/api/capabilities.json', execute: 'read' }],
    mcp: ['passki_search_capabilities', 'passki_execute_capability'],
    priceUsd: '$0.00', auth: 'none (public)', kya: 'optional', keywords: ['catalog', 'discovery', 'code-mode', 'index'],
  },
  {
    id: 'suipay.pay', category: 'suipay', title: 'SuiPay / Sui Agent Payments',
    summary: 'Pay SuiPay MPP merchants in USDC on Sui mainnet from a $-capped grant delegated to the agent ML-DSA-65 key; optional Passki-sponsored gas.',
    endpoints: [{ method: 'POST', path: '/api/sponsor-gas', execute: 'none', note: 'Sponsors gas for SuiPay delegate settlements; policy-checked.' }],
    cli: ['passki-agent fetch <agent> <url> --suipay-grant <id> [--max-price-usd $] [--sponsor-gas]', 'passki-agent suipay-grant <agent> <grantId>'],
    mcp: ['passki_suipay_fetch', 'passki_suipay_grant_status', 'passki_suipay_create_grant'],
    priceUsd: 'merchant price in $ (e.g. $0.005 per Sui gateway AI call)', auth: 'ML-DSA-65 grant delegate signature', kya: 'optional RFC 9421',
    keywords: ['suipay', 'mpp', 'grant', 'delegate', 'usdc', 'sponsor', 'agent payments'],
  },
  {
    id: 'suipay.deepseek-v41-flash', category: 'suipay', title: 'Paid AI models (SuiPay or Base x402)',
    summary: 'Paid chat completions for deepseek-v4.1-flash-1214, glm-5.3, inkling-2-small, qwen3.8-27b, gpt-oss-120b, claude-haiku-5.5, claude-sonnet-5.6, claude-opus-5.6, gpt-5.6-luna, gpt-5.6-terra, grok-4.7, gemma-4-26b-a4b-it, gemma-4-31b-it, and glm-5.4. Switch with body.model on POST /api/ai/v1/openrouter/chat/completions. Gated by SuiPay MPP (Sui mainnet) and x402 v2 (Base mainnet USDC eip155:8453).',
    endpoints: [
      { method: 'GET', path: '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214', execute: 'read', note: 'Terms, availability, and SuiPay / Base x402 payment instructions.' },
      { method: 'POST', path: '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214', execute: 'plan', note: 'Body { prompt } or { messages, model?, stream? }; 402 advertises SuiPay (WWW-Authenticate) and Base USDC x402 v2 (PAYMENT-REQUIRED, $0.005 USDC). Retry with Authorization: Payment <proof> (Sui), PAYMENT-SIGNATURE (Base x402), or X-Passki-Pass / Bearer <secret>.' },
      { method: 'POST', path: '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash', execute: 'plan', note: 'Prepay 100 DeepSeek calls for $0.50 USDC (SuiPay or Base USDC x402), valid 30 days. :hash is the SHA-256 of a random secret (openssl rand -hex 32, hashed as text). Keep it safe: it cannot be recovered.' },
      { method: 'GET', path: '/api/ai/v1/openrouter/chat/completions', execute: 'read', note: 'Paid switcher terms and the full paid model list with $ prices.' },
      { method: 'POST', path: '/api/ai/v1/openrouter/chat/completions', execute: 'plan', note: 'OpenAI-compatible paid switcher. Body { model?, prompt|messages, tools?, tool_choice?, stream? }. Default model deepseek-v4.1-flash-1214. 402 uses that model\'s USDC price; verified KYA agents get the declared-agent discount.' },
      { method: 'POST', path: '/api/ai/v1/openrouter/:model', execute: 'plan', note: 'Paid call for one registered slug or alias, e.g. claude-sonnet-5.6 or anthropic/claude-sonnet-5.6. Unknown models return 404.' },
    ],
    cli: ['passki-agent fetch <agent> https://passki.xyz/api/ai/v1/openrouter/chat/completions --method POST --data \'{"model":"deepseek-v4.1-flash-1214","prompt":"..."}\' --suipay-grant <id> --stealth --sponsor-gas'],
    mcp: ['passki_suipay_fetch'],
    priceUsd: '$0.005–$0.06 per call by model, or $0.50 for 100 prepaid DeepSeek calls (USDC on Sui mainnet or Base mainnet eip155:8453)',
    auth: 'SuiPay Authorization: Payment <proof> (Sui), x402 PAYMENT-SIGNATURE (Base USDC), or prepaid DeepSeek pass; GET terms public',
    kya: 'RFC 9421 Signature/Signature-Input boundary headers on every response; strict via X-Passki-Require-KYA: strict. Verified agents pay the declared-agent price.',
    keywords: ['deepseek', 'deepseek-v4.1-flash-1214', 'claude-sonnet-5.6', 'grok-4.7', 'gpt-5.6-terra', 'inkling-2-small', 'glm-5.3', 'gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'openrouter', 'suipay', 'x402', 'base', 'eip155:8453', 'ai', 'chat', 'completions', 'paid', 'stealth', 'usdc'],
  },
  {
    id: 'suipay.stealth', category: 'stealth', title: 'Stealth SuiPay',
    summary: 'Settle SuiPay as an app-scoped (per-merchant) ML-DSA-65 stealth address so the merchant and payment tx never see the main palias address.',
    endpoints: [],
    cli: ['passki-agent suipay stealth-address <agent> <scope>', 'passki-agent fetch <agent> <url> --suipay-grant <id> --stealth [--stealth-scope S] [--sponsor-gas]'],
    mcp: ['passki_suipay_stealth_address', 'passki_suipay_create_grant'],
    priceUsd: 'merchant price in $', auth: 'stealth ML-DSA-65 key derived from the agent seed (HKDF)', kya: 'optional',
    keywords: ['stealth', 'privacy', 'unlinkable', 'per-merchant', 'suipay'],
  },
  {
    id: 'stealth.app-address', category: 'stealth', title: 'Per-app stealth addresses',
    summary: 'App-scoped Sui address and ERC-5564 EVM stealth address for an app/domain.',
    endpoints: [
      { method: 'GET', path: '/api/stealth/derive/:handle', params: [{ name: 'handle', in: 'path', required: true, check: 'label', example: 'brando' }], execute: 'read' },
    ],
    mcp: ['passki_stealth_address'],
    priceUsd: '$0.00', auth: 'none (public derivation metadata)', kya: 'optional', keywords: ['stealth', 'erc-5564', 'per-app'],
  },
  {
    id: 'identity.pq-name', category: 'identity', title: 'Post-quantum ML-DSA-65 identity',
    summary: 'Look up a palias and its ML-DSA-65 (FIPS 204) post-quantum Sui address; verify PQ signatures.',
    endpoints: [
      { method: 'GET', path: '/api/pq/name/:name', params: [palias], execute: 'read' },
      { method: 'POST', path: '/api/pq/verify', execute: 'plan', note: 'Verify an ML-DSA-65 signature.' },
    ],
    cli: ['passki-agent whoami <agent>'],
    mcp: ['passki_agent_whoami'],
    priceUsd: '$0.00', auth: 'none (public)', kya: 'optional', keywords: ['ml-dsa', 'ml-dsa-65', 'post-quantum', 'pq', 'fips 204', 'palias', 'identity'],
  },
  {
    id: 'identity.resolve', category: 'identity', title: 'SuiNS / ENS palias resolution',
    summary: 'Resolve a palias (<name>.passki.eth) or agent handle to its addresses across chains; SuiNS <name>.sui resolution.',
    endpoints: [
      { method: 'GET', path: '/api/agent/resolve/:handle', params: [{ name: 'handle', in: 'path', required: true, check: 'label', example: 'juno-agent' }], execute: 'read' },
    ],
    mcp: ['passki_resolve_suins', 'passki_mvr_resolve'],
    priceUsd: '$0.00', auth: 'none (public)', kya: 'optional', keywords: ['resolve', 'suins', 'ens', 'ensv2', 'palias', 'subname', 'address'],
  },
  {
    id: 'identity.grpc', category: 'identity', title: 'Native gRPC PasskiService',
    summary: 'Call passki.v1.PasskiService over native HTTP/2 gRPC or gRPC-Web: Health, Resolve, Quote, and Call. Schema at /passki.proto.',
    endpoints: [
      { method: 'GET', path: '/passki.proto', execute: 'read', note: 'Canonical proto3 schema for passki.v1.PasskiService.' },
      { method: 'POST', path: '/passki.v1.PasskiService/Health', execute: 'plan', note: 'gRPC-Web or native gRPC Health.' },
      { method: 'POST', path: '/passki.v1.PasskiService/Resolve', execute: 'plan', note: 'gRPC-Web or native gRPC Resolve.' },
      { method: 'POST', path: '/passki.v1.PasskiService/Quote', execute: 'plan', note: 'gRPC-Web or native gRPC Quote.' },
      { method: 'POST', path: '/passki.v1.PasskiService/Call', execute: 'plan', note: 'gRPC-Web or native gRPC Call for a callable name.' },
    ],
    priceUsd: '$0.00', auth: 'none (public)', kya: 'optional',
    keywords: ['grpc', 'grpc-web', 'protobuf', 'passki.proto', 'passkiservice', 'health', 'resolve', 'quote', 'call'],
  },
  {
    id: 'x402.callable-names', category: 'x402', title: 'Callable names',
    summary: 'Every name.passki.eth can expose POST /call/:name. Unpaid requests return x402 v2 402 with bazaar metadata and payeeBinding to that palias. Payment goes to the name owner. GET /call/:name returns the schema.',
    endpoints: [
      { method: 'GET', path: '/call/:name', params: [palias], execute: 'plan', note: 'Public schema: price, description, input/output, handler.' },
      { method: 'POST', path: '/call/:name', params: [palias], execute: 'plan', note: '402 until paid with Sui x402 or SuiPay. Then the handler runs and a signed receipt is returned.' },
    ],
    cli: ['passki-agent call <name> <input> --as <agent>'],
    priceUsd: '$ set by the name owner (USDC and/or SUI)', auth: 'x402 PAYMENT-SIGNATURE or SuiPay Authorization: Payment', kya: 'optional; payeeBinding names the palias so agents can verify payTo before paying',
    keywords: ['call', 'callable', 'name', 'agent', 'x402', 'bazaar', 'payee', 'brando'],
  },
  {
    id: 'identity.owner-dashboard', category: 'identity', title: 'Owner dashboard',
    summary: 'Signed-in name owners open /me to see call price, inbox postage, spend mandates, shows, and license receipts in one place.',
    endpoints: [{ method: 'GET', path: '/me', execute: 'plan', note: 'HTML dashboard. Sign in with Passki in the browser.' }],
    priceUsd: '$0.00', auth: 'Sign in with Passki as the name owner', kya: 'n/a',
    keywords: ['dashboard', 'owner', 'me', 'settings', 'receipts', 'earnings'],
  },
  {
    id: 'identity.sign-in', category: 'identity', title: 'Sign in with Passki',
    summary: 'Agents sign a site challenge (domain + nonce) with their ML-DSA-65 key; sites verify at /api/auth/verify.',
    endpoints: [{ method: 'POST', path: '/api/auth/verify', execute: 'plan' }],
    mcp: ['passki_sign_in', 'passki_sign_in_challenge', 'passki_verify_sign_in'],
    priceUsd: '$0.00', auth: 'ML-DSA-65 signature', kya: 'n/a', keywords: ['sign in', 'siwp', 'login', 'auth'],
  },
  {
    id: 'dwallet.ika', category: 'dwallet', title: 'Ika 2PC-MPC cross-chain dWallets',
    summary: 'Sign for ETH, Base, BTC, SOL and other chains with an aliasable Ika dWallet under a $ spend policy; keys never assembled.',
    endpoints: [],
    mcp: ['passki_dwallet_sign'],
    cli: ['passki-agent dwallet create <agent> [--curve both]'],
    priceUsd: 'Ika network fee in $', auth: 'agent ML-DSA-65 approval + dWallet policy', kya: 'optional',
    keywords: ['ika', 'dwallet', '2pc-mpc', 'mpc', 'cross-chain', 'base', 'ethereum', 'bitcoin'],
  },
  {
    id: 'agent-cards.status', category: 'agent-cards', title: 'Ephemeral $-capped agent cards & passkey step-up',
    summary: 'Agent cards (ac-...) with $ budget, per-transaction $ cap and passkey step-up threshold; spends above the threshold need the owner passkey.',
    endpoints: [
      { method: 'GET', path: '/api/agent-cards/:cardId', params: [{ name: 'cardId', in: 'path', required: true, check: 'cardId', example: 'ac-...' }], execute: 'read' },
      { method: 'GET', path: '/api/agent-cards/step-up/:stepUpId', params: [{ name: 'stepUpId', in: 'path', required: true, check: 'stepUpId', example: 'su-...' }], execute: 'read' },
      { method: 'POST', path: '/api/agent-cards/:cardId/authorize', execute: 'plan', note: 'Authorize a $ spend; may return step_up_required.' },
      { method: 'POST', path: '/api/agent-cards', execute: 'none', note: 'Create a card (owner passkey).' },
    ],
    mcp: ['passki_agent_card_status'],
    priceUsd: '$0.00 (card budget is set in $)', auth: 'owner passkey for create/approve; agent for authorize', kya: 'optional',
    keywords: ['agent card', 'card', 'budget', 'cap', 'step-up', 'step up', 'passkey', 'human approval'],
  },
  {
    id: 'kya.risk-gate', category: 'kya', title: 'RFC 9421 KYA Risk Gate',
    summary: 'Classify a request as declared_verified / declared_web_bot_auth / declared_unverified / undeclared_agent / human_browser with a 0-100 risk score; JWKS per palias.',
    endpoints: [
      { method: 'GET', path: '/api/kya/jwks/:name', params: [palias], execute: 'read' },
      { method: 'POST', path: '/api/kya/verify', execute: 'plan', note: 'Body { method, url, headers, body?, maxAutonomousUsd? }.' },
    ],
    mcp: ['passki_kya_sign_request'],
    priceUsd: '$0.00', auth: 'RFC 9421 ML-DSA-65 Signature + Signature-Input (tag passki-kya-v1)', kya: 'this is the KYA gate',
    keywords: ['kya', 'know your agent', 'rfc 9421', 'rfc9421', 'risk', 'signature', 'jwks', 'boundary'],
  },
  {
    id: 'kya.web-bot-auth-directory', category: 'kya', title: 'Web Bot Auth key directory',
    summary: 'RFC 9421 / Cloudflare Web Bot Auth Ed25519 public keys as a JWK Set. Agents sign outbound requests with Signature-Agent, Signature-Input and Signature (tag web-bot-auth).',
    endpoints: [
      { method: 'GET', path: '/.well-known/http-message-signatures-directory', execute: 'read' },
      { method: 'POST', path: '/api/web-bot-auth/keys', execute: 'none', note: 'Register an Ed25519 public key. Requires an RFC 9421 ML-DSA-65 KYA signature for the palias.' },
    ],
    cli: ['passki-agent sign-request --method GET --url <url>'],
    priceUsd: '$0.00', auth: 'none for the directory; palias KYA signature to register a key', kya: 'optional',
    keywords: ['web bot auth', 'rfc 9421', 'http message signatures', 'ed25519', 'signature-agent', 'directory'],
  },
  {
    id: 'mandates.spend', category: 'agent-cards', title: 'Passkey-signed agent spend mandates',
    summary: 'A human signs a daily and total cap, allowed payees and categories (AI, search, license, call, inbox) and expiry for an agent with a passkey. Passki stores the mandate and returns 403 when a signed agent pays outside it. The owner can revoke any time at /mandates.',
    endpoints: [
      { method: 'GET', path: '/api/mandates/agent/:agent', params: [{ name: 'agent', in: 'path', required: true, check: 'label', example: 'juno-agent' }], execute: 'read' },
      { method: 'GET', path: '/api/mandates/owner/:owner', params: [{ name: 'owner', in: 'path', required: true, check: 'label', example: 'brando' }], execute: 'read' },
      { method: 'POST', path: '/api/mandates/check', execute: 'plan', note: 'Dry-run a proposed spend against the agent mandate.' },
      { method: 'POST', path: '/api/mandates', execute: 'none', note: 'Create a mandate (owner passkey assertion over the mandate hash).' },
    ],
    cli: ['passki-agent mandate show <agent>', 'passki-agent mandate check <agent> --amount N --payee P --category ai|search|license|call|inbox'],
    priceUsd: '$0.00', auth: 'owner passkey to create/revoke; reads public', kya: 'enforced when a signed agent pays Passki',
    keywords: ['mandate', 'budget', 'cap', 'passkey', 'spend', 'revoke', 'ap2', 'allowlist'],
  },
  {
    id: 'agent-accounts.loss-capped', category: 'agent-cards', title: 'Passki agent accounts (loss-capped, not FDIC insured)',
    summary: 'One view per agent: the passkey mandate, any linked Sui Agent Payments (SuiPay) grant read from Sui mainnet (budget, per-payment cap, expiry, state), recourse, and the ML-DSA-65 post-quantum key bound to the name. States plainly which losses are capped by code, which are recoverable, and that the account is not FDIC insured.',
    endpoints: [
      { method: 'GET', path: '/accounts/:agent', execute: 'read', note: 'HTML page.' },
      { method: 'GET', path: '/api/accounts/:agent', execute: 'read', note: 'JSON, passki-agent-account/v1.' },
      { method: 'POST', path: '/api/mandates/:id/suipay-grant/challenge', execute: 'plan', note: 'Owner passkey challenge to link or unlink a SuiPay grant.' },
      { method: 'POST', path: '/api/mandates/:id/suipay-grant', execute: 'none', note: 'Link (grantId) or unlink (grantId null) a SuiPay mainnet USDC grant with the owner passkey assertion.' },
      { method: 'GET', path: '/api/mandates/:id/suipay-grant?owner=', execute: 'read' },
    ],
    cli: ['passki-agent suipay catalog [query]', 'passki-agent suipay pay <agent> <serviceId> --category ai|search|license|call|inbox [--dry-run] --suipay-grant <id>'],
    priceUsd: '$0.00', auth: 'owner passkey to link a grant; reads public', kya: 'n/a',
    keywords: ['agent account', 'loss-capped', 'suipay', 'sui agent payments', 'grant', 'post-quantum', 'ml-dsa-65', 'not fdic insured'],
  },
  {
    id: 'suipay.seller-dialects', category: 'suipay', title: 'Pay Passki endpoints with Sui Agent Payments (MPP and x402 dialects)',
    summary: 'Paid calls (/call/:name), inbox postage bonds (/api/email/bond/:bondId) and paid show episodes return 402 with one SuiPay USDC offer in both dialects: MPP WWW-Authenticate and an x402 accepts[] entry with scheme "suipay". Retry with Authorization: Payment <proof> or PAYMENT-SIGNATURE carrying the suipay payload. The settlement digest is checked on Sui mainnet (pinned package, recipient, amount, sender) and accepted once; unknown or fake digests are refused.',
    endpoints: [
      { method: 'POST', path: '/call/:name', execute: 'plan' },
      { method: 'GET', path: '/api/email/bond/:bondId', execute: 'read' },
      { method: 'GET', path: '/api/shows/:series/episodes/:episode', execute: 'plan' },
    ],
    priceUsd: 'from $0.005 (endpoint price in its 402)', auth: 'SuiPay settlement proof', kya: 'optional',
    keywords: ['suipay', 'mpp', 'x402', '402', 'usdc', 'settlement', 'dialect'],
  },
  {
    id: 'agent-human.status', category: 'kya', title: 'Agents approved by a human passkey',
    summary: 'Shows whether an agent key was approved with a passkey that reported checking its user (fingerprint, face or PIN). It does not prove who they are.',
    endpoints: [
      { method: 'GET', path: '/api/agent-human/agent/:name', params: [palias], execute: 'read' },
      { method: 'POST', path: '/api/agent-human/request', execute: 'none', note: 'Ask a human for approval (agent-signed).' },
    ],
    cli: ['passki-agent human request|status|unlink <agent>'],
    mcp: ['passki_human_status'],
    priceUsd: '$0.00', auth: 'agent ML-DSA-65 to request; human passkey to approve; reads public', kya: 'reported by /api/kya/verify as human',
    keywords: ['human', 'passkey', 'approval', 'kya', 'know your agent', 'owner'],
  },
  {
    id: 'receipts.log', category: 'receipts', title: 'One signature per window of receipts',
    summary: 'An agent signs a whole window of receipts at once and posts only the signed, numbered summary. Any single receipt can be proven against it.',
    endpoints: [
      { method: 'GET', path: '/api/receipts/log/:name', params: [palias], execute: 'read' },
      { method: 'POST', path: '/api/receipts/log', execute: 'none', note: 'Post the next signed window.' },
    ],
    cli: ['passki-agent receipts log|sync|prove <agent>', 'passki-agent receipts check <proof.json>'],
    mcp: [],
    priceUsd: '$0.00', auth: 'agent ML-DSA-65 signature to post; reads public', kya: 'optional',
    keywords: ['receipt', 'receipts', 'log', 'merkle', 'batch', 'window', 'checkpoint', 'proof', 'micropayment'],
  },
  {
    id: 'receipts.anchor', category: 'receipts', title: 'Server-verified receipt anchoring',
    summary: 'Anchor a signed ML-DSA-65 receipt batch on Passki and fetch / verify anchored batches.',
    endpoints: [
      { method: 'GET', path: '/api/receipts/batch/:batchId', params: [{ name: 'batchId', in: 'path', required: true, check: 'batchId', example: 'rb-...' }], execute: 'read' },
      { method: 'GET', path: '/api/receipts/agent/:name', params: [palias], execute: 'read' },
      { method: 'POST', path: '/api/receipts/batch', execute: 'none', note: 'Submit a signed batch.' },
    ],
    cli: ['passki-agent verify-receipt <blobId|rb-...|file> [--online]', 'passki-agent receipts flush <agent> --passki-anchor'],
    mcp: ['passki_verify_receipt', 'passki_receipt_batch_status', 'passki_flush_receipt_batch'],
    priceUsd: '$0.00', auth: 'ML-DSA-65 batch signature to anchor; reads public', kya: 'optional',
    keywords: ['receipt', 'receipts', 'anchor', 'batch', 'walrus', 'verify'],
  },
  {
    id: 'receipts.retention', category: 'receipts', title: 'Verified-human retention receipts',
    summary: 'Passkey viewers attest they watched an episode. Series rank by who returns for episode 2, using the Wilson lower bound. Public leaderboard and per-series stats; creators sign ML-DSA-65 stats receipts.',
    endpoints: [
      { method: 'GET', path: '/api/shows/leaderboard', execute: 'read' },
      { method: 'GET', path: '/api/shows/:id/stats', params: [{ name: 'id', in: 'path', required: true, check: 'seriesId', example: 'passki-returns' }], execute: 'read' },
      { method: 'GET', path: '/api/shows/:id/receipt', params: [{ name: 'id', in: 'path', required: true, check: 'seriesId', example: 'passki-returns' }], execute: 'read' },
      { method: 'POST', path: '/api/shows/:id/views', execute: 'plan', note: 'Passkey sign-in required. Body { episodeId, watchPercent, login }.' },
    ],
    priceUsd: '$0.00', auth: 'passkey Sign in with Passki to attest; reads public', kya: 'optional',
    keywords: ['retention', 'shows', 'episode', 'leaderboard', 'wilson', 'passkey', 'sybil', 'receipt', 'creator'],
  },
  {
    id: 'workers-ai.models', category: 'workers-ai', title: 'Cloudflare Workers AI model catalog',
    summary: 'Open-weight models on Cloudflare Workers AI with $ per-call pricing, payment requirements and supported KYA headers.',
    endpoints: [{ method: 'GET', path: '/api/ai/v1/models', execute: 'read' }],
    priceUsd: '$0.00 per call (free within daily token quota)', auth: 'none', kya: 'boundary KYA headers on every response',
    keywords: ['ai', 'models', 'workers ai', 'llama', 'qwen', 'deepseek', 'gemma', 'open-weight', 'cloudflare'],
  },
  {
    id: 'workers-ai.chat', category: 'workers-ai', title: 'Cloudflare Workers AI chat completions',
    summary: 'OpenAI-compatible chat completions (JSON and stream: true SSE, compatible with Brave Leo BYOM) on open-weight models. Boundary KYA enriches every response; X-Passki-Require-KYA: strict requires declared ML-DSA-65 identity.',
    endpoints: [
      { method: 'POST', path: '/api/ai/v1/chat/completions', execute: 'plan', note: 'Body { model, messages, max_tokens?, stream? }; supports SSE streaming and $0.50 prepaid passes via Authorization: Bearer <secret> (16 KB prompt cap, 1x models).' },
      { method: 'GET', path: '/api/ai/v1/usage', execute: 'plan', note: 'Caller usage; signed agents sign an empty body.' },
    ],
    priceUsd: '$0.00 per call (free within daily token quota), or $0.50 prepaid pass (100 calls)', auth: 'optional Authorization: Bearer <pass-secret> (prepaid pass) or X-Passki-Name/-Address/-Timestamp/-Signature (ML-DSA-65) for a higher quota',
    kya: 'RFC 9421 Signature/Signature-Input; response X-Passki-KYA-Decision, X-Passki-KYA-Agent, X-Passki-KYA-Risk-Score; strict via X-Passki-Require-KYA: strict',
    keywords: ['ai', 'chat', 'completions', 'inference', 'workers ai', 'llm', 'cloudflare', 'boundary', 'stream', 'sse', 'brave', 'leo', 'byom'],
  },
  {
    id: 'inbox.postage', category: 'x402', title: 'Paid inbox postage',
    summary: 'Strangers pay USDC postage to reach name@passki.xyz. Owner page /inbox/{handle}. The bond reply links to /pay/email/{bondId}. Agents verify payeeBinding, pay on Sui, and release the held message. A reply credits the postage back.',
    endpoints: [
      { method: 'GET', path: '/inbox/:handle', params: [palias], execute: 'plan', note: 'Owner paid inbox page. Strangers pay postage; approved senders get through free.' },
      { method: 'GET', path: '/api/email/bond/:bondId', execute: 'plan', note: 'Public held-message view (sender, subject, price). HTTP 402 with PAYMENT-REQUIRED when still held. Never returns the body. :bondId is bond_ plus 24 hex chars.' },
      { method: 'POST', path: '/api/email/bond/release', execute: 'plan', note: 'Body { handle, bondId, proof: { paymentId, txDigest, network, amountUsdc, payer, signature } }. Paying releases the message.' },
    ],
    cli: ['passki-agent inbox-pay <agent> <bondId|payUrl>'],
    mcp: ['passki_inbox_pay'],
    priceUsd: 'inbox postage set by the owner (default $0.05 USDC)', auth: 'payer signs Release Passki email bond <bondId>', kya: 'verifyX402Payee checks payeeBinding before pay',
    keywords: ['inbox', 'email', 'postage', 'bond', 'x402', 'suipay', 'payee'],
  },
  {
    id: 'x402.fetch', category: 'x402', title: 'x402 payments (Sui / Base)',
    summary: 'Pay HTTP 402 resources in USDC on Sui or Base (EIP-3009) under a $ max price. Challenges include compact x402 v2 extensions.bazaar discovery metadata. When payTo belongs to a Passki palias, accepts[].extra names that palias so agents can verify the payee before signing.',
    endpoints: [{ method: 'GET', path: '/.well-known/x402.json', execute: 'read' }],
    cli: ['passki-agent fetch <agent> <url> [--max-price-usd $] [--prefer-network base]'],
    mcp: ['passki_x402_fetch', 'brave_search_x402'],
    priceUsd: 'resource price in $ (e.g. ~$0.005 Base USDC per Brave Search query)', auth: 'agent payment signature', kya: 'optional; verifyX402Payee checks palias payTo binding before pay',
    keywords: ['x402', '402', 'payment', 'base', 'eip-3009', 'brave search', 'bazaar', 'payee', 'palias'],
  },
  {
    id: 'meta.doctor', category: 'meta', title: 'Agent doctor scorecard',
    summary: 'Read-only live scorecard of the Passki stack with live $ quotes.',
    endpoints: [{ method: 'GET', path: '/api/health', execute: 'read' }],
    cli: ['passki-agent doctor [agent] [--json]'],
    mcp: ['passki_doctor'],
    priceUsd: '$0.00', auth: 'none', kya: 'optional', keywords: ['doctor', 'health', 'status', 'scorecard'],
  },
  {
    id: 'meta.mcp', category: 'meta', title: 'Hosted MCP server',
    summary: 'Streamable HTTP MCP at /mcp, including the Code-Mode search + execute tools.',
    endpoints: [{ method: 'GET', path: '/.well-known/mcp.json', execute: 'read' }],
    priceUsd: '$0.00', auth: 'none', kya: 'optional', keywords: ['mcp', 'tools', 'code-mode'],
  },
];

export const CAPABILITY_CATEGORIES: readonly CapabilityCategory[] =
  ['suipay', 'stealth', 'identity', 'dwallet', 'agent-cards', 'kya', 'receipts', 'workers-ai', 'x402', 'meta'];

// ── Parameter validators ────────────────────────────────────────────────────

export type ParamCheck = 'label' | 'cardId' | 'stepUpId' | 'batchId' | 'seriesId';

const CHECKS: Record<ParamCheck, RegExp> = {
  label: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.(?:passki\.eth|sui))?$/,
  cardId: /^ac-[a-z0-9]{16}$/,
  stepUpId: /^su-[a-z0-9]{16}$/,
  batchId: /^rb-[0-9TZ]{16}-[0-9a-f]{16}$/,
  seriesId: /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/,
};

/** Validate and normalize one path parameter; null when it fails its allowlist check. */
export function safeParam(check: ParamCheck, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let v = raw.trim().toLowerCase();
  if (check === 'cardId' || check === 'stepUpId' || check === 'batchId' || check === 'seriesId') v = raw.trim();
  if (check === 'label') v = v.replace(/^@+/, '').replace(/\.(passki\.eth|sui)$/, '');
  if (!CHECKS[check].test(v)) return null;
  return v;
}

// ── Index + search ──────────────────────────────────────────────────────────

export interface CallableNameIndexEntry {
  label: string;
  name: string;
  description: string;
  handler: string;
  priceUsdcMicros: number;
  priceMist: number;
  call: string;
}

export function capabilityIndex(callableNames: CallableNameIndexEntry[] = []) {
  return {
    version: CAPABILITIES_VERSION,
    origin: PASSKI_ORIGIN,
    codeMode: {
      pattern: 'Cloudflare Code-Mode MCP: search the catalog, then execute, instead of loading every tool schema.',
      tools: ['passki_search_capabilities', 'passki_execute_capability'],
      mcp: PASSKI_ORIGIN + '/mcp',
      executePolicy: 'plan (default) describes the request; execute calls only allowlisted read-only GET endpoints on https://passki.xyz or relative /api/... paths.',
    },
    categories: CAPABILITY_CATEGORIES.map((c) => ({ id: c, count: CAPABILITIES.filter((x) => x.category === c).length })),
    count: CAPABILITIES.length,
    capabilities: CAPABILITIES,
    callableNames,
  };
}

export function handleCapabilitiesRequest(callableNames: CallableNameIndexEntry[] = []): Response {
  return new Response(JSON.stringify(capabilityIndex(callableNames), null, 2) + '\n', {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' },
  });
}

export interface SearchArgs { query?: unknown; category?: unknown; limit?: unknown }

function compactCapability(c: Capability) {
  return {
    id: c.id,
    category: c.category,
    title: c.title,
    summary: c.summary,
    endpoints: c.endpoints.map((e) => e.method + ' ' + e.path + (e.execute === 'read' ? ' [executable]' : '')),
    ...(c.cli?.length ? { cli: c.cli } : {}),
    ...(c.mcp?.length ? { mcp: c.mcp } : {}),
    priceUsd: c.priceUsd,
    auth: c.auth,
    kya: c.kya,
  };
}

/** Keyword / category search over the catalog. */
export function searchCapabilities(args: SearchArgs = {}) {
  const q = typeof args.query === 'string' ? args.query.trim().toLowerCase().slice(0, 200) : '';
  const cat = typeof args.category === 'string' ? args.category.trim().toLowerCase() : '';
  if (cat && !(CAPABILITY_CATEGORIES as readonly string[]).includes(cat)) {
    return { ok: false as const, error: 'Unknown category: ' + cat, categories: CAPABILITY_CATEGORIES };
  }
  const limitRaw = typeof args.limit === 'number' ? args.limit : Number(args.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 20) : 6;
  const terms = q.split(/[^a-z0-9.$-]+/).filter((t) => t.length > 1);
  const pool = CAPABILITIES.filter((c) => !cat || c.category === cat);
  const scored = pool.map((c) => {
    if (!terms.length) return { c, score: 1 };
    const idTitle = (c.id + ' ' + c.title + ' ' + c.category).toLowerCase();
    const kw = c.keywords.join(' ').toLowerCase();
    const rest = JSON.stringify([c.summary, c.endpoints, c.cli, c.mcp, c.auth, c.kya]).toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (idTitle.includes(t)) score += 3;
      else if (kw.includes(t)) score += 2;
      else if (rest.includes(t)) score += 1;
    }
    return { c, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  const results = scored.slice(0, limit).map((x) => compactCapability(x.c));
  return {
    ok: true as const,
    query: q,
    ...(cat ? { category: cat } : {}),
    total: scored.length,
    results,
    hint: 'Call passki_execute_capability with { id, endpoint?, params?, mode?: "plan"|"execute" }. Endpoints marked [executable] are read-only GETs.',
  };
}

// ── SSRF guard ──────────────────────────────────────────────────────────────

const ALLOWED_HOSTS = new Set(['passki.xyz', 'www.passki.xyz']);

export type SafeTarget = { ok: true; path: string; url: string } | { ok: false; error: string };

/**
 * Accept only a relative "/..." path or an https URL on passki.xyz / www.passki.xyz (default port, no credentials).
 * Everything else (other hosts, http, IP literals, protocol-relative //host, backslashes, encoded separators) is refused.
 */
export function safePasskiTarget(input: unknown): SafeTarget {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: 'target must be a non-empty string' };
  const s = input.trim();
  if (s.length > 2048) return { ok: false, error: 'target too long' };
  if (/[\\\s\x00-\x1f]/.test(s)) return { ok: false, error: 'target contains whitespace, control characters or backslashes' };
  if (/%2f|%5c|%00|%0a|%0d/i.test(s)) return { ok: false, error: 'target contains encoded separators' };
  let path: string;
  if (s.startsWith('/')) {
    if (s.startsWith('//')) return { ok: false, error: 'protocol-relative URLs are not allowed' };
    path = s;
  } else {
    let u: URL;
    try { u = new URL(s); } catch { return { ok: false, error: 'target is not a valid URL or relative path' }; }
    if (u.protocol !== 'https:') return { ok: false, error: 'only https://passki.xyz is allowed' };
    if (u.username || u.password) return { ok: false, error: 'credentials in URLs are not allowed' };
    if (u.port) return { ok: false, error: 'non-default ports are not allowed' };
    if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) return { ok: false, error: 'host not allowed: only passki.xyz' };
    path = u.pathname + u.search;
  }
  if (path.includes('..')) return { ok: false, error: 'path traversal is not allowed' };
  if (path.includes('#')) return { ok: false, error: 'fragments are not allowed' };
  return { ok: true, path, url: PASSKI_ORIGIN + path };
}

/** Match a concrete path (no query) against a "/a/:b" template; returns params or null. */
function matchTemplate(template: string, pathname: string): Record<string, string> | null {
  const t = template.split('/');
  const p = pathname.split('/');
  if (t.length !== p.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < t.length; i++) {
    const ts = t[i]!;
    if (ts.startsWith(':')) {
      try { out[ts.slice(1)] = decodeURIComponent(p[i]!); } catch { return null; }
    } else if (ts !== p[i]) return null;
  }
  return out;
}

// ── Execute ─────────────────────────────────────────────────────────────────

export interface ExecuteArgs {
  id?: unknown;
  endpoint?: unknown;
  params?: unknown;
  mode?: unknown;
  url?: unknown;
  body?: unknown;
}

export interface ExecuteOptions {
  fetchFn?: typeof fetch;
  /** Max response bytes returned (default 16 KiB). */
  maxBytes?: number;
}

function findEndpointByPath(method: string, pathname: string): { cap: Capability; ep: CapabilityEndpoint; pathParams: Record<string, string> } | null {
  for (const cap of CAPABILITIES) {
    for (const ep of cap.endpoints) {
      if (ep.method !== method) continue;
      const m = matchTemplate(ep.path, pathname);
      if (m) return { cap, ep, pathParams: m };
    }
  }
  return null;
}

function buildPath(ep: CapabilityEndpoint, params: Record<string, unknown>): { ok: true; path: string } | { ok: false; error: string } {
  let path = ep.path;
  for (const p of ep.params ?? []) {
    if (p.in !== 'path') continue;
    const raw = params[p.name];
    if (raw == null || raw === '') {
      if (p.required) return { ok: false, error: 'missing param: ' + p.name + (p.example ? ' (e.g. ' + p.example + ')' : '') };
      continue;
    }
    const safe = p.check ? safeParam(p.check, raw) : null;
    if (!safe) return { ok: false, error: 'invalid param ' + p.name };
    path = path.replace(':' + p.name, safe);
  }
  return { ok: true, path };
}

/**
 * Plan or execute one capability call. Never fetches anything outside the allowlist, never follows redirects,
 * never sends payment, signature or authorization headers.
 */
export async function executeCapability(args: ExecuteArgs = {}, opts: ExecuteOptions = {}) {
  const mode = args.mode == null || args.mode === '' ? 'plan' : String(args.mode);
  if (mode !== 'plan' && mode !== 'execute') return { ok: false as const, error: 'mode must be "plan" or "execute"' };
  const params = args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? args.params as Record<string, unknown> : {};

  let cap: Capability | undefined;
  let ep: CapabilityEndpoint | undefined;
  let path: string;

  if (args.url != null && args.url !== '') {
    const t = safePasskiTarget(args.url);
    if (!t.ok) return { ok: false as const, error: 'SSRF guard: ' + t.error };
    const method = typeof args.endpoint === 'string' && /^POST\b/i.test(args.endpoint.trim()) ? 'POST' : 'GET';
    const pathname = t.path.split('?')[0]!;
    const found = findEndpointByPath(method, pathname);
    if (!found) return { ok: false as const, error: 'not allowlisted: ' + method + ' ' + pathname + ' is not a catalog endpoint' };
    cap = found.cap; ep = found.ep; path = t.path;
    for (const p of ep.params ?? []) {
      if (p.in !== 'path') continue;
      const safe = p.check ? safeParam(p.check, found.pathParams[p.name]) : null;
      if (!safe) return { ok: false as const, error: 'invalid path param ' + p.name };
    }
  } else {
    if (typeof args.id !== 'string' || !args.id.trim()) return { ok: false as const, error: 'id (capability id) or url is required' };
    cap = CAPABILITIES.find((c) => c.id === args.id!.toString().trim());
    if (!cap) return { ok: false as const, error: 'unknown capability: ' + String(args.id), hint: 'use passki_search_capabilities' };
    if (!cap.endpoints.length) return { ok: false as const, error: cap.id + ' has no HTTP endpoint; use its CLI/MCP surface', cli: cap.cli ?? [], mcp: cap.mcp ?? [] };
    if (typeof args.endpoint === 'string' && args.endpoint.trim()) {
      const want = args.endpoint.trim().replace(/\s+/g, ' ');
      ep = cap.endpoints.find((e) => e.method + ' ' + e.path === want || e.path === want);
      if (!ep) return { ok: false as const, error: 'unknown endpoint for ' + cap.id, endpoints: cap.endpoints.map((e) => e.method + ' ' + e.path) };
    } else {
      ep = cap.endpoints[0]!;
    }
    const b = buildPath(ep, params);
    if (!b.ok) return { ok: false as const, error: b.error };
    path = b.path;
  }

  const request = {
    method: ep.method,
    path,
    url: PASSKI_ORIGIN + path,
    ...(ep.method === 'POST' && args.body !== undefined ? { body: args.body } : {}),
  };
  const base = {
    ok: true as const,
    id: cap.id,
    endpoint: ep.method + ' ' + ep.path,
    priceUsd: cap.priceUsd,
    auth: cap.auth,
    kya: cap.kya,
    executable: ep.execute === 'read',
    request,
  };
  if (mode === 'plan') return { ...base, mode: 'plan' as const, ...(ep.note ? { note: ep.note } : {}) };
  if (ep.execute !== 'read') {
    return { ok: false as const, error: 'not executable: ' + ep.method + ' ' + ep.path + ' is ' + (ep.execute === 'none' ? 'not available' : 'plan-only') + ' through passki_execute_capability', plan: { ...base, mode: 'plan' } };
  }
  const f = opts.fetchFn ?? fetch;
  const res = await f(request.url, { method: 'GET', redirect: 'manual', headers: { accept: 'application/json, text/plain;q=0.8' } });
  if (res.status >= 300 && res.status < 400) {
    return { ...base, mode: 'execute' as const, status: res.status, error: 'redirect refused by SSRF guard' };
  }
  const max = opts.maxBytes ?? 16 * 1024;
  const text = await res.text();
  const truncated = text.length > max;
  const slice = truncated ? text.slice(0, max) : text;
  let body: unknown = slice;
  if (!truncated) { try { body = JSON.parse(slice); } catch { body = slice; } }
  return { ...base, mode: 'execute' as const, status: res.status, truncated, body };
}

// ── MCP tool definitions (shared by hosted /mcp and passki-agent stdio MCP) ──

export const CODE_MODE_MCP_TOOLS = [
  {
    name: 'passki_search_capabilities',
    description: 'Code-Mode search over the full Passki API / CLI / MCP catalog (SuiPay, stealth, ML-DSA-65 identity, Ika dWallets, agent cards, KYA, receipts, Workers AI). Returns exact endpoints, methods, $ pricing and auth/KYA requirements in a few hundred tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords, e.g. "stealth suipay" or "kya"' },
        category: { type: 'string', enum: [...CAPABILITY_CATEGORIES], description: 'Optional category filter' },
        limit: { type: 'number', description: 'Max results (default 6, max 20)' },
      },
    },
  },
  {
    name: 'passki_execute_capability',
    description: 'Code-Mode executor for a capability found with passki_search_capabilities. mode "plan" (default) returns the exact request without sending it; mode "execute" performs only allowlisted read-only public GET calls on https://passki.xyz (or relative /api/... paths). Any other host, scheme or non-catalog path is refused.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Capability id, e.g. "identity.pq-name"' },
        endpoint: { type: 'string', description: 'Optional "METHOD /path" when the capability has several endpoints' },
        params: { type: 'object', description: 'Path params, e.g. { "name": "juno-agent" }' },
        mode: { type: 'string', enum: ['plan', 'execute'], description: 'Default "plan"' },
        url: { type: 'string', description: 'Alternative to id: a relative /api/... path or https://passki.xyz/... URL (must match a catalog endpoint)' },
        body: { type: 'object', description: 'Optional JSON body echoed in a plan for POST endpoints' },
      },
    },
  },
] as const;

export function isCodeModeTool(name: string): boolean {
  return name === 'passki_search_capabilities' || name === 'passki_execute_capability';
}

export async function callCodeModeTool(name: string, args: Record<string, unknown>, opts: ExecuteOptions = {}): Promise<unknown> {
  if (name === 'passki_search_capabilities') return searchCapabilities(args);
  if (name === 'passki_execute_capability') return executeCapability(args, opts);
  throw new Error('Unknown Code-Mode tool: ' + name);
}
