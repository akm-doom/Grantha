// Highlights, underlines, strike-throughs and sticky notes in the reader.
//
// A text mark keeps its page and its rectangles as fractions of the page (0..1),
// so it lands in the same place at any zoom, width or screen size.
// A sticky note is a mark of kind "note": a page, a height on that page (y), a
// colour and your text, optionally tied to a highlighted passage (markId).
// Notes peek out from the right edge of the screen next to their page; tap or
// pull one to open it, drag it up or down to move it.
import { db, uid } from './db.js';
import { $, $$, esc, h, toast, sheet, ICONS, fmtRelative } from './ui.js';
import { renderTextLayer } from './pdf.js';
import { onSyncData } from './sync.js';

export const MARK_COLORS = [
  { id: 'yellow', name: 'Yellow', fill: '#ffd84d', ink: '#c99a00', paper: '#fff0a6' },
  { id: 'green', name: 'Green', fill: '#9be590', ink: '#2f9e44', paper: '#d5f5cb' },
  { id: 'blue', name: 'Blue', fill: '#8ccfff', ink: '#1c7ed6', paper: '#d3ecff' },
  { id: 'pink', name: 'Pink', fill: '#ffa3cf', ink: '#d6336c', paper: '#ffd9ea' },
  { id: 'purple', name: 'Purple', fill: '#c9adff', ink: '#7048e8', paper: '#e6dcff' },
];
const colorOf = id => MARK_COLORS.find(c => c.id === id) || MARK_COLORS[0];
const KIND_LABEL = { highlight: 'Highlight', underline: 'Underline', strike: 'Strike-through', note: 'Note' };
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
const TAB_H = 40;

// Joins the little boxes of a selection into one box per line.
function mergeRects(rs) {
  rs.sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2) || a.x - b.x);
  const out = [];
  for (const r of rs) {
    const last = out.find(o => Math.abs((r.y + r.h / 2) - (o.y + o.h / 2)) < Math.min(r.h, o.h) * 0.5
      && r.x <= o.x + o.w + 0.03 && r.x + r.w >= o.x - 0.03);
    if (last) {
      const x1 = Math.min(last.x, r.x), x2 = Math.max(last.x + last.w, r.x + r.w);
      const y1 = Math.min(last.y, r.y), y2 = Math.max(last.y + last.h, r.y + r.h);
      Object.assign(last, { x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    } else out.push({ ...r });
  }
  return out.map(r => [r.x, r.y, r.w, r.h].map(v => +v.toFixed(5)));
}

const markTop = m => (m.kind === 'note' ? m.y : m.rects?.[0]?.[1] ?? 0);

/**
 * opts.pageEl(p)      element showing page p right now (or null)
 * opts.current()      current page number
 * opts.reveal(p, y)   scroll/turn so height y (0..1) of page p is in view
 * opts.onCount(n)     number of marks and notes changed
 * opts.poke()         you are active (for the reading timer)
 */
export function createMarks({ book, readerEl, pageEl, current, reveal, onCount, poke }) {
  let marks = [];                 // every record of this book, deleted ones included
  const pages = new Map();        // page -> { el, layer, tl, text }
  let color = localStorage.getItem('grantha.markColor') || 'yellow';
  let destroyed = false;
  let flashId = null;

  const live = () => marks.filter(m => !m.deleted);
  const forPage = p => live().filter(m => m.page === p);
  const byId = id => marks.find(m => m.id === id);
  const noteOf = markId => live().find(n => n.kind === 'note' && n.markId === markId);
  const count = () => onCount && onCount(live().filter(m => !m._unsaved).length);

  async function save(m) {
    if (!marks.includes(m)) marks.push(m);
    delete m._unsaved;
    try { await db.putMark(m); } catch (e) { console.error(e); toast('Could not save that mark'); }
    count();
  }

  async function load() {
    const fresh = await db.getMarks(book.id);
    if (destroyed) return;
    const unsaved = marks.filter(m => m._unsaved);
    const openId = card?.id;
    marks = [...fresh, ...unsaved];
    // a note being edited keeps what you are typing
    if (openId) {
      const n = byId(openId);
      const ta = card && $('.nt-text', card.el);
      if (n && ta) n.body = ta.value;
    }
    for (const t of tabs.values()) t.remove();
    tabs.clear();
    for (const p of pages.keys()) drawPage(p);
    layout();
    count();
  }

  // ================= marks drawn on the pages =================
  function drawPage(p) {
    const pg = pages.get(p);
    if (!pg) return;
    pg.layer.textContent = '';
    for (const m of forPage(p)) {
      if (m.kind === 'note' || !m.rects) continue;
      const c = colorOf(m.color);
      const hasNote = !!noteOf(m.id);
      m.rects.forEach((r, i) => {
        const d = document.createElement('div');
        d.className = `mk mk-${m.kind}${hasNote && i === 0 ? ' has-note' : ''}${flashId === m.id ? ' flash' : ''}`;
        d.dataset.id = m.id;
        d.style.cssText = `left:${r[0] * 100}%;top:${r[1] * 100}%;width:${r[2] * 100}%;height:${r[3] * 100}%;--fill:${c.fill};--ink:${c.ink}`;
        pg.layer.appendChild(d);
      });
    }
  }
  const redraw = p => { drawPage(p); layout(); };

  async function attachPage(p, el, page, cssW) {
    detachPage(p);
    const layer = h('<div class="mk-layer"></div>');
    const tl = h('<div class="textLayer"></div>');
    el.append(layer, tl);
    const pg = { el, layer, tl, text: null };
    pages.set(p, pg);
    drawPage(p);
    layout();
    try {
      pg.text = await renderTextLayer(page, tl, cssW);
    } catch (e) {
      if (e?.name !== 'AbortException') console.warn('Text layer failed', e);
    }
  }
  function detachPage(p) {
    const pg = pages.get(p);
    if (!pg) return;
    try { pg.text?.cancel(); } catch { /* ignore */ }
    pg.layer.remove();
    pg.tl.remove();
    pages.delete(p);
  }

  function flash(id) {
    flashId = id;
    $$(`.mk[data-id="${id}"]`, readerEl).forEach(d => { d.classList.remove('flash'); void d.offsetWidth; d.classList.add('flash'); });
    setTimeout(() => { if (flashId === id) flashId = null; }, 1600);
  }

  // ================= reading the selection =================
  function readSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const anc = range.commonAncestorContainer;
    const root = anc.nodeType === 1 ? anc : anc.parentElement;
    if (!root || !readerEl.contains(root)) return null;
    const groups = new Map(); // page -> { rects, parts, lastTop }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    if (anc.nodeType === 3) nodes.push(anc);
    else for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    for (const n of nodes) {
      if (!range.intersectsNode(n)) continue;
      const tl = n.parentElement?.closest('.textLayer');
      if (!tl) continue;
      const pel = tl.parentElement;
      const p = +pel.dataset.page;
      if (!p) continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      if (n === range.startContainer) r.setStart(n, range.startOffset);
      if (n === range.endContainer) r.setEnd(n, range.endOffset);
      const str = r.toString();
      if (!str.trim()) continue;
      const box = pel.getBoundingClientRect();
      if (!groups.has(p)) groups.set(p, { rects: [], parts: [], lastTop: null });
      const g = groups.get(p);
      const crs = [...r.getClientRects()].filter(cr => cr.width >= 1 && cr.height >= 1);
      if (!crs.length) continue;
      // a new line starts: keep the words apart
      if (g.lastTop !== null && crs[0].top > g.lastTop + crs[0].height * 0.5 && !/\s$/.test(g.parts.at(-1) || '')) g.parts.push(' ');
      g.lastTop = crs[crs.length - 1].top;
      g.parts.push(str);
      for (const cr of crs) {
        g.rects.push({ x: (cr.left - box.left) / box.width, y: (cr.top - box.top) / box.height, w: cr.width / box.width, h: cr.height / box.height });
      }
    }
    const out = [...groups].map(([page, g]) => ({ page, rects: mergeRects(g.rects), text: g.parts.join('').replace(/\s+/g, ' ').trim() }))
      .filter(g => g.rects.length && g.text);
    return out.length ? out : null;
  }

  let pending = null;   // the last non-empty selection, kept for the toolbar buttons
  let selTimer = null;
  let barPress = 0;
  const onSelection = () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(() => {
      if (destroyed) return;
      const info = readSelection();
      if (info) {
        pending = info;
        poke && poke();
        if (bar?.mode !== 'new') openBar({ mode: 'new' });
      } else if (bar?.mode === 'new' && Date.now() - barPress > 600) {
        pending = null;
        closeBar();
      }
    }, 140);
  };
  document.addEventListener('selectionchange', onSelection);
  const clearSelection = () => { pending = null; try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ } };

  // ================= the toolbar at the bottom =================
  let bar = null; // { el, mode: 'new' | 'edit', id }
  function openBar({ mode, id = null }) {
    closeBar(true);
    const m = mode === 'edit' ? byId(id) : null;
    if (mode === 'edit' && !m) return;
    const cur = m ? m.color : color;
    const act = (a, label, on = false, cls = '') =>
      `<button data-act="${a}" class="${on ? 'on' : ''} ${cls}">${ICONS[a === 'delete' ? 'trash' : a]}<span>${label}</span></button>`;
    const el = h(`
      <div class="mk-bar ${mode}" role="toolbar" aria-label="${m ? 'Edit mark' : 'Mark the selected text'}">
        ${m ? `<div class="mk-bar-head"><span class="tiny muted">${KIND_LABEL[m.kind]} · page ${m.page}</span><span class="mk-quote">“${esc(m.text || '')}”</span></div>` : ''}
        <div class="mk-colors">${MARK_COLORS.map(c => `<button class="mk-dot ${c.id === cur ? 'on' : ''}" data-color="${c.id}" style="--fill:${c.fill}" aria-label="${c.name}"></button>`).join('')}</div>
        <div class="mk-acts">
          ${act('highlight', 'Highlight', m?.kind === 'highlight')}
          ${act('underline', 'Underline', m?.kind === 'underline')}
          ${act('strike', 'Strike', m?.kind === 'strike')}
          ${act('note', m && noteOf(m.id) ? 'Open note' : 'Note')}
          ${act('copy', 'Copy')}
          ${m ? act('delete', 'Delete', false, 'danger') : ''}
        </div>
      </div>`);
    readerEl.appendChild(el);
    requestAnimationFrame(() => el.classList.add('open'));
    el.addEventListener('pointerdown', e => { barPress = Date.now(); e.stopPropagation(); if (mode === 'new') e.preventDefault(); });
    el.addEventListener('mousedown', e => { if (mode === 'new') e.preventDefault(); });
    el.addEventListener('pointerup', e => e.stopPropagation());
    el.addEventListener('click', e => {
      barPress = Date.now();
      const dot = e.target.closest('[data-color]');
      const btn = e.target.closest('[data-act]');
      if (dot) {
        const c = dot.dataset.color;
        if (mode === 'new') { setColor(c); createFromSelection('highlight'); return; }
        setColor(c);
        m.color = c; save(m); redraw(m.page);
        const note = noteOf(m.id);
        if (note) { note.color = c; save(note); tabs.get(note.id)?.remove(); tabs.delete(note.id); layout(); }
        $$('.mk-dot', el).forEach(d => d.classList.toggle('on', d.dataset.color === c));
        return;
      }
      if (!btn) return;
      const a = btn.dataset.act;
      if (mode === 'new') {
        if (a === 'copy') { copyText(pending?.map(g => g.text).join(' ') || ''); clearSelection(); closeBar(); return; }
        if (a === 'note') { const made = createFromSelection('highlight', true); if (made) newNote({ page: made.page, y: clamp(made.rects[0][1], 0.02, 0.98), markId: made.id }); return; }
        createFromSelection(a);
        return;
      }
      // editing an existing mark
      if (a === 'copy') { copyText(m.text || ''); closeBar(); return; }
      if (a === 'delete') {
        m.deleted = true;
        const note = noteOf(m.id);
        if (note) { note.markId = null; save(note); }
        save(m); redraw(m.page); closeBar();
        toast('Mark deleted');
        return;
      }
      if (a === 'note') {
        closeBar();
        const note = noteOf(m.id);
        if (note) { reveal(note.page, note.y); setTimeout(() => openCard(note.id), 350); }
        else newNote({ page: m.page, y: clamp(m.rects[0][1], 0.02, 0.98), markId: m.id });
        return;
      }
      if (KIND_LABEL[a] && a !== m.kind) {
        m.kind = a; save(m); redraw(m.page);
        $$('[data-act]', el).forEach(b => b.classList.toggle('on', b.dataset.act === a));
        $('.mk-bar-head .tiny', el).textContent = `${KIND_LABEL[a]} · page ${m.page}`;
      }
    });
    bar = { el, mode, id };
  }
  function closeBar(instant = false) {
    if (!bar) return;
    const { el } = bar;
    bar = null;
    if (instant) { el.remove(); return; }
    el.classList.remove('open');
    setTimeout(() => el.remove(), 300);
  }
  function setColor(c) { color = c; localStorage.setItem('grantha.markColor', c); }

  function createFromSelection(kind, quiet = false) {
    const groups = pending || readSelection();
    if (!groups) { closeBar(); return null; }
    const now = Date.now();
    let first = null;
    for (const g of groups) {
      const m = { id: uid(), bookId: book.id, kind, color, page: g.page, rects: g.rects, text: g.text, createdAt: now };
      marks.push(m);
      save(m);
      drawPage(g.page);
      first ||= m;
    }
    clearSelection();
    closeBar();
    if (!quiet && first) flash(first.id);
    layout();
    return first;
  }

  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); toast('Copied'); } catch { toast('Copying is not allowed here'); }
  }

  // A tap on the page: closes what is open, or opens a mark you tapped.
  // Returns true when the tap was used here (so it does not turn the page).
  function handleTap(x, y) {
    if (Date.now() - barPress < 500) return true;
    if (card) { collapseCard(); return true; }
    if (bar) { clearSelection(); closeBar(); return true; }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && readerEl.contains(sel.anchorNode)) { clearSelection(); return true; }
    const hit = hitTest(x, y);
    if (hit) { openBar({ mode: 'edit', id: hit.id }); flash(hit.id); return true; }
    return false;
  }
  function hitTest(x, y) {
    for (const [p, pg] of pages) {
      const b = pg.el.getBoundingClientRect();
      if (x < b.left || x > b.right || y < b.top || y > b.bottom) continue;
      const nx = (x - b.left) / b.width, ny = (y - b.top) / b.height;
      const px = 6 / b.width, py = 6 / b.height;
      const list = forPage(p).filter(m => m.kind !== 'note' && m.rects);
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m.rects.some(r => nx >= r[0] - px && nx <= r[0] + r[2] + px && ny >= r[1] - py && ny <= r[1] + r[3] + py)) return m;
      }
    }
    return null;
  }
  const isBusy = () => !!(bar || card || pending);

  // ================= sticky notes on the right edge =================
  const rail = h('<div class="nt-rail"></div>');
  readerEl.appendChild(rail);
  const tabs = new Map(); // note id -> tab element
  let dragId = null;

  function makeTab(n) {
    const c = colorOf(n.color);
    const t = h(`<button class="nt-tab" style="--paper:${c.paper};--ink:${c.ink}" aria-label="Note on page ${n.page}"><span class="nt-tab-in">${ICONS.note}</span></button>`);
    let d = null;
    t.addEventListener('pointerdown', e => {
      e.stopPropagation();
      d = { x: e.clientX, y: e.clientY, moved: false };
      try { t.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      poke && poke();
    });
    t.addEventListener('pointermove', e => {
      if (!d) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved && dx < -14 && Math.abs(dx) > Math.abs(dy)) { d = null; openCard(n.id); return; } // pulled out
      if (!d.moved && Math.abs(dy) > 8) { d.moved = true; dragId = n.id; t.classList.add('drag'); }
      if (d.moved) {
        const el = pageEl(n.page);
        if (!el) return;
        const b = el.getBoundingClientRect();
        n.y = clamp((e.clientY - b.top) / b.height, 0.01, 0.99);
        t.style.top = `${clamp(e.clientY, b.top, b.bottom) - TAB_H / 2}px`;
      }
    });
    const end = e => {
      e.stopPropagation();
      if (!d) return;
      const wasDrag = d.moved;
      d = null;
      dragId = null;
      t.classList.remove('drag');
      if (wasDrag) { if (!n._unsaved) save(n); layout(); } else if (e.type === 'pointerup') openCard(n.id);
    };
    t.addEventListener('pointerup', end);
    t.addEventListener('pointercancel', end);
    t.addEventListener('click', e => e.stopPropagation());
    return t;
  }

  let layoutQueued = false;
  function layout() {
    if (layoutQueued || destroyed) return;
    layoutQueued = true;
    requestAnimationFrame(() => { layoutQueued = false; doLayout(); });
  }
  function doLayout() {
    if (destroyed) return;
    const H = readerEl.clientHeight;
    const items = [];
    for (const n of live()) {
      if (n.kind !== 'note') continue;
      const el = pageEl(n.page);
      let y = null;
      if (el) {
        const b = el.getBoundingClientRect();
        if (b.height > 20) y = b.top + n.y * b.height;
      }
      items.push({ n, y });
    }
    items.sort((a, b) => (a.y ?? 1e9) - (b.y ?? 1e9));
    const seen = new Set();
    let lastY = -1e9;
    for (const { n, y } of items) {
      let t = tabs.get(n.id);
      const show = y !== null && y > 30 && y < H - 30;
      if (!show) { t?.classList.add('away'); continue; }
      seen.add(n.id);
      const fresh = !t;
      if (!t) { t = makeTab(n); tabs.set(n.id, t); rail.appendChild(t); }
      if (n.id === dragId) { lastY = parseFloat(t.style.top) + TAB_H / 2; continue; }
      const yy = Math.max(y, lastY + TAB_H + 6); // keep tabs from covering each other
      lastY = yy;
      t.style.top = `${yy - TAB_H / 2}px`;
      t.classList.toggle('active', card?.id === n.id);
      if (fresh) { t.classList.add('away'); requestAnimationFrame(() => requestAnimationFrame(() => t.classList.remove('away'))); }
      else t.classList.remove('away');
    }
    for (const [id, t] of tabs) {
      if (!seen.has(id) && !live().some(n => n.id === id)) { t.remove(); tabs.delete(id); }
    }
  }

  // ---- the open note ----
  let card = null; // { el, id, isNew, timer }
  function openCard(id, { focus = false, isNew = false } = {}) {
    const n = byId(id);
    if (!n || destroyed) return;
    if (card?.id === id) return;
    collapseCard();
    closeBar();
    poke && poke();
    const c = colorOf(n.color);
    const linked = n.markId ? byId(n.markId) : null;
    const tab = tabs.get(id);
    const H = readerEl.clientHeight;
    const tabY = tab ? tab.getBoundingClientRect().top + TAB_H / 2 : H * 0.35;
    const top = clamp(tabY - 60, 70, Math.max(70, H * 0.4));
    const el = h(`
      <div class="nt-card" role="dialog" aria-label="Note on page ${n.page}" style="--paper:${c.paper};--ink:${c.ink};top:${top}px;transform-origin:100% ${clamp(tabY - top, 0, 400)}px">
        <div class="nt-head">
          <span class="nt-pg">Page ${n.page}</span>
          <div class="nt-colors">${MARK_COLORS.map(x => `<button class="mk-dot ${x.id === n.color ? 'on' : ''}" data-color="${x.id}" style="--fill:${x.paper}" aria-label="${x.name}"></button>`).join('')}</div>
          <button class="nt-btn" data-act="delete" aria-label="Delete note">${ICONS.trash}</button>
          <button class="nt-btn" data-act="close" aria-label="Tuck the note away">${ICONS.chevRight}</button>
        </div>
        ${linked && !linked.deleted ? `<blockquote class="nt-quote">${esc(linked.text || '')}</blockquote>` : ''}
        <textarea class="nt-text" rows="5" placeholder="Write a note…">${esc(n.body || '')}</textarea>
        <div class="nt-foot">${n._unsaved ? 'New note' : `Edited ${fmtRelative(n.updatedAt)}`}</div>
      </div>`);
    readerEl.appendChild(el);
    const ta = $('.nt-text', el);
    // iOS only opens the keyboard when focus happens inside the tap itself
    if (focus) ta.focus({ preventScroll: true });
    requestAnimationFrame(() => el.classList.add('open'));
    tab?.classList.add('active');
    card = { el, id, isNew, timer: null };

    ta.addEventListener('input', () => {
      n.body = ta.value;
      poke && poke();
      clearTimeout(card?.timer);
      if (card) card.timer = setTimeout(() => { if (n.body.trim() || !n._unsaved) save(n); }, 600);
    });
    el.addEventListener('click', e => {
      const dot = e.target.closest('[data-color]');
      if (dot) {
        n.color = dot.dataset.color;
        const cc = colorOf(n.color);
        el.style.setProperty('--paper', cc.paper);
        el.style.setProperty('--ink', cc.ink);
        $$('.mk-dot', el).forEach(d => d.classList.toggle('on', d.dataset.color === n.color));
        tabs.get(n.id)?.remove(); tabs.delete(n.id);
        if (!n._unsaved) save(n);
        layout();
        return;
      }
      const a = e.target.closest('[data-act]')?.dataset.act;
      if (a === 'close') collapseCard();
      if (a === 'delete') deleteNote(n);
    });
    // swipe the note to the right to tuck it away
    let sw = null;
    el.addEventListener('pointerdown', e => {
      e.stopPropagation();
      if (e.target.closest('textarea, button')) return;
      sw = { x: e.clientX, y: e.clientY };
      el.classList.add('dragging');
    });
    el.addEventListener('pointermove', e => {
      if (!sw) return;
      const dx = Math.max(0, e.clientX - sw.x);
      el.style.translate = `${dx}px 0`;
    });
    const swEnd = e => {
      if (!sw) return;
      const dx = e.clientX - sw.x;
      sw = null;
      el.classList.remove('dragging');
      el.style.translate = '';
      if (dx > 70) collapseCard();
    };
    el.addEventListener('pointerup', e => { e.stopPropagation(); swEnd(e); });
    el.addEventListener('pointercancel', swEnd);
  }

  function collapseCard() {
    if (!card) return;
    const { el, id, isNew, timer } = card;
    card = null;
    clearTimeout(timer);
    const n = byId(id);
    const ta = $('.nt-text', el);
    if (n) {
      n.body = ta.value;
      if (!n.body.trim() && n._unsaved && isNew) {
        marks = marks.filter(x => x !== n); // an empty new note is just dropped
      } else if (n._unsaved || ta.value !== ta.defaultValue) {
        save(n);
      }
    }
    ta.blur();
    el.classList.remove('open');
    el.classList.add('closing');
    tabs.get(id)?.classList.remove('active');
    setTimeout(() => el.remove(), 320);
    if (n?.markId) redraw(n.page);
    layout();
  }

  function deleteNote(n) {
    const el = card?.el;
    if (card?.id === n.id) { clearTimeout(card.timer); card = null; }
    if (n._unsaved) marks = marks.filter(x => x !== n);
    else { n.deleted = true; n.body = ''; save(n); }
    if (el) { el.classList.remove('open'); el.classList.add('trash'); setTimeout(() => el.remove(), 380); }
    tabs.get(n.id)?.remove(); tabs.delete(n.id);
    if (n.markId) redraw(n.page);
    layout();
    toast('Note deleted');
  }

  function newNote({ page, y, markId = null }) {
    const n = { id: uid(), bookId: book.id, kind: 'note', page, y, color, body: '', markId, createdAt: Date.now(), _unsaved: true };
    marks.push(n);
    doLayout();
    tabs.get(n.id)?.classList.add('pop');
    openCard(n.id, { focus: true, isNew: true });
    if (markId) redraw(page);
    return n;
  }

  // "Add note" button: a note on the page you are looking at, at the height you are reading.
  function addNote() {
    const p = current();
    const el = pageEl(p);
    let y = 0.3;
    if (el) {
      const b = el.getBoundingClientRect();
      y = clamp((readerEl.clientHeight * 0.38 - b.top) / b.height, 0.04, 0.96);
    }
    return newNote({ page: p, y });
  }

  // ================= list of everything =================
  function openList() {
    collapseCard();
    closeBar();
    let filter = 'all';
    const s = sheet(`
      <h3>Highlights & notes</h3>
      <div class="seg" id="nl-f">
        <button data-f="all" class="on">All</button>
        <button data-f="marks">Marks</button>
        <button data-f="notes">Notes</button>
      </div>
      <div id="nl-list" class="nl-list"></div>
      <button class="btn grow" id="nl-copy" style="width:100%;margin-top:12px">${ICONS.copy} Copy all as text</button>`, { className: 'tall' });
    const listEl = $('#nl-list', s.el);
    const sorted = () => live().filter(m => !m._unsaved).sort((a, b) => a.page - b.page || markTop(a) - markTop(b));
    function render() {
      // under "All", a note tied to a highlight is shown with that highlight
      const items = sorted().filter(m => (filter === 'all'
        ? !(m.kind === 'note' && m.markId && byId(m.markId) && !byId(m.markId).deleted)
        : (filter === 'notes') === (m.kind === 'note')));
      if (!items.length) {
        listEl.innerHTML = `<p class="muted small center" style="padding:24px 8px">${filter === 'notes' ? 'No notes yet. Tap the note button at the top, or select text and choose Note.' : 'Nothing marked yet. Press and hold a word on the page to select text, then pick Highlight, Underline or Strike.'}</p>`;
        return;
      }
      listEl.innerHTML = items.map(m => {
        const c = colorOf(m.color);
        const linked = m.kind === 'note' && m.markId ? byId(m.markId) : null;
        const quote = m.kind === 'note' ? (linked && !linked.deleted ? linked.text : '') : m.text;
        const note = m.kind === 'note' ? m.body : noteOf(m.id)?.body;
        return `
          <button class="nl-row" data-id="${m.id}">
            <span class="nl-bar" style="background:${m.kind === 'note' ? c.paper : c.fill}"></span>
            <span class="grow">
              <span class="tiny muted">Page ${m.page} · ${KIND_LABEL[m.kind]}</span>
              ${quote ? `<span class="nl-text ${m.kind}">${esc(quote)}</span>` : ''}
              ${note ? `<span class="nl-note">${esc(note)}</span>` : ''}
            </span>
          </button>`;
      }).join('');
    }
    render();
    $('#nl-f', s.el).addEventListener('click', e => {
      const f = e.target.closest('[data-f]')?.dataset.f;
      if (!f) return;
      filter = f;
      $$('#nl-f button', s.el).forEach(b => b.classList.toggle('on', b.dataset.f === f));
      render();
    });
    listEl.addEventListener('click', e => {
      const m = byId(e.target.closest('[data-id]')?.dataset.id);
      if (!m) return;
      s.close();
      jumpTo(m);
    });
    $('#nl-copy', s.el).onclick = () => {
      const lines = [`${book.title}: highlights and notes`, ''];
      for (const m of sorted()) {
        if (m.kind === 'note') {
          if (m.markId && noteOf(m.markId) === m) continue;
          lines.push(`p. ${m.page} · Note: ${m.body}`);
        } else {
          lines.push(`p. ${m.page} · ${KIND_LABEL[m.kind]}: “${m.text}”`);
          const n = noteOf(m.id);
          if (n?.body) lines.push(`   Note: ${n.body}`);
        }
      }
      copyText(lines.join('\n'));
    };
  }

  function jumpTo(m) {
    reveal(m.page, markTop(m));
    setTimeout(() => {
      if (m.kind === 'note') { doLayout(); openCard(m.id); } else flash(m.id);
    }, 450);
  }

  const offSync = onSyncData(() => { if (!destroyed) load(); });
  load();

  return {
    attachPage, detachPage, layout, handleTap, isBusy, addNote, openList,
    escape() {
      if (card) { collapseCard(); return true; }
      if (bar) { clearSelection(); closeBar(); return true; }
      return false;
    },
    destroy() {
      collapseCard();
      destroyed = true;
      offSync();
      clearTimeout(selTimer);
      document.removeEventListener('selectionchange', onSelection);
      for (const p of [...pages.keys()]) detachPage(p);
      closeBar(true);
      rail.remove();
    },
  };
}
