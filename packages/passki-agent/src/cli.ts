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
 * Keys live in ~/.passki/agents/<name>.json (mode 600), or PASSKI_AGENT_DIR.
 * Operator token (skips the daily name limits): PASSKI_OPERATOR_TOKEN env var or
 * --operator-token-file <path>. Never pass the token itself as an argument.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_API, PasskiAgent } from './index.js';

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const dir = flag('dir') || process.env.PASSKI_AGENT_DIR || join(homedir(), '.passki', 'agents');
const api = flag('api') || process.env.PASSKI_API || DEFAULT_API;
const keyPath = (label: string) => join(dir, `${label.toLowerCase().replace(/\.passki\.eth$/, '')}.json`);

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

async function main() {
  switch (cmd) {
    case 'create': {
      const label = positional[1];
      if (!label) die('usage: passki-agent create <name> [--description "..."] [--url https://...]');
      const path = keyPath(label);
      if (existsSync(path)) die(`${path} already exists — refusing to overwrite an agent key`);
      const agent = PasskiAgent.generate();
      save(path, agent); // save before claiming, so a claimed name is never orphaned
      try {
        const r = await agent.claimName(label, {
          api,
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
        const r = await fetch(`${api}/api/pq/name/${agent.name}`).catch(() => null);
        live = r ? await r.json().catch(() => null) : null;
      }
      out({ name: agent.fullName, address: agent.address, profile: agent.name ? `https://${agent.name}.passki.xyz` : null, live });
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
    case 'ai-usage': {
      const agent = load(positional[1]);
      const res = await fetch(`${api}/api/ai/v1/usage`, { headers: await agent.aiHeaders('') });
      out(await res.json());
      return;
    }
    default:
      process.stdout.write(`passki-agent — post-quantum wallet + .passki.eth name + login for AI agents

  create <name> [--description ..] [--url ..]   new key, claim <name>.passki.eth
  whoami <name>                                 name, address, live record
  sign-in <name> --domain D --nonce N [--ttl S] Sign in with Passki payload (JSON)
  sign <name> "<message>"                       Sui personal-message signature
  ai <name> "<prompt>" [--model id] [--json]    open-model chat, metered under the name
  ai-usage <name>                               today's tokens + receipts
  pay <name> <url> [--max-mist N]               pay an x402 price in SUI (cap: 0.1 SUI), get the item

  Keys: ${dir} (PASSKI_AGENT_DIR), or PASSKI_AGENT_KEY=suiprivkey…
  Operator: PASSKI_OPERATOR_TOKEN or --operator-token-file (skips daily name limits)
  API: ${api} (PASSKI_API)
`);
  }
}
main().catch((e) => die(e instanceof Error ? e.message : String(e)));
