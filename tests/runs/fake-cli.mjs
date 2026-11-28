#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);

function getArgs(flag) {
  const out = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag) out.push(args[i + 1]);
  }
  return out;
}

function hasFlag(flag) {
  return args.includes(flag);
}

function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const fixturePath = getArg('--fixture');
const delayMs = Number(getArg('--delay') ?? '5');
const exitCode = Number(getArg('--exit') ?? '0');
const stderrText = getArg('--stderr');
const hang = hasFlag('--hang');
const chunk = hasFlag('--chunk');
const ignoreSigint = hasFlag('--ignore-sigint');
const grandchildPidFile = getArg('--grandchild-pid');
const orphanPidFile = getArg('--orphan-pid');
const oversizedPrefixBytes = Number(getArg('--oversized-bytes') ?? '0');
const rawLines = getArgs('--line');

if (ignoreSigint) {
  process.on('SIGINT', () => {
    // Intentionally ignore SIGINT to exercise SIGTERM escalation.
  });
}

if (grandchildPidFile) {
  const gc = spawn(
    process.execPath,
    [
      '-e',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
      setInterval(() => {
        process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late' } } }) + '\\n');
      }, 25);
      `,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  let gcExited = false;
  gc.on('exit', () => {
    gcExited = true;
  });
  if (!ignoreSigint) {
    process.on('SIGINT', () => {
      if (gcExited) process.exit(0);
      gc.once('exit', () => process.exit(0));
    });
  }
}

if (orphanPidFile) {
  const orphan = spawn(
    process.execPath,
    [
      '-e',
      `
      const fs = require('node:fs');
      process.on('SIGINT', () => {});
      fs.writeFileSync(${JSON.stringify(orphanPidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
      `,
    ],
    { stdio: 'ignore' },
  );
  orphan.unref();
}

// A same-group `sleep` that inherits stdout, so the pipe stays open after this process exits.
const bgPidFile = getArg('--bg-pid');
if (bgPidFile) {
  const bg = spawn('sleep', ['60'], { stdio: ['ignore', 'inherit', 'inherit'] });
  fs.writeFileSync(bgPidFile, String(bg.pid));
}

if (stderrText) {
  process.stderr.write(stderrText);
}

async function run() {
  if (oversizedPrefixBytes > 0) {
    const chunkStr = 'x'.repeat(64 * 1024);
    let sent = 0;
    while (sent < oversizedPrefixBytes) {
      const piece = sent + chunkStr.length <= oversizedPrefixBytes ? chunkStr : 'x'.repeat(oversizedPrefixBytes - sent);
      if (!process.stdout.write(piece)) {
        await new Promise((r) => process.stdout.once('drain', r));
      }
      sent += piece.length;
    }
    process.stdout.write('\n');
  }

  for (const line of rawLines) {
    process.stdout.write(line + '\n');
  }

  if (fixturePath) {
    const lines = fs.readFileSync(fixturePath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      if (chunk && line.length > 10) {
        const mid = Math.floor(line.length / 2);
        process.stdout.write(line.slice(0, mid));
        await new Promise((r) => setTimeout(r, delayMs));
        process.stdout.write(line.slice(mid) + '\n');
      } else {
        process.stdout.write(line + '\n');
      }
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  if (hang) {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }

  await new Promise((r) => process.stdout.write('', r));
  process.exit(exitCode);
}

run();
