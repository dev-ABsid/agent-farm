import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Digest,
  DraftRequest,
  HeldPhase,
  MeetingConfig,
  MeetingMessage,
  MeetingState,
  SeatStatus,
} from '../core/contracts-s2.ts';

export interface PendingHostMsg {
  seq: number;
  text: string;
  to?: string;
}

export interface HeldInfo {
  from: HeldPhase;
  at: number;
}

export interface MeetingRow {
  id: string;
  title: string;
  config: MeetingConfig;
  state: MeetingState;
  holdReason?: string;
  round: number;
  counted: number;
  limit: number;
  summary: string;
  blindEndSeq: number;
  lastSummarizedSeq: number;
  summaryAttemptedSeq: number;
  lastCheckpointBucket: number;
  lastDigestSeq: number;
  lastSpeakerId?: string;
  rrIndex: number;
  testerRrIndex: number;
  consecutiveFailures: number;
  pendingHost: PendingHostMsg[];
  seats: SeatStatus[];
  draft?: DraftRequest;
  /** Set while on_hold after a hold from a later phase; resume returns there. */
  held?: HeldInfo;
  createdAt: number;
  updatedAt: number;
}

export interface CommandResult {
  ok: boolean;
  state: MeetingState;
  error?: string;
}

export interface MeetingDb {
  withTx<T>(fn: () => T): T;
  insertMeeting(row: MeetingRow): void;
  getMeeting(id: string): MeetingRow | undefined;
  listMeetings(): Array<{ id: string; title: string; state: MeetingState }>;
  updateMeeting(row: MeetingRow): void;
  moveActiveMeetingsToHoldOnRestart(nowMs: number): void;
  appendMessage(meetingId: string, msg: Omit<MeetingMessage, 'seq'>): MeetingMessage;
  getMessages(meetingId: string): MeetingMessage[];
  getRecentMessages(meetingId: string, limit: number): MeetingMessage[];
  getCountedMessagesSinceSeq(meetingId: string, afterSeq: number): MeetingMessage[];
  getSummarySourceSince(meetingId: string, afterSeq: number): MeetingMessage[];
  insertDigest(meetingId: string, digest: Omit<Digest, 'seq'>, ts: number): Digest;
  getDigestAfter(meetingId: string, afterSeq: number): Digest | undefined;
  getCommandResult(meetingId: string, clientId: string): CommandResult | undefined;
  saveCommandResult(meetingId: string, clientId: string, result: CommandResult, ts: number): void;
  close(): void;
}

interface RawMeetingRow {
  id: string;
  title: string;
  config_json: string;
  state: MeetingState;
  hold_reason: string | null;
  round: number | bigint;
  counted: number | bigint;
  limit_count: number | bigint;
  summary: string;
  blind_end_seq: number | bigint;
  last_summarized_seq: number | bigint;
  summary_attempted_seq: number | bigint;
  last_checkpoint_bucket: number | bigint;
  last_digest_seq: number | bigint;
  last_speaker_id: string | null;
  rr_index: number | bigint;
  tester_rr_index: number | bigint;
  consecutive_failures: number | bigint;
  pending_host_json: string;
  seats_json: string;
  draft_json: string | null;
  held_json?: string | null;
  created_at: number | bigint;
  updated_at: number | bigint;
}

interface RawMessageRow {
  seq: number | bigint;
  from_id: string;
  kind: MeetingMessage['kind'];
  text: string;
  ts: number | bigint;
  round: number | bigint;
  counted: number | bigint;
  to_id: string | null;
  meta_json: string | null;
}

const ACTIVE_SEAT_STATES = new Set<SeatStatus['state']>([
  'queued',
  'thinking',
  'reading',
  'typing',
  'running-tests',
]);

function mapMeetingRow(raw: RawMeetingRow): MeetingRow {
  const row: MeetingRow = {
    id: raw.id,
    title: raw.title,
    config: JSON.parse(raw.config_json) as MeetingConfig,
    state: raw.state,
    holdReason: raw.hold_reason ?? undefined,
    round: Number(raw.round),
    counted: Number(raw.counted),
    limit: Number(raw.limit_count),
    summary: raw.summary,
    blindEndSeq: Number(raw.blind_end_seq),
    lastSummarizedSeq: Number(raw.last_summarized_seq),
    summaryAttemptedSeq: Number(raw.summary_attempted_seq),
    lastCheckpointBucket: Number(raw.last_checkpoint_bucket),
    lastDigestSeq: Number(raw.last_digest_seq),
    lastSpeakerId: raw.last_speaker_id ?? undefined,
    rrIndex: Number(raw.rr_index),
    testerRrIndex: Number(raw.tester_rr_index),
    consecutiveFailures: Number(raw.consecutive_failures),
    pendingHost: JSON.parse(raw.pending_host_json) as PendingHostMsg[],
    seats: JSON.parse(raw.seats_json) as SeatStatus[],
    createdAt: Number(raw.created_at),
    updatedAt: Number(raw.updated_at),
  };
  if (raw.draft_json) row.draft = JSON.parse(raw.draft_json) as DraftRequest;
  if (raw.held_json && row.state === 'on_hold') row.held = JSON.parse(raw.held_json) as HeldInfo;
  return row;
}

// Only an on_hold row keeps its held phase; any other state drops it.
function heldJson(row: MeetingRow): string | null {
  return row.state === 'on_hold' && row.held ? JSON.stringify(row.held) : null;
}

function mapMessageRow(raw: RawMessageRow): MeetingMessage {
  const msg: MeetingMessage = {
    seq: Number(raw.seq),
    from: raw.from_id,
    kind: raw.kind,
    text: raw.text,
    ts: Number(raw.ts),
    round: Number(raw.round),
    counted: Number(raw.counted) === 1,
  };
  if (raw.to_id !== null) msg.to = raw.to_id;
  if (raw.meta_json !== null) msg.meta = JSON.parse(raw.meta_json) as Record<string, unknown>;
  return msg;
}

export function openMeetingDb(dbPath: string): MeetingDb {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 2000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS meetings (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      config_json TEXT NOT NULL,
      state TEXT NOT NULL,
      hold_reason TEXT,
      round INTEGER NOT NULL,
      counted INTEGER NOT NULL,
      limit_count INTEGER NOT NULL,
      summary TEXT NOT NULL,
      blind_end_seq INTEGER NOT NULL,
      last_summarized_seq INTEGER NOT NULL,
      summary_attempted_seq INTEGER NOT NULL,
      last_checkpoint_bucket INTEGER NOT NULL,
      last_digest_seq INTEGER NOT NULL,
      last_speaker_id TEXT,
      rr_index INTEGER NOT NULL,
      tester_rr_index INTEGER NOT NULL,
      consecutive_failures INTEGER NOT NULL,
      pending_host_json TEXT NOT NULL,
      seats_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meeting_messages (
      meeting_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      from_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      ts INTEGER NOT NULL,
      round INTEGER NOT NULL,
      counted INTEGER NOT NULL,
      to_id TEXT,
      meta_json TEXT,
      PRIMARY KEY (meeting_id, seq)
    );

    CREATE TABLE IF NOT EXISTS meeting_digests (
      meeting_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      reason TEXT NOT NULL,
      json TEXT NOT NULL,
      ts INTEGER NOT NULL,
      PRIMARY KEY (meeting_id, seq)
    );

    CREATE TABLE IF NOT EXISTS meeting_commands (
      meeting_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      result_json TEXT NOT NULL,
      ts INTEGER NOT NULL,
      PRIMARY KEY (meeting_id, client_id)
    );
  `);

  const meetingCols = db.prepare('PRAGMA table_info(meetings)').all() as Array<{ name: string }>;
  if (!meetingCols.some((c) => c.name === 'draft_json')) {
    db.exec('ALTER TABLE meetings ADD COLUMN draft_json TEXT');
  }
  if (!meetingCols.some((c) => c.name === 'held_json')) {
    db.exec('ALTER TABLE meetings ADD COLUMN held_json TEXT');
  }

  const insertMeetingStmt = db.prepare(`
    INSERT INTO meetings (
      id, title, config_json, state, hold_reason, round, counted, limit_count,
      summary, blind_end_seq, last_summarized_seq, summary_attempted_seq,
      last_checkpoint_bucket, last_digest_seq, last_speaker_id, rr_index,
      tester_rr_index, consecutive_failures, pending_host_json, seats_json,
      created_at, updated_at, draft_json, held_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const selectMeetingStmt = db.prepare('SELECT * FROM meetings WHERE id = ?');
  const selectAllMeetingsStmt = db.prepare('SELECT id, title, state FROM meetings ORDER BY created_at ASC, rowid ASC');
  const selectRestartMeetingsStmt = db.prepare(
    "SELECT * FROM meetings WHERE state IN ('blind', 'open', 'on_hold', 'limit', 'wrapping', 'signoff', 'drafting')"
  );

  const updateMeetingStmt = db.prepare(`
    UPDATE meetings SET
      title = ?, config_json = ?, state = ?, hold_reason = ?, round = ?, counted = ?,
      limit_count = ?, summary = ?, blind_end_seq = ?, last_summarized_seq = ?,
      summary_attempted_seq = ?, last_checkpoint_bucket = ?, last_digest_seq = ?,
      last_speaker_id = ?, rr_index = ?, tester_rr_index = ?, consecutive_failures = ?,
      pending_host_json = ?, seats_json = ?, updated_at = ?, draft_json = ?, held_json = ?
    WHERE id = ?
  `);

  const maxMsgSeqStmt = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM meeting_messages WHERE meeting_id = ?'
  );
  const insertMsgStmt = db.prepare(`
    INSERT INTO meeting_messages (meeting_id, seq, from_id, kind, text, ts, round, counted, to_id, meta_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectMsgsStmt = db.prepare(
    'SELECT seq, from_id, kind, text, ts, round, counted, to_id, meta_json FROM meeting_messages WHERE meeting_id = ? ORDER BY seq ASC'
  );
  const selectRecentMsgsStmt = db.prepare(
    'SELECT seq, from_id, kind, text, ts, round, counted, to_id, meta_json FROM meeting_messages WHERE meeting_id = ? ORDER BY seq DESC LIMIT ?'
  );
  const selectSummarySourceStmt = db.prepare(
    "SELECT seq, from_id, kind, text, ts, round, counted, to_id, meta_json FROM meeting_messages WHERE meeting_id = ? AND (counted = 1 OR kind = 'test.result') AND seq > ? ORDER BY seq ASC"
  );
  const selectCountedSinceStmt = db.prepare(
    'SELECT seq, from_id, kind, text, ts, round, counted, to_id, meta_json FROM meeting_messages WHERE meeting_id = ? AND counted = 1 AND seq > ? ORDER BY seq ASC'
  );

  const maxDigestSeqStmt = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM meeting_digests WHERE meeting_id = ?'
  );
  const insertDigestStmt = db.prepare(
    'INSERT INTO meeting_digests (meeting_id, seq, reason, json, ts) VALUES (?, ?, ?, ?, ?)'
  );
  const updateMeetingDigestSeqStmt = db.prepare(
    'UPDATE meetings SET last_digest_seq = ? WHERE id = ?'
  );
  const selectDigestAfterStmt = db.prepare(
    'SELECT json FROM meeting_digests WHERE meeting_id = ? AND seq > ? ORDER BY seq ASC LIMIT 1'
  );

  const selectCmdStmt = db.prepare(
    'SELECT result_json FROM meeting_commands WHERE meeting_id = ? AND client_id = ?'
  );
  const insertCmdStmt = db.prepare(
    'INSERT INTO meeting_commands (meeting_id, client_id, result_json, ts) VALUES (?, ?, ?, ?)'
  );

  function withTx<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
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
    }
  }

  return {
    withTx,

    insertMeeting(row: MeetingRow): void {
      insertMeetingStmt.run(
        row.id,
        row.title,
        JSON.stringify(row.config),
        row.state,
        row.holdReason ?? null,
        row.round,
        row.counted,
        row.limit,
        row.summary,
        row.blindEndSeq,
        row.lastSummarizedSeq,
        row.summaryAttemptedSeq,
        row.lastCheckpointBucket,
        row.lastDigestSeq,
        row.lastSpeakerId ?? null,
        row.rrIndex,
        row.testerRrIndex,
        row.consecutiveFailures,
        JSON.stringify(row.pendingHost),
        JSON.stringify(row.seats),
        row.createdAt,
        row.updatedAt,
        row.draft ? JSON.stringify(row.draft) : null,
        heldJson(row),
      );
    },

    getMeeting(id: string): MeetingRow | undefined {
      const raw = selectMeetingStmt.get(id) as RawMeetingRow | undefined;
      return raw ? mapMeetingRow(raw) : undefined;
    },

    listMeetings(): Array<{ id: string; title: string; state: MeetingState }> {
      return selectAllMeetingsStmt.all() as Array<{ id: string; title: string; state: MeetingState }>;
    },

    updateMeeting(row: MeetingRow): void {
      updateMeetingStmt.run(
        row.title,
        JSON.stringify(row.config),
        row.state,
        row.holdReason ?? null,
        row.round,
        row.counted,
        row.limit,
        row.summary,
        row.blindEndSeq,
        row.lastSummarizedSeq,
        row.summaryAttemptedSeq,
        row.lastCheckpointBucket,
        row.lastDigestSeq,
        row.lastSpeakerId ?? null,
        row.rrIndex,
        row.testerRrIndex,
        row.consecutiveFailures,
        JSON.stringify(row.pendingHost),
        JSON.stringify(row.seats),
        row.updatedAt,
        row.draft ? JSON.stringify(row.draft) : null,
        heldJson(row),
        row.id,
      );
    },

    moveActiveMeetingsToHoldOnRestart(nowMs: number): void {
      withTx(() => {
        const rows = selectRestartMeetingsStmt.all() as RawMeetingRow[];
        for (const raw of rows) {
          const row = mapMeetingRow(raw);
          if (row.state === 'blind' || row.state === 'open') {
            row.state = 'on_hold';
            row.holdReason = 'restart';
          }
          row.updatedAt = nowMs;
          row.seats = row.seats.map((s) =>
            ACTIVE_SEAT_STATES.has(s.state)
              ? { id: s.id, state: 'idle', since: nowMs }
              : s
          );
          updateMeetingStmt.run(
            row.title,
            JSON.stringify(row.config),
            row.state,
            row.holdReason ?? null,
            row.round,
            row.counted,
            row.limit,
            row.summary,
            row.blindEndSeq,
            row.lastSummarizedSeq,
            row.summaryAttemptedSeq,
            row.lastCheckpointBucket,
            row.lastDigestSeq,
            row.lastSpeakerId ?? null,
            row.rrIndex,
            row.testerRrIndex,
            row.consecutiveFailures,
            JSON.stringify(row.pendingHost),
            JSON.stringify(row.seats),
            row.updatedAt,
            row.draft ? JSON.stringify(row.draft) : null,
            heldJson(row),
            row.id,
          );
        }
      });
    },

    appendMessage(meetingId: string, msg: Omit<MeetingMessage, 'seq'>): MeetingMessage {
      const row = maxMsgSeqStmt.get(meetingId) as { maxSeq: number | bigint };
      const seq = Number(row.maxSeq) + 1;
      insertMsgStmt.run(
        meetingId,
        seq,
        msg.from,
        msg.kind,
        msg.text,
        msg.ts,
        msg.round,
        msg.counted ? 1 : 0,
        msg.to ?? null,
        msg.meta ? JSON.stringify(msg.meta) : null,
      );
      return { ...msg, seq };
    },

    getMessages(meetingId: string): MeetingMessage[] {
      const rows = selectMsgsStmt.all(meetingId) as RawMessageRow[];
      return rows.map(mapMessageRow);
    },

    getRecentMessages(meetingId: string, limit: number): MeetingMessage[] {
      const rows = selectRecentMsgsStmt.all(meetingId, limit) as RawMessageRow[];
      return rows.reverse().map(mapMessageRow);
    },

    getCountedMessagesSinceSeq(meetingId: string, afterSeq: number): MeetingMessage[] {
      const rows = selectCountedSinceStmt.all(meetingId, afterSeq) as RawMessageRow[];
      return rows.map(mapMessageRow);
    },

    getSummarySourceSince(meetingId: string, afterSeq: number): MeetingMessage[] {
      const rows = selectSummarySourceStmt.all(meetingId, afterSeq) as RawMessageRow[];
      return rows.map(mapMessageRow);
    },

    insertDigest(meetingId: string, digest: Omit<Digest, 'seq'>, ts: number): Digest {
      const row = maxDigestSeqStmt.get(meetingId) as { maxSeq: number | bigint };
      const seq = Number(row.maxSeq) + 1;
      const full: Digest = { ...digest, seq };
      insertDigestStmt.run(meetingId, seq, digest.reason, JSON.stringify(full), ts);
      updateMeetingDigestSeqStmt.run(seq, meetingId);
      return full;
    },

    getDigestAfter(meetingId: string, afterSeq: number): Digest | undefined {
      const row = selectDigestAfterStmt.get(meetingId, afterSeq) as { json: string } | undefined;
      return row ? (JSON.parse(row.json) as Digest) : undefined;
    },

    getCommandResult(meetingId: string, clientId: string): CommandResult | undefined {
      const row = selectCmdStmt.get(meetingId, clientId) as { result_json: string } | undefined;
      return row ? (JSON.parse(row.result_json) as CommandResult) : undefined;
    },

    saveCommandResult(meetingId: string, clientId: string, result: CommandResult, ts: number): void {
      insertCmdStmt.run(meetingId, clientId, JSON.stringify(result), ts);
    },

    close(): void {
      db.close();
    },
  };
}
