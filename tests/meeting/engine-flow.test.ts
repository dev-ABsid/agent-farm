import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import type { MeetingConfig, MeetingEvent, Seat } from '../../src/core/contracts-s2.ts';
import { createMeetingEngine } from '../../src/meeting/engine.ts';
import { createFakeClock, createFakePrompts, createFakeRunner } from './fakes.ts';

const alice: Seat = { id: 'alice', name: 'Alice', provider: 'claude', model: 'claude-sonnet-5-5', accountId: 'claude:default', role: 'architect' };
const bob: Seat = { id: 'bob', name: 'Bob', provider: 'mirai', model: 'gpt-5.6-terra', accountId: 'mirai', role: 'skeptic' };
const carol: Seat = { id: 'carol', name: 'Carol', provider: 'agy', model: 'gemini-4-hydrogen-medium', accountId: 'agy:1' };
const t1: Seat = { id: 't1', name: 'Tester 1', provider: 'cursor', model: 'deepseek-v41-flash-1017-low', accountId: 'cursor' };
const t2: Seat = { id: 't2', name: 'Tester 2', provider: 'agy', model: 'gemini-3.8-flash-low', accountId: 'agy:1' };

// Two participants and a 2-message budget: the blind round alone exhausts it and the meeting wraps.
function cfg(overrides?: Partial<MeetingConfig>): MeetingConfig {
  return {
    id: 'm1',
    title: 'Cache Design',
    agenda: 'Pick cache eviction strategy',
    evidence: '',
    participants: [alice, bob],
    testers: [],
    rounds: [2, 10],
    cwd: '/tmp/proj',
    testCwd: '/tmp/proj-wt',
    checkpointEvery: 20,
    turnTimeoutMs: 180_000,
    testTimeoutMs: 600_000,
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await delay(5);
  }
}

function setup(overrides?: Partial<MeetingConfig>, opts?: { summarizer?: Seat }) {
  const clock = createFakeClock();
  const runner = createFakeRunner();
  const prompts = createFakePrompts();
  const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now, summarizer: opts?.summarizer });
  engine.create(cfg(overrides));
  return { clock, runner, prompts, engine };
}

const agree = (text = 'AGREE') => ({ result: { ok: true, text } });

describe('meeting engine: self-running meetings that end in one document', () => {
  it('passes mode, role, meetingId, cwd and sandbox per seat kind', async () => {
    const { clock, runner, engine } = setup({
      testers: [t1],
      rounds: [4, 10],
      fallbackDrafter: carol,
      draftTimeoutMs: 30,
      maxRevisions: 1,
    });
    runner.queueReply('alice', { result: { ok: true, text: 'a1 [[test: npm test]]' } });
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    clock.advance(100);
    await waitFor(() => engine.get('m1')?.state === 'finalized');

    const byRole = (role: string) => runner.calls.filter((c) => c.role === role);
    assert.ok(byRole('participant').length >= 6);
    for (const c of byRole('participant')) {
      assert.equal(c.mode, 'read');
      assert.equal(c.cwd, '/tmp/proj');
      assert.deepEqual(c.sandbox, { writable: [] });
    }
    assert.equal(byRole('tester').length, 1);
    for (const c of byRole('tester')) {
      assert.equal(c.mode, 'tools');
      assert.equal(c.cwd, '/tmp/proj-wt');
      assert.deepEqual(c.sandbox, { writable: ['/tmp/proj-wt'], memoryMax: '4G', runtimeMaxSec: 600 });
    }
    assert.ok(byRole('summarizer').length >= 1);
    for (const c of byRole('summarizer')) assert.equal(c.mode, 'text');
    assert.equal(byRole('drafter').length, 1);
    for (const c of byRole('drafter')) {
      assert.equal(c.mode, 'read');
      assert.equal(c.cwd, '/tmp/proj');
      assert.deepEqual(c.sandbox, { writable: [] });
      assert.equal(c.seat.id, 'carol');
    }
    assert.ok(runner.calls.every((c) => c.meetingId === 'm1'));
    await engine.shutdown();
  });

  it('a [[host: ...]] request records a note and wakes the host with a host digest', async () => {
    const { engine, runner } = setup({ rounds: [6, 10] });
    runner.queueReply('alice', { result: { ok: true, text: 'first take' } });
    runner.queueReply('bob', { result: { ok: true, text: 'take' } });
    runner.queueReply('alice', { result: { ok: true, text: 'please run it [[host: render shot B with 6 poses]]' } });
    engine.command('m1', 's', { type: 'start' });
    const d = await engine.waitDigest('m1', 0, 2000);
    assert.equal(d?.reason, 'host');
    const note = engine.get('m1')?.messages.find((m) => m.kind === 'note' && m.meta?.hostRequest);
    assert.equal(note?.meta?.hostRequest, 'render shot B with 6 poses');
    assert.equal(note?.from, 'alice');
    await engine.shutdown();
  });

  it('research meetings run participants in research mode, writable only in the research dir', async () => {
    const { engine, runner } = setup({ rounds: [2, 4], research: { dir: '/tmp/research' } });
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => runner.calls.some((c) => c.role === 'participant'));
    for (const c of runner.calls.filter((c) => c.role === 'participant')) {
      assert.equal(c.mode, 'research');
      assert.deepEqual(c.sandbox, { writable: ['/tmp/research'] });
    }
    await engine.shutdown();
  });

  it('tests never count: N chat messages reach the limit regardless of tests, and the draft waits for them', async () => {
    const { runner, engine } = setup({ testers: [t1, t2], rounds: [6, 10] });
    runner.queueReply('alice', { result: { ok: true, text: 'a [[test: one]]' } });
    runner.queueReply('bob', { result: { ok: true, text: 'b [[test: two]]' } });
    const dT1 = runner.queueDeferred('t1');
    const dT2 = runner.queueDeferred('t2');
    engine.command('m1', 's', { type: 'start' });

    await waitFor(() => engine.get('m1')!.messages.filter((m) => m.kind === 'final').length === 2);
    await delay(20);
    const snap = engine.get('m1')!;
    assert.equal(snap.state, 'wrapping'); // limit reached while both tests are still pending
    assert.equal(snap.counted, 6);
    assert.ok(snap.messages.filter((m) => m.counted).every((m) => m.kind === 'message'));
    assert.equal(snap.messages.filter((m) => m.kind === 'message').length, 6);
    const reqs = snap.messages.filter((m) => m.kind === 'test.request');
    assert.equal(reqs.length, 2);
    assert.ok(reqs.every((m) => m.counted === false));

    dT1.resolve({ ok: true, text: 'RESULT: PASS\nCOMMAND: one\nEXIT: 0' });
    await dT2.waitStarted;
    assert.equal(engine.get('m1')?.state, 'wrapping');
    dT2.resolve({ ok: true, text: 'RESULT: FAIL\nCOMMAND: two\nEXIT: 1' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');

    const done = engine.get('m1')!;
    assert.equal(done.counted, 6);
    assert.deepEqual(done.facts?.map(f => [f.id, f.author, f.command]), [['F1', 't1', 'one'], ['F2', 't2', 'two']]);
    assert.equal(done.draft?.facts?.length, 2);
    assert.ok(done.messages.filter((m) => m.kind === 'test.result').every((m) => m.counted === false));
    assert.deepEqual(
      done.draft?.tests.map((t) => [t.request, t.tester, /PASS|FAIL/.exec(t.result)?.[0]]),
      [['one', 't1', 'PASS'], ['two', 't2', 'FAIL']],
    );
    await engine.shutdown();
  });

  it('[ready] from every participant wraps on its own: finals -> drafting with a draft digest (finals + tests)', async () => {
    const { runner, engine } = setup({ testers: [t1], rounds: [20, 40] });
    runner.queueReply('alice', { result: { ok: true, text: 'A1 [[test: x]] [ready]' } });
    const dA2 = runner.queueDeferred('alice');
    runner.queueReply('bob', { result: { ok: true, text: 'B1 [ready]' } });
    const dT = runner.queueDeferred('t1');
    engine.command('m1', 's', { type: 'start' });

    await Promise.all([dA2.waitStarted, dT.waitStarted]);
    // everyone is ready after the blind round, but a test is still running -> no wrap
    assert.equal(engine.get('m1')?.state, 'open');
    dT.resolve({ ok: true, text: 'RESULT: PASS\nCOMMAND: x\nEXIT: 0' });
    await waitFor(() => engine.get('m1')!.messages.some((m) => m.kind === 'test.result'));
    assert.equal(engine.get('m1')?.state, 'open');

    dA2.resolve({ ok: true, text: 'A2 [READY]  \n' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');

    const snap = engine.get('m1')!;
    const chat = snap.messages.filter((m) => m.kind === 'message');
    assert.deepEqual(chat.map((m) => [m.from, m.text, m.meta?.ready]), [
      ['alice', 'A1 [[test: x]]', true],
      ['bob', 'B1', true],
      ['alice', 'A2', true],
    ]);
    assert.equal(snap.counted, 3);
    const digest = await engine.waitDigest('m1', 0, 1000);
    assert.equal(digest?.reason, 'draft');
    assert.equal(digest?.state, 'drafting');
    assert.equal(digest?.draft?.version, 1);
    assert.equal(digest?.draft?.outcome, 'plan');
    assert.equal(digest?.draft?.finals.length, 2);
    assert.equal(digest?.draft?.tests.length, 1);
    assert.match(digest?.draft?.tests[0].result ?? '', /PASS/);
    assert.deepEqual(digest?.draft?.objections, []);
    assert.equal(digest?.draft?.previous, undefined);
    await engine.shutdown();
  });

  it('a later non-ready message keeps the meeting going', async () => {
    const { runner, engine } = setup({ rounds: [20, 40] });
    runner.queueReply('alice', { result: { ok: true, text: 'A1 [ready]' } });
    runner.queueReply('alice', { result: { ok: true, text: 'A2' } });
    const dA3 = runner.queueDeferred('alice');
    runner.queueReply('bob', { result: { ok: true, text: 'B1' } });
    runner.queueReply('bob', { result: { ok: true, text: 'B2 [ready]' } });
    engine.command('m1', 's', { type: 'start' });

    await dA3.waitStarted;
    assert.equal(engine.get('m1')?.state, 'open');
    const a2 = engine.get('m1')!.messages.find((m) => m.text === 'A2')!;
    assert.equal(a2.meta?.ready, undefined);
    dA3.resolve({ ok: true, text: 'A3 [ready]' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    await engine.shutdown();
  });

  it('the budget wraps by itself: wrapping -> drafting, never limit or wrapped', async () => {
    const { engine } = setup({ rounds: [4, 10] });
    const states: string[] = [];
    engine.on((ev: MeetingEvent) => {
      if (ev.type === 'state') states.push(ev.state);
    });
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    assert.deepEqual(states, ['blind', 'open', 'wrapping', 'drafting']);
    assert.equal(engine.get('m1')?.counted, 4);
    await engine.shutdown();
  });

  it('deadline passes -> the fallback drafter writes v1 (author = its seat id) and the meeting finalizes', async () => {
    const { clock, runner, prompts, engine } = setup({ fallbackDrafter: carol, draftTimeoutMs: 30, outcome: 'fix' });
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    const request = engine.get('m1')!.draft!;
    assert.equal(request.deadline, clock.now() + 30);
    assert.equal(request.outcome, 'fix');

    runner.queueReply('carol', { result: { ok: true, text: 'FALLBACK DOC' } });
    runner.queueReply('alice', agree());
    runner.queueReply('bob', agree());
    clock.advance(31);
    await waitFor(() => engine.get('m1')?.state === 'finalized');

    const snap = engine.get('m1')!;
    assert.equal(snap.plan?.version, 1);
    assert.equal(snap.plan?.text, 'FALLBACK DOC');
    assert.equal(snap.plan?.author, 'carol');
    assert.equal(snap.plan?.finalized, true);
    assert.equal(snap.plan?.dissent, undefined);
    assert.equal(snap.draft, undefined);
    const drafter = runner.calls.filter((c) => c.role === 'drafter');
    assert.equal(drafter.length, 1);
    assert.equal(drafter[0].prompt, 'draft:m1:carol:v1');
    assert.equal(prompts.draftContexts[0].request.finals.length, 2);
    await engine.shutdown();
  });

  it('no fallback drafter: one overdue hold digest, the meeting stays in drafting, a late host proposal still works', async () => {
    const { clock, runner, engine } = setup({ draftTimeoutMs: 30 });
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    const drafted = engine.get('m1')!.lastDigestSeq;

    clock.advance(31);
    const overdue = await engine.waitDigest('m1', drafted, 1000);
    assert.equal(overdue?.reason, 'hold');
    assert.equal(overdue?.state, 'drafting');
    assert.equal(await engine.waitDigest('m1', overdue!.seq, 150), null);
    assert.equal(engine.get('m1')?.state, 'drafting');

    runner.queueReply('alice', agree());
    runner.queueReply('bob', agree());
    assert.deepEqual(engine.command('m1', 'p', { type: 'propose', text: 'LATE HOST DOC' }), { ok: true, state: 'signoff' });
    await waitFor(() => engine.get('m1')?.state === 'finalized');
    assert.equal(engine.get('m1')?.plan?.author, 'host');
    await engine.shutdown();
  });

  it('objections -> drafting v2 (objections + previous); at maxRevisions the meeting finalizes with dissent', async () => {
    const { runner, engine } = setup({ maxRevisions: 2 });
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    const v1Digest = engine.get('m1')!.lastDigestSeq;

    runner.queueReply('alice', agree());
    runner.queueReply('bob', agree('OBJECT: use B\nbecause'));
    runner.queueReply('alice', agree());
    runner.queueReply('bob', agree('OBJECT: still no'));
    engine.command('m1', 'p1', { type: 'propose', text: 'P1' });

    const v2 = await engine.waitDigest('m1', v1Digest, 2000);
    assert.equal(v2?.reason, 'draft');
    assert.equal(v2?.state, 'drafting');
    assert.equal(v2?.draft?.version, 2);
    assert.deepEqual(v2?.draft?.objections, [{ seat: 'bob', note: 'use B\nbecause' }]);
    assert.equal(v2?.draft?.previous, 'P1');
    assert.equal(v2?.draft?.finals.length, 2);
    assert.equal(engine.get('m1')?.draft?.version, 2);

    engine.command('m1', 'p2', { type: 'propose', text: 'P2' });
    const last = await engine.waitDigest('m1', v2!.seq, 2000);
    assert.equal(last?.reason, 'signoff');
    assert.equal(last?.state, 'finalized');

    const snap = engine.get('m1')!;
    assert.equal(snap.state, 'finalized');
    assert.equal(snap.plan?.version, 2);
    assert.equal(snap.plan?.finalized, true);
    assert.deepEqual(snap.plan?.dissent, [{ seat: 'bob', note: 'still no' }]);
    assert.equal(snap.draft, undefined);
    await engine.shutdown();
  });

  it('restart in drafting re-arms the deadline: past deadline fires the fallback drafter at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-draft-'));
    const dbPath = join(dir, 'm.sqlite');
    try {
      const clock = createFakeClock();
      const e1 = createMeetingEngine({ dbPath, runner: createFakeRunner(), prompts: createFakePrompts(), now: clock.now });
      e1.create(cfg({ fallbackDrafter: carol, draftTimeoutMs: 60_000 }));
      e1.command('m1', 's', { type: 'start' });
      await waitFor(() => e1.get('m1')?.state === 'drafting');
      await e1.shutdown();

      clock.advance(120_000);
      const runner2 = createFakeRunner();
      runner2.queueReply('carol', { result: { ok: true, text: 'RESTART DRAFT' } });
      runner2.queueReply('alice', agree());
      runner2.queueReply('bob', agree());
      const e2 = createMeetingEngine({ dbPath, runner: runner2, prompts: createFakePrompts(), now: clock.now });
      assert.equal(e2.get('m1')?.state, 'drafting');
      await waitFor(() => e2.get('m1')?.state === 'finalized');
      assert.equal(e2.get('m1')?.plan?.text, 'RESTART DRAFT');
      assert.equal(e2.get('m1')?.plan?.author, 'carol');
      assert.equal(runner2.calls.filter((c) => c.role === 'drafter').length, 1);
      await e2.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restart in drafting before the deadline waits, then fires once the clock passes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-draft-'));
    const dbPath = join(dir, 'm.sqlite');
    try {
      const clock = createFakeClock();
      const e1 = createMeetingEngine({ dbPath, runner: createFakeRunner(), prompts: createFakePrompts(), now: clock.now });
      e1.create(cfg({ fallbackDrafter: carol, draftTimeoutMs: 40 }));
      e1.command('m1', 's', { type: 'start' });
      await waitFor(() => e1.get('m1')?.state === 'drafting');
      await e1.shutdown();

      const runner2 = createFakeRunner();
      runner2.queueReply('carol', { result: { ok: true, text: 'LATER DRAFT' } });
      runner2.queueReply('alice', agree());
      runner2.queueReply('bob', agree());
      const e2 = createMeetingEngine({ dbPath, runner: runner2, prompts: createFakePrompts(), now: clock.now });
      await delay(10);
      assert.equal(runner2.calls.length, 0);
      clock.advance(100);
      await waitFor(() => e2.get('m1')?.state === 'finalized');
      assert.equal(e2.get('m1')?.plan?.author, 'carol');
      await e2.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restart in wrapping re-dispatches the final positions and reaches drafting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-wrap-'));
    const dbPath = join(dir, 'm.sqlite');
    try {
      const clock = createFakeClock();
      const runner1 = createFakeRunner();
      runner1.queueReply('alice', { result: { ok: true, text: 'blind a' } });
      runner1.queueReply('bob', { result: { ok: true, text: 'blind b' } });
      const dFA = runner1.queueDeferred('alice');
      const dFB = runner1.queueDeferred('bob');
      const e1 = createMeetingEngine({ dbPath, runner: runner1, prompts: createFakePrompts(), now: clock.now });
      e1.create(cfg());
      e1.command('m1', 's', { type: 'start' });
      await Promise.all([dFA.waitStarted, dFB.waitStarted]);
      assert.equal(e1.get('m1')?.state, 'wrapping');
      await e1.shutdown();

      const runner2 = createFakeRunner();
      const e2 = createMeetingEngine({ dbPath, runner: runner2, prompts: createFakePrompts(), now: clock.now });
      await waitFor(() => e2.get('m1')?.state === 'drafting');
      assert.equal(runner2.calls.filter((c) => c.prompt.startsWith('final:')).length, 2);
      assert.equal(e2.get('m1')?.draft?.finals.length, 2);
      await e2.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restart in signoff re-dispatches only the missing votes and finalizes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-signoff-'));
    const dbPath = join(dir, 'm.sqlite');
    try {
      const clock = createFakeClock();
      const runner1 = createFakeRunner();
      const e1 = createMeetingEngine({ dbPath, runner: runner1, prompts: createFakePrompts(), now: clock.now });
      e1.create(cfg());
      e1.command('m1', 's', { type: 'start' });
      await waitFor(() => e1.get('m1')?.state === 'drafting');
      runner1.queueReply('alice', agree());
      const dBob = runner1.queueDeferred('bob');
      e1.command('m1', 'p', { type: 'propose', text: 'PLAN' });
      await dBob.waitStarted;
      await waitFor(() => e1.get('m1')?.plan?.votes.length === 1);
      await e1.shutdown();

      const runner2 = createFakeRunner();
      runner2.queueReply('bob', agree());
      const e2 = createMeetingEngine({ dbPath, runner: runner2, prompts: createFakePrompts(), now: clock.now });
      await waitFor(() => e2.get('m1')?.state === 'finalized');
      assert.deepEqual(runner2.calls.map((c) => c.seat.id), ['bob']);
      assert.equal(e2.get('m1')?.plan?.votes.length, 2);
      await e2.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restart posts a "lost on restart" note for tests that were running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-lost-'));
    const dbPath = join(dir, 'm.sqlite');
    try {
      const clock = createFakeClock();
      const runner1 = createFakeRunner();
      runner1.queueReply('alice', { result: { ok: true, text: 'a [[test: npm test]]' } });
      runner1.queueReply('bob', { result: { ok: true, text: 'b' } });
      const dT = runner1.queueDeferred('t1');
      const dOpen = runner1.queueDeferred('alice');
      const e1 = createMeetingEngine({ dbPath, runner: runner1, prompts: createFakePrompts(), now: clock.now });
      e1.create(cfg({ testers: [t1], rounds: [20, 40] }));
      e1.command('m1', 's', { type: 'start' });
      await Promise.all([dT.waitStarted, dOpen.waitStarted]);
      await e1.shutdown();

      const e2 = createMeetingEngine({ dbPath, runner: createFakeRunner(), prompts: createFakePrompts(), now: clock.now });
      const snap = e2.get('m1')!;
      assert.equal(snap.state, 'on_hold');
      assert.equal(snap.holdReason, 'restart');
      const req = snap.messages.find((m) => m.kind === 'test.request')!;
      const lost = snap.messages.filter((m) => m.kind === 'note' && m.meta?.lost === true);
      assert.equal(lost.length, 1);
      assert.equal(lost[0].text, 'test lost on restart');
      assert.equal(lost[0].meta?.requestSeq, req.seq);
      await e2.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a duplicate test queued while the same test runs is deduped and the meeting keeps taking turns', async () => {
    const { runner, engine } = setup({ testers: [t1], rounds: [20, 40] });
    runner.queueReply('alice', { result: { ok: true, text: 'a [[test: npm test]]' } });
    runner.queueReply('bob', { result: { ok: true, text: 'b [[test:  npm   test ]]' } });
    const dT = runner.queueDeferred('t1');
    runner.setDefaultHandler((call) => ({ result: { ok: true, text: `msg from ${call.seat.id}` }, delayMs: 5 }));
    engine.command('m1', 's', { type: 'start' });

    await dT.waitStarted;
    await waitFor(() => (engine.get('m1')?.counted ?? 0) >= 5); // blind 2 + 3 turns while the test is still running
    const snap = engine.get('m1')!;
    assert.equal(snap.state, 'open');
    assert.equal(snap.messages.filter((m) => m.kind === 'note' && typeof m.meta?.duplicateOfSeq === 'number').length, 1);
    assert.equal(runner.calls.filter((c) => c.role === 'tester').length, 1);

    dT.resolve({ ok: true, text: 'RESULT: PASS\nCOMMAND: npm test\nEXIT: 0' });
    await waitFor(() => engine.get('m1')!.messages.some((m) => m.kind === 'test.result'));
    const counted = engine.get('m1')!.counted;
    await waitFor(() => engine.get('m1')!.counted > counted);
    assert.equal(engine.command('m1', 'e', { type: 'end' }).state, 'ended');
    await engine.shutdown();
  });

  it('a failing summarizer never gets more than 30 messages per batch', async () => {
    const { runner, prompts, engine } = setup({ rounds: [80, 160], checkpointEvery: 1000 });
    runner.setDefaultHandler((call) =>
      call.role === 'summarizer'
        ? { result: { ok: false, text: '', error: 'summary down' } }
        : { result: { ok: true, text: `msg from ${call.seat.id}` } },
    );
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => prompts.summarizeCalls.length >= 5);
    const sizes = prompts.summarizeCalls.map((c) => c.newMessages.length);
    assert.ok(Math.max(...sizes) <= 30, `batch sizes ${sizes.join(',')}`);
    assert.ok(sizes.includes(30), `batch sizes ${sizes.join(',')}`);
    engine.command('m1', 'e', { type: 'end' });
    await engine.shutdown();
  });

  it('checkpoint buckets only advance when a checkpoint digest is emitted', async () => {
    const { runner, engine } = setup({ rounds: [20, 40], checkpointEvery: 4 }, { summarizer: carol });
    runner.queueReply('alice', { result: { ok: true, text: 'a1' } });
    runner.queueReply('alice', { result: { ok: true, text: 'a-open' } });
    const d3 = runner.queueDeferred('alice');
    runner.queueReply('bob', { result: { ok: true, text: 'b1' } });
    const d2 = runner.queueDeferred('bob');
    engine.command('m1', 's', { type: 'start' });

    await d2.waitStarted;
    assert.equal(engine.get('m1')?.counted, 3);
    engine.command('m1', 'h', { type: 'hold' });
    const hold = await engine.waitDigest('m1', 0, 1000);
    assert.equal(hold?.reason, 'hold');

    d2.resolve({ ok: true, text: 'b2' }); // lands while on hold: crosses 4 without a digest
    await waitFor(() => engine.get('m1')?.counted === 4);
    engine.command('m1', 'r', { type: 'resume' });
    await d3.waitStarted;
    d3.resolve({ ok: true, text: 'a3' });

    const next = await engine.waitDigest('m1', hold!.seq, 1000);
    assert.equal(next?.reason, 'checkpoint');
    assert.equal(next?.counted, 5);
    await engine.shutdown();
  });
});

describe('meeting engine: hold in every phase', () => {
  const finalCalls = (runner: ReturnType<typeof createFakeRunner>, seat: string) =>
    runner.calls.filter((c) => c.seat.id === seat && c.prompt.startsWith('final:')).length;

  it('hold in blind cancels the round and resumes as open', async () => {
    const { runner, engine } = setup({ rounds: [10, 10] });
    runner.queueReply('alice', { result: { ok: true, text: 'blind a' } });
    const dB = runner.queueDeferred('bob');
    engine.command('m1', 's', { type: 'start' });
    await dB.waitStarted;
    await waitFor(() => engine.get('m1')?.seats.find((s) => s.id === 'alice')?.state === 'done');

    assert.deepEqual(engine.command('m1', 'h', { type: 'hold' }), { ok: true, state: 'on_hold' });
    assert.equal(engine.get('m1')?.heldFrom, 'blind');
    assert.equal(dB.call.cancelled, true);
    assert.ok(engine.get('m1')!.messages.some((m) => m.from === 'alice' && m.kind === 'note' && m.text === 'blind a'));

    assert.deepEqual(engine.command('m1', 'r', { type: 'resume' }), { ok: true, state: 'open' });
    assert.equal(engine.get('m1')?.heldFrom, undefined);
    engine.command('m1', 'e', { type: 'end' });
    await engine.shutdown();
  });

  it('hold in wrapping keeps finals already in; resume asks only the missing seats', async () => {
    const { runner, engine } = setup();
    const states: Array<string | undefined> = [];
    engine.on((ev: MeetingEvent) => {
      if (ev.type === 'state' && ev.state === 'on_hold') states.push(ev.heldFrom);
    });
    runner.queueReply('alice', { result: { ok: true, text: 'blind a' } });
    runner.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    runner.queueReply('alice', { result: { ok: true, text: 'FINAL A' } });
    const dB = runner.queueDeferred('bob');
    engine.command('m1', 's', { type: 'start' });
    await dB.waitStarted;
    await waitFor(() => engine.get('m1')?.seats.find((s) => s.id === 'alice')?.state === 'done');

    assert.deepEqual(engine.command('m1', 'h', { type: 'hold', reason: 'tests' }), { ok: true, state: 'on_hold' });
    assert.deepEqual(states, ['wrapping']);
    const held = engine.get('m1')!;
    assert.equal(held.heldFrom, 'wrapping');
    assert.equal(held.holdReason, 'tests');
    assert.equal(dB.call.cancelled, true);
    assert.deepEqual(held.messages.filter((m) => m.kind === 'final').map((m) => m.from), ['alice']);

    assert.equal(engine.command('m1', 'w', { type: 'wrap' }).ok, false);
    assert.equal(engine.command('m1', 'c', { type: 'continue' }).ok, false);
    assert.equal(engine.get('m1')?.state, 'on_hold');

    assert.deepEqual(engine.command('m1', 'r', { type: 'resume' }), { ok: true, state: 'wrapping' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    assert.equal(finalCalls(runner, 'alice'), 1);
    assert.equal(finalCalls(runner, 'bob'), 2);
    assert.deepEqual(engine.get('m1')?.draft?.finals.map((f) => f.seat), ['alice', 'bob']);
    await engine.shutdown();
  });

  it('hold in signoff keeps votes already in; resume asks only the missing votes', async () => {
    const { runner, engine } = setup();
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    runner.queueReply('alice', agree());
    const dB = runner.queueDeferred('bob');
    engine.command('m1', 'p', { type: 'propose', text: 'PLAN' });
    await dB.waitStarted;
    await waitFor(() => engine.get('m1')?.plan?.votes.length === 1);

    assert.deepEqual(engine.command('m1', 'h', { type: 'hold' }), { ok: true, state: 'on_hold' });
    assert.equal(engine.get('m1')?.heldFrom, 'signoff');
    assert.equal(dB.call.cancelled, true);
    assert.equal(engine.command('m1', 'w', { type: 'wrap' }).ok, false);
    assert.equal(engine.command('m1', 'c', { type: 'continue' }).ok, false);
    await delay(20);
    assert.equal(engine.get('m1')?.plan?.votes.length, 1);

    runner.queueReply('bob', agree());
    assert.deepEqual(engine.command('m1', 'r', { type: 'resume' }), { ok: true, state: 'signoff' });
    await waitFor(() => engine.get('m1')?.state === 'finalized');
    const votes = runner.calls.filter((c) => c.prompt.startsWith('signoff:'));
    assert.equal(votes.filter((c) => c.seat.id === 'alice').length, 1);
    assert.equal(votes.filter((c) => c.seat.id === 'bob').length, 2);
    await engine.shutdown();
  });

  it('hold in drafting freezes the deadline; resume pushes it back by the time held', async () => {
    const { clock, runner, engine } = setup({ fallbackDrafter: carol, draftTimeoutMs: 40 });
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    const deadline = engine.get('m1')!.draft!.deadline;

    assert.deepEqual(engine.command('m1', 'h', { type: 'hold' }), { ok: true, state: 'on_hold' });
    assert.equal(engine.get('m1')?.heldFrom, 'drafting');
    clock.advance(5_000);
    await delay(80);
    assert.equal(runner.calls.filter((c) => c.role === 'drafter').length, 0);
    assert.equal(engine.get('m1')?.state, 'on_hold');

    assert.deepEqual(engine.command('m1', 'r', { type: 'resume' }), { ok: true, state: 'drafting' });
    assert.equal(engine.get('m1')?.draft?.deadline, deadline + 5_000);
    assert.equal(runner.calls.filter((c) => c.role === 'drafter').length, 0);

    runner.queueReply('carol', { result: { ok: true, text: 'DOC' } });
    runner.queueReply('alice', agree());
    runner.queueReply('bob', agree());
    clock.advance(41);
    await waitFor(() => engine.get('m1')?.state === 'finalized');
    assert.equal(runner.calls.filter((c) => c.role === 'drafter').length, 1);
    await engine.shutdown();
  });

  it('hold in drafting cancels a running fallback drafter without proposing its text', async () => {
    const { clock, runner, engine } = setup({ fallbackDrafter: carol, draftTimeoutMs: 30 });
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    const dC = runner.queueDeferred('carol', undefined, { ok: true, text: 'LATE DOC' });
    clock.advance(31);
    await waitFor(() => runner.calls.some((c) => c.role === 'drafter'));
    await dC.waitStarted;

    engine.command('m1', 'h', { type: 'hold' });
    assert.equal(dC.call.cancelled, true);
    await waitFor(() => engine.get('m1')!.messages.some((m) => m.from === 'carol' && m.kind === 'note'));
    assert.equal(engine.get('m1')?.state, 'on_hold');
    assert.equal(engine.get('m1')?.plan, undefined);
    await engine.shutdown();
  });

  it('a hold from a later phase survives a restart and resumes there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-held-'));
    const dbPath = join(dir, 'm.sqlite');
    try {
      const clock = createFakeClock();
      const e1 = createMeetingEngine({ dbPath, runner: createFakeRunner(), prompts: createFakePrompts(), now: clock.now });
      e1.create(cfg({ fallbackDrafter: carol, draftTimeoutMs: 60_000 }));
      e1.command('m1', 's', { type: 'start' });
      await waitFor(() => e1.get('m1')?.state === 'drafting');
      const deadline = e1.get('m1')!.draft!.deadline;
      e1.command('m1', 'h', { type: 'hold' });
      await e1.shutdown();

      clock.advance(120_000);
      const runner2 = createFakeRunner();
      const e2 = createMeetingEngine({ dbPath, runner: runner2, prompts: createFakePrompts(), now: clock.now });
      assert.equal(e2.get('m1')?.state, 'on_hold');
      assert.equal(e2.get('m1')?.heldFrom, 'drafting');
      await delay(20);
      assert.equal(runner2.calls.length, 0);
      assert.equal(e2.command('m1', 'w', { type: 'wrap' }).ok, false);

      assert.deepEqual(e2.command('m1', 'r', { type: 'resume' }), { ok: true, state: 'drafting' });
      assert.equal(e2.get('m1')?.draft?.deadline, deadline + 120_000);
      assert.equal(e2.get('m1')?.heldFrom, undefined);
      await e2.shutdown();

      const e3 = createMeetingEngine({ dbPath, runner: createFakeRunner(), prompts: createFakePrompts(), now: clock.now });
      assert.equal(e3.get('m1')?.state, 'drafting');
      assert.equal(e3.get('m1')?.heldFrom, undefined);
      await e3.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('propose while held from a later phase clears the hold and goes to signoff', async () => {
    const { runner, engine } = setup();
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    engine.command('m1', 'h', { type: 'hold' });
    runner.queueReply('alice', agree());
    runner.queueReply('bob', agree());
    assert.deepEqual(engine.command('m1', 'p', { type: 'propose', text: 'PLAN' }), { ok: true, state: 'signoff' });
    assert.equal(engine.get('m1')?.heldFrom, undefined);
    await waitFor(() => engine.get('m1')?.state === 'finalized');
    await engine.shutdown();
  });
});

it('records host facts and rotates the advocate in prompts and digests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'farm-facts-'));
  const { engine, runner } = setup({ cwd: dir, rounds: [10, 20], checkpointEvery: 4, devilsAdvocate: true });
  try {
    assert.equal(engine.command('m1', 'fact1', { type: 'fact', text: 'Latency is 5 ms', command: 'bench', files: ['a.ts'] }).ok, true);
    assert.equal(engine.get('m1')!.facts![0].id, 'F1');
    assert.equal(engine.get('m1')!.facts![0].command, 'bench');
    assert.match((await import('node:fs')).readFileSync(join(dir, '.farm/meetings/m1/facts.md'), 'utf8'), /F1.*host/);
    assert.equal(engine.get('m1')!.devilsAdvocate, 'alice');
    engine.command('m1', 'start', { type: 'start' });
    await waitFor(() => engine.get('m1')!.counted >= 3);
    assert.ok(runner.calls.some(c => c.prompt.includes("devil's advocate")));
    assert.ok(runner.calls.some(c => c.prompt.includes('F1: Latency is 5 ms')));
    const digest = await engine.waitDigest('m1', 0, 0);
    assert.ok(digest?.devilsAdvocate);
    engine.command('m1', 'end', { type: 'end' });
    assert.equal(engine.command('m1', 'fact2', { type: 'fact', text: 'no' }).ok, false);
  } finally { await engine.shutdown(); rmSync(dir, { recursive: true, force: true }); }
});
