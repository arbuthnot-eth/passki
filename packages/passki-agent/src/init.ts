/**
 * One-command agent onboarding: `passki-agent init <name>`.
 *   1. reuse ~/.passki/agents/<label>.json, or generate a fresh post-quantum key (saved 0600 before anything else)
 *   2. claim <label>.<parent> (passki.eth by default; whelm.eth for dev/test agents; waap.eth on request)
 *   3. report what the agent's own wallet still needs for its IKA dWallets (it pays for them itself)
 *   4. print ready-to-paste MCP config for Claude Code, Cursor and Grok Bot
 * Idempotent: re-running finishes whatever is missing and never overwrites a key.
 */
import { PasskiAgent, parseAgentName, agentKeyLabel, dwalletFundingProblem, type AgentNameParent, type DWalletFunds } from './index.js';

/** Parent used for dev/test agents (Brandon's rule: test personas live under whelm.eth). */
export const DEV_AGENT_NAME_PARENT: AgentNameParent = 'whelm.eth';

export interface McpClientConfig {
  serverName: string;
  /** Paste into ~/.cursor/mcp.json, a project's .cursor/mcp.json, Claude Desktop, or Grok Bot's MCP settings. */
  json: { mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> };
  /** One line for Claude Code. */
  claudeCode: string;
  cursorPath: string;
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

/** MCP config that runs `passki-agent mcp --as <agent>` over stdio. */
export function buildMcpConfig(opts: { agent: string; cliPath: string; nodeBin?: string; serverName?: string; keyDir?: string; api?: string }): McpClientConfig {
  const serverName = opts.serverName ?? 'passki-' + agentKeyLabel(opts.agent);
  const command = opts.nodeBin ?? 'node';
  const args = [opts.cliPath, 'mcp', '--as', agentKeyLabel(opts.agent)];
  const env: Record<string, string> = {};
  if (opts.keyDir) env.PASSKI_AGENT_DIR = opts.keyDir;
  if (opts.api) env.PASSKI_API = opts.api;
  const hasEnv = Object.keys(env).length > 0;
  const envFlags = Object.entries(env).map(([k, v]) => '-e ' + k + '=' + shellQuote(v) + ' ').join('');
  return {
    serverName,
    json: { mcpServers: { [serverName]: { command, args, ...(hasEnv ? { env } : {}) } } },
    claudeCode: 'claude mcp add ' + envFlags + serverName + ' -- ' + [command, ...args].map(shellQuote).join(' '),
    cursorPath: '~/.cursor/mcp.json',
  };
}

/** Parent for an init: explicit --parent / suffix wins, else whelm.eth for dev/test, else passki.eth. */
export function initNameFor(name: string, opts: { parent?: string; dev?: boolean } = {}): { label: string; parent: AgentNameParent; fullName: string } {
  const explicit = opts.parent ?? (/\.(passki|whelm|waap)\.eth$/i.test(name.trim()) ? undefined : opts.dev ? DEV_AGENT_NAME_PARENT : undefined);
  return parseAgentName(name, explicit);
}

export interface InitStore {
  read(path: string): string | null;
  write(path: string, text: string): void;
}

export interface InitOptions {
  name: string;
  keyPath: string;
  store: InitStore;
  cliPath: string;
  parent?: string;
  dev?: boolean;
  /** Skip the name claim (offline set-up; re-run init later to claim). */
  claim?: boolean;
  api?: string;
  fetch?: typeof fetch;
  operatorToken?: string;
  description?: string;
  url?: string;
  /** Balance check for the dWallet hint (default: none, so init needs no Sui RPC). */
  funds?: (agent: PasskiAgent) => Promise<DWalletFunds>;
  mcp?: { nodeBin?: string; serverName?: string; keyDir?: string; api?: string };
}

export interface InitResult {
  ok: true;
  created: boolean;
  claimed: boolean;
  name: string;
  address: string;
  keyFile: string;
  profile: string | null;
  stealthMetaAddress: string;
  dwallet: { status: 'ready_to_create' | 'needs_funds' | 'unchecked'; message: string; command: string };
  mcp: McpClientConfig;
  next: string[];
}

export async function initAgent(opts: InitOptions): Promise<InitResult> {
  const want = initNameFor(opts.name, opts);
  const existing = opts.store.read(opts.keyPath);
  let agent: PasskiAgent;
  let created = false;
  if (existing) {
    agent = PasskiAgent.from(existing);
    if (agent.name && agent.fullName !== want.fullName) {
      throw new Error(opts.keyPath + ' already holds ' + agent.fullName + ', not ' + want.fullName + ' — pick another name or --dir');
    }
  } else {
    agent = PasskiAgent.generate();
    opts.store.write(opts.keyPath, JSON.stringify(agent.toKeyFile(), null, 2) + '\n'); // saved before claiming: a claimed name is never orphaned
    created = true;
  }
  let claimed = !!agent.name;
  let profile: string | null = agent.name ? 'https://' + agent.name + '.passki.xyz' : null;
  if (!claimed && opts.claim !== false) {
    try {
      const r = await agent.claimName(want.fullName, { api: opts.api, parent: want.parent, fetch: opts.fetch, operatorToken: opts.operatorToken, description: opts.description, url: opts.url });
      opts.store.write(opts.keyPath, JSON.stringify(agent.toKeyFile(), null, 2) + '\n');
      claimed = true;
      profile = r.profile;
    } catch (e) {
      throw new Error((e instanceof Error ? e.message : String(e)) + ' (the key is saved at ' + opts.keyPath + '; run init again to retry the claim)');
    }
  }
  const label = want.label;
  const dwalletCmd = 'passki-agent dwallet create ' + label;
  let dwallet: InitResult['dwallet'];
  if (opts.funds) {
    const problem = dwalletFundingProblem(await opts.funds(agent), agent.address, 2);
    dwallet = problem
      ? { status: 'needs_funds', message: problem, command: dwalletCmd }
      : { status: 'ready_to_create', message: 'Funded: run the command to create its BTC/ETH and Solana dWallets (the agent pays).', command: dwalletCmd };
  } else {
    dwallet = { status: 'unchecked', message: 'For BTC/ETH + Solana dWallets, send ~0.50 SUI and 8 IKA (or ~0.20 USDC on Sui) to ' + agent.address + ', then run the command.', command: dwalletCmd };
  }
  const mcp = buildMcpConfig({ agent: label, cliPath: opts.cliPath, ...opts.mcp });
  return {
    ok: true,
    created,
    claimed,
    name: claimed ? want.fullName : want.fullName + ' (unclaimed)',
    address: agent.address,
    keyFile: opts.keyPath,
    profile,
    stealthMetaAddress: agent.stealthMetaAddress(),
    dwallet,
    mcp,
    next: [
      mcp.claudeCode,
      'Cursor / Grok Bot: merge mcp.json into ' + mcp.cursorPath + ' (or the client\'s MCP settings)',
      dwalletCmd + '   # after funding',
      'passki-agent fetch ' + label + ' <x402 url>   # pays 402s in Sui USDC from this wallet',
    ],
  };
}
