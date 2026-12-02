import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchCodexLive, liveQuota } from '../../src/usage/codex-live.ts';

const now = Date.UTC(2026, 10, 30, 12);
const secs = (ms: number) => Math.floor(ms / 1000);

test('maps live rate limits, zeroing windows whose reset has passed', () => {
  const q = liveQuota({ rateLimits: { primary: { usedPercent: 12.34, resetsAt: secs(now + 3600_000) }, secondary: { usedPercent: 40, resetsAt: secs(now - 1000) } } }, now)!;
  assert.equal(q.source, 'codex live'); assert.equal(q.session!.usedPercent, 12.3);
  assert.equal(q.session!.resetsAt, new Date(secs(now + 3600_000) * 1000).toISOString());
  assert.deepEqual(q.weekly, { usedPercent: 0, resetsAt: null });
  assert.equal(liveQuota({}, now), null);
});

test('reads the rateLimits reply from a codex app-server and gives up when it never answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'farm-codex-live-'));
  try {
    const ok = join(dir, 'ok.sh'), mute = join(dir, 'mute.sh');
    writeFileSync(ok, `#!/bin/sh\nread a; read b; read c\necho '{"id":1,"result":{}}'\necho '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":0,"resetsAt":${secs(Date.now()) + 18000}}}}}'\nsleep 5\n`);
    writeFileSync(mute, '#!/bin/sh\nsleep 5\n');
    chmodSync(ok, 0o755); chmodSync(mute, 0o755);
    const q = await fetchCodexLive(ok, dir);
    assert.equal(q?.session?.usedPercent, 0); assert.equal(q?.weekly, undefined);
    assert.equal(await fetchCodexLive(mute, dir, 300), null);
    assert.equal(await fetchCodexLive(join(dir, 'missing'), dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
