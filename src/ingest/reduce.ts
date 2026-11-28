import type { DecayAgent, ReduceAgent } from '../core/contracts.ts';
import type { AgentEvent, AgentRecord, AgentStatus } from '../core/types.ts';

const WORKER_NAMES = [
  'Ada', 'Bram', 'Cora', 'Dax', 'Eli', 'Faye', 'Gale', 'Hana',
  'Iris', 'Jude', 'Kira', 'Leo', 'Mina', 'Nils', 'Orin', 'Pia',
  'Quin', 'Rory', 'Sora', 'Taro', 'Uma', 'Vance', 'Wren', 'Xeno',
  'Yara', 'Zane', 'Bryn', 'Cleo', 'Drew', 'Fern', 'Hart', 'Tess',
];

const WORK_DECAY_MS = 10 * 60_000;
const DONE_DECAY_MS = 30_000;
const MAX_FILES = 12;

function hashKey(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Stable agent key: `provider:accountId:sessionId[:agentId]`. */
export function agentKey(ev: Pick<AgentEvent, 'provider' | 'accountId' | 'sessionId' | 'agentId'>): string {
  const base = `${ev.provider}:${ev.accountId}:${ev.sessionId}`;
  return ev.agentId ? `${base}:${ev.agentId}` : base;
}

/** Stable display name derived from the agent key. */
export function displayName(key: string, isBoss: boolean): string {
  if (isBoss) {
    const parts = key.split(':');
    const sessionId = parts[parts.length - 1] ?? '';
    return `Boss ${sessionId.slice(0, 4)}`;
  }
  return WORKER_NAMES[hashKey(key) % WORKER_NAMES.length];
}

function mergeFiles(existing: string[], incoming?: string[]): string[] {
  if (!incoming || incoming.length === 0) return existing;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of incoming) {
    if (!seen.has(f)) {
      seen.add(f);
      out.push(f);
    }
  }
  for (const f of existing) {
    if (!seen.has(f)) {
      seen.add(f);
      out.push(f);
    }
  }
  return out.slice(0, MAX_FILES);
}

/** Pure reducer: apply one AgentEvent to an AgentRecord (or create a new one). */
export const reduceAgent: ReduceAgent = (prev, ev, now) => {
  if (prev && ev.ts < prev.lastEventTs && ev.kind !== 'usage') {
    return null;
  }
  // Claude's internal side calls fire a lone SubagentStop; never create an agent from one.
  if (!prev && ev.kind === 'subagent.stop') return null;

  const key = prev ? prev.key : agentKey(ev);
  const isBoss = prev ? prev.isBoss : !ev.agentId;
  const bossKey = prev
    ? prev.bossKey
    : isBoss
      ? undefined
      : agentKey({ provider: ev.provider, accountId: ev.accountId, sessionId: ev.sessionId });

  let status: AgentStatus = prev ? prev.status : 'idle';
  let task = prev?.task;
  let title = (prev as (AgentRecord & { title?: string }) | undefined)?.title;
  const startedAt = (prev as (AgentRecord & { startedAt?: number }) | undefined)?.startedAt ?? (ev.ts || now);
  let lastTool = prev?.lastTool;
  let pendingPermission = prev?.pendingPermission;
  let files = prev ? prev.files : [];
  let ended = prev ? prev.ended : false;
  let tokens = prev
    ? { ...prev.tokens }
    : { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };

  // any sign of life re-opens a session that was marked ended (resumed/continued chats keep the same session id)
  if (ev.kind !== 'session.end' && ev.kind !== 'usage') ended = false;
  switch (ev.kind) {
    case 'session.start':
      status = 'idle';
      break;
    case 'prompt':
      status = 'working';
      if (ev.text !== undefined) {
        const t = humanPromptText(ev.text);
        if (t) {
          task = t;
          if (!title) title = t;
        }
      }
      break;
    case 'tool.pre':
      status = 'working';
      if (ev.tool) {
        lastTool = { name: ev.tool.name, summary: ev.tool.summary };
        files = mergeFiles(files, ev.tool.files);
      }
      break;
    case 'tool.post':
      status = 'working';
      pendingPermission = undefined;
      if (ev.tool) {
        lastTool = { name: ev.tool.name, summary: ev.tool.summary };
      }
      break;
    case 'tool.fail':
      status = 'error';
      pendingPermission = undefined;
      break;
    case 'permission.wait':
      status = 'waiting';
      pendingPermission = ev.tool?.useId ?? 'unknown';
      break;
    case 'permission.clear':
      status = 'working';
      pendingPermission = undefined;
      break;
    case 'notify.idle':
      status = 'idle';
      break;
    case 'subagent.start':
      status = 'working';
      if (!task && ev.agentType) task = ev.agentType;
      break;
    case 'subagent.stop':
      status = 'done';
      ended = true;
      break;
    case 'turn.stop':
      status = 'done';
      break;
    case 'turn.fail':
      status = 'error';
      break;
    case 'compact':
      status = 'thinking';
      break;
    case 'session.end':
      status = 'idle';
      ended = true;
      break;
    case 'usage':
      if (ev.tokens) {
        tokens = {
          in: tokens.in + ev.tokens.in,
          out: tokens.out + ev.tokens.out,
          cacheRead: tokens.cacheRead + ev.tokens.cacheRead,
          cacheWrite: tokens.cacheWrite + ev.tokens.cacheWrite,
        };
      }
      break;
  }

  const statusChanged = !prev || status !== prev.status;

  const next: AgentRecord = {
    key,
    provider: ev.provider,
    accountId: ev.accountId,
    sessionId: ev.sessionId,
    isBoss,
    name: prev ? prev.name : displayName(key, isBoss),
    status,
    statusSince: statusChanged ? now : prev.statusSince,
    lastEventAt: now,
    lastEventTs: prev ? Math.max(prev.lastEventTs, ev.ts) : ev.ts,
    files,
    tokens,
    ended,
  };

  const agentId = ev.agentId ?? prev?.agentId;
  const agentType = ev.agentType ?? prev?.agentType;
  const model = ev.model ?? prev?.model;
  const cwd = ev.cwd ?? prev?.cwd;

  if (agentId !== undefined) next.agentId = agentId;
  if (agentType !== undefined) next.agentType = agentType;
  if (bossKey !== undefined) next.bossKey = bossKey;
  if (model !== undefined) next.model = model;
  if (cwd !== undefined) next.cwd = cwd;
  if (task !== undefined) next.task = task;
  if (title !== undefined) (next as AgentRecord & { title?: string }).title = title;
  (next as AgentRecord & { startedAt?: number }).startedAt = startedAt;
  if (lastTool !== undefined) next.lastTool = lastTool;
  if (pendingPermission !== undefined) next.pendingPermission = pendingPermission;

  return next;
};

/** Pure freshness decay: transition stale working/thinking/error/done agents to idle. */
export const decayAgent: DecayAgent = (rec, now) => {
  const silentMs = now - rec.lastEventAt;
  if (
    (rec.status === 'working' || rec.status === 'thinking' || rec.status === 'error') &&
    silentMs > WORK_DECAY_MS
  ) {
    return { ...rec, status: 'idle', statusSince: now };
  }
  if (rec.status === 'done' && silentMs > DONE_DECAY_MS) {
    return { ...rec, status: 'idle', statusSince: now };
  }
  return null;
};

/** Text of a prompt as the user typed it, or '' when the "prompt" is harness/system traffic
 *  (task notifications, agent hand-backs, system reminders) that should not become the task title. */
export function humanPromptText(text: string): string {
  const t = text.trim();
  if (!t) return '';
  if (/^(<(task-notification|agent-message|system-reminder|tool-use-id|output-file|command-|local-command)|\[SYSTEM NOTIFICATION|\[Request interrupted)/i.test(t)) return '';
  if (/<\/?(task-id|tool-use-id|output-file|task-notification|agent-message|system-reminder)\b/i.test(t.slice(0, 400))) return '';
  return t;
}
