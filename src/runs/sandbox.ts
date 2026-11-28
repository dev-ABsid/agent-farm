// Filesystem and resource confinement via bubblewrap (bwrap) and systemd-run.
import fs from 'node:fs';
import path from 'node:path';
import type { RunProvider, SandboxSpec } from '../core/contracts-s2.ts';

let cachedAvailable: boolean | undefined;

function hasExecutableOnPath(bin: string): boolean {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, bin);
    try {
      if (!fs.statSync(full).isFile()) continue;
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // Not found or not executable in this PATH entry.
    }
  }
  return false;
}

/** Return true if both `bwrap` and `systemd-run` are executable on PATH (cached). */
export function sandboxAvailable(): boolean {
  if (cachedAvailable === undefined) {
    cachedAvailable = hasExecutableOnPath('bwrap') && hasExecutableOnPath('systemd-run');
  }
  return cachedAvailable;
}

/** Return existing writable state paths required by `provider` CLI to function. */
export function providerStateDirs(
  provider: RunProvider,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  const candidates: string[] = [];
  switch (provider) {
    case 'claude':
      candidates.push(
        env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
        path.join(home, '.claude.json'),
        path.join(home, '.cache', 'claude'),
      );
      break;
    case 'gpt':
      candidates.push(env.CODEX_HOME || path.join(home, '.codex'));
      break;
    case 'mirai':
      candidates.push(env.CODEX_HOME || path.join(home, '.codex-mirai'));
      break;
    case 'agy':
    case 'agy2':
      candidates.push(path.join(home, '.gemini'), path.join(home, '.agy-profiles'));
      break;
    case 'muse':
      candidates.push(path.join(home, '.config', 'muse-cli'), path.join(home, '.cache', 'muse-cli'));
      break;
    case 'cursor':
      candidates.push(path.join(home, '.cursor'), path.join(home, '.config', 'cursor'));
      break;
  }

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const p of candidates) {
    if (!p || seen.has(p)) continue;
    if (fs.existsSync(p)) {
      seen.add(p);
      existing.push(p);
    }
  }
  return existing;
}

/** Wrap a command and args in bwrap (and systemd-run when memory/runtime limits are set). */
export function wrapSandbox(
  cmd: string,
  args: string[],
  opts: {
    sandbox: SandboxSpec;
    cwd: string;
    provider: RunProvider;
    env: NodeJS.ProcessEnv;
    home: string;
  },
): { cmd: string; args: string[] } {
  const { sandbox, cwd, provider, env, home } = opts;
  const bwrapArgs: string[] = [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--die-with-parent',
    '--chdir', cwd,
  ];

  const seen = new Set<string>();
  for (const dir of [...sandbox.writable, ...providerStateDirs(provider, env, home)]) {
    if (!dir || seen.has(dir)) continue;
    if (!fs.existsSync(dir)) continue;
    seen.add(dir);
    bwrapArgs.push('--bind', dir, dir);
  }

  bwrapArgs.push('--', cmd, ...args);

  const hasLimits = Boolean(sandbox.memoryMax) || sandbox.runtimeMaxSec !== undefined;
  if (!hasLimits) {
    return { cmd: 'bwrap', args: bwrapArgs };
  }

  const systemdArgs: string[] = ['--user', '--scope', '--quiet', '--collect'];
  if (sandbox.memoryMax) {
    systemdArgs.push('-p', `MemoryMax=${sandbox.memoryMax}`, '-p', 'MemorySwapMax=0');
  }
  if (sandbox.runtimeMaxSec !== undefined) {
    systemdArgs.push('-p', `RuntimeMaxSec=${sandbox.runtimeMaxSec}`);
  }
  systemdArgs.push('--', 'bwrap', ...bwrapArgs);

  return { cmd: 'systemd-run', args: systemdArgs };
}
