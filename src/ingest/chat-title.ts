// Chat title of a Claude Code session, as shown in the IDE/CLI session list.
// Claude Code appends `{"type":"ai-title","aiTitle":"…"}` (auto-generated) and
// `{"type":"custom-title","customTitle":"…"}` (user rename) lines to the session transcript.
// A user rename wins over the AI title; the latest line of each kind wins.
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';

const TAIL_BYTES = 512 * 1024;

/** Extract the chat title from transcript text (pure). */
export function chatTitleFromText(text: string): string | undefined {
  let custom: string | undefined, ai: string | undefined;
  for (const line of text.split('\n')) {
    if (!line.includes('-title"')) continue;
    if (!/"type"\s*:\s*"(custom-title|ai-title)"/.test(line)) continue;
    try {
      const j = JSON.parse(line) as { type?: string; customTitle?: unknown; aiTitle?: unknown };
      if (j.type === 'custom-title' && typeof j.customTitle === 'string' && j.customTitle.trim()) custom = j.customTitle.trim();
      if (j.type === 'ai-title' && typeof j.aiTitle === 'string' && j.aiTitle.trim()) ai = j.aiTitle.trim();
    } catch { /* partial first line of the tail window, or malformed */ }
  }
  return custom ?? ai;
}

/** Read the chat title from the last 512 KB of a transcript file (whole file when smaller). */
export function readChatTitle(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return chatTitleFromText(buf.toString('utf8'));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}
