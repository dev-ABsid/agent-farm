// Captchas: when an agent meets a captcha or bot check (in the farm browser, or reported with [[captcha: <url>]]), the
// farm holds the work it belongs to (a meeting, Moonshot session or loop) and asks the user to solve it. One captcha per
// site; every owner that meets it while it is open joins it. Solving (or expiry) releases every owner at once.

export type CaptchaSource = 'browser' | 'agent';
export type CaptchaState = 'open' | 'solved' | 'expired';

export interface Captcha {
  id: string;
  site: string;          // hostname without www., e.g. google.com
  url: string;           // the page that showed it, for the user to open
  source: CaptchaSource;
  owners: string[];      // what is on hold: "mtg:<id>", "idea:<id>", "loop:<id>", "run:<id>"
  runs: string[];        // the runs that met it
  openedAt: number;
  state: CaptchaState;
  endedAt?: number;
}

export interface CaptchaDeps {
  onHold?: (c: Captcha, owner: string, first: boolean) => void;   // an owner joined; first = the captcha is new
  onRelease?: (c: Captcha) => void;                               // solved or expired: every owner goes on
  maxHoldMs?: number;                                             // an unsolved captcha expires after this long
  now?: () => number;
}

const MARKER_RE = /\[\[captcha:\s*([^\]\n]{1,500}?)\s*\]\]/i;

/** The url or site an agent reported with [[captcha: …]], if any. */
export function captchaMarker(text: string | undefined): string | undefined {
  const m = text ? MARKER_RE.exec(text) : null;
  return m && !/[<>]/.test(m[1]) ? m[1].trim() : undefined;   // <url of that page> is the instruction's placeholder, not a report
}

export function siteOf(urlOrSite: string): string {
  const raw = urlOrSite.trim();
  try { return new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./, '').toLowerCase(); }
  catch { return raw.toLowerCase().slice(0, 120); }
}

export const CAPTCHA_NOTE = 'If a page, search or tool shows you a captcha, a bot check or a "verify you are human" page, do not try to get around it (no other search engines, mirrors, proxies or archive copies for it). Stop, end your turn with what you have, and finish with the line [[captcha: <url of that page>]]. The farm puts the work on hold, asks the user to solve it, and tells you when to carry on.';

export function createCaptchas(d: CaptchaDeps = {}) {
  const now = d.now ?? Date.now;
  const maxHoldMs = d.maxHoldMs ?? 2 * 3600_000;
  const all = new Map<string, Captcha>();
  const waiters = new Set<{ owner: string; done: () => void }>();
  let seq = 0;

  const copy = (c: Captcha): Captcha => ({ ...c, owners: [...c.owners], runs: [...c.runs] });
  const openFor = (site: string) => [...all.values()].find((c) => c.state === 'open' && c.site === site);
  const holding = (owner: string) => [...all.values()].find((c) => c.state === 'open' && c.owners.includes(owner));

  function raise(owner: string, o: { url: string; source: CaptchaSource; runId?: string }): Captcha {
    const site = siteOf(o.url);
    let c = openFor(site);
    const first = !c;
    if (!c) {
      c = { id: `cap-${(++seq).toString(36)}${now().toString(36).slice(-4)}`, site, url: o.url, source: o.source, owners: [], runs: [], openedAt: now(), state: 'open' };
      all.set(c.id, c);
      if (all.size > 50) for (const [k, v] of all) { if (all.size <= 50) break; if (v.state !== 'open') all.delete(k); }
    }
    if (o.runId && !c.runs.includes(o.runId)) c.runs.push(o.runId);
    const joined = !c.owners.includes(owner);
    if (joined) c.owners.push(owner);
    if (joined || first) d.onHold?.(copy(c), owner, first);
    return copy(c);
  }

  function end(id: string, state: 'solved' | 'expired'): Captcha | undefined {
    const c = all.get(id);
    if (!c || c.state !== 'open') return undefined;
    c.state = state; c.endedAt = now();
    d.onRelease?.(copy(c));
    for (const w of [...waiters]) if (!holding(w.owner)) w.done();
    return copy(c);
  }

  return {
    raise,
    solve: (id: string) => end(id, 'solved'),
    /** Expires captchas left unsolved too long, so held work does not wait forever. */
    janitor(): void { for (const c of [...all.values()]) if (c.state === 'open' && now() - c.openedAt > maxHoldMs) end(c.id, 'expired'); },
    get: (id: string) => { const c = all.get(id); return c ? copy(c) : undefined; },
    list: (onlyOpen = false) => [...all.values()].filter((c) => !onlyOpen || c.state === 'open').sort((a, b) => b.openedAt - a.openedAt).map(copy),
    holding: (owner: string) => { const c = holding(owner); return c ? copy(c) : undefined; },
    siteOpen: (site: string) => { const c = openFor(site); return c ? copy(c) : undefined; },
    /** True if this run met a captcha (in the browser or by reporting one). */
    metBy: (runId: string) => [...all.values()].some((c) => c.runs.includes(runId)),
    /** Resolves once no open captcha holds this owner, or when stillWanted() turns false (checked every 5 s). */
    gate(owner: string, stillWanted: () => boolean = () => true): Promise<void> {
      if (!holding(owner)) return Promise.resolve();
      return new Promise((res) => {
        const w = { owner, done: () => { clearInterval(t); waiters.delete(w); res(); } };
        const t = setInterval(() => { if (!stillWanted() || !holding(owner)) w.done(); }, 5_000);
        t.unref?.();
        waiters.add(w);
      });
    },
  };
}

export type Captchas = ReturnType<typeof createCaptchas>;
