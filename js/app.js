// Grantha: app shell and hash router.
import { renderLibrary } from './library.js';
import { openReader } from './reader.js';
import { renderStats } from './stats.js';
import { renderMore } from './more.js';
import { $, $$, ICONS } from './ui.js';
import { migrate } from './migrate.js';
import { startAutoSync, onSyncData, onSyncStatus, syncStatusLine } from './sync.js';

const view = $('#view');
const tabbar = $('#tabbar');
let closeReader = null;
let routing = Promise.resolve();

tabbar.innerHTML = `
  <a href="#/library" data-tab="library">${ICONS.library}<span>Library</span></a>
  <a href="#/stats" data-tab="stats">${ICONS.stats}<span>Analysis</span></a>
  <a href="#/more" data-tab="more">${ICONS.settings}<span>More</span></a>`;

export function nav(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

async function doRoute() {
  const [, name = 'library', arg] = (location.hash || '#/library').split('/');
  if (closeReader) {
    const c = closeReader;
    closeReader = null;
    await c();
  }
  view.scrollTop = 0;
  document.body.classList.toggle('reading', name === 'read');
  $$('[data-tab]', tabbar).forEach(a => a.classList.toggle('on', a.dataset.tab === name));
  view.className = `view view-${name}`;
  if (name === 'read' && arg) closeReader = await openReader(view, arg, nav);
  else if (name === 'stats') await renderStats(view, nav);
  else if (name === 'more') await renderMore(view);
  else await renderLibrary(view, nav);
}

function route() {
  routing = routing.then(doRoute).catch(err => {
    console.error(err);
    view.innerHTML = `<div class="empty"><h2>Something went wrong</h2><p class="muted small">${String(err.message || err)}</p><a class="btn" href="#/library">Back to library</a></div>`;
  });
}

window.addEventListener('hashchange', route);

// Re-draw the library / analysis when data from another device arrives.
onSyncData(() => {
  const name = (location.hash || '#/library').split('/')[1] || 'library';
  if (name === 'library' || name === 'stats') {
    const y = view.scrollTop;
    route();
    routing.then(() => { view.scrollTop = y; });
  }
});
onSyncStatus(() => { const el = $('#sync-line'); if (el) el.textContent = syncStatusLine(); });

// Home Screen apps on some iOS versions get a viewport shorter than the screen
// (by about the status-bar height), so anything fixed to the bottom floats above
// a dead strip. Measure the shortfall and let the CSS stretch down by it.
function fixViewport() {
  const standalone = navigator.standalone === true;
  let gap = 0;
  if (standalone) {
    const portrait = innerHeight >= innerWidth;
    const full = portrait ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
    const g = full - innerHeight;
    if (g > 0 && g <= 120) gap = g;
  }
  document.documentElement.style.setProperty('--vfix', gap + 'px');
}
fixViewport();
addEventListener('resize', fixViewport);
addEventListener('orientationchange', () => setTimeout(fixViewport, 300));

migrate()
  .catch(err => console.error('Upgrade step failed', err))
  .then(() => { route(); startAutoSync(); });

// Ask the browser to keep our storage (granted automatically for home-screen apps on iOS).
if (navigator.storage?.persist) navigator.storage.persisted().then(p => { if (!p) navigator.storage.persist(); });

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // An update arrives as a new service worker. Reload into it at once, unless a
  // book is open: then reload when you go back to the library.
  const hadController = !!navigator.serviceWorker.controller;
  let updateReady = false;
  const reloadIfIdle = () => { if (updateReady && !location.hash.startsWith('#/read/')) location.reload(); };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return; // first install, nothing to update
    updateReady = true;
    reloadIfIdle();
  });
  addEventListener('hashchange', reloadIfIdle);
  navigator.serviceWorker.register('./sw.js').then(reg => {
    // check for a new version whenever the app comes back to the front
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(err => console.warn('SW registration failed', err));
}
