import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { museReading } from '../../src/usage/muse.ts';

describe('museReading', () => {
  it('maps weekly plan usage and the token pack', () => {
    const r = museReading({ ok: true, tier: 'Muse Free', percentUsed: 13, resetsAt: 1796269413, topupBalance: 30_000_000, topupTotal: 40_000_000, topupLabel: '25% used' }, 1);
    assert.deepEqual(r.quota.weekly, { usedPercent: 13, resetsAt: '2026-12-03T03:43:33.000Z', label: 'Weekly' });
    assert.deepEqual(r.quota.scoped, [{ usedPercent: 25, resetsAt: null, label: 'Tokens' }]);
    assert.equal(r.quota.session, undefined);
    assert.equal(r.plan, 'Muse Free');
    assert.match(r.note ?? '', /tokens: 25% used/);
  });

  it('marks an expired login or a changed action as expired, other failures as unknown', () => {
    assert.equal(museReading({ ok: false, error: 'muse login expired (HTTP 403)' }, 1).quota.state, 'expired');
    assert.equal(museReading({ ok: false, error: 'usage action changed (HTTP 404)' }, 1).quota.state, 'expired');
    assert.equal(museReading({ ok: false, error: 'TimeoutError' }, 1).quota.state, 'unknown');
  });
});
