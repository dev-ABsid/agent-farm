import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { looksInProgress } from '../../src/runs/muse-ask.ts';

describe('muse-ask progress notes', () => {
  it('treats "working on it" replies as status notes and real answers as answers', () => {
    assert.equal(looksInProgress("I'm researching what's being said online right now, and I'll bring back a report."), true);
    assert.equal(looksInProgress("Research is done, and I'm building it into a full page with tables and charts."), true);
    assert.equal(looksInProgress('On it — give me a few minutes.'), true);
    assert.equal(looksInProgress('Your research page is ready — all five sections, with tables, charts and sources.'), false);
    assert.equal(looksInProgress('The answer is 42.'), false);
    assert.equal(looksInProgress(`${'Long finished report. '.repeat(60)} I'll check back if anything changes.`), false);
  });
});
