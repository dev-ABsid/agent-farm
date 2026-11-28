// Ask Meta Muse (muse.ai web agent, via muse-cli) one question in a fresh side chat and print JSON lines:
// {"type":"init"} · {"type":"text","text"} per reply · {"type":"result","text"} · {"type":"error","error"}.
// Muse is an agent, so it may send several replies (e.g. "looking that up…" then the answer): wait until the chat is quiet.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CLI = process.env.MUSE_CLI || join(homedir(), '.local/bin/muse-cli');
const QUIET_MS = Number(process.env.MUSE_QUIET_MS || 20_000);
const MAX_MS = Number(process.env.MUSE_MAX_MS || 600_000);
const POLL_MS = 5_000;

type Msg = { seq: number; role: string; text: string };
const emit = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Muse's VM sleeps when idle and the gateway answers 502 until it is woken: wake it and retry once.
async function muse(args: string[], timeoutMs = 300_000): Promise<unknown> {
  try { return await museOnce(args, timeoutMs); } catch (err) {
    if (!/502|WebSocket upgrade|vm.*(asleep|sleep|starting)/i.test(String((err as Error).message))) throw err;
    await museOnce(['wake'], 120_000).catch(() => {});
    await sleep(5_000);
    return museOnce(args, timeoutMs);
  }
}

function museOnce(args: string[], timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(CLI, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout).trim();
      try { return resolve(JSON.parse(text)); } catch { /* not JSON */ }
      const why = `${String(stderr).trim() || text || (err ? err.message : 'no output')}`.split('\n').slice(-3).join(' ');
      reject(new Error(/expired|log ?in|hatch_sess|auth/i.test(why) ? `muse login expired — sign in at https://muse.ai in Firefox, then re-export the cookies (${why})` : why));
    });
  });
}

// One side chat per run: concurrent runs must not read each other's replies or share history.
async function thread(): Promise<string> {
  const title = `Agent Farm · ${(process.env.MUSE_TITLE || 'run').slice(0, 60)}`;
  const r = await muse(['session-start', '--title', title]) as { session_id?: string };
  if (!r.session_id) throw new Error('could not create a Muse side chat');
  return r.session_id;
}

const archive = (t: string) => muse(['session-archive', t], 60_000).catch(() => { /* best effort */ });

async function main() {
  const prompt = process.argv.slice(process.argv.indexOf('--') + 1).join(' ');
  if (!prompt.trim()) throw new Error('no prompt');
  emit({ type: 'init' });
  const t = await thread();
  const sent = await muse(['send', prompt, '--thread', t, '--wait', String(Math.round(MAX_MS / 1000))], MAX_MS + 30_000) as { reply?: Msg | null };
  if (!sent.reply) throw new Error('Muse did not reply in time');
  const texts = [sent.reply.text];
  emit({ type: 'text', text: sent.reply.text });
  let last = sent.reply.seq, quietSince = Date.now();
  const deadline = Date.now() + MAX_MS;
  while (Date.now() - quietSince < QUIET_MS && Date.now() < deadline) {
    await sleep(POLL_MS);
    let hist: Msg[];
    try { hist = await muse(['history', '--thread', t, '--limit', '10'], 60_000) as Msg[]; } catch { continue; }
    const fresh = (Array.isArray(hist) ? hist : []).filter((m) => m.seq > last && m.role === 'assistant' && m.text).sort((a, b) => a.seq - b.seq);
    for (const m of fresh) { texts.push(m.text); emit({ type: 'text', text: m.text }); last = m.seq; quietSince = Date.now(); }
  }
  emit({ type: 'result', text: texts.join('\n\n') });
  await archive(t);
}

main().catch((err) => { emit({ type: 'error', error: err instanceof Error ? err.message : String(err) }); process.exit(1); });
