// ChatGPT / Codex CLI usage via local session rollout files (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl).
// Never reads auth.json or any credentials.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountRecord, UsageWindow } from '../core/types.ts';

interface CodexWindow {
  used_percent?: unknown;
  window_minutes?: unknown;
  resets_at?: unknown;
}

interface CodexRateLimits {
  limit_id?: unknown;
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
}

function dayDir(codexHome: string, ts: number): string {
  const d = new Date(ts);
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return join(codexHome, 'sessions', yyyy, mm, dd);
}

function listRolloutFiles(dir: string): Array<{ path: string; mtimeMs: number }> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile()) out.push({ path: full, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore vanished files.
    }
  }
  return out;
}

function extractCodexRateLimits(line: string): CodexRateLimits | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const rec = obj as Record<string, unknown>;
  let payload: Record<string, unknown> | null = null;
  if (rec.type === 'event_msg' && rec.payload && typeof rec.payload === 'object') {
    payload = rec.payload as Record<string, unknown>;
  } else if (rec.type === 'token_count') {
    payload = rec;
  }
  if (!payload || payload.type !== 'token_count') return null;
  const rl = payload.rate_limits;
  if (!rl || typeof rl !== 'object') return null;
  const limits = rl as CodexRateLimits;
  if (limits.limit_id !== 'codex') return null;
  if (!limits.primary && !limits.secondary) return null;
  return limits;
}

function toWindow(w: CodexWindow | null | undefined, now: number, resetPastToZero: boolean): UsageWindow | undefined {
  if (!w || typeof w !== 'object') return undefined;
  const rawPct = typeof w.used_percent === 'number' && Number.isFinite(w.used_percent) ? w.used_percent : null;
  if (rawPct === null) return undefined;
  const rawReset = typeof w.resets_at === 'number' && Number.isFinite(w.resets_at) && w.resets_at > 0 ? w.resets_at : null;
  const resetMs = rawReset !== null ? rawReset * 1000 : null;
  if (resetPastToZero && resetMs !== null && resetMs <= now) {
    return { usedPercent: 0, resetsAt: null };
  }
  return {
    usedPercent: Math.round(rawPct * 10) / 10,
    resetsAt: resetMs !== null ? new Date(resetMs).toISOString() : null,
  };
}

/** Scan today's and yesterday's newest rollout files (up to 20) for the latest Codex rate_limits. */
export function fetchCodexUsage(codexHome: string, now = Date.now()): NonNullable<AccountRecord['quota']> {
  const candidates = [
    ...listRolloutFiles(dayDir(codexHome, now)),
    ...listRolloutFiles(dayDir(codexHome, now - 86_400_000)),
  ]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 20);

  for (const file of candidates) {
    let text: string;
    try {
      text = readFileSync(file.path, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const limits = extractCodexRateLimits(lines[i]);
      if (!limits) continue;
      const session = toWindow(limits.primary, now, true);
      const weekly = toWindow(limits.secondary, now, false);
      if (!session && !weekly) continue;
      return {
        ...(session ? { session } : {}),
        ...(weekly ? { weekly } : {}),
        state: 'ok',
        source: 'codex sessions',
        fetchedAt: Math.round(file.mtimeMs),
      };
    }
  }

  return { state: 'unknown', source: 'codex sessions', fetchedAt: now };
}
