/**
 * SSRF guard for callable-name `forward` handlers.
 * Only public HTTPS URLs are allowed. Private, loopback, link-local, and
 * metadata addresses are refused, including after DNS resolution.
 */

const BLOCKED_HOSTS = new Set(['localhost', 'metadata.google.internal', 'metadata.google.com']);

export function isBlockedIp(ip: string): boolean {
  const raw = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return true;
  if (raw === '::1' || raw === '::' || raw === '0:0:0:0:0:0:0:1') return true;
  if (raw.startsWith('fe80:') || raw.startsWith('fc') || raw.startsWith('fd')) return true;
  if (raw.startsWith('::ffff:')) return isBlockedIp(raw.slice(7));

  const v4 = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) {
    // Hostnames are not IPs; treat unknown non-IPv4 strings that contain ':' as IPv6-ish and block ULA/link-local only.
    return raw.includes(':') && (raw.startsWith('fc') || raw.startsWith('fd') || raw.startsWith('fe80'));
  }
  const o = v4.slice(1).map(Number);
  if (o.some((n) => n > 255)) return true;
  const [a, b] = o as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true;
  return false;
}

function hostnameBlocked(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (BLOCKED_HOSTS.has(h)) return true;
  if (h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return true;
  if (isBlockedIp(h)) return true;
  return false;
}

export type PublicHttpsCheck = { ok: true; url: URL } | { ok: false; error: string };

export async function assertPublicHttpsUrl(
  input: unknown,
  opts: { resolve?: (hostname: string) => Promise<string[]> } = {},
): Promise<PublicHttpsCheck> {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: 'forward URL is required' };
  const s = input.trim();
  if (s.length > 2048) return { ok: false, error: 'forward URL is too long' };
  if (/[\\\s\x00-\x1f]/.test(s)) return { ok: false, error: 'forward URL contains whitespace or control characters' };
  let url: URL;
  try { url = new URL(s); } catch { return { ok: false, error: 'forward URL is not a valid URL' }; }
  if (url.protocol !== 'https:') return { ok: false, error: 'forward URL must use https' };
  if (url.username || url.password) return { ok: false, error: 'credentials in URLs are not allowed' };
  if (url.port && url.port !== '443') return { ok: false, error: 'non-default ports are not allowed' };
  if (hostnameBlocked(url.hostname)) return { ok: false, error: 'forward URL host is not a public address' };

  const resolve = opts.resolve ?? resolvePublicDns;
  let addrs: string[];
  try { addrs = await resolve(url.hostname); } catch { return { ok: false, error: 'forward URL host could not be resolved' }; }
  if (!addrs.length) return { ok: false, error: 'forward URL host could not be resolved' };
  if (addrs.some((ip) => isBlockedIp(ip))) return { ok: false, error: 'forward URL resolves to a private address' };
  return { ok: true, url };
}

async function resolvePublicDns(hostname: string): Promise<string[]> {
  if (isBlockedIp(hostname) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
    return [hostname];
  }
  const out: string[] = [];
  for (const type of ['A', 'AAAA'] as const) {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
      headers: { accept: 'application/dns-json' },
      redirect: 'manual',
    });
    if (!res.ok) continue;
    const j = await res.json().catch(() => null) as { Answer?: Array<{ type?: number; data?: string }> } | null;
    for (const a of j?.Answer ?? []) {
      if ((type === 'A' && a.type === 1) || (type === 'AAAA' && a.type === 28)) {
        if (typeof a.data === 'string') out.push(a.data);
      }
    }
  }
  return out;
}

export async function fetchForwardJson(
  target: string,
  body: unknown,
  opts: { fetch?: typeof fetch; resolve?: (hostname: string) => Promise<string[]> } = {},
): Promise<{ ok: true; status: number; body: unknown } | { ok: false; error: string }> {
  const checked = await assertPublicHttpsUrl(target, { resolve: opts.resolve });
  if (!checked.ok) return checked;
  const f = opts.fetch ?? fetch;
  const res = await f(checked.url.toString(), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/plain;q=0.8' },
    body: JSON.stringify(body ?? {}),
  });
  if (res.status >= 300 && res.status < 400) return { ok: false, error: 'redirect refused by SSRF guard' };
  const text = await res.text();
  const slice = text.length > 16_384 ? text.slice(0, 16_384) : text;
  let parsed: unknown = slice;
  try { parsed = JSON.parse(slice); } catch { parsed = { text: slice }; }
  return { ok: true, status: res.status, body: parsed };
}
