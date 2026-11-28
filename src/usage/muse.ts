// Muse (muse.ai) usage: weekly plan % and the additional-token pack, read from the web app's settings action.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AccountRecord } from '../core/types.ts';

export interface MuseUsage {
  ok: boolean; error?: string; tier?: string; percentUsed?: number; resetsAt?: number; quotaStatus?: string;
  topupBalance?: number; topupTotal?: number; topupLabel?: string;
}

const PYTHON = join(homedir(), '.local/share/uv/tools/muse-cli/bin/python');

export function fetchMuseUsage(action: string, python = PYTHON, timeoutMs = 60_000): Promise<MuseUsage> {
  return new Promise((resolve) => {
    execFile(python, ['-I', join(import.meta.dirname, 'muse-usage.py'), action], { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (err, stdout) => {
      try { resolve(JSON.parse(String(stdout).trim().split('\n').pop() || '')); }
      catch { resolve({ ok: false, error: err ? err.message.split('\n')[0] : 'no output' }); }
    });
  });
}

/** Weekly plan usage → `weekly`; the token pack → a scoped gauge. Muse has no 5-hour window. */
export function museReading(u: MuseUsage, now: number): { quota: NonNullable<AccountRecord['quota']>; plan?: string; note?: string } {
  if (!u.ok || typeof u.percentUsed !== 'number') {
    return { quota: { state: /expired|changed/i.test(u.error ?? '') ? 'expired' : 'unknown', source: 'muse.ai settings', fetchedAt: now }, note: u.error };
  }
  const total = u.topupTotal ?? 0;
  const topupUsed = total > 0 ? Math.round(100 * (1 - (u.topupBalance ?? 0) / total)) : undefined;
  return {
    quota: {
      weekly: { usedPercent: u.percentUsed, resetsAt: u.resetsAt ? new Date(u.resetsAt * 1000).toISOString() : null, label: 'Weekly' },
      ...(topupUsed !== undefined ? { scoped: [{ usedPercent: topupUsed, resetsAt: null, label: 'Tokens' }] } : {}),
      state: 'ok', source: 'muse.ai settings', fetchedAt: now,
    },
    ...(u.tier ? { plan: u.tier } : {}),
    note: `research only${u.topupLabel ? ` · tokens: ${u.topupLabel}` : ''}`,
  };
}
