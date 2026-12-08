/* Agent Farm — themed hover tooltips. Any element with data-tip gets one: data-tip-h is the small heading, data-tip the
 * main line, data-tip-sub the footnote (data-tip-soon="1" turns it orange). The accent bar takes the element's --fc colour.
 * The tooltip re-reads the element every second while open, so live values (countdowns) stay current. */
(function (root) {
"use strict";
const SHOW_MS = 220, GAP = 10, EDGE = 8;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let tip = null, cur = null, showT = 0, poll = 0;

function ensure() {
  if (tip) return tip;
  tip = document.createElement("div");
  tip.className = "af-tip";
  tip.setAttribute("role", "tooltip");
  document.body.appendChild(tip);
  return tip;
}
function fill(el) {
  const d = el.dataset, key = [d.tipH, d.tip, d.tipSub, d.tipSoon].join("|");
  if (tip.dataset.k === key) return;
  tip.dataset.k = key;
  tip.innerHTML = `${d.tipH ? `<small>${esc(d.tipH)}</small>` : ""}<b>${esc(d.tip)}</b>${d.tipSub ? `<span${d.tipSoon ? ` class="soon"` : ""}>${esc(d.tipSub)}</span>` : ""}`;
  const acc = getComputedStyle(el).getPropertyValue("--fc").trim();
  if (acc) tip.style.setProperty("--tip-acc", acc); else tip.style.removeProperty("--tip-acc");
}
function place(el) {
  const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
  const x = Math.max(EDGE, Math.min(innerWidth - w - EDGE, r.left + r.width / 2 - w / 2));
  let y = r.top - h - GAP;
  const below = y < EDGE;
  if (below) y = r.bottom + GAP;
  tip.classList.toggle("below", below);
  tip.style.left = `${Math.round(x)}px`;
  tip.style.top = `${Math.round(y)}px`;
  tip.style.setProperty("--tip-x", `${Math.round(Math.max(12, Math.min(w - 12, r.left + r.width / 2 - x)))}px`);
}
function show(el) {
  ensure();
  cur = el;
  fill(el);
  place(el);
  tip.classList.add("on");
  clearInterval(poll);
  poll = setInterval(() => { if (!cur || !cur.isConnected || !cur.dataset.tip) return hide(); fill(cur); place(cur); }, 1000);
}
function hide() {
  clearTimeout(showT); clearInterval(poll);
  cur = null;
  tip?.classList.remove("on");
}
document.addEventListener("pointerover", e => {
  const el = e.target instanceof Element ? e.target.closest("[data-tip]") : null;
  if (el === cur) return;
  clearTimeout(showT);
  if (!el) return hide();
  if (cur) return show(el);
  showT = setTimeout(() => show(el), SHOW_MS);
});
document.documentElement.addEventListener("pointerleave", hide);
document.addEventListener("pointerdown", hide);
addEventListener("scroll", hide, true);
addEventListener("blur", hide);

root.AFTip = { hide };
})(typeof window !== "undefined" ? window : globalThis);
