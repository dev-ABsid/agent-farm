/* Agent Farm — Watchtower building on the board.
 *   Watchtower.start({ live, workerArt, accountName, accountColor, bosses, openChat, toast, hhmm })
 *   live polls /api/watch; demo renders the sample from the design mock.
 */
(function (root) {
"use strict";

const POLL_SHOW = 5000, POLL_HIDE = 30000, PING_MS = 1400, CHECK_MS = 10000, FLY_MS = 900, FLY_CAP = 1000, STAGGER = 250;
const DESKS = ["github", "stale", "slack"];
const HEALTHS = { ok: 1, late: 1, broken: 1, off: 1 };
const STATES = { new: 1, reading: 1, ready: 1, failed: 1, sent: 1 };
const KIND_PLURAL = { mention: "mentions", review: "review requests", assign: "assignments", ci: "CI failures", stale: "stale PR alerts", dm: "DMs", thread: "thread replies" };
const KIND_PATH = {
  mention: `<circle cx="8" cy="8" r="2.6"/><path d="M10.6 8v1.2a1.9 1.9 0 0 0 3.8 0V8a6.4 6.4 0 1 0-2.5 5.1"/>`,
  review: `<path d="M1.8 8s2.3-4.3 6.2-4.3S14.2 8 14.2 8s-2.3 4.3-6.2 4.3S1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.9"/>`,
  assign: `<circle cx="6.5" cy="5.2" r="2.4"/><path d="M2.2 13.5c.5-2.6 2.2-3.9 4.3-3.9 1.1 0 2.1.3 2.9 1M10.5 12h4M12.8 10l1.9 2-1.9 2"/>`,
  ci: `<circle cx="8" cy="8" r="5.8"/><path d="M5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2"/>`,
  stale: `<path d="M4.5 2.5h7M4.5 13.5h7M5.3 2.5c0 3 5.4 3.2 5.4 5.5s-5.4 2.5-5.4 5.5M10.7 2.5c0 3-5.4 3.2-5.4 5.5s5.4 2.5 5.4 5.5"/>`,
  dm: `<path d="M2.5 3.5h11v7.2H7l-3 2.6v-2.6H2.5z"/>`,
  thread: `<path d="M1.8 2.8h8.4v5.4H5.4L3 10.2v-2H1.8z"/><path d="M12.2 5.6h2v5.6h-1.2v2l-2.4-2H6.8"/>`,
};
const PAGE_SIZE = 12;
const FILTERS = ["unread", "read", "all"];
const KIND_LABEL = { mention: "Mentioned you", review: "Review request", assign: "Assigned to you", ci: "CI failed", stale: "Stale PR", dm: "Sent you a DM", thread: "Replied in your thread" };
// GitHub mark: Primer Octicons (MIT). Slack: a plain pinwheel in the same weight, for the Slack watcher.
const SOURCE = {
  github: { name: "GitHub", svg: `<svg class="wt-src" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>` },
  slack: { name: "Slack", svg: `<svg class="wt-src" viewBox="0 0 16 16" aria-hidden="true"><g fill="currentColor"><rect x="5.4" y="1" width="2.6" height="7" rx="1.3"/><rect x="8" y="5.4" width="7" height="2.6" rx="1.3"/><rect x="8" y="8" width="2.6" height="7" rx="1.3"/><rect x="1" y="8" width="7" height="2.6" rx="1.3"/></g></svg>` },
};
const DRAFT_ICON = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5H4.2a1.2 1.2 0 0 0-1.2 1.2v8.6a1.2 1.2 0 0 0 1.2 1.2h7.6a1.2 1.2 0 0 0 1.2-1.2V8"/><path d="M12.4 1.9a1.3 1.3 0 0 1 1.8 1.8L8.6 9.3l-2.4.6.6-2.4z"/></svg>`;
const CHECKS = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8.6l2.8 2.8 5.4-6.2M7.6 11.1l.3.3 5.4-6.2"/></svg>`;
const CHECK = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.6l3 3 7-7.4"/></svg>`;
const ANCHOR = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="3.6" r="1.6"/><path d="M8 5.2v8.3M5 7.5h6M2.8 9.5c.4 2.6 2.6 4 5.2 4s4.8-1.4 5.2-4"/></svg>`;

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let opts = {}, live = false, shown = false, booted = false, bound = false, summary = null, unreachable = false;
let host = null, attentionFn = null, lastAttention = null, pollTimer = null, tickTimer = null, pollGen = 0;
const agents = new Map();
const slot = { github: null, stale: null, slack: null };
const checking = new Map();
const pingUntil = new Map();
const draftOpen = new Set();
const summaryOpen = new Set();
let lettersFn = null, lastLetters = null;
let filter = FILTERS.includes(localStorage.getItem("af-wt-filter")) ? localStorage.getItem("af-wt-filter") : "unread", page = 0, seenPosting = false;
let openMenu = null, hlRun = null, currentDesk = { github: [], stale: [], slack: [] };
let flyQueue = [], flyTimer = null, flyGen = 0, pumping = false;

function watchHost() {
  try {
    if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return null;
    return document.getElementById("watchtower");
  } catch { return null; }
}
function raf(fn) {
  if (typeof requestAnimationFrame === "function") return requestAnimationFrame(fn);
  return setTimeout(fn, 16);
}
function reduceMotion() {
  try {
    const w = typeof window !== "undefined" ? window : globalThis;
    return !!(w.matchMedia && w.matchMedia("(prefers-reduced-motion: reduce)").matches);
  } catch { return false; }
}
function canAnimate() { return !!(shown && host && !reduceMotion()); }
function toast(msg) { try { opts.toast?.(msg); } catch { /* board toast is optional */ } }
function hhmm(ms) {
  try { if (typeof opts.hhmm === "function") return String(opts.hhmm(ms) ?? ""); } catch { /* use the fallback clock */ }
  try { return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }); }
  catch { return ""; }
}
function art(rec, st) {
  try { return opts.workerArt ? String(opts.workerArt(rec, st) || "") : ""; } catch { return ""; }
}
function accColor(id) {
  let c = "";
  try { c = opts.accountColor ? String(opts.accountColor(id) || "") : ""; } catch { c = ""; }
  return /^var\(--[A-Za-z0-9-]+\)$/.test(c.trim()) ? c.trim() : "var(--muted)";
}
function teamVar(team) {
  const c = String(team || "").trim();
  return /^var\(--[A-Za-z0-9-]+\)$/.test(c) ? c : "var(--boss)";
}
function bossList() {
  try {
    const list = typeof opts.bosses === "function" ? opts.bosses() : [];
    return Array.isArray(list) ? list.filter(b => b && b.id != null) : [];
  } catch { return []; }
}
function bossSig() {
  return bossList().map(b => `${b.id}\t${b.title || ""}\t${b.team || ""}`).join("\n");
}
function sig(v) {
  const s = String(v ?? "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36) + "." + s.length;
}
function cards() { return Array.isArray(summary?.cards) ? summary.cards : []; }
function watchers() { return Array.isArray(summary?.watchers) ? summary.watchers : []; }
function isCapped() { return !!summary && (summary.wakesToday || 0) >= (summary.wakeCap ?? 20); }
function seatInfo() {
  const s = summary?.agentSeat || {};
  return { name: s.name || s.alias || "on call", accountId: s.accountId || "", effort: s.effort || "", alias: s.alias || "" };
}
function repoName(repo) {
  const s = String(repo || "");
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
}
function refText(card) {
  if (card.watcher === "slack") return String(card.repo || "Slack");
  const name = repoName(card.repo);
  return card.number == null ? `${name} · CI` : `${name}#${card.number}`;
}
function refTitle(card) {
  if (card.watcher === "slack") return `Slack · ${card.repo || ""}`;
  return card.number == null ? String(card.repo || "") : `${card.repo}#${card.number}`;
}
function healthOf(w) {
  if (summary?.enabled === false) return "off";
  return HEALTHS[w?.health] ? w.health : "ok";
}
function fmtAge(ms) {
  const s = Math.max(0, Date.now() - Number(ms || 0));
  if (s < 60000) return "now";
  const m = Math.floor(s / 60000);
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h";
  return Math.max(1, Math.floor(s / 86400000)) + "d";
}
function relShort(ms) {
  const s = Math.max(0, Date.now() - Number(ms));
  const m = Math.floor(s / 60000);
  if (m < 1) return "1m";
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 48) return h + "h";
  return Math.max(1, Math.floor(s / 86400000)) + "d";
}
function fmtDur(ms, withSeconds) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (withSeconds && sec < 600) return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return min + "m";
  const h = Math.floor(min / 60), rm = min % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}
function fmtTokens(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v < 1000) return String(v);
  if (v < 100000) return String(Math.round(v / 100) / 10).replace(/\.0$/, "") + "k";
  return Math.round(v / 1000) + "k";
}
function comma(n) {
  try { return Math.round(n).toLocaleString("en-US"); } catch { return String(Math.round(n)); }
}
function tokenCount(tokens) {
  if (tokens == null) return null;
  if (typeof tokens === "number") return Number.isFinite(tokens) ? tokens : null;
  if (typeof tokens === "object") {
    if (tokens.in == null && tokens.out == null) return null;
    return (Number(tokens.in) || 0) + (Number(tokens.out) || 0);
  }
  return null;
}
function toolText(rec) {
  const t = rec?.lastTool;
  if (!t) return "";
  if (typeof t === "string") return t;
  if (typeof t.summary === "string" && t.summary) return t.summary;
  if (typeof t.name === "string" && t.name) return t.name;
  return "";
}
function safeURL(url) { return typeof url === "string" && /^https?:\/\//i.test(url) ? url : ""; }
function kindSVG(kind) {
  const p = KIND_PATH[kind];
  if (!p) return "";
  return `<svg class="wt-kind" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
}
function clerkSVG(health) {
  const cls = "is-" + (HEALTHS[health] ? health : "ok");
  return `<svg class="wt-clerk ${cls}" viewBox="0 0 48 48" aria-hidden="true"><circle class="ck-ring" cx="24" cy="6" r="3"/><circle class="ck-ring r2" cx="24" cy="6" r="3"/><circle class="ck-halo" cx="24" cy="6" r="5"/><path class="ck-mast" d="M24 8.6V13"/><circle class="ck-lamp" cx="24" cy="6" r="2.4"/><rect class="ck-metal" x="4.5" y="19" width="4" height="9" rx="1.5"/><rect class="ck-metal" x="39.5" y="19" width="4" height="9" rx="1.5"/><rect class="ck-case" x="8" y="13" width="32" height="22" rx="4"/><rect class="ck-screen" x="12" y="16.5" width="24" height="14" rx="2"/><g class="g-ok"><path class="ck-glyph" d="M15.5 20.6l3 2.4-3 2.4"/><rect class="ck-line l1" x="21" y="19.4" width="11.5" height="1.2" rx=".5"/><rect class="ck-line l2" x="21" y="22.2" width="7.5" height="1.2" rx=".5"/><rect class="ck-fill ck-cursor" x="20.5" y="25" width="4.5" height="1.6" rx=".6"/></g><g class="g-late"><circle class="ck-fill" cx="19" cy="23.5" r="1.3"/><circle class="ck-fill" cx="24" cy="23.5" r="1.3"/><circle class="ck-fill" cx="29" cy="23.5" r="1.3"/></g><g class="g-broken"><path class="ck-glyph" d="M24 19.6v4.6"/><circle class="ck-fill" cx="24" cy="27.2" r="1.1"/></g><rect class="ck-scan" x="12.5" y="17" width="23" height="1.6"/><circle class="ck-led" cx="36.5" cy="32.4" r=".8"/><rect class="ck-metal" x="20.5" y="35" width="7" height="3.2"/><rect class="ck-metal" x="12" y="38" width="24" height="5.5" rx="2"/><path class="ck-tape" d="M36 40.8h4.2v6"/></svg>`;
}
function runRec(agent) {
  const id = "run:" + (agent?.runId || "x");
  return { key: id, id, accountId: agent?.accountId || "", account: agent?.accountId || "", room: "watchtower" };
}
function benchRec(i, accountId) {
  const id = "watch-oncall-" + i;
  return { key: id, id, accountId: accountId || "", account: accountId || "", room: "watchtower" };
}
function liveByRun(runId) {
  if (!runId) return null;
  let ended = null;
  for (const rec of agents.values()) {
    if (!rec || rec.runId !== runId) continue;
    if (!rec.ended) return rec;
    ended = rec;
  }
  return ended;
}
function viewAgent(card) {
  if (!card?.agent) return null;
  const agent = { ...card.agent, tool: "" };
  const live = liveByRun(agent.runId);
  if (live && card.state === "reading") {
    const t = tokenCount(live.tokens);
    if (t != null) agent.tokens = t;
    agent.tool = toolText(live);
    agent.liveStatus = live.status;
    agent.liveEnded = !!live.ended;
  }
  return agent;
}
function fromLive(rec) {
  const seat = seatInfo();
  const tokens = tokenCount(rec.tokens);
  return {
    runId: rec.runId, name: seat.name, accountId: rec.accountId || seat.accountId,
    status: rec.status || "running", tokens: tokens == null ? 0 : tokens,
    startedAt: rec.startedAt || rec.statusSince || Date.now(), tool: toolText(rec),
    liveStatus: rec.status, liveEnded: !!rec.ended,
  };
}
function workPose(agent) {
  const n = Number(agent?.tokens);
  if (!(n > 0) && !agent?.tool) return "thinking";
  return "working";
}
function leavePose(agent) {
  const st = agent?.liveStatus || agent?.status;
  return st === "failed" || st === "timeout" || st === "cancelled" || st === "error" ? "error" : "done";
}
function floorIdFor(card) {
  if (card?.watcher === "slack" && watchers().some(w => w.id === "slack")) return "slack";
  return card?.kind === "stale" && watchers().some(w => w.id === "stale") ? "stale" : "github";
}
function deskMap() {
  const out = { github: [], stale: [], slack: [] };
  const seen = new Set();
  for (const card of cards()) {
    if (card.state !== "reading" || !card.agent || card.agent.endedAt) continue;
    const live = liveByRun(card.agent.runId);
    if (live?.ended) continue;
    if (seen.has(card.agent.runId)) continue;
    seen.add(card.agent.runId);
    const agent = viewAgent(card);
    const floor = floorIdFor(card);
    (out[floor] || out.github).push({ agent, card });
  }
  for (const rec of agents.values()) {
    if (!rec?.runId || seen.has(rec.runId) || rec.ended) continue;
    if (rec.room && rec.room !== "watchtower") continue;
    seen.add(rec.runId);
    out.github.push({ agent: fromLive(rec), card: null });
  }
  return out;
}
function awayCount() {
  const seen = new Set();
  let n = 0;
  for (const floor of DESKS) {
    for (const item of currentDesk[floor] || []) {
      if (seen.has(item.agent.runId)) continue;
      seen.add(item.agent.runId);
      n++;
    }
    const occ = slot[floor];
    if (occ && !seen.has(occ.agent.runId)) { seen.add(occ.agent.runId); n++; }
  }
  return Math.min(3, n);
}

function attention() {
  if (!summary || shown) return 0;
  if (live && typeof summary.attention === "number") return summary.attention;
  return cards().filter(c => !c.readAt && (c.state === "new" || c.state === "ready" || c.state === "failed")).length;
}
const isUnread = c => !c.readAt && c.state !== "sent";
function unreadCount() { return cards().filter(isUnread).length; }
function viewList() {
  const all = cards().filter(c => c && c.id != null);
  const list = filter === "unread" ? all.filter(isUnread) : filter === "read" ? all.filter(c => !isUnread(c)) : all;
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (page >= pages) page = pages - 1;
  return { list, items: list.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE), pages, all };
}
// Opening the Watchtower clears the switch badge; the cards keep their own read marks.
async function markSeen() {
  if (!live || !shown || seenPosting) return;
  seenPosting = true;
  try { await fetch("/api/watch/seen", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); } catch { /* the next open retries */ }
  seenPosting = false;
}
// What the farm's courier carries: unread cards that changed since you last opened the Watchtower, newest first.
function letters() {
  if (!summary || shown) return [];
  const since = Number(summary.seenAt) || 0;
  return cards().filter(c => isUnread(c) && (c.state === "new" || c.state === "ready" || c.state === "failed") && (Number(c.updatedAt) || 0) > since)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
function emitLetters() {
  if (!lettersFn || !summary) return;
  const list = letters();
  const key = list.map(c => c.id + ":" + (c.from || "")).join(",");
  if (key === lastLetters) return;
  lastLetters = key;
  try { lettersFn(list); } catch { /* the host draws the courier */ }
}
function onLetters(fn) { lettersFn = typeof fn === "function" ? fn : null; lastLetters = null; emitLetters(); }
// Open one card from outside (a courier letter): its tab and page, scrolled into view with a short flash.
function focusCard(id) {
  const card = cardById(id);
  if (!card || !host) return;
  filter = isUnread(card) ? "unread" : "all";
  const list = viewList().list;
  page = Math.max(0, Math.floor(list.findIndex(c => String(c.id) === String(id)) / PAGE_SIZE));
  render();
  const el = findCardEl(String(id));
  if (!el) return;
  try { el.scrollIntoView({ block: "center", behavior: canAnimate() ? "smooth" : "auto" }); } catch { /* not laid out */ }
  el.classList.remove("just-read");
  void el.offsetWidth;
  el.classList.add("just-read", "focus-flash");
  setTimeout(() => el.classList.remove("just-read", "focus-flash"), 900);
}
function emitAttention() {
  emitLetters();
  const n = attention();
  if (n === lastAttention) return;
  lastAttention = n;
  try { attentionFn?.(n); } catch { /* the host paints the dot */ }
}
function onAttention(fn) {
  attentionFn = typeof fn === "function" ? fn : null;
  lastAttention = attention();
  try { attentionFn?.(lastAttention); } catch { /* ignore */ }
}
function queueFor(bossKey) {
  if (bossKey == null) return [];
  const out = [];
  for (const card of cards()) {
    if (card.state !== "sent" || card.sentTo !== bossKey) continue;
    const name = repoName(card.repo);
    out.push(card.number == null ? `🐙 ${name} CI` : `🐙 ${name}#${card.number}`);
  }
  return out;
}

function clerkSVGClass(el, id) {
  const svg = el?.querySelector(".wt-clerk");
  if (!svg) return;
  const on = (pingUntil.get(id) || 0) > Date.now();
  if (on) {
    if (!svg.classList.contains("is-pinging")) {
      svg.classList.remove("is-pinging");
      void svg.getBoundingClientRect?.();
      svg.classList.add("is-pinging");
    }
  } else svg.classList.remove("is-pinging");
}
function ping(id) {
  pingUntil.set(id, Date.now() + PING_MS);
  const floor = floorEl(id);
  const svg = floor?.querySelector(".wt-clerk");
  if (svg) {
    svg.classList.remove("is-pinging");
    void svg.getBoundingClientRect?.();
    svg.classList.add("is-pinging");
  }
  setTimeout(() => {
    if ((pingUntil.get(id) || 0) > Date.now()) return;
    floorEl(id)?.querySelector(".wt-clerk")?.classList.remove("is-pinging");
  }, PING_MS);
}
function nextText(w) {
  if (checking.has(w.id)) return "checking\u2026";
  const health = healthOf(w);
  if (health === "off") return "off";
  if (health === "broken") {
    if (w.nextRunAt == null || w.nextRunAt <= Date.now()) return "stopped";
    return "retry " + fmtDur(w.nextRunAt - Date.now(), true);
  }
  if (health === "late") return "late " + fmtDur(Math.max(0, Date.now() - (w.nextRunAt || Date.now())), false);
  if (w.nextRunAt == null || w.nextRunAt <= Date.now()) return "due now";
  return "next " + fmtDur(w.nextRunAt - Date.now(), true);
}
function checkedInner(w, health) {
  if (w.lastOkAt == null) return "not checked yet";
  const rel = relShort(w.lastOkAt);
  return health === "broken" ? `last ok <b>${rel}</b> ago` : `checked <b>${rel}</b> ago`;
}
function updateClockTexts() {
  if (!host || !summary) return;
  for (const w of watchers()) {
    const floor = floorEl(w.id);
    if (!floor) continue;
    const next = floor.querySelector(".wt-next");
    if (next) {
      const text = nextText(w);
      if (next.textContent !== text) next.textContent = text;
      if (text.startsWith("late ")) next.title = "This check is overdue. farmd may be busy or asleep.";
      else next.removeAttribute("title");
    }
    const span0 = w.lastRunAt && w.intervalMs ? Math.min(1, Math.max(0, (Date.now() - w.lastRunAt) / w.intervalMs)) : 0;
    floor.style.setProperty("--due", span0.toFixed(3));
    const span = floor.querySelector(".wt-stats > span");
    if (span) {
      const html = checkedInner(w, healthOf(w));
      if (span.dataset.h !== html) { span.dataset.h = html; span.innerHTML = html; }
    }
  }
  for (const el of host.querySelectorAll(".wt-age[data-at]")) {
    const label = fmtAge(Number(el.dataset.at));
    if (el.textContent !== label) el.textContent = label;
  }
  const small = host.querySelector(".wt-empty small");
  if (small) {
    const gh = watchers().find(w => w.id === "github");
    const text = gh?.lastOkAt != null ? `GitHub checked ${relShort(gh.lastOkAt)} ago` : "GitHub not checked yet";
    if (small.textContent !== text) small.textContent = text;
  }
}

function queueFly(occ, dir) {
  if (occ.flyDir) return;
  occ.flyDir = dir;
  flyQueue.push({ occ, dir });
}
function flushFlies() {
  if (pumping || !flyQueue.length) return;
  pumping = true;
  const gen = flyGen;
  const step = () => {
    if (gen !== flyGen) { pumping = false; flyQueue = []; return; }
    const job = flyQueue.shift();
    if (!job) { pumping = false; return; }
    raf(() => { if (gen === flyGen) flyNow(job.occ, job.dir); });
    if (flyQueue.length) flyTimer = setTimeout(step, STAGGER);
    else { pumping = false; flyTimer = null; }
  };
  step();
}
function snapToEnd() {
  flyGen++;
  flyQueue = [];
  if (flyTimer) { clearTimeout(flyTimer); flyTimer = null; }
  pumping = false;
  for (const floor of DESKS) {
    const occ = slot[floor];
    if (!occ) continue;
    occ.token = (occ.token || 0) + 1;
    occ.flyDir = null;
    if (occ.phase === "leaving") slot[floor] = null;
    else occ.phase = "in";
  }
  host?.querySelectorAll(".wt-walker").forEach(el => el.remove());
  host?.querySelector(".wt-shaft")?.classList.remove("on");
}
function beginArrive(agent, floor) {
  const occ = { phase: canAnimate() ? "arriving" : "in", agent, floor, token: 0, flyDir: null, cancel: false };
  slot[floor] = occ;
  if (occ.phase === "arriving") queueFly(occ, "arrive");
}
function beginLeave(floor) {
  const occ = slot[floor];
  if (!occ || occ.phase === "leaving") return false;
  if (!canAnimate()) {
    occ.token = (occ.token || 0) + 1;
    slot[floor] = null;
    return true;
  }
  occ.phase = "leaving";
  occ.pose = leavePose(occ.agent);
  queueFly(occ, "leave");
  return false;
}
function reconcile() {
  for (const floor of DESKS) {
    const list = currentDesk[floor] || [];
    const primary = list[0]?.agent || null;
    const occ = slot[floor];
    if (occ && (occ.phase === "arriving" || occ.phase === "leaving")) {
      if (occ.phase === "arriving" && (!primary || primary.runId !== occ.agent.runId)) occ.cancel = true;
      continue;
    }
    if (!primary) { if (occ) beginLeave(floor); continue; }
    if (!occ) { beginArrive(primary, floor); continue; }
    if (occ.agent.runId !== primary.runId) {
      const still = list.some(item => item.agent.runId === occ.agent.runId);
      if (!still) {
        const cleared = beginLeave(floor);
        if (cleared) beginArrive(primary, floor);
      } else occ.agent = primary;
    } else occ.agent = primary;
  }
  flushFlies();
}
function relPos(el, wrap) {
  const r = el.getBoundingClientRect();
  const b = wrap.getBoundingClientRect();
  return { x: r.left - b.left + r.width / 2 - 20, y: r.top - b.top + r.height / 2 - 20 };
}
function flyNow(occ, dir) {
  occ.flyDir = null;
  if (!host || slot[occ.floor] !== occ) return;
  const token = ++occ.token;
  const wrap = host.querySelector(".wt-tower-wrap");
  const floor = floorEl(occ.floor);
  const artEl = floor?.querySelector(".wt-visit-art");
  const shaft = host.querySelector(".wt-shaft");
  const seat = host.querySelector(".wt-bseat.out");
  const pose = dir === "arrive" ? workPose(occ.agent) : (occ.pose || leavePose(occ.agent));
  if (!canAnimate() || !wrap || !artEl || !shaft || !seat || typeof document.createElement !== "function") {
    finishFly(occ, dir, token);
    return;
  }
  const fromEl = dir === "arrive" ? seat : artEl;
  const toEl = dir === "arrive" ? artEl : seat;
  let from, to, sx;
  try {
    from = relPos(fromEl, wrap);
    to = relPos(toEl, wrap);
    sx = relPos(shaft, wrap).x;
  } catch { finishFly(occ, dir, token); return; }
  if (fromEl.getBoundingClientRect().width < 2 && seat.getBoundingClientRect().width < 2) {
    finishFly(occ, dir, token);
    return;
  }
  shaft.style.setProperty("--acc", accColor(occ.agent.accountId));
  shaft.classList.add("on");
  const wk = document.createElement("div");
  wk.className = "wt-walker";
  wk.setAttribute("aria-hidden", "true");
  wk.innerHTML = art(runRec(occ.agent), pose);
  wk.style.transform = `translate(${from.x}px, ${from.y}px)`;
  wrap.appendChild(wk);
  let ended = false;
  let anim = null;
  const end = () => {
    if (ended) return;
    ended = true;
    try { anim?.cancel(); } catch { /* already finished */ }
    wk.remove();
    if (occ.token !== token) return;
    if (!host.querySelector(".wt-walker")) host.querySelector(".wt-shaft")?.classList.remove("on");
    finishFly(occ, dir, token);
  };
  if (typeof wk.animate === "function") {
    anim = wk.animate([
      { transform: `translate(${from.x}px, ${from.y}px)`, offset: 0 },
      { transform: `translate(${sx}px, ${from.y}px)`, offset: .22 },
      { transform: `translate(${sx}px, ${to.y}px)`, offset: .78 },
      { transform: `translate(${to.x}px, ${to.y}px)`, offset: 1 },
    ], { duration: FLY_MS, easing: "cubic-bezier(.45,0,.55,1)" });
    anim.onfinish = end;
  }
  setTimeout(end, FLY_CAP);
}
function finishFly(occ, dir, token) {
  if (occ.token !== token || slot[occ.floor] !== occ) return;
  if (dir === "arrive") {
    if (occ.cancel) {
      occ.phase = "in";
      beginLeave(occ.floor);
      render();
      return;
    }
    occ.phase = "in";
    paint();
    return;
  }
  slot[occ.floor] = null;
  render();
}

function floorEl(id) {
  if (!host) return null;
  for (const el of host.querySelectorAll(".wt-floor")) if (el.dataset.watcher === id) return el;
  return null;
}
function findCardEl(id) {
  if (!host) return null;
  for (const el of host.querySelectorAll(".wt-card")) if (el.dataset.id === String(id)) return el;
  return null;
}
function findCardByRun(run) {
  if (!host || !run) return null;
  for (const el of host.querySelectorAll(".wt-card")) if (el.dataset.run === run) return el;
  return null;
}
function findVisit(run) {
  if (!host || !run) return null;
  for (const el of host.querySelectorAll(".wt-visit")) {
    if (el.dataset.run === run) return el;
    if ((el.dataset.extra || "").split("|").includes(run)) return el;
  }
  return null;
}
function extrasFor(floor, occ) {
  return (currentDesk[floor] || []).filter(item => !occ || item.agent.runId !== occ.agent.runId);
}
function janitorLine() {
  const rank = { broken: 3, late: 2, off: 1, ok: 0 };
  const bad = watchers().filter(w => w.id !== "janitor" && w.health && w.health !== "ok")
    .sort((a, b) => (rank[b.health] || 0) - (rank[a.health] || 0) || watchers().indexOf(a) - watchers().indexOf(b));
  if (!bad.length) return `<span>all scripts on time</span>`;
  const w = bad[0];
  const cls = w.health === "broken" ? "bad" : w.health === "late" ? "warn" : "";
  const word = w.health === "broken" ? "broken" : w.health === "late" ? "late" : "off";
  return `<span${cls ? ` class="${cls}"` : ""}>${esc(w.name)} is ${word}</span>`;
}
function foundTitle(w) {
  const n = Number(w.found) || 0, c = Number(w.checks) || 0;
  return `${n} ${n === 1 ? "card" : "cards"} made in ${c} ${c === 1 ? "check" : "checks"} since farmd started`;
}
function floorHTML(w, occ, extras, health) {
  const name = w.name || w.id;
  const checkable = DESKS.includes(w.id) && summary?.enabled !== false;
  const btnTitle = w.id === "janitor" ? "The Janitor checks the other scripts" : `Check ${name} now`;
  const aria = checkable ? `${name} script: check now` : `${name} script`;
  const desk = DESKS.includes(w.id);
  let visit = "", link = "", more = "", tag = "";
  if (desk) {
    link = `<i class="wt-link${occ && occ.phase === "in" ? " on" : ""}" aria-hidden="true"></i>`;
    if (!occ) {
      visit = `<div class="wt-visit empty"><div class="wt-visit-art"></div></div>`;
    } else {
      const pose = occ.phase === "leaving" ? (occ.pose || leavePose(occ.agent)) : workPose(occ.agent);
      const cls = occ.phase === "arriving" ? "is-arriving" : occ.phase === "leaving" ? "is-leaving" : "";
      const item = (currentDesk[w.id] || []).find(x => x.agent.runId === occ.agent.runId) || { agent: occ.agent, card: null };
      const title = visitTitle(item, extras);
      const extraIds = extras.map(x => x.agent.runId).filter(Boolean).join("|");
      visit = `<div class="wt-visit${cls ? " " + cls : ""}" data-act="visit" data-run="${esc(occ.agent.runId)}"${extraIds ? ` data-extra="${esc(extraIds)}"` : ""} title="${esc(title)}"><div class="wt-visit-art">${art(runRec(occ.agent), pose)}</div></div>`;
      if (extras.length) more = `<span class="wt-more">+${extras.length}</span>`;
      if (occ.phase === "in") tag = tagHTML(occ.agent);
    }
  }
  const err = health === "broken" && w.lastError ? `<div class="wt-err" title="${esc(w.lastError)}">${esc(w.lastError)}</div>` : "";
  const second = w.id === "janitor" ? janitorLine() : `<span title="${esc(foundTitle(w))}">found <b>${Number(w.found) || 0}</b></span>`;
  return `<div class="wt-fl-h"><span class="wt-fl-ico" aria-hidden="true">${esc(w.icon || "")}</span><b class="wt-fl-name">${esc(name)}</b><span class="wt-health">${esc(health)}</span><span class="wt-next">${esc(nextText(w))}</span></div>`
    + `<div class="wt-fl-b"><div class="wt-desk">${w.id === "slack" ? `<span class="wt-kindtag" title="Each check is one small read-only Claude run (the Slack connector only answers Claude). It uses a little quota.">AGENT</span>` : `<span class="wt-kindtag" title="A plain script. It costs no quota.">SCRIPT</span>`}`
    + `<button class="wt-clerk-btn" type="button"${checkable ? ` data-act="check" data-watcher="${esc(w.id)}"` : " disabled"} title="${esc(btnTitle)}" aria-label="${esc(aria)}">${clerkSVG(health)}</button>`
    + `${link}${visit}${more}</div><div class="wt-stats"><span>${checkedInner(w, health)}</span>${second}<i class="wt-due" aria-hidden="true"></i></div></div>${err}${tag}`;
}
function visitTitle(item, extras) {
  const name = item.agent?.name || "Agent";
  const ref = item.card ? refText(item.card) : "";
  let t = `${name} is reading${ref ? " " + ref : ""}. Spending quota.`;
  if (extras.length) t += " Also " + extras.map(x => x.agent?.name).filter(Boolean).join(", ") + ".";
  return t;
}
function tagHTML(agent) {
  const n = Number(agent.tokens);
  const has = Number.isFinite(n) && n > 0;
  const title = `${agent.name} has used ${has ? comma(n) : "0"} tokens so far`;
  return `<div class="wt-agenttag" title="${esc(title)}"><i></i><b>AGENT</b><span>${esc(agent.name)} \u00b7 ${has ? fmtTokens(n) : "starting"}</span></div>`;
}
function floorKey(w, occ, extras, health) {
  const agent = occ?.agent;
  return [
    w.id, health, w.name, w.icon, w.checks, w.found, w.lastError || "", summary?.enabled === false ? 0 : 1,
    occ?.phase || "", agent?.runId || "", agent?.tokens ?? "", agent?.name || "", agent?.tool ? 1 : 0,
    occ ? workPose(agent) : "", extras.map(x => x.agent.runId).join(","),
    w.id === "janitor" ? watchers().map(x => x.id + ":" + x.health).join(",") : "",
  ].join("|");
}
function ensureFloors() {
  const stack = host.querySelector(".wt-stack");
  const bench = stack?.querySelector(".wt-bench");
  if (!stack || !bench) return;
  const have = new Map();
  for (const el of stack.querySelectorAll(".wt-floor")) have.set(el.dataset.watcher, el);
  const seen = new Set();
  let prev = null;
  for (const w of watchers()) {
    if (!w?.id) continue;
    seen.add(w.id);
    let el = have.get(w.id);
    if (!el) {
      el = document.createElement("section");
      el.className = "wt-floor";
      el.dataset.watcher = w.id;
    }
    // move only when out of place: re-inserting a node restarts its animations
    const ref = prev ? prev.nextElementSibling : (stack.querySelector(".wt-floor") || bench);
    if (el !== ref) stack.insertBefore(el, ref);
    prev = el;
  }
  for (const [id, el] of have) if (!seen.has(id)) el.remove();
}
function paintFloors() {
  ensureFloors();
  for (const w of watchers()) {
    const el = floorEl(w.id);
    if (!el) continue;
    const health = healthOf(w);
    const occ = DESKS.includes(w.id) ? slot[w.id] : null;
    const extras = occ || DESKS.includes(w.id) ? extrasFor(w.id, occ) : [];
    const has = !!(occ && (occ.phase === "in" || occ.phase === "leaving"));
    el.className = `wt-floor is-${health}${has ? " has-agent" : ""}`;
    el.setAttribute("aria-label", `${w.name || w.id} script`);
    if (occ?.agent?.accountId) el.style.setProperty("--acc", accColor(occ.agent.accountId));
    else el.style.removeProperty("--acc");
    const key = floorKey(w, occ, extras, health);
    if (el.dataset.k !== key) {
      el.dataset.k = key;
      el.innerHTML = floorHTML(w, occ, extras, health);
    }
    clerkSVGClass(el, w.id);
  }
}

function cardKey(card) {
  const a = viewAgent(card);
  return [
    card.state, card.readAt ? 1 : 0, card.kind, card.number ?? "", card.repo, card.sentTo || "", card.autoWake ? 1 : 0,
    card.updatedAt || 0, card.createdAt || 0, a?.runId || "", a?.status || "", a?.tokens ?? "",
    a?.endedAt || "", a?.startedAt || "", a?.accountId || "", sig(a?.name), sig(a?.tool),
    sig(card.title), sig(card.summary), sig(card.draft), sig(card.reason), sig(card.from), sig(card.url),
    isCapped() ? 1 : 0, sig(bossSig()),
  ].join("~");
}
function receiptHTML(agent) {
  if (!agent?.endedAt) return "";
  const name = esc(agent.name || "");
  const time = esc(hhmm(agent.endedAt));
  if (agent.status === "done") {
    const tok = fmtTokens(agent.tokens);
    return `<div class="wt-receipt"><i></i>read by ${name} \u00b7 ${tok} tokens \u00b7 ${time}</div>`;
  }
  return `<div class="wt-receipt"><i></i>tried by ${name} \u00b7 ${esc(agent.status || "failed")} \u00b7 ${time}</div>`;
}
function bossMenu(list, card) {
  if (!list.length) return `<div class="wt-menu-empty">No live bosses right now</div>`;
  return list.map(b => `<button role="menuitem" type="button" data-act="send" data-id="${esc(card.id)}" data-boss="${esc(b.id)}" style="--team:${teamVar(b.team)}"><i></i>${esc(b.title || b.id)}</button>`).join("");
}
function actionsHTML(card, agent) {
  const id = esc(card.id);
  const bosses = bossList();
  let html = `<div class="wt-actions"><a class="wt-btn" data-act="open" data-id="${id}" href="${esc(safeURL(card.url) || "#")}" target="_blank" rel="noopener noreferrer" title="Open on GitHub">Open \u2197</a>`;
  if ((card.state === "ready" || card.state === "sent") && card.draft) html += `<button class="wt-btn" type="button" data-act="copy" data-id="${id}">Copy draft</button>`;
  if (card.state !== "sent") {
    html += `<span class="wt-pop"><button class="wt-btn" type="button" data-act="menu" data-menu="boss" data-id="${id}" aria-haspopup="menu" aria-expanded="false" title="Send this card to a boss chat">\u2192 Boss</button><div class="wt-menu" role="menu" hidden><div class="wt-menu-h">SEND TO BOSS</div>${bossMenu(bosses, card)}</div></span>`;
  }
  if (!card.agent || card.state === "failed") {
    const wakeName = seatInfo().name || agent?.name || "an agent";
    html += `<button class="wt-btn pri" type="button" data-act="wake" data-id="${id}" title="Wake ${esc(wakeName)} to read this and draft a reply. Uses quota.">Read it</button>`;
  }
  const plural = KIND_PLURAL[card.kind] || "cards";
  const unread = isUnread(card);
  const readBtn = card.state === "sent" ? ""
    : unread ? `<button class="wt-btn quiet wt-readbtn" type="button" data-act="read" data-id="${id}" title="Mark as read">${CHECK}Mark read</button>`
    : `<button class="wt-btn quiet wt-readbtn" type="button" data-act="unread" data-id="${id}" title="Mark as unread">Mark unread</button>`;
  html += `<span class="wt-pop wt-split end">${readBtn}<button class="wt-btn quiet" type="button" data-act="menu" data-menu="mute" data-id="${id}" aria-haspopup="menu" aria-expanded="false" aria-label="More options">\u25be</button><div class="wt-menu right" role="menu" hidden><button role="menuitem" type="button" data-act="dismiss" data-id="${id}" title="Remove this card from the Dock">Dismiss</button><button role="menuitem" type="button" data-act="mute" data-id="${id}" title="Dismiss and stop making these cards for ${esc(card.repo)}">Mute ${esc(plural)} from ${esc(repoName(card.repo))}</button></div></span></div>`;
  return html;
}
function cardBody(card, agent) {
  const st = card.state;
  if (st === "new") {
    if (card.autoWake && isCapped()) return `<div class="wt-noreply">not read: daily cap reached</div>`;
    if (card.autoWake) return `<div class="wt-noreply">waiting for an agent</div>`;
    return "";
  }
  if (st === "reading" && agent) {
    const n = Number(agent.tokens);
    const has = Number.isFinite(n) && n > 0;
    let small = has ? `${fmtTokens(n)} tokens \u00b7 since ${esc(hhmm(agent.startedAt))}` : "starting";
    if (agent.tool) small += ` \u00b7 ${esc(agent.tool)}`;
    return `<div class="wt-reading"><div class="wt-r-art">${art(runRec(agent), workPose(agent))}</div><div class="wt-r-txt"><b>${esc(agent.name)}</b> is reading<small>${small}</small><div class="wt-r-bar"></div></div></div>`;
  }
  if (st === "ready") {
    let html = "";
    if (card.summary) {
      const open = summaryOpen.has(card.id);
      html += `<div class="wt-summary${open ? "" : " clamp"}">${esc(card.summary)}</div><button class="wt-linkbtn" type="button" data-act="more" data-id="${esc(card.id)}">${open ? "less" : "more"}</button>`;
    }
    if (card.draft) {
      const open = draftOpen.has(card.id);
      html += `<button class="wt-draft-t" type="button" data-act="draft" data-id="${esc(card.id)}" aria-expanded="${open ? "true" : "false"}">draft</button><div class="wt-draft"${open ? "" : " hidden"}>${esc(card.draft)}</div>`;
    } else html += `<div class="wt-noreply">no reply needed</div>`;
    return html;
  }
  if (st === "failed") return `<div class="wt-failnote">The agent stopped (${esc(agent?.status || "failed")}). Nothing was posted.</div>`;
  if (st === "sent") {
    const boss = bossList().find(b => b.id === card.sentTo);
    const who = boss?.title || card.sentTo || "a boss";
    return `<div class="wt-sentnote">sent to <b>${esc(who)}</b> \u00b7 ${esc(hhmm(card.updatedAt))} \u00b7 <button class="wt-linkbtn" type="button" data-act="chat" data-id="${esc(card.id)}">open chat</button></div>`;
  }
  return "";
}
function stateLabel(card) {
  if (card.state === "reading") return "READING";
  if (card.state === "ready") return card.draft ? "DRAFT READY" : "SUMMARY";
  if (card.state === "failed") return "FAILED";
  if (card.state === "sent") return "SENT";
  return card.autoWake ? "QUEUED" : "";
}
const BY_LABEL = { mention: "Mentioned by", review: "Review requested by", assign: "Assigned by" };
function whyText(card) {
  if (card.kind === "stale") return `Stale \u00b7 ${card.reason || "no activity"}`;
  if (card.watcher === "slack") return `${KIND_LABEL[card.kind] || card.reason || ""}${card.from ? ` \u00b7 ${card.from}` : ""}`;
  if (card.from && BY_LABEL[card.kind]) return `${BY_LABEL[card.kind]} @${card.from}`;
  return KIND_LABEL[card.kind] || card.reason || "";
}
function cardHTML(card, agent) {
  const src = SOURCE[card.watcher] || SOURCE.github;
  const label = stateLabel(card);
  const unread = isUnread(card);
  return `<div class="wt-c-top"><i class="wt-dot" aria-hidden="true"></i><span class="wt-srcw" title="From ${esc(src.name)}">${src.svg}<span class="wt-sr">${esc(src.name)}</span></span><span class="wt-ref" title="${esc(refTitle(card))}">${esc(refText(card))}</span><span class="wt-age" data-at="${Number(card.createdAt) || 0}" title="${esc(hhmm(card.createdAt))}">${fmtAge(card.createdAt)}</span>${card.state === "ready" && card.draft ? `<span class="wt-state icon" title="Draft reply ready" aria-label="Draft reply ready">${DRAFT_ICON}</span>` : label ? `<span class="wt-state">${label}</span>` : ""}${unread ? `<span class="wt-sr">unread</span>` : ""}</div><div class="wt-why" title="${esc(card.reason)}">${kindSVG(card.kind)}<span>${esc(whyText(card))}</span></div><div class="wt-title">${esc(card.title)}</div>${cardBody(card, agent)}<div class="wt-foot">${receiptHTML(agent)}${actionsHTML(card, agent)}</div>`;
}
function fillCard(el, card) {
  const st = STATES[card.state] ? card.state : "new";
  const agent = viewAgent(card);
  el.className = `wt-card st-${st}${isUnread(card) ? " unread" : ""}${summaryOpen.has(String(card.id)) || draftOpen.has(String(card.id)) ? " open" : ""}`;
  el.dataset.run = agent?.runId || "";
  if (agent?.accountId) el.style.setProperty("--acc", accColor(agent.accountId));
  else el.style.removeProperty("--acc");
  el.innerHTML = cardHTML(card, agent);
  if (openMenu && openMenu.id === String(card.id)) {
    const kind = openMenu.kind === "mute" ? "mute" : "boss";
    const btn = [...el.querySelectorAll("[data-act=menu]")].find(b => b.dataset.menu === kind);
    const menu = btn?.parentElement?.querySelector(".wt-menu");
    if (btn && menu) { menu.hidden = false; btn.setAttribute("aria-expanded", "true"); placeMenu(menu, btn); el.classList.add("menu-open"); }
  }
}
function emptyHTML() {
  if (!summary) return "";
  if (summary.enabled === false) return `<div class="wt-empty">${clerkSVG("off")}<b>Watchers are off.</b><span>farmd is not running the scripts.</span></div>`;
  const gh = watchers().find(w => w.id === "github");
  const small = gh?.lastOkAt != null ? `<small>GitHub checked ${relShort(gh.lastOkAt)} ago</small>` : `<small>GitHub not checked yet</small>`;
  return `<div class="wt-empty">${clerkSVG("ok")}<b>All quiet.</b><span>Nothing needs you.</span>${small}</div>`;
}
function filterEmptyHTML(all) {
  if (filter === "unread") {
    const read = all.length;
    return `<div class="wt-empty">${clerkSVG("ok")}<b>All caught up.</b><span>Nothing new since you last looked.</span>${read ? `<button class="wt-btn" type="button" data-act="filter" data-filter="all">Show all ${read} cards</button>` : ""}</div>`;
  }
  return `<div class="wt-empty">${clerkSVG("ok")}<b>Nothing read yet.</b><span>Cards you mark read land here.</span></div>`;
}
function paintPager(v) {
  const el = host.querySelector(".wt-pager");
  if (!el) return;
  let html = "";
  if (v.pages > 1) {
    const from = page * PAGE_SIZE + 1, to = Math.min(v.list.length, (page + 1) * PAGE_SIZE);
    const dots = Array.from({ length: v.pages }, (_, i) => `<button type="button" class="wt-pg${i === page ? " on" : ""}" data-act="page" data-page="${i}" aria-label="Page ${i + 1}"${i === page ? ' aria-current="page"' : ""}>${i + 1}</button>`).join("");
    html = `<span class="wt-pg-n">${from}\u2013${to} of ${v.list.length}</span><span class="wt-pg-nav"><button type="button" class="wt-pg arrow" data-act="page" data-page="${page - 1}" aria-label="Previous page"${page === 0 ? " disabled" : ""}>\u2039</button>${dots}<button type="button" class="wt-pg arrow" data-act="page" data-page="${page + 1}" aria-label="Next page"${page >= v.pages - 1 ? " disabled" : ""}>\u203a</button></span>`;
  }
  if (el.dataset.k !== html) { el.dataset.k = html; el.innerHTML = html; }
  el.hidden = !html;
}
function paintCards() {
  const box = host.querySelector(".wt-cards");
  if (!box) return;
  const v = viewList();
  paintPager(v);
  const viewKey = `${filter}|${page}`;
  if (box.dataset.view !== viewKey) { box.dataset.view = viewKey; box.innerHTML = ""; box.dataset.mode = ""; box.scrollTop = 0; }
  const list = v.items;
  if (!list.length) {
    if (box.querySelector(".wt-card.leaving")) return;
    const html = v.all.length ? filterEmptyHTML(v.all) : emptyHTML();
    const key = sig(html);
    if (box.dataset.mode !== "empty" || box.dataset.k !== key) {
      box.dataset.mode = "empty";
      box.dataset.k = key;
      box.innerHTML = html;
    }
    return;
  }
  if (box.dataset.mode === "empty") { box.innerHTML = ""; box.dataset.mode = "cards"; box.dataset.k = ""; }
  const seen = new Set();
  const keep = new Set(list.map(c => String(c.id)));
  let prev = null;
  for (const card of list) {
    const id = String(card.id);
    seen.add(id);
    let el = findCardEl(id);
    if (!el) {
      el = document.createElement("article");
      el.className = "wt-card";
      el.dataset.id = id;
    }
    // move only when out of place: re-inserting a card replays its entry animation (the Dock looked like it kept refreshing)
    let ref = prev ? prev.nextElementSibling : box.firstElementChild;
    while (ref && (ref.classList.contains("leaving") || !keep.has(ref.dataset.id))) ref = ref.nextElementSibling;
    if (el !== ref) box.insertBefore(el, ref);
    prev = el;
    const key = cardKey(card);
    if (el.dataset.k !== key) {
      const wasHl = el.classList.contains("hl");
      el.dataset.k = key;
      fillCard(el, card);
      if (wasHl) el.classList.add("hl");
    }
  }
  for (const el of [...box.querySelectorAll(".wt-card")]) {
    if (seen.has(el.dataset.id) || el.classList.contains("leaving")) continue;
    if (!canAnimate()) { el.remove(); continue; }
    el.classList.add("leaving");
    const id = el.dataset.id;
    setTimeout(() => {
      if (!el.isConnected) return;
      if (viewList().items.some(c => String(c.id) === id)) { el.classList.remove("leaving"); return; }
      const rest = [...box.querySelectorAll(".wt-card:not(.leaving)")];
      const before = new Map(rest.map(c => [c, c.getBoundingClientRect()]));
      el.remove();
      paintCards();
      for (const c of rest) {
        const a = before.get(c), b = c.isConnected ? c.getBoundingClientRect() : null;
        if (!a || !b || (a.left === b.left && a.top === b.top)) continue;
        c.animate([{ transform: `translate(${a.left - b.left}px,${a.top - b.top}px)` }, { transform: "none" }], { duration: 260, easing: "cubic-bezier(.2,.8,.2,1)" });
      }
    }, 200);
  }
}
function dockHeadHTML() {
  const list = cards();
  const unread = unreadCount();
  const counts = { unread, read: list.length - unread, all: list.length };
  const names = { unread: "Unread", read: "Read", all: "All" };
  const reading = list.filter(c => c.state === "reading").length;
  const tabs = FILTERS.map(f => `<button type="button" role="tab" class="wt-tab${f === filter ? " on" : ""}" data-act="filter" data-filter="${f}" aria-selected="${f === filter}">${names[f]}<b>${counts[f]}</b></button>`).join("");
  const bits = [`<div class="wt-tabs" role="tablist" aria-label="Show cards">${tabs}</div>`];
  if (reading > 0) bits.push(`<span class="busy"><i></i><b>${reading}</b> reading</span>`);
  bits.push(`<span class="right${unreachable ? " bad" : ""}">${unreachable ? "farmd unreachable \u00b7 retrying" : ""}</span>`);
  bits.push(`<button type="button" class="wt-btn quiet wt-allread" data-act="readall" title="Mark every card as read"${unread ? "" : " disabled"}>${CHECKS}Mark all read</button>`);
  return bits.join("");
}
function paintHead() {
  const meta = host.querySelector(".wt-meta");
  if (!meta) return;
  const seat = seatInfo();
  const capped = isCapped();
  const login = summary?.login || "";
  const wakes = summary ? (Number(summary.wakesToday) || 0) : 0;
  const cap = summary ? (Number(summary.wakeCap ?? 20) || 0) : 20;
  const key = `${login}|${wakes}|${cap}|${capped ? 1 : 0}|${seat.name}|${seat.effort}|${summary ? 1 : 0}`;
  if (meta.dataset.k === key) return;
  meta.dataset.k = key;
  meta.classList.toggle("capped", capped);
  const loginEl = meta.querySelector(".wt-login");
  loginEl.textContent = login ? `watching @${login}` : "watching \u2026";
  loginEl.title = login ? "GitHub account the scripts check" : "Looking up your GitHub login";
  const wakesEl = meta.querySelector(".wt-wakes");
  wakesEl.innerHTML = `wakes <b>${wakes}</b> / ${cap}`;
  wakesEl.title = capped
    ? "Daily cap reached. The scripts stop waking agents until midnight. Read it still works."
    : "Agent runs started today / daily cap";
  meta.querySelector(".wt-seat").textContent = summary ? `on call: ${seat.name}${seat.effort ? ", " + seat.effort : ""}` : "on call: \u2026";
}
function paintBench() {
  const n = summary ? awayCount() : 0;
  const seat = seatInfo();
  let note;
  if (!summary) note = { cls: "", text: "free \u00b7 no quota in use" };
  else if (n > 0) note = { cls: "busy", text: `${n} reading \u00b7 using quota` };
  else if (isCapped()) note = { cls: "capped", text: "cap reached \u00b7 resumes at midnight" };
  else note = { cls: "", text: "free \u00b7 no quota in use" };
  const seatsEl = host.querySelector(".wt-bseats");
  const noteEl = host.querySelector(".wt-bench-note");
  if (!seatsEl || !noteEl) return;
  const key = `${n}|${note.cls}|${note.text}|${seat.name}|${seat.accountId}|${summary ? 1 : 0}`;
  if (seatsEl.dataset.k === key) return;
  seatsEl.dataset.k = key;
  let html = "";
  for (let i = 0; i < 3; i++) {
    const out = n > 0 && i >= 3 - n;
    if (out) html += `<span class="wt-bseat out" data-spot="${i}" title="Out reading a card"><small>out</small></span>`;
    else html += `<span class="wt-bseat" data-spot="${i}" title="${esc(seat.name)}, on call">${summary ? art(benchRec(i, seat.accountId), "idle") : ""}</span>`;
  }
  seatsEl.innerHTML = html;
  noteEl.className = "wt-bench-note" + (note.cls ? " " + note.cls : "");
  noteEl.textContent = note.text;
}
function paintAlert() {
  const wt = host.querySelector(".wt");
  if (!wt) return;
  const ws = watchers();
  let alert = "quiet";
  if (ws.some(w => w.health === "broken")) alert = "broken";
  else if (unreadCount() > 0 || ws.some(w => w.health === "late")) alert = "found";
  wt.dataset.alert = alert;
  wt.classList.toggle("is-disabled", summary?.enabled === false);
}
function applyHl() {
  if (!host) return;
  const card = hlRun ? findCardByRun(hlRun) : null;
  const visit = hlRun ? findVisit(hlRun) : null;
  for (const el of host.querySelectorAll(".wt-card.hl, .wt-visit.hl")) {
    if (el !== card && el !== visit) el.classList.remove("hl");
  }
  if (card) card.classList.add("hl");
  if (visit) visit.classList.add("hl");
}
function measureMore() {
  if (!host || !shown) return;
  for (const s of host.querySelectorAll(".wt-summary.clamp")) {
    const btn = s.nextElementSibling;
    if (!btn || btn.dataset.act !== "more") continue;
    if (s.clientHeight > 0 && s.scrollHeight <= s.clientHeight + 1) btn.hidden = true;
  }
}
function paint() {
  if (!host) return;
  paintAlert();
  paintHead();
  paintFloors();
  paintBench();
  const head = host.querySelector(".wt-dock-h");
  if (head) {
    const html = dockHeadHTML();
    if (head.dataset.k !== html) { head.dataset.k = html; head.innerHTML = html; }
  }
  paintCards();
  updateClockTexts();
  applyHl();
  raf(measureMore);
}
function render() {
  if (!host) { emitAttention(); return; }
  if (!canAnimate()) snapToEnd();
  currentDesk = summary ? deskMap() : { github: [], stale: [], slack: [] };
  if (summary) reconcile();
  paint();
  emitAttention();
}

function build(el) {
  el.innerHTML = `<div class="wt" data-alert="quiet"><div class="wt-tower-wrap"><div class="wt-lantern" aria-hidden="true"><div class="wt-cap"></div><div class="wt-glass"><i class="wt-lamp"></i><i class="wt-beam"></i></div><div class="wt-gallery"></div></div><div class="wt-tower"><header class="wt-head"><span class="wt-sign">WATCHTOWER</span><div class="wt-meta"><span class="wt-login" title="Looking up your GitHub login">watching \u2026</span><span class="wt-wakes" title="Agent runs started today / daily cap">wakes <b>0</b> / 20</span><span class="wt-seat" title="The agent the script wakes for a card, and its effort">on call: \u2026</span></div></header><div class="wt-trunk" aria-hidden="true"></div><div class="wt-stack"><i class="wt-shaft" aria-hidden="true"></i><section class="wt-bench" aria-label="On-call agents"><div class="wt-bench-h"><b>ON CALL</b><span class="wt-bench-note">free \u00b7 no quota in use</span></div><div class="wt-bseats"></div><i class="wt-door" aria-hidden="true"></i></section></div></div></div><section class="wt-dock" aria-label="The Dock"><div class="wt-dock-roof" aria-hidden="true"><i class="wt-bollard b1"></i><i class="wt-bollard b2"></i><i class="wt-mast"></i><i class="wt-bollard b3"></i></div><div class="wt-plaque">${ANCHOR}<span>The Dock</span></div><div class="wt-dock-h"></div><div class="wt-cards"></div><nav class="wt-pager" aria-label="Dock pages" hidden></nav></section></div>`;
}
function placeMenu(menu, btn) {
  const cardsBox = host.querySelector(".wt-cards");
  if (!cardsBox || !btn.getBoundingClientRect) return;
  const br = btn.getBoundingClientRect();
  const cr = cardsBox.getBoundingClientRect();
  menu.classList.toggle("up", br.bottom + 200 > cr.bottom);
}
function closeMenus() {
  if (!host) { openMenu = null; return; }
  for (const menu of host.querySelectorAll(".wt-menu")) menu.hidden = true;
  for (const btn of host.querySelectorAll("[aria-haspopup]")) btn.setAttribute("aria-expanded", "false");
  for (const el of host.querySelectorAll(".wt-card.menu-open")) el.classList.remove("menu-open");
  openMenu = null;
}
function toggleMenu(btn) {
  const menu = btn.parentElement?.querySelector(".wt-menu");
  if (!menu) return;
  const willOpen = !!menu.hidden;
  closeMenus();
  if (!willOpen) return;
  menu.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  placeMenu(menu, btn);
  btn.closest(".wt-card")?.classList.add("menu-open");
  openMenu = { id: btn.dataset.id, kind: btn.dataset.menu === "mute" ? "mute" : "boss" };
}
function actEl(e) {
  const n = e.target instanceof Element ? e.target : e.target?.parentElement;
  if (!n?.closest) return null;
  const el = n.closest("[data-act]");
  return el && host.contains(el) ? el : null;
}
function cardById(id) { return cards().find(c => String(c.id) === String(id)) || null; }

async function postJSON(url, body) {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
    let data = null;
    try { data = await r.json(); } catch { data = null; }
    if (!r.ok) {
      toast(r.status === 409 ? "Already being read" : (data && typeof data.error === "string" && data.error ? data.error : "Could not reach farmd"));
      return null;
    }
    return data && typeof data === "object" ? data : { ok: true };
  } catch {
    toast("Could not reach farmd");
    return null;
  }
}
async function doCheck(id) {
  const w = watchers().find(x => x.id === id);
  if (!w || (id !== "github" && id !== "stale") || summary?.enabled === false) return;
  ping(id);
  checking.set(id, { sinceRun: w.lastRunAt, until: Date.now() + CHECK_MS });
  updateClockTexts();
  toast(`Checking ${w.name} now`);
  if (!live) {
    setTimeout(() => {
      const cur = watchers().find(x => x.id === id);
      if (cur) {
        cur.lastRunAt = Date.now();
        cur.lastOkAt = cur.lastRunAt;
        cur.nextRunAt = Date.now() + (cur.intervalMs || 180000);
        if (cur.health === "late" || cur.health === "broken") cur.health = "ok";
      }
      checking.delete(id);
      render();
    }, PING_MS);
    return;
  }
  const res = await postJSON("/api/watch/check", { watcher: id });
  if (res) poll();
  else { checking.delete(id); updateClockTexts(); }
}
async function doWake(card) {
  const name = seatInfo().name || "an agent";
  if (!live) {
    const seat = seatInfo();
    card.state = "reading";
    card.agent = { runId: "watch-demo-" + Math.random().toString(16).slice(2, 10), seat: seat.alias, name, accountId: seat.accountId, startedAt: Date.now(), status: "running" };
    delete card.agent.endedAt;
    summary.wakesToday = (summary.wakesToday || 0) + 1;
    toast(`Waking ${name}\u2026`);
    render();
    return;
  }
  const res = await postJSON(`/api/watch/cards/${encodeURIComponent(card.id)}/wake`, {});
  if (!res) return;
  toast(`Waking ${name}\u2026`);
  poll();
}
async function doDismiss(card, mute) {
  const plural = KIND_PLURAL[card.kind] || "cards";
  const msg = mute ? `Muted ${plural} from ${repoName(card.repo)}` : "Dismissed";
  if (!live) {
    summary.cards = cards().filter(c => c.id !== card.id);
    toast(msg);
    render();
    return;
  }
  const res = await postJSON(`/api/watch/cards/${encodeURIComponent(card.id)}/dismiss`, { mute: !!mute });
  if (!res) return;
  toast(msg);
  poll();
}
async function doRead(card, read) {
  const was = card.readAt;
  if (read) card.readAt = card.readAt || Date.now(); else delete card.readAt;
  render();
  const el = read ? findCardEl(String(card.id)) : null;
  if (el && canAnimate()) { el.classList.add("just-read"); setTimeout(() => el.classList.remove("just-read"), 900); }
  if (!live) return;
  const res = await postJSON(`/api/watch/cards/${encodeURIComponent(card.id)}/read`, { read });
  if (!res) { if (was) card.readAt = was; else delete card.readAt; render(); }
}
async function doReadAll() {
  const list = cards().filter(isUnread);
  if (!list.length) return;
  const t = Date.now();
  for (const c of list) c.readAt = t;
  toast(`Marked ${list.length} read`);
  render();
  if (live && await postJSON("/api/watch/read-all", {})) poll();
}
function setFilter(f) {
  if (!FILTERS.includes(f) || (f === filter && page === 0)) return;
  filter = f;
  page = 0;
  try { localStorage.setItem("af-wt-filter", f); } catch { /* private mode */ }
  closeMenus();
  render();
}
async function doCopy(card) {
  if (!card.draft) return;
  try {
    await navigator.clipboard.writeText(card.draft);
    toast("Draft copied");
  } catch { /* leave the draft on the card */ }
}
async function doSend(card, boss) {
  const text = `${card.reason} on ${card.repo}${card.number != null ? "#" + card.number : ""}: ${card.title}\n${card.url}${card.summary ? "\n\n" + card.summary : ""}`;
  if (live) {
    const res = await postJSON(`/api/watch/cards/${encodeURIComponent(card.id)}/sent`, { bossKey: boss.id });
    if (!res) return;
  } else {
    card.state = "sent";
    card.sentTo = boss.id;
    card.updatedAt = Date.now();
  }
  try { await navigator.clipboard.writeText(text); } catch { /* still open the chat */ }
  try { opts.openChat?.(boss); } catch { /* host opens the chat */ }
  toast("Copied. Paste it into the chat");
  if (live) poll(); else render();
}
function onClick(e) {
  const btn = actEl(e);
  if (!btn) { closeMenus(); return; }
  const act = btn.dataset.act;
  const id = btn.dataset.id;
  if (act === "menu") { toggleMenu(btn); return; }
  if (act === "draft") {
    closeMenus();
    const d = btn.closest(".wt-card")?.querySelector(".wt-draft");
    if (!d) return;
    const open = !!d.hidden;
    d.hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) draftOpen.add(id); else draftOpen.delete(id);
    btn.closest(".wt-card")?.classList.toggle("open", draftOpen.has(id) || summaryOpen.has(id));
    return;
  }
  if (act === "more") {
    closeMenus();
    const s = btn.previousElementSibling;
    if (!s?.classList.contains("wt-summary")) return;
    const clamped = s.classList.toggle("clamp");
    btn.hidden = false;
    btn.textContent = clamped ? "more" : "less";
    if (clamped) summaryOpen.delete(id); else summaryOpen.add(id);
    btn.closest(".wt-card")?.classList.toggle("open", draftOpen.has(id) || summaryOpen.has(id));
    return;
  }
  if (act === "visit") {
    closeMenus();
    hlRun = btn.dataset.run || null;
    applyHl();
    const card = findCardByRun(hlRun);
    try { card?.scrollIntoView({ block: "nearest" }); } catch { /* layout not ready */ }
    return;
  }
  closeMenus();
  if (act === "open") {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
    e.preventDefault();
    const card = cardById(id);
    const url = safeURL(card?.url);
    if (url) window.open(url, "_blank", "noopener");
    if (card && isUnread(card)) doRead(card, true);
    return;
  }
  if (act === "check") { doCheck(btn.dataset.watcher); return; }
  if (act === "filter") { setFilter(btn.dataset.filter); return; }
  if (act === "page") {
    const n = Number(btn.dataset.page);
    if (Number.isInteger(n) && n >= 0 && n !== page) { page = n; render(); }
    return;
  }
  if (act === "readall") { doReadAll(); return; }
  const card = cardById(id);
  if (!card) return;
  if (act === "copy") doCopy(card);
  else if (act === "wake") doWake(card);
  else if (act === "read") doRead(card, true);
  else if (act === "unread") doRead(card, false);
  else if (act === "dismiss") doDismiss(card, false);
  else if (act === "mute") doDismiss(card, true);
  else if (act === "chat") {
    const boss = bossList().find(b => b.id === card.sentTo) || { id: card.sentTo };
    try { opts.openChat?.(boss); } catch { /* host opens the chat */ }
  } else if (act === "send") {
    const boss = bossList().find(b => String(b.id) === btn.dataset.boss);
    if (boss) doSend(card, boss);
  }
}
function onOver(e) {
  const n = e.target instanceof Element ? e.target : null;
  if (!n) return;
  const visit = n.closest(".wt-visit:not(.empty)");
  const card = n.closest(".wt-card");
  if (visit && !visit.contains(e.relatedTarget)) {
    hlRun = visit.dataset.run || null;
    applyHl();
    const target = findCardByRun(hlRun);
    try { target?.scrollIntoView({ block: "nearest" }); } catch { /* ignore */ }
  } else if (card && !visit && !card.contains(e.relatedTarget) && card.dataset.run) {
    hlRun = card.dataset.run;
    applyHl();
  }
}
function onOut(e) {
  const n = e.target instanceof Element ? e.target : null;
  if (!n) return;
  const zone = n.closest(".wt-card, .wt-visit");
  if (!zone || zone.contains(e.relatedTarget)) return;
  const to = e.relatedTarget instanceof Element ? e.relatedTarget.closest?.(".wt-card, .wt-visit") : null;
  if (!to) { hlRun = null; applyHl(); }
}
function onDocClick(e) {
  const n = e.target instanceof Element ? e.target : e.target?.parentElement;
  if (n?.closest?.("#watchtower .wt-menu, #watchtower [data-act=menu]")) return;
  closeMenus();
}
function onKey(e) { if (e.key === "Escape") closeMenus(); }
function bind() {
  host.addEventListener("click", onClick);
  host.addEventListener("mouseover", onOver);
  host.addEventListener("mouseout", onOut);
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onKey);
}

function noteRuns(data) {
  const prev = new Map(watchers().map(w => [w.id, w.lastRunAt]));
  for (const w of data?.watchers || []) {
    const was = prev.get(w.id);
    if (was != null && w.lastRunAt != null && w.lastRunAt > was) {
      if (Date.now() > (pingUntil.get(w.id) || 0) - 200) ping(w.id);
      const c = checking.get(w.id);
      if (c && (c.sinceRun == null || w.lastRunAt > c.sinceRun)) checking.delete(w.id);
    }
  }
}
async function poll() {
  if (!live) return;
  const gen = ++pollGen;
  try {
    const r = await fetch("/api/watch");
    if (gen !== pollGen) return;
    if (!r.ok) throw new Error(String(r.status));
    const data = await r.json();
    if (gen !== pollGen) return;
    noteRuns(data);
    unreachable = false;
    summary = data;
    if (shown && data?.attention > 0) markSeen();
    render();
  } catch {
    if (gen !== pollGen) return;
    unreachable = true;
    render();
  }
}
function schedulePoll() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  if (!live) return;
  pollTimer = setTimeout(() => { pollTimer = null; poll().then(schedulePoll, schedulePoll); }, shown ? POLL_SHOW : POLL_HIDE);
}
function tick() {
  const now = Date.now();
  for (const [id, c] of checking) if (now > c.until) checking.delete(id);
  if (shown) updateClockTexts();
}
function demoSummary() {
  const now = Date.now();
  const seat = { alias: "sonnet-ir", effort: "low", name: "Sonnet 5.5 \u00b7 IR", accountId: "claude:ir" };
  const agent = (runId, extra) => ({ runId, seat: seat.alias, name: seat.name, accountId: seat.accountId, startedAt: now - 2 * 60000, status: "running", ...extra });
  return {
    enabled: true, login: "octo-dev", wakesToday: 3, wakeCap: 20, agentSeat: seat, attention: 3,
    watchers: [
      { id: "github", name: "GitHub", icon: "\uD83D\uDC19", intervalMs: 180000, lastRunAt: now - 60000, lastOkAt: now - 60000, nextRunAt: now + 72000, lastError: null, health: "ok", checks: 148, found: 4 },
      { id: "stale", name: "Stale PRs", icon: "\u23F3", intervalMs: 3600000, lastRunAt: now - 22 * 60000, lastOkAt: now - 22 * 60000, nextRunAt: now + 38 * 60000, lastError: null, health: "ok", checks: 3, found: 1 },
      { id: "slack", name: "Slack", icon: "\uD83D\uDCAC", intervalMs: 1200000, lastRunAt: now - 5 * 60000, lastOkAt: now - 5 * 60000, nextRunAt: now + 7 * 60000, lastError: null, health: "ok", checks: 31, found: 2 },
      { id: "janitor", name: "Janitor", icon: "\uD83E\uDDF9", intervalMs: 600000, lastRunAt: now - 16 * 60000, lastOkAt: now - 16 * 60000, nextRunAt: now - 6 * 60000, lastError: null, health: "late", checks: 20, found: 0 },
    ],
    cards: [
      { id: "slack:C01:1700000000.1", watcher: "slack", kind: "dm", repo: "DM", number: null, title: "Mira Lee in DM (2 messages)", url: "https://example.slack.com/archives/D01/p1", from: "Mira Lee", reason: "sent you a DM", createdAt: now - 6 * 60000, updatedAt: now - 3 * 60000, state: "ready", autoWake: true, agent: agent("watch-slack1", { endedAt: now - 3 * 60000, status: "done", tokens: 900 }), summary: "Mira asks whether the hotfix is on test yet.", draft: "Yes, it went to test an hour ago." },
      { id: "gh:acme/client:1432:mention", watcher: "github", kind: "mention", repo: "acme/client", number: 1432, title: "Fix shade picker on Safari", url: "https://github.com/acme/client/pull/1432", from: "mira", reason: "mentioned you", createdAt: now - 4 * 60000, updatedAt: now - 2 * 60000, state: "reading", autoWake: true, agent: agent("watch-1a2b3c4d", { tokens: 1234 }) },
      { id: "gh:acme/parser:88:review", watcher: "github", kind: "review", repo: "acme/parser", number: 88, title: "Retry S3 uploads with backoff", url: "https://github.com/acme/parser/pull/88", from: "kenji", reason: "requested your review", createdAt: now - 22 * 60000, updatedAt: now - 18 * 60000, state: "ready", autoWake: true,
        summary: "Adds exponential backoff (3 tries, 0.5 s \u2192 4 s) around the upload call and a new metric for retries. Tests cover the retry path but not the give-up path, and the timeout constant is duplicated in two files. Small, safe change otherwise; CI is green.",
        draft: "Looks good overall, thanks! Two small things:\n1. Could we add a test for the give-up path (all 3 tries fail)?\n2. UPLOAD_TIMEOUT_S is defined in both upload.py and config.py, so let's keep one.\nHappy to approve after that.",
        agent: agent("watch-ready", { startedAt: now - 22 * 60000, endedAt: now - 18 * 60000, status: "done", tokens: 3200 }) },
      { id: "gh:acme/cad-infra:ci", watcher: "github", kind: "ci", repo: "acme/cad-infra", number: null, title: "deploy-dev \u00b7 build failed on main", url: "https://github.com/acme/cad-infra/actions", from: null, reason: "CI failed", createdAt: now - 9 * 60000, updatedAt: now - 9 * 60000, state: "new", autoWake: false },
      { id: "gh:acme/monitor:51:assign", watcher: "github", kind: "assign", repo: "acme/monitor", number: 51, title: "Alert noise on weekend deploys", url: "https://github.com/acme/monitor/issues/51", from: "lee", reason: "assigned you", createdAt: now - 60 * 60000, updatedAt: now - 43 * 60000, readAt: now - 30 * 60000, state: "failed", autoWake: true, agent: agent("watch-failed", { startedAt: now - 60 * 60000, endedAt: now - 43 * 60000, status: "timeout", tokens: 800 }) },
      { id: "gh:acme/client:1398:stale", watcher: "github", kind: "stale", repo: "acme/client", number: 1398, title: "Bump Next.js to 16.2", readAt: now - 20 * 60000, url: "https://github.com/acme/client/pull/1398", from: "octo-dev", reason: "no activity for 2 days", createdAt: now - 2 * 86400000, updatedAt: now - 22 * 60000, state: "sent", autoWake: true, sentTo: "boss-1",
        summary: "Next.js 16.2 is two days quiet. The bump is small and CI was green when it opened.",
        draft: "This bump has been quiet for two days. I can take it if you want it landed.",
        agent: agent("watch-sent", { startedAt: now - 2 * 86400000, endedAt: now - 26 * 60000, status: "done", tokens: 2100 }) },
    ],
  };
}

function start(o) {
  opts = o || {};
  live = !!opts.live;
  if (!live) summary = demoSummary();
  host = watchHost();
  booted = true;
  if (!host) { emitAttention(); return; }
  if (!host.querySelector(".wt")) build(host);
  if (!bound) { bind(); bound = true; }
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(tick, 1000);
  if (live) { poll(); schedulePoll(); }
  else render();
}
function show(on) {
  shown = !!on;
  if (!booted) return;
  if (live) { schedulePoll(); if (shown) markSeen().then(poll); }
  if (!host) return;
  if (!shown) snapToEnd();
  render();
}
function agentUpdate(rec) {
  if (!rec || rec.key == null) return;
  agents.set(rec.key, rec);
  if (host) render();
}
function agentRemove(key) {
  if (!agents.has(key)) return;
  agents.delete(key);
  if (host) render();
}

root.Watchtower = { start, show, agentUpdate, agentRemove, attention, onAttention, onLetters, focusCard, queueFor };
})(typeof window !== "undefined" ? window : globalThis);
