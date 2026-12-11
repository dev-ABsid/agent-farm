import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunRecord } from '../../src/core/contracts-s2.ts';
import { buildArgv } from '../../src/runs/argv.ts';
import { createWatchEngine } from '../../src/watch/engine.ts';
import { parseSlackCheck, slackGapMs, slackGroup, slackKind, SLACK_CHECK_TOOLS } from '../../src/watch/slack.ts';

const ME = 'U09ME';
const item = (o: Record<string, unknown>) => ({ channel: 'C1', channelName: '#general', ts: '1796700000.000100', threadTs: null, fromId: 'U2', fromName: 'Kody', permalink: 'https://acme.slack.com/archives/C1/p1', text: 'hi', found: 'thread', ...o });

function harness(dir: string, checks: unknown[][]) {
  let t = Date.parse('2026-12-09T06:00:00Z');   // 11:00 in Pakistan
  const bodies: Record<string, unknown>[] = [];
  let n = 0, check = 0;
  const engine = createWatchEngine({
    dir, now: () => t,
    gh: async () => ({ code: 0, stdout: '', stderr: '' }),
    startRun: async (body) => {
      bodies.push(body);
      const id = `run-${++n}`;
      return { id, spec: { requestId: id, provider: 'claude', model: 'm', accountId: 'claude:default', cwd: dir, mode: 'text', promptChars: 0 }, status: 'running', startedAt: t, attempts: 1, tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 } } as RunRecord;
    },
    waitRun: async (id) => {
      const body = bodies[Number(id.slice(4)) - 1];
      const isCheck = body.label === '💬 Slack check';
      const finalText = isCheck ? JSON.stringify({ me: ME, items: checks[check++] ?? [] }) : '## Summary\nKody needs the hotfix.\n## Draft reply\nOn it.';
      return { id, spec: { requestId: id, provider: 'claude', model: 'm', accountId: 'claude:default', cwd: dir, mode: 'text', promptChars: 0 }, status: 'done', startedAt: t, endedAt: t, attempts: 1, finalText, tokens: { in: 1, out: 1, cacheRead: 0, cacheWrite: 0 } } as RunRecord;
    },
  });
  return { engine, bodies, advance: (ms: number) => { t += ms; }, now: () => t };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('slack watcher', () => {
  it('checks every 10–15 min in the Pakistan day and 15–20 min at night', () => {
    const day = Date.parse('2026-12-09T06:00:00Z'), night = Date.parse('2026-12-09T20:00:00Z');   // 11:00 and 01:00 PKT
    assert.equal(slackGapMs(day, () => 0), 10 * 60_000); assert.equal(slackGapMs(day, () => 1), 15 * 60_000);
    assert.equal(slackGapMs(night, () => 0), 15 * 60_000); assert.equal(slackGapMs(night, () => 1), 20 * 60_000);
    assert.equal(slackGapMs(Date.parse('2026-12-09T18:30:00Z'), () => 0), 15 * 60_000);   // 23:30 PKT is night
    assert.equal(slackGapMs(Date.parse('2026-12-09T03:00:00Z'), () => 0), 10 * 60_000);   // 08:00 PKT is day
  });

  it('parses the check reply and sorts what each message is to the user', () => {
    const p = parseSlackCheck(`Here you go:\n${JSON.stringify({ me: ME, items: [item({}), item({ channel: 'bad id' }), item({ permalink: 'https://evil.example/x' })] })}`);
    assert.equal(p?.me, ME); assert.equal(p?.items.length, 2); assert.equal(p?.items[1].permalink, '');
    assert.equal(parseSlackCheck('no json here'), null);
    assert.equal(parseSlackCheck('{"me":null,"items":[],"error":"Slack tools are not available"}'), null);
    assert.equal(slackKind(parseSlackCheck(JSON.stringify({ items: [item({ text: `hey <@${ME}> look` })] }))!.items[0], ME), 'mention');
    assert.equal(slackKind(parseSlackCheck(JSON.stringify({ items: [item({ channelName: 'Group DM', found: 'thread' })] }))!.items[0], ME), 'dm');
    const th = parseSlackCheck(JSON.stringify({ items: [item({ threadTs: '1796690000.000001' })] }))!.items[0];
    assert.equal(slackGroup(th), 'C1:1796690000.000001');
    const dmMention = parseSlackCheck(JSON.stringify({ items: [item({ channel: 'D7', channelName: 'DM', found: 'mention' })] }))!.items[0];
    assert.equal(slackGroup(dmMention), 'D7');   // a mention inside a DM still joins that DM's card
  });

  it('only lets the check read Slack: no built-in tools, every Slack write tool denied', () => {
    const a = buildArgv({ requestId: 'r', provider: 'claude', model: 'm', prompt: 'p', cwd: '/tmp', accountId: 'claude:default', mode: 'text', slackTools: [...SLACK_CHECK_TOOLS, 'mcp__claude_ai_Slack__slack_send_message'] }, { home: '/h' }).args;
    assert.equal(a[a.indexOf('--tools') + 1], 'ToolSearch');
    assert.deepEqual(a[a.indexOf('--allowedTools') + 1].split(','), ['ToolSearch', ...SLACK_CHECK_TOOLS]);
    assert.match(a[a.indexOf('--disallowedTools') + 1], /slack_send_message,/);
    assert.ok(!a.includes('--strict-mcp-config'));
  });

  it('first check makes cards for the last day without waking anyone; later ones skip the user, group threads and wake for DMs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-slack-'));
    try {
      const sec = (ms: number) => (ms / 1000).toFixed(6);
      const t0 = Date.parse('2026-12-09T06:00:00Z');
      const h = harness(dir, [
        [item({ ts: sec(t0 - 3_600_000), found: 'mention', text: `<@${ME}> review please` }), item({ ts: sec(t0 - 60_000), fromId: ME, fromName: 'Me' })],
        [item({ channel: 'D9', channelName: 'DM', ts: sec(t0 + 700_000), found: 'dm', text: 'patient case 123 hotfix?' }),
          item({ channel: 'C5', channelName: '#dev', ts: sec(t0 + 710_000), threadTs: '1796000000.000001', text: 'first reply' }),
          item({ channel: 'C5', channelName: '#dev', ts: sec(t0 + 720_000), threadTs: '1796000000.000001', text: 'second reply' })],
      ]);
      await h.engine.checkNow('slack');
      let s = h.engine.summary();
      assert.equal(s.cards.length, 1); assert.equal(s.cards[0].kind, 'mention'); assert.equal(s.cards[0].autoWake, false);
      assert.equal(h.bodies.length, 1); assert.deepEqual(h.bodies[0].slackTools, SLACK_CHECK_TOOLS); assert.equal(h.bodies[0].mode, 'text');
      assert.equal(s.watchers.find((w) => w.id === 'slack')?.health, 'ok');

      h.advance(12 * 60_000);
      await h.engine.checkNow('slack');
      await settle();
      s = h.engine.summary();
      const dm = s.cards.find((c) => c.kind === 'dm')!, thread = s.cards.find((c) => c.kind === 'thread')!;
      assert.equal(s.cards.length, 3);
      assert.equal(thread.title, 'Kody in #dev (2 messages)');
      assert.equal(thread.at, Math.round(Number(sec(t0 + 720_000)) * 1000));   // the newest message's own time, not the check's
      assert.equal(dm.state, 'ready'); assert.equal(dm.summary, 'Kody needs the hotfix.'); assert.equal(thread.autoWake, false);
      const wake = h.bodies.find((b) => String(b.label).startsWith('💬 DM'))!;
      assert.equal(wake.seat, 'sonnet'); assert.match(String(wake.prompt), /patient case 123 hotfix/);
      assert.ok((wake.slackTools as string[]).every((t) => !/send|react|update|create/.test(t)));
      // message text never reaches the state file
      assert.doesNotMatch(readFileSync(join(dir, 'state.json'), 'utf8'), /patient case|review please|first reply/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a check that could not reach Slack is not the first look-back, and is retried in 3 minutes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-slack-'));
    try {
      const h = harness(dir, []);
      let calls = 0;
      const engine = createWatchEngine({ dir, now: h.now, gh: async () => ({ code: 0, stdout: '', stderr: '' }),
        startRun: async () => ({ id: `r${++calls}` } as RunRecord),
        waitRun: async (id) => ({ id, status: 'done', finalText: '{"me":null,"items":[],"error":"Slack tools are not available yet"}' } as RunRecord) });
      await engine.checkNow('slack');
      const w = engine.summary().watchers.find((x) => x.id === 'slack')!;
      assert.equal(w.health, 'broken'); assert.match(w.lastError ?? '', /not available yet/);
      assert.equal(w.nextRunAt, h.now() + 3 * 60_000);
      assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).slackBaselineDone, false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a broken check shows on the Slack floor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-slack-'));
    try {
      const h = harness(dir, []);
      const engine = createWatchEngine({ dir, now: h.now, gh: async () => ({ code: 0, stdout: '', stderr: '' }),
        startRun: async () => { throw new Error('account claude:default is switched off'); }, waitRun: async () => { throw new Error('x'); } });
      await engine.checkNow('slack');
      const w = engine.summary().watchers.find((x) => x.id === 'slack')!;
      assert.equal(w.health, 'broken'); assert.match(w.lastError ?? '', /switched off/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
