import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentRecord } from '../../src/core/types.ts';
import { startServer } from '../../src/server/http.ts';
import { createStore } from '../../src/server/store.ts';

interface SseEvent {
  id?: string;
  event?: string;
  data: string;
}

function makeAgent(key: string, name = 'Atlas'): AgentRecord {
  return {
    key,
    provider: 'claude',
    accountId: 'claude:default',
    sessionId: 's1',
    isBoss: true,
    name,
    status: 'working',
    statusSince: 1_700_000_000_000,
    lastEventAt: 1_700_000_000_000,
    lastEventTs: 1_700_000_000_000,
    files: [],
    tokens: { in: 1, out: 2, cacheRead: 0, cacheWrite: 0 },
    ended: false,
  };
}

function openSse(
  port: number,
  path: string,
  headers?: Record<string, string>
): {
  waitHeaders: Promise<{ status: number; headers: http.IncomingHttpHeaders }>;
  nextEvent: (timeoutMs?: number) => Promise<SseEvent>;
  close: () => void;
} {
  let req!: http.ClientRequest;
  let resRef: http.IncomingMessage | null = null;
  let buf = '';
  const events: SseEvent[] = [];
  const waiters: Array<{ resolve: (ev: SseEvent) => void; reject: (err: Error) => void }> = [];

  function flushFrames() {
    while (true) {
      const idx = buf.indexOf('\n\n');
      if (idx === -1) break;
      const rawFrame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (rawFrame.startsWith(':')) continue; // comment/heartbeat
      const ev: SseEvent = { data: '' };
      const dataLines: string[] = [];
      for (const line of rawFrame.split('\n')) {
        if (line.startsWith('id:')) ev.id = line.slice(3).trim();
        else if (line.startsWith('event:')) ev.event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      ev.data = dataLines.join('\n');
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(ev);
      else events.push(ev);
    }
  }

  const waitHeaders = new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    req = http.get(
      {
        host: '127.0.0.1',
        port,
        path,
        headers: { host: `localhost:${port}`, ...headers },
      },
      (res) => {
        resRef = res;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          flushFrames();
        });
        res.on('error', (err) => {
          while (waiters.length) waiters.shift()!.reject(err);
        });
        resolve({ status: res.statusCode ?? 0, headers: res.headers });
      }
    );
    req.on('error', reject);
  });

  function nextEvent(timeoutMs = 3000): Promise<SseEvent> {
    if (events.length > 0) {
      return Promise.resolve(events.shift()!);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
      }, timeoutMs);
      const wrappedResolve = (ev: SseEvent) => {
        clearTimeout(timer);
        resolve(ev);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  function close() {
    resRef?.destroy();
    req.destroy();
  }

  return { waitHeaders, nextEvent, close };
}

function rawRequest(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string | Buffer }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe('http server', () => {
  it('5. /state allows localhost/127.0.0.1/[::1], rejects evil.com with 403, no CORS headers', async () => {
    const uiDir = mkdtempSync(join(tmpdir(), 'farm-ui-'));
    const store = createStore(':memory:');
    const srv = await startServer({
      store,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      onHook: () => {},
    });
    try {
      const m1 = store.commitAgent(makeAgent('claude:claude:default:s1'));
      const ok = await rawRequest(srv.port, {
        path: '/state',
        headers: { host: `localhost:${srv.port}` },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers['access-control-allow-origin'], undefined);
      const state = JSON.parse(ok.body) as { cursor: number; agents: AgentRecord[] };
      assert.equal(state.cursor, m1.seq);
      assert.equal(state.agents.length, 1);

      const okIp6 = await rawRequest(srv.port, {
        path: '/state',
        headers: { host: `[::1]:${srv.port}` },
      });
      assert.equal(okIp6.status, 200);

      const bad = await rawRequest(srv.port, {
        path: '/state',
        headers: { host: 'evil.com' },
      });
      assert.equal(bad.status, 403);
      assert.equal(bad.headers['access-control-allow-origin'], undefined);

      const badSub = await rawRequest(srv.port, {
        path: '/state',
        headers: { host: 'localhost.evil.com' },
      });
      assert.equal(badSub.status, 403);
    } finally {
      await srv.close();
      store.close();
      rmSync(uiDir, { recursive: true, force: true });
    }
  });

  it('6. SSE replays earlier messages with ?after=0 then streams live ones in order with no duplicates', async () => {
    const uiDir = mkdtempSync(join(tmpdir(), 'farm-ui-'));
    const store = createStore(':memory:');
    const srv = await startServer({
      store,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      onHook: () => {},
    });
    const sse = openSse(srv.port, '/events?after=0');
    try {
      const m1 = store.commitFeed({ kind: 'info', text: 'first' });
      const m2 = store.commitFeed({ kind: 'info', text: 'second' });

      const hdr = await sse.waitHeaders;
      assert.equal(hdr.status, 200);
      assert.match(String(hdr.headers['content-type']), /^text\/event-stream/);
      assert.equal(hdr.headers['cache-control'], 'no-cache');

      const ev1 = await sse.nextEvent();
      const ev2 = await sse.nextEvent();
      assert.equal(ev1.id, String(m1.seq));
      assert.equal(ev1.event, 'feed');
      assert.deepEqual(JSON.parse(ev1.data), m1.data);
      assert.equal(ev2.id, String(m2.seq));

      // Publish m2 again (simulate duplicate publish) and m3 live: only m3 should arrive.
      srv.broadcaster.publish(m2);
      const m3 = store.commitFeed({ kind: 'done', text: 'third' });
      srv.broadcaster.publish(m3);

      const ev3 = await sse.nextEvent();
      assert.equal(ev3.id, String(m3.seq));
      assert.deepEqual(JSON.parse(ev3.data), m3.data);
    } finally {
      sse.close();
      await srv.close();
      store.close();
      rmSync(uiDir, { recursive: true, force: true });
    }
  });

  it('7. SSE sends resync frame when after is too old, then continues live', async () => {
    const uiDir = mkdtempSync(join(tmpdir(), 'farm-ui-'));
    const store = createStore(':memory:', { retainMessages: 2 });
    const srv = await startServer({
      store,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      onHook: () => {},
    });
    for (let i = 1; i <= 4; i++) {
      store.commitFeed({ kind: 'info', text: `m${i}` });
    }
    const sse = openSse(srv.port, '/events?after=0');
    try {
      await sse.waitHeaders;
      const resync = await sse.nextEvent();
      assert.equal(resync.event, 'resync');
      assert.deepEqual(JSON.parse(resync.data), {});

      const m5 = store.commitFeed({ kind: 'info', text: 'live-after-resync' });
      srv.broadcaster.publish(m5);
      const liveEv = await sse.nextEvent();
      assert.equal(liveEv.id, String(m5.seq));
      assert.deepEqual(JSON.parse(liveEv.data), m5.data);
    } finally {
      sse.close();
      await srv.close();
      store.close();
      rmSync(uiDir, { recursive: true, force: true });
    }
  });

  it('8. POST /hooks/:provider/:accountId decodes params, returns 204 immediately, ignores bad JSON, rejects >1MB with 413', async () => {
    const uiDir = mkdtempSync(join(tmpdir(), 'farm-ui-'));
    const store = createStore(':memory:');
    const received: Array<{ provider: string; accountId: string; body: unknown }> = [];
    const srv = await startServer({
      store,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      onHook: (provider, accountId, body) => {
        received.push({ provider, accountId, body });
      },
    });
    try {
      const payload = { hook_event_name: 'SessionStart', session_id: 's1' };
      const resOk = await rawRequest(srv.port, {
        method: 'POST',
        path: '/hooks/claude/claude%3Adefault',
        headers: { host: `localhost:${srv.port}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(resOk.status, 204);
      assert.equal(received.length, 1);
      assert.deepEqual(received[0], {
        provider: 'claude',
        accountId: 'claude:default',
        body: payload,
      });

      for (const [path, headers, status] of [
        ['/hooks/claude/default', { origin: 'https://evil.example', 'content-type': 'application/json' }, 403],
        ['/hooks/claude/default', { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, 403],
        ['/hooks/claude/default', { 'content-type': 'text/plain' }, 415],
        ['/hooks/claude/bad%20account', { 'content-type': 'application/json' }, 400],
      ] as const) {
        const rejected = await rawRequest(srv.port, { method: 'POST', path, headers: { host: `localhost:${srv.port}`, ...headers }, body: '{}' });
        assert.equal(rejected.status, status);
      }
      assert.equal(received.length, 1);

      const resBadJson = await rawRequest(srv.port, {
        method: 'POST',
        path: '/hooks/claude/claude%3Adefault',
        headers: { host: `localhost:${srv.port}`, 'content-type': 'application/json' },
        body: '{not valid json',
      });
      assert.equal(resBadJson.status, 204);
      assert.equal(received.length, 1);

      const twoMb = Buffer.alloc(2 * 1024 * 1024, 'a');
      const resTooLarge = await rawRequest(srv.port, {
        method: 'POST',
        path: '/hooks/claude/claude%3Adefault',
        headers: { host: `localhost:${srv.port}`, 'content-type': 'application/json' },
        body: twoMb,
      });
      assert.equal(resTooLarge.status, 413);
      assert.equal(received.length, 1);
    } finally {
      await srv.close();
      store.close();
      rmSync(uiDir, { recursive: true, force: true });
    }
  });

  it('9. Static serving serves / -> index.html, MIME types, and rejects traversal with 404', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'farm-static-'));
    const uiDir = join(parent, 'ui');
    mkdirSync(uiDir);
    writeFileSync(join(parent, 'secret'), 'top-secret');
    writeFileSync(join(uiDir, 'index.html'), '<h1>Farm</h1>');
    writeFileSync(join(uiDir, 'app.js'), 'console.log(1);');
    writeFileSync(join(uiDir, 'style.css'), 'body{}');
    writeFileSync(join(uiDir, 'icon.svg'), '<svg/>');
    writeFileSync(join(uiDir, 'data.json'), '{}');

    const store = createStore(':memory:');
    const srv = await startServer({
      store,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      onHook: () => {},
    });
    try {
      const idx = await rawRequest(srv.port, { path: '/', headers: { host: `localhost:${srv.port}` } });
      assert.equal(idx.status, 200);
      assert.match(String(idx.headers['content-type']), /^text\/html/);
      assert.equal(idx.body, '<h1>Farm</h1>');

      const js = await rawRequest(srv.port, { path: '/app.js', headers: { host: `localhost:${srv.port}` } });
      assert.equal(js.status, 200);
      assert.match(String(js.headers['content-type']), /^application\/javascript/);

      const css = await rawRequest(srv.port, { path: '/style.css', headers: { host: `localhost:${srv.port}` } });
      assert.equal(css.status, 200);
      assert.match(String(css.headers['content-type']), /^text\/css/);

      const svg = await rawRequest(srv.port, { path: '/icon.svg', headers: { host: `localhost:${srv.port}` } });
      assert.equal(svg.status, 200);
      assert.match(String(svg.headers['content-type']), /^image\/svg\+xml/);

      const trav1 = await rawRequest(srv.port, { path: '/../secret', headers: { host: `localhost:${srv.port}` } });
      assert.equal(trav1.status, 404);

      const trav2 = await rawRequest(srv.port, { path: '/%2e%2e/secret', headers: { host: `localhost:${srv.port}` } });
      assert.equal(trav2.status, 404);

      const missing = await rawRequest(srv.port, { path: '/nope.html', headers: { host: `localhost:${srv.port}` } });
      assert.equal(missing.status, 404);
    } finally {
      await srv.close();
      store.close();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('10. Reconnect race: continuous publishing while client reconnects with Last-Event-ID receives every seq once', async () => {
    const uiDir = mkdtempSync(join(tmpdir(), 'farm-ui-'));
    const store = createStore(':memory:');
    const srv = await startServer({
      store,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      onHook: () => {},
    });

    const totalMessages = 80;
    let nextPublish = 0;
    const publisher = setInterval(() => {
      if (nextPublish >= totalMessages) {
        clearInterval(publisher);
        return;
      }
      nextPublish += 1;
      const msg = store.commitFeed({ kind: 'info', text: `tick-${nextPublish}` });
      srv.broadcaster.publish(msg);
    }, 1);

    try {
      const seenSeqs: number[] = [];

      // First connection: read first 15 messages, then disconnect.
      const sse1 = openSse(srv.port, '/events?after=0');
      await sse1.waitHeaders;
      while (seenSeqs.length < 15) {
        const ev = await sse1.nextEvent();
        seenSeqs.push(Number(ev.id));
      }
      const lastSeen = seenSeqs[seenSeqs.length - 1];
      sse1.close();

      // Reconnect while publisher is actively committing & broadcasting.
      const sse2 = openSse(srv.port, '/events', { 'Last-Event-ID': String(lastSeen) });
      await sse2.waitHeaders;
      while (seenSeqs.length < totalMessages) {
        const ev = await sse2.nextEvent(5000);
        seenSeqs.push(Number(ev.id));
      }
      sse2.close();

      assert.equal(seenSeqs.length, totalMessages);
      assert.deepEqual(
        seenSeqs,
        Array.from({ length: totalMessages }, (_, i) => i + 1)
      );
    } finally {
      clearInterval(publisher);
      await srv.close();
      store.close();
      rmSync(uiDir, { recursive: true, force: true });
    }
  });

  it('handles chunked >1MB POST with 413 and drops stalled SSE clients exceeding 1MB buffer', async () => {
    const uiDir = mkdtempSync(join(tmpdir(), 'farm-ui-'));
    const store = createStore(':memory:');
    let hookCalls = 0;
    const srv = await startServer({
      store,
      host: '127.0.0.1',
      port: 0,
      uiDir,
      onHook: () => {
        hookCalls += 1;
      },
    });

    try {
      // Chunked > 1MB request without Content-Length header
      const chunkedStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: srv.port,
            method: 'POST',
            path: '/hooks/claude/claude%3Adefault',
            headers: {
              host: `localhost:${srv.port}`,
              'transfer-encoding': 'chunked',
              'content-type': 'application/json',
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on('error', () => {
          // Ignore EPIPE/ECONNRESET if server closes after 413
        });
        req.write(Buffer.alloc(600 * 1024, 'x'));
        req.write(Buffer.alloc(600 * 1024, 'y'));
        req.end();
        setTimeout(() => reject(new Error('chunked 413 timeout')), 3000).unref();
      });
      assert.equal(chunkedStatus, 413);
      assert.equal(hookCalls, 0);

      // Slow SSE client whose socket is paused so kernel/socket buffer fills > 1MB
      const rawSock = net.connect(srv.port, '127.0.0.1');
      await new Promise<void>((resolve) => rawSock.once('connect', resolve));
      rawSock.pause();
      rawSock.write(`GET /events HTTP/1.1\r\nHost: localhost:${srv.port}\r\n\r\n`);

      // Wait until server registers the SSE client
      const deadline = Date.now() + 2000;
      while (srv.broadcaster.clientCount() < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(srv.broadcaster.clientCount(), 1);

      const bigText = 'z'.repeat(64 * 1024);
      for (let i = 1; i <= 40 && srv.broadcaster.clientCount() > 0; i++) {
        srv.broadcaster.publish({ seq: i, type: 'feed', data: { kind: 'info', text: bigText } });
      }
      assert.equal(srv.broadcaster.clientCount(), 0);
      rawSock.destroy();
    } finally {
      await srv.close();
      store.close();
      rmSync(uiDir, { recursive: true, force: true });
    }
  });
});
