import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addFarmHooks, stripFarmHooks, installClaudeHooks, uninstallClaudeHooks, FARM_URL_PREFIX, HOOK_EVENTS } from '../../src/install/claude-hooks.ts';

const userHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] };

test('add keeps user hooks and adds one farm group per event', () => {
  const s = addFarmHooks({ model: 'x', hooks: { PreToolUse: [userHook] } }, 'claude:default');
  assert.equal(s.model, 'x');
  assert.deepEqual(s.hooks!.PreToolUse[0], userHook);
  for (const { event } of HOOK_EVENTS) {
    const ours = s.hooks![event].flatMap((g) => g.hooks || []).filter((h) => String(h.url).startsWith(FARM_URL_PREFIX));
    assert.equal(ours.length, 1, event);
    assert.equal(ours[0].url, FARM_URL_PREFIX + 'claude%3Adefault');
  }
});

test('add is idempotent and strip restores the original', () => {
  const orig = { hooks: { PreToolUse: [userHook] }, theme: 'dark' };
  const twice = addFarmHooks(addFarmHooks(orig, 'a'), 'a');
  assert.equal(twice.hooks!.PreToolUse.length, 2);
  assert.deepEqual(stripFarmHooks(twice), orig);
  assert.deepEqual(stripFarmHooks(addFarmHooks({}, 'a')), {});
});

test('install/uninstall on disk: backup, atomic write, only our entries removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farm-hooks-'));
  const f = join(dir, 'settings.json');
  writeFileSync(f, JSON.stringify({ hooks: { Stop: [userHook] }, keep: 1 }));
  const r = installClaudeHooks(dir, 'claude:ir');
  assert.ok(r.backup && existsSync(r.backup));
  const after = JSON.parse(readFileSync(f, 'utf8'));
  assert.equal(after.keep, 1);
  assert.equal(after.hooks.Stop.length, 2);
  assert.equal(uninstallClaudeHooks(dir).removed, true);
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { hooks: { Stop: [userHook] }, keep: 1 });
  assert.equal(uninstallClaudeHooks(dir).removed, false);
});

test('install into a profile without settings.json creates it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'farm-hooks-'));
  installClaudeHooks(dir, 'claude:default');
  assert.ok(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).hooks.UserPromptSubmit);
});
