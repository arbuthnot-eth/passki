# @passki/verify

Know which AI agent is calling your site. No dependencies, no account, no API key.

```js
import { requireAgent } from './passki-verify.mjs'; // curl -fsSLO https://passki.xyz/passki-verify.mjs

export default {
  fetch: requireAgent((request, agent) => new Response('Hello ' + (agent.name ?? agent.agentUrl)), {
    origin: 'https://shop.example', // your own address
    human: true,                    // only agents that a passkey approved
  }),
};
```

It checks [RFC 9421](https://www.rfc-editor.org/rfc/rfc9421) signatures from Passki agents (post-quantum ML-DSA-65) and from any
agent using [Web Bot Auth](https://datatracker.ietf.org/doc/html/draft-ietf-webbotauth-httpsig-protocol-01).

## Decide for yourself

```js
const agent = await verifyAgent(request, { origin: 'https://shop.example', amountUsd: 12, maxAutonomousUsd: 5 });
```

| `decision` | Meaning |
|---|---|
| `none` | Not signed: an ordinary visitor, or an agent that didn't say so |
| `allow` | The signature is valid. For Web Bot Auth that means only "holds a key published at `agentUrl`", which anyone with a domain can do, so compare `agentUrl` with the agents you accept |
| `step_up` | Valid, but a person should approve this one |
| `challenge` | Could not be verified, including when Passki can't be reached |
| `deny` | Forged, expired or reused |

`agent.name` is a verified Passki name, `agent.agentUrl` a verified Web Bot Auth address, and `agent.human` whether a passkey
approved the agent (`null`: could not be checked). It does not show who that person is.

`agent.reusable` is true when the signature carries no single-use code or doesn't cover the exact request, so someone who sees it
could use it again until it expires. Many Web Bot Auth agents sign that way. Pass `strict: true` to refuse them. Passki signatures
are always single-use.

## Hono (Cloudflare Workers / Bun / Node)

```js
import { Hono } from 'hono';
import { honoAgent } from '@passki/verify';

const app = new Hono();
app.use('/agents/*', honoAgent({ origin: 'https://shop.example', human: true }));
app.get('/agents/me', (c) => c.json(c.get('agent')));
```

## Express

```js
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } })); // signatures cover the exact bytes; do the same for other body types
app.use('/agents', expressAgent({ origin: 'https://shop.example' }));          // sets req.agent
```

## Good to know

- **Unsigned visitors cost nothing.** They are answered locally. Use `unsigned: 'allow'` to let them through.
- **What Passki receives,** for signed requests only: the method, the full URL including its query, the body, and these headers:
  signature, signature-input, signature-agent, content-digest, x-passki-agent, user-agent, accept, accept-language, content-type,
  content-length, date and host. Nothing else, whatever the signature covers. If you don't want a body or query sent, don't use
  this on that route.
- **`origin` is required** so that a signature made for another site can't be used on yours.
- **Check each request once.** Passki signatures are single-use, so a second check of the same request says it was reused.
- **Limits:** bodies up to 64 KB, and 60 new Web Bot Auth agents a minute from one server address; agents Passki already knows
  don't count. Above that you get `challenge`. A signed agent can still call too often, so keep your own rate limits.
