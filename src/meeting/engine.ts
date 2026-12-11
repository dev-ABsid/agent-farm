import { mkdirSync, writeFileSync } from 'node:fs';
import { flog } from '../logging/farm-log.ts';
import { join } from 'node:path';
import type {
  CreateMeetingEngine,
  Digest,
  DraftRequest,
  MeetingCommand,
  MeetingConfig,
  MeetingEngine,
  MeetingEvent,
  MeetingMessage,
  MeetingSnapshot,
  MeetingState,
  Seat,
  SeatState,
  SandboxSpec,
  SeatStatus,
  StreamUpdate, RunMode } from '../core/contracts-s2.ts';
import { openMeetingDb } from './db.ts';
import { SAFETY_WORD_LIMIT, softTrim } from './prompts.ts';
import type { CommandResult, HeldInfo, MeetingRow } from './db.ts';

const AGENDA_MAX_BYTES = 4 * 1024;
const EVIDENCE_MAX_BYTES = 12 * 1024;
const DRAFT_MAX_BYTES = 2 * 1024;
const SUMMARY_MAX_CHARS = 3_200;
const SUMMARY_BATCH_SIZE = 10;
const SUMMARY_MIN_FOR_BOUNDARY = 3;
const RECENT_LIMIT = 6;
const CONSECUTIVE_FAIL_LIMIT = 3;
const SUMMARY_MAX_BATCH = 30;
// Reviewers get the whole plan in their prompt (CLI prompts are capped at 100 KB), so plans must fit.
const MAX_PLAN_CHARS = 60_000;
const DEFAULT_DRAFT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_REVISIONS = 3;
const MAX_TIMER_MS = 2_000_000_000;

interface ActiveTurn {
  id: number;
  meetingId: string;
  seat: Seat;
  kind: 'blind' | 'open' | 'wrap' | 'signoff' | 'draft';
  planVersion?: number;
  cancelled: boolean;
  cancel: () => void;
}

interface BlindBatch {
  total: number;
  results: Map<string, { ok: boolean; text: string; error?: string }>;
}

interface WrapBatch {
  total: number;
  results: Map<string, { ok: boolean; text: string; error?: string }>;
}

interface QueuedTest {
  meetingId: string;
  from: string;
  text: string;
  requestSeq: number;
}

interface ActiveTest {
  meetingId: string;
  tester: Seat;
  cwd: string;
  text: string;
  requestSeq: number;
  startedAt: number;
  cancelled: boolean;
  cancel: () => void;
}

interface ActiveSummary {
  meetingId: string;
  upToSeq: number;
  cancelled: boolean;
  cancel: () => void;
  pendingDigestReason?: 'hold' | 'limit';
  pendingWrap?: boolean;
}

interface DigestWaiter {
  meetingId: string;
  afterSeq: number;
  resolve: (digest: Digest | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTestCommand(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function resolveSeatId(seats: Seat[], target: string | undefined): string | undefined {
  if (!target) return undefined;
  const normalized = target.trim().replace(/^@/, '').toLowerCase();
  if (!normalized) return undefined;
  const byId = seats.find((s) => s.id.toLowerCase() === normalized);
  if (byId) return byId.id;
  const byName = seats.find((s) => s.name.toLowerCase() === normalized);
  return byName?.id;
}

function findMentionsInText(text: string, participants: Seat[]): Array<{ seatId: string; offset: number }> {
  const patterns: Array<{ token: string; seatId: string }> = [];
  for (const seat of participants) {
    patterns.push({ token: seat.id, seatId: seat.id });
    if (seat.name && seat.name.toLowerCase() !== seat.id.toLowerCase()) {
      patterns.push({ token: seat.name, seatId: seat.id });
    }
  }
  patterns.sort((a, b) => b.token.length - a.token.length);

  const hits: Array<{ seatId: string; offset: number }> = [];
  for (const { token, seatId } of patterns) {
    const re = new RegExp(
      `(^|[\\s(\\[{,:;"'])@${escapeRegex(token)}(?=$|[\\s)\\]},.:;!?"'])`,
      'gi',
    );
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const offset = m.index + m[1].length;
      hits.push({ seatId, offset });
    }
  }
  hits.sort((a, b) => a.offset - b.offset);
  return hits;
}

/** Seat a message is addressed to: only a LEADING @id/@name counts. */
function leadingMention(text: string, participants: Seat[]): string | undefined {
  const hit = findMentionsInText(text, participants)[0];
  return hit && text.slice(0, hit.offset).trim() === '' ? hit.seatId : undefined;
}

/** Requests addressed to the host (the boss running the meeting): [[host: ...]]. */
function extractHostRequests(text: string): string[] {
  const out: string[] = [];
  const re = /\[\[host:([\s\S]*?)\]\]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) if (m[1].trim()) out.push(m[1].trim());
  return out;
}

function extractTestRequests(text: string): string[] {
  const out: string[] = [];
  const re = /\[\[test:([\s\S]*?)\]\]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m[1].trim());
  }
  return out;
}

function parseTesterReply(
  tester: Seat,
  requestText: string,
  res: { ok: boolean; text: string; error?: string },
  durationMs: number,
): Record<string, unknown> {
  const commandMatch = /^COMMAND:\s*(.+)$/im.exec(res.text);
  const exitMatch = /^EXIT:\s*(-?\d+)/im.exec(res.text);
  const notExecuted = /not executed/i.test(res.text);

  const meta: Record<string, unknown> = {
    durationMs,
    executed: res.ok && !notExecuted,
    tester: tester.id,
    testerModel: tester.model,
    request: requestText,
  };
  if (commandMatch) meta.command = commandMatch[1].trim();
  if (exitMatch) meta.exit = Number(exitMatch[1]);
  if (!res.ok && res.error) meta.error = res.error;
  return meta;
}

function isTimeoutError(error: string | undefined): boolean {
  return Boolean(error && /timed?\s*out/i.test(error));
}

function isTerminal(state: MeetingState): boolean {
  return state === 'wrapped' || state === 'finalized' || state === 'ended';
}

const PROPOSE_LEGAL_STATES = new Set<MeetingState>([
  'open',
  'on_hold',
  'limit',
  'wrapping',
  'wrapped',
  'drafting',
  'signoff',
]);

const TEST_REFUSED_STATES = new Set<MeetingState>(['wrapped', 'drafting', 'signoff', 'finalized']);

const READY_RE =/\s*\[ready\]\s*$/i;

function splitReady(text: string): { text: string; ready: boolean } {
  const m = READY_RE.exec(text);
  return m ? { text: text.slice(0, m.index), ready: true } : { text, ready: false };
}

function parseVoteReply(text: string): { vote: 'agree' | 'object'; note: string } {
  const trimmed = text.trim();
  const newlineIdx = trimmed.indexOf('\n');
  const firstLine = (newlineIdx === -1 ? trimmed : trimmed.slice(0, newlineIdx)).trim();
  if (/^AGREE\b/i.test(firstLine)) {
    return { vote: 'agree', note: trimmed.slice(firstLine.length).trim() };
  }
  if (/^OBJECT\b/i.test(firstLine)) {
    return { vote: 'object', note: trimmed.replace(/^OBJECT\b[:\s-]*/i, '').trim() };
  }
  return { vote: 'object', note: `unclear vote: ${trimmed.slice(0, 120)}` };
}

function getLatestPlanVersion(messages: MeetingMessage[]): number {
  let maxVersion = 0;
  for (const m of messages) {
    if (m.kind === 'plan' && typeof m.meta?.version === 'number') {
      maxVersion = Math.max(maxVersion, m.meta.version);
    }
  }
  return maxVersion;
}

function extractPlanState(
  messages: MeetingMessage[],
  state: MeetingState,
): MeetingSnapshot['plan'] | undefined {
  let latestPlan: MeetingMessage | undefined;
  let latestVersion = 0;
  for (const m of messages) {
    if (m.kind === 'plan' && typeof m.meta?.version === 'number' && m.meta.version >= latestVersion) {
      latestVersion = m.meta.version;
      latestPlan = m;
    }
  }
  if (!latestPlan) return undefined;

  const votes: Array<{ seat: string; vote: 'agree' | 'object' | 'none'; note: string }> = [];
  for (const m of messages) {
    if (m.kind === 'vote' && m.meta?.version === latestVersion) {
      const vote = m.meta.vote === 'agree' ? 'agree' : m.meta.vote === 'none' ? 'none' : 'object';
      const note = typeof m.meta.note === 'string' ? m.meta.note : '';
      votes.push({ seat: m.from, vote, note });
    }
  }
  const finalized = state === 'finalized';
  const plan: NonNullable<MeetingSnapshot['plan']> = {
    version: latestVersion,
    text: latestPlan.text,
    votes,
    finalized,
    author: typeof latestPlan.meta?.author === 'string' ? latestPlan.meta.author : latestPlan.from,
  };
  if (finalized) {
    const bySeat = new Map<string, { seat: string; note: string; vote: 'agree' | 'object' | 'none' }>();
    for (const v of votes) bySeat.set(v.seat, v);
    const dissent = [...bySeat.values()].filter((v) => v.vote === 'object').map((v) => ({ seat: v.seat, note: v.note }));
    if (dissent.length > 0) plan.dissent = dissent;
  }
  return plan;
}

function buildInitialSeats(cfg: MeetingConfig, ts: number): SeatStatus[] {
  const seen = new Set<string>();
  const seats: SeatStatus[] = [];
  for (const s of [...cfg.participants, ...cfg.testers]) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    seats.push({ id: s.id, state: 'idle', since: ts });
  }
  return seats;
}

function factsFromMessages(messages: MeetingMessage[]) {
  return messages.filter(m => m.kind === 'test.result' || (m.from === 'host' && m.meta?.fact === true)).map((m, i) => ({
    id: `F${i + 1}`, text: m.kind === 'test.result' ? `Tester result #${m.seq}` : m.text,
    ...(typeof m.meta?.command === 'string' ? { command: m.meta.command } : m.kind === 'test.result' && /^COMMAND:\s*(.+)$/im.test(m.text) ? { command: m.text.match(/^COMMAND:\s*(.+)$/im)![1] } : {}),
    result: m.kind === 'test.result' ? m.text : (typeof m.meta?.result === 'string' ? m.meta.result : m.text),
    ...(Array.isArray(m.meta?.files) ? { files: m.meta.files as string[] } : {}), author: m.from, timestamp: m.ts,
  }));
}
function advocate(row: MeetingRow): string | undefined {
  if (!row.config.devilsAdvocate) return undefined;
  const nonMuse = row.config.participants.filter(p => p.provider !== 'muse');
  const seats = nonMuse.length ? nonMuse : row.config.participants;
  const interval = Math.max(1, Math.min(Math.floor(row.config.checkpointEvery / 2), row.limit));
  return seats[(Math.floor(row.counted / interval) + row.round - 1) % seats.length]?.id;
}
function factContext(messages: MeetingMessage[]): string {
  return `\nFacts ledger (cite F<n>):\n${factsFromMessages(messages).slice(-30).map(f => `${f.id}: ${f.result.slice(0, 400)}`).join('\n') || '(none)'}`;
}
function participantAddendum(row: MeetingRow, seat: Seat, messages: MeetingMessage[]): string {
  return factContext(messages) + (advocate(row) === seat.id ? "\nYou are the devil's advocate: challenge the strongest consensus with evidence, identify what would make it wrong, and propose a falsifying test. Do not mark [ready] while holding this role." : '');
}
function mirrorFacts(row: MeetingRow, messages: MeetingMessage[]): void {
  try {
    const dir = join(row.config.cwd, '.farm', 'meetings', row.id.replace(/[^a-zA-Z0-9_-]/g, '_'));
    mkdirSync(dir, { recursive: true });
    const lines = factsFromMessages(messages).map(f => `## ${f.id} — ${f.author} — ${new Date(f.timestamp).toISOString()}\n\n${f.text}\n\n${f.command ? `Command: ${f.command}\n\n` : ''}Result: ${f.result}\n${f.files?.length ? `\nFiles: ${f.files.join(', ')}\n` : ''}`);
    writeFileSync(join(dir, 'facts.md'), '# Facts\n\n' + lines.join('\n'));
  } catch (err) { flog('warn', 'meeting.facts', `[meeting ${row.id}] could not mirror facts: ${String(err)}`, { meetingId: row.id }); }
}

function snapshotFromRow(row: MeetingRow, messages: MeetingMessage[], inFlight: number): MeetingSnapshot {
  const { evidence, ...restConfig } = row.config;
  const snap: MeetingSnapshot = {
    config: { ...restConfig, evidenceChars: evidence.length },
    facts: factsFromMessages(messages),
    devilsAdvocate: advocate(row),
    state: row.state,
    round: row.round,
    counted: row.counted,
    limit: row.limit,
    inFlight,
    seats: row.seats.map((s) => ({ ...s })),
    messages,
    summary: row.summary,
    lastDigestSeq: row.lastDigestSeq,
  };
  if (row.holdReason !== undefined) snap.holdReason = row.holdReason;
  if (row.state === 'on_hold' && row.held) snap.heldFrom = row.held.from;
  const plan = extractPlanState(messages, row.state);
  if (plan) snap.plan = plan;
  if ((row.state === 'drafting' || row.held?.from === 'drafting') && row.draft) snap.draft = row.draft;
  return snap;
}

export const createMeetingEngine: CreateMeetingEngine = (deps) => {
  const now = deps.now ?? (() => Date.now());
  const db = openMeetingDb(deps.dbPath);

  const listeners = new Set<(ev: MeetingEvent) => void>();
  const waiters = new Set<DigestWaiter>();

  const activeTurns = new Map<string, Set<ActiveTurn>>();
  const blindBatches = new Map<string, BlindBatch>();
  const wrapBatches = new Map<string, WrapBatch>();
  const testQueue: QueuedTest[] = [];
  const activeTestsByCwd = new Map<string, ActiveTest>();
  const busyTesters = new Set<string>();
  const activeSummaries = new Map<string, ActiveSummary>();
  const liveSeats = new Map<string, SeatStatus[]>();
  const wrapFinalsDone = new Set<string>();
  const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const participantRunOpts = (meetingId: string, cwd: string) => {
    const research = db.getMeeting(meetingId)?.config.research;
    return {
      mode: (research ? 'research' : 'read') as RunMode,
      role: 'participant' as const,
      meetingId,
      cwd,
      sandbox: { writable: research ? [research.dir] : ([] as string[]) },
    };
  };

  let nextTurnId = 1;
  let closed = false;

  // Unified synchronous serialized dispatcher for both commands and completions.
  let dispatching = false;
  const workQueue: Array<() => void> = [];

  function runSerialized<T>(fn: () => T): T {
    if (dispatching) {
      throw new Error('reentrant state mutation is not allowed');
    }
    dispatching = true;
    try {
      return fn();
    } finally {
      dispatching = false;
      while (!closed && workQueue.length > 0 && !dispatching) {
        const next = workQueue.shift()!;
        next();
      }
    }
  }

  function scheduleWork(fn: () => void): void {
    if (closed) return;
    if (dispatching) {
      workQueue.push(fn);
      return;
    }
    fn();
  }

  // Move any meetings found in blind|open on restart to on_hold (reason: restart).
  db.moveActiveMeetingsToHoldOnRestart(now());

  function emit(ev: MeetingEvent): void {
    if (ev.type === 'digest') {
      for (const w of Array.from(waiters)) {
        if (w.meetingId === ev.meetingId && ev.digest.seq > w.afterSeq) {
          clearTimeout(w.timer);
          waiters.delete(w);
          w.resolve(ev.digest);
        }
      }
    }
    for (const fn of listeners) {
      fn(ev);
    }
  }

  function emitAll(events: MeetingEvent[]): void {
    for (const ev of events) {
      emit(ev);
    }
  }

  function getSeatsForRow(row: MeetingRow): SeatStatus[] {
    let seats = liveSeats.get(row.id);
    if (!seats) {
      seats = row.seats.map((s) => ({ ...s }));
      liveSeats.set(row.id, seats);
    }
    return seats;
  }

  function syncSeatsToRow(row: MeetingRow): void {
    row.seats = getSeatsForRow(row).map((s) => ({ ...s }));
  }

  function setSeatStatus(
    row: MeetingRow,
    seatId: string,
    state: SeatState,
    opts?: { detail?: string; draft?: string; clearDraft?: boolean; clearDetail?: boolean },
  ): MeetingEvent | undefined {
    const seats = getSeatsForRow(row);
    let idx = seats.findIndex((s) => s.id === seatId);
    const ts = now();
    if (idx === -1) {
      const created: SeatStatus = { id: seatId, state, since: ts };
      seats.push(created);
      idx = seats.length - 1;
    }

    const prev = seats[idx];
    const nextDetail = opts?.clearDetail ? undefined : (opts?.detail !== undefined ? opts.detail : prev.detail);
    const nextDraft = opts?.clearDraft ? undefined : (opts?.draft !== undefined ? opts.draft : prev.draft);
    const changed = prev.state !== state || prev.detail !== nextDetail || prev.draft !== nextDraft;
    if (!changed) return undefined;

    const updated: SeatStatus = {
      id: seatId,
      state,
      since: prev.state !== state ? ts : prev.since,
    };
    if (nextDetail !== undefined) updated.detail = nextDetail;
    if (nextDraft !== undefined) updated.draft = nextDraft;

    seats[idx] = updated;
    row.seats = seats.map((s) => ({ ...s }));
    return { type: 'seat', meetingId: row.id, seat: { ...updated } };
  }

  function getInFlightParticipantCount(meetingId: string): number {
    const set = activeTurns.get(meetingId);
    if (!set) return 0;
    let count = 0;
    for (const t of set) {
      if (!t.cancelled && (t.kind === 'blind' || t.kind === 'open')) count += 1;
    }
    return count;
  }

  function getPendingTestsCount(meetingId: string): number {
    let count = 0;
    for (const t of activeTestsByCwd.values()) {
      if (t.meetingId === meetingId && !t.cancelled) count += 1;
    }
    for (const q of testQueue) {
      if (q.meetingId === meetingId) count += 1;
    }
    return count;
  }

  function getTestsPending(meetingId: string): string[] {
    const messages = db.getMessages(meetingId);
    const settledRequestSeqs = new Set<number>();
    for (const m of messages) {
      const reqSeq = m.meta?.requestSeq;
      if (typeof reqSeq === 'number' && (m.kind === 'test.result' || m.kind === 'note')) {
        settledRequestSeqs.add(reqSeq);
      }
    }

    const pending: string[] = [];
    for (const t of activeTestsByCwd.values()) {
      if (t.meetingId === meetingId && !t.cancelled && !settledRequestSeqs.has(t.requestSeq)) {
        pending.push(t.text);
      }
    }
    for (const q of testQueue) {
      if (q.meetingId === meetingId && !settledRequestSeqs.has(q.requestSeq)) {
        pending.push(q.text);
      }
    }
    return pending;
  }

  function makeStateEvent(row: MeetingRow): MeetingEvent {
    const ev: MeetingEvent = {
      type: 'state',
      meetingId: row.id,
      state: row.state,
      round: row.round,
      counted: row.counted,
      limit: row.limit,
    };
    if (row.holdReason !== undefined) ev.holdReason = row.holdReason;
    if (row.state === 'on_hold' && row.held) ev.heldFrom = row.held.from;
    return ev;
  }

  function findDuplicateTestResultInRound(
    meetingId: string,
    round: number,
    normalizedCmd: string,
  ): MeetingMessage | undefined {
    const messages = db.getMessages(meetingId);
    for (const m of messages) {
      if (m.round !== round || m.kind !== 'test.result') continue;
      const recorded = String(m.meta?.request ?? m.meta?.command ?? '');
      if (recorded && normalizeTestCommand(recorded) === normalizedCmd) {
        return m;
      }
    }
    return undefined;
  }

  function appendMessageAndCollect(
    row: MeetingRow,
    msg: Omit<MeetingMessage, 'seq'>,
    events: MeetingEvent[],
    queuedTests: QueuedTest[],
    fullText?: string,
  ): MeetingMessage {
    const saved = db.appendMessage(row.id, msg);
    if (saved.counted) row.counted += 1;
    events.push({ type: 'message', meetingId: row.id, message: saved });

    if (saved.kind === 'message' && row.config.participants.some((p) => p.id === saved.from)) {
      const hostAsks = extractHostRequests(fullText ?? saved.text);
      for (const ask of hostAsks) {
        const note = db.appendMessage(row.id, {
          from: saved.from, kind: 'note', text: `request to host: ${ask}`, ts: msg.ts, round: row.round, counted: false,
          meta: { hostRequest: ask, requestSeq: saved.seq },
        });
        events.push({ type: 'message', meetingId: row.id, message: note });
      }
      if (hostAsks.length) insertAndRecordDigest(row, 'host', events, msg.ts);
      const requests = extractTestRequests(fullText ?? saved.text);
      for (const reqText of requests) {
        if (!reqText) {
          const note = db.appendMessage(row.id, {
            from: 'system',
            kind: 'note',
            text: 'malformed test request: empty [[test: ...]]',
            ts: msg.ts,
            round: row.round,
            counted: false,
          });
          events.push({ type: 'message', meetingId: row.id, message: note });
          continue;
        }
        const reqMsg = db.appendMessage(row.id, {
          from: saved.from,
          kind: 'test.request',
          text: reqText,
          ts: msg.ts,
          round: row.round,
          counted: false,
          meta: { request: reqText },
        });
        events.push({ type: 'message', meetingId: row.id, message: reqMsg });

        const existing = findDuplicateTestResultInRound(row.id, row.round, normalizeTestCommand(reqText));
        if (existing) {
          const dupNote = db.appendMessage(row.id, {
            from: 'system',
            kind: 'note',
            text: `same test already ran — see #${existing.seq}`,
            ts: msg.ts,
            round: row.round,
            counted: false,
            meta: { duplicateOfSeq: existing.seq, requestSeq: reqMsg.seq, request: reqText },
          });
          events.push({ type: 'message', meetingId: row.id, message: dupNote });
          continue;
        }

        const normalized = normalizeTestCommand(reqText);
        const pendingSeq =
          [...activeTestsByCwd.values()].find(
            (t) => t.meetingId === row.id && !t.cancelled && normalizeTestCommand(t.text) === normalized,
          )?.requestSeq ??
          [...testQueue, ...queuedTests].find(
            (q) => q.meetingId === row.id && normalizeTestCommand(q.text) === normalized,
          )?.requestSeq;
        if (pendingSeq !== undefined) {
          const dupNote = db.appendMessage(row.id, {
            from: 'system',
            kind: 'note',
            text: `same test already queued or running — see #${pendingSeq}`,
            ts: msg.ts,
            round: row.round,
            counted: false,
            meta: { duplicateOfSeq: pendingSeq, requestSeq: reqMsg.seq, request: reqText },
          });
          events.push({ type: 'message', meetingId: row.id, message: dupNote });
          continue;
        }

        if (row.config.testers.length === 0) {
          if (db.getMessages(row.id).some((m) => m.meta?.noTester === true)) continue;
          const noTesterNote = db.appendMessage(row.id, {
            from: 'system',
            kind: 'note',
            text: 'no tester configured for this meeting — test requests are ignored',
            ts: msg.ts,
            round: row.round,
            counted: false,
            meta: { requestSeq: reqMsg.seq, noTester: true },
          });
          events.push({ type: 'message', meetingId: row.id, message: noTesterNote });
        } else {
          queuedTests.push({ meetingId: row.id, from: saved.from, text: reqText, requestSeq: reqMsg.seq });
        }
      }
    }

    return saved;
  }

  function insertAndRecordDigest(
    row: MeetingRow,
    reason: Digest['reason'],
    events: MeetingEvent[],
    ts: number,
    draft?: DraftRequest,
  ): void {
    const digest = db.insertDigest(
      row.id,
      {
        reason,
        devilsAdvocate: advocate(row),
        ...(draft ? { draft } : {}),
        state: row.state,
        round: row.round,
        counted: row.counted,
        limit: row.limit,
        ...(row.state === 'on_hold' && row.holdReason ? { holdReason: row.holdReason } : {}),
        summary: row.summary,
        recent: db.getRecentMessages(row.id, RECENT_LIMIT),
        testsPending: getTestsPending(row.id),
      },
      ts,
    );
    row.lastDigestSeq = digest.seq;
    events.push({ type: 'digest', meetingId: row.id, digest });
  }

  interface SummaryLaunchSpec {
    seat: Seat;
    prompt: string;
    upToSeq: number;
    pendingDigestReason?: 'hold' | 'limit';
    pendingWrap?: boolean;
  }

  function summarizerSeatFor(row: MeetingRow): Seat | undefined {
    return deps.summarizer ?? row.config.testers[0] ?? row.config.participants[0];
  }

  function makeSummarySpec(
    row: MeetingRow,
    extra: { pendingDigestReason?: 'hold' | 'limit'; pendingWrap?: boolean },
  ): SummaryLaunchSpec | undefined {
    const seat = summarizerSeatFor(row);
    // Oldest first: the next pass picks up where this batch ends, so no message is skipped.
    const batch = db.getSummarySourceSince(row.id, row.lastSummarizedSeq).slice(0, SUMMARY_MAX_BATCH);
    if (!seat || batch.length === 0) return undefined;
    const upToSeq = batch[batch.length - 1].seq;
    row.summaryAttemptedSeq = Math.max(row.summaryAttemptedSeq, upToSeq);
    return { seat, prompt: deps.prompts.summarize(row.summary, batch), upToSeq, ...extra };
  }

  function allParticipantsReady(row: MeetingRow): boolean {
    const latest = new Map<string, MeetingMessage>();
    for (const m of db.getMessages(row.id)) {
      if (m.kind === 'message' && m.counted) latest.set(m.from, m);
    }
    return row.config.participants.every((p) => latest.get(p.id)?.meta?.ready === true);
  }

  /** Same path for the `wrap` command, the budget limit and agent convergence. */
  function beginWrap(row: MeetingRow, events: MeetingEvent[]): { summary?: SummaryLaunchSpec; startWrap: boolean } {
    cancelMeetingTurns(row.id, ['open']);
    row.state = 'wrapping';
    row.holdReason = undefined;
    events.push(makeStateEvent(row));

    const inFlightSum = activeSummaries.get(row.id);
    if (inFlightSum) {
      inFlightSum.pendingWrap = true;
      return { startWrap: false };
    }
    if (db.getCountedMessagesSinceSeq(row.id, row.lastSummarizedSeq).length >= SUMMARY_MIN_FOR_BOUNDARY) {
      const summary = makeSummarySpec(row, { pendingWrap: true });
      if (summary) return { summary, startWrap: false };
    }
    return { startWrap: true };
  }

  function applyPostCommitRules(
    row: MeetingRow,
    events: MeetingEvent[],
    opts: {
      extraDigestReason?: Digest['reason'];
      allowLimitTransition?: boolean;
      allowCheckpoint?: boolean;
      checkReady?: boolean;
      extraPendingTests?: number;
    },
  ): { startSummary?: SummaryLaunchSpec; startWrap?: boolean } {
    const ts = now();
    const idle = getInFlightParticipantCount(row.id) === 0;

    if (row.state === 'open' && idle) {
      const atLimit = opts.allowLimitTransition && row.counted >= row.limit;
      const converged =
        opts.checkReady &&
        getPendingTestsCount(row.id) + (opts.extraPendingTests ?? 0) === 0 &&
        allParticipantsReady(row);
      if (atLimit || converged) {
        const wrap = beginWrap(row, events);
        return { startSummary: wrap.summary, startWrap: wrap.startWrap };
      }
    }

    const bucket = Math.floor(row.counted / row.config.checkpointEvery);
    const crossedCheckpoint = row.counted > 0 && bucket > row.lastCheckpointBucket;
    const digestReason =
      opts.extraDigestReason ?? (opts.allowCheckpoint && crossedCheckpoint ? 'checkpoint' : undefined);
    if (digestReason === 'checkpoint') row.lastCheckpointBucket = bucket;

    let startSummary: SummaryLaunchSpec | undefined;
    const unsummarized = db.getCountedMessagesSinceSeq(row.id, row.lastSummarizedSeq);
    const inFlightSum = activeSummaries.get(row.id);

    if (digestReason === 'hold' && (unsummarized.length >= SUMMARY_MIN_FOR_BOUNDARY || inFlightSum)) {
      if (inFlightSum) {
        inFlightSum.pendingDigestReason = digestReason;
      } else {
        startSummary = makeSummarySpec(row, { pendingDigestReason: digestReason });
        if (!startSummary) insertAndRecordDigest(row, digestReason, events, ts);
      }
    } else if (digestReason) {
      insertAndRecordDigest(row, digestReason, events, ts);
    }

    const quiet = !isTerminal(row.state) && row.state !== 'wrapping' && row.state !== 'drafting' && row.state !== 'signoff';
    if (!startSummary && !activeSummaries.has(row.id) && quiet) {
      const sinceAttempt = db.getCountedMessagesSinceSeq(row.id, row.summaryAttemptedSeq);
      if (sinceAttempt.length >= SUMMARY_BATCH_SIZE) startSummary = makeSummarySpec(row, {});
    }

    return { startSummary };
  }

  function collectFinals(row: MeetingRow, messages: MeetingMessage[]): DraftRequest['finals'] {
    const out: DraftRequest['finals'] = [];
    for (const p of row.config.participants) {
      const last = [...messages].reverse().find((m) => m.kind === 'final' && m.from === p.id);
      if (last) out.push({ seat: p.id, text: last.text });
    }
    return out;
  }

  function collectTests(messages: MeetingMessage[]): DraftRequest['tests'] {
    const bySeq = new Map(messages.map((m) => [m.seq, m]));
    const resultFor = (reqSeq: number, depth = 0): { tester: string; result: string } => {
      const res = messages.find((m) => m.kind === 'test.result' && m.meta?.requestSeq === reqSeq);
      if (res) return { tester: String(res.meta?.tester ?? res.from), result: res.text };
      const note = messages.find((m) => m.kind === 'note' && m.meta?.requestSeq === reqSeq);
      if (note) {
        const target = typeof note.meta?.duplicateOfSeq === 'number' ? bySeq.get(note.meta.duplicateOfSeq) : undefined;
        if (target && depth < 3) {
          if (target.kind === 'test.result') return { tester: String(target.meta?.tester ?? target.from), result: target.text };
          if (target.kind === 'test.request') return resultFor(target.seq, depth + 1);
        }
        return { tester: note.from === 'system' ? '' : note.from, result: note.text };
      }
      return { tester: '', result: '(no result)' };
    };
    return messages
      .filter((m) => m.kind === 'test.request')
      .map((m) => {
        const r = resultFor(m.seq);
        return { seq: m.seq, tester: r.tester, request: m.text, result: r.result };
      });
  }

  function startDrafting(
    row: MeetingRow,
    events: MeetingEvent[],
    ts: number,
    revision?: { objections: DraftRequest['objections']; previous: string },
  ): void {
    const messages = db.getMessages(row.id);
    const request: DraftRequest = {
      facts: factsFromMessages(messages),
      version: getLatestPlanVersion(messages) + 1,
      outcome: row.config.outcome ?? 'plan',
      finals: collectFinals(row, messages),
      tests: collectTests(messages),
      objections: revision?.objections ?? [],
      deadline: ts + (row.config.draftTimeoutMs ?? DEFAULT_DRAFT_TIMEOUT_MS),
    };
    if (revision) request.previous = revision.previous;
    row.draft = request;
    row.state = 'drafting';
    row.holdReason = undefined;
    events.push(makeStateEvent(row));
    insertAndRecordDigest(row, 'draft', events, ts, request);
    armDraftTimer(row.id, request.deadline);
  }

  /** Finals are in; the document is requested once no test is queued or running. */
  function finishWrapIfReady(row: MeetingRow, events: MeetingEvent[], ts: number): void {
    if (row.state !== 'wrapping' || !wrapFinalsDone.has(row.id) || getPendingTestsCount(row.id) > 0) return;
    wrapFinalsDone.delete(row.id);
    startDrafting(row, events, ts);
  }

  function clearDraftTimer(meetingId: string): void {
    const t = draftTimers.get(meetingId);
    if (t) clearTimeout(t);
    draftTimers.delete(meetingId);
  }

  function armDraftTimer(meetingId: string, deadline: number): void {
    clearDraftTimer(meetingId);
    if (closed) return;
    const t = setTimeout(() => {
      draftTimers.delete(meetingId);
      onDraftDeadline(meetingId);
    }, Math.min(Math.max(0, deadline - now()), MAX_TIMER_MS));
    t.unref?.();
    draftTimers.set(meetingId, t);
  }

  function launchSummary(meetingId: string, spec: SummaryLaunchSpec): void {
    if (closed || activeSummaries.has(meetingId)) return;
    const summaryRef: ActiveSummary = {
      meetingId,
      upToSeq: spec.upToSeq,
      cancelled: false,
      cancel: () => {},
      pendingDigestReason: spec.pendingDigestReason,
      pendingWrap: spec.pendingWrap,
    };
    activeSummaries.set(meetingId, summaryRef);

    const rowAtLaunch = db.getMeeting(meetingId);
    const handle = deps.runner.run(spec.seat, spec.prompt, {
      mode: 'text',
      role: 'summarizer',
      meetingId,
      cwd: rowAtLaunch?.config.cwd ?? process.cwd(),
      timeoutMs: rowAtLaunch?.config.turnTimeoutMs ?? 180_000,
      onUpdate: () => {},
    });
    summaryRef.cancel = handle.cancel;
    if (summaryRef.cancelled) handle.cancel();

    void handle.done.then((res) => {
      if (closed) return;
      let events: MeetingEvent[] = [];
      let followUpWrap = false;
      let followUpSummary: SummaryLaunchSpec | undefined;

      runSerialized(() => {
        if (activeSummaries.get(meetingId) === summaryRef) {
          activeSummaries.delete(meetingId);
        }
        if (summaryRef.cancelled) return;

        db.withTx(() => {
          const row = db.getMeeting(meetingId);
          if (!row || row.state === 'ended') return;
          const ts = now();

          if (res.ok && res.text.trim()) {
            row.summary = res.text.trim().slice(0, SUMMARY_MAX_CHARS);
            row.lastSummarizedSeq = summaryRef.upToSeq;
          }

          if (summaryRef.pendingWrap && row.state === 'wrapping') {
            const remaining = db.getCountedMessagesSinceSeq(row.id, row.lastSummarizedSeq);
            if (remaining.length >= SUMMARY_MIN_FOR_BOUNDARY && res.ok) {
              // More messages arrived while previous summary was running; summarize before wrap.
              followUpSummary = makeSummarySpec(row, { pendingWrap: true });
              if (!followUpSummary) followUpWrap = true;
            } else {
              followUpWrap = true;
            }
          } else if (summaryRef.pendingDigestReason) {
            insertAndRecordDigest(row, summaryRef.pendingDigestReason, events, ts);
          }

          row.updatedAt = ts;
          syncSeatsToRow(row);
          db.updateMeeting(row);
        });
      });

      emitAll(events);
      if (followUpSummary) {
        launchSummary(meetingId, followUpSummary);
      } else if (followUpWrap) {
        scheduleWork(() => dispatchWrapRound(meetingId));
      }
    });
  }

  function registerActiveTurn(turn: ActiveTurn): void {
    let set = activeTurns.get(turn.meetingId);
    if (!set) {
      set = new Set();
      activeTurns.set(turn.meetingId, set);
    }
    set.add(turn);
  }

  function unregisterActiveTurn(turn: ActiveTurn): void {
    const set = activeTurns.get(turn.meetingId);
    if (!set) return;
    set.delete(turn);
    if (set.size === 0) activeTurns.delete(turn.meetingId);
  }

  function cancelMeetingTurns(meetingId: string, kinds: Array<ActiveTurn['kind']>): void {
    const set = activeTurns.get(meetingId);
    if (!set) return;
    for (const turn of set) {
      if (!turn.cancelled && kinds.includes(turn.kind)) {
        turn.cancelled = true;
        turn.cancel();
      }
    }
  }

  function hasActiveTurnForSeat(meetingId: string, seatId: string): boolean {
    const set = activeTurns.get(meetingId);
    if (!set) return false;
    for (const turn of set) {
      if (!turn.cancelled && turn.seat.id === seatId) return true;
    }
    return false;
  }

  function handleStreamUpdate(turn: ActiveTurn, u: StreamUpdate): void {
    if (closed || turn.cancelled) return;
    const row = db.getMeeting(turn.meetingId);
    if (!row) return;
    const seats = getSeatsForRow(row);
    const current = seats.find((s) => s.id === turn.seat.id);

    let seatEv: MeetingEvent | undefined;
    switch (u.kind) {
      case 'init':
      case 'thinking':
        seatEv = setSeatStatus(row, turn.seat.id, 'thinking', { clearDetail: true });
        break;
      case 'tool.start':
        seatEv = setSeatStatus(row, turn.seat.id, 'reading', { detail: u.tool?.summary ?? '' });
        break;
      case 'text.delta': {
        const nextDraft = truncateUtf8((current?.draft ?? '') + (u.text ?? ''), DRAFT_MAX_BYTES);
        seatEv = setSeatStatus(row, turn.seat.id, 'typing', { draft: nextDraft, clearDetail: true });
        break;
      }
      case 'text.full': {
        const nextDraft = truncateUtf8(u.text ?? '', DRAFT_MAX_BYTES);
        seatEv = setSeatStatus(row, turn.seat.id, 'typing', { draft: nextDraft, clearDetail: true });
        break;
      }
      case 'error':
        seatEv = setSeatStatus(row, turn.seat.id, 'error', { detail: u.error, clearDraft: true });
        break;
      default:
        break;
    }
    if (seatEv) emit(seatEv);
  }

  function pickNextSpeaker(row: MeetingRow, messages: MeetingMessage[]): { seat: Seat; nextRrIndex: number } {
    const participants = row.config.participants;

    // 1. Pending host/user message `to`
    for (const pending of row.pendingHost) {
      const targetId = resolveSeatId(participants, pending.to);
      if (targetId) {
        const idx = participants.findIndex((p) => p.id === targetId);
        if (idx !== -1) {
          return { seat: participants[idx], nextRrIndex: (idx + 1) % participants.length };
        }
      }
    }

    // Build last open spoke seq and last message seq/text per participant
    const lastOpenSpokeSeq = new Map<string, number>();
    const lastMsgBySeat = new Map<string, MeetingMessage>();
    for (const m of messages) {
      if (m.kind !== 'message') continue;
      if (participants.some((p) => p.id === m.from)) {
        lastMsgBySeat.set(m.from, m);
        if (m.seq > row.blindEndSeq) {
          lastOpenSpokeSeq.set(m.from, m.seq);
        }
      }
    }

    // 2. Earliest-seq @id or @name mention (case-insensitive) in messages since this seat last spoke
    let bestMention: { seatIdx: number; seq: number; offset: number } | undefined;
    for (let idx = 0; idx < participants.length; idx += 1) {
      const seat = participants[idx];
      const sinceSeq = lastOpenSpokeSeq.get(seat.id) ?? 0;
      for (const m of messages) {
        if (m.kind !== 'message' || m.seq <= sinceSeq || m.from === seat.id) continue;
        const explicitTo = resolveSeatId(participants, m.to);
        const textMentions = findMentionsInText(m.text, participants);
        const firstHit = textMentions.find((h) => h.seatId === seat.id);
        let offset: number | undefined;
        if (explicitTo === seat.id && firstHit) {
          offset = Math.min(0, firstHit.offset);
        } else if (explicitTo === seat.id) {
          offset = 0;
        } else if (firstHit) {
          offset = firstHit.offset;
        }
        if (offset === undefined) continue;
        if (
          !bestMention ||
          m.seq < bestMention.seq ||
          (m.seq === bestMention.seq && offset < bestMention.offset)
        ) {
          bestMention = { seatIdx: idx, seq: m.seq, offset };
        }
        break;
      }
    }
    if (bestMention) {
      const idx = bestMention.seatIdx;
      return { seat: participants[idx], nextRrIndex: (idx + 1) % participants.length };
    }

    // 3. Seat whose last message contains [hand] (never same speaker twice in a row)
    let bestHand: { seatIdx: number; seq: number } | undefined;
    for (let idx = 0; idx < participants.length; idx += 1) {
      const seat = participants[idx];
      if (participants.length > 1 && seat.id === row.lastSpeakerId) continue;
      const lastMsg = lastMsgBySeat.get(seat.id);
      if (!lastMsg || !/\[hand\]/i.test(lastMsg.text)) continue;
      if (!bestHand || lastMsg.seq < bestHand.seq) {
        bestHand = { seatIdx: idx, seq: lastMsg.seq };
      }
    }
    if (bestHand) {
      const idx = bestHand.seatIdx;
      return { seat: participants[idx], nextRrIndex: (idx + 1) % participants.length };
    }

    // 4. Round-robin (never same speaker twice in a row unless only 1 participant)
    const startIdx = row.rrIndex % participants.length;
    for (let offset = 0; offset < participants.length; offset += 1) {
      const idx = (startIdx + offset) % participants.length;
      const seat = participants[idx];
      if (participants.length > 1 && seat.id === row.lastSpeakerId) continue;
      return { seat, nextRrIndex: (idx + 1) % participants.length };
    }

    return { seat: participants[startIdx], nextRrIndex: (startIdx + 1) % participants.length };
  }

  function buildTurnRecentMessages(messages: MeetingMessage[]): MeetingMessage[] {
    const recent = messages.slice(-RECENT_LIMIT);
    const inRecent = new Set(recent.map((m) => m.seq));
    const missingRefs: MeetingMessage[] = [];
    for (const m of recent) {
      const refSeq = m.meta?.duplicateOfSeq;
      if (typeof refSeq === 'number' && !inRecent.has(refSeq)) {
        const refMsg = messages.find((cand) => cand.seq === refSeq);
        if (refMsg) {
          missingRefs.push(refMsg);
          inRecent.add(refSeq);
        }
      }
    }
    if (missingRefs.length === 0) return recent;
    missingRefs.sort((a, b) => a.seq - b.seq);
    return [...missingRefs, ...recent];
  }

  function tryDispatchTests(): void {
    if (closed) return;
    const stillQueued: QueuedTest[] = [];
    const started: Array<{
      active: ActiveTest;
      prompt: string;
      timeoutMs: number;
      events: MeetingEvent[];
      sandbox: SandboxSpec;
    }> = [];
    const dupEvents: MeetingEvent[] = [];

    runSerialized(() => {
      for (const req of testQueue) {
        const row = db.getMeeting(req.meetingId);
        if (!row || row.state === 'ended') continue;
        if (TEST_REFUSED_STATES.has(row.state)) {
          db.withTx(() => {
            const note = db.appendMessage(row.id, {
              from: 'system',
              kind: 'note',
              text: `test not run: meeting is ${row.state}`,
              ts: now(),
              round: row.round,
              counted: false,
              meta: { requestSeq: req.requestSeq, request: req.text, notRun: true },
            });
            dupEvents.push({ type: 'message', meetingId: row.id, message: note });
          });
          continue;
        }

        const existing = findDuplicateTestResultInRound(
          row.id,
          row.round,
          normalizeTestCommand(req.text),
        );
        if (existing) {
          db.withTx(() => {
            const fresh = db.getMeeting(req.meetingId);
            if (!fresh) return;
            const dupNote = db.appendMessage(fresh.id, {
              from: 'system',
              kind: 'note',
              text: `same test already ran — see #${existing.seq}`,
              ts: now(),
              round: fresh.round,
              counted: false,
              meta: { duplicateOfSeq: existing.seq, requestSeq: req.requestSeq, request: req.text },
            });
            dupEvents.push({ type: 'message', meetingId: fresh.id, message: dupNote });
          });
          continue;
        }

        if (activeTestsByCwd.has(row.config.testCwd) || row.config.testers.length === 0) {
          stillQueued.push(req);
          continue;
        }

        const testers = row.config.testers;
        let chosenTester: Seat | undefined;
        let nextTesterRr = row.testerRrIndex;
        for (let offset = 0; offset < testers.length; offset += 1) {
          const idx = (row.testerRrIndex + offset) % testers.length;
          const candidate = testers[idx];
          const testerKey = `${row.id}:${candidate.id}`;
          if (!busyTesters.has(testerKey)) {
            chosenTester = candidate;
            nextTesterRr = (idx + 1) % testers.length;
            break;
          }
        }

        if (!chosenTester) {
          stillQueued.push(req);
          continue;
        }

        const events: MeetingEvent[] = [];
        db.withTx(() => {
          const fresh = db.getMeeting(req.meetingId);
          if (!fresh) return;
          fresh.testerRrIndex = nextTesterRr;
          const seatEv = setSeatStatus(fresh, chosenTester!.id, 'running-tests', {
            detail: req.text.slice(0, 80),
            clearDraft: true,
          });
          if (seatEv) events.push(seatEv);
          fresh.updatedAt = now();
          db.updateMeeting(fresh);
        });

        const active: ActiveTest = {
          meetingId: row.id,
          tester: chosenTester,
          cwd: row.config.testCwd,
          text: req.text,
          requestSeq: req.requestSeq,
          startedAt: now(),
          cancelled: false,
          cancel: () => {},
        };
        activeTestsByCwd.set(row.config.testCwd, active);
        busyTesters.add(`${row.id}:${chosenTester.id}`);
        started.push({
          active,
          prompt: deps.prompts.tester(row.config, chosenTester, { from: req.from, text: req.text }),
          timeoutMs: row.config.testTimeoutMs,
          events,
          sandbox: {
            writable: [row.config.testCwd],
            memoryMax: '4G',
            runtimeMaxSec: Math.ceil(row.config.testTimeoutMs / 1000),
          },
        });
      }

      testQueue.length = 0;
      testQueue.push(...stillQueued);
    });

    emitAll(dupEvents);
    for (const item of started) {
      emitAll(item.events);
      const { active } = item;
      const handle = deps.runner.run(active.tester, item.prompt, {
        mode: 'tools',
        role: 'tester',
        meetingId: active.meetingId,
        cwd: active.cwd,
        sandbox: item.sandbox,
        timeoutMs: item.timeoutMs,
        onUpdate: (u) => {
          if (closed || active.cancelled) return;
          if (u.kind === 'tool.start' && u.tool?.summary) {
            const row = db.getMeeting(active.meetingId);
            if (!row) return;
            const seatEv = setSeatStatus(row, active.tester.id, 'running-tests', {
              detail: u.tool.summary,
            });
            if (seatEv) emit(seatEv);
          }
        },
      });
      active.cancel = handle.cancel;
      if (active.cancelled) handle.cancel();

      void handle.done.then((res) => {
        if (closed) return;
        scheduleWork(() => onTestDone(active, res));
      });
    }
  }

  function onTestDone(
    active: ActiveTest,
    res: { ok: boolean; text: string; error?: string },
  ): void {
    if (closed) return;

    const events: MeetingEvent[] = [];
    let summaryToStart: SummaryLaunchSpec | undefined;
    let shouldDispatchOpen = false;

    runSerialized(() => {
      if (activeTestsByCwd.get(active.cwd) === active) {
        activeTestsByCwd.delete(active.cwd);
      }
      busyTesters.delete(`${active.meetingId}:${active.tester.id}`);

      db.withTx(() => {
        const row = db.getMeeting(active.meetingId);
        if (!row) return;

        const finalSeatState: SeatState = active.cancelled
          ? 'done'
          : res.ok
            ? 'done'
            : isTimeoutError(res.error)
              ? 'timeout'
              : 'error';
        const seatEv = setSeatStatus(row, active.tester.id, finalSeatState, {
          detail: !res.ok && !active.cancelled ? res.error : undefined,
          clearDetail: res.ok || active.cancelled,
          clearDraft: true,
        });
        if (seatEv) events.push(seatEv);

        const durationMs = Math.max(0, now() - active.startedAt);
        const meta = parseTesterReply(active.tester, active.text, res, durationMs);
        meta.requestSeq = active.requestSeq;
        const ts = now();

        if (active.cancelled || isTerminal(row.state) || TEST_REFUSED_STATES.has(row.state)) {
          const note = db.appendMessage(row.id, {
            from: active.tester.id,
            kind: 'note',
            text: res.text || res.error || 'late test result',
            ts,
            round: row.round,
            counted: false,
            meta: { ...meta, late: true },
          });
          events.push({ type: 'message', meetingId: row.id, message: note });
          row.updatedAt = ts;
          syncSeatsToRow(row);
          db.updateMeeting(row);
          return;
        }

        const wasOnHold = row.state === 'on_hold';
        const replyText = res.text || `Test failed: ${res.error ?? 'unknown error'}`;
        const testMsg = db.appendMessage(row.id, {
          from: active.tester.id,
          kind: 'test.result',
          text: replyText,
          ts,
          round: row.round,
          counted: false,
          meta,
        });
        events.push({ type: 'message', meetingId: row.id, message: testMsg });
        mirrorFacts(row, db.getMessages(row.id));

        const post = applyPostCommitRules(row, events, {
          extraDigestReason: wasOnHold ? 'test' : undefined,
          allowCheckpoint: row.state === 'open',
        });
        summaryToStart = post.startSummary;
        finishWrapIfReady(row, events, ts);

        if (row.state === 'open' && getInFlightParticipantCount(row.id) === 0 && row.counted < row.limit) {
          shouldDispatchOpen = true;
        }

        row.updatedAt = ts;
        syncSeatsToRow(row);
        db.updateMeeting(row);
      });
    });

    emitAll(events);
    if (summaryToStart) launchSummary(active.meetingId, summaryToStart);
    tryDispatchTests();
    if (shouldDispatchOpen) dispatchOpenTurn(active.meetingId);
  }

  function dispatchOpenTurn(meetingId: string): void {
    if (closed) return;

    let dispatchSpec:
      | {
          turn: ActiveTurn;
          prompt: string;
          cwd: string;
          timeoutMs: number;
          events: MeetingEvent[];
        }
      | undefined;

    runSerialized(() => {
      db.withTx(() => {
        const row = db.getMeeting(meetingId);
        if (!row || row.state !== 'open') return;
        if (getInFlightParticipantCount(meetingId) > 0) return;
        if (row.counted >= row.limit) return;

        const messages = db.getMessages(meetingId);
        const { seat, nextRrIndex } = pickNextSpeaker(row, messages);
        // A seat answers only questions addressed to it (or to everyone); others stay queued for their addressee.
        const mine = row.pendingHost.filter((p) => !p.to || resolveSeatId(row.config.participants, p.to) === seat.id);
        const question = mine.length > 0 ? mine.map((p) => p.text).join('\n') : undefined;
        const recent = buildTurnRecentMessages(messages);
        const prompt = deps.prompts.turn(row.config, seat, {
          summary: row.summary,
          recent,
          question,
          round: row.round,
          counted: row.counted,
          limit: row.limit,
        }) + participantAddendum(row, seat, messages);

        row.rrIndex = nextRrIndex;
        row.pendingHost = row.pendingHost.filter((p) => !mine.includes(p));
        row.updatedAt = now();

        const events: MeetingEvent[] = [];
        const seatEv = setSeatStatus(row, seat.id, 'thinking', { clearDetail: true, clearDraft: true });
        if (seatEv) events.push(seatEv);
        syncSeatsToRow(row);
        db.updateMeeting(row);

        const turn: ActiveTurn = {
          id: nextTurnId++,
          meetingId,
          seat,
          kind: 'open',
          cancelled: false,
          cancel: () => {},
        };
        registerActiveTurn(turn);

        dispatchSpec = {
          turn,
          prompt,
          cwd: row.config.cwd,
          timeoutMs: row.config.turnTimeoutMs,
          events,
        };
      });
    });

    if (!dispatchSpec) return;
    const { turn, prompt, cwd, timeoutMs, events } = dispatchSpec;
    emitAll(events);

    const handle = deps.runner.run(turn.seat, prompt, {
      ...participantRunOpts(meetingId, cwd),
      timeoutMs,
      onUpdate: (u) => handleStreamUpdate(turn, u),
    });
    turn.cancel = handle.cancel;
    if (turn.cancelled) handle.cancel();

    void handle.done.then((res) => {
      if (closed) return;
      scheduleWork(() => onOpenTurnDone(turn, res));
    });
  }

  function onOpenTurnDone(
    turn: ActiveTurn,
    res: { ok: boolean; text: string; error?: string },
  ): void {
    if (closed) return;

    const events: MeetingEvent[] = [];
    const queuedTests: QueuedTest[] = [];
    let shouldDispatchNext = false;
    let startWrap = false;
    let summaryToStart: SummaryLaunchSpec | undefined;

    runSerialized(() => {
      unregisterActiveTurn(turn);

      db.withTx(() => {
        const row = db.getMeeting(turn.meetingId);
        if (!row) return;

        const ts = now();

        if (
          turn.cancelled ||
          row.state === 'ended' ||
          row.state === 'wrapping' ||
          row.state === 'wrapped' ||
          row.state === 'drafting' ||
          row.state === 'signoff' ||
          row.state === 'finalized' ||
          row.state === 'limit' ||
          row.counted >= row.limit
        ) {
          if (!hasActiveTurnForSeat(row.id, turn.seat.id)) {
            const seatEv = setSeatStatus(row, turn.seat.id, 'done', { clearDetail: true, clearDraft: true });
            if (seatEv) events.push(seatEv);
          }
          const note = db.appendMessage(row.id, {
            from: turn.seat.id,
            kind: 'note',
            text: res.text || res.error || '(cancelled)',
            ts,
            round: row.round,
            counted: false,
            meta: { late: true },
          });
          events.push({ type: 'message', meetingId: row.id, message: note });
          row.updatedAt = ts;
          syncSeatsToRow(row);
          db.updateMeeting(row);
          return;
        }

        if (!res.ok) {
          const timedOut = isTimeoutError(res.error);
          const seatEv = setSeatStatus(row, turn.seat.id, timedOut ? 'timeout' : 'error', {
            detail: res.error,
            clearDraft: true,
          });
          if (seatEv) events.push(seatEv);

          const note = db.appendMessage(row.id, {
            from: turn.seat.id,
            kind: 'note',
            text: res.text || res.error || 'turn failed',
            ts,
            round: row.round,
            counted: false,
            meta: timedOut ? { failed: true, timeout: true, error: res.error } : { failed: true, error: res.error },
          });
          events.push({ type: 'message', meetingId: row.id, message: note });

          row.consecutiveFailures += 1;
          let digestReason: Digest['reason'] | undefined;
          if (row.consecutiveFailures >= CONSECUTIVE_FAIL_LIMIT && row.state === 'open') {
            row.state = 'on_hold';
            row.holdReason = 'errors';
            digestReason = 'error';
            events.push(makeStateEvent(row));
          }

          const post = applyPostCommitRules(row, events, {
            extraDigestReason: digestReason,
            allowLimitTransition: true,
            allowCheckpoint: false,
          });
          summaryToStart = post.startSummary;
          startWrap = post.startWrap === true;

          if (row.state === 'open' && row.counted < row.limit) {
            shouldDispatchNext = true;
          }
          row.updatedAt = ts;
          syncSeatsToRow(row);
          db.updateMeeting(row);
          return;
        }

        // Successful participant turn
        row.consecutiveFailures = 0;
        const seatEv = setSeatStatus(row, turn.seat.id, 'done', { clearDetail: true, clearDraft: true });
        if (seatEv) events.push(seatEv);

        const reply = splitReady(res.text);
        const turnTrim = softTrim(reply.text, SAFETY_WORD_LIMIT);
        const meta: Record<string, unknown> = {};
        if (turnTrim.trimmed) Object.assign(meta, { trimmed: true, fullText: reply.text });
        if (reply.ready && advocate(row) !== turn.seat.id) meta.ready = true;
        appendMessageAndCollect(
          row,
          {
            from: turn.seat.id,
            kind: 'message',
            text: turnTrim.text,
            ts,
            round: row.round,
            counted: true,
            to: leadingMention(reply.text, row.config.participants),
            ...(Object.keys(meta).length > 0 ? { meta } : {}),
          },
          events,
          queuedTests,
          reply.text,
        );
        row.lastSpeakerId = turn.seat.id;

        const post = applyPostCommitRules(row, events, {
          allowLimitTransition: true,
          allowCheckpoint: row.state === 'open',
          checkReady: true,
          extraPendingTests: queuedTests.length,
        });
        summaryToStart = post.startSummary;
        startWrap = post.startWrap === true;

        if (row.state === 'open' && row.counted < row.limit) {
          shouldDispatchNext = true;
        }

        row.updatedAt = ts;
        syncSeatsToRow(row);
        db.updateMeeting(row);
      });

      if (queuedTests.length > 0) testQueue.push(...queuedTests);
    });

    emitAll(events);
    if (summaryToStart) launchSummary(turn.meetingId, summaryToStart);
    if (queuedTests.length > 0) tryDispatchTests();
    if (startWrap) dispatchWrapRound(turn.meetingId);
    if (shouldDispatchNext) dispatchOpenTurn(turn.meetingId);
  }

  function dispatchBlindRound(meetingId: string): void {
    if (closed) return;

    const specs: Array<{ turn: ActiveTurn; prompt: string }> = [];
    const events: MeetingEvent[] = [];
    let cwd = '';
    let timeoutMs = 180_000;

    runSerialized(() => {
      db.withTx(() => {
        const fresh = db.getMeeting(meetingId);
        if (!fresh || fresh.state !== 'blind') return;
        cwd = fresh.config.cwd;
        timeoutMs = fresh.config.turnTimeoutMs;

        const batch: BlindBatch = {
          total: fresh.config.participants.length,
          results: new Map(),
        };
        blindBatches.set(meetingId, batch);

        for (const seat of fresh.config.participants) {
          const seatEv = setSeatStatus(fresh, seat.id, 'thinking', { clearDetail: true, clearDraft: true });
          if (seatEv) events.push(seatEv);
          const turn: ActiveTurn = {
            id: nextTurnId++,
            meetingId,
            seat,
            kind: 'blind',
            cancelled: false,
            cancel: () => {},
          };
          registerActiveTurn(turn);
          specs.push({ turn, prompt: deps.prompts.blind(fresh.config, seat) + participantAddendum(fresh, seat, db.getMessages(fresh.id)) });
        }
        fresh.updatedAt = now();
        syncSeatsToRow(fresh);
        db.updateMeeting(fresh);
      });
    });

    const batch = blindBatches.get(meetingId);
    if (!batch || specs.length === 0) return;

    emitAll(events);

    for (const { turn, prompt } of specs) {
      const handle = deps.runner.run(turn.seat, prompt, {
        ...participantRunOpts(meetingId, cwd),
        timeoutMs,
        onUpdate: (u) => handleStreamUpdate(turn, u),
      });
      turn.cancel = handle.cancel;
      if (turn.cancelled) handle.cancel();

      void handle.done.then((res) => {
        if (closed) return;
        scheduleWork(() => onBlindTurnDone(turn, batch, res));
      });
    }
  }

  function onBlindTurnDone(
    turn: ActiveTurn,
    batch: BlindBatch,
    res: { ok: boolean; text: string; error?: string },
  ): void {
    if (closed) return;

    const finalEvents: MeetingEvent[] = [];
    const queuedTests: QueuedTest[] = [];
    let shouldDispatchOpen = false;
    let startWrap = false;
    let summaryToStart: SummaryLaunchSpec | undefined;

    runSerialized(() => {
      unregisterActiveTurn(turn);

      if (turn.cancelled) {
        db.withTx(() => {
          const row = db.getMeeting(turn.meetingId);
          if (!row) return;
          const ts = now();
          if (!hasActiveTurnForSeat(row.id, turn.seat.id)) {
            const seatEv = setSeatStatus(row, turn.seat.id, 'done', { clearDetail: true, clearDraft: true });
            if (seatEv) finalEvents.push(seatEv);
          }
          const note = db.appendMessage(row.id, {
            from: turn.seat.id,
            kind: 'note',
            text: res.text || res.error || '(cancelled)',
            ts,
            round: row.round,
            counted: false,
            meta: { late: true },
          });
          finalEvents.push({ type: 'message', meetingId: row.id, message: note });
          row.updatedAt = ts;
          syncSeatsToRow(row);
          db.updateMeeting(row);
        });
        return;
      }

      batch.results.set(turn.seat.id, res);

      let shouldFinalizeBatch = false;
      db.withTx(() => {
        const row = db.getMeeting(turn.meetingId);
        if (!row || row.state !== 'blind') return;
        const timedOut = !res.ok && isTimeoutError(res.error);
        const seatEv = setSeatStatus(
          row,
          turn.seat.id,
          res.ok ? 'done' : timedOut ? 'timeout' : 'error',
          {
            detail: !res.ok ? res.error : undefined,
            clearDetail: res.ok,
            clearDraft: true,
          },
        );
        if (seatEv) finalEvents.push(seatEv);
        row.updatedAt = now();
        syncSeatsToRow(row);
        db.updateMeeting(row);
        if (batch.results.size === batch.total) {
          shouldFinalizeBatch = true;
        }
      });

      if (!shouldFinalizeBatch) return;

      blindBatches.delete(turn.meetingId);

      db.withTx(() => {
        const row = db.getMeeting(turn.meetingId);
        if (!row || row.state !== 'blind') return;
        const ts = now();

        let maxBlindSeq = row.blindEndSeq;
        for (const seat of row.config.participants) {
          const reply = batch.results.get(seat.id);
          if (!reply || !reply.ok) {
            row.consecutiveFailures += 1;
            const timedOut = isTimeoutError(reply?.error);
            const note = db.appendMessage(row.id, {
              from: seat.id,
              kind: 'note',
              text: reply?.text || reply?.error || 'blind turn failed',
              ts,
              round: row.round,
              counted: false,
              meta: timedOut
                ? { failed: true, timeout: true, error: reply?.error }
                : { failed: true, error: reply?.error },
            });
            finalEvents.push({ type: 'message', meetingId: row.id, message: note });
            maxBlindSeq = Math.max(maxBlindSeq, note.seq);
            continue;
          }

          row.consecutiveFailures = 0;
          if (row.counted >= row.limit) {
            const overNote = db.appendMessage(row.id, {
              from: seat.id,
              kind: 'note',
              text: reply.text,
              ts,
              round: row.round,
              counted: false,
              meta: { overLimit: true },
            });
            finalEvents.push({ type: 'message', meetingId: row.id, message: overNote });
            maxBlindSeq = Math.max(maxBlindSeq, overNote.seq);
            continue;
          }

          const body = splitReady(reply.text);
          const blindTrim = softTrim(body.text, SAFETY_WORD_LIMIT);
          const meta: Record<string, unknown> = {};
          if (blindTrim.trimmed) Object.assign(meta, { trimmed: true, fullText: body.text });
          if (body.ready && advocate({ ...row, counted: 0 }) !== seat.id) meta.ready = true;
          const saved = appendMessageAndCollect(
            row,
            {
              from: seat.id,
              kind: 'message',
              text: blindTrim.text,
              ts,
              round: row.round,
              counted: true,
              ...(Object.keys(meta).length > 0 ? { meta } : {}),
            },
            finalEvents,
            queuedTests,
            body.text,
          );
          maxBlindSeq = Math.max(maxBlindSeq, saved.seq);
        }

        row.blindEndSeq = maxBlindSeq;
        row.state = 'open';
        finalEvents.push(makeStateEvent(row));

        let extraDigestReason: Digest['reason'] | undefined;
        if (row.consecutiveFailures >= CONSECUTIVE_FAIL_LIMIT) {
          row.state = 'on_hold';
          row.holdReason = 'errors';
          extraDigestReason = 'error';
          finalEvents.push(makeStateEvent(row));
        }

        const post = applyPostCommitRules(row, finalEvents, {
          extraDigestReason,
          allowLimitTransition: true,
          allowCheckpoint: row.state === 'open',
          checkReady: true,
          extraPendingTests: queuedTests.length,
        });
        summaryToStart = post.startSummary;
        startWrap = post.startWrap === true;

        if (row.state === 'open' && row.counted < row.limit) {
          shouldDispatchOpen = true;
        }

        row.updatedAt = ts;
        syncSeatsToRow(row);
        db.updateMeeting(row);
      });

      if (queuedTests.length > 0) testQueue.push(...queuedTests);
    });

    emitAll(finalEvents);
    if (summaryToStart) launchSummary(turn.meetingId, summaryToStart);
    if (queuedTests.length > 0) tryDispatchTests();
    if (startWrap) dispatchWrapRound(turn.meetingId);
    if (shouldDispatchOpen) dispatchOpenTurn(turn.meetingId);
  }

  function dispatchWrapRound(meetingId: string, onlyMissing = false): void {
    if (closed) return;

    const specs: Array<{ turn: ActiveTurn; prompt: string }> = [];
    const events: MeetingEvent[] = [];
    let cwd = '';
    let timeoutMs = 180_000;

    runSerialized(() => {
      db.withTx(() => {
        const fresh = db.getMeeting(meetingId);
        if (!fresh || fresh.state !== 'wrapping') return;
        cwd = fresh.config.cwd;
        timeoutMs = fresh.config.turnTimeoutMs;

        const existing = db.getMessages(meetingId);
        const seats = onlyMissing
          ? fresh.config.participants.filter((p) => !existing.some((m) => m.kind === 'final' && m.from === p.id))
          : fresh.config.participants;
        const batch: WrapBatch = {
          total: seats.length,
          results: new Map(),
        };
        wrapBatches.set(meetingId, batch);

        const recent = db.getRecentMessages(meetingId, RECENT_LIMIT);
        for (const seat of seats) {
          const seatEv = setSeatStatus(fresh, seat.id, 'thinking', { clearDetail: true, clearDraft: true });
          if (seatEv) events.push(seatEv);
          const turn: ActiveTurn = {
            id: nextTurnId++,
            meetingId,
            seat,
            kind: 'wrap',
            cancelled: false,
            cancel: () => {},
          };
          registerActiveTurn(turn);
          specs.push({
            turn,
            prompt: deps.prompts.final(fresh.config, seat, { summary: fresh.summary, recent }) + participantAddendum(fresh, seat, db.getMessages(fresh.id)),
          });
        }
        fresh.updatedAt = now();
        syncSeatsToRow(fresh);
        db.updateMeeting(fresh);
      });
    });

    const batch = wrapBatches.get(meetingId);
    if (!batch || specs.length === 0) return;

    emitAll(events);

    for (const { turn, prompt } of specs) {
      const handle = deps.runner.run(turn.seat, prompt, {
        ...participantRunOpts(meetingId, cwd),
        timeoutMs,
        onUpdate: (u) => handleStreamUpdate(turn, u),
      });
      turn.cancel = handle.cancel;
      if (turn.cancelled) handle.cancel();

      void handle.done.then((res) => {
        if (closed) return;
        scheduleWork(() => onWrapTurnDone(turn, batch, res));
      });
    }
  }

  function onWrapTurnDone(
    turn: ActiveTurn,
    batch: WrapBatch,
    res: { ok: boolean; text: string; error?: string },
  ): void {
    if (closed) return;

    const finalEvents: MeetingEvent[] = [];

    runSerialized(() => {
      unregisterActiveTurn(turn);

      if (turn.cancelled) {
        db.withTx(() => {
          const row = db.getMeeting(turn.meetingId);
          if (!row) return;
          const ts = now();
          if (!hasActiveTurnForSeat(row.id, turn.seat.id)) {
            const seatEv = setSeatStatus(row, turn.seat.id, 'done', { clearDetail: true, clearDraft: true });
            if (seatEv) finalEvents.push(seatEv);
          }
          const note = db.appendMessage(row.id, {
            from: turn.seat.id,
            kind: 'note',
            text: res.text || res.error || '(cancelled)',
            ts,
            round: row.round,
            counted: false,
            meta: { late: true },
          });
          finalEvents.push({ type: 'message', meetingId: row.id, message: note });
          row.updatedAt = ts;
          syncSeatsToRow(row);
          db.updateMeeting(row);
        });
        return;
      }

      batch.results.set(turn.seat.id, res);

      let shouldFinalizeWrap = false;
      db.withTx(() => {
        const row = db.getMeeting(turn.meetingId);
        if (!row || row.state !== 'wrapping') return;
        const timedOut = !res.ok && isTimeoutError(res.error);
        const seatEv = setSeatStatus(
          row,
          turn.seat.id,
          res.ok ? 'done' : timedOut ? 'timeout' : 'error',
          {
            detail: !res.ok ? res.error : undefined,
            clearDetail: res.ok,
            clearDraft: true,
          },
        );
        if (seatEv) finalEvents.push(seatEv);
        row.updatedAt = now();
        syncSeatsToRow(row);
        db.updateMeeting(row);
        if (batch.results.size === batch.total) {
          shouldFinalizeWrap = true;
        }
      });

      if (!shouldFinalizeWrap) return;

      wrapBatches.delete(turn.meetingId);

      db.withTx(() => {
        const row = db.getMeeting(turn.meetingId);
        if (!row || row.state !== 'wrapping') return;
        const ts = now();

        for (const seat of row.config.participants) {
          const reply = batch.results.get(seat.id);
          if (!reply && batch.total < row.config.participants.length) continue;
          if (!reply || !reply.ok) {
            const timedOut = isTimeoutError(reply?.error);
            const note = db.appendMessage(row.id, {
              from: seat.id,
              kind: 'note',
              text: reply?.text || reply?.error || 'final position failed',
              ts,
              round: row.round,
              counted: false,
              meta: timedOut
                ? { failed: true, timeout: true, error: reply?.error }
                : { failed: true, error: reply?.error },
            });
            finalEvents.push({ type: 'message', meetingId: row.id, message: note });
            continue;
          }
          const msg = db.appendMessage(row.id, {
            from: seat.id,
            kind: 'final',
            text: reply.text,
            ts,
            round: row.round,
            counted: false,
          });
          finalEvents.push({ type: 'message', meetingId: row.id, message: msg });
        }

        wrapFinalsDone.add(row.id);
        finishWrapIfReady(row, finalEvents, ts);

        row.updatedAt = ts;
        syncSeatsToRow(row);
        db.updateMeeting(row);
      });
    });

    emitAll(finalEvents);
  }

  function dispatchSignoffRound(meetingId: string, version: number, planText: string, onlyMissing = false): void {
    if (closed) return;

    const specs: Array<{ turn: ActiveTurn; prompt: string }> = [];
    const events: MeetingEvent[] = [];
    let cwd = '';
    let timeoutMs = 180_000;

    runSerialized(() => {
      db.withTx(() => {
        const fresh = db.getMeeting(meetingId);
        if (!fresh || fresh.state !== 'signoff') return;
        const messages = db.getMessages(meetingId);
        if (getLatestPlanVersion(messages) !== version) return;

        cwd = fresh.config.cwd;
        timeoutMs = fresh.config.turnTimeoutMs;

        const recent = db.getRecentMessages(meetingId, RECENT_LIMIT);
        const seats = onlyMissing
          ? fresh.config.participants.filter(
              (p) => !messages.some((m) => m.kind === 'vote' && m.from === p.id && m.meta?.version === version),
            )
          : fresh.config.participants;
        for (const seat of seats) {
          const seatEv = setSeatStatus(fresh, seat.id, 'thinking', { clearDetail: true, clearDraft: true });
          if (seatEv) events.push(seatEv);
          const turn: ActiveTurn = {
            id: nextTurnId++,
            meetingId,
            seat,
            kind: 'signoff',
            planVersion: version,
            cancelled: false,
            cancel: () => {},
          };
          registerActiveTurn(turn);
          specs.push({
            turn,
            prompt: deps.prompts.signoff(fresh.config, seat, {
              plan: planText,
              version,
              summary: fresh.summary,
              recent,
            }) + factContext(db.getMessages(fresh.id)),
          });
        }
        fresh.updatedAt = now();
        syncSeatsToRow(fresh);
        db.updateMeeting(fresh);
      });
    });

    if (specs.length === 0) return;

    emitAll(events);

    for (const { turn, prompt } of specs) {
      const handle = deps.runner.run(turn.seat, prompt, {
        ...participantRunOpts(meetingId, cwd),
        timeoutMs,
        onUpdate: (u) => handleStreamUpdate(turn, u),
      });
      turn.cancel = handle.cancel;
      if (turn.cancelled) handle.cancel();

      void handle.done.then((res) => {
        if (closed) return;
        scheduleWork(() => onSignoffTurnDone(turn, res));
      });
    }
  }

  function onSignoffTurnDone(
    turn: ActiveTurn,
    res: { ok: boolean; text: string; error?: string },
  ): void {
    if (closed) return;

    const events: MeetingEvent[] = [];

    runSerialized(() => {
      unregisterActiveTurn(turn);

      db.withTx(() => {
        const row = db.getMeeting(turn.meetingId);
        if (!row) return;
        const ts = now();
        const messages = db.getMessages(row.id);
        const currentVersion = getLatestPlanVersion(messages);

        if (turn.cancelled || row.state !== 'signoff' || turn.planVersion !== currentVersion) {
          if (!hasActiveTurnForSeat(row.id, turn.seat.id)) {
            const seatEv = setSeatStatus(row, turn.seat.id, 'done', { clearDetail: true, clearDraft: true });
            if (seatEv) events.push(seatEv);
          }
          const note = db.appendMessage(row.id, {
            from: turn.seat.id,
            kind: 'note',
            text: res.text || res.error || '(cancelled)',
            ts,
            round: row.round,
            counted: false,
            meta: { late: true, version: turn.planVersion },
          });
          events.push({ type: 'message', meetingId: row.id, message: note });
          row.updatedAt = ts;
          syncSeatsToRow(row);
          db.updateMeeting(row);
          return;
        }

        let vote: 'agree' | 'object' | 'none';
        let note: string;
        let replyText: string;
        let meta: Record<string, unknown>;
        let seatState: SeatState;
        let seatDetail: string | undefined;

        if (!res.ok) {
          const timedOut = isTimeoutError(res.error);
          seatState = timedOut ? 'timeout' : 'error';
          seatDetail = res.error;
          vote = 'none';   // a failed vote turn is not an objection
          note = timedOut ? 'no vote (timeout)' : `no vote (${res.error || 'turn failed'})`;
          replyText = res.text || note;
          meta = timedOut
            ? { vote, version: currentVersion, note, timeout: true }
            : { vote, version: currentVersion, note, failed: true };
        } else {
          const parsed = parseVoteReply(res.text);
          seatState = 'done';
          vote = parsed.vote;
          note = parsed.note;
          replyText = res.text;
          meta = { vote, version: currentVersion, note };
        }

        const seatEv = setSeatStatus(row, turn.seat.id, seatState, {
          detail: seatDetail,
          clearDetail: res.ok,
          clearDraft: true,
        });
        if (seatEv) events.push(seatEv);

        const voteMsg = db.appendMessage(row.id, {
          from: turn.seat.id,
          kind: 'vote',
          text: replyText,
          ts,
          round: row.round,
          counted: false,
          meta,
        });
        events.push({ type: 'message', meetingId: row.id, message: voteMsg });

        const allMessages = db.getMessages(row.id);
        const planState = extractPlanState(allMessages, row.state);
        if (planState) {
          const votesBySeat = new Map<string, { vote: 'agree' | 'object' | 'none'; note: string }>();
          for (const v of planState.votes) {
            votesBySeat.set(v.seat, v);
          }
          const allVoted = row.config.participants.every((p) => votesBySeat.has(p.id));
          if (allVoted) {
            const objections = row.config.participants
              .filter((p) => votesBySeat.get(p.id)?.vote === 'object')
              .map((p) => ({ seat: p.id, note: votesBySeat.get(p.id)!.note }));
            const maxRevisions = row.config.maxRevisions ?? DEFAULT_MAX_REVISIONS;
            if (objections.length > 0 && planState.version < maxRevisions) {
              startDrafting(row, events, ts, { objections, previous: planState.text });
            } else {
              row.state = 'finalized';
              row.holdReason = undefined;
              events.push(makeStateEvent(row));
              insertAndRecordDigest(row, 'signoff', events, ts);
            }
          }
        }

        row.updatedAt = ts;
        syncSeatsToRow(row);
        db.updateMeeting(row);
      });
    });

    emitAll(events);
  }

  function postDraftOverdue(row: MeetingRow, events: MeetingEvent[], ts: number, text: string, failed: boolean): void {
    const version = row.draft?.version;
    if (db.getMessages(row.id).some((m) => m.meta?.draftOverdue === version)) return;
    const note = db.appendMessage(row.id, {
      from: 'system',
      kind: 'note',
      text,
      ts,
      round: row.round,
      counted: false,
      meta: { draftOverdue: version, ...(failed ? { failed: true } : {}) },
    });
    events.push({ type: 'message', meetingId: row.id, message: note });
    insertAndRecordDigest(row, 'hold', events, ts);
  }

  function onDraftDeadline(meetingId: string): void {
    if (closed) return;
    const events: MeetingEvent[] = [];
    let rearmAt: number | undefined;
    let launch: { turn: ActiveTurn; prompt: string; cfg: MeetingConfig } | undefined;

    runSerialized(() => {
      db.withTx(() => {
        const row = db.getMeeting(meetingId);
        if (!row || row.state !== 'drafting' || !row.draft) return;
        const ts = now();
        if (ts < row.draft.deadline) {
          rearmAt = row.draft.deadline;
          return;
        }
        const drafter = row.config.fallbackDrafter;
        if (!drafter) {
          postDraftOverdue(row, events, ts, 'draft overdue: waiting for the host to propose the document', false);
          row.updatedAt = ts;
          db.updateMeeting(row);
          return;
        }
        if ([...(activeTurns.get(meetingId) ?? [])].some((t) => t.kind === 'draft' && !t.cancelled)) return;

        const seatEv = setSeatStatus(row, drafter.id, 'thinking', { clearDetail: true, clearDraft: true });
        if (seatEv) events.push(seatEv);
        const turn: ActiveTurn = {
          id: nextTurnId++,
          meetingId,
          seat: drafter,
          kind: 'draft',
          planVersion: row.draft.version,
          cancelled: false,
          cancel: () => {},
        };
        registerActiveTurn(turn);
        launch = {
          turn,
          prompt: deps.prompts.draft(row.config, drafter, { request: row.draft, summary: row.summary }),
          cfg: row.config,
        };
        row.updatedAt = ts;
        syncSeatsToRow(row);
        db.updateMeeting(row);
      });
    });

    emitAll(events);
    if (rearmAt !== undefined) armDraftTimer(meetingId, rearmAt);
    if (!launch) return;

    const { turn, prompt, cfg } = launch;
    const handle = deps.runner.run(turn.seat, prompt, {
      ...participantRunOpts(meetingId, cfg.cwd),
      role: 'drafter',
      timeoutMs: cfg.turnTimeoutMs,
      onUpdate: (u) => handleStreamUpdate(turn, u),
    });
    turn.cancel = handle.cancel;
    if (turn.cancelled) handle.cancel();

    void handle.done.then((res) => {
      if (closed) return;
      scheduleWork(() => onDraftTurnDone(turn, res));
    });
  }

  function onDraftTurnDone(turn: ActiveTurn, res: { ok: boolean; text: string; error?: string }): void {
    if (closed) return;
    const events: MeetingEvent[] = [];
    let proposal: { version: number; text: string } | undefined;

    runSerialized(() => {
      unregisterActiveTurn(turn);
      db.withTx(() => {
        const row = db.getMeeting(turn.meetingId);
        if (!row) return;
        const ts = now();
        const seatEv = setSeatStatus(row, turn.seat.id, res.ok ? 'done' : 'error', {
          detail: res.ok ? undefined : res.error,
          clearDetail: res.ok,
          clearDraft: true,
        });
        if (seatEv) events.push(seatEv);

        const current = turn.cancelled || row.state !== 'drafting' || row.draft?.version !== turn.planVersion;
        const text = res.text.trim();
        const tooLong = text.length > MAX_PLAN_CHARS;
        if (current || !res.ok || !text || tooLong) {
          const note = db.appendMessage(row.id, {
            from: turn.seat.id,
            kind: 'note',
            text: res.text || res.error || (current ? '(cancelled)' : 'draft failed'),
            ts,
            round: row.round,
            counted: false,
            meta: current ? { late: true } : { failed: true, draft: true, error: tooLong ? `draft is ${text.length} characters (max ${MAX_PLAN_CHARS})` : res.error },
          });
          events.push({ type: 'message', meetingId: row.id, message: note });
          if (!current) postDraftOverdue(row, events, ts, 'draft overdue: the fallback drafter failed', true);
        } else {
          proposal = { version: applyProposal(row, text, turn.seat.id, ts, events), text };
        }
        row.updatedAt = ts;
        syncSeatsToRow(row);
        db.updateMeeting(row);
      });
    });

    emitAll(events);
    if (proposal) dispatchSignoffRound(turn.meetingId, proposal.version, proposal.text);
  }

  /** Shared by the host `propose` command and the fallback drafter. */
  function applyProposal(row: MeetingRow, text: string, author: string, ts: number, events: MeetingEvent[]): number {
    row.held = undefined;
    cancelMeetingTurns(row.id, ['open', 'wrap', 'signoff', 'draft']);
    wrapBatches.delete(row.id);
    wrapFinalsDone.delete(row.id);
    clearDraftTimer(row.id);
    const inFlightSum = activeSummaries.get(row.id);
    if (inFlightSum) {
      inFlightSum.pendingWrap = false;
      inFlightSum.pendingDigestReason = undefined;
    }

    const version = getLatestPlanVersion(db.getMessages(row.id)) + 1;
    const planMsg = db.appendMessage(row.id, {
      from: author,
      kind: 'plan',
      text,
      ts,
      round: row.round,
      counted: false,
      meta: { version, author },
    });
    events.push({ type: 'message', meetingId: row.id, message: planMsg });

    row.draft = undefined;
    row.state = 'signoff';
    row.holdReason = undefined;
    events.push(makeStateEvent(row));
    return version;
  }

  function recoverOnStart(): void {
    const resumes: Array<() => void> = [];
    for (const { id } of db.listMeetings()) {
      const events: MeetingEvent[] = [];
      runSerialized(() => {
        db.withTx(() => {
          const row = db.getMeeting(id);
          if (!row || isTerminal(row.state) || row.state === 'setup') return;
          const ts = now();
          const messages = db.getMessages(id);
          const settled = new Set<number>();
          for (const m of messages) {
            if ((m.kind === 'test.result' || m.kind === 'note') && typeof m.meta?.requestSeq === 'number') {
              settled.add(m.meta.requestSeq);
            }
          }
          for (const m of messages) {
            if (m.kind !== 'test.request' || settled.has(m.seq)) continue;
            const note = db.appendMessage(id, {
              from: 'system',
              kind: 'note',
              text: 'test lost on restart',
              ts,
              round: row.round,
              counted: false,
              meta: { requestSeq: m.seq, request: m.text, lost: true },
            });
            events.push({ type: 'message', meetingId: id, message: note });
          }

          if (row.state === 'wrapping') {
            const missing = row.config.participants.some((p) => !messages.some((m) => m.kind === 'final' && m.from === p.id));
            if (missing) {
              resumes.push(() => dispatchWrapRound(id, true));
            } else {
              wrapFinalsDone.add(id);
              finishWrapIfReady(row, events, ts);
            }
          } else if (row.state === 'signoff') {
            const version = getLatestPlanVersion(messages);
            const plan = messages.find((m) => m.kind === 'plan' && m.meta?.version === version);
            if (plan) resumes.push(() => dispatchSignoffRound(id, version, plan.text, true));
          } else if (row.state === 'drafting' && row.draft) {
            armDraftTimer(id, row.draft.deadline);
          }
          row.updatedAt = ts;
          db.updateMeeting(row);
        });
      });
      emitAll(events);
    }
    for (const resume of resumes) resume();
  }

  /** Stops the phase's agent turns for a manual hold; replies already in are kept, the rest are cancelled. */
  function pausePhase(row: MeetingRow, from: HeldInfo['from'], events: MeetingEvent[], ts: number): void {
    if (from === 'blind') {
      cancelMeetingTurns(row.id, ['blind']);
      const batch = blindBatches.get(row.id);
      blindBatches.delete(row.id);
      for (const [seatId, res] of batch?.results ?? []) {
        if (!res.ok || !res.text) continue;
        const note = db.appendMessage(row.id, {
          from: seatId, kind: 'note', text: res.text, ts, round: row.round, counted: false, meta: { late: true, held: 'blind' },
        });
        events.push({ type: 'message', meetingId: row.id, message: note });
      }
    } else if (from === 'wrapping') {
      cancelMeetingTurns(row.id, ['wrap']);
      const batch = wrapBatches.get(row.id);
      wrapBatches.delete(row.id);
      const existing = db.getMessages(row.id);
      for (const [seatId, res] of batch?.results ?? []) {
        if (!res.ok || existing.some((m) => m.kind === 'final' && m.from === seatId)) continue;
        const msg = db.appendMessage(row.id, {
          from: seatId, kind: 'final', text: res.text, ts, round: row.round, counted: false,
        });
        events.push({ type: 'message', meetingId: row.id, message: msg });
      }
      // A summary started by beginWrap must not launch the wrap round while held.
      const inFlightSum = activeSummaries.get(row.id);
      if (inFlightSum) inFlightSum.pendingWrap = false;
    } else if (from === 'signoff') {
      cancelMeetingTurns(row.id, ['signoff']);
    } else {
      cancelMeetingTurns(row.id, ['draft']);
      clearDraftTimer(row.id);
    }
  }

  function cancelEverythingForMeeting(meetingId: string): void {
    cancelMeetingTurns(meetingId, ['blind', 'open', 'wrap', 'signoff', 'draft']);
    blindBatches.delete(meetingId);
    wrapBatches.delete(meetingId);
    wrapFinalsDone.delete(meetingId);
    clearDraftTimer(meetingId);

    for (const [cwd, test] of activeTestsByCwd) {
      if (test.meetingId === meetingId && !test.cancelled) {
        test.cancelled = true;
        test.cancel();
        activeTestsByCwd.delete(cwd);
        busyTesters.delete(`${meetingId}:${test.tester.id}`);
      }
    }
    for (let i = testQueue.length - 1; i >= 0; i -= 1) {
      if (testQueue[i].meetingId === meetingId) {
        testQueue.splice(i, 1);
      }
    }
    const summary = activeSummaries.get(meetingId);
    if (summary && !summary.cancelled) {
      summary.cancelled = true;
      summary.cancel();
      activeSummaries.delete(meetingId);
    }
  }

  const engine: MeetingEngine = {
    create(cfg: MeetingConfig): MeetingSnapshot {
      if (!cfg.participants || cfg.participants.length === 0) {
        throw new Error('meeting requires at least one participant');
      }
      return runSerialized(() => {
        const ts = now();
        const normalizedCfg: MeetingConfig = {
          ...cfg,
          agenda: truncateUtf8(cfg.agenda, AGENDA_MAX_BYTES),
          evidence: truncateUtf8(cfg.evidence, EVIDENCE_MAX_BYTES),
          participants: cfg.participants.map((p) => ({ ...p })),
          testers: (cfg.testers ?? []).map((t) => ({ ...t })),
          rounds: cfg.rounds?.length ? [...cfg.rounds] : [60, 120],
          checkpointEvery: cfg.checkpointEvery > 0 ? cfg.checkpointEvery : 20,
          turnTimeoutMs: cfg.turnTimeoutMs > 0 ? cfg.turnTimeoutMs : 180_000,
          testTimeoutMs: cfg.testTimeoutMs > 0 ? cfg.testTimeoutMs : 600_000,
        };
        const seats = buildInitialSeats(normalizedCfg, ts);
        const row: MeetingRow = {
          id: normalizedCfg.id,
          title: normalizedCfg.title,
          config: normalizedCfg,
          state: 'setup',
          round: 1,
          counted: 0,
          limit: normalizedCfg.rounds[0],
          summary: '',
          blindEndSeq: 0,
          lastSummarizedSeq: 0,
          summaryAttemptedSeq: 0,
          lastCheckpointBucket: 0,
          lastDigestSeq: 0,
          rrIndex: 0,
          testerRrIndex: 0,
          consecutiveFailures: 0,
          pendingHost: [],
          seats,
          createdAt: ts,
          updatedAt: ts,
        };

        db.withTx(() => {
          db.insertMeeting(row);
        });
        mirrorFacts(row, []);
        liveSeats.set(row.id, seats.map((s) => ({ ...s })));
        return snapshotFromRow(row, [], 0);
      });
    },

    command(meetingId: string, clientId: string, cmd: MeetingCommand): CommandResult {
      let result: CommandResult = { ok: false, state: 'ended', error: 'unknown error' };
      const events: MeetingEvent[] = [];
      let postAction: 'none' | 'startBlind' | 'dispatchOpen' | 'startWrap' | 'startSignoff' | 'resumeWrap' | 'resumeSignoff' | 'tryTests' = 'none';
      let signoffSpec: { version: number; text: string } | undefined;
      let summaryToStart: SummaryLaunchSpec | undefined;

      runSerialized(() => {
        db.withTx(() => {
          const row = db.getMeeting(meetingId);
          if (!row) {
            result = { ok: false, state: 'ended', error: `unknown meeting: ${meetingId}` };
            return;
          }

          const cached = db.getCommandResult(meetingId, clientId);
          if (cached) {
            result = cached;
            return;
          }

          const ts = now();
          const illegal = (reason?: string): CommandResult => ({
            ok: false,
            state: row.state,
            error: reason ?? `illegal: ${cmd.type} in ${row.state}`,
          });

          switch (cmd.type) {
            case 'fact': {
              if (isTerminal(row.state) || typeof cmd.text !== 'string' || !cmd.text.trim()) { result = illegal('fact requires text and a non-terminal meeting'); break; }
              const msg = db.appendMessage(row.id, { from: 'host', kind: 'note', text: cmd.text.trim(), ts, round: row.round, counted: false, meta: { fact: true, ...(cmd.command ? { command: String(cmd.command) } : {}), ...(Array.isArray(cmd.files) ? { files: cmd.files.map(String) } : {}) } });
              const facts = factsFromMessages(db.getMessages(row.id));
              if (row.draft) { row.draft.facts = facts; db.updateMeeting(row); }
              mirrorFacts(row, db.getMessages(row.id));
              events.push({ type: 'message', meetingId: row.id, message: msg });
              result = { ok: true, state: row.state };
              break;
            }
            case 'start': {
              if (row.state !== 'setup') {
                result = illegal();
                break;
              }
              row.state = 'blind';
              row.updatedAt = ts;
              syncSeatsToRow(row);
              db.updateMeeting(row);
              events.push(makeStateEvent(row));
              postAction = 'startBlind';
              result = { ok: true, state: row.state };
              break;
            }

            case 'hold': {
              const from = row.state;
              if (from === 'wrapping' || from === 'drafting' || from === 'signoff') {
                pausePhase(row, from, events, ts);
                row.state = 'on_hold';
                row.holdReason = cmd.reason;
                row.held = { from, at: ts };
                events.push(makeStateEvent(row));
                row.updatedAt = ts;
                syncSeatsToRow(row);
                db.updateMeeting(row);
                result = { ok: true, state: row.state };
                break;
              }
              if (from !== 'open' && from !== 'blind') {
                result = illegal();
                break;
              }
              if (from === 'blind') {
                pausePhase(row, from, events, ts);
                row.held = { from, at: ts };
              }
              row.state = 'on_hold';
              row.holdReason = cmd.reason;
              events.push(makeStateEvent(row));

              const post = applyPostCommitRules(row, events, {
                extraDigestReason: 'hold',
                allowLimitTransition: false,
                allowCheckpoint: false,
              });
              summaryToStart = post.startSummary;

              row.updatedAt = ts;
              syncSeatsToRow(row);
              db.updateMeeting(row);
              result = { ok: true, state: row.state };
              break;
            }

            case 'resume': {
              if (row.state !== 'on_hold') {
                result = illegal();
                break;
              }
              const held = row.held;
              row.held = undefined;
              if (held && held.from !== 'blind') {
                row.state = held.from;
                row.holdReason = undefined;
                row.updatedAt = ts;
                events.push(makeStateEvent(row));
                if (held.from === 'wrapping') {
                  const messages = db.getMessages(row.id);
                  const missing = row.config.participants.some(
                    (p) => !messages.some((m) => m.kind === 'final' && m.from === p.id),
                  );
                  if (missing && !wrapFinalsDone.has(row.id)) {
                    postAction = 'resumeWrap';
                  } else {
                    wrapFinalsDone.add(row.id);
                    finishWrapIfReady(row, events, ts);
                  }
                } else if (held.from === 'signoff') {
                  const messages = db.getMessages(row.id);
                  const version = getLatestPlanVersion(messages);
                  const plan = messages.find((m) => m.kind === 'plan' && m.meta?.version === version);
                  if (plan) {
                    postAction = 'resumeSignoff';
                    signoffSpec = { version, text: plan.text };
                  }
                } else if (row.draft) {
                  row.draft = { ...row.draft, deadline: row.draft.deadline + Math.max(0, ts - held.at) };
                  armDraftTimer(row.id, row.draft.deadline);
                }
                syncSeatsToRow(row);
                db.updateMeeting(row);
                result = { ok: true, state: row.state };
                break;
              }
              row.state = 'open';
              row.holdReason = undefined;
              row.consecutiveFailures = 0;
              row.updatedAt = ts;
              events.push(makeStateEvent(row));

              const post = applyPostCommitRules(row, events, { allowLimitTransition: true });
              summaryToStart = post.startSummary;
              if (post.startWrap) postAction = 'startWrap';
              else if (row.state === 'open' && getInFlightParticipantCount(row.id) === 0 && row.counted < row.limit) {
                postAction = 'dispatchOpen';
              }
              syncSeatsToRow(row);
              db.updateMeeting(row);
              result = { ok: true, state: row.state };
              break;
            }

            case 'continue': {
              // Back-compat: the budget now wraps on its own; `continue` still reopens a parked meeting.
              if (row.state !== 'limit' && !(row.state === 'on_hold' && row.counted >= row.limit)) {
                result = illegal();
                break;
              }
              if (row.held && row.held.from !== 'blind') {
                result = illegal(`illegal: continue while held during ${row.held.from} (resume instead)`);
                break;
              }
              const nextRound = row.round + 1;
              const nextLimit = cmd.limit ?? row.config.rounds[nextRound - 1] ?? row.limit * 2;
              row.round = nextRound;
              row.counted = 0;
              row.limit = nextLimit;
              row.lastCheckpointBucket = 0;
              row.holdReason = undefined;
              row.consecutiveFailures = 0;
              row.state = 'open';
              row.updatedAt = ts;
              events.push(makeStateEvent(row));
              syncSeatsToRow(row);
              db.updateMeeting(row);
              postAction = 'dispatchOpen';
              result = { ok: true, state: row.state };
              break;
            }

            case 'say': {
              if (row.state !== 'open' && row.state !== 'on_hold') {
                result = illegal();
                break;
              }

              const inFlightBefore = getInFlightParticipantCount(row.id);
              const reservedByTurns = cmd.mode === 'interrupt' ? 0 : inFlightBefore;
              if (row.counted >= row.limit || row.counted + reservedByTurns >= row.limit) {
                result = illegal(`round limit reached (${row.counted}/${row.limit})`);
                break;
              }

              if (cmd.mode === 'interrupt') {
                const set = activeTurns.get(row.id);
                if (set) {
                  for (const active of set) {
                    if (!active.cancelled && active.kind === 'open') {
                      active.cancelled = true;
                      active.cancel();
                      const seatEv = setSeatStatus(row, active.seat.id, 'done', {
                        clearDetail: true,
                        clearDraft: true,
                      });
                      if (seatEv) events.push(seatEv);
                    }
                  }
                }
              }

              const resolvedTo = resolveSeatId(row.config.participants, cmd.to) ??
                findMentionsInText(cmd.text, row.config.participants)[0]?.seatId;
              const saved = db.appendMessage(row.id, {
                from: cmd.from ?? 'host',
                kind: 'message',
                text: cmd.text,
                ts,
                round: row.round,
                counted: true,
                to: resolvedTo,
              });
              row.counted += 1;
              events.push({ type: 'message', meetingId: row.id, message: saved });

              row.pendingHost.push({
                seq: saved.seq,
                text: cmd.text,
                to: resolveSeatId(row.config.participants, cmd.to),
              });

              const post = applyPostCommitRules(row, events, {
                allowLimitTransition: true,
                allowCheckpoint: row.state === 'open',
              });
              summaryToStart = post.startSummary;

              if (post.startWrap) postAction = 'startWrap';
              else if (row.state === 'open' && getInFlightParticipantCount(row.id) === 0 && row.counted < row.limit) {
                postAction = 'dispatchOpen';
              }

              row.updatedAt = ts;
              syncSeatsToRow(row);
              db.updateMeeting(row);
              result = { ok: true, state: row.state };
              break;
            }

            case 'wrap': {
              if (row.state !== 'open' && row.state !== 'on_hold' && row.state !== 'limit') {
                result = illegal();
                break;
              }
              if (row.held && row.held.from !== 'blind') {
                result = illegal(`illegal: wrap while held during ${row.held.from} (resume instead)`);
                break;
              }
              const wrap = beginWrap(row, events);
              summaryToStart = wrap.summary;
              if (wrap.startWrap) postAction = 'startWrap';

              row.updatedAt = ts;
              syncSeatsToRow(row);
              db.updateMeeting(row);
              result = { ok: true, state: row.state };
              break;
            }

            case 'propose': {
              if (!PROPOSE_LEGAL_STATES.has(row.state)) {
                result = illegal();
                break;
              }
              if (cmd.text.length > MAX_PLAN_CHARS) {
                result = illegal(`plan is ${cmd.text.length} characters; reviewers must see all of it, so keep it under ${MAX_PLAN_CHARS}`);
                break;
              }
              const nextVersion = applyProposal(row, cmd.text, 'host', ts, events);

              row.updatedAt = ts;
              syncSeatsToRow(row);
              db.updateMeeting(row);
              postAction = 'startSignoff';
              signoffSpec = { version: nextVersion, text: cmd.text };
              result = { ok: true, state: row.state };
              break;
            }

            case 'end': {
              if (isTerminal(row.state)) {
                result = illegal();
                break;
              }
              cancelEverythingForMeeting(row.id);
              row.state = 'ended';
              row.holdReason = undefined;
              for (const s of getSeatsForRow(row)) {
                if (
                  s.state === 'queued' ||
                  s.state === 'thinking' ||
                  s.state === 'reading' ||
                  s.state === 'typing' ||
                  s.state === 'running-tests'
                ) {
                  const seatEv = setSeatStatus(row, s.id, 'done', { clearDetail: true, clearDraft: true });
                  if (seatEv) events.push(seatEv);
                }
              }
              row.updatedAt = ts;
              syncSeatsToRow(row);
              db.updateMeeting(row);
              events.push(makeStateEvent(row));
              postAction = 'tryTests';
              result = { ok: true, state: row.state };
              break;
            }
          }

          db.saveCommandResult(meetingId, clientId, result, ts);
        });
      });

      emitAll(events);
      if (summaryToStart) launchSummary(meetingId, summaryToStart);
      if (postAction === 'startBlind') dispatchBlindRound(meetingId);
      else if (postAction === 'dispatchOpen') dispatchOpenTurn(meetingId);
      else if (postAction === 'startWrap') dispatchWrapRound(meetingId);
      else if (postAction === 'startSignoff' && signoffSpec) dispatchSignoffRound(meetingId, signoffSpec.version, signoffSpec.text);
      else if (postAction === 'resumeWrap') dispatchWrapRound(meetingId, true);
      else if (postAction === 'resumeSignoff' && signoffSpec) dispatchSignoffRound(meetingId, signoffSpec.version, signoffSpec.text, true);
      else if (postAction === 'tryTests') tryDispatchTests();

      return result;
    },

    get(meetingId: string): MeetingSnapshot | undefined {
      const row = db.getMeeting(meetingId);
      if (!row) return undefined;
      row.seats = getSeatsForRow(row).map((s) => ({ ...s }));
      const messages = db.getMessages(meetingId);
      return snapshotFromRow(row, messages, getInFlightParticipantCount(meetingId));
    },

    list(): Array<{ id: string; title: string; state: MeetingState }> {
      return db.listMeetings();
    },

    waitDigest(meetingId: string, afterSeq: number, timeoutMs: number): Promise<Digest | null> {
      const existing = db.getDigestAfter(meetingId, afterSeq);
      if (existing) return Promise.resolve(existing);
      if (closed || timeoutMs <= 0) return Promise.resolve(null);

      return new Promise<Digest | null>((resolve) => {
        const waiter: DigestWaiter = {
          meetingId,
          afterSeq,
          resolve,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            resolve(null);
          }, timeoutMs),
        };
        waiters.add(waiter);
      });
    },

    on(fn: (ev: MeetingEvent) => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },

    async shutdown(): Promise<void> {
      if (closed) return;
      closed = true;

      for (const set of activeTurns.values()) {
        for (const t of set) {
          if (!t.cancelled) {
            t.cancelled = true;
            t.cancel();
          }
        }
      }
      activeTurns.clear();
      blindBatches.clear();
      wrapBatches.clear();
      wrapFinalsDone.clear();
      for (const t of draftTimers.values()) clearTimeout(t);
      draftTimers.clear();

      for (const t of activeTestsByCwd.values()) {
        if (!t.cancelled) {
          t.cancelled = true;
          t.cancel();
        }
      }
      activeTestsByCwd.clear();
      busyTesters.clear();
      testQueue.length = 0;

      for (const s of activeSummaries.values()) {
        if (!s.cancelled) {
          s.cancelled = true;
          s.cancel();
        }
      }
      activeSummaries.clear();
      workQueue.length = 0;

      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve(null);
      }
      waiters.clear();

      await Promise.resolve();
      db.close();
    },
  };

  recoverOnStart();

  return engine;
};
