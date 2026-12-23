/**
 * Cloudflare Worker runtime + Durable Object health probes.
 *
 * Exercises live read-only round-trips through the Agents SDK Durable Objects
 * (`PasskiAiAgent`, `PasskiLicenseLedger`) and `PasskiX402Hub` so runtime
 * compatibility regressions (such as `WeakRef is not defined` under an old
 * `compatibility_date` or a broken DO binding) fail `/api/health` immediately
 * instead of surfacing as silent HTTP 500s in production.
 */
import type { PasskiAiAgent } from './agents/passki-ai-agent.js';
import type { PasskiLicenseLedger } from './agents/passki-license-ledger.js';
import type { PasskiX402Hub } from './agents/passki-x402-hub.js';
import { PASS_LEDGER_NAME } from './openrouter-suipay.js';

export interface HealthCheckResult {
  ok: boolean;
  detail: string;
  ms: number;
}

export interface RuntimeHealthEnv {
  AI?: { run: (...args: any[]) => Promise<unknown> };
  PASSKI_AI_AGENT?: DurableObjectNamespace<PasskiAiAgent>;
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace<PasskiLicenseLedger>;
  PASSKI_X402_HUB?: DurableObjectNamespace<PasskiX402Hub>;
}

export interface RuntimeHealthDeps {
  getAgentByName?: <T>(ns: DurableObjectNamespace<any>, name: string) => Promise<T>;
  now?: () => number;
}

const ZERO_PASS_HASH = '0'.repeat(64);

const defaultGetAgentByName = async <T>(ns: DurableObjectNamespace<any>, name: string): Promise<T> =>
  (await import('agents')).getAgentByName(ns as never, name) as unknown as T;

export async function runRuntimeHealthChecks(
  env: RuntimeHealthEnv,
  deps: RuntimeHealthDeps = {},
): Promise<Record<string, HealthCheckResult>> {
  const getAgent = deps.getAgentByName ?? defaultGetAgentByName;
  const now = deps.now ?? Date.now;
  const checks: Record<string, HealthCheckResult> = {};

  const run = async (name: string, fn: () => Promise<string>) => {
    const t = now();
    try {
      checks[name] = { ok: true, detail: await fn(), ms: Math.max(0, now() - t) };
    } catch (err) {
      checks[name] = {
        ok: false,
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 160),
        ms: Math.max(0, now() - t),
      };
    }
  };

  await Promise.all([
    run('workers_ai', async () => {
      if (!env.AI || typeof env.AI.run !== 'function') {
        throw new Error('Workers AI binding missing');
      }
      return 'bound';
    }),
    run('ai_agent_do', async () => {
      if (!env.PASSKI_AI_AGENT) throw new Error('PASSKI_AI_AGENT binding missing');
      const stub = await getAgent<{ usage(limit?: number): Promise<{ day: string; usedToday: number }> }>(
        env.PASSKI_AI_AGENT,
        'global',
      );
      const u = await stub.usage(1);
      if (!u || typeof u.day !== 'string') throw new Error('invalid usage response');
      return `day ${u.day} (${u.usedToday} tokens)`;
    }),
    run('license_ledger_do', async () => {
      if (!env.PASSKI_LICENSE_LEDGER) throw new Error('PASSKI_LICENSE_LEDGER binding missing');
      const stub = await getAgent<{ passBalance(hash: string): Promise<unknown> }>(
        env.PASSKI_LICENSE_LEDGER,
        PASS_LEDGER_NAME,
      );
      await stub.passBalance(ZERO_PASS_HASH);
      return 'reachable';
    }),
    run('x402_hub_do', async () => {
      if (!env.PASSKI_X402_HUB) throw new Error('PASSKI_X402_HUB binding missing');
      const stub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
      const rec = await stub.ensLookupSubname('passki.eth', 'brando');
      return rec ? 'reachable (ens-registry populated)' : 'reachable';
    }),
  ]);

  return checks;
}
