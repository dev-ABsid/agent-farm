import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CreateStore, Store, TailCheckpoint } from '../core/contracts.ts';
import type { AccountRecord, AgentEvent, AgentRecord, FarmMessage, FarmState } from '../core/types.ts';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_RETAIN_MESSAGES = 5000;
const DEFAULT_LIMIT = 1000;

export const createStore: CreateStore = (dbPath, opts) => {
  const retainMessages = Math.max(0, opts?.retainMessages ?? DEFAULT_RETAIN_MESSAGES);

  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 2000;');

  let txDepth = 0;
  function withTx<T>(_db: DatabaseSync, mode: 'DEFERRED' | 'IMMEDIATE', fn: () => T): T {
    if (txDepth > 0) {
      const sp = `sp_${txDepth}`;
      txDepth += 1;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = fn();
        db.exec(`RELEASE ${sp}`);
        return result;
      } catch (err) {
        try {
          db.exec(`ROLLBACK TO ${sp}`);
          db.exec(`RELEASE ${sp}`);
        } catch {
          // Ignore rollback errors if transaction is already closed.
        }
        throw err;
      } finally {
        txDepth -= 1;
      }
    }
    txDepth += 1;
    db.exec(`BEGIN ${mode}`);
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if transaction is already closed.
      }
      throw err;
    } finally {
      txDepth -= 1;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      ts INTEGER NOT NULL,
      session_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

    CREATE TABLE IF NOT EXISTS agents (
      key TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      json TEXT NOT NULL,
      ts INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS checkpoints (
      path TEXT PRIMARY KEY,
      inode INTEGER NOT NULL,
      offset INTEGER NOT NULL,
      prefix_hash TEXT,
      tail_hash TEXT,
      session_id TEXT
    );
  `);

  const cpCols = new Set(
    (db.prepare('PRAGMA table_info(checkpoints)').all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!cpCols.has('prefix_hash')) db.exec('ALTER TABLE checkpoints ADD COLUMN prefix_hash TEXT');
  if (!cpCols.has('tail_hash')) db.exec('ALTER TABLE checkpoints ADD COLUMN tail_hash TEXT');
  if (!cpCols.has('session_id')) db.exec('ALTER TABLE checkpoints ADD COLUMN session_id TEXT');

  const insertEventStmt = db.prepare(
    'INSERT OR IGNORE INTO events (id, ts, session_key, kind, json) VALUES (?, ?, ?, ?, ?)'
  );
  const selectAgentStmt = db.prepare('SELECT json FROM agents WHERE key = ?');
  const deleteAgentStmt = db.prepare('DELETE FROM agents WHERE key = ?');
  const upsertAgentStmt = db.prepare(
    'INSERT INTO agents (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json'
  );
  const upsertAccountStmt = db.prepare(
    'INSERT INTO accounts (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json'
  );
  const insertMessageStmt = db.prepare(
    'INSERT INTO messages (type, json, ts) VALUES (?, ?, ?)'
  );
  const selectAllAgentsStmt = db.prepare('SELECT json FROM agents');
  const selectAllAccountsStmt = db.prepare('SELECT json FROM accounts');
  const selectMaxSeqStmt = db.prepare('SELECT COALESCE(MAX(seq), 0) AS cursor FROM messages');
  const selectMinRetainedSeqStmt = db.prepare(
    'SELECT MIN(seq) AS minSeq FROM (SELECT seq FROM messages ORDER BY seq DESC LIMIT ?)'
  );
  const selectMessagesSinceStmt = db.prepare(
    'SELECT seq, type, json FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT ?'
  );
  const selectCheckpointStmt = db.prepare(
    'SELECT inode, offset, prefix_hash, tail_hash, session_id FROM checkpoints WHERE path = ?'
  );
  const upsertCheckpointStmt = db.prepare(
    `INSERT INTO checkpoints (path, inode, offset, prefix_hash, tail_hash, session_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET
       inode = excluded.inode,
       offset = excluded.offset,
       prefix_hash = excluded.prefix_hash,
       tail_hash = excluded.tail_hash,
       session_id = excluded.session_id`
  );
  const deleteOldEventsStmt = db.prepare('DELETE FROM events WHERE ts < ?');
  const deleteOldMessagesStmt = db.prepare(
    'DELETE FROM messages WHERE seq NOT IN (SELECT seq FROM messages ORDER BY seq DESC LIMIT ?)'
  );

  function appendMessageRow(type: FarmMessage['type'], data: unknown): FarmMessage {
    const res = insertMessageStmt.run(type, JSON.stringify(data), Date.now());
    return { seq: Number(res.lastInsertRowid), type, data };
  }

  const store: Store = {
    appendEvent(ev: AgentEvent): { applied: boolean } {
      const sessionKey = `${ev.provider}:${ev.accountId}:${ev.sessionId}`;
      const res = insertEventStmt.run(ev.id, ev.ts, sessionKey, ev.kind, JSON.stringify(ev));
      return { applied: Number(res.changes) > 0 };
    },

    getAgent(key: string): AgentRecord | undefined {
      const row = selectAgentStmt.get(key) as { json: string } | undefined;
      if (!row) return undefined;
      return JSON.parse(row.json) as AgentRecord;
    },

    commitAgent(rec: AgentRecord): FarmMessage {
      return withTx(db, 'IMMEDIATE', () => {
        upsertAgentStmt.run(rec.key, JSON.stringify(rec));
        return appendMessageRow('agent.upsert', rec);
      });
    },

    commitAccount(acc: AccountRecord): FarmMessage {
      return withTx(db, 'IMMEDIATE', () => {
        upsertAccountStmt.run(acc.id, JSON.stringify(acc));
        return appendMessageRow('account.update', acc);
      });
    },

    commitFeed(feed: { kind: string; text: string }): FarmMessage {
      return withTx(db, 'IMMEDIATE', () => appendMessageRow('feed', feed));
    },

    commitMessage(type: FarmMessage['type'], data: unknown): FarmMessage {
      return withTx(db, 'IMMEDIATE', () => appendMessageRow(type, data));
    },

    removeAgent(key: string): FarmMessage | null {
      return withTx(db, 'IMMEDIATE', () => {
        const res = deleteAgentStmt.run(key);
        if (Number(res.changes) === 0) return null;
        return appendMessageRow('agent.remove', { key });
      });
    },

    snapshot(): FarmState {
      return withTx(db, 'DEFERRED', () => {
        const agentRows = selectAllAgentsStmt.all() as Array<{ json: string }>;
        const accountRows = selectAllAccountsStmt.all() as Array<{ json: string }>;
        const maxRow = selectMaxSeqStmt.get() as { cursor: number | bigint } | undefined;
        return {
          cursor: maxRow ? Number(maxRow.cursor) : 0,
          agents: agentRows.map((r) => JSON.parse(r.json) as AgentRecord),
          accounts: accountRows.map((r) => JSON.parse(r.json) as AccountRecord),
        };
      });
    },

    messagesSince(after: number, limit = DEFAULT_LIMIT): FarmMessage[] | null {
      return withTx(db, 'DEFERRED', () => {
        if (retainMessages === 0) {
          const maxRow = selectMaxSeqStmt.get() as { cursor: number | bigint } | undefined;
          const cursor = maxRow ? Number(maxRow.cursor) : 0;
          return after < cursor ? null : [];
        }

        const minRow = selectMinRetainedSeqStmt.get(retainMessages) as { minSeq: number | bigint | null } | undefined;
        const minRetainedSeq = minRow?.minSeq === null || minRow?.minSeq === undefined ? null : Number(minRow.minSeq);
        if (minRetainedSeq === null) {
          return [];
        }
        if (after < minRetainedSeq - 1) {
          return null;
        }

        const rows = selectMessagesSinceStmt.all(after, limit) as Array<{
          seq: number | bigint;
          type: FarmMessage['type'];
          json: string;
        }>;
        return rows.map((r) => ({
          seq: Number(r.seq),
          type: r.type,
          data: JSON.parse(r.json) as unknown,
        }));
      });
    },

    transaction<T>(fn: () => T): T {
      return withTx(db, 'IMMEDIATE', fn);
    },

    getCheckpoint(path: string): TailCheckpoint | undefined {
      const row = selectCheckpointStmt.get(path) as
        | {
            inode: number | bigint;
            offset: number | bigint;
            prefix_hash: string | null;
            tail_hash: string | null;
            session_id: string | null;
          }
        | undefined;
      if (!row) return undefined;
      const cp: TailCheckpoint = { inode: Number(row.inode), offset: Number(row.offset) };
      if (row.prefix_hash !== null) cp.prefixHash = row.prefix_hash;
      if (row.tail_hash !== null) cp.tailHash = row.tail_hash;
      if (row.session_id !== null) cp.sessionId = row.session_id;
      return cp;
    },

    setCheckpoint(path: string, cp: TailCheckpoint): void {
      upsertCheckpointStmt.run(
        path,
        cp.inode,
        cp.offset,
        cp.prefixHash ?? null,
        cp.tailHash ?? null,
        cp.sessionId ?? null
      );
    },

    prune(now: number): void {
      withTx(db, 'IMMEDIATE', () => {
        deleteOldEventsStmt.run(now - SEVEN_DAYS_MS);
        deleteOldMessagesStmt.run(retainMessages);
      });
    },

    close(): void {
      db.close();
    },
  };

  return store;
};
