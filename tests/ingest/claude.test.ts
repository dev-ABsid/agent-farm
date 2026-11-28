import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mapClaudeHook } from '../../src/ingest/claude.ts';

const FIXTURE_PATH = path.resolve(import.meta.dirname, '../fixtures/claude/hooks-run1.jsonl');
const CTX = { accountId: 'default', now: 1_700_000_000_000 };

describe('mapClaudeHook', () => {
  it('maps every line in hooks-run1.jsonl without throwing and matches expected kinds/fields', () => {
    const lines = fs.readFileSync(FIXTURE_PATH, 'utf8').trim().split('\n');
    assert.equal(lines.length, 18);

    const expectedKinds = [
      'session.start',
      'prompt',
      'tool.pre',
      'tool.post',
      'tool.pre',
      'tool.post',
      'tool.pre',
      'tool.fail',
      'tool.pre',
      'subagent.start',
      'tool.pre',
      'permission.wait',
      'tool.pre',
      'tool.post',
      'subagent.stop',
      'tool.post',
      'turn.stop',
      'session.end',
    ];

    const allEvents = lines.map((line, i) => {
      const payload = JSON.parse(line);
      const events = mapClaudeHook(payload, { accountId: 'default', now: CTX.now + i });
      assert.equal(events.length, 1, `line ${i + 1} (${payload.hook_event_name}) should emit 1 event`);
      const ev = events[0];
      assert.equal(ev.kind, expectedKinds[i]);
      assert.equal(ev.provider, 'claude');
      assert.equal(ev.source, 'hook');
      assert.equal(ev.accountId, 'default');
      assert.equal(ev.sessionId, '5b8c9097-007a-4900-914c-4332cd1ce744');

      if (payload.agent_id) {
        assert.equal(ev.agentId, payload.agent_id);
      } else {
        assert.equal(ev.agentId, undefined);
      }

      if (ev.kind === 'tool.pre' || ev.kind === 'tool.post' || ev.kind === 'tool.fail') {
        assert.ok(ev.tool, `line ${i + 1} should have tool`);
        assert.ok(ev.tool.summary.length > 0 && ev.tool.summary.length <= 80);
      }

      if (ev.text !== undefined) {
        assert.ok(ev.text.length <= 120);
        assert.ok(!/[\r\n]/.test(ev.text), 'prompt text must be single-line');
      }

      const serialized = JSON.stringify(ev);
      assert.ok(!serialized.includes('hello from the readme'), 'must not leak tool_response content');
      assert.ok(!serialized.includes('capture.mjs'), 'must not leak tool_response stdout');

      return ev;
    });

    // Check specific tool summaries
    assert.equal(allEvents[2].tool?.summary, 'Read README.md');
    assert.deepEqual(allEvents[2].tool?.files, ['README.md']);
    assert.equal(allEvents[4].tool?.summary, 'Bash: echo farm-ok');
    assert.equal(allEvents[7].error, 'Exit code 1');
    assert.equal(allEvents[8].tool?.summary, 'Agent: Explore');
    assert.equal(allEvents[11].tool?.useId, 'perm:Bash');
  });

  it('produces deterministic ids for identical payloads and distinct ids for Pre vs Post', () => {
    const lines = fs.readFileSync(FIXTURE_PATH, 'utf8').trim().split('\n');
    const pre = JSON.parse(lines[2]);
    const post = JSON.parse(lines[3]);

    const a1 = mapClaudeHook(pre, CTX)[0];
    const a2 = mapClaudeHook(pre, { accountId: 'default', now: CTX.now + 999 })[0];
    const b1 = mapClaudeHook(post, CTX)[0];

    assert.equal(a1.id, a2.id);
    assert.notEqual(a1.id, b1.id);
  });

  it('handles edge cases, unknown payloads, notifications, interrupts, and tool summaries safely', () => {
    assert.deepEqual(mapClaudeHook(null, CTX), []);
    assert.deepEqual(mapClaudeHook('str', CTX), []);
    assert.deepEqual(mapClaudeHook([], CTX), []);
    assert.deepEqual(mapClaudeHook({ session_id: 's1', hook_event_name: 'UnknownHook' }, CTX), []);
    assert.deepEqual(mapClaudeHook({ hook_event_name: 'Stop' }, CTX), []);

    // PostToolUseFailure with is_interrupt: true -> tool.post
    const interrupted = mapClaudeHook(
      {
        session_id: 's1',
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Bash',
        tool_use_id: 'tu_1',
        tool_input: { command: 'sleep 100\necho never' },
        error: 'Interrupted by user',
        is_interrupt: true,
      },
      CTX,
    );
    assert.equal(interrupted[0].kind, 'tool.post');
    assert.equal(interrupted[0].error, undefined);
    assert.equal(interrupted[0].tool?.summary, 'Bash: sleep 100');

    // Notification variants
    assert.equal(
      mapClaudeHook({ session_id: 's1', hook_event_name: 'Notification', notification_type: 'permission_prompt' }, CTX)[0].kind,
      'permission.wait',
    );
    assert.equal(
      mapClaudeHook({ session_id: 's1', hook_event_name: 'Notification', notification_type: 'idle_prompt' }, CTX)[0].kind,
      'notify.idle',
    );
    assert.deepEqual(
      mapClaudeHook({ session_id: 's1', hook_event_name: 'Notification', notification_type: 'other' }, CTX),
      [],
    );

    // PermissionDenied, StopFailure, PreCompact
    const denied = mapClaudeHook({ session_id: 's1', hook_event_name: 'PermissionDenied' }, CTX)[0];
    assert.equal(denied.kind, 'permission.clear');
    assert.equal(denied.error, 'denied');

    const stopFail = mapClaudeHook({ session_id: 's1', hook_event_name: 'StopFailure', error: 'rate_limit\ndetails' }, CTX)[0];
    assert.equal(stopFail.kind, 'turn.fail');
    assert.equal(stopFail.error, 'rate_limit');

    const compact = mapClaudeHook({ session_id: 's1', hook_event_name: 'PreCompact' }, CTX)[0];
    assert.equal(compact.kind, 'compact');

    // Tool summaries for Grep, Glob, WebFetch, Edit, Write, unknown
    const wf = mapClaudeHook(
      {
        session_id: 's1',
        hook_event_name: 'PreToolUse',
        tool_name: 'WebFetch',
        tool_use_id: 'tu_wf',
        tool_input: { url: 'https://example.com/docs/page' },
      },
      CTX,
    )[0];
    assert.equal(wf.tool?.summary, 'WebFetch example.com');

    const grep = mapClaudeHook(
      {
        session_id: 's1',
        hook_event_name: 'PreToolUse',
        tool_name: 'Grep',
        tool_use_id: 'tu_g',
        tool_input: { pattern: 'foo.*bar' },
      },
      CTX,
    )[0];
    assert.equal(grep.tool?.summary, 'Grep "foo.*bar"');

    // Long prompt collapsed and truncated <= 120
    const longPrompt = mapClaudeHook(
      {
        session_id: 's1',
        hook_event_name: 'UserPromptSubmit',
        prompt: 'hello\n\nworld   ' + 'x'.repeat(200),
      },
      CTX,
    )[0];
    assert.equal(longPrompt.text?.length, 120);
    assert.ok(longPrompt.text?.startsWith('hello world '));
  });

  it('uses deterministic noid:<sha1> fallback when tool_use_id is missing so distinct tool calls do not collide', () => {
    const callA = mapClaudeHook(
      {
        session_id: 's1',
        prompt_id: 'p1',
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: 'a.ts' },
      },
      CTX,
    )[0];
    const callA2 = mapClaudeHook(
      {
        session_id: 's1',
        prompt_id: 'p1',
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: 'a.ts' },
      },
      { accountId: 'default', now: CTX.now + 50 },
    )[0];
    const callB = mapClaudeHook(
      {
        session_id: 's1',
        prompt_id: 'p1',
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: 'b.ts' },
      },
      CTX,
    )[0];

    assert.match(callA.id, /:noid:[0-9a-f]+$/);
    assert.equal(callA.id, callA2.id);
    assert.notEqual(callA.id, callB.id);
  });
});

import { test } from 'node:test';
test('rejects unsafe session and agent IDs', () => {
  for (const payload of [
    { session_id: 'zz"><img src=x>', agent_id: 'safe' },
    { session_id: 'safe', agent_id: 'zz"><img src=x>' },
    { session_id: 'x'.repeat(129) },
    { session_id: 'safe', agent_id: '' },
  ]) assert.deepEqual(mapClaudeHook({ hook_event_name: 'SessionStart', ...payload }, CTX), []);
});
