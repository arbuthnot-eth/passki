/**
 * Encrypt Proxy — CF Worker bridge for the dWallet Encrypt pre-alpha service
 *
 * The browser-side `src/client/encrypt.ts` POSTs JSON to `/api/encrypt/*`.
 * This Hono sub-app answers those calls.
 *
 * Default mode is STUB so tests and the browser demo keep working without
 * the pre-alpha executor. Set `ENCRYPT_GRPC_LIVE=1` to send
 * `encrypt.v1.EncryptService/CreateInput` as gRPC-Web. On Cloudflare Workers
 * the outbound hop uses `cf: { grpcWeb: "convert" }` so the executor can be
 * reached over native HTTP/2 gRPC; if that hop fails the proxy retries
 * gRPC-Web passthrough (the pre-alpha host already speaks gRPC-Web) and
 * finally falls back to the stub.
 *
 * EncryptService currently publishes CreateInput and ReadCiphertext only.
 * `/network_key`, `/decrypt`, and `/ciphertext/:id` stay stubbed: the proto
 * has no matching RPCs, and ReadCiphertext needs a BCS-signed message the
 * JSON client does not send.
 */

import { Hono } from 'hono';
import { base58 } from '@scure/base';
import {
  decodeCreateInputResponse,
  encodeCreateInputRequest,
  mockEncryptCiphertextBytes,
} from './encrypt-proto.js';
import {
  buildGrpcWebFrame,
  firstGrpcWebMessage,
  parseGrpcWebFrames,
  parseGrpcWebTrailers,
} from './grpc-web.js';
import { createGrpcConvertFetch, isCloudflareWorkersRuntime } from './grpc-transport.js';

// ---------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------

export interface EncryptProxyEnv {
  /** Upstream gRPC endpoint. Optional — falls back to pre-alpha devnet. */
  ENCRYPT_GRPC_URL?: string;
  /** Set to `1` to call EncryptService/CreateInput. Default remains stub. */
  ENCRYPT_GRPC_LIVE?: string;
  /** Test hook: replace global fetch. */
  ENCRYPT_FETCH?: typeof fetch;
  /** Test hook: pretend to be the Workers runtime so `cf.grpcWeb` is attached. */
  ENCRYPT_WORKERS_RUNTIME?: string;
}

const DEFAULT_ENCRYPT_GRPC_URL = 'pre-alpha-dev-1.encrypt.ika-network.net:443';
const CREATE_INPUT_PATH = '/encrypt.v1.EncryptService/CreateInput';

function resolveUpstream(env: EncryptProxyEnv): string {
  return env.ENCRYPT_GRPC_URL || DEFAULT_ENCRYPT_GRPC_URL;
}

function liveEnabled(env: EncryptProxyEnv): boolean {
  return env.ENCRYPT_GRPC_LIVE === '1' || env.ENCRYPT_GRPC_LIVE === 'true';
}

/**
 * Convert a `host:port` gRPC endpoint into an `https://host` base URL suitable
 * for `fetch()` against a gRPC-Web / converted native gRPC hop.
 */
function grpcEndpointToHttpBase(endpoint: string): string {
  const trimmed = endpoint.replace(/^https?:\/\//, '');
  const [host, port] = trimmed.split(':');
  if (!port || port === '443') return `https://${host}`;
  return `https://${host}:${port}`;
}

// ---------------------------------------------------------------------------
// Types (mirror src/client/encrypt.ts)
// ---------------------------------------------------------------------------

interface CreateInputRequest {
  value: string;       // base64
  fheType: number;
  programId: string;
  networkKey: string;
}

interface CreateInputResponse {
  ciphertextId: string;
  txSignature?: string;
}

interface DecryptionRequest {
  ciphertextId: string;
}

interface DecryptionResponse {
  value: string;       // base64
  fheType: number;
}

interface CiphertextInfo {
  id: string;
  fheType: number;
  programId: string;
  decrypted: boolean;
}

interface NetworkKeyResponse {
  key: string;         // base64
}

// ---------------------------------------------------------------------------
// Stub helpers
// ---------------------------------------------------------------------------

const STUB_MODE_HEADER = ['X-Encrypt-Proxy-Mode', 'stub'] as const;
const LIVE_MODE_HEADER = ['X-Encrypt-Proxy-Mode', 'live'] as const;

function stubLog(method: string, extra?: Record<string, unknown>): void {
  console.log(
    `[encrypt-proxy] STUB MODE — upstream gRPC not requested (${method})`,
    extra ?? {},
  );
}

function stubCiphertextId(): string {
  return `stub_ct_${crypto.randomUUID()}`;
}

function stubTxSignature(): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let out = '';
  for (let i = 0; i < 88; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

const STUB_NETWORK_KEY_B64 = 'U1RVQl9ORVRXT1JLX0tFWV9CNjQ='; // "STUB_NETWORK_KEY_B64"

function decodeB64(value: string): Uint8Array {
  const raw = atob(value);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function ciphertextIdFromBytes(bytes: Uint8Array): string {
  if (bytes.byteLength === 32) return base58.encode(bytes);
  return base58.encode(bytes);
}

async function liveCreateInput(
  env: EncryptProxyEnv,
  body: CreateInputRequest,
): Promise<CreateInputResponse> {
  const valueBytes = decodeB64(body.value);
  const ciphertextBytes = valueBytes.byteLength === 17
    ? valueBytes
    : mockEncryptCiphertextBytes(body.fheType, valueBytes);
  const authorized = base58.decode(body.programId);
  const networkKey = decodeB64(body.networkKey);
  if (authorized.byteLength !== 32) throw new Error('programId must decode to 32 bytes');
  if (networkKey.byteLength !== 32) throw new Error('networkKey must decode to 32 bytes');

  const message = encodeCreateInputRequest({
    chain: 0,
    inputs: [{ ciphertextBytes, fheType: body.fheType }],
    proof: new Uint8Array(),
    authorized,
    networkEncryptionPublicKey: networkKey,
  });

  const workers = env.ENCRYPT_WORKERS_RUNTIME === '1' || isCloudflareWorkersRuntime();
  const fetchImpl = createGrpcConvertFetch(env.ENCRYPT_FETCH ?? fetch, { workers });
  const url = `${grpcEndpointToHttpBase(resolveUpstream(env))}${CREATE_INPUT_PATH}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/grpc-web+proto',
      'x-grpc-web': '1',
    },
    body: buildGrpcWebFrame(message).slice().buffer as ArrayBuffer,
  });
  if (!res.ok) throw new Error(`Encrypt CreateInput HTTP ${res.status}`);

  const buf = new Uint8Array(await res.arrayBuffer());
  const frames = parseGrpcWebFrames(buf);
  const trailer = frames.find((f) => f.trailer);
  if (trailer) {
    const parsed = parseGrpcWebTrailers(trailer.payload);
    if (parsed.status !== 0) {
      throw new Error(parsed.message || `Encrypt CreateInput grpc-status ${parsed.status}`);
    }
  } else {
    const headerStatus = res.headers.get('grpc-status');
    if (headerStatus && headerStatus !== '0') {
      throw new Error(res.headers.get('grpc-message') || `Encrypt CreateInput grpc-status ${headerStatus}`);
    }
  }

  const ids = decodeCreateInputResponse(firstGrpcWebMessage(buf));
  if (!ids[0]) throw new Error('Encrypt CreateInput returned no ciphertext identifier');
  return { ciphertextId: ciphertextIdFromBytes(ids[0]) };
}

// ---------------------------------------------------------------------------
// Hono sub-app
// ---------------------------------------------------------------------------

export const encryptProxy = new Hono<{ Bindings: EncryptProxyEnv }>();

encryptProxy.get('/health', (c) => {
  const live = liveEnabled(c.env);
  c.header('X-Encrypt-Proxy-Mode', live ? 'live' : 'stub');
  return c.json({
    ok: true,
    endpoint: resolveUpstream(c.env),
    mode: live ? 'live' : 'stub',
    liveMethods: live ? ['create_input'] : [],
    note: live
      ? 'CreateInput uses EncryptService gRPC. Other routes stay stubbed because the proto has no matching RPCs.'
      : 'Encrypt proxy is in STUB MODE. Set ENCRYPT_GRPC_LIVE=1 to call CreateInput.',
  });
});

encryptProxy.get('/network_key', (c) => {
  stubLog('getNetworkKey');
  c.header(STUB_MODE_HEADER[0], STUB_MODE_HEADER[1]);
  const res: NetworkKeyResponse = { key: STUB_NETWORK_KEY_B64 };
  return c.json(res);
});

encryptProxy.post('/create_input', async (c) => {
  let body: CreateInputRequest;
  try {
    body = await c.req.json<CreateInputRequest>();
  } catch {
    return c.json({ error: 'invalid JSON body' }, 400);
  }

  if (typeof body.value !== 'string' || typeof body.fheType !== 'number') {
    return c.json(
      { error: 'missing required fields: value (base64 string), fheType (number)' },
      400,
    );
  }

  if (liveEnabled(c.env)) {
    try {
      const live = await liveCreateInput(c.env, body);
      c.header(LIVE_MODE_HEADER[0], LIVE_MODE_HEADER[1]);
      return c.json(live);
    } catch (err) {
      console.warn(
        '[encrypt-proxy] live CreateInput failed, falling back to stub:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  stubLog('createInput', {
    fheType: body.fheType,
    programId: body.programId,
    valueLen: body.value.length,
  });

  c.header(STUB_MODE_HEADER[0], STUB_MODE_HEADER[1]);
  const res: CreateInputResponse = {
    ciphertextId: stubCiphertextId(),
    txSignature: stubTxSignature(),
  };
  return c.json(res);
});

encryptProxy.post('/decrypt', async (c) => {
  let body: DecryptionRequest;
  try {
    body = await c.req.json<DecryptionRequest>();
  } catch {
    return c.json({ error: 'invalid JSON body' }, 400);
  }

  if (!body.ciphertextId || typeof body.ciphertextId !== 'string') {
    return c.json({ error: 'missing required field: ciphertextId' }, 400);
  }

  stubLog('decrypt', { ciphertextId: body.ciphertextId });

  const zero8 = new Uint8Array(8);
  const value = btoa(String.fromCharCode(...zero8));

  c.header(STUB_MODE_HEADER[0], STUB_MODE_HEADER[1]);
  const res: DecryptionResponse = {
    value,
    fheType: 4,
  };
  return c.json(res);
});

encryptProxy.get('/ciphertext/:id', (c) => {
  const id = c.req.param('id');
  stubLog('getCiphertext', { id });

  c.header(STUB_MODE_HEADER[0], STUB_MODE_HEADER[1]);
  const res: CiphertextInfo = {
    id,
    fheType: 4,
    programId: '4ebfzWdKnrnGseuQpezXdG8yCdHqwQ1SSBHD3bWArND8',
    decrypted: false,
  };
  return c.json(res);
});

encryptProxy.all('*', (c) => {
  c.header(STUB_MODE_HEADER[0], STUB_MODE_HEADER[1]);
  return c.json(
    {
      error: 'not_implemented',
      message:
        '[encrypt-proxy] Unknown route. Implements: GET /health, GET /network_key, POST /create_input, POST /decrypt, GET /ciphertext/:id',
      upstream: resolveUpstream(c.env),
    },
    501,
  );
});

export default encryptProxy;
