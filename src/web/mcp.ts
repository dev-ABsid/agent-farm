// farmweb: a stdio MCP server (no dependencies) that gives a farm agent the shared browser. Each call goes to farmd with
// the run's token (FARM_WEB_TOKEN); farmd maps the token to the agent's own tab and refuses it once the run is over.
// FARM_WEB_PROBE=1 answers without farmd, to check that a CLI loads the server and passes the environment through.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const FARM = process.env.FARM_URL || 'http://127.0.0.1:4800';
const PROBE = process.env.FARM_WEB_PROBE === '1' || existsSync(join(process.cwd(), '.cursor', 'farmweb-probe'));
// Cursor starts MCP servers without the run's environment, so its runs leave the token in the workspace instead
const tokenFile = join(process.cwd(), '.cursor', 'farmweb-token');
const TOKEN = process.env.FARM_WEB_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '');

const TOOLS = [
  {
    name: 'browser_search',
    description: 'Search the web in a real browser (Google or Bing) running on the user\'s machine. Use it when your own web search cannot reach a site or returns nothing useful, for example Reddit, YouTube, forums or pages that need JavaScript. Returns up to 10 results with title, URL and snippet.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for' },
        engine: { type: 'string', enum: ['google', 'bing', 'duckduckgo'], description: 'Optional. Leave it out to use your assigned engine; the others are tried automatically if it is blocked.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_open',
    description: 'Open a public web page in your browser tab and read its text (Reddit threads, YouTube pages, docs, articles). Long pages come back in parts: call again with the returned offset to read on. Read-only: it cannot click, type or log in.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full http(s) URL' },
        offset: { type: 'number', description: 'Optional. Character offset to continue a long page.' },
      },
      required: ['url'],
    },
  },
];

async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; error?: boolean }> {
  if (PROBE) return { text: `PROBE-OK tool=${name} token=${TOKEN ? 'set' : 'missing'} cwd=${process.cwd()} args=${JSON.stringify(args).slice(0, 120)}` };
  if (!TOKEN) return { text: 'The farm browser is only available inside Agent Farm runs.', error: true };
  const path = name === 'browser_search' ? '/api/web/search' : name === 'browser_open' ? '/api/web/open' : '';
  if (!path) return { text: `unknown tool ${name}`, error: true };
  try {
    const r = await fetch(FARM + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...args, token: TOKEN }), signal: AbortSignal.timeout(90_000),
    });
    const body = await r.json().catch(() => ({})) as { text?: string; error?: string };
    if (!r.ok) return { text: body.error || `farm browser error (${r.status})`, error: true };
    return { text: body.text || '' };
  } catch (err) {
    return { text: `could not reach the farm browser: ${(err as Error).message}`, error: true };
  }
}

const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + '\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let m: { id?: number | string; method?: string; params?: any };
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || m.id === null) return;   // notifications need no answer
  switch (m.method) {
    case 'initialize':
      return out({ jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: 'farmweb', version: '1.0.0' },
      } });
    case 'ping':
      return out({ jsonrpc: '2.0', id: m.id, result: {} });
    case 'tools/list':
      return out({ jsonrpc: '2.0', id: m.id, result: { tools: TOOLS } });
    case 'tools/call': {
      const r = await call(String(m.params?.name ?? ''), (m.params?.arguments ?? {}) as Record<string, unknown>);
      return out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: r.text }], ...(r.error ? { isError: true } : {}) } });
    }
    default:
      return out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
  }
});
