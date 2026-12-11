import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRunner } from '../../src/runs/runner.ts';
import { runToAgent } from '../../src/runs/city.ts';
import { resolveSeats } from '../../src/runs/seats.ts';
import { createApi } from '../../src/api.ts';
import type { BuildArgv, MeetingEngine, RunPhase, RunRecord, RunSpec, StreamUpdate } from '../../src/core/contracts-s2.ts';

const FAKE_CLI = path.resolve(import.meta.dirname, 'fake-cli.mjs');
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-farm-watchdog-'));
  tempDirs.push(dir);
  return dir;
}

function writeScript(dir: string, name: string, code: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, code, 'utf8');
  return file;
}

function makeSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    requestId: `wd-${Math.random().toString(36).slice(2)}`,
    provider: 'claude',
    model: 'test-model',
    prompt: 'test prompt',
    cwd: os.tmpdir(),
    accountId: 'claude:default',
    mode: 'tools',
    retry: { max: 0 },
    ...overrides,
  };
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(5);
  }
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

describe('run watchdog', () => {
  it('exit at 1s before first progress -> failed with diagnosis including exit code and stderr tail', async () => {
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: fakeArgv(() => ['--stderr', 'line1\nline2\nauth failed', '--delay', '30', '--exit', '2']),
    });
    try {
      const rec = runner.start(makeSpec({ requestId: 'fast-exit-1' }));
      assert.equal(rec.phase, 'starting');
      assert.equal(rec.attempts, 1);

      const done = await runner.wait('fast-exit-1');
      assert.equal(done.status, 'failed');
      assert.equal(done.phase, undefined);
      assert.ok(done.diagnosis?.includes('failed to start'), done.diagnosis);
      assert.ok(done.diagnosis?.includes('exit 2'), done.diagnosis);
      assert.ok(done.diagnosis?.includes('auth failed'), done.diagnosis);
    } finally {
      await runner.shutdown();
    }
  });

  it('no output within startTimeoutMs -> failed with diagnosis "no output within Ns"', async () => {
    let fakeNow = 1_000_000;
    const runner = createRunner({
      home: '/home/tester',
      now: () => fakeNow,
      startTimeoutMs: 60,
      buildArgv: fakeArgv(() => ['--hang']),
    });
    try {
      runner.start(makeSpec({ requestId: 'no-output-1' }));
      fakeNow += 60;
      const done = await runner.wait('no-output-1');
      assert.equal(done.status, 'failed');
      assert.ok(done.diagnosis?.includes('no output within'), done.diagnosis);
    } finally {
      await runner.shutdown();
    }
  });

  it('progress resets lease so run does not stall while active', async () => {
    const dir = makeTempDir();
    const script = writeScript(
      dir,
      'active.mjs',
      `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
      let i = 0;
      const iv = setInterval(() => {
        i++;
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } } }));
        if (i >= 4) {
          clearInterval(iv);
          console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }));
          process.exit(0);
        }
      }, 25);
      `,
    );
    const runner = createRunner({
      home: '/home/tester',
      stallMs: 60,
      toolStallMs: 120,
      buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }),
    });
    const phases: RunPhase[] = [];
    runner.onUpdate((_r, u) => {
      if (u.kind === 'phase' && u.phase) phases.push(u.phase);
    });
    try {
      runner.start(makeSpec({ requestId: 'active-lease' }));
      const done = await runner.wait('active-lease');
      assert.equal(done.status, 'done');
      assert.equal(phases.includes('stalled'), false);
      assert.equal(done.lastProgressKind, 'result');
      assert.ok(done.firstEventAt);
      assert.ok(done.lastProgressAt);
    } finally {
      await runner.shutdown();
    }
  });

  it('stall -> phase stalled -> timeout after further stallMs', async () => {
    const dir = makeTempDir();
    const script = writeScript(
      dir,
      'stall.mjs',
      `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
      setInterval(() => {}, 1000);
      `,
    );
    let fakeNow = 10_000_000;
    const iv = setInterval(() => {
      fakeNow += 20;
    }, 15);
    const phases: Array<{ phase: RunPhase; diag?: string }> = [];
    const runner = createRunner({
      home: '/home/tester',
      now: () => fakeNow,
      stallMs: 60,
      toolStallMs: 120,
      onPhaseChange: (r, _prev, next) => phases.push({ phase: next, diag: r.diagnosis }),
      buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }),
    });
    try {
      runner.start(makeSpec({ requestId: 'stall-1' }));
      const done = await runner.wait('stall-1');
      assert.equal(done.status, 'timeout');
      assert.ok(done.diagnosis?.startsWith('stalled: no progress for'), done.diagnosis);
      assert.ok(phases.some((p) => p.phase === 'working'));
      assert.ok(phases.some((p) => p.phase === 'stalled'));
    } finally {
      clearInterval(iv);
      await runner.shutdown();
    }
  });

  it('tool in flight uses toolStallMs without entering waiting phase', async () => {
    const dir = makeTempDir();
    const script = writeScript(
      dir,
      'tool-wait.mjs',
      `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'sleep 10' } }] } }));
      setInterval(() => {}, 1000);
      `,
    );
    let fakeNow = 20_000_000;
    const iv = setInterval(() => {
      fakeNow += 20;
    }, 15);
    const phases: RunPhase[] = [];
    const runner = createRunner({
      home: '/home/tester',
      now: () => fakeNow,
      waitingToolMs: 40,
      stallMs: 60,
      toolStallMs: 180,
      onPhaseChange: (_r, _prev, next) => phases.push(next),
      buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }),
    });
    try {
      runner.start(makeSpec({ requestId: 'tool-stall-1', provider: 'claude' }));
      const done = await runner.wait('tool-stall-1');
      assert.equal(done.status, 'timeout');
      assert.equal(phases.includes('waiting'), false, `did not expect waiting in ${phases.join(',')}`);
      assert.ok(phases.includes('stalled'), `expected stalled in ${phases.join(',')}`);
      // Ensure it waited for toolStallMs (180ms) + stallMs (60ms) = 240ms, not just 120ms.
      assert.ok(done.endedAt! - done.firstEventAt! >= 220);
    } finally {
      clearInterval(iv);
      await runner.shutdown();
    }
  });

  it('transcript growth renews lease while non-growth polling does not', async () => {
    const dir = makeTempDir();
    const transcriptFile = path.join(dir, 'session.jsonl');
    fs.writeFileSync(transcriptFile, '{"init":1}\n', 'utf8');

    const script = writeScript(
      dir,
      'transcript-run.mjs',
      `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', transcript_path: ${JSON.stringify(transcriptFile)} }));
      setInterval(() => {}, 1000);
      `,
    );

    const runner = createRunner({
      home: dir,
      stallMs: 120,
      toolStallMs: 240,
      transcriptPollMs: 20,
      buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }),
    });
    try {
      runner.start(makeSpec({ requestId: 'transcript-1' }));
      await waitFor(() => runner.get('transcript-1')?.firstEventAt !== undefined, 'first event');
      const before = runner.get('transcript-1')?.lastProgressAt ?? 0;

      // Poll without growth should not renew.
      await delay(35);
      const noGrowth = runner.get('transcript-1')?.lastProgressAt ?? 0;
      assert.equal(noGrowth, before);
      assert.notEqual(runner.get('transcript-1')?.lastProgressKind, 'transcript', 'existing content is the baseline, not growth');

      // Append to transcript -> renews lease.
      fs.appendFileSync(transcriptFile, '{"msg":"hello"}\n', 'utf8');
      await waitFor(() => runner.get('transcript-1')?.lastProgressKind === 'transcript', 'transcript renewal');
      const afterGrowth = runner.get('transcript-1');
      assert.equal(afterGrowth?.lastProgressKind, 'transcript');
      assert.ok((afterGrowth?.lastProgressAt ?? 0) > before);
    } finally {
      await runner.shutdown();
    }
  });

  it('does not flag web searching, or any tool use in research mode, as spinning', async () => {
    const dir = makeTempDir();
    const toolLines = (name: string, key: string) => Array.from({ length: 30 }, (_, i) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: { [key]: `q${i}` } }] } }));
    const run = async (id: string, mode: 'tools' | 'research', name: string, key: string) => {
      const lines = [JSON.stringify({ type: 'system', subtype: 'init', session_id: id }), ...toolLines(name, key),
        JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })];
      const script = writeScript(dir, `${id}.mjs`, `for (const l of ${JSON.stringify(lines)}) console.log(l);`);
      const runner = createRunner({ home: '/home/tester', buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }) });
      let spun = false;
      runner.onUpdate((r) => { if (r.flags?.spinning) spun = true; });
      try {
        runner.start(makeSpec({ requestId: id, mode }));
        assert.equal((await runner.wait(id)).status, 'done');
        return spun;
      } finally {
        await runner.shutdown();
      }
    };
    assert.equal(await run('web-1', 'tools', 'WebSearch', 'query'), false);
    assert.equal(await run('research-1', 'research', 'Read', 'file_path'), false);
    // 30 different files read before the first edit is exploring, not spinning
    assert.equal(await run('tools-1', 'tools', 'Read', 'file_path'), false);
  });

  it('flags 25+ non-edit tools over the same few targets as spinning, and drops the warning once the run is done', async () => {
    const dir = makeTempDir();
    const lines = [JSON.stringify({ type: 'system', subtype: 'init', session_id: 'few' }),
      ...Array.from({ length: 30 }, (_, i) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `f${i % 3}.ts` } }] } })),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })];
    const script = writeScript(dir, 'few.mjs', `for (const l of ${JSON.stringify(lines)}) console.log(l);`);
    const runner = createRunner({ home: '/home/tester', buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }) });
    let diag: string | undefined;
    runner.onUpdate((r) => { if (r.flags?.spinning && r.status === 'running') diag = r.diagnosis; });
    try {
      runner.start(makeSpec({ requestId: 'few-1' }));
      const done = await runner.wait('few-1');
      assert.equal(done.status, 'done');
      assert.match(diag ?? '', /^spinning:/);
      assert.equal(done.flags?.spinning, true);
      assert.equal(done.diagnosis, undefined);
    } finally {
      await runner.shutdown();
    }
  });

  it('a machine sleep is not "no progress": the stall clock restarts after a wall-clock jump', async () => {
    const dir = makeTempDir();
    const script = writeScript(dir, 'sleepy.mjs', `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
      setTimeout(() => { console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })); process.exit(0); }, 400);
      setInterval(() => {}, 1000);
    `);
    let fakeNow = 60_000_000;
    const iv = setInterval(() => { fakeNow += 5; }, 10);
    const slept: number[] = [];
    const phases: RunPhase[] = [];
    const runner = createRunner({
      home: '/home/tester', now: () => fakeNow, stallMs: 400, toolStallMs: 800, suspendGapMs: 1_000,
      onSuspend: (_r, ms) => slept.push(ms),
      onPhaseChange: (_r, _p, next) => phases.push(next),
      buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }),
    });
    try {
      runner.start(makeSpec({ requestId: 'sleepy-1' }));
      await waitFor(() => runner.get('sleepy-1')?.firstEventAt !== undefined, 'first event');
      fakeNow += 3_600_000;   // an hour of suspend in one tick
      const done = await runner.wait('sleepy-1');
      assert.equal(done.status, 'done');
      assert.equal(slept.length, 1);
      assert.ok(slept[0] >= 3_600_000);
      assert.equal(phases.includes('stalled'), false, phases.join(','));
    } finally {
      clearInterval(iv);
      await runner.shutdown();
    }
  });

  it('detects spinning on repeated tool calls and 25+ non-edit tools without killing', async () => {
    const dir = makeTempDir();
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: i % 2 === 0 ? 'a.ts' : 'b.ts' } }] },
        }),
      ),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'done despite spinning' }),
    ];
    const script = writeScript(
      dir,
      'spin.mjs',
      `
      for (const l of ${JSON.stringify(lines)}) console.log(l);
      `,
    );

    const spinningSnapshots: boolean[] = [];
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }),
    });
    runner.onUpdate((r) => {
      if (r.flags?.spinning) spinningSnapshots.push(true);
    });
    try {
      runner.start(makeSpec({ requestId: 'spin-1' }));
      const done = await runner.wait('spin-1');
      assert.equal(done.status, 'done');
      assert.equal(done.finalText, 'done despite spinning');
      assert.ok(spinningSnapshots.length > 0);
      assert.equal(done.flags?.spinning, true);
    } finally {
      await runner.shutdown();
    }
  });

  it('retries failed-to-start with same seat first, then fallback seat, with -rN requestId and retryOf', async () => {
    const runner = createRunner({
      home: '/home/tester',
      backoffMs: [15, 15],
      resolveSeat: (seat) => resolveSeats([seat])[0],
      buildArgv: fakeArgv((spec) =>
        spec.provider === 'mirai' && spec.model === 'gpt-6.2-sol'
          ? ['--exit', '1']
          : [
              '--line',
              JSON.stringify({ type: 'thread.started', thread_id: 't-fallback' }),
              '--line',
              JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok from terra' } }),
              '--line',
              JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3 } }),
            ],
      ),
    });
    try {
      runner.start(
        makeSpec({
          requestId: 'job-1',
          provider: 'mirai',
          model: 'gpt-6.2-sol',
          accountId: 'mirai',
          retry: { max: 2, fallbackSeats: ['terra'] },
        }),
      );

      // wait(origId) resolves with the final outcome of the whole chain.
      const finalOutcome = await runner.wait('job-1');
      assert.equal(finalOutcome.id, 'job-1-r2');
      assert.equal(finalOutcome.status, 'done');
      assert.equal(finalOutcome.attempts, 3);
      assert.equal(finalOutcome.retryOf, 'job-1');
      assert.equal(finalOutcome.spec.model, 'gpt-5.6-terra');
      assert.equal(finalOutcome.finalText, 'ok from terra');

      const orig = runner.get('job-1');
      assert.equal(orig?.status, 'failed');
      assert.equal(orig?.retriedAs, 'job-1-r2');

      const r1 = runner.get('job-1-r1');
      assert.equal(r1?.status, 'failed');
      assert.equal(r1?.attempts, 2);
      assert.equal(r1?.retryOf, 'job-1');
      assert.equal(r1?.retriedAs, 'job-1-r2');
      assert.equal(r1?.spec.model, 'gpt-6.2-sol');
    } finally {
      await runner.shutdown();
    }
  });

  it('opens circuit breaker after 3 consecutive start failures and closes after cooldown; API returns 503', async () => {
    let fakeNow = 50_000_000;
    const runner = createRunner({
      home: '/home/tester',
      now: () => fakeNow,
      circuitBreaker: { threshold: 3, windowMs: 600_000, cooldownMs: 300_000 },
      buildArgv: fakeArgv(() => ['--exit', '1']),
    });
    const api = createApi({
      runner,
      engine: {} as MeetingEngine,
      claudeDirs: () => new Map(),
      refreshUsage: async () => 0,
      defaultCwd: os.tmpdir(),
      onMeetingCreated: () => {},
      isEnabled: () => true,
      setAccountEnabled: async () => null,
    });

    try {
      for (let i = 1; i <= 3; i++) {
        runner.start(makeSpec({ requestId: `cb-${i}`, provider: 'cursor' }));
        const done = await runner.wait(`cb-${i}`);
        assert.equal(done.status, 'failed');
      }

      assert.throws(
        () => runner.start(makeSpec({ requestId: 'cb-blocked', provider: 'cursor' })),
        /provider circuit open:/,
      );

      const apiRes = await api('POST', '/runs', {
        provider: 'cursor',
        model: 'deepseek-v41-flash-1017-medium',
        prompt: 'hello',
      }, {});
      assert.equal(apiRes.status, 503);

      // Advance past 5 min cooldown -> circuit closes.
      fakeNow += 300_001;
      const resumed = runner.start(makeSpec({ requestId: 'cb-after', provider: 'cursor' }));
      assert.equal(resumed.status, 'running');
      await runner.wait('cb-after');
    } finally {
      await runner.shutdown();
    }
  });

  it('maps watchdog phases into city AgentRecord status and detail', () => {
    const baseRun: RunRecord = {
      id: 'run-city-1',
      spec: {
        requestId: 'run-city-1',
        provider: 'claude',
        model: 'claude-sonnet-5-5',
        cwd: '/tmp',
        accountId: 'claude:default',
        mode: 'tools',
        promptChars: 10,
      },
      status: 'running',
      phase: 'starting',
      startedAt: 1000,
      attempts: 1,
      tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const startingAgent = runToAgent(undefined, baseRun, { kind: 'phase', phase: 'starting' }, 1500);
    assert.equal(startingAgent?.status, 'working');

    const waitingAgent = runToAgent(
      startingAgent ?? undefined,
      { ...baseRun, phase: 'waiting', diagnosis: 'waiting for approval' },
      { kind: 'phase', phase: 'waiting' },
      10_000,
    );
    assert.equal(waitingAgent?.status, 'waiting');
    assert.equal(waitingAgent?.lastTool?.summary, 'waiting for approval');

    const stalledAgent = runToAgent(
      waitingAgent ?? undefined,
      { ...baseRun, phase: 'stalled', lastProgressAt: 1000 },
      { kind: 'phase', phase: 'stalled' },
      361_000,
    );
    assert.equal(stalledAgent?.status, 'error');
    assert.equal(stalledAgent?.lastTool?.summary, '⚠ stalled 6m');
  });

  it('fix 1: pins Codex transcript by thread_id under concurrency and Claude transcript by slug without setting firstEventAt', async () => {
    const home = makeTempDir();
    let fakeNow = new Date(2026, 10, 28, 12, 0, 0).getTime();
    const d = new Date(fakeNow);
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const codexDir = path.join(home, '.codex-mirai', 'sessions', yyyy, mm, dd);
    fs.mkdirSync(codexDir, { recursive: true });

    const rolloutA = path.join(codexDir, 'rollout-2026-11-28T12-00-00-thread-A.jsonl');
    const rolloutB = path.join(codexDir, 'rollout-2026-11-28T12-00-00-thread-B.jsonl');
    fs.writeFileSync(rolloutA, '{"init":"A"}\n', 'utf8');
    fs.writeFileSync(rolloutB, '{"init":"B"}\n', 'utf8');

    // Claude slug check: cwd with / and . replaced by -
    const claudeDir = path.join(home, '.claude-custom');
    const claudeCwd = path.join(home, 'proj.v1');
    fs.mkdirSync(claudeCwd, { recursive: true });
    const slug = claudeCwd.replace(/[/.]/g, '-');
    const claudeProjDir = path.join(claudeDir, 'projects', slug);
    fs.mkdirSync(claudeProjDir, { recursive: true });
    const claudeTranscript = path.join(claudeProjDir, 'sess-c1.jsonl');
    fs.writeFileSync(claudeTranscript, '{"init":"C"}\n', 'utf8');

    const scriptDir = makeTempDir();
    const miraiA = writeScript(
      scriptDir,
      'mirai-a.mjs',
      `console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-A' })); setInterval(() => {}, 1000);`,
    );
    const miraiB = writeScript(
      scriptDir,
      'mirai-b.mjs',
      `console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-B' })); setInterval(() => {}, 1000);`,
    );
    const claudeNoInitPath = writeScript(
      scriptDir,
      'claude-c.mjs',
      `console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-c1' })); setInterval(() => {}, 1000);`,
    );

    const runner = createRunner({
      home,
      now: () => fakeNow,
      stallMs: 200,
      toolStallMs: 400,
      transcriptPollMs: 15,
      buildArgv: (spec) => ({
        cmd: process.execPath,
        args: [
          spec.requestId === 'm-a'
            ? miraiA
            : spec.requestId === 'm-b'
              ? miraiB
              : claudeNoInitPath,
        ],
        env: {},
      }),
    });

    try {
      runner.start(makeSpec({ requestId: 'm-a', provider: 'mirai', model: 'gpt-5.6-terra', accountId: 'mirai' }));
      runner.start(makeSpec({ requestId: 'm-b', provider: 'mirai', model: 'gpt-5.6-terra', accountId: 'mirai' }));
      runner.start(
        makeSpec({
          requestId: 'c-1',
          provider: 'claude',
          cwd: claudeCwd,
          claudeConfigDir: claudeDir,
        }),
      );

      await waitFor(
        () => ['m-a', 'm-b', 'c-1'].every((id) => runner.get(id)?.firstEventAt !== undefined),
        'first event of every run',
      );
      const aBefore = runner.get('m-a')?.lastProgressAt ?? 0;

      // Grow only B's rollout file (keep growing until it is pinned): B's lease renews, A's does NOT.
      fakeNow += 50;
      await waitFor(() => {
        fs.appendFileSync(rolloutB, '{"msg":"B grew much larger than A"}\n'.repeat(5), 'utf8');
        return runner.get('m-b')?.lastProgressKind === 'transcript';
      }, 'B transcript renewal');
      assert.equal(runner.get('m-a')?.lastProgressAt, aBefore);

      // Grow A's rollout file and Claude's slug-derived transcript: both renew.
      fakeNow += 50;
      await waitFor(() => {
        fs.appendFileSync(rolloutA, '{"msg":"A grew"}\n', 'utf8');
        fs.appendFileSync(claudeTranscript, '{"msg":"C grew"}\n', 'utf8');
        return (
          runner.get('m-a')?.lastProgressKind === 'transcript' && runner.get('c-1')?.lastProgressKind === 'transcript'
        );
      }, 'A and C transcript renewal');
    } finally {
      await runner.shutdown();
    }
  });

  it('fix 2: hard timeout during stalled phase is NOT retried; stall timeout IS retried', async () => {
    const dir = makeTempDir();
    const stallScript = writeScript(
      dir,
      'stall-only.mjs',
      `console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' })); setInterval(() => {}, 1000);`,
    );

    let fakeNow = 30_000_000;
    const iv = setInterval(() => {
      fakeNow += 25;
    }, 15);
    const runner = createRunner({
      home: '/home/tester',
      now: () => fakeNow,
      stallMs: 60,
      toolStallMs: 120,
      backoffMs: [15],
      buildArgv: () => ({ cmd: process.execPath, args: [stallScript], env: {} }),
    });
    try {
      // Case A: timeoutMs (90ms) fires while phase === 'stalled' (after 60ms) -> reason 'timeout', NOT retried.
      runner.start(makeSpec({ requestId: 'hard-to', timeoutMs: 90, retry: { max: 1 } }));
      const hardDone = await runner.wait('hard-to');
      assert.equal(hardDone.status, 'timeout');
      assert.equal(hardDone.id, 'hard-to');
      assert.equal(runner.get('hard-to-r1'), undefined);

      // Case B: stall timeout (no hard timeout) -> reason 'stall', IS retried.
      runner.start(makeSpec({ requestId: 'stall-to', timeoutMs: 5_000, retry: { max: 1 } }));
      const stallDone = await runner.wait('stall-to');
      assert.equal(stallDone.id, 'stall-to-r1');
      assert.equal(stallDone.retryOf, 'stall-to');
      assert.equal(runner.get('stall-to')?.retriedAs, 'stall-to-r1');
    } finally {
      clearInterval(iv);
      await runner.shutdown();
    }
  });

  it('fix 3: cancel(origId) during backoff clears retry timer and resolves wait(origId)', async () => {
    const runner = createRunner({
      home: '/home/tester',
      backoffMs: [5_000],
      buildArgv: fakeArgv(() => ['--exit', '1']),
    });
    try {
      runner.start(makeSpec({ requestId: 'cancel-backoff', retry: { max: 1 } }));
      // Wait briefly for initial attempt to fail and enter 5s backoff.
      for (let i = 0; i < 40 && runner.get('cancel-backoff')?.status === 'running'; i++) await delay(10);
      assert.equal(runner.get('cancel-backoff')?.status, 'failed');

      const cancelled = runner.cancel('cancel-backoff');
      assert.equal(cancelled, true);

      const outcome = await runner.wait('cancel-backoff');
      assert.equal(outcome.id, 'cancel-backoff');
      assert.equal(runner.get('cancel-backoff-r1'), undefined);
    } finally {
      await runner.shutdown();
    }
  });

  it('fix 4: retry is opt-in; API POST /runs with seat defaults to max:1 with fallbacks', async () => {
    const runner = createRunner({
      home: '/home/tester',
      backoffMs: [15],
      resolveSeat: (seat) => resolveSeats([seat])[0],
      buildArgv: fakeArgv((spec) =>
        spec.provider === 'mirai'
          ? ['--exit', '1']
          : [
              '--line',
              JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-fb' }),
              '--line',
              JSON.stringify({ type: 'result', subtype: 'success', result: 'ok from sonnet-ir' }),
            ],
      ),
    });
    const api = createApi({
      runner,
      engine: {} as MeetingEngine,
      claudeDirs: () => new Map([['claude:ir', '/tmp/ir']]),
      refreshUsage: async () => 0,
      defaultCwd: os.tmpdir(),
      onMeetingCreated: () => {},
      isEnabled: () => true,
      setAccountEnabled: async () => null,
    });
    try {
      // No retry in spec -> no retry.
      runner.start(makeSpec({ requestId: 'no-retry', provider: 'mirai', model: 'gpt-5.6-terra', accountId: 'mirai', retry: undefined }));
      const noRetryDone = await runner.wait('no-retry');
      assert.equal(noRetryDone.id, 'no-retry');
      assert.equal(runner.get('no-retry-r1'), undefined);

      // API POST /runs with seat 'terra' -> retry { max: 1, fallbackSeats: ['sonnet-ir'] } -> single retry goes to sonnet-ir.
      const res = await api('POST', '/runs', { seat: 'terra', prompt: 'hi', requestId: 'api-seat-1' }, {});
      assert.equal(res.status, 200);
      const finalRun = await runner.wait('api-seat-1');
      assert.equal(finalRun.id, 'api-seat-1-r1');
      assert.equal(finalRun.status, 'done');
      assert.equal(finalRun.spec.provider, 'claude');
      assert.equal(finalRun.spec.accountId, 'claude:ir');
    } finally {
      await runner.shutdown();
    }
  });

  it('fix 5: fallback walks list, skips disabled account, and records reason in diagnosis', async () => {
    const runner = createRunner({
      home: '/home/tester',
      backoffMs: [15],
      isEnabled: (accountId) => accountId !== 'agy:2', // disable hydrogen2
      resolveSeat: (seat) => resolveSeats([seat])[0],
      buildArgv: fakeArgv((spec) =>
        spec.provider === 'agy'
          ? ['--exit', '1']
          : [
              '--line',
              JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-ok' }),
              '--line',
              JSON.stringify({ type: 'result', subtype: 'success', result: 'ok from cursor' }),
            ],
      ),
    });
    try {
      runner.start(
        makeSpec({
          requestId: 'fb-walk',
          provider: 'agy',
          model: 'gemini-4-hydrogen-medium',
          accountId: 'agy:1',
          retry: { max: 1, fallbackSeats: ['hydrogen2', 'deepseek'] },
        }),
      );
      const done = await runner.wait('fb-walk');
      assert.equal(done.id, 'fb-walk-r1');
      assert.equal(done.status, 'done');
      assert.equal(done.spec.provider, 'cursor');
      const orig = runner.get('fb-walk');
      assert.ok(orig?.diagnosis?.includes('hydrogen2: account agy:2 switched off'), orig?.diagnosis);

      // All fallbacks disabled -> no retry, diagnosis explains why.
      runner.start(
        makeSpec({
          requestId: 'fb-none',
          provider: 'agy',
          model: 'gemini-4-hydrogen-medium',
          accountId: 'agy:1',
          retry: { max: 1, fallbackSeats: ['hydrogen2'] },
        }),
      );
      const noneDone = await runner.wait('fb-none');
      assert.equal(noneDone.id, 'fb-none');
      assert.equal(runner.get('fb-none-r1'), undefined);
      assert.ok(noneDone.diagnosis?.includes('no usable fallback'), noneDone.diagnosis);
    } finally {
      await runner.shutdown();
    }
  });

  it('fix 6: breaker counts failures per chain and records skipped retry on original', async () => {
    const runner = createRunner({
      home: '/home/tester',
      backoffMs: [10, 10],
      circuitBreaker: { threshold: 2, windowMs: 600_000, cooldownMs: 300_000 },
      buildArgv: fakeArgv(() => ['--exit', '1']),
    });
    try {
      // Chain 1: 3 attempts (orig + r1 + r2) -> counts as 1 chain failure, NOT 3.
      runner.start(makeSpec({ requestId: 'cb-chain-1', provider: 'cursor', retry: { max: 2 } }));
      await runner.wait('cb-chain-1');

      // Circuit should still be closed (only 1 chain failed, threshold is 2).
      runner.start(makeSpec({ requestId: 'cb-chain-2', provider: 'cursor', retry: { max: 1 } }));
      const chain2 = await runner.wait('cb-chain-2');
      // After chain 2's initial attempt fails, threshold 2 is reached, so its retry is skipped!
      assert.equal(chain2.id, 'cb-chain-2');
      assert.equal(chain2.diagnosis, 'retry skipped: provider circuit open');
      assert.equal(runner.get('cb-chain-2-r1'), undefined);
    } finally {
      await runner.shutdown();
    }
  });

  it('fix 7: caps in-flight tool tracking on next parsed event when parser omits tool.end', async () => {
    const dir = makeTempDir();
    const script = writeScript(
      dir,
      'cap-tool.mjs',
      `
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } }] } }));
      // Emit text.delta without tool.end -> clears in-flight tool!
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } }));
      setInterval(() => {}, 1000);
      `,
    );
    let fakeNow = 40_000_000;
    const iv = setInterval(() => {
      fakeNow += 20;
    }, 15);
    const runner = createRunner({
      home: '/home/tester',
      now: () => fakeNow,
      stallMs: 60,
      toolStallMs: 500,
      buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }),
    });
    try {
      runner.start(makeSpec({ requestId: 'cap-tool-1' }));
      const done = await runner.wait('cap-tool-1');
      assert.equal(done.status, 'timeout');
      // Should stall at stallMs (60+60=120ms), NOT toolStallMs (500ms).
      assert.ok(done.endedAt! - done.firstEventAt! < 300, `elapsed ${done.endedAt! - done.firstEventAt!}`);
    } finally {
      clearInterval(iv);
      await runner.shutdown();
    }
  });

  it('fix 8 & 9: spinning clears on edit or diverse tools, is independent of stalled, and starting->working emits phase update', async () => {
    const dir = makeTempDir();
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: i % 2 === 0 ? 'a.ts' : 'b.ts' } }] },
        }),
      ),
      // Edit tool clears spinning.
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.ts' } }] },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }),
    ];
    const script = writeScript(dir, 'spin-clear.mjs', `for (const l of ${JSON.stringify(lines)}) console.log(l);`);
    const updates: Array<{ kind: string; phase?: RunPhase; spinning?: boolean }> = [];
    const runner = createRunner({
      home: '/home/tester',
      buildArgv: () => ({ cmd: process.execPath, args: [script], env: {} }),
    });
    runner.onUpdate((r, u) => {
      if (u.kind === 'phase') {
        updates.push({ kind: u.kind, phase: u.phase, spinning: r.flags?.spinning });
      }
    });
    try {
      runner.start(makeSpec({ requestId: 'spin-clear-1' }));
      const done = await runner.wait('spin-clear-1');
      assert.equal(done.status, 'done');
      assert.equal(done.flags?.spinning, false);
      // Fix 9: starting -> working emitted a phase update.
      assert.ok(updates.some((u) => u.phase === 'working'), 'expected starting->working phase update');
      // Fix 8: spinning toggled true then false.
      assert.ok(updates.some((u) => u.spinning === true), 'expected spinning=true update');
      assert.ok(updates.some((u) => u.spinning === false), 'expected spinning=false update');
    } finally {
      await runner.shutdown();
    }

    // City shows both stalled and spinning together.
    const bothAgent = runToAgent(
      undefined,
      {
        id: 'both-1',
        spec: { requestId: 'both-1', provider: 'claude', model: 'm', cwd: '/tmp', accountId: 'claude:default', mode: 'tools', promptChars: 1 },
        status: 'running',
        phase: 'stalled',
        flags: { spinning: true },
        startedAt: 1000,
        lastProgressAt: 1000,
        attempts: 1,
        tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
      },
      { kind: 'phase', phase: 'stalled' },
      121_000,
    );
    assert.equal(bothAgent?.status, 'error');
    assert.equal(bothAgent?.lastTool?.summary, '⚠ stalled 2m + spinning');
  });
});
