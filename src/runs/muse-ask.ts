// Ask Meta Muse (muse.ai web agent, via muse-cli) one question in a fresh side chat and print JSON lines:
// {"type":"init"} · {"type":"text","text"} per reply · {"type":"result","text"} · {"type":"error","error"}.
// Muse is an agent, so it may send several replies (e.g. "looking that up…" then the answer): wait until the chat is quiet.
import { archive, emit, history, muse, newThread, repliesAfter, sleep, type Msg } from './muse-lib.ts';

const QUIET_MS = Number(process.env.MUSE_QUIET_MS || 20_000);
const MAX_MS = Number(process.env.MUSE_MAX_MS || 600_000);
const POLL_MS = 5_000;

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
  let last = sent.reply.seq, quietSince = Date.now();
  const deadline = Date.now() + MAX_MS;
  while (Date.now() - quietSince < QUIET_MS && Date.now() < deadline) {
    await sleep(POLL_MS);
    let fresh: Msg[];
    try { fresh = repliesAfter(await history(t, 10), last); } catch { continue; }
    for (const m of fresh) { texts.push(m.text); emit({ type: 'text', text: m.text }); last = m.seq; quietSince = Date.now(); }
  }
  emit({ type: 'result', text: texts.join('\n\n') });
  await archive(t);
}

// Only when executed as a script, never on import (importing must not upload or send anything).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { emit({ type: 'error', error: err instanceof Error ? err.message : String(err) }); process.exit(1); });
}
