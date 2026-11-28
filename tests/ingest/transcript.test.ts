import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TailCheckpoint, TailRecord } from '../../src/core/contracts.ts';
import type { AgentEvent, TokenCounts } from '../../src/core/types.ts';
import { createTranscriptTailer } from '../../src/ingest/transcript.ts';
import { agentKey, reduceAgent } from '../../src/ingest/reduce.ts';
import { createStore } from '../../src/server/store.ts';

const MAIN_FIXTURE = path.resolve(import.meta.dirname, '../fixtures/claude/transcript-main.jsonl');

function makeMemCp() {
  const map = new Map<string, TailCheckpoint>();
  return {
    getCheckpoint: (p: string) => map.get(p),
    setCheckpoint: (p: string, cp: TailCheckpoint) => {
      map.set(p, cp);
    },
  };
}

function sumRecords(records: TailRecord[]): TokenCounts {
  const out: TokenCounts = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
  for (const r of records) {
    out.in += r.tokens.in;
    out.out += r.tokens.out;
    out.cacheRead += r.tokens.cacheRead;
    out.cacheWrite += r.tokens.cacheWrite;
  }
  return out;
}

function makeLine(opts: {
  id?: string;
  requestId?: string;
  sessionId?: string;
  uuid?: string;
  timestamp?: string;
  model?: string;
  inTok?: number;
  outTok?: number;
  cacheRead?: number;
  cacheWrite?: number;
  pad?: string;
}): string {
  const obj: Record<string, unknown> = {
    type: 'assistant',
    ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    ...(opts.requestId !== undefined ? { requestId: opts.requestId } : {}),
    ...(opts.uuid !== undefined ? { uuid: opts.uuid } : {}),
    ...(opts.timestamp !== undefined ? { timestamp: opts.timestamp } : {}),
    ...(opts.pad !== undefined ? { pad: opts.pad } : {}),
    message: {
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      model: opts.model ?? 'claude-sonnet-4-6',
      usage: {
        input_tokens: opts.inTok ?? 10,
        output_tokens: opts.outTok ?? 5,
        cache_read_input_tokens: opts.cacheRead ?? 0,
        cache_creation_input_tokens: opts.cacheWrite ?? 0,
      },
    },
  };
  return JSON.stringify(obj);
}

function applyPollToStore(
  store: ReturnType<typeof createStore>,
  filePath: string,
  pollRes: ReturnType<ReturnType<typeof createTranscriptTailer>['poll']>,
  opts: { provider?: 'claude'; accountId?: string; sessionId?: string; now?: number } = {},
) {
  const provider = opts.provider ?? 'claude';
  const accountId = opts.accountId ?? 'claude:default';
  const sessionId = opts.sessionId ?? 'sess-1';
  const now = opts.now ?? 1_700_000_000_000;
  store.transaction(() => {
    for (const r of pollRes.records) {
      const ev: AgentEvent = {
        id: r.eventId,
        ts: now,
        source: 'tail',
        provider,
        accountId,
        sessionId,
        kind: 'usage',
        tokens: r.tokens,
        ...(r.model ? { model: r.model } : {}),
      };
      if (!store.appendEvent(ev).applied) continue;
      const next = reduceAgent(store.getAgent(agentKey(ev)), ev, now);
      if (next) store.commitAgent(next);
    }
    store.setCheckpoint(filePath, pollRes.checkpoint);
  });
}

describe('createTranscriptTailer', () => {
  it('sums transcript-main.jsonl with message.id+requestId dedupe, returns zeros on second poll, handles append and truncation', () => {
    const raw = fs.readFileSync(MAIN_FIXTURE, 'utf8');
    const seen = new Set<string>();
    const expected = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
    let expectedMessages = 0;
    let expectedModel: string | undefined;

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      if (rec.type === 'assistant' && rec.message?.usage) {
        const key = `${rec.message.id}:${rec.requestId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        expected.in += rec.message.usage.input_tokens ?? 0;
        expected.out += rec.message.usage.output_tokens ?? 0;
        expected.cacheRead += rec.message.usage.cache_read_input_tokens ?? 0;
        expected.cacheWrite += rec.message.usage.cache_creation_input_tokens ?? 0;
        expectedModel = rec.message.model;
        expectedMessages += 1;
      }
    }

    const tailer = createTranscriptTailer(makeMemCp());
    const first = tailer.poll(MAIN_FIXTURE);
    assert.deepEqual(sumRecords(first.records), expected);
    assert.equal(first.messages, expectedMessages);
    assert.equal(first.records.at(-1)?.model, expectedModel);
    first.commit();

    const second = tailer.poll(MAIN_FIXTURE);
    assert.equal(second.records.length, 0);
    assert.equal(second.messages, 0);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-'));
    try {
      const tmpFile = path.join(tmpDir, 'transcript.jsonl');
      fs.copyFileSync(MAIN_FIXTURE, tmpFile);

      const t2 = createTranscriptTailer(makeMemCp());
      const init = t2.poll(tmpFile);
      assert.equal(init.messages, expectedMessages);
      init.commit();

      const extraLine = makeLine({
        id: 'msg_extra_1',
        requestId: 'req_extra_1',
        inTok: 100,
        outTok: 50,
        cacheRead: 10,
        cacheWrite: 5,
      });
      fs.appendFileSync(tmpFile, extraLine);
      assert.equal(t2.poll(tmpFile).messages, 0);

      fs.appendFileSync(tmpFile, '\n');
      const delta = t2.poll(tmpFile);
      assert.equal(delta.messages, 1);
      assert.equal(delta.records[0].model, 'claude-sonnet-4-6');
      assert.deepEqual(sumRecords(delta.records), { in: 100, out: 50, cacheRead: 10, cacheWrite: 5 });
      delta.commit();

      const resetLine = makeLine({
        id: 'msg_reset_1',
        requestId: 'req_reset_1',
        model: 'claude-opus-4-6',
        inTok: 7,
        outTok: 3,
      });
      fs.writeFileSync(tmpFile, resetLine + '\n');
      const afterTrunc = t2.poll(tmpFile);
      assert.equal(afterTrunc.messages, 1);
      assert.equal(afterTrunc.records[0].model, 'claude-opus-4-6');
      assert.deepEqual(sumRecords(afterTrunc.records), { in: 7, out: 3, cacheRead: 0, cacheWrite: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns zero result for missing files and skips malformed lines without throwing', () => {
    const tailer = createTranscriptTailer(makeMemCp());
    const missing = tailer.poll('/nonexistent/path/transcript.jsonl');
    assert.equal(missing.records.length, 0);
    assert.equal(missing.messages, 0);
    assert.deepEqual(missing.skipped, { malformed: 0, weakId: 0 });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-bad-'));
    try {
      const tmpFile = path.join(tmpDir, 'bad.jsonl');
      fs.writeFileSync(tmpFile, '{not json\n{"type":"user"}\n' + makeLine({ id: 'msg_ok', inTok: 5, outTok: 2 }) + '\n');
      const res = tailer.poll(tmpFile);
      assert.equal(res.skipped.malformed, 1);
      assert.equal(res.messages, 1);
      assert.deepEqual(sumRecords(res.records), { in: 5, out: 2, cacheRead: 0, cacheWrite: 0 });
      res.commit();
      assert.equal(tailer.poll(tmpFile).messages, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(a) poll without commit -> next poll returns the same records', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-a-'));
    try {
      const tmpFile = path.join(tmpDir, 'a.jsonl');
      fs.writeFileSync(tmpFile, makeLine({ id: 'm1', requestId: 'r1', inTok: 15, outTok: 5 }) + '\n');
      const cp = makeMemCp();
      const tailer = createTranscriptTailer(cp);

      const first = tailer.poll(tmpFile, 'agent-a');
      assert.equal(first.messages, 1);
      assert.equal(cp.getCheckpoint(tmpFile), undefined);

      const second = tailer.poll(tmpFile, 'agent-a');
      assert.equal(second.messages, 1);
      assert.deepEqual(second.records, first.records);

      second.commit();
      assert.ok(cp.getCheckpoint(tmpFile) !== undefined);
      assert.equal(tailer.poll(tmpFile, 'agent-a').messages, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(b) same eventId applied twice -> zero delta', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-b-'));
    try {
      const tmpFile = path.join(tmpDir, 'b.jsonl');
      fs.writeFileSync(tmpFile, makeLine({ id: 'm1', requestId: 'r1', inTok: 20, outTok: 10 }) + '\n');
      const store = createStore(':memory:');
      try {
        const tailer = createTranscriptTailer(store);
        const poll1 = tailer.poll(tmpFile, 'claude:claude:default:sess-1');
        applyPollToStore(store, tmpFile, poll1);
        // Intentionally do not call poll1.commit(), then apply again with the same eventId.
        const poll2 = tailer.poll(tmpFile, 'claude:claude:default:sess-1');
        applyPollToStore(store, tmpFile, poll2);

        const agent = store.getAgent('claude:claude:default:sess-1');
        assert.deepEqual(agent?.tokens, { in: 20, out: 10, cacheRead: 0, cacheWrite: 0 });
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(c) copy-truncate that changes the header is detected (prefixHash)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-c-'));
    try {
      const tmpFile = path.join(tmpDir, 'c.jsonl');
      const header1 = JSON.stringify({ type: 'session-owner', sessionId: 's1', pad: 'A'.repeat(240) });
      const line1 = makeLine({ id: 'm1', requestId: 'r1', inTok: 10, outTok: 2 });
      fs.writeFileSync(tmpFile, header1 + '\n' + line1 + '\n');

      const cp = makeMemCp();
      const tailer = createTranscriptTailer(cp);
      const first = tailer.poll(tmpFile, 'k');
      assert.equal(first.messages, 1);
      first.commit();

      // Overwrite with a different header and grow past the previous file size (same inode via writeFileSync).
      const header2 = JSON.stringify({ type: 'session-owner', sessionId: 's1', pad: 'B'.repeat(240) });
      const line2 = makeLine({ id: 'm2', requestId: 'r2', inTok: 30, outTok: 4, pad: 'C'.repeat(120) });
      fs.writeFileSync(tmpFile, header2 + '\n' + line2 + '\n');

      const second = tailer.poll(tmpFile, 'k');
      assert.equal(second.messages, 1);
      assert.deepEqual(sumRecords(second.records), { in: 30, out: 4, cacheRead: 0, cacheWrite: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(d) copy-truncate that keeps the header and regrows past offset is detected (tailHash)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-d-'));
    try {
      const tmpFile = path.join(tmpDir, 'd.jsonl');
      const sharedHeader = JSON.stringify({ type: 'session-owner', sessionId: 's1', pad: 'H'.repeat(280) });
      const line1 = makeLine({ id: 'm1', requestId: 'r1', inTok: 10, outTok: 2, pad: 'X'.repeat(120) });
      fs.writeFileSync(tmpFile, sharedHeader + '\n' + line1 + '\n');

      const cp = makeMemCp();
      const tailer = createTranscriptTailer(cp);
      const first = tailer.poll(tmpFile, 'k');
      assert.equal(first.messages, 1);
      first.commit();

      // Keep the exact first >256-byte header, replace the tail, and grow past previous offset.
      const line2 = makeLine({ id: 'm2', requestId: 'r2', inTok: 40, outTok: 8, pad: 'Y'.repeat(200) });
      fs.writeFileSync(tmpFile, sharedHeader + '\n' + line2 + '\n');

      const second = tailer.poll(tmpFile, 'k');
      assert.equal(second.messages, 1);
      assert.deepEqual(sumRecords(second.records), { in: 40, out: 8, cacheRead: 0, cacheWrite: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(e) crash between store txn and commit, file grows, re-poll -> only the new records add tokens', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-e-'));
    try {
      const tmpFile = path.join(tmpDir, 'e.jsonl');
      fs.writeFileSync(tmpFile, makeLine({ id: 'm1', requestId: 'r1', inTok: 11, outTok: 3 }) + '\n');

      const store = createStore(':memory:');
      try {
        const tailer1 = createTranscriptTailer(store);
        const poll1 = tailer1.poll(tmpFile, 'claude:claude:default:sess-1');
        applyPollToStore(store, tmpFile, poll1);
        // Simulate crash before poll1.commit()! File grows before restart.
        fs.appendFileSync(tmpFile, makeLine({ id: 'm2', requestId: 'r2', inTok: 22, outTok: 6 }) + '\n');

        const tailer2 = createTranscriptTailer(store);
        const poll2 = tailer2.poll(tmpFile, 'claude:claude:default:sess-1');
        applyPollToStore(store, tmpFile, poll2);
        poll2.commit();

        const agent = store.getAgent('claude:claude:default:sess-1');
        assert.deepEqual(agent?.tokens, { in: 33, out: 9, cacheRead: 0, cacheWrite: 0 });
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(f) ID-less records: different content both count, identical ones collapse', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-f-'));
    try {
      const tmpFile = path.join(tmpDir, 'f.jsonl');
      const recA1 = makeLine({ requestId: 'req_1', inTok: 10, outTok: 2, uuid: 'u1', timestamp: '2026-01-01T00:00:00Z' });
      const recA2 = makeLine({ requestId: 'req_1', inTok: 10, outTok: 2, uuid: 'u2', timestamp: '2026-01-01T00:00:01Z' });
      const recB = makeLine({ requestId: 'req_1', inTok: 15, outTok: 3, uuid: 'u3', timestamp: '2026-01-01T00:00:02Z' });
      fs.writeFileSync(tmpFile, [recA1, recA2, recB].join('\n') + '\n');

      const tailer = createTranscriptTailer(makeMemCp());
      const res = tailer.poll(tmpFile, 'k');
      assert.equal(res.skipped.weakId, 3);
      assert.equal(res.messages, 2);
      assert.deepEqual(sumRecords(res.records), { in: 25, out: 5, cacheRead: 0, cacheWrite: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(g) same message.id in two session transcripts of one agent -> both count', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-g-'));
    try {
      const file1 = path.join(tmpDir, 'sess-alpha.jsonl');
      const file2 = path.join(tmpDir, 'sess-beta.jsonl');
      fs.writeFileSync(file1, makeLine({ id: 'shared_msg', requestId: 'r1', inTok: 10, outTok: 2 }) + '\n');
      fs.writeFileSync(file2, makeLine({ id: 'shared_msg', requestId: 'r1', inTok: 30, outTok: 4 }) + '\n');

      const store = createStore(':memory:');
      try {
        const tailer = createTranscriptTailer(store);
        const p1 = tailer.poll(file1, 'claude:claude:default:boss');
        applyPollToStore(store, file1, p1, { sessionId: 'boss' });
        p1.commit();

        const p2 = tailer.poll(file2, 'claude:claude:default:boss');
        applyPollToStore(store, file2, p2, { sessionId: 'boss' });
        p2.commit();

        assert.notEqual(p1.records[0].eventId, p2.records[0].eventId);
        const agent = store.getAgent('claude:claude:default:boss');
        assert.deepEqual(agent?.tokens, { in: 40, out: 6, cacheRead: 0, cacheWrite: 0 });
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(h) >5 000 records then replay of the first -> zero delta', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-h-'));
    try {
      const tmpFile = path.join(tmpDir, 'h.jsonl');
      const lines: string[] = [];
      for (let i = 0; i < 5005; i++) {
        lines.push(makeLine({ id: `m_${i}`, requestId: `r_${i}`, inTok: 1, outTok: 1 }));
      }
      fs.writeFileSync(tmpFile, lines.join('\n') + '\n');

      const store = createStore(':memory:');
      try {
        const tailer = createTranscriptTailer(store);
        const p1 = tailer.poll(tmpFile, 'claude:claude:default:sess-h');
        assert.equal(p1.messages, 5005);
        applyPollToStore(store, tmpFile, p1, { sessionId: 'sess-h' });
        p1.commit();

        // Append a replay of m_0 (evicted from the 5000-entry LRU): tailer may emit it, store dedupes it.
        fs.appendFileSync(tmpFile, makeLine({ id: 'm_0', requestId: 'r_0', inTok: 1, outTok: 1 }) + '\n');
        const p2 = tailer.poll(tmpFile, 'claude:claude:default:sess-h');
        applyPollToStore(store, tmpFile, p2, { sessionId: 'sess-h' });
        p2.commit();

        const agent = store.getAgent('claude:claude:default:sess-h');
        assert.deepEqual(agent?.tokens, { in: 5005, out: 5005, cacheRead: 0, cacheWrite: 0 });
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(i) id-only line without requestId still counts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-i-'));
    try {
      const tmpFile = path.join(tmpDir, 'i.jsonl');
      fs.writeFileSync(tmpFile, makeLine({ id: 'msg_no_req', inTok: 12, outTok: 4 }) + '\n');
      const tailer = createTranscriptTailer(makeMemCp());
      const res = tailer.poll(tmpFile, 'k');
      assert.equal(res.messages, 1);
      assert.equal(res.skipped.weakId, 0);
      assert.deepEqual(sumRecords(res.records), { in: 12, out: 4, cacheRead: 0, cacheWrite: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(j) sessionId: line field wins over basename, basename used when no line has it, and stored sessionId survives reset', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-j-'));
    try {
      // 1. Line field wins over basename
      const fileWithLineSession = path.join(tmpDir, 'basename-ignored.jsonl');
      fs.writeFileSync(
        fileWithLineSession,
        makeLine({ id: 'm1', requestId: 'r1', sessionId: 'line-session-1', inTok: 5, outTok: 1 }) + '\n',
      );
      const cp = makeMemCp();
      const tailer = createTranscriptTailer(cp);
      const p1 = tailer.poll(fileWithLineSession, 'agent');
      assert.ok(p1.records[0].eventId.startsWith('usage:agent:line-session-1:'));
      p1.commit();

      // Truncate/reset with a line that has NO sessionId -> stored sessionId survives reset
      fs.writeFileSync(fileWithLineSession, makeLine({ id: 'm2', requestId: 'r2', inTok: 6, outTok: 2 }) + '\n');
      const p1AfterReset = tailer.poll(fileWithLineSession, 'agent');
      assert.ok(p1AfterReset.records[0].eventId.startsWith('usage:agent:line-session-1:'));

      // 2. Basename without .jsonl used when no line has sessionId
      const fileWithBasename = path.join(tmpDir, 'uuid-from-name.jsonl');
      fs.writeFileSync(fileWithBasename, makeLine({ id: 'm3', requestId: 'r3', inTok: 7, outTok: 3 }) + '\n');
      const p2 = tailer.poll(fileWithBasename, 'agent');
      assert.ok(p2.records[0].eventId.startsWith('usage:agent:uuid-from-name:'));

      // 3. Path hash fallback when no line has sessionId and filename does not end in .jsonl
      const fileNoExt = path.join(tmpDir, 'plainlog');
      fs.writeFileSync(fileNoExt, makeLine({ id: 'm4', requestId: 'r4', inTok: 8, outTok: 4 }) + '\n');
      const p3 = tailer.poll(fileNoExt, 'agent');
      assert.ok(p3.records[0].eventId.startsWith('usage:agent:p:'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(k) empty/fresh file commits no sessionId; later line with sessionId sets it', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-k-'));
    try {
      const abcFile = path.join(tmpDir, 'abc.jsonl');
      fs.writeFileSync(abcFile, '');
      const cp = makeMemCp();
      const tailer = createTranscriptTailer(cp);

      const emptyPoll = tailer.poll(abcFile, 'agent');
      assert.equal(emptyPoll.messages, 0);
      assert.equal(emptyPoll.checkpoint.sessionId, undefined);
      emptyPoll.commit();
      assert.equal(cp.getCheckpoint(abcFile)?.sessionId, undefined);

      fs.appendFileSync(
        abcFile,
        makeLine({ id: 'm1', requestId: 'r1', sessionId: 'real-session', inTok: 9, outTok: 3 }) + '\n',
      );
      const nextPoll = tailer.poll(abcFile, 'agent');
      assert.equal(nextPoll.messages, 1);
      assert.ok(nextPoll.records[0].eventId.includes('real-session'));
      assert.ok(nextPoll.records[0].eventId.startsWith('usage:agent:real-session:'));
      nextPoll.commit();
      assert.equal(cp.getCheckpoint(abcFile)?.sessionId, 'real-session');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(l) weak-ID canonicalization strips uuid and timestamp recursively (including nested objects and arrays)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-tailer-l-'));
    try {
      const tmpFile = path.join(tmpDir, 'l.jsonl');
      const makeNestedLine = (msgTs: string, nestedUuid: string, reqId: string) =>
        JSON.stringify({
          type: 'assistant',
          requestId: reqId,
          message: {
            model: 'claude-sonnet-4-6',
            timestamp: msgTs,
            content: [{ type: 'text', text: 'hello', uuid: nestedUuid }],
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        });

      // Pair 1: differs only in message.timestamp
      const pair1a = makeNestedLine('2026-01-01T00:00:00Z', 'same-uuid', 'req_ts');
      const pair1b = makeNestedLine('2026-01-01T00:00:05Z', 'same-uuid', 'req_ts');

      // Pair 2: differs only in nested uuid inside message.content array
      const pair2a = makeNestedLine('2026-01-01T00:00:00Z', 'uuid-1', 'req_uuid');
      const pair2b = makeNestedLine('2026-01-01T00:00:00Z', 'uuid-2', 'req_uuid');

      fs.writeFileSync(tmpFile, [pair1a, pair1b, pair2a, pair2b].join('\n') + '\n');

      const tailer = createTranscriptTailer(makeMemCp());
      const res = tailer.poll(tmpFile, 'k');
      assert.equal(res.skipped.weakId, 4);
      assert.equal(res.messages, 2);
      assert.deepEqual(sumRecords(res.records), { in: 20, out: 10, cacheRead: 0, cacheWrite: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
