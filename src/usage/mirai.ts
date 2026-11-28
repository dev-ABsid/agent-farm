// MiraiAPI quota via `mirai-usage` (owned by the boss). The wrapper loads the key itself; farmd never sees it.
// One long window: used/granted tokens until `expiresAt` → shown as a "Quota" meter in the weekly (long) slot.
import { execFile } from 'node:child_process';
import type { AccountRecord } from '../core/types.ts';

export interface MiraiUsage { used: number; granted: number; available: number; expiresAt: number | null; name?: string; unlimited?: boolean }

export function miraiReading(u: MiraiUsage | null, now: number): { quota: AccountRecord['quota']; plan?: string; note?: string } | null {
  if (!u || typeof u.used !== 'number' || typeof u.granted !== 'number' || u.granted <= 0) return null;
  const fmt = (n: number) => n >= 1e6 ? `${+(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k` : String(n);
  return {
    quota: { weekly: { usedPercent: Math.round(u.used / u.granted * 1000) / 10, resetsAt: u.expiresAt ? new Date(u.expiresAt * 1000).toISOString() : null, label: 'Quota' },
      state: 'ok', source: 'mirai api', fetchedAt: now },
    ...(u.name ? { plan: u.name.replace(/^Mirai redeem\s*/i, '').replace(/_/g, ' ') } : {}),
    note: `${fmt(u.used)} / ${fmt(u.granted)} used`,
  };
}

export function fetchMiraiUsage(cmd: string, timeoutMs = 30_000): Promise<MiraiUsage | null> {
  return new Promise((resolve) => {
    execFile(cmd, [], { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
  });
}
