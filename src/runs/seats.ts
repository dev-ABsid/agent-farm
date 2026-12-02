// Seat aliases for meetings and `farm run` (owned by the boss). Models verified on this machine 2026-11-28.
import type { Seat, RunProvider, RunEffort } from '../core/contracts-s2.ts';

type SeatBase = Omit<Seat, 'id' | 'role'>;

export const SEAT_ALIASES: Record<string, SeatBase> = {
  // participants
  sonnet:    { name: 'Sonnet 5.5',     provider: 'claude', model: 'claude-sonnet-5-5',              accountId: 'claude:default' },
  opus:      { name: 'Opus 5.5',       provider: 'claude', model: 'claude-opus-5-5',                accountId: 'claude:default' },
  'sonnet-ir': { name: 'Sonnet 5.5 · IR', provider: 'claude', model: 'claude-sonnet-5-5',           accountId: 'claude:ir' },
  // sol: on hold since 2026-11-28 (token-hungry) — don't assign work or use as a fallback until the user says so
  sol:       { name: 'GPT-6.2 Sol',    provider: 'mirai',  model: 'gpt-6.2-sol',                    accountId: 'mirai' },
  terra:     { name: 'GPT-5.6 Terra',  provider: 'mirai',  model: 'gpt-5.6-terra',                  accountId: 'mirai' },
  deepseek:  { name: 'DeepSeek Flash', provider: 'cursor', model: 'deepseek-v41-flash-1017-medium', accountId: 'cursor' },
  hydrogen:  { name: 'Hydrogen',       provider: 'agy',    model: 'gemini-4-hydrogen-medium',       accountId: 'agy:1' },
  hydrogen2: { name: 'Hydrogen · AGY2', provider: 'agy2',  model: 'gemini-4-hydrogen-medium',       accountId: 'agy:2' },
  neon:      { name: 'Neon',           provider: 'agy',    model: 'gemini-4-neon-medium',           accountId: 'agy:1' },
  neon2:     { name: 'Neon · AGY2',    provider: 'agy2',   model: 'gemini-4-neon-medium',           accountId: 'agy:2' },
  carbon:    { name: 'Carbon',         provider: 'agy',    model: 'gemini-4-carbon-medium',         accountId: 'agy:1' },
  carbon2:   { name: 'Carbon · AGY2',  provider: 'agy2',   model: 'gemini-4-carbon-medium',         accountId: 'agy:2' },
  'opus-ir': { name: 'Opus 5.5 · IR',  provider: 'claude', model: 'claude-opus-5-5',                accountId: 'claude:ir' },
  // low-end testers / summarizers
  haiku:          { name: 'Haiku 5.5',      provider: 'claude', model: 'claude-haiku-5-5',            accountId: 'claude:default' },
  luna:           { name: 'GPT-5.6 Luna',   provider: 'mirai',  model: 'gpt-5.6-luna',                accountId: 'mirai' },
  'gpt-luna':     { name: 'GPT Luna',       provider: 'gpt',    model: 'gpt-5.6-luna',                accountId: 'gpt:default' },
  'gpt-terra':    { name: 'GPT Terra',      provider: 'gpt',    model: 'gpt-5.6-terra',               accountId: 'gpt:default' },
  'gpt-sol':      { name: 'GPT Sol',        provider: 'gpt',    model: 'gpt-6.2-sol',                 accountId: 'gpt:default' },
  'gpt-ir-luna':  { name: 'GPT IR Luna',    provider: 'gpt',    model: 'gpt-5.6-luna',                accountId: 'gpt:ir' },
  'gpt-ir-terra': { name: 'GPT IR Terra',   provider: 'gpt',    model: 'gpt-5.6-terra',               accountId: 'gpt:ir' },
  'deepseek-low': { name: 'DeepSeek Low',   provider: 'cursor', model: 'deepseek-v41-flash-1017-low', accountId: 'cursor' },
  flash:          { name: 'Gemini Flash',   provider: 'agy',    model: 'gemini-3.8-flash-low',        accountId: 'agy:1' },
  flash2:         { name: 'Gemini Flash · AGY2', provider: 'agy2', model: 'gemini-3.8-flash-low',     accountId: 'agy:2' },
  // Meta Muse web agent: text-only research, never a tester
  muse:           { name: 'Muse',           provider: 'muse',   model: 'muse',                        accountId: 'muse' },
};

/** Testers must be able to run commands: Mirai (text-only gateway) can't. */
export const TOOL_CAPABLE: ReadonlySet<RunProvider> = new Set<RunProvider>(['claude', 'agy', 'agy2', 'cursor', 'gpt']);

export type SeatInput = string | { alias?: string; id?: string; name?: string; role?: string; provider?: RunProvider; model?: string; accountId?: string; effort?: RunEffort };

/** Resolve "terra" or {alias:"terra", role:"simplicity"} or a fully specified seat. Ids are made unique. */
export function resolveSeats(inputs: SeatInput[], taken = new Set<string>()): Seat[] {
  return inputs.map((inp) => {
    const o = typeof inp === 'string' ? { alias: inp } : inp;
    const base = o.alias ? SEAT_ALIASES[o.alias] : undefined;
    if (o.alias && !base) throw new Error(`unknown seat alias "${o.alias}" (known: ${Object.keys(SEAT_ALIASES).join(', ')})`);
    const provider = o.provider ?? base?.provider; const model = o.model ?? base?.model; const accountId = o.accountId ?? base?.accountId;
    if (!provider || !model || !accountId) throw new Error(`seat needs alias or provider+model+accountId: ${JSON.stringify(o)}`);
    // id precedence: explicit id, alias, slug of a given name, model
    const slug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'seat';
    const baseId = o.id ? o.id.toLowerCase().replace(/[^a-z0-9-]/g, '-') : o.alias ?? (o.name ? slug(o.name) : model).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    let id = baseId;
    for (let n = 2; taken.has(id); n++) id = `${baseId}-${n}`;
    taken.add(id);
    return { id, name: o.name ?? base?.name ?? model, provider, model, accountId, ...(o.role ? { role: o.role } : {}), ...(o.effort ? { effort: o.effort } : {}) };
  });
}

/** Default account per provider for `farm run`. */
export const DEFAULT_ACCOUNT: Record<RunProvider, string> = { claude: 'claude:default', agy: 'agy:1', agy2: 'agy:2', cursor: 'cursor', mirai: 'mirai', gpt: 'gpt:default', muse: 'muse' };

/** Default fallback seats for bounded recovery. */
export const DEFAULT_FALLBACK_SEATS: Record<string, string[]> = {
  hydrogen: ['hydrogen2'],
  hydrogen2: ['hydrogen'],
  terra: ['sonnet-ir'],
  'gpt-luna': ['gpt-terra', 'gpt-ir-luna'],
  'gpt-ir-luna': ['gpt-luna'],
  'gpt-terra': ['gpt-ir-terra', 'terra'],
  'gpt-ir-terra': ['gpt-terra'],
  deepseek: ['hydrogen'],
  'sonnet-ir': ['hydrogen'],
};
