// Quota adapter: Claude/Codex profiles via `clausona list --json` (owned by the boss).
// clausona handles auth + a 5-minute cache. We never read credentials, and we drop personal
// fields (email, org name) before anything is stored or broadcast.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AccountRecord, UsageWindow, Provider } from '../core/types.ts';

const CLAUSONA = process.env.FARM_CLAUSONA || join(homedir(), '.local/bin/clausona');

type RawWindow = { usedPercent?: number; resetsAt?: string | null; label?: string } | null | undefined;
interface RawProfile {
  name?: string; tool?: string; plan?: string; configDir?: string; isPrimary?: boolean;
  quota?: { session?: RawWindow; weekly?: RawWindow; scopedLimits?: RawWindow[]; state?: string; fetchedAt?: number } | null;
}

const win = (w: RawWindow): UsageWindow | undefined =>
  w && typeof w.usedPercent === 'number'
    ? { usedPercent: w.usedPercent, resetsAt: w.resetsAt ?? null, ...(w.label ? { label: w.label } : {}) }
    : undefined;

export function parseClausona(json: unknown, now: number): AccountRecord[] {
  if (!Array.isArray(json)) return [];
  const out: AccountRecord[] = [];
  for (const p of json as RawProfile[]) {
    if (!p || typeof p.name !== 'string') continue;
    const tool = p.tool === 'codex' ? 'codex' : p.tool === 'claude' ? 'claude' : null;
    if (!tool) continue;
    const profile = p.name.includes(':') ? p.name.split(':')[1] : p.name;
    const isGpt = tool === 'codex';   // codex:<name> → account gpt:<name> (matches the farm's GPT accounts)
    const label = isGpt ? `GPT${profile === 'default' ? '' : ' ' + profile.toUpperCase()}`
      : `Claude${profile === 'default' ? '' : ' ' + profile.toUpperCase()}`;
    const q = p.quota;
    const rec: AccountRecord = {
      id: isGpt ? `gpt:${profile}` : p.name, provider: (isGpt ? 'gpt' : tool) as Provider, label,
      ...(p.plan ? { plan: p.plan } : {}),
      ...(p.configDir ? { configDir: p.configDir } : {}),
      ...(p.isPrimary ? { main: true } : {}),
    };
    if (q) {
      const fetchedAt = typeof q.fetchedAt === 'number' ? q.fetchedAt : now;
      const scoped = (q.scopedLimits || []).map(win).filter((w): w is UsageWindow => !!w);
      rec.quota = {
        ...(win(q.session) ? { session: win(q.session) } : {}),
        ...(win(q.weekly) ? { weekly: win(q.weekly) } : {}),
        ...(scoped.length ? { scoped } : {}),
        state: q.state === 'ok' ? (now - fetchedAt > 15 * 60_000 ? 'stale' : 'ok') : q.state === 'expired' ? 'expired' : 'unknown',
        source: 'clausona', fetchedAt,
      };
    } else {
      rec.quota = { state: 'unknown', source: 'clausona', fetchedAt: now };
    }
    out.push(rec);
  }
  return out;
}

export function fetchClausona(opts: { refresh?: boolean; timeoutMs?: number } = {}): Promise<AccountRecord[]> {
  const args = ['list', '--json', ...(opts.refresh ? ['--refresh'] : [])];
  return new Promise((resolve) => {
    execFile(CLAUSONA, args, { timeout: opts.timeoutMs ?? 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      try { resolve(parseClausona(JSON.parse(stdout), Date.now())); } catch { resolve([]); }
    });
  });
}
