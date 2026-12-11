import { spawn } from 'node:child_process';
import { briefOf } from './brief.ts';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { buildArgv as defaultBuildArgv } from './argv.ts';
import { parseStreamLine as defaultParse } from './parse.ts';
import { sandboxAvailable, wrapSandbox } from './sandbox.ts';
import type {
  CreateRunner,
  RunPhase,
  RunProvider,
  RunRecord,
  RunSpec,
  RunStatus,
  Runner,
  StreamUpdate,
} from '../core/contracts-s2.ts';

const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_START_TIMEOUT_MS = 90_000;
const DEFAULT_STALL_MS = 300_000;
const DEFAULT_TOOL_STALL_MS = 600_000;
const DEFAULT_WAITING_TOOL_MS = 7_000;
const DEFAULT_FAST_DEATH_WINDOW_MS = 15_000;
const DEFAULT_TRANSCRIPT_POLL_MS = 10_000;
const DEFAULT_SUSPEND_GAP_MS = 30_000;
const SPIN_STREAK = 25;
const DEFAULT_BACKOFF_MS = [5_000, 20_000, 60_000];
const DEFAULT_CB_THRESHOLD = 3;
const DEFAULT_CB_WINDOW_MS = 600_000;
const DEFAULT_CB_COOLDOWN_MS = 300_000;

const MAX_FINISHED_RUNS = 300;
const CANCEL_ESCALATE_MS = 3_000;
const EXIT_GRACE_MS = 500;
const REAP_KILL_MS = 2_000;
const SHUTDOWN_REAP_MAX_MS = 10_000;
const GROUP_PROBE_MS = 100;
const MAX_FINAL_TEXT_BYTES = 20 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;
const MAX_LINE_BYTES = 512 * 1024;
const MAX_RAW_TAIL_LINES = 5;
const MAX_RAW_LINE_CHARS = 200;

const FIRST_PROGRESS_KINDS = new Set<StreamUpdate['kind']>([
  'init',
  'thinking',
  'tool.start',
  'text.delta',
  'usage',
]);

const WEB_TOOL_RE = /web_?search|web_?fetch|search_web|read_url|fetch_url|browse/i;

function isEditOrWriteTool(name: string, summary: string): boolean {
  const n = name.toLowerCase();
  const s = summary.toLowerCase();
  if (
    n === 'edit' ||
    n === 'write' ||
    n === 'write_to_file' ||
    n === 'replace_file_content' ||
    n === 'multi_replace_file_content' ||
    n === 'file_change' ||
    n === 'notebookedit' ||
    n === 'patch' ||
    n === 'apply_patch' ||
    n === 'create_file' ||
    n === 'edit_file' ||          // agy / Antigravity
    n === 'str_replace' ||
    n === 'str_replace_based_edit_tool' ||
    n === 'search_replace' ||
    n === 'multiedit'
  ) {
    return true;
  }
  return s.startsWith('edit ') || s.startsWith('write ');
}

function capUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return text.slice(0, lo);
}

function appendTailBuffer(prev: Buffer, chunk: Buffer, maxBytes: number): Buffer {
  if (chunk.length >= maxBytes) {
    return Buffer.from(chunk.subarray(chunk.length - maxBytes));
  }
  const combined = prev.length === 0 ? chunk : Buffer.concat([prev, chunk]);
  if (combined.length <= maxBytes) {
    return prev.length === 0 ? Buffer.from(combined) : combined;
  }
  return Buffer.from(combined.subarray(combined.length - maxBytes));
}

// Desktop keyring (DBUS/DISPLAY), proxies and CA bundles are kept: CLIs read their logins and reach the network through them.
const ENV_ALLOW = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TZ', 'TMPDIR', 'NVM_DIR',
  'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY', 'SSH_AUTH_SOCK',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]);

function isClaudeSessionKey(key: string): boolean {
  return key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_');
}

/** Child env from an allowlist of the daemon's env, plus provider-specific vars (never CLAUDE_CODE_* / CLAUDECODE). */
export function buildChildEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || isClaudeSessionKey(k)) continue;
    if (ENV_ALLOW.has(k) || k.startsWith('LC_') || k.startsWith('XDG_')) out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && !isClaudeSessionKey(k)) out[k] = v;
  }
  return out;
}

function isGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Process group may already have exited (ESRCH).
  }
}

function cloneRecord(rec: RunRecord): RunRecord {
  return {
    ...rec,
    spec: { ...rec.spec },
    tokens: { ...rec.tokens },
    ...(rec.flags ? { flags: { ...rec.flags } } : {}),
  };
}

function noop(): void {}

function claudeTranscriptPathForSession(
  home: string,
  cwd: string,
  sessionId: string,
  claudeConfigDir?: string,
): string {
  const base = claudeConfigDir || path.join(home, '.claude');
  const slug = cwd.replace(/[/.]/g, '-');
  return path.join(base, 'projects', slug, `${sessionId}.jsonl`);
}

function findCodexTranscriptByThreadId(home: string, startedAt: number, threadId: string, codexHome?: string): string | undefined {
  const d = new Date(startedAt);
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const base = codexHome || path.join(home, '.codex-mirai');
  const dir = path.join(base, 'sessions', yyyy, mm, dd);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const name of entries) {
    if (!name.endsWith('.jsonl') || !name.includes(threadId)) continue;
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // Ignore vanished files.
    }
  }
  return undefined;
}

type CancelReason = 'user' | 'timeout' | 'stall' | 'start' | 'shutdown';

function statusForCancelReason(reason: CancelReason): RunStatus {
  if (reason === 'start') return 'failed';
  if (reason === 'timeout' || reason === 'stall') return 'timeout';
  return 'cancelled';
}

interface ActiveRun {
  record: RunRecord;
  finalized: boolean;
  ignoreOutput: boolean;
  cancelReason?: CancelReason;
  waitPromise: Promise<RunRecord>;
  resolveWait: (rec: RunRecord) => void;
  cancelFn: (reason: CancelReason) => boolean;
}

interface RetryChain {
  origId: string;
  latestId: string;
  cancelled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  waitPromise: Promise<RunRecord>;
  resolveWait: (rec: RunRecord) => void;
  resolved: boolean;
  recordedFailureProviders: Set<RunProvider>;
}

interface ProviderBreaker {
  failures: number[];
  openUntil?: number;
  lastReason?: string;
}

/** Create a Runner that spawns provider CLIs in detached process groups, monitors liveness, and normalizes streams. */
export const createRunner: CreateRunner = ({
  home,
  buildArgv = defaultBuildArgv,
  parse = defaultParse,
  now = Date.now,
  onPhaseChange,
  startTimeoutMs: defaultStartTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  stallMs: defaultStallMs = DEFAULT_STALL_MS,
  toolStallMs: defaultToolStallMs = DEFAULT_TOOL_STALL_MS,
  waitingToolMs = DEFAULT_WAITING_TOOL_MS,
  fastDeathWindowMs = DEFAULT_FAST_DEATH_WINDOW_MS,
  transcriptPollMs = DEFAULT_TRANSCRIPT_POLL_MS,
  suspendGapMs = DEFAULT_SUSPEND_GAP_MS,
  onSuspend,
  resolveSeat,
  isEnabled,
  claudeDirs,
  codexHomes,
  backoffMs = DEFAULT_BACKOFF_MS,
  circuitBreaker = {},
}) => {
  const cbThreshold = circuitBreaker.threshold ?? DEFAULT_CB_THRESHOLD;
  const cbWindowMs = circuitBreaker.windowMs ?? DEFAULT_CB_WINDOW_MS;
  const cbCooldownMs = circuitBreaker.cooldownMs ?? DEFAULT_CB_COOLDOWN_MS;

  const runs = new Map<string, ActiveRun>();
  const chains = new Map<string, RetryChain>();
  const listeners = new Set<(run: RunRecord, u: StreamUpdate) => void>();
  const breakers = new Map<RunProvider, ProviderBreaker>();
  let shuttingDown = false;
  // Process groups this runner started that may still have live members.
  const ownedGroups = new Set<number>();

  function emitUpdate(rec: RunRecord, u: StreamUpdate): void {
    const snap = cloneRecord(rec);
    for (const fn of [...listeners]) {
      try {
        fn(snap, u);
      } catch {
        // Isolate subscriber exceptions so other listeners and run finalization continue.
      }
    }
  }

  function getBreaker(provider: RunProvider): ProviderBreaker {
    let b = breakers.get(provider);
    if (!b) {
      b = { failures: [] };
      breakers.set(provider, b);
    }
    return b;
  }

  function isCircuitOpen(provider: RunProvider): boolean {
    const b = breakers.get(provider);
    if (!b || b.openUntil === undefined) return false;
    if (now() < b.openUntil) return true;
    // Cooldown expired: close circuit.
    b.openUntil = undefined;
    b.failures = [];
    return false;
  }

  function checkCircuit(provider: RunProvider): void {
    if (isCircuitOpen(provider)) {
      const b = breakers.get(provider);
      const err = new Error(`provider circuit open: ${b?.lastReason ?? 'repeated start failures'}`);
      (err as Error & { code?: string; statusCode?: number }).code = 'CIRCUIT_OPEN';
      (err as Error & { code?: string; statusCode?: number }).statusCode = 503;
      throw err;
    }
  }

  function recordStartFailure(provider: RunProvider, reason: string): void {
    const b = getBreaker(provider);
    const t = now();
    b.failures = b.failures.filter((ts) => t - ts <= cbWindowMs);
    b.failures.push(t);
    b.lastReason = reason;
    if (b.failures.length >= cbThreshold) {
      b.openUntil = t + cbCooldownMs;
    }
  }

  function resetStartFailures(provider: RunProvider): void {
    const b = breakers.get(provider);
    if (b) {
      b.failures = [];
      b.openUntil = undefined;
    }
  }

  function startInternal(spec: RunSpec, attempts: number, retryOf?: string): RunRecord {
    const existing = runs.get(spec.requestId);
    if (existing) {
      return cloneRecord(existing.record);
    }

    checkCircuit(spec.provider);

    const { cmd, args, env } = buildArgv(spec, { home });
    let stat: fs.Stats;
    try {
      stat = fs.statSync(spec.cwd);
    } catch {
      throw new Error(`cwd does not exist: ${spec.cwd}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`cwd is not a directory: ${spec.cwd}`);
    }

    const runStartTimeoutMs = spec.startTimeoutMs ?? defaultStartTimeoutMs;
    const runStallMs = spec.stallMs ?? defaultStallMs;
    const runToolStallMs = spec.toolStallMs ?? defaultToolStallMs;

    const { prompt, ...restSpec } = spec;
    const record: RunRecord = {
      id: spec.requestId,
      spec: { ...restSpec, brief: restSpec.brief || briefOf(prompt), promptChars: prompt.length, ...(restSpec.browser ? { browser: { owner: restSpec.browser.owner, token: '' } } : {}) },
      status: 'running',
      phase: 'starting',
      startedAt: now(),
      attempts,
      ...(retryOf ? { retryOf } : {}),
      tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const origId = retryOf ?? spec.requestId;
    let chain = chains.get(origId);
    if (!chain) {
      let resolveChainWait!: (rec: RunRecord) => void;
      const chainWaitPromise = new Promise<RunRecord>((resolve) => {
        resolveChainWait = resolve;
      });
      chain = {
        origId,
        latestId: spec.requestId,
        cancelled: false,
        waitPromise: chainWaitPromise,
        resolveWait: resolveChainWait,
        resolved: false,
        recordedFailureProviders: new Set<RunProvider>(),
      };
      chains.set(origId, chain);
    } else {
      chain.latestId = spec.requestId;
    }

    function resolveChain(rec: RunRecord): void {
      if (chain && !chain.resolved) {
        chain.resolved = true;
        const r = chain.resolveWait;
        chain.resolveWait = noop;
        r(rec);
      }
    }

    function recordChainStartFailure(provider: RunProvider, reason: string): void {
      if (!chain || chain.recordedFailureProviders.has(provider)) return;
      chain.recordedFailureProviders.add(provider);
      recordStartFailure(provider, reason);
    }

    let resolveWait!: (rec: RunRecord) => void;
    const waitPromise = new Promise<RunRecord>((resolve) => {
      resolveWait = resolve;
    });

    const rawLinesTail: string[] = [];
    function pushRawLine(line: string): void {
      const trimmed = line.trim();
      if (!trimmed) return;
      rawLinesTail.push(trimmed.slice(0, MAX_RAW_LINE_CHARS));
      if (rawLinesTail.length > MAX_RAW_TAIL_LINES) {
        rawLinesTail.shift();
      }
    }

    function setPhase(nextPhase: RunPhase, diagnosis?: string): void {
      const prevPhase = record.phase;
      if (diagnosis !== undefined) {
        record.diagnosis = diagnosis;
      }
      if (prevPhase === nextPhase) return;
      record.phase = nextPhase;
      try {
        onPhaseChange?.(cloneRecord(record), prevPhase, nextPhase);
      } catch {
        // Isolate callback errors.
      }
      emitUpdate(record, { kind: 'phase', phase: nextPhase });
    }

    function handleAfterFinalize(status: RunStatus, cancelReason: CancelReason | undefined, doneRecord: RunRecord): void {
      if (shuttingDown || chain?.cancelled) {
        resolveChain(doneRecord);
        return;
      }
      const isStartFail =
        cancelReason === 'start' ||
        (cancelReason === undefined && status === 'failed' && record.firstEventAt === undefined);
      const isStallTimeout = cancelReason === 'stall';
      if (!isStartFail && !isStallTimeout) {
        resolveChain(doneRecord);
        return;
      }

      const retryMax = spec.retry?.max ?? 0;
      const currentRetriesDone = attempts - 1;
      if (currentRetriesDone >= retryMax) {
        resolveChain(doneRecord);
        return;
      }

      const nextAttempt = attempts + 1;
      const nextRetryNum = nextAttempt - 1;
      const nextRequestId = `${origId}-r${nextRetryNum}`;
      const delayMs = backoffMs[Math.min(nextRetryNum - 1, backoffMs.length - 1)] ?? 5_000;

      let nextSpec: RunSpec = { ...spec, requestId: nextRequestId };
      const fallbacks = spec.retry?.fallbackSeats ?? [];
      const useFallback = fallbacks.length > 0 && (retryMax === 1 || nextRetryNum >= 2);

      if (useFallback) {
        const startIdx = retryMax === 1 ? 0 : Math.min(nextRetryNum - 2, fallbacks.length - 1);
        const skippedReasons: string[] = [];
        let chosen: { provider: RunProvider; model: string; accountId: string } | undefined;

        for (let i = startIdx; i < fallbacks.length; i++) {
          const seatName = fallbacks[i];
          const resolved = resolveSeat?.(seatName);
          if (!resolved) {
            skippedReasons.push(`${seatName}: unavailable`);
            continue;
          }
          if (isEnabled && !isEnabled(resolved.accountId)) {
            skippedReasons.push(`${seatName}: account ${resolved.accountId} switched off`);
            continue;
          }
          if (isCircuitOpen(resolved.provider)) {
            skippedReasons.push(`${seatName}: provider ${resolved.provider} circuit open`);
            continue;
          }
          chosen = resolved;
          break;
        }

        if (skippedReasons.length > 0) {
          const skipNote = `fallback skipped (${skippedReasons.join('; ')})`;
          record.diagnosis = record.diagnosis ? `${record.diagnosis}; ${skipNote}` : skipNote;
        }

        if (!chosen) {
          const noFallbackNote =
            skippedReasons.length > 0
              ? `retry skipped: no usable fallback (${skippedReasons.join('; ')})`
              : 'retry skipped: no usable fallback';
          record.diagnosis = record.diagnosis ? `${record.diagnosis}; ${noFallbackNote}` : noFallbackNote;
          resolveChain(cloneRecord(record));
          return;
        }

        const dir = chosen.provider === 'claude' ? claudeDirs?.().get(chosen.accountId) : undefined;
        const codexDir = chosen.provider === 'gpt' ? codexHomes?.().get(chosen.accountId) : undefined;
        nextSpec = {
          ...nextSpec,
          provider: chosen.provider,
          model: chosen.model,
          accountId: chosen.accountId,
          ...(dir ? { claudeConfigDir: dir } : { claudeConfigDir: undefined }),
          ...(codexDir ? { codexHome: codexDir } : { codexHome: undefined }),
        };
      } else if (isCircuitOpen(nextSpec.provider)) {
        const origEntry = runs.get(origId);
        if (origEntry) {
          origEntry.record.diagnosis = 'retry skipped: provider circuit open';
        }
        resolveChain(cloneRecord(origEntry?.record ?? record));
        return;
      }

      const timer = setTimeout(() => {
        if (chain) chain.timer = undefined;
        if (shuttingDown || chain?.cancelled) {
          resolveChain(cloneRecord(runs.get(chain?.latestId ?? spec.requestId)?.record ?? record));
          return;
        }
        try {
          const prevEntry = runs.get(spec.requestId);
          const origEntry = runs.get(origId);
          if (prevEntry) prevEntry.record.retriedAs = nextRequestId;
          if (origEntry) origEntry.record.retriedAs = nextRequestId;
          startInternal(nextSpec, nextAttempt, origId);
        } catch (err) {
          const code = (err as { code?: string })?.code;
          const origEntry = runs.get(origId);
          if (code === 'CIRCUIT_OPEN') {
            if (origEntry) origEntry.record.diagnosis = 'retry skipped: provider circuit open';
          } else if (origEntry) {
            const msg = err instanceof Error ? err.message : String(err);
            origEntry.record.diagnosis = `retry skipped: ${msg}`;
          }
          resolveChain(cloneRecord(origEntry?.record ?? record));
        }
      }, delayMs);
      if (chain) chain.timer = timer;
    }

    let child: ReturnType<typeof spawn>;
    try {
      const childEnv = buildChildEnv(process.env, env);
      let spawnCmd = cmd;
      let spawnArgs = args;
      if (spec.sandbox) {
        if (!sandboxAvailable()) {
          throw new Error('sandbox requested but bwrap/systemd-run not found');
        }
        ({ cmd: spawnCmd, args: spawnArgs } = wrapSandbox(cmd, args, {
          sandbox: spec.sandbox,
          cwd: spec.cwd,
          provider: spec.provider,
          env: childEnv,
          home,
        }));
      }
      child = spawn(spawnCmd, spawnArgs, {
        cwd: spec.cwd,
        env: childEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      record.status = 'failed';
      record.phase = undefined;
      record.endedAt = now();
      record.error = msg;
      record.diagnosis = `failed to start: ${msg}`;
      recordChainStartFailure(spec.provider, record.diagnosis);
      const entry: ActiveRun = {
        record,
        finalized: true,
        ignoreOutput: true,
        waitPromise,
        resolveWait: noop,
        cancelFn: () => false,
      };
      runs.set(spec.requestId, entry);
      const doneRecord = cloneRecord(record);
      try {
        emitUpdate(record, { kind: 'error', error: record.error });
      } finally {
        resolveWait(doneRecord);
        handleAfterFinalize('failed', undefined, doneRecord);
      }
      return doneRecord;
    }

    if (child.pid !== undefined) {
      record.pid = child.pid;
      ownedGroups.add(child.pid);
    }

    let decoder: StringDecoder | undefined = new StringDecoder('utf8');
    let stdoutBuf = '';
    let stderrLineBuf = '';
    let droppingOversizedLine = false;
    let stderrTail: Buffer = Buffer.alloc(0);
    let lastFullOrResultText: string | undefined;
    let deltaText = '';
    let deltaBytes = 0;

    let toolInFlightCount = 0;
    const recentToolSummaries: string[] = [];
    let consecutiveNonEditTools = 0;
    const streakTargets = new Set<string>();
    let stalledAt: number | undefined;
    let pinnedTranscriptPath: string | undefined;
    let lastTranscriptSize = 0;
    let resultSuccessSeen = false;
    let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let startTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdogInterval: ReturnType<typeof setInterval> | undefined;
    let transcriptInterval: ReturnType<typeof setInterval> | undefined;
    let termTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let probeInterval: ReturnType<typeof setInterval> | undefined;

    function clearWatchdogTimers(): void {
      if (timeoutTimer !== undefined) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
      if (startTimeoutTimer !== undefined) { clearTimeout(startTimeoutTimer); startTimeoutTimer = undefined; }
      if (exitGraceTimer !== undefined) { clearTimeout(exitGraceTimer); exitGraceTimer = undefined; }
      if (watchdogInterval !== undefined) { clearInterval(watchdogInterval); watchdogInterval = undefined; }
      if (transcriptInterval !== undefined) { clearInterval(transcriptInterval); transcriptInterval = undefined; }
    }

    function clearEscalationTimers(): void {
      if (termTimer !== undefined) { clearTimeout(termTimer); termTimer = undefined; }
      if (killTimer !== undefined) { clearTimeout(killTimer); killTimer = undefined; }
      if (probeInterval !== undefined) { clearInterval(probeInterval); probeInterval = undefined; }
    }

    function detachStreams(): void {
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      // A lingering grandchild may hold the pipe open; drop our end so it cannot keep the loop alive.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.removeAllListeners('close');
      child.removeAllListeners('exit');
      child.removeAllListeners('error');
      child.on('error', noop);
    }

    function renewProgress(kind: string): void {
      const t = now();
      record.lastProgressAt = t;
      record.lastProgressKind = kind;
      stalledAt = undefined;
      if (record.phase === 'stalled' || record.phase === 'waiting') {
        record.diagnosis = record.flags?.spinning ? record.diagnosis : undefined;
        setPhase('working', undefined);
      }
    }

    function pinTranscript(p: string): void {
      if (pinnedTranscriptPath === p) return;
      pinnedTranscriptPath = p;
      try {
        lastTranscriptSize = fs.statSync(p).size;
      } catch {
        lastTranscriptSize = 0;
      }
    }

    function processLine(line: string): void {
      if (entry.ignoreOutput || entry.finalized) return;
      pushRawLine(line);
      const updates = parse(spec.provider, line);
      if (updates.some((u) => u.kind === 'result')) {
        resultSuccessSeen = !updates.some((u) => u.kind === 'error');
      }
      for (const u of updates) {
        if (entry.ignoreOutput || entry.finalized) return;

        if (u.transcriptPath) {
          pinTranscript(u.transcriptPath);
        }
        if (u.sessionId) {
          record.sessionId = u.sessionId;
          if (!pinnedTranscriptPath && spec.provider === 'claude') {
            pinTranscript(claudeTranscriptPathForSession(home, spec.cwd, u.sessionId, spec.claudeConfigDir));
          }
        }
        if (u.tokens) {
          record.tokens = { ...u.tokens };
        }
        if (u.kind === 'text.delta' && u.text && deltaBytes < MAX_FINAL_TEXT_BYTES) {
          const capped = capUtf8(u.text, MAX_FINAL_TEXT_BYTES - deltaBytes);
          if (capped.length > 0) {
            deltaText += capped;
            deltaBytes += Buffer.byteLength(capped, 'utf8');
          }
        } else if ((u.kind === 'text.full' || u.kind === 'result') && u.text !== undefined) {
          lastFullOrResultText = capUtf8(u.text, MAX_FINAL_TEXT_BYTES);
        }

        if (record.firstEventAt === undefined && FIRST_PROGRESS_KINDS.has(u.kind)) {
          record.firstEventAt = now();
          if (startTimeoutTimer !== undefined) {
            clearTimeout(startTimeoutTimer);
            startTimeoutTimer = undefined;
          }
          resetStartFailures(spec.provider);
          setPhase('working', undefined);
        }

        if (u.kind !== 'error' && u.kind !== 'phase') {
          renewProgress(u.kind);
        }

        if (u.kind === 'tool.start') {
          toolInFlightCount = 1;
          const toolName = u.tool?.name ?? 'tool';
          const toolSummary = u.tool?.summary ?? toolName;
          recentToolSummaries.push(toolSummary);
          if (recentToolSummaries.length > 12) recentToolSummaries.shift();
          const isEdit = isEditOrWriteTool(toolName, toolSummary);
          // searching and reading the web is the job of a research run, not a sign of being stuck
          if (isEdit || spec.mode !== 'tools' || WEB_TOOL_RE.test(toolName)) {
            consecutiveNonEditTools = 0;
            streakTargets.clear();
          } else {
            consecutiveNonEditTools += 1;
            streakTargets.add(toolSummary);
          }

          const repeatedSpin = recentToolSummaries.length >= 12 && new Set(recentToolSummaries).size <= 2;
          // reading 25 different files is exploring; spinning is going over the same few again and again
          const nonEditSpin = consecutiveNonEditTools >= SPIN_STREAK && streakTargets.size <= consecutiveNonEditTools / 2;
          const shouldSpin = !isEdit && (repeatedSpin || nonEditSpin);
          const wasSpinning = Boolean(record.flags?.spinning);

          if (shouldSpin && !wasSpinning) {
            record.flags = { spinning: true };
            if (!record.diagnosis?.startsWith('stalled:')) {
              record.diagnosis = repeatedSpin
                ? 'spinning: repeated tool calls'
                : 'spinning: 25+ tool calls without edit/write';
            }
            emitUpdate(record, { kind: 'phase', phase: record.phase ?? 'working' });
          } else if (!shouldSpin && wasSpinning) {
            record.flags = { spinning: false };
            if (record.diagnosis?.startsWith('spinning:')) {
              record.diagnosis = undefined;
            }
            emitUpdate(record, { kind: 'phase', phase: record.phase ?? 'working' });
          }
        } else {
          toolInFlightCount = 0;
        }

        emitUpdate(record, u);
      }
    }

    function handleStdoutText(text: string): void {
      if (!text) return;
      let chunk = text;

      if (droppingOversizedLine) {
        const nl = chunk.indexOf('\n');
        if (nl === -1) return;
        chunk = chunk.slice(nl + 1);
        droppingOversizedLine = false;
      }

      stdoutBuf += chunk;

      while (true) {
        const nl = stdoutBuf.indexOf('\n');
        if (nl === -1) {
          if (Buffer.byteLength(stdoutBuf, 'utf8') > MAX_LINE_BYTES) {
            stdoutBuf = '';
            droppingOversizedLine = true;
          }
          break;
        }
        const rawLine = stdoutBuf.slice(0, nl);
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (Buffer.byteLength(line, 'utf8') <= MAX_LINE_BYTES) {
          processLine(line);
        }
        if (entry.ignoreOutput || entry.finalized) break;
      }
    }

    function forgetGroup(pid: number): void {
      clearEscalationTimers();
      ownedGroups.delete(pid);
    }

    function watchGroupGone(pid: number): void {
      probeInterval = setInterval(() => {
        if (!isGroupAlive(pid)) forgetGroup(pid);
      }, GROUP_PROBE_MS);
      probeInterval.unref();
    }

    // Leftover members of our own group are terminated after any outcome; cancel's escalation timers are kept.
    function reapGroup(pid: number): void {
      if (!isGroupAlive(pid)) {
        forgetGroup(pid);
        return;
      }
      if (termTimer === undefined && killTimer === undefined) {
        killGroup(pid, 'SIGTERM');
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (isGroupAlive(pid)) killGroup(pid, 'SIGKILL');
        }, REAP_KILL_MS);
      }
      termTimer?.unref();
      killTimer?.unref();
      watchGroupGone(pid);
    }

    function finalize(status: RunStatus, errorMsg?: string): void {
      if (entry.finalized) return;
      entry.finalized = true;
      entry.ignoreOutput = true;

      clearWatchdogTimers();

      if (lastFullOrResultText !== undefined || deltaText.length > 0) {
        record.finalText = lastFullOrResultText ?? deltaText;
      }
      record.status = status;
      record.phase = undefined;
      record.endedAt = now();
      // a run that finished was not stuck: keep the flag, drop the warning from its outcome
      if (status === 'done' && record.diagnosis?.startsWith('spinning:')) record.diagnosis = undefined;
      if (status !== 'done') {
        record.error = errorMsg ?? status;
      }
      if (status === 'done') {
        resetStartFailures(spec.provider);
      } else if (status === 'failed' && record.firstEventAt === undefined) {
        recordChainStartFailure(spec.provider, record.diagnosis ?? record.error ?? 'failed to start');
      }

      const pid = child.pid;
      detachStreams();
      stdoutBuf = '';
      stderrLineBuf = '';
      deltaText = '';
      lastFullOrResultText = undefined;
      stderrTail = Buffer.alloc(0);
      decoder = undefined;
      entry.cancelFn = () => false;

      if (pid !== undefined) reapGroup(pid);

      const finalUpdate: StreamUpdate =
        status === 'done'
          ? {
              kind: 'result',
              ...(record.finalText !== undefined ? { text: record.finalText } : {}),
              tokens: { ...record.tokens },
              ...(record.sessionId ? { sessionId: record.sessionId } : {}),
            }
          : { kind: 'error', error: record.error ?? status };

      const doneRecord = cloneRecord(record);
      const resolve = entry.resolveWait;
      entry.resolveWait = noop;
      try {
        emitUpdate(record, finalUpdate);
      } finally {
        resolve(doneRecord);
        handleAfterFinalize(status, entry.cancelReason, doneRecord);
      }
    }

    function cancelRun(reason: CancelReason): boolean {
      if (entry.finalized || entry.cancelReason !== undefined) {
        return false;
      }
      entry.cancelReason = reason;
      entry.ignoreOutput = true;
      clearWatchdogTimers();

      const pid = child.pid;
      if (pid === undefined) {
        const finalStatus = statusForCancelReason(reason);
        const msg =
          reason === 'start'
            ? record.diagnosis
            : reason === 'stall'
              ? (record.diagnosis ?? 'stalled')
              : reason === 'timeout'
                ? 'timeout'
                : 'cancelled';
        finalize(finalStatus, msg);
        return true;
      }

      killGroup(pid, 'SIGINT');
      termTimer = setTimeout(() => {
        termTimer = undefined;
        if (!isGroupAlive(pid)) {
          if (entry.finalized) forgetGroup(pid);
          else clearEscalationTimers();
          return;
        }
        killGroup(pid, 'SIGTERM');
      }, CANCEL_ESCALATE_MS);
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (isGroupAlive(pid)) {
          killGroup(pid, 'SIGKILL');
        }
        clearEscalationTimers();
        if (entry.finalized) watchGroupGone(pid);
      }, CANCEL_ESCALATE_MS * 2);

      return true;
    }

    const entry: ActiveRun = {
      record,
      finalized: false,
      ignoreOutput: false,
      waitPromise,
      resolveWait,
      cancelFn: cancelRun,
    };
    runs.set(spec.requestId, entry);

    const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    timeoutTimer = setTimeout(() => {
      cancelRun('timeout');
    }, Math.max(0, timeoutMs));

    startTimeoutTimer = setTimeout(() => {
      if (entry.finalized || record.firstEventAt !== undefined) return;
      const secs = Math.round(runStartTimeoutMs / 1000);
      record.diagnosis = `no output within ${secs}s`;
      cancelRun('start');
    }, Math.max(0, runStartTimeoutMs));

    const pollStepMs = Math.max(
      10,
      Math.min(1_000, Math.floor(Math.min(runStallMs, waitingToolMs) / 2)),
    );
    let lastTick = now();
    watchdogInterval = setInterval(() => {
      const t = now();
      const gap = t - lastTick;
      lastTick = t;
      if (entry.finalized || record.firstEventAt === undefined) return;
      // the machine slept: wall time jumped while the agent could not run, so the sleep is not "no progress"
      if (gap > suspendGapMs) {
        record.lastProgressAt = t;
        stalledAt = undefined;
        if (record.phase === 'stalled') {
          if (!record.flags?.spinning) record.diagnosis = undefined;
          setPhase('working');
        }
        try { onSuspend?.(cloneRecord(record), gap); } catch { /* isolate callback errors */ }
        return;
      }
      const last = record.lastProgressAt ?? record.firstEventAt;
      const idleMs = t - last;
      const effectiveStallMs = toolInFlightCount > 0 ? runToolStallMs : runStallMs;

      if (idleMs >= effectiveStallMs) {
        const mins = Math.max(1, Math.round(idleMs / 60_000));
        if (record.phase !== 'stalled') {
          stalledAt = t;
          setPhase('stalled', `stalled: no progress for ${mins} min`);
        } else if (stalledAt !== undefined && t - stalledAt >= runStallMs) {
          record.diagnosis = `stalled: no progress for ${mins} min`;
          cancelRun('stall');
        }
      }
    }, pollStepMs);
    watchdogInterval.unref();

    transcriptInterval = setInterval(() => {
      if (entry.finalized) return;
      if (!pinnedTranscriptPath && (spec.provider === 'mirai' || spec.provider === 'gpt') && record.sessionId) {
        const codexBase = spec.provider === 'gpt' ? (spec.codexHome || path.join(home, '.codex')) : path.join(home, '.codex-mirai');
        const found = findCodexTranscriptByThreadId(home, record.startedAt, record.sessionId, codexBase);
        if (found) pinTranscript(found);
      }
      if (!pinnedTranscriptPath) return;

      let currentSize: number | undefined;
      try {
        const st = fs.statSync(pinnedTranscriptPath);
        if (st.isFile()) currentSize = st.size;
      } catch {
        currentSize = undefined;
      }

      if (currentSize !== undefined && currentSize > lastTranscriptSize) {
        lastTranscriptSize = currentSize;
        if (record.firstEventAt !== undefined) {
          renewProgress('transcript');
        }
      }
    }, Math.max(10, transcriptPollMs));
    transcriptInterval.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (entry.ignoreOutput || entry.finalized || !decoder) return;
      handleStdoutText(decoder.write(chunk));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (entry.ignoreOutput || entry.finalized) return;
      stderrTail = appendTailBuffer(stderrTail, chunk, MAX_STDERR_BYTES);
      stderrLineBuf += chunk.toString('utf8');
      while (true) {
        const nl = stderrLineBuf.indexOf('\n');
        if (nl === -1) break;
        pushRawLine(stderrLineBuf.slice(0, nl));
        stderrLineBuf = stderrLineBuf.slice(nl + 1);
      }
    });

    child.on('error', (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      record.diagnosis = `failed to start: ${msg}`;
      if (entry.cancelReason) {
        const finalStatus = statusForCancelReason(entry.cancelReason);
        finalize(finalStatus, entry.cancelReason === 'start' ? record.diagnosis : entry.cancelReason);
      } else {
        finalize('failed', msg);
      }
    });

    function settleExit(code: number | null, signal: NodeJS.Signals | null): void {
      if (entry.finalized) return;
      if (exitGraceTimer !== undefined) { clearTimeout(exitGraceTimer); exitGraceTimer = undefined; }
      if (stderrLineBuf.trim()) {
        pushRawLine(stderrLineBuf);
        stderrLineBuf = '';
      }
      if (entry.cancelReason) {
        const finalStatus = statusForCancelReason(entry.cancelReason);
        const msg =
          entry.cancelReason === 'start'
            ? (record.diagnosis ?? 'no output')
            : entry.cancelReason === 'stall'
              ? (record.diagnosis ?? 'stalled')
              : entry.cancelReason === 'timeout'
                ? 'timeout'
                : 'cancelled';
        finalize(finalStatus, msg);
        return;
      }
      if (decoder) {
        handleStdoutText(decoder.end());
      }
      if (!droppingOversizedLine && stdoutBuf.length > 0 && Buffer.byteLength(stdoutBuf, 'utf8') <= MAX_LINE_BYTES) {
        const trailing = stdoutBuf.endsWith('\r') ? stdoutBuf.slice(0, -1) : stdoutBuf;
        processLine(trailing);
      }
      stdoutBuf = '';

      const elapsedMs = now() - record.startedAt;
      const secs = Math.max(0, Math.round(elapsedMs / 1000));
      const tail = rawLinesTail.join(' | ');

      if (resultSuccessSeen) {
        finalize('done');
      } else if (code === 0) {
        if (record.firstEventAt === undefined && lastFullOrResultText === undefined && deltaText.length === 0) {
          record.diagnosis = `failed to start: process exited after ${secs}s (exit 0)${tail ? ': ' + tail : ''}`;
          finalize('failed', record.diagnosis);
          return;
        }
        finalize('done');
      } else {
        const stderrMsg = stderrTail.toString('utf8').trim();
        const exitMsg = code !== null ? `exit ${code}` : `signal ${signal ?? 'unknown'}`;
        if (record.firstEventAt === undefined && elapsedMs <= fastDeathWindowMs) {
          record.diagnosis = `failed to start: process exited after ${secs}s (${exitMsg})${tail ? ': ' + tail : ''}`;
        } else {
          record.diagnosis = `process exited after ${secs}s (${exitMsg})${tail ? ': ' + tail : ''}`;
        }
        finalize('failed', stderrMsg || exitMsg);
      }
    }

    // 'exit' fires even if a grandchild holds the pipes open; 'close' only after they drain, so give buffered stdout a short grace.
    child.on('exit', (code, signal) => {
      if (entry.finalized) return;
      exitGraceTimer = setTimeout(() => {
        exitGraceTimer = undefined;
        settleExit(code, signal);
      }, EXIT_GRACE_MS);
    });

    child.on('close', settleExit);

    return cloneRecord(record);
  }

  // Keep only the most recent finished runs (and their resolved retry chains); running runs are never dropped.
  function pruneFinished(): void {
    const finished = [...runs.entries()].filter(([, e]) => e.finalized);
    for (const [id, e] of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_RUNS))) {
      const chain = chains.get(e.record.retryOf ?? id);
      if (chain && !chain.resolved) continue;
      runs.delete(id);
    }
    for (const [origId, chain] of chains) {
      if (chain.resolved && !runs.has(chain.latestId) && !runs.has(origId)) chains.delete(origId);
    }
  }

  function start(spec: RunSpec): RunRecord {
    pruneFinished();
    return startInternal(spec, 1, undefined);
  }

  function cancel(id: string): boolean {
    const entry = runs.get(id);
    if (!entry) return false;
    const origId = entry.record.retryOf ?? id;
    const chain = chains.get(origId);
    if (chain) {
      chain.cancelled = true;
      if (chain.timer !== undefined) {
        clearTimeout(chain.timer);
        chain.timer = undefined;
        if (!chain.resolved) {
          chain.resolved = true;
          const r = chain.resolveWait;
          chain.resolveWait = noop;
          const latest = runs.get(chain.latestId)?.record ?? entry.record;
          r(cloneRecord(latest));
        }
        return true;
      }
      const latestEntry = runs.get(chain.latestId);
      if (latestEntry && !latestEntry.finalized) {
        return latestEntry.cancelFn('user');
      }
      return false;
    }
    return entry.cancelFn('user');
  }

  function get(id: string): RunRecord | undefined {
    const entry = runs.get(id);
    return entry ? cloneRecord(entry.record) : undefined;
  }

  function list(): RunRecord[] {
    return [...runs.values()].map((e) => cloneRecord(e.record));
  }

  function wait(id: string): Promise<RunRecord> {
    const chain = chains.get(id);
    if (chain) {
      return chain.waitPromise;
    }
    const entry = runs.get(id);
    if (!entry) {
      return Promise.reject(new Error(`Unknown run: ${id}`));
    }
    return entry.waitPromise;
  }

  function onUpdate(fn: (run: RunRecord, u: StreamUpdate) => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true;
    for (const chain of chains.values()) {
      chain.cancelled = true;
      if (chain.timer !== undefined) {
        clearTimeout(chain.timer);
        chain.timer = undefined;
      }
      if (!chain.resolved) {
        const latest = runs.get(chain.latestId);
        if (!latest || latest.finalized) {
          chain.resolved = true;
          const r = chain.resolveWait;
          chain.resolveWait = noop;
          if (latest) r(cloneRecord(latest.record));
        }
      }
    }
    const pending: Promise<RunRecord>[] = [];
    for (const entry of runs.values()) {
      if (!entry.finalized) {
        entry.cancelFn('shutdown');
        pending.push(entry.waitPromise);
      }
    }
    await Promise.allSettled(pending);

    // Each run's own timers escalate SIGINT -> SIGTERM -> SIGKILL; wait until every group we started is gone.
    const deadline = Date.now() + SHUTDOWN_REAP_MAX_MS;
    while (ownedGroups.size > 0) {
      for (const pid of [...ownedGroups]) {
        if (!isGroupAlive(pid)) ownedGroups.delete(pid);
        else if (Date.now() >= deadline) killGroup(pid, 'SIGKILL');
      }
      if (ownedGroups.size === 0 || Date.now() >= deadline + GROUP_PROBE_MS * 5) break;
      await new Promise<void>((resolve) => setTimeout(resolve, GROUP_PROBE_MS / 2));
    }
  }

  return {
    start,
    cancel,
    get,
    list,
    wait,
    onUpdate,
    shutdown,
  };
};
