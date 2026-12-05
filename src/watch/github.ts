// Pure GitHub notification helpers and read-only guard for Watchtower.
import type { CardKind, WatchCard } from './engine.ts';

export type GhResult = { code: number; stdout: string; stderr: string };

export interface GhNotification {
  id: string;
  reason: string;
  updated_at: string;
  repository: { full_name: string };
  subject: { title: string; type: string; url: string | null; latest_comment_url: string | null };
}

export const KIND_BY_REASON: Record<string, CardKind> = {
  mention: 'mention',
  team_mention: 'mention',
  review_requested: 'review',
  assign: 'assign',
  ci_activity: 'ci',
};

const REASON_BY_KIND: Record<CardKind, string> = {
  mention: 'mentioned you',
  review: 'requested your review',
  assign: 'assigned you',
  ci: 'CI failed',
  stale: 'no activity',
};

const FORBIDDEN_API_FLAGS = new Set(['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input']);

/** Reject any gh invocation that could mutate GitHub state or leak credentials. */
export function assertReadOnly(args: string[]): void {
  const cmd = args[0];
  if (cmd === 'api') {
    for (const arg of args.slice(1)) {
      if (
        FORBIDDEN_API_FLAGS.has(arg) ||
        /^-[XfF]/.test(arg) ||
        arg.startsWith('--method=') ||
        arg.startsWith('--field=') ||
        arg.startsWith('--raw-field=') ||
        arg.startsWith('--input=')
      ) {
        throw new Error(`gh call is not read-only: ${args.join(' ')}`);
      }
    }
    return;
  }
  if (cmd === 'auth' && args[1] === 'status') return;
  if (cmd === 'search' && args[1] === 'prs') return;
  throw new Error(`gh call is not read-only: ${args.join(' ')}`);
}

/** Parse output from `gh api -i` into status code, lower-cased headers, and body. */
export function parseApiInclude(stdout: string): { status: number; headers: Record<string, string>; body: string } {
  const sep = /\r?\n\r?\n/.exec(stdout);
  const head = sep ? stdout.slice(0, sep.index) : stdout;
  const body = sep ? stdout.slice(sep.index + sep[0].length) : '';
  const lines = head.split(/\r?\n/);
  const statusMatch = /^HTTP\/\S+\s+(\d{3})\b/.exec(lines[0] ?? '');
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status, headers, body };
}

/** Map a GitHub API PR or issue URL to its web URL; comment and other URLs return null. */
export function htmlUrl(apiUrl: string | null): string | null {
  if (!apiUrl) return null;
  const pr = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(apiUrl);
  if (pr) return `https://github.com/${pr[1]}/pull/${pr[2]}`;
  const issue = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(apiUrl);
  if (issue) return `https://github.com/${issue[1]}/issues/${issue[2]}`;
  return null;
}

export function cardFromNotification(
  n: GhNotification,
  _nowMs = 0,
): Omit<WatchCard, 'state' | 'autoWake' | 'createdAt' | 'updatedAt'> | null {
  if (!Object.hasOwn(KIND_BY_REASON, n.reason)) return null;
  const kind = KIND_BY_REASON[n.reason];
  if (kind === 'ci' && !/fail/i.test(n.subject.title)) return null;

  const repo = n.repository.full_name;
  let number: number | null = null;
  if ((n.subject.type === 'PullRequest' || n.subject.type === 'Issue') && n.subject.url) {
    const m = /\/(?:pulls|issues)\/(\d+)$/.exec(n.subject.url);
    if (m) number = Number(m[1]);
  }

  return {
    id: `gh:${n.id}:${n.updated_at}`,
    watcher: 'github',
    kind,
    repo,
    number,
    title: n.subject.title.slice(0, 200),
    url: htmlUrl(n.subject.url) ?? `https://github.com/${repo}`,
    from: null,
    reason: REASON_BY_KIND[kind],
  };
}
