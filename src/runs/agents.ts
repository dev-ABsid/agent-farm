// Talk to a working farm agent: send it a message, pause it, carry on later. Loops do this themselves (loop.ts: same session,
// next turn); plain runs are interrupted and continued as a follow-up run that resumes the provider session.
// Never SIGSTOP/SIGCONT: provider streams time out while frozen. Interrupt + resume the session instead.
import type { RunProvider, RunRecord, RunSpec, Runner } from '../core/contracts-s2.ts';
import { RESUMABLE, messagesBlock, type Loops } from './loop.ts';

export class AgentError extends Error {
  status: number;
  constructor(message: string, status = 409) { super(message); this.status = status; }
}

export const PAUSED_PROMPT = 'You were paused; carry on where you stopped.';
export const CANT_MESSAGE = "this agent can't take messages; start a new run";
const FOLLOW_UP = ' · follow-up';

/** Whether a run's provider session can be picked up again (text-mode Claude runs don't keep their session, see argv.ts). */
export function canTakeMessages(spec: { provider: RunProvider; mode: RunSpec['mode']; keepSession?: boolean }): boolean {
  if (!RESUMABLE.has(spec.provider)) return false;
  return spec.provider !== 'claude' || spec.mode !== 'text' || !!spec.keepSession;
}

export interface AgentState {
  id: string;                       // the loop or run the board and CLI should talk to
  kind: 'loop' | 'run';
  running: boolean;
  paused: boolean;
  pausing: boolean;                 // pause asked for, the current turn is still ending
  queued: number;
  canMessage: boolean;
  followUp?: string;                // newest follow-up run of a plain run
}

export interface AgentsDeps {
  runner: Runner;
  loops: Loops;
  onChange?: (runId: string) => void;   // a run's paused / queued state changed: republish its agent
  onError?: (runId: string, message: string) => void;
}

export function createAgents(d: AgentsDeps) {
  const pending = new Map<string, string[]>();   // plain run id → messages for its follow-up
  const paused = new Set<string>();              // plain run ids interrupted by a pause
  const watched = new Set<string>();             // plain run ids with a "deliver when it ends" watcher
  const rootOf = new Map<string, string>();      // follow-up run id → the run it grew from
  const newest = new Map<string, string>();      // root run id → its newest follow-up
  const followCount = new Map<string, number>();
  const cutting = new Set<string>();             // plain run ids a "say now" is interrupting (its own hook sends the follow-up)
  const rootFor = (run: RunRecord): string => rootOf.get(run.id) ?? rootOf.get(run.retryOf ?? '') ?? run.retryOf ?? run.id;

  const notify = (runId: string) => { try { d.onChange?.(runId); } catch { /* isolate callback errors */ } };

  // follow retries so the record we read is the one that holds the live session
  function latestOf(run: RunRecord): RunRecord {
    let r = run;
    for (let i = 0; i < 10 && r.retriedAs; i++) { const n = d.runner.get(r.retriedAs); if (!n) break; r = n; }
    return r;
  }

  type Target = { kind: 'loop'; id: string } | { kind: 'run'; run: RunRecord };
  function resolve(id: string): Target {
    const loop = d.loops.get(id);
    if (loop) {
      if (loop.state !== 'stopped') return { kind: 'loop', id: loop.id };
      const last = loop.runIds.at(-1) ? d.runner.get(loop.runIds.at(-1)!) : undefined;
      if (!last) throw new AgentError(`loop ${id} has stopped and left no run to continue`, 409);
      return { kind: 'run', run: followed(last) };
    }
    const run = d.runner.get(id);
    if (!run) throw new AgentError(`no run or loop with id ${id}`, 404);
    const l = run.spec.loop ? d.loops.forRun(run.id) : undefined;
    if (l && l.state !== 'stopped') return { kind: 'loop', id: l.id };
    return { kind: 'run', run: followed(run) };
  }
  function followed(run: RunRecord): RunRecord {
    const n = newest.get(rootFor(run));
    return latestOf((n ? d.runner.get(n) : undefined) ?? run);
  }

  function state(id: string): AgentState {
    const t = resolve(id);
    if (t.kind === 'loop') {
      const l = d.loops.get(t.id)!;
      return { id: l.id, kind: 'loop', running: true, paused: l.state === 'paused', pausing: !!l.pauseRequested && l.state !== 'paused',
        queued: l.queued ?? 0, canMessage: l.resumes };
    }
    const r = t.run;
    return { id: r.id, kind: 'run', running: r.status === 'running', paused: paused.has(r.id), pausing: paused.has(r.id) && r.status === 'running',
      queued: pending.get(r.id)?.length ?? 0, canMessage: canTakeMessages(r.spec) && (!!r.sessionId || r.status === 'running') };
  }

  function reserve(run: RunRecord): string {
    const root = rootFor(run);
    let n = followCount.get(root) ?? 0, id: string;
    do { n += 1; id = `${root}-f${n}`; } while (d.runner.get(id));
    followCount.set(root, n);
    return id;
  }

  function followUp(run: RunRecord, prompt: string, reserved?: string): RunRecord {
    if (!run.sessionId) throw new AgentError('this agent has no session to continue yet', 409);
    const root = rootFor(run);
    const id = reserved ?? reserve(run);
    const { promptChars: _p, browser: _b, loop: _l, slackTools: _s, ...rest } = run.spec;
    const label = run.spec.label ?? run.spec.provider;
    const spec: RunSpec = {
      ...rest, requestId: id, prompt, resumeSessionId: run.sessionId, keepSession: true,
      label: label.endsWith(FOLLOW_UP) ? label : label + FOLLOW_UP, owner: `run:${id}`,
      retry: { max: run.spec.retry?.max ?? 1, fallbackSeats: [] },   // a fallback account could not resume this session
    };
    let rec: RunRecord;
    try { rec = d.runner.start(spec); } catch (err) { throw new AgentError(err instanceof Error ? err.message : String(err), 409); }
    rootOf.set(id, root); newest.set(root, id);
    notify(run.id);
    return rec;
  }

  // a message for a running plain run waits for it to end, then goes out as a follow-up in the same session
  function watch(run: RunRecord): void {
    if (watched.has(run.id)) return;
    watched.add(run.id);
    void d.runner.wait(run.id).then((end) => {
      watched.delete(run.id);
      if (cutting.has(run.id)) return;
      const msgs = pending.get(run.id) ?? [];
      if (paused.has(run.id)) return notify(run.id);   // resume delivers them
      pending.delete(run.id);
      if (!msgs.length) return;
      const last = latestOf(end);
      if ((end.status === 'done' || end.status === 'timeout') && last.sessionId) {
        try { followUp(last, messagesBlock(msgs).trim()); } catch (err) { d.onError?.(run.id, err instanceof Error ? err.message : String(err)); }
      } else d.onError?.(run.id, `run ended ${end.status}: ${msgs.length} queued message(s) not delivered`);
      notify(run.id);
    }, () => { watched.delete(run.id); });
  }

  // stop the run's turn but keep its session, then run `then` once the process is really gone
  function interrupt(run: RunRecord, then: () => void): void {
    if (!run.sessionId) throw new AgentError('this agent has not started its session yet; try again in a few seconds', 409);
    if (!d.runner.cancel(run.id)) throw new AgentError('the run already ended', 409);
    void d.runner.wait(run.id).then(() => then(), () => then());
  }

  return {
    state,
    /** This run's own flags (no follow-up resolution): what its board card shows. */
    flagsOf: (runId: string) => ({ paused: paused.has(runId), pausing: paused.has(runId) && d.runner.get(runId)?.status === 'running', queued: pending.get(runId)?.length ?? 0 }),

    async say(id: string, text: string, opts: { now?: boolean } = {}): Promise<{ id: string; mode: 'queued' | 'interrupted' | 'follow-up'; queued?: number; followUp?: string }> {
      const msg = text.trim();
      if (!msg) throw new AgentError('the message is empty', 400);
      const t = resolve(id);
      if (t.kind === 'loop') {
        const l = d.loops.get(t.id)!;
        if (!l.resumes) throw new AgentError(CANT_MESSAGE, 409);
        const r = d.loops.say(t.id, msg, opts.now);
        return { id: t.id, mode: r.interrupted ? 'interrupted' : 'queued', queued: r.queued };
      }
      const run = t.run;
      if (!canTakeMessages(run.spec)) throw new AgentError(CANT_MESSAGE, 409);
      const q = pending.get(run.id) ?? [];
      if (run.status === 'running' && !paused.has(run.id)) {
        if (opts.now) {
          const nextId = reserve(run);
          q.push(msg);
          interrupt(run, () => {
            cutting.delete(run.id); pending.delete(run.id);
            try { followUp(latestOf(d.runner.get(run.id) ?? run), messagesBlock(q).trim(), nextId); } catch (err) { d.onError?.(run.id, err instanceof Error ? err.message : String(err)); }
            notify(run.id);
          });
          cutting.add(run.id); pending.set(run.id, q); notify(run.id);
          return { id: run.id, mode: 'interrupted', followUp: nextId };
        }
        q.push(msg); pending.set(run.id, q); watch(run); notify(run.id);
        return { id: run.id, mode: 'queued', queued: q.length };
      }
      if (paused.has(run.id)) { q.push(msg); pending.set(run.id, q); notify(run.id); return { id: run.id, mode: 'queued', queued: q.length }; }
      const rec = followUp(run, messagesBlock([msg]).trim());
      return { id: run.id, mode: 'follow-up', followUp: rec.id };
    },

    async pause(id: string, _opts: { now?: boolean } = {}): Promise<{ id: string; paused: boolean; interrupted: boolean }> {
      const t = resolve(id);
      if (t.kind === 'loop') {
        const l = d.loops.get(t.id)!;
        if (!l.resumes) throw new AgentError(CANT_MESSAGE.replace('take messages', 'be paused'), 409);
        const r = d.loops.pause(t.id, _opts.now);
        return { id: t.id, paused: true, interrupted: r.interrupted };
      }
      const run = t.run;
      if (!canTakeMessages(run.spec)) throw new AgentError(CANT_MESSAGE.replace('take messages', 'be paused'), 409);
      if (paused.has(run.id)) return { id: run.id, paused: true, interrupted: false };
      if (run.status !== 'running') throw new AgentError('the run has already ended: nothing to pause (message it to continue)', 409);
      interrupt(run, () => notify(run.id));
      paused.add(run.id); notify(run.id);   // a plain run has no turn boundary: pausing always interrupts it
      return { id: run.id, paused: true, interrupted: true };
    },

    async resume(id: string, text?: string): Promise<{ id: string; followUp?: string }> {
      const t = resolve(id);
      if (t.kind === 'loop') { d.loops.resume(t.id, text?.trim() || undefined); return { id: t.id }; }
      const run = t.run;
      if (!paused.has(run.id)) throw new AgentError('this agent is not paused', 409);
      const done = await d.runner.wait(run.id).catch(() => run);   // the old process must be gone before its session continues
      const last = latestOf(done);
      const msgs = [...(pending.get(run.id) ?? []), ...(text?.trim() ? [text.trim()] : [])];
      const rec = followUp(last, `${PAUSED_PROMPT}${msgs.length ? `\n\n${messagesBlock(msgs).trim()}` : ''}`);
      paused.delete(run.id); pending.delete(run.id); notify(run.id);
      return { id: run.id, followUp: rec.id };
    },
  };
}

export type Agents = ReturnType<typeof createAgents>;
