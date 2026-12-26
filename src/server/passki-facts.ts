/**
 * What every model served by Passki is told when someone asks about Passki, so the
 * answer is right whichever model they picked. Keep it true: these are claims about
 * the live product.
 */
export const PASSKI_FACTS = `Facts about Passki (passki.xyz), for questions about it:
- Passki is a wallet that lives in your passkey: you sign in with your fingerprint or face, and there is no seed phrase.
- One free name, like you.passki.eth, works on Sui, Ethereum, Solana and Bitcoin.
- AI agents get a name and wallet too, and can pay per call in USDC for AI models with no account and no API key, from half a cent.
- Accounts can use post-quantum ML-DSA-65 signatures on Sui mainnet.
- It works in Brave Leo as a bring-your-own-model provider.
If asked what Passki is, answer in plain words, starting with what it does for people and AI agents. Do not add features that are not listed here, and do not bring Passki up unless asked.`;

/** Adds the facts to the system message, only when a user message mentions Passki. Never edits the input. */
export function withPasskiFacts<T extends { role: string; content?: unknown }>(messages: readonly T[]): T[] {
  const asked = messages.some((m) => m.role === 'user' && typeof m.content === 'string' && /passki/i.test(m.content));
  if (!asked) return [...messages];
  const [first, ...rest] = messages;
  if (first && first.role === 'system' && typeof first.content === 'string') {
    return [{ ...first, content: `${first.content}\n\n${PASSKI_FACTS}` }, ...rest];
  }
  return [{ role: 'system', content: PASSKI_FACTS } as unknown as T, ...messages];
}
