// TurnRunner on top of the Runner (owned by the boss): one meeting turn = one fresh CLI run.
import { randomUUID } from 'node:crypto';
import type { Runner, RunMode, RunSpec, Seat, TurnRunner } from '../core/contracts-s2.ts';
import { BROWSER_NOTE } from '../web/service.ts';
import { CAPTCHA_NOTE } from '../captcha/captchas.ts';
import type { BrowserGrant } from '../web/service.ts';

export function createTurnRunner(runner: Runner, opts: {
  claudeDirs: () => Map<string, string>;          // accountId → CLAUDE_CONFIG_DIR
  codexHomes?: () => Map<string, string>;         // accountId → CODEX_HOME
  beforeTools?: (cwd: string) => void | Promise<void>;            // e.g. refresh the testers' scratch copy
  textSandbox?: string;                           // empty dir for chat-only Antigravity turns
  onFinished?: (accountId: string, provider: string, tokens: { in: number; out: number }) => void;
  browserFor?: (meetingId: string, seat: Seat, mode: RunMode) => Promise<BrowserGrant | undefined>;   // participants' shared-browser tab
}): TurnRunner {
  return {
    run(seat, prompt, o) {
      const id = `mtg-${o.role === 'tester' ? 'test-' : ''}${seat.id}-${randomUUID().slice(0, 8)}`;
      const dir = seat.provider === 'claude' ? opts.claudeDirs().get(seat.accountId) : undefined;
      const codexHome = seat.provider === 'gpt' ? opts.codexHomes?.().get(seat.accountId) : undefined;
      // Antigravity has no hard "no tools" switch: chat-only turns run in an empty sandbox dir.
      const agy = seat.provider === 'agy' || seat.provider === 'agy2';
      // agy only writes inside its workspace: research turns use the research dir as workspace (project stays readable by path)
      const cwd = o.mode === 'text' && agy && opts.textSandbox ? opts.textSandbox
        : o.mode === 'research' && agy && o.sandbox?.writable?.[0] ? o.sandbox.writable[0] : o.cwd;
      const spec: RunSpec = {
        requestId: id, provider: seat.provider, model: seat.model, prompt, cwd, accountId: seat.accountId,
        mode: o.mode, timeoutMs: o.timeoutMs, label: o.role === 'tester' ? `${seat.name} · test` : seat.name,
        ...(o.role === 'tester' ? { room: 'lab' } : {}), ...(o.sandbox ? { sandbox: o.sandbox } : {}), ...(dir ? { claudeConfigDir: dir } : {}),
        ...(codexHome ? { codexHome } : {}), ...(seat.effort ? { effort: seat.effort } : {}),
      };
      let started = false, cancelled = false;
      const done = (async () => {
        if (o.role === 'tester' && opts.beforeTools) { try { await opts.beforeTools(o.cwd); } catch { /* run anyway */ } }
        if (cancelled) return { ok: false, text: '', error: 'cancelled' };
        const meetingId = (o as { meetingId?: string }).meetingId;
        if (meetingId) spec.owner = `mtg:${meetingId}`;
        if (opts.browserFor && meetingId && o.role === 'participant') {
          const g = await opts.browserFor(meetingId, seat, o.mode).catch(() => undefined);
          if (g) { spec.browser = g; spec.prompt = `${BROWSER_NOTE}\n\n${spec.prompt}`; }
        }
        // a captcha holds the whole meeting: agents with tools or the browser report it instead of working around it
        if (o.role !== 'summarizer' && seat.provider !== 'muse' && seat.provider !== 'mirai' && (o.mode !== 'text' || spec.browser)) spec.prompt = `${spec.prompt}\n\n${CAPTCHA_NOTE}`;
        if (cancelled) return { ok: false, text: '', error: 'cancelled' };
        const off = runner.onUpdate((run, u) => { if (run.id === id) o.onUpdate(u); });
        try {
          runner.start(spec); started = true;
          const r = await runner.wait(id);
          opts.onFinished?.(seat.accountId, seat.provider, { in: r.tokens.in, out: r.tokens.out });
          return { ok: r.status === 'done' && !!r.finalText, text: r.finalText || '', ...(r.error ? { error: r.error } : r.status !== 'done' ? { error: r.status } : {}), tokens: r.tokens };
        } catch (err) {
          return { ok: false, text: '', error: err instanceof Error ? err.message : String(err) };
        } finally { off(); }
      })();
      return { done, cancel: () => { cancelled = true; if (started) runner.cancel(id); } };
    },
  };
}
