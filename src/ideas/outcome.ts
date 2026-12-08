// Renders a Moonshot session as its one output document: shortlist, protected wild cards, graveyard, sources.
import type { IdeaSession } from './engine.ts';
import { shortlistPart } from './parse.ts';
import { pagesSection } from '../web/service.ts';

const demote = (md: string) => md.replace(/^(#{1,5})\s/gm, '#$1 ');
const oneLine = (s: string, n = 220) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export function renderIdeaOutcome(s: IdeaSession): string {
  const c = s.config, name = (id: string) => c.seats.find((x) => x.id === id)?.name ?? id;
  const wildNs = new Set(s.wildCards.map((w) => w.n));
  const notes: string[] = [];
  if (s.overlap != null) notes.push(`sources overlap ${Math.round(s.overlap * 100)}%${s.widened ? ' (agents were sent to search elsewhere in collide round 1)' : ''}`);
  if (s.warning) notes.push(s.warning);
  const out = [
    `# ${c.title}`,
    '',
    `**Moonshot** · ${s.ideas.length} ideas from ${c.seats.map((x) => x.name).join(', ')} · ${c.web ? 'web search on' : 'no web search'} · ${new Date(s.startedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC${notes.length ? ` · ${notes.join(' · ')}` : ''}`,
    '',
    '## Problem',
    '',
    c.problem,
    '',
  ];
  out.push(s.shortlist ? demote(shortlistPart(s.shortlist)) : '## Shortlist\n\n_The writer did not produce a shortlist; the wild cards and the full idea list are below._', '');
  out.push('## Wild cards', '', '_Each was championed by one participant as the idea that could turn out to be right. They skip any vote._', '');
  if (!s.wildCards.length) out.push('_No wild cards were championed._', '');
  for (const w of s.wildCards) out.push(w.text.replace(/^###\s*\d+\.\s*/, '### '), `_Championed by ${name(w.seat)}._`, '');
  const rest = s.ideas.filter((i) => !wildNs.has(i.n));
  out.push('## Graveyard', '', '_Every other idea, with why it was not picked._', '');
  for (const i of rest) out.push(`- **#${i.n} ${oneLine(i.title, 120)}** (${name(i.seat)}, ${i.round}): ${s.notPicked[i.n] ? oneLine(s.notPicked[i.n]) : 'in the shortlist or not reviewed by the writer'}`);
  out.push('', '## Sources by agent', '');
  for (const seat of c.seats) {
    const doms = s.sources[seat.id] ?? [], links = s.sparks.filter((x) => x.seat === seat.id && x.url).length, blocked = s.blocked[seat.id] ?? [];
    const read = s.browsed?.[seat.id]?.length ?? 0;
    out.push(`- **${seat.name}:** ${links} links${doms.length ? ` from ${doms.slice(0, 12).join(', ')}` : ''}${read ? `; ${read} page${read === 1 ? '' : 's'} read in the browser` : ''}${blocked.length ? `; could not open: ${blocked.map((b) => oneLine(b, 80)).join('; ')}` : ''}`);
  }
  const pages = s.browsed ? pagesSection(s.browsed, name) : '';
  if (pages) out.push('', pages);
  if (s.bets.length) {
    out.push('', '## Best bets by participant', '');
    for (const b of s.bets) out.push(`**${name(b.seat)}**`, '', b.text, '');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
}
