// "More" tab: install help, storage, backup and restore.
import { db } from './db.js';
import { $, esc, toast, confirmDialog, pickFile, fmtBytes } from './ui.js';

const blobToDataUrl = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});
const dataUrlToBlob = async url => (await fetch(url)).blob();

const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

export async function renderMore(root) {
  const est = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : false;
  const books = await db.getAllBooks();

  root.innerHTML = `
    <header class="topbar"><div><h1>More</h1><div class="muted small">Grantha · phase 1</div></div></header>

    ${isStandalone() ? '' : `
    <section class="panel">
      <h2>Install on your iPhone</h2>
      <ol class="steps small">
        <li>Open this page in <b>Safari</b>.</li>
        <li>Tap the <b>Share</b> button, then <b>Add to Home Screen</b>.</li>
        <li>Open Grantha from the new icon. It runs full screen and works offline.</li>
      </ol>
      <p class="tiny muted">Books added in Safari and in the home-screen app are stored separately, so add your PDFs after installing.</p>
    </section>`}

    <section class="panel">
      <h2>Storage</h2>
      <div class="kv"><span>Books</span><b>${books.length}</b></div>
      ${est ? `<div class="kv"><span>Used on this device</span><b>${fmtBytes(est.usage)}</b></div>
      <div class="kv"><span>Available to Grantha</span><b>${fmtBytes(est.quota)}</b></div>` : ''}
      <div class="kv"><span>Protected from automatic clean-up</span><b>${persisted ? 'Yes' : 'No'}</b></div>
      ${persisted ? '' : '<button class="btn block" id="persist">Ask to keep my books</button>'}
      <p class="tiny muted">Your PDFs never leave this phone. Nothing is uploaded anywhere.</p>
    </section>

    <section class="panel">
      <h2>Backup</h2>
      <p class="small muted">Saves your library list, covers, progress, statuses and reading history to one file. PDFs are not included (they are large); after restoring, attach each PDF again from the book options.</p>
      <div class="row gap">
        <button class="btn grow" id="export">Export backup</button>
        <button class="btn grow" id="import">Restore backup</button>
      </div>
    </section>

    <section class="panel">
      <h2>How tracking works</h2>
      <ul class="steps small muted">
        <li>Time counts only while a book is open on screen and you have touched or scrolled in the last 5 minutes.</li>
        <li>A page counts as read once it has been on screen for 3 seconds (counted once per session).</li>
        <li>Reaching the last page marks the book as completed.</li>
      </ul>
    </section>

    <section class="panel">
      <h2>Danger zone</h2>
      <button class="btn danger block" id="wipe">Delete all books and history</button>
    </section>
    <p class="tiny muted center">PDF rendering by PDF.js (Apache 2.0).</p>
  `;

  $('#persist', root)?.addEventListener('click', async () => {
    const ok = await navigator.storage.persist();
    toast(ok ? 'Your books are protected' : 'Safari did not allow it yet. Installing to the Home Screen helps.', 3500);
    renderMore(root);
  });

  $('#export', root).onclick = async () => {
    toast('Preparing backup…', 20000);
    const [all, sessions] = await Promise.all([db.getAllBooks(), db.getAllSessions()]);
    const outBooks = [];
    for (const b of all) outBooks.push({ ...b, cover: b.cover ? await blobToDataUrl(b.cover) : null });
    const data = { app: 'grantha', version: 1, exportedAt: new Date().toISOString(), books: outBooks, sessions };
    const name = `grantha-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const file = new File([JSON.stringify(data)], name, { type: 'application/json' });
    toast('Backup ready');
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  };

  $('#import', root).onclick = async () => {
    const [file] = await pickFile('application/json,.json');
    if (!file) return;
    let data;
    try { data = JSON.parse(await file.text()); } catch { toast('That file is not a Grantha backup'); return; }
    if (data?.app !== 'grantha' || !Array.isArray(data.books)) { toast('That file is not a Grantha backup'); return; }
    const existing = new Map((await db.getAllBooks()).map(b => [b.id, b]));
    let nb = 0, upd = 0;
    for (const b of data.books) {
      const cur = existing.get(b.id);
      const cover = b.cover ? await dataUrlToBlob(b.cover) : null;
      if (!cur) { await db.putBook({ ...b, cover }); nb++; }
      else if ((b.lastOpenedAt || 0) > (cur.lastOpenedAt || 0)) { await db.putBook({ ...cur, ...b, cover: cover || cur.cover }); upd++; }
    }
    for (const s of data.sessions || []) await db.putSession(s);
    toast(`Restored: ${nb} new, ${upd} updated, ${(data.sessions || []).length} sessions`, 3500);
    renderMore(root);
  };

  $('#wipe', root).onclick = async () => {
    if (!(await confirmDialog('Delete everything?', 'All books, covers, progress and reading history on this device will be removed. This cannot be undone.', 'Delete all', true))) return;
    await db.clearAll();
    toast('Everything deleted');
    renderMore(root);
  };
}
