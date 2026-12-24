import { describe, expect, test } from 'bun:test';
import {
  createGrpcConvertFetch,
  createServerSuiGrpcClient,
  isCloudflareWorkersRuntime,
  withGrpcWebConvert,
} from './grpc-transport.js';

describe('Workers gRPC convert fetch', () => {
  test('does not treat bun test as Cloudflare Workers', () => {
    expect(isCloudflareWorkersRuntime()).toBe(false);
  });

  test('leaves RequestInit unchanged outside Workers so Node/Vitest/browser stay intact', () => {
    const init = withGrpcWebConvert({ method: 'POST' }, { workers: false });
    expect(init).toEqual({ method: 'POST' });
    expect('cf' in (init as object)).toBe(false);
  });

  test('sets cf.grpcWeb=convert on Workers without dropping existing cf fields', () => {
    const init = withGrpcWebConvert(
      { method: 'POST', cf: { cacheTtl: 30 } } as RequestInit,
      { workers: true },
    ) as RequestInit & { cf?: { grpcWeb?: string; cacheTtl?: number } };
    expect(init.cf?.grpcWeb).toBe('convert');
    expect(init.cf?.cacheTtl).toBe(30);
  });

  test('retries with passthrough when convert fails against a gRPC-Web-only upstream', async () => {
    const calls: Array<string | undefined> = [];
    const baseFetch: typeof fetch = async (_input, init) => {
      const mode = (init as { cf?: { grpcWeb?: string } } | undefined)?.cf?.grpcWeb;
      calls.push(mode);
      if (mode === 'convert') {
        return new Response('conversion failed', { status: 403 });
      }
      return new Response('ok', {
        status: 200,
        headers: { 'content-type': 'application/grpc-web+proto' },
      });
    };

    const grpcFetch = createGrpcConvertFetch(baseFetch, { workers: true });
    const res = await grpcFetch('https://grpc-web-only.example/svc/Method', {
      method: 'POST',
      headers: { 'content-type': 'application/grpc-web+proto' },
      body: new Uint8Array([0, 0, 0, 0, 0]),
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual(['convert', 'passthrough']);
  });

  test('does not retry non-gRPC requests', async () => {
    let n = 0;
    const baseFetch: typeof fetch = async () => {
      n += 1;
      return new Response('nope', { status: 403 });
    };
    const grpcFetch = createGrpcConvertFetch(baseFetch, { workers: true });
    const res = await grpcFetch('https://example.com/json', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(403);
    expect(n).toBe(1);
  });

  test('createServerSuiGrpcClient returns a client with a subscription service', () => {
    const client = createServerSuiGrpcClient({
      network: 'mainnet',
      baseUrl: 'https://fullnode.mainnet.sui.io:443',
    });
    expect(client.subscriptionService).toBeDefined();
    expect(typeof client.subscriptionService.subscribeCheckpoints).toBe('function');
  });
});
