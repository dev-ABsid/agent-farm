// Scratch copy for meeting testers (owned by the boss). The user doesn't commit, so a git worktree from
// HEAD would be stale — testers get a fresh copy of the *current* working tree instead, outside the repo,
// under ~/Documents/tmp (the user's place for temporary testing material).
import { cpSync, rmSync, mkdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { homedir } from 'node:os';

export const SCRATCH_ROOT = process.env.FARM_SCRATCH || join(homedir(), 'Documents/tmp/farm-worktrees');
const SKIP = new Set(['.git', 'node_modules', '.farm', 'dist', 'build', '.next', 'coverage']);

export function scratchDirFor(meetingId: string) { return join(SCRATCH_ROOT, meetingId.replace(/[^a-zA-Z0-9_-]/g, '_')); }

/** (Re)create the scratch copy of `projectDir` at `dest`. */
export function refreshScratch(projectDir: string, dest: string) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(projectDir, dest, {
    recursive: true, dereference: false, preserveTimestamps: true,
    filter: (src) => { const rel = relative(projectDir, src); return !rel || !rel.split(sep).some((p) => SKIP.has(p)); },
  });
}
