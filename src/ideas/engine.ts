// Moonshot: an idea session. Everyone searches alone through a lens (scout), ideas are collided between people,
// everyone champions a different wild card, and one writer makes the shortlist. Wild cards skip any vote.
// Sessions are saved as JSON in <dir>/<id>.json; the document goes to <cwd>/.farm/ideas/<id>/outcome.md.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { BROWSER_NOTE, browserCapable } from '../web/service.ts';
import { join } from 'node:path';
import type { RunRecord, RunSpec } from '../core/contracts-s2.ts';
import { flog } from '../logging/farm-log.ts';
import { renderIdeaOutcome } from './outcome.ts';
import { assignWildCards, parseBlocked, parseChampion, parseIdeas, parseNotPicked, parseSparks, sourceOverlap, type Idea, type Spark } from './parse.ts';
import { championPrompt, collidePrompt, LENSES, scoutPrompt, shortlistPrompt } from './prompts.ts';

export interface IdeaSeat { id: string; name: string; alias?: string; provider: string; model: string; accountId: string; effort?: string }
export interface IdeaConfig {
  id: string; title: string; problem: string; seats: IdeaSeat[]; writer: IdeaSeat; places: string[];
  web: boolean; collideRounds: number; cwd: string; bossKey?: string;
  browser?: boolean;   // agents get the shared farm browser too (default: on when web is on)
}
export type IdeaState = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
export interface IdeaRun { id: string; seat: string; phase: string; status: string }
export interface IdeaSession {
  config: IdeaConfig; state: IdeaState; phase: string; startedAt: number; endedAt?: number; lensShift: number;
  ideas: Idea[]; sparks: Spark[]; blocked: Record<string, string[]>; sources: Record<string, string[]>;
  overlap: number | null; widened: boolean; wildCards: { seat: string; n: number; text: string }[];
  bets: { seat: string; text: string }[]; notPicked: Record<number, string>; shortlist: string;
  runs: IdeaRun[]; warning?: string; error?: string; outcomePath?: string; outcome?: string;
  browsed?: Record<string, { url: string; title: string }[]>;   // pages each seat opened in the farm browser
}

export interface IdeaDeps {
  dir: string;
  startRun: (body: Record<string, unknown>) => Promise<RunRecord>;
  waitRun: (id: string) => Promise<RunRecord>;
  endBrowser?: (ownerPrefix: string) => void;   // revoke the session's browser access and close its tabs
  browserPages?: (ownerPrefix: string) => Record<string, { url: string; title: string }[]>;
  cancelRun: (id: string) => boolean;
  metCaptcha?: (runId: string) => boolean;                                   // the run met a captcha
  holdGate?: (owner: string, stillWanted: () => boolean) => Promise<void>;   // resolves once the user has solved it
  now?: () => number;
  random?: () => number;
}

const SCOUT_MS = 900_000, COLLIDE_MS = 600_000, CHAMPION_MS = 600_000, WRITER_MS = 900_000;
const OVERLAP_WIDEN = 0.4;
const MIN_REPLY = 40;

export function createIdeaEngine(d: IdeaDeps) {
  const now = d.now ?? Date.now, rnd = d.random ?? Math.random;
  const sessions = new Map<string, IdeaSession>();
  mkdirSync(d.dir, { recursive: true });
  for (const f of readdirSync(d.dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const s = JSON.parse(readFileSync(join(d.dir, f), 'utf8')) as IdeaSession;
      if (s.state === 'running') { s.state = 'interrupted'; s.endedAt = s.endedAt ?? now(); s.error = 'farmd restarted while the session was running'; }
      sessions.set(s.config.id, s);
    } catch { /* unreadable session file is skipped */ }
  }

  const save = (s: IdeaSession) => {
    const p = join(d.dir, `${s.config.id}.json`);
    try { writeFileSync(`${p}.tmp`, JSON.stringify(s)); renameSync(`${p}.tmp`, p); }
    catch (err) { flog('warn', 'idea', `[idea ${s.config.id}] could not save: ${String(err)}`, { ideaId: s.config.id }); }
  };
  const shuffle = <T>(a: T[]) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  const pickOthers = (pool: Idea[], seat: string, n: number, not: Idea[] = []) => {
    const others = pool.filter((i) => i.seat !== seat && !not.includes(i));
    return shuffle(others.length >= n ? others : pool.filter((i) => !not.includes(i))).slice(0, n);
  };
  const lens = (s: IdeaSession, k: number) => LENSES[(k + s.lensShift) % LENSES.length];
  const live = (s: IdeaSession) => s.state === 'running';

  const PHASE_BRIEF: Record<string, string> = {
    scout: 'Search for sparks and first ideas on', collide: 'Build two new ideas from two others on',
    champion: 'Pick the best bets and wild cards for', shortlist: 'Write the shortlist for',
  };
  // a seat whose run met a captcha waits for the user to solve it, then runs that step again (once)
  async function runSeat(s: IdeaSession, seat: IdeaSeat, phase: string, prompt: string, mode: RunSpec['mode'], timeoutMs: number): Promise<string | null> {
    const owner = `idea:${s.config.id}`;
    for (let attempt = 0; ; attempt++) {
      await d.holdGate?.(owner, () => live(s));
      const r = await runSeatOnce(s, seat, phase, prompt, mode, timeoutMs);
      if (!r.runId || attempt >= 1 || !d.metCaptcha?.(r.runId) || !live(s)) return r.text;
    }
  }

  async function runSeatOnce(s: IdeaSession, seat: IdeaSeat, phase: string, prompt: string, mode: RunSpec['mode'], timeoutMs: number): Promise<{ text: string | null; runId?: string }> {
    if (!live(s)) return { text: null };
    const c = s.config;
    const work = join(d.dir, c.id, 'work', seat.id);
    mkdirSync(work, { recursive: true });
    // each seat keeps one browser tab for the whole session; seats alternate Google and Bing
    const browse = (c.browser ?? c.web) && browserCapable(seat.provider, mode);
    const k = c.seats.findIndex((x) => x.id === seat.id);
    const body: Record<string, unknown> = {
      ...(seat.alias ? { seat: seat.alias } : { provider: seat.provider, model: seat.model, accountId: seat.accountId }),
      ...(seat.effort ? { effort: seat.effort } : {}),
      ...(browse ? { browser: { owner: `idea:${c.id}:${seat.id}`, engine: k % 2 ? 'bing' : 'google' } } : {}),
      prompt: browse ? `${BROWSER_NOTE}\n\n${prompt}` : prompt, mode, cwd: work, room: 'moonshot', timeoutMs, label: `🚀 ${c.title.slice(0, 40)} · ${phase}`, brief: `${PHASE_BRIEF[phase.split(' ')[0]] ?? 'Work on'} “${c.title.slice(0, 80)}”`,
      ...(c.bossKey ? { bossKey: c.bossKey } : {}), owner: `idea:${c.id}`,
    };
    let rec: RunRecord;
    try { rec = await d.startRun(body); }
    catch (err) { s.runs.push({ id: '-', seat: seat.id, phase, status: `not started: ${String(err instanceof Error ? err.message : err).slice(0, 200)}` }); save(s); return { text: null }; }
    const entry: IdeaRun = { id: rec.id, seat: seat.id, phase, status: 'running' };
    s.runs.push(entry); save(s);
    for (let hops = 0; ; hops++) {
      rec = await d.waitRun(rec.id);
      if (!rec.retriedAs || hops >= 3) break;
      entry.id = rec.retriedAs; save(s);
      rec = { ...rec, id: rec.retriedAs };
    }
    entry.status = rec.status;
    save(s);
    const text = rec.finalText ?? '';
    return { text: rec.status === 'done' && text.trim().length > MIN_REPLY ? text : null, runId: rec.id };
  }

  function addIdeas(s: IdeaSession, seat: string, round: string, text: string) {
    for (const i of parseIdeas(text)) s.ideas.push({ n: s.ideas.length + 1, seat, round, ...i });
  }

  async function pipeline(s: IdeaSession) {
    const c = s.config;
    // 1. scout: alone, own search, own lens
    s.phase = 'scout'; save(s);
    const scouts = await Promise.all(c.seats.map((seat, k) =>
      runSeat(s, seat, 'scout', scoutPrompt(c.problem, lens(s, k), c.web, c.places), c.web ? 'research' : 'text', SCOUT_MS)));
    c.seats.forEach((seat, k) => {
      const t = scouts[k];
      if (!t) return;
      s.sparks.push(...parseSparks(t, seat.id));
      const blocked = parseBlocked(t);
      if (blocked.length) s.blocked[seat.id] = blocked;
      addIdeas(s, seat.id, 'scout', t);
    });
    if (!live(s)) return;
    if (s.ideas.length < 3) throw new Error(`only ${s.ideas.length} ideas came back from the scout round`);
    const ov = sourceOverlap(s.sparks);
    s.sources = ov.bySeat; s.overlap = ov.overlap;
    s.widened = c.web && ov.overlap != null && ov.overlap >= OVERLAP_WIDEN && ov.shared.length > 0;
    save(s);
    // 2. collide: build on two ideas from other people, never judge
    let prev: Idea[] = s.ideas.slice();
    const scoutPool = prev;
    for (let r = 1; r <= c.collideRounds && live(s); r++) {
      s.phase = `collide ${r}`; save(s);
      const widen = r === 1 && s.widened ? ov.shared : undefined;
      const replies = await Promise.all(c.seats.map((seat, k) => {
        const [a] = pickOthers(r === 1 ? scoutPool : prev, seat.id, 1);
        const [b] = pickOthers(scoutPool, seat.id, 1, [a]);
        if (!a || !b) return Promise.resolve(null);
        return runSeat(s, seat, `collide ${r}`, collidePrompt(c.problem, lens(s, k), r, a, b, widen), widen ? 'research' : 'text', COLLIDE_MS);
      }));
      const before = s.ideas.length;
      c.seats.forEach((seat, k) => { if (replies[k]) addIdeas(s, seat.id, `collide ${r}`, replies[k]!); });
      prev = s.ideas.slice(before);
      if (!prev.length) prev = s.ideas.slice();
    }
    if (!live(s)) return;
    // 3. champion: best bets + ranked wild cards; every seat ends up with a different wild card
    s.phase = 'champion'; save(s);
    const champs = await Promise.all(c.seats.map((seat) => runSeat(s, seat, 'champion', championPrompt(c.problem, s.ideas), 'text', CHAMPION_MS)));
    const parsed = c.seats.flatMap((seat, k) => (champs[k] ? [parseChampion(champs[k]!, seat.id)] : []));
    s.bets = parsed.filter((p) => p.bets).map((p) => ({ seat: p.seat, text: p.bets }));
    s.wildCards = assignWildCards(parsed, new Set(s.ideas.map((i) => i.n)), shuffle(c.seats.map((x) => x.id)));
    save(s);
    if (!live(s)) return;
    // 4. shortlist: one writer keeps the sources; wild cards are already protected
    s.phase = 'shortlist'; save(s);
    const bets = s.bets.map((b) => b.text).join('\n');
    const text = await runSeat(s, c.writer, 'shortlist', shortlistPrompt(c.problem, s.ideas, s.sparks, s.wildCards.map((w) => w.n), bets, c.web), c.web ? 'research' : 'text', WRITER_MS);
    if (text) { s.shortlist = text; s.notPicked = Object.fromEntries(parseNotPicked(text)); }
    else s.warning = 'the writer did not return a shortlist';
  }

  // keep the list of pages each agent read (the farm records them, so it holds even when an agent lists no sources), then close the tabs
  function closeBrowser(s: IdeaSession) {
    const pages = d.browserPages?.(`idea:${s.config.id}:`) ?? {};
    for (const [seat, list] of Object.entries(pages)) {
      const have = (s.browsed ??= {})[seat] ??= [];
      for (const p of list) if (!have.some((x) => x.url === p.url)) have.push(p);
    }
    d.endBrowser?.(`idea:${s.config.id}:`);
  }

  function finish(s: IdeaSession, state: IdeaState, error?: string) {
    if (s.state === 'cancelled' && state !== 'cancelled') state = 'cancelled';
    s.state = state; s.phase = 'done'; s.endedAt = now();
    if (error) s.error = error;
    closeBrowser(s);
    if (s.ideas.length) {
      try {
        s.outcome = renderIdeaOutcome(s);
        const dir = join(s.config.cwd, '.farm', 'ideas', s.config.id);
        mkdirSync(dir, { recursive: true });
        s.outcomePath = join(dir, 'outcome.md');
        writeFileSync(s.outcomePath, s.outcome);
      } catch (err) { s.warning = `${s.warning ? s.warning + '; ' : ''}could not write the document: ${String(err)}`; }
    }
    save(s);
    flog(state === 'done' ? 'info' : 'warn', 'idea', `[idea ${s.config.id}] ${state}: ${s.ideas.length} ideas, ${s.wildCards.length} wild cards`,
      { ideaId: s.config.id, state, ideas: s.ideas.length, wildCards: s.wildCards.length, overlap: s.overlap, error: error ?? null });
  }

  return {
    start(config: IdeaConfig): IdeaSession {
      const s: IdeaSession = {
        config, state: 'running', phase: 'starting', startedAt: now(), lensShift: Math.floor(rnd() * LENSES.length),
        ideas: [], sparks: [], blocked: {}, sources: {}, overlap: null, widened: false, wildCards: [], bets: [],
        notPicked: {}, shortlist: '', runs: [],
      };
      sessions.set(config.id, s); save(s);
      flog('info', 'idea', `[idea ${config.id}] started with ${config.seats.length} seats`, { ideaId: config.id, seats: config.seats.map((x) => x.id), web: config.web });
      void pipeline(s).then(() => finish(s, 'done'), (err) => finish(s, 'failed', String(err instanceof Error ? err.message : err)));
      return s;
    },
    get: (id: string) => sessions.get(id),
    list: () => [...sessions.values()].sort((a, b) => b.startedAt - a.startedAt),
    active: () => [...sessions.values()].filter((s) => s.state === 'running').length,
    cancel(id: string): boolean {
      const s = sessions.get(id);
      if (!s || s.state !== 'running') return false;
      s.state = 'cancelled';
      closeBrowser(s);
      for (const r of s.runs) if (r.status === 'running' && r.id !== '-') d.cancelRun(r.id);
      save(s);
      return true;
    },
  };
}

export type IdeaEngine = ReturnType<typeof createIdeaEngine>;

/** Summary row for lists and the board: no prompts, no full texts. */
export function ideaSummary(s: IdeaSession) {
  const c = s.config;
  return {
    id: c.id, title: c.title, state: s.state, phase: s.phase, startedAt: s.startedAt, endedAt: s.endedAt ?? null,
    seats: c.seats.map((x) => ({ id: x.id, name: x.name, accountId: x.accountId })), web: c.web, collideRounds: c.collideRounds,
    ideas: s.ideas.length, byRound: s.ideas.reduce<Record<string, number>>((m, i) => ((m[i.round] = (m[i.round] ?? 0) + 1), m), {}),
    wildCards: s.wildCards.length, overlap: s.overlap, widened: s.widened,
    runsActive: s.runs.filter((r) => r.status === 'running').length, outcomePath: s.outcomePath ?? null,
    error: s.error ?? null, warning: s.warning ?? null,
  };
}
