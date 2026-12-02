/* Agent Farm — small, safe markdown for meeting chat and outcome documents.
 *   AFMarkdown.mdHTML(text) → HTML string. Everything is escaped first; only the tags below are produced.
 * Supports: # headings, **bold**, *italic*, ~~strike~~, `code`, ``` fences, - / 1. lists, > quotes, tables, ---, [links](https://…).
 */
(function (root) {
"use strict";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const SLOT = /\u0000(\d+)\u0000/g;

function mdHTML(src) {
  const slots = [];
  const keep = html => `\u0000${slots.push(html) - 1}\u0000`;
  let t = String(src ?? "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n");
  t = t.replace(/```[\w+-]*[ \t]*\n?([\s\S]*?)(?:\n?```|$)/g, (_, code) => `\n${keep(`<pre class="md-pre"><code>${esc(code)}</code></pre>`)}\n`);
  t = esc(t).replace(/`([^`\n]+)`/g, (_, c) => keep(`<code class="md-code">${c}</code>`));

  const inline = s => s
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`))
    .replace(/\*\*(\S(?:[^*\n]*?\S)?)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^\w])__(\S(?:[^_\n]*?\S)?)__(?!\w)/g, "$1<b>$2</b>")
    .replace(/(^|[^*\w])\*(\S(?:[^*\n]*?\S)?)\*(?![*\w])/g, "$1<i>$2</i>")
    .replace(/(^|[^_\w])_(\S(?:[^_\n]*?\S)?)_(?![_\w])/g, "$1<i>$2</i>")
    .replace(/~~(\S(?:[^~\n]*?\S)?)~~/g, "<s>$1</s>");
  const cells = r => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => inline(c.trim()));
  const SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

  const lines = t.split("\n"), out = [];
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; } };
  for (let i = 0; i < lines.length;) {
    const L = lines[i];
    let m;
    if (!L.trim()) { flush(); i++; continue; }
    if (/^\s*\u0000\d+\u0000\s*$/.test(L) && slots[+L.trim().slice(1, -1)]?.startsWith("<pre")) { flush(); out.push(L.trim()); i++; continue; }
    if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(L))) { flush(); out.push(`<div class="md-h md-h${m[1].length}">${inline(m[2])}</div>`); i++; continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(L)) { flush(); out.push("<hr>"); i++; continue; }
    if (/^\s*&gt;\s?/.test(L)) {
      flush(); const q = [];
      while (i < lines.length && /^\s*&gt;\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*&gt;\s?/, ""));
      out.push(`<blockquote>${q.map(inline).join("<br>")}</blockquote>`); continue;
    }
    if (L.includes("|") && i + 1 < lines.length && SEP.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      flush(); const head = cells(L); i += 2; const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(`<div class="md-tw"><table class="md-t"><thead><tr>${head.map(c => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if ((m = ITEM.exec(L))) {
      flush();
      const ordered = /\d/.test(m[2]), start = ordered ? parseInt(m[2], 10) : 1, items = [];
      while (i < lines.length) {
        const x = lines[i], mm = ITEM.exec(x);
        if (mm && /\d/.test(mm[2]) === ordered || mm && mm[1].length >= 2) { items.push({ sub: mm[1].length >= 2, text: inline(mm[3]) }); i++; }
        else if (!mm && /^\s{2,}\S/.test(x) && items.length) { items[items.length - 1].text += "<br>" + inline(x.trim()); i++; }
        else break;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag} class="md-l"${ordered && start !== 1 ? ` start="${start}"` : ""}>${items.map(it => `<li${it.sub ? ' class="sub"' : ""}>${it.text}</li>`).join("")}</${tag}>`);
      continue;
    }
    para.push(L); i++;
  }
  flush();
  let html = out.join("");
  for (let n = 0; n < 3 && html.includes("\u0000"); n++) html = html.replace(SLOT, (_, k) => slots[+k] ?? "");
  return html;
}

root.AFMarkdown = { mdHTML };
})(typeof window !== "undefined" ? window : globalThis);
