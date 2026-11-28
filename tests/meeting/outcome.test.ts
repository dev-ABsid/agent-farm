import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderOutcome } from '../../src/meeting/outcome.ts';
import type { MeetingSnapshot } from '../../src/core/contracts-s2.ts';

const seat = (id: string, model: string) => ({ id, name: id, provider: 'claude' as const, model, accountId: 'claude:default' });

function snap(over: Partial<MeetingSnapshot['plan']> = {}): MeetingSnapshot {
  return {
    config: {
      id: 'm-1', title: 'Fix stderr buffer', agenda: 'Bound the stderr buffer.', evidenceChars: 0, outcome: 'fix',
      participants: [seat('haiku', 'claude-haiku-5-5'), seat('deepseek', 'deepseek-v41')], testers: [seat('t1', 'claude-haiku-5-5')],
      rounds: [10], cwd: '/p', testCwd: '/w', checkpointEvery: 5, turnTimeoutMs: 1, testTimeoutMs: 1,
    },
    state: 'finalized', round: 1, counted: 4, limit: 10, inFlight: 0, seats: [], summary: '', lastDigestSeq: 3,
    messages: [
      { seq: 1, from: 'haiku', kind: 'message', text: 'drop it', ts: 1, round: 1, counted: true },
      { seq: 2, from: 'haiku', kind: 'test.request', text: 'flood stderr | measure', ts: 2, round: 1, counted: false },
      { seq: 3, from: 't1', kind: 'test.result', text: 'RESULT: FAIL — grows 2.5 GiB\nCOMMAND: node x', ts: 3, round: 1, counted: false, meta: { requestSeq: 2 } },
    ],
    plan: { version: 2, text: '## Outcome\nDrop oversized lines.', finalized: true, author: 'host',
      votes: [{ seat: 'haiku', vote: 'agree', note: 'ok' }, { seat: 'deepseek', vote: 'object', note: 'keep a marker' }, { seat: 'muse', vote: 'none', note: 'no vote (timeout)' }],
      dissent: [{ seat: 'deepseek', note: 'keep a marker' }], ...over },
  };
}

describe('renderOutcome', () => {
  it('puts the document first, then votes, dissent, test evidence and meeting facts', () => {
    const md = renderOutcome(snap(), new Date('2026-11-28T10:00:00Z'));
    assert.match(md, /^# Fix stderr buffer/);
    assert.match(md, /\*\*Bug fix\*\* · v2 · finalized · 1 agreed · 1 objected · 1 no vote · written by the host/);
    assert.ok(md.indexOf('## Outcome') < md.indexOf('## Votes'));
    assert.match(md, /\| deepseek \| deepseek-v41 \| OBJECT \| keep a marker \|/);
    assert.match(md, /## Dissent\n\n- \*\*deepseek:\*\* keep a marker\n/);
    assert.match(md, /\| muse \|  \| NO VOTE \| no vote \(timeout\) \|/);
    assert.match(md, /\*\*#3\*\* RESULT: FAIL — grows 2\.5 GiB — asked by haiku: flood stderr \\\| measure _\(tester: t1\)_/);
    assert.match(md, /1 discussion messages · 1 test results · 1 round · 2 document versions/);
  });

  it('says unanimous only when every participant agreed, and names a fallback drafter', () => {
    const md = renderOutcome(snap({ dissent: [], author: 'sonnet-ir', votes: [{ seat: 'haiku', vote: 'agree', note: '' }, { seat: 'deepseek', vote: 'agree', note: '' }] }), new Date());
    assert.match(md, /agreed by all participants · written by sonnet-ir/);
    assert.doesNotMatch(md, /## Dissent/);
    const noVote = renderOutcome(snap({ dissent: [], votes: [{ seat: 'haiku', vote: 'agree', note: '' }, { seat: 'deepseek', vote: 'none', note: 'no vote (timeout)' }] }), new Date());
    assert.match(noVote, /finalized · 1 agreed · 1 no vote/);
    assert.doesNotMatch(noVote, /agreed by all/);
  });
});
