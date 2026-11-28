import { it } from 'node:test';
import assert from 'node:assert/strict';
import { prompts } from '../../src/meeting/prompts.ts';
import type { MeetingConfig, Seat } from '../../src/core/contracts-s2.ts';

const seat: Seat = { id: 'a', name: 'A', role: 'reviewer', provider: 'gpt', model: 'm', accountId: 'gpt:default' };
const cfg: MeetingConfig = { id: 'm', title: 'Title', agenda: 'Agenda', evidence: 'Notes', evidenceFiles: ['src/a.ts'], outcome: 'fix', participants: [seat], testers: [seat], rounds: [60], cwd: '/repo', testCwd: '/worktree', checkpointEvery: 20, turnTimeoutMs: 1, testTimeoutMs: 1 };

it('gives participants a light evidence-based charter and context', () => {
  for (const text of [prompts.blind(cfg, seat), prompts.turn(cfg, seat, { summary: 'summary', recent: [], question: 'Question?', round: 1, counted: 2, limit: 60 }), prompts.final(cfg, seat, { summary: '', recent: [] })]) {
    for (const value of ['Title', 'Agenda', 'fix', '@a (reviewer)', '/repo', 'src/a.ts', 'Host notes', '[[test:', '[ready]', 'file:line']) assert.ok(text.includes(value), value);
    assert.doesNotMatch(text, /HARD LIMIT|cut off|exactly these five lines/);
  }
  assert.match(prompts.blind({ ...cfg, testers: [], evidenceFiles: [] }, seat), /There are no testers/);
});

it('prepares constrained tests and revision drafts', () => {
  assert.match(prompts.tester(cfg, seat, { from: 'a', text: 'check' }), /RESULT: PASS\|FAIL\|ERROR/);
  const draft = prompts.draft(cfg, seat, { summary: 'summary', request: { version: 2, outcome: 'fix', finals: [{ seat: 'a', text: 'position' }], tests: [{ seq: 4, tester: 'a', request: 'check', result: 'pass' }], previous: 'old', objections: [{ seat: 'a', note: 'risk' }], deadline: 1 } });
  for (const value of ['Outcome', 'Alternatives considered', 'Risks / open questions', 'diff-level', '#4', 'old', 'risk', 'Output only the document']) assert.ok(draft.includes(value), value);
});
