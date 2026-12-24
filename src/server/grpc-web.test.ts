import { describe, expect, test } from 'bun:test';
import {
  GRPC_WEB_TRAILER_FLAG,
  buildGrpcWebFrame,
  parseGrpcWebFrames,
  parseGrpcWebTrailers,
} from './grpc-web.js';

describe('gRPC-Web framing', () => {
  test('round-trips a unary data frame', () => {
    const payload = new Uint8Array([0x08, 0x01, 0x12, 0x02, 0x6f, 0x6b]);
    const framed = buildGrpcWebFrame(payload);
    expect(framed[0]).toBe(0);
    expect(framed.byteLength).toBe(5 + payload.byteLength);

    const frames = parseGrpcWebFrames(framed);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.trailer).toBe(false);
    expect([...frames[0]!.payload]).toEqual([...payload]);
  });

  test('parses a trailer frame with grpc-status', () => {
    const data = buildGrpcWebFrame(new Uint8Array([0x0a]));
    const trailerBytes = new TextEncoder().encode('grpc-status:0\r\ngrpc-message:\r\n');
    const trailer = buildGrpcWebFrame(trailerBytes, GRPC_WEB_TRAILER_FLAG);
    const body = new Uint8Array(data.byteLength + trailer.byteLength);
    body.set(data, 0);
    body.set(trailer, data.byteLength);

    const frames = parseGrpcWebFrames(body);
    expect(frames).toHaveLength(2);
    expect(frames[1]!.trailer).toBe(true);
    expect(parseGrpcWebTrailers(frames[1]!.payload)).toEqual({
      status: 0,
      message: '',
    });
  });

  test('rejects a truncated frame', () => {
    expect(() => parseGrpcWebFrames(new Uint8Array([0, 0, 0, 0, 4, 1]))).toThrow(/truncated/i);
  });
});
