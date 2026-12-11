// Agent Farm — shared types (owned by the boss; builders must not change this file).
// Node 22 type-stripping: only erasable TS syntax (no enums, namespaces, parameter properties).

export type Provider = 'claude' | 'agy' | 'codex' | 'cursor' | 'mirai' | 'gpt' | 'muse';

export type EventKind =
  | 'session.start' | 'prompt' | 'tool.pre' | 'tool.post' | 'tool.fail'
  | 'permission.wait' | 'permission.clear' | 'notify.idle'
  | 'subagent.start' | 'subagent.stop' | 'turn.stop' | 'turn.fail'
  | 'compact' | 'session.end' | 'usage';

export interface TokenCounts { in: number; out: number; cacheRead: number; cacheWrite: number }

/** One normalized event. `id` is the dedupe key: provider:account:session:kind:nativeId. */
export interface AgentEvent {
  id: string;
  ts: number;                       // epoch ms
  source: 'hook' | 'stream' | 'tail' | 'exit';
  provider: Provider;
  accountId: string;                // e.g. "claude:default", "claude:ir"
  sessionId: string;                // provider session id
  agentId?: string;                 // present ⇒ subagent / teammate; absent ⇒ main thread (a boss)
  agentType?: string;               // e.g. "Explore", "general-purpose"
  kind: EventKind;
  cwd?: string;
  model?: string;
  tool?: { name: string; useId?: string; summary: string; files?: string[] };
  tokens?: TokenCounts;
  text?: string;                    // short, already-summarized text (≤ 200 chars). Never raw prompts/payloads.
  error?: string;                   // short error class, e.g. "rate_limit"
}

/** Matches the UI's statuses (ui/index.html). */
export type AgentStatus = 'working' | 'thinking' | 'waiting' | 'error' | 'done' | 'idle';

export interface AgentRecord {
  key: string;                      // provider:account:session[:agentId]
  provider: Provider;
  accountId: string;
  sessionId: string;
  agentId?: string;
  agentType?: string;
  isBoss: boolean;                  // true for main threads (no agentId)
  bossKey?: string;                 // for subagents: key of their main thread
  name: string;                     // display name (stable, derived from key)
  model?: string;
  cwd?: string;
  status: AgentStatus;
  statusSince: number;
  lastEventAt: number;
  lastEventTs: number;              // ts of the newest applied event (late events never regress status)
  task?: string;                    // short summary of the current prompt/task
  lastTool?: { name: string; summary: string };
  pendingPermission?: string;       // tool useId (or "unknown") while waiting
  files: string[];                  // last ≤ 12 files touched
  tokens: TokenCounts;
  ended: boolean;
  room?: string;                    // explicit city room for agents launched via `farm run`
  runId?: string;                   // set for agents launched via `farm run`
  paused?: boolean;                 // the user paused it (`farm pause`); its session is kept
  pausing?: boolean;                // pause asked for, the current turn is still ending
  queued?: number;                  // messages from the user waiting for its next turn
}

export interface UsageWindow { usedPercent: number; resetsAt: string | null; label?: string }

export interface AccountRecord {
  id: string;                       // "claude:default"
  provider: Provider;
  label: string;
  plan?: string;
  configDir?: string;
  main?: boolean;
  enabled?: boolean;                // false = switched off by the user: farmd launches nothing on it (default true)
  note?: string;                    // short status line for the UI, e.g. "no quota feed yet"
  quotaHistory?: Array<{ t: number; session: number | null; weekly: number | null }>;   // last readings (used %) — lets the UI estimate burn rate across reloads
  metered?: { tokens: number; since: number };   // locally metered usage (API accounts like Mirai)
  quota?: {
    session?: UsageWindow;          // 5-hour window
    weekly?: UsageWindow;           // 7-day window
    scoped?: UsageWindow[];         // per-model weekly caps
    state: 'ok' | 'stale' | 'unknown' | 'expired' | 'unavailable';
    source: string;                 // e.g. "clausona"
    fetchedAt: number;              // epoch ms
  };
}

export interface FarmState { cursor: number; agents: AgentRecord[]; accounts: AccountRecord[] }

/** SSE frame: `id: <seq>`, `event: <type>`, `data: <json>` */
export interface FarmMessage { seq: number; type: 'agent.upsert' | 'agent.remove' | 'account.update' | 'feed' | 'meeting.message' | 'meeting.state' | 'meeting.digest' | 'meeting.created'; data: unknown }
