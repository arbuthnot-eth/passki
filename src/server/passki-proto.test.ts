import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { handlePasskiProto, PASSKI_PROTO_PATH } from './passki-proto.js';

describe('GET /passki.proto', () => {
  test('serves the exact proto/passki.proto schema with CORS and cache headers', async () => {
    const expected = readFileSync(resolve(import.meta.dir, '../../proto/passki.proto'), 'utf8');
    const res = handlePasskiProto();
    expect(PASSKI_PROTO_PATH).toBe('/passki.proto');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toContain('max-age=300');
    expect(await res.text()).toBe(expected);
  });
});
