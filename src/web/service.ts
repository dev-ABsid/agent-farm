// Grants farm agents the shared browser: a per-run token that maps to the agent's owner key (its tab), formats the
// browser's answers for the model, and revokes tokens and closes tabs when a meeting, Moonshot session or run ends.
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Engine, FarmBrowser } from './browser.ts';
import { CaptchaHold, engineFor } from './browser.ts';

/** What an agent reads when its browser call met a captcha: stop, report it, wait to be told to carry on. */
export const captchaHoldText = (site: string, url: string) =>
  `CAPTCHA HOLD: ${site} showed a captcha or bot check. Do not work around it (no other search engines, mirrors, proxies or archive copies). `
  + `The farm has put this work on hold and asked the user to solve it. End your turn now: give what you have so far and finish with the line [[captcha: ${url}]]. You will be told when to carry on.`;
const holdOr = (err: unknown): string => { if (err instanceof CaptchaHold) return captchaHoldText(err.site, err.url); throw err; };

export interface BrowserGrant { owner: string; token: string; cursorDir?: string }
interface TokenRec { owner: string; engine: Engine; expires: number }

const TOKEN_TTL = 6 * 3600_000;
export const CALLS_PER_AGENT = 40;   // browser calls per agent per meeting or session: some agents would browse without end
export interface PageRead { url: string; title: string }

/** Only real content counts as a page read: not search results, login walls or bot checks. */
export function isContentPage(url: string, title: string, text: string): boolean {
  let u: URL; try { u = new URL(url); } catch { return false; }
  const h = u.hostname.replace(/^www\./, '');
  if (/^(html\.)?duckduckgo\.com$/.test(h) || /(^|\.)google\.[a-z.]+$/.test(h) && /^\/(search|sorry)/.test(u.pathname) || /(^|\.)bing\.com$/.test(h) && u.pathname.startsWith('/search')) return false;
  if (/(^|\.)youtube\.com$/.test(h) && u.pathname.startsWith('/results')) return false;
  if (/\/(login|signin|sign-in)\b/i.test(u.pathname) || /search\.json$/.test(u.pathname)) return false;
  if (/^(Attention Required|Just a moment|Welcome to Reddit|Access denied|403 Forbidden|404)/i.test(title.trim())) return false;
  return text.trim().length > 200;
}

/** "Pages read in the browser" for an outcome document: the farm records what each agent opened, whatever the agent reports. */
export function pagesSection(pages: Record<string, PageRead[]>, nameOf: (seat: string) => string = (x) => x): string {
  const seats = Object.entries(pages).filter(([, l]) => l.length);
  if (!seats.length) return '';
  const out = ['## Pages read in the browser', '', '_Recorded by the farm browser as each agent opened them._', ''];
  for (const [seat, list] of seats) {
    out.push(`**${nameOf(seat)}** (${list.length})`, '');
    for (const p of list.slice(0, 20)) out.push(`- [${(p.title || p.url).replace(/[[\]]/g, '').slice(0, 120)}](${p.url})`);
    if (list.length > 20) out.push(`- …and ${list.length - 20} more`);
    out.push('');
  }
  return out.join('\n');
}
// Muse runs in Meta's cloud and cannot reach this machine; Antigravity's chat-only runs leave plan mode for it (argv.ts)
export const browserCapable = (provider: string, _mode: string) =>
  provider === 'claude' || provider === 'gpt' || provider === 'mirai' || provider === 'cursor' || provider === 'agy' || provider === 'agy2';

export const BROWSER_NOTE = 'You also have a real web browser on the user\'s machine, through two tools: browser_search (Google or Bing) and browser_open (reads any public page, including Reddit threads and YouTube pages). Use them whenever your own search cannot reach a site or returns nothing useful, or to read a whole page. The browser tab is yours for this session; it is read-only (no clicking, typing or logging in).';

export function createWebService(o: { browser: FarmBrowser; home: string; cursorBin?: string; nodeBin?: string; mcpScript: string }) {
  const tokens = new Map<string, TokenRec>();
  const calls = new Map<string, number>();
  const pages = new Map<string, PageRead[]>();

  function spend(owner: string): number {
    const n = (calls.get(owner) ?? 0) + 1;
    if (n > CALLS_PER_AGENT) throw Object.assign(new Error(`you have used all ${CALLS_PER_AGENT} browser calls for this session; finish with what you have`), { status: 429 });
    calls.set(owner, n);
    return CALLS_PER_AGENT - n;
  }
  const left = (n: number) => `\n\n(browser calls left this session: ${n})`;

  function prune(now = Date.now()) { for (const [t, r] of tokens) if (r.expires < now) tokens.delete(t); }

  /** Cursor starts MCP servers without the run's environment: its runs get a farm workspace holding the server config and token. */
  async function cursorWorkspace(owner: string, token: string): Promise<string> {
    const dir = join(o.home, 'browser', 'cursor', owner.replace(/[^A-Za-z0-9._-]+/g, '_'));
    mkdirSync(join(dir, '.cursor'), { recursive: true });
    writeFileSync(join(dir, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { farmweb: { command: o.nodeBin ?? process.execPath, args: ['--no-warnings', o.mcpScript] } } }));
    writeFileSync(join(dir, '.cursor', 'farmweb-token'), token, { mode: 0o600 });
    // --approve-mcps approves every server Cursor loads, so the user's own servers are disabled for this workspace first
    let others: string[] = [];
    try { others = Object.keys(JSON.parse(readFileSync(join(homedir(), '.cursor', 'mcp.json'), 'utf8')).mcpServers ?? {}).filter((n) => n !== 'farmweb'); } catch { /* none */ }
    const marker = join(dir, '.cursor', 'farm-disabled.json');
    const done: string[] = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : [];
    for (const name of others.filter((n) => !done.includes(n))) {
      await new Promise<void>((res) => execFile(o.cursorBin ?? join(homedir(), '.local/bin/cursor-agent'), ['mcp', 'disable', name], { cwd: dir, timeout: 30_000 }, () => res()));
      done.push(name);
    }
    writeFileSync(marker, JSON.stringify(done));
    return dir;
  }

  async function grant(owner: string, provider: string, mode: string, engine?: Engine): Promise<BrowserGrant | undefined> {
    if (!browserCapable(provider, mode)) return undefined;
    prune();
    const token = randomBytes(18).toString('base64url');
    tokens.set(token, { owner, engine: engine ?? engineFor(owner), expires: Date.now() + TOKEN_TTL });
    if (provider === 'cursor') return { owner, token, cursorDir: await cursorWorkspace(owner, token) };
    return { owner, token };
  }

  const resolve = (token: string | undefined) => {
    const r = token ? tokens.get(token) : undefined;
    return r && r.expires > Date.now() ? r : undefined;
  };

  /** Ends a meeting, Moonshot session or run: revoke first, so no late call can reopen a tab, then close the tabs. */
  async function end(prefixOrOwner: string, prefix = true): Promise<number> {
    const hit = (o: string) => (prefix ? o.startsWith(prefixOrOwner) : o === prefixOrOwner);
    for (const [t, r] of tokens) if (hit(r.owner)) tokens.delete(t);
    for (const k of [...calls.keys()]) if (hit(k)) calls.delete(k);
    for (const k of [...pages.keys()]) if (hit(k)) pages.delete(k);
    return o.browser.close(prefixOrOwner, { prefix }).catch(() => 0);
  }

  async function search(token: string | undefined, query: unknown, engine: unknown): Promise<string> {
    const r = resolve(token);
    if (!r) throw Object.assign(new Error('this browser session has ended'), { status: 403 });
    const eng = engine === 'google' || engine === 'bing' || engine === 'duckduckgo' ? engine : r.engine;
    const n = spend(r.owner);
    let res: Awaited<ReturnType<FarmBrowser['search']>>;
    try { res = await o.browser.search(r.owner, String(query ?? ''), eng); } catch (err) { return holdOr(err); }
    if (!res.results.length) return (res.note ?? 'No results.') + left(n);
    const lines = res.results.map((x, i) => `${i + 1}. ${x.title.replace(/\s+/g, ' ')}\n   ${x.url}${x.snippet ? `\n   ${x.snippet.replace(/\s+/g, ' ')}` : ''}`);
    return `${({ google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo' } as const)[res.engine]} results for "${String(query).slice(0, 200)}"${res.note ? ` (${res.note})` : ''}:\n${lines.join('\n')}${left(n)}`;
  }

  async function open(token: string | undefined, url: unknown, offset: unknown): Promise<string> {
    const r = resolve(token);
    if (!r) throw Object.assign(new Error('this browser session has ended'), { status: 403 });
    const n = spend(r.owner);
    let p: Awaited<ReturnType<FarmBrowser['open']>>;
    try { p = await o.browser.open(r.owner, String(url ?? ''), Number.isFinite(Number(offset)) ? Number(offset) : 0); } catch (err) { return holdOr(err); }
    const list = pages.get(r.owner) ?? [];
    if (isContentPage(p.url, p.title, p.text) && !list.some((x) => x.url === p.url)) { list.push({ url: p.url, title: p.title }); pages.set(r.owner, list); }
    const part = p.nextOffset != null || Number(offset) > 0
      ? `\n(characters ${Number(offset) || 0}–${(Number(offset) || 0) + p.text.length} of ${p.total}${p.nextOffset != null ? `; call browser_open again with offset ${p.nextOffset} for more` : '; end of page'})` : '';
    return `Title: ${p.title}\nURL: ${p.url}${p.description ? `\nDescription: ${p.description}` : ''}${part}\n\n${p.text || '(the page has no readable text)'}${left(n)}`;
  }

  /** Pages each agent opened, keyed by seat id (the part after the prefix), for the outcome document. */
  const pagesFor = (prefix: string): Record<string, PageRead[]> =>
    Object.fromEntries([...pages].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));

  return { grant, end, search, open, pagesFor, owners: () => [...new Set([...tokens.values()].map((r) => r.owner))] };
}

export type WebService = ReturnType<typeof createWebService>;
