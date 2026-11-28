// Account registry (owned by the boss): accounts clausona doesn't manage.
// ~/.agent-farm/accounts.json is created with defaults on first run and can be edited by the user.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountRecord, Provider } from '../core/types.ts';

export interface ExtraAccount { id: string; provider: Provider; label: string; plan?: string; command?: string; note?: string; codexHome?: string; usageAction?: string; codeDenyPaths?: string[] }   // muse: settings server-action id; projects never sent to its VM

export const DEFAULT_EXTRAS: ExtraAccount[] = [
  { id: 'gpt:default', provider: 'gpt', label: 'GPT', plan: 'ChatGPT', command: 'codex' },
  { id: 'gpt:ir', provider: 'gpt', label: 'GPT IR', plan: 'ChatGPT Team', command: 'codex', codexHome: '~/.codex-ir' },
  { id: 'agy:1', provider: 'agy', label: 'AGY', plan: 'Antigravity', command: '~/.gemini/bin/agy', note: 'no quota feed yet' },
  { id: 'agy:2', provider: 'agy', label: 'AGY2', plan: 'Antigravity', command: 'agy2', note: 'no quota feed yet' },
  { id: 'mirai', provider: 'mirai', label: 'GPT · Mirai', plan: 'API', command: 'codex-mirai', note: 'API · metered locally' },
  { id: 'cursor', provider: 'cursor', label: 'Cursor', plan: 'Team', command: 'cursor-agent', note: 'no usage API · metered locally' },
  { id: 'muse', provider: 'muse', label: 'Muse', plan: 'Meta Muse · web', command: 'muse-cli', note: 'research only · no usage feed' },
];

export function loadExtras(home: string): ExtraAccount[] {
  const f = join(home, 'accounts.json');
  if (!existsSync(f)) {
    writeFileSync(f, JSON.stringify({ accounts: DEFAULT_EXTRAS }, null, 2) + '\n', { mode: 0o600 });
    return DEFAULT_EXTRAS;
  }
  try {
    const d = JSON.parse(readFileSync(f, 'utf8'));
    return Array.isArray(d?.accounts) ? d.accounts.filter((a: ExtraAccount) => a && a.id && a.provider && a.label) : DEFAULT_EXTRAS;
  } catch { return DEFAULT_EXTRAS; }
}

/** Account records for extras; `metered` maps account id → tokens counted by farmd for runs it launched. */
export interface LiveReading { quota?: AccountRecord['quota']; plan?: string; note?: string }

export function extraRecords(extras: ExtraAccount[], now: number, metered: Map<string, { tokens: number; since: number }>,
  live: Map<string, LiveReading> = new Map()): AccountRecord[] {
  return extras.map((x) => {
    const l = live.get(x.id);
    const quota = l?.quota && l.quota.state !== 'unknown' ? l.quota
      : { state: 'unavailable' as const, source: x.provider === 'mirai' ? 'local meter' : 'no usage feed', fetchedAt: now };
    const note = l?.note ?? (quota.state === 'ok' ? undefined : x.note);
    return {
      id: x.id, provider: x.provider, label: x.label,
      ...((l?.plan ?? x.plan) ? { plan: l?.plan ?? x.plan } : {}),
      ...(note ? { note } : {}),
      ...(metered.has(x.id) ? { metered: metered.get(x.id) } : {}),
      quota,
    };
  });
}

export type AccountState = Record<string, { enabled: boolean }>;

export function loadAccountState(home: string): AccountState {
  const f = join(home, 'account-state.json');
  if (!existsSync(f)) return {};
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: AccountState = {};
    for (const [id, v] of Object.entries(raw)) {
      if (v && typeof v === 'object' && typeof (v as { enabled?: unknown }).enabled === 'boolean') {
        out[id] = { enabled: (v as { enabled: boolean }).enabled };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveAccountState(home: string, state: AccountState): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const f = join(home, 'account-state.json');
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, f);
}

/** Mirai isolation guard: a GPT account whose CODEX_HOME config mentions Mirai must never be trusted. */
export const MIRAI_NOTE = '⚠ config points at Mirai';
export function configMentionsMirai(codexHome: string): boolean {
  try {
    // only real settings count — comments that merely mention Mirai are fine
    const live = readFileSync(join(codexHome, 'config.toml'), 'utf8').split('\n').map(l => l.replace(/#.*$/, '')).join('\n');
    return /mirai|miraiapi\.com/i.test(live);
  } catch { return false; }
}
