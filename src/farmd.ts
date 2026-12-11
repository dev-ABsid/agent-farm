// farmd — the Agent Farm daemon (glue owned by the boss).
//   hooks → mapClaudeHook → store.appendEvent (dedupe) → reduceAgent → store.commitAgent → SSE
//   farm runs → runner stream → runToAgent → store.commitAgent → SSE
//   meetings → engine events → store.commitMessage (persisted) / publishEphemeral (typing) → SSE
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './server/store.ts';
import { startServer } from './server/http.ts';
import { mapClaudeHook } from './ingest/claude.ts';
import { reduceAgent, decayAgent, agentKey } from './ingest/reduce.ts';
import { readChatTitle } from './ingest/chat-title.ts';
import { createTranscriptTailer } from './ingest/transcript.ts';
import { fetchClausona } from './usage/clausona.ts';
import { loadExtras, extraRecords, loadAccountState, saveAccountState, configMentionsMirai, MIRAI_NOTE, type LiveReading } from './usage/registry.ts';
import { fetchAgyUsage, agyQuota } from './usage/agy.ts';
import { fetchCursorPlan, fetchCursorUsage, cursorQuota } from './usage/cursor.ts';
import { fetchMiraiUsage, miraiReading } from './usage/mirai.ts';
import { fetchMuseUsage, museReading } from './usage/muse.ts';
import { fetchCodexUsage } from './usage/codex.ts';
import { fetchCodexLive, resolveCodexBin } from './usage/codex-live.ts';
import { createRunner } from './runs/runner.ts';
import { buildArgv } from './runs/argv.ts';
import { runToAgent, runAgentKey } from './runs/city.ts';
import { createLoops, loopTask, looksUnfinished } from './runs/loop.ts';
import { createAgents } from './runs/agents.ts';
import { resolveSeats } from './runs/seats.ts';
import { createMeetingEngine } from './meeting/engine.ts';
import { prompts } from './meeting/prompts.ts';
import { createTurnRunner } from './meeting/turn-runner.ts';
import { resetWorktree, removeWorktree } from './meeting/worktree.ts';
import { renderOutcome } from './meeting/outcome.ts';
import { createApi } from './api.ts';
import { createFarmBrowser } from './web/browser.ts';
import { createWebService, pagesSection } from './web/service.ts';
import { initFarmLog, flog } from './logging/farm-log.ts';
import { createCaptchas, captchaMarker, type Captcha } from './captcha/captchas.ts';
import { createHistory, type PhaseMark } from './logging/history.ts';
import type { AccountRecord, AgentEvent, AgentRecord, FarmMessage } from './core/types.ts';
import type { BuildArgv, MeetingConfig, RunRecord } from './core/contracts-s2.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.FARM_HOME || join(homedir(), '.agent-farm');
const PORT = Number(process.env.FARM_PORT || 4800);
const USAGE_EVERY = 5 * 60_000, TAIL_EVERY = 5_000, DECAY_EVERY = 5_000, PRUNE_EVERY = 60 * 60_000;

// Claude runs launched by farmd are observed through their stream; their hooks would duplicate them as fake bosses.
const argvNoHooks: BuildArgv = (spec, env) => {
  const r = buildArgv(spec, env);
  if (spec.provider === 'claude') r.args.push('--settings', JSON.stringify({ disableAllHooks: true }));
  // Antigravity text participants: plan mode ends turns after a tool step with an empty reply (seen live), so use
  // default mode + an explicit no-tools instruction; the turn runner also gives them an empty sandbox cwd.
  if ((spec.provider === 'agy' || spec.provider === 'agy2') && spec.mode === 'text') {
    const m = r.args.indexOf('--mode'); if (m >= 0) r.args.splice(m, 2);
    const p = r.args.lastIndexOf('-p'); if (p >= 0 && p + 1 < r.args.length) r.args[p + 1] = AGY_TEXT_PREFIX + r.args[p + 1];
  }
  return r;
};
const AGY_TEXT_PREFIX = 'Answer directly in plain text. Do not use any tools, do not read files, do not run commands.\n\n';

const QUOTA_HISTORY = 12;

export async function main() {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  // Agents we launch (testers especially) need `node`/`npm` even when nvm isn't loaded in this shell.
  const nodeBin = dirname(process.execPath);
  if (!(process.env.PATH || '').split(':').includes(nodeBin)) process.env.PATH = `${nodeBin}:${process.env.PATH || ''}`;
  initFarmLog(join(HOME, 'logs'));
  const store = createStore(join(HOME, 'farm.db'));
  const history = createHistory(join(HOME, 'farm.db'));
  const phaseMarks = new Map<string, PhaseMark[]>();   // run id → phase timeline, saved with the run when it ends
  const tailer = createTranscriptTailer(store);
  const transcripts = new Map<string, string>();          // agent key → transcript path (paths only)
  // Tokens used today through Agent Farm, per account — persisted so restarts don't lose them; resets at local midnight.
  const meterFile = join(HOME, 'metered.json');
  const today = () => new Date().toLocaleDateString('en-CA');
  let meterDay = today();
  const metered = new Map<string, { tokens: number; since: number }>();
  try { const d = JSON.parse(readFileSync(meterFile, 'utf8')); if (d?.day === meterDay) for (const [k, v] of Object.entries(d.accounts ?? {})) metered.set(k, v as { tokens: number; since: number }); } catch { /* first run */ }
  const saveMeter = () => { try { const tmp = meterFile + '.tmp'; writeFileSync(tmp, JSON.stringify({ day: meterDay, accounts: Object.fromEntries(metered) }), { mode: 0o600 }); renameSync(tmp, meterFile); } catch { /* best effort */ } };
  const live = new Map<string, LiveReading>();             // last live reading per extra account (agy quota, cursor plan)
  let claudeDirs = new Map<string, string>();              // accountId → CLAUDE_CONFIG_DIR (from clausona)
  const accountState = loadAccountState(HOME);
  // Last QUOTA_HISTORY quota readings per account (seeded from the persisted records so reloads/restarts don't start empty).
  const qhist = new Map<string, NonNullable<AccountRecord['quotaHistory']>>();
  for (const a of store.snapshot().accounts) if (a.quotaHistory?.length) qhist.set(a.id, a.quotaHistory);
  const recordQuota = (acc: AccountRecord) => {
    const q = acc.quota;
    if (!q || (!q.session && !q.weekly) || q.state === 'unavailable' || q.state === 'unknown') return;
    const t = q.fetchedAt || Date.now(), h = qhist.get(acc.id) ?? [];
    if (h.length && h[h.length - 1].t >= t) return;       // same (cached) reading
    h.push({ t, session: q.session?.usedPercent ?? null, weekly: q.weekly?.usedPercent ?? null });
    qhist.set(acc.id, h.slice(-QUOTA_HISTORY));
  };
  const applyAccountState = (acc: AccountRecord): AccountRecord => {
    const h = qhist.get(acc.id);
    if (h) acc = { ...acc, quotaHistory: h };
    if (accountState[acc.id]?.enabled === false) return { ...acc, enabled: false };
    if (acc.enabled === undefined) return acc;
    const { enabled: _, ...rest } = acc;
    return rest;
  };
  const isEnabled = (accountId: string): boolean => accountState[accountId]?.enabled !== false;

  let publish: (m: FarmMessage) => void = () => {};
  let ephemeral: (type: string, data: unknown) => void = () => {};

  // Bosses sent home from the board: their stray events are dropped until the user types in that chat again.
  const dismissed = new Map<string, number>();
  const muted = (ev: AgentEvent): boolean => {
    const k = agentKey({ provider: ev.provider, accountId: ev.accountId, sessionId: ev.sessionId });
    if (!dismissed.has(k)) return false;
    if (!ev.agentId && ev.kind === 'prompt') { dismissed.delete(k); return false; }
    return true;
  };
  const applyEvent = (ev: AgentEvent, now: number) => {
    if (!store.appendEvent(ev).applied) return;
    const next = reduceAgent(store.getAgent(agentKey(ev)), ev, now);
    if (!next) return;
    publish(store.commitAgent(next));
    if (next.isBoss && ev.kind === 'session.end') {
      for (const a of store.snapshot().agents) {
        if (a.bossKey === next.key && !a.ended && !a.runId) publish(store.commitAgent({ ...a, ended: true, status: 'idle', statusSince: now }));
      }
    }
  };
  // Phantoms left by earlier versions (lone SubagentStop): no type, task, tool, tokens or run.
  for (const a of store.snapshot().agents) {
    if (!a.isBoss && !a.runId && !a.agentType && !a.task && !a.lastTool && !a.tokens.in && !a.tokens.out) store.removeAgent(a.key);
  }

  const onHook = (provider: string, accountId: string, body: unknown) => {
    if (provider !== 'claude') return;
    const now = Date.now();
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    for (const ev of mapClaudeHook(body, { accountId, now })) {
      if (muted(ev)) continue;
      if (typeof b.transcript_path === 'string') {
        const tp = b.transcript_path;
        transcripts.set(agentKey(ev), ev.agentId ? join(dirname(tp), ev.sessionId, 'subagents', `agent-${ev.agentId}.jsonl`) : tp);
      }
      applyEvent(ev, now);
    }
  };

  // ───── usage ─────
  let usageRunning: Promise<number> | null = null;
  const usage = (refresh = false): Promise<number> => {
    if (usageRunning) return usageRunning;
    usageRunning = (async () => {
      try {
        const extras = loadExtras(HOME);
        const expand = (c: string) => c.startsWith('~/') ? join(homedir(), c.slice(2)) : c;
        const clausonaP = fetchClausona({ refresh });
        const gptIds = new Set(extras.filter((x) => x.provider === 'gpt').map((x) => x.id));
        const [claudeAll, ...readings] = await Promise.all([
          clausonaP,
          ...extras.map(async (x): Promise<[string, LiveReading] | null> => {
            if (x.provider === 'agy' && x.command) return [x.id, { quota: agyQuota(await fetchAgyUsage(expand(x.command)), Date.now()) }];
            if (x.provider === 'gpt') {
              const home = x.codexHome ? expand(x.codexHome) : join(homedir(), '.codex');
              const guard = configMentionsMirai(home);       // Mirai isolation guard
              if (guard) flog('warn', 'usage.mirai-guard', `[usage] ${join(home, 'config.toml')} mentions Mirai — GPT account ${x.id} must not route to Mirai`, { accountId: x.id });
              // codex:<name> profiles are read by clausona (→ gpt:<name>, merged below); ~/.codex is not a clausona profile
              const cl = (await clausonaP).find((a) => a.id === x.id);
              const live = cl?.quota && cl.quota.state !== 'unknown' ? null : guard ? null : await fetchCodexLive(resolveCodexBin(x.command), home);
              const quota = cl?.quota && cl.quota.state !== 'unknown' ? cl.quota : live ?? fetchCodexUsage(home, Date.now());
              return [x.id, { quota, note: guard ? MIRAI_NOTE : undefined }];
            }
            if (x.provider === 'muse') return [x.id, museReading(await fetchMuseUsage(x.usageAction ?? ''), Date.now())];
            if (x.provider === 'mirai') { const r = miraiReading(await fetchMiraiUsage(join(homedir(), '.local/bin/mirai-usage')), Date.now()); return r ? [x.id, r] : null; }
            if (x.provider === 'cursor' && x.command) {
              const [plan, usage] = await Promise.all([fetchCursorPlan(expand(x.command)), fetchCursorUsage(join(homedir(), '.local/bin/cursor-usage'))]);
              const quota = cursorQuota(usage, Date.now());
              return plan || quota ? [x.id, { ...(plan ? { plan } : {}), ...(quota ? { quota, note: 'monthly · included usage' } : {}) }] : null;
            }
            return null;
          }),
        ]);
        const claude = claudeAll.filter((a) => !gptIds.has(a.id));   // registered GPT extras are rendered from extraRecords
        for (const r of readings) if (r) live.set(r[0], { ...live.get(r[0]), ...r[1] });
        if (claude.length) claudeDirs = new Map(claude.filter((a) => a.configDir).map((a) => [a.id, a.configDir as string]));
        const raw = [...claude, ...extraRecords(extras, Date.now(), metered, live)];
        raw.forEach(recordQuota);
        const accounts = raw.map(applyAccountState);
        for (const acc of accounts) publish(store.commitAccount(acc));
        return accounts.length;
      } finally { usageRunning = null; }
    })();
    return usageRunning;
  };
  const addMetered = (accountId: string, tokens: number) => {
    if (!tokens) return;
    if (today() !== meterDay) { meterDay = today(); metered.clear(); }
    const m = metered.get(accountId) ?? { tokens: 0, since: Date.now() };
    m.tokens += tokens; metered.set(accountId, m); saveMeter();
    const extra = extraRecords(loadExtras(HOME), Date.now(), metered, live).find((a) => a.id === accountId);
    if (extra) publish(store.commitAccount(applyAccountState(extra)));
  };

  const codexHomes = () => {
    const expand = (c: string) => c.startsWith('~/') ? join(homedir(), c.slice(2)) : c;
    const m = new Map<string, string>();
    for (const x of loadExtras(HOME)) {
      if (x.provider === 'gpt') m.set(x.id, x.codexHome ? expand(x.codexHome) : join(homedir(), '.codex'));
    }
    return m;
  };

  // ───── runs (farm run) → city ─────
  const runner = createRunner({
    home: homedir(),
    buildArgv: argvNoHooks,
    claudeDirs: () => claudeDirs,
    codexHomes,
    isEnabled,
    resolveSeat: (seat) => {
      try {
        return resolveSeats([seat])[0];
      } catch {
        return undefined;
      }
    },
    onSuspend: (run, sleptMs) => flog('info', 'run.suspend', `[run ${run.id}] the machine slept ${Math.round(sleptMs / 60_000)} min; stall clock restarted`, { runId: run.id, sleptMs }),
    onPhaseChange: (run, prev, next) => {
      const marks = phaseMarks.get(run.id) ?? []; marks.push([next, Date.now()]); phaseMarks.set(run.id, marks);
      if (phaseMarks.size > 2000) phaseMarks.delete(phaseMarks.keys().next().value as string);
      flog(next === 'stalled' ? 'warn' : 'info', 'run.phase', `[run ${run.id}] phase ${prev ?? 'init'} → ${next}${run.diagnosis ? ' · ' + run.diagnosis : ''}`,
        { runId: run.id, from: prev ?? null, to: next, diagnosis: run.diagnosis ?? null, provider: run.spec.provider, accountId: run.spec.accountId });
    },
  });
  const recorded = new Set<string>();
  const recordRun = (run: RunRecord) => {
    if (recorded.has(run.id)) return;
    recorded.add(run.id); if (recorded.size > 2000) recorded.delete(recorded.values().next().value as string);
    const marks = phaseMarks.get(run.id) ?? []; phaseMarks.delete(run.id);
    const unfinished = run.status === 'done' && looksUnfinished(run.finalText);
    if (unfinished && !run.spec.loop && !run.id.startsWith('mtg-') && run.spec.room !== 'moonshot' && run.spec.room !== 'watchtower') {
      unfinishedRuns.set(run.id, { runId: run.id, label: run.spec.label ?? run.id, brief: run.spec.brief ?? null, bossKey: run.spec.bossKey ?? null,
        provider: run.spec.provider, model: run.spec.model, endedAt: run.endedAt ?? Date.now(), cwd: run.spec.cwd });
      while (unfinishedRuns.size > 20) unfinishedRuns.delete(unfinishedRuns.keys().next().value as string);
    }
    const reported = captchaMarker(run.finalText);
    if (reported) captchas.raise(run.spec.owner ?? `run:${run.id}`, { url: reported, source: 'agent', runId: run.id });
    try { history.recordRun(run, marks, unfinished); } catch (err) { flog('error', 'history.error', `[history] could not save run ${run.id}: ${(err as Error).message}`); }
    const secs = Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000);
    flog(run.status === 'done' || run.status === 'cancelled' ? 'info' : 'warn', 'run.end',
      `[run ${run.id}] ${run.status} after ${secs}s · ${run.spec.provider}/${run.spec.model}${run.diagnosis || run.error ? ' · ' + (run.diagnosis || run.error || '').slice(0, 160) : ''}`,
      { runId: run.id, status: run.status, provider: run.spec.provider, model: run.spec.model, accountId: run.spec.accountId, label: run.spec.label ?? null,
        seconds: secs, attempts: run.attempts, retryOf: run.retryOf ?? null, diagnosis: run.diagnosis ?? null, error: run.error?.slice(0, 500) ?? null,
        tokensIn: run.tokens.in, tokensOut: run.tokens.out, unfinished, loopId: run.spec.loop?.id ?? null });
  };
  const meteredRuns = new Set<string>();   // each run's tokens are metered exactly once
  // finished runs that said they were not done: the board lists them under Waiting on you until dismissed
  const unfinishedRuns = new Map<string, { runId: string; label: string; brief: string | null; bossKey: string | null; provider: string; model: string; endedAt: number; cwd: string }>();

  // ───── captchas: hold the work that met one and ask the user to solve it ─────
  let browserShownForCaptcha = false;
  const notifyUser = (title: string, body: string) => {
    const child = spawn('gdbus', ['call', '--session', '--dest', 'org.freedesktop.Notifications', '--object-path', '/org/freedesktop/Notifications',
      '--method', 'org.freedesktop.Notifications.Notify', 'Agent Farm', '0', 'dialog-warning', title, body, '[]', '{"urgency": <byte 2>}', '0'], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  };
  const meetingCmd = (id: string, clientId: string, cmd: Parameters<typeof engine.command>[2]) => {
    try { return engine.command(id, clientId, cmd); } catch (err) { flog('warn', 'captcha', `[captcha] meeting ${id}: ${(err as Error).message}`, { meetingId: id }); return undefined; }
  };
  const captchas = createCaptchas({
    onHold: (c, owner, first) => {
      flog('warn', 'captcha', `[captcha ${c.id}] ${c.site} · ${owner} on hold until the user solves it`, { captchaId: c.id, site: c.site, owner, source: c.source });
      if (first) notifyUser('Agent Farm needs you: captcha', `${c.site} is showing a captcha. Open the farm board (Waiting on you) to solve it.`);
      const [kind, id] = owner.split(':');
      if (kind === 'mtg') meetingCmd(id, `captcha-${c.id}-hold`, { type: 'hold', reason: `captcha on ${c.site}: waiting for the user to solve it (farm captcha open ${c.id}, then farm captcha solved ${c.id})` });
      publish(store.commitFeed({ kind: 'captcha', text: `captcha on ${c.site} · ${owner} is on hold until you solve it` }));
    },
    onRelease: (c: Captcha) => {
      flog('info', 'captcha', `[captcha ${c.id}] ${c.state} · ${c.owners.join(', ')} carry on`, { captchaId: c.id, site: c.site, state: c.state, owners: c.owners });
      publish(store.commitFeed({ kind: 'captcha', text: `captcha on ${c.site} ${c.state} · ${c.owners.length} on hold carry on` }));
      for (const owner of c.owners) {
        const [kind, id] = owner.split(':');
        const m = kind === 'mtg' ? engine.get(id) : undefined;
        if (!m || m.state !== 'on_hold' || !m.holdReason?.startsWith('captcha')) continue;
        meetingCmd(id, `captcha-${c.id}-resume`, { type: 'resume' });
        meetingCmd(id, `captcha-${c.id}-note`, { type: 'say', from: 'host', text: c.state === 'solved'
          ? `The captcha on ${c.site} is solved: carry on where you stopped (the farm browser can reach it again).`
          : `The captcha on ${c.site} was not solved in time: carry on without that site.` });
      }
    },
  });
  const captchaAction = async (id: string, action: 'open' | 'solved'): Promise<{ ok: boolean; error?: string }> => {
    const c = captchas.get(id);
    if (!c || c.state !== 'open') return { ok: false, error: 'this captcha is no longer open' };
    try {
      if (action === 'open') {
        // the hidden browser cannot be shown in place: restart it visible (agent tabs reopen on their next call)
        await farmBrowser.restart('show');
        browserShownForCaptcha = true;
        await farmBrowser.openForUser(c.url);
        return { ok: true };
      }
      if (browserShownForCaptcha) { browserShownForCaptcha = false; await farmBrowser.restart('hide').catch((err) => flog('warn', 'captcha', `[captcha] could not hide the browser: ${(err as Error).message}`)); }
      captchas.solve(id);
      return { ok: true };
    } catch (err) { return { ok: false, error: (err as Error).message }; }
  };
  // the hold owner of a farm-browser tab: a meeting or Moonshot session as a whole, else the run (or its loop)
  const holdOwnerOfTab = (tabOwner: string): { owner: string; runId?: string } => {
    const run = runner.list().find((r) => r.status === 'running' && r.spec.browser?.owner === tabOwner);
    const [kind, id] = tabOwner.split(':');
    if (kind === 'mtg' || kind === 'idea') return { owner: `${kind}:${id}`, ...(run ? { runId: run.id } : {}) };
    return { owner: run?.spec.owner ?? tabOwner, ...(run ? { runId: run.id } : {}) };
  };
  const quotaUsed = (accountId: string): number | null => {
    const q = store.snapshot().accounts.find((a) => a.id === accountId)?.quota;
    const pcts = [q?.session, q?.weekly, ...(Array.isArray(q?.scoped) ? q.scoped : [])].map((w) => w?.usedPercent).filter((n): n is number => typeof n === 'number');
    return pcts.length ? Math.max(...pcts) : null;
  };
  const loopLogged = new Map<string, string>();
  const loopFlags = (l: { state: string; pauseRequested?: boolean; queued?: number }) => ({ paused: l.state === 'paused', pausing: !!l.pauseRequested && l.state !== 'paused', queued: l.queued ?? 0 });
  const loops = createLoops({
    runner, quotaUsed, refreshQuota: () => usage(true), metCaptcha: captchas.metBy, holdGate: captchas.gate,
    onChange: (loop, runId) => {
      const key = `${loop.state}|${loop.turn}|${loop.stopReason ?? ''}|${loop.pauseRequested ? 'p' : ''}|${loop.queued ?? 0}`;   // quota ticks every 2 min would flood the log
      if (loopLogged.get(loop.id) !== key) {
        loopLogged.set(loop.id, key);
        flog(loop.stopReason === 'error' ? 'warn' : 'info', loop.state === 'stopped' ? 'loop.stop' : 'loop', `[loop ${loop.id}] ${loopTask(loop)}`,
          { loopId: loop.id, state: loop.state, turn: loop.turn, maxTurns: loop.cond.maxTurns, stopReason: loop.stopReason ?? null, stopDetail: loop.stopDetail ?? null, quotaPct: loop.quotaPct ?? null, runIds: loop.runIds });
      }
      const prev = runId ? store.getAgent(runAgentKey(runId)) : undefined;
      if (prev) publish(store.commitAgent({ ...prev, task: loopTask(loop), lastEventAt: Date.now(), ...loopFlags(loop),
        ...(loop.state === 'stopped' ? { lastTool: { name: 'loop', summary: `■ ${loop.stopReason}${loop.stopDetail ? ' · ' + loop.stopDetail : ''}` } } : {}) }));
    },
  });
  // message / pause / resume for working agents; a plain run's paused and queued state is shown on its agent
  const runFlags = (runId: string) => {
    const f = agents.flagsOf(runId);
    return { ...f, ...(f.paused ? { ended: false, status: 'idle' as const } : {}) };
  };
  const agents = createAgents({
    runner, loops,
    onChange: (runId) => {
      const prev = store.getAgent(runAgentKey(runId));
      const inLoop = loops.forRun(runId);
      if (prev && !(inLoop && inLoop.state !== 'stopped')) publish(store.commitAgent({ ...prev, ...runFlags(runId), ...(!agents.flagsOf(runId).paused && prev.paused ? { ended: true } : {}) }));
    },
    onError: (runId, message) => flog('warn', 'agent.message', `[run ${runId}] queued message could not be delivered: ${message.slice(0, 160)}`, { runId }),
  });
  runner.onUpdate((run, u) => {
    if ((u.kind === 'result' || u.kind === 'error') && run.status !== 'running') recordRun(run);
    if (run.id.startsWith('mtg-') && run.spec.room !== 'lab') return;   // meeting chat turns live in the meeting room; testers show in the Testing Lab
    const now = Date.now();
    const next = runToAgent(store.getAgent(runAgentKey(run.id)), run, u, now);
    const loop = run.spec.loop ? loops.forRun(run.id) : undefined;
    if (next && loop) { next.task = loopTask(loop); Object.assign(next, loopFlags(loop)); }
    else if (next && !run.spec.loop) { const f = runFlags(run.id); if (f.paused || f.queued) Object.assign(next, f); }
    if (next && !run.spec.loop && u.kind === 'result' && looksUnfinished(run.finalText)) {
      next.lastTool = { name: 'loop', summary: 'stopped before finishing · re-run with --until to keep it going' };
      flog('info', 'run.unfinished', `[run ${run.id}] ended saying it is not complete; re-run with --until "<marker>" to keep it going in the same session`, { runId: run.id });
    }
    if (next) publish(store.commitAgent(next));
    // Meeting runs (testers included) are metered once, by the turn runner's onFinished.
    if ((u.kind === 'result' || u.kind === 'error') && run.status !== 'running' && !run.id.startsWith('mtg-') && !meteredRuns.has(run.id)) {
      meteredRuns.add(run.id);
      if (meteredRuns.size > 2000) meteredRuns.delete(meteredRuns.values().next().value as string);
      addMetered(run.spec.accountId, run.tokens.in + run.tokens.out);
    }
  });

  // ───── meetings ─────
  const textSandbox = join(HOME, 'sandbox-empty'); mkdirSync(textSandbox, { recursive: true });
  // ───── farm browser: one long-lived Brave for meeting and Moonshot agents, one tab per agent, closed when its work ends ─────
  const farmBrowser = createFarmBrowser({
    launcher: join(ROOT, 'skills', 'agent-farm', 'scripts', 'farm-brave.sh'),
    stateFile: join(HOME, 'browser', 'tabs.json'),
    onCaptcha: (tabOwner, url) => { const h = holdOwnerOfTab(tabOwner); captchas.raise(h.owner, { url, source: 'browser', ...(h.runId ? { runId: h.runId } : {}) }); },
    captchaOpen: (site) => !!captchas.siteOpen(site),
    isActive: (owner) => {
      const [kind, id] = owner.split(':');
      if (kind === 'mtg') { const st = engine.get(id)?.state; return !!st && st !== 'finalized' && st !== 'ended'; }
      if (kind === 'run') return runner.get(id)?.status === 'running';
      return true;   // Moonshot sessions close their own tabs; the idle limit covers the rest
    },
  });
  const web = createWebService({ browser: farmBrowser, home: HOME, mcpScript: join(ROOT, 'src', 'web', 'mcp.ts') });
  farmBrowser.sweepLeftovers().catch((err) => flog('warn', 'web', `[web] could not sweep old tabs: ${(err as Error).message}`));
  runner.onUpdate((run) => { if (run.status !== 'running' && run.spec.browser?.owner?.startsWith('run:')) void web.end(run.spec.browser.owner, false); });

  const turnRunner = createTurnRunner(runner, {
    claudeDirs: () => claudeDirs, codexHomes, textSandbox,
    browserFor: async (meetingId, seat, mode) => {
      const cfg = engine.get(meetingId)?.config;
      if (!cfg || cfg.browser === false) return undefined;
      const k = cfg.participants.findIndex((p) => p.id === seat.id);
      return web.grant(`mtg:${meetingId}:${seat.id}`, seat.provider, mode, k % 2 ? 'bing' : 'google');
    },
    beforeTools: async (cwd) => { const cfg = meetingCwds.get(cwd); if (cfg && cfg.testCwd !== cfg.cwd) await resetWorktree(cfg.cwd, cwd); },
    onFinished: (accountId, _provider, t) => addMetered(accountId, t.in + t.out),
  });
  const meetingCwds = new Map<string, MeetingConfig>();    // tester scratch dir → meeting config
  const engine = createMeetingEngine({ dbPath: join(HOME, 'meetings.db'), runner: turnRunner, prompts });
  for (const m of engine.list()) { const s = engine.get(m.id); if (s) meetingCwds.set(s.config.testCwd, s.config as MeetingConfig); }
  engine.on((ev) => {
    if (ev.type === 'seat') ephemeral('meeting.seat', { meetingId: ev.meetingId, seat: ev.seat });
    else if (ev.type === 'message') publish(store.commitMessage('meeting.message', { meetingId: ev.meetingId, message: ev.message }));
    else if (ev.type === 'state') {
      publish(store.commitMessage('meeting.state', ev));
      const snap = engine.get(ev.meetingId);
      if (ev.state === 'finalized' && snap?.plan) {
        const dir = join(snap.config.cwd, '.farm', 'meetings', snap.config.id);
        const file = join(dir, 'outcome.md');
        try {
          mkdirSync(dir, { recursive: true });
          const pages = pagesSection(web.pagesFor(`mtg:${snap.config.id}:`), (id) => snap.config.participants.find((p) => p.id === id)?.name ?? id);
          writeFileSync(file, renderOutcome(snap, new Date()) + (pages ? `\n${pages}` : ''), 'utf8');
          publish(store.commitFeed({ kind: 'meeting.finalized', text: `meeting ${snap.config.id} finalized · ${snap.config.outcome ?? 'plan'} v${snap.plan.version} saved to ${file}` }));
        } catch (err) {
          publish(store.commitFeed({ kind: 'meeting.finalized', text: `meeting ${snap.config.id} finalized (failed to write ${file}: ${(err as Error).message})` }));
        }
      }
      if (ev.state === 'finalized' || ev.state === 'ended') void web.end(`mtg:${ev.meetingId}:`);
      if ((ev.state === 'finalized' || ev.state === 'ended') && snap && snap.config.testCwd !== snap.config.cwd) {
        meetingCwds.delete(snap.config.testCwd);
        removeWorktree(snap.config.cwd, snap.config.testCwd).catch((err) => flog('warn', 'meeting.worktree', `[meeting ${snap.config.id}] worktree cleanup failed: ${(err as Error).message}`, { meetingId: snap.config.id }));
      }
    }
    else if (ev.type === 'digest') publish(store.commitMessage('meeting.digest', { meetingId: ev.meetingId, digest: ev.digest }));
  });

  const setAccountEnabled = async (id: string, enabled: boolean): Promise<AccountRecord | null> => {
    const existing = store.snapshot().accounts.find((a) => a.id === id)
      ?? extraRecords(loadExtras(HOME), Date.now(), metered, live).find((a) => a.id === id);
    if (!existing) return null;
    accountState[id] = { enabled };
    saveAccountState(HOME, accountState);
    const updated = applyAccountState(existing);
    publish(store.commitAccount(updated));
    return updated;
  };

  const api = createApi({
    runner, engine, claudeDirs: () => claudeDirs, codexHomes, refreshUsage: (r) => usage(r), defaultCwd: process.cwd(),
    isEnabled, setAccountEnabled, loops, agents, history, ideasDir: join(HOME, 'ideas'),
    web, webTabs: () => farmBrowser.list(),
    captchas, captchaAction,
    needs: () => ({ unfinished: [...unfinishedRuns.values()].filter((u) => Date.now() - u.endedAt < 24 * 3600_000).reverse() }),
    dismissNeed: (runId) => unfinishedRuns.delete(runId),
    watchDir: join(HOME, 'watch'),
    gh: (args) => new Promise((res) => {
      execFile('gh', args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' } },
        (err, stdout, stderr) => res({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) }));
    }),
    dismissBoss: (key) => {
      if (!store.getAgent(key)?.isBoss) return null;
      let removed = 0;
      for (const a of store.snapshot().agents) {
        if (a.key !== key && (a.bossKey !== key || (a.runId && runner.get(a.runId)?.status === 'running'))) continue;
        const msg = store.removeAgent(a.key);
        if (msg) { publish(msg); removed++; }
        transcripts.delete(a.key);
      }
      dismissed.set(key, Date.now());
      flog('info', 'boss.dismiss', `[board] boss ${key} sent home (${removed} record(s) removed)`, { key, removed });
      return removed;
    },
    bossKeyFor: (sid) => store.snapshot().agents.filter((a) => a.isBoss && a.sessionId === sid)
      .sort((x, y) => (y.lastEventAt ?? 0) - (x.lastEventAt ?? 0))[0]?.key,
    openUrl: (url) => {
      const child = spawn(existsSync('/usr/bin/code') ? '/usr/bin/code' : 'code', ['--open-url', url], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => flog('warn', 'open-chat', `[open-chat] could not run code --open-url: ${err.message}`));
      child.unref();
      flog('info', 'open-chat', `[open-chat] ${url}`);
    },
    onMeetingCreated: (cfg) => {
      meetingCwds.set(cfg.testCwd, cfg);
      publish(store.commitMessage('meeting.created', { meetingId: cfg.id, title: cfg.title, participants: cfg.participants, testers: cfg.testers }));
    },
  });

  const server = await startServer({ store, port: PORT, host: '127.0.0.1', uiDir: join(ROOT, 'ui'), onHook, api });
  publish = (m) => server.broadcaster.publish(m);
  ephemeral = (t, d) => server.broadcaster.publishEphemeral(t, d);

  // ───── chat titles: bosses show the session's Claude Code title (ai-title / user rename) ─────
  const titles = () => {
    for (const [key, path] of transcripts) {
      const rec = store.getAgent(key);
      if (!rec || !rec.isBoss || rec.ended || !existsSync(path)) continue;
      const t = readChatTitle(path);
      if (!t || (rec as AgentRecord & { title?: string }).title === t) continue;
      publish(store.commitAgent({ ...rec, title: t } as AgentRecord));
    }
  };
  // ───── timers ─────
  const tail = () => {
    const now = Date.now();
    for (const [key, path] of transcripts) {
      const rec = store.getAgent(key);
      if (!rec || now - rec.lastEventAt > 30 * 60_000) { if (!rec || rec.ended) transcripts.delete(key); continue; }
      if (!existsSync(path)) continue;
      const d = tailer.poll(path, key);
      if (d.records.length === 0) {
        d.commit();
        continue;
      }
      const msgs: FarmMessage[] = [];
      store.transaction(() => {
        for (const r of d.records) {
          const ev: AgentEvent = {
            id: r.eventId,
            ts: now,
            source: 'tail',
            provider: rec.provider,
            accountId: rec.accountId,
            sessionId: rec.sessionId,
            ...(rec.agentId ? { agentId: rec.agentId } : {}),
            kind: 'usage',
            tokens: r.tokens,
            ...(r.model ? { model: r.model } : {}),
          };
          if (!store.appendEvent(ev).applied) continue;
          const next = reduceAgent(store.getAgent(agentKey(ev)), ev, now);
          if (next) msgs.push(store.commitAgent(next));
        }
        store.setCheckpoint(path, d.checkpoint);
      });
      for (const m of msgs) publish(m);
      d.commit();
    }
  };
  const decay = () => {
    const now = Date.now();
    for (const [k, at] of dismissed) if (now - at > 12 * 60 * 60_000) dismissed.delete(k);
    for (const rec of store.snapshot().agents as AgentRecord[]) {
      if (rec.runId && runner.get(rec.runId)?.status === 'running') continue;
      const age = now - rec.lastEventAt;
      if (
        (rec.ended && age > 15 * 60_000) ||
        (!rec.isBoss && rec.status === 'idle' && age > 6 * 60 * 60_000) ||
        (rec.isBoss && age > 12 * 60 * 60_000)
      ) {
        const msg = store.removeAgent(rec.key);
        if (msg) publish(msg);
        transcripts.delete(rec.key);
        continue;
      }
      if (rec.ended && rec.status === 'idle') continue;
      const next = decayAgent(rec, now);
      if (next) publish(store.commitAgent(next));
    }
  };
  const timers = [
    setInterval(tail, TAIL_EVERY), setInterval(titles, 15_000), setInterval(decay, DECAY_EVERY),
    setInterval(() => usage(), USAGE_EVERY), setInterval(() => store.prune(Date.now()), PRUNE_EVERY),
    setInterval(() => { farmBrowser.janitor().catch(() => {}); }, 60_000),
    setInterval(() => captchas.janitor(), 60_000),
  ];
  usage();
  flog('info', 'farmd.start', `farmd listening on http://localhost:${server.port}  (db: ${join(HOME, 'farm.db')})`, { port: server.port, pid: process.pid });

  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    flog('info', 'farmd.stop', 'farmd stopping', { pid: process.pid });
    timers.forEach(clearInterval);
    await engine.shutdown().catch(() => {});
    await runner.shutdown().catch(() => {});
    await server.close(); store.close(); history.close(); process.exit(0);
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  const crash = (kind: string) => (err: unknown) => {
    flog('error', 'farmd.crash', `farmd ${kind}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  };
  process.on('uncaughtException', crash('uncaught exception')); process.on('unhandledRejection', crash('unhandled rejection'));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
