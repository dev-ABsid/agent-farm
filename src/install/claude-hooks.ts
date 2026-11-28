// Installs / removes Agent Farm's HTTP hooks in a Claude Code settings.json (owned by the boss).
// Our entries are recognised purely by their URL prefix, so uninstall never touches anything else.
// Writes are atomic (temp file + rename) and refuse to overwrite a file that changed while we worked.
import { readFileSync, writeFileSync, renameSync, existsSync, copyFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const FARM_URL_PREFIX = 'http://127.0.0.1:4800/hooks/claude/';
// SessionStart only supports command hooks (verified: HTTP SessionStart never fires) — the first prompt creates the record.
export const HOOK_EVENTS: { event: string; matcher?: string }[] = [
  { event: 'UserPromptSubmit' },
  { event: 'PreToolUse', matcher: '*' },
  { event: 'PostToolUse', matcher: '*' },
  { event: 'PostToolUseFailure', matcher: '*' },
  { event: 'PermissionRequest', matcher: '*' },
  { event: 'PermissionDenied', matcher: '*' },
  { event: 'Notification' },
  { event: 'SubagentStart' },
  { event: 'SubagentStop' },
  { event: 'Stop' },
  { event: 'StopFailure' },
  { event: 'PreCompact' },
  { event: 'SessionEnd' },
];

type Hook = { type?: string; url?: string; [k: string]: unknown };
type Group = { matcher?: string; hooks?: Hook[]; [k: string]: unknown };
type Settings = { hooks?: Record<string, Group[]>; [k: string]: unknown };

const isOurs = (h: Hook) => typeof h?.url === 'string' && h.url.startsWith(FARM_URL_PREFIX);

/** Pure: remove our hooks; drop groups/events left empty by that. */
export function stripFarmHooks(s: Settings): Settings {
  const out: Settings = { ...s };
  if (!s.hooks) return out;
  const hooks: Record<string, Group[]> = {};
  for (const [ev, groups] of Object.entries(s.hooks)) {
    const kept = (groups || [])
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurs(h)) }))
      .filter((g) => (g.hooks || []).length > 0);
    if (kept.length) hooks[ev] = kept;
  }
  if (Object.keys(hooks).length) out.hooks = hooks; else delete out.hooks;
  return out;
}

/** Pure: strip, then add one fresh group per event pointing at farmd for this account. */
export function addFarmHooks(s: Settings, accountId: string): Settings {
  const base = stripFarmHooks(s);
  const hooks: Record<string, Group[]> = { ...(base.hooks || {}) };
  const url = FARM_URL_PREFIX + encodeURIComponent(accountId);
  for (const { event, matcher } of HOOK_EVENTS) {
    const group: Group = { ...(matcher ? { matcher } : {}), hooks: [{ type: 'http', url, timeout: 2 }] };
    hooks[event] = [...(hooks[event] || []), group];
  }
  return { ...base, hooks };
}

function writeAtomic(path: string, before: string | null, next: Settings) {
  const now = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (now !== before) throw new Error(`${path} changed while installing — try again`);
  const tmp = `${path}.agent-farm-tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: existsSync(path) ? statSync(path).mode & 0o777 : 0o600 });
  renameSync(tmp, path);
}

export function installClaudeHooks(configDir: string, accountId: string): { path: string; backup?: string } {
  const path = join(configDir, 'settings.json');
  const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const current: Settings = before ? JSON.parse(before) : {};
  let backup: string | undefined;
  if (before !== null) {
    backup = `${path}.agent-farm-backup`;
    if (!existsSync(backup)) copyFileSync(path, backup);       // keep the very first original
  }
  writeAtomic(path, before, addFarmHooks(current, accountId));
  return { path, backup };
}

export function uninstallClaudeHooks(configDir: string): { path: string; removed: boolean } {
  const path = join(configDir, 'settings.json');
  if (!existsSync(path)) return { path, removed: false };
  const before = readFileSync(path, 'utf8');
  const current: Settings = JSON.parse(before);
  const next = stripFarmHooks(current);
  const removed = JSON.stringify(next) !== JSON.stringify(current);
  if (removed) writeAtomic(path, before, next);
  return { path, removed };
}
