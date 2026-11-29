import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { denied } from '../runs/muse-code.ts';
import { museFs } from '../runs/muse-lib.ts';
import type { MeetingConfig } from '../core/contracts-s2.ts';

const secret = /(^|\/)(\.env[^/]*|[^/]*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\.json)?|\.npmrc|\.pypirc|\.netrc|secrets?\.(json|ya?ml|toml))$/i;

export function selectMuseFiles(cwd: string, paths: string[]): string[] {
  if (denied(resolve(cwd)) || denied(realpathSync(cwd))) throw new Error('project is blocked by codeDenyPaths');
  const selected: string[] = [];
  for (const item of paths) {
    let file = resolve(cwd, item);
    if (/\.(mp4|mov)$/i.test(file)) {
      const base = file.slice(0, -extname(file).length);
      const candidates = [`${base}-contact-sheet.jpg`, `${base}-contact-sheet.png`, `${base}.contact-sheet.jpg`, `${base}.contact-sheet.png`, join(dirname(file), 'contact-sheet.jpg'), join(dirname(file), 'contact-sheet.png')];
      file = candidates.find(p => { try { return statSync(p).isFile(); } catch { return false; } }) || '';
    }
    if (!file || secret.test(file)) continue;
    try {
      const real = realpathSync(file);
      if (secret.test(real) || /(?:^|[._-])(?:key|keys)(?:[._-]|$)/i.test(basename(real)) || denied(file) || denied(real)) continue;
      const st = statSync(real);
      const image = /\.(png|jpe?g|webp)$/i.test(real);
      if (!st.isFile() || st.size > (image ? 15 : 2) * 1024 ** 2) continue;
      if (!image && readFileSync(real).includes(0)) continue;
      selected.push(real);
    } catch { /* Missing or unreadable evidence is skipped. */ }
  }
  return [...new Set(selected)];
}

export async function uploadMuseMeetingFiles(cfg: MeetingConfig, upload = museFs): Promise<string> {
  const files = selectMuseFiles(cfg.cwd, cfg.evidenceFiles || []);
  const job = `meeting-${cfg.id.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const remote = `agent-farm-jobs/${job}`;
  const temp = mkdtempSync(join(tmpdir(), 'farm-meeting-'));
  try {
    const brief = join(temp, 'brief.txt');
    writeFileSync(brief, `Meeting: ${cfg.title}\nAgenda: ${cfg.agenda}\n\nHost notes:\n${cfg.evidence}\n`);
    await upload(['upload', brief, `${remote}/brief.txt`], 120_000);
    for (let i = 0; i < files.length; i++) await upload(['upload', files[i], `${remote}/${i + 1}-${basename(files[i])}`], 120_000);
    return `/home/hatch/${remote}`;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
