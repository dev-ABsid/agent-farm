import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

const TEST_ROOT = join(tmpdir(), `agent-farm-worktree-test-${process.pid}`);
const SCRATCH_DIR = path.join(TEST_ROOT, 'scratch');
process.env.FARM_SCRATCH = SCRATCH_DIR;

const { prepareWorktree, resetWorktree, removeWorktree, SCRATCH_ROOT, scratchDirFor } = await import(
  '../../src/meeting/worktree.ts'
);

const tempRoots: string[] = [];

function makeRepoDir(name: string): string {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TEST_ROOT, name));
  tempRoots.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile('git', ['-C', cwd, ...args]);
  return stdout;
}

beforeEach(() => {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
});

afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
  fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

describe('worktree', () => {
  it('prepares git worktree with uncommitted edits and untracked files, skips .env, symlinks node_modules', async () => {
    const repo = makeRepoDir('wt-repo-');
    await git(repo, 'init');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');

    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nnode_modules/\n');
    fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
    await git(repo, 'add', '.gitignore', 'app.txt');
    await git(repo, 'commit', '-m', 'init');

    fs.writeFileSync(path.join(repo, 'app.txt'), 'v2-uncommitted\n');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'hello\n');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=123\n');
    fs.mkdirSync(path.join(repo, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules/pkg/index.js'), 'module.exports = 1;\n');

    const dest = scratchDirFor('mtg-1');
    await prepareWorktree(repo, dest);

    assert.equal(fs.readFileSync(path.join(dest, 'app.txt'), 'utf8'), 'v2-uncommitted\n');
    assert.equal(fs.readFileSync(path.join(dest, 'untracked.txt'), 'utf8'), 'hello\n');
    assert.equal(fs.existsSync(path.join(dest, '.env')), false);
    assert.equal(fs.lstatSync(path.join(dest, 'node_modules')).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(dest, 'node_modules')), path.join(repo, 'node_modules'));

    // Tester modifies files; resetWorktree restores project state and keeps node_modules symlink.
    fs.writeFileSync(path.join(dest, 'app.txt'), 'tester-broke-it\n');
    fs.writeFileSync(path.join(dest, 'tester-extra.txt'), 'junk\n');
    await resetWorktree(repo, dest);

    assert.equal(fs.readFileSync(path.join(dest, 'app.txt'), 'utf8'), 'v2-uncommitted\n');
    assert.equal(fs.readFileSync(path.join(dest, 'untracked.txt'), 'utf8'), 'hello\n');
    assert.equal(fs.existsSync(path.join(dest, 'tester-extra.txt')), false);
    assert.equal(fs.lstatSync(path.join(dest, 'node_modules')).isSymbolicLink(), true);

    // removeWorktree cleans git registration and removes dest.
    await removeWorktree(repo, dest);
    assert.equal(fs.existsSync(dest), false);
    const listOut = await git(repo, 'worktree', 'list', '--porcelain');
    assert.equal(listOut.includes(dest), false);
  });

  it('refuses to remove a path outside SCRATCH_ROOT', async () => {
    const repo = makeRepoDir('wt-outside-');
    const outside = makeRepoDir('wt-target-');
    await assert.rejects(() => removeWorktree(repo, outside), /outside SCRATCH_ROOT/);
    await assert.rejects(() => removeWorktree(repo, SCRATCH_ROOT), /outside SCRATCH_ROOT/);
    assert.equal(fs.existsSync(outside), true);
  });

  it('copies non-git project skipping secrets and dependencies', async () => {
    const proj = makeRepoDir('wt-nongit-');
    fs.writeFileSync(path.join(proj, 'index.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(proj, '.env.local'), 'SECRET=x\n');
    fs.writeFileSync(path.join(proj, 'cert.pem'), 'PEM\n');
    fs.writeFileSync(path.join(proj, 'priv.key'), 'KEY\n');
    fs.mkdirSync(path.join(proj, 'node_modules'), { recursive: true });

    const dest = scratchDirFor('mtg-nongit');
    await prepareWorktree(proj, dest);

    assert.equal(fs.readFileSync(path.join(dest, 'index.ts'), 'utf8'), 'export const x = 1;\n');
    assert.equal(fs.existsSync(path.join(dest, '.env.local')), false);
    assert.equal(fs.existsSync(path.join(dest, 'cert.pem')), false);
    assert.equal(fs.existsSync(path.join(dest, 'priv.key')), false);
    assert.equal(fs.existsSync(path.join(dest, 'node_modules')), false);
    await removeWorktree(proj, dest);
  });
});

describe('non-git copy limits', () => {
  it('skips large video and meeting data and refuses a project over 2 GiB', async () => {
    const proj = makeRepoDir('wt-limits-');
    const dest = scratchDirFor('mtg-limits');
    fs.mkdirSync(path.join(proj, '.farm/meetings/old'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.farm/meetings/old/x'), 'old');
    const video = fs.openSync(path.join(proj, 'large.mp4'), 'w'); fs.ftruncateSync(video, 51 * 1024 ** 2); fs.closeSync(video);
    await prepareWorktree(proj, dest);
    assert.equal(fs.existsSync(path.join(dest, 'large.mp4')), false);
    assert.equal(fs.existsSync(path.join(dest, '.farm/meetings')), false);
    const big = fs.openSync(path.join(proj, 'big.bin'), 'w'); fs.ftruncateSync(big, 2 * 1024 ** 3 + 1); fs.closeSync(big);
    await assert.rejects(() => prepareWorktree(proj, dest), /2 GB/);
    await removeWorktree(proj, dest);
  });
});
