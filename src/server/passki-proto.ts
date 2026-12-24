/**
 * Serve the canonical `proto/passki.proto` schema at GET /passki.proto.
 * The Worker imports that file as text so the live URL cannot drift from git.
 */

import passkiProto from '../../proto/passki.proto' with { type: 'text' };

export const PASSKI_PROTO_PATH = '/passki.proto';

export function handlePasskiProto(): Response {
  return new Response(passkiProto, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=300',
    },
  });
}
