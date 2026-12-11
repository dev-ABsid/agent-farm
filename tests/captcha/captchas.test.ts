import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { captchaMarker, createCaptchas, siteOf } from '../../src/captcha/captchas.ts';
import { isBotCheck } from '../../src/web/browser.ts';
import { captchaHoldText } from '../../src/web/service.ts';

describe('captchas', () => {
  it('reads the [[captcha: …]] report, but not the instruction placeholder', () => {
    assert.equal(captchaMarker('done so far\n[[captcha: https://www.google.com/sorry/index?q=1]]'), 'https://www.google.com/sorry/index?q=1');
    assert.equal(captchaMarker('finish with the line [[captcha: <url of that page>]]'), undefined);
    assert.equal(captchaMarker('all good'), undefined);
    assert.equal(siteOf('https://www.Google.com/sorry'), 'google.com');
    assert.equal(siteOf('reddit.com'), 'reddit.com');
  });

  it('groups owners by site, holds each once, and releases them all when solved', async () => {
    const holds: string[] = [], released: string[][] = [];
    const c = createCaptchas({ onHold: (x, owner, first) => holds.push(`${owner}${first ? '*' : ''}`), onRelease: (x) => released.push(x.owners) });
    const a = c.raise('mtg:m1', { url: 'https://www.google.com/sorry', source: 'browser', runId: 'mtg-a-1' });
    c.raise('idea:i1', { url: 'https://google.com/search?q=x', source: 'browser', runId: 'run-2' });
    c.raise('mtg:m1', { url: 'https://www.google.com/sorry', source: 'agent', runId: 'mtg-a-1' });
    const other = c.raise('loop:l1', { url: 'https://reddit.com/r/x', source: 'agent' });
    assert.notEqual(a.id, other.id);
    assert.deepEqual(holds, ['mtg:m1*', 'idea:i1', 'loop:l1*']);
    assert.equal(c.list(true).length, 2);
    assert.equal(c.metBy('run-2'), true); assert.equal(c.metBy('run-9'), false);
    let passed = false;
    const gate = c.gate('idea:i1').then(() => { passed = true; });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(passed, false);
    c.solve(a.id);
    await gate;
    assert.deepEqual(released, [['mtg:m1', 'idea:i1']]);
    assert.equal(c.holding('mtg:m1'), undefined); assert.ok(c.holding('loop:l1'));
    await c.gate('mtg:m1');   // nothing holds it: resolves at once
  });

  it('expires a captcha nobody solved, so held work does not wait forever', () => {
    let now = 1_000;
    const states: string[] = [];
    const c = createCaptchas({ now: () => now, maxHoldMs: 100, onRelease: (x) => states.push(x.state) });
    c.raise('loop:l1', { url: 'bing.com', source: 'browser' });
    now += 50; c.janitor(); assert.deepEqual(states, []);
    now += 60; c.janitor(); assert.deepEqual(states, ['expired']);
  });

  it('tells bot checks from real pages', () => {
    assert.equal(isBotCheck('Just a moment...', 'Checking your browser'), true);
    assert.equal(isBotCheck('reddit', "You've been blocked by network security. To continue, log in"), true);
    assert.equal(isBotCheck('Google', 'Our systems have detected unusual traffic from your computer network.'), true);
    assert.equal(isBotCheck('How CAPTCHAs work', 'captcha '.repeat(1000)), false);
    assert.equal(isBotCheck('Docs', 'A normal page about baking bread.'), false);
    assert.match(captchaHoldText('google.com', 'https://www.google.com/sorry'), /\[\[captcha: https:\/\/www\.google\.com\/sorry\]\]/);
  });
});
