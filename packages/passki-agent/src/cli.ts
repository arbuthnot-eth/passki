#!/usr/bin/env node
/**
 * passki-agent — one command gives an AI agent a post-quantum wallet, a .passki.eth name and a login.
 *
 *   passki-agent create scout --description "Research agent"
 *   passki-agent whoami scout
 *   passki-agent sign-in scout --domain example.com --nonce 8f3k2m9q1z
 *   passki-agent sign scout "hello"
 *   passki-agent ai scout "Audit vitalik.eth" [--model llama-3.1-8b]
 *   passki-agent ai-usage scout
 *   passki-agent pay scout https://passki.xyz/api/license/brando/ep-1-notes   (pays real SUI; capped by --max-mist, default 0.1 SUI)
 *
 * Agentic one-liners:
 *   passki-agent init scout [--dev] [--parent whelm.eth] [--check-funds] [--no-claim]   key + name + dWallet hint + MCP config
 *   passki-agent fetch scout <url> --walrus-receipt      also store an ML-DSA-65 signed receipt on Walrus
 *   passki-agent verify-receipt <blobId|file> [--online] check a Walrus agent payment receipt or receipt batch
 *   passki-agent kya sign <agent> --method POST --url <url>   RFC 9421 ML-DSA-65 Know Your Agent headers
 *   passki-agent sign-request --method GET --url <url>        RFC 9421 Web Bot Auth headers (Ed25519, tag web-bot-auth)
 *   passki-agent doctor [agent] [--palias NAME] [--json]   read-only live scorecard of the whole stack
 *   passki-agent card status <cardId> | card authorize <agent> <cardId> ...   ephemeral $-capped agent cards + passkey step-up
 *   passki-agent card limits <cardId> [<owner> --hourly-usd <$> --daily-usd <$> ...]   rolling loss-limit circuit breakers
 *   passki-agent dispute open|status|list ...   signed payment disputes
 *   passki-agent receipts log|sync|prove|check ...      one signature per window of receipts, posted to a public numbered log
 *   passki-agent receipts status|flush <agent>        batched Walrus receipts (local $0 queue -> one signed blob)
 *   passki-agent memory key|remember|recall <agent> [text] --account <id>   long-term memory on Walrus
 *   passki-agent human request|status|unlink <agent>     link the agent to a human who approves it with a passkey
 *   passki-agent mcp --as scout                          MCP stdio server acting as the agent (Claude Code / Cursor / Grok Bot)
 *   passki-agent fetch scout <url> [--method POST --data '{..}' --header 'k: v' --prefer SUI --max-price N]   x402 auto-pay (Sui USDC)
 *   passki-agent challenge example.com                   issue a Sign in with Passki challenge
 *   passki-agent sign-in scout --domain example.com --nonce N [--stealth]
 *   passki-agent verify-sign-in --domain example.com --nonce N --message-file login.json [--local] [--allow-pseudonymous]
 *   passki-agent stealth-address scout --app example.com [--fresh]   unlinkable per-app Sui + EVM addresses
 *   passki-agent stealth-address --meta st:eth:0x…       one-time address for someone else's meta-address
 *
 * Personas (one owner, many free agent names):
 *   passki-agent persona grant brando --delegate scout --prefix scout- --max-claims 5 --expires-in 30d
 *   passki-agent persona grant --owner 0x… --delegate scout          (Grok Build operator: uses the operator token)
 *   passki-agent persona create scout scout-research --grant pg_…     (scout claims scout-research.passki.eth)
 *   passki-agent persona list brando                                  (or an 0x… owner address)
 *   passki-agent dwallet create <agent> [--curve both]   (the agent pays ~0.25 SUI + 4 IKA or ~0.10 USDC per dWallet; BTC/ETH and Solana)
 *   passki-agent persona revoke brando pg_… --cascade
 *
 * USDC bridge (Circle CCTP V2, native 1:1 between Ethereum, Base, Solana and Sui):
 *   passki-agent bridge quote --from base --to sui --amount 2.5 --recipient 0x…
 *   passki-agent bridge status base 0x<burn tx hash>
 *   passki-agent bridge complete base 0x<burn tx hash> [--as <agent>]   (the agent claims on Sui with its own key)
 *
 * Keys live in ~/.passki/agents/<name>.json (mode 600), or PASSKI_AGENT_DIR.
 * Operator token (skips the daily name limits): PASSKI_OPERATOR_TOKEN env var or
 * --operator-token-file <path>. Never pass the token itself as an argument.
 */
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline';
import {
  DEFAULT_API,
  PasskiAgent,
  agentKeyLabel,
  parseAgentName,
  createOperatorPersonaGrant,
  createAgentMcpServer,
  createSignInChallenge,
  generateStealthAddressFor,
  initAgent,
  verifySignIn,
  verifySignInLocally,
  type X402AssetKind,
  evmAccountFromPrivateKey,
  generateEvmPrivateKey,
  type X402NetworkPreference,
  completeUsdcBridge,
  getUsdcBridgeStatus,
  listPersonas,
  quoteUsdcBridge,
  type UsdcBridgeChain,
  revokeOperatorPersonaGrant,
  dwalletFundingProblem,
  usdToUsdcBaseUnits,
  WALRUS_UPLOAD_RELAY_MAINNET,
  isWalrusBlobId,
  fetchWalrusBlobJson,
  quoteWalrusUploadRelayTip,
  verifyAnyReceiptEnvelope,
  flushReceiptBatch,
  anchorStealthReceiptBatch,
  verifyStealthDisclosureProof,
  verifyStealthDisclosureOnline,
  receiptQueuePaths,
  fetchAnchoredReceiptBatch,
  verifyAnchoredReceiptBatch,
  isReceiptBatchId,
  receiptQueueStatus,
  type WalrusReceiptOption,
  inspectAgentVault,
  fetchSuiUsdPrice,
  formatPaymentAmountUsd,
  usdAssetKind,
  runAgentDoctor,
  formatDoctorReport,
  signHttpRequestRfc9421,
  verifyHttpRequestRfc9421,
  generateWebBotAuthKey,
  signWebBotAuthHeaders,
  PASSKI_WEB_BOT_AUTH_DIRECTORY,
  createPasskiOnlineKeyResolver,
  computeContentDigest,
  signWithAgentDWallet,
  createDWalletEvmX402Signer,
  X402PaymentUnsettledError,
  normalizeDWalletCurve,
  parseSignMessageHex,
  type DWalletPolicyApproval,
  fetchAgentCard,
  authorizeAgentCardSpend,
  fetchStepUp,
  mintAgentCard,
  revokeAgentCard,
  decideStepUpById,
  awaitStepUpDecision,
  type AgentMemoryConfig,
} from './index.js';
import { usdToMicroUsd as cardUsdToMicroUsd } from './agent-card.js';
import {
  configureLossLimits, fetchDispute, fetchLossLimits, freezeLossLimits, listAgentDisputes, openDispute, unfreezeLossLimits,
  DISPUTE_REASON_CODES, type DisputeReasonCode,
} from './agent-recourse.js';
import { checkReceiptProof, proveReceipt, receiptLogStatus, syncReceiptLog } from './receipt-log.js';
import { fetchHumanLink, requestHumanLink, unlinkHuman } from './agent-human.js';
import { checkAgentMandate, fetchAgentMandate, type MandateAsset, type MandateCategory } from './mandate.js';
import { usdToMicroUsd as dwalletUsdToMicroUsd } from './dwallet-sign.js';
import { buildAgentNameLookupUrl, buildAiUsageUrl, sanitizeSignedAiHeaders } from './outbound-safe.js';

/** --walrus-upload-relay[=url] or PASSKI_WALRUS_UPLOAD_RELAY: Mysten Walrus upload relay URL (defaults to mainnet). */
function walrusUploadRelayOpt(): string | undefined {
  const inline = args.find((a) => a.startsWith('--walrus-upload-relay='));
  if (inline) return inline.slice('--walrus-upload-relay='.length) || WALRUS_UPLOAD_RELAY_MAINNET;
  const idx = args.indexOf('--walrus-upload-relay');
  if (idx >= 0) {
    const next = args[idx + 1];
    return next && !next.startsWith('--') ? next : WALRUS_UPLOAD_RELAY_MAINNET;
  }
  const env = process.env.PASSKI_WALRUS_UPLOAD_RELAY?.trim();
  return env || undefined;
}
/** --sponsor-gas[=url] or PASSKI_SUIPAY_SPONSOR_GAS=1|<api url>: Passki pays the SUI gas of SuiPay delegate settlements. */
function sponsorGasOpt(): boolean | string | undefined {
  const inline = args.find((a) => a.startsWith('--sponsor-gas='));
  if (inline) return inline.slice('--sponsor-gas='.length) || true;
  if (args.includes('--sponsor-gas')) return true;
  const env = process.env.PASSKI_SUIPAY_SPONSOR_GAS;
  if (!env || env === '0') return undefined;
  return env === '1' ? true : env;
}
/** Walrus Memory account from --account / --memory-account or PASSKI_MEMORY_ACCOUNT. */
function memoryOpt(): AgentMemoryConfig | undefined {
  const accountId = flag('account') ?? flag('memory-account') ?? process.env.PASSKI_MEMORY_ACCOUNT;
  if (!accountId) return undefined;
  const namespace = flag('namespace') ?? process.env.PASSKI_MEMORY_NAMESPACE;
  const serverUrl = flag('relayer') ?? process.env.PASSKI_MEMORY_RELAYER;
  return { accountId, ...(namespace ? { namespace } : {}), ...(serverUrl ? { serverUrl } : {}) };
}
const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
/** Flags that take no value (so the next argument stays positional). */
const BOOL_FLAGS = new Set(['--unfreeze', '--freeze', '--dwallet', '--generate', '--suipay-direct', '--sponsor-gas', '--no-tools', '--json', '--stealth', '--dev', '--no-claim', '--check-funds', '--local', '--allow-pseudonymous', '--fresh', '--standard', '--cascade', '--walrus-receipt', '--walrus-receipt-queue', '--dry-run', '--stealth-fresh', '--reveal-palias', '--passki-anchor', '--online', '--testnet', '--wait', '--commit-palias', '--no-anchor']);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && !BOOL_FLAGS.has(args[i - 1])));
/** All values of a repeatable flag (e.g. --header). */
const flagAll = (name: string) => args.flatMap((a, i) => (a === `--${name}` && args[i + 1] != null ? [args[i + 1]] : []));
const dir = flag('dir') || process.env.PASSKI_AGENT_DIR || join(homedir(), '.passki', 'agents');
const api = flag('api') || process.env.PASSKI_API || DEFAULT_API;
const keyPath = (label: string) => join(dir, `${agentKeyLabel(label)}.json`);

/** Parse a name argument (bare label, grok.whelm.eth, test.waap.eth, or bare + --parent). */
function nameArg(input: string): { label: string; parent: string; fullName: string } {
  try { return parseAgentName(input, flag('parent')); } catch (e) { die(e instanceof Error ? e.message : String(e)); }
}

function out(obj: unknown) { obj = JSON.parse(JSON.stringify(obj ?? null, (_k, v) => (typeof v === "bigint" ? v.toString() : v))); process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }
function die(msg: string): never { process.stderr.write(`passki-agent: ${msg}\n`); process.exit(1); }

type WebBotAuthStoredKey = { x: string; d: string; keyid: string };

function parseWebBotAuthKeyFile(raw: string): WebBotAuthStoredKey {
  const stored = JSON.parse(raw) as WebBotAuthStoredKey;
  if (!/^[A-Za-z0-9_-]{43}$/.test(stored.x) || typeof stored.d !== 'string') die('web-bot-auth key file is not an Ed25519 JWK');
  return stored;
}

/** Load the local Web Bot Auth key, or create it with O_EXCL so two processes cannot clobber each other. */
async function loadOrCreateWebBotAuthKeyFile(keyFile: string): Promise<WebBotAuthStoredKey> {
  try {
    return parseWebBotAuthKeyFile(readFileSync(keyFile, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const generated = await generateWebBotAuthKey();
  const priv = await crypto.subtle.exportKey('jwk', generated.privateKey);
  if (typeof priv.d !== 'string') die('Ed25519 private key export failed');
  const stored: WebBotAuthStoredKey = { x: generated.x, d: priv.d, keyid: generated.keyid };
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
  let fd: number | undefined;
  try {
    fd = openSync(keyFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    writeSync(fd, JSON.stringify(stored) + '\n');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    return parseWebBotAuthKeyFile(readFileSync(keyFile, 'utf8'));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return stored;
}

function save(path: string, agent: PasskiAgent) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(agent.toKeyFile(), null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}
function load(label: string | undefined): PasskiAgent {
  if (process.env.PASSKI_AGENT_KEY && !label) return PasskiAgent.from(process.env.PASSKI_AGENT_KEY);
  if (!label) die('which agent? e.g. passki-agent whoami scout');
  const p = existsSync(label) ? label : keyPath(label);
  if (!existsSync(p)) die(`no key file at ${p}`);
  return PasskiAgent.from(readFileSync(p, 'utf8'));
}
/**
 * Base x402 EVM key for an agent, in priority order: --evm-key <hex|file>, PASSKI_EVM_PRIVATE_KEY <hex|file>,
 * then <dir>/<agent>.evm.key (written 0600 by evm-key --generate). Returns null when none is configured.
 * The key itself is never printed.
 */
/** True when p is an existing regular file (one stat call, no check-then-use race). */
function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}
/** Read a key file through one file descriptor (fstat + read on the same fd), warning when it is readable by group/others. */
function readEvmKeyFile(p: string): string {
  const fd = openSync(p, 'r');
  try {
    const st = fstatSync(fd);
    if (st.mode & 0o077) process.stderr.write('passki-agent: warning: EVM key file ' + p + ' is readable by group/others; run chmod 600 on it\n');
    const buf = Buffer.alloc(st.size);
    readSync(fd, buf, 0, st.size, 0);
    return buf.toString('utf8').trim();
  } finally { closeSync(fd); }
}
/** Sidecar EVM key path for an agent label or key-file path. */
const evmKeyPath = (label: string) => (isFile(label) ? label.replace(/\.json$/, '') : join(dir, agentKeyLabel(label))) + '.evm.key';

function evmKeyFor(label: string | undefined): string | null {
  const resolve = (v: string) => (isFile(v) ? readEvmKeyFile(v) : v.trim());
  const inline = flag('evm-key');
  if (inline) return resolve(inline);
  const env = process.env.PASSKI_EVM_PRIVATE_KEY?.trim();
  if (env) return resolve(env);
  if (label) {
    const p = evmKeyPath(label);
    if (isFile(p)) return readEvmKeyFile(p);
  }
  return null;
}
function withEvmKey(agent: PasskiAgent, label: string | undefined): PasskiAgent {
  const k = evmKeyFor(label);
  if (k) agent.setEvmKey(k);
  return agent;
}
function preferNetworkOpt(): X402NetworkPreference | undefined {
  const v = (flag('prefer-network') ?? process.env.PASSKI_X402_PREFER_NETWORK)?.toLowerCase();
  if (!v) return undefined;
  if (v !== 'sui' && v !== 'base') die('--prefer-network must be sui or base');
  return v as X402NetworkPreference;
}

function operatorToken(): string | undefined {
  const file = flag('operator-token-file');
  if (file) return readFileSync(file, 'utf8').trim();
  return process.env.PASSKI_OPERATOR_TOKEN?.trim() || undefined;
}

const SUI_ADDR = /^0x[0-9a-fA-F]{64}$/;
/** An 0x… address as-is, or the address of a saved agent. */
function addressOf(ref: string | undefined, what: string): string {
  if (!ref) die(`missing ${what} (an 0x… address or a saved agent name)`);
  return SUI_ADDR.test(ref) ? ref.toLowerCase() : load(ref).address;
}
/** "30d", "12h", "45m" or plain seconds. */
function parseDuration(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^(\d+)([smhd]?)$/i);
  if (!m) die(`bad duration "${raw}" (use e.g. 30d, 12h, 3600)`);
  const mult = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase() as '' | 's' | 'm' | 'h' | 'd'];
  return Number(m[1]) * mult;
}

function usdcMicro(raw: string | undefined): bigint {
  if (!raw || !/^\d+(\.\d{1,6})?$/.test(raw)) die('--amount must be a USDC amount like 2.5 (max 6 decimals)');
  const [w, d = ''] = raw!.split('.');
  return BigInt(w) * 1_000_000n + BigInt((d + '000000').slice(0, 6));
}

const BRIDGE_CHAIN_NAMES = ['sui', 'base', 'ethereum', 'solana'] as const;
function bridgeChain(raw: string | undefined, what: string): UsdcBridgeChain {
  if (!raw || !(BRIDGE_CHAIN_NAMES as readonly string[]).includes(raw)) die(`${what} must be one of ${BRIDGE_CHAIN_NAMES.join(', ')}`);
  return raw as UsdcBridgeChain;
}

async function bridge() {
  const sub = positional[1];
  switch (sub) {
    case 'quote': {
      const fromChain = bridgeChain(flag('from'), '--from');
      const toChain = bridgeChain(flag('to'), '--to');
      const recipient = flag('recipient');
      if (!recipient) die('usage: passki-agent bridge quote --from base --to sui --amount 2.5 --recipient <address> [--standard]');
      out(await quoteUsdcBridge({ fromChain, toChain, amountUsdcMicro: usdcMicro(flag('amount')), recipient: recipient!, fast: !args.includes('--standard') }, { api }));
      return;
    }
    case 'status': {
      const chain = bridgeChain(positional[2], 'source chain');
      const tx = positional[3];
      if (!tx) die('usage: passki-agent bridge status <base|ethereum|solana|sui> <txHash>');
      out(await getUsdcBridgeStatus(chain, tx!, { api }));
      return;
    }
    case 'complete': {
      const chain = bridgeChain(positional[2], 'source chain');
      const tx = positional[3];
      if (!tx || chain === 'sui') die('usage: passki-agent bridge complete <base|ethereum|solana> <txHash> [--as <agent>]');
      const p = { sourceChain: chain as 'base' | 'ethereum' | 'solana', txHash: tx! };
      const r = await completeUsdcBridge(p, { api });
      // Passki never signs the Sui claim: the agent does, with its own key, when Circle has attested.
      if (r.status !== 'ready_to_mint') { out(r); return; }
      out(await load(flag('as')).claimUsdcBridge(p, { api }));
      return;
    }
    default:
      die('usage: passki-agent bridge <quote|status|complete> …   (run passki-agent with no arguments for help)');
  }
}

/** Printed when a payment was sent but the request failed, so the next try does not pay twice. */
function retryPaymentNote(retryPayment: string | undefined) {
  return retryPayment ? { retry: 'The request failed after the payment was signed, and the seller can still charge it. Send the same request again with --retry-payment <retryPayment> so you do not pay twice. Keep it private: whoever has it can use the payment.', retryPayment } : {};
}

function reportUnsettled(e: unknown, rethrow?: true): never;
function reportUnsettled(e: unknown, rethrow: false): void;
function reportUnsettled(e: unknown, rethrow = true): void {
  if (e instanceof X402PaymentUnsettledError) out({ error: e.message, ...retryPaymentNote(e.retryPayment) });
  if (rethrow) throw e;
}

/** Stored dWallet metadata path written by 'dwallet create': <key file>.dwallet-<curve>.json. */
function dwalletMetadataFile(label: string | undefined, agent: PasskiAgent, curve: string): string {
  const base = label && !existsSync(label) ? keyPath(label) : (label ?? join(dir, agent.address));
  return base + '.dwallet-' + curve + '.json';
}
function readDWalletMetadata(label: string | undefined, agent: PasskiAgent, curve: string): unknown {
  const p = dwalletMetadataFile(label, agent, curve);
  if (!isFile(p)) die('no ' + curve + ' dWallet for this agent (expected ' + p + '); run: passki-agent dwallet create ' + (label ?? '<agent>') + ' --curve ' + curve);
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { die('dWallet metadata ' + p + ' is not valid JSON'); }
}
/** Policy approval options from flags: --policy-id, --policy-package, --card-id, --origin, --amount-usd. */
function dwalletPolicyFromFlags(): DWalletPolicyApproval | null {
  const policyId = flag('policy-id');
  if (!policyId) return null;
  const cardId = flag('card-id');
  if (cardId != null && !/^\d+$/.test(cardId)) die('--card-id must be a non-negative integer');
  const amountUsd = flag('amount-usd');
  let amountMicroUsd: bigint | undefined;
  if (amountUsd != null) {
    const t = amountUsd.replace(/^\$/, '');
    const micro = dwalletUsdToMicroUsd(t);
    if (micro === null) die('--amount-usd must be a dollar amount with at most 6 decimals, e.g. 0.003 or $0.003');
    amountMicroUsd = micro!;
  }
  return {
    policyId,
    ...(flag('policy-package') ? { packageId: flag('policy-package') } : {}),
    ...(cardId != null ? { cardId } : {}),
    ...(flag('origin') ? { origin: flag('origin') } : {}),
    ...(amountMicroUsd !== undefined ? { amountMicroUsd } : {}),
  };
}

async function dwallet() {
  const sub = positional[1];
  switch (sub) {
    case 'create': {
      const label = positional[2];
      const agent = load(label);
      const want = flag('curve') ?? 'both';
      if (!['secp256k1', 'ed25519', 'both'].includes(want)) die('--curve must be secp256k1 (BTC + ETH), ed25519 (Solana) or both');
      const curves = (want === 'both' ? ['secp256k1', 'ed25519'] : [want]) as Array<'secp256k1' | 'ed25519'>;
      // The paid-for DKG digest is kept next to the key file until the dWallet is active, so a rerun resumes it.
      const base = label && !existsSync(label) ? keyPath(label) : (label ?? join(dir, agent.address));
      const pendingFile = (c: string) => `${base}.dwallet-${c}.pending`;
      const doneFile = (c: string) => `${base}.dwallet-${c}.json`;
      const results: Record<string, unknown> = {};
      for (const curve of curves) if (existsSync(doneFile(curve))) results[curve] = JSON.parse(readFileSync(doneFile(curve), 'utf8'));
      // Fresh dWallets still to pay for (a pending one is already paid): check the whole run's funds up front.
      const todo = curves.filter((c) => !existsSync(doneFile(c)));
      const fresh = todo.filter((c) => !existsSync(pendingFile(c)));
      if (fresh.length) { const problem = dwalletFundingProblem(await agent.dwalletFunds(), agent.address, fresh.length); if (problem) die(problem); }
      for (const curve of todo) {
        const f = pendingFile(curve);
        const pending = { get: () => (existsSync(f) ? readFileSync(f, 'utf8').trim() || null : null), set: (d: string) => writeFileSync(f, d + '\n', { mode: 0o600 }), clear: () => { if (existsSync(f)) unlinkSync(f); } };
        const r = await agent.setupDWallet({ curve, pending, funds: async () => ({ suiMist: 1n << 62n, ikaMist: 1n << 62n, usdcMicro: 0n }), onStatus: (m) => process.stderr.write(`[${curve}] ${m}\n`) });
        writeFileSync(doneFile(curve), JSON.stringify(r, null, 2) + '\n', { mode: 0o600 });
        results[curve] = r;
      }
      out({ ok: true, owner: agent.address, dwallets: results });
      return;
    }
    case 'sign': {
      const label = positional[2];
      const usage = 'usage: passki-agent dwallet sign <agent> --digest <hex> [--curve secp256k1|ed25519] [--policy-id <id> --card-id <n> --origin <x402 origin> --amount-usd <$> [--policy-package <id>]]';
      if (!label) die(usage);
      let curve: 'secp256k1' | 'ed25519';
      let message: Uint8Array;
      try { curve = normalizeDWalletCurve(flag('curve')); message = parseSignMessageHex(flag('digest')); } catch (e) { die(e instanceof Error ? e.message : String(e)); }
      const agent = load(label);
      const metadata = readDWalletMetadata(label, agent!, curve!);
      const policy = dwalletPolicyFromFlags();
      if (policy && (policy.cardId === undefined || policy.origin === undefined || policy.amountMicroUsd === undefined)) {
        die('--policy-id needs --card-id <n>, --origin <x402 origin> and --amount-usd <$> (the $ spend the policy records)');
      }
      try {
        const r = await signWithAgentDWallet(agent!, { curve: curve!, metadata, message, policy, onStatus: (m) => process.stderr.write(m + '\n') });
        out({ ok: true, palias: agent!.fullName, ...r });
      } catch (e) { die(e instanceof Error ? e.message : String(e)); }
      return;
    }
    default:
      die('usage: passki-agent dwallet create <agent> [--curve secp256k1|ed25519|both] | dwallet sign <agent> --digest <hex> [--curve secp256k1|ed25519] [--policy-id <id> ...]   (run passki-agent with no arguments for help)');
  }
}

async function persona() {
  const sub = positional[1];
  switch (sub) {
    case 'grant': {
      const owner = flag('owner');
      const delegate = addressOf(flag('delegate'), '--delegate');
      const terms = {
        delegate,
        prefix: flag('prefix'),
        maxClaims: flag('max-claims') ? Number(flag('max-claims')) : undefined,
        expiresInSeconds: parseDuration(flag('expires-in')),
        api,
      };
      if (owner) {
        const token = operatorToken();
        if (!token) die('--owner needs the operator token (PASSKI_OPERATOR_TOKEN or --operator-token-file); otherwise pass the owner agent name to sign');
        out({ ok: true, grant: await createOperatorPersonaGrant(addressOf(owner, '--owner'), { ...terms, operatorToken: token }) });
        return;
      }
      if (!positional[2]) die('usage: passki-agent persona grant <owner-agent> --delegate <0x…|agent> [--prefix p] [--max-claims N] [--expires-in 30d]');
      out({ ok: true, grant: await load(positional[2]).grantPersonas(terms) });
      return;
    }
    case 'create': {
      const grantId = flag('grant');
      const [agentRef, label] = [positional[2], positional[3]];
      if (!agentRef || !label || !grantId) die('usage: passki-agent persona create <delegate-agent> <label> --grant <grantId> [--description ..]');
      const agent = load(agentRef);
      const want = nameArg(label);
      const r = await agent.claimName(want.fullName, {
        api,
        grantId,
        parent: want.parent,
        operatorToken: operatorToken(),
        description: flag('description'),
        url: flag('url'),
      });
      const path = existsSync(agentRef) ? agentRef : keyPath(agentRef);
      if (existsSync(path)) save(path, agent); // keeps the primary name; records it if the agent had none
      out({ ok: true, name: r.fullName, address: agent.address, profile: r.profile, persona: r.persona ?? null });
      return;
    }
    case 'list': {
      out(await listPersonas(addressOf(positional[2] || flag('owner'), 'owner'), { api }));
      return;
    }
    case 'revoke': {
      const owner = flag('owner');
      const cascade = args.includes('--cascade');
      if (owner) {
        const grantId = positional[2];
        const token = operatorToken();
        if (!grantId || !token) die('usage: passki-agent persona revoke --owner 0x… <grantId> [--cascade]   (needs the operator token)');
        out({ ok: true, ...(await revokeOperatorPersonaGrant(addressOf(owner, '--owner'), grantId, { operatorToken: token, cascade, api })) });
        return;
      }
      const [ownerRef, grantId] = [positional[2], positional[3]];
      if (!ownerRef || !grantId) die('usage: passki-agent persona revoke <owner-agent> <grantId> [--cascade]');
      out({ ok: true, ...(await load(ownerRef).revokePersonaGrant(grantId, { cascade, api })) });
      return;
    }
    default:
      die('usage: passki-agent persona <grant|create|list|revoke> …   (run passki-agent with no arguments for help)');
  }
}


/**
 * receipt reveal / verify-disclosure (also receipts reveal / receipts verify-disclosure).
 *   reveal: print the locally saved disclosure proof { palias, salt } for an anchored stealth batch.
 *   verify-disclosure: check a proof against a commitment (offline), or against the anchored batch via
 *     POST /api/receipts/verify-disclosure (--online; the server does not store the revealed palias).
 */
async function receiptDisclosureCommand(sub: string, name: string | undefined, qopts: { queueDir?: string } = {}): Promise<void> {
  const batchRaw = flag('batch') ?? flag('batch-id');
  const batchId = batchRaw ? batchRaw.trim() : undefined;
  if (batchId && !isReceiptBatchId(batchId)) die('--batch must be a receipt batch id (rb-...)');
  if (sub === 'reveal') {
    if (!name || !batchId) die('usage: passki-agent receipt reveal <name> --batch <rb-id> [--stealth-scope <scope> [--fresh-scope S] | --stealth-address 0x..] [--queue-dir D]');
    let queueAgent = flag('stealth-address')?.toLowerCase();
    if (!queueAgent) {
      const scope = flag('stealth-scope') ?? flag('scope');
      const freshScope = flag('fresh-scope');
      if (!scope && !freshScope) die('receipt reveal needs --stealth-scope <scope> (or --stealth-address <0x..>) to find the stealth receipt queue');
      const agent = load(name);
      queueAgent = agent.stealthSuiIdentity(scope ?? freshScope!, { ...(freshScope ? { freshScope } : {}) }).address.toLowerCase();
    }
    if (!/^0x[0-9a-f]{64}$/.test(queueAgent)) die('--stealth-address must be a 0x + 64 hex Sui address');
    const path = join(receiptQueuePaths(queueAgent, qopts).flushedDir, batchId + '.disclosure.json');
    if (!existsSync(path)) die('no saved disclosure for ' + batchId + ' in the stealth queue of ' + queueAgent);
    const proof = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    out({ ...proof, path, note: 'Share only with an auditor you choose; anyone holding this proof can link the stealth batch to the palias.' });
    return;
  }
  let proof: unknown;
  const proofPath = flag('proof');
  if (proofPath) {
    try { proof = proofPath === '-' ? JSON.parse(readFileSync(0, 'utf8')) : JSON.parse(readFileSync(proofPath, 'utf8')); } catch { die('cannot read disclosure proof ' + proofPath); }
  } else if (flag('palias') && flag('salt')) {
    proof = { palias: flag('palias'), salt: flag('salt') };
  } else if (name && batchId) {
    // Look up the locally saved proof for this agent's stealth queue.
    const queueAgent = flag('stealth-address')?.toLowerCase() ?? (() => {
      const scope = flag('stealth-scope') ?? flag('scope');
      const freshScope = flag('fresh-scope');
      if (!scope && !freshScope) return undefined;
      return load(name).stealthSuiIdentity(scope ?? freshScope!, { ...(freshScope ? { freshScope } : {}) }).address.toLowerCase();
    })();
    if (queueAgent) {
      const path = join(receiptQueuePaths(queueAgent, qopts).flushedDir, batchId + '.disclosure.json');
      if (existsSync(path)) proof = JSON.parse(readFileSync(path, 'utf8'));
    }
  }
  if (proof == null) die('usage: passki-agent receipt verify-disclosure [<name>] (--commitment <hex> | --batch <rb-id>) [--proof <file> | --palias P --salt S] [--online]');
  const commitmentFlag = flag('commitment')?.trim().toLowerCase();
  if (args.includes('--online')) {
    const pp = proof as { palias?: unknown; salt?: unknown };
    const r = await verifyStealthDisclosureOnline({
      ...(batchId ? { batchId } : {}),
      ...(commitmentFlag ? { paliasCommitment: commitmentFlag } : {}),
      palias: String(pp.palias ?? ''), salt: String(pp.salt ?? ''),
    }, { api });
    out({ ...r, online: true });
    if (!r.valid) process.exit(1);
    return;
  }
  let commitment = commitmentFlag;
  if (!commitment && batchId) {
    const a = await fetchAnchoredReceiptBatch(batchId, { api });
    if (a.mode !== 'stealth' || !a.paliasCommitment) die('anchored batch ' + batchId + ' is not a stealth batch with a paliasCommitment');
    commitment = a.paliasCommitment;
    const b = a.batch as { paliasCommitment?: unknown };
    if (b?.paliasCommitment !== commitment) die('anchor paliasCommitment differs from the signed batch');
  }
  if (!commitment) die('verify-disclosure needs --commitment <hex> or --batch <rb-id>');
  const v = await verifyStealthDisclosureProof(commitment!, proof);
  if (batchId && (proof as { batchId?: unknown }).batchId !== undefined && (proof as { batchId?: unknown }).batchId !== batchId) {
    out({ ...v, valid: false, batchId, error: 'proof batchId differs from --batch' });
    process.exit(1);
  }
  out({ ...v, ...(batchId ? { batchId } : {}) });
  if (!v.valid) process.exit(1);
}

async function main() {
  switch (cmd) {
    case 'create': {
      const label = positional[1];
      if (!label) die('usage: passki-agent create <name> [--parent passki.eth|whelm.eth|waap.eth] [--description "..."] [--url https://...]');
      const want = nameArg(label);
      const path = keyPath(want.label);
      if (existsSync(path)) die(`${path} already exists — refusing to overwrite an agent key`);
      const agent = PasskiAgent.generate();
      save(path, agent); // save before claiming, so a claimed name is never orphaned
      try {
        const r = await agent.claimName(want.fullName, {
          api,
          parent: want.parent,
          operatorToken: operatorToken(),
          description: flag('description'),
          url: flag('url'),
        });
        save(path, agent);
        out({ ok: true, name: r.fullName, address: agent.address, profile: r.profile, keyFile: path, postQuantum: 'ML-DSA-65 (Sui flag 0x07)' });
      } catch (e) {
        unlinkSync(path);
        die(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    case 'whoami': {
      const agent = load(positional[1]);
      let live: unknown = null;
      if (agent.name) {
        // /api/pq/name only looks under passki.eth; other parents resolve via /api/ens/profile.
        // The key-file name/parent are validated and rebuilt from constant allowlists first (CodeQL #151).
        const url = buildAgentNameLookupUrl(api, agent)!;
        const r = await fetch(url).catch(() => null);
        live = r ? await r.json().catch(() => null) : null;
      }
      out({ name: agent.fullName, parent: agent.name ? agent.parent : null, address: agent.address, profile: agent.name ? `https://${agent.name}.passki.xyz` : null, live });
      return;
    }
    case 'sign-in': {
      const agent = load(positional[1]);
      const domain = flag('domain'), nonce = flag('nonce');
      if (!domain || !nonce) die('usage: passki-agent sign-in <name> --domain example.com --nonce <from the site> [--ttl 300] [--stealth]');
      out(agent.signIn({ domain, nonce, uri: flag('uri'), ttlSeconds: flag('ttl') ? Number(flag('ttl')) : undefined, stealth: args.includes('--stealth') }));
      return;
    }
    case 'init': {
      const name = positional[1];
      if (!name) die('usage: passki-agent init <name> [--dev | --parent passki.eth|whelm.eth|waap.eth] [--description ..] [--url ..] [--check-funds] [--no-claim]');
      const want = nameArg(name);
      const r = await initAgent({
        name,
        parent: flag('parent'),
        dev: args.includes('--dev') || process.env.PASSKI_ENV === 'dev' || process.env.PASSKI_ENV === 'test',
        keyPath: keyPath(want.label),
        store: {
          read: (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null),
          write: (p, text) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(p, text, { mode: 0o600 }); chmodSync(p, 0o600); },
        },
        cliPath: resolvePath(process.argv[1] ?? 'passki-agent.mjs'),
        claim: !args.includes('--no-claim'),
        api,
        operatorToken: operatorToken(),
        description: flag('description'),
        url: flag('url'),
        funds: args.includes('--check-funds') ? (a) => a.dwalletFunds() : undefined,
        mcp: { keyDir: flag('dir') || process.env.PASSKI_AGENT_DIR ? dir : undefined, api: api !== DEFAULT_API ? api : undefined },
      });
      out(r);
      return;
    }
    case 'mcp': {
      const agent = withEvmKey(load(flag('as') ?? positional[1]), flag('as') ?? positional[1]);
      const memory = memoryOpt();
      const server = createAgentMcpServer(agent, { api, ...(memory ? { memory } : {}) });
      const rl = createInterface({ input: process.stdin, terminal: false });
      rl.on('line', async (line) => {
        const t = line.trim();
        if (!t) return;
        let reply: unknown;
        try { reply = await server.handleJsonRpc(JSON.parse(t)); } catch (e) { reply = { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(e) } }; }
        if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
      });
      return;
    }
    case 'memory': {
      const sub = positional[1], agentName = positional[2], text = positional.slice(3).join(' ');
      if (!agentName || !['key', 'remember', 'recall'].includes(sub ?? '') || (sub !== 'key' && !text)) {
        die('usage: passki-agent memory key <agent> | memory remember <agent> "<fact>" | memory recall <agent> "<query>" [--limit 5]   [--account <MemWalAccount id>] [--namespace NAME] [--relayer URL]');
      }
      const agent = load(agentName);
      const cfg = memoryOpt();
      if (sub === 'key') { out({ ...agent.memoryDelegate(), next: 'Register publicKey as a delegate key on your Walrus Memory account (https://memory.walrus.xyz)' }); return; }
      if (!cfg) die('set PASSKI_MEMORY_ACCOUNT or pass --account <MemWalAccount id>');
      const memory = agent.memory(cfg!);
      out(sub === 'remember' ? await memory.remember(text) : await memory.recall(text, flag('limit') ? Number(flag('limit')) : 5));
      return;
    }
    case 'evm-key': {
      const label = positional[1];
      if (!label) die('usage: passki-agent evm-key <name> [--generate]   show (or create) the Base x402 EVM address; the key is stored 0600 and never printed');
      const p = evmKeyPath(label);
      if (args.includes('--generate')) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        // 'wx' creates the file only if it does not exist yet, so an existing key is never overwritten.
        try { writeFileSync(p, generateEvmPrivateKey() + '\n', { mode: 0o600, flag: 'wx' }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
        chmodSync(p, 0o600);
      }
      const k = evmKeyFor(label);
      if (!k) die('no EVM key for ' + label + ' (run: passki-agent evm-key ' + label + ' --generate, or set PASSKI_EVM_PRIVATE_KEY)');
      out({ evmAddress: evmAccountFromPrivateKey(k!).address, keyFile: isFile(p) ? p : null, network: 'Base (eip155:8453) / Base Sepolia (eip155:84532)' });
      return;
    }
    case 'inbox-pay': {
      const agent = load(positional[1]);
      const target = positional[2];
      if (!target) die('usage: passki-agent inbox-pay <name> <bondId|payUrl>');
      const { payInboxPostage, loadInboxPostageChallenge } = await import('./inbox-postage.js');
      const challenge = await loadInboxPostageChallenge(target, fetch, process.env.PASSKI_API ?? 'https://passki.xyz');
      const handle = String((challenge.accepts[0]?.extra as { handle?: string } | undefined)?.handle ?? '');
      const result = await payInboxPostage({
        challenge,
        pay: async (choice) => agent.sendX402Payment(choice),
        signBond: async (message) => agent.signPersonalMessage(message).signature,
        payer: agent.address,
        agent: { fullName: agent.fullName, address: agent.address },
        api: process.env.PASSKI_API ?? 'https://passki.xyz',
        release: async (proof) => {
          const body = JSON.stringify({ handle, bondId: proof.bondId, autoAllowlist: false, proof });
          const res = await fetch((process.env.PASSKI_API ?? 'https://passki.xyz').replace(/\/$/, '') + '/api/email/bond/release', {
            method: 'POST', headers: { 'content-type': 'application/json', ...(agent.fullName ? await agent.aiHeaders(body) : {}) },
            body,
          });
          return await res.json() as { ok: boolean; receipt?: unknown; error?: string };
        },
      });
      out(result);
      return;
    }
    case 'fetch':
    case 'pay-x402': {
      const agent = withEvmKey(load(positional[1]), positional[1]);
      const url = positional[2];
      if (!url) die('usage: passki-agent fetch <name> <url> [--method POST] [--data <body>] [--header "k: v"]… [--prefer USDC|SUI] [--max-price <base units>] [--max-price-usd <dollars>] [--retry-payment <value>] [--suipay-grant <id>] [--sponsor-gas] [--walrus-receipt] [--walrus-publisher URL] [--walrus-publisher-token TOKEN] [--walrus-upload-relay [URL]] [--walrus-max-tip-usd <$> ] [--walrus-aggregator URL] [--walrus-epochs N]');
      const headers: Record<string, string> = {};
      for (const h of flagAll('header')) { const i = h.indexOf(':'); if (i <= 0) die(`bad --header "${h}" (use "name: value")`); headers[h.slice(0, i).trim()] = h.slice(i + 1).trim(); }
      const prefer = flag('prefer')?.toUpperCase();
      if (prefer && prefer !== 'USDC' && prefer !== 'SUI') die('--prefer must be USDC or SUI');
      const maxRaw = flag('max-price');
      if (maxRaw && !/^\d+$/.test(maxRaw)) die('--max-price is in base units (USDC: 1000000 = 1 USDC; SUI: MIST)');
      const max = maxRaw ? BigInt(maxRaw) : undefined;
      const maxUsdRaw = flag('max-price-usd');
      let maxPriceUsd: number | undefined;
      if (maxUsdRaw != null) {
        const n = Number(maxUsdRaw.replace(/^\$/, ''));
        if (!/^\$?\d*\.?\d+$/.test(maxUsdRaw) || !Number.isFinite(n) || n < 0) die('--max-price-usd must be a dollar amount, e.g. 0.01 or $0.01');
        maxPriceUsd = n;
      }
      const payingLine = async (asset: string, amount: bigint | string, payTo: string, network: string) => {
        const price = usdAssetKind(asset) === 'SUI' ? await fetchSuiUsdPrice() : null;
        process.stderr.write('paying ' + formatPaymentAmountUsd({ asset, amount, suiUsdPrice: price }) + ' to ' + payTo + ' on ' + network + '…\n');
      };
      const reqInit = { method: (flag('method') ?? (flag('data') != null ? 'POST' : 'GET')).toUpperCase(), headers, body: flag('data') };
      const grantId = flag('suipay-grant') ?? process.env.PASSKI_SUIPAY_GRANT;
      const allowDirect = args.includes('--suipay-direct') || process.env.PASSKI_SUIPAY_DIRECT === '1';
      const epochsRaw = flag('walrus-epochs');
      if (epochsRaw && !/^\d+$/.test(epochsRaw)) die('--walrus-epochs must be a positive integer');
      const maxTipUsdRaw = flag('walrus-max-tip-usd');
      let walrusMaxTipUsd: number | undefined;
      if (maxTipUsdRaw != null) {
        const n = Number(maxTipUsdRaw.replace(/^\$/, ''));
        if (!/^\$?\d*\.?\d+$/.test(maxTipUsdRaw) || !Number.isFinite(n) || n < 0) die('--walrus-max-tip-usd must be a dollar amount, e.g. 0.01 or $0.01');
        walrusMaxTipUsd = n;
      }
      const uploadRelayUrl = walrusUploadRelayOpt();
      const queueReceipts = args.includes('--walrus-receipt-queue');
      const walrusReceipt: WalrusReceiptOption | undefined = args.includes('--receipt-log') ? { mode: 'log' } : args.includes('--walrus-receipt') || queueReceipts
        ? {
            ...(queueReceipts ? { mode: 'queue' as const, ...(flag('queue-dir') ? { queueDir: flag('queue-dir') } : {}) } : {}),
            publisherUrl: flag('walrus-publisher'),
            publisherToken: flag('walrus-publisher-token'),
            aggregatorUrl: flag('walrus-aggregator'),
            epochs: epochsRaw ? Number(epochsRaw) : undefined,
            ...(uploadRelayUrl ? { uploadRelayUrl } : {}),
            ...(walrusMaxTipUsd !== undefined ? { maxTipUsd: walrusMaxTipUsd } : {}),
          }
        : undefined;
      // A retry re-sends an existing Base payment, so it must never start a new SuiPay one.
      if ((grantId || allowDirect) && flag('retry-payment') === undefined) {
        const maxAmount = flag('max-price');
        const stealthScope = flag('stealth-scope');
        const r = await agent.fetchWithSuiPay(url, reqInit, {
          stealth: args.includes('--stealth') || stealthScope != null || args.includes('--stealth-fresh') || flag('fresh-scope') != null,
          ...(stealthScope ? { stealthScope } : {}),
          fresh: args.includes('--stealth-fresh'),
          ...(flag('fresh-scope') ? { freshScope: flag('fresh-scope') } : {}),
          revealPalias: args.includes('--reveal-palias'),
          preferNetwork: preferNetworkOpt(),
          suipay: { grantId: grantId || undefined, accountId: flag('suipay-account') ?? process.env.PASSKI_SUIPAY_ACCOUNT, allowDirect: !!allowDirect, maxAmount: maxAmount && /^\d+$/.test(maxAmount) ? maxAmount : undefined, sponsorGas: sponsorGasOpt() },
          maxPriceUsd,
          onPaying: (c) => payingLine(c.kind, c.amount, c.payTo, c.network),
          walrusReceipt,
        }).catch((e) => reportUnsettled(e));
        out({ status: r.status, paid: r.suipayPaid ?? r.paid, receipt: r.receipt, data: r.data, ...retryPaymentNote(r.retryPayment), ...(r.retryAuthorization ? { retry: 'The seller failed after you paid. Send the same request again with --header "authorization: <retryAuthorization>" and without --suipay options, so you do not pay twice. Keep it private: whoever has it can use the payment.', retryAuthorization: r.retryAuthorization } : {}), ...(r.stealth ? { stealth: r.stealth } : {}), ...(r.walrusReceipt ? { walrusReceipt: r.walrusReceipt } : {}) });
        return;
      }
      if (args.includes('--dwallet')) {
        // Zero-local-key Base x402 + Tempo MPP: the agent's Ika secp256k1 dWallet signs EIP-3009 or Tempo 0x76/proof.
        const metadata = readDWalletMetadata(positional[1], agent, 'secp256k1');
        const policy = dwalletPolicyFromFlags();
        if (policy && (policy.cardId === undefined || policy.origin === undefined)) die('--policy-id on fetch --dwallet needs --card-id <n> and --origin <x402 origin>');
        const tempoChainRaw = flag('tempo-chain-id');
        let expectedChainId: number | undefined;
        if (tempoChainRaw !== undefined) {
          if (!/^\d+$/.test(tempoChainRaw) || Number(tempoChainRaw) <= 0) die('--tempo-chain-id must be a positive integer (e.g. 4217 for Tempo mainnet, 42431 for Moderato testnet)');
          expectedChainId = Number(tempoChainRaw);
        }
        const tempoModeRaw = flag('tempo-mode');
        if (tempoModeRaw !== undefined && tempoModeRaw !== 'pull' && tempoModeRaw !== 'push') die('--tempo-mode must be pull or push');
        const preferProtoRaw = flag('prefer-protocol');
        if (preferProtoRaw !== undefined && preferProtoRaw !== 'x402' && preferProtoRaw !== 'mpp') die('--prefer-protocol must be x402 or mpp');
        const tempoOpts = {
          ...(expectedChainId !== undefined ? { expectedChainId } : {}),
          ...(tempoModeRaw ? { mode: tempoModeRaw as 'pull' | 'push' } : {}),
          ...(flag('tempo-rpc') ? { rpcUrl: flag('tempo-rpc') } : {}),
          ...(flag('tempo-currency') ? { preferCurrency: flag('tempo-currency') } : {}),
        };
        const signer = createDWalletEvmX402Signer({ agent, metadata, policy, ...(maxPriceUsd !== undefined ? { maxPriceUsd } : {}), onStatus: (m) => process.stderr.write(m + '\n') });
        try {
          await signer.ready();
          const r = await signer.fetch(url, reqInit, {
            prefer: prefer as X402AssetKind | undefined,
            preferNetwork: preferNetworkOpt() ?? 'base',
            ...(preferProtoRaw ? { preferProtocol: preferProtoRaw as 'x402' | 'mpp' } : {}),
            ...(Object.keys(tempoOpts).length ? { tempo: tempoOpts } : {}),
            retryPayment: flag('retry-payment'),
            maxPrice: max != null ? { USDC: max, SUI: max } : undefined,
            pay: (c) => agent.sendX402Payment(c),
            onPaying: (c) => payingLine(c.kind, c.amount, c.payTo, c.network),
            onPayingTempo: (ch) => payingLine('USDC', ch.amount, ch.recipient, `eip155:${ch.chainId}`),
            signHeaders: agent.name ? (payment) => agent.aiHeaders(payment) : undefined,
          });
          out({ status: r.status, paid: r.paid, receipt: r.receipt, data: r.data, ...retryPaymentNote(r.retryPayment), signedBy: { kind: 'ika-dwallet', dwalletId: signer.dwalletId, payer: signer.address } });
        } catch (e) { reportUnsettled(e, false); die(e instanceof Error ? e.message : String(e)); }
        return;
      }
      const r = await agent.fetch(url, reqInit, {
        retryPayment: flag('retry-payment'),
        prefer: prefer as X402AssetKind | undefined,
        preferNetwork: preferNetworkOpt(),
        maxPrice: max != null ? { USDC: max, SUI: max } : undefined,
        maxPriceUsd,
        onPaying: (c) => payingLine(c.kind, c.amount, c.payTo, c.network),
        walrusReceipt,
      }).catch((e) => reportUnsettled(e));
      out({ status: r.status, paid: r.paid, receipt: r.receipt, data: r.data, ...retryPaymentNote(r.retryPayment), ...(r.walrusReceipt ? { walrusReceipt: r.walrusReceipt } : {}) });
      return;
    }
    case 'sign-request': {
      // RFC 9421 Web Bot Auth (Ed25519, tag web-bot-auth). Private key stays on this machine.
      const method = (flag('method') ?? 'GET').toUpperCase();
      const url = flag('url') ?? positional[1];
      if (!url) die('usage: passki-agent sign-request --method GET --url <url> [--lifetime S] [--key-file path]');
      const lifetime = flag('lifetime');
      if (lifetime && !/^\d{1,3}$/.test(lifetime)) die('--lifetime must be seconds (1-300)');
      const keyFile = flag('key-file') || join(homedir(), '.passki', 'web-bot-auth.json');
      const stored = await loadOrCreateWebBotAuthKeyFile(keyFile);
      const signed = await signWebBotAuthHeaders({
        method,
        url: url!,
        privateKey: { kty: 'OKP', crv: 'Ed25519', x: stored.x, d: stored.d },
        publicKey: stored.x,
        ...(lifetime ? { lifetimeSeconds: Number(lifetime) } : {}),
      });
      out({
        ok: true,
        standard: 'IETF RFC 9421 HTTP Message Signatures',
        alg: 'ed25519',
        tag: 'web-bot-auth',
        directory: PASSKI_WEB_BOT_AUTH_DIRECTORY,
        keyid: signed.keyid,
        created: signed.created,
        expires: signed.expires,
        nonce: signed.nonce,
        headers: signed.headers,
        'Signature-Agent': signed.signatureAgent,
        'Signature-Input': signed.signatureInput,
        Signature: signed.signature,
        keyFile,
      });
      return;
    }
    case 'kya': {
      // Know Your Agent: RFC 9421 HTTP Message Signatures (ML-DSA-65, tag passki-kya-v1).
      const sub = positional[1];
      const method = (flag('method') ?? 'GET').toUpperCase();
      const url = flag('url');
      if (!url) die('usage: passki-agent kya sign <agent> --method POST --url <url> [--body <json>] [--card <cardId>] | passki-agent kya verify --method ... --url ... --signature-input ... --signature ... [--body <json>] [--content-digest <v>] [--online]');
      let body: string | undefined = flag('body');
      const bodyFile = flag('body-file');
      if (bodyFile) body = readFileSync(bodyFile === '-' ? 0 : bodyFile, 'utf8');
      if (sub === 'sign') {
        const name = positional[2];
        const agent = load(name);
        const palias = flag('palias') ?? (agent.parent === 'passki.eth' ? agent.fullName ?? undefined : undefined);
        if (!palias) die('KYA signing needs a .passki.eth palias; pass --palias <name>.passki.eth');
        const headers: Record<string, string> = {};
        for (const h of flagAll('header')) {
          const i = h.indexOf(':');
          if (i <= 0) die('--header must be "Name: value"');
          headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
        }
        const lifetime = flag('lifetime');
        if (lifetime && !/^\d{1,3}$/.test(lifetime)) die('--lifetime must be seconds (1-300)');
        const signed = signHttpRequestRfc9421(agent, { method, url: url!, headers, body: body ?? null }, {
          palias,
          ...(flag('card') ? { card: flag('card') } : {}),
          ...(lifetime ? { lifetimeSeconds: Number(lifetime) } : {}),
        });
        out({
          ok: true,
          standard: 'IETF RFC 9421 HTTP Message Signatures',
          alg: 'ml-dsa-65',
          tag: 'passki-kya-v1',
          palias: signed.palias,
          keyid: signed.keyid,
          cardId: signed.cardId,
          created: signed.created,
          expires: signed.expires,
          nonce: signed.nonce,
          headers: signed.headers,
          'Signature-Input': signed.signatureInput,
          Signature: signed.signature,
          ...(signed.contentDigest ? { 'Content-Digest': signed.contentDigest } : {}),
        });
        return;
      }
      if (sub === 'verify') {
        const signatureInput = flag('signature-input');
        const signature = flag('signature');
        if (!signatureInput || !signature) die('kya verify needs --signature-input and --signature');
        const headers: Record<string, string> = { 'signature-input': signatureInput!, signature: signature! };
        for (const h of flagAll('header')) {
          const i = h.indexOf(':');
          if (i <= 0) die('--header must be "Name: value"');
          headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
        }
        if (flag('content-digest')) headers['content-digest'] = flag('content-digest')!;
        // Without an explicit Content-Digest, derive it from the supplied body; a tampered body then fails the signature.
        else if (body && !headers['content-digest']) headers['content-digest'] = computeContentDigest(body);
        const online = args.includes('--online');
        const pubkey = flag('public-key');
        const pqAddress = flag('pq-address');
        const resolvePublicKey = online
          ? createPasskiOnlineKeyResolver({ api })
          : pubkey ? () => pubkey! : pqAddress ? () => ({ bound: true, pqAddress: pqAddress! }) : () => null;
        if (!online && !pubkey && !pqAddress) die('kya verify needs --online (check the palias binding on passki.xyz), --public-key <base64> or --pq-address <0x...>');
        const v = await verifyHttpRequestRfc9421({ method, url: url!, headers, body: body ?? null }, { resolvePublicKey });
        out({ ...v, online, bindingChecked: online || !!pqAddress, replayChecked: false });
        if (!v.ok) process.exit(1);
        return;
      }
      die('usage: passki-agent kya sign <agent> ... | passki-agent kya verify ...');
    }
    case 'doctor': {
      // Read-only live scorecard. Invalid --api / --palias are rejected before any request is made.
      const report = await runAgentDoctor({
        api,
        ...(flag('palias') ? { palias: flag('palias') } : {}),
        ...(flag('probe-path') ? { probePath: flag('probe-path') } : {}),
        ...(positional[1] ? { agentName: positional[1], keyDir: dir } : {}),
        ...(flag('queue-dir') ? { queueDir: flag('queue-dir') } : {}),
      });
      if (args.includes('--json')) out(report);
      else process.stdout.write(formatDoctorReport(report));
      if (report.status === 'fail') process.exit(1);
      return;
    }
    case 'verify-receipt': {
      const ref = positional[1];
      if (!ref) die('usage: passki-agent verify-receipt <blobId-or-file> [--online] [--walrus-aggregator URL]');
      let envelope: unknown;
      let blobId: string | undefined;
      let anchored: Awaited<ReturnType<typeof fetchAnchoredReceiptBatch>> | undefined;
      try {
        if (ref === '-') {
          envelope = JSON.parse(readFileSync(0, 'utf8'));
        } else if (existsSync(ref)) {
          envelope = JSON.parse(readFileSync(ref, 'utf8'));
        } else if (isReceiptBatchId(ref!)) {
          anchored = await fetchAnchoredReceiptBatch(ref!, { api });
          envelope = anchored.batch;
        } else if (isWalrusBlobId(ref!)) {
          blobId = ref;
          envelope = (await fetchWalrusBlobJson(ref!, { aggregatorUrl: flag('walrus-aggregator') })).json;
        } else {
          die('not a receipt batch id (rb-...), a Walrus blob id, or an existing file: ' + ref);
        }
      } catch (e) {
        die(e instanceof Error ? e.message : String(e));
      }
      const v = anchored
        ? await verifyAnchoredReceiptBatch(anchored, { online: args.includes('--online'), api })
        : await verifyAnyReceiptEnvelope(envelope, { online: args.includes('--online'), api });
      out({ ...v, ...(blobId ? { blobId } : {}) });
      if (!v.ok) process.exit(1);
      return;
    }
    case 'walrus-relay': {
      const relayUrl = positional[1] ?? flag('url') ?? process.env.PASSKI_WALRUS_UPLOAD_RELAY ?? WALRUS_UPLOAD_RELAY_MAINNET;
      const bytesRaw = flag('bytes');
      if (bytesRaw && !/^\d+$/.test(bytesRaw)) die('--bytes must be a non-negative integer');
      const unencodedBytes = bytesRaw ? Number(bytesRaw) : 2048;
      const receiptsRaw = flag('receipts');
      if (receiptsRaw !== undefined && !/^[1-9]\d*$/.test(receiptsRaw)) die('--receipts must be a positive integer');
      const quote = await quoteWalrusUploadRelayTip(unencodedBytes, { relayUrl, ...(receiptsRaw ? { receiptCount: Number(receiptsRaw) } : {}) });
      out({
        relayUrl: quote.relayUrl,
        tipConfig: quote.tipConfig.kind === 'no_tip'
          ? { kind: 'no_tip' }
          : quote.tipConfig.kind === 'const'
            ? { kind: 'const', address: quote.tipConfig.address, amountMist: quote.tipConfig.amountMist.toString() }
            : { kind: 'linear', address: quote.tipConfig.address, baseMist: quote.tipConfig.baseMist.toString(), perKibMist: quote.tipConfig.perKibMist.toString() },
        unencodedBytes: quote.unencodedBytes,
        encodedBytes: quote.encodedBytes,
        encodedBytesEstimated: quote.encodedBytesEstimated,
        tipMist: quote.tipMist.toString(),
        tipSui: quote.tipSui,
        suiUsdPrice: quote.suiUsdPrice,
        tipUsd: quote.tipUsd,
        tipUsdFormatted: quote.tipUsdFormatted,
        ...(quote.receiptCount !== undefined ? { receiptCount: quote.receiptCount, tipUsdPerReceipt: quote.tipUsdPerReceipt ?? null, tipUsdPerReceiptFormatted: quote.tipUsdPerReceiptFormatted } : {}),
      });
      return;
    }
    case 'receipts': {
      const sub = positional[1];
      const name = positional[2];
      if (sub === 'log' || sub === 'sync' || sub === 'prove' || sub === 'check') {
        if (!name || (sub === 'prove' && !positional[3])) die('usage: passki-agent receipts log <agent> | receipts sync <agent> [--now] [--window-seconds N] | receipts prove <agent> <txDigest> | receipts check <proof.json> [--offline]   [--api URL]');
        const w = flag('window-seconds') ?? process.env.PASSKI_RECEIPT_WINDOW_SECONDS;
        const o = { api, ...(w ? { windowSeconds: Number(w) } : {}) };
        if (sub === 'check') { const r = await checkReceiptProof(JSON.parse(readFileSync(name!, 'utf8')), { ...o, online: !args.includes('--offline') }); out(r); if (!r.ok) process.exit(1); return; }
        const agent = load(name);
        const palias = agent.fullName ?? die('this agent has no name');
        if (sub === 'log') { out(receiptLogStatus(palias, agent.address, o)); return; }
        if (sub === 'prove') { out(await proveReceipt(palias, positional[3]!, agent, o)); return; }
        const r = await syncReceiptLog(palias, agent, { ...o, sealNow: args.includes('--now') });
        out(r); if (!r.ok) process.exit(1);
        return;
      }
      if ((sub !== 'status' && sub !== 'flush' && sub !== 'reveal' && sub !== 'verify-disclosure') || !name) die('usage: passki-agent receipts status <agent> | receipts reveal <agent> --batch <rb-id> [--palias P] | receipts verify-disclosure ... | receipts flush <agent> [--stealth --stealth-scope <scope> [--stealth-fresh | --fresh-scope S] [--commit-palias [P]] [--dry-run] [--no-anchor]] [--publisher URL] [--walrus-publisher-token TOKEN] [--walrus-upload-relay [URL]] [--walrus-max-tip-usd <$>] [--epochs N] [--dry-run] [--passki-anchor] [--api URL]');
      const queueDir = flag('queue-dir');
      const qopts = queueDir ? { queueDir } : {};
      if (sub === 'status') {
        out(await receiptQueueStatus(name!, qopts));
        return;
      }
      if (sub === 'reveal' || sub === 'verify-disclosure') { await receiptDisclosureCommand(sub, name, qopts); return; }
      const agent = load(name);
      if (args.includes('--stealth')) {
        const scope = flag('stealth-scope') ?? flag('scope');
        const freshScope = flag('fresh-scope');
        if (!scope && !freshScope) die('--stealth needs --stealth-scope <scope|url> (or --fresh-scope <scope>) to re-derive the stealth key');
        const id = agent.stealthSuiIdentity(scope ?? freshScope!, { ...(freshScope ? { freshScope } : {}) });
        if (args.includes('--stealth-fresh')) die('--stealth-fresh makes a new one-time identity; pass the saved --fresh-scope <scope> instead');
        const commit = args.includes('--commit-palias');
        const commitValue = flag('commit-palias');
        const commitPalias = commit ? (commitValue && !commitValue.startsWith('--') ? commitValue : agent.fullName ?? undefined) : undefined;
        if (commit && !commitPalias) die('--commit-palias needs a palias (this agent has no name)');
        const r = await anchorStealthReceiptBatch(id.address, id.signer, {
          ...qopts,
          dryRun: args.includes('--dry-run'),
          anchor: !args.includes('--no-anchor'),
          passkiApi: api,
          ...(commitPalias ? { commitPalias } : {}),
          ...(flag('salt') ? { salt: flag('salt')! } : {}),
        });
        // Output names only the stealth identity; the disclosure (palias + salt) is kept in disclosurePath.
        const { batch: _b, disclosure: _d, ...summary } = r;
        out({ ...summary, scope: id.scope, fresh: id.fresh, ...(r.disclosure ? { disclosureNote: 'disclosure proof saved locally (palias + salt); share it only with an auditor you choose' } : {}) });
        if (!r.ok) process.exit(1);
        return;
      }
      const epochsRaw = flag('epochs') ?? flag('walrus-epochs');
      if (epochsRaw && !/^\d+$/.test(epochsRaw)) die('--epochs must be a positive integer');
      const maxTipUsdRaw = flag('walrus-max-tip-usd');
      let maxTipUsd: number | undefined;
      if (maxTipUsdRaw != null) {
        const n = Number(maxTipUsdRaw.replace(/^\$/, ''));
        if (!/^\$?\d*\.?\d+$/.test(maxTipUsdRaw) || !Number.isFinite(n) || n < 0) die('--walrus-max-tip-usd must be a dollar amount, e.g. 0.01 or $0.01');
        maxTipUsd = n;
      }
      const uploadRelayUrl = walrusUploadRelayOpt();
      const publisherUrl = flag('publisher') ?? flag('walrus-publisher');
      const r = await flushReceiptBatch(name!, agent, {
        ...qopts,
        dryRun: args.includes('--dry-run'),
        ...(agent.fullName ? { agentPalias: agent.fullName } : {}),
        ...(publisherUrl ? { publisherUrl } : {}),
        ...(flag('walrus-publisher-token') ? { publisherToken: flag('walrus-publisher-token') } : {}),
        ...(epochsRaw ? { epochs: Number(epochsRaw) } : {}),
        ...(uploadRelayUrl && !publisherUrl ? { uploadRelayUrl } : {}),
        ...(maxTipUsd !== undefined ? { maxTipUsd } : {}),
        ...(args.includes('--passki-anchor') ? { passkiAnchor: true, passkiApi: api } : {}),
      });
      const { batch: _batch, ...summary } = r;
      out(summary);
      if (!r.ok) process.exit(1);
      return;
    }
    case 'receipt': {
      const sub = positional[1];
      const name = positional[2];
      if (sub === 'reveal' || sub === 'verify-disclosure') {
        const queueDir = flag('queue-dir');
        await receiptDisclosureCommand(sub, name, queueDir ? { queueDir } : {});
        return;
      }
      die('usage: passki-agent receipt reveal <name> --batch <rb-id> [--stealth-scope S | --stealth-address 0x..] [--palias P] | passki-agent receipt verify-disclosure [<name>] (--commitment <hex> | --batch <rb-id>) [--proof <file> | --palias P --salt S] [--online]');
    }
    case 'card': {
      const sub = positional[1];
      const cardApi = flag('api') ?? api;
      const copts = { api: cardApi };
      const paliasOf = (a: PasskiAgent, label: string | undefined) => {
        const kf = a.toKeyFile();
        return kf.fullName ?? (label ? label : a.address);
      };
      const usdFlag = (name: string): number => {
        const v = flag(name);
        if (v == null) die('--' + name + ' <$> is required (e.g. --' + name + ' 0.05)');
        try { return cardUsdToMicroUsd(v!); } catch (e) { die(e instanceof Error ? e.message : String(e)); }
      };
      if (sub === 'limits') {
        const id = positional[2];
        const ownerLabel = positional[3];
        if (!id) die('usage: passki-agent card limits <cardId> [<owner> [--hourly-usd <$>] [--daily-usd <$>] [--per-merchant-usd <$>] [--velocity-window-seconds N] [--velocity-max-count N] [--velocity-max-usd <$>] | --unfreeze | --freeze [--reason R]] [--api URL]');
        const lopts = { api: flag('api') ?? api };
        if (!ownerLabel) {
          const r = await fetchLossLimits(id!, lopts);
          out(r.body);
          if (r.status !== 200) process.exit(1);
          return;
        }
        const owner = load(ownerLabel);
        const ownerPalias = flag('owner-palias') ?? owner.toKeyFile().fullName ?? ownerLabel;
        let r;
        if (args.includes('--unfreeze')) r = await unfreezeLossLimits(owner, id!, ownerPalias, lopts);
        else if (args.includes('--freeze')) r = await freezeLossLimits(owner, id!, ownerPalias, flag('reason'), lopts);
        else {
          const usdOpt = (name: string) => (flag(name) != null ? flag(name)! : undefined);
          const intOpt = (name: string) => (flag(name) != null ? Number(flag(name)) : undefined);
          r = await configureLossLimits(owner, id!, {
            ownerPalias,
            ...(usdOpt('hourly-usd') !== undefined ? { hourlyCapUsd: usdOpt('hourly-usd') } : {}),
            ...(usdOpt('daily-usd') !== undefined ? { dailyCapUsd: usdOpt('daily-usd') } : {}),
            ...(usdOpt('per-merchant-usd') !== undefined ? { perMerchantCapUsd: usdOpt('per-merchant-usd') } : {}),
            ...(intOpt('velocity-window-seconds') !== undefined ? { velocityWindowSeconds: intOpt('velocity-window-seconds') } : {}),
            ...(intOpt('velocity-max-count') !== undefined ? { velocityMaxCount: intOpt('velocity-max-count') } : {}),
            ...(usdOpt('velocity-max-usd') !== undefined ? { velocityMaxUsd: usdOpt('velocity-max-usd') } : {}),
          }, lopts);
        }
        out({ ...r.body, httpStatus: r.status });
        if (r.status !== 200) process.exit(1);
        return;
      }
      if (sub === 'status') {
        const id = positional[2];
        if (!id) die('usage: passki-agent card status <cardId> [--api URL]');
        const r = await fetchAgentCard(id!, copts);
        out(r.body);
        if (r.status !== 200) process.exit(1);
        return;
      }
      if (sub === 'step-up-status') {
        const id = positional[2];
        if (!id) die('usage: passki-agent card step-up-status <stepUpId> [--wait] [--timeout-ms N] [--api URL]');
        const t = flag('timeout-ms');
        const r = args.includes('--wait')
          ? await awaitStepUpDecision(id!, { ...copts, ...(t && /^\d{1,9}$/.test(t) ? { timeoutMs: Number(t) } : {}) })
          : await fetchStepUp(id!, copts);
        out(r.body);
        if (r.status !== 200 || (args.includes('--wait') && r.body.status !== 'approved')) process.exit(1);
        return;
      }
      if (sub === 'authorize') {
        const label = positional[2];
        const id = positional[3];
        if (!label || !id) die('usage: passki-agent card authorize <agent> <cardId> --amount-usd <$> --payee <payee> --origin <https://origin> [--request-hash <hex>] [--nonce N] [--wait] [--api URL]');
        const agent = load(label);
        const amountMicroUsd = usdFlag('amount-usd');
        const payee = flag('payee');
        const origin = flag('origin');
        if (!payee || !origin) die('--payee and --origin are required');
        const rh = flag('request-hash');
        if (rh && !/^[0-9a-f]{64}$/.test(rh)) die('--request-hash must be 64 lowercase hex characters');
        const r = await authorizeAgentCardSpend(agent, {
          cardId: id!, agentPalias: paliasOf(agent, label), amountMicroUsd, payee: payee!, origin: origin!,
          ...(rh ? { requestHash: rh } : {}), ...(flag('nonce') ? { nonce: flag('nonce') } : {}),
        }, copts);
        if (r.decision === 'step_up_required' && args.includes('--wait') && r.stepUpId) {
          out({ ...r.body, httpStatus: r.status });
          process.stderr.write('passki-agent: waiting for the owner passkey step-up ' + r.stepUpId + '...\n');
          const w = await awaitStepUpDecision(r.stepUpId, copts);
          out(w.body);
          if (w.body.status !== 'approved') process.exit(1);
          return;
        }
        out({ ...r.body, httpStatus: r.status });
        if (r.decision === 'denied') process.exit(1);
        if (r.decision === 'step_up_required') process.exit(2);
        return;
      }
      if (sub === 'mint') {
        const label = positional[2];
        if (!label) die('usage: passki-agent card mint <owner> --agent <agentPalias> --budget-usd <$> --max-per-tx-usd <$> --step-up-usd <$> --origin <https://origin> [--origin ...] [--expires-in 24h] [--api URL]');
        const owner = load(label);
        const origins = args.flatMap((a, i) => (a === '--origin' && args[i + 1] ? [args[i + 1]!] : []));
        if (!origins.length) die('--origin <https://origin> is required (repeatable)');
        const agentPalias = flag('agent');
        if (!agentPalias) die('--agent <agentPalias> is required');
        const secs = parseDuration(flag('expires-in') ?? '24h');
        const r = await mintAgentCard(owner, {
          ownerPalias: flag('owner-palias') ?? paliasOf(owner, label), agentPalias: agentPalias!,
          budgetMicroUsd: usdFlag('budget-usd'), maxPerTxMicroUsd: usdFlag('max-per-tx-usd'), stepUpThresholdMicroUsd: usdFlag('step-up-usd'),
          allowedOrigins: origins, expiresInSeconds: secs,
        }, copts);
        out({ ...r.body, httpStatus: r.status });
        if (r.status !== 201) process.exit(1);
        return;
      }
      if (sub === 'revoke') {
        const label = positional[2];
        const id = positional[3];
        if (!label || !id) die('usage: passki-agent card revoke <owner> <cardId> [--owner-palias P] [--api URL]');
        const owner = load(label);
        const r = await revokeAgentCard(owner, id!, flag('owner-palias') ?? paliasOf(owner, label), copts);
        out({ ...r.body, httpStatus: r.status });
        if (r.status !== 200) process.exit(1);
        return;
      }
      if (sub === 'approve' || sub === 'reject') {
        const label = positional[2];
        const id = positional[3];
        if (!label || !id) die('usage: passki-agent card approve|reject <owner> <stepUpId> [--api URL]');
        const owner = load(label);
        const r = await decideStepUpById(owner, id!, sub === 'approve' ? 'approve' : 'reject', copts);
        out({ ...r.body, httpStatus: r.status });
        if (r.status !== 200) process.exit(1);
        return;
      }
      die('usage: passki-agent card status <cardId> | card authorize <agent> <cardId> --amount-usd <$> --payee P --origin O [--wait] | card step-up-status <stepUpId> [--wait] | card mint <owner> ... | card revoke <owner> <cardId> | card approve|reject <owner> <stepUpId> | card limits <cardId> [<owner> ...]');
    }
    case 'mandate': {
      const sub = positional[1], label = positional[2];
      if (!label || !['show', 'check'].includes(sub ?? '')) die('usage: passki-agent mandate show <agent> | mandate check <agent> --amount <base units> --payee P --category ai|search|license|call|inbox [--asset USDC|SUI] [--api URL]');
      const mopts = { api: flag('api') ?? api };
      if (sub === 'show') {
        out(await fetchAgentMandate(label!, mopts));
        return;
      }
      const amount = flag('amount');
      const payee = flag('payee');
      const category = flag('category') as MandateCategory | undefined;
      const asset = ((flag('asset') ?? 'USDC').toUpperCase()) as MandateAsset;
      if (!amount || !/^[1-9][0-9]*$/.test(amount)) die('--amount <base units> is required');
      if (!payee) die('--payee is required');
      if (!category || !['ai', 'search', 'license', 'call', 'inbox'].includes(category)) die('--category must be ai, search, license, call, or inbox');
      if (asset !== 'USDC' && asset !== 'SUI') die('--asset must be USDC or SUI');
      const agent = load(label!);
      const r = await checkAgentMandate({
        agentPalias: agent.fullName ?? label!, agentKeyId: agent.address, asset, amount: amount!, payee: payee!, category: category!,
      }, mopts);
      out({ ...r.body, httpStatus: r.status });
      if (!r.allowed) process.exit(1);
      return;
    }
    case 'human': {
      const sub = positional[1], label = positional[2];
      if (!label || !['request', 'status', 'unlink'].includes(sub ?? '')) die('usage: passki-agent human request <agent> | human status <agentPalias> | human unlink <agent>   [--api URL]');
      const hopts = { api: flag('api') ?? api };
      const signer = sub === 'status' ? null : load(label!);
      const name = signer?.toKeyFile().fullName ?? label!;
      const r = !signer ? await fetchHumanLink(name, hopts) : await (sub === 'request' ? requestHumanLink : unlinkHuman)(signer, name, hopts);
      out({ ...r.body, ...(r.body.approveUrl ? { next: 'Open approveUrl within 10 minutes and approve with your passkey' } : {}) });
      if (r.status >= 400) process.exit(1);
      return;
    }
    case 'dispute': {
      const sub = positional[1];
      const dopts = { api: flag('api') ?? api };
      if (sub === 'open') {
        const label = positional[2];
        if (!label) die('usage: passki-agent dispute open <claimant> --agent <agentPalias> --card <cardId> --reason refund_vault|merchant_overcharge|failed_delivery|unauthorized_spend --amount-usd <$> --tx <txDigest> (--receipt <file.json> | --batch <rb-...>) [--refund-window-days N] [--api URL]');
        const claimant = load(label!);
        const kf = claimant.toKeyFile();
        const reason = flag('reason') as DisputeReasonCode | undefined;
        if (!reason || !(DISPUTE_REASON_CODES as readonly string[]).includes(reason)) die('--reason must be one of ' + DISPUTE_REASON_CODES.join(', '));
        const amountUsd = flag('amount-usd');
        if (!amountUsd) die('--amount-usd <$> is required');
        const tx = flag('tx');
        if (!tx) die('--tx <txDigest> is required');
        const agentPalias = flag('agent');
        if (!agentPalias) die('--agent <agentPalias> is required');
        const disputeCard = flag('card');
        if (!disputeCard) die('--card <cardId> is required: the card owner decides the dispute');
        const receiptFile = flag('receipt');
        const batch = flag('batch');
        if (!receiptFile && !batch) die('--receipt <file.json> or --batch <rb-...> is required as ML-DSA-65 evidence');
        let evidence: { kind: 'receipt'; receipt: unknown } | { kind: 'anchored_batch'; batchId: string };
        if (receiptFile) {
          let parsed: unknown;
          try { parsed = JSON.parse(readFileSync(receiptFile, 'utf8')); } catch { die('cannot read receipt JSON from ' + receiptFile); }
          const obj = parsed as Record<string, unknown>;
          evidence = { kind: 'receipt', receipt: obj && typeof obj === 'object' && obj.receipt && obj.envelope ? obj.envelope : obj };
        } else evidence = { kind: 'anchored_batch', batchId: batch! };
        const days = flag('refund-window-days');
        const r = await openDispute(claimant, {
          claimantPalias: flag('claimant-palias') ?? kf.fullName ?? label!,
          agentPalias: agentPalias!,
          cardId: disputeCard!,
          reasonCode: reason!,
          disputedAmountUsd: amountUsd!,
          txDigest: tx!,
          evidence: evidence!,
          ...(days ? { refundWindowSeconds: Math.round(Number(days) * 86_400) } : {}),
        }, dopts);
        out({ ...r.body, httpStatus: r.status });
        if (r.status !== 201) process.exit(1);
        return;
      }
      if (sub === 'status') {
        const id = positional[2];
        if (!id) die('usage: passki-agent dispute status <disputeId> [--api URL]');
        const r = await fetchDispute(id!, dopts);
        out(r.body);
        if (r.status !== 200) process.exit(1);
        return;
      }
      if (sub === 'list') {
        const name = positional[2];
        if (!name) die('usage: passki-agent dispute list <agentPalias> [--api URL]');
        const r = await listAgentDisputes(name!, dopts);
        out(r.body);
        if (r.status !== 200) process.exit(1);
        return;
      }
      die('usage: passki-agent dispute open <claimant> ... | dispute status <disputeId> | dispute list <agentPalias>');
    }
    case 'vault-status': {
      const vaultId = positional[1] ?? process.env.PASSKI_AGENT_VAULT;
      if (!vaultId) die('usage: passki-agent vault-status <vaultId> [--as <agent>] [--package 0x..] [--testnet]');
      const asName = flag('as');
      const agentAddress = asName ? load(asName).address : undefined;
      const network = args.includes('--testnet') ? 'sui:testnet' as const : 'sui:mainnet' as const;
      const s = await inspectAgentVault(vaultId!, { packageId: flag('package'), network, agentAddress });
      out(s ? { found: true, ...s } : { found: false, vaultId });
      return;
    }
    case 'suipay': {
      const sub = positional[1];
      const usd = (s: string) => '$' + s;
      if (sub === 'stealth-address') {
        const agent = load(positional[2]);
        const scope = flag('stealth-scope') ?? flag('scope') ?? positional[3];
        if (!scope) die('usage: passki-agent suipay stealth-address <name> <scope|url> [--stealth-fresh] [--fresh-scope <scope>]');
        const id = agent.stealthSuiIdentity(scope.includes('://') ? new URL(scope).host : scope, { fresh: args.includes('--stealth-fresh'), freshScope: flag('fresh-scope') });
        out({ scope: id.scope, stealthAddress: id.address, fresh: id.fresh, mainAddress: agent.address, distinctFromMain: id.address !== agent.address });
        return;
      }
      if (sub === 'grant') {
        const owner = load(positional[2]);
        const accountId = flag('account') ?? process.env.PASSKI_SUIPAY_ACCOUNT;
        if (!accountId) die('usage: passki-agent suipay grant <owner> --account <spendAccountId> (--delegate <0x..|agent> | --stealth-scope <host> [--stealth-fresh]) [--budget-usd <$>] [--max-per-payment-usd <$>] [--expires-in-days 7] [--target-hash <hex> --recipient <0x..>] [--dry-run]');
        let delegate = flag('delegate');
        if (delegate && !/^0x[0-9a-fA-F]{1,64}$/.test(delegate)) delegate = load(delegate).address;
        const stealthScope = flag('stealth-scope');
        const targetHash = flag('target-hash');
        const recipient = flag('recipient');
        if (!!targetHash !== !!recipient) die('--target-hash and --recipient go together');
        const budgetUsd = (flag('budget-usd') ?? '').replace(/^\$/, '') || undefined;
        const capUsd = (flag('max-per-payment-usd') ?? '').replace(/^\$/, '') || undefined;
        const days = flag('expires-in-days');
        if (days != null && !(Number(days) > 0)) die('--expires-in-days must be a positive number');
        try {
          const r = await owner.createSuiPayGrant({
            accountId: accountId!,
            ...(delegate ? { delegate } : {}),
            stealth: args.includes('--stealth') || stealthScope != null || args.includes('--stealth-fresh'),
            ...(stealthScope ? { stealthScope } : {}),
            stealthFresh: args.includes('--stealth-fresh'),
            ...(flag('fresh-scope') ? { freshScope: flag('fresh-scope') } : {}),
            ...(budgetUsd ? { budgetUsd } : {}),
            ...(capUsd ? { maxPerPaymentUsd: capUsd } : {}),
            ...(days != null ? { expiresInDays: Number(days) } : {}),
            ...(targetHash && recipient ? { targets: [{ targetHash, recipient, maxPerPayment: capUsd ? usdToUsdcBaseUnits(capUsd) : (budgetUsd ? usdToUsdcBaseUnits(budgetUsd) : 0n) }] } : {}),
            dryRun: args.includes('--dry-run'),
          });
          out({
            ok: true, ...r,
            totalBudgetUsd: r.totalBudgetUsd == null ? null : usd(r.totalBudgetUsd),
            maxPerPaymentUsd: r.maxPerPaymentUsd == null ? null : usd(r.maxPerPaymentUsd),
            ...(r.digest ? { suiscan: 'https://suiscan.xyz/mainnet/tx/' + r.digest } : {}),
          });
        } catch (e) { die(e instanceof Error ? e.message : String(e)); }
        return;
      }
      if (sub === 'catalog') {
        const { discoverSuiPayServices } = await import('./suipay-catalog.js');
        const q = positional[2] ?? flag('q') ?? '';
        const list = await discoverSuiPayServices(q);
        out({ count: list.length, services: list.map((x) => ({ id: x.id, name: x.name, method: x.method, resourceUrl: x.resourceUrl, price: x.price, priceLabel: x.priceLabel, payTo: x.payTo, network: x.network, dialects: x.dialects, rail: x.rail, status: x.status })) });
        return;
      }
      if (sub === 'pay') {
        const agent = load(positional[2]);
        const serviceId = positional[3];
        if (!serviceId) die('usage: passki-agent suipay pay <agent> <serviceId> [--category ai|search|license|call|inbox] [--method M] [--data B] [--suipay-grant <id>] [--dry-run]');
        const { discoverSuiPayServices, catalogMandateDecision, isTrustedCatalogUrl } = await import('./suipay-catalog.js');
        const { sanitizeMandateCategory } = await import('./outbound-safe.js');
        const list = await discoverSuiPayServices('');
        const svc = list.find((x) => x.id === serviceId);
        if (!svc) die('service not found in the SuiPay catalog: ' + serviceId);
        if (!isTrustedCatalogUrl(svc!.resourceUrl)) die('refusing: catalog resource URL is not an https sui.io host');
        if (svc!.network !== 'sui:mainnet') die('refusing: service is not on sui:mainnet');
        const catRaw = flag('category');
        const category = catRaw ? sanitizeMandateCategory(catRaw) ?? undefined : undefined;
        if (catRaw && !category) die('--category must be ai, search, license, call, or inbox');
        const decision = await catalogMandateDecision(agent, svc!, category);
        if (!decision.allowed) die('spend mandate refused this payment: ' + decision.reason);
        const method = (flag('method') ?? svc!.method).toUpperCase();
        const data = flag('data');
        if (args.includes('--dry-run')) {
          const probe = await fetch(svc!.resourceUrl, { method, ...(data ? { body: data, headers: { 'content-type': 'application/json' } } : {}) });
          out({ dryRun: true, service: svc!.id, resourceUrl: svc!.resourceUrl, price: svc!.price, mandate: decision, probeStatus: probe.status, wwwAuthenticate: probe.headers.get('www-authenticate') ? 'present' : 'missing' });
          return;
        }
        const grantId = flag('suipay-grant') ?? process.env.PASSKI_SUIPAY_GRANT;
        const allowDirect = args.includes('--suipay-direct') || process.env.PASSKI_SUIPAY_DIRECT === '1';
        if (!grantId && !allowDirect) die('pass --suipay-grant <id> (or --suipay-direct) to pay');
        if (category) process.env.PASSKI_SUIPAY_CATALOG_CATEGORY = category;
        const r = await agent.fetchWithSuiPay(svc!.resourceUrl, { method, ...(data ? { body: data, headers: { 'content-type': 'application/json' } } : {}) }, {
          suipay: { grantId: grantId || undefined, accountId: flag('suipay-account') ?? process.env.PASSKI_SUIPAY_ACCOUNT, allowDirect: !!allowDirect, sponsorGas: sponsorGasOpt() },
        });
        out({ service: svc!.id, status: r.status, paid: r.suipayPaid ?? r.paid, receipt: r.receipt, mandate: decision, data: r.data });
        return;
      }
      die('usage: passki-agent suipay <grant|stealth-address|catalog|pay> ...');
    }
    case 'suipay-grant': {
      const agent = load(positional[1]);
      const grantId = positional[2] ?? process.env.PASSKI_SUIPAY_GRANT;
      if (!grantId) die('usage: passki-agent suipay-grant <name> <grantId>');
      const s = await agent.suiPayGrantStatus(grantId!);
      const json = JSON.stringify(s ? { found: true, ...s } : { found: false, grantId }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      process.stdout.write(json + '\n');
      return;
    }
    case 'challenge': {
      const domain = positional[1] ?? flag('domain');
      if (!domain) die('usage: passki-agent challenge <domain> [--uri https://…] [--ttl 300]');
      out(createSignInChallenge({ domain, uri: flag('uri'), ttlSeconds: flag('ttl') ? Number(flag('ttl')) : undefined }));
      return;
    }
    case 'verify-sign-in': {
      const domain = flag('domain'), nonce = flag('nonce');
      const file = flag('message-file');
      let login: { message?: string; signature?: string } = { message: flag('message'), signature: flag('signature') };
      if (file) login = JSON.parse(file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8'));
      if (!domain || !nonce || !login.message || !login.signature) die('usage: passki-agent verify-sign-in --domain D --nonce N (--message-file login.json | -) [--local] [--allow-pseudonymous]');
      const pseudo = args.includes('--allow-pseudonymous');
      const r = args.includes('--local') || pseudo
        ? await verifySignInLocally({ message: login.message!, signature: login.signature! }, { domain: domain!, nonce: nonce!, allowPseudonymous: pseudo })
        : await verifySignIn({ message: login.message!, signature: login.signature! }, { domain, nonce, api });
      out(r);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case 'stealth-address': {
      const meta = flag('meta');
      if (meta) { out(generateStealthAddressFor(meta)); return; }
      const agent = load(positional[1]);
      const app = flag('app') ?? positional[2];
      if (!app) { out({ address: agent.address, stealthMetaAddress: agent.stealthMetaAddress(), hint: 'add --app <domain|id> for per-app addresses' }); return; }
      out(agent.appAddresses(app, { fresh: args.includes('--fresh') }));
      return;
    }
    case 'sign': {
      const agent = load(positional[1]);
      const msg = positional[2];
      if (msg == null) die('usage: passki-agent sign <name> "<message>"');
      out({ address: agent.address, message: msg, ...agent.signPersonalMessage(msg) });
      return;
    }
    case 'ai': {
      const agent = load(positional[1]);
      const prompt = positional[2];
      if (prompt == null) die('usage: passki-agent ai <name> "<prompt>" [--model id] [--max-tokens N] [--no-tools] [--json]');
      const r = await agent.chat([{ role: 'user', content: prompt }], {
        api,
        model: flag('model'),
        maxTokens: flag('max-tokens') ? Number(flag('max-tokens')) : undefined,
        tools: !args.includes('--no-tools'),
      }) as { choices?: Array<{ message?: { content?: string } }>; passki?: { receipt?: unknown; quota?: unknown } };
      if (args.includes('--json')) { out(r); return; }
      process.stdout.write((r.choices?.[0]?.message?.content ?? '') + '\n');
      process.stderr.write(JSON.stringify({ receipt: r.passki?.receipt, quota: r.passki?.quota }) + '\n');
      return;
    }
    case 'pay': {
      const agent = load(positional[1]);
      const url = positional[2];
      if (!url) die('usage: passki-agent pay <name> <x402 url> [--max-mist N]   (pays SUI on Sui; refuses prices over N MIST, default 0.1 SUI)');
      const r = await agent.payPerUse(url, { maxMist: flag('max-mist') ? BigInt(flag('max-mist')!) : undefined });
      out({ status: r.status, paidWith: r.digest, ...r.data });
      return;
    }
    case 'call': {
      const asName = flag('as') ?? positional[1];
      const target = flag('as') ? positional[1] : positional[2];
      const inputRaw = flag('as') ? positional[2] : positional[3];
      if (!asName || !target) die('usage: passki-agent call <name> <input> --as <agent>   (verifies payeeBinding before paying)');
      const agent = load(asName);
      let input: unknown = {};
      if (inputRaw) {
        try { input = JSON.parse(inputRaw); } catch { input = { prompt: inputRaw }; }
      }
      const { callCallableName } = await import('./call.js');
      const r = await callCallableName(agent, target, input, { api, maxPriceUsd: flag('max-price-usd') ? Number(flag('max-price-usd')) : undefined });
      out({ status: r.status, paidWith: r.digest, ...(r.data && typeof r.data === 'object' ? r.data as Record<string, unknown> : { body: r.data }) });
      if (r.status !== 200) process.exit(1);
      return;
    }
    case 'pq-bind': {
      if (!positional[1]) die('usage: passki-agent pq-bind <agent>   (binds the agent\'s ML-DSA-65 key to its .passki.eth name, for KYA)');
      const agent = load(positional[1]);
      const r = await agent.bindPqKey({ api });
      out({ ok: true, name: r.name, pq: r.pq });
      // The agent's key file is unchanged: the binding lives on the name.
      return;
    }
    case 'persona':
      await persona();
      return;
    case 'dwallet':
      await dwallet();
      return;
    case 'bridge':
      await bridge();
      return;
    case 'ai-usage': {
      const agent = load(positional[1]);
      // Signed headers derive from the key file, so rebuild them from allowlists before sending (CodeQL #149).
      const headers = sanitizeSignedAiHeaders(await agent.aiHeaders(''));
      const res = await fetch(buildAiUsageUrl(api), { headers });
      out(await res.json());
      return;
    }
    default:
      process.stdout.write(`passki-agent — post-quantum wallet + .passki.eth name + login for AI agents

  create <name> [--parent whelm.eth] [--description ..] [--url ..]
                                                new key, claim <name>.passki.eth (or <name>.whelm.eth / <name>.waap.eth)
  whoami <name>                                 name, address, live record
  sign-in <name> --domain D --nonce N [--ttl S] Sign in with Passki payload (JSON)
  sign <name> "<message>"                       Sui personal-message signature
  kya sign <agent> --method POST --url <url> [--body <json>] [--card ac-..] [--lifetime S] [--palias N]
                                                RFC 9421 HTTP Message Signature headers (ML-DSA-65, tag passki-kya-v1)
  sign-request --method GET --url <url> [--lifetime S] [--key-file path]
                                                RFC 9421 Web Bot Auth headers (Ed25519, tag web-bot-auth)
  kya verify --method M --url <url> --signature-input <v> --signature <v> [--body <json>] [--online]
                                                verify RFC 9421 KYA headers (--online checks the palias binding)
  ai <name> "<prompt>" [--model id] [--json]    open-model chat, metered under the name
  ai-usage <name>                               today's tokens + receipts
  pay <name> <url> [--max-mist N]               pay an x402 price in SUI (cap: 0.1 SUI), get the item
  call <name> <input> --as <agent>              call a paid name after verifying payeeBinding
  mandate show <agent>                          show the agent's passkey-signed spend mandate
  mandate check <agent> --amount N --payee P --category ai|search|license|call|inbox [--asset USDC|SUI]
                                                refuse if the spend is outside the mandate

  init <name> [--dev | --parent P] [--check-funds] [--no-claim]
                                                one command: key + name (+ dWallet funding hint) + MCP config to paste
  doctor [agent] [--api URL] [--palias NAME] [--json]
                                                read-only live scorecard: ML-DSA-65 self-test, API + palias binding,
                                                HTTP 402 dual challenge (x402 + SuiPay), SUI/USD price, Walrus relay $ tip
                                                (+ local key-file mode and $0 receipt queue when <agent> is given);
                                                exit 1 if any check FAILs
  verify-receipt <blobId|rb-batchId|file|-> [--online] [--api URL]
                                                check a Walrus agent payment receipt OR a passki-receipt-batch/v1 bundle
                                                (hash + ML-DSA-65 signature, batch Merkle root + every inner receipt;
                                                --online also checks the palias binding on passki.xyz)
  walrus-relay [URL] [--bytes N] [--receipts N]  inspect Walrus mainnet upload-relay tip-config & quote tip in $ USD
                                                (--receipts N also shows the amortized $ tip per batched receipt)
  receipts status <agent> [--queue-dir D]       pending batched receipts: count, $ spend queued, estimated batch size
  receipts flush <agent> [--dry-run] [--publisher URL] [--walrus-publisher-token TOKEN] [--epochs N]
                         [--walrus-upload-relay [URL]] [--walrus-max-tip-usd <$>] [--queue-dir D]
                         [--passki-anchor [--api URL]]
                                                --passki-anchor stores the batch on the Passki Worker anchor instead
                                                (POST /api/receipts/batch: server re-verifies every ML-DSA-65 signature)
                                                sign all pending receipts into ONE passki-receipt-batch/v1 bundle and
                                                publish it as ONE Walrus blob (--dry-run: sign + archive locally only)
  receipts flush <agent> --stealth --stealth-scope <scope> [--fresh-scope S]
                         [--commit-palias [palias]] [--dry-run] [--no-anchor] [--api URL]
                                                anchor queued stealth SuiPay receipts (palias "") as ONE stealth batch
                                                signed by the app-scoped stealth ML-DSA-65 key; passki.xyz verifies it
                                                without storing the main palias. --commit-palias adds a salted
                                                commitment to the palias and saves the disclosure (palias + salt)
                                                locally as <batchId>.disclosure.json (0600)
  receipt reveal <name> --batch <rb-id> (--stealth-scope <scope> | --stealth-address 0x..)
                                                print the locally saved disclosure proof for a stealth batch
  receipt verify-disclosure (--commitment <hex> | --batch <rb-id>) [--proof <file> | --palias P --salt S] [--online]
                                                check a disclosure proof against the commitment (offline), or via
                                                POST /api/receipts/verify-disclosure with --online (not stored)
  suipay catalog [query]                        list services in the Sui Agent Payments catalog
  suipay pay <agent> <serviceId> [--category C] [--dry-run] [--suipay-grant <id>]
                                                pay a catalog service, only inside the agent's Passki mandate
  suipay-grant <name> <grantId>                 inspect a SuiPay (Sui Agent Payments) grant: budget, caps, policies
  vault-status <vaultId> [--as <agent>] [--package 0x..] [--testnet]
                                                inspect an AgentVault (passki_alias): status, limits, lease, balances
  evm-key <name> [--generate]                   Base x402 EVM address (creates <name>.evm.key, 0600; key never printed)
  mcp --as <name>                               MCP stdio server acting as the agent (sign-in, x402, stealth tools)
  card limits <cardId> [<owner> --hourly-usd <$> --daily-usd <$> --per-merchant-usd <$>] [--unfreeze]
                                                rolling loss-limit circuit breakers on an agent card
  dispute open <claimant> ... | dispute status <disputeId> | dispute list <agentPalias>
                                                signed payment disputes with ML-DSA-65 receipt evidence (Passki holds no funds)
  fetch <name> <url> [--method M] [--data B] [--header "k: v"] [--prefer USDC|SUI] [--max-price N] [--max-price-usd <$>] [--suipay-grant <id>] [--sponsor-gas] [--walrus-receipt | --walrus-receipt-queue]
                                                (SuiPay: --sponsor-gas lets Passki pay the SUI gas of delegate settlements;
                                                 --walrus-receipt stores an ML-DSA-65 signed payment receipt on Walrus:
                                                   [--walrus-publisher URL] [--walrus-publisher-token TOKEN] [--walrus-aggregator URL] [--walrus-epochs N]
                                                   [--walrus-upload-relay [URL]] [--walrus-max-tip-usd <$>])
                                                 --walrus-receipt-queue signs the receipt and queues it locally at $0
                                                   ([--queue-dir D]); flush later with: passki-agent receipts flush <name>)
                                                fetch with x402 auto-pay in Sui USDC (or SUI) from the agent's own wallet; with an EVM key also Base USDC
                                                (EIP-3009): --evm-key <hex|file>, PASSKI_EVM_PRIVATE_KEY, or <name>.evm.key; --prefer-network sui|base
  challenge <domain> [--ttl S]                  issue a Sign in with Passki challenge (nonce + window)
  verify-sign-in --domain D --nonce N --message-file F|- [--local] [--allow-pseudonymous]
                                                verify a login (passki.xyz checks the name; --local = offline signature check)
  sign-in <name> --domain D --nonce N --stealth sign in as an unlinkable per-app address (no name)
  stealth-address <name> [--app A] [--fresh]    per-app unlinkable Sui + ERC-5564 EVM addresses (no --app: meta-address)
  stealth-address --meta st:eth:0x…             one-time stealth address for someone else

  pq-bind <agent>                                  bind the agent's ML-DSA-65 key to its .passki.eth name (needed for KYA on names claimed before Dec 13)
  persona grant <owner> --delegate <0x…|agent> [--prefix p] [--max-claims N] [--expires-in 30d]
                                                owner lets a delegate claim free names (10/day pool)
  persona grant --owner 0x… --delegate …        same, authorized by the operator token (Grok Build)
  persona create <agent> <label> --grant <id> [--parent whelm.eth]
                                                delegate claims <label>.passki.eth (or .whelm.eth / .waap.eth) under the grant
  persona list <owner|0x…>                      grants + persona names for an owner
  persona revoke <owner> <id> [--cascade]       stop new claims (cascade: mark its names revoked)

  dwallet create <agent> [--curve secp256k1|ed25519|both]
  dwallet sign <agent> --digest <hex> [--curve secp256k1|ed25519] [--policy-id <id> --card-id <n> --origin <o> --amount-usd <$>]
                                                sign with the agent's Ika dWallet (2PC-MPC, no EVM/Solana key); secp256k1 --digest is the
                                                message Ika hashes with keccak256 (for EIP-3009: the EIP-712 preimage)
  fetch <name> <url> --dwallet [--max-price-usd <$>] [--retry-payment <value>] [--prefer-protocol x402|mpp] [--tempo-chain-id <n>] [--tempo-mode pull|push] [--tempo-currency <0x…>] [--tempo-rpc <https://…>] [--policy-id <id> --card-id <n> --origin <o>]
                                                pay Base x402 or Tempo MPP (OpenRouter, Stripe MPP, Brave Search) with the agent's Ika secp256k1 dWallet (no local EVM/Tempo private key)
                                                the agent creates (and pays for) its own dWallet from its locally prepared DKG:
                                                ~0.06 SUI gas plus 4 IKA or a few cents of USDC (bought in the same tx)

  bridge quote --from <chain> --to <chain> --amount 2.5 --recipient <addr> [--standard]
                                                Circle CCTP V2 quote + burn payload (sui, base, ethereum, solana)
  bridge status <chain> <txHash>                Iris attestation status for a burn
  bridge complete <chain> <txHash> [--as <agent>]   agent claims the USDC on Sui (pays ≈0.005 SUI gas)

  Keys: ${dir} (PASSKI_AGENT_DIR), or PASSKI_AGENT_KEY=suiprivkey…
  Operator: PASSKI_OPERATOR_TOKEN or --operator-token-file (skips daily name limits)
  API: ${api} (PASSKI_API)
`);
  }
}
main().catch((e) => die(e instanceof Error ? e.message : String(e)));
