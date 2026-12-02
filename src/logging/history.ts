// Durable run history and friction notes in farm.db, so they survive farmd restarts (the runner keeps runs in memory only).
// Stores labels, seats, statuses and timings; never prompt text or final replies.
import { DatabaseSync } from 'node:sqlite';
import type { RunRecord } from '../core/contracts-s2.ts';

export type PhaseMark = [phase: string, at: number];

export interface RunRow {
  id: string; startedAt: number; endedAt: number | null; durationMs: number | null; status: string;
  provider: string; model: string; accountId: string; label: string | null; mode: string; effort: string | null;
  cwd: string; attempts: number; retryOf: string | null; retriedAs: string | null; diagnosis: string | null;
  error: string | null; tokensIn: number; tokensOut: number; promptChars: number; finalChars: number;
  unfinished: boolean; loopId: string | null; loopTurn: number | null; phases: PhaseMark[];
}

export interface NoteRow { id: number; ts: number; text: string; context: Record<string, unknown> }

const cap = (s: string | undefined, n: number) => (s == null ? null : s.length > n ? s.slice(0, n) + '…' : s);

export function createHistory(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 2000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_history (
      id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, account_id TEXT NOT NULL, label TEXT, mode TEXT NOT NULL, effort TEXT,
      cwd TEXT NOT NULL, attempts INTEGER NOT NULL, retry_of TEXT, retried_as TEXT, diagnosis TEXT, error TEXT,
      tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, prompt_chars INTEGER NOT NULL, final_chars INTEGER NOT NULL,
      unfinished INTEGER NOT NULL, loop_id TEXT, loop_turn INTEGER, phases TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_run_history_started ON run_history(started_at);
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, text TEXT NOT NULL, context TEXT NOT NULL
    );
  `);
  const putRun = db.prepare(`INSERT OR REPLACE INTO run_history VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const listRuns = db.prepare('SELECT * FROM run_history WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?');
  const putNote = db.prepare('INSERT INTO notes (ts, text, context) VALUES (?,?,?)');
  const listNotes = db.prepare('SELECT * FROM notes WHERE ts >= ? ORDER BY ts DESC LIMIT ?');

  const toRun = (r: any): RunRow => ({
    id: r.id, startedAt: r.started_at, endedAt: r.ended_at, durationMs: r.ended_at != null ? r.ended_at - r.started_at : null,
    status: r.status, provider: r.provider, model: r.model, accountId: r.account_id, label: r.label, mode: r.mode, effort: r.effort,
    cwd: r.cwd, attempts: r.attempts, retryOf: r.retry_of, retriedAs: r.retried_as, diagnosis: r.diagnosis, error: r.error,
    tokensIn: r.tokens_in, tokensOut: r.tokens_out, promptChars: r.prompt_chars, finalChars: r.final_chars,
    unfinished: !!r.unfinished, loopId: r.loop_id, loopTurn: r.loop_turn, phases: JSON.parse(r.phases),
  });

  return {
    recordRun(run: RunRecord, phases: PhaseMark[], unfinished: boolean): void {
      const s = run.spec;
      putRun.run(run.id, run.startedAt, run.endedAt ?? null, run.status, s.provider, s.model, s.accountId, cap(s.label, 200),
        s.mode, s.effort ?? null, s.cwd, run.attempts ?? 1, run.retryOf ?? null, run.retriedAs ?? null, cap(run.diagnosis, 500),
        cap(run.error, 500), run.tokens.in, run.tokens.out, s.promptChars, run.finalText?.length ?? 0, unfinished ? 1 : 0,
        s.loop?.id ?? null, s.loop?.turn ?? null, JSON.stringify(phases));
    },
    runs(opts: { since?: number; limit?: number } = {}): RunRow[] {
      return listRuns.all(opts.since ?? 0, Math.min(Math.max(opts.limit ?? 50, 1), 1000)).map(toRun);
    },
    addNote(text: string, context: Record<string, unknown>, now = Date.now()): NoteRow {
      const r = putNote.run(now, text, JSON.stringify(context));
      return { id: Number(r.lastInsertRowid), ts: now, text, context };
    },
    notes(opts: { since?: number; limit?: number } = {}): NoteRow[] {
      return listNotes.all(opts.since ?? 0, Math.min(Math.max(opts.limit ?? 50, 1), 1000))
        .map((r: any) => ({ id: r.id, ts: r.ts, text: r.text, context: JSON.parse(r.context) }));
    },
    close: () => db.close(),
  };
}

export type History = ReturnType<typeof createHistory>;
