// "Keep going until done" for farm runs: when a turn ends without the done condition, send a follow-up into the
// same session (resume), within a turn limit and a quota ceiling. Never switches account unless allowFallback.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RunProvider, RunRecord, RunSpec, Runner } from '../core/contracts-s2.ts';

export type LoopStop = 'done' | 'quota' | 'turn-limit' | 'error' | 'cancelled';

export interface LoopCondition {
  until?: string;          // marker text: looked for in doneFile, else in the turn's final message
  doneFile?: string;       // relative to the run's cwd
  doneCmd?: string;        // shell check in the run's cwd; exit 0 = done
  maxTurns: number;
  stopAtQuota?: number;    // stop when the account's 5h or weekly usage reaches this %
  allowFallback?: boolean; // let a failed start retry on another account
}

export interface LoopRecord {
  id: string;
  label: string;
  provider: RunProvider;
  accountId: string;
  cwd: string;
  cond: LoopCondition;
  turn: number;
  runIds: string[];
  sessionId?: string;
  resumes: boolean;        // false: the provider can't resume, each turn is a fresh session told to carry on
  state: 'running' | 'checking' | 'held' | 'paused' | 'stopped';
  heldTurns?: number;      // turns a captcha (or a pause-now) cut short: they don't count toward maxTurns
  pauseRequested?: boolean; // asked to pause: it waits after the current turn ends
  queued?: number;         // messages from the user waiting for the next turn
  quotaPct?: number | null;
  stopReason?: LoopStop;
  stopDetail?: string;
  startedAt: number;
  endedAt?: number;
}

export const RESUMABLE = new Set<RunProvider>(['claude', 'gpt', 'mirai', 'agy', 'agy2', 'cursor']);
const NOT_DONE_RE = /\bnot (yet )?(complete|completed|finished|done)\b|\bincomplete\b|\bremaining (work|steps|tasks)\b/i;

export function looksUnfinished(finalText: string | undefined): boolean {
  return !!finalText && NOT_DONE_RE.test(finalText);
}

export function continuePrompt(cond: LoopCondition, turn: number, why: string): string {
  const target = cond.doneCmd ? `the check \`${cond.doneCmd}\` passes`
    : cond.until && cond.doneFile ? `${cond.doneFile} contains "${cond.until}"`
    : cond.until ? `your final message contains "${cond.until}"`
    : `${cond.doneFile} exists`;
  return `Continue the same task. You are not done yet: ${why}. The task is complete only when ${target}. `
    + `Pick up where you stopped, keep working without asking for confirmation, and only write the done marker when the work is really finished. (turn ${turn} of ${cond.maxTurns})`;
}

/** The user's queued messages, oldest first, in front of the next turn's prompt. */
export function messagesBlock(msgs: string[]): string {
  return msgs.length ? `${msgs.map((m) => `Message from the user: ${m}`).join('\n\n')}\n\n` : '';
}

export function loopTask(l: LoopRecord): string {
  const t = `turn ${l.turn}/${l.cond.maxTurns}`;
  const q = (l.quotaPct != null ? ` · quota ${Math.round(l.quotaPct)}%${l.cond.stopAtQuota != null ? `/${l.cond.stopAtQuota}%` : ''}` : '')
    + (l.queued ? ` · ${l.queued} message${l.queued === 1 ? '' : 's'} queued` : '');
  if (l.state === 'paused') return `${l.label} · ⏸ paused by you · ${t}${q}`;
  if (l.pauseRequested && l.state !== 'stopped') return `${l.label} · pausing after this turn · ${t}${q}`;
  if (l.state === 'held') return `${l.label} · ⏸ on hold: captcha, waiting for you to solve it · ${t}${q}`;
  if (l.state === 'stopped') return `${l.label} · ■ stopped: ${l.stopReason}${l.stopDetail ? ` (${l.stopDetail})` : ''} · ${t}${q}`;
  const want = l.cond.until ? `"${l.cond.until}"` : l.cond.doneCmd ? `\`${l.cond.doneCmd}\`` : l.cond.doneFile;
  return `${l.label} · ${t} · ${l.state === 'checking' ? 'checking' : 'waiting for'} ${want}${q}`;
}

export interface LoopDeps {
  runner: Runner;
  quotaUsed: (accountId: string) => number | null;      // highest of the account's windows, in %
  refreshQuota: () => Promise<unknown>;
  runCheck?: (cmd: string, cwd: string) => Promise<boolean>;
  onChange?: (loop: LoopRecord, runId: string | undefined) => void;
  pollMs?: number;
  doneFilePollMs?: number;   // how often a turn checks for the done file while the agent is still running
  doneGraceMs?: number;      // after the done file appears, how long the agent may keep going before the farm ends the turn
  metCaptcha?: (runId: string) => boolean;                                   // the turn met a captcha
  holdGate?: (owner: string, stillWanted: () => boolean) => Promise<void>;   // resolves once the user has solved it
  now?: () => number;
}

export function shellCheck(cmd: string, cwd: string, timeoutMs = 10 * 60_000): Promise<boolean> {
  return new Promise((res) => {
    const child = spawn('bash', ['-lc', cmd], { cwd, stdio: 'ignore', detached: true });
    const timer = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } res(false); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); res(false); });
    child.on('exit', (code) => { clearTimeout(timer); res(code === 0); });
  });
}

export function createLoops(d: LoopDeps) {
  const now = d.now ?? Date.now;
  const pollMs = d.pollMs ?? 120_000;
  const doneFilePollMs = d.doneFilePollMs ?? 15_000;
  const doneGraceMs = d.doneGraceMs ?? 120_000;
  const runCheck = d.runCheck ?? shellCheck;
  const loops = new Map<string, LoopRecord>();
  const byRun = new Map<string, string>();
  const waiters = new Map<string, Array<(l: LoopRecord) => void>>();
  const cancelled = new Set<string>();
  const current = new Map<string, string>();   // loop id → running run id
  const inbox = new Map<string, string[]>();   // loop id → user messages for the next turn
  const interrupted = new Map<string, 'message' | 'pause'>();   // loop id → why the running turn was cut short (the loop carries on)
  const resumers = new Map<string, () => void>();

  const snapshot = (l: LoopRecord): LoopRecord => ({ ...l, cond: { ...l.cond }, runIds: [...l.runIds] });
  const changed = (l: LoopRecord) => d.onChange?.(snapshot(l), current.get(l.id) ?? l.runIds.at(-1));

  function stop(l: LoopRecord, reason: LoopStop, detail?: string): void {
    if (l.state === 'stopped') return;
    l.state = 'stopped'; l.stopReason = reason; l.stopDetail = detail; l.endedAt = now();
    current.delete(l.id);
    changed(l);
    for (const w of waiters.get(l.id) ?? []) w(snapshot(l));
    waiters.delete(l.id);
  }

  // only the done file can be checked while the agent still works: --until in the reply and --done-cmd wait for the turn's end
  function doneFileMet(l: LoopRecord): boolean {
    const c = l.cond;
    if (!c.doneFile || c.doneCmd) return false;
    const p = resolve(l.cwd, c.doneFile);
    try { return existsSync(p) && (!c.until || readFileSync(p, 'utf8').includes(c.until)); } catch { return false; }
  }

  async function isDone(l: LoopRecord, run: RunRecord): Promise<boolean> {
    const c = l.cond;
    if (c.doneFile) {
      const p = resolve(l.cwd, c.doneFile);
      if (!existsSync(p)) return false;
      if (c.until && !readFileSync(p, 'utf8').includes(c.until)) return false;
    } else if (c.until && !(run.finalText ?? '').includes(c.until)) return false;
    if (c.doneCmd && !(await runCheck(c.doneCmd, l.cwd))) return false;
    return true;
  }

  async function overQuota(l: LoopRecord, refresh: boolean): Promise<boolean> {
    if (l.cond.stopAtQuota == null) return false;
    if (refresh) { try { await d.refreshQuota(); } catch { /* use the last reading */ } }
    l.quotaPct = d.quotaUsed(l.accountId);
    return l.quotaPct != null && l.quotaPct >= l.cond.stopAtQuota;
  }

  const takeInbox = (l: LoopRecord): string[] => { const m = inbox.get(l.id) ?? []; inbox.delete(l.id); l.queued = 0; return m; };

  // end the running turn but keep the loop: it carries on in the same session with the next turn (cancel() would stop it for good)
  function interrupt(l: LoopRecord, why: 'message' | 'pause'): boolean {
    const r = current.get(l.id);
    if (!r || l.state !== 'running') return false;
    if (!d.runner.cancel(r)) return false;
    interrupted.set(l.id, why);
    return true;
  }

  function live(id: string): LoopRecord {
    const l = loops.get(id);
    if (!l) throw new Error(`Unknown loop: ${id}`);
    if (l.state === 'stopped') throw new Error(`loop ${id} has stopped (${l.stopReason})`);
    return l;
  }

  async function drive(l: LoopRecord, base: RunSpec): Promise<void> {
    let spec = base;
    let why = '';
    for (;;) {
      if (cancelled.has(l.id)) return stop(l, 'cancelled');
      if (l.pauseRequested) {
        l.state = 'paused'; l.pauseRequested = false; changed(l);
        await new Promise<void>((res) => { resumers.set(l.id, res); });
        resumers.delete(l.id);
        if (cancelled.has(l.id)) return stop(l, 'cancelled');
        l.state = 'running';
        if (l.turn > 0) why = 'you were paused and the user has resumed you, so carry on where you stopped';
        if (await overQuota(l, true)) return stop(l, 'quota', `${Math.round(l.quotaPct ?? 0)}% ≥ ${l.cond.stopAtQuota}%`);
        changed(l);
      }
      l.turn += 1;
      const msgs = takeInbox(l);
      if (l.turn > 1) {
        const resume = l.resumes && l.sessionId;
        spec = {
          ...spec,
          requestId: `${l.id}-t${l.turn}`,
          prompt: resume ? messagesBlock(msgs) + continuePrompt(l.cond, l.turn, why) : `${base.prompt}\n\n---\n\n${messagesBlock(msgs)}${continuePrompt(l.cond, l.turn, why)} A previous session already worked on this; check the files for what is done before continuing.`,
          ...(resume ? { resumeSessionId: l.sessionId } : {}),
        };
      } else if (msgs.length) spec = { ...spec, prompt: `${messagesBlock(msgs)}${spec.prompt}` };
      spec = { ...spec, label: `${l.label} · ${l.turn}/${l.cond.maxTurns}`, loop: { id: l.id, turn: l.turn, maxTurns: l.cond.maxTurns } };
      let rec: RunRecord;
      try { rec = d.runner.start(spec); } catch (err) { return stop(l, 'error', err instanceof Error ? err.message : String(err)); }
      l.runIds.push(rec.id); byRun.set(rec.id, l.id); current.set(l.id, rec.id); l.state = 'running';
      changed(l);

      let quotaHit = false;
      const timer = l.cond.stopAtQuota != null ? setInterval(() => {
        void overQuota(l, true).then((over) => {
          changed(l);
          if (over && !quotaHit) { quotaHit = true; d.runner.cancel(rec.id); }
        });
      }, pollMs) : undefined;
      let endedByFarm = false, doneSeenAt: number | undefined;
      const doneTimer = setInterval(() => {
        if (endedByFarm || !doneFileMet(l)) return;
        doneSeenAt ??= now();
        if (now() - doneSeenAt >= doneGraceMs) { endedByFarm = true; d.runner.cancel(current.get(l.id) ?? rec.id); }
      }, doneFilePollMs);
      let done: RunRecord;
      try { done = await d.runner.wait(rec.id); } finally { if (timer) clearInterval(timer); clearInterval(doneTimer); }
      if (done.id !== rec.id) { byRun.set(done.id, l.id); l.runIds.push(done.id); }
      if (done.sessionId) l.sessionId = done.sessionId;
      if (done.spec.accountId !== l.accountId || done.spec.provider !== l.provider) {   // a fallback took over (allowFallback only)
        l.accountId = done.spec.accountId; l.provider = done.spec.provider; l.resumes = RESUMABLE.has(l.provider);
        spec = { ...spec, provider: done.spec.provider, model: done.spec.model, accountId: done.spec.accountId,
          claudeConfigDir: done.spec.claudeConfigDir, codexHome: done.spec.codexHome, resumeSessionId: undefined };
      }
      current.delete(l.id);
      const cutShort = done.status === 'cancelled' ? interrupted.get(l.id) : undefined;
      interrupted.delete(l.id);

      if (endedByFarm && !cancelled.has(l.id)) return stop(l, 'done', 'done file written; the farm ended the turn');
      if (quotaHit) return stop(l, 'quota', `${Math.round(l.quotaPct ?? 0)}% ≥ ${l.cond.stopAtQuota}%`);
      if (cancelled.has(l.id) || (done.status === 'cancelled' && !cutShort)) return stop(l, 'cancelled');
      if (done.status === 'failed') return stop(l, 'error', done.error ?? done.diagnosis ?? 'run failed');

      l.state = 'checking'; changed(l);
      if (await isDone(l, done)) return stop(l, 'done');
      if (cancelled.has(l.id)) return stop(l, 'cancelled');
      if (d.metCaptcha?.(done.id) || d.metCaptcha?.(rec.id)) {
        l.state = 'held'; l.heldTurns = (l.heldTurns ?? 0) + 1; changed(l);
        await d.holdGate?.(`loop:${l.id}`, () => !cancelled.has(l.id));
        if (cancelled.has(l.id)) return stop(l, 'cancelled');
        l.state = 'running'; changed(l);
        why = 'a captcha stopped the last turn and the user has dealt with it, so carry on where you stopped';
        continue;
      }
      if (await overQuota(l, true)) return stop(l, 'quota', `${Math.round(l.quotaPct ?? 0)}% ≥ ${l.cond.stopAtQuota}%`);
      if (cutShort === 'pause') l.heldTurns = (l.heldTurns ?? 0) + 1;   // paused time is not a turn
      if (l.turn - (l.heldTurns ?? 0) >= l.cond.maxTurns) return stop(l, 'turn-limit', `${l.cond.maxTurns} turns${inbox.get(l.id)?.length ? ` (${inbox.get(l.id)!.length} message(s) not delivered)` : ''}`);
      why = cutShort === 'message' ? 'the user interrupted your last turn to send you a message: read it, adjust if needed and carry on'
        : cutShort === 'pause' ? 'you were paused and the user has resumed you, so carry on where you stopped'
        : done.status === 'timeout' ? 'the last turn hit its time limit' : 'the done condition is not met yet';
    }
  }

  function start(base: RunSpec, cond: LoopCondition): LoopRecord {
    if (!cond.until && !cond.doneFile && !cond.doneCmd) throw new Error('a loop needs --until, --done-file or --done-cmd');
    if (!(cond.maxTurns >= 1)) throw new Error('maxTurns must be ≥ 1');
    const id = `loop-${base.requestId.replace(/^run-/, '')}`;
    const existing = loops.get(id);
    if (existing) return snapshot(existing);
    const l: LoopRecord = {
      id, label: base.label ?? base.provider, provider: base.provider, accountId: base.accountId, cwd: base.cwd, cond,
      turn: 0, runIds: [], resumes: RESUMABLE.has(base.provider), state: 'running', startedAt: now(),
    };
    loops.set(id, l);
    const spec: RunSpec = {
      ...base,
      requestId: `${id}-t1`,
      keepSession: true,
      owner: base.owner ?? `loop:${id}`,
      retry: { max: base.retry?.max ?? 1, fallbackSeats: cond.allowFallback ? base.retry?.fallbackSeats ?? [] : [] },
    };
    void (async () => {
      if (await overQuota(l, true)) return stop(l, 'quota', `already at ${Math.round(l.quotaPct ?? 0)}% before turn 1`);
      await drive(l, spec);
    })().catch((err) => stop(l, 'error', err instanceof Error ? err.message : String(err)));
    return snapshot(l);
  }

  return {
    start,
    get: (id: string) => { const l = loops.get(id); return l ? snapshot(l) : undefined; },
    list: () => [...loops.values()].map(snapshot),
    forRun: (runId: string) => { const id = byRun.get(runId); const l = id ? loops.get(id) : undefined; return l ? snapshot(l) : undefined; },
    cancel(id: string): boolean {
      const l = loops.get(id);
      if (!l || l.state === 'stopped') return false;
      cancelled.add(id);
      resumers.get(id)?.();
      const r = current.get(id);
      if (r) d.runner.cancel(r); else if (l.state !== 'checking') stop(l, 'cancelled');
      return true;
    },
    /** Queue a message for the next turn; now = end the running turn first (the loop carries on, same session). */
    say(id: string, text: string, now = false): { queued: number; interrupted: boolean } {
      const l = live(id);
      const q = inbox.get(id) ?? []; q.push(text); inbox.set(id, q); l.queued = q.length;
      const cut = now && l.state === 'running' && interrupt(l, 'message');
      changed(l);
      return { queued: q.length, interrupted: cut || interrupted.has(id) };
    },
    /** Hold between turns (default: after the current turn; now: end it first). The session is kept. */
    pause(id: string, now = false): { interrupted: boolean } {
      const l = live(id);
      if (l.state === 'paused') return { interrupted: false };
      l.pauseRequested = true;
      const cut = now && interrupt(l, 'pause');
      if (now && interrupted.get(id) === 'message') interrupted.set(id, 'pause');
      changed(l);
      return { interrupted: cut };
    },
    /** Carry on after a pause (same session); an optional message goes with the next turn. */
    resume(id: string, text?: string): void {
      const l = live(id);
      if (l.state !== 'paused' && !l.pauseRequested) throw new Error(`loop ${id} is not paused`);
      if (text) { const q = inbox.get(id) ?? []; q.push(text); inbox.set(id, q); l.queued = q.length; }
      l.pauseRequested = false;
      const r = resumers.get(id);
      if (r) r(); else changed(l);
    },
    wait(id: string): Promise<LoopRecord> {
      const l = loops.get(id);
      if (!l) return Promise.reject(new Error(`Unknown loop: ${id}`));
      if (l.state === 'stopped') return Promise.resolve(snapshot(l));
      return new Promise((res) => { const w = waiters.get(id) ?? []; w.push(res); waiters.set(id, w); });
    },
  };
}

export type Loops = ReturnType<typeof createLoops>;
