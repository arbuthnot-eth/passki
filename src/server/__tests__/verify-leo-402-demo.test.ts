import { describe, expect, test } from 'bun:test';
import { verifyLeoDemo } from '../../../scripts/verify-leo-402-demo.mjs';

function b64Json(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

describe('scripts/verify-leo-402-demo.mjs', () => {
  test('passes all 5 checks when models, privacy, dual-rail 402s, and SSE streaming are live', async () => {
    const fakeFetch = (async (url: string) => {
      if (url.endsWith('/api/ai/v1/models')) {
        return Response.json({
          data: [{ id: 'deepseek-v4.1-flash-1214' }],
          passki: {
            streaming: true,
            prepaidPass: { braveLeoByom: 'Paste your $0.50 prepaid pass...', maxPromptBytes: 16000 },
            privacy: { storesPrompts: false },
          },
        });
      }
      if (url.endsWith('/privacy')) {
        return new Response('<html>Brave Leo BYOM: Passki does not store prompts.</html>', { status: 200 });
      }
      if (url.includes('/pass/')) {
        return new Response('{}', {
          status: 402,
          headers: {
            'www-authenticate': 'Payment id="p1", realm="suipay", method="sui", intent="charge"',
            'payment-required': b64Json({ accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '500000', payTo: '0x1111111111111111111111111111111111111111' }] }),
          },
        });
      }
      if (url.endsWith('/deepseek-v4.1-flash-1214')) {
        return new Response('{}', {
          status: 402,
          headers: {
            'www-authenticate': 'Payment id="c1", realm="suipay", method="sui", intent="charge"',
            'payment-required': b64Json({ accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '5000', payTo: '0x1111111111111111111111111111111111111111' }] }),
          },
        });
      }
      if (url.endsWith('/api/ai/v1/chat/completions')) {
        return new Response(
          'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const report = await verifyLeoDemo('https://passki.xyz', { fetch: fakeFetch, requireBase: true });
    expect(report.ok).toBe(true);
    expect(report.checks).toHaveLength(5);
    expect(report.checks.every((c) => c.status === 'pass')).toBe(true);
  });

  test('warns when Base x402 is omitted and fails when --require-base is set', async () => {
    const suiOnlyFetch = (async (url: string) => {
      if (url.endsWith('/api/ai/v1/models')) {
        return Response.json({
          data: [{ id: 'deepseek-v4.1-flash-1214' }],
          passki: {
            streaming: true,
            prepaidPass: { braveLeoByom: 'Paste pass', maxPromptBytes: 16000 },
            privacy: { storesPrompts: false },
          },
        });
      }
      if (url.endsWith('/privacy')) return new Response('Brave Leo does not store prompts', { status: 200 });
      if (url.includes('/openrouter/deepseek-v4.1-flash-1214')) {
        return new Response('{}', {
          status: 402,
          headers: { 'www-authenticate': 'Payment id="c1", realm="suipay", method="sui", intent="charge"' },
        });
      }
      return new Response('data: {"object":"chat.completion.chunk"}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const warnReport = await verifyLeoDemo('https://passki.xyz', { fetch: suiOnlyFetch, requireBase: false });
    expect(warnReport.ok).toBe(true);
    expect(warnReport.checks.find((c) => c.id === 'paid_ai_402_rails')?.status).toBe('warn');

    const failReport = await verifyLeoDemo('https://passki.xyz', { fetch: suiOnlyFetch, requireBase: true });
    expect(failReport.ok).toBe(false);
    expect(failReport.checks.find((c) => c.id === 'paid_ai_402_rails')?.status).toBe('fail');
  });
});
