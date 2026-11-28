// TurnRunner on top of the Runner (owned by the boss): one meeting turn = one fresh CLI run.
import { randomUUID } from 'node:crypto';
import type { Runner, RunSpec, TurnRunner } from '../core/contracts-s2.ts';

export function createTurnRunner(runner: Runner, opts: {
  claudeDirs: () => Map<string, string>;          // accountId → CLAUDE_CONFIG_DIR
  codexHomes?: () => Map<string, string>;         // accountId → CODEX_HOME
  beforeTools?: (cwd: string) => void;            // e.g. refresh the testers' scratch copy
  textSandbox?: string;                           // empty dir for chat-only Antigravity turns
  onFinished?: (accountId: string, provider: string, tokens: { in: number; out: number }) => void;
}): TurnRunner {
  return {
    run(seat, prompt, o) {
      const id = `mtg-${seat.id}-${randomUUID().slice(0, 8)}`;
      if (o.mode === 'tools' && opts.beforeTools) { try { opts.beforeTools(o.cwd); } catch { /* run anyway */ } }
      const dir = seat.provider === 'claude' ? opts.claudeDirs().get(seat.accountId) : undefined;
      const codexHome = seat.provider === 'gpt' ? opts.codexHomes?.().get(seat.accountId) : undefined;
      // Antigravity has no hard "no tools" switch: chat-only turns run in an empty sandbox dir.
      const cwd = o.mode === 'text' && (seat.provider === 'agy' || seat.provider === 'agy2') && opts.textSandbox ? opts.textSandbox : o.cwd;
      const spec: RunSpec = {
        requestId: id, provider: seat.provider, model: seat.model, prompt, cwd, accountId: seat.accountId,
        mode: o.mode, timeoutMs: o.timeoutMs, label: seat.name, ...(dir ? { claudeConfigDir: dir } : {}),
        ...(codexHome ? { codexHome } : {}),
      };
      const off = runner.onUpdate((run, u) => { if (run.id === id) o.onUpdate(u); });
      let started = false;
      try { runner.start(spec); started = true; } catch (err) { off(); const msg = err instanceof Error ? err.message : String(err);
        return { done: Promise.resolve({ ok: false, text: '', error: msg }), cancel: () => {} }; }
      const done = runner.wait(id).then((r) => {
        off();
        opts.onFinished?.(seat.accountId, seat.provider, { in: r.tokens.in, out: r.tokens.out });
        return { ok: r.status === 'done' && !!r.finalText, text: r.finalText || '', ...(r.error ? { error: r.error } : r.status !== 'done' ? { error: r.status } : {}), tokens: r.tokens };
      });
      return { done, cancel: () => { if (started) runner.cancel(id); } };
    },
  };
}
