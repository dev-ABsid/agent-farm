import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createApi } from '../../src/api.ts';
import type { MeetingEngine, Runner, RunRecord, RunSpec } from '../../src/core/contracts-s2.ts';
import type { AccountRecord } from '../../src/core/types.ts';

const BOSS_SID = '69888179-b64d-4b36-86ff-1dd04d205dd5';

function makeHarness(cwd: string, opts: { ideasDir?: string } = {}) {
  const accounts = new Map<string, AccountRecord>([
    ['claude:default', { id: 'claude:default', provider: 'claude', label: 'Claude' }],
    ['agy:1', { id: 'agy:1', provider: 'agy', label: 'AGY' }],
    ['mirai', { id: 'mirai', provider: 'mirai', label: 'GPT · Mirai' }],
    ['cursor', { id: 'cursor', provider: 'cursor', label: 'Cursor' }],
  ]);
  const enabledMap = new Map<string, boolean>();
  const startedRuns: RunSpec[] = [];
  const createdMeetings: string[] = [];
  const dismissed: string[] = [];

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
    bossKeyFor: (sid) => sid === BOSS_SID ? `claude:claude:default:${BOSS_SID}` : undefined,
    dismissBoss: (key) => { if (key !== `claude:claude:default:${BOSS_SID}`) return null; dismissed.push(key); return 2; },
    ...(opts.ideasDir ? { ideasDir: opts.ideasDir } : {}),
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

  return { api, startedRuns, createdMeetings, dismissed };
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

describe('api run boss attribution', () => {
  it('puts a run under the boss whose chat session started it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-api-'));
    try {
      const { api, startedRuns } = makeHarness(dir);
      const base = { provider: 'claude', accountId: 'claude:default', model: 'claude-sonnet-5-5', prompt: 'hi', cwd: dir };
      assert.equal((await api('POST', '/runs', { ...base, bossSession: BOSS_SID }, {})).status, 200);
      assert.equal(startedRuns[0].bossKey, `claude:claude:default:${BOSS_SID}`);
      await api('POST', '/runs', { ...base, bossSession: '00000000-0000-0000-0000-000000000000' }, {});
      assert.equal(startedRuns[1].bossKey, undefined);
      await api('POST', '/runs', { ...base, bossSession: 'not-a-uuid' }, {});
      assert.equal(startedRuns[2].bossKey, undefined);
      await api('POST', '/runs', { ...base, bossKey: 'explicit', bossSession: BOSS_SID }, {});
      assert.equal(startedRuns[3].bossKey, 'explicit');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('api run modes', () => {
  it('accepts tools, research, read and text, defaults to tools, rejects anything else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-api-'));
    try {
      const { api, startedRuns } = makeHarness(dir);
      const base = { provider: 'claude', accountId: 'claude:default', model: 'claude-sonnet-5-5', prompt: 'hi', cwd: dir };
      for (const mode of ['research', 'read', 'text', undefined]) assert.equal((await api('POST', '/runs', { ...base, mode }, {})).status, 200);
      assert.deepEqual(startedRuns.map((r) => r.mode), ['research', 'read', 'text', 'tools']);
      const bad = await api('POST', '/runs', { ...base, mode: 'web' }, {});
      assert.equal(bad.status, 400);
      assert.equal(startedRuns.length, 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('api captchas', () => {
  it('tells agents with tools to report captchas, not text-only ones, and checks the hold owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-api-'));
    try {
      const { api, startedRuns } = makeHarness(dir);
      const base = { provider: 'claude', accountId: 'claude:default', model: 'claude-sonnet-5-5', prompt: 'hi', cwd: dir };
      assert.equal((await api('POST', '/runs', { ...base, owner: 'idea:idea-1' }, {})).status, 200);
      assert.equal((await api('POST', '/runs', { ...base, mode: 'text' }, {})).status, 200);
      assert.match(startedRuns[0].prompt, /\[\[captcha: <url of that page>\]\]/);
      assert.equal(startedRuns[0].owner, 'idea:idea-1');
      assert.equal(startedRuns[1].prompt, 'hi');
      assert.equal((await api('POST', '/runs', { ...base, owner: 'nope' }, {})).status, 400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('api Moonshot sessions', () => {
  it('validates the team, starts scout runs in the Moonshot room under the boss, and lists the session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-api-'));
    try {
      const { api, startedRuns } = makeHarness(dir, { ideasDir: join(dir, 'ideas') });
      const base = { title: 'Library', problem: 'Visits dropped 40%.', cwd: dir };
      assert.equal((await api('POST', '/ideas', { ...base, participants: ['sonnet'] }, {})).status, 400);
      assert.equal((await api('POST', '/ideas', { ...base, participants: ['sonnet', 'nope'] }, {})).status, 400);
      assert.equal((await api('POST', '/ideas', { ...base, participants: ['sonnet', 'haiku'], collideRounds: 9 }, {})).status, 400);
      const r = await api('POST', '/ideas', { ...base, participants: ['sonnet', { alias: 'haiku', effort: 'low' }], places: ['library journals'], bossSession: BOSS_SID }, {});
      assert.equal(r.status, 200);
      const idea = (r.body as { idea: { id: string; seats: { id: string }[]; web: boolean } }).idea;
      assert.deepEqual(idea.seats.map((x) => x.id), ['sonnet', 'haiku']);
      assert.equal(idea.web, true);
      for (let i = 0; i < 100 && startedRuns.length < 2; i++) await new Promise((res) => setTimeout(res, 5));
      assert.equal(startedRuns.length, 2);
      assert.ok(startedRuns.every((x) => x.room === 'moonshot' && x.mode === 'research' && x.bossKey === `claude:claude:default:${BOSS_SID}`));
      assert.equal(startedRuns.find((x) => x.model === 'claude-haiku-5-5')?.effort, 'low');
      assert.ok(startedRuns.every((x) => x.brief === 'Search for sparks and first ideas on “Library”'));
      const list = await api('GET', '/ideas', undefined, {});
      assert.equal((list.body as { ideas: { id: string }[] }).ideas[0].id, idea.id);
      assert.equal((await api('GET', '/ideas/nope', undefined, {})).status, 404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('api send a boss home', () => {
  it('dismisses a known boss by its url-encoded key and 404s an unknown one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-api-'));
    try {
      const { api, dismissed } = makeHarness(dir);
      const key = `claude:claude:default:${BOSS_SID}`;
      const r = await api('POST', `/bosses/${encodeURIComponent(key)}/dismiss`, {}, {});
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, removed: 2 });
      assert.deepEqual(dismissed, [key]);
      assert.equal((await api('POST', `/bosses/${encodeURIComponent('claude:x:y')}/dismiss`, {}, {})).status, 404);
      assert.equal((await api('POST', '/bosses/%E0%A4%A/dismiss', {}, {})).status, 400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
