import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyUsage, agyQuota } from '../../src/usage/agy.ts';

const sample = `Gemini Models\tWeekly Limit Remaining\t83%\t2026-12-03T07:19:51Z
Gemini Models\tFive Hour Limit Remaining\t95%\t2026-11-28T12:18:42Z
Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z
Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z
`;
test('parses /usage rows; epoch reset = not started', () => {
  const p = parseAgyUsage(sample);
  assert.equal(p.length, 4);
  assert.deepEqual(p[1], { pool: 'Gemini Models', window: 'session', remaining: 95, resetsAt: '2026-11-28T12:18:42.000Z' });
  assert.equal(p[2].resetsAt, null);
});
test('Gemini pool → main windows as % used; others scoped', () => {
  const q = agyQuota(parseAgyUsage(sample), 1)!;
  assert.equal(q.session!.usedPercent, 5); assert.equal(q.weekly!.usedPercent, 17);
  assert.equal(q.scoped!.length, 2); assert.equal(q.state, 'ok');
  assert.equal(agyQuota([], 1)!.state, 'unknown');
  assert.deepEqual(parseAgyUsage('garbage\nno tabs here'), []);
});
