// Grantha storage: everything lives on the device in IndexedDB.
// Stores:
//   books    - one record per book (metadata, progress, cover image)
//   files    - the PDF itself, kept apart so the library loads fast
//   sessions - one record per reading session (used for the analysis page)

const DB_NAME = 'grantha';
const DB_VERSION = 1;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) {
        db.createObjectStore('books', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('sessions')) {
        const s = db.createObjectStore('sessions', { keyPath: 'id' });
        s.createIndex('bookId', 'bookId');
        s.createIndex('start', 'start');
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

export const db = {
  getAllBooks: () => tx(['books'], 'readonly', t => reqP(t.objectStore('books').getAll())),
  getBook: id => tx(['books'], 'readonly', t => reqP(t.objectStore('books').get(id))),
  putBook: book => tx(['books'], 'readwrite', t => reqP(t.objectStore('books').put(book))),

  getFile: id => tx(['files'], 'readonly', t => reqP(t.objectStore('files').get(id)))
    .then(r => (r ? r.blob : null)),
  putFile: (id, blob) => tx(['files'], 'readwrite', t => reqP(t.objectStore('files').put({ id, blob }))),
  hasFile: id => tx(['files'], 'readonly', t => reqP(t.objectStore('files').getKey(id)))
    .then(k => k !== undefined),

  addBookWithFile: (book, blob) => tx(['books', 'files'], 'readwrite', t => {
    t.objectStore('books').put(book);
    t.objectStore('files').put({ id: book.id, blob });
  }),

  deleteBook: id => tx(['books', 'files', 'sessions'], 'readwrite', t => {
    t.objectStore('books').delete(id);
    t.objectStore('files').delete(id);
    const idx = t.objectStore('sessions').index('bookId');
    const cur = idx.openCursor(IDBKeyRange.only(id));
    cur.onsuccess = () => {
      const c = cur.result;
      if (c) { c.delete(); c.continue(); }
    };
  }),

  getAllSessions: () => tx(['sessions'], 'readonly', t => reqP(t.objectStore('sessions').getAll())),
  putSession: s => tx(['sessions'], 'readwrite', t => reqP(t.objectStore('sessions').put(s))),
  deleteSession: id => tx(['sessions'], 'readwrite', t => reqP(t.objectStore('sessions').delete(id))),

  clearAll: () => tx(['books', 'files', 'sessions'], 'readwrite', t => {
    t.objectStore('books').clear();
    t.objectStore('files').clear();
    t.objectStore('sessions').clear();
  }),
};
