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
 * Personas (one owner, many free agent names):
 *   passki-agent persona grant brando --delegate scout --prefix scout- --max-claims 5 --expires-in 30d
 *   passki-agent persona grant --owner 0x… --delegate scout          (Grok Build operator: uses the operator token)
 *   passki-agent persona create scout scout-research --grant pg_…     (scout claims scout-research.passki.eth)
 *   passki-agent persona list brando                                  (or an 0x… owner address)
 *   passki-agent dwallet quote --curve ed25519                         (exact cent-rounded USDC per chain; read-only)
 *   passki-agent dwallet sponsor 0x… --curve ed25519                   (USDC-paid sponsored dWallet voucher)
 *   passki-agent persona revoke brando pg_… --cascade
 *
 * USDC bridge (Circle CCTP V2, native 1:1 between Ethereum, Base, Solana and Sui):
 *   passki-agent bridge quote --from base --to sui --amount 2.5 --recipient 0x…
 *   passki-agent bridge status base 0x<burn tx hash>
 *   passki-agent bridge complete base 0x<burn tx hash> [--voucher iv_…] [--as <agent>]   (the agent claims on Sui with its own key)
 *
 * Keys live in ~/.passki/agents/<name>.json (mode 600), or PASSKI_AGENT_DIR.
 * Operator token (skips the daily name limits): PASSKI_OPERATOR_TOKEN env var or
 * --operator-token-file <path>. Never pass the token itself as an argument.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_API,
  PasskiAgent,
  agentKeyLabel,
  parseAgentName,
  createOperatorPersonaGrant,
  completeUsdcBridge,
  getDWalletQuote,
  getDWalletVoucher,
  getUsdcBridgeStatus,
  listPersonas,
  quoteUsdcBridge,
  type UsdcBridgeChain,
  sponsorDWallet,
  revokeOperatorPersonaGrant,
} from './index.js';

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const dir = flag('dir') || process.env.PASSKI_AGENT_DIR || join(homedir(), '.passki', 'agents');
const api = flag('api') || process.env.PASSKI_API || DEFAULT_API;
const keyPath = (label: string) => join(dir, `${agentKeyLabel(label)}.json`);

/** Parse a name argument (bare label, grok.whelm.eth, test.waap.eth, or bare + --parent). */
function nameArg(input: string): { label: string; parent: string; fullName: string } {
  try { return parseAgentName(input, flag('parent')); } catch (e) { die(e instanceof Error ? e.message : String(e)); }
}

function out(obj: unknown) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }
function die(msg: string): never { process.stderr.write(`passki-agent: ${msg}\n`); process.exit(1); }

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
      if (!tx || chain === 'sui') die('usage: passki-agent bridge complete <base|ethereum|solana> <txHash> [--voucher iv_…] [--as <agent>]');
      const p = { sourceChain: chain as 'base' | 'ethereum' | 'solana', txHash: tx!, voucherId: flag('voucher') };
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

async function dwallet() {
  const sub = positional[1];
  switch (sub) {
    case 'sponsor': {
      const recipient = addressOf(positional[2], 'recipient');
      const curve = (flag('curve') ?? 'secp256k1') as 'secp256k1' | 'ed25519';
      const v = await sponsorDWallet(recipient, { curve, sponsor: flag('sponsor'), expiresInSec: parseDuration(flag('expires-in')), operatorToken: operatorToken(), api });
      out(v.status === 'pending'
        ? { ...v, next: `Pay exactly ${v.usdcAmount} USDC on Sui to ${v.payTo} (or open ${v.payUrl}); then: passki-agent dwallet voucher ${v.voucherId}` }
        : { ...v, next: `Recipient redeems: passki-agent dwallet redeem <agent> ${v.voucherId} --dkg-file dkg.json` });
      return;
    }
    case 'quote': {
      const curve = (flag('curve') ?? 'secp256k1') as 'secp256k1' | 'ed25519';
      const q = await getDWalletQuote({ curve, api });
      const { chains } = q;
      out({ ...q, next: `Sui $${chains.sui.usdcAmount} · Solana $${chains.solana.usdcAmount} · Base $${chains.base.usdcAmount} (CCTP $${chains.base.cctp?.usdcAmount}) · Ethereum CCTP $${chains.ethereum.cctp?.usdcAmount}. Run: passki-agent dwallet sponsor 0x… --curve ${curve} for a pay link + QR.` });
      return;
    }
    case 'voucher': {
      const id = positional[2];
      if (!id) die('usage: passki-agent dwallet voucher <voucherId>');
      out(await getDWalletVoucher(id, { api }));
      return;
    }
    case 'redeem': {
      const agent = load(positional[2]);
      const id = positional[3];
      const file = flag('dkg-file');
      if (!id || !file) die('usage: passki-agent dwallet redeem <agent> <voucherId> --dkg-file dkg.json [--curve secp256k1|ed25519]');
      const dkg = JSON.parse(readFileSync(file, 'utf8'));
      const r = await agent.redeemSponsoredDWallet(id, dkg, { curve: (flag('curve') ?? 'secp256k1') as 'secp256k1' | 'ed25519', api });
      out({ ok: true, digest: r.digest, voucher: r.voucher, owner: agent.address });
      return;
    }
    default:
      die('usage: passki-agent dwallet <quote|sponsor|voucher|redeem> …   (run passki-agent with no arguments for help)');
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
        const url = agent.parent === 'passki.eth'
          ? `${api}/api/pq/name/${agent.name}`
          : `${api}/api/ens/profile/${agent.name}?parent=${encodeURIComponent(agent.parent)}`;
        const r = await fetch(url).catch(() => null);
        live = r ? await r.json().catch(() => null) : null;
      }
      out({ name: agent.fullName, parent: agent.name ? agent.parent : null, address: agent.address, profile: agent.name ? `https://${agent.name}.passki.xyz` : null, live });
      return;
    }
    case 'sign-in': {
      const agent = load(positional[1]);
      const domain = flag('domain'), nonce = flag('nonce');
      if (!domain || !nonce) die('usage: passki-agent sign-in <name> --domain example.com --nonce <from the site> [--ttl 300]');
      out(agent.signIn({ domain, nonce, uri: flag('uri'), ttlSeconds: flag('ttl') ? Number(flag('ttl')) : undefined }));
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
      const res = await fetch(`${api}/api/ai/v1/usage`, { headers: await agent.aiHeaders('') });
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
  ai <name> "<prompt>" [--model id] [--json]    open-model chat, metered under the name
  ai-usage <name>                               today's tokens + receipts
  pay <name> <url> [--max-mist N]               pay an x402 price in SUI (cap: 0.1 SUI), get the item

  persona grant <owner> --delegate <0x…|agent> [--prefix p] [--max-claims N] [--expires-in 30d]
                                                owner lets a delegate claim free names (10/day pool)
  persona grant --owner 0x… --delegate …        same, authorized by the operator token (Grok Build)
  persona create <agent> <label> --grant <id> [--parent whelm.eth]
                                                delegate claims <label>.passki.eth (or .whelm.eth / .waap.eth) under the grant
  persona list <owner|0x…>                      grants + persona names for an owner
  persona revoke <owner> <id> [--cascade]       stop new claims (cascade: mark its names revoked)

  dwallet quote [--curve secp256k1|ed25519]     read-only: exact USDC (rounded up to the cent) to sponsor a dWallet from Sui / Solana / Base / Ethereum
  dwallet sponsor <0x…|agent> [--curve ed25519] [--sponsor 0x…] [--expires-in 7d]
                                                USDC-paid sponsored dWallet voucher (operator token: funded now)
  dwallet voucher <voucherId>                   voucher status (pending / funded / redeemed / expired)
  dwallet redeem <agent> <voucherId> --dkg-file F   recipient redeems with its locally prepared DKG

  bridge quote --from <chain> --to <chain> --amount 2.5 --recipient <addr> [--standard]
                                                Circle CCTP V2 quote + burn payload (sui, base, ethereum, solana)
  bridge status <chain> <txHash>                Iris attestation status for a burn
  bridge complete <chain> <txHash> [--voucher iv_…] [--as <agent>]   agent claims the USDC on Sui (pays ≈0.005 SUI gas); funds the voucher

  Keys: ${dir} (PASSKI_AGENT_DIR), or PASSKI_AGENT_KEY=suiprivkey…
  Operator: PASSKI_OPERATOR_TOKEN or --operator-token-file (skips daily name limits)
  API: ${api} (PASSKI_API)
`);
  }
}
main().catch((e) => die(e instanceof Error ? e.message : String(e)));
