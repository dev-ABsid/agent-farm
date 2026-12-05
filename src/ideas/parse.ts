// Pure helpers for Moonshot replies: ideas, sparks, blocked sites, champion picks, wild-card assignment, source overlap.
export interface Idea { n: number; seat: string; round: string; title: string; body: string }
export interface Spark { seat: string; k: number; text: string; url?: string }
export interface WildPick { n: number; rank: number; text: string }
export interface Champion { seat: string; bets: string; wild: WildPick[] }

const URL_RE = /https?:\/\/[^\s)>\]]+/;
// AGY returns Google grounding redirects, which hide the real site
const OPAQUE_HOSTS = /(^|\.)vertexaisearch\.cloud\.google\.com$/;

export function parseIdeas(text: string): { title: string; body: string }[] {
  return text.split(/^#{2,4}\s*IDEA:\s*/im).slice(1).map((part) => {
    const [title, ...rest] = part.split('\n');
    const body = rest.join('\n').replace(/^#{1,3}\s.*$/gm, '').trim().slice(0, 1500);
    return { title: title.replace(/[*_`]/g, '').trim().slice(0, 160), body };
  }).filter((i) => i.title);
}

function section(text: string, name: RegExp): string {
  const m = new RegExp(`^##\\s*${name.source}\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'im').exec(text);
  return m ? m[1] : '';
}

export function parseSparks(text: string, seat: string): Spark[] {
  const out: Spark[] = [];
  for (const line of section(text, /Sparks/).split('\n')) {
    const m = /^\s*(\d+)[.)]\s+(.*\S)/.exec(line);
    if (!m) continue;
    const url = URL_RE.exec(m[2])?.[0].replace(/[.,;]+$/, '');
    out.push({ seat, k: Number(m[1]), text: m[2].slice(0, 400), ...(url ? { url } : {}) });
  }
  return out;
}

export function parseBlocked(text: string): string[] {
  return section(text, /Could not open/).split('\n').map((l) => l.replace(/^\s*[-*]\s*/, '').trim())
    .filter((l) => l && !/^\(?none\)?\.?$/i.test(l)).slice(0, 12);
}

export function parseChampion(text: string, seat: string): Champion {
  const bets = section(text, /Best bets/).trim();
  const wildText = section(text, /Wild cards?/);
  const wild: WildPick[] = [];
  const blocks = wildText.split(/^###\s*/m).slice(1);
  blocks.forEach((b, i) => {
    const n = Number(/#(\d+)/.exec(b)?.[1]);
    if (Number.isInteger(n) && n > 0) wild.push({ n, rank: i + 1, text: `### ${b.trim()}` });
  });
  return { seat, bets, wild };
}

/** Each seat gets its highest-ranked wild card that nobody else has claimed yet. order = seat order to resolve ties. */
export function assignWildCards(champions: Champion[], valid: Set<number>, order: string[]): { seat: string; n: number; text: string }[] {
  const taken = new Set<number>(), out: { seat: string; n: number; text: string }[] = [];
  for (const seat of order) {
    const c = champions.find((x) => x.seat === seat);
    const pick = c?.wild.filter((w) => valid.has(w.n)).sort((a, b) => a.rank - b.rank).find((w) => !taken.has(w.n));
    if (!c || !pick) continue;
    taken.add(pick.n);
    out.push({ seat, n: pick.n, text: pick.text });
  }
  return out;
}

export function domainOf(url: string): string | null {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    return OPAQUE_HOSTS.test(h) ? null : h;
  } catch { return null; }
}

/** Mean pairwise Jaccard overlap of the sites each seat cited (seats with < 2 known sites are skipped), plus the sites half the seats share. */
export function sourceOverlap(sparks: Spark[]): { overlap: number | null; shared: string[]; bySeat: Record<string, string[]> } {
  const bySeat: Record<string, string[]> = {};
  for (const s of sparks) {
    const d = s.url ? domainOf(s.url) : null;
    if (d && !(bySeat[s.seat] ??= []).includes(d)) bySeat[s.seat].push(d);
    bySeat[s.seat] ??= [];
  }
  const sets = Object.values(bySeat).filter((l) => l.length >= 2).map((l) => new Set(l));
  if (sets.length < 2) return { overlap: null, shared: [], bySeat };
  let sum = 0, pairs = 0;
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) {
    const inter = [...sets[i]].filter((x) => sets[j].has(x)).length;
    sum += inter / new Set([...sets[i], ...sets[j]]).size; pairs++;
  }
  const count = new Map<string, number>();
  for (const s of sets) for (const d of s) count.set(d, (count.get(d) ?? 0) + 1);
  const shared = [...count].filter(([, c]) => c >= Math.max(2, Math.ceil(sets.length / 2))).map(([d]) => d);
  return { overlap: sum / pairs, shared, bySeat };
}

export function parseNotPicked(text: string): Map<number, string> {
  const m = /^#\s*Not picked\s*$([\s\S]*)/im.exec(text);
  const out = new Map<number, string>();
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const x = /^\s*[-*]\s*#(\d+)\s*[:—–-]\s*(.+)$/.exec(line);
    if (x) out.set(Number(x[1]), x[2].trim().slice(0, 300));
  }
  return out;
}

export const shortlistPart = (text: string) => text.replace(/^#\s*Not picked\s*$[\s\S]*/im, '').trim();
