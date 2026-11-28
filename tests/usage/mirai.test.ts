import { test } from 'node:test';
import assert from 'node:assert/strict';
import { miraiReading } from '../../src/usage/mirai.ts';
test('maps token quota to a % used Quota window with exact note', () => {
  const r = miraiReading({ used: 1446721, granted: 10000000, available: 8553279, expiresAt: 1795922863, name: 'Mirai redeem GPT_10M' }, 1)!;
  assert.equal(r.quota!.weekly!.usedPercent, 14.5); assert.equal(r.quota!.weekly!.label, 'Quota');
  assert.equal(r.plan, 'GPT 10M'); assert.equal(r.note, '1.45M / 10M used');
  assert.equal(miraiReading(null, 1), null); assert.equal(miraiReading({ used: 1, granted: 0, available: 0, expiresAt: null }, 1), null);
});
