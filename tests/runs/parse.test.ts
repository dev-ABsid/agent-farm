import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseStreamLine } from '../../src/runs/parse.ts';
import type { RunProvider, StreamUpdate } from '../../src/core/contracts-s2.ts';

const STREAMS_DIR = path.resolve(import.meta.dirname, '../fixtures/streams');

function parseFixture(provider: RunProvider, filename: string): StreamUpdate[] {
  const lines = fs.readFileSync(path.join(STREAMS_DIR, filename), 'utf8').split(/\r?\n/);
  const updates: StreamUpdate[] = [];
  for (const line of lines) {
    const res = parseStreamLine(provider, line);
    assert.ok(Array.isArray(res));
    for (const u of res) {
      if (u.tool) {
        assert.ok(u.tool.summary.length <= 80, `summary too long: ${u.tool.summary}`);
      }
      updates.push(u);
    }
  }
  return updates;
}

describe('parseStreamLine', () => {
  it('parses claude.jsonl into expected updates without throwing', () => {
    const updates = parseFixture('claude', 'claude.jsonl');
    const kinds = new Set(updates.map((u) => u.kind));
    assert.ok(kinds.has('init'));
    assert.ok(kinds.has('text.delta'));
    assert.ok(kinds.has('tool.start'));
    assert.ok(kinds.has('tool.end'));
    assert.ok(kinds.has('result'));

    const init = updates.find((u) => u.kind === 'init');
    assert.equal(init?.sessionId, 'b11eff9b-81ed-4aa8-8ab2-b369ca692678');

    const deltas = updates.filter((u) => u.kind === 'text.delta').map((u) => u.text).join('');
    assert.equal(deltas, 'hello from the readme');

    const toolStart = updates.find((u) => u.kind === 'tool.start');
    assert.equal(toolStart?.tool?.name, 'Read');
    assert.ok(toolStart?.tool?.summary.includes('README.md'));

    const res = updates.find((u) => u.kind === 'result');
    assert.equal(res?.text, 'hello from the readme');
    assert.deepEqual(res?.tokens, {
      in: 4,
      out: 82,
      cacheRead: 66762,
      cacheWrite: 15042,
    });
  });

  it('parses agy.jsonl for agy and agy2 into expected updates', () => {
    for (const provider of ['agy', 'agy2'] as const) {
      const updates = parseFixture(provider, 'agy.jsonl');
      const kinds = new Set(updates.map((u) => u.kind));
      assert.ok(kinds.has('init'));
      assert.ok(kinds.has('tool.start'));
      assert.ok(kinds.has('tool.end'));
      assert.ok(kinds.has('text.delta'));
      assert.ok(kinds.has('usage'));
      assert.ok(kinds.has('result'));

      const init = updates.find((u) => u.kind === 'init');
      assert.equal(init?.sessionId, '3dd93146-91ba-428f-bd02-8911a9983f7d');

      const res = updates.find((u) => u.kind === 'result');
      assert.equal(res?.text, 'hello from the readme\n');
      assert.deepEqual(res?.tokens, {
        in: 12403,
        out: 49,
        cacheRead: 8175,
        cacheWrite: 0,
      });
    }
  });

  it('parses cursor.jsonl into expected updates', () => {
    const updates = parseFixture('cursor', 'cursor.jsonl');
    const kinds = new Set(updates.map((u) => u.kind));
    assert.ok(kinds.has('init'));
    assert.ok(kinds.has('tool.start'));
    assert.ok(kinds.has('tool.end'));
    assert.ok(kinds.has('text.delta'));
    assert.ok(kinds.has('text.full'));
    assert.ok(kinds.has('result'));

    const toolStart = updates.find((u) => u.kind === 'tool.start');
    assert.equal(toolStart?.tool?.name, 'read');
    assert.ok(toolStart?.tool?.summary.includes('README.md'));

    const deltas = updates.filter((u) => u.kind === 'text.delta').map((u) => u.text).join('');
    assert.equal(deltas, 'hello from the readme');

    const full = updates.find((u) => u.kind === 'text.full');
    assert.equal(full?.text, 'hello from the readme');

    const res = updates.find((u) => u.kind === 'result');
    assert.deepEqual(res?.tokens, {
      in: 10834,
      out: 62,
      cacheRead: 10496,
      cacheWrite: 0,
    });
  });

  it('parses mirai.jsonl into expected updates', () => {
    const updates = parseFixture('mirai', 'mirai.jsonl');
    const kinds = new Set(updates.map((u) => u.kind));
    assert.ok(kinds.has('init'));
    assert.ok(kinds.has('text.full'));
    assert.ok(kinds.has('result'));

    const init = updates.find((u) => u.kind === 'init');
    assert.equal(init?.sessionId, '01a2211f-5cfc-7542-a249-98ebf6d979ec');

    const full = updates.find((u) => u.kind === 'text.full');
    assert.equal(full?.text, 'the meeting may begin');

    const res = updates.find((u) => u.kind === 'result');
    assert.equal(res?.text, undefined);
    assert.deepEqual(res?.tokens, {
      in: 0,
      out: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('caps tool summaries at 80 chars, handles thinking/errors, and never throws on bad input', () => {
    assert.deepEqual(parseStreamLine('claude', ''), []);
    assert.deepEqual(parseStreamLine('claude', '{bad json'), []);
    assert.deepEqual(parseStreamLine('claude', '123'), []);
    assert.deepEqual(parseStreamLine('unknown' as RunProvider, '{}'), []);

    const longPath = '/very/long/' + 'segment/'.repeat(20) + 'file.ts';
    const [toolEv] = parseStreamLine(
      'claude',
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'Edit', input: { file_path: longPath, new_string: 'SECRET_CONTENT' } }],
        },
      }),
    );
    assert.equal(toolEv.kind, 'tool.start');
    assert.ok(toolEv.tool);
    assert.ok(toolEv.tool.summary.length <= 80);
    assert.equal(toolEv.tool.summary.includes('SECRET_CONTENT'), false);

    assert.equal(
      parseStreamLine(
        'claude',
        JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } }),
      )[0].kind,
      'thinking',
    );
    assert.equal(
      parseStreamLine(
        'claude',
        JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } }),
      )[0].kind,
      'thinking',
    );

    const claudeErr = parseStreamLine(
      'claude',
      JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'hit limit' }),
    );
    assert.deepEqual(
      claudeErr.map((u) => u.kind),
      ['result', 'error'],
    );

    const agyErr = parseStreamLine(
      'agy',
      JSON.stringify({ event: 'result', result: { status: 'FAILED', error: 'boom' } }),
    );
    assert.deepEqual(
      agyErr.map((u) => u.kind),
      ['result', 'error'],
    );

    const miraiItems = [
      parseStreamLine('mirai', JSON.stringify({ type: 'item.started', item: { type: 'reasoning' } })),
      parseStreamLine('mirai', JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm test' } })),
      parseStreamLine('mirai', JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'npm test' } })),
      parseStreamLine('mirai', JSON.stringify({ type: 'turn.failed', error: { message: 'failed turn' } })),
      parseStreamLine('mirai', JSON.stringify({ type: 'error', message: 'stream err' })),
    ];
    assert.equal(miraiItems[0][0].kind, 'thinking');
    assert.equal(miraiItems[1][0].kind, 'tool.start');
    assert.equal(miraiItems[1][0].tool?.summary, 'run: npm test');
    assert.equal(miraiItems[2][0].kind, 'tool.end');
    assert.equal(miraiItems[3][0].kind, 'error');
    assert.equal(miraiItems[4][0].kind, 'error');
  });

  it('treats cursor result as error only when is_error is true regardless of subtype', () => {
    const ok = parseStreamLine(
      'cursor',
      JSON.stringify({ type: 'result', subtype: 'completed', is_error: false, result: 'ok' }),
    );
    assert.deepEqual(
      ok.map((u) => u.kind),
      ['result'],
    );
    assert.equal(ok[0].text, 'ok');

    const err = parseStreamLine(
      'cursor',
      JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'failed' }),
    );
    assert.deepEqual(
      err.map((u) => u.kind),
      ['result', 'error'],
    );
    assert.equal(err[1].error, 'failed');
  });

  it('parses mirai-codemode.jsonl into tool.start, tool.end, and usage updates', () => {
    const updates = parseFixture('mirai', 'mirai-codemode.jsonl');
    const kinds = new Set(updates.map((u) => u.kind));
    assert.ok(kinds.has('init'));
    assert.ok(kinds.has('tool.start'));
    assert.ok(kinds.has('tool.end'));
    assert.ok(kinds.has('text.full'));
    assert.ok(kinds.has('usage'));
    assert.ok(kinds.has('result'));

    const toolStart = updates.find((u) => u.kind === 'tool.start');
    assert.equal(toolStart?.tool?.name, 'file_change');
    assert.ok(toolStart?.tool?.summary.includes('a.txt'));

    const usage = updates.find((u) => u.kind === 'usage');
    assert.deepEqual(usage?.tokens, {
      in: 14141,
      out: 27,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('parses mirai custom_tool_call (exec), token_count, and claude transcript_path', () => {
    const start = parseStreamLine(
      'mirai',
      JSON.stringify({ type: 'item.started', item: { type: 'custom_tool_call', name: 'exec', arguments: { command: 'ls -la' } } }),
    );
    assert.equal(start[0].kind, 'tool.start');
    assert.equal(start[0].tool?.name, 'exec');
    assert.ok(start[0].tool?.summary.includes('ls -la'));

    const end = parseStreamLine(
      'mirai',
      JSON.stringify({ type: 'item.completed', item: { type: 'custom_tool_call', name: 'exec', arguments: { command: 'ls -la' } } }),
    );
    assert.equal(end[0].kind, 'tool.end');

    const tc = parseStreamLine(
      'mirai',
      JSON.stringify({ type: 'token_count', usage: { input_tokens: 50, output_tokens: 12 } }),
    );
    assert.equal(tc[0].kind, 'usage');
    assert.deepEqual(tc[0].tokens, { in: 50, out: 12, cacheRead: 0, cacheWrite: 0 });

    const claudeInit = parseStreamLine(
      'claude',
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', transcript_path: '/tmp/t.jsonl' }),
    );
    assert.equal(claudeInit[0].kind, 'init');
    assert.equal(claudeInit[0].transcriptPath, '/tmp/t.jsonl');
  });
});

describe('gpt provider parser', () => {
  it('parses mirai.jsonl identically for provider gpt', async () => {
    const { parseStreamLine } = await import('../../src/runs/parse.ts');
    const { readFileSync } = await import('node:fs');
    const lines = readFileSync(new URL('../fixtures/streams/mirai.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean);
    for (const l of lines) assert.deepEqual(parseStreamLine('gpt', l), parseStreamLine('mirai', l));
  });
});

describe('parseStreamLine muse', () => {
  it('maps muse-ask lines to init, text deltas, result and error', () => {
    assert.deepEqual(parseStreamLine('muse', '{"type":"init"}'), [{ kind: 'init' }]);
    assert.deepEqual(parseStreamLine('muse', '{"type":"text","text":"looking"}'), [{ kind: 'text.delta', text: 'looking' }]);
    assert.deepEqual(parseStreamLine('muse', '{"type":"result","text":"answer"}'), [{ kind: 'result', text: 'answer' }]);
    assert.deepEqual(parseStreamLine('muse', '{"type":"error","error":"muse login expired"}'), [{ kind: 'error', error: 'muse login expired' }]);
    assert.deepEqual(parseStreamLine('muse', '{"type":"progress","text":"Muse working · 2 min"}'), [{ kind: 'thinking', text: 'Muse working · 2 min' }]);
  });
});
