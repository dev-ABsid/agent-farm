// farmd's own log: one JSON-lines file per local day in <FARM_HOME>/logs (farmd-YYYY-MM-DD.jsonl), kept 14 days,
// and a timestamped line on stdout (which ensure-farmd.sh appends to farmd.log). Never log prompts or task text.
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

const DAY_MS = 24 * 60 * 60 * 1000;
const FILE_RE = /^farmd-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const pad = (n: number) => String(n).padStart(2, '0');

export function localDay(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function stamp(t: number): string {
  const d = new Date(t);
  return `${localDay(t)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export interface FarmLog {
  log(level: LogLevel, kind: string, msg: string, fields?: LogFields, now?: number): void;
  sweep(now?: number): number;
  fileFor(now: number): string;
}

export function createFarmLog(dir: string, opts: { keepDays?: number; echo?: boolean } = {}): FarmLog {
  const keepDays = opts.keepDays ?? 14, echo = opts.echo ?? true;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let sweptDay = '';
  const fileFor = (now: number) => join(dir, `farmd-${localDay(now)}.jsonl`);

  function sweep(now = Date.now()): number {
    const cutoff = localDay(now - keepDays * DAY_MS);
    let removed = 0;
    for (const f of readdirSync(dir)) {
      const m = FILE_RE.exec(f);
      if (m && m[1] <= cutoff) { try { unlinkSync(join(dir, f)); removed++; } catch { /* already gone */ } }
    }
    return removed;
  }

  function log(level: LogLevel, kind: string, msg: string, fields: LogFields = {}, now = Date.now()): void {
    if (echo) (level === 'info' ? console.log : console.warn)(`${stamp(now)} ${level === 'info' ? '' : level.toUpperCase() + ' '}${msg}`);
    const day = localDay(now);
    if (day !== sweptDay) { sweptDay = day; sweep(now); }
    try {
      appendFileSync(fileFor(now), JSON.stringify({ ts: now, at: new Date(now).toISOString(), level, kind, msg, ...fields }) + '\n', { mode: 0o600 });
    } catch { /* logging must never break farmd */ }
  }

  return { log, sweep, fileFor };
}

// Process-wide logger so any module can log; until farmd calls initFarmLog it only echoes to the console.
let current: FarmLog | null = null;
export function initFarmLog(dir: string, opts?: { keepDays?: number; echo?: boolean }): FarmLog {
  current = createFarmLog(dir, opts);
  return current;
}

export function flog(level: LogLevel, kind: string, msg: string, fields?: LogFields): void {
  if (current) current.log(level, kind, msg, fields);
  else (level === 'info' ? console.log : console.warn)(msg);
}
