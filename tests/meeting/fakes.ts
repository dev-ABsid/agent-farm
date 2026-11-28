import type {
  DraftRequest,
  MeetingConfig,
  MeetingMessage,
  MeetingPrompts,
  RunMode,
  SandboxSpec,
  Seat,
  StreamUpdate,
  TurnRole,
  TurnRunner,
} from '../../src/core/contracts-s2.ts';
import type { TokenCounts } from '../../src/core/types.ts';

export interface FakeClock {
  now: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
}

export function createFakeClock(start = 1_700_000_000_000): FakeClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    set: (ms: number) => {
      current = ms;
    },
  };
}

export interface TurnCall {
  seat: Seat;
  prompt: string;
  mode: RunMode;
  role: TurnRole;
  meetingId: string;
  sandbox?: SandboxSpec;
  cwd: string;
  timeoutMs: number;
  cancelled: boolean;
}

export interface ScriptedResult {
  ok: boolean;
  text: string;
  error?: string;
  tokens?: TokenCounts;
}

export interface ScriptedReply {
  result?: ScriptedResult;
  updates?: StreamUpdate[];
  delayMs?: number;
  manual?: boolean;
  lateResultOnCancel?: ScriptedResult;
}

export interface DeferredHandle {
  call: TurnCall;
  resolve: (res?: ScriptedResult) => void;
  emitUpdate: (u: StreamUpdate) => void;
  waitStarted: Promise<void>;
}

export interface FakeTurnRunner extends TurnRunner {
  calls: TurnCall[];
  activeCwdCounts: Map<string, number>;
  maxConcurrentByCwd: Map<string, number>;
  queueReply: (seatId: string, reply: ScriptedReply) => void;
  queueDeferred: (seatId: string, updates?: StreamUpdate[], lateOnCancel?: ScriptedResult) => DeferredHandle;
  setDefaultHandler: (fn: (call: TurnCall) => ScriptedReply) => void;
}

export function createFakeRunner(): FakeTurnRunner {
  const queues = new Map<string, Array<{ reply: ScriptedReply; handle?: DeferredState }>>();
  const calls: TurnCall[] = [];
  const activeCwdCounts = new Map<string, number>();
  const maxConcurrentByCwd = new Map<string, number>();

  let defaultHandler: (call: TurnCall) => ScriptedReply = (call) => ({
    result: { ok: true, text: `reply from ${call.seat.id}` },
  });

  interface DeferredState {
    resolveDone?: (res: ScriptedResult) => void;
    emitUpdate?: (u: StreamUpdate) => void;
    callRef?: TurnCall;
    startedResolve?: () => void;
    startedPromise: Promise<void>;
    pendingResult?: ScriptedResult;
    lateOnCancel?: ScriptedResult;
  }

  function pushQueue(seatId: string, item: { reply: ScriptedReply; handle?: DeferredState }): void {
    let q = queues.get(seatId);
    if (!q) {
      q = [];
      queues.set(seatId, q);
    }
    q.push(item);
  }

  const runner: FakeTurnRunner = {
    calls,
    activeCwdCounts,
    maxConcurrentByCwd,

    queueReply(seatId: string, reply: ScriptedReply): void {
      pushQueue(seatId, { reply });
    },

    queueDeferred(seatId: string, updates?: StreamUpdate[], lateOnCancel?: ScriptedResult): DeferredHandle {
      let startedResolve!: () => void;
      const startedPromise = new Promise<void>((r) => {
        startedResolve = r;
      });
      const state: DeferredState = {
        startedResolve,
        startedPromise,
        lateOnCancel,
      };
      pushQueue(seatId, {
        reply: { manual: true, updates, lateResultOnCancel: lateOnCancel },
        handle: state,
      });

      return {
        get call() {
          if (!state.callRef) throw new Error(`Deferred turn for ${seatId} not started yet`);
          return state.callRef;
        },
        resolve(res?: ScriptedResult) {
          const finalRes = res ?? { ok: true, text: `deferred reply from ${seatId}` };
          if (state.resolveDone) {
            state.resolveDone(finalRes);
          } else {
            state.pendingResult = finalRes;
          }
        },
        emitUpdate(u: StreamUpdate) {
          if (!state.emitUpdate) throw new Error(`Deferred turn for ${seatId} not started yet`);
          state.emitUpdate(u);
        },
        waitStarted: startedPromise,
      };
    },

    setDefaultHandler(fn: (call: TurnCall) => ScriptedReply): void {
      defaultHandler = fn;
    },

    run(seat, prompt, opts) {
      const call: TurnCall = {
        seat,
        prompt,
        mode: opts.mode,
        role: opts.role,
        meetingId: opts.meetingId,
        sandbox: opts.sandbox,
        cwd: opts.cwd,
        timeoutMs: opts.timeoutMs,
        cancelled: false,
      };
      calls.push(call);

      const cur = (activeCwdCounts.get(opts.cwd) ?? 0) + 1;
      activeCwdCounts.set(opts.cwd, cur);
      maxConcurrentByCwd.set(opts.cwd, Math.max(maxConcurrentByCwd.get(opts.cwd) ?? 0, cur));

      const queued = queues.get(seat.id)?.shift();
      const spec = queued?.reply ?? defaultHandler(call);
      const deferred = queued?.handle;

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let resolveOuter!: (res: ScriptedResult) => void;
      const done = new Promise<ScriptedResult>((resolve) => {
        resolveOuter = resolve;
      });

      const finish = (res: ScriptedResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const nowCount = Math.max(0, (activeCwdCounts.get(opts.cwd) ?? 1) - 1);
        activeCwdCounts.set(opts.cwd, nowCount);
        resolveOuter(res);
      };

      if (spec.updates) {
        for (const u of spec.updates) {
          opts.onUpdate(u);
        }
      }

      if (spec.manual && deferred) {
        deferred.callRef = call;
        deferred.emitUpdate = opts.onUpdate;
        deferred.resolveDone = finish;
        deferred.startedResolve?.();
        if (deferred.pendingResult) {
          finish(deferred.pendingResult);
        }
      } else {
        const res = spec.result ?? { ok: true, text: `reply from ${seat.id}` };
        const delayMs = spec.delayMs ?? 0;
        if (delayMs > 0) {
          timer = setTimeout(() => finish(res), delayMs);
        } else {
          queueMicrotask(() => finish(res));
        }
      }

      return {
        done,
        cancel: () => {
          call.cancelled = true;
          if (spec.lateResultOnCancel) {
            queueMicrotask(() => finish(spec.lateResultOnCancel!));
          } else {
            queueMicrotask(() => finish({ ok: false, text: '', error: 'cancelled' }));
          }
        },
      };
    },
  };

  return runner;
}

export interface FakePrompts extends MeetingPrompts {
  turnContexts: Array<{
    seatId: string;
    summary: string;
    recent: MeetingMessage[];
    question?: string;
    round: number;
    counted: number;
    limit: number;
  }>;
  finalContexts: Array<{
    seatId: string;
    summary: string;
    recent: MeetingMessage[];
  }>;
  signoffContexts: Array<{
    seatId: string;
    plan: string;
    version: number;
    summary: string;
    recent: MeetingMessage[];
  }>;
  summarizeCalls: Array<{ prev: string; newMessages: MeetingMessage[] }>;
  draftContexts: Array<{ seatId: string; request: DraftRequest; summary: string }>;
}

export function createFakePrompts(): FakePrompts {
  const turnContexts: FakePrompts['turnContexts'] = [];
  const finalContexts: FakePrompts['finalContexts'] = [];
  const signoffContexts: FakePrompts['signoffContexts'] = [];
  const summarizeCalls: FakePrompts['summarizeCalls'] = [];
  const draftContexts: FakePrompts['draftContexts'] = [];

  return {
    turnContexts,
    finalContexts,
    signoffContexts,
    summarizeCalls,
    draftContexts,

    draft(cfg, seat, ctx) {
      draftContexts.push({ seatId: seat.id, request: ctx.request, summary: ctx.summary });
      return `draft:${cfg.id}:${seat.id}:v${ctx.request.version}`;
    },

    blind(cfg: MeetingConfig, seat: Seat): string {
      return `blind:${cfg.id}:${seat.id}`;
    },

    turn(cfg, seat, ctx) {
      turnContexts.push({
        seatId: seat.id,
        summary: ctx.summary,
        recent: ctx.recent,
        question: ctx.question,
        round: ctx.round,
        counted: ctx.counted,
        limit: ctx.limit,
      });
      return `turn:${cfg.id}:${seat.id}:r${ctx.round}:${ctx.counted}/${ctx.limit}`;
    },

    tester(cfg, tester, request) {
      return `tester:${cfg.id}:${tester.id}:from=${request.from}:${request.text}`;
    },

    summarize(prev, newMessages) {
      summarizeCalls.push({ prev, newMessages });
      return `summarize:${newMessages.length}`;
    },

    final(cfg, seat, ctx) {
      finalContexts.push({
        seatId: seat.id,
        summary: ctx.summary,
        recent: ctx.recent,
      });
      return `final:${cfg.id}:${seat.id}:recent=${ctx.recent.length}`;
    },

    signoff(cfg, seat, ctx) {
      signoffContexts.push({
        seatId: seat.id,
        plan: ctx.plan,
        version: ctx.version,
        summary: ctx.summary,
        recent: ctx.recent,
      });
      return `signoff:${cfg.id}:${seat.id}:v${ctx.version}`;
    },
  };
}
