// Moonshot room prompts: scout (search alone through a lens), collide (build on two ideas), champion (best bets + ranked
// wild cards), shortlist (one writer). Tested on four problems on 2026-12-04 before becoming a room.
import type { Idea, Spark } from './parse.ts';

export const LENSES = [
  'Invert it: first ask how to make the problem much worse, then flip those answers.',
  'Zero budget: every idea must cost almost nothing, or 10x less than the usual fix.',
  'Remove the assumption: name the thing everyone assumes must stay, take it away, and see what is left.',
  'Steal it: take a mechanism that works in a completely unrelated field and transplant it.',
  'Wildcard: be the strangest voice in the room. Absurd, from 2035, science fiction. Useless is fine as long as it is interesting.',
  'Ask the outsider: how would a child, a new arrival in the country, or someone with no money at all solve this?',
];

const NO_FILES = 'Do not create or edit any files. Reply in chat only.';
export const ideaLine = (i: Idea) => `#${i.n} ${i.title}: ${i.body.replace(/\s*\n+\s*/g, ' ')}`;

export function scoutPrompt(problem: string, lens: string, web: boolean, places: string[]): string {
  const search = web
    ? `Search the web with your own tools as much as you can: many searches, past the first page of results, and open and read actual pages instead of quoting search snippets.${
      places.length ? `\nPlaces worth checking too: ${places.join('; ')}. Use them if they help, but do not stop at them.` : ''}
If the problem is about a specific product, library or tool, read its official documentation first.
If a site will not open for you, note it under "Could not open" and carry on.

Bring back sparks: surprising facts, odd examples from other places or fields, things that were tried and failed, real complaints, workarounds people invented. Every spark needs the URL of the page you read.`
    : `You have no web access in this session. Draw your sparks from what you already know: surprising facts, odd examples from other places or fields, things that failed, real complaints, workarounds. Write "from memory" instead of a URL.`;
  return `IDEA SESSION, ROUND 1 (you work alone; you cannot see the other people in the session)

Problem:
${problem}

${search}

Your lens: ${lens}
Use it to turn the sparks into ideas.

Rules:
- Skip the first answers anyone would give. If an idea would appear in a top-10 blog post about this problem, drop it or push it much further.
- Be bold, even strange, but each idea must be something real people could try.
- Mark anything you are unsure of as speculative.
- ${NO_FILES}

Reply in exactly this format:
## Sparks
1. <one line> (<URL${web ? '' : ' or "from memory"'}>)
(5 to 8 sparks)
${web ? '\n## Could not open\n- <site or URL> (or "none")\n' : ''}
## Ideas
### IDEA: <short title>
<2 to 4 sentences: what it is and why it might work>
Sparks used: <numbers or none>
(4 or 5 ideas, each starting with "### IDEA:")`;
}

export function collidePrompt(problem: string, lens: string, round: number, a: Idea, b: Idea, searchElsewhere?: string[]): string {
  const widen = searchElsewhere?.length
    ? `\nBefore you build: everyone's sparks came from the same few sites (${searchElsewhere.join(', ')}). Run two or three searches somewhere none of them looked, and use what you find.\n`
    : '';
  return `IDEA SESSION, COLLIDE ROUND ${round}

Problem:
${problem}

Two ideas from other people in the session:
A) ${ideaLine(a)}
B) ${ideaLine(b)}
${widen}
Your job is to build, not judge. No criticism, no "however". Make 2 new ideas:
1. A mash-up that combines A and B into something neither had alone.
2. A mutation: take whichever of A or B is stranger and push it further, flip it, or move it to a completely different setting.
Your lens: ${lens}
Each new idea must be clearly different from A and B, not a rewording. ${NO_FILES}

Reply in exactly this format:
### IDEA: <short title>
<2 to 4 sentences>
Built from: #${a.n} + #${b.n}
### IDEA: <short title>
<2 to 4 sentences>
Built from: <#${a.n} or #${b.n}>, mutated`;
}

export function championPrompt(problem: string, ideas: Idea[]): string {
  return `IDEA SESSION, CHAMPION ROUND

Problem:
${problem}

Below are all ${ideas.length} ideas from the session.

Pick:
- BEST BETS: the 2 ideas most likely to work.
- WILD CARDS: the 3 ideas a room would most likely dismiss as too strange, but that could turn out to be the right answer, ranked by how big the upside is if they are right. Not the safest strange ideas.

Make the strongest case for each wild card. ${NO_FILES}

Reply in exactly this format:
## Best bets
- #<number> <title>: <one line why>
- #<number> <title>: <one line why>
## Wild cards
### 1. #<number> <title>
Why it could be the one: <2 to 3 sentences>
What would have to be true: <1 to 2 sentences>
First sign it is working: <1 sentence>
Cheapest test this week: <1 to 2 sentences>
### 2. #<number> <title>
(same four lines)
### 3. #<number> <title>
(same four lines)

Ideas:
${ideas.map(ideaLine).join('\n')}`;
}

export function shortlistPrompt(problem: string, ideas: Idea[], sparks: Spark[], protectedNs: number[], bets: string, web: boolean): string {
  const bySeat = new Map<string, Spark[]>();
  for (const s of sparks) bySeat.set(s.seat, [...(bySeat.get(s.seat) ?? []), s]);
  const sparkText = [...bySeat].map(([seat, list]) => `${seat}:\n${list.map((s) => `  ${s.k}. ${s.text}`).join('\n')}`).join('\n');
  return `IDEA SESSION, SHORTLIST

Problem:
${problem}

You are the writer. Below are all ${ideas.length} ideas from the session, the sparks (sources) each person found, and the best bets the group picked.
Ideas ${protectedNs.map((n) => `#${n}`).join(', ') || '(none)'} are already protected wild cards: they go into the final output anyway. You may still put them in the shortlist if they earn a place.

1. Merge duplicates.
2. Pick the shortlist: 3 solid ideas (likely to work), 3 wild ideas (strange but plausible), 1 long shot (the boldest bet with the biggest upside).
3. For each: what it is (2 to 3 sentences), why it could work, its sources (keep the URLs from the sparks), prior art (${web ? 'search the web' : 'from what you know'}: exists / partly exists / no known example; "already exists" shows demand, so say what this version adds), and the cheapest test someone could run this week.
4. If an idea depends on a product, library or official rule, check it against the official source${web ? ' (read it on the web)' : ''} and flag anything that contradicts it.
5. Every other idea that is not in the shortlist and not protected goes under "Not picked" with one specific reason. "Too strange" is not a reason.
${NO_FILES}

Reply in markdown, exactly these top-level sections:
# Shortlist
## Solid
### <title> (#numbers)
...
## Wild
...
## Long shot
...
# Not picked
- #<number>: <specific reason>

Best bets picked by the group:
${bets || '(none)'}

Sparks by person:
${sparkText || '(none)'}

Ideas:
${ideas.map(ideaLine).join('\n')}`;
}
