// Renders a finalized meeting as its one output document (.farm/meetings/<id>/outcome.md).
import type { MeetingMessage, MeetingSnapshot } from '../core/contracts-s2.ts';

const LABEL = { solution: 'Solution', fix: 'Bug fix', plan: 'Implementation plan', decision: 'Decision' } as const;

const oneLine = (s: string, n = 200) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const cell = (s: string, n = 200) => oneLine(s, n).replace(/\|/g, '\\|');

function testEvidence(messages: MeetingMessage[]): string[] {
  const results = messages.filter((m) => m.kind === 'test.result');
  if (!results.length) return ['No tests were run.'];
  const requests = new Map(messages.filter((m) => m.kind === 'test.request').map((m) => [m.seq, m]));
  return results.map((r) => {
    const reqSeq = typeof r.meta?.requestSeq === 'number' ? r.meta.requestSeq : undefined;
    const req = reqSeq !== undefined ? requests.get(reqSeq) : undefined;
    const head = r.text.split('\n').find((l) => l.trim()) ?? '';
    return `- **#${r.seq}** ${cell(head, 220)}${req ? ` — asked by ${req.from}: ${cell(req.text, 110)}` : ''} _(tester: ${r.from})_`;
  });
}

/** Finalized is not the same as unanimous: count each kind of vote. */
function verdict(votes: { vote: string }[], participants: number): string {
  const n = (v: string) => votes.filter((x) => x.vote === v).length;
  const agree = n('agree'), object = n('object'), none = n('none'), missing = Math.max(0, participants - votes.length);
  if (agree === participants) return 'agreed by all participants';
  return ['finalized', `${agree} agreed`, object && `${object} objected`, none + missing && `${none + missing} no vote`].filter(Boolean).join(' · ');
}

export function renderOutcome(snap: MeetingSnapshot, at: Date): string {
  const plan = snap.plan!;
  const cfg = snap.config;
  const kind = cfg.outcome ?? 'plan';
  const dissent = plan.dissent ?? [];
  const chat = snap.messages.filter((m) => m.kind === 'message').length;
  const tests = snap.messages.filter((m) => m.kind === 'test.result').length;
  const seats = new Map([...cfg.participants, ...cfg.testers].map((s) => [s.id, s]));

  return [
    `# ${cfg.title}`,
    '',
    `**${LABEL[kind]}** · v${plan.version} · ${verdict(plan.votes, cfg.participants.length)} · written by ${plan.author === 'host' || !plan.author ? 'the host' : plan.author} · ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    '',
    '## Agenda',
    '',
    cfg.agenda.trim(),
    '',
    '---',
    '',
    plan.text.trim(),
    '',
    '---',
    '',
    '## Votes',
    '',
    '| Participant | Model | Vote | Note |',
    '|---|---|---|---|',
    ...plan.votes.map((v) => `| ${v.seat} | ${seats.get(v.seat)?.model ?? ''} | ${v.vote === 'none' ? 'NO VOTE' : v.vote.toUpperCase()} | ${cell(v.note || '')} |`),
    ...(dissent.length ? ['', '## Dissent', '', ...dissent.map((d) => `- **${d.seat}:** ${d.note.trim()}`)] : []),
    '',
    '## Test evidence',
    '',
    ...testEvidence(snap.messages),
    '',
    '## Meeting',
    '',
    `- Participants: ${cfg.participants.map((p) => `${p.id} (${p.model}${p.role ? `, ${p.role}` : ''})`).join(', ')}`,
    `- Testers: ${cfg.testers.length ? cfg.testers.map((t) => `${t.id} (${t.model})`).join(', ') : 'none'}`,
    `- ${chat} discussion messages · ${tests} test results · ${snap.round} round${snap.round === 1 ? '' : 's'} · ${plan.version} document version${plan.version === 1 ? '' : 's'}`,
    `- Meeting id: ${cfg.id}`,
    '',
  ].join('\n');
}
