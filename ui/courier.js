/* Agent Farm — the Watchtower courier. When the Watchtower has something new for you, a courier rides in along
 * Watchtower Lane, drops one small letter per message at the lane's mailbox by the WATCHTOWER LN sign (3 at most, then
 * "+N"), and rides home. Letters stay until you open the Watchtower; hover one to see what it is and when it came, click
 * it to open that card.
 *
 *   Courier.start({ graph, path, canAnimate, openCard })   graph() → road graph, path(fromNode, toNode) → points
 *   Courier.update(letters)                                 letters: Watchtower cards, newest first
 */
(function (root) {
"use strict";
const SPEED = 230, LANE = 4.5, MAX_LETTERS = 3, DROP_MS = 140, WAIT_MS = 700;
const KIND = { mention: "Mentioned you", review: "Review request", assign: "Assigned to you", ci: "CI failed", stale: "Stale PR", dm: "Sent you a DM", thread: "Replied in your thread" };
const BY = { mention: "Mentioned by", review: "Review requested by", assign: "Assigned by" };
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let opts = {}, layer = null, pile = null, rider = null, trip = null, raf = 0;
let letters = [];              // what the Watchtower says is waiting, newest first
const atDoor = new Set();      // ids already dropped at the door
let first = true;

const COURIER = `<svg viewBox="0 0 34 30" aria-hidden="true">
  <circle class="cr-wheel" cx="8" cy="25.5" r="3.4"/><circle class="cr-wheel" cx="27" cy="25.5" r="3.4"/>
  <path class="cr-frame" d="M8 25.5h15l4-12.5h3"/><path class="cr-frame" d="M27 13l-1.5 12.5"/>
  <rect class="cr-bag" x="3.5" y="13.5" width="9" height="7.5" rx="2"/><path class="cr-strap" d="M8 14l7-7.5"/>
  <ellipse class="cr-body" cx="17" cy="14" rx="7.2" ry="7"/>
  <circle class="cr-eye" cx="19.6" cy="13" r="1.1"/><circle class="cr-eye" cx="23" cy="13" r="1.1"/>
  <circle class="cr-blush" cx="22.8" cy="16" r="1.3"/>
  <path class="cr-cap" d="M10.5 9.2Q17 3 23.6 8.6z"/><path class="cr-cap" d="M22.5 8.4l4.2 1.2-4.6.9z"/>
</svg>`;
const ENVELOPE = `<svg viewBox="0 0 22 17" aria-hidden="true">
  <rect class="lt-paper" x="1" y="2" width="20" height="14" rx="2.4"/>
  <path class="lt-flap" d="M1.8 3.2L11 10l9.2-6.8"/>
  <circle class="lt-eye" cx="8.2" cy="12" r=".95"/><circle class="lt-eye" cx="13.8" cy="12" r=".95"/>
  <circle class="lt-blush" cx="6.4" cy="13.6" r="1.1"/><circle class="lt-blush" cx="15.6" cy="13.6" r="1.1"/>
  <circle class="lt-seal" cx="11" cy="9.4" r="2.1"/>
</svg>`;

function geo() { try { return opts.graph?.()?.geo || null; } catch { return null; } }
function canAnimate() { try { return !!opts.canAnimate?.(); } catch { return false; } }
// the mailbox: on Watchtower Lane's lower kerb, just left of the WATCHTOWER LN sign (the pile hangs left of this point)
const SIGN_FROM_END = 146, ROAD_HALF = 12;
function doorSpot() {
  const g = geo();
  return g?.laneY != null && g.laneEnd ? { x: g.laneEnd - SIGN_FROM_END - 10, y: g.laneY + ROAD_HALF + 3, laneY: g.laneY } : null;
}
// a clock time today, else weekday and time (the tooltip is built once per letter, so no "5m ago" that would go stale)
const when = t => {
  if (!(t > 0)) return "";
  const d = new Date(t), today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString("en-US", today ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
};

function build() {
  const city = document.getElementById("city-main");
  if (!city || layer) return !!layer;
  layer = document.createElement("div");
  layer.className = "courier-layer";
  layer.innerHTML = `<div class="cr-pile" hidden><span class="cr-box" aria-hidden="true"><i></i></span><span class="cr-letters"></span><b class="cr-more" hidden></b></div>`;
  city.appendChild(layer);
  pile = layer.querySelector(".cr-pile");
  pile.addEventListener("click", e => {
    const el = e.target.closest?.("[data-card]");
    if (el) opts.openCard?.(el.dataset.card);
  });
  if (root.ResizeObserver) new ResizeObserver(() => placePile()).observe(city);
  return true;
}

function letterHTML(c, i) {
  const slack = c.watcher === "slack";
  const who = slack ? `${KIND[c.kind] || c.reason || "Slack"}${c.from ? ` · ${c.from}` : ""}`
    : c.from && BY[c.kind] ? `${BY[c.kind]} @${c.from}` : (KIND[c.kind] || c.reason || "Watchtower");
  const ref = slack ? `Slack · ${c.repo || ""}` : c.number == null ? `${c.repo} · CI` : `${String(c.repo).split("/").pop()}#${c.number}`;
  const at = when(c.at || c.updatedAt || c.createdAt);   // when the message was sent; older cards fall back to when the watcher saw it
  return `<button type="button" class="cr-letter" style="--i:${i}" data-card="${esc(c.id)}" data-tip-h="Watchtower" data-tip="${esc(who)}" data-tip-sub="${at ? esc(at) + " · " : ""}${esc(ref)} · click to open" aria-label="${esc(who)}, ${esc(ref)}${at ? ", " + esc(at) : ""}">${ENVELOPE}</button>`;
}

function placePile() {
  const p = doorSpot();
  if (!pile || !p) return;
  pile.style.transform = `translate(${p.x.toFixed(1)}px,${p.y.toFixed(1)}px) translateX(-100%)`;
}

function paintPile(popId) {
  if (!build()) return;
  const here = letters.filter(c => atDoor.has(String(c.id)));
  pile.hidden = !here.length;
  if (!here.length) return;
  placePile();
  const show = here.slice(0, MAX_LETTERS);
  const box = pile.querySelector(".cr-letters");
  const key = show.map(c => c.id + "|" + (c.from || "")).join(",");
  if (box.dataset.k !== key) {
    box.dataset.k = key;
    box.innerHTML = show.map(letterHTML).join("");
    if (popId) box.querySelector(`[data-card="${CSS.escape(String(popId))}"]`)?.classList.add("pop");
  }
  const more = pile.querySelector(".cr-more");
  more.hidden = here.length <= MAX_LETTERS;
  more.textContent = `+${here.length - MAX_LETTERS}`;
  more.title = `${here.length} new on the Watchtower`;
}

/* ---------- the ride ---------- */
// in along Watchtower Lane from the right edge to the mailbox, and back
function routeFor(dir) {
  const spot = doorSpot(), g = geo();
  if (!spot || !g?.laneEnd) return null;
  const out = [{ x: g.laneEnd, y: spot.laneY }, { x: spot.x - 20, y: spot.laneY }];
  return dir === "in" ? out : out.reverse();
}
function measure(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  return cum;
}
function pointAt(pts, cum, d) {
  let i = 0;
  while (i < cum.length - 2 && cum[i + 1] < d) i++;
  const a = pts[i], b = pts[i + 1], seg = Math.max(.001, cum[i + 1] - cum[i]), t = Math.min(1, Math.max(0, (d - cum[i]) / seg));
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
  return { x: a.x + dx * t - dy / len * LANE, y: a.y + dy * t + dx / len * LANE, dx };
}
const ease = t => t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;

function ride(dir, done) {
  const pts = routeFor(dir);
  if (!pts || !build()) { done(); return; }
  if (!rider) {
    rider = document.createElement("div");
    rider.className = "cr-rider";
    rider.innerHTML = `<div class="cr-hop">${COURIER}</div>`;
    layer.appendChild(rider);
  }
  const cum = measure(pts), total = cum[cum.length - 1];
  const dur = Math.max(1200, total / SPEED * 1000), t0 = performance.now();
  let face = 1;
  rider.classList.toggle("carrying", dir === "in");
  rider.hidden = false;
  const step = now => {
    const p = Math.min(1, (now - t0) / dur);
    const at = pointAt(pts, cum, ease(p) * total);
    if (Math.abs(at.dx) > .5) face = at.dx < 0 ? -1 : 1;
    rider.style.transform = `translate(${at.x.toFixed(1)}px,${at.y.toFixed(1)}px) translate(-50%,-80%) scaleX(${face})`;
    rider.style.opacity = dir === "out" && p > .9 ? String((1 - p) * 10) : "";
    if (p < 1) { raf = requestAnimationFrame(step); return; }
    raf = 0;
    done();
  };
  raf = requestAnimationFrame(step);
}

function deliver(ids) {
  trip = { ids };
  ride("in", () => {
    ids.forEach((id, i) => setTimeout(() => { atDoor.add(id); paintPile(id); }, i * DROP_MS));
    setTimeout(() => ride("out", () => {
      if (rider) rider.hidden = true;
      trip = null;
      sync();
    }), ids.length * DROP_MS + WAIT_MS);
  });
}

/* ---------- state ---------- */
function sync() {
  const ids = letters.map(c => String(c.id));
  for (const id of [...atDoor]) if (!ids.includes(id)) atDoor.delete(id);
  const fresh = ids.filter(id => !atDoor.has(id) && !trip?.ids.includes(id));
  if (first) {   // on page load: whatever is waiting is already at the door, no ride
    first = false;
    fresh.forEach(id => atDoor.add(id));
  } else if (fresh.length) {
    if (!trip && canAnimate()) deliver(fresh);
    else if (!trip) fresh.forEach(id => atDoor.add(id));
  }
  if (!letters.length && trip) {   // opened the Watchtower mid-ride: send the courier home
    if (raf) cancelAnimationFrame(raf);
    raf = 0; trip = null;
    if (rider) rider.hidden = true;
  }
  paintPile();
}

function start(o) {
  opts = o || {};
  build();
}
function update(list) {
  letters = Array.isArray(list) ? list.filter(c => c && c.id != null) : [];
  sync();
}

root.Courier = { start, update };
})(typeof window !== "undefined" ? window : globalThis);
