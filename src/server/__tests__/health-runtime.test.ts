import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runRuntimeHealthChecks, type RuntimeHealthEnv } from '../health-runtime.js';
import { PASS_LEDGER_NAME } from '../openrouter-suipay.js';

const ROOT = resolve(import.meta.dir, '..', '..', '..');

function makeHealthyEnv(): {
  env: RuntimeHealthEnv;
  seen: Array<{ ns: string; name: string }>;
  getAgentByName: <T>(ns: unknown, name: string) => Promise<T>;
} {
  const seen: Array<{ ns: string; name: string }> = [];
  const aiNs = { _tag: 'PASSKI_AI_AGENT' } as unknown as RuntimeHealthEnv['PASSKI_AI_AGENT'];
  const ledgerNs = { _tag: 'PASSKI_LICENSE_LEDGER' } as unknown as RuntimeHealthEnv['PASSKI_LICENSE_LEDGER'];
  const hubNs = {
    idFromName(name: string) {
      seen.push({ ns: 'PASSKI_X402_HUB', name });
      return name;
    },
    get() {
      return {
        async ensLookupSubname(parent: string, label: string) {
          expect(parent).toBe('passki.eth');
          expect(label).toBe('brando');
          return { name: 'brando.passki.eth' };
        },
      };
    },
  } as unknown as RuntimeHealthEnv['PASSKI_X402_HUB'];

  const getAgentByName = async <T>(ns: unknown, name: string): Promise<T> => {
    const tag = (ns as { _tag?: string })?._tag ?? 'unknown';
    seen.push({ ns: tag, name });
    if (tag === 'PASSKI_AI_AGENT') {
      return {
        async usage(limit?: number) {
          expect(limit).toBe(1);
          return { day: '2026-12-23', usedToday: 1234 };
        },
      } as unknown as T;
    }
    if (tag === 'PASSKI_LICENSE_LEDGER') {
      return {
        async passBalance(hash: string) {
          expect(hash).toBe('0'.repeat(64));
          return null;
        },
      } as unknown as T;
    }
    throw new Error(`unexpected namespace ${tag}`);
  };

  return {
    env: {
      AI: { async run() { return {}; } },
      PASSKI_AI_AGENT: aiNs,
      PASSKI_LICENSE_LEDGER: ledgerNs,
      PASSKI_X402_HUB: hubNs,
    },
    seen,
    getAgentByName,
  };
}

describe('runRuntimeHealthChecks', () => {
  test('exercises Workers AI and all three Durable Object bindings in read-only mode', async () => {
    const { env, seen, getAgentByName } = makeHealthyEnv();
    const checks = await runRuntimeHealthChecks(env, { getAgentByName });

    expect(Object.values(checks).every((c) => c.ok)).toBe(true);
    expect(checks.workers_ai?.detail).toBe('bound');
    expect(checks.ai_agent_do?.detail).toContain('2026-12-23');
    expect(checks.license_ledger_do?.detail).toBe('reachable');
    expect(checks.x402_hub_do?.detail).toContain('reachable');
    expect(seen).toContainEqual({ ns: 'PASSKI_AI_AGENT', name: 'global' });
    expect(seen).toContainEqual({ ns: 'PASSKI_LICENSE_LEDGER', name: PASS_LEDGER_NAME });
    expect(seen).toContainEqual({ ns: 'PASSKI_X402_HUB', name: 'ens-registry' });
  });

  test('surfaces WeakRef / Agents SDK DO runtime failures cleanly as failed checks', async () => {
    const { env } = makeHealthyEnv();
    const checks = await runRuntimeHealthChecks(env, {
      getAgentByName: async () => {
        throw new ReferenceError('WeakRef is not defined');
      },
    });

    expect(checks.workers_ai?.ok).toBe(true);
    expect(checks.x402_hub_do?.ok).toBe(true);
    expect(checks.ai_agent_do?.ok).toBe(false);
    expect(checks.ai_agent_do?.detail).toContain('WeakRef is not defined');
    expect(checks.license_ledger_do?.ok).toBe(false);
    expect(checks.license_ledger_do?.detail).toContain('WeakRef is not defined');
  });

  test('fails individual checks when bindings are missing', async () => {
    const checks = await runRuntimeHealthChecks({});
    expect(checks.workers_ai?.ok).toBe(false);
    expect(checks.ai_agent_do?.ok).toBe(false);
    expect(checks.license_ledger_do?.ok).toBe(false);
    expect(checks.x402_hub_do?.ok).toBe(false);
  });
});

describe('.github/workflows/deploy.yml guardrails', () => {
  test('enforces master ref, safe deploy command, pinned actions, and live post-deploy checks', () => {
    const yml = readFileSync(resolve(ROOT, '.github/workflows/deploy.yml'), 'utf8');
    expect(yml).toContain('workflow_dispatch:');
    expect(yml).toContain('refs/heads/master');
    expect(yml).toContain('CLOUDFLARE_API_TOKEN');
    expect(yml).toContain('bun run build');
    expect(yml).toContain('npx wrangler deploy');
    // Never invoke `bun run deploy` (which runs `bun update`).
    expect(yml).not.toMatch(/^\s*run:\s*bun run deploy\b/m);
    // Live post-deploy gates.
    expect(yml).toContain('/api/health?scope=runtime');
    expect(yml).toContain('node scripts/verify-leo-402-demo.mjs --require-base');
    expect(yml).toContain('node public/passki-agent.mjs doctor');
    // Actions pinned to 40-char commit SHAs.
    const usesLines = yml.match(/uses:\s+[^\s]+/g) ?? [];
    expect(usesLines.length).toBeGreaterThanOrEqual(3);
    for (const u of usesLines) {
      expect(u).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});
