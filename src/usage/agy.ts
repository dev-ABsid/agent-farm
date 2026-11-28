// Antigravity quota via `agy -p /usage` (owned by the boss). The slash command is handled by the CLI itself:
// no model call, 0 tokens (verified 2026-11-28). Output (in the JSON `response`), one TSV row per window:
//   Gemini Models <TAB> Weekly Limit Remaining <TAB> 83% <TAB> 2026-12-03T07:19:51Z
//   Gemini Models <TAB> Five Hour Limit Remaining <TAB> 95% <TAB> 2026-11-28T12:18:42Z
//   Claude and GPT models <TAB> … <TAB> 100% <TAB> 1970-01-01T00:00:00Z   (epoch = window not started)
import { execFile } from 'node:child_process';
import type { AccountRecord, UsageWindow } from '../core/types.ts';

export interface AgyPool { pool: string; window: 'session' | 'weekly'; remaining: number; resetsAt: string | null }

export function parseAgyUsage(response: string): AgyPool[] {
  const out: AgyPool[] = [];
  for (const line of response.split('\n')) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 4) continue;
    const [pool, label, pct, reset] = cols;
    const m = /^(\d+(?:\.\d+)?)%$/.exec(pct);
    if (!m) continue;
    const window = /five\s*hour|5\s*h/i.test(label) ? 'session' : /week/i.test(label) ? 'weekly' : null;
    if (!window) continue;
    const t = Date.parse(reset);
    out.push({ pool, window, remaining: Number(m[1]), resetsAt: Number.isFinite(t) && t > 86_400_000 ? new Date(t).toISOString() : null });
  }
  return out;
}

/** Gemini pool → main session/weekly windows; other pools (Claude and GPT) → scoped limits. */
export function agyQuota(pools: AgyPool[], now: number): AccountRecord['quota'] {
  if (!pools.length) return { state: 'unknown', source: 'agy /usage', fetchedAt: now };
  const win = (p?: AgyPool): UsageWindow | undefined => p ? { usedPercent: Math.max(0, 100 - p.remaining), resetsAt: p.resetsAt } : undefined;
  const main = (w: 'session' | 'weekly') => pools.find((p) => /gemini/i.test(p.pool) && p.window === w) ?? pools.find((p) => p.window === w);
  const scoped = pools.filter((p) => !/gemini/i.test(p.pool))
    .map((p) => ({ usedPercent: Math.max(0, 100 - p.remaining), resetsAt: p.resetsAt, label: `${p.pool} · ${p.window === 'session' ? '5h' : 'week'}` }));
  return {
    ...(win(main('session')) ? { session: win(main('session')) } : {}),
    ...(win(main('weekly')) ? { weekly: win(main('weekly')) } : {}),
    ...(scoped.length ? { scoped } : {}),
    state: 'ok', source: 'agy /usage', fetchedAt: now,
  };
}

export function fetchAgyUsage(cmd: string, timeoutMs = 60_000): Promise<AgyPool[]> {
  return new Promise((resolve) => {
    execFile(cmd, ['--output-format', 'json', '-p', '/usage'], { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      try { const d = JSON.parse(stdout); resolve(typeof d?.response === 'string' ? parseAgyUsage(d.response) : []); } catch { resolve([]); }
    });
  });
}
