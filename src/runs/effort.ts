// Effort for Antigravity and Cursor: both name their effort variants as model ids (gemini-4-hydrogen-high,
// deepseek-v41-flash-1017-max), so effort is applied by switching to that variant, checked against the CLI's live
// model list. A model without that variant is refused with the efforts it does offer.
import { execFile } from 'node:child_process';
import type { RunEffort, RunProvider } from '../core/contracts-s2.ts';

const SUFFIX = /-(none|low|medium|high|xhigh|max)(-fast)?$/;
const FALLBACK: Record<RunEffort, RunEffort[]> = {
  low: ['low'], medium: ['medium'], high: ['high'], xhigh: ['xhigh', 'max', 'high'], max: ['max', 'xhigh', 'high'],
};

/** Pure: the model id to run for `effort`, or undefined when no variant exists. */
export function effortVariant(model: string, effort: RunEffort, available: readonly string[]): string | undefined {
  const m = SUFFIX.exec(model);
  const base = m ? model.slice(0, m.index) : model;
  const fast = m?.[2] ?? '';
  const ids = new Set(available);
  for (const e of FALLBACK[effort]) {
    if (ids.has(`${base}-${e}${fast}`)) return `${base}-${e}${fast}`;
    if (fast && ids.has(`${base}-${e}`)) return `${base}-${e}`;
  }
  return undefined;
}

/** Model to launch for provider+model+effort, or an error naming the efforts this model does offer. */
export function applyEffort(model: string, effort: RunEffort, available: readonly string[]): { model: string } | { error: string } {
  if (!available.length) return { error: 'could not read the model list to apply effort; try again or drop --effort' };
  const v = effortVariant(model, effort, available);
  if (v) return { model: v };
  const m = SUFFIX.exec(model);
  const base = m ? model.slice(0, m.index) : model;
  const offered = [...new Set(available.filter((id) => id.startsWith(base + '-')).map((id) => SUFFIX.exec(id)?.[1]).filter(Boolean))];
  return { error: offered.length ? `${model} has no "${effort}" variant (offers: ${offered.join(', ')})` : `${model} does not support an effort level` };
}

// ───── live model lists (cached) ─────
const CACHE_MS = 6 * 60 * 60_000;
const cache = new Map<string, { at: number; ids: string[] }>();

function list(cmd: string, args: string[]): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 }, (_err, stdout) => {
      resolve(String(stdout).split('\n').map((l) => l.trim().split(/[\s]+/)[0]).filter((id) => /^[a-z0-9][a-z0-9.\-]+$/i.test(id)));
    });
  });
}

/** Model ids the provider's CLI offers (agy: `agy models`, cursor: `cursor-agent --list-models`). [] when unknown. */
export async function availableModels(provider: RunProvider, cmds: { agy: string; cursor: string }): Promise<string[]> {
  const key = provider === 'agy2' ? 'agy' : provider;
  if (key !== 'agy' && key !== 'cursor') return [];
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS && hit.ids.length) return hit.ids;
  const ids = key === 'agy' ? await list(cmds.agy, ['models']) : await list(cmds.cursor, ['--list-models']);
  if (ids.length) cache.set(key, { at: Date.now(), ids });
  return ids;
}
