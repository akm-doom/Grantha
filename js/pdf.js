// Thin wrapper around PDF.js (vendored in /vendor/pdfjs so the app works offline).
import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

export async function openPdf(data) {
  // data: ArrayBuffer or Uint8Array. PDF.js takes ownership of the buffer.
  const task = pdfjsLib.getDocument({
    data,
    isEvalSupported: false,
    disableAutoFetch: true,
  });
  const doc = await task.promise;
  // PDF.js 6 frees a document through its loading task; keep one name for both.
  if (typeof doc.destroy !== 'function') doc.destroy = () => task.destroy();
  return doc;
}

// iOS Safari limits a single canvas to about 16.7 million pixels and the whole
// page to a few hundred MB of canvas memory, so keep each page well below that.
const MAX_CANVAS_PIXELS = 4_500_000;

export async function renderPageToCanvas(page, canvas, cssWidth) {
  const base = page.getViewport({ scale: 1 });
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  let scale = (cssWidth * dpr) / base.width;
  const px = base.width * base.height * scale * scale;
  if (px > MAX_CANVAS_PIXELS) scale *= Math.sqrt(MAX_CANVAS_PIXELS / px);
  const viewport = page.getViewport({ scale });
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const task = page.render({ canvas, viewport });
  await task.promise;
  return { width: base.width, height: base.height };
}

// Renders one page to a JPEG blob of the given width (used for covers).
export async function renderPageToBlob(pdf, pageNumber, width = 480) {
  const page = await pdf.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: width / base.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, viewport }).promise;
  page.cleanup();
  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
  canvas.width = canvas.height = 0;
  return blob;
}

// Lays the page's text over the drawing as invisible, selectable text, so you can
// select words to highlight. cssWidth is the page's width on screen.
export async function renderTextLayer(page, container, cssWidth) {
  const viewport = page.getViewport({ scale: 1 });
  container.style.setProperty('--total-scale-factor', String(cssWidth / viewport.width));
  const layer = new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent(), container, viewport });
  await layer.render();
  return layer;
}
