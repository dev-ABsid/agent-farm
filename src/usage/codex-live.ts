// Live ChatGPT / Codex quota from `codex app-server` (account/rateLimits/read). Sends no prompt and spends no quota.
// Session rollout files only update when a Codex turn runs, so they go stale after a reset; this reads the current value.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { AccountRecord, UsageWindow } from '../core/types.ts';

interface LiveWindow { usedPercent?: unknown; resetsAt?: unknown }

function toWindow(w: LiveWindow | null | undefined, now: number): UsageWindow | undefined {
  if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return undefined;
  const resetMs = typeof w.resetsAt === 'number' && w.resetsAt > 0 ? w.resetsAt * 1000 : null;
  if (resetMs !== null && resetMs <= now) return { usedPercent: 0, resetsAt: null };
  return { usedPercent: Math.round(w.usedPercent * 10) / 10, resetsAt: resetMs !== null ? new Date(resetMs).toISOString() : null };
}

export function liveQuota(result: unknown, now: number): NonNullable<AccountRecord['quota']> | null {
  const rl = (result as { rateLimits?: { primary?: LiveWindow; secondary?: LiveWindow } } | null)?.rateLimits;
  if (!rl) return null;
  const session = toWindow(rl.primary, now), weekly = toWindow(rl.secondary, now);
  if (!session && !weekly) return null;
  return { ...(session ? { session } : {}), ...(weekly ? { weekly } : {}), state: 'ok', source: 'codex live', fetchedAt: now };
}

// farmd's PATH often lacks the nvm bin dir where `codex` lives; it sits next to the node binary.
export function resolveCodexBin(command = 'codex'): string {
  if (isAbsolute(command)) return command;
  const nextToNode = join(dirname(process.execPath), command);
  return existsSync(nextToNode) ? nextToNode : command;
}

export function fetchCodexLive(bin: string, codexHome: string, timeoutMs = 8000): Promise<NonNullable<AccountRecord['quota']> | null> {
  return new Promise((resolve) => {
    let done = false, buf = '';
    const child = spawn(bin, ['app-server'], { env: { ...process.env, CODEX_HOME: codexHome, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` }, stdio: ['pipe', 'pipe', 'ignore'] });
    const finish = (q: NonNullable<AccountRecord['quota']> | null) => {
      if (done) return; done = true; clearTimeout(timer);
      try { child.stdin.end(); child.kill(); } catch { /* already gone */ }
      resolve(q);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg: { id?: unknown; result?: unknown };
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 2) finish(liveQuota(msg.result, Date.now()));
      }
    });
    child.stdin.on('error', () => finish(null));
    child.stdin.write([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-farm', version: '1' } } },
      { jsonrpc: '2.0', method: 'initialized' },
      { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read' },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n');
  });
}
