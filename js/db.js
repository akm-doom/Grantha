// Grantha storage: everything lives on the device in IndexedDB.
// Stores:
//   books    - one record per book (metadata, progress, cover image)
//   files    - the PDF itself, kept apart so the library loads fast
//   sessions - one record per reading session (used for the analysis page)
//   marks    - highlights, underlines, strike-throughs and sticky notes
//
// Book ids are derived from the PDF's content (SHA-256), so the same PDF gets the
// same id on every device. That is what lets sync join up progress and stats.

const DB_NAME = 'grantha';
const DB_VERSION = 2;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('sessions')) {
        const s = db.createObjectStore('sessions', { keyPath: 'id' });
        s.createIndex('bookId', 'bookId');
        s.createIndex('start', 'start');
      }
      if (!db.objectStoreNames.contains('marks')) {
        const m = db.createObjectStore('marks', { keyPath: 'id' });
        m.createIndex('bookId', 'bookId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(storeNames, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    let result;
    Promise.resolve(fn(t)).then(r => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  }));
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

export async function sha256Hex(data) {
  const buf = data instanceof Blob ? await data.arrayBuffer() : data;
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export const bookIdFromHash = hash => `b${hash.slice(0, 24)}`;

// Deleted books are remembered (id -> time) so a deletion also reaches other devices.
const TOMB_KEY = 'grantha.tombstones';
export const tombstones = {
  all() { try { return JSON.parse(localStorage.getItem(TOMB_KEY)) || {}; } catch { return {}; } },
  add(id, ts = Date.now()) { const t = this.all(); t[id] = Math.max(t[id] || 0, ts); localStorage.setItem(TOMB_KEY, JSON.stringify(t)); },
  remove(id) { const t = this.all(); delete t[id]; localStorage.setItem(TOMB_KEY, JSON.stringify(t)); },
  merge(other) { const t = this.all(); for (const [k, v] of Object.entries(other || {})) t[k] = Math.max(t[k] || 0, v); localStorage.setItem(TOMB_KEY, JSON.stringify(t)); return t; },
};

// Books whose marks changed here since they were last sent (bookId -> change time).
const MARKS_DIRTY_KEY = 'grantha.marksDirty';
export const marksDirty = {
  all() { try { return JSON.parse(localStorage.getItem(MARKS_DIRTY_KEY)) || {}; } catch { return {}; } },
  add(bookId) { const d = this.all(); d[bookId] = Date.now(); localStorage.setItem(MARKS_DIRTY_KEY, JSON.stringify(d)); },
  // Only clears if nothing changed again since `ts` (a change during a sync stays queued).
  done(bookId, ts) { const d = this.all(); if (d[bookId] && d[bookId] <= ts) { delete d[bookId]; localStorage.setItem(MARKS_DIRTY_KEY, JSON.stringify(d)); } },
};

// Listeners get told when data changes, so sync knows there is something to send.
const listeners = new Set();
export const onLocalChange = fn => listeners.add(fn);
const changed = () => listeners.forEach(fn => { try { fn(); } catch { /* ignore */ } });

export const db = {
  getAllBooks: () => tx(['books'], 'readonly', t => reqP(t.objectStore('books').getAll())),
  getBook: id => tx(['books'], 'readonly', t => reqP(t.objectStore('books').get(id))),
  // A change made on this device: stamps updatedAt (newest edit wins when syncing).
  putBook: book => {
    book.updatedAt = Date.now();
    return tx(['books'], 'readwrite', t => reqP(t.objectStore('books').put(book))).then(r => { changed(); return r; });
  },
  // Writes a record exactly as given (used when applying data from sync).
  putBookRaw: book => tx(['books'], 'readwrite', t => reqP(t.objectStore('books').put(book))),

  getFile: id => tx(['files'], 'readonly', t => reqP(t.objectStore('files').get(id)))
    .then(r => (r ? r.blob : null)),
  putFile: (id, blob) => tx(['files'], 'readwrite', t => reqP(t.objectStore('files').put({ id, blob }))),
  hasFile: id => tx(['files'], 'readonly', t => reqP(t.objectStore('files').getKey(id)))
    .then(k => k !== undefined),
  fileIds: () => tx(['files'], 'readonly', t => reqP(t.objectStore('files').getAllKeys())),

  addBookWithFile: (book, blob) => {
    book.updatedAt = Date.now();
    tombstones.remove(book.id);
    return tx(['books', 'files'], 'readwrite', t => {
      t.objectStore('books').put(book);
      t.objectStore('files').put({ id: book.id, blob });
    }).then(changed);
  },

  // Removes the book and its PDF. Reading sessions are kept, so your total
  // reading time does not drop when you clear a finished book.
  // fromSync: the deletion came from another device, so don't record it again.
  deleteBook: (id, { fromSync = false } = {}) => {
    if (!fromSync) tombstones.add(id);
    return tx(['books', 'files'], 'readwrite', t => {
      t.objectStore('books').delete(id);
      t.objectStore('files').delete(id);
    }).then(() => { if (!fromSync) changed(); });
  },

  // Re-key a book (old random id -> content-based id), moving its file and sessions.
  moveBook: (oldId, book) => tx(['books', 'files', 'sessions'], 'readwrite', t => {
    const books = t.objectStore('books');
    const files = t.objectStore('files');
    const sessions = t.objectStore('sessions');
    const existing = books.get(book.id);
    existing.onsuccess = () => {
      const e = existing.result;
      // If this PDF was added twice, keep the one read most recently.
      const keep = e && (e.lastOpenedAt || 0) > (book.lastOpenedAt || 0)
        ? { ...e, maxPage: Math.max(e.maxPage || 0, book.maxPage || 0) }
        : { ...book, maxPage: Math.max(e?.maxPage || 0, book.maxPage || 0) };
      books.put(keep);
      books.delete(oldId);
    };
    const f = files.get(oldId);
    f.onsuccess = () => {
      if (f.result) { files.put({ id: book.id, blob: f.result.blob }); files.delete(oldId); }
    };
    const cur = sessions.index('bookId').openCursor(IDBKeyRange.only(oldId));
    cur.onsuccess = () => {
      const c = cur.result;
      if (c) { c.update({ ...c.value, bookId: book.id }); c.continue(); }
    };
  }),

  getAllSessions: () => tx(['sessions'], 'readonly', t => reqP(t.objectStore('sessions').getAll())),
  putSession: s => tx(['sessions'], 'readwrite', t => reqP(t.objectStore('sessions').put(s))).then(r => { changed(); return r; }),
  putSessionsRaw: list => tx(['sessions'], 'readwrite', t => { const st = t.objectStore('sessions'); list.forEach(s => st.put(s)); }),
  deleteSessionsRaw: ids => tx(['sessions'], 'readwrite', t => { const st = t.objectStore('sessions'); ids.forEach(id => st.delete(id)); }),

  // Marks are never removed outright: a deleted one keeps { deleted: true } so the
  // deletion reaches your other devices. Like sessions, they outlive a deleted book,
  // so adding the same PDF again brings your notes back.
  getMarks: bookId => tx(['marks'], 'readonly', t => reqP(t.objectStore('marks').index('bookId').getAll(IDBKeyRange.only(bookId)))),
  getAllMarks: () => tx(['marks'], 'readonly', t => reqP(t.objectStore('marks').getAll())),
  putMark: m => {
    m.updatedAt = Date.now();
    marksDirty.add(m.bookId);
    return tx(['marks'], 'readwrite', t => reqP(t.objectStore('marks').put(m))).then(r => { changed(); return r; });
  },
  putMarksRaw: list => tx(['marks'], 'readwrite', t => { const st = t.objectStore('marks'); list.forEach(m => st.put(m)); }),

  clearAll: () => tx(['books', 'files', 'sessions', 'marks'], 'readwrite', t => {
    t.objectStore('books').clear();
    t.objectStore('files').clear();
    t.objectStore('sessions').clear();
    t.objectStore('marks').clear();
  }),
};
