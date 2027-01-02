export const LOGIN_RESULT_KEY = 'passki:login:result';

export function validOrigin(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.origin !== raw) return null;
    if (u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) return u.origin;
  } catch {}
  return null;
}

export function validReturnTo(raw: string | null, origin: string | null, selfOrigin: string): string | null {
  if (!raw || !origin || origin !== selfOrigin) return null;
  try {
    const u = new URL(raw, origin);
    if (u.origin !== origin) return null;
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) return null;
    return u.href;
  } catch {}
  return null;
}

export function parseLoginPopupParams(search: string, selfOrigin: string): {
  origin: string | null;
  nonce: string;
  returnTo: string | null;
  valid: boolean;
} {
  const q = new URLSearchParams(search);
  const origin = validOrigin(q.get('origin'));
  const nonce = q.get('nonce') || '';
  const returnTo = validReturnTo(q.get('return_to'), origin, selfOrigin);
  const valid = Boolean(origin && /^[A-Za-z0-9_-]{8,128}$/.test(nonce));
  return { origin, nonce, returnTo, valid };
}
