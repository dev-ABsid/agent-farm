import { readFile, realpath, stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Broadcaster, ServerDeps, StartServer } from '../core/contracts.ts';
import type { FarmMessage } from '../core/types.ts';

const ALLOWED_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 15_000;
const REPLAY_BATCH_LIMIT = 1000;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

interface SseClient {
  res: http.ServerResponse;
  lastSentSeq: number;
  replaying: boolean;
  queue: FarmMessage[];
  writeFalseCount: number;
  closed: boolean;
}

function isAllowedHost(hostHeader: string | string[] | undefined): boolean {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) {
    return false;
  }
  return ALLOWED_HOST_RE.test(hostHeader);
}

function formatSseFrame(msg: FarmMessage): string {
  return `id: ${msg.seq}\nevent: ${msg.type}\ndata: ${JSON.stringify(msg.data)}\n\n`;
}

function sendText(res: http.ServerResponse, status: number, body: string, extraHeaders?: Record<string, string>): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders });
  res.end(body);
}

function parseResumeAfter(req: http.IncomingMessage, searchParams: URLSearchParams): number | null {
  const lastEventHeader = req.headers['last-event-id'];
  const rawLastEvent = Array.isArray(lastEventHeader) ? lastEventHeader[0] : lastEventHeader;
  const candidate = rawLastEvent ?? searchParams.get('after');
  if (candidate === null || candidate === undefined) return null;
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed)) return null;
  return parsed;
}

function parseHookRoute(rawPath: string): { provider: string; accountId: string } | null {
  const parts = rawPath.split('/');
  if (parts.length !== 4 || parts[0] !== '' || parts[1] !== 'hooks') {
    return null;
  }
  if (!parts[2] || !parts[3]) {
    return null;
  }
  try {
    return {
      provider: decodeURIComponent(parts[2]),
      accountId: decodeURIComponent(parts[3]),
    };
  } catch {
    return null;
  }
}

export const startServer: StartServer = async (deps: ServerDeps) => {
  const host = deps.host ?? '127.0.0.1';
  const port = deps.port ?? 4800;
  const uiRoot = path.resolve(deps.uiDir);
  let realUiRootPromise: Promise<string> | null = null;

  function getRealUiRoot(): Promise<string> {
    if (!realUiRootPromise) {
      realUiRootPromise = realpath(uiRoot).catch(() => uiRoot);
    }
    return realUiRootPromise;
  }

  const clients = new Set<SseClient>();

  function dropClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    try {
      client.res.destroy();
    } catch {
      // Ignore socket close errors.
    }
  }

  function writeToClient(client: SseClient, chunk: string): boolean {
    if (client.closed || client.res.writableEnded || client.res.destroyed) {
      dropClient(client);
      return false;
    }
    try {
      const ok = client.res.write(chunk);
      if (!ok) {
        client.writeFalseCount += 1;
        const buffered = Math.max(
          client.res.writableLength,
          client.res.socket ? client.res.socket.writableLength : 0
        );
        if (buffered > MAX_SSE_BUFFER_BYTES || (client.writeFalseCount > 64 && buffered > MAX_SSE_BUFFER_BYTES / 2)) {
          dropClient(client);
          return false;
        }
      } else {
        client.writeFalseCount = 0;
      }
      return true;
    } catch {
      dropClient(client);
      return false;
    }
  }

  function deliverMessage(client: SseClient, msg: FarmMessage): void {
    if (client.closed || msg.seq <= client.lastSentSeq) {
      return;
    }
    if (writeToClient(client, formatSseFrame(msg))) {
      client.lastSentSeq = msg.seq;
    }
  }

  const broadcaster: Broadcaster = {
    publish(msg: FarmMessage): void {
      for (const client of clients) {
        if (client.closed) continue;
        if (client.replaying) {
          client.queue.push(msg);
        } else {
          deliverMessage(client, msg);
        }
      }
    },
    publishEphemeral(type: string, data: unknown): void {
      const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const client of clients) {
        if (client.closed || client.replaying) continue;
        writeToClient(client, frame);
      }
    },
    clientCount(): number {
      return clients.size;
    },
  };

  const heartbeatTimer = setInterval(() => {
    for (const client of clients) {
      writeToClient(client, ': ping\n\n');
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  function handleSse(req: http.IncomingMessage, res: http.ServerResponse, searchParams: URLSearchParams): void {
    const after = parseResumeAfter(req, searchParams);

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.flushHeaders();

    const client: SseClient = {
      res,
      lastSentSeq: after ?? -1,
      replaying: true,
      queue: [],
      writeFalseCount: 0,
      closed: false,
    };

    // Subscribe before reading stored messages so concurrent publishes are buffered without gaps.
    clients.add(client);

    const onDisconnect = () => dropClient(client);
    req.on('close', onDisconnect);
    res.on('close', onDisconnect);
    res.on('error', onDisconnect);
    res.on('drain', () => {
      client.writeFalseCount = 0;
    });

    if (after !== null) {
      let cursor = after;
      while (!client.closed) {
        const batch = deps.store.messagesSince(cursor, REPLAY_BATCH_LIMIT);
        if (batch === null) {
          writeToClient(client, 'event: resync\ndata: {}\n\n');
          break;
        }
        if (batch.length === 0) {
          break;
        }
        for (const msg of batch) {
          deliverMessage(client, msg);
          if (client.closed) break;
        }
        if (batch.length < REPLAY_BATCH_LIMIT) {
          break;
        }
        cursor = batch[batch.length - 1].seq;
      }
    }

    client.replaying = false;
    if (!client.closed && client.queue.length > 0) {
      for (const msg of client.queue) {
        deliverMessage(client, msg);
      }
    }
    client.queue.length = 0;
  }

  function handleHookPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    provider: string,
    accountId: string
  ): void {
    if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) { sendText(res, 415, 'JSON only'); req.resume(); return; }
    if (!/^[A-Za-z0-9:._-]{1,64}$/.test(accountId)) { sendText(res, 400, 'Invalid account'); req.resume(); return; }
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
        sendText(res, 413, 'Payload Too Large', { connection: 'close' });
        res.once('finish', () => req.destroy());
        req.resume();
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (tooLarge || settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        tooLarge = true;
        settled = true;
        chunks.length = 0;
        sendText(res, 413, 'Payload Too Large', { connection: 'close' });
        res.once('finish', () => req.destroy());
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge || settled) return;
      settled = true;
      res.writeHead(204);
      res.end();

      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        const parsed: unknown = JSON.parse(raw);
        deps.onHook(provider, accountId, parsed);
      } catch {
        // Invalid JSON or hook handler error is ignored after 204.
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      if (!res.headersSent) {
        sendText(res, 400, 'Bad Request');
      }
    });
  }

  /** /api/* — JSON actions for the UI and the `farm` CLI (added by the boss).
   *  No login (user decision). Browser CSRF is blocked invisibly: mutations must be JSON
   *  (forces a CORS preflight that we never answer) and any Origin header must be localhost. */
  function handleApi(req: http.IncomingMessage, res: http.ServerResponse, method: string, rawPath: string, query: URLSearchParams): void {
    const sendJson = (status: number, body: unknown) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) return sendJson(403, { error: 'origin' });
    if (method !== 'GET' && !String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(415, { error: 'json only' });
    const chunks: Buffer[] = []; let size = 0; let aborted = false;
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX_BODY_BYTES) { aborted = true; sendJson(413, { error: 'too large' }); req.destroy(); } else chunks.push(c); });
    req.on('end', async () => {
      if (aborted) return;
      let body: unknown = undefined;
      if (chunks.length) { try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return sendJson(400, { error: 'bad json' }); } }
      try {
        const out = await deps.api!(method, rawPath.slice(4), body, Object.fromEntries(query));
        sendJson(out.status, out.body);
      } catch (err) {
        sendJson(500, { error: err instanceof Error ? err.message : 'error' });
      }
    });
  }

  async function handleStatic(req: http.IncomingMessage, res: http.ServerResponse, rawPath: string): Promise<void> {
    if (rawPath.includes('\0')) {
      sendText(res, 404, 'Not Found');
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      sendText(res, 404, 'Not Found');
      return;
    }

    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      sendText(res, 404, 'Not Found');
      return;
    }

    if (rawPath.split('/').some((seg) => seg === '..') || decodedPath.split('/').some((seg) => seg === '..')) {
      sendText(res, 404, 'Not Found');
      return;
    }

    const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    if (rel.length === 0) {
      sendText(res, 404, 'Not Found');
      return;
    }

    const candidate = path.resolve(uiRoot, rel);
    if (!candidate.startsWith(uiRoot + path.sep)) {
      sendText(res, 404, 'Not Found');
      return;
    }

    try {
      const [realRoot, realTarget, info] = await Promise.all([
        getRealUiRoot(),
        realpath(candidate),
        stat(candidate),
      ]);
      if (!realTarget.startsWith(realRoot + path.sep) || !info.isFile()) {
        sendText(res, 404, 'Not Found');
        return;
      }

      const ext = path.extname(realTarget).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const content = await readFile(realTarget);
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, {
        'content-type': contentType,
        'content-length': String(content.byteLength),
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    } catch {
      sendText(res, 404, 'Not Found');
    }
  }

  const server = http.createServer((req, res) => {
    if (!isAllowedHost(req.headers.host)) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const searchParams = new URLSearchParams(qIdx === -1 ? '' : rawUrl.slice(qIdx + 1));
    const method = req.method ?? 'GET';

    if (method === 'GET' && rawPath === '/state') {
      const payload = JSON.stringify(deps.store.snapshot());
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(payload);
      return;
    }

    if (method === 'GET' && rawPath === '/events') {
      handleSse(req, res, searchParams);
      return;
    }

    if (rawPath.startsWith('/api/') && deps.api) {
      handleApi(req, res, method, rawPath, searchParams);
      return;
    }

    if (rawPath.startsWith('/hooks/') && (req.headers.origin !== undefined || (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'none'))) { sendText(res, 403, 'Forbidden'); req.resume(); return; }

    if (method === 'POST') {
      const hookRoute = parseHookRoute(rawPath);
      if (hookRoute) {
        handleHookPost(req, res, hookRoute.provider, hookRoute.accountId);
        return;
      }
      sendText(res, 404, 'Not Found');
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      void handleStatic(req, res, rawPath);
      return;
    }

    sendText(res, 404, 'Not Found');
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const addr = server.address() as AddressInfo;

  return {
    broadcaster,
    port: addr.port,
    async close(): Promise<void> {
      clearInterval(heartbeatTimer);
      for (const client of [...clients]) {
        client.closed = true;
        try {
          client.res.end();
          client.res.socket?.destroy();
        } catch {
          // Ignore errors when closing SSE sockets.
        }
      }
      clients.clear();

      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      });
    },
  };
};
