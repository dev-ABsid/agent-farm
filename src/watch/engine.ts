// Watchtower watcher engine: polls GitHub read-only, tracks cards, and wakes short text-only agent runs.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunRecord } from '../core/contracts-s2.ts';
import { flog, localDay } from '../logging/farm-log.ts';
import { SEAT_ALIASES } from '../runs/seats.ts';
import { assertReadOnly, cardFromNotification, parseApiInclude, requesterFrom, type GhNotification, type GhResult } from './github.ts';
import { parseWakeReply, wakePrompt } from './prompt.ts';
import { parseSlackCheck, slackCheckPrompt, slackGapMs, slackGroup, slackKind, slackWakePrompt, SLACK_CHECK_TOOLS, SLACK_WAKE_TOOLS } from './slack.ts';

export type CardKind = 'mention' | 'review' | 'assign' | 'ci' | 'stale' | 'dm' | 'thread';
type WatcherId = 'github' | 'stale' | 'slack' | 'janitor';
export type CardState = 'new' | 'reading' | 'ready' | 'failed' | 'dismissed' | 'sent';

export interface CardAgent {
  runId: string;        // farm run id, e.g. "watch-1a2b3c4d"
  seat: string;         // seat alias used, e.g. "sonnet-ir"
  name: string;         // display name, e.g. "Sonnet 5.5 · IR"
  accountId: string;    // e.g. "claude:ir"
  startedAt: number;    // ms epoch
  endedAt?: number;
  status: string;       // run status: "running" | "done" | "failed" | "timeout" | "cancelled" | "not started"
  tokens?: number;      // tokens.in + tokens.out when the run ended
}

export interface WatchCard {
  id: string;           // see "Card ids" below
  watcher: 'github' | 'slack';
  kind: CardKind;
  repo: string;         // "owner/name"; for Slack the channel ("#peer-reviews", "DM", "Group DM")
  number: number | null;// PR or issue number, null for CI cards
  title: string;        // PR/issue/CI title, ≤ 200 chars
  url: string;          // https://github.com/... page to open (comment URL when known)
  from: string | null;  // GitHub login that triggered it, null when unknown
  reason: string;       // short human line: "mentioned you", "requested your review", "assigned you",
                        //   "CI failed", "no activity for 2 days"
  at?: number;          // ms epoch when it really happened: the Slack message, the GitHub comment or notification
  createdAt: number;    // ms epoch when the card was made
  updatedAt: number;    // ms epoch of the last change to this card
  state: CardState;
  autoWake: boolean;    // true when the script woke (or will wake) the agent itself
  agent?: CardAgent;    // present once an agent was started for this card
  summary?: string;     // agent's summary, ≤ 600 chars
  draft?: string;       // agent's draft reply, ≤ 1500 chars ("" when the agent says no reply is needed)
  sentTo?: string;      // boss key, when the user sent it to a boss
  readAt?: number;      // ms epoch when the user marked it read; cleared when an agent's result arrives
}

export interface WatcherStatus {
  id: WatcherId;
  name: string;         // "GitHub", "Stale PRs", "Janitor"
  icon: string;         // "🐙", "⏳", "🧹"
  intervalMs: number;
  lastRunAt: number | null;
  lastOkAt: number | null;
  nextRunAt: number | null;
  lastError: string | null;   // one line, ≤ 200 chars, never contains tokens or message text
  health: 'ok' | 'late' | 'broken' | 'off';
  checks: number;       // successful checks since farmd started
  found: number;        // cards made since farmd started
}

export interface WatchSummary {
  enabled: boolean;
  login: string | null;       // GitHub login (from `gh api user`), null until known
  watchers: WatcherStatus[];  // always in the order github, stale, slack, janitor
  cards: WatchCard[];         // newest first; excludes dismissed cards; includes 'sent' cards for 24 h
  wakesToday: number;         // automatic + manual agent runs started since local midnight
  wakeCap: number;            // default 20
  agentSeat: { alias: string; effort: string; name: string; accountId: string };   // default sonnet-ir, low
  attention: number;          // unread cards that changed since the user last opened the Watchtower (the switch badge)
  unread: number;             // cards the user has not marked read
  seenAt: number;             // when the user last opened the Watchtower (the farm's courier brings what changed since)
}

export interface WatchDeps {
  dir: string;
  gh: (args: string[]) => Promise<GhResult>;
  startRun: (body: Record<string, unknown>) => Promise<RunRecord>;
  waitRun: (id: string) => Promise<RunRecord>;
  now?: () => number;
}

interface WatchConfig {
  enabled: boolean;
  githubEveryMs: number;
  staleEveryMs: number;
  staleAfterHours: number;
  wakeCap: number;
  agentSeat: { alias: string; effort: string };
  autoWake: CardKind[];
  slackEnabled: boolean;
  slackSeat: string;                                // the check run: needs a Claude profile with the claude.ai Slack connector
  slackWakeSeat: { alias: string; effort: string }; // wakes for Slack cards (same profile requirement)
}

interface WatcherPersist {
  lastRunAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
}

type InternalCard = WatchCard & { commentApi?: string; fromTried?: boolean; slackGroup?: string; slackChannel?: string; slackThreadTs?: string | null };

interface WatchState {
  cards: InternalCard[];
  seen: string[];
  muted: string[];
  lastModified: string | null;
  pollIntervalMs: number;
  baselineDone: boolean;
  wakes: { day: string; count: number };
  login: string | null;
  seenAt: number;             // when the user last opened the Watchtower: clears the switch badge, not the cards
  watchers: Record<WatcherId, WatcherPersist>;
  slackMe: string | null;     // the user's Slack id, learned from the first check
  slackNextAt: number | null; // random gap: 10–15 min in the Pakistan day, 15–20 min at night
  slackBaselineDone: boolean;
}

interface SearchPr {
  number: number;
  title: string;
  repository: { nameWithOwner: string };
  url: string;
  updatedAt: string;
}

const VALID_KINDS = new Set<CardKind>(['mention', 'review', 'assign', 'ci', 'stale', 'dm', 'thread']);
const KIND_LABEL: Record<CardKind, string> = {
  mention: 'mention',
  review: 'review',
  assign: 'assigned',
  ci: 'CI',
  stale: 'stale PR',
  dm: 'DM',
  thread: 'thread',
};
const SLACK_LATE_MS = 20 * 60_000;
const SLACK_REASON: Record<string, string> = { mention: 'mentioned you', dm: 'sent you a DM', thread: 'replied in a thread you are in' };

const TICK_MS = 30_000;
const JANITOR_MS = 600_000;
const AUTH_CHECK_MS = 3_600_000;
const TICK_STALL_MS = 300_000;
const DAY_MS = 86_400_000;
const MAX_CARDS = 200;
const MAX_SEEN = 2000;

const defaultConfig = (): WatchConfig => ({
  enabled: true,
  githubEveryMs: 300_000,
  staleEveryMs: 3_600_000,
  staleAfterHours: 48,
  wakeCap: 20,
  agentSeat: { alias: 'sonnet-ir', effort: 'low' },
  autoWake: ['mention', 'review', 'dm'],
  slackEnabled: true,
  slackSeat: 'haiku',
  slackWakeSeat: { alias: 'sonnet', effort: 'low' },
});

const defaultState = (day: string): WatchState => ({
  cards: [],
  seen: [],
  muted: [],
  lastModified: null,
  pollIntervalMs: 0,
  baselineDone: false,
  wakes: { day, count: 0 },
  login: null,
  seenAt: 0,
  watchers: {
    github: { lastRunAt: null, lastOkAt: null, lastError: null },
    stale: { lastRunAt: null, lastOkAt: null, lastError: null },
    slack: { lastRunAt: null, lastOkAt: null, lastError: null },
    janitor: { lastRunAt: null, lastOkAt: null, lastError: null },
  },
  slackMe: null,
  slackNextAt: null,
  slackBaselineDone: false,
});

function maskError(stderr: string, fallback: string): string {
  const firstLine = (stderr || fallback).split(/\r?\n/)[0] || fallback;
  return firstLine.replace(/gh[pousr]_[A-Za-z0-9]+/g, '***').slice(0, 200);
}

function httpError(msg: string, status: number): Error & { status: number } {
  return Object.assign(new Error(msg), { status });
}

function publicCard(c: InternalCard): WatchCard {
  const { commentApi: _commentApi, fromTried: _fromTried, ...pub } = c;
  return pub;
}

function loadConfigFile(path: string): WatchConfig {
  const cfg = defaultConfig();
  if (!existsSync(path)) return cfg;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return cfg;
    if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;
    if (typeof raw.githubEveryMs === 'number' && Number.isFinite(raw.githubEveryMs) && raw.githubEveryMs > 0) cfg.githubEveryMs = raw.githubEveryMs;
    if (typeof raw.staleEveryMs === 'number' && Number.isFinite(raw.staleEveryMs) && raw.staleEveryMs > 0) cfg.staleEveryMs = raw.staleEveryMs;
    if (typeof raw.staleAfterHours === 'number' && Number.isFinite(raw.staleAfterHours) && raw.staleAfterHours >= 0) cfg.staleAfterHours = raw.staleAfterHours;
    if (typeof raw.wakeCap === 'number' && Number.isFinite(raw.wakeCap) && raw.wakeCap >= 0) cfg.wakeCap = raw.wakeCap;
    if (raw.agentSeat && typeof raw.agentSeat === 'object' && !Array.isArray(raw.agentSeat)) {
      const seat = raw.agentSeat as Record<string, unknown>;
      if (typeof seat.alias === 'string' && seat.alias) cfg.agentSeat.alias = seat.alias;
      if (typeof seat.effort === 'string' && seat.effort) cfg.agentSeat.effort = seat.effort;
    }
    if (typeof raw.slackEnabled === 'boolean') cfg.slackEnabled = raw.slackEnabled;
    if (typeof raw.slackSeat === 'string' && raw.slackSeat) cfg.slackSeat = raw.slackSeat;
    if (raw.slackWakeSeat && typeof raw.slackWakeSeat === 'object' && !Array.isArray(raw.slackWakeSeat)) {
      const seat = raw.slackWakeSeat as Record<string, unknown>;
      if (typeof seat.alias === 'string' && seat.alias) cfg.slackWakeSeat.alias = seat.alias;
      if (typeof seat.effort === 'string' && seat.effort) cfg.slackWakeSeat.effort = seat.effort;
    }
    if (Array.isArray(raw.autoWake)) {
      cfg.autoWake = raw.autoWake.filter((k): k is CardKind => typeof k === 'string' && VALID_KINDS.has(k as CardKind));
    }
  } catch { /* malformed config falls back to defaults */ }
  return cfg;
}

export function createWatchEngine(d: WatchDeps) {
  const now = d.now ?? Date.now;
  const configPath = join(d.dir, 'config.json');
  const statePath = join(d.dir, 'state.json');
  const workDir = join(d.dir, 'work');

  mkdirSync(d.dir, { recursive: true });

  // Comment bodies stay strictly in memory so patient data never lands in state.json or logs.
  const commentMem = new Map<string, string>();
  const slackMem = new Map<string, string[]>();   // Slack message texts per card, newest last: memory only
  const checks = { github: 0, stale: 0, slack: 0, janitor: 0 };
  const found = { github: 0, stale: 0, slack: 0, janitor: 0 };

  let cfg: WatchConfig = loadConfigFile(configPath);
  let state: WatchState = defaultState(localDay(now()));
  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;
  let startedAt: number | null = null;
  let lastTickAt: number | null = null;
  let lastAuthAt = 0;
  // Checks run one at a time (timer ticks and "Check now" clicks share this chain), so a card is never made twice.
  let chain: Promise<void> = Promise.resolve();
  const serial = (fn: () => Promise<void>): Promise<void> => (chain = chain.then(fn, fn));

  function pruneState(t: number): void {
    state.cards = state.cards.filter((c) => {
      if (c.state === 'dismissed') return false;
      if (c.state === 'sent' && t - c.updatedAt > 7 * DAY_MS) return false;
      return true;
    });
    if (state.cards.length > MAX_CARDS) {
      state.cards = state.cards.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_CARDS);
    }
    if (state.seen.length > MAX_SEEN) {
      state.seen = state.seen.slice(-MAX_SEEN);
    }
  }

  function save(): void {
    pruneState(now());
    try {
      writeFileSync(`${statePath}.tmp`, JSON.stringify(state));
      renameSync(`${statePath}.tmp`, statePath);
    } catch (err) {
      flog('warn', 'watch', 'could not save state', { error: String(err instanceof Error ? err.message : err).slice(0, 120) });
    }
  }

  function loadState(): void {
    const t = now();
    state = defaultState(localDay(t));
    if (!existsSync(statePath)) return;
    try {
      const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<WatchState>;
      if (!raw || typeof raw !== 'object') return;
      if (Array.isArray(raw.cards)) state.cards = raw.cards;
      if (Array.isArray(raw.seen)) state.seen = raw.seen.filter((s): s is string => typeof s === 'string');
      if (Array.isArray(raw.muted)) state.muted = raw.muted.filter((s): s is string => typeof s === 'string');
      if (typeof raw.lastModified === 'string' || raw.lastModified === null) state.lastModified = raw.lastModified;
      if (typeof raw.pollIntervalMs === 'number' && Number.isFinite(raw.pollIntervalMs)) state.pollIntervalMs = raw.pollIntervalMs;
      if (typeof raw.baselineDone === 'boolean') state.baselineDone = raw.baselineDone;
      if (raw.wakes && typeof raw.wakes.day === 'string' && typeof raw.wakes.count === 'number') state.wakes = raw.wakes;
      if (typeof raw.login === 'string' || raw.login === null) state.login = raw.login;
      if (typeof raw.seenAt === 'number' && Number.isFinite(raw.seenAt)) state.seenAt = raw.seenAt;
      if (typeof raw.slackMe === 'string' && /^[UW][A-Z0-9]+$/.test(raw.slackMe)) state.slackMe = raw.slackMe;
      if (typeof raw.slackNextAt === 'number' && Number.isFinite(raw.slackNextAt)) state.slackNextAt = raw.slackNextAt;
      if (typeof raw.slackBaselineDone === 'boolean') state.slackBaselineDone = raw.slackBaselineDone;
      if (raw.watchers && typeof raw.watchers === 'object') {
        for (const id of ['github', 'stale', 'slack', 'janitor'] as const) {
          const w = raw.watchers[id];
          if (w && typeof w === 'object') {
            state.watchers[id] = {
              lastRunAt: typeof w.lastRunAt === 'number' ? w.lastRunAt : null,
              lastOkAt: typeof w.lastOkAt === 'number' ? w.lastOkAt : null,
              lastError: typeof w.lastError === 'string' ? w.lastError : null,
            };
          }
        }
      }
      let recovered = false;
      for (const c of state.cards) {
        // Slack cards made before "at" existed: their id ends with the first message's ts
        if (c.watcher === 'slack' && !c.at) { const ts = Number(c.id.split(':').pop()); if (ts > 0) c.at = Math.round(ts * 1000); }
        if (c.state === 'reading') {
          c.state = 'failed';
          c.updatedAt = t;
          if (c.agent) {
            c.agent.status = 'interrupted';
            c.agent.endedAt = c.agent.endedAt ?? t;
          }
          recovered = true;
        }
      }
      const before = state.cards.length;
      pruneState(t);
      if (recovered || state.cards.length !== before) save();
    } catch { /* corrupt state starts fresh */ }
  }

  loadState();

  function wakesToday(t = now()): number {
    const day = localDay(t);
    return state.wakes.day === day ? state.wakes.count : 0;
  }

  function recordWake(t: number): void {
    const day = localDay(t);
    if (state.wakes.day !== day) state.wakes = { day, count: 1 };
    else state.wakes.count++;
  }

  async function runGh(args: string[]): Promise<GhResult> {
    assertReadOnly(args);
    return d.gh(args);
  }

  /** Review requests and assignments: look up who asked (the notification does not say). Tried once per card. */
  async function lookupFrom(card: InternalCard): Promise<void> {
    if (card.from || card.fromTried || card.number == null || (card.kind !== 'review' && card.kind !== 'assign')) return;
    card.fromTried = true;
    const res = await runGh(['api', `repos/${card.repo}/issues/${card.number}/events?per_page=100`]);
    if (res.code === 0) {
      try { card.from = requesterFrom(JSON.parse(res.stdout), card.kind, state.login); } catch { /* malformed events */ }
    }
    if (!card.from && card.kind === 'review') {
      const pr = await runGh(['api', `repos/${card.repo}/pulls/${card.number}`]);
      if (pr.code === 0) {
        try { card.from = (JSON.parse(pr.stdout) as { user?: { login?: string } })?.user?.login ?? null; } catch { /* malformed PR */ }
      }
    }
  }

  /** Cards made before the requester lookup existed (or while GitHub failed): a few per check. */
  async function backfillFrom(): Promise<void> {
    const todo = state.cards.filter((c) => !c.from && !c.fromTried && c.number != null && (c.kind === 'review' || c.kind === 'assign') && c.state !== 'dismissed');
    for (const c of todo.slice(0, 10)) await lookupFrom(c);
  }

  function githubInterval(): number {
    return Math.max(cfg.githubEveryMs, state.pollIntervalMs || 0);
  }

  async function fetchComment(card: InternalCard, apiPath: string): Promise<string> {
    const res = await runGh(['api', apiPath]);
    if (res.code !== 0) return '';
    try {
      const data = JSON.parse(res.stdout) as { user?: { login?: string }; html_url?: string; body?: string };
      if (data.user?.login) card.from = data.user.login;
      if (data.html_url) card.url = data.html_url;
      return typeof data.body === 'string' ? data.body : '';
    } catch {
      return '';
    }
  }

  async function gatherWakeInputs(card: InternalCard): Promise<{ comment: string; prBody: string; files: string[] }> {
    let comment = '';
    let prBody = '';
    let files: string[] = [];

    if (card.kind === 'mention') {
      const cached = commentMem.get(card.id);
      if (cached !== undefined) comment = cached;
      else if (card.commentApi) comment = await fetchComment(card, card.commentApi);
    } else if (card.kind === 'review' || card.kind === 'assign') {
      if (card.number !== null) {
        const bodyRes = await runGh(['api', `repos/${card.repo}/pulls/${card.number}`, '--jq', '.body']);
        if (bodyRes.code === 0) prBody = bodyRes.stdout;
        const filesRes = await runGh(['api', `repos/${card.repo}/pulls/${card.number}/files?per_page=60`, '--jq', '.[].filename']);
        if (filesRes.code === 0) {
          files = filesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        }
      }
    } else if (card.kind === 'stale') {
      if (card.number !== null) {
        const bodyRes = await runGh(['api', `repos/${card.repo}/pulls/${card.number}`, '--jq', '.body']);
        if (bodyRes.code === 0) prBody = bodyRes.stdout;
      }
    }

    return { comment, prBody, files };
  }

  async function wake(cardId: string, _manual: boolean): Promise<WatchCard> {
    const card = state.cards.find((c) => c.id === cardId && c.state !== 'dismissed');
    if (!card) throw httpError(`card not found: ${cardId}`, 404);
    if (card.state === 'reading') throw httpError(`card is already reading: ${cardId}`, 409);

    // Reserve reading state before async work so concurrent wakes return 409.
    card.state = 'reading';
    card.updatedAt = now();

    const numTag = card.number !== null ? `#${card.number}` : '';
    const slash = card.repo.indexOf('/');
    const repoName = slash >= 0 ? card.repo.slice(slash + 1) : card.repo;
    const isSlack = card.watcher === 'slack';
    // Slack wakes read the thread through the claude.ai connector, so they run on a profile that has it
    const seatAlias = isSlack ? cfg.slackWakeSeat.alias : cfg.agentSeat.alias;
    const seatMeta = SEAT_ALIASES[seatAlias];

    let rec: RunRecord;
    try {
      mkdirSync(workDir, { recursive: true });
      if (isSlack) rec = await d.startRun({
        seat: seatAlias,
        effort: cfg.slackWakeSeat.effort,
        mode: 'text',
        slackTools: SLACK_WAKE_TOOLS,
        prompt: slackWakePrompt({ channelName: card.repo, from: card.from ?? 'someone', reason: card.reason, url: card.url,
          messages: slackMem.get(card.id) ?? [], channel: card.slackChannel ?? '', threadTs: card.slackThreadTs ?? null }),
        cwd: workDir,
        room: 'watchtower',
        label: `💬 ${KIND_LABEL[card.kind]} · ${card.from ?? card.repo}`,
        brief: `Read why ${card.from ?? 'someone'} ${card.reason} in ${card.repo} and draft a reply`,
        timeoutMs: 300_000,
        requestId: `watch-${randomUUID().slice(0, 8)}`,
      });
      else rec = await (async () => { const inputs = await gatherWakeInputs(card); return d.startRun({
        seat: seatAlias,
        effort: cfg.agentSeat.effort,
        mode: 'text',
        prompt: wakePrompt({
          login: state.login ?? 'you',
          kind: card.kind,
          repo: card.repo,
          number: card.number,
          title: card.title,
          url: card.url,
          from: card.from,
          comment: inputs.comment,
          prBody: inputs.prBody,
          files: inputs.files,
        }),
        cwd: workDir,
        room: 'watchtower',
        label: `🐙 ${KIND_LABEL[card.kind]} · ${repoName}${numTag}`,
        brief: `Read why ${card.reason} on ${card.repo}${numTag} and draft a reply`,
        timeoutMs: 300_000,
        requestId: `watch-${randomUUID().slice(0, 8)}`,
      }); })();
    } catch (err) {
      const tErr = now();
      const msg = String(err instanceof Error ? err.message : err).slice(0, 120);
      card.state = 'failed';
      card.updatedAt = tErr;
      card.agent = {
        runId: '-',
        seat: seatAlias,
        name: seatMeta?.name ?? seatAlias,
        accountId: seatMeta?.accountId ?? '',
        startedAt: tErr,
        endedAt: tErr,
        status: msg ? `not started: ${msg}` : 'not started',
      };
      save();
      flog('warn', 'watch', 'wake startRun failed', { cardId: card.id, kind: card.kind, repo: card.repo, status: 'not started' });
      return publicCard(card);
    }

    const tStart = now();
    card.state = 'reading';
    card.updatedAt = tStart;
    card.agent = {
      runId: rec.id,
      seat: seatAlias,
      name: seatMeta?.name ?? seatAlias,
      accountId: rec.spec?.accountId ?? seatMeta?.accountId ?? '',
      startedAt: tStart,
      status: 'running',
    };
    recordWake(tStart);
    save();
    flog('info', 'watch', 'wake started', { cardId: card.id, kind: card.kind, repo: card.repo, runId: rec.id });

    try {
      for (let hops = 0; ; hops++) {
        rec = await d.waitRun(rec.id);
        if (!rec.retriedAs || hops >= 3) break;
        card.agent.runId = rec.retriedAs;
        card.updatedAt = now();
        save();
        rec = { ...rec, id: rec.retriedAs };
      }
    } catch {
      const tFail = now();
      if (card.state !== 'dismissed') card.state = 'failed';
      card.updatedAt = tFail;
      card.agent.status = 'failed';
      card.agent.endedAt = tFail;
      save();
      flog('warn', 'watch', 'wake waitRun failed', { cardId: card.id, runId: card.agent.runId, status: 'failed' });
      return publicCard(card);
    }

    const tEnd = rec.endedAt ?? now();
    const parsed = rec.status === 'done' ? parseWakeReply(rec.finalText ?? '') : null;
    if (card.state !== 'dismissed') {
      if (parsed) {
        card.state = 'ready';
        card.summary = parsed.summary;
        card.draft = parsed.draft;
      } else {
        card.state = 'failed';
      }
      delete card.readAt;
    }
    card.updatedAt = now();
    card.agent.status = rec.status;
    card.agent.endedAt = tEnd;
    card.agent.tokens = (rec.tokens?.in ?? 0) + (rec.tokens?.out ?? 0);
    save();
    flog('info', 'watch', 'wake finished', {
      cardId: card.id,
      runId: card.agent.runId,
      status: card.state,
      durationMs: tEnd - tStart,
    });
    return publicCard(card);
  }

  async function runGithub(): Promise<void> {
    const t0 = now();
    const w = state.watchers.github;

    if (!state.login) {
      const u = await runGh(['api', 'user', '--jq', '.login']);
      if (u.code !== 0) {
        w.lastRunAt = t0;
        w.lastError = maskError(u.stderr, `gh exit ${u.code}`);
        save();
        flog('warn', 'watch', 'github login check failed', { watcher: 'github', code: u.code });
        return;
      }
      if (u.stdout.trim()) {
        state.login = u.stdout.trim();
        save();
      }
    }

    const args = ['api', '-i', 'notifications?participating=true&per_page=50'];
    if (state.lastModified) args.push('-H', `If-Modified-Since: ${state.lastModified}`);
    const res = await runGh(args);
    const parsed = res.stdout ? parseApiInclude(res.stdout) : { status: 0, headers: {}, body: '' };
    const is304 = (res.code !== 0 && res.stderr.includes('HTTP 304')) || parsed.status === 304;

    if (is304) {
      const pollSec = Number(parsed.headers['x-poll-interval']);
      if (Number.isFinite(pollSec) && pollSec > 0) state.pollIntervalMs = pollSec * 1000;
      w.lastRunAt = t0;
      w.lastOkAt = t0;
      w.lastError = null;
      checks.github++;
      await backfillFrom();
      save();
      flog('info', 'watch', 'github check 304', { watcher: 'github', status: 304, durationMs: now() - t0 });
      return;
    }

    if (res.code !== 0 || parsed.status >= 400) {
      w.lastRunAt = t0;
      w.lastError = maskError(res.stderr, parsed.status ? `HTTP ${parsed.status}` : `gh exit ${res.code}`);
      save();
      flog('warn', 'watch', 'github check failed', { watcher: 'github', code: res.code, status: parsed.status });
      return;
    }

    let items: GhNotification[];
    try {
      const raw = JSON.parse(parsed.body);
      if (!Array.isArray(raw)) throw new Error('notifications response is not an array');
      items = raw as GhNotification[];
    } catch (err) {
      w.lastRunAt = t0;
      w.lastError = maskError(String(err instanceof Error ? err.message : err), 'invalid json');
      save();
      flog('warn', 'watch', 'github parse failed', { watcher: 'github' });
      return;
    }

    if (parsed.headers['last-modified']) state.lastModified = parsed.headers['last-modified'];
    const pollSec = Number(parsed.headers['x-poll-interval']);
    if (Number.isFinite(pollSec) && pollSec > 0) state.pollIntervalMs = pollSec * 1000;

    const sorted = [...items].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    const isBaseline = !state.baselineDone;
    const cutoff24h = t0 - DAY_MS;
    const seenSet = new Set(state.seen);
    const mutedSet = new Set(state.muted);
    let projectedWakes = wakesToday(t0);
    const toWake: string[] = [];
    let made = 0;

    for (const n of sorted) {
      const base = cardFromNotification(n, t0);
      if (!base) continue;
      // A thread's updated_at moves on every new comment: one card per thread and kind, except a mention, which gets one per comment.
      const key = base.kind === 'mention' ? `m:${n.id}:${n.subject.latest_comment_url ?? n.updated_at}` : `t:${n.id}:${base.kind}`;
      if (seenSet.has(key) || mutedSet.has(`${base.kind}:${base.repo}`)) continue;
      seenSet.add(key);
      state.seen.push(key);

      if (isBaseline && Date.parse(n.updated_at) < cutoff24h) continue;

      let commentApi: string | undefined;
      let commentAt: number | undefined;
      if (base.kind === 'mention' && n.subject.latest_comment_url) {
        commentApi = n.subject.latest_comment_url.replace(/^https:\/\/api\.github\.com\//, '');
        const cRes = await runGh(['api', commentApi]);
        if (cRes.code === 0) {
          try {
            const cData = JSON.parse(cRes.stdout) as { user?: { login?: string }; html_url?: string; body?: string; created_at?: string };
            if (cData.user?.login) base.from = cData.user.login;
            if (cData.created_at && Number.isFinite(Date.parse(cData.created_at))) commentAt = Date.parse(cData.created_at);
            if (cData.html_url) base.url = cData.html_url;
            if (typeof cData.body === 'string') commentMem.set(base.id, cData.body);
          } catch { /* ignore malformed comment payload */ }
        }
        // the thread keeps reason "mention" after later comments; only a comment that names the user is a new mention
        const body = commentMem.get(base.id);
        if (n.reason === 'mention' && body !== undefined && state.login && !new RegExp(`@${state.login.replace(/[^A-Za-z0-9-]/g, '')}\\b`, 'i').test(body)) {
          commentMem.delete(base.id);
          continue;
        }
      }

      const autoWake = !isBaseline && cfg.autoWake.includes(base.kind) && projectedWakes < cfg.wakeCap;
      if (autoWake) projectedWakes++;

      const tCard = now();
      const happened = commentAt ?? Date.parse(n.updated_at);
      const card: InternalCard = {
        ...base,
        ...(Number.isFinite(happened) ? { at: happened } : {}),
        createdAt: tCard,
        updatedAt: tCard,
        state: 'new',
        autoWake,
        ...(commentApi ? { commentApi } : {}),
      };
      await lookupFrom(card);
      state.cards.push(card);
      made++;
      if (autoWake) toWake.push(card.id);
    }
    await backfillFrom();

    if (isBaseline) state.baselineDone = true;
    w.lastRunAt = t0;
    w.lastOkAt = t0;
    w.lastError = null;
    checks.github++;
    found.github += made;
    save();
    flog('info', 'watch', 'github check ok', {
      watcher: 'github',
      items: items.length,
      made,
      autoWake: toWake.length,
      baseline: isBaseline,
      durationMs: now() - t0,
    });

    for (const id of toWake) {
      void wake(id, false).catch((err) => {
        flog('warn', 'watch', 'auto-wake error', { cardId: id, error: String(err instanceof Error ? err.message : err).slice(0, 120) });
      });
    }
  }

  /** One small read-only Claude run searches Slack (the farm cannot call the claude.ai connector itself). */
  async function runSlack(): Promise<void> {
    const t0 = now();
    const w = state.watchers.slack;
    const isBaseline = !state.slackBaselineDone;
    // look back to the last good check, with a 2-minute overlap (messages already seen are skipped); 24 h the first time
    const sinceMs = isBaseline || !w.lastOkAt ? t0 - DAY_MS : Math.max(t0 - DAY_MS, w.lastOkAt - 120_000);
    state.slackNextAt = t0 + slackGapMs(t0);
    const fail = (msg: string, extra: Record<string, unknown> = {}) => {
      state.slackNextAt = t0 + 3 * 60_000;   // a failed check (e.g. the connector was still connecting) is retried soon
      w.lastRunAt = t0; w.lastError = msg.slice(0, 200); save();
      flog('warn', 'watch', 'slack check failed', { watcher: 'slack', ...extra });
    };
    let rec: RunRecord;
    try {
      mkdirSync(workDir, { recursive: true });
      rec = await d.startRun({
        seat: cfg.slackSeat, mode: 'text', slackTools: SLACK_CHECK_TOOLS,
        prompt: slackCheckPrompt(Math.floor(sinceMs / 1000), state.slackMe),
        cwd: workDir, room: 'watchtower', label: '💬 Slack check', brief: 'Look for new Slack mentions, DMs and thread replies',
        timeoutMs: 240_000, requestId: `slack-${randomUUID().slice(0, 8)}`,
      });
      for (let hops = 0; ; hops++) {
        rec = await d.waitRun(rec.id);
        if (!rec.retriedAs || hops >= 3) break;
        rec = { ...rec, id: rec.retriedAs };
      }
    } catch (err) { return fail(`could not start the Slack check: ${String(err instanceof Error ? err.message : err)}`); }
    if (rec.status !== 'done') return fail(`the Slack check ${rec.status}`, { runId: rec.id, status: rec.status });
    const parsed = parseSlackCheck(rec.finalText ?? '');
    if (!parsed) {
      const said = /"error"\s*:\s*"([^"]{1,160})/.exec(rec.finalText ?? '')?.[1];
      return fail(said ? `the Slack check could not reach Slack: ${said}` : 'the Slack check did not return a list (is the Slack connector connected in claude.ai?)', { runId: rec.id });
    }
    if (parsed.me) state.slackMe = parsed.me;
    const me = state.slackMe;

    const seenSet = new Set(state.seen);
    let projectedWakes = wakesToday(t0);
    const toWake: string[] = [];
    let made = 0;
    const items = parsed.items.filter((i) => i.fromId !== me && Number(i.ts) * 1000 >= t0 - DAY_MS).sort((a, b) => Number(a.ts) - Number(b.ts));
    for (const i of items) {
      const key = `s:${i.channel}:${i.ts}`;
      if (seenSet.has(key)) continue;
      seenSet.add(key);
      state.seen.push(key);
      const kind = slackKind(i, me);
      if (state.muted.includes(`${kind}:${i.channelName}`)) continue;
      const group = slackGroup(i);
      const line = `${i.fromName}: ${i.text}`;
      // more messages in a conversation that already has an unread card join it
      const open = state.cards.find((c) => c.slackGroup === group && !c.readAt && (c.state === 'new' || c.state === 'ready' || c.state === 'failed'));
      if (open) {
        const msgs = slackMem.get(open.id) ?? [];
        msgs.push(line); slackMem.set(open.id, msgs.slice(-20));
        const n = (Number(/\((\d+) messages\)$/.exec(open.title)?.[1]) || 1) + 1;
        open.title = `${open.from ?? 'someone'} in ${open.repo} (${n} messages)`.slice(0, 200);
        if (kind === 'mention' && open.kind !== 'mention') { open.kind = 'mention'; open.reason = SLACK_REASON.mention; }
        if (i.permalink) open.url = i.permalink;
        open.at = Math.max(open.at ?? 0, Math.round(Number(i.ts) * 1000));
        open.updatedAt = now();
        continue;
      }
      const autoWake = !isBaseline && cfg.autoWake.includes(kind) && projectedWakes < cfg.wakeCap;
      if (autoWake) projectedWakes++;
      const tCard = now();
      const card: InternalCard = {
        id: `slack:${group}:${i.ts}`, watcher: 'slack', kind, repo: i.channelName, number: null,
        title: `${i.fromName} in ${i.channelName}`.slice(0, 200), url: i.permalink, from: i.fromName, reason: SLACK_REASON[kind],
        at: Math.round(Number(i.ts) * 1000),
        createdAt: tCard, updatedAt: tCard, state: 'new', autoWake,
        slackGroup: group, slackChannel: i.channel, slackThreadTs: i.threadTs,
      };
      slackMem.set(card.id, [line]);
      state.cards.push(card);
      made++;
      if (autoWake) toWake.push(card.id);
    }
    if (isBaseline) state.slackBaselineDone = true;
    w.lastRunAt = t0; w.lastOkAt = t0; w.lastError = null;
    checks.slack++;
    found.slack += made;
    save();
    flog('info', 'watch', 'slack check ok', { watcher: 'slack', items: parsed.items.length, made, autoWake: toWake.length, baseline: isBaseline, runId: rec.id, durationMs: now() - t0 });
    for (const id of toWake) {
      void wake(id, false).catch((err) => {
        flog('warn', 'watch', 'auto-wake error', { cardId: id, error: String(err instanceof Error ? err.message : err).slice(0, 120) });
      });
    }
  }

  let slackRunning: Promise<void> | null = null;
  function slackOnce(): Promise<void> {
    slackRunning ??= runSlack().catch((err) => {
      flog('warn', 'watch', 'slack check error', { watcher: 'slack', error: String(err instanceof Error ? err.message : err).slice(0, 120) });
    }).finally(() => { slackRunning = null; });
    return slackRunning;
  }

  async function runStale(): Promise<void> {
    const t0 = now();
    const w = state.watchers.stale;
    const res = await runGh([
      'search', 'prs', '--author=@me', '--state=open',
      '--json', 'number,title,repository,url,updatedAt', '--limit', '50',
    ]);
    if (res.code !== 0) {
      w.lastRunAt = t0;
      w.lastError = maskError(res.stderr, `gh exit ${res.code}`);
      save();
      flog('warn', 'watch', 'stale check failed', { watcher: 'stale', code: res.code });
      return;
    }

    let prs: SearchPr[];
    try {
      const raw = JSON.parse(res.stdout);
      if (!Array.isArray(raw)) throw new Error('search response is not an array');
      prs = raw as SearchPr[];
    } catch (err) {
      w.lastRunAt = t0;
      w.lastError = maskError(String(err instanceof Error ? err.message : err), 'invalid json');
      save();
      flog('warn', 'watch', 'stale parse failed', { watcher: 'stale' });
      return;
    }

    const seenSet = new Set(state.seen);
    const mutedSet = new Set(state.muted);
    const staleMs = cfg.staleAfterHours * 3_600_000;
    let made = 0;

    for (const pr of prs) {
      const ageMs = t0 - Date.parse(pr.updatedAt);
      if (!(ageMs > staleMs)) continue;
      const repo = pr.repository.nameWithOwner;
      const id = `stale:${repo}#${pr.number}:${pr.updatedAt}`;
      if (seenSet.has(id) || mutedSet.has(`stale:${repo}`)) continue;
      seenSet.add(id);
      state.seen.push(id);

      const days = Math.max(1, Math.floor(ageMs / DAY_MS));
      const tCard = now();
      state.cards.push({
        id,
        watcher: 'github',
        kind: 'stale',
        repo,
        number: pr.number,
        title: pr.title.slice(0, 200),
        url: pr.url,
        from: null,
        reason: `no activity for ${days} days`,
        at: Date.parse(pr.updatedAt),
        createdAt: tCard,
        updatedAt: tCard,
        state: 'new',
        autoWake: false,
      });
      made++;
    }

    w.lastRunAt = t0;
    w.lastOkAt = t0;
    w.lastError = null;
    checks.stale++;
    found.stale += made;
    save();
    flog('info', 'watch', 'stale check ok', { watcher: 'stale', prs: prs.length, made, durationMs: now() - t0 });
  }

  async function runJanitor(): Promise<void> {
    const t0 = now();
    const w = state.watchers.janitor;

    if (lastAuthAt === 0 || t0 - lastAuthAt >= AUTH_CHECK_MS) {
      lastAuthAt = t0;
      const auth = await runGh(['auth', 'status']);
      if (auth.code !== 0) {
        state.watchers.github.lastError = 'gh is not logged in (run: gh auth login)';
        state.watchers.github.lastRunAt = t0;
        flog('warn', 'watch', 'gh auth status failed', { watcher: 'janitor', code: auth.code });
      }
    }

    w.lastRunAt = t0;
    w.lastOkAt = t0;
    w.lastError = null;
    checks.janitor++;
    save();
  }

  async function tick(): Promise<void> {
    if (!cfg.enabled || ticking) return;
    ticking = true;
    try {
      const t = now();
      lastTickAt = t;
      const ghNext = state.watchers.github.lastRunAt === null ? 0 : state.watchers.github.lastRunAt + githubInterval();
      if (ghNext <= t) await serial(runGithub);

      const staleNext = state.watchers.stale.lastRunAt === null ? 0 : state.watchers.stale.lastRunAt + cfg.staleEveryMs;
      if (staleNext <= t) await serial(runStale);

      // a Slack check waits minutes for its run, so it has its own lane and never holds up the GitHub checks
      if (cfg.slackEnabled && (state.slackNextAt ?? 0) <= t) void slackOnce();

      const janNext = state.watchers.janitor.lastRunAt === null ? 0 : state.watchers.janitor.lastRunAt + JANITOR_MS;
      if (janNext <= t) await serial(runJanitor);
    } finally {
      ticking = false;
    }
  }

  function watcherHealth(id: WatcherId, intervalMs: number, t: number): WatcherStatus['health'] {
    if (!cfg.enabled || (id === 'slack' && !cfg.slackEnabled)) return 'off';
    const w = state.watchers[id];
    if (w.lastError && (w.lastRunAt ?? 0) > (w.lastOkAt ?? 0)) return 'broken';
    if (id === 'janitor') {
      if (lastTickAt !== null && t - lastTickAt > TICK_STALL_MS) return 'late';
      if (lastTickAt === null && startedAt !== null && t - startedAt > TICK_STALL_MS) return 'late';
      return 'ok';
    }
    if (w.lastOkAt !== null) {
      if (t - w.lastOkAt > 2 * intervalMs + 60_000) return 'late';
    } else if (startedAt !== null && t - startedAt > 2 * intervalMs) {
      return 'late';
    }
    return 'ok';
  }

  function buildStatus(id: WatcherId, name: string, icon: string, intervalMs: number, t: number): WatcherStatus {
    const w = state.watchers[id];
    if (id === 'slack') {
      return { id, name, icon, intervalMs, lastRunAt: w.lastRunAt, lastOkAt: w.lastOkAt,
        nextRunAt: cfg.enabled && cfg.slackEnabled ? (state.slackNextAt ?? t) : null, lastError: w.lastError,
        health: watcherHealth(id, intervalMs, t), checks: checks[id], found: found[id] };
    }
    return {
      id,
      name,
      icon,
      intervalMs,
      lastRunAt: w.lastRunAt,
      lastOkAt: w.lastOkAt,
      nextRunAt: cfg.enabled ? (w.lastRunAt !== null ? w.lastRunAt + intervalMs : t) : null,
      lastError: w.lastError,
      health: watcherHealth(id, intervalMs, t),
      checks: checks[id],
      found: found[id],
    };
  }

  return {
    start(): void {
      cfg = loadConfigFile(configPath);
      loadState();
      startedAt = now();
      if (timer) clearInterval(timer);
      timer = setInterval(() => { void tick(); }, TICK_MS);
      void tick();
    },

    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },

    tick,

    summary(): WatchSummary {
      const t = now();
      const cards = state.cards
        .filter((c) => c.state !== 'dismissed' && !(c.state === 'sent' && t - c.updatedAt > DAY_MS))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(publicCard);
      const unreadCards = cards.filter((c) => !c.readAt && c.state !== 'sent');
      const attention = unreadCards.filter((c) => c.updatedAt > state.seenAt && (c.state === 'new' || c.state === 'ready' || c.state === 'failed')).length;
      return {
        enabled: cfg.enabled,
        login: state.login,
        watchers: [
          buildStatus('github', 'GitHub', '🐙', githubInterval(), t),
          buildStatus('stale', 'Stale PRs', '⏳', cfg.staleEveryMs, t),
          buildStatus('slack', 'Slack', '💬', SLACK_LATE_MS, t),
          buildStatus('janitor', 'Janitor', '🧹', JANITOR_MS, t),
        ],
        cards,
        wakesToday: wakesToday(t),
        wakeCap: cfg.wakeCap,
        agentSeat: { ...cfg.agentSeat, name: SEAT_ALIASES[cfg.agentSeat.alias]?.name ?? cfg.agentSeat.alias, accountId: SEAT_ALIASES[cfg.agentSeat.alias]?.accountId ?? '' },
        attention,
        unread: unreadCards.length,
        seenAt: state.seenAt,
      };
    },

    async checkNow(watcher: 'github' | 'stale' | 'slack'): Promise<void> {
      if (watcher === 'slack') return slackOnce();
      await serial(watcher === 'github' ? runGithub : runStale);
    },

    wake,

    /** For the API: validates (throws 404/409), starts the wake in the background and returns the card as it is now. */
    startWake(cardId: string): WatchCard {
      const card = state.cards.find((c) => c.id === cardId && c.state !== 'dismissed');
      if (!card) throw httpError(`card not found: ${cardId}`, 404);
      if (card.state === 'reading') throw httpError(`card is already reading: ${cardId}`, 409);
      void wake(cardId, true).catch((err) => {
        flog('warn', 'watch', 'manual wake error', { cardId, error: String(err instanceof Error ? err.message : err).slice(0, 120) });
      });
      return publicCard(card);
    },

    dismiss(cardId: string, mute: boolean): void {
      const card = state.cards.find((c) => c.id === cardId && c.state !== 'dismissed');
      if (!card) throw httpError(`card not found: ${cardId}`, 404);
      card.state = 'dismissed';
      card.updatedAt = now();
      if (mute) {
        const key = `${card.kind}:${card.repo}`;
        if (!state.muted.includes(key)) state.muted.push(key);
      }
      commentMem.delete(card.id);
      slackMem.delete(card.id);
      save();
      flog('info', 'watch', 'card dismissed', { cardId: card.id, kind: card.kind, repo: card.repo, mute });
    },

    /** The user opened the Watchtower: the switch badge counts only what changes after this. */
    markSeen(): void {
      state.seenAt = now();
      save();
    },

    markRead(cardId: string, read: boolean): WatchCard {
      const card = state.cards.find((c) => c.id === cardId && c.state !== 'dismissed');
      if (!card) throw httpError(`card not found: ${cardId}`, 404);
      if (read) card.readAt = card.readAt ?? now(); else delete card.readAt;
      save();
      return publicCard(card);
    },

    markAllRead(): number {
      const t = now();
      let n = 0;
      for (const c of state.cards) if (c.state !== 'dismissed' && !c.readAt) { c.readAt = t; n++; }
      if (n) save();
      return n;
    },

    markSent(cardId: string, bossKey: string): WatchCard {
      const card = state.cards.find((c) => c.id === cardId && c.state !== 'dismissed');
      if (!card) throw httpError(`card not found: ${cardId}`, 404);
      card.state = 'sent';
      card.sentTo = bossKey;
      card.updatedAt = now();
      card.readAt = card.readAt ?? card.updatedAt;
      save();
      flog('info', 'watch', 'card sent', { cardId: card.id, kind: card.kind, repo: card.repo });
      return publicCard(card);
    },
  };
}

export type WatchEngine = ReturnType<typeof createWatchEngine>;
