import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCb, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createRunner } from '../../src/runs/runner.ts';
import { providerStateDirs, sandboxAvailable, wrapSandbox } from '../../src/runs/sandbox.ts';

const execFile = promisify(execFileCb);
const tempDirs: string[] = [];

function makeTempDir(prefix = 'agent-farm-sandbox-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('sandbox argv & providerStateDirs', () => {
  it('builds bwrap-only argv when no systemd limits are set and skips missing dirs', () => {
    const home = makeTempDir('sb-home-');
    const work = makeTempDir('sb-work-');
    const claudeDir = path.join(home, '.claude');
    const claudeJson = path.join(home, '.claude.json');
    fs.mkdirSync(claudeDir);
    fs.writeFileSync(claudeJson, '{}');
    const missingWritable = path.join(home, 'does-not-exist');

    const wrapped = wrapSandbox('echo', ['hi'], {
      sandbox: { writable: [work, missingWritable] },
      cwd: work,
      provider: 'claude',
      env: {},
      home,
    });

    assert.equal(wrapped.cmd, 'bwrap');
    assert.deepEqual(wrapped.args, [
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--proc', '/proc',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--chdir', work,
      '--bind', work, work,
      '--bind', claudeDir, claudeDir,
      '--bind', claudeJson, claudeJson,
      '--', 'echo', 'hi',
    ]);
  });

  it('wraps with systemd-run when memoryMax or runtimeMaxSec is set', () => {
    const home = makeTempDir('sb-home-');
    const work = makeTempDir('sb-work-');
    const customCodex = path.join(home, 'custom-codex');
    fs.mkdirSync(customCodex);

    const wrapped = wrapSandbox('node', ['-v'], {
      sandbox: { writable: [work], memoryMax: '64M', runtimeMaxSec: 30 },
      cwd: work,
      provider: 'gpt',
      env: { CODEX_HOME: customCodex },
      home,
    });

    assert.equal(wrapped.cmd, 'systemd-run');
    assert.deepEqual(wrapped.args.slice(0, 12), [
      '--user', '--scope', '--quiet', '--collect',
      '-p', 'MemoryMax=64M',
      '-p', 'MemorySwapMax=0',
      '-p', 'RuntimeMaxSec=30',
      '--', 'bwrap',
    ]);
    assert.ok(wrapped.args.includes(customCodex));
    assert.deepEqual(wrapped.args.slice(-3), ['--', 'node', '-v']);
  });

  it('resolves providerStateDirs only for existing paths', () => {
    const home = makeTempDir('sb-home-');
    fs.mkdirSync(path.join(home, '.codex-mirai'));
    fs.mkdirSync(path.join(home, '.gemini'));
    fs.mkdirSync(path.join(home, '.cursor'));

    assert.deepEqual(providerStateDirs('mirai', {}, home), [path.join(home, '.codex-mirai')]);
    assert.deepEqual(providerStateDirs('agy', {}, home), [path.join(home, '.gemini')]);
    assert.deepEqual(providerStateDirs('cursor', {}, home), [path.join(home, '.cursor')]);
  });
});

const canSandbox = sandboxAvailable();

describe('sandbox real execution', { skip: !canSandbox }, () => {
  it('blocks writes to $HOME, allows writable dir, and isolates /tmp', async () => {
    const home = makeTempDir('sb-home-');
    const work = makeTempDir('sb-work-');
    const hostTmpProbe = path.join(os.tmpdir(), `agent-farm-sb-probe-${process.pid}-${Date.now()}`);

    const script = [
      `const fs = require('node:fs');`,
      `let homeBlocked = false;`,
      `try { fs.writeFileSync(${JSON.stringify(path.join(home, 'x'))}, 'nope'); } catch { homeBlocked = true; }`,
      `fs.writeFileSync(${JSON.stringify(path.join(work, 'ok.txt'))}, 'yes');`,
      `fs.writeFileSync(${JSON.stringify(hostTmpProbe)}, 'isolated');`,
      `if (!homeBlocked) process.exit(2);`,
    ].join(' ');

    const { cmd, args } = wrapSandbox(process.execPath, ['-e', script], {
      sandbox: { writable: [work] },
      cwd: work,
      provider: 'claude',
      env: {},
      home,
    });

    await execFile(cmd, args);
    assert.equal(fs.existsSync(path.join(home, 'x')), false);
    assert.equal(fs.readFileSync(path.join(work, 'ok.txt'), 'utf8'), 'yes');
    assert.equal(fs.existsSync(hostTmpProbe), false);
  });

  // Opt-in: a real cgroup OOM kill makes desktops show a low-memory warning.
  it('kills a process exceeding memoryMax: 64M', { skip: !process.env.FARM_TEST_OOM && 'set FARM_TEST_OOM=1 to run' }, async () => {
    const home = makeTempDir('sb-home-');
    const work = makeTempDir('sb-work-');

    const { cmd, args } = wrapSandbox(
      process.execPath,
      ['-e', 'const b = Buffer.alloc(200 * 1024 * 1024); b.fill(1); setTimeout(() => {}, 5000);'],
      {
        sandbox: { writable: [work], memoryMax: '64M' },
        cwd: work,
        provider: 'claude',
        env: {},
        home,
      },
    );

    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(cmd, args, { stdio: 'ignore' });
      child.on('close', (c) => resolve(c));
    });
    assert.notEqual(code, 0);
  });

  it('cancels a sandboxed runner run and cleans up the process group', async () => {
    const home = makeTempDir('sb-home-');
    const work = makeTempDir('sb-work-');
    const runner = createRunner({
      home,
      buildArgv: () => ({
        cmd: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        env: {},
      }),
    });

    const rec = runner.start({
      requestId: `sb-cancel-${Date.now()}`,
      provider: 'claude',
      model: 'test',
      prompt: 'hi',
      cwd: work,
      accountId: 'claude:default',
      mode: 'tools',
      sandbox: { writable: [work] },
    });

    assert.ok(rec.pid);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(runner.cancel(rec.id), true);
    const finalRec = await runner.wait(rec.id);
    assert.equal(finalRec.status, 'cancelled');
    assert.throws(() => process.kill(-rec.pid!, 0));
  });
});
