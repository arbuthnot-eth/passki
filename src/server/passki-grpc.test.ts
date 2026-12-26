import { describe, expect, test } from 'bun:test';
import { handlePasskiGrpc, PASSKI_GRPC_PREFIX } from './passki-grpc.js';
import {
  buildGrpcWebFrame,
  parseGrpcWebFrames,
  parseGrpcWebTrailers,
} from './grpc-web.js';
import { decodeHealthResponse, encodeHealthRequest, encodeResolveRequest, decodeResolveResponse, encodeQuoteRequest, decodeQuoteResponse } from './passki-grpc-proto.js';

function grpcWebRequest(method: string, payload: Uint8Array): Request {
  return new Request(`https://passki.xyz${PASSKI_GRPC_PREFIX}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/grpc-web+proto' },
    body: buildGrpcWebFrame(payload),
  });
}

async function readUnary(res: Response): Promise<{ message: Uint8Array; status: number }> {
  const buf = new Uint8Array(await res.arrayBuffer());
  const frames = parseGrpcWebFrames(buf);
  const data = frames.find((f) => !f.trailer);
  const trailer = frames.find((f) => f.trailer);
  expect(data).toBeDefined();
  expect(trailer).toBeDefined();
  return {
    message: data!.payload,
    status: parseGrpcWebTrailers(trailer!.payload).status,
  };
}

describe('passki.v1.PasskiService', () => {
  test('Health returns ok over gRPC-Web', async () => {
    const res = await handlePasskiGrpc(grpcWebRequest('Health', encodeHealthRequest()), {
      resolveName: async () => [],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/grpc-web');
    const unary = await readUnary(res);
    expect(unary.status).toBe(0);
    expect(decodeHealthResponse(unary.message)).toEqual({
      ok: true,
      status: 'ok',
      version: 'passki.v1',
    });
  });

  test('Resolve returns Sui addresses for a name', async () => {
    const res = await handlePasskiGrpc(grpcWebRequest('Resolve', encodeResolveRequest('brando')), {
      resolveName: async (name) => name === 'brando' ? ['0xabc'] : [],
    });
    const unary = await readUnary(res);
    expect(unary.status).toBe(0);
    expect(decodeResolveResponse(unary.message)).toEqual({
      name: 'brando',
      found: true,
      addresses: ['0xabc'],
    });
  });

  test('Resolve deduplicates addresses while preserving order', async () => {
    const res = await handlePasskiGrpc(grpcWebRequest('Resolve', encodeResolveRequest('brando')), {
      resolveName: async () => ['0xabc', '0xdef', '0xabc', '', '0xdef', '0x123'],
    });
    const unary = await readUnary(res);
    expect(unary.status).toBe(0);
    expect(decodeResolveResponse(unary.message)).toEqual({
      name: 'brando',
      found: true,
      addresses: ['0xabc', '0xdef', '0x123'],
    });
  });

  test('Quote returns the standard mint price for a label', async () => {
    const res = await handlePasskiGrpc(grpcWebRequest('Quote', encodeQuoteRequest({ action: 'mint', label: 'brando' })), {
      resolveName: async () => [],
    });
    const unary = await readUnary(res);
    expect(unary.status).toBe(0);
    const quote = decodeQuoteResponse(unary.message);
    expect(quote.action).toBe('mint');
    expect(quote.label).toBe('brando');
    expect(quote.priceUsd).toBe('10');
    expect(quote.currency).toBe('USD');
  });

  test('unknown methods return grpc UNIMPLEMENTED', async () => {
    const res = await handlePasskiGrpc(grpcWebRequest('Nope', new Uint8Array()), {
      resolveName: async () => [],
    });
    const unary = await readUnary(res);
    expect(unary.status).toBe(12);
  });
});
