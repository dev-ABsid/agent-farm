import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArgv } from '../../src/runs/argv.ts';
import { createLoops, looksUnfinished, loopTask, type LoopRecord } from '../../src/runs/loop.ts';
import type { RunRecord, RunSpec, RunStatus, Runner } from '../../src/core/contracts-s2.ts';

const spec = (o: Partial<RunSpec> = {}): RunSpec => ({ requestId: 'run-abc', provider: 'gpt', model: 'm', prompt: 'do X', cwd: '/tmp', accountId: 'gpt:default', mode: 'tools', label: 'X', ...o });

type Turn = { status?: RunStatus; text?: string; onRun?: () => void; hold?: boolean };
function fakeRunner(turns: Turn[]) {
  const started: RunSpec[] = [];
  const pending = new Map<string, (r: RunRecord) => void>();
  const cancelled: string[] = [];
  const rec = (s: RunSpec, status: RunStatus, text?: string): RunRecord => ({ id: s.requestId, spec: { ...s, promptChars: s.prompt.length }, status, startedAt: 0, attempts: 1,
    tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 } as RunRecord['tokens'], sessionId: 'sess-1', ...(text ? { finalText: text } : {}) });
  const runner = {
    start(s: RunSpec) { started.push(s); return rec(s, 'running'); },
    wait(id: string) {
      const s = started.find((x) => x.requestId === id)!;
      const t = turns[started.length - 1] ?? {};
      t.onRun?.();
      if (t.hold) return new Promise<RunRecord>((res) => pending.set(id, (r) => res(r)));
      return Promise.resolve(rec(s, t.status ?? 'done', t.text));
    },
    cancel(id: string) { cancelled.push(id); const p = pending.get(id); if (p) p(rec(started.find((x) => x.requestId === id)!, 'cancelled')); return true; },
    get: () => undefined, list: () => [], onUpdate: () => () => {}, shutdown: async () => {},
  } as unknown as Runner;
  return { runner, started, cancelled };
}

const deps = (runner: Runner, quota: () => number | null = () => 10, extra = {}) => ({ runner, quotaUsed: quota, refreshQuota: async () => {}, ...extra });

describe('until-done loop', () => {
  it('resumes the same session until the marker appears in the done file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-loop-'));
    try {
      const f = fakeRunner([{ text: 'not complete' }, { text: 'still going' }, { onRun: () => writeFileSync(join(dir, 'NOTES.md'), 'PHASE B COMPLETE\n') }]);
      const loops = createLoops(deps(f.runner));
      const l = loops.start(spec({ cwd: dir }), { until: 'PHASE B COMPLETE', doneFile: 'NOTES.md', maxTurns: 12 });
      const done = await loops.wait(l.id);
      assert.equal(done.stopReason, 'done'); assert.equal(done.turn, 3);
      assert.equal(f.started[0].keepSession, true); assert.equal(f.started[0].resumeSessionId, undefined);
      assert.equal(f.started[1].resumeSessionId, 'sess-1'); assert.equal(f.started[2].resumeSessionId, 'sess-1');
      assert.match(f.started[1].prompt, /not done yet/); assert.doesNotMatch(f.started[1].prompt, /do X/);
      assert.deepEqual(f.started.map((s) => s.loop?.turn), [1, 2, 3]);
      assert.deepEqual(f.started[0].retry?.fallbackSeats, []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('stops at the turn limit, and on a done-cmd check', async () => {
    const f = fakeRunner([{}, {}, {}]);
    const loops = createLoops(deps(f.runner));
    const a = await loops.wait(loops.start(spec(), { until: 'DONE', maxTurns: 2 }).id);
    assert.equal(a.stopReason, 'turn-limit'); assert.equal(f.started.length, 2);
    let checks = 0;
    const g = fakeRunner([{}, {}]);
    const l2 = createLoops(deps(g.runner, () => 10, { runCheck: async () => ++checks >= 2 }));
    const b = await l2.wait(l2.start(spec({ requestId: 'run-b' }), { doneCmd: 'npm test', maxTurns: 5 }).id);
    assert.equal(b.stopReason, 'done'); assert.equal(b.turn, 2);
  });

  it('stops for quota before a turn, between turns and during a run', async () => {
    const pre = createLoops(deps(fakeRunner([]).runner, () => 70));
    const p = await pre.wait(pre.start(spec(), { until: 'X', maxTurns: 3, stopAtQuota: 65 }).id);
    assert.equal(p.stopReason, 'quota'); assert.equal(p.turn, 0);

    let q = 10;
    const f = fakeRunner([{ onRun: () => { q = 66; } }]);
    const between = createLoops(deps(f.runner, () => q));
    const b = await between.wait(between.start(spec(), { until: 'X', maxTurns: 3, stopAtQuota: 65 }).id);
    assert.equal(b.stopReason, 'quota'); assert.equal(b.turn, 1);

    let q2 = 10;
    const h = fakeRunner([{ hold: true, onRun: () => { q2 = 80; } }]);
    const during = createLoops(deps(h.runner, () => q2, { pollMs: 5 }));
    const d = await during.wait(during.start(spec(), { until: 'X', maxTurns: 3, stopAtQuota: 65 }).id);
    assert.equal(d.stopReason, 'quota'); assert.deepEqual(h.cancelled, ['loop-abc-t1']);
  });

  it('stops on a failed run, and can be cancelled', async () => {
    const f = fakeRunner([{ status: 'failed' }]);
    const loops = createLoops(deps(f.runner));
    assert.equal((await loops.wait(loops.start(spec(), { until: 'X', maxTurns: 3 }).id)).stopReason, 'error');
    const h = fakeRunner([{ hold: true }]);
    const l2 = createLoops(deps(h.runner));
    const l = l2.start(spec(), { until: 'X', maxTurns: 3 });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(l2.cancel(l.id), true);
    assert.equal((await l2.wait(l.id)).stopReason, 'cancelled');
  });

  it('starts a fresh session that repeats the task when the provider cannot resume', async () => {
    const f = fakeRunner([{}, { text: 'ALL DONE' }]);
    const loops = createLoops(deps(f.runner));
    const l = await loops.wait(loops.start(spec({ provider: 'muse', accountId: 'muse' }), { until: 'ALL DONE', maxTurns: 3 }).id);
    assert.equal(l.stopReason, 'done'); assert.equal(f.started[1].resumeSessionId, undefined); assert.match(f.started[1].prompt, /^do X/);
  });

  it('ends a turn whose agent wrote the done file but kept running, and calls the loop done', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-loop-'));
    try {
      const f = fakeRunner([{ hold: true, onRun: () => writeFileSync(join(dir, 'NOTES.md'), 'ALL DONE\n') }]);
      const loops = createLoops(deps(f.runner, () => 10, { doneFilePollMs: 5, doneGraceMs: 20 }));
      const l = await loops.wait(loops.start(spec({ cwd: dir }), { until: 'ALL DONE', doneFile: 'NOTES.md', maxTurns: 5 }).id);
      assert.equal(l.stopReason, 'done'); assert.match(l.stopDetail ?? '', /done file/);
      assert.deepEqual(f.cancelled, ['loop-abc-t1']); assert.equal(f.started.length, 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('leaves a running turn alone while the done file is missing or lacks the marker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-loop-'));
    try {
      const f = fakeRunner([{ hold: true, onRun: () => writeFileSync(join(dir, 'NOTES.md'), 'half way\n') }]);
      const loops = createLoops(deps(f.runner, () => 10, { doneFilePollMs: 5, doneGraceMs: 5 }));
      const l = loops.start(spec({ cwd: dir }), { until: 'ALL DONE', doneFile: 'NOTES.md', maxTurns: 5 });
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(f.cancelled, []);
      loops.cancel(l.id);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('holds after a turn that met a captcha, then carries on without counting that turn', async () => {
    let release!: () => void;
    const gated: string[] = [];
    const f = fakeRunner([{ text: 'stopped [[captcha: https://www.google.com/sorry]]' }, { text: 'ALL DONE' }]);
    const loops = createLoops(deps(f.runner, () => 10, {
      metCaptcha: (id: string) => id === 'loop-abc-t1',
      holdGate: (owner: string) => { gated.push(owner); return new Promise<void>((r) => { release = r; }); },
    }));
    const l = loops.start(spec(), { until: 'ALL DONE', maxTurns: 1 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(loops.get(l.id)?.state, 'held'); assert.deepEqual(gated, ['loop:loop-abc']);
    assert.match(loopTask(loops.get(l.id)!), /on hold: captcha/);
    release();
    const done = await loops.wait(l.id);
    assert.equal(done.stopReason, 'done'); assert.equal(f.started.length, 2);
    assert.equal(f.started[0].owner, 'loop:loop-abc'); assert.match(f.started[1].prompt, /captcha stopped the last turn/);
  });

  it('rejects a loop without a done condition', () => {
    assert.throws(() => createLoops(deps(fakeRunner([]).runner)).start(spec(), { maxTurns: 3 }));
  });

  it('describes loop state for the board', () => {
    const l = { label: 'X', turn: 3, cond: { until: 'DONE', maxTurns: 12, stopAtQuota: 65 }, state: 'running', quotaPct: 42 } as LoopRecord;
    assert.equal(loopTask(l), 'X · turn 3/12 · waiting for "DONE" · quota 42%/65%');
    assert.equal(loopTask({ ...l, state: 'stopped', stopReason: 'quota', stopDetail: '66% ≥ 65%' }), 'X · ■ stopped: quota (66% ≥ 65%) · turn 3/12 · quota 42%/65%');
    assert.equal(looksUnfinished('Phase B is not complete yet.'), true); assert.equal(looksUnfinished('All done.'), false);
  });
});

describe('resume argv', () => {
  it('codex resumes with exec resume and a -c sandbox', () => {
    const a = buildArgv(spec({ resumeSessionId: 'th-1' }), { home: '/h' }).args;
    assert.deepEqual(a.slice(0, 4), ['exec', 'resume', 'th-1', '--json']);
    assert.ok(a.includes('sandbox_mode="workspace-write"')); assert.ok(!a.includes('--sandbox')); assert.ok(!a.includes('-C'));
    assert.equal(a.at(-1), 'do X');
    const fresh = buildArgv(spec(), { home: '/h' }).args;
    assert.deepEqual(fresh.slice(0, 2), ['exec', '--json']); assert.ok(fresh.includes('--sandbox'));
  });
  it('claude keeps the session for loops and resumes by id', () => {
    const plain = buildArgv(spec({ provider: 'claude', mode: 'text' }), { home: '/h' }).args;
    assert.ok(plain.includes('--no-session-persistence'));
    assert.ok(!buildArgv(spec({ provider: 'claude', mode: 'tools' }), { home: '/h' }).args.includes('--no-session-persistence'));
    const keep = buildArgv(spec({ provider: 'claude', keepSession: true }), { home: '/h' }).args;
    assert.ok(!keep.includes('--no-session-persistence'));
    const res = buildArgv(spec({ provider: 'claude', resumeSessionId: 's-1' }), { home: '/h' }).args;
    assert.equal(res[res.indexOf('--resume') + 1], 's-1');
  });
  it('agy and cursor pass their own resume flags', () => {
    const agy = buildArgv(spec({ provider: 'agy', resumeSessionId: 'c-1' }), { home: '/h' }).args;
    assert.equal(agy[agy.indexOf('--conversation') + 1], 'c-1');
    const cur = buildArgv(spec({ provider: 'cursor', resumeSessionId: 'k-1' }), { home: '/h' }).args;
    assert.equal(cur[cur.indexOf('--resume') + 1], 'k-1');
  });
});
