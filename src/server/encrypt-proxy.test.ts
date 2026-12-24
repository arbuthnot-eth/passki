import { describe, expect, test } from 'bun:test';
import { encryptProxy } from './encrypt-proxy.js';
import { encodeCreateInputResponse, mockEncryptCiphertextBytes } from './encrypt-proto.js';
import { buildGrpcWebFrame, GRPC_WEB_TRAILER_FLAG } from './grpc-web.js';

function trailerOk(): Uint8Array {
  return buildGrpcWebFrame(new TextEncoder().encode('grpc-status:0\r\n'), GRPC_WEB_TRAILER_FLAG);
}

describe('encrypt proxy', () => {
  test('defaults to stub mode and does not call upstream', async () => {
    const res = await encryptProxy.request('/health', {}, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Encrypt-Proxy-Mode')).toBe('stub');
    const body = await res.json() as { mode: string };
    expect(body.mode).toBe('stub');
  });

  test('stub create_input still returns a ciphertext id', async () => {
    const res = await encryptProxy.request('/create_input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        value: btoa('\x01\x00\x00\x00\x00\x00\x00\x00'),
        fheType: 4,
        programId: '4ebfzWdKnrnGseuQpezXdG8yCdHqwQ1SSBHD3bWArND8',
        networkKey: 'U1RVQg==',
      }),
    }, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Encrypt-Proxy-Mode')).toBe('stub');
    const body = await res.json() as { ciphertextId: string };
    expect(body.ciphertextId.startsWith('stub_ct_')).toBe(true);
  });

  test('ENCRYPT_GRPC_LIVE posts a gRPC-Web CreateInput frame through convert fetch', async () => {
    const identifier = new Uint8Array(32).fill(7);
    const responseMsg = encodeCreateInputResponse([identifier]);
    const grpcBody = new Uint8Array([
      ...buildGrpcWebFrame(responseMsg),
      ...trailerOk(),
    ]);

    const seen: Array<{ url: string; cf?: unknown; contentType: string | null }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push({
        url: String(input),
        cf: (init as { cf?: unknown } | undefined)?.cf,
        contentType: new Headers(init?.headers).get('content-type'),
      });
      return new Response(grpcBody, {
        status: 200,
        headers: { 'content-type': 'application/grpc-web+proto' },
      });
    };

    const res = await encryptProxy.request('/create_input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        value: btoa(String.fromCharCode(...new Uint8Array(8).fill(1))),
        fheType: 4,
        programId: '4ebfzWdKnrnGseuQpezXdG8yCdHqwQ1SSBHD3bWArND8',
        networkKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(0x55))),
      }),
    }, {
      ENCRYPT_GRPC_LIVE: '1',
      ENCRYPT_GRPC_URL: 'pre-alpha-dev-1.encrypt.ika-network.net:443',
      ENCRYPT_FETCH: fetchImpl,
      ENCRYPT_WORKERS_RUNTIME: '1',
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Encrypt-Proxy-Mode')).toBe('live');
    const body = await res.json() as { ciphertextId: string };
    expect(body.ciphertextId.length).toBeGreaterThan(20);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toContain('/encrypt.v1.EncryptService/CreateInput');
    expect(seen[0]!.contentType).toBe('application/grpc-web+proto');
    expect(seen[0]!.cf).toEqual({ grpcWeb: 'convert' });
  });

  test('live mode falls back to stub create_input when upstream gRPC fails', async () => {
    const fetchImpl: typeof fetch = async () => new Response('nope', { status: 502 });
    const res = await encryptProxy.request('/create_input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        value: btoa('\x01\x00\x00\x00\x00\x00\x00\x00'),
        fheType: 4,
        programId: '4ebfzWdKnrnGseuQpezXdG8yCdHqwQ1SSBHD3bWArND8',
        networkKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(0x55))),
      }),
    }, {
      ENCRYPT_GRPC_LIVE: '1',
      ENCRYPT_FETCH: fetchImpl,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Encrypt-Proxy-Mode')).toBe('stub');
    const body = await res.json() as { ciphertextId: string };
    expect(body.ciphertextId.startsWith('stub_ct_')).toBe(true);
  });

  test('mockEncryptCiphertextBytes uses the 17-byte pre-alpha layout', () => {
    const bytes = mockEncryptCiphertextBytes(4, new Uint8Array([42, 0, 0, 0, 0, 0, 0, 0]));
    expect(bytes.byteLength).toBe(17);
    expect(bytes[0]).toBe(4);
    expect(bytes[1]).toBe(42);
  });
});
