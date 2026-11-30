// Which backup cell to use now. Shared by the board (ui/index.html) and the chat status script
// (skills/agent-farm/scripts/status.mjs) so both always pick the same account.
// perDay = weekly % left ÷ days until the weekly reset (quota that would otherwise expire unused),
// scaled down when the 5h window has under 50% left. No 5h window counts as fully available.
(function (g) {
  const HR = 3600e3, DAY = 24 * HR;

  // Normalises a raw /state account the same way the board does.
  function fromState(a, now) {
    const q = a.quota || {};
    const meter = (w, key, label, noReset) => ({ key, label: (w && w.label) || label, missing: !w, rem: w ? Math.max(0, 100 - w.usedPercent) : 100,
      resetAt: w && w.resetsAt ? Date.parse(w.resetsAt) : now + (key === "session" ? 5 * HR : 7 * DAY), noReset: !!noReset });
    const scoped = !q.session && q.weekly && Array.isArray(q.scoped) && q.scoped.length;
    return { id: a.id, label: a.label || a.id, main: !!a.main, on: a.enabled !== false,
      noReading: (!q.session && !q.weekly) || q.state === "unavailable" || q.state === "unknown",
      meters: scoped ? [meter(q.weekly, "session", "Weekly"), meter(q.scoped[0], "weekly", q.scoped[0].label || "Extra", !q.scoped[0].resetsAt)]
        : [meter(q.session, "session", a.main ? "5h window" : "5h"), meter(q.weekly, "weekly", a.main ? "Weekly" : "Week")] };
  }

  function score(acc, now) {
    if (acc.main || !acc.on || acc.noReading) return null;
    const ms = acc.meters.filter(m => !m.missing);
    const five = ms.find(m => /\b5\s*h|hour/i.test(m.label)) || null;
    const longs = ms.filter(m => m !== five);
    if (!longs.length && !five) return null;
    const lg = longs.length ? longs.reduce((a, b) => (b.rem < a.rem ? b : a)) : five;
    const days = lg.noReset ? 30 : Math.max((lg.resetAt - now) / DAY, 0.5);
    const wk = Math.max(0, lg.rem), hr = five ? Math.max(0, five.rem) : 100;
    const perDay = wk / days;
    return { acc, five, lg, wk, hr, days, perDay, score: perDay * (hr >= 50 ? 1 : hr / 50) };
  }

  function best(accounts, now) {
    const r = accounts.map(a => score(a, now)).filter(Boolean).sort((x, y) => y.score - x.score);
    return r[0] && r[0].score > 0 ? r[0] : null;
  }

  g.AgentFarmUseScore = { fromState, score, best };
})(globalThis);
