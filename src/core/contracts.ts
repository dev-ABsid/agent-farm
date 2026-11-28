// Agent Farm — module contracts for slice S1 (owned by the boss; builders implement, don't change).
import type { AgentEvent, AgentRecord, AccountRecord, FarmState, FarmMessage, TokenCounts } from './types.ts';

// ───────── Module A · store + server (builder: AGY) ─────────

export interface Store {
  /** Insert if `ev.id` is new. Returns applied=false for duplicates. Persists only the normalized event. */
  appendEvent(ev: AgentEvent): { applied: boolean };
  getAgent(key: string): AgentRecord | undefined;
  /** Upsert agent + account rows and append a FarmMessage, all in ONE transaction; returns the message (with its seq). */
  commitAgent(rec: AgentRecord): FarmMessage;
  commitAccount(acc: AccountRecord): FarmMessage;
  commitFeed(feed: { kind: string; text: string }): FarmMessage;
  /** Generic persisted message (meeting events etc.). */
  commitMessage(type: FarmMessage['type'], data: unknown): FarmMessage;
  /** Delete an agent row and append an 'agent.remove' message {key} in ONE transaction. Returns null if absent. */
  removeAgent(key: string): FarmMessage | null;
  /** Snapshot whose `cursor` is the seq of the last committed message (same transaction view). */
  snapshot(): FarmState;
  /** Messages with seq > after, ascending; `null` if `after` is older than the retained window (client must resync). */
  messagesSince(after: number, limit?: number): FarmMessage[] | null;
  /** Run `fn` inside a single IMMEDIATE database transaction. */
  transaction<T>(fn: () => T): T;
  /** Checkpoints for file tailers. */
  getCheckpoint(path: string): TailCheckpoint | undefined;
  setCheckpoint(path: string, cp: TailCheckpoint): void;
  /** Delete events older than `ms` (default 7 days) and messages beyond the retained window. */
  prune(now: number): void;
  close(): void;
}
export type CreateStore = (dbPath: string, opts?: { retainMessages?: number }) => Store;

export interface Broadcaster {
  /** Push to all SSE clients. */
  publish(msg: FarmMessage): void;
  /** Not persisted, no SSE id (does not move clients' Last-Event-ID): typing drafts, seat states. */
  publishEphemeral(type: string, data: unknown): void;
  clientCount(): number;
}

export interface ServerDeps {
  store: Store;
  port: number;                     // default 4800
  host: string;                     // default "127.0.0.1"
  uiDir: string;                    // serves ui/ at "/"
  /** Called for POST /hooks/:provider/:accountId with the parsed JSON body. Must not throw. */
  onHook: (provider: string, accountId: string, body: unknown) => void;
  /** Optional JSON API under /api/* (path passed without the "/api" prefix, e.g. "/usage/refresh"). */
  api?: (method: string, path: string, body: unknown, query: Record<string, string>) => Promise<{ status: number; body: unknown }>;
}
export type StartServer = (deps: ServerDeps) => Promise<{ broadcaster: Broadcaster; close(): Promise<void>; port: number }>;

// ───────── Module B · Claude ingest (builder: AGY2) ─────────

/** Pure: one Claude Code hook payload → 0..n normalized events. Never throws; unknown payloads → []. */
export type MapClaudeHook = (payload: unknown, ctx: { accountId: string; now: number }) => AgentEvent[];

/** Pure reducer: apply one event to the agent record (create when prev is undefined). Returns null if the event
 *  must not change the record (e.g. older than prev.lastEventTs for status-bearing kinds). */
export type ReduceAgent = (prev: AgentRecord | undefined, ev: AgentEvent, now: number) => AgentRecord | null;

/** Freshness: statuses decay (working → idle after 10 min silence; done → idle after 2 min). Pure. */
export type DecayAgent = (rec: AgentRecord, now: number) => AgentRecord | null;

export interface TailCheckpoint {
  inode: number;
  offset: number;
  prefixHash?: string;
  tailHash?: string;
  sessionId?: string;
}

export interface TailRecord {
  eventId: string;
  tokens: TokenCounts;
  model?: string;
}

export interface TailSkipped {
  malformed: number;
  weakId: number;
}

export interface TailPollResult {
  records: TailRecord[];
  messages: number;
  skipped: TailSkipped;
  checkpoint: TailCheckpoint;
  commit(): void;
}

/** Incremental transcript reader: read-only poll returning per-record events, skipped counts, and commit(). */
export interface TranscriptTailer {
  poll(path: string, agentKey?: string): TailPollResult;
}
export type CreateTranscriptTailer = (cp: Pick<Store, 'getCheckpoint' | 'setCheckpoint'>) => TranscriptTailer;
