import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createApi } from '../../src/api.ts';
import type { MeetingEngine, Runner, RunRecord, RunSpec } from '../../src/core/contracts-s2.ts';
import type { AccountRecord } from '../../src/core/types.ts';

function makeHarness(cwd: string) {
  const accounts = new Map<string, AccountRecord>([
    ['claude:default', { id: 'claude:default', provider: 'claude', label: 'Claude' }],
    ['agy:1', { id: 'agy:1', provider: 'agy', label: 'AGY' }],
    ['mirai', { id: 'mirai', provider: 'mirai', label: 'GPT · Mirai' }],
    ['cursor', { id: 'cursor', provider: 'cursor', label: 'Cursor' }],
  ]);
  const enabledMap = new Map<string, boolean>();
  const startedRuns: RunSpec[] = [];
  const createdMeetings: string[] = [];

  const runner: Runner = {
    start(spec: RunSpec): RunRecord {
      startedRuns.push(spec);
      return {
        id: spec.requestId,
        spec: { ...spec, promptChars: spec.prompt.length },
        status: 'running',
        startedAt: Date.now(),
        tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
      };
    },
    cancel: () => true,
    get: () => undefined,
    list: () => [],
    wait: async () => { throw new Error('unused'); },
    onUpdate: () => () => {},
    shutdown: async () => {},
  };

  const engine: MeetingEngine = {
    create(cfg) { createdMeetings.push(cfg.id); },
    command() { return { ok: true }; },
    get: (id) => createdMeetings.includes(id) ? ({ config: { id } } as never) : undefined,
    list: () => [],
    waitDigest: async () => null,
    on: () => () => {},
    shutdown: async () => {},
  };

  const api = createApi({
    runner,
    engine,
    claudeDirs: () => new Map(),
    refreshUsage: async () => accounts.size,
    defaultCwd: cwd,
    onMeetingCreated: () => {},
    isEnabled: (id) => enabledMap.get(id) !== false,
    setAccountEnabled: async (id, enabled) => {
      const acc = accounts.get(id);
      if (!acc) return null;
      enabledMap.set(id, enabled);
      const updated: AccountRecord = enabled ? { ...acc, enabled: true } : { ...acc, enabled: false };
      accounts.set(id, updated);
      return updated;
    },
  });

  return { api, startedRuns, createdMeetings };
}

describe('api account switches', () => {
  it('toggles account enabled state and rejects unknown id or invalid body', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-api-'));
    try {
      const { api } = makeHarness(dir);

      const badBody = await api('POST', '/accounts/agy:1/enabled', { enabled: 'false' }, {});
      assert.equal(badBody.status, 400);

      const missing = await api('POST', '/accounts/nope/enabled', { enabled: false }, {});
      assert.equal(missing.status, 404);

      const off = await api('POST', '/accounts/agy%3A1/enabled', { enabled: false }, {});
      assert.equal(off.status, 200);
      assert.deepEqual(off.body, {
        ok: true,
        account: { id: 'agy:1', provider: 'agy', label: 'AGY', enabled: false },
      });

      const on = await api('POST', '/accounts/agy:1/enabled', { enabled: true }, {});
      assert.equal(on.status, 200);
      assert.equal((on.body as { ok: boolean; account: AccountRecord }).account.enabled, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('POST /runs returns 409 when resolved account is switched off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-api-'));
    try {
      const { api, startedRuns } = makeHarness(dir);

      await api('POST', '/accounts/agy:1/enabled', { enabled: false }, {});

      const res = await api('POST', '/runs', { seat: 'hydrogen', prompt: 'hello', cwd: dir }, {});
      assert.equal(res.status, 409);
      assert.deepEqual(res.body, { error: 'account agy:1 is switched off' });
      assert.equal(startedRuns.length, 0);

      await api('POST', '/accounts/agy:1/enabled', { enabled: true }, {});
      const okRes = await api('POST', '/runs', { seat: 'hydrogen', prompt: 'hello', cwd: dir }, {});
      assert.equal(okRes.status, 200);
      assert.equal(startedRuns.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('POST /meetings returns 409 when any participant or tester account is switched off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-api-'));
    try {
      const { api, createdMeetings } = makeHarness(dir);

      // Switched-off participant
      await api('POST', '/accounts/mirai/enabled', { enabled: false }, {});
      const pRes = await api('POST', '/meetings', {
        title: 'Test',
        agenda: 'Check',
        participants: ['sonnet', 'terra'],
        cwd: dir,
        start: false,
      }, {});
      assert.equal(pRes.status, 409);
      assert.deepEqual(pRes.body, { error: 'account mirai is switched off' });
      assert.equal(createdMeetings.length, 0);

      // Re-enable participant, switch off tester
      await api('POST', '/accounts/mirai/enabled', { enabled: true }, {});
      await api('POST', '/accounts/cursor/enabled', { enabled: false }, {});
      const tRes = await api('POST', '/meetings', {
        title: 'Test',
        agenda: 'Check',
        participants: ['sonnet', 'terra'],
        testers: ['deepseek-low'],
        cwd: dir,
        start: false,
      }, {});
      assert.equal(tRes.status, 409);
      assert.deepEqual(tRes.body, { error: 'account cursor is switched off' });
      assert.equal(createdMeetings.length, 0);

      // Re-enable tester -> succeeds
      await api('POST', '/accounts/cursor/enabled', { enabled: true }, {});
      const okRes = await api('POST', '/meetings', {
        title: 'Test',
        agenda: 'Check',
        participants: ['sonnet', 'terra'],
        cwd: dir,
        start: false,
      }, {});
      assert.equal(okRes.status, 200);
      assert.equal(createdMeetings.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
