/* Agent Farm — Moonshot room on the board: the current idea session as one line in the room header (sticky notes per
 * idea, coloured by round) and a document view (live progress while running, the outcome when done).
 *   Moonshot.start({ live }) — live polls /api/ideas every 5 s; demo shows a sample session.
 */
(function (root) {
"use strict";
const POLL_MS = 5000, RECENT_MS = 24 * 3600e3, MAX_NOTES = 10;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let sessions = [], shownId = null, docEl = null, docId = null, live = false;

const current = () => sessions.find(s => s.state === "running") || sessions.find(s => s.endedAt && Date.now() - s.endedAt < RECENT_MS) || null;
const steps = s => ["scout", ...Array.from({ length: s.collideRounds }, (_, i) => `collide ${i + 1}`), "champion", "shortlist"];
const phaseText = s => s.state === "running" ? (s.phase === "starting" ? "starting" : s.phase.startsWith("collide") ? `${s.phase}/${s.collideRounds}` : s.phase)
  : s.state === "done" ? "done · open" : s.state;

function notes(s) {
  const list = [];
  for (const [round, n] of Object.entries(s.byRound || {})) for (let i = 0; i < n; i++) list.push(round === "scout" ? "" : "c");
  for (let i = 0; i < s.wildCards && i < list.length; i++) list[i] = "w";
  const more = list.length > MAX_NOTES ? list.length - MAX_NOTES : 0;
  return list.slice(0, MAX_NOTES).map(c => `<i${c ? ` class="${c}"` : ""}></i>`).join("") + (more ? `<small>+${more}</small>` : "");
}

function render() {
  const el = document.getElementById("ms-st");
  if (!el) return;
  const s = current();
  el.hidden = !s;
  if (!s) { shownId = null; return; }
  const key = `${s.id}|${s.state}|${s.phase}|${s.ideas}|${s.wildCards}`;
  if (el.dataset.k === key) return;
  el.dataset.k = key; shownId = s.id;
  el.title = `${s.title}\n${s.ideas} ideas · ${s.wildCards} wild cards${s.overlap != null ? ` · sources overlap ${Math.round(s.overlap * 100)}%` : ""}\nClick to ${s.state === "running" ? "see progress" : "open the document"}`;
  el.innerHTML = `<span aria-hidden="true">🚀</span><span class="ms-t">${esc(s.title)}</span><span class="ms-ph">${s.ideas} ideas · ${esc(phaseText(s))}</span><span class="ms-notes">${notes(s)}</span>`;
  if (docId === s.id) openDoc(s.id, true);
}

function ensureDoc() {
  if (docEl) return docEl;
  docEl = document.createElement("div");
  docEl.className = "modal ms-doc"; docEl.setAttribute("role", "dialog"); docEl.setAttribute("aria-label", "Moonshot session");
  docEl.innerHTML = `<div class="modal-card"><div class="modal-h"><div style="flex:1;min-width:0"><h2 id="ms-doc-t"></h2><div class="ms-meta" id="ms-doc-m"></div></div><button class="d-close" aria-label="Close">✕</button></div><div class="ms-steps" id="ms-doc-s"></div><div class="md" id="ms-doc-b"></div></div>`;
  document.body.appendChild(docEl);
  const close = () => { docEl.classList.remove("open"); docId = null; };
  docEl.querySelector(".d-close").addEventListener("click", close);
  docEl.addEventListener("click", e => { if (e.target === docEl) close(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && docId) close(); });
  return docEl;
}

async function openDoc(id, refresh) {
  const el = ensureDoc();
  let s = sessions.find(x => x.id === id);
  if (live) { try { const r = await fetch(`/api/ideas/${encodeURIComponent(id)}`); if (r.ok) s = (await r.json()).idea; } catch { /* keep the summary */ } }
  if (!s) return;
  docId = id;
  el.querySelector("#ms-doc-t").textContent = `🚀 ${s.title}`;
  const who = (s.seats || []).map(x => x.name).join(", ");
  el.querySelector("#ms-doc-m").textContent = `${s.state} · ${s.ideas} ideas · ${s.wildCards} wild cards · ${s.web ? "web search on" : "no web search"}${who ? ` · ${who}` : ""}${s.outcomePath ? ` · ${s.outcomePath}` : ""}`;
  const all = steps(s), at = all.indexOf(s.phase);
  el.querySelector("#ms-doc-s").innerHTML = all.map((p, i) => `<span class="${s.state !== "running" || i < at ? "done" : i === at ? "on" : ""}">${s.state !== "running" || i < at ? "✓ " : ""}${esc(p)}</span>`).join("");
  const body = s.outcome ? root.AFMarkdown.mdHTML(s.outcome)
    : s.state === "running" ? `<p>Agents are working in the Moonshot room. The document appears here when the shortlist is written.</p>${s.problem ? `<div class="md-h md-h2">Problem</div><p>${esc(s.problem)}</p>` : ""}`
    : `<p>${esc(s.error || s.warning || "No document for this session.")}</p>`;
  const b = el.querySelector("#ms-doc-b");
  if (b._h !== body) { b._h = body; b.innerHTML = body; }
  if (!refresh) el.classList.add("open");
}

async function poll() {
  try {
    const r = await fetch("/api/ideas");
    if (r.ok) { sessions = (await r.json()).ideas || []; render(); }
  } catch { /* farmd restarting: keep the last view */ }
}

const DEMO = [{ id: "idea-demo", title: "Bring people back to the library", state: "running", phase: "collide 1", collideRounds: 2, web: true,
  ideas: 31, byRound: { scout: 25, "collide 1": 6 }, wildCards: 0, overlap: .22, startedAt: Date.now() - 6e5, endedAt: null,
  seats: [{ name: "Hydrogen" }, { name: "DeepSeek Flash" }, { name: "Sonnet 5.5 · IR" }, { name: "Opus 5.5 · IR" }, { name: "GPT Terra" }],
  problem: "A neighbourhood library's in-person visits dropped 40% in five years. What could bring people back through the door?" }];

function start(opts) {
  live = !!opts?.live;
  document.addEventListener("click", e => { if (e.target.closest?.("#ms-st") && shownId) openDoc(shownId); });
  if (live) { poll(); setInterval(poll, POLL_MS); }
  else { sessions = DEMO; render(); }
}

root.Moonshot = { start, openDoc, _sessions: () => sessions };
})(typeof window !== "undefined" ? window : globalThis);
