import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadAccountState, saveAccountState } from '../../src/usage/registry.ts';

describe('account-state registry helpers', () => {
  it('returns {} when account-state.json is missing or invalid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-accstate-'));
    try {
      assert.deepEqual(loadAccountState(dir), {});
      writeFileSync(join(dir, 'account-state.json'), 'not-json');
      assert.deepEqual(loadAccountState(dir), {});
      writeFileSync(join(dir, 'account-state.json'), JSON.stringify({
        'claude:default': { enabled: false },
        bad1: { enabled: 'no' },
        bad2: null,
      }));
      assert.deepEqual(loadAccountState(dir), { 'claude:default': { enabled: false } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saveAccountState and loadAccountState round-trip atomically with mode 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'farm-accstate-'));
    const home = join(dir, 'nested-home');
    try {
      const state = {
        'claude:default': { enabled: false },
        'agy:1': { enabled: true },
      };
      saveAccountState(home, state);

      const files = readdirSync(home);
      assert.deepEqual(files, ['account-state.json']);

      const mode = statSync(join(home, 'account-state.json')).mode & 0o777;
      assert.equal(mode, 0o600);

      assert.deepEqual(loadAccountState(home), state);

      // Overwrite with updated state
      const updated = { 'claude:default': { enabled: true } };
      saveAccountState(home, updated);
      assert.deepEqual(readdirSync(home), ['account-state.json']);
      assert.deepEqual(loadAccountState(home), updated);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
