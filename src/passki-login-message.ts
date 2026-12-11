/**
 * "Sign in with Passki" message — shared by the passki.xyz consent popup and the verifier.
 * Plain text in the spirit of EIP-4361, so a person can read exactly what they sign.
 */
export interface PasskiLoginFields {
  domain: string;          // relying site host, e.g. example.com
  name: string;            // brando.passki.eth
  address: string;         // Sui address that signs (or whose alias signs)
  uri: string;             // relying site origin, e.g. https://example.com
  nonce: string;           // chosen by the relying site
  issuedAt: string;        // ISO-8601
  expirationTime: string;  // ISO-8601
}

const HEAD = ' wants you to sign in with your Passki username:';

export function buildPasskiLoginMessage(f: PasskiLoginFields): string {
  return [
    `${f.domain}${HEAD}`,
    f.name.toLowerCase(),
    '',
    `Address: ${f.address.toLowerCase()}`,
    `URI: ${f.uri}`,
    'Chain: sui:mainnet',
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
    `Expiration Time: ${f.expirationTime}`,
  ].join('\n');
}

export function parsePasskiLoginMessage(text: string): PasskiLoginFields | null {
  const lines = text.split('\n');
  if (lines.length !== 9 || !lines[0].endsWith(HEAD) || lines[2] !== '' || lines[5] !== 'Chain: sui:mainnet') return null;
  const field = (i: number, key: string) => (lines[i].startsWith(`${key}: `) ? lines[i].slice(key.length + 2) : null);
  const f = {
    domain: lines[0].slice(0, -HEAD.length),
    name: lines[1],
    address: field(3, 'Address'),
    uri: field(4, 'URI'),
    nonce: field(6, 'Nonce'),
    issuedAt: field(7, 'Issued At'),
    expirationTime: field(8, 'Expiration Time'),
  };
  if (Object.values(f).some((v) => !v)) return null;
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(f.domain) || !/^[a-z0-9-]{3,63}\.passki\.eth$/.test(f.name)) return null;
  if (!/^0x[0-9a-f]{64}$/.test(f.address!) || !/^[A-Za-z0-9_-]{8,128}$/.test(f.nonce!)) return null;
  let uriHost = '';
  try { uriHost = new URL(f.uri!).host; } catch { return null; }
  if (uriHost !== f.domain) return null;
  if (Number.isNaN(Date.parse(f.issuedAt!)) || Number.isNaN(Date.parse(f.expirationTime!))) return null;
  return f as PasskiLoginFields;
}
