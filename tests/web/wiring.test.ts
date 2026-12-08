import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { buildArgv } from '../../src/runs/argv.ts';
import type { RunSpec } from '../../src/core/contracts-s2.ts';
import { createWebService, browserCapable, isContentPage } from '../../src/web/service.ts';
import type { FarmBrowser } from '../../src/web/browser.ts';

const HOME = '/home/tester';
const spec = (o: Partial<RunSpec>): RunSpec => ({ requestId: 'r1', provider: 'claude', model: 'm', prompt: 'hi', cwd: '/tmp/x', accountId: 'a', mode: 'text', ...o });
const B = { owner: 'idea:s1:sonnet', token: 'TOK123' };

describe('farm browser wiring', () => {
  it('claude gets the MCP config and the two tools in every mode', () => {
    for (const mode of ['text', 'read', 'research', 'tools'] as const) {
      const { args } = buildArgv(spec({ mode, browser: B }), { home: HOME });
      const cfg = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
      assert.equal(cfg.mcpServers.farmweb.env.FARM_WEB_TOKEN, 'TOK123');
      assert.ok(args.some((a) => a.includes('mcp__farmweb__browser_search')), mode);
    }
    assert.ok(!buildArgv(spec({}), { home: HOME }).args.includes('--mcp-config'));
  });
  it('codex gets an approved farmweb server through -c', () => {
    const { args } = buildArgv(spec({ provider: 'gpt', mode: 'read', browser: B }), { home: HOME });
    const c = args.filter((_, i) => args[i - 1] === '-c');
    assert.ok(c.some((x) => x.startsWith('mcp_servers.farmweb.command=')));
    assert.ok(c.includes('mcp_servers.farmweb.default_tools_approval_mode="approve"'));
    assert.ok(c.some((x) => x.includes('FARM_WEB_TOKEN="TOK123"')));
  });
  it('agy gets an allow rule and the token in its env; chat-only runs leave plan mode to use it', () => {
    const r = buildArgv(spec({ provider: 'agy2', mode: 'read', browser: B }), { home: HOME });
    assert.equal(r.env.FARM_WEB_TOKEN, 'TOK123');
    assert.ok(r.args.includes('--settings'));
    const t = buildArgv(spec({ provider: 'agy', mode: 'text', browser: B }), { home: HOME });
    assert.ok(!t.args.includes('plan') && t.args.includes('--settings') && t.env.FARM_WEB_TOKEN === 'TOK123');
    assert.match(t.args[t.args.indexOf('-p') + 1], /^Chat only:/);
    const plain = buildArgv(spec({ provider: 'agy', mode: 'text' }), { home: HOME });
    assert.ok(plain.args.includes('plan') && plain.args[plain.args.indexOf('-p') + 1] === 'hi');
    assert.equal(browserCapable('agy', 'text'), true);
    assert.equal(browserCapable('muse', 'read'), false);
  });
  it('cursor works from the farm workspace and reads the project through --add-dir', () => {
    const { args } = buildArgv(spec({ provider: 'cursor', mode: 'read', browser: { ...B, cursorDir: '/w/cur' } }), { home: HOME });
    assert.equal(args[args.indexOf('--workspace') + 1], '/w/cur');
    assert.equal(args[args.indexOf('--add-dir') + 1], '/tmp/x');
    assert.ok(args.includes('--approve-mcps') && args.includes('--force'));
  });

  it('the service maps tokens to owners and refuses them once the session ended', async () => {
    const calls: string[] = [], closed: string[] = [];
    const fake = {
      search: async (owner: string, q: string, eng: string) => { calls.push(`${owner}|${q}|${eng}`); return { engine: eng, results: [{ title: 'T', url: 'https://x.example/', snippet: 's' }] }; },
      open: async (owner: string) => { calls.push(`open|${owner}`); return { title: 'P', url: 'https://x.example/', text: 'hello '.repeat(60), total: 360 }; },
      close: async (m: string) => { closed.push(m); return 1; },
    } as unknown as FarmBrowser;
    const web = createWebService({ browser: fake, home: '/tmp/farm-web-test', mcpScript: '/x/mcp.ts' });
    const g = await web.grant('idea:s1:sonnet', 'claude', 'research', 'bing');
    assert.ok(g?.token);
    assert.match(await web.search(g!.token, 'dental', undefined), /Bing results for "dental"[\s\S]*https:\/\/x\.example\//);
    assert.equal(calls[0], 'idea:s1:sonnet|dental|bing');
    assert.match(await web.open(g!.token, 'https://x.example/', 0), /Title: P[\s\S]*hello/);
    await assert.rejects(web.search('nope', 'q', undefined), /ended/);
    await web.end('idea:s1:');
    assert.deepEqual(closed, ['idea:s1:']);
    await assert.rejects(web.search(g!.token, 'q', undefined), /ended/);
    assert.equal(await web.grant('mtg:m:x', 'muse', 'text'), undefined);
    // the farm keeps what each agent opened, and stops an agent after its call budget
    const g2 = await web.grant('idea:s2:grok', 'gpt', 'read');
    assert.match(await web.open(g2!.token, 'https://x.example/', 0), /browser calls left this session: 39/);
    assert.deepEqual(web.pagesFor('idea:s2:'), { grok: [{ url: 'https://x.example/', title: 'P' }] });
    for (let i = 0; i < 39; i++) await web.search(g2!.token, 'q', undefined);
    await assert.rejects(web.search(g2!.token, 'q', undefined), /used all 40 browser calls/);
  });

  it('only real pages count as read: no search pages, login walls or bot checks', () => {
    const long = 'x'.repeat(300);
    assert.equal(isContentPage('https://www.reddit.com/r/dentallab/comments/1/t/', 'Thread', long), true);
    for (const [u, t] of [['https://html.duckduckgo.com/html/?q=x', 'x at DuckDuckGo'], ['https://www.google.com/search?q=x', 'x'], ['https://www.youtube.com/results?search_query=x', 'x'],
      ['https://old.reddit.com/login/?dest=x', 'Welcome to Reddit'], ['https://dentallabnetwork.com/t/1', 'Attention Required! | Cloudflare'], ['https://www.bing.com/search?q=x', 'x']])
      assert.equal(isContentPage(u, t, long), false, u);
    assert.equal(isContentPage('https://a.example/', 'Short', 'tiny'), false);
  });

  it('the MCP server answers initialize, tools/list and tools/call', async () => {
    const child = spawn(process.execPath, ['--no-warnings', join(import.meta.dirname, '../../src/web/mcp.ts')], { env: { ...process.env, FARM_WEB_PROBE: '1', FARM_WEB_TOKEN: 't' } });
    const lines: any[] = [];
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_search', arguments: { query: 'x' } } });
    for (let i = 0; i < 100 && lines.length < 3; i++) await new Promise((r) => setTimeout(r, 20));
    child.kill();
    assert.equal(lines[0].result.serverInfo.name, 'farmweb');
    assert.deepEqual(lines[1].result.tools.map((t: { name: string }) => t.name), ['browser_search', 'browser_open']);
    assert.match(lines[2].result.content[0].text, /PROBE-OK tool=browser_search token=set/);
  });
});
