// Map `farm run` agents into city AgentRecords (owned by the boss). Pure.
import type { AgentRecord, AgentStatus, Provider } from '../core/types.ts';
import type { RunRecord, StreamUpdate } from '../core/contracts-s2.ts';

export function runAgentKey(runId: string) { return `run:${runId}`; }

export function runToAgent(prev: AgentRecord | undefined, run: RunRecord, u: StreamUpdate, now: number): AgentRecord | null {
  const provider: Provider = run.spec.provider === 'agy2' ? 'agy' : (run.spec.provider as Provider);
  let status: AgentStatus = prev?.status ?? 'thinking';
  let lastTool = prev?.lastTool;
  const files = [...(prev?.files ?? [])];
  switch (u.kind) {
    case 'init': case 'thinking': status = 'thinking'; break;
    case 'tool.start':
      status = 'working';
      if (u.tool) { lastTool = { name: u.tool.name, summary: u.tool.summary }; const f = u.tool.summary.split(' ').slice(1).join(' ');
        if (f && /[./]/.test(f) && !files.includes(f)) { files.unshift(f); files.length = Math.min(files.length, 12); } }
      break;
    case 'tool.end': case 'text.delta': case 'text.full': case 'usage': status = 'working'; break;
    case 'phase': status = 'working'; break;
    case 'result': status = 'done'; break;
    case 'error': status = run.status === 'cancelled' || run.status === 'timeout' ? 'idle' : 'error'; break;
  }
  if (run.status === 'running') {
    const isSpinning = Boolean(run.flags?.spinning);
    if (run.phase === 'starting') {
      status = 'working';
    } else if (run.phase === 'stalled') {
      status = 'error';
      const mins = Math.max(1, Math.round((now - (run.lastProgressAt ?? run.startedAt)) / 60_000));
      lastTool = {
        name: 'watchdog',
        summary: isSpinning ? `⚠ stalled ${mins}m + spinning` : `⚠ stalled ${mins}m`,
      };
    } else if (run.phase === 'waiting') {
      status = 'waiting';
      lastTool = { name: 'watchdog', summary: 'waiting for approval' };
    } else if (run.phase === 'spinning' || isSpinning) {
      // a warning, not a failure: the agent is still working, just possibly looping
      status = 'working';
      lastTool = { name: 'watchdog', summary: `⚠ ${run.diagnosis ?? 'possibly looping'}` };
    } else if (run.phase === 'working' && lastTool?.name === 'watchdog') {
      lastTool = undefined;
    }
  }
  if (prev && prev.status === status && u.kind === 'text.delta') return null;       // don't spam the store on every token
  const ended = run.status !== 'running';
  return {
    key: runAgentKey(run.id), provider, accountId: run.spec.accountId, sessionId: run.sessionId ?? run.id,
    isBoss: false, ...(run.spec.bossKey ? { bossKey: run.spec.bossKey } : {}),
    name: run.spec.label || `${run.spec.provider}-${run.id.slice(-4)}`, model: run.spec.model, cwd: run.spec.cwd,
    status, statusSince: prev && prev.status === status ? prev.statusSince : now, lastEventAt: now, lastEventTs: now,
    task: run.spec.brief || run.spec.label, ...(lastTool ? { lastTool } : {}), files, tokens: { ...run.tokens }, ended,
    ...(run.spec.room ? { room: run.spec.room } : {}), runId: run.id, agentType: 'run',
  };
}
