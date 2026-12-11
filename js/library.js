// Library: add PDFs, show the shelf of covers, edit a book (title, status, cover).
import { db, sha256Hex, bookIdFromHash } from './db.js';
import { syncStatusLine, isConnected } from './sync.js';
import { openPdf, renderPageToBlob } from './pdf.js';
import {
  $, $$, esc, h, toast, sheet, confirmDialog, pickFile,
  fmtBytes, fmtRelative, fmtDuration, STATUSES, statusLabel, ICONS,
} from './ui.js';

const coverUrls = new Map(); // bookId -> { blob, url }

export function coverUrl(book) {
  if (!book.cover) return null;
  const c = coverUrls.get(book.id);
  if (c && c.blob === book.cover) return c.url;
  if (c) URL.revokeObjectURL(c.url);
  const url = URL.createObjectURL(book.cover);
  coverUrls.set(book.id, { blob: book.cover, url });
  return url;
}

export function progressOf(book) {
  if (!book.pageCount || !book.lastOpenedAt) return 0;
  if (book.status === 'completed') return 1;
  return Math.min(1, (book.currentPage || 1) / book.pageCount);
}

function titleFromFile(name) {
  return name.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled';
}

// ---------- Adding PDFs ----------

// files: PDFs dropped on the window; without them, the file picker opens.
export async function addPdfs(onDone, files = null) {
  files ||= await pickFile('application/pdf,.pdf', true);
  if (!files.length) return;
  const existing = await db.getAllBooks();
  let added = 0;
  for (const file of files) {
    if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) {
      toast(`${file.name} is not a PDF`);
      continue;
    }
    toast(`Adding ${file.name}…`, 60000);
    try {
      const book = await importOne(file, existing);
      if (!book) { toast(`"${titleFromFile(file.name)}" is already in your library`); continue; }
      existing.push(book);
      added++;
    } catch (err) {
      console.error(err);
      toast(`Could not open ${file.name}: ${err.message || err}`, 4000);
    }
  }
  if (added) toast(added === 1 ? 'Added 1 book' : `Added ${added} books`);
  onDone && onDone();
}

// The + button: a sheet with a drop box. Drop PDFs on it, or tap it to choose files.
export function openAddSheet(onDone) {
  const touch = matchMedia('(hover: none)').matches;
  const s = sheet(`
    <h3>Add PDFs</h3>
    <button class="dropbox" id="dz" type="button">
      <span class="dropbox-icon">${ICONS.plus}</span>
      <span class="dropbox-t">${touch ? 'Tap to choose PDFs' : 'Drop PDFs here'}</span>
      <span class="muted small">${touch ? 'from Files, iCloud Drive or Downloads' : 'or click to choose from your computer'}</span>
    </button>
    <p class="muted tiny">You can add several at once. The first page becomes the cover; you can change it later.</p>`);
  const dz = $('#dz', s.el);
  const take = files => { s.close(); addPdfs(onDone, files); };
  dz.onclick = async () => {
    const files = await pickFile('application/pdf,.pdf', true);
    if (files.length) take(files);
  };
  let depth = 0;
  dz.addEventListener('dragenter', e => { e.preventDefault(); depth++; dz.classList.add('over'); });
  dz.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  dz.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; dz.classList.remove('over'); } });
  dz.addEventListener('drop', e => {
    e.preventDefault();
    e.stopPropagation(); // handled here, not by the whole-window drop
    dz.classList.remove('over');
    depth = 0;
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    dz.classList.add('got');
    setTimeout(() => take(files), 250);
  });
}

async function importOne(file, existing) {
  const buf = await file.arrayBuffer();
  const hash = await sha256Hex(buf);
  const id = bookIdFromHash(hash);
  const known = existing.find(b => b.id === id);
  if (known) {
    // Same PDF already known (maybe synced from another device without the file yet).
    if (await db.hasFile(id)) return null;
    await db.putFile(id, new Blob([buf], { type: 'application/pdf' }));
    return known;
  }
  const blob = new Blob([buf], { type: 'application/pdf' });
  const pdf = await openPdf(new Uint8Array(buf.slice(0)));
  let title = titleFromFile(file.name);
  let author = '';
  try {
    const meta = await pdf.getMetadata();
    const t = meta?.info?.Title?.trim();
    // Many PDFs carry junk titles like "Microsoft Word - x.docx"; only use sensible ones.
    if (t && t.length > 2 && !/\.(docx?|pdf|indd|tex)$/i.test(t) && !/^untitled/i.test(t)) title = t;
    author = (meta?.info?.Author || '').trim();
  } catch { /* metadata is optional */ }
  let cover = null;
  try { cover = await renderPageToBlob(pdf, 1, 480); } catch (err) { console.warn('Cover render failed', err); }
  const now = Date.now();
  const book = {
    id,
    hash,
    title,
    author,
    fileName: file.name,
    size: file.size,
    pageCount: pdf.numPages,
    addedAt: now,
    lastOpenedAt: 0,
    currentPage: 1,
    maxPage: 0,
    status: 'plan',
    cover,
    coverRev: cover ? now : 0,
    coverSource: 'page',
    coverPage: 1,
    finishedAt: 0,
    readerMode: null,
  };
  await pdf.destroy();
  await db.addBookWithFile(book, blob);
  return book;
}

// ---------- Library view ----------

const prefs = {
  get filter() { return localStorage.getItem('grantha.filter') || 'all'; },
  set filter(v) { localStorage.setItem('grantha.filter', v); },
  get sort() { return localStorage.getItem('grantha.sort') || 'recent'; },
  set sort(v) { localStorage.setItem('grantha.sort', v); },
};

function sortBooks(books, sort) {
  const by = {
    recent: (a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt),
    added: (a, b) => b.addedAt - a.addedAt,
    title: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }),
    progress: (a, b) => progressOf(b) - progressOf(a),
  }[sort] || (() => 0);
  return [...books].sort(by);
}

export async function renderLibrary(root, nav) {
  const [books, fileIds] = await Promise.all([db.getAllBooks(), db.fileIds()]);
  const local = new Set(fileIds);
  const filter = prefs.filter;
  const sort = prefs.sort;
  const counts = Object.fromEntries(STATUSES.map(s => [s.id, books.filter(b => b.status === s.id).length]));
  const shown = sortBooks(filter === 'all' ? books : books.filter(b => b.status === filter), sort);
  const cont = [...books].filter(b => b.lastOpenedAt && b.status !== 'completed')
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0];

  root.innerHTML = `
    <header class="topbar">
      <div>
        <h1 class="brand">Grantha</h1>
        <div class="muted small">${books.length} ${books.length === 1 ? 'book' : 'books'}${isConnected() ? ` · <span id="sync-line">${esc(syncStatusLine())}</span>` : ''}</div>
      </div>
      <button class="icon-btn accent" id="add-btn" aria-label="Add PDF">${ICONS.plus}</button>
    </header>

    ${cont ? `
    <section class="continue" data-id="${cont.id}">
      <img class="continue-cover" src="${coverUrl(cont) || ''}" alt="">
      <div class="continue-body">
        <div class="eyebrow">Continue reading</div>
        <div class="continue-title">${esc(cont.title)}</div>
        <div class="muted small">Page ${cont.currentPage} of ${cont.pageCount} · ${fmtRelative(cont.lastOpenedAt)}</div>
        <div class="bar"><span style="width:${(progressOf(cont) * 100).toFixed(1)}%"></span></div>
      </div>
    </section>` : ''}

    <div class="chips" role="tablist">
      <button class="chip ${filter === 'all' ? 'on' : ''}" data-filter="all">All <span>${books.length}</span></button>
      ${STATUSES.map(s => `<button class="chip ${filter === s.id ? 'on' : ''}" data-filter="${s.id}">${s.label} <span>${counts[s.id]}</span></button>`).join('')}
    </div>

    <div class="sortrow">
      <label class="muted small">Sort
        <select id="sort">
          <option value="recent" ${sort === 'recent' ? 'selected' : ''}>Last read</option>
          <option value="added" ${sort === 'added' ? 'selected' : ''}>Date added</option>
          <option value="title" ${sort === 'title' ? 'selected' : ''}>Title</option>
          <option value="progress" ${sort === 'progress' ? 'selected' : ''}>Progress</option>
        </select>
      </label>
    </div>

    ${books.length === 0 ? `
      <div class="empty">
        ${ICONS.book}
        <h2>Your shelf is empty</h2>
        <p class="muted">Add a PDF from the Files app, or drag PDFs onto this window on a computer.</p>
        <button class="btn primary" id="empty-add">Add a PDF</button>
      </div>` : shown.length === 0 ? `
      <div class="empty"><p class="muted">No books with this status.</p></div>` : `
      <div class="grid">
        ${shown.map(b => `
          <div class="card" data-id="${b.id}">
            <button class="cover-btn" data-open="${b.id}" aria-label="Read ${esc(b.title)}">
              ${b.cover ? `<img src="${coverUrl(b)}" alt="" loading="lazy">` : `<div class="cover-ph">${esc(b.title)}</div>`}
              ${b.status === 'completed' ? '<span class="badge">Done</span>' : ''}
              ${local.has(b.id) ? '' : `<span class="badge cloud">${b.remotePdf ? 'In cloud' : 'No file'}</span>`}
              <div class="bar thin"><span style="width:${(progressOf(b) * 100).toFixed(1)}%"></span></div>
            </button>
            <div class="card-meta">
              <div class="card-title">${esc(b.title)}</div>
              <button class="dots" data-edit="${b.id}" aria-label="Options for ${esc(b.title)}">${ICONS.more}</button>
            </div>
            <div class="muted tiny">${b.status === 'completed' ? 'Completed' : b.lastOpenedAt ? `p. ${b.currentPage}/${b.pageCount}` : `${b.pageCount} pages`}</div>
          </div>`).join('')}
      </div>`}
  `;

  const refresh = () => renderLibrary(root, nav);
  $('#add-btn', root).onclick = () => openAddSheet(refresh);
  $('#empty-add', root)?.addEventListener('click', () => openAddSheet(refresh));
  $('#sort', root).onchange = e => { prefs.sort = e.target.value; refresh(); };
  $$('[data-filter]', root).forEach(b => b.onclick = () => { prefs.filter = b.dataset.filter; refresh(); });
  $('.continue', root)?.addEventListener('click', () => nav(`#/read/${cont.id}`));

  // Tap a cover to read; long-press or the "..." button for options.
  $$('[data-open]', root).forEach(btn => {
    let timer = null, longPressed = false;
    btn.addEventListener('pointerdown', () => {
      longPressed = false;
      timer = setTimeout(() => { longPressed = true; openBookSheet(btn.dataset.open, refresh, nav); }, 550);
    });
    const cancel = () => clearTimeout(timer);
    btn.addEventListener('pointerup', cancel);
    btn.addEventListener('pointerleave', cancel);
    btn.addEventListener('pointercancel', cancel);
    btn.addEventListener('contextmenu', e => e.preventDefault());
    btn.addEventListener('click', () => { if (!longPressed) nav(`#/read/${btn.dataset.open}`); });
  });
  $$('[data-edit]', root).forEach(btn => btn.onclick = () => openBookSheet(btn.dataset.edit, refresh, nav));

  fillMissingCovers(books.filter(b => !b.cover && local.has(b.id)), refresh);
}

// Any book without a cover gets its first page, as soon as its PDF is on this device.
// coverRev 1 keeps a cover chosen on another device ahead of this default when syncing.
const coverTried = new Set();
let coverBusy = false;
async function fillMissingCovers(books, refresh) {
  const todo = books.filter(b => !coverTried.has(b.id));
  if (!todo.length || coverBusy) return;
  coverBusy = true;
  let made = 0;
  try {
    for (const b of todo) {
      coverTried.add(b.id);
      try {
        const file = await db.getFile(b.id);
        if (!file) continue;
        const pdf = await openPdf(new Uint8Array(await file.arrayBuffer()));
        const cover = await renderPageToBlob(pdf, 1, 480);
        await pdf.destroy();
        const fresh = await db.getBook(b.id);
        if (!fresh || fresh.cover || !cover) continue;
        Object.assign(fresh, { cover, coverRev: 1, coverSource: 'page', coverPage: 1 });
        await db.putBook(fresh);
        made++;
      } catch (err) { console.warn('Default cover failed', b.title, err); }
    }
  } finally { coverBusy = false; }
  if (made && (!location.hash || location.hash.startsWith('#/library'))) refresh();
}

// ---------- Book options sheet ----------

export async function openBookSheet(id, refresh, nav) {
  const book = await db.getBook(id);
  if (!book) return;
  const [sessions, hasFile] = await Promise.all([db.getAllSessions(), db.hasFile(id)]);
  const mine = sessions.filter(s => s.bookId === id);
  const seconds = mine.reduce((a, s) => a + (s.seconds || 0), 0);
  const pagesRead = mine.reduce((a, s) => a + (s.pagesRead || 0), 0);

  const s = sheet(`
    <div class="book-head">
      <img class="book-cover" src="${coverUrl(book) || ''}" alt="">
      <div class="grow">
        <input class="title-input" value="${esc(book.title)}" aria-label="Title" maxlength="200">
        <div class="muted small">${book.pageCount} pages · ${fmtBytes(book.size)}</div>
        <div class="muted small">Page ${book.currentPage} · ${(progressOf(book) * 100).toFixed(0)}% · read ${fmtDuration(seconds)}${pagesRead ? ` · ${pagesRead} pages` : ''}</div>
        <div class="muted small">Added ${fmtRelative(book.addedAt)}${book.lastOpenedAt ? ` · last read ${fmtRelative(book.lastOpenedAt)}` : ''}</div>
      </div>
    </div>
    ${hasFile ? '' : book.remotePdf
      ? '<p class="muted small">This PDF is in your sync storage. It downloads to this device when you open it.</p>'
      : '<p class="warn small">The PDF for this book is not on this device yet. Attach it below, or wait for the device that has it to sync.</p>'}
    <div class="label">Status</div>
    <div class="chips wrap">
      ${STATUSES.map(st => `<button class="chip ${book.status === st.id ? 'on' : ''}" data-status="${st.id}">${st.label}</button>`).join('')}
    </div>
    <div class="list">
      ${hasFile || book.remotePdf ? '<button class="list-item" data-a="read">Read</button>' : ''}
      <button class="list-item" data-a="cover">Change cover</button>
      <button class="list-item" data-a="attach">${hasFile ? 'Replace PDF file' : 'Attach PDF file'}</button>
      <button class="list-item" data-a="reset">Reset reading progress</button>
      <button class="list-item danger" data-a="delete">Delete from library</button>
    </div>`, { onClose: refresh });

  const save = async patch => { Object.assign(book, patch); await db.putBook(book); };

  const titleInput = $('.title-input', s.el);
  titleInput.addEventListener('change', () => save({ title: titleInput.value.trim() || book.title }));

  s.el.addEventListener('click', async e => {
    const st = e.target.closest('[data-status]')?.dataset.status;
    if (st) {
      const patch = { status: st };
      if (st === 'completed' && !book.finishedAt) patch.finishedAt = Date.now();
      if (st !== 'completed') patch.finishedAt = 0;
      await save(patch);
      $$('[data-status]', s.el).forEach(b => b.classList.toggle('on', b.dataset.status === st));
      toast(`Marked as ${statusLabel(st)}`);
      return;
    }
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'read') { s.close(); nav(`#/read/${id}`); }
    if (a === 'cover') { s.close(); openCoverEditor(book, refresh); }
    if (a === 'attach') {
      const [file] = await pickFile('application/pdf,.pdf');
      if (!file) return;
      const buf = await file.arrayBuffer();
      try {
        const pdf = await openPdf(new Uint8Array(buf.slice(0)));
        const n = pdf.numPages;
        await pdf.destroy();
        if (book.pageCount && n !== book.pageCount &&
            !(await confirmDialog('Different page count', `This file has ${n} pages; the book had ${book.pageCount}. Use it anyway?`, 'Use it'))) return;
        await db.putFile(id, new Blob([buf], { type: 'application/pdf' }));
        await save({ pageCount: n, size: file.size, fileName: file.name, currentPage: Math.min(book.currentPage, n) });
        toast('PDF attached');
        s.close();
      } catch (err) { toast(`Could not open that PDF: ${err.message || err}`, 4000); }
    }
    if (a === 'reset') {
      if (await confirmDialog('Reset progress?', 'Moves this book back to page 1. Your reading history and stats stay.', 'Reset')) {
        await save({ currentPage: 1, maxPage: 0, finishedAt: 0, status: book.status === 'completed' ? 'reading' : book.status });
        toast('Progress reset');
        s.close();
      }
    }
    if (a === 'delete') {
      if (await confirmDialog('Delete this book?', `"${book.title}" and its PDF will be removed${isConnected() ? ' from all your synced devices' : ''}. Your reading time stays in Analysis, and your highlights and notes come back if you add the same PDF again. This cannot be undone.`, 'Delete', true)) {
        await db.deleteBook(id);
        toast('Deleted');
        s.close();
      }
    }
  });
}

// ---------- Cover editor ----------

const COVER_W = 600, COVER_H = 900; // 2:3, like a printed book or manga volume

export function openCoverEditor(book, refresh) {
  const s = sheet(`
    <h3>Cover for “${esc(book.title)}”</h3>
    <div class="seg" role="tablist">
      <button class="on" data-tab="photo">From Photos</button>
      <button data-tab="page">From a page</button>
    </div>

    <div class="tab" data-pane="photo">
      <div class="crop-frame" id="crop">
        <div class="crop-empty muted small">Choose an image, then drag to position it</div>
      </div>
      <label class="zoom-row muted small" hidden>Zoom <input type="range" id="crop-zoom" min="1" max="4" step="0.01" value="1"></label>
      <div class="row gap">
        <button class="btn grow" id="pick-img">Choose image</button>
        <button class="btn primary grow" id="save-img" disabled>Use this cover</button>
      </div>
    </div>

    <div class="tab" data-pane="page" hidden>
      <div class="page-preview"><img id="page-img" alt=""></div>
      <div class="row gap center">
        <button class="btn" id="pg-prev" aria-label="Previous page">‹</button>
        <label class="muted small">Page <input type="number" id="pg-num" min="1" max="${book.pageCount}" value="${book.coverPage || 1}" inputmode="numeric"> of ${book.pageCount}</label>
        <button class="btn" id="pg-next" aria-label="Next page">›</button>
      </div>
      <button class="btn primary block" id="save-page">Use this page</button>
    </div>`, {
    className: 'tall',
    onClose: () => { pdfP.then(p => p && p.destroy()).catch(() => {}); refresh && refresh(); },
  });

  // Tabs
  $$('[data-tab]', s.el).forEach(b => b.onclick = () => {
    $$('[data-tab]', s.el).forEach(x => x.classList.toggle('on', x === b));
    $$('[data-pane]', s.el).forEach(p => p.hidden = p.dataset.pane !== b.dataset.tab);
    if (b.dataset.tab === 'page') showPage();
  });

  // ---- From a page of the PDF ----
  let pdfP = Promise.resolve(null);
  let pdfLoaded = false;
  const loadPdf = () => {
    if (!pdfLoaded) {
      pdfLoaded = true;
      pdfP = db.getFile(book.id).then(async blob => blob ? openPdf(new Uint8Array(await blob.arrayBuffer())) : null);
    }
    return pdfP;
  };
  const numEl = $('#pg-num', s.el);
  const imgEl = $('#page-img', s.el);
  let pageBlob = null;
  let renderSeq = 0;
  async function showPage() {
    const pdf = await loadPdf();
    if (!pdf) { toast('The PDF file is missing'); return; }
    const n = Math.max(1, Math.min(book.pageCount, parseInt(numEl.value, 10) || 1));
    numEl.value = n;
    const seq = ++renderSeq;
    const blob = await renderPageToBlob(pdf, n, 600);
    if (seq !== renderSeq) return;
    pageBlob = blob;
    if (imgEl.src) URL.revokeObjectURL(imgEl.src);
    imgEl.src = URL.createObjectURL(blob);
  }
  numEl.onchange = showPage;
  $('#pg-prev', s.el).onclick = () => { numEl.value = (+numEl.value || 1) - 1; showPage(); };
  $('#pg-next', s.el).onclick = () => { numEl.value = (+numEl.value || 1) + 1; showPage(); };
  $('#save-page', s.el).onclick = async () => {
    if (!pageBlob) return;
    book.cover = pageBlob;
    book.coverRev = Date.now();
    book.coverSource = 'page';
    book.coverPage = +numEl.value;
    await db.putBook(book);
    toast('Cover updated');
    s.close();
  };

  // ---- From Photos, with a drag-to-position, pinch/slider-to-zoom crop ----
  const frame = $('#crop', s.el);
  const zoomEl = $('#crop-zoom', s.el);
  const saveBtn = $('#save-img', s.el);
  let img = null, z = 1, x = 0, y = 0;

  const dims = () => {
    const W = frame.clientWidth, H = frame.clientHeight;
    const s0 = Math.max(W / img.naturalWidth, H / img.naturalHeight);
    return { W, H, dw: img.naturalWidth * s0 * z, dh: img.naturalHeight * s0 * z };
  };
  const clamp = () => {
    const { W, H, dw, dh } = dims();
    x = Math.min(0, Math.max(W - dw, x));
    y = Math.min(0, Math.max(H - dh, y));
  };
  const draw = () => {
    if (!img) return;
    clamp();
    const { dw, dh } = dims();
    Object.assign(img.style, { width: `${dw}px`, height: `${dh}px`, transform: `translate(${x}px, ${y}px)` });
  };

  $('#pick-img', s.el).onclick = async () => {
    const [file] = await pickFile('image/*');
    if (!file) return;
    const el = new Image();
    el.className = 'crop-img';
    el.draggable = false;
    el.onload = () => {
      frame.innerHTML = '';
      frame.appendChild(el);
      img = el; z = 1; zoomEl.value = 1;
      const { W, H, dw, dh } = dims();
      x = (W - dw) / 2; y = (H - dh) / 2;
      draw();
      zoomEl.parentElement.hidden = false;
      saveBtn.disabled = false;
    };
    el.onerror = () => toast('Could not read that image');
    el.src = URL.createObjectURL(file);
  };

  const zoomAround = (newZ, cx, cy) => {
    const old = dims();
    z = Math.max(1, Math.min(4, newZ));
    const nw = dims();
    // keep the point under (cx, cy) fixed while zooming
    x = cx - (cx - x) * (nw.dw / old.dw);
    y = cy - (cy - y) * (nw.dh / old.dh);
    zoomEl.value = z;
    draw();
  };
  zoomEl.oninput = () => { if (img) zoomAround(+zoomEl.value, frame.clientWidth / 2, frame.clientHeight / 2); };

  const pointers = new Map();
  let pinchStart = null;
  frame.addEventListener('pointerdown', e => {
    if (!img) return;
    frame.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchStart = { d: Math.hypot(a.x - b.x, a.y - b.y), z };
    }
  });
  frame.addEventListener('pointermove', e => {
    if (!img || !pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && pinchStart) {
      const [a, b] = [...pointers.values()];
      const r = frame.getBoundingClientRect();
      zoomAround(pinchStart.z * Math.hypot(a.x - b.x, a.y - b.y) / pinchStart.d,
        (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
    } else if (pointers.size === 1) {
      x += e.clientX - prev.x;
      y += e.clientY - prev.y;
      draw();
    }
  });
  const up = e => { pointers.delete(e.pointerId); if (pointers.size < 2) pinchStart = null; };
  frame.addEventListener('pointerup', up);
  frame.addEventListener('pointercancel', up);

  saveBtn.onclick = async () => {
    if (!img) return;
    const { W, dw, dh } = dims();
    const k = COVER_W / W;
    const c = document.createElement('canvas');
    c.width = COVER_W; c.height = COVER_H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, COVER_W, COVER_H);
    ctx.drawImage(img, x * k, y * k, dw * k, dh * k);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.88));
    book.cover = blob;
    book.coverRev = Date.now();
    book.coverSource = 'custom';
    await db.putBook(book);
    URL.revokeObjectURL(img.src);
    toast('Cover updated');
    s.close();
  };
}
