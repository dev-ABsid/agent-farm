import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunRecord } from '../../src/core/contracts-s2.ts';
import { createWatchEngine, type WatchDeps } from '../../src/watch/engine.ts';
import { assertReadOnly, type GhNotification, type GhResult } from '../../src/watch/github.ts';

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function makeNotif(id: string, reason: string, updatedAtMs: number, over: {
  repo?: string;
  num?: number;
  title?: string;
  commentUrl?: string | null;
} = {}): GhNotification {
  const repo = over.repo ?? 'octo/app';
  const num = over.num ?? Number(id);
  return {
    id,
    reason,
    updated_at: iso(updatedAtMs),
    repository: { full_name: repo },
    subject: {
      title: over.title ?? `PR ${id}`,
      type: 'PullRequest',
      url: `https://api.github.com/repos/${repo}/pulls/${num}`,
      latest_comment_url: over.commentUrl === undefined ? null : over.commentUrl,
    },
  };
}

function httpOk(body: unknown, headers: Record<string, string> = {}): GhResult {
  const hdrs = Object.entries({ 'X-Poll-Interval': '60', ...headers }).map(([k, v]) => `${k}: ${v}`).join('\r\n');
  return { code: 0, stdout: `HTTP/2.0 200 OK\r\n${hdrs}\r\n\r\n${JSON.stringify(body)}`, stderr: '' };
}

function makeHarness(dir: string, opts: {
  initialNow?: number;
  handler: (args: string[], calls: string[][]) => GhResult | Promise<GhResult>;
  replyText?: string;
}) {
  let t = opts.initialNow ?? Date.parse('2026-12-05T12:00:00Z');
  const ghCalls: string[][] = [];
  const runBodies: Record<string, unknown>[] = [];
  const pendingWaiters = new Map<string, { resolve: (r: RunRecord) => void }>();
  const finishedRuns = new Map<string, RunRecord>();
  let runSeq = 0;

  const deps: WatchDeps = {
    dir,
    now: () => t,
    gh: async (args) => {
      assertReadOnly(args);
      ghCalls.push(args);
      return opts.handler(args, ghCalls);
    },
    startRun: async (body) => {
      runBodies.push(body);
      const id = String(body.requestId ?? `run-${++runSeq}`);
      const rec = {
        id,
        spec: {
          requestId: id,
          provider: 'claude',
          model: 'claude-sonnet-5-5',
          accountId: 'claude:ir',
          cwd: String(body.cwd ?? dir),
          mode: 'text',
          promptChars: String(body.prompt ?? '').length,
        },
        status: 'running',
        startedAt: t,
        attempts: 1,
        tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
      } as RunRecord;
      return rec;
    },
    waitRun: (id) => {
      const done = finishedRuns.get(id);
      if (done) return Promise.resolve(done);
      return new Promise<RunRecord>((resolve) => {
        pendingWaiters.set(id, { resolve });
      });
    },
  };

  function resolveRun(id: string, over: Partial<RunRecord> = {}) {
    const rec = {
      id,
      spec: {
        requestId: id,
        provider: 'claude',
        model: 'claude-sonnet-5-5',
        accountId: 'claude:ir',
        cwd: dir,
        mode: 'text',
        promptChars: 100,
      },
      status: 'done',
      startedAt: t,
      endedAt: t + 1000,
      attempts: 1,
      finalText: opts.replyText ?? '## Summary\nBob asked a question.\n## Draft reply\nSounds good!',
      tokens: { in: 120, out: 45, cacheRead: 0, cacheWrite: 0 },
      ...over,
    } as RunRecord;
    const waiter = pendingWaiters.get(id);
    if (waiter) {
      pendingWaiters.delete(id);
      waiter.resolve(rec);
    } else {
      finishedRuns.set(id, rec);
    }
  }

  return {
    deps,
    ghCalls,
    runBodies,
    setNow: (next: number) => { t = next; },
    resolveRun,
    waitAllSettled: async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    },
  };
}

describe('watch/engine', () => {
  it('1. baseline: drops >24h items, makes cards for recent items without auto-waking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      const items = [
        makeNotif('1', 'mention', t0 - 2 * 3_600_000),
        makeNotif('2', 'review_requested', t0 - 5 * 3_600_000),
        makeNotif('3', 'mention', t0 - 48 * 3_600_000),
      ];
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') return httpOk(items, { 'Last-Modified': 'Sat, 05 Dec 2026 12:00:00 GMT' });
          return { code: 0, stdout: '[]', stderr: '' };
        },
      });
      const engine = createWatchEngine(h.deps);
      await engine.checkNow('github');

      const s = engine.summary();
      assert.equal(s.login, 'alice');
      assert.equal(s.cards.length, 2);
      assert.ok(s.cards.every((c) => c.autoWake === false && c.state === 'new'));
      assert.equal(h.runBodies.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. mention after baseline wakes agent, stores tokens, and keeps comment out of state.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      const secretComment = 'PATIENT_COMMENT_DO_NOT_SAVE_TO_DISK: @alice please check line 42';
      let phase = 1;
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') {
            if (phase === 1) return httpOk([]);
            return httpOk([
              makeNotif('10', 'mention', t0 + 60_000, {
                commentUrl: 'https://api.github.com/repos/octo/app/issues/comments/999',
              }),
            ]);
          }
          if (args[0] === 'api' && args[1] === 'repos/octo/app/issues/comments/999') {
            return {
              code: 0,
              stdout: JSON.stringify({
                user: { login: 'bob' },
                html_url: 'https://github.com/octo/app/pull/10#issuecomment-999',
                body: secretComment,
              }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '[]', stderr: '' };
        },
      });

      const engine = createWatchEngine(h.deps);
      await engine.checkNow('github');
      phase = 2;
      h.setNow(t0 + 60_000);
      await engine.checkNow('github');
      await h.waitAllSettled();

      assert.equal(h.runBodies.length, 1);
      const body = h.runBodies[0];
      assert.equal(body.room, 'watchtower');
      assert.equal(body.mode, 'text');
      assert.equal('bossKey' in body, false);
      assert.ok(String(body.prompt).includes(secretComment));

      const reqId = String(body.requestId);
      h.resolveRun(reqId);
      await h.waitAllSettled();

      const s = engine.summary();
      assert.equal(s.cards.length, 1);
      const card = s.cards[0];
      assert.equal(card.state, 'ready');
      assert.equal(card.from, 'bob');
      assert.equal(card.url, 'https://github.com/octo/app/pull/10#issuecomment-999');
      assert.equal(card.summary, 'Bob asked a question.');
      assert.equal(card.draft, 'Sounds good!');
      assert.equal(card.agent?.tokens, 165);
      assert.equal('commentApi' in card, false);

      const diskState = readFileSync(join(dir, 'state.json'), 'utf8');
      assert.equal(diskState.includes(secretComment), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. wakeCap stops extra auto-wakes while manual wake still works', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ wakeCap: 1 }));
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      let phase = 1;
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') {
            if (phase === 1) return httpOk([]);
            return httpOk([
              makeNotif('21', 'mention', t0 + 2000),
              makeNotif('22', 'mention', t0 + 1000),
            ]);
          }
          return { code: 0, stdout: '[]', stderr: '' };
        },
      });
      const engine = createWatchEngine(h.deps);
      await engine.checkNow('github');
      phase = 2;
      h.setNow(t0 + 5000);
      await engine.checkNow('github');
      await h.waitAllSettled();

      assert.equal(h.runBodies.length, 1);
      h.resolveRun(String(h.runBodies[0].requestId));
      await h.waitAllSettled();

      const cards = engine.summary().cards;
      const first = cards.find((c) => c.number === 21)!;
      const second = cards.find((c) => c.number === 22)!;
      assert.equal(first.autoWake, true);
      assert.equal(first.state, 'ready');
      assert.equal(second.autoWake, false);
      assert.equal(second.state, 'new');

      const wakePromise = engine.wake(second.id, true);
      await h.waitAllSettled();
      assert.equal(h.runBodies.length, 2);
      h.resolveRun(String(h.runBodies[1].requestId));
      const woken = await wakePromise;
      assert.equal(woken.state, 'ready');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. 304 sends If-Modified-Since on second check, makes no cards, keeps health ok', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      let phase = 1;
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') {
            if (phase === 1) return httpOk([], { 'Last-Modified': 'Sat, 05 Dec 2026 12:00:00 GMT' });
            return { code: 1, stdout: '', stderr: 'gh: Not Modified (HTTP 304)' };
          }
          return { code: 0, stdout: '[]', stderr: '' };
        },
      });
      const engine = createWatchEngine(h.deps);
      await engine.checkNow('github');
      phase = 2;
      h.setNow(t0 + 60_000);
      await engine.checkNow('github');

      const notifCall = h.ghCalls.filter((a) => a[0] === 'api' && a[1] === '-i')[1];
      assert.ok(notifCall.includes('-H'));
      assert.ok(notifCall.includes('If-Modified-Since: Sat, 05 Dec 2026 12:00:00 GMT'));

      const s = engine.summary();
      assert.equal(s.cards.length, 0);
      assert.equal(s.watchers[0].health, 'ok');
      assert.equal(s.watchers[0].checks, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('5. gh failure sets health broken and masks token in lastError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          return { code: 1, stdout: '', stderr: 'HTTP 401 bad credentials ghp_SecretToken1234567890\nsecond line' };
        },
      });
      const engine = createWatchEngine(h.deps);
      await engine.checkNow('github');

      const ghStatus = engine.summary().watchers[0];
      assert.equal(ghStatus.health, 'broken');
      assert.equal(ghStatus.lastError, 'HTTP 401 bad credentials ***');
      assert.equal(ghStatus.lastError?.includes('ghp_'), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('6. dismiss with mute hides card and blocks future cards of same kind and repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      let phase = 1;
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') {
            if (phase === 1) return httpOk([makeNotif('30', 'assign', t0 - 1000, { repo: 'octo/noisy' })]);
            return httpOk([makeNotif('31', 'assign', t0 + 1000, { repo: 'octo/noisy' })]);
          }
          return { code: 0, stdout: '[]', stderr: '' };
        },
      });
      const engine = createWatchEngine(h.deps);
      await engine.checkNow('github');
      const card = engine.summary().cards[0];
      engine.dismiss(card.id, true);
      assert.equal(engine.summary().cards.length, 0);

      phase = 2;
      h.setNow(t0 + 5000);
      await engine.checkNow('github');
      assert.equal(engine.summary().cards.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('7. every gh call passes assertReadOnly across github, stale, and janitor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') return httpOk([]);
          if (args[0] === 'search' && args[1] === 'prs') {
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  number: 77,
                  title: 'Old refactor',
                  repository: { nameWithOwner: 'octo/app' },
                  url: 'https://github.com/octo/app/pull/77',
                  updatedAt: iso(t0 - 72 * 3_600_000),
                },
              ]),
              stderr: '',
            };
          }
          if (args[0] === 'auth' && args[1] === 'status') return { code: 0, stdout: 'Logged in', stderr: '' };
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      const engine = createWatchEngine(h.deps);
      await engine.tick();
      assert.ok(h.ghCalls.length >= 4);
      for (const call of h.ghCalls) assert.doesNotThrow(() => assertReadOnly(call));

      const s = engine.summary();
      assert.equal(s.cards.length, 1);
      assert.equal(s.cards[0].kind, 'stale');
      assert.equal(s.cards[0].reason, 'no activity for 3 days');
      assert.equal(s.cards[0].autoWake, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles wake errors (404/409), retriedAs, reading recovery on reload, and markSent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') return httpOk([makeNotif('50', 'mention', t0 - 1000)]);
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      const engine = createWatchEngine(h.deps);
      await engine.checkNow('github');
      const card = engine.summary().cards[0];

      await assert.rejects(() => engine.wake('missing', true), (e: Error & { status?: number }) => e.status === 404);
      const p1 = engine.wake(card.id, true);
      await assert.rejects(() => engine.wake(card.id, true), (e: Error & { status?: number }) => e.status === 409);

      await h.waitAllSettled();
      const firstRunId = String(h.runBodies[0].requestId);
      h.resolveRun(firstRunId, { retriedAs: 'retry-1' });
      h.resolveRun('retry-1', { finalText: '## Summary\nRetried ok.\n## Draft reply\nNONE' });
      const woken = await p1;
      assert.equal(woken.state, 'ready');
      assert.equal(woken.draft, '');
      assert.equal(woken.agent?.runId, 'retry-1');

      const sent = engine.markSent(card.id, 'claude:default:boss1');
      assert.equal(sent.state, 'sent');
      assert.equal(sent.sentTo, 'claude:default:boss1');

      // Simulate restart while a card was reading
      const raw = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
      raw.cards[0].state = 'reading';
      raw.cards[0].agent.status = 'running';
      delete raw.cards[0].agent.endedAt;
      writeFileSync(join(dir, 'state.json'), JSON.stringify(raw));

      const reloaded = createWatchEngine(h.deps);
      const recovered = reloaded.summary().cards[0];
      assert.equal(recovered.state, 'failed');
      assert.equal(recovered.agent?.status, 'interrupted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('one card per review thread, mentions need @login, and startWake answers at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      let notifs: GhNotification[] = [];
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') return httpOk(notifs);
          if (args[0] === 'api' && args[1] === 'repos/octo/app/issues/comments/1') return { code: 0, stdout: JSON.stringify({ user: { login: 'bob' }, body: 'looks fine to me' }), stderr: '' };
          return { code: 0, stdout: '[]', stderr: '' };
        },
      });
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ autoWake: [] }));
      const engine = createWatchEngine(h.deps);
      engine.start(); engine.stop();
      await engine.checkNow('github');
      notifs = [makeNotif('20', 'review_requested', t0 + 60_000)];
      h.setNow(t0 + 60_000);
      await engine.checkNow('github');
      notifs = [makeNotif('20', 'review_requested', t0 + 120_000), makeNotif('21', 'mention', t0 + 120_000, { commentUrl: 'https://api.github.com/repos/octo/app/issues/comments/1' })];
      h.setNow(t0 + 120_000);
      await engine.checkNow('github');
      const cards = engine.summary().cards;
      assert.equal(cards.length, 1, 'the review thread update and the comment without @alice make no new cards');
      const c = engine.startWake(cards[0].id);
      assert.equal(c.state, 'reading');
      assert.throws(() => engine.startWake(cards[0].id), (e: Error & { status?: number }) => e.status === 409);
      assert.throws(() => engine.startWake('nope'), (e: Error & { status?: number }) => e.status === 404);
      await h.waitAllSettled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('read state: badge clears on open, cards stay unread, mark read/all, results unread again, kept on reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-watch-'));
    try {
      const t0 = Date.parse('2026-12-05T12:00:00Z');
      const h = makeHarness(dir, {
        initialNow: t0,
        handler: (args) => {
          if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: 'alice\n', stderr: '' };
          if (args[0] === 'api' && args[1] === '-i') return httpOk([makeNotif('40', 'assign', t0 - 1000), makeNotif('41', 'assign', t0 - 2000), makeNotif('42', 'assign', t0 - 3000)]);
          return { code: 0, stdout: '[]', stderr: '' };
        },
      });
      const engine = createWatchEngine(h.deps);
      await engine.checkNow('github');
      let s = engine.summary();
      assert.equal(s.attention, 3);
      assert.equal(s.unread, 3);

      h.setNow(t0 + 1000);
      engine.markSeen();
      s = engine.summary();
      assert.equal(s.attention, 0, 'opening the Watchtower clears the badge');
      assert.equal(s.unread, 3, 'but every card is still unread');

      const [a, b] = s.cards;
      assert.ok(engine.markRead(a.id, true).readAt);
      assert.equal(engine.summary().unread, 2);
      assert.equal(engine.markRead(a.id, false).readAt, undefined);
      assert.equal(engine.summary().unread, 3);
      assert.throws(() => engine.markRead('nope', true), /card not found/);

      engine.markRead(b.id, true);
      h.setNow(t0 + 2000);
      const woke = engine.wake(b.id, true);
      await h.waitAllSettled();
      h.resolveRun(String(h.runBodies[0].requestId));
      await woke;
      s = engine.summary();
      const back = s.cards.find((c) => c.id === b.id)!;
      assert.equal(back.state, 'ready');
      assert.equal(back.readAt, undefined, 'an agent result makes the card unread again');
      assert.equal(s.attention, 1, 'and counts on the badge again');

      assert.equal(engine.markAllRead(), 3);
      assert.equal(engine.summary().unread, 0);
      assert.equal(engine.summary().attention, 0);

      const reloaded = createWatchEngine(h.deps);
      assert.equal(reloaded.summary().unread, 0, 'read marks survive a farmd restart');
      assert.equal(reloaded.summary().attention, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
