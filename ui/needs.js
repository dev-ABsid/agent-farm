/* Agent Farm — more "Waiting on you" items from farmd (GET /api/needs): captchas that hold work until you solve them
 * (Open to solve · Solved) and runs that stopped before finishing (Dismiss).
 *
 *   NeedsBoard.start({ onChange })   poll farmd every 5 s (live board only); onChange() re-renders the sidebar
 *   NeedsBoard.html()                markup for the sidebar's Waiting on you list
 *   NeedsBoard.count()               items, for the sidebar badge
 *   NeedsBoard.holdFor(runId)        the open captcha holding that run (the board keeps its worker on the floor as "needs you")
 */
(function (root) {
"use strict";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ago = t => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 1 ? "just now" : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`; };
const HOLDS = { mtg: "meeting", idea: "Moonshot", loop: "loop", run: "run" };

let needs = { captchas: [], unfinished: [] }, last = "", onChange = () => {}, busy = new Set();

async function poll() {
  try {
    const r = await fetch("/api/needs", { cache: "no-store" });
    if (!r.ok) return;
    const n = await r.json(), key = JSON.stringify(n);
    if (key === last) return;
    last = key; needs = { captchas: n.captchas || [], unfinished: n.unfinished || [] };
    onChange();
  } catch { /* farmd restarting: keep the last list */ }
}

function held(c) {
  const kinds = c.owners.map(o => HOLDS[o.split(":")[0]] || "work");
  return [...new Set(kinds)].map(k => `${kinds.filter(x => x === k).length} ${k}${kinds.filter(x => x === k).length > 1 ? "s" : ""}`).join(", ");
}

// The open captcha holding a run (its loop waits on it), so the board can keep that worker on the floor as "needs you".
function holdFor(runId) {
  if (!runId) return null;
  return needs.captchas.find(c => (c.runs || []).includes(runId)
    || (c.owners || []).some(o => o.startsWith("loop:") && runId.startsWith(o.slice(5) + "-t"))) || null;
}

function buttons(c) {
  return `<button class="btn ok" data-captcha-open="${esc(c.id)}"${busy.has(c.id) ? " disabled" : ""}>Open browser to solve</button><button class="btn" data-captcha-solved="${esc(c.id)}"${busy.has(c.id) ? " disabled" : ""}>Solved</button>`;
}

function html(skip = new Set()) {
  const caps = needs.captchas.filter(c => !skip.has(c.id)).map(c => `<div class="need">
      <p><b>Captcha on ${esc(c.site)}</b> · ${esc(held(c))} on hold · ${esc(ago(c.openedAt))}</p>
      <code title="${esc(c.url)}">${esc(c.url)}</code>
      <div class="btns">${buttons(c)}</div></div>`);
  const runs = needs.unfinished.map(u => `<div class="need">
      <p><b>${esc(u.label)}</b> · stopped before finishing · ${esc(ago(u.endedAt))}</p>
      <code>${esc(u.brief || `${u.provider}/${u.model}`)}</code>
      <div class="btns"><span class="d-note">Re-run with --until to keep it going</span><button class="btn" data-unfinished-dismiss="${esc(u.runId)}">Dismiss</button></div></div>`);
  return caps.join("") + runs.join("");
}

async function post(path, id) {
  busy.add(id); onChange();
  try {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (!r.ok) { const e = await r.json().catch(() => ({})); alert(e.error || `farmd said ${r.status}`); }
  } catch (err) { alert(`could not reach farmd: ${err.message}`); }
  busy.delete(id); last = ""; await poll(); onChange();
}

document.addEventListener("click", e => {
  const b = e.target.closest("[data-captcha-open],[data-captcha-solved],[data-unfinished-dismiss]");
  if (!b || b.disabled) return;
  const d = b.dataset;
  if (d.captchaOpen) post(`/api/captchas/${encodeURIComponent(d.captchaOpen)}/open`, d.captchaOpen);
  else if (d.captchaSolved) post(`/api/captchas/${encodeURIComponent(d.captchaSolved)}/solved`, d.captchaSolved);
  else if (d.unfinishedDismiss) post(`/api/needs/unfinished/${encodeURIComponent(d.unfinishedDismiss)}/dismiss`, d.unfinishedDismiss);
});

root.NeedsBoard = {
  start(o) { onChange = o.onChange || onChange; poll(); setInterval(poll, 5000); },
  html, holdFor, buttons, count: () => needs.captchas.length + needs.unfinished.length,
};
})(window);
