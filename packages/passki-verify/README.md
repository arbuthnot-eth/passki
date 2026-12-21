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
| `allow` | The signature is valid. You know which agent it is, not that it is trustworthy |
| `step_up` | Valid, but a person should approve this one |
| `challenge` | Could not be verified, including when Passki can't be reached |
| `deny` | Forged, expired or reused |

`agent.name` is a verified Passki name, `agent.agentUrl` a verified Web Bot Auth address, and `agent.human` whether a passkey
approved the agent (`null`: could not be checked). It does not show who that person is.

## Express

```js
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } })); // signatures cover the exact bytes
app.use('/agents', expressAgent({ origin: 'https://shop.example' }));          // sets req.agent
```

## Good to know

- **Unsigned visitors cost nothing.** They are answered locally. Use `unsigned: 'allow'` to let them through.
- **What Passki receives,** for signed requests only: the method, URL, body, user agent and the headers the signature covers. Never
  cookies or authorization headers. If you don't want a body sent, don't use this on that route.
- **`origin` is required** so that a signature made for another site can't be used on yours.
- **Check each request once.** Signatures are single-use, so a second check of the same request says it was reused.
- **Limits:** bodies up to 64 KB, and 60 Web Bot Auth checks a minute from one server address. Above that you get `challenge`.
