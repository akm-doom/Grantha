// The reader: vertical scroll or page-by-page (left-to-right / right-to-left),
// plus the reading tracker that feeds the analysis page.
import { db, uid } from './db.js';
import { openPdf, renderPageToCanvas } from './pdf.js';
import { $, $$, esc, h, toast, sheet, ICONS } from './ui.js';
import { getDevice } from './device.js';
import { isConnected, syncNow, downloadPdf } from './sync.js';
import { createMarks } from './marks.js';

const IDLE_LIMIT_MS = 5 * 60 * 1000; // no touch/scroll for 5 min = you stopped reading
const PAGE_COUNTS_AFTER_S = 3;       // a page counts as "read" after 3 s on screen
const MIN_SESSION_S = 10;            // shorter visits are not saved as sessions

const readerPrefs = {
  get(key, def) {
    const v = localStorage.getItem(`grantha.reader.${key}`);
    return v === null ? def : JSON.parse(v);
  },
  set(key, v) { localStorage.setItem(`grantha.reader.${key}`, JSON.stringify(v)); },
};

// ---------------- Reading tracker ----------------

function hourStart(ts) {
  const d = new Date(ts);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

class Tracker {
  constructor(book, onPageRead) {
    this.book = book;
    this.onPageRead = onPageRead;
    const now = Date.now();
    const dev = getDevice();
    this.session = {
      id: uid(), bookId: book.id, start: now, end: now,
      deviceId: dev.id, deviceName: dev.name, deviceType: dev.type,
      seconds: 0, pagesRead: 0, startPage: book.currentPage, endPage: book.currentPage,
      hours: {}, // local hour start (ms) -> { s: active seconds, p: pages read }
    };
    this.readPages = new Set();
    this.page = book.currentPage;
    this.visible = [this.page]; // pages on screen (two in a spread)
    this.dwell = 0;
    this.lastInput = now;
    this.lastSave = now;
    this.interval = setInterval(() => this.tick(), 1000);
    this.onVis = () => { if (document.visibilityState === 'hidden') this.save(); else this.poke(); };
    document.addEventListener('visibilitychange', this.onVis);
    this.onHide = () => this.save();
    window.addEventListener('pagehide', this.onHide);
  }
  poke() { this.lastInput = Date.now(); }
  setPage(p, visible = [p]) {
    this.visible = visible;
    if (p === this.page) return;
    this.page = p;
    this.dwell = 0;
    this.session.endPage = p;
    this.poke();
  }
  bucket(now) {
    const k = hourStart(now);
    return (this.session.hours[k] ||= { s: 0, p: 0 });
  }
  get active() {
    return document.visibilityState === 'visible' && Date.now() - this.lastInput < IDLE_LIMIT_MS;
  }
  tick() {
    if (!this.active) return;
    const now = Date.now();
    this.session.seconds += 1;
    this.session.end = now;
    this.bucket(now).s += 1;
    this.dwell += 1;
    if (this.dwell === PAGE_COUNTS_AFTER_S) {
      for (const pg of this.visible) {
        if (this.readPages.has(pg)) continue;
        this.readPages.add(pg);
        this.session.pagesRead = this.readPages.size;
        this.bucket(now).p += 1;
        this.onPageRead && this.onPageRead(pg);
      }
    }
    if (now - this.lastSave > 15000) this.save();
  }
  async save() {
    this.lastSave = Date.now();
    if (this.session.seconds < MIN_SESSION_S) return;
    try { await db.putSession({ ...this.session, hours: { ...this.session.hours } }); } catch (e) { console.error(e); }
  }
  async stop() {
    clearInterval(this.interval);
    document.removeEventListener('visibilitychange', this.onVis);
    window.removeEventListener('pagehide', this.onHide);
    await this.save();
  }
}

// ---------------- Reader view ----------------

export async function openReader(root, id, nav) {
  root.innerHTML = '<div class="reader"><div class="r-loading muted" id="r-wait">Opening…</div></div>';
  // Pick up progress made on your other devices first (gives up after 4 s, e.g. offline).
  if (isConnected()) {
    await Promise.race([syncNow({ quick: true }).catch(() => {}), new Promise(r => setTimeout(r, 4000))]);
  }
  const book = await db.getBook(id);
  if (!book) { nav('#/library'); return () => {}; }
  let blob = await db.getFile(id);
  if (!blob && book.remotePdf && isConnected()) {
    try {
      const wait = $('#r-wait', root);
      if (wait) wait.textContent = 'Downloading the PDF from your sync storage…';
      blob = await downloadPdf(id);
    } catch (err) {
      toast(`Could not download the PDF: ${err.message || err}`, 4000);
    }
  }
  if (!blob) {
    toast('The PDF for this book is not on this device. Attach it from the book options.', 4000);
    nav('#/library');
    return () => {};
  }

  root.innerHTML = `
    <div class="reader" tabindex="-1">
      <div class="r-stage" id="stage"><div class="r-loading muted">Opening…</div></div>
      <header class="r-top">
        <button class="icon-btn" id="r-back" aria-label="Back to library">${ICONS.back}</button>
        <div class="r-title">
          <div class="r-name">${esc(book.title)}</div>
          <div class="muted tiny" id="r-sub"></div>
        </div>
        <button class="icon-btn" id="r-addnote" aria-label="Add a sticky note">${ICONS.addNote}</button>
        <button class="icon-btn" id="r-notes" aria-label="Highlights and notes">${ICONS.notes}<span class="badge-n" id="r-count" hidden></span></button>
        <button class="icon-btn" id="r-settings" aria-label="Reader settings">${ICONS.sliders}</button>
      </header>
      <footer class="r-bottom">
        <span class="tiny muted" id="r-cur">1</span>
        <input type="range" id="r-slider" min="1" max="${book.pageCount}" value="${book.currentPage}" aria-label="Go to page">
        <span class="tiny muted">${book.pageCount}</span>
      </footer>
      <div class="r-jump" id="r-jump" hidden></div>
    </div>`;

  const readerEl = $('.reader', root);
  const stage = $('#stage', root);
  const sub = $('#r-sub', root);
  const slider = $('#r-slider', root);
  const curEl = $('#r-cur', root);
  const jumpEl = $('#r-jump', root);

  let pdf;
  try {
    pdf = await openPdf(new Uint8Array(await blob.arrayBuffer()));
  } catch (err) {
    toast(`Could not open this PDF: ${err.message || err}`, 4000);
    nav('#/library');
    return () => {};
  }
  const N = pdf.numPages;
  if (N !== book.pageCount) book.pageCount = N;

  // ---- state ----
  let mode = book.readerMode || readerPrefs.get('mode', 'vertical'); // vertical | ltr | rtl
  let widthPct = readerPrefs.get('width', 100);
  let widthMode = readerPrefs.get('widthMode', 'auto'); // auto | fit | custom (vertical mode)
  let spreadPref = readerPrefs.get('spread', 'auto');   // auto | one | two (page modes)
  let coverAlone = readerPrefs.get('coverAlone', true); // page 1 on its own, like a printed book
  let gap = readerPrefs.get('gap', true);
  let bg = readerPrefs.get('bg', 'black');
  let current = Math.min(Math.max(1, book.currentPage || 1), N);
  let destroyed = false;

  // ---- progress saving ----
  if (!book.lastOpenedAt && book.status === 'plan') book.status = 'reading';
  book.lastOpenedAt = Date.now();
  let saveTimer = null;
  const saveBook = (now = false) => {
    clearTimeout(saveTimer);
    const run = () => db.putBook(book).catch(console.error);
    if (now) return run();
    saveTimer = setTimeout(run, 800);
  };
  saveBook(true);

  const tracker = new Tracker(book, page => {
    if (page === N && book.status !== 'completed') {
      book.status = 'completed';
      book.finishedAt = Date.now();
      saveBook();
      toast('Finished! Marked as completed.');
    }
  });

  // last: the second page when two pages are on screen
  function setCurrent(p, last = p) {
    p = Math.min(Math.max(1, p), N);
    last = Math.min(Math.max(p, last), N);
    current = p;
    curEl.textContent = last > p ? `${p}–${last}` : p;
    if (!sliderDragging) slider.value = p;
    sub.textContent = last > p
      ? `Pages ${p}–${last} of ${N} · ${Math.round((last / N) * 100)}%`
      : `Page ${p} of ${N} · ${Math.round((p / N) * 100)}%`;
    const visible = [];
    for (let i = p; i <= last; i++) visible.push(i);
    tracker.setPage(p, visible);
    if (book.currentPage !== p || book.maxPage < last) {
      book.currentPage = p;
      book.maxPage = Math.max(book.maxPage || 0, last);
      book.lastOpenedAt = Date.now();
      if (book.status === 'plan' || book.status === 'onhold') book.status = 'reading';
      saveBook();
    }
  }

  // ---- UI chrome ----
  let uiVisible = true;
  const showUI = v => { uiVisible = v; readerEl.classList.toggle('ui-hidden', !v); };
  const applyLook = () => {
    readerEl.dataset.bg = bg;
    readerEl.classList.toggle('no-gap', !gap);
  };
  applyLook();
  setTimeout(() => { if (!destroyed) showUI(false); }, 1800);

  $('#r-back', root).onclick = () => nav('#/library');
  $('#r-settings', root).onclick = () => openSettings();

  // ---- highlights and sticky notes ----
  const countEl = $('#r-count', root);
  const marks = createMarks({
    book,
    readerEl,
    pageEl: p => (vert ? vert.els[p] : paged ? paged.pageEl(p) : null),
    current: () => current,
    reveal: (p, y) => (vert ? vert.reveal(p, y) : goTo(p)),
    onCount: n => { countEl.hidden = !n; countEl.textContent = n > 99 ? '99+' : n; },
    poke: () => tracker.poke(),
  });
  $('#r-addnote', root).onclick = () => marks.addNote();
  $('#r-notes', root).onclick = () => marks.openList();

  let sliderDragging = false;
  slider.addEventListener('input', () => {
    sliderDragging = true;
    jumpEl.hidden = false;
    jumpEl.textContent = `Page ${slider.value}`;
    tracker.poke();
  });
  slider.addEventListener('change', () => {
    sliderDragging = false;
    jumpEl.hidden = true;
    goTo(+slider.value);
  });

  // ---- page sizes (fetched in the background so scroll positions stay stable) ----
  const first = await pdf.getPage(1);
  const v1 = first.getViewport({ scale: 1 });
  const sizes = new Array(N + 1).fill(null);
  sizes[1] = { w: v1.width, h: v1.height };
  const defaultRatio = v1.height / v1.width;

  // ---- render queue (one page at a time keeps memory low on the phone) ----
  const pageCache = new Map(); // page -> PDFPageProxy
  const getPage = async n => {
    if (!pageCache.has(n)) pageCache.set(n, pdf.getPage(n));
    return pageCache.get(n);
  };
  let renderChain = Promise.resolve();
  const queueRender = fn => (renderChain = renderChain.then(() => (destroyed ? null : fn())).catch(e => {
    if (e?.name !== 'RenderingCancelledException') console.error(e);
  }));

  // =============== Vertical (continuous scroll) mode ===============
  let vert = null;
  // Page width in scroll mode.
  //   auto:   on a big screen the whole page fits the window height (like a book on a laptop);
  //           on a phone the page fills the width
  //   fit:    always the full window width
  //   custom: a percentage you pick
  function colWidth() {
    if (widthMode === 'custom') return `${widthPct}%`;
    if (widthMode === 'fit') return '100%';
    const W = stage.clientWidth, H = stage.clientHeight;
    const wholePage = Math.round((H - 12) / defaultRatio);
    return `${Math.min(W, Math.max(wholePage, Math.min(W, 560)))}px`;
  }
  function buildVertical() {
    stage.innerHTML = '';
    stage.className = 'r-stage vertical';
    const col = h('<div class="v-col"></div>');
    col.style.width = colWidth();
    const els = [null];
    for (let i = 1; i <= N; i++) {
      const s = sizes[i];
      const el = h(`<div class="v-page" data-page="${i}"><span class="v-num">${i}</span></div>`);
      el.style.aspectRatio = s ? `${s.w} / ${s.h}` : `1 / ${defaultRatio}`;
      col.appendChild(el);
      els.push(el);
    }
    stage.appendChild(col);

    const rendered = new Map(); // page -> renderedWidth
    const want = new Set();
    const io = new IntersectionObserver(entries => {
      for (const e of entries) {
        const p = +e.target.dataset.page;
        if (e.isIntersecting) { want.add(p); schedule(p); }
        else { want.delete(p); release(p); }
      }
    }, { root: stage, rootMargin: '150% 0px' });
    els.slice(1).forEach(el => io.observe(el));

    function release(p) {
      const c = els[p].querySelector('canvas');
      if (c) { c.width = c.height = 0; c.remove(); }
      marks.detachPage(p);
      rendered.delete(p);
    }
    function schedule(p) {
      queueRender(async () => {
        if (!want.has(p) || vert !== state) return;
        const el = els[p];
        const w = el.clientWidth;
        if (!w || rendered.get(p) === w) return;
        const page = await getPage(p);
        const canvas = document.createElement('canvas');
        const dims = await renderPageToCanvas(page, canvas, w);
        if (!want.has(p) || vert !== state) { canvas.width = canvas.height = 0; return; }
        setSize(p, dims.width, dims.height);
        el.querySelector('canvas')?.remove();
        el.appendChild(canvas);
        rendered.set(p, w);
        await marks.attachPage(p, el, page, w);
      });
    }
    function setSize(p, w, hgt) {
      const s = sizes[p];
      if (!s) sizes[p] = { w, h: hgt };
      const el = els[p];
      const before = el.offsetHeight;
      el.style.aspectRatio = `${w} / ${hgt}`;
      // keep what you are looking at still when a page above changes height
      if (p < current) stage.scrollTop += el.offsetHeight - before;
    }
    function pageAtCenter() {
      const mid = stage.scrollTop + stage.clientHeight * 0.4;
      let lo = 1, hi = N;
      while (lo < hi) {
        const m = (lo + hi + 1) >> 1;
        if (els[m].offsetTop <= mid) lo = m; else hi = m - 1;
      }
      return lo;
    }
    let ticking = false;
    const onScroll = () => {
      tracker.poke();
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        if (vert === state) setCurrent(pageAtCenter());
        marks.layout();
      });
    };
    stage.addEventListener('scroll', onScroll, { passive: true });

    const state = {
      els,
      goTo(p) { stage.scrollTop = els[p].offsetTop; setCurrent(p); },
      // bring height y (0..1) of page p to about a third of the screen
      reveal(p, y) {
        stage.scrollTop = Math.max(0, els[p].offsetTop + y * els[p].offsetHeight - stage.clientHeight * 0.35);
        setCurrent(p);
      },
      rerender() { rendered.clear(); want.forEach(schedule); },
      applySize(p, w, hgt) { setSize(p, w, hgt); },
      // re-apply the page width (after a setting change or a window resize)
      applyWidth() {
        const w = colWidth();
        if (col.style.width === w) return false;
        const anchor = current;
        const into = (stage.scrollTop - els[anchor].offsetTop) / (els[anchor].offsetHeight || 1);
        col.style.width = w;
        stage.scrollTop = els[anchor].offsetTop + into * els[anchor].offsetHeight;
        this.rerender();
        return true;
      },
      destroy() {
        io.disconnect();
        stage.removeEventListener('scroll', onScroll);
        for (const p of [...rendered.keys()]) release(p);
      },
    };
    vert = state;
    requestAnimationFrame(() => state.goTo(current));
  }

  // =============== Paged mode (one page or two side by side, LTR or RTL) ===============
  let paged = null;
  // Two pages side by side on wide windows (laptops, tablets turned sideways).
  const twoUp = () => N > 1 && (spreadPref === 'two'
    || (spreadPref === 'auto' && stage.clientWidth > stage.clientHeight * 1.15 && stage.clientWidth >= 700));
  // The pages shown together with page p: [1], [2, 3], [4, 5]... (or [1, 2], [3, 4]... without a lone cover)
  function spreadOf(p) {
    if (!twoUp()) return [p];
    if (coverAlone && p === 1) return [1];
    const s = coverAlone ? (p % 2 === 0 ? p : p - 1) : (p % 2 === 1 ? p : p - 1);
    return s + 1 <= N ? [s, s + 1] : [s];
  }
  function buildPaged() {
    stage.innerHTML = '';
    stage.className = `r-stage paged ${mode}`;
    const box = h('<div class="p-box"><div class="p-inner"></div></div>');
    stage.appendChild(box);
    const inner = box.firstChild;
    let zoom = 1;
    let shownPage = 0;
    let seq = 0;

    let shownPages = [];
    const wraps = new Map(); // page -> its element on screen

    async function show(p, keepZoom = false) {
      if (!keepZoom) zoom = 1;
      const mySeq = ++seq;
      const list = spreadOf(p);
      setCurrent(list[0], list[list.length - 1]);
      const pages = await Promise.all(list.map(getPage));
      if (mySeq !== seq || paged !== state) return;
      const vps = pages.map(pg => pg.getViewport({ scale: 1 }));
      const W = box.clientWidth, H = box.clientHeight;
      // same height for both pages, then fit the pair in the window
      const hRef = Math.max(...vps.map(v => v.height));
      const widths = vps.map(v => v.width * (hRef / v.height));
      const fit = Math.min(W / widths.reduce((a, b) => a + b, 0), H / hRef);
      const row = h(`<div class="p-spread${list.length > 1 ? ' two' : ''}"></div>`);
      const made = [];
      for (let i = 0; i < list.length; i++) {
        const cssW = widths[i] * fit * zoom, cssH = hRef * fit * zoom;
        const canvas = document.createElement('canvas');
        await queueRender(() => renderPageToCanvas(pages[i], canvas, cssW));
        if (mySeq !== seq || paged !== state) { canvas.width = canvas.height = 0; made.forEach(m => { const c = m.querySelector('canvas'); if (c) c.width = c.height = 0; }); return; }
        const wrap = h(`<div class="p-page" data-page="${list[i]}"></div>`);
        wrap.style.width = `${cssW}px`;
        wrap.style.height = `${cssH}px`;
        wrap.appendChild(canvas);
        made.push(wrap);
      }
      // right-to-left books put the first page on the right
      (mode === 'rtl' ? [...made].reverse() : made).forEach(w => row.appendChild(w));
      const old = inner.querySelector('.p-spread');
      if (old) {
        old.querySelectorAll('canvas').forEach(c => { c.width = c.height = 0; });
        shownPages.forEach(n => marks.detachPage(n));
        old.remove();
      }
      inner.appendChild(row);
      wraps.clear();
      made.forEach((w, i) => wraps.set(list[i], w));
      box.classList.toggle('zoomed', zoom > 1);
      shownPages = list;
      shownPage = list[0];
      if (!keepZoom) { box.scrollTop = 0; box.scrollLeft = mode === 'rtl' ? box.scrollWidth : 0; }
      // warm up the next pages so turning is quick
      const nxt = list[list.length - 1] + 1;
      if (nxt <= N) getPage(nxt);
      for (let i = 0; i < list.length; i++) await marks.attachPage(list[i], made[i], pages[i], widths[i] * fit * zoom);
      marks.layout();
    }

    const next = () => {
      const after = (shownPages[shownPages.length - 1] || current) + 1;
      if (after <= N) show(after); else toast('Last page');
    };
    const prev = () => {
      const before = (shownPages[0] || current) - 1;
      if (before >= 1) show(spreadOf(before)[0]); else toast('First page');
    };
    const forward = () => (mode === 'rtl' ? prev() : next());   // the right side of the screen
    const backward = () => (mode === 'rtl' ? next() : prev());  // the left side of the screen

    // Taps: left third / right third turn pages, middle shows the menus.
    // Double-tap the middle to zoom. Horizontal swipe turns pages when not zoomed.
    let down = null, lastTap = 0, tapTimer = null;
    const onDown = e => { down = { x: e.clientX, y: e.clientY, t: Date.now() }; tracker.poke(); };
    const onUp = e => {
      if (!down) return;
      const dx = e.clientX - down.x, dy = e.clientY - down.y;
      const dt = Date.now() - down.t;
      down = null;
      if (window.getSelection()?.isCollapsed === false) return; // selecting text, not turning
      if (zoom === 1 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 600) {
        // finger moves left -> the page on the right comes in
        if (dx < 0) forward(); else backward();
        return;
      }
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10 || dt > 500) return;
      if (marks.handleTap(e.clientX, e.clientY)) return;
      const r = stage.getBoundingClientRect();
      const fx = (e.clientX - r.left) / r.width;
      if (fx < 0.3) { showUI(false); backward(); return; }
      if (fx > 0.7) { showUI(false); forward(); return; }
      const now = Date.now();
      if (now - lastTap < 300) {
        clearTimeout(tapTimer);
        lastTap = 0;
        zoom = zoom > 1 ? 1 : 2.2;
        const cx = (e.clientX - r.left) / r.width, cy = (e.clientY - r.top) / r.height;
        show(current, true).then(() => {
          box.scrollLeft = Math.max(0, box.scrollWidth * cx - box.clientWidth / 2);
          box.scrollTop = Math.max(0, box.scrollHeight * cy - box.clientHeight / 2);
        });
        return;
      }
      lastTap = now;
      tapTimer = setTimeout(() => showUI(!uiVisible), 260);
    };
    stage.addEventListener('pointerdown', onDown);
    stage.addEventListener('pointerup', onUp);
    const onBoxScroll = () => { tracker.poke(); marks.layout(); };
    box.addEventListener('scroll', onBoxScroll, { passive: true });

    const state = {
      goTo(p) { show(p); },
      pageEl(p) { const w = wraps.get(p); return w?.isConnected ? w : null; },
      rerender() { if (shownPage) show(current, true); },
      next, prev, forward, backward,
      destroy() {
        stage.removeEventListener('pointerdown', onDown);
        stage.removeEventListener('pointerup', onUp);
        box.removeEventListener('scroll', onBoxScroll);
        inner.querySelectorAll('canvas').forEach(c => { c.width = c.height = 0; });
        shownPages.forEach(n => marks.detachPage(n));
      },
    };
    paged = state;
    state.goTo(current);
  }

  // =============== shared ===============
  function build() {
    vert?.destroy(); vert = null;
    paged?.destroy(); paged = null;
    if (mode === 'vertical') buildVertical(); else buildPaged();
    readerEl.dataset.mode = mode;
  }
  function goTo(p) { (vert || paged).goTo(Math.min(Math.max(1, p), N)); }

  // Vertical mode: a tap (not a scroll) toggles the menus.
  let vDown = null;
  const onStageDown = e => { vDown = { x: e.clientX, y: e.clientY, t: Date.now() }; };
  const onStageUp = e => {
    if (mode !== 'vertical' || !vDown) return;
    const moved = Math.hypot(e.clientX - vDown.x, e.clientY - vDown.y);
    if (moved < 8 && Date.now() - vDown.t < 400 && !marks.handleTap(e.clientX, e.clientY)) showUI(!uiVisible);
    vDown = null;
  };
  stage.addEventListener('pointerdown', onStageDown);
  stage.addEventListener('pointerup', onStageUp);

  const onKey = e => {
    tracker.poke();
    if (e.target.closest?.('textarea, input')) return;
    if (e.key === 'Escape') return marks.escape() || nav('#/library');
    if (paged) {
      if (e.key === 'ArrowRight') paged.forward();
      if (e.key === 'ArrowLeft') paged.backward();
      if (e.key === ' ' || e.key === 'PageDown') paged.next();
      if (e.key === 'PageUp') paged.prev();
    } else if (vert) {
      // laptop keys in scroll mode: arrows nudge, space / page keys move a screen
      const step = { ArrowDown: 80, ArrowUp: -80, PageDown: 0.9, ' ': 0.9, PageUp: -0.9 }[e.key];
      if (step) {
        e.preventDefault();
        stage.scrollBy({ top: Math.abs(step) < 1 ? step * stage.clientHeight * (e.shiftKey ? -1 : 1) : step, behavior: 'smooth' });
      }
    }
  };
  document.addEventListener('keydown', onKey);

  let resizeTimer = null;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (vert && !vert.applyWidth()) vert.rerender();
      if (paged) paged.rerender();
      marks.layout();
    }, 250);
  };
  window.addEventListener('resize', onResize);

  build();
  setCurrent(current);

  // Fetch remaining page sizes in the background (cheap: no drawing).
  (async () => {
    for (let i = 2; i <= N && !destroyed; i++) {
      if (sizes[i]) continue;
      try {
        const p = await getPage(i);
        const v = p.getViewport({ scale: 1 });
        if (!sizes[i]) {
          sizes[i] = { w: v.width, h: v.height };
          if (vert && Math.abs(v.height / v.width - defaultRatio) > 0.01) vert.applySize(i, v.width, v.height);
        }
      } catch { /* ignore */ }
      if (i % 25 === 0) await new Promise(r => setTimeout(r, 0));
    }
    // free page objects that are far away; they are re-fetched on demand
    pageCache.clear();
  })();

  // ---- settings sheet ----
  function openSettings() {
    const s = sheet(`
      <h3>Reading</h3>
      <div class="label">Layout</div>
      <div class="seg">
        <button data-mode="vertical" class="${mode === 'vertical' ? 'on' : ''}">Scroll</button>
        <button data-mode="ltr" class="${mode === 'ltr' ? 'on' : ''}">Pages L→R</button>
        <button data-mode="rtl" class="${mode === 'rtl' ? 'on' : ''}">Pages R→L</button>
      </div>
      <p class="muted tiny">R→L is for manga: tap the left side to go forward.</p>
      <div class="paged-only" ${mode === 'vertical' ? 'hidden' : ''}>
        <div class="label">Pages on screen</div>
        <div class="seg" id="sp">
          <button data-sp="auto" class="${spreadPref === 'auto' ? 'on' : ''}">Auto</button>
          <button data-sp="one" class="${spreadPref === 'one' ? 'on' : ''}">One</button>
          <button data-sp="two" class="${spreadPref === 'two' ? 'on' : ''}">Two</button>
        </div>
        <p class="muted tiny">Auto shows two pages side by side when the window is wider than it is tall, like an open book.</p>
        <label class="switch-row"><span>First page on its own (cover)</span><input type="checkbox" id="cover1" ${coverAlone ? 'checked' : ''}></label>
      </div>
      <div class="vert-only" ${mode === 'vertical' ? '' : 'hidden'}>
        <div class="label">Page width</div>
        <div class="seg" id="wm">
          <button data-wm="auto" class="${widthMode === 'auto' ? 'on' : ''}">Auto</button>
          <button data-wm="fit" class="${widthMode === 'fit' ? 'on' : ''}">Fit width</button>
          <button data-wm="custom" class="${widthMode === 'custom' ? 'on' : ''}">Custom</button>
        </div>
        <p class="muted tiny">Auto fits the whole page in the window on a laptop or tablet, and fills the width on a phone. It adjusts when you resize the window.</p>
        <div id="w-custom" ${widthMode === 'custom' ? '' : 'hidden'}>
          <div class="label">Width <span id="wv">${widthPct}%</span></div>
          <input type="range" id="w" min="30" max="250" step="5" value="${widthPct}">
        </div>
        <label class="switch-row"><span>Gap between pages</span><input type="checkbox" id="gap" ${gap ? 'checked' : ''}></label>
      </div>
      <div class="label">Background</div>
      <div class="seg">
        <button data-bg="black" class="${bg === 'black' ? 'on' : ''}">Black</button>
        <button data-bg="grey" class="${bg === 'grey' ? 'on' : ''}">Grey</button>
        <button data-bg="white" class="${bg === 'white' ? 'on' : ''}">White</button>
      </div>
      <div class="label">Go to page</div>
      <div class="row gap">
        <input type="number" id="goto" min="1" max="${N}" value="${current}" inputmode="numeric" class="grow">
        <button class="btn primary" id="go">Go</button>
      </div>`);
    s.el.addEventListener('click', e => {
      const m = e.target.closest('[data-mode]')?.dataset.mode;
      if (m && m !== mode) {
        mode = m;
        book.readerMode = m;
        readerPrefs.set('mode', m);
        saveBook();
        $$('[data-mode]', s.el).forEach(b => b.classList.toggle('on', b.dataset.mode === m));
        $('.vert-only', s.el).hidden = m !== 'vertical';
        $('.paged-only', s.el).hidden = m === 'vertical';
        build();
      }
      const b = e.target.closest('[data-bg]')?.dataset.bg;
      if (b) {
        bg = b; readerPrefs.set('bg', b); applyLook();
        $$('[data-bg]', s.el).forEach(x => x.classList.toggle('on', x.dataset.bg === b));
      }
    });
    const w = $('#w', s.el);
    w.oninput = () => { $('#wv', s.el).textContent = `${w.value}%`; };
    w.onchange = () => { widthPct = +w.value; readerPrefs.set('width', widthPct); vert?.applyWidth(); };
    $('#wm', s.el).addEventListener('click', e => {
      const v = e.target.closest('[data-wm]')?.dataset.wm;
      if (!v) return;
      widthMode = v; readerPrefs.set('widthMode', v);
      $$('#wm button', s.el).forEach(b => b.classList.toggle('on', b.dataset.wm === v));
      $('#w-custom', s.el).hidden = v !== 'custom';
      vert?.applyWidth();
    });
    $('#sp', s.el).addEventListener('click', e => {
      const v = e.target.closest('[data-sp]')?.dataset.sp;
      if (!v) return;
      spreadPref = v; readerPrefs.set('spread', v);
      $$('#sp button', s.el).forEach(b => b.classList.toggle('on', b.dataset.sp === v));
      paged?.goTo(current);
    });
    $('#cover1', s.el).onchange = e => { coverAlone = e.target.checked; readerPrefs.set('coverAlone', coverAlone); paged?.goTo(current); };
    $('#gap', s.el).onchange = e => { gap = e.target.checked; readerPrefs.set('gap', gap); applyLook(); };
    $('#go', s.el).onclick = () => { goTo(+$('#goto', s.el).value || 1); s.close(); };
  }

  // ---- cleanup when leaving the reader ----
  return async function close() {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(saveTimer);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    stage.removeEventListener('pointerdown', onStageDown);
    stage.removeEventListener('pointerup', onStageUp);
    marks.destroy();
    vert?.destroy();
    paged?.destroy();
    await tracker.stop();
    book.lastOpenedAt = Date.now();
    await db.putBook(book).catch(console.error);
    try { await pdf.destroy(); } catch { /* ignore */ }
  };
}
