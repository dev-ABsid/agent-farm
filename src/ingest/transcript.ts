import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CreateTranscriptTailer, TailCheckpoint, TailPollResult, TailRecord } from '../core/contracts.ts';
import type { TokenCounts } from '../core/types.ts';

const LRU_LIMIT = 5000;
const HASH_WINDOW = 256;

function sha256(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function readSlice(fd: number, start: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const n = fs.readSync(fd, buf, bytesRead, length - bytesRead, start + bytesRead);
    if (n === 0) break;
    bytesRead += n;
  }
  return buf.subarray(0, bytesRead);
}

function computeWindowHashes(fd: number, offset: number): { prefixHash: string; tailHash: string } {
  if (offset <= 0) return { prefixHash: '', tailHash: '' };
  const prefixLen = Math.min(offset, HASH_WINDOW);
  const prefixHash = sha256(readSlice(fd, 0, prefixLen));
  const tailStart = Math.max(0, offset - HASH_WINDOW);
  const tailLen = offset - tailStart;
  // Re-read from the file ending at offset so tailHash covers the full 256-byte window even on small appends.
  const tailHash = sha256(readSlice(fd, tailStart, tailLen));
  return { prefixHash, tailHash };
}

function deriveFallbackSessionId(filePath: string): string {
  const base = path.basename(filePath);
  if (base.endsWith('.jsonl') && base.length > '.jsonl'.length) {
    return base.slice(0, -'.jsonl'.length);
  }
  return `p:${sha256(path.resolve(filePath))}`;
}

function canonicalize(val: unknown): unknown {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => canonicalize(item));
  const obj = val as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) {
    if (k === 'uuid' || k === 'timestamp') continue;
    const v = obj[k];
    if (v !== undefined) {
      out[k] = canonicalize(v);
    }
  }
  return out;
}

function emptyResult(checkpoint: TailCheckpoint = { inode: 0, offset: 0 }, onCommit?: () => void): TailPollResult {
  let committed = false;
  return {
    records: [],
    messages: 0,
    skipped: { malformed: 0, weakId: 0 },
    checkpoint,
    commit() {
      if (committed) return;
      committed = true;
      onCommit?.();
    },
  };
}

/**
 * Incremental JSONL transcript reader with two-phase poll/commit,
 * prefixHash+tailHash reset detection, and deterministic per-record event IDs.
 */
export const createTranscriptTailer: CreateTranscriptTailer = (cp) => {
  const seenByPath = new Map<string, Map<string, true>>();

  function getSeen(filePath: string): Map<string, true> {
    let seen = seenByPath.get(filePath);
    if (!seen) {
      seen = new Map();
      seenByPath.set(filePath, seen);
    }
    return seen;
  }

  function markSeen(seen: Map<string, true>, key: string): void {
    if (seen.has(key)) {
      seen.delete(key);
    } else if (seen.size >= LRU_LIMIT) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.set(key, true);
  }

  return {
    poll(filePath: string, agentKey = 'default'): TailPollResult {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        return emptyResult();
      }

      const inode = Number(stat.ino);
      const size = Number(stat.size);
      const prev = cp.getCheckpoint(filePath);

      let fd: number | undefined;
      try {
        fd = fs.openSync(filePath, 'r');

        let reset = !prev || prev.inode !== inode || size < prev.offset;
        if (!reset && prev && prev.offset > 0) {
          const cur = computeWindowHashes(fd, prev.offset);
          if (
            (prev.prefixHash && prev.prefixHash !== cur.prefixHash) ||
            (prev.tailHash && prev.tailHash !== cur.tailHash)
          ) {
            reset = true;
          }
        }

        const offset = reset ? 0 : prev!.offset;
        const stableSessionId = prev?.sessionId && prev.sessionId.length > 0 ? prev.sessionId : undefined;

        const noCompleteLine = (): TailPollResult => {
          const hashes = offset === 0 ? { prefixHash: '', tailHash: '' } : computeWindowHashes(fd!, offset);
          const nextCp: TailCheckpoint = {
            inode,
            offset,
            ...hashes,
            ...(stableSessionId !== undefined ? { sessionId: stableSessionId } : {}),
          };
          return emptyResult(nextCp, () => {
            if (reset) seenByPath.delete(filePath);
            if (
              !prev ||
              prev.inode !== inode ||
              prev.offset !== offset ||
              prev.prefixHash !== nextCp.prefixHash ||
              prev.tailHash !== nextCp.tailHash ||
              prev.sessionId !== nextCp.sessionId
            ) {
              cp.setCheckpoint(filePath, nextCp);
            }
          });
        };

        if (size === offset) {
          return noCompleteLine();
        }

        const slice = readSlice(fd, offset, size - offset);
        const lastNewline = slice.lastIndexOf(0x0a);
        if (lastNewline === -1) {
          return noCompleteLine();
        }

        const newOffset = offset + lastNewline + 1;
        const hashes = computeWindowHashes(fd, newOffset);
        const text = slice.subarray(0, lastNewline).toString('utf8');
        const lines = text.split('\n');

        let derivedSessionId: string | undefined;
        let malformed = 0;
        let weakId = 0;
        const candidates: Array<{ dedupeKey: string; tokens: TokenCounts; model?: string }> = [];

        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;

          let obj: unknown;
          try {
            obj = JSON.parse(line);
          } catch {
            malformed += 1;
            continue;
          }

          if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
            malformed += 1;
            continue;
          }
          const rec = obj as Record<string, unknown>;

          if (derivedSessionId === undefined && typeof rec.sessionId === 'string' && rec.sessionId.length > 0) {
            derivedSessionId = rec.sessionId;
          }

          if (rec.type !== 'assistant') continue;
          const msg = rec.message;
          if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) continue;
          const m = msg as Record<string, unknown>;

          const usage = m.usage;
          if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) continue;
          const u = usage as Record<string, unknown>;

          const msgId = typeof m.id === 'string' && m.id.length > 0 ? m.id : '';
          const reqId = typeof rec.requestId === 'string' ? rec.requestId : '';
          let dedupeKey: string;
          if (msgId) {
            dedupeKey = `m:${msgId}:${reqId}`;
          } else {
            // Identical ID-less records with the same requestId and content are treated as producer retries and collapse.
            const contentHash = sha256(JSON.stringify(canonicalize(rec)));
            dedupeKey = `h:${reqId}:${contentHash}`;
            weakId += 1;
          }

          const tokens: TokenCounts = {
            in: num(u.input_tokens),
            out: num(u.output_tokens),
            cacheRead: num(u.cache_read_input_tokens),
            cacheWrite: num(u.cache_creation_input_tokens),
          };
          const model = typeof m.model === 'string' && m.model.length > 0 ? m.model : undefined;
          candidates.push(model !== undefined ? { dedupeKey, tokens, model } : { dedupeKey, tokens });
        }

        const sessionId = stableSessionId ?? derivedSessionId ?? deriveFallbackSessionId(filePath);
        const existingSeen = reset ? undefined : seenByPath.get(filePath);
        const batchSeen = new Set<string>();
        const newKeys: string[] = [];
        const records: TailRecord[] = [];

        for (const c of candidates) {
          if (existingSeen?.has(c.dedupeKey) || batchSeen.has(c.dedupeKey)) continue;
          batchSeen.add(c.dedupeKey);
          newKeys.push(c.dedupeKey);
          records.push({
            eventId: `usage:${agentKey}:${sessionId}:${c.dedupeKey}`,
            tokens: c.tokens,
            ...(c.model !== undefined ? { model: c.model } : {}),
          });
        }

        const nextCp: TailCheckpoint = { inode, offset: newOffset, ...hashes, sessionId };
        let committed = false;

        return {
          records,
          messages: records.length,
          skipped: { malformed, weakId },
          checkpoint: nextCp,
          commit() {
            if (committed) return;
            committed = true;
            if (reset) {
              seenByPath.delete(filePath);
            }
            const seen = getSeen(filePath);
            for (const k of newKeys) {
              markSeen(seen, k);
            }
            cp.setCheckpoint(filePath, nextCp);
          },
        };
      } catch {
        return emptyResult();
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // ignore close error
          }
        }
      }
    },
  };
};
