// Compact Agent Farm status for chat: bosses, who needs you, accounts, runs, meetings.
// Usage: node status.mjs [--all]   (--all also lists idle subagents)
const BASE = `http://127.0.0.1:${process.env.FARM_PORT || 4800}`;
const all = process.argv.includes('--all');

const get = async (p) => {
  const r = await fetch(BASE + p);
  if (!r.ok) throw new Error(`${p} → HTTP ${r.status}`);
  return r.json();
};
const ago = (t) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`;
};
const until = (iso) => {
  if (!iso) return '';
  const m = Math.round((Date.parse(iso) - Date.now()) / 60000);
  return m <= 0 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${(m / 60).toFixed(1)}h` : `${(m / 1440).toFixed(1)}d`;
};
const cut = (s, n = 60) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

let state, runs = [], meetings = [], captchas = [], unfinished = [];
try {
  [state, { runs = [] } = {}, { meetings = [] } = {}, { captchas = [], unfinished = [] } = {}] = await Promise.all([
    get('/state'), get('/api/runs').catch(() => ({})), get('/api/meetings').catch(() => ({})), get('/api/needs').catch(() => ({})),
  ]);
} catch (e) {
  console.log(`farmd is not answering on ${BASE} (${e.cause?.code || e.message}). Run ensure-farmd.sh.`);
  process.exit(2);
}

const agents = state.agents.filter((a) => !a.ended);
const bosses = agents.filter((a) => a.isBoss);
const waiting = agents.filter((a) => a.status === 'waiting');
const busy = (a) => ['working', 'thinking', 'waiting'].includes(a.status);

console.log(`Agent Farm · ${BASE}/?live · ${agents.length} live agents · ${agents.filter(busy).length} busy · ${bosses.length} bosses`);

if (waiting.length || captchas.length || unfinished.length) {
  console.log('\nWAITING ON YOU');
  for (const c of captchas) console.log(`  CAPTCHA ${c.id} on ${c.site} · holding ${c.owners.join(', ')} · ${ago(c.openedAt)} · solve: farm captcha open ${c.id}, then farm captcha solved ${c.id}`);
  for (const a of waiting) console.log(`  ${a.name} (${a.accountId}) · ${cut(a.lastTool?.summary || a.task, 70)}`);
  for (const u of unfinished) console.log(`  ${u.runId} ${cut(u.label, 40)} stopped before finishing ${ago(u.endedAt)} ago · re-run with --until to keep it going`);
}

console.log('\nBOSSES');
for (const b of bosses.sort((x, y) => y.lastEventAt - x.lastEventAt)) {
  const team = agents.filter((a) => a.bossKey === b.key);
  console.log(`  ${b.name.padEnd(10)} ${b.accountId.padEnd(15)} ${b.status.padEnd(8)} ${ago(b.lastEventAt).padStart(5)} ago · team ${team.filter(busy).length}/${team.length} busy · ${cut(b.title || b.task, 50)}`);
}

const subs = agents.filter((a) => !a.isBoss && (all || busy(a)));
if (subs.length) {
  console.log(all ? '\nSUBAGENTS & RUNS' : '\nBUSY SUBAGENTS & RUNS');
  for (const a of subs) {
    const tok = a.tokens.in + a.tokens.out;
    console.log(`  ${a.name.padEnd(8)} ${a.status.padEnd(8)} ${(a.agentType || a.model || '').padEnd(22)} ${tok ? `${Math.round(tok / 1000)}k tok` : ''} · ${cut(a.lastTool?.summary || a.task, 50)}`);
  }
}

console.log('\nACCOUNTS (% used per window; Claude/GPT/AGY = 5-hour session · weekly, Cursor = monthly)');
for (const a of state.accounts) {
  const q = a.quota || {};
  const pct = (w) => (w?.usedPercent == null ? '  –' : `${String(Math.round(w.usedPercent)).padStart(3)}%`);
  const name = (w, d) => w?.label || d;
  const reset = q.session?.resetsAt ? ` · ${name(q.session, 'session')} resets in ${until(q.session.resetsAt)}` : '';
  const windows = q.session || q.weekly ? `${name(q.session, '5h')} ${pct(q.session)} · ${name(q.weekly, 'week')} ${pct(q.weekly)}` : 'no usage feed';
  console.log(`  ${(a.label || a.id).padEnd(13)} ${a.enabled === false ? 'OFF' : 'on '} ${windows}  ${q.state || ''}${reset}${a.note ? ' · ' + a.note : ''}`);
}

// Same pick as the ★ best badge on the board (shared code in ~/agent-farm/ui/use-score.js).
try {
  const { homedir } = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  await import(pathToFileURL(`${process.env.FARM_REPO || `${homedir()}/agent-farm`}/ui/use-score.js`).href);
  const U = globalThis.AgentFarmUseScore, now = Date.now();
  const b = U.best(state.accounts.map((x) => U.fromState(x, now)), now);
  if (b) console.log(`  ★ Best backup to use now: ${b.acc.label} · ${Math.round(b.wk)}% of ${b.lg.label} left, ${b.lg.noReset ? 'no reset' : `resets in ${until(new Date(b.lg.resetAt).toISOString())}`} (~${Math.round(b.perDay)}%/day to spend)${b.five ? ` · 5h ${Math.round(b.hr)}% left` : ''}`);
} catch { /* board-only feature; status still works without it */ }

const active = runs.filter((r) => r.status === 'running');
if (active.length) {
  console.log('\nRUNNING (farm run)');
  for (const r of active) console.log(`  ${r.id} ${r.spec.provider}/${r.spec.model} · ${r.phase || ''} · ${ago(r.startedAt)} · ${cut(r.spec.label, 40)}`);
}
const open = meetings.filter((m) => m && !['wrapped', 'finalized', 'ended'].includes(m.state));
if (open.length) {
  console.log('\nMEETINGS');
  for (const m of open) console.log(`  ${m.config.id} ${m.state} · round ${m.round} · ${m.counted}/${m.limit} · ${cut(m.config.title, 50)}`);
}
