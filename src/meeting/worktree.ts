// Worktree management for meeting testers: async git worktrees with uncommitted state,
// or filtered async copies for non-git projects, under SCRATCH_ROOT.
import { execFile as execFileCb, spawn } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { copyFile, lstat, mkdir, readlink, readdir, rm, stat, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

export const SCRATCH_ROOT = process.env.FARM_SCRATCH || join(process.env.FARM_HOME || join(homedir(), '.agent-farm'), 'worktrees');
const SKIP = new Set(['.git', 'node_modules', '.venv']);
const DEP_DIRS = ['node_modules', '.venv', 'venv'];
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function scratchDirFor(meetingId: string) {
  return join(SCRATCH_ROOT, meetingId.replace(/[^a-zA-Z0-9_-]/g, '_'));
}

function assertInsideScratchRoot(dest: string): void {
  const root = resolve(SCRATCH_ROOT);
  const target = resolve(dest);
  const rel = relative(root, target);
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`refusing to modify path outside SCRATCH_ROOT (${root}): ${target}`);
  }
}

function shouldSkipNonGit(projectDir: string, src: string): boolean {
  const rel = relative(projectDir, src);
  if (!rel) return false;
  if (rel === '.farm/meetings' || rel.startsWith('.farm/meetings/')) return true;
  for (const seg of rel.split(sep)) {
    if (SKIP.has(seg) || seg.startsWith('.env') || seg.endsWith('.pem') || seg.endsWith('.key')) {
      return true;
    }
  }
  return false;
}

async function gitTopLevel(projectDir: string): Promise<string | null> {
  try {
    const { stdout } = await execFile('git', ['-C', projectDir, 'rev-parse', '--show-toplevel']);
    const top = stdout.trim();
    if (!top) return null;
    await execFile('git', ['-C', top, 'rev-parse', '--verify', 'HEAD']);
    return top;
  } catch {
    return null;
  }
}

function runGitApply(dest: string, patch: Buffer): Promise<void> {
  return new Promise((resolveP, rejectP) => {
    const child = spawn('git', ['-C', dest, 'apply', '--whitespace=nowarn'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    const stderrChunks: Buffer[] = [];
    child.stderr.on('data', (c: Buffer) => stderrChunks.push(c));
    child.on('error', rejectP);
    child.on('close', (code) => {
      if (code === 0) resolveP();
      else rejectP(new Error(`git apply failed (${code}): ${Buffer.concat(stderrChunks).toString('utf8').trim()}`));
    });
    child.stdin.end(patch);
  });
}

async function syncWorkingTreeState(topLevel: string, dest: string): Promise<void> {
  const { stdout: diffBuf } = await execFile('git', ['-C', topLevel, 'diff', 'HEAD', '--binary'], {
    encoding: 'buffer',
    maxBuffer: GIT_MAX_BUFFER,
  });
  if (diffBuf.length > 0) {
    await runGitApply(dest, diffBuf);
  }

  const { stdout: untrackedBuf } = await execFile(
    'git',
    ['-C', topLevel, 'ls-files', '--others', '--exclude-standard', '-z'],
    { encoding: 'buffer', maxBuffer: GIT_MAX_BUFFER },
  );
  const relPaths = untrackedBuf.toString('utf8').split('\0').filter(Boolean);
  for (const relPath of relPaths) {
    const src = join(topLevel, relPath);
    const dst = join(dest, relPath);
    let st;
    try {
      st = await lstat(src);
    } catch {
      continue;
    }
    await mkdir(dirname(dst), { recursive: true });
    if (st.isSymbolicLink()) {
      const target = await readlink(src);
      await rm(dst, { force: true });
      await symlink(target, dst);
    } else if (st.isFile()) {
      await copyFile(src, dst);
    }
  }
}

async function linkDepDirs(projectDir: string, dest: string): Promise<void> {
  for (const dep of DEP_DIRS) {
    const src = join(projectDir, dep);
    const dst = join(dest, dep);
    try {
      const st = await stat(src);
      if (!st.isDirectory()) continue;
    } catch {
      continue;
    }
    try {
      await lstat(dst);
      continue;
    } catch {
      await symlink(src, dst);
    }
  }
}

async function copyNonGit(projectDir: string, dest: string): Promise<void> {
  const files: { src: string; rel: string; size: number }[] = [];
  let total = 0;
  async function scan(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const src = join(dir, entry.name);
      if (shouldSkipNonGit(projectDir, src)) continue;
      if (entry.isDirectory()) { await scan(src); continue; }
      if (!entry.isFile()) continue; // Do not follow links outside the project.
      const size = (await lstat(src)).size;
      if (/\.(mp4|mov)$/i.test(entry.name) && size > 50 * 1024 * 1024) continue;
      total += size;
      if (total > 2 * 1024 ** 3) throw new Error('project copy exceeds the 2 GB limit');
      files.push({ src, rel: relative(projectDir, src), size });
    }
  }
  await scan(projectDir);
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  try {
    for (const file of files) {
      await mkdir(dirname(join(dest, file.rel)), { recursive: true });
      await copyFile(file.src, join(dest, file.rel));
    }
  } catch (err) { await rm(dest, { recursive: true, force: true }); throw err; }
}

/** Create (or recreate) a worktree for `projectDir` at `dest` with current uncommitted state. */
export async function prepareWorktree(projectDir: string, dest: string): Promise<void> {
  assertInsideScratchRoot(dest);
  const topLevel = await gitTopLevel(projectDir);
  if (!topLevel) {
    await copyNonGit(projectDir, dest);
    return;
  }

  await execFile('git', ['-C', topLevel, 'worktree', 'remove', '--force', dest]).catch(() => {});
  await execFile('git', ['-C', topLevel, 'worktree', 'prune']).catch(() => {});
  await rm(dest, { recursive: true, force: true });
  await mkdir(dirname(dest), { recursive: true });

  await execFile('git', ['-C', topLevel, 'worktree', 'add', '--detach', dest, 'HEAD']);
  await syncWorkingTreeState(topLevel, dest);
  await linkDepDirs(projectDir, dest);
}

/** Reset an existing worktree `dest` back to `projectDir`'s current uncommitted state. */
export async function resetWorktree(projectDir: string, dest: string): Promise<void> {
  assertInsideScratchRoot(dest);
  const topLevel = await gitTopLevel(projectDir);
  if (!topLevel) {
    await copyNonGit(projectDir, dest);
    return;
  }

  let hasGitDir = false;
  try {
    await lstat(join(dest, '.git'));
    hasGitDir = true;
  } catch {
    hasGitDir = false;
  }
  if (!hasGitDir) {
    await prepareWorktree(projectDir, dest);
    return;
  }

  await execFile('git', ['-C', dest, 'reset', '--hard', 'HEAD']);
  await execFile('git', [
    '-C',
    dest,
    'clean',
    '-fd',
    '-e',
    '/node_modules',
    '-e',
    '/.venv',
    '-e',
    '/venv',
  ]);
  await syncWorkingTreeState(topLevel, dest);
  await linkDepDirs(projectDir, dest);
}

/** Remove a worktree at `dest` and prune its git registration. Refuses paths outside SCRATCH_ROOT. */
export async function removeWorktree(projectDir: string, dest: string): Promise<void> {
  assertInsideScratchRoot(dest);
  const topLevel = await gitTopLevel(projectDir);
  if (topLevel) {
    await execFile('git', ['-C', topLevel, 'worktree', 'remove', '--force', dest]).catch(() => {});
    await execFile('git', ['-C', topLevel, 'worktree', 'prune']).catch(() => {});
  }
  await rm(dest, { recursive: true, force: true });
}

/** @deprecated Legacy sync copy kept while callers migrate to prepareWorktree/resetWorktree. */
export function refreshScratch(projectDir: string, dest: string) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(projectDir, dest, {
    recursive: true,
    dereference: false,
    preserveTimestamps: true,
    filter: (src) => !shouldSkipNonGit(projectDir, src),
  });
}
