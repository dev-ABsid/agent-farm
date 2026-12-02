/* Agent Farm — character art (shared by the app and the design sheets).
 *
 *   AFChars.workerSVG(id, status, { species?, color, role? })   → <svg> string
 *   AFChars.bossSVG(id, status, { kind?, color })                → <svg> string
 *
 * status (workers): working | thinking | waiting | error | done | idle
 * status (bosses):  working | thinking | delegating | waiting | idle
 * role gear: dev (headset) | research (specs + magnifier) | test (goggles + flask)
 * All art is original; body color = account color (workers) or team color (bosses).
 */
(function (root) {
"use strict";
const INK = "#1d1a2e";
const hash = s => { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
function shade(hex, t) {
  const n = parseInt(hex.slice(1), 16); let r = n >> 16, g = n >> 8 & 255, b = n & 255;
  const f = t < 0 ? 0 : 255, p = Math.abs(t);
  r = Math.round(r + (f - r) * p); g = Math.round(g + (f - g) * p); b = Math.round(b + (f - b) * p);
  return "#" + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

/* ---------------- 8 worker species ----------------
 * Lantern and Jelly are the originals. The other six each get their own silhouette (tall, wide, spiky, hollow,
 * one-sided) so they tell apart as solid shapes, and share the Lantern's lit look: gradient body, rim light, glow. */
const G = c => `url(#wg${c.slice(1)})`;
const lit = (p, c, l) => `<path d="${p}" fill="none" stroke="${c}" stroke-width="7" opacity=".2"/><path d="${p}" fill="${G(c)}"/><path d="${p}" fill="none" stroke="${l}" stroke-width="1.4" stroke-opacity=".6" stroke-linejoin="round"/>`;
const shine = (x1, y1, cx, cy, x2, y2) => `<path d="M${x1} ${y1} Q${cx} ${cy} ${x2} ${y2}" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" opacity=".55"/>`;
const SPECIES = {
  lantern: { name: "Lantern", desc: "Pocket lantern (Codex design, neon)", lantern: true, top: 10, face: [40, 38, 1.4] },
  jelly: { name: "Jelly", desc: "Drifting jellyfish", top: 13, face: [40, 31, 1],
    draw: (c, d, l) => `<g class="tent" stroke="${c}" stroke-width="3.2" fill="none" stroke-linecap="round"><path d="M26 42 q-3 7 0 13 q3 6 -1 12"/><path d="M35 44 q-3 7 0 13 q3 6 0 11"/><path d="M45 44 q3 7 0 13 q-3 6 0 11"/><path d="M54 42 q3 7 0 13 q-3 6 1 12"/></g><path d="M17 40 C17 22 27 13 40 13 C53 13 63 22 63 40 C59 44 55 40 51 44 C47 40 44 45 40 44 C36 45 33 40 29 44 C25 40 21 44 17 40Z" fill="${c}"/><path d="M21 36 C22 26 30 19 39 17.5" stroke="#fff" stroke-width="2" fill="none" opacity=".35" stroke-linecap="round"/><g fill="${l}" opacity=".7"><circle cx="31" cy="22" r="1.6"/><circle cx="53" cy="26" r="1.3"/><circle cx="47" cy="19" r="1"/></g>` },
  axolotl: { name: "Axolotl", desc: "Smiley axolotl with frilly gills", lit: true, top: 14, face: [40, 41, 1.15],
    draw: (c, d, l) => { const fr = (x1, y1, qx, qy, x2, y2) => `<path d="M${x1} ${y1} Q${qx} ${qy} ${x2} ${y2}" stroke="${l}" stroke-width="5" fill="none" stroke-linecap="round"/><circle cx="${x2}" cy="${y2}" r="3.3" fill="#ff9fb5"/>`;
      return `<g class="gl">${fr(25, 29, 18, 21, 13, 15)}${fr(21, 35, 13, 30, 6, 28)}${fr(19, 42, 12, 41, 6, 42)}</g><g class="gl r">${fr(55, 29, 62, 21, 67, 15)}${fr(59, 35, 67, 30, 74, 28)}${fr(61, 42, 68, 41, 74, 42)}</g><path d="M52 61 Q66 62 70 54 Q70 66 54 67Z" fill="${d}"/><ellipse cx="40" cy="61" rx="13" ry="8" fill="${d}"/><ellipse cx="31" cy="64" rx="3.5" ry="2.5" fill="${l}"/><ellipse cx="49" cy="64" rx="3.5" ry="2.5" fill="${l}"/>${lit("M40 23 C56 23 63 32 63 41 C63 52 53 58 40 58 C27 58 17 52 17 41 C17 32 24 23 40 23Z", c, l)}${shine(23, 37, 25, 30, 32, 27)}`; } },
  bunny: { name: "Bunny", desc: "Bunny with one floppy ear", lit: true, top: 8, face: [40, 50, 1.1],
    draw: (c, d, l) => `${lit("M30 35 C24 22 24 6 29 3 C34 1 37 16 37 33Z", c, l)}<path d="M30.5 29 C27.5 20 28 10 30 7.5 C32 10 34 20 34 30Z" fill="#ff9fb5" opacity=".6"/>${lit("M44 33 C45 18 50 10 56 10 C63 10 68 16 66 22 C64 26 58 22 56 24 C52 27 51 33 50 35Z", c, l)}<path d="M48 30 C49 21 52 15 57 14 C61 14 63 17 62 19" fill="none" stroke="#ff9fb5" stroke-width="3" stroke-linecap="round" opacity=".6"/><ellipse cx="29" cy="67" rx="7" ry="3.5" fill="${d}"/><ellipse cx="51" cy="67" rx="7" ry="3.5" fill="${d}"/>${lit("M40 30 C54 30 62 41 62 52 C62 62 53 68 40 68 C27 68 18 62 18 52 C18 41 26 30 40 30Z", c, l)}${shine(24, 45, 25, 38, 31, 35)}` },
  crab: { name: "Crab", desc: "Sideways crab, claws up", lit: true, top: 12, face: [40, 48, 1.05],
    draw: (c, d, l) => `<g stroke="${d}" stroke-width="3" stroke-linecap="round" fill="none"><path d="M20 56 L11 62 L9 68 M25 59 L19 67 M60 56 L69 62 L71 68 M55 59 L61 67"/></g><path d="M21 46 Q12 42 12 33 M59 46 Q68 42 68 33" stroke="${d}" stroke-width="4" fill="none" stroke-linecap="round"/><g class="clw">${lit("M12 34 C3 34 1 22 7 16 L10 23 L14 14 C21 18 20 34 12 34Z", c, l)}</g><g class="clw c2">${lit("M68 34 C77 34 79 22 73 16 L70 23 L66 14 C59 18 60 34 68 34Z", c, l)}</g>${lit("M40 33 C58 33 67 41 67 49 C67 58 56 63 40 63 C24 63 13 58 13 49 C13 41 22 33 40 33Z", c, l)}${shine(21, 43, 25, 37, 32, 36)}` },
  snail: { name: "Snail", desc: "Slow and steady, spiral shell", lit: true, top: 17, face: [23, 47, .85],
    draw: (c, d, l) => `<g stroke="${l}" stroke-width="2.2" stroke-linecap="round" fill="none"><path d="M18 35 Q15 28 13 22 M28 35 Q30 28 32 22"/></g><circle cx="13" cy="21" r="2.6" fill="${l}"/><circle cx="32" cy="21" r="2.6" fill="${l}"/><path d="M12 63 Q11 33 23 33 Q35 33 35 50 L64 56 Q73 58 73 63 Q73 67 65 67 H17 Q12 67 12 63Z" fill="${l}"/>${lit("M33 40 A19 19 0 1 1 71 40 A19 19 0 1 1 33 40Z", c, l)}<path d="M52 40 m0 -3 a3 3 0 1 1 -3 3 a6 6 0 0 1 6 -6 a9 9 0 0 1 9 9 a12 12 0 0 1 -12 12 a15 15 0 0 1 -15 -15" fill="none" stroke="${d}" stroke-width="2.6" stroke-linecap="round" opacity=".7"/>${shine(40, 31, 43, 25, 50, 23)}` },
  mug: { name: "Mug", desc: "Coffee mug, always steaming", lit: true, top: 6, face: [37, 47, 1.05],
    draw: (c, d, l) => `<g class="smoke" fill="none" stroke="#e8ecff" stroke-width="2.2" stroke-linecap="round" opacity=".55"><path d="M31 20 q-3 -4 0 -8 q3 -4 0 -8"/><path d="M43 20 q-3 -4 0 -8 q3 -4 0 -8"/></g><path d="M53 35 H58 Q67 35 67 45.5 Q67 56 58 56 H53" fill="none" stroke="${d}" stroke-width="6" stroke-linecap="round"/>${lit("M19 27 H55 V58 Q55 67 46 67 H28 Q19 67 19 58Z", c, l)}<ellipse cx="37" cy="27" rx="18" ry="4.5" fill="${l}"/><ellipse cx="37" cy="27.6" rx="15" ry="3" fill="#3a2418"/><path d="M24 35 V58" stroke="#fff" stroke-width="3" stroke-linecap="round" opacity=".35"/>` },
  cloud: { name: "Cloud", desc: "Puffy rain cloud", lit: true, top: 16, face: [40, 45, 1.1],
    draw: (c, d, l) => `<g fill="#8fd6ff"><path class="drop" d="M27 62 q3 5 0 7 q-3 -2 0 -7z"/><path class="drop d2" d="M42 64 q3 5 0 7 q-3 -2 0 -7z"/><path class="drop d3" d="M56 61 q3 5 0 7 q-3 -2 0 -7z"/></g>${lit("M17 59 Q6 59 6 49 Q6 39 17 39 Q19 27 31 27 Q37 16 50 20 Q61 22 63 33 Q75 34 75 46 Q75 59 63 59Z", c, l)}${shine(12, 47, 13, 42, 18, 41)}${shine(35, 27, 39, 22, 46, 22)}` },
};
const SPECIES_IDS = Object.keys(SPECIES);
/* Old round species, now only the bodies of the six themed bosses. */
const BOSS_BASES = {
  blob: { name: "Blob", desc: "Squishy jelly drop", top: 10, face: [40, 46, 1],
    draw: (c, d) => `<path d="M40 14 C54 14 65 31 65 47 C65 61 55 68 40 68 C25 68 15 61 15 47 C15 31 26 14 40 14Z" fill="${c}"/><path d="M37 15 C37 9 41 6 44 8 C42 10 42 12 42 15Z" fill="${c}"/><path d="M18 54 C22 64 32 67 40 67 C50 67 60 63 63 54 C58 62 50 64 40 64 C30 64 22 61 18 54Z" fill="${d}" opacity=".5"/><ellipse cx="28" cy="30" rx="4.5" ry="7.5" fill="#fff" opacity=".35" transform="rotate(28 28 30)"/>` },
  bot: { name: "Bot", desc: "Hover-bot, screen face", top: 16, face: [40, 38, .95], screen: true,
    draw: (c, d, l, o = {}) => `${o.noAntenna ? "" : `<path d="M40 18 V11" stroke="${d}" stroke-width="2"/><circle class="ant" cx="40" cy="9" r="3" fill="${l}"/>`}<rect x="11" y="30" width="6" height="14" rx="2.5" fill="${d}"/><rect x="63" y="30" width="6" height="14" rx="2.5" fill="${d}"/><rect x="15" y="18" width="50" height="42" rx="11" fill="${c}"/><rect x="21" y="24" width="38" height="28" rx="7" fill="#12162e"/><rect x="24" y="26.5" width="10" height="3" rx="1.5" fill="#fff" opacity=".14"/><path d="M34 60 h12 l-2 4 h-8z" fill="${d}"/><ellipse class="jet" cx="40" cy="67" rx="3" ry="4" fill="#ffcf5a"/>` },
  orb: { name: "Orb", desc: "Tiny ringed planet", top: 17, face: [40, 37, .95],
    draw: (c, d, l, o = {}) => { const r = o.ring || l; return `<ellipse cx="40" cy="41" rx="31" ry="8" transform="rotate(-14 40 41)" fill="none" stroke="${r}" stroke-width="3" opacity=".4"/><circle cx="40" cy="40" r="21" fill="${c}"/><path d="M22 48 A21 21 0 0 0 58 48 A24 18 0 0 1 22 48Z" fill="${d}" opacity=".35"/><ellipse cx="32" cy="30" rx="5" ry="7" fill="#fff" opacity=".3" transform="rotate(35 32 30)"/><path d="M9.9 48.5 A31 8 -14 0 0 70.1 33.5" fill="none" stroke="${r}" stroke-width="3" stroke-linecap="round"/>`; } },
  flame: { name: "Flame", desc: "Friendly little fire", top: 8, face: [40, 50, .9],
    draw: (c, d, l) => `<path class="flick" d="M40 8 C47 20 61 27 61 46 C61 60 51 68 40 68 C29 68 19 60 19 46 C19 36 25 29 30 23 C31 31 34 34 37 34 C35 24 37 16 40 8Z" fill="${c}"/><path d="M40 30 C44 38 53 42 53 52 C53 61 47 65 40 65 C33 65 27 61 27 52 C27 46 31 42 34 38 C36 42 38 42 40 30Z" fill="${l}" opacity=".55"/>` },
  cube: { name: "Cube", desc: "Chunky voxel block", top: 12, face: [37, 42, 1], pixel: true,
    draw: (c, d, l) => `<path d="M17 23 L28 12 L68 12 L57 23Z" fill="${l}"/><path d="M57 23 L68 12 L68 52 L57 63Z" fill="${d}"/><rect x="17" y="23" width="40" height="40" rx="2" fill="${c}"/><rect x="20" y="26" width="7" height="3" fill="#fff" opacity=".35"/>` },
  shroom: { name: "Shroom", desc: "Spotty mushroom cap", top: 11, face: [40, 54, .9],
    draw: c => `<path d="M22 42 C22 60 30 67 40 67 C50 67 58 60 58 42 Z" fill="#fff1dc"/><path d="M11 41 C11 21 25 12 40 12 C55 12 69 21 69 41 C69 46 64 47 59 45 C50 42 30 42 21 45 C16 47 11 46 11 41Z" fill="${c}"/><g fill="#fff" opacity=".85"><circle cx="27" cy="25" r="4.5"/><circle cx="45" cy="19" r="5"/><circle cx="58" cy="32" r="3.5"/><circle cx="19" cy="36" r="2.6"/><circle cx="40" cy="33" r="2.6"/></g>` },
};

/* ---------------- faces ---------------- */
function face(st, cx, cy, k, ink, sp, o = {}) {
  const px = sp.pixel, scr = sp.screen;
  const S = `stroke="${ink}" stroke-width="1.6" fill="none" stroke-linecap="${px ? "square" : "round"}" stroke-linejoin="round"`;
  const look = st === "delegating" ? "working" : st;
  const EYES = {
    working:  px ? `<rect x="-7" y="-2.5" width="4" height="5"/><rect x="3" y="-2.5" width="4" height="5"/>` : `<ellipse cx="-5" cy="0" rx="1.9" ry="2.5"/><ellipse cx="5" cy="0" rx="1.9" ry="2.5"/>`,
    thinking: px ? `<rect x="-5" y="-4.5" width="4" height="5"/><rect x="5" y="-4.5" width="4" height="5"/>` : `<ellipse cx="-3.5" cy="-1.7" rx="1.9" ry="2.5"/><ellipse cx="6.5" cy="-1.7" rx="1.9" ry="2.5"/>`,
    waiting:  px ? `<rect x="-8" y="-3.5" width="5.5" height="6"/><rect x="2.5" y="-3.5" width="5.5" height="6"/>` : `<ellipse cx="-5" cy="0" rx="2.3" ry="3"/><ellipse cx="5" cy="0" rx="2.3" ry="3"/>`,
  };
  let f = "";
  if (!o.hideEyes) {
    if (EYES[look]) {
      f += `<g class="eyes" fill="${ink}">${EYES[look]}</g>`;
      if (!px && !scr && look !== "thinking") f += `<circle cx="-4.3" cy="-1" r=".75" fill="#fff"/><circle cx="5.7" cy="-1" r=".75" fill="#fff"/>`;
    }
    if (look === "error") f += `<path d="M-7.5 -2.5 l3.5 2.5 l-3.5 2.5 M7.5 -2.5 l-3.5 2.5 l3.5 2.5" ${S}/>`;
    if (look === "done") f += `<path d="M-7.5 1 q2.5 -3.2 5 0 M2.5 1 q2.5 -3.2 5 0" ${S}/>`;
    if (look === "idle") f += `<path d="M-7 .5 q2 1.4 4 0 M3 .5 q2 1.4 4 0" ${S}/>`;
  }
  if (o.brows) {
    if (look === "working") f += `<path d="M-8.5 -5.2 l5 1.4 M8.5 -5.2 l-5 1.4" ${S} stroke-width="1.5"/>`;
    if (look === "thinking") f += `<path d="M-8 -6.5 q2.5 -1.5 5 -.4 M3 -5 l5 .4" ${S} stroke-width="1.4"/>`;
  }
  if (!o.hideMouth) f += {
    working: o.brows ? `<path d="M-3.5 4.6 q3.5 3 7 0" ${S}/>` : `<path d="M-2.5 5 q2.5 2 5 0" ${S}/>`,
    thinking: `<path d="M-1 6 h4" ${S}/>`,
    waiting: `<circle cx="0" cy="6.5" r="1.8" fill="${ink}"/>`,
    error: `<path d="M-3.6 6.5 q1.2 -1.3 2.4 0 q1.2 1.3 2.4 0 q1.2 -1.3 2.4 0" ${S} stroke-width="1.3"/>`,
    done: `<path d="M-4 4 q4 5.5 8 0z" fill="${ink}"/>`,
    idle: `<ellipse cx="0" cy="6" rx="1.3" ry="1" fill="${ink}"/>`,
  }[look] || "";
  if (!scr) f += `<circle cx="-9.5" cy="4.6" r="2.5" fill="#ff7a93" opacity=".5"/><circle cx="9.5" cy="4.6" r="2.5" fill="#ff7a93" opacity=".5"/>`;
  return `<g transform="translate(${cx} ${cy}) scale(${k})">${f}</g>`;
}

/* ---------------- status extras (top-right of the character) ---------------- */
function extras(st, top, l, x = 58) {
  const y = top;
  switch (st) {
    case "working": return `<text class="code" x="${x}" y="${y + 6}" font-size="8" font-weight="700" fill="${l}" font-family="JetBrains Mono,monospace">&lt;/&gt;</text>`;
    case "thinking": return `<g class="thought"><circle cx="${x - 1}" cy="${y + 12}" r="1.5" fill="#f4f1ff"/><circle cx="${x + 2.5}" cy="${y + 8}" r="2.2" fill="#f4f1ff"/><ellipse cx="${x + 10}" cy="${y + 1}" rx="8.5" ry="6" fill="#f4f1ff"/><circle cx="${x + 6.6}" cy="${y + 1.5}" r="1.1" fill="#7a68c8"/><circle cx="${x + 10}" cy="${y + 1.5}" r="1.1" fill="#7a68c8"/><circle cx="${x + 13.4}" cy="${y + 1.5}" r="1.1" fill="#7a68c8"/></g>`;
    case "waiting": return `<g class="alert"><circle cx="${x + 7}" cy="${y + 2}" r="6.5" fill="#ffb547"/><text x="${x + 7}" y="${y + 5.6}" text-anchor="middle" font-size="10" font-weight="800" fill="#2a1800" font-family="Fredoka,sans-serif">!</text></g>`;
    case "error": return `<circle cx="${x + 8}" cy="${y + 1}" r="5.5" fill="#ff4f6d"/><path d="M${x + 5.8} ${y - 1.2} l4.4 4.4 M${x + 10.2} ${y - 1.2} l-4.4 4.4" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/><path class="sweat" d="M14 ${y + 8} q3 5 0 7 q-3 -2 0 -7z" fill="#8fd6ff"/>`;
    case "done": return `<path class="spk" d="M${x + 7} ${y - 4} l1.6 3.8 l3.8 1.6 l-3.8 1.6 l-1.6 3.8 l-1.6 -3.8 l-3.8 -1.6 l3.8 -1.6z" fill="#ffcf5a"/><path class="spk s2" d="M13 ${y + 6} l1.1 2.6 l2.6 1.1 l-2.6 1.1 l-1.1 2.6 l-1.1 -2.6 l-2.6 -1.1 l2.6 -1.1z" fill="#ffe9a8"/>`;
    case "idle": return `<text class="zz" x="${x}" y="${y + 6}" font-size="10" font-weight="700" fill="#c9c2ff" font-family="Fredoka,sans-serif">z</text><text class="zz z2" x="${x + 7}" y="${y - 1}" font-size="7.5" font-weight="700" fill="#c9c2ff" font-family="Fredoka,sans-serif">z</text>`;
    case "delegating": return `<g class="radio" fill="none" stroke="#ffcf5a" stroke-width="2" stroke-linecap="round"><path d="M${x + 4} ${y - 2} q4 4 0 8"/><path d="M${x + 8} ${y - 5} q7 7 0 14" opacity=".7"/><path d="M${x + 12} ${y - 8} q10 10 0 20" opacity=".4"/></g>`;
  }
  return "";
}

/* ---------------- role gear ---------------- */
function gear(role, sp, c, d, l) {
  const [fx, fy, k] = sp.face, top = sp.top;
  const ink = sp.screen ? l : INK;
  if (role === "dev") {
    const ex = 18 * k + 1.5;
    const cy = (top - 1 - 0.25 * (fy + 1)) / 0.75;
    return `<path d="M${fx - ex} ${fy + 1} C${fx - ex} ${cy} ${fx + ex} ${cy} ${fx + ex} ${fy + 1}" stroke="#2b2f4f" stroke-width="2.8" fill="none" stroke-linecap="round"/>
      <rect x="${fx - ex - 3.6}" y="${fy - 5}" width="7.2" height="11" rx="3.3" fill="#2b2f4f"/><rect x="${fx + ex - 3.6}" y="${fy - 5}" width="7.2" height="11" rx="3.3" fill="#2b2f4f"/>
      <rect x="${fx - ex - 1.8}" y="${fy - 3}" width="3.6" height="7" rx="1.8" fill="${l}"/><rect x="${fx + ex - 1.8}" y="${fy - 3}" width="3.6" height="7" rx="1.8" fill="${l}"/>
      <path d="M${fx - ex} ${fy + 5} Q${fx - ex + 1} ${fy + 12} ${fx - 6 * k} ${fy + 11.5 * k}" stroke="#2b2f4f" stroke-width="1.6" fill="none" stroke-linecap="round"/><circle cx="${fx - 6 * k}" cy="${fy + 11.5 * k}" r="1.9" fill="${l}"/>`;
  }
  if (role === "research") {
    return `<g fill="none" stroke="${ink}" stroke-width="1.3"><circle cx="${fx - 5 * k}" cy="${fy}" r="${4.7 * k}"/><circle cx="${fx + 5 * k}" cy="${fy}" r="${4.7 * k}"/><path d="M${fx - .4 * k} ${fy - .5} h${.8 * k}"/><path d="M${fx - 9.7 * k} ${fy - 1} l-3 -1.5 M${fx + 9.7 * k} ${fy - 1} l3 -1.5"/></g>
      <g class="tool"><circle cx="${fx + 22}" cy="${fy + 10}" r="5.2" fill="#bfe8ff" fill-opacity=".35" stroke="#d9b56f" stroke-width="2.2"/><path d="M${fx + 25.8} ${fy + 13.8} l5 5" stroke="#8a6a3a" stroke-width="2.8" stroke-linecap="round"/><path d="M${fx + 19.6} ${fy + 8} q1.5 -1.8 3.6 -1.6" stroke="#fff" stroke-width="1" fill="none" opacity=".8"/></g>`;
  }
  if (role === "test") {
    return `<path d="M${fx - 17 * k} ${fy - 1} H${fx + 17 * k}" stroke="${d}" stroke-width="3" stroke-linecap="round"/>
      <circle cx="${fx - 5.6 * k}" cy="${fy}" r="${5.4 * k}" fill="#9ff3ff" fill-opacity=".28" stroke="#3a4060" stroke-width="2"/><circle cx="${fx + 5.6 * k}" cy="${fy}" r="${5.4 * k}" fill="#9ff3ff" fill-opacity=".28" stroke="#3a4060" stroke-width="2"/>
      <path d="M${fx - 7.5 * k} ${fy - 3} q1.5 -1.5 3 -1.2" stroke="#fff" stroke-width=".9" fill="none" opacity=".8"/>
      <g class="tool"><path d="M${fx + 20} ${fy + 2} h6 v5 l4.5 8.5 q1 3 -2 3 h-11 q-3 0 -2 -3 l4.5 -8.5z" fill="#e8f4ff" fill-opacity=".45" stroke="#cfd8ff" stroke-width="1"/><path d="M${fx + 17.4} ${fy + 13.5} h11.2 l1.6 3 q1 2.5 -1.6 2.5 h-11.2 q-2.6 0 -1.6 -2.5z" fill="${l}"/><circle class="bub" cx="${fx + 23.5}" cy="${fy + 11}" r="1" fill="#fff"/><circle class="bub b2" cx="${fx + 21.5}" cy="${fy + 9}" r=".8" fill="#fff"/></g>`;
  }
  return "";
}

/* ---------------- Lanterns ----------------
 * Shapes, faces and status props from Codex (gpt-6.1-sol) "Pocket Lanterns",
 * redrawn in Agent Farm's neon style: gradient bodies, rim light, glow, shine.
 * Drawn in a 100-unit space, scaled to 80 (workers) / boss frame. */
const CREAM = "#fff1d4";
const L_BODY = {
  worker: "M24 37 Q24 25 38 24 H62 Q76 25 76 37 V61 Q76 77 50 82 Q24 77 24 61Z",
  0: "M20 35 Q20 20 35 20 H65 Q80 20 80 35 V62 Q80 79 50 83 Q20 79 20 62Z",
  1: "M17 43 Q17 20 50 20 Q83 20 83 43 V57 Q83 82 50 84 Q17 82 17 57Z",
  2: "M29 22 H71 L84 44 L78 69 L50 85 L22 69 L16 44Z",
};
const L_STATE = { working: "working", delegating: "working", thinking: "thinking", waiting: "approval", error: "failing", done: "done", idle: "sleeping" };
const lStar = (x, y, size, fill, cls = "spk") => `<path class="${cls}" d="M0 -10 L3 -3 L10 0 L3 3 L0 10 L-3 3 L-10 0 L-3 -3 Z" transform="translate(${x} ${y}) scale(${size / 10})" fill="${fill}"/>`;

function lFace(s) {
  const E = (x, y, r = 3) => `<ellipse cx="${x}" cy="${y}" rx="${r}" ry="${r + 1}"/>`;
  const glint = (x, y) => `<circle cx="${x}" cy="${y}" r="1.1" fill="#fff"/>`;
  let eyes, mouth, extra = "";
  switch (s) {
    case "working":  eyes = `<path d="M37 47 L43 48 M57 48 L63 47"/>`; mouth = `<path d="M47 59 L53 59"/>`; break;
    case "thinking": eyes = `<g class="eyes" fill="${INK}" stroke="none">${E(43, 47)}${E(61, 47)}</g>`; mouth = `<path d="M49 60 Q52 57 55 59"/>`; break;
    case "approval": eyes = `<g class="eyes" fill="${INK}" stroke="none">${E(41, 48, 3.5)}${E(59, 48, 3.5)}</g>`; mouth = `<ellipse cx="50" cy="60" rx="3" ry="3.5" fill="${INK}" stroke="none"/>`; extra = glint(42.4, 46.2) + glint(60.4, 46.2); break;
    case "failing":  eyes = `<path d="M37 45 L44 48 L38 51 M63 45 L56 48 L62 51"/>`; mouth = `<path d="M45 62 Q50 56 55 62"/>`; break;
    case "done":     eyes = `<path d="M37 49 Q41 41 45 49 M55 49 Q59 41 63 49"/>`; mouth = `<path d="M44 58 Q50 70 56 58 Z" fill="${INK}"/>`; break;
    default:         eyes = `<path d="M37 49 Q41 53 45 49 M55 49 Q59 53 63 49"/>`; mouth = `<ellipse cx="50" cy="60" rx="3" ry="2" fill="${INK}" stroke="none"/>`;
  }
  return `<g stroke="${INK}" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round" fill="none">${eyes}${mouth}</g>${extra}`;
}

function lProp(s, c, d, l, boss) {
  switch (s) {
    case "working": return `<rect x="14" y="69" width="72" height="21" rx="7" fill="#12162e"/><rect x="14" y="69" width="72" height="21" rx="7" fill="${c}" opacity=".14" stroke="${c}" stroke-width="2"/>
      <path d="M25 76 L29 79 L25 82 M35 82 H45 M56 76 H74 M56 82 H67" fill="none" stroke="${l}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><rect class="cursor" x="47" y="80" width="5" height="3" rx="1" fill="${l}"/>
      <path class="code" d="M13 38 L8 34 M14 46 H7 M87 38 L92 34" fill="none" stroke="${l}" stroke-width="2.6" stroke-linecap="round"/>`;
    case "thinking": return `<g class="thought"><circle cx="77" cy="27" r="3" fill="#f4f1ff"/><circle cx="85" cy="19" r="4" fill="#f4f1ff"/><rect x="67" y="-1" width="37" height="18" rx="9" fill="#f4f1ff"/><g fill="#7a68c8"><circle cx="77" cy="8" r="2"/><circle cx="85" cy="8" r="2"/><circle cx="93" cy="8" r="2"/></g></g>`;
    case "approval": return `<g class="alert"><path d="M74 6 H95 Q100 6 100 11 V28 Q100 33 95 33 H86 L77 40 V33 H74 Q69 33 69 28 V11 Q69 6 74 6Z" fill="#ffb547"/><path d="M85 13 V22" stroke="#2a1800" stroke-width="3" stroke-linecap="round"/><circle cx="85" cy="27.5" r="1.9" fill="#2a1800"/></g>
      <path d="M77 63 Q86 52 90 57 L86 65 Q98 59 99 65 Q94 77 82 77" fill="${shade(c, .3)}"/>`;
    case "failing": return `<path class="alert" d="M82 28 L89 17 L88 27 L97 25 L88 40 L89 30 Z" fill="#ffcf5a"/>
      <g transform="rotate(-24 27 74)"><rect x="15" y="68" width="25" height="12" rx="4" fill="${CREAM}"/><path d="M23.5 71 L30.5 77 M23.5 77 L30.5 71" stroke="#ff4f6d" stroke-width="2" stroke-linecap="round"/></g>
      <path class="sweat" d="M13 34 Q6 43 13 45 Q20 43 13 34" fill="#8fd6ff"/>`;
    case "done": return `<circle cx="82" cy="74" r="13" fill="#34e0a8"/><circle cx="82" cy="74" r="13" fill="none" stroke="#fff" stroke-opacity=".4" stroke-width="2"/><path d="M76 74 L80 78 L88 69" fill="none" stroke="#04120c" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>${lStar(14, 26, 7, "#ffcf5a")}${lStar(88, 20, 5, "#ffe9a8", "spk s2")}`;
    case "sleeping": return `<path d="M23 64 Q50 70 77 64 L80 80 Q50 92 20 80 Z" fill="#4b4f8a"/><path d="M23 64 Q50 70 77 64 L78 69 Q50 76 22 69Z" fill="#6a6fb0"/><path d="M27 76 Q50 82 73 76" fill="none" stroke="#9aa1e0" stroke-width="2" stroke-dasharray="3 4"/>
      <g fill="none" stroke="#c9c2ff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path class="zz" d="M83 31 H92 L83 40 H92"/><path class="zz z2" d="M91 12 H103 L91 24 H103"/></g>${lStar(31, 77, 3, "#ffe9a8")}`;
  }
  return "";
}

function lCrest(kind, c) {
  if (kind === 0) return `<path d="M23 25 L20 4 L37 13 L50 -8 L63 13 L80 4 L77 25Z" fill="url(#lcrest)"/><path d="M23 25 L20 4 L37 13 L50 -8 L63 13 L80 4 L77 25Z" fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="1.2" stroke-linejoin="round"/>${lStar(50, 9, 5.5, c, "gem")}<g fill="#fffbe8"><circle cx="20" cy="4" r="2.4"/><circle cx="50" cy="-8" r="2.6"/><circle cx="80" cy="4" r="2.4"/></g>`;
  if (kind === 1) return `<ellipse cx="50" cy="15" rx="40" ry="11" transform="rotate(-14 50 15)" fill="none" stroke="${shade(c, -.5)}" stroke-width="8" opacity=".55"/><ellipse cx="50" cy="15" rx="40" ry="11" transform="rotate(-14 50 15)" fill="none" stroke="url(#lcrest)" stroke-width="4"/><circle cx="86" cy="5" r="6" fill="${c}"/><circle cx="84" cy="3" r="2" fill="#fff" opacity=".75"/>`;
  return `<path d="M23 24 L29 4 L41 14 L50 -8 L59 14 L71 4 L77 24Z" fill="url(#lcrest)"/><path d="M23 24 L29 4 L41 14 L50 -8 L59 14 L71 4 L77 24Z" fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="1.2" stroke-linejoin="round"/><path d="M50 0 L56 10 L50 18 L44 10 Z" fill="${c}"/><path d="M50 0 L56 10 L50 10 Z" fill="#fff" opacity=".45"/>`;
}

function lGear(role, c, d, l) {
  if (role === "dev") return `<path d="M22 48 C22 6 78 6 78 48" fill="none" stroke="#2b2f4f" stroke-width="3.4" stroke-linecap="round"/><rect x="16" y="41" width="11" height="17" rx="5" fill="#2b2f4f"/><rect x="73" y="41" width="11" height="17" rx="5" fill="#2b2f4f"/><rect x="19" y="44" width="5" height="11" rx="2.5" fill="${l}"/><rect x="76" y="44" width="5" height="11" rx="2.5" fill="${l}"/><path d="M21 57 Q24 67 37 66" fill="none" stroke="#2b2f4f" stroke-width="2.2" stroke-linecap="round"/><circle cx="38" cy="66" r="2.8" fill="${l}"/>`;
  if (role === "research") return `<g fill="none" stroke="${INK}" stroke-width="2.2"><circle cx="41" cy="48" r="7.5"/><circle cx="59" cy="48" r="7.5"/><path d="M48.5 47 h3 M33.5 47 L26 44 M66.5 47 L74 44"/></g><g class="tool"><circle cx="8" cy="64" r="7" fill="#bfe8ff" fill-opacity=".35" stroke="#d9b56f" stroke-width="2.8"/><path d="M3 69 L-3 76" stroke="#8a6a3a" stroke-width="3.4" stroke-linecap="round"/><path d="M5 61 q2 -2.5 5 -2" stroke="#fff" stroke-width="1.3" fill="none"/></g>`;
  if (role === "test") return `<path d="M24 47 H76" stroke="${d}" stroke-width="4.5" stroke-linecap="round"/><circle cx="41" cy="48" r="8.2" fill="#9ff3ff" fill-opacity=".28" stroke="#3a4060" stroke-width="2.8"/><circle cx="59" cy="48" r="8.2" fill="#9ff3ff" fill-opacity=".28" stroke="#3a4060" stroke-width="2.8"/><path d="M36 44 q2 -2.5 5 -2.2 M54 44 q2 -2.5 5 -2.2" stroke="#fff" stroke-width="1.3" fill="none" opacity=".85"/>
    <g class="tool"><path d="M3 52 h8 v6 l6 11 q1.5 4 -2.5 4 h-15 q-4 0 -2.5 -4 l6 -11z" fill="#e8f4ff" fill-opacity=".45" stroke="#cfd8ff" stroke-width="1.2"/><path d="M-1.5 66 h16.5 l2 4 q1.2 3 -2.2 3 h-16 q-3.4 0 -2.2 -3z" fill="${l}"/><circle class="bub" cx="8" cy="63" r="1.4" fill="#fff"/><circle class="bub b2" cx="5" cy="60" r="1.1" fill="#fff"/></g>`;
  return "";
}

function lanternSVG(id, st, o = {}) {
  const s = L_STATE[st] || "working";
  const boss = !!o.boss, kind = o.kind ?? 0;
  const c = o.color || "#ff8a5c", d = shade(c, -.38), l = shade(c, .5), fin = shade(c, .26);
  const gid = "lb" + c.slice(1);
  const bodyD = boss ? L_BODY[kind] : L_BODY.worker;
  const tilt = s === "sleeping" ? -7 : s === "failing" ? 5 : 0;
  const h = hash(id), dur = (3.2 + (h % 18) / 10).toFixed(2), del = -((h >>> 5) % 30) / 10;
  const defs = `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${l}"/><stop offset=".42" stop-color="${c}"/><stop offset="1" stop-color="${d}"/></linearGradient><linearGradient id="lcrest" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fffbe8"/><stop offset="1" stop-color="#ffc94a"/></linearGradient></defs>`;
  let a = `<ellipse cx="50" cy="54" rx="43" ry="41" fill="${c}" opacity=".08"/><ellipse cx="50" cy="54" rx="31" ry="31" fill="${c}" opacity=".1"/>`;
  if (boss) a += `<path d="M24 51 L8 70 L27 73 M76 51 L92 70 L73 73" fill="${d}"/>`;
  a += `<path d="M26 46 Q8 36 14 58 L25 64 M74 46 Q92 36 86 58 L75 64" fill="${fin}"/><path d="M24 47 Q13 42 15 54" fill="none" stroke="#fff" stroke-opacity=".35" stroke-width="2" stroke-linecap="round"/>`;
  a += `<path d="${bodyD}" fill="none" stroke="${c}" stroke-width="9" opacity=".22"/><path d="${bodyD}" fill="url(#${gid})"/><path d="${bodyD}" fill="none" stroke="${l}" stroke-width="1.8" stroke-opacity=".65"/>`;
  a += `<path d="M31 36 Q33 30 42 30" fill="none" stroke="#fff" stroke-width="4.5" stroke-linecap="round" opacity=".7"/><circle cx="${boss ? 66 : 64}" cy="34" r="2.4" fill="#fff" opacity=".45"/>`;
  a += `<ellipse cx="33" cy="57" rx="5" ry="2.6" fill="#ff7a93" opacity=".5"/><ellipse cx="67" cy="57" rx="5" ry="2.6" fill="#ff7a93" opacity=".5"/>`;
  if (boss) a += lCrest(kind, o.gem || c);
  else a += `<path d="M44 24 Q40 15 48 12 Q55 12 55 20 L53 24" fill="${fin}"/><circle class="wick" cx="48.5" cy="13" r="8" fill="${l}" opacity=".35"/><circle cx="48.5" cy="13" r="3.6" fill="#fff6d6"/>`;
  a += lFace(s);
  if (boss) a += `<path d="M23 69 L39 72 L50 67 L61 72 L77 69 L74 80 L50 88 L26 80Z" fill="url(#lcrest)"/><path d="M50 72 L55 78 L50 84 L45 78 Z" fill="${d}"/><path d="M50 72 L55 78 L50 78Z" fill="#fff" opacity=".35"/>`;
  else a += `<path d="M45 73 Q50 76 55 73" fill="none" stroke="${d}" stroke-width="2.5" stroke-linecap="round"/>`;
  a += lProp(s, c, d, l, boss);
  if (!boss && o.role && s !== "sleeping") a += lGear(o.role, c, d, l);
  if (st === "delegating") a += `<g class="radio" fill="none" stroke="#ffcf5a" stroke-width="3" stroke-linecap="round"><path d="M88 22 q6 6 0 12"/><path d="M94 16 q11 11 0 24" opacity=".7"/><path d="M100 10 q16 16 0 36" opacity=".4"/></g>`;
  const inner = `<g class="flt" style="animation-duration:${dur}s;animation-delay:${del}s"><g class="body"><g transform="rotate(${tilt} 40 41.6) scale(.8)">${a}</g></g></g>`;
  if (boss) {
    const team = o.color;
    return `<svg viewBox="-12 -16 104 104" class="ch boss lantern s-${st}" aria-hidden="true">${defs}<circle cx="40" cy="40" r="40" fill="${team}" opacity=".08"/><circle cx="40" cy="40" r="40" fill="none" stroke="${team}" stroke-opacity=".28" stroke-dasharray="2 5"/>${inner}</svg>`;
  }
  return `<svg viewBox="0 0 80 80" class="ch lantern s-${st}" aria-hidden="true">${defs}${inner}</svg>`;
}

/* ---------------- worker ---------------- */
function workerSVG(id, st, o = {}) {
  const key = o.species && SPECIES[o.species] ? o.species : SPECIES_IDS[hash(id) % SPECIES_IDS.length];
  const sp = SPECIES[key];
  const h = hash(id);
  const base = o.color || "#ff8a5c";
  const c = o.exact ? base : shade(base, ((h >>> 16) % 26 - 9) / 100), d = shade(c, -.38), l = shade(c, .5);
  if (sp.lantern) return lanternSVG(id, st, { color: c, role: o.role });
  const [fx, fy, fk] = sp.face;
  const ink = sp.screen ? l : INK;
  const dur = (3 + (h % 20) / 10).toFixed(2), del = -((h >>> 5) % 30) / 10;
  const s = `<g class="flt" style="animation-duration:${dur}s;animation-delay:${del}s"><g class="body">${sp.draw(c, d, l, {})}${face(st, fx, fy, fk, ink, sp)}${o.role ? gear(o.role, sp, c, d, l) : ""}</g>${extras(st, sp.top, l)}</g>`;
  const defs = sp.lit ? `<defs><linearGradient id="wg${c.slice(1)}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${l}"/><stop offset=".45" stop-color="${c}"/><stop offset="1" stop-color="${d}"/></linearGradient></defs>` : "";
  return `<svg viewBox="0 0 80 80" class="ch s-${st} sp-${key}" aria-hidden="true">${defs}${s}</svg>`;
}

/* ---------------- 6 boss concepts ---------------- */
const GOLD = "#ffcf5a", GOLD_D = "#b9862a";
const BOSSES = {
  beacon: { name: "Beacon", traits: "Lantern boss · signal crown (Codex design)", lantern: 0 },
  orbit:  { name: "Orbit", traits: "Lantern boss · satellite ring (Codex design)", lantern: 1 },
  prism:  { name: "Prism", traits: "Lantern boss · crystal crest (Codex design)", lantern: 2 },
  king: { name: "King Blob", base: "blob", traits: "Crown, velvet cape, ermine collar",
    back: () => `<path d="M13 46 C6 62 8 78 16 84 L64 84 C72 78 74 62 67 46 Z" fill="#a8233c"/><path d="M16 80 L64 80 L64 84 L16 84Z" fill="#7d1a2d"/>`,
    front: () => `<path d="M19 60 Q40 72 61 60 Q64 66 59 69 Q40 79 21 69 Q16 66 19 60Z" fill="#fff"/><g fill="#1d1a2e"><circle cx="27" cy="67" r="1.1"/><circle cx="36" cy="71" r="1.1"/><circle cx="45" cy="71" r="1.1"/><circle cx="54" cy="67" r="1.1"/></g>
      <path d="M26 17 L28 1 L34.5 9.5 L40 -3 L45.5 9.5 L52 1 L54 17 Q40 21 26 17Z" fill="${GOLD}" stroke="${GOLD_D}" stroke-width="1" stroke-linejoin="round"/><circle cx="40" cy="10" r="2.4" fill="#ff4f6d"/><circle cx="31" cy="12.5" r="1.7" fill="#5fe0ff"/><circle cx="49" cy="12.5" r="1.7" fill="#34e0a8"/><circle cx="28" cy="1" r="1.6" fill="${GOLD}"/><circle cx="40" cy="-3" r="1.8" fill="${GOLD}"/><circle cx="52" cy="1" r="1.6" fill="${GOLD}"/>`,
    hideDrip: true },
  captain: { name: "Captain Bot", base: "bot", traits: "Peaked cap, gold epaulettes", noAntenna: true,
    back: () => "",
    front: () => `<path d="M14 21 Q12 3 40 2 Q68 3 66 21 Z" fill="#f4f6ff"/><rect x="14" y="15" width="52" height="6.5" rx="1.5" fill="#1d2140"/><path d="M20 21.5 Q40 29 60 21.5 L60 23 Q40 31 20 23Z" fill="#0d1022"/><circle cx="40" cy="10" r="4.5" fill="${GOLD}" stroke="${GOLD_D}"/><path d="M40 7.5 v5 M38 11.5 q2 2 4 0" stroke="#1d2140" stroke-width="1" fill="none"/>
      <rect x="4" y="28" width="15" height="6" rx="3" fill="${GOLD}"/><path d="M6 34 v4 M9 34 v4 M12 34 v4 M15 34 v4" stroke="${GOLD}" stroke-width="1.3"/><rect x="61" y="28" width="15" height="6" rx="3" fill="${GOLD}"/><path d="M65 34 v4 M68 34 v4 M71 34 v4 M74 34 v4" stroke="${GOLD}" stroke-width="1.3"/>` },
  archmage: { name: "Archmage Orb", base: "orb", traits: "Star hat, golden ring, sparkles", ring: GOLD,
    back: () => "",
    front: () => `<path d="M16 24 Q40 32 64 24 Q58 19 50 18.5 L44 -6 Q42 -13 34 -12 Q40 -7 37 0 L30 18.5 Q22 19 16 24Z" fill="#3b2a7a"/><path d="M30 18.5 Q40 22 50 18.5 L51 21.5 Q40 25 29 21.5Z" fill="${GOLD}"/>
      <g fill="${GOLD}"><path d="M40 6 l1 2.3 l2.4 .3 l-1.8 1.6 l.5 2.4 l-2.1 -1.2 l-2.1 1.2 l.5 -2.4 l-1.8 -1.6 l2.4 -.3z"/><circle cx="35" cy="14" r="1"/><circle cx="45" cy="12" r=".9"/></g>
      <path class="spk" d="M8 20 l1.2 2.8 l2.8 1.2 l-2.8 1.2 l-1.2 2.8 l-1.2 -2.8 l-2.8 -1.2 l2.8 -1.2z" fill="#ffe9a8"/><path class="spk s2" d="M72 56 l1 2.3 l2.3 1 l-2.3 1 l-1 2.3 l-1 -2.3 l-2.3 -1 l2.3 -1z" fill="#ffe9a8"/>` },
  dragon: { name: "Dragon Flame", base: "flame", traits: "Horns, bat wings, smoke puffs",
    back: (c, d) => `<path d="M24 42 Q8 24 1 36 Q8 37 5 44 Q12 41 11 50 Q17 44 23 50Z" fill="${d}"/><path d="M56 42 Q72 24 79 36 Q72 37 75 44 Q68 41 69 50 Q63 44 57 50Z" fill="${d}"/>`,
    front: () => `<path d="M28 31 Q19 22 22 11 Q26 22 33 26Z" fill="#fff1dc" stroke="#d9c4a2" stroke-width=".8"/><path d="M52 31 Q61 22 58 11 Q54 22 47 26Z" fill="#fff1dc" stroke="#d9c4a2" stroke-width=".8"/>
      <g class="smoke" fill="#b9b4d6" opacity=".55"><circle cx="58" cy="2" r="3"/><circle cx="63" cy="-3" r="2.2"/><circle cx="67" cy="-8" r="1.5"/></g>` },
  commander: { name: "Commander Cube", base: "cube", traits: "Beret, pixel shades, medal", hideEyes: true,
    back: () => "",
    front: () => `<path d="M16 17 Q19 4 43 4 Q69 5 69 13 Q63 18 44 17.5 Q27 18.5 16 17Z" fill="#2f4a37"/><circle cx="58" cy="6" r="2.2" fill="#2f4a37"/><path d="M27 11 l1.4 2.8 l3 .4 l-2.2 2 l.6 3 l-2.8 -1.5 l-2.8 1.5 l.6 -3 l-2.2 -2 l3 -.4z" fill="${GOLD}"/>
      <g transform="translate(37 42)"><path d="M-13 -3.5 h26 v2 h-1 v5.5 h-10 v-4 h-4 v4 h-10 v-5.5 h-1z" fill="#0b0d18"/><rect x="-10" y="-1.5" width="2.5" height="1.5" fill="#fff" opacity=".7"/><rect x="3" y="-1.5" width="2.5" height="1.5" fill="#fff" opacity=".7"/></g>
      <path d="M22 52 l3 6 l3 -6z" fill="#ff4f6d"/><circle cx="25" cy="60" r="3.2" fill="${GOLD}" stroke="${GOLD_D}"/>` },
  tycoon: { name: "Tycoon Shroom", base: "shroom", traits: "Top hat, monocle, mustache",
    back: () => "",
    front: () => `<rect x="27" y="-9" width="26" height="21" rx="2.5" fill="#15172c"/><rect x="27" y="5" width="26" height="4.5" fill="#a8233c"/><rect x="19" y="11" width="42" height="5" rx="2.5" fill="#15172c"/><rect x="30" y="-7" width="3" height="12" rx="1.5" fill="#fff" opacity=".12"/>
      <path d="M31 58.5 Q35.5 55 40 58 Q44.5 55 49 58.5 Q47 62 42.5 60.6 Q40 59.6 37.5 60.6 Q33 62 31 58.5Z" fill="#4a3424"/>
      <circle cx="44.5" cy="54" r="4.6" fill="#e8f4ff" fill-opacity=".25" stroke="${GOLD}" stroke-width="1.4"/><path d="M49 56 Q53 62 50 68" stroke="${GOLD}" stroke-width=".9" fill="none"/>` },
};
const BOSS_IDS = Object.keys(BOSSES);

function bossSVG(id, st, o = {}) {
  const B = BOSSES[o.kind] || BOSSES[BOSS_IDS[hash(id) % BOSS_IDS.length]];
  if (B.lantern != null) return lanternSVG(id, st, { boss: true, kind: B.lantern, color: o.color || GOLD });
  const sp = BOSS_BASES[B.base];
  const c = o.color || GOLD, d = shade(c, -.38), l = shade(c, .5);
  const [fx, fy, fk] = sp.face;
  const ink = sp.screen ? l : INK;
  let body = sp.draw(c, d, l, { noAntenna: B.noAntenna, ring: B.ring });
  if (B.hideDrip) body = body.replace(/<path d="M37 15[^>]*\/>/, "");
  const fc = face(st, fx, fy, fk, ink, sp, { brows: true, hideEyes: B.hideEyes });
  const h = hash(id), dur = (3.4 + (h % 15) / 10).toFixed(2);
  const s = `<circle cx="40" cy="40" r="38" fill="${c}" opacity=".1"/><circle cx="40" cy="40" r="38" fill="none" stroke="${c}" stroke-opacity=".25" stroke-dasharray="2 5"/>
    <g class="flt" style="animation-duration:${dur}s">${B.back(c, d, l)}<g class="body">${body}${fc}</g>${B.front(c, d, l, st)}${extras(st, Math.max(sp.top - 4, 2), l, 62)}</g>`;
  return `<svg viewBox="-12 -16 104 104" class="ch boss s-${st} bk-${o.kind || ""}" aria-hidden="true">${s}</svg>`;
}

/* CSS the animations rely on (inject once). */
const CSS = `
.ch .flt{animation:afFloat 3.4s ease-in-out infinite}
.ch.s-idle .flt{animation-duration:5.5s!important}
.ch .eyes{transform-box:fill-box;transform-origin:center;animation:afBlink 4.5s infinite}
.ch .code{animation:afRise 1.6s ease-out infinite}
.ch .thought,.ch .mote,.ch .tool{animation:afBob 2.4s ease-in-out infinite}
.ch .m2{animation-delay:1.1s}
.ch .alert{transform-box:fill-box;transform-origin:center;animation:afJump .8s ease-in-out infinite}
.ch .sweat{animation:afSweat 1.4s ease-in infinite}
.ch .spk{transform-box:fill-box;transform-origin:center;animation:afTwirl 1.6s ease-in-out infinite}.ch .spk.s2{animation-delay:.6s}
.ch .zz{animation:afZz 2.4s ease-in-out infinite}.ch .z2{animation-delay:.8s}
.ch .ant{animation:afPulse 1.6s ease-in-out infinite}
.ch .jet{transform-box:fill-box;transform-origin:50% 0;animation:afJet .25s ease-in-out infinite alternate}
.ch .flick{transform-box:fill-box;transform-origin:50% 100%;animation:afFlick .5s ease-in-out infinite alternate}
.ch .tent{transform-box:fill-box;transform-origin:50% 0;animation:afSway 2.2s ease-in-out infinite alternate}
.ch .wing{transform-box:fill-box;transform-origin:center;animation:afFlap .18s ease-in-out infinite alternate}
.ch .lights circle{animation:afPulse 1s steps(2) infinite}.ch .lights circle:nth-child(2n){animation-delay:.5s}
.ch .bub{animation:afRise 1.4s ease-out infinite}.ch .b2{animation-delay:.6s}
.ch .radio{animation:afPulse 1s ease-in-out infinite}
.ch .smoke{animation:afRise 2.6s ease-out infinite}
.ch.s-error .body{animation:afShake .4s ease-in-out infinite}
.ch .wick{animation:afPulse 1.8s ease-in-out infinite}
.ch .cursor{animation:afPulse .9s steps(2) infinite}
.ch .gem{transform-box:fill-box;transform-origin:center;animation:afPulse 2.4s ease-in-out infinite}
.ch .clw{transform-box:fill-box;transform-origin:50% 100%;animation:afSway 1.1s ease-in-out infinite alternate}.ch .clw.c2{animation-delay:-.55s}
.ch .gl{transform-box:fill-box;transform-origin:100% 50%;animation:afGill 1.6s ease-in-out infinite alternate}.ch .gl.r{transform-origin:0 50%;animation-name:afGillR}
.ch .drop{animation:afSweat 1.4s ease-in infinite}.ch .d2{animation-delay:.45s}.ch .d3{animation-delay:.9s}
@keyframes afGill{to{transform:rotate(-7deg)}}@keyframes afGillR{to{transform:rotate(7deg)}}
@keyframes afFloat{50%{transform:translateY(-3.5px)}}
@keyframes afBob{50%{transform:translateY(-2px)}}
@keyframes afBlink{0%,94%,100%{transform:scaleY(1)}97%{transform:scaleY(.1)}}
@keyframes afRise{0%{opacity:0;transform:translateY(3px)}30%{opacity:1}100%{opacity:0;transform:translateY(-6px)}}
@keyframes afJump{50%{transform:translateY(-3px) scale(1.08)}}
@keyframes afSweat{0%{opacity:0;transform:translateY(-2px)}30%{opacity:1}100%{opacity:0;transform:translateY(6px)}}
@keyframes afTwirl{0%,100%{transform:scale(.6) rotate(0)}50%{transform:scale(1.1) rotate(45deg)}}
@keyframes afZz{0%{opacity:0;transform:translate(0,4px)}40%{opacity:1}100%{opacity:0;transform:translate(5px,-8px)}}
@keyframes afPulse{50%{opacity:.35}}
@keyframes afJet{to{transform:scaleY(1.35)}}
@keyframes afFlick{to{transform:scaleY(1.04) skewX(2deg)}}
@keyframes afSway{to{transform:skewX(6deg)}}
@keyframes afFlap{to{transform:scaleY(.55)}}
@keyframes afShake{25%{transform:translateX(-1px)}75%{transform:translateX(1px)}}
@media (prefers-reduced-motion:reduce){.ch *{animation:none!important}}`;
function injectCSS() {
  if (typeof document === "undefined" || document.getElementById("af-chars-css")) return;
  const st = document.createElement("style"); st.id = "af-chars-css"; st.textContent = CSS; document.head.appendChild(st);
}

root.AFChars = { SPECIES, SPECIES_IDS, BOSSES, BOSS_IDS, workerSVG, bossSVG, hash, shade, injectCSS };
})(typeof window !== "undefined" ? window : globalThis);
