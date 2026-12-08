// Which URLs a farm agent may open in the shared browser: public http(s) only, never this machine or the local network.
import { isIP } from 'node:net';

const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^169\.254\./, /^0\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

export function checkUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try { url = new URL(String(raw).trim()); } catch { return { ok: false, reason: 'not a valid URL' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: `only http and https pages can be opened (got ${url.protocol})` };
  if (url.username || url.password) return { ok: false, reason: 'URLs with a username or password are not allowed' };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return { ok: false, reason: 'local addresses are blocked' };
  const ipv = isIP(host);
  if (ipv === 4 && PRIVATE_V4.some((r) => r.test(host))) return { ok: false, reason: 'local and private network addresses are blocked' };
  if (ipv === 6 && (host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:'))) return { ok: false, reason: 'local and private network addresses are blocked' };
  if (!ipv && /^\d+$/.test(host)) return { ok: false, reason: 'numeric hosts are blocked' };
  return { ok: true, url };
}
