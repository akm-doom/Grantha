// One-time upgrade of data saved by phase 1:
//  - tag old reading sessions with this device
//  - give each book a content-based id (same PDF = same id on every device)
import { db, sha256Hex, bookIdFromHash } from './db.js';
import { getDevice } from './device.js';

export async function migrate() {
  const dev = getDevice();

  const sessions = await db.getAllSessions();
  const untagged = sessions.filter(s => !s.deviceId)
    .map(s => ({ ...s, deviceId: dev.id, deviceName: dev.name, deviceType: dev.type }));
  if (untagged.length) await db.putSessionsRaw(untagged);

  const books = await db.getAllBooks();
  for (const b of books) {
    let dirty = false;
    if (!b.updatedAt) { b.updatedAt = b.lastOpenedAt || b.addedAt || Date.now(); dirty = true; }
    if (!b.coverRev && b.cover) { b.coverRev = b.addedAt || 1; dirty = true; }
    if (!b.hash) {
      const blob = await db.getFile(b.id);
      if (blob) {
        b.hash = await sha256Hex(blob);
        const oldId = b.id;
        b.id = bookIdFromHash(b.hash);
        if (b.id !== oldId) { await db.moveBook(oldId, b); continue; }
        dirty = true;
      }
    }
    if (dirty) await db.putBookRaw(b);
  }
}
