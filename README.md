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

## Phase 2: marks and sticky notes

- **Highlight, underline, strike through.** Press and hold a word to select text, drag the
  handles, then pick a colour (that highlights at once) or Highlight / Underline / Strike / Note / Copy
  from the bar at the bottom. Tap a mark later to change its colour or style, copy it, or delete it.
- **Sticky notes.** Tap the note button at the top to stick a note on the page you are reading,
  or choose **Note** on selected text to attach one to a highlight. Notes tuck into small tabs at the
  right edge of the screen, next to their page: tap or pull a tab to open the note, drag it up or
  down to move it, swipe the note right (or tap the page) to tuck it away again.
- **List.** The list button shows every highlight and note in page order; tap one to jump there,
  or copy them all as text.
- **Synced.** Marks sync with your other devices; marks made on two devices at the same time are all kept.
- Marking needs real text in the PDF. Scanned pages and most manga are pictures, so text cannot be
  selected there; sticky notes still work on any page.

### How reading is measured

- Time counts only while a book is open on screen and you touched or scrolled in the last 5 minutes.
- A page counts as read after 3 seconds on screen (once per session).
- Visits shorter than 10 seconds are not saved.

## Sync between iPhone and Mac

Grantha can keep one library across all your devices: books, PDFs, covers,
progress, statuses and every reading session. Analysis then shows your **total**
reading time and pages across devices, plus a **By device** breakdown
(e.g. how much you read on iPhone vs Mac) and a device filter.

Your data goes into a private GitHub repository that only you can see:

1. On github.com create a new **private** repository, e.g. `grantha-data`.
2. Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token.
   Repository access: only `grantha-data`. Permissions: **Contents: Read and write**.
3. In Grantha on your first device: **More → Sync your devices**, enter `your-name/grantha-data` and the token, tap **Connect**.
4. On that device tap **Copy setup code**, then on your other device paste it in **More → Setup code**.
   (With the same Apple ID, copying on the Mac lets you paste on the iPhone.)

How it works:

- Each device writes its own reading-history file, so time from different devices never overwrites each other.
- For book details the latest edit wins; the furthest page reached is always kept.
- A PDF is uploaded once by the device that has it; other devices download it when you open the book.
  GitHub stores files up to 100 MB, so a PDF larger than 95 MB stays on the device it was added on.
- Sync runs when the app opens, 20 seconds after you change something, when you leave the app, every 5 minutes,
  and right before a book opens (so you continue where you stopped on the other device).
- Deleting a book removes it and its PDF from every device; your reading time stays in Analysis.
- The token is kept only on your devices and only sent to GitHub.

## Install on iPhone

1. Open the GitHub Pages link of this repository in **Safari**.
2. Tap **Share → Add to Home Screen**.
3. Open Grantha from the Home Screen and add your PDFs there.
   (Safari and the Home Screen app keep separate storage.)

## Install on Android, Windows or Mac

- **Android:** open the link in **Chrome**, then menu ⋮ → **Add to Home screen** (or **Install app**).
- **Windows:** open the link in **Edge** or **Chrome**, then click the install icon at the right of the address bar
  (or menu → **Apps → Install Grantha**). It opens in its own window and appears in the Start menu.
- **Mac:** in **Safari**, File → **Add to Dock**; or in Chrome, the install icon in the address bar.

Each installed copy is a separate "device" for sync and for the by-device analysis.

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
| `js/more.js` | Sync and device settings, storage, backup and restore |
| `js/sync.js` | Sync through a private GitHub repository |
| `js/marks.js` | Highlights, underlines, strike-throughs, sticky notes and the notes list |
| `js/device.js`, `js/migrate.js` | Device name/type for sessions; one-time upgrade of phase 1 data |
| `sw.js`, `manifest.webmanifest`, `icons/` | Offline support and Home Screen install |
| `vendor/pdfjs/` | [PDF.js](https://github.com/mozilla/pdf.js) 6.5.438, Apache 2.0 |

When you change app files, bump `VERSION` in `sw.js` so installed copies pick up the update.
