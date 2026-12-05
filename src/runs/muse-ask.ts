// Ask Meta Muse (muse.ai web agent, via muse-cli) one question in a fresh side chat and print JSON lines:
// {"type":"init"} · {"type":"text","text"} per reply · {"type":"result","text"} · {"type":"error","error"}.
// Muse is an agent, so it may send several replies (e.g. "looking that up…" then the answer): wait until the chat is quiet
// (minutes, not seconds, after a "working on it" note), sending progress heartbeats meanwhile.
import { archive, emit, history, muse, newThread, repliesAfter, sleep, type Msg } from './muse-lib.ts';

const QUIET_MS = Number(process.env.MUSE_QUIET_MS || 20_000);
const WORKING_QUIET_MS = Number(process.env.MUSE_WORKING_QUIET_MS || 480_000);
const MAX_MS = Number(process.env.MUSE_MAX_MS || 600_000);
const POLL_MS = 5_000;
const HEARTBEAT_MS = 60_000;

// "I'm researching this, I'll bring back a report" is a status note, not the answer: Muse keeps working for minutes.
const WORKING_RE = /\b(i'?m|i am) (now )?(researching|looking|digging|working|building|putting|pulling|writing|drafting|checking|gathering|compiling|searching|reading|on it)\b|\b(i'?ll|i will|let me) (bring|send|share|report|get back|come back|put together|pull together|write|build|look|dig|research|check)\b|\b(hang tight|stand by|give me (a|some) (moment|minute|few))\b|\bon it\b/i;
export const looksInProgress = (text: string) => text.length < 900 && WORKING_RE.test(text);

async function main() {
  const sep = process.argv.indexOf('--');
  if (sep < 0) throw new Error('usage: <script> -- <prompt>');
  const prompt = process.argv.slice(sep + 1).join(' ');
  if (!prompt.trim()) throw new Error('no prompt');
  emit({ type: 'init' });
  const t = await newThread();
  const sent = await muse(['send', prompt, '--thread', t, '--wait', String(Math.round(MAX_MS / 1000))], MAX_MS + 30_000) as { reply?: Msg | null };
  if (!sent.reply) throw new Error('Muse did not reply in time');
  const texts = [sent.reply.text];
  emit({ type: 'text', text: sent.reply.text });
  let last = sent.reply.seq, quietSince = Date.now(), beat = Date.now();
  const deadline = Date.now() + MAX_MS;
  const quietFor = () => (looksInProgress(texts[texts.length - 1]) ? WORKING_QUIET_MS : QUIET_MS);
  while (Date.now() - quietSince < quietFor() && Date.now() < deadline) {
    await sleep(POLL_MS);
    if (Date.now() - beat >= HEARTBEAT_MS) { beat = Date.now(); emit({ type: 'progress', text: 'Muse is still working' }); }
    let fresh: Msg[];
    try { fresh = repliesAfter(await history(t, 10), last); } catch { continue; }
    for (const m of fresh) { texts.push(m.text); emit({ type: 'text', text: m.text }); last = m.seq; quietSince = Date.now(); }
  }
  // archive only once Muse has gone quiet; a chat cut off at the deadline stays open so the answer can still land
  emit({ type: 'result', text: texts.join('\n\n') });
  if (Date.now() < deadline) await archive(t);
}

// Only when executed as a script, never on import (importing must not upload or send anything).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { emit({ type: 'error', error: err instanceof Error ? err.message : String(err) }); process.exit(1); });
}
