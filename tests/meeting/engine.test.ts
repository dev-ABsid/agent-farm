import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import type { Digest, MeetingConfig, MeetingEvent, Seat } from '../../src/core/contracts-s2.ts';
import { resolveSeats } from '../../src/runs/seats.ts';
import { createMeetingEngine } from '../../src/meeting/engine.ts';
import { prompts as realPrompts, softTrim } from '../../src/meeting/prompts.ts';
import { createFakeClock, createFakePrompts, createFakeRunner } from './fakes.ts';

function makeSeats(): { participants: Seat[]; testers: Seat[] } {
  return {
    participants: [
      { id: 'alice', name: 'Alice', provider: 'claude', model: 'claude-sonnet-5-5', accountId: 'claude:default', role: 'architect' },
      { id: 'bob', name: 'Bob', provider: 'mirai', model: 'gpt-5.6-terra', accountId: 'mirai', role: 'skeptic' },
      { id: 'carol', name: 'Carol', provider: 'agy', model: 'gemini-4-hydrogen-medium', accountId: 'agy:1', role: 'pragmatist' },
    ],
    testers: [
      { id: 't1', name: 'Tester 1', provider: 'cursor', model: 'deepseek-v41-flash-1017-low', accountId: 'cursor' },
      { id: 't2', name: 'Tester 2', provider: 'agy', model: 'gemini-3.8-flash-low', accountId: 'agy:1' },
    ],
  };
}

function makeConfig(overrides?: Partial<MeetingConfig>): MeetingConfig {
  const { participants, testers } = makeSeats();
  return {
    id: 'm1',
    title: 'Cache Design',
    agenda: 'Pick cache eviction strategy',
    evidence: 'Current cache misses 40%',
    participants,
    testers,
    rounds: [60, 120],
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
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await delay(5);
  }
}

describe('S2s seats, addressee, trim, no-tester', () => {
  it('seat id is a slug of the name for full specs; ids stay unique; alias wins', () => {
    const spec = { name: 'Haiku 1', provider: 'claude' as const, model: 'claude-haiku-5-5', accountId: 'claude:default' };
    const seats = resolveSeats([spec, { ...spec, name: 'Haiku 1' }, { ...spec, name: 'Haiku 2' }, 'terra']);
    assert.deepEqual(seats.map((s) => s.id), ['haiku-1', 'haiku-1-2', 'haiku-2', 'terra']);
    assert.equal(seats[0].name, 'Haiku 1');
    assert.equal(resolveSeats([{ provider: 'claude', model: 'claude-haiku-5-5', accountId: 'a' }])[0].id, 'claude-haiku-5-5');
  });

  it('only runaway output (over 2x the safety limit) is cut, full text kept in meta', async () => {
    assert.deepEqual(softTrim('a b c', 2), { text: 'a b c', trimmed: false });
    assert.equal(softTrim('a b c d', 2).trimmed, false);
    assert.deepEqual(softTrim('a b c d e', 2), { text: 'a b c d…', trimmed: true });

    const clock = createFakeClock();
    const runner = createFakeRunner();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts: createFakePrompts(), now: clock.now });
    const long = Array.from({ length: 3200 }, (_, i) => `w${i}`).join(' ');
    runner.queueReply('alice', { result: { ok: true, text: long } });
    runner.queueReply('bob', { result: { ok: true, text: 'short' } });
    runner.queueReply('carol', { result: { ok: true, text: 'short' } });
    const dOpen = runner.queueDeferred('alice');
    engine.create(makeConfig());
    engine.command('m1', 's', { type: 'start' });
    await dOpen.waitStarted;
    const m = engine.get('m1')!.messages.find((x) => x.from === 'alice')!;
    assert.ok(m.text.endsWith('…'));
    assert.equal(m.text.split(/\s+/).length, 3000);
    assert.equal(m.meta?.fullText, long);
    await engine.shutdown();
  });

  it('blind messages have no `to`; only a leading @seat sets `to` in open rounds', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts: createFakePrompts(), now: clock.now });
    runner.queueReply('alice', { result: { ok: true, text: '@bob I propose X' } });
    runner.queueReply('bob', { result: { ok: true, text: 'Y, unlike @carol' } });
    runner.queueReply('carol', { result: { ok: true, text: 'Z' } });
    runner.queueReply('bob', { result: { ok: true, text: '@carol what about you? also @alice' } });
    runner.queueReply('carol', { result: { ok: true, text: 'I agree with @alice here' } });
    const hold = runner.queueDeferred('alice');
    engine.create(makeConfig());
    engine.command('m1', 's', { type: 'start' });
    await waitFor(() => (engine.get('m1')?.messages.filter((x) => x.kind === 'message').length ?? 0) >= 5 || hold.call !== undefined, 2000).catch(() => {});
    await waitFor(() => (engine.get('m1')?.messages.filter((x) => x.kind === 'message').length ?? 0) >= 5);
    const msgs = engine.get('m1')!.messages.filter((x) => x.kind === 'message');
    const blind = msgs.slice(0, 3);
    assert.ok(blind.every((x) => x.to === undefined));
    const open = msgs.slice(3);
    assert.equal(open[0].to, 'carol');
    assert.equal(open[1].to, undefined);
    await engine.shutdown();
  });

  it('no testers: one system note per meeting, prompts say not to request tests', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts: createFakePrompts(), now: clock.now });
    runner.queueReply('alice', { result: { ok: true, text: 'a [[test: one]] [[test: two]]' } });
    runner.queueReply('bob', { result: { ok: true, text: 'b [[test: three]]' } });
    runner.queueReply('alice', { result: { ok: true, text: 'again [[test: four]]' } });
    const hold = runner.queueDeferred('bob');
    engine.create(makeConfig({ participants: makeSeats().participants.slice(0, 2), testers: [] }));
    engine.command('m1', 's', { type: 'start' });
    await hold.waitStarted;
    const notes = engine.get('m1')!.messages.filter((m) => m.kind === 'note' && m.meta?.noTester === true);
    assert.equal(notes.length, 1);
    await engine.shutdown();
  });
});

describe('meeting engine', () => {
  it('1. blind replies are persisted together in participant order even when finishing out of order', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const dAlice = runner.queueDeferred('alice');
    const dBob = runner.queueDeferred('bob');
    const dCarol = runner.queueDeferred('carol');

    // Hold open round right after blind by making next open turn deferred
    const dOpen = runner.queueDeferred('alice');

    engine.create(makeConfig());
    const res = engine.command('m1', 'c1', { type: 'start' });
    assert.deepEqual(res, { ok: true, state: 'blind' });

    await Promise.all([dAlice.waitStarted, dBob.waitStarted, dCarol.waitStarted]);

    // Finish in reverse order: Carol, then Bob, then Alice
    dCarol.resolve({ ok: true, text: 'Carol blind' });
    await delay(10);
    assert.equal(engine.get('m1')?.messages.length, 0);
    assert.equal(engine.get('m1')?.state, 'blind');

    dBob.resolve({ ok: true, text: 'Bob blind' });
    await delay(10);
    assert.equal(engine.get('m1')?.messages.length, 0);
    assert.equal(engine.get('m1')?.state, 'blind');

    dAlice.resolve({ ok: true, text: 'Alice blind' });
    await dOpen.waitStarted;

    const snap = engine.get('m1')!;
    assert.equal(snap.state, 'open');
    assert.equal(snap.counted, 3);
    assert.deepEqual(
      snap.messages.map((m) => [m.seq, m.from, m.text, m.counted]),
      [
        [1, 'alice', 'Alice blind', true],
        [2, 'bob', 'Bob blind', true],
        [3, 'carol', 'Carol blind', true],
      ],
    );

    await engine.shutdown();
  });

  it('2. round limit 5: counted ends at exactly 5 -> auto wrap -> drafting + draft digest; never exceeds with host say + interrupt', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    // 2 participants so blind produces 2 counted messages (seq 1, 2)
    const two = makeSeats().participants.slice(0, 2);
    runner.queueReply('alice', { result: { ok: true, text: 'blind alice' } });
    runner.queueReply('bob', { result: { ok: true, text: 'blind bob' } });

    // Open turn 1 (alice) -> counted becomes 3
    runner.queueReply('alice', { result: { ok: true, text: 'open 1' } });
    // Open turn 2 (bob) -> deferred so we can interrupt it
    const dBob = runner.queueDeferred('bob', undefined, { ok: false, text: 'late bob', error: 'cancelled' });
    // After interrupt, alice runs -> counted becomes 5 (host say was 4, alice is 5)
    runner.queueReply('alice', { result: { ok: true, text: 'open 2 after interrupt' } });

    engine.create(makeConfig({ participants: two, testers: [], rounds: [5, 10] }));
    engine.command('m1', 'start', { type: 'start' });

    await dBob.waitStarted;
    assert.equal(engine.get('m1')?.counted, 3);

    // Host interrupts Bob (host message counts -> 4), targeting Alice
    const sayRes = engine.command('m1', 'say-1', {
      type: 'say',
      from: 'host',
      to: 'alice',
      mode: 'interrupt',
      text: 'Switch topic @alice',
    });
    assert.deepEqual(sayRes, { ok: true, state: 'open' });

    const limitDigest = await engine.waitDigest('m1', 0, 1000);
    assert.ok(limitDigest);
    assert.equal(limitDigest.reason, 'draft');
    assert.equal(limitDigest.state, 'drafting');
    assert.equal(limitDigest.counted, 5);
    assert.equal(limitDigest.limit, 5);
    assert.equal(limitDigest.draft?.finals.length, 2);

    const snap = engine.get('m1')!;
    assert.equal(snap.state, 'drafting');
    assert.equal(snap.counted, 5);
    assert.equal(snap.inFlight, 0);
    // Late note from cancelled Bob turn does not count
    assert.ok(snap.messages.some((m) => m.kind === 'note' && m.meta?.late === true && m.counted === false));

    await engine.shutdown();
  });

  it('3. on_hold at the limit does not auto-wrap; continue (back-compat) opens round 2 from rounds[1]; resume at the limit wraps', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    runner.queueReply('alice', { result: { ok: true, text: 'blind a' } });
    runner.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    const dOpen = runner.queueDeferred('alice');
    engine.create(makeConfig({ participants: two, testers: [], rounds: [3, 5] }));
    engine.command('m1', 'c1', { type: 'start' });
    await dOpen.waitStarted;

    assert.equal(engine.command('m1', 'hold', { type: 'hold' }).state, 'on_hold');
    dOpen.resolve({ ok: true, text: 'lands at the limit' });
    await waitFor(() => engine.get('m1')?.counted === 3);
    await delay(20);
    assert.equal(engine.get('m1')?.state, 'on_hold');

    const dR2 = runner.queueDeferred('bob');
    assert.deepEqual(engine.command('m1', 'c2', { type: 'continue' }), { ok: true, state: 'open' });
    await dR2.waitStarted;
    assert.equal(engine.get('m1')?.round, 2);
    assert.equal(engine.get('m1')?.counted, 0);
    assert.equal(engine.get('m1')?.limit, 5);
    assert.equal(engine.command('m1', 'c-again', { type: 'continue' }).ok, false);
    dR2.resolve({ ok: true, text: 'r2 msg' });
    await engine.shutdown();

    const runner2 = createFakeRunner();
    const engine2 = createMeetingEngine({ dbPath: ':memory:', runner: runner2, prompts, now: clock.now });
    runner2.queueReply('alice', { result: { ok: true, text: 'blind a' } });
    runner2.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    const dHeld = runner2.queueDeferred('alice');
    engine2.create(makeConfig({ participants: two, testers: [], rounds: [3, 5] }));
    engine2.command('m1', 's', { type: 'start' });
    await dHeld.waitStarted;
    engine2.command('m1', 'h', { type: 'hold' });
    dHeld.resolve({ ok: true, text: 'lands at the limit' });
    await waitFor(() => engine2.get('m1')?.counted === 3);
    assert.equal(engine2.command('m1', 'r', { type: 'resume' }).state, 'wrapping');
    await waitFor(() => engine2.get('m1')?.state === 'drafting');
    await engine2.shutdown();
  });

  it('4. hold -> no dispatch while on_hold; in-flight turn lands and counts; resume continues', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    runner.queueReply('alice', { result: { ok: true, text: 'blind a' } });
    runner.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    const dOpen1 = runner.queueDeferred('alice');
    const dOpen2 = runner.queueDeferred('bob');

    engine.create(makeConfig({ participants: two, testers: [], rounds: [10, 20] }));
    engine.command('m1', 'start', { type: 'start' });
    await dOpen1.waitStarted;

    const holdRes = engine.command('m1', 'hold-1', { type: 'hold', reason: 'host review' });
    assert.deepEqual(holdRes, { ok: true, state: 'on_hold' });
    const holdDigest = await engine.waitDigest('m1', 0, 500);
    assert.equal(holdDigest?.reason, 'hold');

    const callsBeforeLand = runner.calls.length;
    dOpen1.resolve({ ok: true, text: 'in-flight landed' });
    await waitFor(() => engine.get('m1')?.counted === 3);
    await delay(20);
    // No new participant turn dispatched while on_hold
    assert.equal(runner.calls.length, callsBeforeLand);
    assert.equal(engine.get('m1')?.state, 'on_hold');

    const resRes = engine.command('m1', 'resume-1', { type: 'resume' });
    assert.deepEqual(resRes, { ok: true, state: 'open' });
    await dOpen2.waitStarted;
    assert.equal(runner.calls.length, callsBeforeLand + 1);

    dOpen2.resolve({ ok: true, text: 'resumed turn' });
    await engine.shutdown();
  });

  it('5. @mention routing, no speaker twice in a row, and [hand] honoured', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    // Blind: alice mentions @carol; bob has [hand]; carol mentions nobody
    runner.queueReply('alice', { result: { ok: true, text: 'Proposal A @carol please verify' } });
    runner.queueReply('bob', { result: { ok: true, text: 'Proposal B [hand]' } });
    runner.queueReply('carol', { result: { ok: true, text: 'Proposal C' } });

    // 1st open turn should be Carol (from @carol in blind). Carol replies with [hand] (cannot go twice!) and no @mention
    const d1 = runner.queueDeferred('carol');
    // 2nd open turn should be Bob (from [hand] in blind). Bob replies with @alice
    const d2 = runner.queueDeferred('bob');
    // 3rd open turn should be Alice (from @alice). Alice replies mentioning nobody, no [hand]
    const d3 = runner.queueDeferred('alice');
    // 4th open turn: Carol still has [hand] from her last message (and isn't lastSpeakerId=alice) -> Carol!
    const d4 = runner.queueDeferred('carol');
    // 5th open turn: Carol spoke last without [hand], nobody has [hand], round-robin after Carol -> Alice!
    const d5 = runner.queueDeferred('alice');

    engine.create(makeConfig({ testers: [], rounds: [20, 40] }));
    engine.command('m1', 'start', { type: 'start' });

    await d1.waitStarted;
    d1.resolve({ ok: true, text: 'Carol answering [hand]' });

    await d2.waitStarted;
    d2.resolve({ ok: true, text: 'Bob checking @Alice' });

    await d3.waitStarted;
    d3.resolve({ ok: true, text: 'Alice done' });

    await d4.waitStarted;
    d4.resolve({ ok: true, text: 'Carol again without hand' });

    await d5.waitStarted;
    d5.resolve({ ok: true, text: 'Alice by round-robin' });

    await engine.shutdown();
  });

  it('6. [[test: ...]] routes to tester in testCwd with tools, serialized per testCwd, and notes when no tester', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    runner.queueReply('alice', { result: { ok: true, text: 'Check [[test: npm test]]' } });
    runner.queueReply('bob', { result: { ok: true, text: 'Also [[test: npm run lint]]' } });
    runner.queueReply('carol', { result: { ok: true, text: 'Blind C' } });

    const dT1 = runner.queueDeferred('t1');
    const dT2 = runner.queueDeferred('t2');
    const dOpen = runner.queueDeferred('alice');

    engine.create(makeConfig({ rounds: [20, 40] }));
    engine.command('m1', 'start', { type: 'start' });

    await dT1.waitStarted;
    assert.equal(dT1.call.mode, 'tools');
    assert.equal(dT1.call.cwd, '/tmp/proj-wt');

    // t2 must NOT have started yet while t1 is running in /tmp/proj-wt
    await delay(15);
    assert.equal(runner.maxConcurrentByCwd.get('/tmp/proj-wt'), 1);

    dT1.resolve({ ok: true, text: 'RESULT: PASS\nCOMMAND: npm test\nEXIT: 0\nok' });

    await dT2.waitStarted;
    assert.equal(dT2.call.mode, 'tools');
    assert.equal(dT2.call.cwd, '/tmp/proj-wt');
    dT2.resolve({ ok: true, text: 'RESULT: FAIL\nCOMMAND: npm run lint\nEXIT: 1\nerr' });

    await dOpen.waitStarted;
    await waitFor(() => {
      const msgs = engine.get('m1')?.messages ?? [];
      return msgs.filter((m) => m.kind === 'test.result').length === 2;
    });

    const snap = engine.get('m1')!;
    const reqs = snap.messages.filter((m) => m.kind === 'test.request');
    const results = snap.messages.filter((m) => m.kind === 'test.result');
    assert.equal(reqs.length, 2);
    assert.ok(reqs.every((r) => r.counted === false));
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.counted === false && r.meta?.executed === true));
    assert.equal(snap.counted, 3);
    assert.equal(results[0].meta?.command, 'npm test');
    assert.equal(results[0].meta?.exit, 0);
    assert.equal(results[1].meta?.exit, 1);
    assert.equal(runner.maxConcurrentByCwd.get('/tmp/proj-wt'), 1);

    // No testers configured -> note
    const two = makeSeats().participants.slice(0, 2);
    runner.queueReply('alice', { result: { ok: true, text: 'Run [[test: echo hi]]' } });
    runner.queueReply('bob', { result: { ok: true, text: 'ok' } });
    const dNoTesterOpen = runner.queueDeferred('alice');

    engine.create(makeConfig({ id: 'm2', participants: two, testers: [], rounds: [20, 40] }));
    engine.command('m2', 'start', { type: 'start' });
    await dNoTesterOpen.waitStarted;
    const m2Msgs = engine.get('m2')!.messages;
    assert.ok(m2Msgs.some((m) => m.kind === 'note' && m.meta?.noTester === true && m.counted === false));

    await engine.shutdown();
  });

  it('7. test finishing while on_hold -> posted + digest test', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    runner.queueReply('alice', { result: { ok: true, text: 'Please [[test: npm test]]' } });
    runner.queueReply('bob', { result: { ok: true, text: 'Waiting' } });

    const dTest = runner.queueDeferred('t1');
    const dOpen = runner.queueDeferred('alice');

    engine.create(makeConfig({ participants: two, rounds: [20, 40] }));
    engine.command('m1', 'start', { type: 'start' });

    await dTest.waitStarted;
    await dOpen.waitStarted;
    engine.command('m1', 'hold', { type: 'hold', reason: 'wait for test' });
    dOpen.resolve({ ok: true, text: 'alice in-flight' });
    await waitFor(() => engine.get('m1')?.counted === 3);

    const holdDigest = await engine.waitDigest('m1', 0, 500);
    assert.equal(holdDigest?.reason, 'hold');

    dTest.resolve({ ok: true, text: 'RESULT: PASS\nCOMMAND: npm test\nEXIT: 0' });
    const testDigest = await engine.waitDigest('m1', holdDigest!.seq, 1000);
    assert.ok(testDigest);
    assert.equal(testDigest.reason, 'test');
    assert.equal(testDigest.state, 'on_hold');
    assert.equal(testDigest.counted, 3);
    assert.ok(engine.get('m1')!.messages.some((m) => m.kind === 'test.result' && m.counted === false));

    await engine.shutdown();
  });

  it('8. interrupt cancels in-flight turn; late output becomes a note and does not count', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    runner.queueReply('alice', { result: { ok: true, text: 'blind a' } });
    runner.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    const dAlice = runner.queueDeferred('alice', undefined, { ok: true, text: 'stale partial output' });
    const dBob = runner.queueDeferred('bob');

    engine.create(makeConfig({ participants: two, testers: [], rounds: [20, 40] }));
    engine.command('m1', 'start', { type: 'start' });

    await dAlice.waitStarted;
    engine.command('m1', 'int-1', {
      type: 'say',
      from: 'host',
      to: 'bob',
      mode: 'interrupt',
      text: 'Bob take over',
    });

    await dBob.waitStarted;
    assert.equal(dAlice.call.cancelled, true);

    await waitFor(() =>
      (engine.get('m1')?.messages ?? []).some((m) => m.kind === 'note' && m.meta?.late === true),
    );
    const snap = engine.get('m1')!;
    const lateNote = snap.messages.find((m) => m.kind === 'note' && m.meta?.late === true)!;
    assert.equal(lateNote.text, 'stale partial output');
    assert.equal(lateNote.counted, false);
    assert.equal(snap.counted, 3); // 2 blind + 1 host say

    dBob.resolve({ ok: true, text: 'bob response' });
    await engine.shutdown();
  });

  it('9. idempotent commands by clientId and illegal transitions rejected', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    engine.create(makeConfig({ participants: two, testers: [], rounds: [20, 40] }));

    // Illegal before start
    assert.deepEqual(engine.command('m1', 'bad-hold', { type: 'hold' }), {
      ok: false,
      state: 'setup',
      error: 'illegal: hold in setup',
    });

    const dOpen = runner.queueDeferred('alice');
    runner.queueReply('alice', { result: { ok: true, text: 'ba' } });
    runner.queueReply('bob', { result: { ok: true, text: 'bb' } });
    // Note: above queueOrder is per seat, so alice gets dOpen first unless we queue blind first!
    // Reset test cleanly using separate queue order:
    const runner2 = createFakeRunner();
    const engine2 = createMeetingEngine({ dbPath: ':memory:', runner: runner2, prompts, now: clock.now });
    runner2.queueReply('alice', { result: { ok: true, text: 'ba' } });
    runner2.queueReply('bob', { result: { ok: true, text: 'bb' } });
    const dOpen2 = runner2.queueDeferred('alice');

    engine2.create(makeConfig({ participants: two, testers: [], rounds: [20, 40] }));
    assert.deepEqual(engine2.command('m1', 'start-id', { type: 'start' }), { ok: true, state: 'blind' });
    await dOpen2.waitStarted;

    // Duplicate start clientId returns stored original result even though state is now 'open'
    assert.deepEqual(engine2.command('m1', 'start-id', { type: 'start' }), { ok: true, state: 'blind' });

    // Idempotent say: same clientId twice only appends once
    const s1 = engine2.command('m1', 'say-id', { type: 'say', text: 'Once' });
    const s2 = engine2.command('m1', 'say-id', { type: 'say', text: 'Once' });
    assert.deepEqual(s1, { ok: true, state: 'open' });
    assert.deepEqual(s2, { ok: true, state: 'open' });
    assert.equal(engine2.get('m1')!.messages.filter((m) => m.text === 'Once').length, 1);

    // Illegal continue while open
    assert.deepEqual(engine2.command('m1', 'bad-cont', { type: 'continue' }), {
      ok: false,
      state: 'open',
      error: 'illegal: continue in open',
    });

    // End and verify terminal rejects everything
    assert.deepEqual(engine2.command('m1', 'end-1', { type: 'end' }), { ok: true, state: 'ended' });
    assert.deepEqual(engine2.command('m1', 'res-after-end', { type: 'resume' }), {
      ok: false,
      state: 'ended',
      error: 'illegal: resume in ended',
    });
    assert.deepEqual(engine2.command('m1', 'end-again', { type: 'end' }), {
      ok: false,
      state: 'ended',
      error: 'illegal: end in ended',
    });

    await engine.shutdown();
    await engine2.shutdown();
  });

  it('10. checkpoint digest every 20 counted messages and waitDigest after-seq semantics', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    engine.create(makeConfig({ participants: two, testers: [], rounds: [50, 100], checkpointEvery: 20 }));

    // Timeout when no digest exists yet
    const none = await engine.waitDigest('m1', 0, 20);
    assert.equal(none, null);

    const digestsSeen: Digest[] = [];
    engine.on((ev) => {
      if (ev.type === 'digest') digestsSeen.push(ev.digest);
    });

    // Wait for seq > 0 concurrently while meeting runs to 20 messages
    const waiterP = engine.waitDigest('m1', 0, 2000);
    engine.command('m1', 'start', { type: 'start' });

    const first = await waiterP;
    assert.ok(first);
    assert.equal(first.seq, 1);
    assert.equal(first.reason, 'checkpoint');
    assert.equal(first.counted, 20);

    // Wait for seq > 1 (second checkpoint at 40)
    const second = await engine.waitDigest('m1', first.seq, 2000);
    assert.ok(second);
    assert.equal(second.seq, 2);
    assert.equal(second.reason, 'checkpoint');
    assert.equal(second.counted, 40);

    // Reconnecting waiter calling waitDigest(0) gets seq 1 immediately without missing
    const replayFirst = await engine.waitDigest('m1', 0, 10);
    assert.equal(replayFirst?.seq, 1);

    // The budget at 50 wraps on its own and ends in a draft request
    const limitD = await engine.waitDigest('m1', second.seq, 2000);
    assert.ok(limitD);
    assert.equal(limitD.seq, 3);
    assert.equal(limitD.reason, 'draft');
    assert.equal(limitD.state, 'drafting');
    assert.equal(limitD.counted, 50);

    assert.deepEqual(
      digestsSeen.map((d) => [d.seq, d.reason, d.counted]),
      [
        [1, 'checkpoint', 20],
        [2, 'checkpoint', 40],
        [3, 'draft', 50],
      ],
    );

    await engine.shutdown();
  });

  it('11. wrap -> finals persisted (not counted) -> drafting + draft digest; end cancels in-flight', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    runner.queueReply('alice', { result: { ok: true, text: 'blind a' } });
    runner.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    const dOpen = runner.queueDeferred('alice');
    const dFinalA = runner.queueDeferred('alice');
    const dFinalB = runner.queueDeferred('bob');

    engine.create(makeConfig({ participants: two, testers: [], rounds: [20, 40] }));
    engine.command('m1', 'start', { type: 'start' });
    await dOpen.waitStarted;

    const wrapRes = engine.command('m1', 'wrap-1', { type: 'wrap' });
    assert.deepEqual(wrapRes, { ok: true, state: 'wrapping' });
    assert.equal(dOpen.call.cancelled, true);

    await Promise.all([dFinalA.waitStarted, dFinalB.waitStarted]);
    dFinalA.resolve({ ok: true, text: 'STANCE: LRU' });
    dFinalB.resolve({ ok: true, text: 'STANCE: LFU' });

    const finalDigest = await engine.waitDigest('m1', 0, 1000);
    assert.ok(finalDigest);
    assert.equal(finalDigest.reason, 'draft');
    assert.equal(finalDigest.state, 'drafting');
    assert.deepEqual(finalDigest.draft?.finals, [
      { seat: 'alice', text: 'STANCE: LRU' },
      { seat: 'bob', text: 'STANCE: LFU' },
    ]);

    const snap = engine.get('m1')!;
    assert.equal(snap.state, 'drafting');
    assert.equal(snap.draft?.version, 1);
    assert.equal(snap.counted, 2); // finals do not count
    const finals = snap.messages.filter((m) => m.kind === 'final');
    assert.equal(finals.length, 2);
    assert.ok(finals.every((m) => m.counted === false));

    // Second meeting: end cancels in-flight turn and test
    const dOpen2 = runner.queueDeferred('alice');
    const dTest2 = runner.queueDeferred('t1');
    runner.queueReply('alice', { result: { ok: true, text: 'Check [[test: npm test]]' } });
    runner.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    // Queue blind first on a fresh runner for m2
    const runner2 = createFakeRunner();
    runner2.queueReply('alice', { result: { ok: true, text: 'Check [[test: npm test]]' } });
    runner2.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    const dOpenM2 = runner2.queueDeferred('alice');
    const dTestM2 = runner2.queueDeferred('t1');
    const engine2 = createMeetingEngine({ dbPath: ':memory:', runner: runner2, prompts, now: clock.now });
    engine2.create(makeConfig({ id: 'm2', participants: two, rounds: [20, 40] }));
    engine2.command('m2', 'start', { type: 'start' });
    await Promise.all([dOpenM2.waitStarted, dTestM2.waitStarted]);

    const endRes = engine2.command('m2', 'end-m2', { type: 'end' });
    assert.deepEqual(endRes, { ok: true, state: 'ended' });
    assert.equal(dOpenM2.call.cancelled, true);
    assert.equal(dTestM2.call.cancelled, true);

    await engine.shutdown();
    await engine2.shutdown();
  });

  it('12. restart: new engine on same db moves an open meeting to on_hold (reason restart)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'farm-meeting-'));
    const dbPath = join(tmpDir, 'meetings.sqlite');
    try {
      const clock = createFakeClock();
      const runner1 = createFakeRunner();
      const prompts = createFakePrompts();
      const engine1 = createMeetingEngine({ dbPath, runner: runner1, prompts, now: clock.now });

      const two = makeSeats().participants.slice(0, 2);
      runner1.queueReply('alice', { result: { ok: true, text: 'blind a' } });
      runner1.queueReply('bob', { result: { ok: true, text: 'blind b' } });
      const dOpen = runner1.queueDeferred('alice');

      engine1.create(makeConfig({ participants: two, testers: [], rounds: [20, 40] }));
      engine1.command('m1', 'start', { type: 'start' });
      await dOpen.waitStarted;
      assert.equal(engine1.get('m1')?.state, 'open');

      await engine1.shutdown();

      // Reopen on same db
      const runner2 = createFakeRunner();
      const engine2 = createMeetingEngine({ dbPath, runner: runner2, prompts, now: clock.now });
      const snap = engine2.get('m1')!;
      assert.equal(snap.state, 'on_hold');
      assert.equal(snap.holdReason, 'restart');
      assert.equal(snap.inFlight, 0);
      assert.equal(snap.seats.find((s) => s.id === 'alice')?.state, 'idle');
      assert.ok(snap.seats.every((s) => s.state === 'idle' || s.state === 'done'));

      // Resuming continues cleanly
      const dResumed = runner2.queueDeferred('bob');
      assert.deepEqual(engine2.command('m1', 'res-after-restart', { type: 'resume' }), {
        ok: true,
        state: 'open',
      });
      await dResumed.waitStarted;
      dResumed.resolve({ ok: true, text: 'after restart' });
      await engine2.shutdown();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('seat status stream updates, rolling summary every 10 messages + failure resilience, 3 consecutive errors -> on_hold, truncation', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    const bigAgenda = 'A'.repeat(6000);
    const bigEvidence = 'E'.repeat(15_000);
    const created = engine.create(
      makeConfig({
        participants: two,
        testers: [],
        rounds: [30, 60],
        checkpointEvery: 25,
        agenda: bigAgenda,
        evidence: bigEvidence,
      }),
    );
    assert.equal(created.config.agenda.length, 4096);
    assert.equal(created.config.evidenceChars, 12_288);

    const seatEvents: MeetingEvent[] = [];
    engine.on((ev) => {
      if (ev.type === 'seat') seatEvents.push(ev);
    });

    // Blind replies + first open deferred to test StreamUpdates
    runner.queueReply('alice', { result: { ok: true, text: 'ba' } });
    runner.queueReply('bob', { result: { ok: true, text: 'bb' } });
    const dAlice = runner.queueDeferred('alice');

    engine.command('m1', 'start', { type: 'start' });
    await dAlice.waitStarted;

    dAlice.emitUpdate({ kind: 'thinking' });
    assert.equal(engine.get('m1')?.seats.find((s) => s.id === 'alice')?.state, 'thinking');

    dAlice.emitUpdate({ kind: 'tool.start', tool: { name: 'Read', summary: 'Reading cache.ts' } });
    assert.equal(engine.get('m1')?.seats.find((s) => s.id === 'alice')?.state, 'reading');
    assert.equal(engine.get('m1')?.seats.find((s) => s.id === 'alice')?.detail, 'Reading cache.ts');

    dAlice.emitUpdate({ kind: 'text.delta', text: 'X'.repeat(1500) });
    dAlice.emitUpdate({ kind: 'text.delta', text: 'Y'.repeat(1500) });
    const typingSeat = engine.get('m1')?.seats.find((s) => s.id === 'alice');
    assert.equal(typingSeat?.state, 'typing');
    assert.equal(typingSeat?.draft?.length, 2048);

    // Resolve up to 10 counted messages -> triggers rolling summary on summarizer (alice, since no testers)
    runner.setDefaultHandler((call) => {
      if (call.prompt.startsWith('summarize:')) {
        return { result: { ok: true, text: 'S'.repeat(4000) } };
      }
      return { result: { ok: true, text: `msg from ${call.seat.id}` }, delayMs: 5 };
    });
    dAlice.resolve({ ok: true, text: 'm3' });

    await waitFor(() => (engine.get('m1')?.summary.length ?? 0) === 3200);
    assert.equal(prompts.summarizeCalls.length >= 1, true);

    // Next 3 consecutive failures -> on_hold (reason: 'errors') + digest 'error'
    runner.setDefaultHandler((call) => {
      if (call.prompt.startsWith('summarize:')) {
        return { result: { ok: false, text: '', error: 'summary fail' } };
      }
      return { result: { ok: false, text: '', error: 'provider down' } };
    });

    await waitFor(() => engine.get('m1')?.state === 'on_hold');
    const snap = engine.get('m1')!;
    assert.equal(snap.holdReason, 'errors');
    assert.equal(snap.summary.length, 3200); // previous summary kept
    const errDigest = await engine.waitDigest('m1', 0, 500);
    assert.equal(errDigest?.reason, 'error');
    assert.ok(seatEvents.length > 0);

    await engine.shutdown();
  });

  it('review fix A+B+minor: testsPending clears on result, duplicate tests in round are deduped with note + context ref, meta.tester is seat id', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    const testers = makeSeats().testers;
    runner.queueReply('alice', { result: { ok: true, text: 'Run [[test: node --test a.test.ts]]' } });
    runner.queueReply('bob', { result: { ok: true, text: 'Blind B' } });

    const dTest1 = runner.queueDeferred('t1');
    const dOpen1 = runner.queueDeferred('alice');

    engine.create(makeConfig({ participants: two, testers, rounds: [20, 40] }));
    engine.command('m1', 'start', { type: 'start' });

    await Promise.all([dTest1.waitStarted, dOpen1.waitStarted]);

    // While test is running, hold digest lists it in testsPending
    engine.command('m1', 'hold-1', { type: 'hold', reason: 'checking pending' });
    const holdD = await engine.waitDigest('m1', 0, 500);
    assert.deepEqual(holdD?.testsPending, ['node --test a.test.ts']);

    dOpen1.resolve({ ok: true, text: 'alice turn while hold' });
    dTest1.resolve({ ok: true, text: 'RESULT: PASS\nCOMMAND: node --test a.test.ts\nEXIT: 0' });

    // Once test completes, test digest must NOT list it in testsPending
    const testD = await engine.waitDigest('m1', holdD!.seq, 500);
    assert.equal(testD?.reason, 'test');
    assert.deepEqual(testD?.testsPending, []);

    const firstResult = engine.get('m1')!.messages.find((m) => m.kind === 'test.result')!;
    assert.equal(firstResult.meta?.tester, 't1');
    assert.equal(firstResult.meta?.testerModel, 'deepseek-v41-flash-1017-low');

    // Resume and post enough chatter so firstResult scrolls past last 6 messages, then repeat same test with different whitespace
    const testerCallsBefore = runner.calls.filter((c) => c.mode === 'tools').length;
    runner.queueReply('bob', { result: { ok: true, text: 'chat 1' } });
    runner.queueReply('alice', { result: { ok: true, text: 'chat 2' } });
    runner.queueReply('bob', { result: { ok: true, text: 'chat 3' } });
    runner.queueReply('alice', { result: { ok: true, text: 'chat 4' } });
    runner.queueReply('bob', { result: { ok: true, text: 'chat 5' } });
    runner.queueReply('alice', { result: { ok: true, text: 'chat 6' } });
    runner.queueReply('bob', { result: { ok: true, text: 'Retry [[test:  node   --test  a.test.ts ]]' } });
    const dAfterDup = runner.queueDeferred('alice');

    engine.command('m1', 'resume-1', { type: 'resume' });
    await dAfterDup.waitStarted;

    // Tester must NOT have been called again
    assert.equal(runner.calls.filter((c) => c.mode === 'tools').length, testerCallsBefore);

    const msgs = engine.get('m1')!.messages;
    const dupNote = msgs.find((m) => m.kind === 'note' && m.text.includes(`see #${firstResult.seq}`));
    assert.ok(dupNote);
    assert.equal(dupNote.counted, false);

    // Next turn context must include the referenced test.result even if >6 messages old
    const lastCtx = prompts.turnContexts[prompts.turnContexts.length - 1];
    assert.ok(lastCtx.recent.some((m) => m.seq === firstResult.seq));
    assert.ok(lastCtx.recent.some((m) => m.seq === dupNote.seq));

    dAfterDup.resolve({ ok: true, text: 'done' });
    await engine.shutdown();
  });

  it('review fix C: summarizes on short limit (6 < 10), on hold, and before wrap when >= 3 new counted messages', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    const two = makeSeats().participants.slice(0, 2);
    runner.setDefaultHandler((call) => {
      if (call.prompt.startsWith('summarize:')) {
        return { result: { ok: true, text: `SUMMARY:${call.prompt}` } };
      }
      return { result: { ok: true, text: `msg from ${call.seat.id}` } };
    });

    // Part 1: Short round limit = 6 (< 10) -> summary runs before the budget wrap and the draft digest
    engine.create(makeConfig({ participants: two, testers: [], rounds: [6, 12], checkpointEvery: 20 }));
    engine.command('m1', 'start', { type: 'start' });
    const limitD = await engine.waitDigest('m1', 0, 1000);
    assert.equal(limitD?.reason, 'draft');
    assert.equal(limitD?.counted, 6);
    assert.equal(limitD?.summary, 'SUMMARY:summarize:6');

    // Part 2: second meeting, pause after 4 messages (>= 3), hold -> summary runs before hold digest
    runner.queueReply('alice', { result: { ok: true, text: 'blind a' } });
    runner.queueReply('bob', { result: { ok: true, text: 'blind b' } });
    const d1 = runner.queueDeferred('alice');
    const d2 = runner.queueDeferred('bob');
    const d3 = runner.queueDeferred('alice');
    engine.create(makeConfig({ id: 'm2', participants: two, testers: [], rounds: [20, 40], checkpointEvery: 50 }));
    engine.command('m2', 'start', { type: 'start' });
    await d1.waitStarted;
    d1.resolve({ ok: true, text: 'r2-1' });
    await d2.waitStarted;
    d2.resolve({ ok: true, text: 'r2-2' });
    await d3.waitStarted;

    engine.command('m2', 'hold-r2', { type: 'hold', reason: 'review' });
    const holdD = await engine.waitDigest('m2', 0, 1000);
    assert.equal(holdD?.reason, 'hold');
    assert.equal(holdD?.summary, 'SUMMARY:summarize:4');

    // Part 3: in-flight lands, resume, 2 more messages, then wrap -> summarize runs before prompts.final
    d3.resolve({ ok: true, text: 'r2-5-inflight' });
    await waitFor(() => engine.get('m2')?.counted === 5);

    const d6 = runner.queueDeferred('bob');
    const d7 = runner.queueDeferred('alice');
    const d8 = runner.queueDeferred('bob');
    engine.command('m2', 'res-r2', { type: 'resume' });
    await d6.waitStarted;
    d6.resolve({ ok: true, text: 'r2-6' });
    await d7.waitStarted;
    d7.resolve({ ok: true, text: 'r2-7' });
    await d8.waitStarted;

    const finalsBefore = prompts.finalContexts.length;
    engine.command('m2', 'wrap-r2', { type: 'wrap' });
    const finalD = await engine.waitDigest('m2', holdD!.seq, 1000);
    assert.equal(finalD?.reason, 'draft');
    assert.equal(finalD?.summary, 'SUMMARY:summarize:3');
    assert.ok(prompts.finalContexts.slice(finalsBefore).every((ctx) => ctx.summary === 'SUMMARY:summarize:3'));

    await engine.shutdown();
  });

  it('review fix 1+2+3+4+5: serialized reentrant command, say/blind cannot exceed limit, tests at the limit still land in the draft request', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'farm-review-'));
    const dbPath = join(tmpDir, 'meetings.sqlite');
    try {
      const clock = createFakeClock();
      const runner = createFakeRunner();
      const prompts = createFakePrompts();
      const engine = createMeetingEngine({ dbPath, runner, prompts, now: clock.now });

      // Defect 4: 3 participants, limit 1 -> only 1 blind reply counted, others become overLimit notes
      runner.queueReply('alice', { result: { ok: true, text: 'blind 1' } });
      runner.queueReply('bob', { result: { ok: true, text: 'blind 2' } });
      runner.queueReply('carol', { result: { ok: true, text: 'blind 3' } });
      engine.create(makeConfig({ id: 'm-blind-cap', testers: [], rounds: [1, 10] }));
      engine.command('m-blind-cap', 'start', { type: 'start' });
      const capDigest = await engine.waitDigest('m-blind-cap', 0, 1000);
      assert.equal(capDigest?.reason, 'draft');
      assert.equal(capDigest?.counted, 1);
      const blindSnap = engine.get('m-blind-cap')!;
      assert.equal(blindSnap.counted, 1);
      assert.equal(blindSnap.messages.filter((m) => m.counted).length, 1);
      assert.equal(blindSnap.messages.filter((m) => m.meta?.overLimit === true).length, 2);

      // limit 5 with an in-flight turn + a running test: say is rejected, the limit wraps, the test still lands in the draft request
      const two = makeSeats().participants.slice(0, 2);
      const testers = makeSeats().testers;
      runner.queueReply('alice', { result: { ok: true, text: 'b1 [[test: npm test]]' } });
      runner.queueReply('bob', { result: { ok: true, text: 'b2' } });
      runner.queueReply('alice', { result: { ok: true, text: 'o1' } });
      runner.queueReply('bob', { result: { ok: true, text: 'o2' } });
      const dTest = runner.queueDeferred('t1');
      const dTurn5 = runner.queueDeferred('alice');
      engine.create(makeConfig({ id: 'm-limit-guard', participants: two, testers, rounds: [5, 10] }));
      engine.command('m-limit-guard', 'start', { type: 'start' });
      await Promise.all([dTest.waitStarted, dTurn5.waitStarted]);
      assert.equal(engine.get('m-limit-guard')?.counted, 4);
      assert.equal(engine.get('m-limit-guard')?.inFlight, 1);
      assert.equal(engine.command('m-limit-guard', 'say-queue', { type: 'say', text: 'overbooked' }).ok, false);

      dTurn5.resolve({ ok: true, text: 'turn 5' });
      await waitFor(() => engine.get('m-limit-guard')!.messages.filter((m) => m.kind === 'final').length === 2);
      await delay(20);
      assert.equal(engine.get('m-limit-guard')?.state, 'wrapping');
      assert.equal(engine.command('m-limit-guard', 'say-6', { type: 'say', text: 'too late' }).ok, false);

      dTest.resolve({ ok: true, text: 'RESULT: PASS\nCOMMAND: npm test\nEXIT: 0' });
      await waitFor(() => engine.get('m-limit-guard')?.state === 'drafting');
      const guarded = engine.get('m-limit-guard')!;
      assert.equal(guarded.counted, 5);
      assert.equal(guarded.draft?.tests.length, 1);
      assert.match(guarded.draft?.tests[0].result ?? '', /RESULT: PASS/);

      // Defect 1: reentrant command inside listener does not cause stale dispatch
      runner.queueReply('alice', { result: { ok: true, text: 'b1' } });
      runner.queueReply('bob', { result: { ok: true, text: 'b2' } });
      const dHoldCheck = runner.queueDeferred('alice');
      engine.create(makeConfig({ id: 'm-reentrant', participants: two, testers: [], rounds: [10, 20] }));
      const off = engine.on((ev) => {
        if (ev.meetingId === 'm-reentrant' && ev.type === 'message' && ev.message.text === 'trigger-hold') {
          engine.command('m-reentrant', 'listener-hold', { type: 'hold', reason: 'from listener' });
        }
      });
      engine.command('m-reentrant', 'start', { type: 'start' });
      await dHoldCheck.waitStarted;
      const turnCallsBefore = runner.calls.filter((c) => c.prompt.startsWith('turn:m-reentrant:')).length;
      dHoldCheck.resolve({ ok: true, text: 'trigger-hold' });
      await waitFor(() => engine.get('m-reentrant')?.state === 'on_hold');
      await delay(15);
      // No turn dispatched after listener put it on_hold
      assert.equal(
        runner.calls.filter((c) => c.prompt.startsWith('turn:m-reentrant:')).length,
        turnCallsBefore,
      );
      off();

      await engine.shutdown();

      const engine2 = createMeetingEngine({ dbPath, runner: createFakeRunner(), prompts, now: clock.now });
      assert.equal(engine2.get('m-reentrant')?.state, 'on_hold');
      assert.equal(engine2.get('m-limit-guard')?.state, 'drafting');
      await engine2.shutdown();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('S2c: propose from drafting -> signoff -> all agree -> finalized (author host) + digest + snapshot.plan.finalized, and votes/plan do not count toward limits', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    // Round limit = 3 (blind uses all 3 slots -> limit)
    runner.queueReply('alice', { result: { ok: true, text: 'b1' } });
    runner.queueReply('bob', { result: { ok: true, text: 'b2' } });
    runner.queueReply('carol', { result: { ok: true, text: 'b3' } });

    engine.create(makeConfig({ rounds: [3, 10] }));
    assert.deepEqual(engine.command('m1', 'propose-setup', { type: 'propose', text: 'nope' }), {
      ok: false,
      state: 'setup',
      error: 'illegal: propose in setup',
    });

    engine.command('m1', 'start', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    const beforeDigestSeq = engine.get('m1')!.lastDigestSeq;

    // Queue AGREE votes for all 3 participants (testers should NOT be called)
    runner.queueReply('alice', { result: { ok: true, text: 'AGREE\nLooks solid.' } });
    runner.queueReply('bob', { result: { ok: true, text: 'AGREE\nMy concerns are covered.' } });
    runner.queueReply('carol', { result: { ok: true, text: 'AGREE' } });

    const propRes = engine.command('m1', 'prop-1', { type: 'propose', text: 'Use LRU with 5m TTL' });
    assert.deepEqual(propRes, { ok: true, state: 'signoff' });
    // Idempotent by clientId
    assert.deepEqual(engine.command('m1', 'prop-1', { type: 'propose', text: 'Use LRU with 5m TTL' }), {
      ok: true,
      state: 'signoff',
    });

    const digest = await engine.waitDigest('m1', beforeDigestSeq, 2000);
    assert.ok(digest);
    assert.equal(digest.reason, 'signoff');
    assert.equal(digest.state, 'finalized');

    const snap = engine.get('m1')!;
    assert.equal(snap.state, 'finalized');
    assert.equal(snap.counted, 3); // plan + votes did not increment counted
    assert.ok(snap.plan);
    assert.equal(snap.plan.version, 1);
    assert.equal(snap.plan.text, 'Use LRU with 5m TTL');
    assert.equal(snap.plan.finalized, true);
    assert.equal(snap.plan.author, 'host');
    assert.equal(snap.plan.dissent, undefined);
    assert.equal(snap.plan.votes.length, 3);
    assert.ok(snap.plan.votes.every((v) => v.vote === 'agree'));

    // Testers were never asked to vote
    assert.equal(
      runner.calls.filter((c) => c.prompt.startsWith('signoff:') && (c.seat.id === 't1' || c.seat.id === 't2')).length,
      0,
    );

    // Finalized accepts no commands
    for (const cmd of [
      { type: 'start' },
      { type: 'say', text: 'hi' },
      { type: 'hold' },
      { type: 'resume' },
      { type: 'continue' },
      { type: 'wrap' },
      { type: 'propose', text: 'v2' },
      { type: 'end' },
    ] as const) {
      const r = engine.command('m1', `after-final-${cmd.type}`, cmd);
      assert.equal(r.ok, false);
      assert.equal(r.state, 'finalized');
    }

    await engine.shutdown();
  });

  it('S2c: objection -> drafting v2 with objections + previous; late v3 vote after propose v4 -> note; unclear reply -> object, timeout -> no vote', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });

    runner.queueReply('alice', { result: { ok: true, text: 'b1' } });
    runner.queueReply('bob', { result: { ok: true, text: 'b2' } });
    runner.queueReply('carol', { result: { ok: true, text: 'b3' } });

    engine.create(makeConfig({ rounds: [3, 10], maxRevisions: 5 }));
    engine.command('m1', 'start', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    const d0 = engine.get('m1')!.lastDigestSeq;

    // v1: alice agrees, bob objects, carol gives unclear reply
    runner.queueReply('alice', { result: { ok: true, text: 'AGREE' } });
    runner.queueReply('bob', { result: { ok: true, text: 'OBJECT: Add circuit breaker\nToo risky without it.' } });
    runner.queueReply('carol', { result: { ok: true, text: 'I have some thoughts about this plan maybe.' } });

    engine.command('m1', 'prop-v1', { type: 'propose', text: 'Plan v1' });
    const d1 = await engine.waitDigest('m1', d0, 2000);
    assert.ok(d1);
    assert.equal(d1.reason, 'draft');
    assert.equal(d1.state, 'drafting');
    assert.equal(d1.draft?.version, 2);
    assert.equal(d1.draft?.previous, 'Plan v1');
    assert.deepEqual(d1.draft?.objections.map((o) => o.seat), ['bob', 'carol']);
    assert.match(d1.draft?.objections[0].note ?? '', /Add circuit breaker/);

    const snap1 = engine.get('m1')!;
    assert.equal(snap1.state, 'drafting');
    assert.deepEqual(snap1.draft, d1.draft);
    assert.equal(snap1.plan?.version, 1);
    assert.equal(snap1.plan?.finalized, false);
    const bobV1 = snap1.plan?.votes.find((v) => v.seat === 'bob');
    assert.equal(bobV1?.vote, 'object');
    assert.match(bobV1?.note ?? '', /Add circuit breaker/);
    const carolV1 = snap1.plan?.votes.find((v) => v.seat === 'carol');
    assert.equal(carolV1?.vote, 'object');
    assert.equal(carolV1?.note, 'unclear vote: I have some thoughts about this plan maybe.');

    // v2: bob times out -> no vote (not an objection); carol's real objection drives v3
    runner.queueReply('alice', { result: { ok: true, text: 'AGREE' } });
    runner.queueReply('bob', { result: { ok: false, text: '', error: 'run timed out after 180000ms' } });
    runner.queueReply('carol', { result: { ok: true, text: 'OBJECT: name the owner' } });

    engine.command('m1', 'prop-v2', { type: 'propose', text: 'Plan v2' });
    const d2 = await engine.waitDigest('m1', d1.seq, 2000);
    assert.ok(d2);
    assert.equal(d2.reason, 'draft');
    assert.equal(d2.draft?.version, 3);
    assert.equal(d2.state, 'drafting');
    const bobV2 = engine.get('m1')!.plan?.votes.find((v) => v.seat === 'bob');
    assert.equal(bobV2?.vote, 'none');
    assert.equal(bobV2?.note, 'no vote (timeout)');
    assert.deepEqual(d2.draft?.objections.map((o) => o.seat), ['carol']);

    // v3: deferred carol for v3, then propose v4 before carol finishes -> late v3 vote becomes note
    runner.queueReply('alice', { result: { ok: true, text: 'AGREE' } });
    runner.queueReply('bob', { result: { ok: true, text: 'AGREE' } });
    const dCarolV3 = runner.queueDeferred('carol', undefined, { ok: true, text: 'AGREE late v3' });

    engine.command('m1', 'prop-v3', { type: 'propose', text: 'Plan v3' });
    await dCarolV3.waitStarted;
    await waitFor(() => (engine.get('m1')?.plan?.votes.length ?? 0) === 2);

    // Propose v4 while carol v3 is still in flight
    runner.queueReply('alice', { result: { ok: true, text: 'AGREE' } });
    runner.queueReply('bob', { result: { ok: true, text: 'AGREE' } });
    runner.queueReply('carol', { result: { ok: true, text: 'AGREE' } });

    engine.command('m1', 'prop-v4', { type: 'propose', text: 'Plan v4' });
    const d4 = await engine.waitDigest('m1', d2.seq, 2000);
    assert.ok(d4);
    assert.equal(d4.state, 'finalized');

    const snap4 = engine.get('m1')!;
    assert.equal(snap4.plan?.version, 4);
    assert.equal(snap4.plan?.finalized, true);
    const lateNote = snap4.messages.find((m) => m.kind === 'note' && m.from === 'carol' && m.text === 'AGREE late v3');
    assert.ok(lateNote);
    assert.equal(lateNote.counted, false);

    // ended rejects propose and all commands
    runner.queueReply('alice', { result: { ok: true, text: 'b1' } });
    runner.queueReply('bob', { result: { ok: true, text: 'b2' } });
    runner.queueReply('carol', { result: { ok: true, text: 'b3' } });
    engine.create(makeConfig({ id: 'm2' }));
    engine.command('m2', 's', { type: 'start' });
    engine.command('m2', 'e', { type: 'end' });
    assert.deepEqual(engine.command('m2', 'p', { type: 'propose', text: 'after end' }), {
      ok: false,
      state: 'ended',
      error: 'illegal: propose in ended',
    });

    await engine.shutdown();
  });

  it('S2c: prompts.signoff includes agenda, role, summary, recent messages, and gives reviewers the whole plan', () => {
    const cfg = makeConfig();
    const seat = cfg.participants[0];
    const longPlan = 'X'.repeat(9000);
    const out = realPrompts.signoff(cfg, seat, {
      plan: longPlan,
      version: 2,
      summary: 'Key agreement on LRU',
      recent: [{ seq: 1, from: 'bob', kind: 'message', text: 'Ship it', ts: 1, round: 1, counted: true }],
    });
    assert.match(out, /Pick cache eviction strategy/);
    assert.match(out, /\(architect\)/);
    assert.match(out, /version 2/);
    assert.match(out, /Key agreement on LRU/);
    assert.match(out, /\[#1 bob\] Ship it/);
    assert.ok(out.includes('X'.repeat(9000)));
  });
});

describe('review fixes', () => {
  it('a directed host question reaches only its addressee; others stay queued for theirs', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    runner.setDefaultHandler(() => ({ result: { ok: true, text: 'noted' } }));
    const prompts = createFakePrompts();
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts, now: clock.now });
    for (const id of ['alice', 'bob', 'carol']) runner.queueReply(id, { result: { ok: true, text: `blind ${id}` } });
    const firstOpen = runner.queueDeferred('alice');
    engine.create(makeConfig({ testers: [], rounds: [40] }));
    engine.command('m1', 'start', { type: 'start' });
    await firstOpen.waitStarted;                     // meeting is open with alice's turn in flight
    assert.equal(engine.command('m1', 'hold', { type: 'hold' }).ok, true);
    firstOpen.resolve({ ok: true, text: 'alice speaks' });
    await waitFor(() => engine.get('m1')?.state === 'on_hold' && engine.get('m1')?.inFlight === 0);
    assert.equal(engine.command('m1', 'q-bob', { type: 'say', from: 'host', to: 'bob', text: 'Q-for-bob' }).ok, true);
    assert.equal(engine.command('m1', 'q-carol', { type: 'say', from: 'host', to: 'carol', text: 'Q-for-carol' }).ok, true);
    engine.command('m1', 'resume', { type: 'resume' });
    await waitFor(() => prompts.turnContexts.some((c) => c.question?.includes('Q-for-carol')));
    const withQ = prompts.turnContexts.filter((c) => c.question);
    const bobQ = withQ.find((c) => c.question!.includes('Q-for-bob'))!;
    const carolQ = withQ.find((c) => c.question!.includes('Q-for-carol'))!;
    assert.equal(bobQ.seatId, 'bob');
    assert.ok(!bobQ.question!.includes('Q-for-carol'));
    assert.equal(carolQ.seatId, 'carol');
    assert.ok(!carolQ.question!.includes('Q-for-bob'));
    await engine.shutdown();
  });

  it('refuses a proposal too long for reviewers to see in full', async () => {
    const clock = createFakeClock();
    const runner = createFakeRunner();
    runner.setDefaultHandler(() => ({ result: { ok: true, text: 'ok [ready]' } }));
    const engine = createMeetingEngine({ dbPath: ':memory:', runner, prompts: createFakePrompts(), now: clock.now });
    engine.create(makeConfig({ testers: [], rounds: [40] }));
    engine.command('m1', 'start', { type: 'start' });
    await waitFor(() => engine.get('m1')?.state === 'drafting');
    const res = engine.command('m1', 'p-long', { type: 'propose', text: 'x'.repeat(60_001) });
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /reviewers must see all of it/);
    assert.equal(engine.command('m1', 'p-ok', { type: 'propose', text: 'short plan' }).ok, true);
    await engine.shutdown();
  });
});
