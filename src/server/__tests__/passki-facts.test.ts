import { describe, expect, test } from 'bun:test';
import { planChat } from '../web4-open-models.js';
import { withPasskiFacts, PASSKI_FACTS } from '../passki-facts.js';
import { readFileSync } from 'node:fs';

const LEO = { role: 'system', content: 'You are Leo.' };

describe('every model can say what Passki is', () => {
  test('free models get the facts when asked, after the caller\'s own instructions', () => {
    const plan = planChat({ model: 'gpt-oss-120b', messages: [LEO, { role: 'user', content: 'What is Passki?' }] } as never);
    expect(plan.convo).toHaveLength(2);
    expect(plan.convo[0]).toEqual({ role: 'system', content: `You are Leo.\n\n${PASSKI_FACTS}` });
    const bare = planChat({ model: 'gpt-oss-120b', messages: [{ role: 'user', content: 'what is passki' }] } as never);
    expect(String(bare.convo[0]?.content)).toContain(PASSKI_FACTS);
  });

  test('nothing changes when nobody asks about Passki', () => {
    const plan = planChat({ model: 'gpt-oss-120b', messages: [LEO, { role: 'user', content: 'What is a passkey?' }] } as never);
    expect(plan.convo[0]).toEqual(LEO);
    const messages = [LEO, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'Passki here' }];
    expect(withPasskiFacts(messages)).toEqual(messages);
  });

  test('the caller\'s messages are not edited in place, and a missing system message is added', () => {
    const mine = [{ ...LEO }, { role: 'user', content: 'Passki?' }];
    withPasskiFacts(mine);
    expect(mine[0]).toEqual(LEO);
    expect(withPasskiFacts([{ role: 'user', content: 'Passki?' }])[0]).toEqual({ role: 'system', content: PASSKI_FACTS });
  });

  test('paid models get them too', () => {
    const src = readFileSync(new URL('../openrouter-suipay.ts', import.meta.url), 'utf8');
    expect(src).toContain("withPasskiFacts([{ role: 'system', content: spec.identity }, ...parsed.messages])");
  });

  test('the facts lead with what Passki does and make no spending-limit or usage claims', () => {
    for (const t of ['passkey', 'no seed phrase', 'you.passki.eth', 'USDC', 'no API key', 'Sui mainnet', 'Brave Leo']) expect(PASSKI_FACTS).toContain(t);
    expect(PASSKI_FACTS).not.toMatch(/spend(ing)? (limit|cap)|downloads|users/i);
    expect(PASSKI_FACTS.length).toBeLessThan(1100);
  });
});
