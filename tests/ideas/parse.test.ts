import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assignWildCards, parseBlocked, parseChampion, parseIdeas, parseNotPicked, parseSparks, shortlistPart, sourceOverlap } from '../../src/ideas/parse.ts';

const SCOUT = `## Sparks
1. Libraries in Denmark run open hours without staff (https://example.dk/open-library)
2. Dutch shops lend tools (https://www.repaircafe.org/en/, accessed today)
3. A grounding link (https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc)

## Could not open
- nytimes.com (paywall)

## Ideas
### IDEA: Night shift library
Open after hours with a door code.
Sparks used: 1
### IDEA: **Tool shelf**
Lend tools next to books.
Sparks used: 2
`;

describe('moonshot parsing', () => {
  it('reads ideas, sparks with URLs and blocked sites', () => {
    assert.deepEqual(parseIdeas(SCOUT).map((i) => i.title), ['Night shift library', 'Tool shelf']);
    const sparks = parseSparks(SCOUT, 'a');
    assert.equal(sparks.length, 3);
    assert.equal(sparks[1].url, 'https://www.repaircafe.org/en/');
    assert.deepEqual(parseBlocked(SCOUT), ['nytimes.com (paywall)']);
    assert.deepEqual(parseBlocked('## Could not open\n- none\n## Ideas'), []);
  });

  it('measures source overlap and ignores opaque grounding links', () => {
    const s = (seat: string, url: string, k = 1) => ({ seat, k, text: '', url });
    const same = sourceOverlap([s('a', 'https://x.com/1'), s('a', 'https://y.com/1'), s('b', 'https://x.com/2'), s('b', 'https://www.y.com/2')]);
    assert.equal(same.overlap, 1);
    assert.deepEqual(same.shared.sort(), ['x.com', 'y.com']);
    const apart = sourceOverlap([s('a', 'https://x.com/1'), s('a', 'https://y.com/1'), s('b', 'https://z.com/2'), s('b', 'https://q.com/2')]);
    assert.equal(apart.overlap, 0);
    const opaque = sourceOverlap([s('a', 'https://vertexaisearch.cloud.google.com/r/1'), s('b', 'https://x.com')]);
    assert.equal(opaque.overlap, null);
    assert.deepEqual(opaque.bySeat.a, []);
  });

  it('gives every seat a different wild card, best-ranked first', () => {
    const champ = (seat: string, ns: number[]) => parseChampion(`## Best bets\n- #1 A: fine\n## Wild cards\n${ns.map((n, i) => `### ${i + 1}. #${n} Idea ${n}\nWhy it could be the one: x\n`).join('')}`, seat);
    const c = [champ('a', [5, 6, 7]), champ('b', [5, 6, 8]), champ('c', [5, 9, 99])];
    assert.equal(c[0].bets, '- #1 A: fine');
    const got = assignWildCards(c, new Set([5, 6, 7, 8, 9]), ['a', 'b', 'c']);
    assert.deepEqual(got.map((w) => [w.seat, w.n]), [['a', 5], ['b', 6], ['c', 9]]);
    assert.match(got[0].text, /^### 1\. #5 Idea 5/);
  });

  it('splits the writer reply into shortlist and not-picked reasons', () => {
    const t = '# Shortlist\n## Solid\n### X (#1)\nbody\n# Not picked\n- #2: needs a licence the shop does not have\n- #3 — duplicate of #1';
    assert.equal(shortlistPart(t), '# Shortlist\n## Solid\n### X (#1)\nbody');
    assert.deepEqual([...parseNotPicked(t)], [[2, 'needs a licence the shop does not have'], [3, 'duplicate of #1']]);
  });
});
