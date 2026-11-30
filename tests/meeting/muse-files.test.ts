import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { selectMuseFiles, uploadMuseMeetingFiles } from '../../src/meeting/muse-files.ts';
import type { MeetingConfig } from '../../src/core/contracts-s2.ts';

it('selects safe evidence and uploads the brief and contact sheet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muse-meeting-'));
  try {
    for (const f of ['readme.txt', '.env.local', 'private.key', 'clip.mp4', 'clip-contact-sheet.png']) writeFileSync(join(dir, f), 'data');
    const files = selectMuseFiles(dir, ['readme.txt', '.env.local', 'private.key', 'clip.mp4']);
    assert.deepEqual(files.map(x => x.slice(dir.length + 1)), ['readme.txt', 'clip-contact-sheet.png']);
    const calls: string[][] = [];
    const cfg = { cwd: dir, id: 'one', title: 'T', agenda: 'A', evidence: 'E', evidenceFiles: ['readme.txt'] } as MeetingConfig;
    const path = await uploadMuseMeetingFiles(cfg, async args => { calls.push(args); return {}; });
    assert.equal(path, '/home/hatch/agent-farm-jobs/meeting-one');
    assert.equal(calls.length, 2);
    await assert.rejects(() => uploadMuseMeetingFiles(cfg, async () => { throw Error('offline'); }), /offline/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
