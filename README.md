# Grantha

A private PDF and manga reader for the iPhone that runs as a web app.
No App Store and no Apple Developer Program: open it in Safari and add it to your
Home Screen. Your PDFs stay on your phone; nothing is uploaded anywhere.

*Grantha* (ग्रन्थ) is Sanskrit for "book".

## Phase 1 features

- **Your own PDFs.** Add one or many PDFs from the Files app.
- **Reader.** Continuous vertical scroll (webtoon style) or page by page, left-to-right
  or right-to-left (manga). Tap the sides to turn pages, swipe, double-tap to zoom,
  page slider, go-to-page, page width, black / grey / white background.
- **Custom covers.** Use a picture from Photos (drag and pinch to frame it) or any page of the PDF.
- **Tracking.** Saves where you stopped in each book. Statuses: Reading, Plan to read,
  Completed, On hold, Dropped. A book is marked completed when you reach its last page.
- **Analysis.** Total time, pages read, current and best streak, reading speed,
  last 30 days (minutes or pages), a reading calendar, time of day and day of week,
  time spent and estimated time left per book, recent sessions.
- **Works offline** once opened, and can back up / restore your progress and history as a file.

### How reading is measured

- Time counts only while a book is open on screen and you touched or scrolled in the last 5 minutes.
- A page counts as read after 3 seconds on screen (once per session).
- Visits shorter than 10 seconds are not saved.

## Install on iPhone

1. Open the GitHub Pages link of this repository in **Safari**.
2. Tap **Share → Add to Home Screen**.
3. Open Grantha from the Home Screen and add your PDFs there.
   (Safari and the Home Screen app keep separate storage.)

## Run it on your computer

It is plain HTML, CSS and JavaScript with no build step.

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Project layout

| Path | What it does |
|---|---|
| `index.html`, `css/app.css` | App shell and styles |
| `js/app.js` | Tabs and routing |
| `js/db.js` | On-device storage (IndexedDB): books, PDF files, reading sessions |
| `js/library.js` | Adding PDFs, the shelf, book options, cover editor |
| `js/reader.js` | Reader and the reading tracker |
| `js/stats.js` | Analysis page and charts |
| `js/more.js` | Storage info, backup and restore |
| `sw.js`, `manifest.webmanifest`, `icons/` | Offline support and Home Screen install |
| `vendor/pdfjs/` | [PDF.js](https://github.com/mozilla/pdf.js) 6.5.438, Apache 2.0 |

When you change app files, bump `VERSION` in `sw.js` so installed copies pick up the update.
