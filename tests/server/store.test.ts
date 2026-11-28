import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AccountRecord, AgentEvent, AgentRecord } from '../../src/core/types.ts';
import { createStore } from '../../src/server/store.ts';

function makeEvent(id: string, ts = 1_700_000_000_000): AgentEvent {
  return {
    id,
    ts,
    source: 'hook',
    provider: 'claude',
    accountId: 'claude:default',
    sessionId: 'sess-1',
    kind: 'tool.pre',
    tool: { name: 'Bash', summary: 'run tests' },
  };
}

function makeAgent(key: string, overrides?: Partial<AgentRecord>): AgentRecord {
  return {
    key,
    provider: 'claude',
    accountId: 'claude:default',
    sessionId: 'sess-1',
    isBoss: true,
    name: 'Atlas',
    status: 'working',
    statusSince: 1_700_000_000_000,
    lastEventAt: 1_700_000_000_000,
    lastEventTs: 1_700_000_000_000,
    files: [],
    tokens: { in: 10, out: 20, cacheRead: 0, cacheWrite: 0 },
    ended: false,
    ...overrides,
  };
}

function makeAccount(id: string): AccountRecord {
  return {
    id,
    provider: 'claude',
    label: 'Default',
    plan: 'max',
    main: true,
  };
}

describe('store', () => {
  it('1. appendEvent dedupes by event id', () => {
    const store = createStore(':memory:');
    try {
      const ev = makeEvent('claude:claude:default:sess-1:tool.pre:u1');
      assert.deepEqual(store.appendEvent(ev), { applied: true });
      assert.deepEqual(store.appendEvent(ev), { applied: false });
      assert.deepEqual(store.appendEvent(makeEvent('claude:claude:default:sess-1:tool.pre:u2')), { applied: true });
    } finally {
      store.close();
    }
  });

  it('2b. quotaHistory on an account record survives commit → snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-store-'));
    const store = createStore(join(dir, 'farm.db'));
    try {
      const acc = { ...makeAccount('claude:default'), quotaHistory: [{ t: 1, session: 10, weekly: 2 }, { t: 2, session: 12, weekly: null }] };
      store.commitAccount(acc);
      assert.deepEqual(store.snapshot().accounts[0].quotaHistory, acc.quotaHistory);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('2. commitAgent/commitAccount/commitFeed increment seq and update snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-store-'));
    const dbPath = join(dir, 'farm.db');
    const store = createStore(dbPath);
    try {
      assert.deepEqual(store.snapshot(), { cursor: 0, agents: [], accounts: [] });

      const a1 = makeAgent('claude:claude:default:sess-1');
      const m1 = store.commitAgent(a1);
      assert.equal(m1.seq, 1);
      assert.equal(m1.type, 'agent.upsert');
      assert.deepEqual(m1.data, a1);

      const a1Updated = makeAgent('claude:claude:default:sess-1', { status: 'done', ended: true });
      const m2 = store.commitAgent(a1Updated);
      assert.equal(m2.seq, 2);

      const acc = makeAccount('claude:default');
      const m3 = store.commitAccount(acc);
      assert.equal(m3.seq, 3);
      assert.equal(m3.type, 'account.update');

      const m4 = store.commitFeed({ kind: 'info', text: 'Started session' });
      assert.equal(m4.seq, 4);
      assert.equal(m4.type, 'feed');

      assert.deepEqual(store.getAgent(a1.key), a1Updated);
      assert.equal(store.getAgent('missing'), undefined);

      const snap = store.snapshot();
      assert.equal(snap.cursor, 4);
      assert.deepEqual(snap.agents, [a1Updated]);
      assert.deepEqual(snap.accounts, [acc]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. messagesSince returns newer messages and null when after is older than retained window', () => {
    const store = createStore(':memory:', { retainMessages: 3 });
    try {
      assert.deepEqual(store.messagesSince(0), []);

      for (let i = 1; i <= 5; i++) {
        store.commitFeed({ kind: 'info', text: `msg-${i}` });
      }
      // Retained window is last 3 messages: seq 3, 4, 5 (min retained = 3).
      // after < 3 - 1 (= 2) must return null.
      assert.equal(store.messagesSince(0), null);
      assert.equal(store.messagesSince(1), null);

      const from2 = store.messagesSince(2);
      assert.ok(from2 !== null);
      assert.deepEqual(
        from2.map((m) => m.seq),
        [3, 4, 5]
      );

      const from3 = store.messagesSince(3);
      assert.ok(from3 !== null);
      assert.deepEqual(
        from3.map((m) => m.seq),
        [4, 5]
      );

      const limited = store.messagesSince(2, 2);
      assert.ok(limited !== null);
      assert.deepEqual(
        limited.map((m) => m.seq),
        [3, 4]
      );

      assert.deepEqual(store.messagesSince(5), []);
    } finally {
      store.close();
    }
  });

  it('4. checkpoints round-trip and upsert', () => {
    const store = createStore(':memory:');
    try {
      const p = '/tmp/transcript.jsonl';
      assert.equal(store.getCheckpoint(p), undefined);

      store.setCheckpoint(p, { inode: 12345, offset: 512 });
      assert.deepEqual(store.getCheckpoint(p), { inode: 12345, offset: 512 });

      store.setCheckpoint(p, { inode: 12345, offset: 1024 });
      assert.deepEqual(store.getCheckpoint(p), { inode: 12345, offset: 1024 });
    } finally {
      store.close();
    }
  });

  it('prune deletes events older than 7 days and messages outside retained window', () => {
    const store = createStore(':memory:', { retainMessages: 2 });
    try {
      const now = 1_700_000_000_000;
      const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;
      const oneDayAgo = now - 1 * 24 * 60 * 60 * 1000;

      store.appendEvent(makeEvent('old-ev', eightDaysAgo));
      store.appendEvent(makeEvent('recent-ev', oneDayAgo));

      store.commitFeed({ kind: 'info', text: 'm1' });
      store.commitFeed({ kind: 'info', text: 'm2' });
      store.commitFeed({ kind: 'info', text: 'm3' });
      store.commitFeed({ kind: 'info', text: 'm4' });

      store.prune(now);

      // Old event was deleted so re-inserting with same id succeeds; recent event still exists.
      assert.deepEqual(store.appendEvent(makeEvent('old-ev', eightDaysAgo)), { applied: true });
      assert.deepEqual(store.appendEvent(makeEvent('recent-ev', oneDayAgo)), { applied: false });

      // Messages 1 & 2 pruned, 3 & 4 retained.
      assert.equal(store.messagesSince(1), null);
      const retained = store.messagesSince(2);
      assert.ok(retained !== null);
      assert.deepEqual(
        retained.map((m) => m.seq),
        [3, 4]
      );
    } finally {
      store.close();
    }
  });

  it('removeAgent deletes agent and appends agent.remove message, or returns null if absent', () => {
    const store = createStore(':memory:');
    try {
      assert.equal(store.removeAgent('missing'), null);
      assert.equal(store.snapshot().cursor, 0);

      const a1 = makeAgent('claude:claude:default:sess-1');
      const a2 = makeAgent('claude:claude:default:sess-2');
      store.commitAgent(a1);
      store.commitAgent(a2);

      const msg = store.removeAgent(a1.key);
      assert.ok(msg !== null);
      assert.equal(msg.seq, 3);
      assert.equal(msg.type, 'agent.remove');
      assert.deepEqual(msg.data, { key: a1.key });

      assert.equal(store.getAgent(a1.key), undefined);
      assert.deepEqual(store.getAgent(a2.key), a2);
      const snap = store.snapshot();
      assert.equal(snap.cursor, 3);
      assert.deepEqual(snap.agents, [a2]);

      // Removing again returns null without appending a message.
      assert.equal(store.removeAgent(a1.key), null);
      assert.equal(store.snapshot().cursor, 3);
    } finally {
      store.close();
    }
  });

  it('transaction commits atomically, supports nested commitAgent, and rolls back on error', () => {
    const store = createStore(':memory:');
    try {
      store.transaction(() => {
        const ev = makeEvent('ev-tx-1');
        assert.deepEqual(store.appendEvent(ev), { applied: true });
        store.commitAgent(makeAgent('claude:claude:default:sess-1'));
        store.setCheckpoint('/tmp/tx.jsonl', {
          inode: 7,
          offset: 128,
          prefixHash: 'ph',
          tailHash: 'th',
          sessionId: 'sess-tx',
        });
      });
      assert.ok(store.getAgent('claude:claude:default:sess-1') !== undefined);
      assert.deepEqual(store.getCheckpoint('/tmp/tx.jsonl'), {
        inode: 7,
        offset: 128,
        prefixHash: 'ph',
        tailHash: 'th',
        sessionId: 'sess-tx',
      });

      assert.throws(() => {
        store.transaction(() => {
          store.appendEvent(makeEvent('ev-tx-rollback'));
          store.setCheckpoint('/tmp/tx.jsonl', { inode: 7, offset: 999 });
          throw new Error('boom');
        });
      }, /boom/);

      // Rolled back: ev-tx-rollback is not recorded and checkpoint offset remains 128.
      assert.deepEqual(store.appendEvent(makeEvent('ev-tx-rollback')), { applied: true });
      assert.equal(store.getCheckpoint('/tmp/tx.jsonl')?.offset, 128);
    } finally {
      store.close();
    }
  });
});
