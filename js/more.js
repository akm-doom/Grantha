// "More" tab: install help, storage, backup and restore.
import { db } from './db.js';
import { $, $$, esc, toast, confirmDialog, pickFile, fmtBytes, fmtRelative } from './ui.js';
import { getDevice, setDevice, DEVICE_TYPES } from './device.js';
import {
  isConnected, syncCfg, testConnection, syncNow, syncStatus, syncStatusLine,
  makeSetupCode, readSetupCode, knownDevices,
} from './sync.js';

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
    <header class="topbar"><div><h1>More</h1><div class="muted small">Grantha · phase 2</div></div></header>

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

    ${syncPanel()}

    <section class="panel">
      <h2>This device</h2>
      <p class="tiny muted">Your reading on this device is labelled with this name and type in Analysis.</p>
      <label class="field"><span>Name</span><input id="dev-name" value="${esc(getDevice().name)}" maxlength="40"></label>
      <label class="field"><span>Type</span>
        <select id="dev-type">${DEVICE_TYPES.map(t => `<option ${t === getDevice().type ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
      </label>
    </section>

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

  bindSync(root);
  $('#dev-name', root).onchange = e => { setDevice({ name: e.target.value.trim() || getDevice().type }); toast('Device name saved'); };
  $('#dev-type', root).onchange = e => { setDevice({ type: e.target.value }); toast('Device type saved'); };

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
    if (!(await confirmDialog('Delete everything?', 'All books, covers, progress and reading history on this device will be removed. This cannot be undone. If sync is on, everything comes back from your other devices at the next sync.', 'Delete all', true))) return;
    await db.clearAll();
    localStorage.removeItem('grantha.syncMeta'); // so the next sync fetches everything again
    toast('Everything deleted');
    renderMore(root);
  };
}

// ---------------- sync panel ----------------

function syncPanel() {
  if (!isConnected()) {
    return `
    <section class="panel" id="sync-panel">
      <h2>Sync your devices</h2>
      <p class="small muted">Read on your iPhone and Mac with one library: progress, covers, PDFs and reading time are kept in a private GitHub repository that only you can see. Analysis then shows your total across devices.</p>
      <details class="setup">
        <summary>First time: set up (about 3 minutes)</summary>
        <ol class="steps small">
          <li>On github.com, create a new repository named <b>grantha-data</b> and set it to <b>Private</b>.</li>
          <li>Go to <b>Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token</b>.</li>
          <li>Repository access: <b>Only select repositories → grantha-data</b>. Permissions: <b>Contents → Read and write</b>. Pick a long expiry.</li>
          <li>Copy the token and paste it below with the repository name.</li>
        </ol>
      </details>
      <label class="field"><span>Repository</span><input id="s-repo" placeholder="your-name/grantha-data" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <label class="field"><span>Token</span><input id="s-token" type="password" placeholder="github_pat_…" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <button class="btn primary block" id="s-connect">Connect</button>
      <div class="or tiny muted">or, if another device is already connected</div>
      <label class="field"><span>Setup code</span><input id="s-code" placeholder="GRANTHA1:…" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <button class="btn block" id="s-code-btn">Connect with setup code</button>
      <p class="tiny muted">The token is saved only on this device and is sent only to GitHub.</p>
    </section>`;
  }
  const cfg = syncCfg.get();
  const st = syncStatus();
  const devs = Object.values(knownDevices());
  return `
    <section class="panel" id="sync-panel">
      <h2>Sync</h2>
      <div class="kv"><span>Repository</span><b>${esc(cfg.repo)}</b></div>
      <div class="kv"><span>Status</span><b id="s-status">${esc(syncStatusLine())}</b></div>
      ${st.state === 'error' ? `<p class="warn small">${esc(st.message)}</p>` : ''}
      ${devs.length ? `<div class="kv"><span>Devices</span><b>${devs.map(d => esc(d.name)).join(', ')}</b></div>` : ''}
      <button class="btn primary block" id="s-now">Sync now</button>
      <button class="btn block" id="s-copy">Copy setup code for another device</button>
      <p class="tiny muted">On your other device open Grantha → More → paste the code. With the same Apple ID, copying on the Mac lets you paste on the iPhone. The code contains your token: only paste it on your own devices.</p>
      <button class="btn danger block" id="s-off">Stop syncing on this device</button>
    </section>`;
}

function bindSync(root) {
  const rerender = () => renderMore(root);
  const connect = async cfg => {
    const btns = $$('#sync-panel button', root);
    btns.forEach(b => { b.disabled = true; });
    try {
      toast('Checking the repository…', 15000);
      const ok = await testConnection(cfg.repo, cfg.token);
      syncCfg.set(ok);
      toast('Connected. Syncing…', 15000);
      rerender();
      await syncNow();
      toast('Sync complete');
    } catch (err) {
      toast(err.message || String(err), 6000);
    } finally {
      btns.forEach(b => { b.disabled = false; });
      rerender();
    }
  };
  $('#s-connect', root)?.addEventListener('click', () => {
    const repo = $('#s-repo', root).value, token = $('#s-token', root).value;
    if (!repo || !token) { toast('Enter the repository and the token'); return; }
    connect({ repo, token });
  });
  $('#s-code-btn', root)?.addEventListener('click', () => {
    try { connect(readSetupCode($('#s-code', root).value)); } catch (err) { toast(err.message, 4000); }
  });
  $('#s-now', root)?.addEventListener('click', async () => {
    try { await syncNow(); toast('Sync complete'); } catch (err) { toast(err.message || String(err), 6000); }
    rerender();
  });
  $('#s-copy', root)?.addEventListener('click', async () => {
    const code = makeSetupCode();
    try { await navigator.clipboard.writeText(code); toast('Setup code copied'); } catch { prompt('Copy this setup code:', code); }
  });
  $('#s-off', root)?.addEventListener('click', async () => {
    if (!(await confirmDialog('Stop syncing?', 'This device keeps its books and history but stops sending and receiving changes. Your data in GitHub stays.', 'Stop syncing'))) return;
    syncCfg.clear();
    rerender();
  });
}
