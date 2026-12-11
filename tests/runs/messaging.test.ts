import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildArgv } from '../../src/runs/argv.ts';
import { createLoops, loopTask } from '../../src/runs/loop.ts';
import { createApi } from '../../src/api.ts';
import { createAgents, AgentError, CANT_MESSAGE, PAUSED_PROMPT } from '../../src/runs/agents.ts';
import type { RunRecord, RunSpec, RunStatus, Runner } from '../../src/core/contracts-s2.ts';

const spec = (o: Partial<RunSpec> = {}): RunSpec => ({ requestId: 'run-abc', provider: 'claude', model: 'm', prompt: 'do X', cwd: '/tmp', accountId: 'claude:default', mode: 'tools', label: 'X', ...o });
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

// a runner whose runs end only when the test says so; every run has a provider session (a resumed run keeps the id it resumed)
function fakeRunner() {
  const started: RunSpec[] = [];
  const recs = new Map<string, RunRecord>();
  const waiters = new Map<string, Array<(r: RunRecord) => void>>();
  const cancelled: string[] = [];
  const finish = (id: string, status: RunStatus = 'done', text?: string) => {
    const r = recs.get(id)!; if (r.status !== 'running') return;
    r.status = status; if (text) r.finalText = text;
    for (const w of waiters.get(id) ?? []) w({ ...r }); waiters.delete(id);
  };
  const runner = {
    start(s: RunSpec) {
      const have = recs.get(s.requestId); if (have) return { ...have };
      started.push(s);
      const { prompt, ...rest } = s;
      const r: RunRecord = { id: s.requestId, spec: { ...rest, promptChars: prompt.length }, status: 'running', startedAt: 0, attempts: 1,
        tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 } as RunRecord['tokens'], sessionId: s.resumeSessionId ?? `sess-${s.requestId}` };
      recs.set(s.requestId, r);
      return { ...r };
    },
    wait(id: string) {
      const r = recs.get(id); if (!r) return Promise.reject(new Error('unknown'));
      if (r.status !== 'running') return Promise.resolve({ ...r });
      return new Promise<RunRecord>((res) => { waiters.set(id, [...(waiters.get(id) ?? []), res]); });
    },
    cancel(id: string) { const r = recs.get(id); if (!r || r.status !== 'running') return false; cancelled.push(id); finish(id, 'cancelled'); return true; },
    get: (id: string) => { const r = recs.get(id); return r ? { ...r, spec: { ...r.spec } } : undefined; },
    list: () => [...recs.values()], onUpdate: () => () => {}, shutdown: async () => {},
  } as unknown as Runner;
  return { runner, started, finish, cancelled, recs };
}

function mkLoop(maxTurns = 5, provider: RunSpec['provider'] = 'claude') {
  const f = fakeRunner();
  const changes: string[] = [];
  const loops = createLoops({ runner: f.runner, quotaUsed: () => null, refreshQuota: async () => {}, doneFilePollMs: 3_600_000, onChange: (l) => changes.push(`${l.state}${l.pauseRequested ? '+p' : ''}:${l.queued ?? 0}`) });
  const l = loops.start(spec({ provider, accountId: `${provider}:default` }), { until: 'DONE', maxTurns });
  return { ...f, loops, id: l.id, changes };
}

describe('messages to a loop', () => {
  it('a queued message is delivered with the next turn, in the same session, before the continue text', async () => {
    const t = mkLoop();
    await settle();
    assert.equal(t.loops.say(t.id, 'use the blue palette').queued, 1);
    assert.equal(t.loops.get(t.id)!.queued, 1);
    assert.match(loopTask(t.loops.get(t.id)!), /1 message queued/);
    assert.equal(t.started.length, 1, 'queueing does not start anything');
    t.finish(`${t.id}-t1`, 'done', 'not done yet');
    await settle();
    assert.equal(t.started.length, 2);
    assert.ok(t.started[1].prompt.startsWith('Message from the user: use the blue palette\n\nContinue the same task.'));
    assert.equal(t.started[1].resumeSessionId, `sess-${t.id}-t1`);
    assert.equal(t.loops.get(t.id)!.queued, 0);
    t.loops.cancel(t.id); await settle();
  });

  it('several queued messages arrive together, oldest first', async () => {
    const t = mkLoop();
    await settle();
    t.loops.say(t.id, 'first'); t.loops.say(t.id, 'second');
    t.finish(`${t.id}-t1`, 'done', 'not done yet'); await settle();
    const p = t.started[1].prompt;
    assert.ok(p.indexOf('Message from the user: first') < p.indexOf('Message from the user: second'));
    assert.ok(p.indexOf('Message from the user: second') < p.indexOf('Continue the same task'));
    t.loops.cancel(t.id); await settle();
  });

  it('--now ends the turn without stopping the loop, and the next turn starts at once in the same session', async () => {
    const t = mkLoop();
    await settle();
    const r = t.loops.say(t.id, 'change of plan', true);
    assert.equal(r.interrupted, true);
    await settle();
    assert.deepEqual(t.cancelled, [`${t.id}-t1`]);
    assert.notEqual(t.loops.get(t.id)!.state, 'stopped');
    assert.equal(t.started.length, 2);
    assert.equal(t.loops.get(t.id)!.turn, 2, 'the interrupted turn still counts');
    assert.ok(t.started[1].prompt.startsWith('Message from the user: change of plan'));
    assert.equal(t.started[1].resumeSessionId, `sess-${t.id}-t1`);
    t.loops.cancel(t.id); await settle();
    assert.equal(t.loops.get(t.id)!.stopReason, 'cancelled', 'cancel still stops it for good');
  });

  it('--now still respects the turn limit', async () => {
    const t = mkLoop(1);
    await settle();
    t.loops.say(t.id, 'late', true); await settle();
    const l = t.loops.get(t.id)!;
    assert.equal(l.stopReason, 'turn-limit');
    assert.match(l.stopDetail ?? '', /1 turns/);
    assert.equal(t.started.length, 1);
  });

  it('a stopped loop refuses a message', async () => {
    const t = mkLoop();
    await settle();
    t.loops.cancel(t.id); await settle();
    assert.throws(() => t.loops.say(t.id, 'hello'), /has stopped/);
  });
});

describe('pause and resume a loop', () => {
  it('pauses after the current turn, holds with no new turn, and resumes the same session with a message', async () => {
    const t = mkLoop();
    await settle();
    t.loops.pause(t.id);
    assert.equal(t.loops.get(t.id)!.state, 'running');
    assert.equal(t.loops.get(t.id)!.pauseRequested, true);
    assert.match(loopTask(t.loops.get(t.id)!), /pausing after this turn/);
    assert.equal(t.cancelled.length, 0, 'the turn is not cut short');
    t.finish(`${t.id}-t1`, 'done', 'not done yet'); await settle();
    assert.equal(t.loops.get(t.id)!.state, 'paused');
    assert.match(loopTask(t.loops.get(t.id)!), /⏸ paused/);
    await settle(20);
    assert.equal(t.started.length, 1, 'no new turn while paused');
    t.loops.say(t.id, 'queued while paused');
    assert.equal(t.started.length, 1);
    t.loops.resume(t.id, 'ok, carry on');
    await settle();
    assert.equal(t.started.length, 2);
    const p = t.started[1].prompt;
    assert.ok(p.includes('Message from the user: queued while paused') && p.includes('Message from the user: ok, carry on'));
    assert.match(p, /you were paused/);
    assert.equal(t.started[1].resumeSessionId, `sess-${t.id}-t1`);
    assert.equal(t.loops.get(t.id)!.state, 'running');
    t.loops.cancel(t.id); await settle();
  });

  it('pause --now interrupts the turn, and paused time does not use up a turn', async () => {
    const t = mkLoop(1);
    await settle();
    assert.equal(t.loops.pause(t.id, true).interrupted, true);
    await settle();
    assert.equal(t.loops.get(t.id)!.state, 'paused');
    assert.notEqual(t.loops.get(t.id)!.stopReason, 'turn-limit');
    t.loops.resume(t.id); await settle();
    assert.equal(t.started.length, 2, 'the turn the pause cut short did not count against maxTurns');
    assert.equal(t.started[1].resumeSessionId, `sess-${t.id}-t1`);
    t.finish(`${t.id}-t2`, 'done', 'not done yet'); await settle();
    assert.equal(t.loops.get(t.id)!.stopReason, 'turn-limit');
  });

  it('resume on a loop that is not paused is refused; a pause can be taken back before it happens', async () => {
    const t = mkLoop();
    await settle();
    assert.throws(() => t.loops.resume(t.id), /not paused/);
    t.loops.pause(t.id); t.loops.resume(t.id);
    t.finish(`${t.id}-t1`, 'done', 'not done yet'); await settle();
    assert.equal(t.started.length, 2, 'it never paused');
    t.loops.cancel(t.id); await settle();
  });

  it('cancelling a paused loop stops it', async () => {
    const t = mkLoop();
    await settle();
    t.loops.pause(t.id); t.finish(`${t.id}-t1`, 'done', 'not done yet'); await settle();
    assert.equal(t.loops.get(t.id)!.state, 'paused');
    t.loops.cancel(t.id); await settle();
    assert.equal(t.loops.get(t.id)!.state, 'stopped');
    assert.equal(t.loops.get(t.id)!.stopReason, 'cancelled');
  });
});

function mkAgents(overrides: Partial<RunSpec> = {}) {
  const f = fakeRunner();
  const loops = createLoops({ runner: f.runner, quotaUsed: () => null, refreshQuota: async () => {}, doneFilePollMs: 3_600_000 });
  const changed: string[] = []; const errors: string[] = [];
  const agents = createAgents({ runner: f.runner, loops, onChange: (id) => changed.push(id), onError: (id, m) => errors.push(`${id}: ${m}`) });
  const run = f.runner.start(spec({ requestId: 'run-one', label: 'Builder', bossKey: 'boss-1', room: 'dev-1', effort: 'high', browser: { owner: 'run:run-one', token: 'secret' }, ...overrides }));
  return { ...f, loops, agents, changed, errors, run };
}

describe('messages to a plain run', () => {
  it('a finished run gets a follow-up that resumes its session with the same settings', async () => {
    const t = mkAgents();
    t.finish('run-one', 'done', 'all done');
    const r = await t.agents.say('run-one', 'also fix the footer');
    assert.equal(r.mode, 'follow-up');
    const s = t.started.at(-1)!;
    assert.equal(s.requestId, r.followUp);
    assert.equal(s.resumeSessionId, 'sess-run-one');
    assert.ok(s.prompt.startsWith('Message from the user: also fix the footer'));
    assert.equal(s.label, 'Builder · follow-up');
    assert.deepEqual([s.provider, s.accountId, s.model, s.cwd, s.mode, s.bossKey, s.room, s.effort], ['claude', 'claude:default', 'm', '/tmp', 'tools', 'boss-1', 'dev-1', 'high']);
    assert.equal(s.browser, undefined, 'the browser grant is not carried over');
    assert.equal(s.keepSession, true);
    assert.deepEqual(s.retry?.fallbackSeats, [], 'no fallback account: it could not resume the session');
    // a second message goes to the newest follow-up, not to the old run
    t.finish(r.followUp!, 'done');
    const r2 = await t.agents.say('run-one', 'and the header');
    assert.equal(t.started.at(-1)!.resumeSessionId, 'sess-run-one');
    assert.equal(t.started.at(-1)!.label, 'Builder · follow-up');
    assert.notEqual(r2.followUp, r.followUp);
  });

  it('default on a running run: waits for it to end, then resumes it with the message', async () => {
    const t = mkAgents();
    const r = await t.agents.say('run-one', 'when you are done: add tests');
    assert.deepEqual([r.mode, r.queued], ['queued', 1]);
    assert.equal(t.agents.state('run-one').queued, 1);
    assert.equal(t.started.length, 1);
    t.finish('run-one', 'done', 'finished'); await settle();
    assert.equal(t.started.length, 2);
    assert.equal(t.started[1].resumeSessionId, 'sess-run-one');
    assert.ok(t.started[1].prompt.includes('add tests'));
    assert.equal(t.agents.flagsOf('run-one').queued, 0);
  });

  it('a queued message is dropped, with an error logged, if the run fails', async () => {
    const t = mkAgents();
    await t.agents.say('run-one', 'hello');
    t.finish('run-one', 'failed'); await settle();
    assert.equal(t.started.length, 1);
    assert.equal(t.errors.length, 1);
    assert.ok(!t.errors[0].includes('hello'), 'the message text is never logged');
  });

  it('--now stops the run and starts a follow-up in the same session at once', async () => {
    const t = mkAgents();
    const r = await t.agents.say('run-one', 'stop, do Y instead', { now: true });
    assert.equal(r.mode, 'interrupted');
    await settle();
    assert.deepEqual(t.cancelled, ['run-one']);
    assert.equal(t.started.length, 2);
    assert.equal(t.started[1].requestId, r.followUp);
    assert.equal(t.started[1].resumeSessionId, 'sess-run-one');
    assert.ok(t.started[1].prompt.includes('do Y instead'));
    assert.equal(t.errors.length, 0);
  });

  it('refuses agents that cannot resume', async () => {
    const muse = mkAgents({ provider: 'muse', accountId: 'muse' });
    muse.finish('run-one');
    await assert.rejects(muse.agents.say('run-one', 'hi'), (e: unknown) => e instanceof AgentError && e.message === CANT_MESSAGE && e.status === 409);
    await assert.rejects(muse.agents.pause('run-one'), /can't be paused/);
    const text = mkAgents({ mode: 'text' });   // chat-only Claude runs do not keep a session
    await assert.rejects(text.agents.say('run-one', 'hi'), /can't take messages/);
    const mirai = mkAgents({ provider: 'mirai', accountId: 'mirai' });
    mirai.finish('run-one');
    assert.equal((await mirai.agents.say('run-one', 'hi')).mode, 'follow-up');
    await assert.rejects(mirai.agents.say('nope', 'hi'), (e: unknown) => e instanceof AgentError && e.status === 404);
  });

  it('a loop turn id reaches its loop', async () => {
    const f = fakeRunner();
    const loops = createLoops({ runner: f.runner, quotaUsed: () => null, refreshQuota: async () => {}, doneFilePollMs: 3_600_000 });
    const agents = createAgents({ runner: f.runner, loops });
    const l = loops.start(spec(), { until: 'DONE', maxTurns: 3 });
    await settle();
    const r = await agents.say(`${l.id}-t1`, 'hello');
    assert.equal(r.id, l.id);
    assert.equal(loops.get(l.id)!.queued, 1);
    assert.equal(agents.state(`${l.id}-t1`).kind, 'loop');
    loops.cancel(l.id); await settle();
    // once the loop has stopped, its last run is an ordinary finished run: a message resumes it
    const r2 = await agents.say(l.id, 'one more thing');
    assert.equal(r2.mode, 'follow-up');
    assert.equal(f.started.at(-1)!.resumeSessionId, `sess-${l.id}-t1`);
  });
});

describe('pause and resume a plain run', () => {
  it('pause interrupts it and keeps the session; resume starts a follow-up with the paused prompt and any message', async () => {
    const t = mkAgents();
    const p = await t.agents.pause('run-one');
    assert.deepEqual([p.paused, p.interrupted], [true, true]);
    await settle();
    assert.deepEqual(t.cancelled, ['run-one']);
    assert.equal(t.agents.flagsOf('run-one').paused, true);
    assert.equal(t.started.length, 1, 'nothing runs while paused');
    await t.agents.say('run-one', 'while paused');
    assert.equal(t.started.length, 1, 'a message to a paused run waits for the resume');
    assert.equal(t.agents.flagsOf('run-one').queued, 1);
    const r = await t.agents.resume('run-one', 'back to it');
    assert.equal(t.started.length, 2);
    const s = t.started[1];
    assert.equal(s.requestId, r.followUp);
    assert.equal(s.resumeSessionId, 'sess-run-one');
    assert.ok(s.prompt.startsWith(PAUSED_PROMPT));
    assert.ok(s.prompt.includes('Message from the user: while paused') && s.prompt.includes('Message from the user: back to it'));
    assert.equal(t.agents.flagsOf('run-one').paused, false);
    await assert.rejects(t.agents.resume('run-one'), /not paused/);
  });

  it('a run that has not started its session cannot be interrupted yet', async () => {
    const t = mkAgents();
    delete t.recs.get('run-one')!.sessionId;
    await assert.rejects(t.agents.pause('run-one'), /not started its session/);
    await assert.rejects(t.agents.say('run-one', 'now', { now: true }), /not started its session/);
    assert.equal(t.cancelled.length, 0);
  });
});

describe('plain Claude runs keep their session', () => {
  it('tools, read and research runs drop --no-session-persistence; chat-only runs keep it', () => {
    const has = (mode: RunSpec['mode']) => buildArgv(spec({ mode }), { home: '/h' }).args.includes('--no-session-persistence');
    assert.equal(has('tools'), false);
    assert.equal(has('read'), false);
    assert.equal(has('research'), false);
    assert.equal(has('text'), true);
  });
});

describe('agent messaging routes', () => {
  const harness = (withAgents = true) => {
    const f = fakeRunner();
    const loops = createLoops({ runner: f.runner, quotaUsed: () => null, refreshQuota: async () => {}, doneFilePollMs: 3_600_000 });
    const agents = createAgents({ runner: f.runner, loops });
    const api = createApi({ runner: f.runner, engine: {} as never, claudeDirs: () => new Map(), refreshUsage: async () => 0, defaultCwd: '/tmp', onMeetingCreated: () => {},
      isEnabled: () => true, setAccountEnabled: async () => null, loops, ...(withAgents ? { agents } : {}) });
    return { ...f, loops, api };
  };

  it('message, pause and resume a loop over HTTP; errors carry a status and a plain message', async () => {
    const t = harness();
    const l = t.loops.start(spec(), { until: 'DONE', maxTurns: 3 });
    await settle();
    assert.equal((await t.api('POST', `/agents/${l.id}/message`, { text: '  ' }, {})).status, 400);
    const sent = await t.api('POST', `/agents/${l.id}/message`, { text: 'hello', now: true }, {});
    assert.equal(sent.status, 200);
    assert.equal((sent.body as { mode: string }).mode, 'interrupted');
    await settle();
    assert.equal((await t.api('GET', `/agents/${l.id}`, {}, {})).status, 200);
    assert.equal((await t.api('POST', `/agents/${l.id}/pause`, {}, {})).status, 200);
    assert.equal((await t.api('POST', `/agents/${l.id}/resume`, { text: 'go' }, {})).status, 200);
    assert.equal((await t.api('POST', '/agents/nope/message', { text: 'x' }, {})).status, 404);
    t.loops.cancel(l.id); await settle();
  });

  it('refuses a non-resumable agent with 409 and says to start a new run', async () => {
    const t = harness();
    t.runner.start(spec({ requestId: 'run-muse', provider: 'muse', accountId: 'muse' }));
    const r = await t.api('POST', '/agents/run-muse/message', { text: 'hi' }, {});
    assert.equal(r.status, 409);
    assert.equal((r.body as { error: string }).error, CANT_MESSAGE);
  });

  it('answers 501 when messaging is not wired', async () => {
    assert.equal((await harness(false).api('POST', '/agents/x/message', { text: 'hi' }, {})).status, 501);
  });
});
