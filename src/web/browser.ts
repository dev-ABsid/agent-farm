// The farm browser: one long-lived Brave (own profile, CDP on 127.0.0.1:9333), one tab per agent ("owner"), closed when
// the agent's work ends. Agents only search and read: no clicks, typing or forms. Logs carry owners and hosts, never text.
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { flog } from '../logging/farm-log.ts';
import { BING_RESULTS, DDG_RESULTS, GOOGLE_RESULTS, PAGE_TEXT, YOUTUBE_TEXT, YOUTUBE_TRANSCRIPT } from './extract.ts';
import { checkUrl } from './guard.ts';

export type Engine = 'google' | 'bing' | 'duckduckgo';
const ENGINE_NAME: Record<Engine, string> = { google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo' };
const ENGINE_SITE: Record<Engine, string> = { google: 'google.com', bing: 'bing.com', duckduckgo: 'duckduckgo.com' };
const SEARCH_URL: Record<Engine, (q: string) => string> = {
  google: (q) => `https://www.google.com/search?hl=en&num=10&q=${encodeURIComponent(q)}`,
  bing: (q) => `https://www.bing.com/search?setlang=en&q=${encodeURIComponent(q)}`,
  duckduckgo: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
};
const RESULTS_JS: Record<Engine, string> = { google: GOOGLE_RESULTS, bing: BING_RESULTS, duckduckgo: DDG_RESULTS };
export interface SearchResult { title: string; url: string; snippet: string }

export interface BrowserOpts {
  port?: number;                 // CDP port, default 9333
  launcher: string;              // script that starts the browser (farm-brave.sh)
  stateFile: string;             // tab registry, ~/.agent-farm/browser/tabs.json
  maxTabs?: number;              // default 8
  idleMs?: number;               // close a tab unused this long even if its owner is still active, default 30 min
  isActive?: (owner: string) => boolean;   // false = the owner's meeting/session/run is over: close its tab
  // a captcha or bot check: the farm holds the owner's work and asks the user to solve it (without this, engines that
  // show a captcha sit out 10 minutes and search falls back to the others)
  onCaptcha?: (owner: string, url: string) => void;
  captchaOpen?: (site: string) => boolean;   // a captcha on this site is still waiting for the user
}

export class CaptchaHold extends Error {
  url: string; site: string;
  constructor(url: string, site: string) { super(`${site} is showing a captcha`); this.url = url; this.site = site; }
}

/** A captcha, bot check or "verify you are human" wall instead of the page. */
export function isBotCheck(title: string, text: string): boolean {
  if (/^(Just a moment|Attention Required|Verify you are human|Are you a robot|Human verification|Security check)/i.test(title.trim())) return true;
  if (text.length >= 6000) return false;   // a real page that merely mentions captchas
  const head = text.slice(0, 3000);
  return /verify (that )?you are (a )?human|are you a robot|not a robot|unusual traffic from your|complete the security check|press (and|&) hold|blocked by network security|enable javascript and cookies to continue/i.test(head)
    || (text.length < 1500 && /captcha/i.test(head));
}

const PAGE_CHARS = 8_000;
const ENGINE_GAP = 2_000;          // at least this long between two searches on one engine (all agents share the profile)
const CAPTCHA_PAUSE = 10 * 60_000; // an engine that showed a captcha is skipped this long
const NAV_TIMEOUT = 20_000;
const CMD_TIMEOUT = 30_000;
const PRIVATE = /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.|::1$|::$|f[cd]|fe[89ab]|::ffff:)/i;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const host = (u: string) => { try { return new URL(u).hostname; } catch { return ''; } };

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
interface Tab { owner: string; targetId: string; sessionId: string; lastUsed: number; url: string; text: string; title: string }

export function engineFor(owner: string): Engine {
  const seat = owner.split(':').pop() ?? owner;
  let h = 0;
  for (const c of seat) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 2 ? 'bing' : 'google';
}


export function createFarmBrowser(o: BrowserOpts) {
  const port = o.port ?? 9333, maxTabs = o.maxTabs ?? 8, idleMs = o.idleMs ?? 1_800_000;
  let ws: WebSocket | null = null, connecting: Promise<void> | null = null, seq = 0;
  const pending = new Map<number, Pending>();
  const waiters = new Set<{ method: string; sessionId?: string; done: (p: any) => void }>();
  const tabs = new Map<string, Tab>();
  const queues = new Map<string, Promise<unknown>>();
  const lastSearch: Record<Engine, number> = { google: 0, bing: 0, duckduckgo: 0 };
  const pausedUntil: Record<Engine, number> = { google: 0, bing: 0, duckduckgo: 0 };

  const saveState = () => {
    try {
      mkdirSync(dirname(o.stateFile), { recursive: true });
      const data = [...tabs.values()].map((t) => ({ owner: t.owner, targetId: t.targetId }));
      writeFileSync(`${o.stateFile}.tmp`, JSON.stringify(data));
      renameSync(`${o.stateFile}.tmp`, o.stateFile);
    } catch { /* registry is a best-effort crash record */ }
  };

  async function version(): Promise<{ webSocketDebuggerUrl: string } | null> {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      return r.ok ? await r.json() as { webSocketDebuggerUrl: string } : null;
    } catch { return null; }
  }

  async function launch(): Promise<void> {
    const child = spawn(o.launcher, ['start'], { detached: true, stdio: 'ignore' });
    child.unref();
    for (let i = 0; i < 40; i++) { await sleep(500); if (await version()) return; }
    throw new Error('the farm browser did not start (see ~/.agent-farm/browser/brave.log)');
  }

  function send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('farm browser is not connected'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, CMD_TIMEOUT);
      pending.set(id, { resolve, reject, timer });
      ws!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  function waitEvent(method: string, sessionId: string, ms: number): Promise<boolean> {
    return new Promise((res) => {
      const w = { method, sessionId, done: () => { clearTimeout(t); waiters.delete(w); res(true); } };
      const t = setTimeout(() => { waiters.delete(w); res(false); }, ms);
      waiters.add(w);
    });
  }

  async function connect(): Promise<void> {
    if (ws && ws.readyState === WebSocket.OPEN) return;
    if (connecting) return connecting;
    connecting = (async () => {
      let v = await version();
      if (!v) { await launch(); v = await version(); }
      if (!v) throw new Error('the farm browser is not reachable');
      const sock = new WebSocket(v.webSocketDebuggerUrl);
      await new Promise<void>((res, rej) => { sock.onopen = () => res(); sock.onerror = () => rej(new Error('could not connect to the farm browser')); });
      sock.onmessage = (ev) => {
        let m: any; try { m = JSON.parse(String(ev.data)); } catch { return; }
        if (m.id && pending.has(m.id)) {
          const p = pending.get(m.id)!; pending.delete(m.id); clearTimeout(p.timer);
          if (m.error) p.reject(new Error(m.error.message || 'CDP error')); else p.resolve(m.result);
        } else if (m.method) {
          for (const w of [...waiters]) if (w.method === m.method && (!w.sessionId || w.sessionId === m.sessionId)) w.done(m.params);
          // a page in a farm tab that opens a popup: close the popup, agents only read their own tab
          if (m.method === 'Target.targetCreated' && m.params?.targetInfo?.openerId && [...tabs.values()].some((t) => t.targetId === m.params.targetInfo.openerId)) {
            send('Target.closeTarget', { targetId: m.params.targetInfo.targetId }).catch(() => {});
          }
          if (m.method === 'Target.detachedFromTarget' || m.method === 'Target.targetDestroyed') {
            for (const [k, t] of tabs) if (t.sessionId === m.params?.sessionId || t.targetId === m.params?.targetId) tabs.delete(k);
          }
        }
      };
      sock.onclose = () => {
        ws = null;
        for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('farm browser connection closed')); }
        pending.clear(); tabs.clear();
      };
      ws = sock;
      await send('Target.setDiscoverTargets', { discover: true });
      await send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
    })().finally(() => { connecting = null; });
    return connecting;
  }

  async function pageCount(): Promise<number> {
    const { targetInfos } = await send('Target.getTargets');
    return (targetInfos as { type: string }[]).filter((t) => t.type === 'page').length;
  }

  async function closeTarget(targetId: string): Promise<void> {
    if ((await pageCount()) <= 1) await send('Target.createTarget', { url: 'about:blank' });   // keep Brave alive
    await send('Target.closeTarget', { targetId }).catch(() => {});
  }

  /** Closes tabs left by an earlier farmd (from the registry file); tabs the user opened are never in it. */
  async function sweepLeftovers(): Promise<number> {
    if (!existsSync(o.stateFile)) return 0;
    let list: { targetId: string }[] = [];
    try { list = JSON.parse(readFileSync(o.stateFile, 'utf8')); } catch { return 0; }
    if (!list.length || !(await version())) return 0;
    await connect();
    const { targetInfos } = await send('Target.getTargets');
    const alive = new Set((targetInfos as { targetId: string }[]).map((t) => t.targetId));
    let n = 0;
    for (const t of list) if (alive.has(t.targetId)) { await closeTarget(t.targetId); n++; }
    saveState();
    if (n) flog('info', 'web', `[web] closed ${n} tab(s) left from before`, { closed: n });
    return n;
  }

  async function tabFor(owner: string): Promise<Tab> {
    await connect();
    const have = tabs.get(owner);
    if (have) { have.lastUsed = Date.now(); return have; }
    for (let i = 0; tabs.size >= maxTabs; i++) {
      if (i >= 60) throw new Error(`all ${maxTabs} farm browser tabs are busy; use your own search for now`);
      await sleep(500);
    }
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', background: true });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    const t: Tab = { owner, targetId, sessionId, lastUsed: Date.now(), url: '', text: '', title: '' };
    tabs.set(owner, t);
    saveState();
    flog('info', 'web', `[web] tab opened for ${owner}`, { owner, tabs: tabs.size });
    return t;
  }

  async function navigate(t: Tab, url: string): Promise<void> {
    const loaded = waitEvent('Page.loadEventFired', t.sessionId, NAV_TIMEOUT);
    const r = await send('Page.navigate', { url }, t.sessionId);
    if (r?.errorText) throw new Error(`could not open the page (${r.errorText})`);
    await loaded;
    // pages that build themselves with scripts (YouTube, Reddit) keep growing after load: wait until the text settles
    let last = -1;
    for (let i = 0; i < 12; i++) {
      await sleep(i ? 400 : 700);
      const n = await send('Runtime.evaluate', { expression: '(document.body && document.body.innerText || "").length', returnByValue: true }, t.sessionId).then((r) => Number(r?.result?.value) || 0).catch(() => 0);
      if (n > 200 && n === last) break;
      last = n;
    }
    t.url = url; t.text = ''; t.title = '';
  }

  async function evaluate<T>(t: Tab, expression: string): Promise<T> {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, t.sessionId);
    if (r?.exceptionDetails) throw new Error('could not read the page');
    return r.result.value as T;
  }

  // one call at a time per owner: agents that call tools in parallel must not fight over their tab
  function serial<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(owner) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(owner, next.catch(() => {}));
    return next;
  }

  async function search(owner: string, query: string, engine?: Engine): Promise<{ engine: Engine; results: SearchResult[]; note?: string }> {
    const q = String(query || '').trim().slice(0, 300);
    if (!q) throw new Error('query is required');
    return serial(owner, async () => {
      const t0 = Date.now(), t = await tabFor(owner);
      const first: Engine = engine === 'bing' || engine === 'google' || engine === 'duckduckgo' ? engine : engineFor(owner);
      // the assigned engine first, then the other big one, then DuckDuckGo; engines that showed a captcha sit out 10 minutes
      const order = [first, ...(['google', 'bing', 'duckduckgo'] as Engine[]).filter((e) => e !== first)];
      const notes: string[] = [];
      for (const eng of order) {
        if (o.onCaptcha && o.captchaOpen?.(ENGINE_SITE[eng])) {
          o.onCaptcha(owner, `https://www.${ENGINE_SITE[eng]}/`);
          throw new CaptchaHold(`https://www.${ENGINE_SITE[eng]}/`, ENGINE_SITE[eng]);
        }
        if (pausedUntil[eng] > Date.now()) { notes.push(`${ENGINE_NAME[eng]} is showing a captcha (skipped for now)`); continue; }
        const wait = lastSearch[eng] + ENGINE_GAP - Date.now();
        lastSearch[eng] = Date.now() + Math.max(0, wait);
        if (wait > 0) await sleep(wait);
        await navigate(t, SEARCH_URL[eng](q));
        const r = await evaluate<{ results: SearchResult[]; blocked: boolean }>(t, RESULTS_JS[eng]);
        if (!r.blocked && r.results.length) {
          flog('info', 'web', `[web] ${owner} searched ${eng}`, { owner, engine: eng, results: r.results.length, ms: Date.now() - t0 });
          return { engine: eng, results: r.results, ...(notes.length ? { note: notes.join('; ') } : {}) };
        }
        if (r.blocked && o.onCaptcha) {
          const at = await evaluate<string>(t, 'location.href').catch(() => SEARCH_URL[eng](q));
          flog('warn', 'web', `[web] ${eng} showed a captcha to ${owner}; holding for the user`, { owner, engine: eng });
          await navigate(t, 'about:blank').catch(() => {});
          o.onCaptcha(owner, at);
          throw new CaptchaHold(at, ENGINE_SITE[eng]);
        }
        if (r.blocked) { pausedUntil[eng] = Date.now() + CAPTCHA_PAUSE; flog('warn', 'web', `[web] ${eng} showed a captcha; skipping it for 10 min`, { engine: eng }); }
        notes.push(`${ENGINE_NAME[eng]} ${r.blocked ? 'showed a captcha' : 'found nothing'}`);
      }
      flog('warn', 'web', `[web] ${owner} search found nothing`, { owner, ms: Date.now() - t0 });
      return { engine: first, results: [], note: `No results: ${notes.join('; ')}. Try simpler words (site: with a path often finds nothing), or open a page you already know.` };
    });
  }

  async function open(owner: string, raw: string, offset = 0): Promise<{ title: string; url: string; text: string; total: number; nextOffset?: number; description?: string }> {
    const c = checkUrl(raw);
    if (!c.ok) throw new Error(c.reason);
    const target = c.url.toString();
    return serial(owner, async () => {
      const t0 = Date.now(), t = await tabFor(owner);
      if (!(t.url === target && t.text)) {
        try {
          const addrs = await lookup(c.url.hostname, { all: true });
          if (addrs.some((a) => PRIVATE.test(a.address))) throw new Error('local and private network addresses are blocked');
        } catch (err) { if ((err as Error).message.includes('blocked')) throw err; }
        await navigate(t, target);
        // comments and long threads load as you scroll (YouTube comments, Reddit replies): scroll a few screens while text grows
        let size = await evaluate<number>(t, '(document.body && document.body.innerText || "").length').catch(() => 0);
        for (let i = 0; i < 4; i++) {
          await evaluate(t, 'window.scrollBy(0, Math.max(800, innerHeight * 1.5)), 0').catch(() => {});
          await sleep(900);
          const n = await evaluate<number>(t, '(document.body && document.body.innerText || "").length').catch(() => size);
          if (n <= size + 50) break;
          size = n;
        }
        const yt = /(^|\.)youtube\.com$/.test(c.url.hostname) && c.url.pathname === '/watch';
        if (yt) {
          // background tabs count as hidden and YouTube holds comments back until the page is visible
          await send('Page.bringToFront', {}, t.sessionId).catch(() => {});
          await evaluate(t, 'document.querySelector("ytd-comments")?.scrollIntoView(), 0').catch(() => {});
          for (let i = 0; i < 8; i++) { await sleep(500); if (await evaluate<number>(t, 'document.querySelectorAll("ytd-comment-thread-renderer").length').catch(() => 0)) break; }
          await sleep(600);
        }
        const p = await evaluate<{ title: string; url: string; text: string; description: string }>(t, yt ? YOUTUBE_TEXT : PAGE_TEXT);
        if (yt) {
          const tx = await evaluate<string>(t, YOUTUBE_TRANSCRIPT).catch(() => '');
          p.text += tx ? `\n\nTranscript (${tx.slice(0, tx.indexOf('\n'))}):\n${tx.slice(tx.indexOf('\n') + 1)}` : '\n\nTranscript: none available for this video.';
        }
        const landed = checkUrl(p.url);
        if (!landed.ok) { await navigate(t, 'about:blank'); throw new Error(`the page redirected somewhere blocked (${landed.reason})`); }
        if (o.onCaptcha && isBotCheck(p.title, p.text)) {
          flog('warn', 'web', `[web] ${host(p.url)} showed a bot check to ${owner}; holding for the user`, { owner, host: host(p.url) });
          await navigate(t, 'about:blank').catch(() => {});
          o.onCaptcha(owner, p.url);
          throw new CaptchaHold(p.url, host(p.url).replace(/^www\./, ''));
        }
        t.text = p.text; t.title = p.title; t.url = target;
        flog('info', 'web', `[web] ${owner} opened ${host(p.url)}`, { owner, host: host(p.url), chars: p.text.length, ms: Date.now() - t0 });
        const start = Math.max(0, Math.min(offset, p.text.length));
        const text = p.text.slice(start, start + PAGE_CHARS);
        return { title: p.title, url: p.url, text, total: p.text.length, ...(start + PAGE_CHARS < p.text.length ? { nextOffset: start + PAGE_CHARS } : {}), ...(p.description ? { description: p.description } : {}) };
      }
      const start = Math.max(0, Math.min(offset, t.text.length));
      return { title: t.title, url: t.url, text: t.text.slice(start, start + PAGE_CHARS), total: t.text.length, ...(start + PAGE_CHARS < t.text.length ? { nextOffset: start + PAGE_CHARS } : {}) };
    });
  }

  /** Closes the tab of one owner, or of every owner starting with `prefix` (e.g. "idea:<id>:"). */
  async function close(match: string, opts: { prefix?: boolean } = {}): Promise<number> {
    const keys = [...tabs.keys()].filter((k) => (opts.prefix ? k.startsWith(match) : k === match));
    if (!keys.length) return 0;
    let n = 0;
    for (const k of keys) {
      const t = tabs.get(k);
      if (!t) continue;
      tabs.delete(k); queues.delete(k);
      try { await closeTarget(t.targetId); n++; } catch { /* already gone */ }
    }
    saveState();
    flog('info', 'web', `[web] closed ${n} tab(s) for ${match}${opts.prefix ? '*' : ''}`, { match, closed: n, tabs: tabs.size });
    return n;
  }

  async function janitor(): Promise<void> {
    const now = Date.now();
    for (const [k, t] of [...tabs]) {
      if (now - t.lastUsed > idleMs || (o.isActive && !o.isActive(k))) await close(k).catch(() => {});
    }
  }

  /** Restarts the browser visible (for the user to solve a captcha or log in) or hidden again; agent tabs reopen on their next call. */
  function restart(mode: 'show' | 'hide'): Promise<void> {
    return new Promise((res, rej) => {
      const child = spawn(o.launcher, [mode], { stdio: 'ignore' });
      const timer = setTimeout(() => { child.kill(); rej(new Error(`farm browser ${mode} timed out`)); }, 60_000);
      child.on('error', (e) => { clearTimeout(timer); rej(e); });
      child.on('exit', (code) => { clearTimeout(timer); code === 0 ? res() : rej(new Error(`farm browser ${mode} failed (exit ${code})`)); });
    });
  }

  /** Opens a page in a foreground tab for the user (not an agent tab: the janitor never closes it). */
  async function openForUser(url: string): Promise<void> {
    await connect();
    const { targetId } = await send('Target.createTarget', { url });
    await send('Target.activateTarget', { targetId }).catch(() => {});
  }

  return {
    search, open, close, janitor, sweepLeftovers, restart, openForUser,
    list: () => [...tabs.values()].map((t) => ({ owner: t.owner, host: host(t.url), idleMs: Date.now() - t.lastUsed })),
    status: async () => ({ up: !!(await version()), port, tabs: tabs.size }),
  };
}

export type FarmBrowser = ReturnType<typeof createFarmBrowser>;
export const BROWSER_DIR = (home: string) => join(home, 'browser');
