import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chatTitleFromText, readChatTitle } from '../../src/ingest/chat-title.ts';

describe('chat title', () => {
  it('uses the latest ai-title', () => {
    const t = ['{"type":"user","message":{}}', '{"type":"ai-title","aiTitle":"First idea","sessionId":"s"}', '{"type":"ai-title","aiTitle":"Agent farm city visualization","sessionId":"s"}'].join('\n');
    assert.equal(chatTitleFromText(t), 'Agent farm city visualization');
  });
  it('a user rename (custom-title) wins over ai-title', () => {
    const t = ['{"type":"custom-title","customTitle":"My farm","sessionId":"s"}', '{"type":"ai-title","aiTitle":"Auto name","sessionId":"s"}'].join('\n');
    assert.equal(chatTitleFromText(t), 'My farm');
  });
  it('ignores partial/malformed lines and returns undefined when absent', () => {
    assert.equal(chatTitleFromText('tle","aiTitle":"cut"}\n{"type":"user"}'), undefined);
  });
  it('reads it from a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-title-'));
    const f = join(dir, 's.jsonl');
    writeFileSync(f, '{"type":"user"}\n{"type":"ai-title","aiTitle":"From file","sessionId":"s"}\n');
    assert.equal(readChatTitle(f), 'From file');
    assert.equal(readChatTitle(join(dir, 'missing.jsonl')), undefined);
  });
});
