import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mapClaudeHook } from '../../src/ingest/claude.ts';
import { agentKey, decayAgent, displayName, reduceAgent } from '../../src/ingest/reduce.ts';
import type { AgentEvent, AgentRecord } from '../../src/core/types.ts';

const FIXTURE_PATH = path.resolve(import.meta.dirname, '../fixtures/claude/hooks-run1.jsonl');

function makeEvent(overrides: Partial<AgentEvent> = {}): AgentEvent {
  return {
    id: 'claude:default:sess1234:test:1',
    ts: 1000,
    source: 'hook',
    provider: 'claude',
    accountId: 'default',
    sessionId: 'sess1234',
    kind: 'session.start',
    ...overrides,
  };
}

describe('reduceAgent & decayAgent', () => {
  it('a lone subagent.stop creates nothing; a known subagent is ended by it', () => {
    const stop = makeEvent({ id: 's1', kind: 'subagent.stop', agentId: 'ghost', ts: 1000 });
    assert.equal(reduceAgent(undefined, stop, 1000), null);
    const started = reduceAgent(undefined, makeEvent({ id: 's0', kind: 'subagent.start', agentId: 'a1', agentType: 'Explore', ts: 900 }), 900)!;
    const done = reduceAgent(started, { ...stop, agentId: 'a1' }, 1000)!;
    assert.equal(done.status, 'done');
    assert.equal(done.ended, true);
  });

  it('a resumed session (activity after session.end) is no longer ended', () => {
    const ended = reduceAgent(undefined, makeEvent({ kind: 'session.end', ts: 1000 }), 1000)!;
    assert.equal(ended.ended, true);
    const back = reduceAgent(ended, makeEvent({ id: 'x2', kind: 'prompt', text: 'carry on', ts: 2000 }), 2000)!;
    assert.equal(back.ended, false);
    assert.equal(back.status, 'working');
  });

  it('replays hooks-run1.jsonl into one boss (done -> idle+ended) and one subagent (done)', () => {
    const lines = fs.readFileSync(FIXTURE_PATH, 'utf8').trim().split('\n');
    const records = new Map<string, AgentRecord>();
    let sawBossDoneBeforeSessionEnd = false;

    lines.forEach((line, i) => {
      const payload = JSON.parse(line);
      const events = mapClaudeHook(payload, { accountId: 'default', now: 10_000 + i * 100 });
      for (const ev of events) {
        const key = agentKey(ev);
        const next = reduceAgent(records.get(key), ev, ev.ts);
        assert.ok(next !== null);
        records.set(key, next);
        if (next.isBoss && ev.kind === 'turn.stop') {
          assert.equal(next.status, 'done');
          sawBossDoneBeforeSessionEnd = true;
        }
      }
    });

    assert.ok(sawBossDoneBeforeSessionEnd);
    assert.equal(records.size, 2);

    const boss = [...records.values()].find((r) => r.isBoss);
    const sub = [...records.values()].find((r) => !r.isBoss);
    assert.ok(boss);
    assert.ok(sub);

    assert.equal(boss.name, 'Boss 5b8c');
    assert.equal(boss.status, 'idle');
    assert.equal(boss.ended, true);
    assert.deepEqual(boss.files, ['README.md']);

    assert.equal(sub.bossKey, boss.key);
    assert.equal(sub.status, 'done');
    assert.equal(sub.ended, true);
    assert.equal(sub.name, displayName(sub.key, false));
  });

  it('transitions permission.wait -> waiting, then tool.post -> working with pendingPermission cleared', () => {
    const t0 = 1000;
    const r1 = reduceAgent(
      undefined,
      makeEvent({ ts: t0, kind: 'permission.wait', tool: { name: 'Bash', useId: 'perm:Bash', summary: 'Bash: ls' } }),
      t0,
    );
    assert.ok(r1);
    assert.equal(r1.status, 'waiting');
    assert.equal(r1.pendingPermission, 'perm:Bash');

    const r2 = reduceAgent(
      r1,
      makeEvent({ ts: t0 + 10, kind: 'tool.post', tool: { name: 'Bash', useId: 'tu1', summary: 'Bash: ls' } }),
      t0 + 10,
    );
    assert.ok(r2);
    assert.equal(r2.status, 'working');
    assert.equal(r2.pendingPermission, undefined);
  });

  it('rejects late status-bearing events (older ts) but still applies usage events', () => {
    const r1 = reduceAgent(undefined, makeEvent({ ts: 2000, kind: 'prompt', text: 'do work' }), 2000);
    assert.ok(r1);
    assert.equal(r1.status, 'working');

    const late = reduceAgent(r1, makeEvent({ ts: 1500, kind: 'turn.stop' }), 2100);
    assert.equal(late, null);

    const usage = reduceAgent(
      r1,
      makeEvent({
        ts: 1500,
        kind: 'usage',
        tokens: { in: 10, out: 20, cacheRead: 30, cacheWrite: 5 },
      }),
      2200,
    );
    assert.ok(usage);
    assert.equal(usage.status, 'working');
    assert.equal(usage.lastEventTs, 2000);
    assert.deepEqual(usage.tokens, { in: 10, out: 20, cacheRead: 30, cacheWrite: 5 });
  });

  it('decays working/thinking/error after 10 min, done after 2 min, and leaves waiting/idle unchanged', () => {
    const base = reduceAgent(undefined, makeEvent({ ts: 1000, kind: 'prompt', text: 'work' }), 1000)!;
    assert.equal(decayAgent(base, 1000 + 10 * 60_000), null);
    const decayedWork = decayAgent(base, 1000 + 10 * 60_000 + 1);
    assert.equal(decayedWork?.status, 'idle');

    const doneRec = reduceAgent(base, makeEvent({ ts: 2000, kind: 'turn.stop' }), 2000)!;
    assert.equal(decayAgent(doneRec, 2000 + 30_000), null);
    const decayedDone = decayAgent(doneRec, 2000 + 30_000 + 1);
    assert.equal(decayedDone?.status, 'idle');

    const errRec = reduceAgent(base, makeEvent({ ts: 3000, kind: 'tool.fail', error: 'boom' }), 3000)!;
    assert.equal(decayAgent(errRec, 3000 + 10 * 60_000 + 1)?.status, 'idle');

    const waitRec = reduceAgent(base, makeEvent({ ts: 4000, kind: 'permission.wait' }), 4000)!;
    assert.equal(decayAgent(waitRec, 4000 + 60 * 60_000), null);
  });

  it('sets title once from first human prompt and preserves startedAt', () => {
    const r0 = reduceAgent(undefined, makeEvent({ ts: 1000, kind: 'session.start' }), 1000)! as AgentRecord & { title?: string; startedAt?: number };
    assert.equal(r0.title, undefined);
    assert.equal(r0.startedAt, 1000);

    const r1 = reduceAgent(r0, makeEvent({ ts: 1500, kind: 'prompt', text: '<task-notification> <task-id>abc</task-id> <tool-use-id>t1</tool-use-id> <output-file>' }), 1500)! as AgentRecord & { title?: string; startedAt?: number };
    assert.equal(r1.title, undefined);

    const r2 = reduceAgent(r1, makeEvent({ ts: 2000, kind: 'prompt', text: 'Fix the three Boss Room bugs' }), 2000)! as AgentRecord & { title?: string; startedAt?: number };
    assert.equal(r2.title, 'Fix the three Boss Room bugs');
    assert.equal(r2.task, 'Fix the three Boss Room bugs');
    assert.equal(r2.startedAt, 1000);

    const r3 = reduceAgent(r2, makeEvent({ ts: 3000, kind: 'prompt', text: 'Second user prompt' }), 3000)! as AgentRecord & { title?: string; startedAt?: number };
    assert.equal(r3.title, 'Fix the three Boss Room bugs');
    assert.equal(r3.task, 'Second user prompt');
    assert.equal(r3.startedAt, 1000);
  });
});
