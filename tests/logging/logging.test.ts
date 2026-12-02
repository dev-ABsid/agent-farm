import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createFarmLog, initFarmLog, localDay } from '../../src/logging/farm-log.ts';
import { createHistory } from '../../src/logging/history.ts';
import { createApi } from '../../src/api.ts';
import type { MeetingEngine, Runner, RunRecord } from '../../src/core/contracts-s2.ts';

const DAY = 24 * 60 * 60 * 1000;
const tmp = () => mkdtempSync(join(tmpdir(), 'farm-log-'));
const lines = (f: string) => readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run-1', status: 'failed', startedAt: 1_000, endedAt: 61_000, attempts: 2, retryOf: 'run-0', diagnosis: 'stalled: no progress',
    error: 'x'.repeat(900), finalText: 'Not complete yet.', tokens: { in: 10, out: 20, cacheRead: 0, cacheWrite: 0 },
    spec: { requestId: 'run-1', provider: 'gpt', model: 'gpt-5.6-terra', cwd: '/tmp', accountId: 'gpt:default', mode: 'tools', label: 'phase B', promptChars: 1234, loop: { id: 'loop-1', turn: 2, maxTurns: 8 } },
    ...over,
  } as RunRecord;
}

describe('farm log', () => {
  it('writes one JSON line per entry into the day file', () => {
    const dir = tmp();
    try {
      const log = createFarmLog(dir, { echo: false });
      const t = new Date(2026, 11, 2, 13, 5, 9).getTime();
      log.log('warn', 'run.phase', '[run a] working → stalled', { runId: 'a' }, t);
      log.log('info', 'note', 'hello', {}, t + 1);
      const f = join(dir, 'farmd-2026-12-02.jsonl');
      const rows = lines(f);
      assert.equal(rows.length, 2);
      assert.deepEqual({ level: rows[0].level, kind: rows[0].kind, runId: rows[0].runId, ts: rows[0].ts }, { level: 'warn', kind: 'run.phase', runId: 'a', ts: t });
      assert.equal(rows[1].msg, 'hello');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('deletes day files older than keepDays and leaves other files alone', () => {
    const dir = tmp();
    try {
      const now = new Date(2026, 11, 20, 12).getTime();
      for (const back of [0, 13, 14, 30]) writeFileSync(join(dir, `farmd-${localDay(now - back * DAY)}.jsonl`), '{}\n');
      writeFileSync(join(dir, 'other.txt'), 'keep');
      const log = createFarmLog(dir, { echo: false, keepDays: 14 });
      assert.equal(log.sweep(now), 2);
      assert.deepEqual(readdirSync(dir).sort(), ['farmd-2026-12-07.jsonl', 'farmd-2026-12-20.jsonl', 'other.txt']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('run history and notes', () => {
  it('keeps finished runs across reopen, without prompt or reply text', () => {
    const dir = tmp();
    try {
      const db = join(dir, 'farm.db');
      const h = createHistory(db);
      h.recordRun(run(), [['working', 2_000], ['stalled', 40_000]], true);
      h.recordRun(run({ id: 'run-2', status: 'done', startedAt: 90_000, endedAt: 95_000, error: undefined }), [], false);
      h.close();
      const h2 = createHistory(db);
      const [latest, first] = h2.runs();
      assert.equal(latest.id, 'run-2');
      assert.equal(first.status, 'failed');
      assert.equal(first.durationMs, 60_000);
      assert.equal(first.error?.length, 501);
      assert.equal(first.unfinished, true);
      assert.equal(first.loopTurn, 2);
      assert.equal(first.promptChars, 1234);
      assert.equal(first.finalChars, 'Not complete yet.'.length);
      assert.deepEqual(first.phases, [['working', 2_000], ['stalled', 40_000]]);
      assert.equal(h2.runs({ since: 50_000 }).length, 1);
      assert.ok(!JSON.stringify(h2.runs()).includes('Not complete yet.'));
      h2.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('stores notes with context, newest first', () => {
    const dir = tmp();
    try {
      const h = createHistory(join(dir, 'farm.db'));
      h.addNote('quota looked stale', { runningRuns: [] }, 1);
      const n = h.addNote('board froze', { runningRuns: [{ id: 'r' }] }, 2);
      assert.equal(n.id, 2);
      assert.deepEqual(h.notes().map((x) => x.text), ['board froze', 'quota looked stale']);
      assert.deepEqual(h.notes()[0].context, { runningRuns: [{ id: 'r' }] });
      h.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('api: board errors, notes, history', () => {
  function harness(dir: string) {
    const history = createHistory(join(dir, 'farm.db'));
    const runner = { list: () => [run({ id: 'live', status: 'running' })] } as unknown as Runner;
    const api = createApi({
      runner, engine: {} as MeetingEngine, claudeDirs: () => new Map(), refreshUsage: async () => 0, defaultCwd: dir,
      onMeetingCreated: () => {}, isEnabled: () => true, setAccountEnabled: async () => null, history,
    });
    return { api, history };
  }

  it('logs board errors to the day file and rate-limits them', async () => {
    const dir = tmp();
    try {
      initFarmLog(join(dir, 'logs'), { echo: false });
      const { api, history } = harness(dir);
      assert.equal((await api('POST', '/client-errors', {}, {})).status, 400);
      const r = await api('POST', '/client-errors', { message: 'x is undefined', source: 'http://localhost:4800/index.html?live', line: 12, col: 3, stack: 's'.repeat(3000), page: '/?live' }, {});
      assert.deepEqual(r.body, { logged: true });
      const [row] = lines(join(dir, 'logs', `farmd-${localDay(Date.now())}.jsonl`));
      assert.equal(row.kind, 'ui.error');
      assert.equal(row.source, 'index.html');
      assert.equal(row.stack.length, 1500);
      let last: any;
      for (let i = 0; i < 70; i++) last = await api('POST', '/client-errors', { message: `e${i}` }, {});
      assert.deepEqual(last.body, { logged: false, reason: 'rate limited' });
      history.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('saves notes with the running runs and serves history', async () => {
    const dir = tmp();
    try {
      initFarmLog(join(dir, 'logs'), { echo: false });
      const { api, history } = harness(dir);
      assert.equal((await api('POST', '/notes', { text: '  ' }, {})).status, 400);
      assert.equal((await api('POST', '/notes', { text: 'x'.repeat(2001) }, {})).status, 400);
      const r = await api('POST', '/notes', { text: 'GPT showed 70%' }, {});
      assert.equal((r.body as any).note.context.runningRuns[0].id, 'live');
      assert.equal(((await api('GET', '/notes', undefined, {})).body as any).notes[0].text, 'GPT showed 70%');
      history.recordRun(run(), [], false);
      assert.equal(((await api('GET', '/runs/history', undefined, { limit: '5' })).body as any).runs[0].id, 'run-1');
      assert.ok(existsSync(join(dir, 'logs')));
      history.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('api: open chat in VS Code', () => {
  it('hands a validated vscode:// link to openUrl', async () => {
    const opened: string[] = [];
    const api = createApi({
      runner: { list: () => [] } as unknown as Runner, engine: {} as MeetingEngine, claudeDirs: () => new Map(), refreshUsage: async () => 0,
      defaultCwd: tmpdir(), onMeetingCreated: () => {}, isEnabled: () => true, setAccountEnabled: async () => null, openUrl: (u) => opened.push(u),
    });
    assert.equal((await api('POST', '/open-chat', { sessionId: 'abc&x=1' }, {})).status, 400);
    const r = await api('POST', '/open-chat', { sessionId: '1d913c37-e6c4-40e3-b94c-fa73d4205644' }, {});
    assert.deepEqual(r.body, { opened: true });
    assert.deepEqual(opened, ['vscode://anthropic.claude-code/open?session=1d913c37-e6c4-40e3-b94c-fa73d4205644']);
  });
});
