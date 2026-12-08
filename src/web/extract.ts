// In-page scripts run with Runtime.evaluate in the farm browser: search results for Google and Bing, and readable page text.

export const GOOGLE_RESULTS = `(() => {
  const text = (document.body && document.body.innerText || '').slice(0, 4000);
  const blocked = location.pathname.startsWith('/sorry') || /unusual traffic|not a robot|recaptcha/i.test(text);
  const out = [], seen = new Set();
  for (const h of document.querySelectorAll('#search a h3, #rso a h3, #botstuff a h3')) {
    const a = h.closest('a');
    if (!a || !a.href || seen.has(a.href)) continue;
    let u; try { u = new URL(a.href); } catch { continue; }
    // Google now hides result targets behind /goto links; opening one redirects to the real page
    if (/(^|\\.)google\\./.test(u.hostname) && !/^\\/(goto|url)$/.test(u.pathname)) continue;
    seen.add(a.href);
    const box = a.closest('.MjjYud, .g, [data-hveid]') || a.parentElement;
    const s = box && box.querySelector('.VwiC3b, [data-sncf], [style*="line-clamp"]');
    const site = box && [...box.querySelectorAll('span, cite')].map(e => e.innerText.trim()).find(t => t && t.length < 80 && /·|\\.|›/.test(t) && t !== h.innerText.trim());
    let snippet = s ? s.innerText.trim() : '';
    if (!snippet && box) snippet = box.innerText.replace(h.innerText, '').replace(/\\s+/g, ' ').trim();
    out.push({ title: h.innerText.trim(), url: a.href, snippet: ((site ? site + ' · ' : '') + snippet).slice(0, 320) });
    if (out.length >= 10) break;
  }
  return { results: out, blocked };
})()`;

export const BING_RESULTS = `(() => {
  const text = (document.body && document.body.innerText || '').slice(0, 4000);
  const blocked = !!document.querySelector('#b_captcha, .captcha') || /verify you are a human|unusual traffic/i.test(text);
  const real = (href) => {
    try {
      const u = new URL(href);
      if (/bing\\.com$/.test(u.hostname) && u.pathname.startsWith('/ck/a')) {
        const p = u.searchParams.get('u');
        if (p && p.startsWith('a1')) return atob(p.slice(2).replace(/-/g, '+').replace(/_/g, '/'));
      }
    } catch {}
    return href;
  };
  const out = [];
  for (const li of document.querySelectorAll('#b_results > li.b_algo')) {
    const a = li.querySelector('h2 a');
    if (!a || !a.href) continue;
    const s = li.querySelector('.b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4, .b_algoSlug');
    out.push({ title: a.innerText.trim(), url: real(a.href), snippet: s ? s.innerText.trim().slice(0, 320) : '' });
    if (out.length >= 10) break;
  }
  return { results: out, blocked };
})()`;

// The largest readable block (article, main, or the body), as lines of text with the empty ones dropped.
export const PAGE_TEXT = `(() => {
  const pick = () => {
    const cands = [...document.querySelectorAll('article, main, [role=main], #content, .content')]
      .map(e => [e, (e.innerText || '').length]).sort((a, b) => b[1] - a[1]);
    return cands.length && cands[0][1] > 800 ? cands[0][0] : document.body;
  };
  const el = pick();
  const raw = el ? (el.innerText || '') : '';
  const lines = raw.split('\\n').map(l => l.replace(/\\s+/g, ' ').trim()).filter(Boolean);
  const desc = document.querySelector('meta[name=description]')?.content || '';
  return { title: document.title || '', url: location.href, text: lines.join('\\n'), description: desc.slice(0, 400) };
})()`;

// YouTube watch pages: title, channel, full description and the first comments (they load once scrolled into view)
export const YOUTUBE_TEXT = `(() => {
  const t = (s) => (document.querySelector(s)?.innerText || '').trim();
  const comments = [...document.querySelectorAll('ytd-comment-thread-renderer')].slice(0, 40).map(c => {
    const who = (c.querySelector('#author-text')?.innerText || '').trim();
    const body = (c.querySelector('#content-text')?.innerText || '').replace(/\\s+/g, ' ').trim();
    return body ? (who ? who + ': ' : '') + body : '';
  }).filter(Boolean);
  const pr = window.ytInitialPlayerResponse || {};
  const vd = pr.videoDetails || {}, mf = (pr.microformat && pr.microformat.playerMicroformatRenderer) || {};
  const desc = vd.shortDescription || t('#description-inline-expander') || document.querySelector('meta[name=description]')?.content || '';
  const facts = [vd.viewCount ? Number(vd.viewCount).toLocaleString('en-US') + ' views' : '', mf.publishDate ? 'published ' + String(mf.publishDate).slice(0, 10) : '',
    vd.lengthSeconds ? Math.round(vd.lengthSeconds / 60) + ' min' : ''].filter(Boolean).join(' · ');
  const text = [vd.title || t('h1.ytd-watch-metadata') || document.title, (vd.author || t('#owner #channel-name')) ? 'Channel: ' + (vd.author || t('#owner #channel-name')) : '', facts,
    '', 'Description:', desc.replace(/\\n{3,}/g, '\\n\\n'), '', comments.length ? 'Comments:' : 'Comments: (none loaded; they may be turned off)', ...comments.map(c => '- ' + c)]
    .filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\\n');
  return { title: document.title || '', url: location.href, text, description: '' };
})()`;

// YouTube transcript, read by the farm (agents cannot click): the caption track if YouTube serves it, else the page's own
// "Show transcript" panel, opened with a scripted click. Returns "" when the video has no transcript.
export const YOUTUBE_TRANSCRIPT = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  try {
    const tracks = window.ytInitialPlayerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    const tr = tracks.find(t => /^en/.test(t.languageCode) && t.kind !== 'asr') || tracks.find(t => /^en/.test(t.languageCode)) || tracks[0];
    if (tr) {
      const r = await fetch(tr.baseUrl + '&fmt=json3');
      const raw = await r.text();
      if (raw) {
        const j = JSON.parse(raw);
        const text = (j.events || []).filter(e => e.segs).map(e => e.segs.map(s => s.utf8).join('')).join(' ').replace(/\\s+/g, ' ').trim();
        if (text) return 'source: captions (' + (tr.name?.simpleText || tr.languageCode) + ')\\n' + text;
      }
    }
  } catch {}
  document.querySelector('#description-inline-expander #expand, tp-yt-paper-button#expand')?.click();
  await sleep(600);
  const btn = [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.innerText || '').trim() === 'Show transcript' && b.offsetParent);
  if (!btn) return '';
  btn.click();
  const SEG = 'ytd-transcript-segment-renderer, transcript-segment-view-model';
  for (let i = 0; i < 20; i++) { await sleep(400); if (document.querySelector(SEG)) break; }
  // long transcripts render as you scroll the panel
  let n = 0;
  for (let i = 0; i < 25; i++) {
    const segs = document.querySelectorAll(SEG);
    if (!segs.length || segs.length === n) break;
    n = segs.length;
    segs[segs.length - 1].scrollIntoView();
    await sleep(500);
  }
  const lines = [...document.querySelectorAll(SEG)].map(s => {
    const parts = (s.innerText || '').split('\\n').map(x => x.trim()).filter(x => x && !/^\\d+ (hours?|minutes?|seconds?)(,? \\d+ (minutes?|seconds?))*$/.test(x));
    const ts = /^\\d+(:\\d+)+$/.test(parts[0] || '') ? parts.shift() : '';
    const tx = parts.join(' ').replace(/\\s+/g, ' ').trim();
    return tx ? (ts ? '[' + ts + '] ' : '') + tx : '';
  }).filter(Boolean);
  return lines.length ? 'source: YouTube transcript panel\\n' + lines.join('\\n') : '';
})()`;

// DuckDuckGo's plain HTML results: the fallback when Google and Bing show captchas
export const DDG_RESULTS = `(() => {
  const text = (document.body && document.body.innerText || '').slice(0, 3000);
  const blocked = /unusual|captcha|are you a robot|anomaly/i.test(text) && !document.querySelector('.result');
  const real = (href) => { try { const u = new URL(href, location.href); const t = u.searchParams.get('uddg'); return t ? decodeURIComponent(t) : u.href; } catch { return href; } };
  const out = [];
  for (const r of document.querySelectorAll('.result')) {
    if (r.classList.contains('result--ad')) continue;
    const a = r.querySelector('a.result__a');
    if (!a) continue;
    const s = r.querySelector('.result__snippet');
    out.push({ title: a.innerText.trim(), url: real(a.getAttribute('href')), snippet: s ? s.innerText.trim().slice(0, 320) : '' });
    if (out.length >= 10) break;
  }
  return { results: out, blocked };
})()`;
