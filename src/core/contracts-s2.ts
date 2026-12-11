// Agent Farm — contracts for slice S2 (owned by the boss; builders implement, don't change).
import type { TokenCounts } from './types.ts';

// ═════════ Module S2-A · runs: launch external CLI agents and parse their streams (builder: AGY) ═════════

export type RunProvider = 'claude' | 'agy' | 'agy2' | 'cursor' | 'mirai' | 'gpt' | 'muse';

export type RunPhase = 'starting' | 'working' | 'waiting' | 'stalled' | 'spinning';

export type RunMode = 'text' | 'read' | 'research' | 'tools';
export type RunEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Filesystem/resource confinement for a run. Everything outside `writable` (and the provider's config dirs) is read-only. */
export interface SandboxSpec {
  writable: string[];                // absolute dirs the run may write (e.g. the meeting worktree); [] = fully read-only
  memoryMax?: string;                // systemd MemoryMax, e.g. "4G"
  runtimeMaxSec?: number;            // systemd RuntimeMaxSec
}

export interface RunRetrySpec {
  max: number;
  fallbackSeats?: string[];
}

export interface RunSpec {
  requestId: string;                 // idempotency key: same requestId ⇒ same run, never launched twice
  provider: RunProvider;
  model: string;                     // e.g. "claude-sonnet-5-5", "gemini-4-hydrogen-medium", "deepseek-v41-flash-1017-low", "gpt-5.6-terra"
  prompt: string;                    // ≤ 100 KB (reject larger)
  cwd: string;                       // absolute, must exist
  accountId: string;                 // "claude:default" | "claude:ir" | "agy:1" | "agy:2" | "cursor" | "mirai" | "gpt:default"
  mode: RunMode;                     // text = no tools · read = read-only tools in cwd (meeting participants) · tools = may edit/run (builders, testers)
  sandbox?: SandboxSpec;             // run inside bwrap (+ systemd-run limits); the runner adds the provider's own config dirs as writable
  claudeConfigDir?: string;          // CLAUDE_CONFIG_DIR for claude runs (from the account registry)
  codexHome?: string;                // CODEX_HOME for gpt runs (from the account registry)
  effort?: RunEffort;                // claude --effort; gpt/mirai model_reasoning_effort; ignored elsewhere
  appendSystemFile?: string;         // claude: --append-system-prompt-file
  timeoutMs?: number;                // default 10 min; on expiry → cancel → status "timeout"
  startTimeoutMs?: number;           // default 90 s; no first progress → cancel → status "failed"
  stallMs?: number;                  // default 5 min; no progress → phase "stalled" → (further stallMs) timeout
  toolStallMs?: number;              // default 10 min; no progress while tool in flight → phase "stalled"
  retry?: RunRetrySpec;              // default max 1, no fallback
  label?: string;                    // display name in the city
  brief?: string;                    // one line on what the run was asked to do (board); derived from the prompt when absent
  browser?: { owner: string; token: string; cursorDir?: string };   // the farm browser for this run (owner = its tab); token never leaves the spec
  bossKey?: string; room?: string;   // city placement (passed through, not interpreted by the runner)
  keepSession?: boolean;             // claude: keep the session on disk so a later turn can resume it
  resumeSessionId?: string;          // continue this provider session instead of starting a new one
  loop?: { id: string; turn: number; maxTurns: number };   // set by the "until done" loop (passed through)
  slackTools?: string[];             // claude text runs only: read-only claude.ai Slack connector tools this run may call (Watchtower)
  owner?: string;                    // what a captcha puts on hold: "mtg:<id>", "idea:<id>", "loop:<id>"; default "run:<requestId>"
}

/** Normalized streaming update, provider-independent. */
export interface StreamUpdate {
  kind: 'init' | 'thinking' | 'tool.start' | 'tool.end' | 'text.delta' | 'text.full' | 'usage' | 'result' | 'error' | 'phase';
  text?: string;                     // text.delta: new chunk; text.full / result: the whole final text
  tool?: { name: string; summary: string };   // ≤ 80 chars, no file contents
  tokens?: TokenCounts;              // usage / result
  sessionId?: string;                // init / result
  error?: string;
  phase?: RunPhase;                  // phase transition notification
  transcriptPath?: string;           // claude init event transcript_path if available
}

export type RunStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'timeout';

export interface RunRecord {
  id: string;                        // == spec.requestId
  spec: Omit<RunSpec, 'prompt'> & { promptChars: number };   // never keep the full prompt
  status: RunStatus;
  phase?: RunPhase;                  // only while status === 'running'
  pid?: number;
  startedAt: number;
  endedAt?: number;
  firstEventAt?: number;
  lastProgressAt?: number;
  lastProgressKind?: string;
  attempts: number;                  // 1-based
  retryOf?: string;
  retriedAs?: string;
  flags?: { spinning?: boolean };
  diagnosis?: string;                // short human reason
  sessionId?: string;
  finalText?: string;                // ≤ 20 KB, the final assistant reply
  tokens: TokenCounts;
  error?: string;
}

/** Pure: build the command line (argument array — never a shell string). */
export type BuildArgv = (spec: RunSpec, env: { home: string }) => { cmd: string; args: string[]; env: Record<string, string> };

/** Pure: one stdout line of a provider's stream → 0..n updates. Must not throw. Formats: see tests/fixtures/streams/*.jsonl */
export type ParseStreamLine = (provider: RunProvider, line: string) => StreamUpdate[];

export interface Runner {
  /** Start (or return the existing run for the same requestId). */
  start(spec: RunSpec): RunRecord;
  /** Process-group SIGINT → (3 s) SIGTERM → (3 s) SIGKILL. Late output after cancel is ignored. */
  cancel(id: string): boolean;
  get(id: string): RunRecord | undefined;
  list(): RunRecord[];
  /** Resolves when the run reaches a final status. */
  wait(id: string): Promise<RunRecord>;
  /** Every update for every run (plus a final {kind:'result'|'error'} when it ends). Returns an unsubscribe fn. */
  onUpdate(fn: (run: RunRecord, u: StreamUpdate) => void): () => void;
  /** Cancel everything (daemon shutdown). */
  shutdown(): Promise<void>;
}
export type CreateRunner = (opts: {
  home: string;
  buildArgv?: BuildArgv;
  parse?: ParseStreamLine;
  now?: () => number;
  onPhaseChange?: (run: RunRecord, prevPhase: RunPhase | undefined, nextPhase: RunPhase) => void;
  startTimeoutMs?: number;
  stallMs?: number;
  toolStallMs?: number;
  waitingToolMs?: number;
  fastExitCheckMs?: number;
  fastDeathWindowMs?: number;
  transcriptPollMs?: number;
  suspendGapMs?: number;             // default 30 s; a longer gap between watchdog ticks means the machine slept
  onSuspend?: (run: RunRecord, sleptMs: number) => void;
  resolveSeat?: (seat: string) => { provider: RunProvider; model: string; accountId: string } | undefined;
  isEnabled?: (accountId: string) => boolean;
  claudeDirs?: () => Map<string, string>;
  codexHomes?: () => Map<string, string>;
  backoffMs?: number[];
  circuitBreaker?: {
    threshold?: number;
    windowMs?: number;
    cooldownMs?: number;
  };
}) => Runner;

// ═════════ Module S2-B · meeting engine (builder: AGY2) ═════════

export interface Seat { id: string; name: string; provider: RunProvider; model: string; accountId: string; role?: string; effort?: RunEffort }

export type MeetingOutcome = 'solution' | 'fix' | 'plan' | 'decision';

export interface MeetingConfig {
  id: string;
  title: string;
  agenda: string;                    // problem, success criteria, questions (≤ 4 KB)
  evidence: string;                  // optional host notes/snippets (≤ 12 KB); participants read the repo themselves
  evidenceFiles?: string[];
  devilsAdvocate?: boolean;
  museFiles?: string;
  research?: { dir: string };        // participants may search/fetch the web and write (e.g. git clone) only inside dir          // paths (relative to cwd) participants should start from — pointers, not pasted content
  outcome?: MeetingOutcome;          // what the final document is (default 'plan')
  browser?: boolean;                 // participants get the shared farm browser (default true; false for case-data meetings)
  fallbackDrafter?: Seat;            // drafts the document when the boss doesn't answer a draft request in time
  draftTimeoutMs?: number;           // default 600 000
  maxRevisions?: number;             // plan versions before finalizing with dissent (default 3)
  participants: Seat[];              // 2..6
  testers: Seat[];                   // 0..3 (tool-capable, low-end)
  rounds: number[];                  // message limits per round, default [60, 120]
  cwd: string;                       // project dir
  testCwd: string;                   // worktree where testers run
  checkpointEvery: number;           // default 20
  turnTimeoutMs: number;             // default 180 000
  testTimeoutMs: number;             // default 600 000
}

// drafting = waiting for the boss (or the fallback drafter) to write/revise the outcome document.
export type MeetingState = 'setup' | 'blind' | 'open' | 'on_hold' | 'limit' | 'wrapping' | 'wrapped' | 'drafting' | 'signoff' | 'finalized' | 'ended';

/** The phase a manual hold paused; resume returns to it. 'blind' resumes as open. */
export type HeldPhase = 'blind' | 'wrapping' | 'drafting' | 'signoff';

export interface MeetingMessage {
  seq: number;                       // monotonic per meeting
  from: string;                      // seat id | 'host' | 'user' | 'system'
  kind: 'message' | 'test.request' | 'test.result' | 'note' | 'final' | 'plan' | 'vote';   // plan = host's proposed plan (meta.version); vote = AGREE/OBJECT (meta {vote, version})
  text: string;
  ts: number;
  round: number;
  counted: boolean;                  // counts toward the round's message limit (see §7.1 of docs/PLAN.md)
  to?: string;                       // addressed seat (from @mention or host "to")
  meta?: Record<string, unknown>;    // e.g. test {command, exit, durationMs, executed, tester}; late/failed flags
}

export type SeatState = 'idle' | 'queued' | 'thinking' | 'reading' | 'typing' | 'running-tests' | 'done' | 'timeout' | 'error';
export interface SeatStatus { id: string; state: SeatState; detail?: string; since: number; draft?: string /* partial text while typing */ }

export interface MeetingFact { id: string; text: string; command?: string; result: string; files?: string[]; author: string; timestamp: number }

export interface Digest {
  devilsAdvocate?: string;
  seq: number;                       // digest sequence (monotonic per meeting, persisted)
  reason: 'checkpoint' | 'hold' | 'limit' | 'test' | 'final' | 'error' | 'signoff' | 'draft' | 'host';   // host = a participant asked the host for something with [[host: ...]]   // signoff = all votes in; draft = the boss must write/revise the document
  draft?: DraftRequest;              // present when reason === 'draft'
  state: MeetingState; round: number; counted: number; limit: number;
  holdReason?: string;               // why the meeting is on hold (e.g. a captcha waiting for the user)
  summary: string;                   // rolling summary (≤ 800 tokens)
  recent: MeetingMessage[];          // last 6 persisted messages
  testsPending: string[];
}

/** Everything the drafter needs; the boss answers with a `propose` command. */
export interface DraftRequest {
  facts?: MeetingFact[];
  version: number;                   // version the draft will become
  outcome: MeetingOutcome;
  finals: { seat: string; text: string }[];          // each participant's final position
  tests: { seq: number; tester: string; request: string; result: string }[];
  objections: { seat: string; note: string }[];      // from the previous version's votes ([] for v1)
  previous?: string;                 // previous version's text when revising
  deadline: number;                  // epoch ms; after this the fallback drafter writes it
}

export interface MeetingSnapshot {
  facts?: MeetingFact[];
  devilsAdvocate?: string;
  config: Omit<MeetingConfig, 'evidence'> & { evidenceChars: number };
  state: MeetingState; holdReason?: string; heldFrom?: HeldPhase;
  round: number; counted: number; limit: number; inFlight: number;
  seats: SeatStatus[];
  messages: MeetingMessage[];        // full transcript (UI)
  summary: string;
  lastDigestSeq: number;
  /** Current proposed plan + votes on it (sign-off phase). */
  plan?: { version: number; text: string; votes: { seat: string; vote: 'agree' | 'object' | 'none'; note: string }[]; finalized: boolean;   // none = the vote turn failed (not an objection)
    author?: 'host' | string;        // 'host' or the fallback drafter seat id
    dissent?: { seat: string; note: string }[] };   // standing objections when finalized without unanimity
  draft?: DraftRequest;              // set while state === 'drafting' (or on_hold with heldFrom 'drafting')
}

export type MeetingCommand =
  | { type: 'fact'; text: string; command?: string; files?: string[] }
  | { type: 'start' }
  | { type: 'say'; text: string; from?: 'host' | 'user'; to?: string; mode?: 'queue' | 'interrupt' }
  | { type: 'hold'; reason?: string }
  | { type: 'resume' }
  | { type: 'continue'; limit?: number }   // opens the next round (default = next value in config.rounds, else last × 2)
  | { type: 'wrap' }                        // ask every participant for a final position, then state → wrapped
  | { type: 'propose'; text: string }       // host proposes the (revised) plan → state signoff; every participant votes AGREE / OBJECT
  | { type: 'end' };

export type MeetingEvent =
  | { type: 'message'; meetingId: string; message: MeetingMessage }
  | { type: 'seat'; meetingId: string; seat: SeatStatus }
  | { type: 'state'; meetingId: string; state: MeetingState; round: number; counted: number; limit: number; holdReason?: string; heldFrom?: HeldPhase }
  | { type: 'digest'; meetingId: string; digest: Digest };

/** How the engine runs one turn — implemented by the boss on top of the Runner. */
export type TurnRole = 'participant' | 'tester' | 'summarizer' | 'drafter';

export interface TurnRunner {
  run(seat: Seat, prompt: string, opts: { mode: RunMode; role: TurnRole; meetingId: string; cwd: string; timeoutMs: number; sandbox?: SandboxSpec; onUpdate: (u: StreamUpdate) => void }):
    { done: Promise<{ ok: boolean; text: string; error?: string; tokens?: TokenCounts }>; cancel: () => void };
}

/** Prompt builders (text in, text out). The boss supplies them (written with gpt-6.2-sol). */
export interface MeetingPrompts {
  blind(cfg: MeetingConfig, seat: Seat): string;
  turn(cfg: MeetingConfig, seat: Seat, ctx: { summary: string; recent: MeetingMessage[]; question?: string; round: number; counted: number; limit: number }): string;
  tester(cfg: MeetingConfig, tester: Seat, request: { from: string; text: string }): string;
  summarize(prev: string, newMessages: MeetingMessage[]): string;   // run by the cheapest seat or a dedicated summarizer
  final(cfg: MeetingConfig, seat: Seat, ctx: { summary: string; recent: MeetingMessage[] }): string;
  signoff(cfg: MeetingConfig, seat: Seat, ctx: { plan: string; version: number; summary: string; recent: MeetingMessage[] }): string;
  /** Fallback drafter: write (or revise) the outcome document from the request. */
  draft(cfg: MeetingConfig, seat: Seat, ctx: { request: DraftRequest; summary: string }): string;
}

export interface MeetingEngine {
  create(cfg: MeetingConfig): MeetingSnapshot;
  /** Serialized, idempotent by clientId. Illegal transitions → {ok:false, error, state}. */
  command(meetingId: string, clientId: string, cmd: MeetingCommand): { ok: boolean; state: MeetingState; error?: string };
  get(meetingId: string): MeetingSnapshot | undefined;
  list(): { id: string; title: string; state: MeetingState }[];
  /** First digest with seq > afterSeq, or null on timeout. */
  waitDigest(meetingId: string, afterSeq: number, timeoutMs: number): Promise<Digest | null>;
  on(fn: (ev: MeetingEvent) => void): () => void;
  shutdown(): Promise<void>;
}
export type CreateMeetingEngine = (deps: {
  dbPath: string;                    // node:sqlite file (separate tables: meetings, meeting_messages, meeting_digests, meeting_commands)
  runner: TurnRunner;
  prompts: MeetingPrompts;
  summarizer?: Seat;                 // seat used for rolling summaries (default: first tester, else first participant)
  now?: () => number;                // injectable clock for tests
}) => MeetingEngine;
