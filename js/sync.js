// Sync between your devices through a private GitHub repository you own.
//
// What is stored in the repo:
//   library.json             books (title, status, progress, ...) + deleted-book list
//   covers/<bookId>.jpg      cover images
//   pdfs/<bookId>.pdf        the PDF files
//   sessions/<deviceId>.json every reading session from one device
//   marks/<bookId>.json      highlights and sticky notes of one book
//
// Each device writes only its own sessions file, so reading time from different
// devices never overwrites each other; the analysis adds them all up.
// For book details the most recent edit wins; the furthest page reached is kept.
// Highlights and notes are merged one by one (newest edit of each wins), so marks
// made on two devices while offline all survive.
import { db, tombstones, onLocalChange, marksDirty } from './db.js';
import { getDevice } from './device.js';

const CFG_KEY = 'grantha.sync';
const META_KEY = 'grantha.syncMeta';
// Testing hook: localStorage 'grantha.syncApi' can point at a local fake GitHub API.
const API = localStorage.getItem('grantha.syncApi') || 'https://api.github.com';
const MAX_PDF_BYTES = 95 * 1024 * 1024; // GitHub refuses single files over 100 MB

// ---------- settings ----------
export const syncCfg = {
  get() { try { return JSON.parse(localStorage.getItem(CFG_KEY)); } catch { return null; } },
  set(v) { localStorage.setItem(CFG_KEY, JSON.stringify(v)); },
  clear() { localStorage.removeItem(CFG_KEY); localStorage.removeItem(META_KEY); },
};
export const isConnected = () => !!syncCfg.get()?.token;
const meta = {
  get() { try { return JSON.parse(localStorage.getItem(META_KEY)) || {}; } catch { return {}; } },
  set(v) { localStorage.setItem(META_KEY, JSON.stringify(v)); },
};

// ---------- status ----------
let status = { state: 'idle', at: meta.get().lastSync || 0, message: '' };
const statusListeners = new Set();
const dataListeners = new Set();
export const onSyncStatus = fn => statusListeners.add(fn);
export const onSyncData = fn => { dataListeners.add(fn); return () => dataListeners.delete(fn); }; // remote data arrived
const setStatus = s => { status = { ...status, ...s }; statusListeners.forEach(fn => fn(status)); };
export const syncStatus = () => status;
export function syncStatusLine() {
  if (!isConnected()) return 'Not syncing';
  if (status.state === 'syncing') return status.message || 'Syncing…';
  if (status.state === 'error') return 'Sync failed';
  if (!status.at) return 'Not synced yet';
  const min = Math.floor((Date.now() - status.at) / 60000);
  return min < 1 ? 'Synced just now' : min < 60 ? `Synced ${min} min ago` : `Synced ${new Date(status.at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}`;
}

// ---------- GitHub API ----------
async function gh(path, { method = 'GET', body, accept = 'application/vnd.github+json', cfg = syncCfg.get() } = {}) {
  const url = path.startsWith('http') ? path : `${API}/repos/${cfg.repo}/${path}`;
  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch { /* ignore */ }
    const err = new Error(`GitHub: ${msg} (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res;
}
const enc = p => p.split('/').map(encodeURIComponent).join('/');

async function listDir(dir) {
  const res = await gh(`contents/${enc(dir)}`);
  if (!res) return {};
  const items = await res.json();
  return Object.fromEntries((Array.isArray(items) ? items : []).map(i => [i.name, { sha: i.sha, size: i.size }]));
}
async function getRawBlob(path) {
  const res = await gh(`contents/${enc(path)}`, { accept: 'application/vnd.github.raw' });
  return res ? res.blob() : null;
}
async function getJsonWithSha(path) {
  const res = await gh(`contents/${enc(path)}`);
  if (!res) return null;
  const info = await res.json();
  let text;
  if (info.encoding === 'base64' && info.content) {
    const bin = atob(info.content.replace(/\n/g, ''));
    text = new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
  } else {
    text = await (await getRawBlob(path)).text();
  }
  return { data: JSON.parse(text), sha: info.sha };
}
const blobToBase64 = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] || '');
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});
async function putFile(path, blob, sha, message) {
  const content = await blobToBase64(blob);
  const res = await gh(`contents/${enc(path)}`, {
    method: 'PUT',
    body: { message, content, ...(sha ? { sha } : {}) },
  });
  return (await res.json()).content?.sha;
}
async function deleteFile(path, sha, message) {
  await gh(`contents/${enc(path)}`, { method: 'DELETE', body: { message, sha } });
}
const jsonBlob = obj => new Blob([JSON.stringify(obj)], { type: 'application/json' });

// ---------- connecting ----------
export async function testConnection(repo, token) {
  repo = repo.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Repository should look like your-name/grantha-data');
  const cfg = { repo, token: token.trim() };
  const res = await gh(`${API}/repos/${repo}`, { cfg });
  if (!res) throw new Error('Repository not found, or the token cannot see it');
  const info = await res.json();
  if (!info.private) throw new Error('That repository is public. Make it private first: your books and history would be visible to anyone.');
  if (info.permissions && !info.permissions.push) throw new Error('The token can read but not write. Give it "Contents: Read and write".');
  return cfg;
}

// A setup code lets you copy the connection to another device you own.
export const makeSetupCode = () => `GRANTHA1:${btoa(JSON.stringify(syncCfg.get()))}`;
export function readSetupCode(code) {
  const m = String(code).trim().match(/^GRANTHA1:([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error('That is not a Grantha setup code');
  const cfg = JSON.parse(atob(m[1]));
  if (!cfg.repo || !cfg.token) throw new Error('That setup code is incomplete');
  return cfg;
}

// ---------- the sync itself ----------
const BOOK_FIELDS = ['id', 'hash', 'title', 'author', 'fileName', 'size', 'pageCount', 'addedAt', 'lastOpenedAt',
  'currentPage', 'maxPage', 'status', 'coverSource', 'coverPage', 'coverRev', 'finishedAt', 'readerMode', 'updatedAt'];
const pick = b => Object.fromEntries(BOOK_FIELDS.filter(k => b[k] !== undefined).map(k => [k, b[k]]));

let running = null;
let again = false;

// opts.quick: skip PDF uploads (used right before opening a book).
export function syncNow(opts = {}) {
  if (!isConnected()) return Promise.resolve();
  if (running) { if (!opts.quick) again = true; return running; }
  running = doSync(opts)
    .catch(err => {
      console.error(err);
      setStatus({ state: 'error', message: err.message });
      throw err;
    })
    .finally(() => {
      running = null;
      if (again) { again = false; setTimeout(() => syncNow().catch(() => {}), 500); }
    });
  return running;
}

async function doSync({ quick = false } = {}) {
  setStatus({ state: 'syncing', message: 'Syncing…' });
  const m = meta.get();
  m.sessionShas ||= {};
  let gotRemote = false;

  // ---- 1. books, covers, PDFs ----
  for (let attempt = 0; attempt < 3; attempt++) {
    const remote = await getJsonWithSha('library.json');
    const lib = remote?.data || { version: 1, books: {}, deleted: {} };
    lib.books ||= {}; lib.deleted ||= {};
    let dirty = !remote;
    const [coversDir, pdfsDir] = await Promise.all([listDir('covers'), listDir('pdfs')]);

    // deletions (a deleted book stays deleted unless it was changed again later)
    const tomb = tombstones.merge(lib.deleted);
    let books = await db.getAllBooks();
    for (const [id, ts] of Object.entries(tomb)) {
      const L = books.find(b => b.id === id);
      const R = lib.books[id];
      if ((L && (L.updatedAt || 0) > ts) || (R && (R.updatedAt || 0) > ts)) {
        tombstones.remove(id); delete lib.deleted[id]; dirty = true;
        continue;
      }
      if (lib.deleted[id] !== ts) { lib.deleted[id] = ts; dirty = true; }
      if (L) { await db.deleteBook(id, { fromSync: true }); gotRemote = true; }
      if (R) { delete lib.books[id]; dirty = true; }
      if (coversDir[`${id}.jpg`]) await deleteFile(`covers/${id}.jpg`, coversDir[`${id}.jpg`].sha, 'Remove cover');
      if (pdfsDir[`${id}.pdf`]) await deleteFile(`pdfs/${id}.pdf`, pdfsDir[`${id}.pdf`].sha, 'Remove PDF');
    }
    books = await db.getAllBooks();
    const localFiles = new Set(await db.fileIds());

    const ids = new Set([...books.map(b => b.id), ...Object.keys(lib.books)]);
    for (const id of ids) {
      if (lib.deleted[id]) continue;
      let L = books.find(b => b.id === id);
      let R = lib.books[id];
      const maxPage = Math.max(L?.maxPage || 0, R?.maxPage || 0);
      let localDirty = false;

      if (L && (!R || (L.updatedAt || 0) > (R.updatedAt || 0))) {
        R = lib.books[id] = { ...pick(L), maxPage, pdf: R?.pdf || false, coverRev: R?.coverRev || 0 };
        dirty = true;
      } else if (R && (!L || (R.updatedAt || 0) > (L.updatedAt || 0))) {
        L = { ...(L || {}), ...pick(R), maxPage, cover: L?.cover || null, coverRev: L?.coverRev || 0 };
        localDirty = true; gotRemote = true;
      }
      if (R.maxPage !== maxPage) { R.maxPage = maxPage; dirty = true; }
      if (L.maxPage !== maxPage) { L.maxPage = maxPage; localDirty = true; }

      // cover: newest version wins
      const remoteCover = coversDir[`${id}.jpg`];
      if (L.cover && (!remoteCover || (L.coverRev || 0) > (R.coverRev || 0))) {
        setStatus({ message: `Uploading cover: ${L.title}` });
        await putFile(`covers/${id}.jpg`, L.cover, remoteCover?.sha, `Cover: ${L.title}`);
        R.coverRev = L.coverRev || Date.now(); dirty = true;
      } else if (remoteCover && (!L.cover || (R.coverRev || 0) > (L.coverRev || 0))) {
        setStatus({ message: `Downloading cover: ${R.title}` });
        const blob = await getRawBlob(`covers/${id}.jpg`);
        if (blob) { L.cover = new Blob([blob], { type: 'image/jpeg' }); L.coverRev = R.coverRev || Date.now(); localDirty = true; gotRemote = true; }
      }

      // PDF: upload once from whichever device has it; others download when opened
      const remotePdf = !!pdfsDir[`${id}.pdf`];
      if (!remotePdf && localFiles.has(id) && !quick) {
        const blob = await db.getFile(id);
        if (blob && blob.size <= MAX_PDF_BYTES) {
          setStatus({ message: `Uploading PDF: ${L.title}` });
          await putFile(`pdfs/${id}.pdf`, blob, null, `PDF: ${L.title}`);
          R.pdf = true; dirty = true;
        } else if (blob) {
          console.warn(`${L.title} is larger than 95 MB; GitHub cannot store it, so it stays on this device only.`);
        }
      }
      if (remotePdf && !R.pdf) { R.pdf = true; dirty = true; }
      if (L.remotePdf !== !!R.pdf) { L.remotePdf = !!R.pdf; localDirty = true; }

      if (localDirty) await db.putBookRaw(L);
    }

    if (!dirty) break;
    try {
      await putFile('library.json', jsonBlob(lib), remote?.sha, `Library from ${getDevice().name}`);
      break;
    } catch (err) {
      if ((err.status === 409 || err.status === 422) && attempt < 2) continue; // another device wrote first: merge again
      throw err;
    }
  }

  // ---- 2. reading sessions ----
  const dev = getDevice();
  const sessDir = await listDir('sessions');
  const myFile = `${dev.id}.json`;
  // If this device's own history in the cloud is newer than what we last sent
  // (e.g. after "Delete everything" or reconnecting), take it back first.
  if (sessDir[myFile] && m.sessionShas[myFile] !== sessDir[myFile].sha) {
    const blob = await getRawBlob(`sessions/${myFile}`);
    if (blob) await db.putSessionsRaw(JSON.parse(await blob.text()).sessions || []);
    m.mySig = null;
  }
  const all = await db.getAllSessions();
  const mine = all.filter(s => s.deviceId === dev.id);
  const sig = `${mine.length}:${mine.reduce((a, s) => a + (s.seconds || 0), 0)}:${Math.max(0, ...mine.map(s => s.end || 0))}:${dev.name}:${dev.type}`;
  if (sig !== m.mySig || !sessDir[myFile]) {
    setStatus({ message: 'Sending reading history…' });
    const sha = await putFile(`sessions/${myFile}`, jsonBlob({ device: dev, updatedAt: Date.now(), sessions: mine }), sessDir[myFile]?.sha, `Sessions from ${dev.name}`);
    m.mySig = sig;
    m.sessionShas[myFile] = sha;
  }
  m.devices ||= {};
  m.devices[dev.id] = dev;
  for (const [name, info] of Object.entries(sessDir)) {
    if (name === myFile || m.sessionShas[name] === info.sha) continue;
    setStatus({ message: 'Fetching reading history…' });
    const blob = await getRawBlob(`sessions/${name}`);
    if (!blob) continue;
    const data = JSON.parse(await blob.text());
    const theirs = data.sessions || [];
    const devId = data.device?.id || name.replace(/\.json$/, '');
    const keepIds = new Set(theirs.map(s => s.id));
    const stale = all.filter(s => s.deviceId === devId && !keepIds.has(s.id)).map(s => s.id);
    if (stale.length) await db.deleteSessionsRaw(stale);
    await db.putSessionsRaw(theirs);
    if (data.device) m.devices[devId] = data.device;
    m.sessionShas[name] = info.sha;
    gotRemote = true;
  }

  // ---- 3. highlights and sticky notes (one file per book, merged mark by mark) ----
  m.markShas ||= {};
  const markDir = await listDir('marks');
  const mergeMarks = async (bookId, remoteList) => {
    const local = new Map((await db.getMarks(bookId)).map(x => [x.id, x]));
    const take = remoteList.filter(r => { const l = local.get(r.id); return !l || (r.updatedAt || 0) > (l.updatedAt || 0); });
    if (take.length) { await db.putMarksRaw(take); gotRemote = true; }
    const rmap = new Map(remoteList.map(r => [r.id, r]));
    // true if this device has something the cloud copy lacks
    return [...local.values()].some(l => { const r = rmap.get(l.id); return !r || (l.updatedAt || 0) > (r.updatedAt || 0); });
  };
  for (const [name, info] of Object.entries(markDir)) {
    if (m.markShas[name] === info.sha) continue;
    setStatus({ message: 'Fetching notes…' });
    const blob = await getRawBlob(`marks/${name}`);
    if (!blob) continue;
    const bookId = name.replace(/\.json$/, '');
    if (await mergeMarks(bookId, JSON.parse(await blob.text()).marks || [])) marksDirty.add(bookId);
    m.markShas[name] = info.sha;
  }
  for (const [bookId, ts] of Object.entries(marksDirty.all())) {
    const name = `${bookId}.json`;
    for (let attempt = 0; attempt < 3; attempt++) {
      let sha = markDir[name]?.sha;
      if (attempt > 0) {
        const cur = await getJsonWithSha(`marks/${name}`);
        sha = cur?.sha;
        if (cur) await mergeMarks(bookId, cur.data.marks || []);
      }
      const list = await db.getMarks(bookId);
      try {
        setStatus({ message: 'Sending notes…' });
        const newSha = await putFile(`marks/${name}`, jsonBlob({ bookId, updatedAt: Date.now(), marks: list }), sha, `Notes from ${dev.name}`);
        m.markShas[name] = newSha;
        markDir[name] = { sha: newSha };
        marksDirty.done(bookId, ts);
        break;
      } catch (err) {
        if ((err.status === 409 || err.status === 422) && attempt < 2) continue; // another device wrote first
        throw err;
      }
    }
  }

  m.lastSync = Date.now();
  meta.set(m);
  setStatus({ state: 'ok', at: m.lastSync, message: '' });
  if (gotRemote) dataListeners.forEach(fn => fn());
}

export const knownDevices = () => meta.get().devices || {};

// Downloads one book's PDF from sync storage (used when you open it).
export async function downloadPdf(id, onProgress) {
  onProgress && onProgress('Downloading PDF…');
  const blob = await getRawBlob(`pdfs/${id}.pdf`);
  if (!blob) return null;
  const pdf = new Blob([blob], { type: 'application/pdf' });
  await db.putFile(id, pdf);
  return pdf;
}

// ---------- automatic sync ----------
let debounce = null;
export function startAutoSync() {
  const soon = (ms = 20000) => {
    if (!isConnected()) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => syncNow().catch(() => {}), ms);
  };
  onLocalChange(() => soon());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - (status.at || 0) > 60000) soon(500);
    if (document.visibilityState === 'hidden') soon(0);
  });
  setInterval(() => { if (document.visibilityState === 'visible') soon(0); }, 5 * 60 * 1000);
  soon(300);
}
