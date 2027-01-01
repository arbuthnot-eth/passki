/**
 * Lightweight `passki.v1.PasskiService` over gRPC-Web.
 *
 * Native gRPC clients reach this handler after Cloudflare converts the
 * inbound HTTP/2 call to gRPC-Web. Enable gRPC on the passki.xyz zone
 * (Dashboard → passki.xyz → Network → gRPC) so native clients are not
 * rejected with 403 before they reach the Worker.
 *
 * No Connect-ES / protobuf runtime: three unary methods, hand-framed.
 */

import { standardNamePriceUsd } from '../name-price.js';
import {
  buildGrpcWebUnaryResponse,
  firstGrpcWebMessage,
} from './grpc-web.js';
import {
  decodeCallRequest,
  decodeQuoteRequest,
  decodeResolveRequest,
  encodeCallResponse,
  encodeHealthResponse,
  encodeQuoteResponse,
  encodeResolveResponse,
} from './passki-grpc-proto.js';

export const PASSKI_GRPC_PREFIX = '/passki.v1.PasskiService';

const GRPC_UNIMPLEMENTED = 12;
const GRPC_INVALID_ARGUMENT = 3;
const GRPC_INTERNAL = 13;

export interface PasskiGrpcDeps {
  resolveName: (name: string) => Promise<string[]>;
  callName?: (req: { name: string; inputJson: string; paymentSignature: string; authorization: string }) => Promise<{ status: number; body: string }>;
}

export function isPasskiGrpcPath(pathname: string): boolean {
  return pathname === PASSKI_GRPC_PREFIX || pathname.startsWith(`${PASSKI_GRPC_PREFIX}/`);
}

function grpcWebResponse(message: Uint8Array, status = 0, grpcMessage = ''): Response {
  const body = buildGrpcWebUnaryResponse(message, status, grpcMessage);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(body);
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'application/grpc-web+proto',
      'access-control-allow-origin': '*',
      'access-control-expose-headers': '*',
    },
  });
}

function methodOf(pathname: string): string {
  return pathname.slice(PASSKI_GRPC_PREFIX.length + 1);
}

export async function handlePasskiGrpc(request: Request, deps: PasskiGrpcDeps): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type, x-grpc-web, x-user-agent, grpc-timeout',
      },
    });
  }

  const url = new URL(request.url);
  if (!isPasskiGrpcPath(url.pathname) || request.method !== 'POST') {
    return grpcWebResponse(new Uint8Array(), GRPC_UNIMPLEMENTED, 'unknown method');
  }

  const method = methodOf(url.pathname);
  let payload: Uint8Array;
  try {
    payload = firstGrpcWebMessage(new Uint8Array(await request.arrayBuffer()));
  } catch (err) {
    return grpcWebResponse(
      new Uint8Array(),
      GRPC_INVALID_ARGUMENT,
      err instanceof Error ? err.message : 'invalid gRPC-Web body',
    );
  }

  try {
    if (method === 'Health') {
      return grpcWebResponse(encodeHealthResponse({
        ok: true,
        status: 'ok',
        version: 'passki.v1',
      }));
    }

    if (method === 'Resolve') {
      const { name } = decodeResolveRequest(payload);
      const label = name.trim().toLowerCase().replace(/\.sui$/, '').replace(/\.passki\.eth$/, '');
      if (!label) {
        return grpcWebResponse(new Uint8Array(), GRPC_INVALID_ARGUMENT, 'name is required');
      }
      const addresses = [...new Set((await deps.resolveName(label)).filter(Boolean))];
      return grpcWebResponse(encodeResolveResponse({
        name: label,
        found: addresses.length > 0,
        addresses,
      }));
    }

    if (method === 'Quote') {
      const req = decodeQuoteRequest(payload);
      const action = (req.action || 'mint').toLowerCase();
      const label = req.label.trim().toLowerCase().replace(/\.sui$/, '');
      if (action !== 'mint') {
        return grpcWebResponse(new Uint8Array(), GRPC_INVALID_ARGUMENT, 'only action=mint is supported');
      }
      if (!label) {
        return grpcWebResponse(new Uint8Array(), GRPC_INVALID_ARGUMENT, 'label is required');
      }
      return grpcWebResponse(encodeQuoteResponse({
        action: 'mint',
        label,
        priceUsd: String(standardNamePriceUsd(label)),
        currency: 'USD',
      }));
    }

    if (method === 'Call') {
      if (!deps.callName) {
        return grpcWebResponse(new Uint8Array(), GRPC_UNIMPLEMENTED, 'Call is not available');
      }
      const req = decodeCallRequest(payload);
      const label = req.name.trim().toLowerCase().replace(/\.sui$/, '').replace(/\.passki\.eth$/, '');
      if (!label) {
        return grpcWebResponse(new Uint8Array(), GRPC_INVALID_ARGUMENT, 'name is required');
      }
      const called = await deps.callName({ ...req, name: label });
      let challengeJson = '';
      let resultJson = '';
      let receiptJson = '';
      try {
        const parsed = JSON.parse(called.body) as { result?: unknown; receipt?: unknown };
        if (called.status === 402) challengeJson = called.body;
        else {
          if (parsed.result !== undefined) resultJson = JSON.stringify(parsed.result);
          if (parsed.receipt !== undefined) receiptJson = JSON.stringify(parsed.receipt);
          if (!resultJson) resultJson = called.body;
        }
      } catch {
        if (called.status === 402) challengeJson = called.body;
        else resultJson = called.body;
      }
      return grpcWebResponse(encodeCallResponse({
        paymentRequired: called.status === 402,
        httpStatus: called.status,
        challengeJson,
        resultJson,
        receiptJson,
      }));
    }

    return grpcWebResponse(new Uint8Array(), GRPC_UNIMPLEMENTED, `unknown method ${method}`);
  } catch (err) {
    return grpcWebResponse(
      new Uint8Array(),
      GRPC_INTERNAL,
      err instanceof Error ? err.message : 'internal error',
    );
  }
}
