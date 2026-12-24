/**
 * Outbound gRPC transport for Cloudflare Workers.
 *
 * Workers `fetch()` speaks gRPC-Web. Setting `cf: { grpcWeb: "convert" }`
 * asks Cloudflare to upgrade that hop to native HTTP/2 gRPC and convert the
 * response back to gRPC-Web. Node, Vitest, bun test, and browsers ignore or
 * reject `cf`, so conversion is applied only inside the Workers runtime.
 *
 * Existing Sui fullnodes already accept gRPC-Web. If conversion fails, the
 * same request is retried as gRPC-Web passthrough so those backends keep
 * working.
 */

import { SuiGrpcClient } from '@mysten/sui/grpc';
import type { SuiClientTypes } from '@mysten/sui/client';

export type GrpcWebConvertMode = 'convert' | 'passthrough';

export interface WorkersRequestInit extends RequestInit {
  cf?: {
    grpcWeb?: GrpcWebConvertMode;
    [key: string]: unknown;
  };
}

export interface GrpcConvertOptions {
  /** Override runtime detection. Tests pass this explicitly. */
  workers?: boolean;
}

/** True only inside Cloudflare Workers / workerd. */
export function isCloudflareWorkersRuntime(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
  } catch {
    return false;
  }
}

function workersEnabled(opts?: GrpcConvertOptions): boolean {
  return opts?.workers ?? isCloudflareWorkersRuntime();
}

/**
 * Attach `cf.grpcWeb = "convert"` when running on Workers.
 * Outside Workers the original init is returned unchanged.
 */
export function withGrpcWebConvert(
  init: RequestInit | undefined,
  opts?: GrpcConvertOptions,
): RequestInit {
  if (!workersEnabled(opts)) return init ?? {};
  const current = (init ?? {}) as WorkersRequestInit;
  return {
    ...current,
    cf: {
      ...(current.cf ?? {}),
      grpcWeb: 'convert',
    },
  };
}

function headerValue(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return '';
  if (headers instanceof Headers) return headers.get(name) ?? '';
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return found?.[1] ?? '';
  }
  const rec = headers as Record<string, string>;
  const key = Object.keys(rec).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? rec[key] ?? '' : '';
}

function isGrpcWebRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
  const fromInit = headerValue(init?.headers, 'content-type').toLowerCase();
  if (fromInit.includes('application/grpc')) return true;
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return (input.headers.get('content-type') ?? '').toLowerCase().includes('application/grpc');
  }
  return false;
}

function shouldFallbackFromConvert(res: Response): boolean {
  if (res.ok) {
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    // Converted responses come back as gRPC-Web. A JSON/HTML error page is not usable.
    if (ct && !ct.includes('grpc')) return true;
    return false;
  }
  return res.status === 403 || res.status === 415 || res.status === 502 || res.status === 503;
}

/**
 * `fetch` wrapper that converts gRPC-Web to native gRPC on Workers and
 * retries as passthrough when the upstream only speaks gRPC-Web.
 */
export function createGrpcConvertFetch(
  baseFetch: typeof fetch = fetch,
  opts?: GrpcConvertOptions,
): typeof fetch {
  const wrapped: typeof fetch = async (input, init) => {
    if (!workersEnabled(opts) || !isGrpcWebRequest(input, init)) {
      return baseFetch(input, init);
    }

    const convertInit = withGrpcWebConvert(init, { workers: true }) as WorkersRequestInit;
    try {
      const converted = await baseFetch(input, convertInit);
      if (!shouldFallbackFromConvert(converted)) return converted;
    } catch {
      // Convert can throw if the runtime rejects the hop; fall through.
    }

    const passthroughInit: WorkersRequestInit = {
      ...(init ?? {}),
      cf: {
        ...(((init ?? {}) as WorkersRequestInit).cf ?? {}),
        grpcWeb: 'passthrough',
      },
    };
    return baseFetch(input, passthroughInit);
  };
  return wrapped;
}

/** Shared convert fetch for server-side Sui and Encrypt calls. */
export const grpcConvertFetch: typeof fetch = createGrpcConvertFetch();

export interface ServerSuiGrpcClientOptions {
  network: SuiClientTypes.Network;
  baseUrl: string;
  fetch?: typeof fetch;
}

/**
 * Server-side `SuiGrpcClient` that sends gRPC-Web through the convert fetch.
 * Browser code keeps constructing `SuiGrpcClient` directly.
 */
export function createServerSuiGrpcClient(opts: ServerSuiGrpcClientOptions): SuiGrpcClient {
  return new SuiGrpcClient({
    network: opts.network,
    baseUrl: opts.baseUrl,
    fetch: opts.fetch ?? grpcConvertFetch,
  });
}
