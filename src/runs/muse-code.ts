// Muse as a coding agent inside its own cloud VM. Packs the project (no ignored files or secrets), uploads it,
// has Muse edit and test it there, then downloads the diff to <cwd>/.farm/muse-runs/<job>/ for review.
// Nothing runs on this machine except packing; the patch is never applied automatically.
// Prints JSON lines like muse-ask.ts, plus {"type":"progress","text"} heartbeats.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, lstatSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { archive, emit, history, muse, museFs, newThread, repliesAfter, sleep, type Msg } from './muse-lib.ts';

const MAX_MS = Number(process.env.MUSE_MAX_MS || 1_800_000);
const POLL_MS = 15_000;
const HEARTBEAT_MS = 60_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const DONE = 'AGENT-FARM-DONE';
const SKIP_DIRS = new Set(['.git', 'node_modules', '.farm', 'dist', 'build', '.next', 'coverage', '.venv', 'venv', '__pycache__', '.cache']);
const SECRET = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\.json)?|\.npmrc|\.pypirc|\.netrc|secrets?\.(json|ya?ml|toml))$/i;

const run = (cmd: string, args: string[], cwd: string, input?: string) => new Promise<string>((ok, fail) => {
  const p = execFile(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) =>
    err ? fail(new Error(`${cmd} ${args[0]}: ${String(stderr || err.message).trim().split('\n').slice(-2).join(' ')}`)) : ok(stdout));
  if (input !== undefined) { p.stdin?.end(input); }
});

/** Paths under ~ that must never be sent to Muse (default: the SmileShape repos). */
export function denied(cwd: string): string | undefined {
  let deny = ['~/Documents/smileshape'];
  try {
    const acc = JSON.parse(readFileSync(join(homedir(), '.agent-farm/accounts.json'), 'utf8')).accounts.find((a: { id: string }) => a.id === 'muse');
    if (Array.isArray(acc?.codeDenyPaths)) deny = acc.codeDenyPaths;
  } catch { /* defaults */ }
  const abs = resolve(cwd);
  return deny.map((d: string) => resolve(d.replace(/^~(?=\/|$)/, homedir()))).find((d) => abs === d || abs.startsWith(d + sep));
}

// Exactly which files may leave this machine: git's own list (tracked + untracked-but-not-ignored), or an explicit
// manifest (.farm/muse-include, one path per line) for non-git projects. Secrets and big files are always dropped.
async function listFiles(cwd: string): Promise<string[]> {
  let files: string[];
  const manifest = join(cwd, '.farm', 'muse-include');
  if (existsSync(manifest)) {
    files = readFileSync(manifest, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
      .map((f) => relative(cwd, resolve(cwd, f))).filter((f) => f && !f.startsWith('..'));
  } else {
    try {
      files = (await run('git', ['ls-files', '-z', '-co', '--exclude-standard'], cwd)).split('\0').filter(Boolean);
    } catch {
      throw new Error(`${cwd} is not a git repository: list the files Muse may receive in .farm/muse-include (one path per line)`);
    }
  }
  return files.filter((f) => {
    if (f.split('/').some((p) => SKIP_DIRS.has(p)) || SECRET.test(f)) return false;
    try { const s = lstatSync(join(cwd, f)); return s.isFile() && s.size <= MAX_FILE_BYTES; } catch { return false; }
  });
}

function scripts(J: string) {
  const setup = `set -e
J=${J}
rm -rf "$J/repo" && mkdir -p "$J/repo" && tar --no-same-owner -xzf "$J/repo.tgz" -C "$J/repo"
cd "$J/repo" && git init -q && git add -A && git -c user.email=farm@local -c user.name=agent-farm commit -qm baseline
echo "ready: $(git ls-files | wc -l) files in $J/repo"
`;
  const finish = `set -e
J=${J}
cd "$J/repo" && git add -A
git diff --cached --binary HEAD > "$J/result.patch"
git diff --cached --stat HEAD > "$J/result.stat"
printf '{"done":true,"files":%s}\\n' "$(git diff --cached --name-only HEAD | wc -l)" > "$J/done.json"
echo "recorded: $(wc -c < "$J/result.patch") bytes of changes"
`;
  return { setup, finish };
}

async function main() {
  const sep = process.argv.indexOf('--');
  if (sep < 0) throw new Error('usage: <script> -- <prompt>');
  const prompt = process.argv.slice(sep + 1).join(' ').trim();
  if (!prompt) throw new Error('no prompt');
  const cwd = process.cwd();
  const blocked = denied(cwd);
  if (blocked) throw new Error(`refusing to send ${cwd} to Muse: it is under ${blocked} (codeDenyPaths on the muse entry in ~/.agent-farm/accounts.json)`);
  const job = (process.env.MUSE_JOB || `job-${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, '_');
  const J = `/home/hatch/agent-farm-jobs/${job}`, R = `agent-farm-jobs/${job}`;
  emit({ type: 'init' });

  // 1. pack
  const files = await listFiles(cwd);
  if (!files.length) throw new Error('nothing to send: no files found');
  // Record exactly what leaves this machine before anything is uploaded.
  const out = join(cwd, '.farm', 'muse-runs', job);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'uploaded.txt'), files.join('\n') + '\n');
  let uploaded = false;
  const work = join(tmpdir(), `farm-muse-${job}`);
  mkdirSync(work, { recursive: true });
  try {
    const tgz = join(work, 'repo.tgz');
    await run('tar', ['-czf', tgz, '--null', '-T', '-'], cwd, files.join('\0') + '\0');
    const size = statSync(tgz).size;
    if (size > MAX_ARCHIVE_BYTES) throw new Error(`project archive is ${(size / 1e6).toFixed(1)} MB (limit ${MAX_ARCHIVE_BYTES / 1e6} MB)`);
    const { setup, finish } = scripts(J);
    writeFileSync(join(work, 'setup.sh'), setup); writeFileSync(join(work, 'finish.sh'), finish);
    emit({ type: 'progress', text: `uploading ${files.length} files (${(size / 1024).toFixed(0)} KB) to Muse's VM` });

    // 2. upload
    await museFs(['delete', R]).catch(() => {});
    uploaded = true;
    await museFs(['upload', tgz, `${R}/repo.tgz`]);
    await museFs(['upload', join(work, 'setup.sh'), `${R}/setup.sh`]);
    await museFs(['upload', join(work, 'finish.sh'), `${R}/finish.sh`]);

    // 3. task
    const t = await newThread();
    const task = `You are working as a coding agent in your own Linux VM. A copy of the user's project is at ${J}/repo.
1. First run: bash ${J}/setup.sh
2. Then do this task in ${J}/repo:
${prompt}
3. Use your shell: read the code, edit files, and run the project's own tests or checks. Work only inside ${J}. Do not push, publish, email or upload the code anywhere.
4. When you are finished, run: bash ${J}/finish.sh  (it records your changes; it is required).
5. Reply with a short summary: what you changed, which tests you ran and their results, and anything unfinished. End the reply with the line ${DONE}`;
    const before = (await history(t, 5).catch(() => [] as Msg[])).reduce((m, x) => Math.max(m, x.seq), 0);
    // --wait 0 returns before the message is delivered; a short wait keeps the connection open until it lands.
    await muse(['send', task, '--thread', t, '--wait', '60'], 120_000);
    emit({ type: 'progress', text: 'task sent; Muse is working in its VM' });

    // 4. wait for finish.sh (done.json) and the summary
    const started = Date.now(), deadline = started + MAX_MS;
    let last = before, beat = 0, nudged = false, sawDone = false;
    const texts: string[] = [];
    while (Date.now() < deadline) {
      await sleep(POLL_MS);
      try {
        for (const m of repliesAfter(await history(t, 20), last)) {
          texts.push(m.text); emit({ type: 'text', text: m.text }); last = m.seq;
          if (m.text.includes(DONE)) sawDone = true;
        }
      } catch { /* transient */ }
      const done = await museFs(['stat', `${R}/done.json`], 120_000).catch(() => ({ missing: true }));
      const recorded = !('missing' in done);
      if (recorded && sawDone) break;
      if (sawDone && !recorded && !nudged) {
        nudged = true;
        await muse(['send', `Please run: bash ${J}/finish.sh  (it records your changes), then reply ${DONE}.`, '--thread', t, '--wait', '60'], 120_000).catch(() => {});
      }
      if (Date.now() - beat >= HEARTBEAT_MS) { beat = Date.now(); emit({ type: 'progress', text: `Muse working · ${Math.round((Date.now() - started) / 60_000)} min${recorded ? ' · changes recorded' : ''}` }); }
    }
    const recorded = !('missing' in (await museFs(['stat', `${R}/done.json`], 120_000).catch(() => ({ missing: true }))));
    if (!recorded) throw new Error(`Muse did not record its changes within ${Math.round(MAX_MS / 60_000)} min (no done.json). Last reply: ${(texts.at(-1) ?? 'none').slice(0, 300)}`);

    // 5. download for review; never applied automatically

    await museFs(['download', `${R}/result.patch`, join(out, 'result.patch')]);
    await museFs(['download', `${R}/result.stat`, join(out, 'result.stat')]).catch(() => {});
    const summary = texts.join('\n\n').replace(DONE, '').trim();
    writeFileSync(join(out, 'summary.md'), `# Muse run ${job}\n\n## Task\n\n${prompt}\n\n## Muse's summary\n\n${summary || '(none)'}\n`);
    const patch = join(out, 'result.patch');
    const empty = statSync(patch).size === 0;
    let check = 'no changes';
    if (!empty) {
      check = existsSync(join(cwd, '.git')) || (await run('git', ['rev-parse', '--git-dir'], cwd).then(() => true, () => false))
        ? await run('git', ['apply', '--check', patch], cwd).then(() => 'applies cleanly', (e: Error) => `does NOT apply cleanly: ${e.message}`)
        : 'not a git repo: review and apply by hand';
    }
    const stat = existsSync(join(out, 'result.stat')) ? readFileSync(join(out, 'result.stat'), 'utf8').trim() : '';
    await archive(t);
    emit({ type: 'result', text: [
      summary || '(Muse sent no summary)', '',
      `Patch: ${patch} (${check})`, stat ? `\n${stat}` : '',
      empty ? '' : `\nReview, then apply with: git apply ${patch}`,
    ].join('\n').trim() });
  } finally {
    rmSync(work, { recursive: true, force: true });
    // Remove the project copy from Muse's VM on success and failure alike.
    if (uploaded) await museFs(['delete', R], 120_000).catch((e: Error) => emit({ type: 'progress', text: `could not remove ${J} from Muse's VM: ${e.message}` }));
  }
}

// Only when executed as a script, never on import (importing must not upload or send anything).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { emit({ type: 'error', error: err instanceof Error ? err.message : String(err) }); process.exit(1); });
}
