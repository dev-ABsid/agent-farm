// farm — command line for Agent Farm (owned by the boss).
//
//   farm start                                   run the daemon (http://localhost:4800)
//   farm hooks install|uninstall|status [acct]   Claude Code hooks in every clausona profile
//
//   farm run --seat hydrogen2 --task .farm/tasks/X.md [--brief .farm/briefs/S2.md] [--room dev-1] [--label X] [--summary "one line"] [--mode tools|text] [--effort low|medium|high|xhigh|max] [--browser] [--wait]
//   farm run --seat gpt-terra --task X.md --until "PHASE B COMPLETE" [--done-file NOTES.md] [--done-cmd "npm test"] [--max-turns 12] [--stop-at-quota 65] [--allow-fallback] [--wait]
//   farm run --provider cursor --model deepseek-v41-flash-1017-low --prompt "…"
//   farm runs                                    list runs        · farm cancel <runId>
//   farm history [--limit N] [--failed]          finished runs, kept across restarts
//   farm note "what went wrong"                  save a friction note · farm notes [--limit N]
//
//   farm meeting start <config.json>             create + start (prints the id)
//   farm meeting watch <id> [--after N] [--timeout S]   block until the next digest (checkpoint/hold/limit/test/final)
//   farm meeting fact <id> "text" [--cmd "command"] [--files a,b]
//   farm meeting say <id> "text" [--to seat] [--interrupt] [--as user]
//   farm meeting hold <id> [reason] (any running phase; resume returns there) · resume <id> · continue <id> [--limit N] · wrap <id> · propose <id> <plan.md> · end <id>
//   farm meeting show <id> [--last N] · farm meeting list
//
//   farm idea start <session.json> [--wait]      Moonshot: scout → collide → champion → shortlist (prints the id)
//   farm idea list · farm idea show <id> [--doc] · farm idea wait <id> · farm idea cancel <id>
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { request } from 'node:http';
import { looksUnfinished } from './runs/loop.ts';
import { fetchClausona } from './usage/clausona.ts';
import { installClaudeHooks, uninstallClaudeHooks, FARM_URL_PREFIX } from './install/claude-hooks.ts';

const BASE = `http://127.0.0.1:${process.env.FARM_PORT || 4800}/api`;
const argv = process.argv.slice(2);
const [cmd, sub] = argv;

function flags(list: string[]) {
  const pos: string[] = []; const f: Record<string, string | true> = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = list[i + 1]; if (v !== undefined && !v.startsWith('--')) { f[k] = v; i++; } else f[k] = true; }
    else pos.push(a);
  }
  return { pos, f };
}

async function api(method: string, path: string, body?: unknown) {
  try {
    const r = await new Promise<{ status: number; statusText: string; text: string }>((resolve, reject) => {
      const req = request(BASE + path, { method, headers: { 'content-type': 'application/json' } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode || 0, statusText: res.statusMessage || '', text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(body !== undefined ? JSON.stringify(body) : undefined);
    });
    let d: any = {}; try { d = JSON.parse(r.text); } catch {}
    if (r.status < 200 || r.status >= 300) { console.error(`error ${r.status}: ${d.error ?? r.statusText}`); process.exit(1); }
    return d;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ECONNREFUSED') console.error('farmd is not running — start it with: farm start');
    else console.error(err);
    process.exit(2);
  }
}

const short = (t: string, n = 400) => (t.length > n ? t.slice(0, n) + '…' : t).replace(/\s+\n/g, '\n');
function printDigest(id: string, d: any, meeting: any) {
  if (!d) { console.log(`no new digest yet · meeting ${id} is ${meeting?.state} (${meeting?.counted}/${meeting?.limit}, round ${meeting?.round})`); return; }
  console.log(`DIGEST #${d.seq} · ${d.reason.toUpperCase()} · state=${d.state} · round ${d.round} · ${d.counted}/${d.limit} messages${d.testsPending?.length ? ` · tests pending: ${d.testsPending.join('; ')}` : ''}`);
  if (d.devilsAdvocate) console.log(`Devil's advocate: ${d.devilsAdvocate}`);
  if (d.reason === 'draft' && d.draft) {
    const r = d.draft;
    console.log(`\n=== DRAFT NEEDED · ${r.outcome} v${r.version} · due ${new Date(r.deadline).toLocaleTimeString()} (then the fallback drafter writes it) ===`);
    console.log('Write the meeting\'s outcome document in markdown: Outcome · Why (evidence, test #refs) · Alternatives rejected · Risks/open questions' + (r.outcome === 'fix' ? ' · The change and how it was verified' : '') + '.');
    console.log('Every measured number must cite an F<n>.');
    console.log('— facts —'); for (const f of (r.facts || [])) console.log(`${f.id}: ${f.result}`);
    if (r.objections.length) { console.log('\n— objections to address —'); for (const o of r.objections) console.log(`[${o.seat}] ${o.note}`); }
    if (r.previous) console.log(`\n— previous version (v${r.version - 1}) —\n${r.previous}`);
    console.log('\n— final positions —'); for (const f of r.finals) console.log(`[${f.seat}] ${f.text}\n`);
    console.log('— tests —'); for (const t of r.tests) console.log(`[#${t.seq} ${t.tester}] ${t.request}\n  → ${short(t.result, 600)}`);
    console.log(`\nsubmit: farm meeting propose ${id} <document.md>`);
  }
  console.log(`\n— summary —\n${d.summary || '(none yet)'}`);
  console.log(`\n— last ${d.recent.length} messages —`);
  for (const m of d.recent) console.log(`[#${m.seq} ${m.from}${m.to ? ' → ' + m.to : ''}${m.kind !== 'message' ? ' · ' + m.kind : ''}] ${short(m.text)}`);
  console.log(`\nnext: farm meeting watch ${id} --after ${d.seq}`);
}

async function run() {
  if (cmd === 'start') { const { main } = await import('./farmd.ts'); return main(); }

  if (cmd === 'hooks' && ['install', 'uninstall', 'status'].includes(sub)) {
    const only = argv[2];
    const profiles = (await fetchClausona()).filter((a) => a.provider === 'claude' && a.configDir && (!only || a.id === only));
    if (!profiles.length) { console.error('No Claude profiles found via clausona.'); process.exit(1); }
    for (const p of profiles) {
      const dir = p.configDir as string;
      if (sub === 'install') { const r = installClaudeHooks(dir, p.id); console.log(`✓ ${p.id}: hooks installed in ${r.path}${r.backup ? ` (backup: ${r.backup})` : ''}`); }
      else if (sub === 'uninstall') { const r = uninstallClaudeHooks(dir); console.log(`${r.removed ? '✓ removed' : '· nothing to remove'} — ${p.id} (${r.path})`); }
      else { const f = join(dir, 'settings.json'); const on = existsSync(f) && readFileSync(f, 'utf8').includes(FARM_URL_PREFIX); console.log(`${on ? '●' : '○'} ${p.id}  ${on ? 'hooks installed' : 'no hooks'}  (${f})`); }
    }
    return;
  }

  if (cmd === 'run') {
    const { f } = flags(argv.slice(1));
    const body: any = { cwd: process.cwd() };
    for (const k of ['seat', 'provider', 'model', 'prompt', 'label', 'room', 'mode', 'account', 'requestId', 'bossKey', 'timeoutMs', 'effort']) if (typeof f[k] === 'string') body[k === 'account' ? 'accountId' : k] = f[k];
    if (typeof f.task === 'string') body.taskFile = f.task;
    if (typeof f.brief === 'string') body.briefFile = f.brief;
    if (typeof f.summary === 'string') body.brief = f.summary;
    // runs started from a Claude Code chat sit under that chat's boss on the board
    const bossSession = typeof f['boss-session'] === 'string' ? f['boss-session'] : process.env.CLAUDE_CODE_SESSION_ID;
    if (!body.bossKey && bossSession) body.bossSession = bossSession;
    for (const [k, key] of [['until', 'until'], ['done-file', 'doneFile'], ['done-cmd', 'doneCmd']] as const) if (typeof f[k] === 'string') body[key] = f[k];
    if (typeof f['max-turns'] === 'string') body.maxTurns = Number(f['max-turns']);
    if (typeof f['stop-at-quota'] === 'string') body.stopAtQuota = Number(f['stop-at-quota']);
    if (f['allow-fallback']) body.allowFallback = true;
    if (f.browser) body.browser = true;   // own tab in the shared farm browser for this run
    const res = await api('POST', '/runs', body);
    if (res.loop) {
      const l = res.loop;
      console.log(`loop ${l.id} · ${l.provider} · up to ${l.cond.maxTurns} turns${l.cond.stopAtQuota ? ` · stops at ${l.cond.stopAtQuota}% quota` : ''} · same session each turn${l.resumes ? '' : ' (not resumable: fresh session per turn)'}`);
      if (f.wait) {
        const { loop: done } = await api('GET', `/loops/${l.id}?wait=1`);
        console.log(`→ stopped: ${done.stopReason}${done.stopDetail ? ' · ' + done.stopDetail : ''} after ${done.turn} turn(s) · runs ${done.runIds.join(', ')}`);
      }
      return;
    }
    const { run } = res;
    console.log(`run ${run.id} · ${run.spec.provider}/${run.spec.model} · ${run.status}`);
    if (f.wait) {
      const { run: done } = await api('GET', `/runs/${run.id}?wait=1`);
      console.log(`→ ${done.status}${done.error ? ' · ' + done.error : ''}\n${done.finalText ?? ''}`);
      if (done.status === 'done' && looksUnfinished(done.finalText)) console.log('\nThis run stopped before finishing. Re-run with --until "<done marker>" [--done-file F] to keep it going in the same session.');
    }
    return;
  }
  if (cmd === 'runs') {
    const { runs } = await api('GET', '/runs');
    const now = Date.now();
    const fmtDur = (ms: number) => {
      const s = Math.max(0, Math.round(ms / 1000));
      return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60 ? (s % 60) + 's' : ''}`;
    };
    for (const r of runs) {
      const baseSt = r.phase ? `${r.status}/${r.phase}` : r.status;
      const st = r.flags?.spinning ? `${baseSt}+spinning` : baseSt;
      const age = fmtDur((r.endedAt ?? now) - r.startedAt);
      const prog = r.lastProgressAt ? `last progress ${fmtDur(now - r.lastProgressAt)} ago` : 'no progress';
      const att = `x${r.attempts ?? 1}`;
      const diag = r.diagnosis ? short(r.diagnosis.replace(/\s+/g, ' '), 60) : '';
      console.log(`${r.id}  ${st.padEnd(16)} ${age.padEnd(6)} ${prog.padEnd(24)} ${att.padEnd(4)} ${r.spec.provider}/${r.spec.model}  ${r.spec.label ?? ''}${diag ? '  ' + diag : ''}`);
    }
    return;
  }
  if (cmd === 'cancel') { console.log(await api('POST', sub?.startsWith('loop-') ? `/loops/${sub}/cancel` : `/runs/${sub}/cancel`, {})); return; }
  if (cmd === 'history') {
    const { f } = flags(argv.slice(1));
    const { runs } = await api('GET', `/runs/history?limit=${Number(f.limit) || 30}`);
    const when = (t: number) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    for (const r of runs) {
      if (f.failed && (r.status === 'done' || r.status === 'cancelled') && !r.unfinished) continue;
      const dur = r.durationMs != null ? `${Math.round(r.durationMs / 60000)}m` : '?';
      const why = [r.diagnosis, r.error, r.unfinished ? 'said not complete' : ''].filter(Boolean).join(' · ');
      console.log(`${when(r.startedAt).padEnd(16)} ${r.status.padEnd(9)} ${dur.padStart(4)}  ${`${r.provider}/${r.model}`.padEnd(34)} ${r.label ?? r.id}${why ? '  — ' + short(why.replace(/\s+/g, ' '), 90) : ''}`);
    }
    return;
  }
  if (cmd === 'browser') {
    // the shared farm browser: show (visible window, e.g. to log into YouTube), hide, status, stop
    const sub = argv[1] ?? 'status';
    if (!['show', 'hide', 'status', 'stop', 'start'].includes(sub)) { console.error('usage: farm browser show|hide|status|stop'); process.exit(1); }
    if ((sub === 'show' || sub === 'hide' || sub === 'stop') && !argv.includes('--force')) {
      const tabs = await fetch('http://127.0.0.1:4800/api/web/tabs').then((r) => r.json()).catch(() => ({ tabs: [] })) as { tabs: unknown[] };
      if (tabs.tabs?.length) { console.error(`not restarting the browser: ${tabs.tabs.length} agent tab(s) are open. Wait, or pass --force.`); process.exit(1); }
    }
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(join(import.meta.dirname, '..', 'skills', 'agent-farm', 'scripts', 'farm-brave.sh'), [sub], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }

  if (cmd === 'note') {
    const text = argv.slice(1).join(' ').trim();
    if (!text) { console.error('usage: farm note "what went wrong or what felt slow"'); process.exit(1); }
    const { note } = await api('POST', '/notes', { text });
    console.log(`✓ note #${note.id} saved`);
    return;
  }
  if (cmd === 'notes') {
    const { f } = flags(argv.slice(1));
    const { notes } = await api('GET', `/notes?limit=${Number(f.limit) || 30}`);
    for (const n of notes) console.log(`#${n.id}  ${new Date(n.ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}  ${n.text}`);
    return;
  }
  if (cmd === 'loops') {
    const { loops } = await api('GET', '/loops');
    for (const l of loops) console.log(`${l.id}  ${l.state.padEnd(8)} turn ${l.turn}/${l.cond.maxTurns}  ${l.stopReason ?? ''}${l.stopDetail ? ' (' + l.stopDetail + ')' : ''}  ${l.label}`);
    return;
  }

  if (cmd === 'idea') {
    const { pos, f } = flags(argv.slice(2));
    const id = pos[0];
    const line = (i: any) => `${i.id}  ${i.state.padEnd(11)} ${String(i.phase).padEnd(10)} ${String(i.ideas).padStart(3)} ideas · ${i.wildCards} wild cards  ${i.title}`;
    const waitDone = async (ideaId: string) => {
      for (;;) {
        const { idea } = await api('GET', `/ideas/${ideaId}`);
        if (idea.state !== 'running') return idea;
        await new Promise((r) => setTimeout(r, 10_000));
      }
    };
    const report = (i: any) => {
      console.log(line(i));
      if (i.error) console.log(`error: ${i.error}`);
      if (i.warning) console.log(`note: ${i.warning}`);
      if (i.outcomePath) console.log(`document: ${i.outcomePath}`);
    };
    switch (sub) {
      case 'start': {
        const cfg = JSON.parse(readFileSync(resolve(pos[0]), 'utf8'));
        cfg.cwd ??= process.cwd();
        const bossSession = typeof f['boss-session'] === 'string' ? f['boss-session'] : process.env.CLAUDE_CODE_SESSION_ID;
        if (!cfg.bossKey && bossSession) cfg.bossSession = bossSession;
        const { idea } = await api('POST', '/ideas', cfg);
        console.log(`Moonshot ${idea.id} started · ${idea.seats.map((x: any) => x.id).join(', ')} · ${idea.web ? 'web on' : 'no web'} · ${idea.collideRounds} collide round(s)`);
        if (!f.wait) { console.log(`check: farm idea show ${idea.id}`); return; }
        return report(await waitDone(idea.id));
      }
      case 'list': { const { ideas } = await api('GET', '/ideas'); for (const i of ideas) console.log(line(i)); if (!ideas.length) console.log('no Moonshot sessions yet'); return; }
      case 'show': { const { idea } = await api('GET', `/ideas/${id}`); if (f.doc && idea.outcome) console.log(idea.outcome); else report(idea); return; }
      case 'wait': return report(await waitDone(id));
      case 'cancel': { const r = await api('POST', `/ideas/${id}/cancel`, {}); console.log(r.cancelled ? `cancelled ${id}` : `${id} is not running`); return; }
    }
  }

  if (cmd === 'meeting') {
    const { pos, f } = flags(argv.slice(2));
    const id = pos[0];
    const command = (c: any) => api('POST', `/meetings/${id}/command`, { cmd: c, clientId: typeof f.client === 'string' ? f.client : undefined });
    switch (sub) {
      case 'start': {
        const cfg = JSON.parse(readFileSync(resolve(pos[0]), 'utf8'));
        cfg.cwd ??= process.cwd();
        const r = await api('POST', '/meetings', cfg);
        console.log(`meeting ${r.id} started · ${r.meeting.config.participants.map((p: any) => p.id).join(', ')}${r.meeting.config.testers.length ? ' · testers: ' + r.meeting.config.testers.map((t: any) => t.id).join(', ') : ''}`);
        console.log(`watch: farm meeting watch ${r.id}`);
        return;
      }
      case 'watch': {
        const q = new URLSearchParams({ timeout: String(f.timeout ?? 1500) }); if (typeof f.after === 'string') q.set('after', f.after);
        const r = await api('GET', `/meetings/${id}/digest?${q}`);
        printDigest(id, r.digest, r.meeting);
        return;
      }
      case 'fact': {
        const text = pos.slice(1).join(' '); if (!text) { console.error('fact needs text'); process.exit(1); }
        console.log(await command({ type: 'fact', text, ...(typeof f.cmd === 'string' ? { command: f.cmd } : {}), ...(typeof f.files === 'string' ? { files: f.files.split(',') } : {}) })); return;
      }
      case 'say': {
        const text = pos.slice(1).join(' ');
        if (!text) { console.error('say needs text'); process.exit(1); }
        console.log(await command({ type: 'say', text, from: f.as === 'user' ? 'user' : 'host', ...(typeof f.to === 'string' ? { to: f.to } : {}), mode: f.interrupt ? 'interrupt' : 'queue' }));
        return;
      }
      case 'hold': console.log(await command({ type: 'hold', ...(pos[1] ? { reason: pos.slice(1).join(' ') } : {}) })); return;
      case 'resume': console.log(await command({ type: 'resume' })); return;
      case 'continue': console.log(await command({ type: 'continue', ...(typeof f.limit === 'string' ? { limit: Number(f.limit) } : {}) })); return;
      case 'wrap': console.log(await command({ type: 'wrap' })); return;
      case 'propose': {
        const file = pos[1];
        if (!file) { console.error('propose needs <id> <plan.md>'); process.exit(1); }
        const text = readFileSync(resolve(file), 'utf8');
        console.log(await command({ type: 'propose', text }));
        return;
      }
      case 'end': console.log(await command({ type: 'end' })); return;
      case 'show': {
        const { meeting: m } = await api('GET', `/meetings/${id}`);
        const n = Number(f.last ?? 30);
        console.log(`${m.config.title} · ${m.state}${m.heldFrom ? ' [held during ' + m.heldFrom + ']' : ''}${m.holdReason ? ' (' + m.holdReason + ')' : ''} · round ${m.round} · ${m.counted}/${m.limit}`);
        for (const s of m.seats) console.log(`  ${s.id.padEnd(14)} ${s.state}${s.detail ? ' · ' + s.detail : ''}`);
        if (m.plan) {
          console.log(`  plan v${m.plan.version} (${m.plan.finalized ? 'FINALIZED' : 'signoff'}):`);
          for (const v of m.plan.votes) console.log(`    ${v.seat.padEnd(14)} ${v.vote.toUpperCase()}${v.note ? ' · ' + short(v.note, 200) : ''}`);
        }
        for (const msg of m.messages.slice(-n)) console.log(`[#${msg.seq} ${msg.from}${msg.to ? ' → ' + msg.to : ''}${msg.kind !== 'message' ? ' · ' + msg.kind : ''}] ${short(msg.text, 1200)}`);
        return;
      }
      case 'list': { const { meetings } = await api('GET', '/meetings'); for (const m of meetings) console.log(`${m.config.id}  ${m.state.padEnd(9)} ${m.counted}/${m.limit}  ${m.config.title}`); return; }
    }
  }
  if (cmd === 'meeting') console.log('farm meeting fact <id> "text" [--cmd "command"] [--files a,b]');
  console.log('usage: farm start | hooks … | run … | runs | history | loops | cancel <run-or-loop id> | note "…" | notes | meeting start|watch|fact|say|hold|resume|continue|wrap|propose|end|show|list | idea start|list|show|wait|cancel | browser show|hide|status');
}
run();
