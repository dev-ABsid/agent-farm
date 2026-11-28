// Shared helpers for talking to Meta Muse through muse-cli (research runs and VM coding runs).
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const MUSE_CLI = process.env.MUSE_CLI || join(homedir(), '.local/bin/muse-cli');
export const MUSE_PY = join(homedir(), '.local/share/uv/tools/muse-cli/bin/python');

export type Msg = { seq: number; role: string; text: string };
export const emit = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o) + '\n');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function once(args: string[], timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(MUSE_CLI, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout).trim();
      try { return resolve(JSON.parse(text)); } catch { /* not JSON */ }
      const why = `${String(stderr).trim() || text || (err ? err.message : 'no output')}`.split('\n').slice(-3).join(' ');
      reject(new Error(/expired|log ?in|hatch_sess|auth/i.test(why) ? `muse login expired — sign in at https://muse.ai in Firefox, then re-export the cookies (${why})` : why));
    });
  });
}

// Muse's VM sleeps when idle and the gateway answers 502 until it is woken: wake it and retry once.
export async function muse(args: string[], timeoutMs = 300_000): Promise<unknown> {
  try { return await once(args, timeoutMs); } catch (err) {
    if (!/502|WebSocket upgrade|vm.*(asleep|sleep|starting)/i.test(String((err as Error).message))) throw err;
    await once(['wake'], 120_000).catch(() => {});
    await sleep(5_000);
    return once(args, timeoutMs);
  }
}

// One side chat per run: concurrent runs must not read each other's replies or share history.
export async function newThread(): Promise<string> {
  const title = `Agent Farm · ${(process.env.MUSE_TITLE || 'run').slice(0, 60)}`;
  const r = await muse(['session-start', '--title', title]) as { session_id?: string };
  if (!r.session_id) throw new Error('could not create a Muse side chat');
  return r.session_id;
}

export const archive = (t: string) => muse(['session-archive', t], 60_000).catch(() => { /* best effort */ });

export async function history(t: string, limit = 20): Promise<Msg[]> {
  const h = await muse(['history', '--thread', t, '--limit', String(limit)], 60_000);
  return Array.isArray(h) ? (h as Msg[]) : [];
}

/** Assistant messages after `after`, oldest first. */
export const repliesAfter = (h: Msg[], after: number) =>
  h.filter((m) => m.seq > after && m.role === 'assistant' && m.text).sort((a, b) => a.seq - b.seq);

/** Run the VM file bridge (muse-fs.py) and return its JSON. */
export function museFs(args: string[], timeoutMs = 600_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    execFile(MUSE_PY, ['-I', join(import.meta.dirname, 'muse-fs.py'), ...args], { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      let r: Record<string, unknown>;
      try { r = JSON.parse(String(stdout).trim().split('\n').pop() || ''); } catch { return reject(new Error(err ? err.message.split('\n')[0] : 'muse-fs: no output')); }
      if (r.ok === false) return reject(new Error(`muse-fs ${args[0]}: ${String(r.error)}`));
      resolve(r);
    });
  });
}
