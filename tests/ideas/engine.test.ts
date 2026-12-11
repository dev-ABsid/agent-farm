import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunRecord } from '../../src/core/contracts-s2.ts';
import { createIdeaEngine, ideaSummary, type IdeaConfig } from '../../src/ideas/engine.ts';

const seat = (id: string) => ({ id, name: id.toUpperCase(), alias: id, provider: 'claude', model: 'm', accountId: 'claude:default' });

function reply(prompt: string, seatId: string): string {
  if (prompt.includes('IDEA SESSION, ROUND 1')) return `## Sparks\n1. fact (https://${seatId}.example/a)\n2. other (https://shared.example/b)\n3. third (https://shared2.example/c)\n## Could not open\n- none\n## Ideas\n### IDEA: ${seatId} one\nbody one long enough\n### IDEA: ${seatId} two\nbody two long enough\n`;
  if (prompt.includes('IDEA SESSION, COLLIDE')) return `### IDEA: ${seatId} mash\nmashed body text\nBuilt from: #1 + #2\n### IDEA: ${seatId} mutant\nmutated body text\nBuilt from: #1, mutated`;
  if (prompt.includes('IDEA SESSION, CHAMPION')) return `## Best bets\n- #1 a: works\n- #2 b: works\n## Wild cards\n### 1. #3 x\nWhy it could be the one: big\n### 2. #4 y\nWhy it could be the one: big\n### 3. #5 z\nWhy it could be the one: big`;
  if (prompt.includes('IDEA SESSION, SHORTLIST')) return `# Shortlist\n## Solid\n### Night shift (#1)\nDo it. Source https://a.example/a\n# Not picked\n- #2: costs too much for one shop`;
  return '';
}

function harness(dir: string, opts: { failSeat?: string } = {}) {
  const runs = new Map<string, RunRecord>(), bodies: Record<string, unknown>[] = [];
  let n = 0;
  return {
    bodies,
    deps: {
      dir,
      startRun: async (body: Record<string, unknown>) => {
        bodies.push(body);
        const id = `run-${++n}`, s = String(body.seat);
        const failed = s === opts.failSeat;
        const rec = { id, spec: { provider: 'claude', model: 'm', accountId: 'claude:default', cwd: dir, requestId: id, mode: body.mode, promptChars: 0 },
          status: failed ? 'failed' : 'done', startedAt: 0, endedAt: 1, attempts: 1, tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
          finalText: failed ? '' : reply(String(body.prompt), s) } as unknown as RunRecord;
        runs.set(id, rec);
        return { ...rec, status: 'running' } as RunRecord;
      },
      waitRun: async (id: string) => runs.get(id)!,
      cancelRun: () => true,
      random: () => 0,
    },
  };
}

const cfg = (cwd: string, over: Partial<IdeaConfig> = {}): IdeaConfig => ({
  id: 'idea-t1', title: 'Library visits', problem: 'Visits dropped.', seats: [seat('a'), seat('b'), seat('c')], writer: seat('a'),
  places: ['library journals'], web: true, collideRounds: 2, cwd, ...over,
});

async function settle(engine: ReturnType<typeof createIdeaEngine>, id: string) {
  for (let i = 0; i < 200 && engine.get(id)!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
  return engine.get(id)!;
}

describe('moonshot engine', () => {
  it('runs scout → collide → champion → shortlist and writes one document', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-')), cwd = mkdtempSync(join(tmpdir(), 'tt-cwd-'));
    try {
      const h = harness(dir);
      const engine = createIdeaEngine(h.deps);
      engine.start(cfg(cwd));
      const s = await settle(engine, 'idea-t1');
      assert.equal(s.state, 'done', s.error);
      assert.equal(s.ideas.length, 6 + 6 + 6);
      assert.deepEqual(s.wildCards.map((w) => w.n).sort(), [3, 4, 5]);
      assert.equal(new Set(s.wildCards.map((w) => w.seat)).size, 3);
      assert.equal(s.notPicked[2], 'costs too much for one shop');
      assert.ok(h.bodies.every((b) => b.room === 'moonshot'));
      assert.equal(h.bodies.filter((b) => b.mode === 'research').length, 3 + 3 + 1, 'scout, widened collide 1 and the writer search the web');
      assert.equal(s.widened, true);
      assert.match(String(h.bodies[0].prompt), /Places worth checking too: library journals/);
      const doc = readFileSync(join(cwd, '.farm', 'ideas', 'idea-t1', 'outcome.md'), 'utf8');
      assert.match(doc, /## Shortlist/);
      assert.match(doc, /## Wild cards[\s\S]*Championed by/);
      assert.match(doc, /## Graveyard[\s\S]*#2 a two\*\* \(A, scout\): costs too much for one shop/);
      assert.match(doc, /## Sources by agent/);
      assert.equal(ideaSummary(s).byRound['collide 2'], 6);
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); }
  });

  it('keeps going when one seat fails, and stays offline without web', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-')), cwd = mkdtempSync(join(tmpdir(), 'tt-cwd-'));
    try {
      const h = harness(dir, { failSeat: 'c' });
      const engine = createIdeaEngine(h.deps);
      engine.start(cfg(cwd, { web: false, collideRounds: 1 }));
      const s = await settle(engine, 'idea-t1');
      assert.equal(s.state, 'done', s.error);
      assert.equal(s.ideas.length, 4 + 4);
      assert.ok(h.bodies.every((b) => b.mode === 'text'));
      assert.ok(s.runs.some((r) => r.seat === 'c' && r.status === 'failed'));
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); }
  });

  it('fails when the scout round brings back almost nothing, and marks running sessions interrupted after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-')), cwd = mkdtempSync(join(tmpdir(), 'tt-cwd-'));
    try {
      const h = harness(dir, { failSeat: 'a' });
      const engine = createIdeaEngine(h.deps);
      engine.start(cfg(cwd, { seats: [seat('a'), seat('a2')].map((x) => ({ ...x, alias: 'a' })) }));
      const s = await settle(engine, 'idea-t1');
      assert.equal(s.state, 'failed');
      assert.match(s.error ?? '', /only 0 ideas/);
      const stale = JSON.parse(readFileSync(join(dir, 'idea-t1.json'), 'utf8'));
      stale.state = 'running';
      writeFileSync(join(dir, 'idea-t1.json'), JSON.stringify(stale));
      assert.equal(createIdeaEngine(h.deps).get('idea-t1')!.state, 'interrupted');
      assert.equal(existsSync(join(cwd, '.farm', 'ideas', 'idea-t1', 'outcome.md')), false);
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); }
  });
  it('a seat whose run met a captcha waits for the user, then runs that step again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-')), cwd = mkdtempSync(join(tmpdir(), 'tt-cwd-'));
    try {
      const h = harness(dir);
      let held = true, gates = 0;
      const engine = createIdeaEngine({ ...h.deps,
        metCaptcha: (id: string) => id === 'run-1',
        holdGate: async (owner: string) => { if (owner !== 'idea:idea-t1') throw new Error(owner); gates++; while (held && gates > 3) await new Promise((r) => setTimeout(r, 5)); },
      });
      engine.start(cfg(cwd));
      await new Promise((r) => setTimeout(r, 30));
      held = false;
      const s = await settle(engine, 'idea-t1');
      assert.equal(s.state, 'done');
      const scouts = h.bodies.filter((b) => String(b.label).endsWith('scout'));
      assert.equal(scouts.length, 4);   // three seats, and seat a once more after its captcha
      assert.equal(scouts.filter((b) => b.seat === 'a').length, 2);
      assert.ok(h.bodies.every((b) => b.owner === 'idea:idea-t1'));
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); }
  });
});
