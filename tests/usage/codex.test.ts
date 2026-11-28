import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchCodexUsage } from '../../src/usage/codex.ts';
import { configMentionsMirai, DEFAULT_EXTRAS } from '../../src/usage/registry.ts';
import { SEAT_ALIASES, DEFAULT_FALLBACK_SEATS } from '../../src/runs/seats.ts';

const now = new Date(2026, 10, 28, 12, 0, 0).getTime();
const ev = (p5: number, reset5: number, pw: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: null,
  rate_limits: { limit_id: 'codex', primary: { used_percent: p5, window_minutes: 300, resets_at: reset5 }, secondary: { used_percent: pw, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 86400 }, credits: null } } });

function home(lines: string[]): { dir: string; mtime: number } {
  const dir = mkdtempSync(join(tmpdir(), 'farm-codex-'));
  const d = join(dir, 'sessions', '2026', '11', '28'); mkdirSync(d, { recursive: true });
  const f = join(d, 'rollout-2026-11-28T10-00-00-abc.jsonl');
  writeFileSync(f, lines.join('\n') + '\n');
  const mtime = Math.floor(now / 1000) - 600; utimesSync(f, mtime, mtime);
  return { dir, mtime: mtime * 1000 };
}

test('reads the latest rate_limits from today\'s rollout', () => {
  const h = home(['{"type":"session_meta"}', ev(1, 0, 1), 'garbage', ev(12.5, Math.floor(now / 1000) + 3600, 20)]);
  try {
    const q = fetchCodexUsage(h.dir, now);
    assert.equal(q.state, 'ok'); assert.equal(q.source, 'codex sessions'); assert.equal(q.fetchedAt, h.mtime);
    assert.equal(q.session!.usedPercent, 12.5); assert.equal(q.weekly!.usedPercent, 20);
    assert.equal(q.session!.resetsAt, new Date(now + 3600_000).toISOString());
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test('past 5h reset → session 0 without reset; no data → unknown', () => {
  const h = home([ev(80, Math.floor(now / 1000) - 10, 30)]);
  try {
    const q = fetchCodexUsage(h.dir, now);
    assert.deepEqual(q.session, { usedPercent: 0, resetsAt: null }); assert.equal(q.weekly!.usedPercent, 30);
    assert.equal(fetchCodexUsage(join(h.dir, 'nope'), now).state, 'unknown');
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test('mirai guard detects config mentions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farm-codex-'));
  try {
    assert.equal(configMentionsMirai(dir), false);
    writeFileSync(join(dir, 'config.toml'), 'model = "gpt-5.6-luna"\n');
    assert.equal(configMentionsMirai(dir), false);
    writeFileSync(join(dir, 'config.toml'), '[model_providers.x]\nbase_url="https://api.miraiapi.com/v1"\n');
    assert.equal(configMentionsMirai(dir), true);
    writeFileSync(join(dir, 'config.toml'), '# Mirai is kept separate: use codex-mirai\nmodel = "gpt-5.6-luna"   # not mirai\n');
    assert.equal(configMentionsMirai(dir), false, 'comments mentioning Mirai are not a route to Mirai');
    writeFileSync(join(dir, 'config.toml'), 'model_provider = "mirai"\n');
    assert.equal(configMentionsMirai(dir), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('registry + seats wiring for gpt accounts', () => {
  assert.deepEqual(DEFAULT_EXTRAS.slice(0, 2).map((x) => x.id), ['gpt:default', 'gpt:ir']);
  assert.equal(DEFAULT_EXTRAS[1].codexHome, '~/.codex-ir');
  assert.equal(SEAT_ALIASES['gpt-ir-luna'].accountId, 'gpt:ir');
  assert.ok(DEFAULT_FALLBACK_SEATS['gpt-luna'].includes('gpt-ir-luna'));
  assert.ok(DEFAULT_FALLBACK_SEATS['gpt-ir-terra'].includes('gpt-terra'));
});
