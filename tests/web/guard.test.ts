import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkUrl } from '../../src/web/guard.ts';

describe('web guard', () => {
  it('allows public http(s) pages', () => {
    for (const u of ['https://www.reddit.com/r/Dentistry/', 'http://example.com/a?b=1', 'https://8.8.8.8/']) assert.equal(checkUrl(u).ok, true, u);
  });
  it('blocks this machine, the local network and other schemes', () => {
    for (const u of ['http://localhost:4800/api/runs', 'http://127.0.0.1:4810/', 'http://[::1]:9333/json', 'http://10.0.0.5/', 'http://192.168.1.1/',
      'http://172.20.3.4/', 'http://169.254.169.254/latest/meta-data', 'http://printer.local/', 'file:///etc/passwd', 'chrome://settings',
      'javascript:alert(1)', 'data:text/html,hi', 'http://user:pw@example.com/', 'http://2130706433/', 'not a url', 'http://[fd00::1]/', 'http://0.0.0.0:4800/'])
      assert.equal(checkUrl(u).ok, false, u);
  });
});
