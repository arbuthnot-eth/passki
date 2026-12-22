import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from './index.js';
import { buildPqBindMessage } from '../../../src/server/agents/ens-subnames.js';
import { verifyPersonalMessageSignaturePQ, verifySuiPersonalMessageMlDsa65 } from '../../../src/sui-pq.js';

// Names claimed before claim-time binding (Dec 13) have no passki.pq record, so their RFC 9421 KYA signatures can't
// be verified. The agent binds its own ML-DSA-65 key to its name, signing as owner and proving it holds the key.

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'bind-bot', parent: 'passki.eth' });

function server() {
  const seen: any[] = [];
  const f = (async (url: any, init: RequestInit) => {
    seen.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true, record: { fullName: 'bind-bot.passki.eth', texts: { 'passki.pq': `ml-dsa-65:${agent.address.toLowerCase()}` } } });
  }) as unknown as typeof fetch;
  return { seen, f };
}

describe('PasskiAgent.bindPqKey', () => {
  test('posts an owner-signed binding of its own key that the server would accept', async () => {
    const s = server();
    const r = await agent.bindPqKey({ fetch: s.f, api: 'https://passki.test' });
    expect(r.pq).toBe(`ml-dsa-65:${agent.address.toLowerCase()}`);
    const [{ url, body }] = s.seen;
    expect(url).toBe('https://passki.test/api/ens/pq-bind');
    expect(body).toMatchObject({ label: 'bind-bot', parent: 'passki.eth', ownerSui: agent.address.toLowerCase(), pqAddress: agent.address.toLowerCase() });
    const msg = new TextEncoder().encode(buildPqBindMessage({ fullName: 'bind-bot.passki.eth', ownerSui: body.ownerSui, pqAddress: body.pqAddress, timestamp: body.timestamp }));
    expect((await verifyPersonalMessageSignaturePQ(msg, body.ownerSignature, { aliasOf: body.ownerSui })).toSuiAddress().toLowerCase()).toBe(body.ownerSui);
    expect(() => verifySuiPersonalMessageMlDsa65(msg, body.pqSignature, body.pqAddress)).not.toThrow();
  });

  test('refuses without a name, and reports server errors', async () => {
    await expect(PasskiAgent.generate().bindPqKey({ fetch: server().f })).rejects.toThrow(/name/);
    const bad = (async () => Response.json({ error: 'Signature does not match owner address' }, { status: 403 })) as unknown as typeof fetch;
    await expect(agent.bindPqKey({ fetch: bad })).rejects.toThrow(/owner address/);
  });
});
