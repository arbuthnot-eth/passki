# gRPC on Passki (Cloudflare Workers)

Cloudflare converts native HTTP/2 gRPC and gRPC-Web in both directions
([changelog, 23 Dec 2026](https://developers.cloudflare.com/changelog/post/2026-12-23-grpc-on-workers/)).
Passki uses that conversion in three places.

## Outbound Sui and Encrypt calls

Server code still speaks gRPC-Web (`SuiGrpcClient`, hand-framed Encrypt
requests). On Workers, `createGrpcConvertFetch` sets
`cf: { grpcWeb: "convert" }` so Cloudflare upgrades the hop to native gRPC.
If conversion fails, the same call is retried as gRPC-Web passthrough so
fullnodes that only speak gRPC-Web keep working.

Node, Vitest, bun test, and the browser never receive a `cf` option.

## Encrypt proxy

`/api/encrypt/*` stays in stub mode by default. Set `ENCRYPT_GRPC_LIVE=1` to
send `encrypt.v1.EncryptService/CreateInput` to
`pre-alpha-dev-1.encrypt.ika-network.net`. The published proto has no
`GetNetworkKey` / decrypt-by-id RPCs, so those JSON routes remain stubbed.

## Inbound `passki.v1.PasskiService`

Native clients can call:

- `POST /passki.v1.PasskiService/Health`
- `POST /passki.v1.PasskiService/Resolve`
- `POST /passki.v1.PasskiService/Quote`

Schema in git: [`proto/passki.proto`](../proto/passki.proto).
Live schema: [`https://passki.xyz/passki.proto`](https://passki.xyz/passki.proto).

```bash
curl -sS https://passki.xyz/passki.proto
grpcurl -proto <(curl -sS https://passki.xyz/passki.proto) passki.xyz:443 passki.v1.PasskiService/Health
```

Local `wrangler dev` does not convert native gRPC. Test with gRPC-Web
(`content-type: application/grpc-web+proto`). **Network → gRPC** is enabled
on the `passki.xyz` zone in production, so native HTTP/2 clients reach the
Worker. Browser and gRPC-Web callers do not need that toggle.
