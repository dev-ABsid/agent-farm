import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildChildEnv, createRunner } from '../../src/runs/runner.ts';
import type { BuildArgv, RunRecord, RunSpec, StreamUpdate } from '../../src/core/contracts-s2.ts';

const FAKE_CLI = path.resolve(import.meta.dirname, 'fake-cli.mjs');
const STREAMS_DIR = path.resolve(import.meta.dirname, '../fixtures/streams');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-farm-runner-'));
  tempDirs.push(dir);
  return dir;
}

function makeSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    provider: 'claude',
    model: 'test-model',
    prompt: 'secret prompt text that must not be stored',
    cwd: os.tmpdir(),
    accountId: 'claude:default',
    mode: 'text',
    ...overrides,
  };
}

function fakeArgv(extraArgsForSpec: (spec: RunSpec) => string[]): BuildArgv {
  return (spec) => ({
    cmd: process.execPath,
    args: [FAKE_CLI, ...extraArgsForSpec(spec)],
    env: { NO_COLOR: '1' },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('createRunner', () => {
  it('runs a fixture to done with finalText, tokens, sessionId, and omits raw prompt', async () => {
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--fixture', path.join(STREAMS_DIR, 'claude.jsonl'), '--chunk', '--delay', '2']),
    });

    const events: Array<{ run: RunRecord; u: StreamUpdate }> = [];
    const unsub = runner.onUpdate((run, u) => events.push({ run, u }));

    const spec = makeSpec({ requestId: 'run-done-claude' });
    const started = runner.start(spec);
    assert.equal(started.status, 'running');
    assert.equal('prompt' in started.spec, false);
    assert.equal(started.spec.promptChars, spec.prompt.length);

    const finalRec = await runner.wait(started.id);
    unsub();

    assert.equal(finalRec.status, 'done');
    assert.equal(finalRec.finalText, 'hello from the readme');
    assert.equal(finalRec.sessionId, 'b11eff9b-81ed-4aa8-8ab2-b369ca692678');
    assert.deepEqual(finalRec.tokens, { in: 4, out: 82, cacheRead: 66762, cacheWrite: 15042 });
    assert.ok(finalRec.endedAt && finalRec.endedAt >= finalRec.startedAt);
    assert.equal(events.at(-1)?.u.kind, 'result');
    assert.equal(events.at(-1)?.u.text, 'hello from the readme');
  });

  it('fills finalText from last text.full for mirai and caps finalText at 20 KB', async () => {
    const bigText = 'A'.repeat(25 * 1024);
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv((spec) =>
        spec.requestId === 'mirai-1'
          ? ['--fixture', path.join(STREAMS_DIR, 'mirai.jsonl'), '--delay', '1']
          : [
              '--line',
              JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: bigText } }),
              '--line',
              JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 20 } }),
            ],
      ),
    });

    runner.start(makeSpec({ requestId: 'mirai-1', provider: 'mirai' }));
    const miraiDone = await runner.wait('mirai-1');
    assert.equal(miraiDone.status, 'done');
    assert.equal(miraiDone.finalText, 'the meeting may begin');

    runner.start(makeSpec({ requestId: 'mirai-big', provider: 'mirai' }));
    const bigDone = await runner.wait('mirai-big');
    assert.equal(bigDone.status, 'done');
    assert.equal(Buffer.byteLength(bigDone.finalText ?? '', 'utf8'), 20 * 1024);
  });

  it('enforces idempotent start by requestId', async () => {
    let builds = 0;
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: (spec) => {
        builds += 1;
        return {
          cmd: process.execPath,
          args: [FAKE_CLI, '--fixture', path.join(STREAMS_DIR, 'mirai.jsonl'), '--delay', '5'],
          env: { NO_COLOR: '1' },
        };
      },
    });

    const spec = makeSpec({ requestId: 'same-id', provider: 'mirai' });
    const a = runner.start(spec);
    const b = runner.start(spec);
    assert.equal(builds, 1);
    assert.equal(a.id, b.id);
    assert.equal(runner.list().length, 1);
    const done = await runner.wait('same-id');
    assert.equal(done.status, 'done');
    assert.equal(runner.get('same-id')?.status, 'done');
  });

  it('marks non-zero exit as failed with exit code or stderr tail', async () => {
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv((spec) =>
        spec.requestId === 'fail-code'
          ? ['--exit', '3']
          : spec.requestId === 'fail-stderr-chunk'
            ? ['--stderr', 'a'.repeat(5000) + 'b'.repeat(5000) + 'FINAL_TAIL', '--exit', '2']
            : ['--stderr', 'x'.repeat(5000) + 'TAIL_ERR', '--exit', '2'],
      ),
    });

    runner.start(makeSpec({ requestId: 'fail-code' }));
    const r1 = await runner.wait('fail-code');
    assert.equal(r1.status, 'failed');
    assert.equal(r1.error, 'exit 3');

    runner.start(makeSpec({ requestId: 'fail-stderr' }));
    const r2 = await runner.wait('fail-stderr');
    assert.equal(r2.status, 'failed');
    assert.ok(r2.error && Buffer.byteLength(r2.error, 'utf8') <= 4 * 1024);
    assert.ok(r2.error?.endsWith('TAIL_ERR'));

    runner.start(makeSpec({ requestId: 'fail-stderr-chunk' }));
    const r3 = await runner.wait('fail-stderr-chunk');
    assert.equal(r3.status, 'failed');
    assert.equal(Buffer.byteLength(r3.error ?? '', 'utf8'), 4 * 1024);
    assert.ok(r3.error?.endsWith('FINAL_TAIL'));
  });

  it('cancel kills the whole process group including grandchild and ignores late output', async () => {
    const dir = makeTempDir();
    const pidFile = path.join(dir, 'grandchild.pid');
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--grandchild-pid', pidFile, '--hang']),
    });

    const updatesAfterCancel: StreamUpdate[] = [];
    let cancelledAt = false;
    runner.onUpdate((_run, u) => {
      if (cancelledAt) updatesAfterCancel.push(u);
    });

    const rec = runner.start(makeSpec({ requestId: 'cancel-group' }));

    let grandchildPid = 0;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(pidFile)) {
        const raw = fs.readFileSync(pidFile, 'utf8').trim();
        if (raw) {
          grandchildPid = Number(raw);
          break;
        }
      }
      await delay(25);
    }
    assert.ok(grandchildPid > 0, 'grandchild should have written its pid');

    cancelledAt = true;
    assert.equal(runner.cancel(rec.id), true);
    assert.equal(runner.cancel(rec.id), false);

    const finalRec = await runner.wait(rec.id);
    assert.equal(finalRec.status, 'cancelled');
    assert.deepEqual(updatesAfterCancel, [{ kind: 'error', error: 'cancelled' }]);

    await delay(50);
    assert.throws(() => process.kill(grandchildPid, 0), /ESRCH/);
  });

  it('marks run as timeout when timeoutMs expires', async () => {
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--hang']),
    });

    const rec = runner.start(makeSpec({ requestId: 'to-1', timeoutMs: 60 }));
    const finalRec = await runner.wait(rec.id);
    assert.equal(finalRec.status, 'timeout');
    assert.equal(finalRec.error, 'timeout');
  });

  it('marks missing binary as failed and validates cwd exists', async () => {
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: () => ({
        cmd: '/nonexistent/binary/path/agent-farm-missing',
        args: [],
        env: { NO_COLOR: '1' },
      }),
    });

    assert.throws(() => runner.start(makeSpec({ requestId: 'bad-cwd', cwd: '/nonexistent/cwd/path-xyz' })));

    const rec = runner.start(makeSpec({ requestId: 'enoent-1' }));
    const finalRec = await runner.wait(rec.id);
    assert.equal(finalRec.status, 'failed');
    assert.ok(finalRec.error && finalRec.error.length > 0);
  });

  it('shutdown cancels all running runs and waits until all are final', async () => {
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--hang']),
    });

    runner.start(makeSpec({ requestId: 'sd-1' }));
    runner.start(makeSpec({ requestId: 'sd-2' }));
    await delay(30);

    await runner.shutdown();
    const list = runner.list();
    assert.equal(list.length, 2);
    for (const item of list) {
      assert.equal(item.status, 'cancelled');
    }
  });

  it('discards oversized lines without breaking subsequent valid lines and caps streaming deltas at 20 KB', async () => {
    const chunkA = 'x'.repeat(12 * 1024);
    const chunkB = 'y'.repeat(12 * 1024);
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv((spec) =>
        spec.requestId === 'oversized-1'
          ? [
              '--oversized-bytes',
              String(600 * 1024),
              '--line',
              JSON.stringify({ type: 'result', subtype: 'success', result: 'recovered after giant line' }),
            ]
          : [
              '--line',
              JSON.stringify({
                type: 'stream_event',
                event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunkA } },
              }),
              '--line',
              JSON.stringify({
                type: 'stream_event',
                event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunkB } },
              }),
            ],
      ),
    });

    runner.start(makeSpec({ requestId: 'oversized-1' }));
    const oversizedDone = await runner.wait('oversized-1');
    assert.equal(oversizedDone.status, 'done');
    assert.equal(oversizedDone.finalText, 'recovered after giant line');

    runner.start(makeSpec({ requestId: 'delta-cap-1' }));
    const deltaDone = await runner.wait('delta-cap-1');
    assert.equal(deltaDone.status, 'done');
    assert.equal(Buffer.byteLength(deltaDone.finalText ?? '', 'utf8'), 20 * 1024);
    assert.ok(deltaDone.finalText?.startsWith(chunkA));
    assert.ok(deltaDone.finalText?.endsWith('y'.repeat(8 * 1024)));
  });

  it('isolates throwing onUpdate listeners and still resolves wait on finalize', async () => {
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--line', JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })]),
    });

    const received: string[] = [];
    runner.onUpdate(() => {
      throw new Error('subscriber boom');
    });
    runner.onUpdate((_run, u) => {
      received.push(u.kind);
    });

    runner.start(makeSpec({ requestId: 'throw-listener' }));
    const finalRec = await runner.wait('throw-listener');
    assert.equal(finalRec.status, 'done');
    assert.equal(finalRec.finalText, 'ok');
    assert.deepEqual(received, ['result', 'result']);
  });

  it('retains SIGTERM escalation after group leader closes until orphan group member exits', async () => {
    const dir = makeTempDir();
    const orphanFile = path.join(dir, 'orphan.pid');
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--orphan-pid', orphanFile, '--hang']),
    });

    const rec = runner.start(makeSpec({ requestId: 'orphan-escalate' }));

    let orphanPid = 0;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(orphanFile)) {
        const raw = fs.readFileSync(orphanFile, 'utf8').trim();
        if (raw) {
          orphanPid = Number(raw);
          break;
        }
      }
      await delay(25);
    }
    assert.ok(orphanPid > 0, 'orphan grandchild should have written its pid');

    assert.equal(runner.cancel(rec.id), true);
    const finalRec = await runner.wait(rec.id);
    assert.equal(finalRec.status, 'cancelled');

    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
        return state !== 'Z';
      } catch {
        return true;
      }
    };

    // Orphan ignores SIGINT and closed no pipes, so it is still alive right after leader closes.
    assert.equal(isAlive(orphanPid), true);

    // Wait past the 3 s SIGTERM escalation window.
    for (let i = 0; i < 40; i++) {
      if (!isAlive(orphanPid)) break;
      await delay(100);
    }
    assert.equal(isAlive(orphanPid), false);
  });
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return true;
  }
}

async function waitForPidFile(file: string): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    if (raw) return Number(raw);
    await delay(10);
  }
  assert.fail(`pid file never written: ${file}`);
}

async function waitDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid)) {
    if (Date.now() > deadline) return false;
    await delay(25);
  }
  return true;
}

const RESULT_LINE = JSON.stringify({ type: 'result', subtype: 'success', result: 'all good' });

describe('buildChildEnv', () => {
  it('keeps allowlisted vars and provider env, drops Claude Code session vars and everything else', () => {
    const env = buildChildEnv(
      {
        PATH: '/bin',
        HOME: '/home/u',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'C',
        XDG_RUNTIME_DIR: '/run/user/1',
        NVM_DIR: '/nvm',
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: 'sess',
        CLAUDE_CODE_MESSAGING_TOKEN: 'tok',
        CLAUDE_CODE_CHILD_SESSION: '1',
        CLAUDE_CONFIG_DIR: '/stray',
        AWS_SECRET_ACCESS_KEY: 'shh',
      },
      { CODEX_HOME: '/codex', CLAUDE_CONFIG_DIR: '/acct', CLAUDE_CODE_EXTRA: 'x', MAYBE: undefined },
    );
    assert.deepEqual(env, {
      PATH: '/bin',
      HOME: '/home/u',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      XDG_RUNTIME_DIR: '/run/user/1',
      NVM_DIR: '/nvm',
      CODEX_HOME: '/codex',
      CLAUDE_CONFIG_DIR: '/acct',
    });
  });

  it('does not leak the daemon environment into spawned children', async () => {
    const dir = makeTempDir();
    const script = path.join(dir, 'env.mjs');
    fs.writeFileSync(
      script,
      `console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify(Object.keys(process.env)) }));`,
    );
    const leaky = ['CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CONFIG_DIR', 'SOME_DAEMON_SECRET'];
    const saved = Object.fromEntries(leaky.map((k) => [k, process.env[k]]));
    for (const k of leaky) process.env[k] = 'leak';
    try {
      const runner = createRunner({
        home: '/home/tester',
        buildArgv: () => ({ cmd: process.execPath, args: [script], env: { CODEX_HOME: '/codex' } }),
      });
      runner.start(makeSpec({ requestId: 'env-leak' }));
      const done = await runner.wait('env-leak');
      assert.equal(done.status, 'done');
      const keys: string[] = JSON.parse(done.finalText ?? '[]');
      assert.ok(keys.includes('PATH'));
      assert.ok(keys.includes('CODEX_HOME'));
      for (const bad of leaky) assert.equal(keys.includes(bad), false, `${bad} leaked`);
    } finally {
      for (const k of leaky) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});

describe('run finish with lingering background process', () => {
  it('succeeded run with a grandchild holding stdout is done (not failed, not retried) and the group is reaped', async () => {
    const dir = makeTempDir();
    const pidFile = path.join(dir, 'bg.pid');
    const runner = createRunner({
      home: '/home/tester',
      backoffMs: [10],
      buildArgv: fakeArgv(() => ['--bg-pid', pidFile, '--line', RESULT_LINE]),
    });
    const finals: StreamUpdate[] = [];
    runner.onUpdate((_r, u) => {
      if (u.kind === 'result' || u.kind === 'error') finals.push(u);
    });

    runner.start(makeSpec({ requestId: 'bg-ok', retry: { max: 2 } }));
    const bgPid = await waitForPidFile(pidFile);
    const done = await runner.wait('bg-ok');

    assert.equal(done.status, 'done');
    assert.equal(done.finalText, 'all good');
    assert.equal(done.attempts, 1);
    assert.equal(await waitDead(bgPid, 4_000), true, 'grandchild should be terminated after the run finished');

    await delay(100);
    assert.equal(runner.list().length, 1, 'no retry launched');
    assert.equal(finals.length, 2, 'one result update per emitted result (stream line + finalize), no second finalize');
    await runner.shutdown();
  });

  it('ignores stdout that arrives after the run is finalized and kills the late writer', async () => {
    const dir = makeTempDir();
    const pidFile = path.join(dir, 'late.pid');
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--grandchild-pid', pidFile, '--line', RESULT_LINE]),
    });
    const kinds: string[] = [];
    runner.onUpdate((_r, u) => kinds.push(u.kind));

    runner.start(makeSpec({ requestId: 'late-out' }));
    const gcPid = await waitForPidFile(pidFile);
    const done = await runner.wait('late-out');
    const seen = kinds.length;

    assert.equal(done.status, 'done');
    assert.equal(done.finalText, 'all good');
    assert.equal(kinds.at(-1), 'result');
    await delay(150);
    assert.equal(kinds.length, seen, 'no updates after finalize');
    assert.equal(await waitDead(gcPid, 4_000), true);
    await runner.shutdown();
  });

  it('a failed run also has its leftover process group terminated', async () => {
    const dir = makeTempDir();
    const pidFile = path.join(dir, 'bg-fail.pid');
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--bg-pid', pidFile, '--exit', '3']),
    });
    runner.start(makeSpec({ requestId: 'bg-fail' }));
    const bgPid = await waitForPidFile(pidFile);
    const done = await runner.wait('bg-fail');
    assert.equal(done.status, 'failed');
    assert.equal(await waitDead(bgPid, 4_000), true);
    await runner.shutdown();
  });

  it('shutdown resolves only after every process group is gone, even one that ignores SIGINT', async () => {
    const dir = makeTempDir();
    const orphanFile = path.join(dir, 'sd-orphan.pid');
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--orphan-pid', orphanFile, '--hang']),
    });
    runner.start(makeSpec({ requestId: 'sd-orphan' }));
    const orphanPid = await waitForPidFile(orphanFile);

    await runner.shutdown();
    assert.equal(pidAlive(orphanPid), false, 'orphan must be dead once shutdown resolves');
    assert.equal(runner.get('sd-orphan')?.status, 'cancelled');
  });
});
