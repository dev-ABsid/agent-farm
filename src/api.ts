// JSON API under /api/* (owned by the boss). Used by the UI and the `farm` CLI.
import type { Loops } from './runs/loop.ts';
import { briefOf } from './runs/brief.ts';
import type { History } from './logging/history.ts';
import { flog } from './logging/farm-log.ts';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve, basename } from 'node:path';
import type { Runner, RunSpec, RunRecord, RunProvider, MeetingEngine, MeetingConfig, MeetingCommand } from './core/contracts-s2.ts';
import type { AccountRecord } from './core/types.ts';
import { resolveSeats, SEAT_ALIASES, TOOL_CAPABLE, DEFAULT_ACCOUNT, DEFAULT_FALLBACK_SEATS, type SeatInput } from './runs/seats.ts';
import { uploadMuseMeetingFiles } from './meeting/muse-files.ts';
import { scratchDirFor, prepareWorktree } from './meeting/worktree.ts';
import { applyEffort, availableModels } from './runs/effort.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createIdeaEngine, ideaSummary, type IdeaSeat } from './ideas/engine.ts';
import { createWatchEngine } from './watch/engine.ts';
import type { GhResult } from './watch/github.ts';
import type { WebService } from './web/service.ts';

const AGY_BIN = join(homedir(), '.gemini/bin/agy');

const OUTCOMES = new Set(['solution', 'fix', 'plan', 'decision']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

type Res = { status: number; body: unknown };
const ok = (body: unknown): Res => ({ status: 200, body });
const bad = (error: string, status = 400): Res => ({ status, body: { error } });
const PROVIDERS = new Set<RunProvider>(['claude', 'agy', 'agy2', 'cursor', 'mirai', 'gpt', 'muse']);

export interface ApiDeps {
  runner: Runner;
  engine: MeetingEngine;
  claudeDirs: () => Map<string, string>;
  codexHomes?: () => Map<string, string>;
  refreshUsage: (refresh: boolean) => Promise<number>;
  defaultCwd: string;
  onMeetingCreated: (cfg: MeetingConfig) => void;
  isEnabled: (accountId: string) => boolean;
  setAccountEnabled: (id: string, enabled: boolean) => Promise<AccountRecord | null>;
  loops?: Loops;
  history?: History;
  openUrl?: (url: string) => void;   // hands a vscode:// link to the desktop VS Code (the board may run inside its integrated browser)
  bossKeyFor?: (sessionId: string) => string | undefined;   // the boss on the board for a chat session id
  dismissBoss?: (key: string) => number | null;   // removes a boss (and its finished workers) from the board; null if not a boss
  ideasDir?: string;   // Moonshot idea sessions are saved here
  watchDir?: string;   // Watchtower state; the watchers start when this and gh are set
  gh?: (args: string[]) => Promise<GhResult>;
  web?: WebService;   // the shared farm browser (src/web)
  webTabs?: () => unknown;
}

const readCapped = (file: string, cap: number) => {
  const p = resolve(file);
  if (!existsSync(p) || !statSync(p).isFile()) throw new Error(`file not found: ${file}`);
  const t = readFileSync(p, 'utf8');
  return t.length > cap ? t.slice(0, cap) + '\n…[truncated]' : t;
};

const UI_ERRORS_PER_HOUR = 60;
const RUN_MODES = new Set(['tools', 'research', 'read', 'text']);
const MUSE_TIMEOUT_MS = 1_800_000;   // Muse researches for minutes between replies
const BOSS_SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v: unknown, n: number) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, n);

export function createApi(d: ApiDeps) {
  let uiErrHour = 0, uiErrCount = 0;
  async function startRun(b: Record<string, any>): Promise<Res> {
    let provider = b.provider as RunProvider | undefined, model = b.model as string | undefined, accountId = b.accountId as string | undefined;
    if (b.seat) { const [s] = resolveSeats([b.seat]); provider ??= s.provider; model ??= s.model; accountId ??= s.accountId; }
    if (!provider || !PROVIDERS.has(provider)) return bad(`provider must be one of ${[...PROVIDERS].join(', ')} (or give "seat")`);
    if (!model) return bad('model is required (or give "seat")');
    if (b.effort !== undefined && !EFFORTS.has(b.effort)) return bad(`effort must be one of ${[...EFFORTS].join(', ')}`);
    const cwd = b.cwd ? resolve(b.cwd) : d.defaultCwd;
    if (!isAbsolute(cwd) || !existsSync(cwd)) return bad(`cwd not found: ${cwd}`);
    let prompt = typeof b.prompt === 'string' ? b.prompt : '';
    const taskText = b.taskFile ? readCapped(resolve(cwd, b.taskFile), 60_000) : '';
    if (b.taskFile) prompt = `${prompt ? prompt + '\n\n' : ''}Your task (from ${b.taskFile}):\n\n${taskText}`;
    if (b.briefFile) prompt = `Team brief (from ${b.briefFile}):\n\n${readCapped(resolve(cwd, b.briefFile), 30_000)}\n\n---\n\n${prompt}`;
    if (!prompt.trim()) return bad('prompt or taskFile is required');
    if (b.effort && (provider === 'agy' || provider === 'agy2' || provider === 'cursor')) {
      const r = applyEffort(model, b.effort, await availableModels(provider, { agy: AGY_BIN, cursor: 'cursor-agent' }));
      if ('error' in r) return bad(r.error);
      model = r.model;   // agy/cursor encode effort in the model id (…-high)
    }
    accountId ??= DEFAULT_ACCOUNT[provider];
    if (!d.isEnabled(accountId)) return bad(`account ${accountId} is switched off`, 409);
    const dir = provider === 'claude' ? d.claudeDirs().get(accountId) : undefined;
    const codexHome = provider === 'gpt' ? d.codexHomes?.().get(accountId) : undefined;
    const hasSeat = typeof b.seat === 'string' && b.seat.length > 0;
    const defaultFallbacks = hasSeat ? (DEFAULT_FALLBACK_SEATS[b.seat] ?? []) : undefined;
    const retry =
      b.retry && typeof b.retry === 'object'
        ? {
            max: typeof b.retry.max === 'number' ? b.retry.max : 1,
            ...(Array.isArray(b.retry.fallbackSeats)
              ? { fallbackSeats: b.retry.fallbackSeats.map(String) }
              : defaultFallbacks
                ? { fallbackSeats: defaultFallbacks }
                : {}),
          }
        : hasSeat
          ? { max: 1, fallbackSeats: defaultFallbacks ?? [] }
          : undefined;
    if (b.mode !== undefined && !RUN_MODES.has(b.mode)) return bad(`mode must be one of ${[...RUN_MODES].join(', ')}`);
    const mode: RunSpec['mode'] = b.mode ?? 'tools';
    const bossKey = b.bossKey ? String(b.bossKey)
      : typeof b.bossSession === 'string' && BOSS_SESSION_RE.test(b.bossSession) ? d.bossKeyFor?.(b.bossSession) : undefined;
    const spec: RunSpec = {
      requestId: b.requestId || `run-${randomUUID().slice(0, 8)}`, provider, model, prompt, cwd, accountId,
      mode, ...(dir ? { claudeConfigDir: dir } : {}),
      ...(codexHome ? { codexHome } : {}),
      ...(EFFORTS.has(b.effort) ? { effort: b.effort } : {}),
      ...(b.timeoutMs ? { timeoutMs: Number(b.timeoutMs) } : provider === 'muse' ? { timeoutMs: MUSE_TIMEOUT_MS } : {}),
      ...(retry ? { retry } : {}),
      label: b.label || (b.taskFile ? basename(b.taskFile).replace(/\.md$/, '') : `${provider} run`),
      brief: str(b.brief, 200).replace(/\s+/g, ' ').trim() || briefOf(taskText || prompt),
      ...(b.room ? { room: String(b.room) } : {}), ...(bossKey ? { bossKey } : {}),
    };
    // browser: true (own tab for this run) or { owner, engine } (a meeting or Moonshot seat keeps one tab across its turns)
    if (b.browser && d.web) {
      const owner = b.browser === true ? `run:${spec.requestId}` : str(b.browser.owner, 160);
      if (!/^[A-Za-z0-9:._-]+$/.test(owner)) return bad('browser.owner may only use letters, digits and : . _ -');
      const engine = b.browser?.engine === 'google' || b.browser?.engine === 'bing' ? b.browser.engine : undefined;
      const g = await d.web.grant(owner, provider, mode, engine);
      if (g) spec.browser = g;
    }
    const wantsLoop = ['until', 'doneFile', 'doneCmd'].some((k) => typeof b[k] === 'string' && b[k].length > 0);
    if (wantsLoop) {
      if (!d.loops) return bad('loops are not available', 501);
      const maxTurns = b.maxTurns === undefined ? 8 : Number(b.maxTurns);
      const stopAtQuota = b.stopAtQuota === undefined ? undefined : Number(b.stopAtQuota);
      if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 100) return bad('maxTurns must be 1–100');
      if (stopAtQuota !== undefined && !(stopAtQuota > 0 && stopAtQuota <= 100)) return bad('stopAtQuota must be 1–100');
      return ok({ loop: d.loops.start(spec, {
        ...(b.until ? { until: String(b.until) } : {}), ...(b.doneFile ? { doneFile: String(b.doneFile) } : {}),
        ...(b.doneCmd ? { doneCmd: String(b.doneCmd) } : {}), maxTurns, ...(stopAtQuota !== undefined ? { stopAtQuota } : {}),
        allowFallback: b.allowFallback === true,
      }) });
    }
    try {
      return ok({ run: d.runner.start(spec) });
    } catch (err) {
      const code = (err as { code?: string; statusCode?: number })?.code;
      const status = (err as { statusCode?: number })?.statusCode;
      if (code === 'CIRCUIT_OPEN' || status === 503) {
        return bad(err instanceof Error ? err.message : String(err), 503);
      }
      throw err;
    }
  }

  const ideas = d.ideasDir ? createIdeaEngine({
    dir: d.ideasDir,
    startRun: async (body) => {
      const r = await startRun(body);
      if (r.status !== 200) throw new Error((r.body as { error?: string }).error ?? `run refused (${r.status})`);
      return (r.body as { run: RunRecord }).run;
    },
    waitRun: (id) => d.runner.wait(id),
    cancelRun: (id) => d.runner.cancel(id),
    endBrowser: (prefix) => { void d.web?.end(prefix); },
    browserPages: (prefix) => d.web?.pagesFor(prefix) ?? {},
  }) : undefined;

  const watch = d.watchDir && d.gh ? createWatchEngine({
    dir: d.watchDir, gh: d.gh,
    startRun: async (body) => {
      const r = await startRun(body);
      if (r.status !== 200) throw new Error((r.body as { error?: string }).error ?? `run refused (${r.status})`);
      return (r.body as { run: RunRecord }).run;
    },
    waitRun: (id) => d.runner.wait(id),
  }) : undefined;
  watch?.start();

  function startIdea(b: Record<string, any>): Res {
    if (!ideas) return bad('Moonshot is not available', 501);
    const title = str(b.title, 120).trim(), problem = str(b.problem, 4000).trim();
    if (!title || !problem) return bad('title and problem are required');
    const inputs = (Array.isArray(b.participants) ? b.participants : []) as SeatInput[];
    if (inputs.length < 2 || inputs.length > 6) return bad('a Moonshot session needs 2–6 participants');
    const toSeat = (inp: SeatInput, taken: Set<string>): IdeaSeat => {
      const [s] = resolveSeats([inp], taken);
      const alias = typeof inp === 'string' ? inp : inp.alias;
      return { id: s.id, name: s.name, provider: s.provider, model: s.model, accountId: s.accountId, ...(alias ? { alias } : {}), ...(s.effort ? { effort: s.effort } : {}) };
    };
    let seats: IdeaSeat[], writer: IdeaSeat;
    try {
      const taken = new Set<string>();
      seats = inputs.map((i) => toSeat(i, taken));
      writer = b.writer ? toSeat(b.writer as SeatInput, new Set()) : (seats.find((x) => x.provider === 'claude') ?? seats[0]);
    } catch (err) { return bad(err instanceof Error ? err.message : String(err)); }
    const off = [...seats, writer].find((x) => !d.isEnabled(x.accountId));
    if (off) return bad(`account ${off.accountId} is switched off`, 409);
    const badEffort = [...seats, writer].find((x) => x.effort && !EFFORTS.has(x.effort));
    if (badEffort) return bad(`effort must be one of ${[...EFFORTS].join(', ')}`);
    const places = (Array.isArray(b.places) ? b.places : []).map((x: unknown) => str(x, 200).trim()).filter(Boolean).slice(0, 12);
    const collideRounds = b.collideRounds === undefined ? 2 : Number(b.collideRounds);
    if (!Number.isInteger(collideRounds) || collideRounds < 0 || collideRounds > 3) return bad('collideRounds must be 0–3');
    const cwd = b.cwd ? resolve(String(b.cwd)) : d.defaultCwd;
    if (!existsSync(cwd)) return bad(`cwd not found: ${cwd}`);
    const bossKey = b.bossKey ? String(b.bossKey)
      : typeof b.bossSession === 'string' && BOSS_SESSION_RE.test(b.bossSession) ? d.bossKeyFor?.(b.bossSession) : undefined;
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
    const s = ideas.start({
      id: `idea-${stamp}-${randomUUID().slice(0, 4)}`, title, problem, seats, writer, places, web: b.web !== false,
      collideRounds, cwd, ...(bossKey ? { bossKey } : {}), ...(b.browser === false ? { browser: false } : {}),
    });
    return ok({ idea: ideaSummary(s) });
  }

  return async (method: string, path: string, body: unknown, query: Record<string, string>): Promise<Res> => {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
    const seg = path.split('/').filter(Boolean);

    if (method === 'POST' && path === '/usage/refresh') return ok({ accounts: await d.refreshUsage(true), at: Date.now() });
    if (method === 'GET' && path === '/seats') return ok({ aliases: SEAT_ALIASES, toolCapable: [...TOOL_CAPABLE] });

    // ───── accounts ─────
    if (seg[0] === 'accounts' && seg.length === 3 && seg[2] === 'enabled' && method === 'POST') {
      if (typeof b.enabled !== 'boolean') return bad('enabled (boolean) is required');
      let id: string;
      try { id = decodeURIComponent(seg[1]); } catch { return bad('invalid account id'); }
      const account = await d.setAccountEnabled(id, b.enabled);
      if (!account) return bad(`account not found: ${id}`, 404);
      return ok({ ok: true, account });
    }

    // ───── send a boss home (hide it from the board until its chat is used again) ─────
    if (seg[0] === 'bosses' && seg.length === 3 && seg[2] === 'dismiss' && method === 'POST') {
      if (!d.dismissBoss) return bad('removing bosses is not available', 503);
      let key: string;
      try { key = decodeURIComponent(seg[1]); } catch { return bad('invalid boss id'); }
      const removed = d.dismissBoss(key);
      if (removed === null) return bad(`boss not found: ${key}`, 404);
      return ok({ ok: true, removed });
    }

    // ───── open a Claude chat in the VS Code extension ─────
    if (method === 'POST' && path === '/open-chat') {
      const sessionId = typeof b.sessionId === 'string' ? b.sessionId : '';
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return bad('sessionId must be a session UUID');
      if (!d.openUrl) return bad('opening chats is not available', 503);
      d.openUrl(`vscode://anthropic.claude-code/open?session=${sessionId}`);
      return ok({ opened: true });
    }

    // ───── board errors, notes, run history ─────
    if (method === 'POST' && path === '/client-errors') {
      const hour = Math.floor(Date.now() / 3_600_000);
      if (hour !== uiErrHour) { uiErrHour = hour; uiErrCount = 0; }
      if (++uiErrCount > UI_ERRORS_PER_HOUR) return ok({ logged: false, reason: 'rate limited' });
      const message = str(b.message, 500);
      if (!message) return bad('message is required');
      const source = str(b.source, 200).split('/').pop()?.split('?')[0] ?? '';
      const line = Number.isFinite(b.line) ? b.line : null, col = Number.isFinite(b.col) ? b.col : null;
      flog('error', 'ui.error', `[ui] ${message}${source ? ` (${source}:${line ?? '?'})` : ''}`,
        { message, source, line, col, stack: str(b.stack, 1500), page: str(b.page, 200) });
      return ok({ logged: true });
    }
    if (seg[0] === 'notes' && seg.length === 1) {
      if (!d.history) return bad('history unavailable', 503);
      if (method === 'GET') return ok({ notes: d.history.notes({ limit: Number(query.limit) || 50, since: Number(query.since) || 0 }) });
      if (method === 'POST') {
        const text = typeof b.text === 'string' ? b.text.trim() : '';
        if (!text) return bad('text is required');
        if (text.length > 2000) return bad('text must be at most 2000 characters');
        const running = d.runner.list().filter((r) => r.status === 'running').map((r) => ({ id: r.id, label: r.spec.label ?? null, provider: r.spec.provider, phase: r.phase ?? null }));
        const note = d.history.addNote(text, { runningRuns: running });
        flog('info', 'note', `[note #${note.id}] ${text.slice(0, 200)}`, { noteId: note.id, text, runningRuns: running.length });
        return ok({ note });
      }
    }
    if (method === 'GET' && path === '/runs/history') {
      if (!d.history) return bad('history unavailable', 503);
      return ok({ runs: d.history.runs({ limit: Number(query.limit) || 50, since: Number(query.since) || 0 }) });
    }

    // ───── runs ─────
    if (seg[0] === 'runs') {
      if (method === 'GET' && seg.length === 1) return ok({ runs: d.runner.list() });
      if (method === 'POST' && seg.length === 1) return startRun(b);
      const run = d.runner.get(seg[1]);
      if (!run) return bad('run not found', 404);
      if (method === 'GET' && seg.length === 2) return ok({ run: query.wait ? await d.runner.wait(run.id) : run });
      if (method === 'POST' && seg[2] === 'cancel') return ok({ cancelled: d.runner.cancel(run.id) });
    }

    // ───── Moonshot (idea sessions) ─────
    if (seg[0] === 'ideas') {
      if (!ideas) return bad('Moonshot is not available', 501);
      if (method === 'GET' && seg.length === 1) return ok({ ideas: ideas.list().map(ideaSummary), active: ideas.active() });
      if (method === 'POST' && seg.length === 1) return startIdea(b);
      const s = ideas.get(seg[1] ?? '');
      if (!s) return bad('idea session not found', 404);
      if (method === 'GET' && seg.length === 2) return ok({ idea: { ...ideaSummary(s), problem: s.config.problem, places: s.config.places, outcome: s.outcome ?? null } });
      if (method === 'POST' && seg[2] === 'cancel') return ok({ cancelled: ideas.cancel(s.config.id) });
    }

    // ───── farm browser (called by the farmweb MCP server inside agent runs) ─────
    if (seg[0] === 'web') {
      if (!d.web) return bad('the farm browser is not available', 501);
      if (method === 'GET' && seg[1] === 'tabs') return ok({ tabs: d.webTabs?.() ?? [] });
      if (method === 'POST' && (seg[1] === 'search' || seg[1] === 'open')) {
        const token = typeof b.token === 'string' ? b.token : undefined;
        try {
          const text = seg[1] === 'search' ? await d.web.search(token, b.query, b.engine) : await d.web.open(token, b.url, b.offset);
          return ok({ text });
        } catch (err) {
          const e = err as Error & { status?: number };
          return bad(e.message.slice(0, 300), e.status ?? 400);
        }
      }
    }

    // ───── Watchtower (always-on watchers) ─────
    if (seg[0] === 'watch') {
      if (!watch) return bad('the Watchtower is not available', 501);
      if (method === 'GET' && seg.length === 1) return ok(watch.summary());
      if (method === 'POST' && seg.length === 2 && seg[1] === 'check') {
        if (b.watcher !== 'github' && b.watcher !== 'stale') return bad('watcher must be "github" or "stale"');
        await watch.checkNow(b.watcher);
        return ok({ ok: true });
      }
      if (method === 'POST' && seg.length === 2 && seg[1] === 'seen') { watch.markSeen(); return ok({ ok: true }); }
      if (method === 'POST' && seg.length === 2 && seg[1] === 'read-all') return ok({ ok: true, marked: watch.markAllRead() });
      if (method === 'POST' && seg.length === 4 && seg[1] === 'cards') {
        let id: string;
        try { id = decodeURIComponent(seg[2]); } catch { return bad('invalid card id'); }
        try {
          if (seg[3] === 'wake') return ok({ ok: true, card: watch.startWake(id) });
          if (seg[3] === 'dismiss') { watch.dismiss(id, b.mute === true); return ok({ ok: true }); }
          if (seg[3] === 'read') return ok({ ok: true, card: watch.markRead(id, b.read !== false) });
          if (seg[3] === 'sent') {
            if (typeof b.bossKey !== 'string' || !b.bossKey) return bad('bossKey is required');
            return ok({ ok: true, card: watch.markSent(id, b.bossKey.slice(0, 200)) });
          }
        } catch (err) {
          const e = err as Error & { status?: number };
          return bad(e.message, e.status ?? 400);
        }
      }
    }

    // ───── loops ─────
    if (seg[0] === 'loops' && d.loops) {
      if (method === 'GET' && seg.length === 1) return ok({ loops: d.loops.list() });
      const loop = d.loops.get(seg[1] ?? '');
      if (!loop) return bad('loop not found', 404);
      if (method === 'GET' && seg.length === 2) return ok({ loop: query.wait ? await d.loops.wait(loop.id) : loop });
      if (method === 'POST' && seg[2] === 'cancel') return ok({ cancelled: d.loops.cancel(loop.id) });
    }

    // ───── meetings ─────
    if (seg[0] === 'meetings') {
      // Summaries only: the board fetches a full transcript per meeting when it needs one.
      if (method === 'GET' && seg.length === 1) return ok({ meetings: d.engine.list().map((m) => listEntry(d.engine.get(m.id))) });
      if (method === 'POST' && seg.length === 1) {
        if (!b.title || !b.agenda) return bad('title and agenda are required');
        const taken = new Set<string>(['host', 'user', 'system']);
        const participants = resolveSeats((b.participants || []) as SeatInput[], taken);
        const testers = resolveSeats((b.testers || []) as SeatInput[], taken);
        if (participants.length < 2 || participants.length > 6) return bad('a meeting needs 2–6 participants');
        if (testers.length > 3) return bad('at most 3 testers');
        const notTool = testers.find((t) => !TOOL_CAPABLE.has(t.provider));
        if (notTool) return bad(`tester "${notTool.id}" can't run commands (Mirai is text-only); use haiku, deepseek-low, flash, flash2 or a gpt seat`);
        const disabled = [...participants, ...testers].find((s) => !d.isEnabled(s.accountId));
        if (disabled) return bad(`account ${disabled.accountId} is switched off`, 409);
        const cwd = b.cwd ? resolve(b.cwd) : d.defaultCwd;
        if (!existsSync(cwd)) return bad(`cwd not found: ${cwd}`);
        const outcome = b.outcome ?? 'plan';
        if (!OUTCOMES.has(outcome)) return bad(`outcome must be one of ${[...OUTCOMES].join(', ')}`);
        // Participants read the repo themselves: evidence files are pointers, not pasted content.
        const evidenceFiles = ((b.evidenceFiles || []) as unknown[]).map(String);
        const missing = evidenceFiles.find((f) => !existsSync(resolve(cwd, f)));
        if (missing) return bad(`evidence file not found: ${missing}`);
        let research: MeetingConfig['research'];
        if (b.research) {
          const dir = resolve(String(b.research.dir || ''));
          if (!dir.startsWith('/home/ab/Documents/tmp/')) return bad('research.dir must be under /home/ab/Documents/tmp/');
          mkdirSync(dir, { recursive: true });
          research = { dir };
        }
        const rounds = Array.isArray(b.rounds) && b.rounds.length ? b.rounds.map(Number) : [60, 120];
        if (rounds.some((n: number) => !Number.isInteger(n) || n < 2 || n > 500)) return bad('rounds must be whole numbers between 2 and 500');
        let fallbackDrafter: MeetingConfig['fallbackDrafter'];
        if (b.fallbackDrafter !== false) {
          try { [fallbackDrafter] = resolveSeats([(b.fallbackDrafter ?? 'sonnet-ir') as SeatInput], new Set([...taken])); }
          catch (err) { return bad(err instanceof Error ? err.message : String(err)); }
          if (!d.isEnabled(fallbackDrafter.accountId)) return bad(`fallback drafter account ${fallbackDrafter.accountId} is switched off`, 409);
        }
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
        const id = `m-${stamp}-${randomUUID().slice(0, 4)}`;
        const testCwd = scratchDirFor(id);
        if (testers.length) await prepareWorktree(cwd, testCwd);
        const cfg: MeetingConfig = {
          id, title: String(b.title).slice(0, 120), agenda: String(b.agenda),
          evidence: (typeof b.evidence === 'string' ? b.evidence : '').slice(0, 12_000),
          ...(evidenceFiles.length ? { evidenceFiles } : {}), ...(research ? { research } : {}), ...(b.browser === false ? { browser: false } : {}), outcome, ...(fallbackDrafter ? { fallbackDrafter } : {}),
          draftTimeoutMs: Number(b.draftTimeoutMs) || 600_000, maxRevisions: Number(b.maxRevisions) || 3,
          participants, testers, rounds, devilsAdvocate: b.devilsAdvocate === true,
          cwd, testCwd: testers.length ? testCwd : cwd, checkpointEvery: Number(b.checkpointEvery) || 20,
          turnTimeoutMs: Number(b.turnTimeoutMs) || 300_000, testTimeoutMs: Number(b.testTimeoutMs) || 600_000,
        };
        if (participants.some(p => p.provider === 'muse')) {
          try { cfg.museFiles = await uploadMuseMeetingFiles(cfg); }
          catch (err) { flog('warn', 'meeting.muse', `[meeting ${id}] Muse evidence unavailable: ${String(err)}`, { meetingId: id }); cfg.museFiles = ''; }
        }
        d.engine.create(cfg);
        d.onMeetingCreated(cfg);
        if (b.start !== false) d.engine.command(id, `start-${id}`, { type: 'start' });
        return ok({ id, meeting: d.engine.get(id) });
      }
      const m = d.engine.get(seg[1]);
      if (!m) return bad('meeting not found', 404);
      if (method === 'GET' && seg.length === 2) return ok({ meeting: m });
      if (method === 'POST' && seg[2] === 'command') {
        const cmd = b.cmd as MeetingCommand | undefined;
        if (!cmd || typeof cmd.type !== 'string') return bad('cmd {type, …} required');
        return ok(d.engine.command(m.config.id, String(b.clientId || randomUUID()), cmd));
      }
      if (method === 'GET' && seg[2] === 'digest') {
        const after = Number(query.after ?? m.lastDigestSeq);
        const timeoutMs = Math.min(Number(query.timeout ?? 600) * 1000, 30 * 60_000);
        return ok({ digest: await d.engine.waitDigest(m.config.id, after, timeoutMs), meeting: summaryOf(d.engine.get(m.config.id)) });
      }
    }
    return bad('not found', 404);
  };
}

function listEntry(m: ReturnType<MeetingEngine['get']>) {
  if (!m) return null;
  const { messages, summary: _summary, ...rest } = m;
  return { ...rest, messageCount: messages.length, partial: true };
}

function summaryOf(m: ReturnType<MeetingEngine['get']>) {
  if (!m) return null;
  return { id: m.config.id, title: m.config.title, state: m.state, holdReason: m.holdReason, heldFrom: m.heldFrom, round: m.round, counted: m.counted, limit: m.limit, inFlight: m.inFlight };
}
