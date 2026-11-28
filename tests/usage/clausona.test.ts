import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClausona } from '../../src/usage/clausona.ts';

const now = Date.parse('2026-11-28T08:00:00Z');
const sample = [
  { name: 'claude:default', tool: 'claude', email: 'someone@example.com', orgName: 'Org', configDir: '/h/.claude', isPrimary: true, plan: 'Team',
    quota: { session: { usedPercent: 12, resetsAt: '2026-11-28T09:40:00Z' }, weekly: { usedPercent: 4, resetsAt: '2026-12-04T07:00:00Z' },
      scopedLimits: [{ usedPercent: 0, resetsAt: '2026-12-04T07:00:00Z', label: 'Fable' }], state: 'ok', fetchedAt: now - 60_000 } },
  { name: 'claude:ir', tool: 'claude', configDir: '/h/.claude-ir', plan: 'Team',
    quota: { session: { usedPercent: 16, resetsAt: null }, weekly: { usedPercent: 34, resetsAt: '2026-12-01T08:00:00Z' }, state: 'ok', fetchedAt: now - 20 * 60_000 } },
  { name: 'codex:work', tool: 'codex', quota: null },
  { name: 'weird', tool: 'other' },
];

test('maps profiles, keeps quota windows, drops personal fields', () => {
  const out = parseClausona(sample, now);
  assert.equal(out.length, 3);
  const [a, b, c] = out;
  assert.equal(a.id, 'claude:default'); assert.equal(a.label, 'Claude'); assert.equal(a.main, true);
  assert.equal(a.quota!.session!.usedPercent, 12); assert.equal(a.quota!.scoped![0].label, 'Fable'); assert.equal(a.quota!.state, 'ok');
  assert.equal(b.label, 'Claude IR'); assert.equal(b.quota!.state, 'stale'); assert.equal(b.quota!.session!.resetsAt, null);
  assert.equal(c.provider, 'gpt'); assert.equal(c.id, 'gpt:work'); assert.equal(c.quota!.state, 'unknown');
  const text = JSON.stringify(out);
  assert.ok(!text.includes('@') && !text.includes('orgName') && !text.includes('"Org"'));
});

test('garbage in → empty out', () => {
  assert.deepEqual(parseClausona(null, now), []);
  assert.deepEqual(parseClausona({}, now), []);
});

test('codex:<name> profiles map to gpt:<name> accounts', () => {
  const out = parseClausona([{ name: 'codex:ir', tool: 'codex', plan: 'Team', configDir: '/h/.codex-ir', email: 'x@y.z',
    quota: { session: { usedPercent: 3, resetsAt: '2026-11-28T10:00:00Z' }, weekly: { usedPercent: 9, resetsAt: null }, state: 'ok', fetchedAt: now } }], now);
  assert.equal(out[0].id, 'gpt:ir'); assert.equal(out[0].provider, 'gpt'); assert.equal(out[0].label, 'GPT IR');
  assert.equal(out[0].quota!.weekly!.usedPercent, 9); assert.ok(!JSON.stringify(out).includes('@'));
});
