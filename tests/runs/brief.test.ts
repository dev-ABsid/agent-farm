import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { briefOf } from '../../src/runs/brief.ts';

describe('briefOf', () => {
  it('prefers the "# Task:" line, even after a team brief', () => {
    const p = 'Team brief (from b.md):\n\n# House rules\n\n---\n\nYour task (from t.md):\n\n# Task: replace the stills pipeline with the **code-driven** rig\n\nOwner: you.';
    assert.equal(briefOf(p), 'replace the stills pipeline with the code-driven rig');
  });
  it('falls back to the first heading, then the first sentence, and caps the length', () => {
    assert.equal(briefOf('\n## Fix the flaky cart test\nDetails.'), 'Fix the flaky cart test');
    assert.equal(briefOf('Review PR #128 for rounding bugs. Then report back.'), 'Review PR #128 for rounding bugs.');
    const long = briefOf(`# ${'word '.repeat(60)}`, 40);
    assert.ok(long.length <= 40 && long.endsWith('…'));
    assert.equal(briefOf('   \n'), '');
  });
});
