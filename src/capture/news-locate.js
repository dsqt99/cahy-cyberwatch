// Locate the article region on a news page so the evidence screenshot shows the headline, lead and body
// instead of the whole site (header, menus, related links, comments, footer).
//
// NEWS_LOCATE_SCRIPT runs in the page and returns the region in document coordinates:
//   { ok, x, y, w, h, full_h, title, reason, vw, vh, d, sx, sy }
// It is a plain function body so it can be unit-tested against a fake DOM.

const NEWS_MAX_HEIGHT = 2200; // CSS px: headline + lead + first images/paragraphs is enough as proof

const NEWS_LOCATE_SCRIPT = `(() => {
  const MAX_H = ${NEWS_MAX_HEIGHT};
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 8) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05;
  };
  const docRect = (el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top + scrollY, bottom: r.bottom + scrollY, left: r.left + scrollX, right: r.right + scrollX, w: r.width, h: r.height };
  };
  const textLen = (el) => (el.innerText || '').replace(/\\s+/g, ' ').trim().length;
  const CHROME = 'footer, nav, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [class*="footer" i], [class*="menu" i], [id*="footer" i], [class*="sidebar" i], [class*="relate" i], [class*="comment" i]';
  // <header> is site chrome for paragraphs, but articles often wrap their own h1 in <header> (24h.com.vn)
  const isChrome = (el, forTitle = false) => !!el.closest(forTitle ? CHROME : 'header, ' + CHROME);

  // 1. Headline: og:title match first, then the most prominent visible h1/h2 outside the site chrome.
  const ogTitle = (document.querySelector('meta[property="og:title"]')?.content || document.title || '').trim().toLowerCase();
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const heads = [...document.querySelectorAll('h1, h2, [class*="title" i] h1, [itemprop="headline"]')]
    .filter((h) => vis(h) && textLen(h) >= 15 && !isChrome(h, true));
  const fontPx = (el) => parseFloat(getComputedStyle(el).fontSize) || 0;
  const score = (h) => {
    const t = norm(h.innerText);
    const og = ogTitle && (ogTitle.includes(t.slice(0, 40)) || t.includes(ogTitle.slice(0, 40))) ? 1000 : 0;
    return og + (h.tagName === 'H1' ? 200 : 0) + fontPx(h) * 4 - docRect(h).top / 50;
  };
  const title = heads.sort((a, b) => score(b) - score(a))[0] || null;

  // 2. Body: the parent holding the most paragraph text. Group by direct parent so related-article
  //    lists and sidebars (many small blocks) lose against the one article body. <p> first; sites
  //    that write paragraphs as <div>s fall back to the children of a "content" container.
  const collect = (sel) => {
    const blocks = new Map();
    for (const p of document.querySelectorAll(sel)) {
      if (!vis(p) || isChrome(p)) continue;
      const n = textLen(p);
      if (n < 40 || !p.parentElement) continue;
      const b = blocks.get(p.parentElement) || { n: 0, items: [] };
      b.n += n;
      b.items.push(p);
      blocks.set(p.parentElement, b);
    }
    let best = null;
    for (const b of blocks.values()) {
      // A block above the headline (menus, breaking-news tickers) only counts a quarter
      const below = !title || docRect(b.items[b.items.length - 1]).bottom > docRect(title).top;
      const s = below ? b.n : b.n / 4;
      if (!best || s > best.s) best = { ...b, s };
    }
    return best && best.n >= 300 ? best : null; // a couple of captions is not an article body
  };
  const body = collect('p') || collect('[class*="content" i] > div, [class*="body" i] > div');

  // Use the paragraphs' own boxes, not their container: containers often also hold the sidebar,
  // tags, comments and "same category" lists below the article.
  const pick = [title, ...(body ? body.items : [])].filter(Boolean);
  if (title && !body) {
    // Video/photo stories have no text body (baophapluat.vn video pages: headline + lead + player):
    // take the article box around the headline so the lead and the media are in the shot too.
    const box = title.closest('article, main, [role="main"], [class*="detail" i]');
    if (box && vis(box)) pick.push(box);
  }
  if (!pick.length) {
    const fallback = document.querySelector('article, main, [role="main"]');
    if (fallback && vis(fallback)) pick.push(fallback);
  }
  if (!pick.length) return { ok: false, reason: 'no title or body found', vw: innerWidth, vh: innerHeight, d: devicePixelRatio };
  const best = body ? body.n : 0;

  // 3. Region = union of headline and paragraphs, padded; height capped.
  const rs = pick.map(docRect);
  const PAD = 16;
  let top = Math.min(...rs.map((r) => r.top)) - PAD;
  let bottom = Math.max(...rs.map((r) => r.bottom)) + PAD;
  let left = Math.min(...rs.map((r) => r.left)) - PAD;
  let right = Math.max(...rs.map((r) => r.right)) + PAD;
  // A headline far above the body (hero banners) still belongs; but never start above the page.
  top = Math.max(0, top);
  left = Math.max(0, left);
  right = Math.min(document.documentElement.scrollWidth, right);
  const fullH = bottom - top;
  bottom = Math.min(bottom, top + MAX_H);
  return {
    ok: true, x: left, y: top, w: right - left, h: bottom - top, full_h: Math.round(fullH),
    title: title ? norm(title.innerText).slice(0, 80) : '', body_chars: best,
    vw: innerWidth, vh: innerHeight, d: devicePixelRatio, sx: scrollX, sy: scrollY,
  };
})()`;

// Scroll through the region so lazy-loaded images (data-src, IntersectionObserver) get real sources,
// and hide fixed/sticky overlays (sticky headers, cookie bars, floating ads) that would cover it.
const newsPrepareScript = (top, height) => `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const step = Math.max(300, innerHeight * 0.8);
  for (let y = ${Math.max(0, Math.floor(top))}; y < ${Math.ceil(top + height)}; y += step) {
    scrollTo(0, y);
    await sleep(250);
  }
  for (const img of document.querySelectorAll('img[data-src], img[data-original], img[data-lazy-src]')) {
    const src = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src');
    if (src && (!img.getAttribute('src') || /^data:|blank|placeholder|lazy/i.test(img.getAttribute('src')))) img.src = src;
    img.loading = 'eager';
  }
  let hidden = 0;
  for (const o of document.querySelectorAll('body *')) {
    const pos = getComputedStyle(o).position;
    if (pos === 'fixed' || pos === 'sticky') { o.style.visibility = 'hidden'; hidden++; }
  }
  scrollTo(0, ${Math.max(0, Math.floor(top))});
  return hidden;
})()`;

module.exports = { NEWS_LOCATE_SCRIPT, NEWS_MAX_HEIGHT, newsPrepareScript };
