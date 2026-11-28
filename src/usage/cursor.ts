// Cursor plan via `cursor-agent about --format json` (owned by the boss). Cursor's CLI has no usage/quota
// command (verified 2026-11-28); only the plan tier is read here — never the email or auth token.
import { execFile } from 'node:child_process';

export function fetchCursorPlan(cmd: string, timeoutMs = 30_000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(cmd, ['about', '--format', 'json'], { timeout: timeoutMs, maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) return resolve(undefined);
      try { const t = JSON.parse(stdout)?.subscriptionTier; resolve(typeof t === 'string' && t ? t : undefined); } catch { resolve(undefined); }
    });
  });
}

/** Cursor billing-period usage via `cursor-usage` (wrapper loads the login itself; farmd never sees it). */
export interface CursorUsage { billingCycleEnd?: string; planUsage?: { autoPercentUsed?: number; apiPercentUsed?: number; totalPercentUsed?: number } }

export function cursorQuota(u: CursorUsage | null, now: number): import('../core/types.ts').AccountRecord['quota'] | null {
  const p = u?.planUsage;
  if (!p || typeof p.autoPercentUsed !== 'number') return null;
  const end = Number(u!.billingCycleEnd);
  const resetsAt = Number.isFinite(end) && end > 0 ? new Date(end).toISOString() : null;
  const r1 = (n: number) => Math.round(n * 10) / 10;
  return {
    session: { usedPercent: r1(p.autoPercentUsed), resetsAt, label: 'Cursor models' },
    weekly: { usedPercent: r1(p.apiPercentUsed ?? 0), resetsAt, label: 'Other models' },
    state: 'ok', source: 'cursor dashboard', fetchedAt: now,
  };
}

export function fetchCursorUsage(cmd: string, timeoutMs = 30_000): Promise<CursorUsage | null> {
  return new Promise((resolve) => {
    execFile(cmd, [], { timeout: timeoutMs, maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
  });
}
