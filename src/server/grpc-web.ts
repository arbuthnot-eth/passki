/**
 * Minimal gRPC-Web framing.
 *
 * Cloudflare Workers speak Fetch, and Cloudflare converts native HTTP/2 gRPC
 * to gRPC-Web at the edge. These helpers encode and decode the 5-byte
 * length-prefixed frames used by both directions. No protobuf runtime.
 */

export const GRPC_WEB_DATA_FLAG = 0x00;
export const GRPC_WEB_TRAILER_FLAG = 0x80;

export interface GrpcWebFrame {
  trailer: boolean;
  payload: Uint8Array;
}

/** Prefix `payload` with the gRPC-Web 1-byte flag + 4-byte big-endian length. */
export function buildGrpcWebFrame(
  payload: Uint8Array,
  flags: number = GRPC_WEB_DATA_FLAG,
): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = flags & 0xff;
  const len = payload.byteLength;
  out[1] = (len >>> 24) & 0xff;
  out[2] = (len >>> 16) & 0xff;
  out[3] = (len >>> 8) & 0xff;
  out[4] = len & 0xff;
  out.set(payload, 5);
  return out;
}

/** Build a complete unary gRPC-Web response: data frame + trailer frame. */
export function buildGrpcWebUnaryResponse(
  message: Uint8Array,
  status = 0,
  grpcMessage = '',
): Uint8Array {
  const data = buildGrpcWebFrame(message, GRPC_WEB_DATA_FLAG);
  const trailerText = `grpc-status:${status}\r\ngrpc-message:${grpcMessage}\r\n`;
  const trailer = buildGrpcWebFrame(new TextEncoder().encode(trailerText), GRPC_WEB_TRAILER_FLAG);
  const out = new Uint8Array(data.byteLength + trailer.byteLength);
  out.set(data, 0);
  out.set(trailer, data.byteLength);
  return out;
}

/** Parse every complete gRPC-Web frame in `body`. Throws on truncation. */
export function parseGrpcWebFrames(body: Uint8Array): GrpcWebFrame[] {
  const frames: GrpcWebFrame[] = [];
  let offset = 0;
  while (offset < body.byteLength) {
    if (offset + 5 > body.byteLength) {
      throw new Error('truncated gRPC-Web frame header');
    }
    const flags = body[offset]!;
    const len =
      ((body[offset + 1]! << 24) |
        (body[offset + 2]! << 16) |
        (body[offset + 3]! << 8) |
        body[offset + 4]!) >>>
      0;
    offset += 5;
    if (offset + len > body.byteLength) {
      throw new Error('truncated gRPC-Web frame payload');
    }
    frames.push({
      trailer: (flags & GRPC_WEB_TRAILER_FLAG) !== 0,
      payload: body.subarray(offset, offset + len),
    });
    offset += len;
  }
  return frames;
}

/** Read the first data-frame payload from a unary request or response. */
export function firstGrpcWebMessage(body: Uint8Array): Uint8Array {
  const frames = parseGrpcWebFrames(body);
  const data = frames.find((f) => !f.trailer);
  if (!data) throw new Error('gRPC-Web body has no data frame');
  return data.payload;
}

export function parseGrpcWebTrailers(payload: Uint8Array): { status: number; message: string } {
  const text = new TextDecoder().decode(payload);
  let status = 2;
  let message = '';
  for (const line of text.split(/\r\n/)) {
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'grpc-status') status = Number(value);
    if (key === 'grpc-message') {
      try {
        message = decodeURIComponent(value);
      } catch {
        message = value;
      }
    }
  }
  return { status, message };
}

/** Concatenate frames into one body. */
export function concatFrames(frames: Uint8Array[]): Uint8Array {
  const total = frames.reduce((n, f) => n + f.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.byteLength;
  }
  return out;
}
