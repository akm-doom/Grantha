// Analysis page: everything here is computed from the reading sessions the
// reader records on this device (active time and pages that stayed on screen 3 s+).
import { db } from './db.js';
import { coverUrl, progressOf } from './library.js';
import { $, $$, esc, fmtDuration, fmtRelative, dayKey, STATUSES, statusLabel } from './ui.js';
import { DEVICE_TYPES, deviceColor, getDevice } from './device.js';

const DAY = 86400000;

function startOfDay(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); }
function addDays(ts, n) { const d = new Date(ts); d.setDate(d.getDate() + n); return d.getTime(); }

export function computeStats(books, sessions) {
  const byDay = new Map();          // "YYYY-MM-DD" -> { s, p }
  const byDayType = new Map();      // "YYYY-MM-DD" -> { [deviceType]: { s, p } }
  const perDevice = new Map();      // deviceId -> { name, type, s, p, sessions, last }
  const hourOfDay = new Array(24).fill(0);
  const weekday = new Array(7).fill(0); // 0 = Monday
  const perBook = new Map();
  let totalS = 0, totalP = 0;

  for (const s of sessions) {
    totalS += s.seconds || 0;
    totalP += s.pagesRead || 0;
    const pb = perBook.get(s.bookId) || { s: 0, p: 0, sessions: 0, last: 0 };
    pb.s += s.seconds || 0; pb.p += s.pagesRead || 0; pb.sessions += 1;
    pb.last = Math.max(pb.last, s.end || s.start);
    perBook.set(s.bookId, pb);
    const type = s.deviceType || 'Other';
    const devKey = s.deviceId || 'unknown';
    const pd = perDevice.get(devKey) || { id: devKey, name: s.deviceName || type, type, s: 0, p: 0, sessions: 0, last: 0 };
    pd.s += s.seconds || 0; pd.p += s.pagesRead || 0; pd.sessions += 1;
    if ((s.end || s.start) >= pd.last) { pd.last = s.end || s.start; pd.name = s.deviceName || pd.name; pd.type = type; }
    perDevice.set(devKey, pd);

    const hours = s.hours && Object.keys(s.hours).length ? s.hours : { [s.start]: { s: s.seconds || 0, p: s.pagesRead || 0 } };
    for (const [k, v] of Object.entries(hours)) {
      const ts = +k;
      const key = dayKey(ts);
      const d = byDay.get(key) || { s: 0, p: 0 };
      d.s += v.s; d.p += v.p;
      byDay.set(key, d);
      const dt2 = byDayType.get(key) || {};
      const tv = (dt2[type] ||= { s: 0, p: 0 });
      tv.s += v.s; tv.p += v.p;
      byDayType.set(key, dt2);
      const dt = new Date(ts);
      hourOfDay[dt.getHours()] += v.s;
      weekday[(dt.getDay() + 6) % 7] += v.s;
    }
  }

  // Streaks: a day counts if you read at least one minute.
  const readDay = k => (byDay.get(k)?.s || 0) >= 60;
  const today = startOfDay(Date.now());
  let streak = 0;
  let cursor = readDay(dayKey(today)) ? today : addDays(today, -1);
  while (readDay(dayKey(cursor))) { streak++; cursor = addDays(cursor, -1); }

  const days = [...byDay.keys()].filter(readDay).sort();
  let longest = 0, run = 0, prev = null;
  for (const k of days) {
    const ts = new Date(`${k}T00:00:00`).getTime();
    run = prev !== null && Math.round((ts - prev) / DAY) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = ts;
  }

  const sumRange = n => {
    let s = 0, p = 0;
    for (let i = 0; i < n; i++) { const d = byDay.get(dayKey(addDays(today, -i))); if (d) { s += d.s; p += d.p; } }
    return { s, p };
  };

  const yearStart = new Date(new Date().getFullYear(), 0, 1).getTime();
  return {
    totalS, totalP, byDay, byDayType, perDevice, hourOfDay, weekday, perBook, streak, longest,
    daysRead: days.length,
    week: sumRange(7),
    month: sumRange(30),
    sessionsCount: sessions.length,
    avgSession: sessions.length ? totalS / sessions.length : 0,
    secPerPage: totalP ? totalS / totalP : 0,
    finishedThisYear: books.filter(b => b.status === 'completed' && (b.finishedAt || 0) >= yearStart).length,
    today,
  };
}

// ---------------- tiny SVG charts ----------------

function barChart(items, { height = 140, unit = v => v, labelEvery = 1, id, minMax = 1 }) {
  const W = 340, H = height, top = 14, bottom = 20;
  const max = Math.max(1, ...items.map(i => i.v));
  const bw = W / items.length;
  const gapPx = Math.min(4, bw * 0.25);
  const ph = H - top - bottom;
  const nice = niceMax(Math.max(minMax, max));
  const bars = items.map((it, i) => {
    const hgt = (it.v / nice) * ph;
    const x = i * bw + gapPx / 2;
    const w = Math.max(1, bw - gapPx);
    const y = top + ph - hgt;
    const r = Math.min(4, w / 2, hgt);
    const path = it.v > 0
      ? `M${x},${top + ph} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${top + ph} Z`
      : '';
    // Stacked (one colour per device type): segments inside the rounded bar shape.
    let segs = '';
    if (it.segs && it.v > 0) {
      let acc = 0;
      segs = `<clipPath id="${id}-c${i}"><path d="${path}"/></clipPath><g clip-path="url(#${id}-c${i})">` +
        it.segs.filter(sg => sg.v > 0).map(sg => {
          const sh = (sg.v / nice) * ph;
          const sy = top + ph - acc - sh;
          acc += sh;
          return `<rect class="seg" x="${x}" y="${sy}" width="${w}" height="${sh}" fill="${sg.color}"/>`;
        }).join('') + '</g>';
    }
    return `
      <g class="bar-g" data-tip="${esc(it.tip)}">
        <rect class="hit" x="${i * bw}" y="${top}" width="${bw}" height="${ph}" fill="transparent"/>
        ${segs || (path ? `<path class="cbar ${it.hi ? 'hi' : ''}" d="${path}"/>` : '')}
      </g>`;
  }).join('');
  const labels = items.map((it, i) => (i % labelEvery === 0 || it.forceLabel)
    ? `<text class="axis" x="${i * bw + bw / 2}" y="${H - 5}" text-anchor="middle">${esc(it.label)}</text>` : '').join('');
  const grid = [0.5, 1].map(f => `
    <line class="grid" x1="0" x2="${W}" y1="${top + ph - f * ph}" y2="${top + ph - f * ph}"/>
    <text class="axis" x="${W}" y="${top + ph - f * ph - 3}" text-anchor="end">${esc(unit(nice * f))}</text>`).join('');
  return `<svg class="chart" id="${id}" viewBox="0 0 ${W} ${H}" role="img">
    ${grid}<line class="base" x1="0" x2="${W}" y1="${top + ph}" y2="${top + ph}"/>${bars}${labels}</svg>`;
}

const axisMin = v => (v < 1 ? `${Math.round(v * 60)}s` : `${+v.toFixed(v < 10 ? 1 : 0)}m`);

function niceMax(v) {
  if (v <= 1) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function heatmap(byDay, today, weeks = 16) {
  // columns = weeks (oldest left), rows = Mon..Sun
  const todayDow = (new Date(today).getDay() + 6) % 7;
  const start = addDays(today, -(weeks - 1) * 7 - todayDow);
  const cell = 15, gapPx = 3;
  const vals = [];
  for (let i = 0; i < weeks * 7; i++) {
    const ts = addDays(start, i);
    if (ts > today) break;
    vals.push({ ts, s: byDay.get(dayKey(ts))?.s || 0, p: byDay.get(dayKey(ts))?.p || 0 });
  }
  const max = Math.max(60, ...vals.map(v => v.s));
  const level = s => (s < 60 ? 0 : s < max * 0.25 ? 1 : s < max * 0.5 ? 2 : s < max * 0.75 ? 3 : 4);
  const W = weeks * (cell + gapPx) + 22, H = 7 * (cell + gapPx) + 16;
  const months = [];
  const rects = vals.map((v, i) => {
    const col = Math.floor(i / 7), row = i % 7;
    const d = new Date(v.ts);
    if (d.getDate() <= 7 && row === 0) months.push(`<text class="axis" x="${22 + col * (cell + gapPx)}" y="9">${d.toLocaleDateString(undefined, { month: 'short' })}</text>`);
    const tip = `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}: ${v.s >= 60 ? `${fmtDuration(v.s)}, ${v.p} pages` : 'no reading'}`;
    return `<rect class="hm l${level(v.s)}" data-tip="${esc(tip)}" x="${22 + col * (cell + gapPx)}" y="${14 + row * (cell + gapPx)}" width="${cell}" height="${cell}" rx="3"/>`;
  }).join('');
  const dl = ['M', '', 'W', '', 'F', '', ''].map((t, r) => t ? `<text class="axis" x="0" y="${14 + r * (cell + gapPx) + 11}">${t}</text>` : '').join('');
  return `<svg class="heat" viewBox="0 0 ${W} ${H}" role="img" aria-label="Reading calendar">${months.join('')}${dl}${rects}</svg>
    <div class="legend tiny muted">Less <i class="hm-key l0"></i><i class="hm-key l1"></i><i class="hm-key l2"></i><i class="hm-key l3"></i><i class="hm-key l4"></i> More</div>`;
}

function attachTips(root) {
  const tip = $('.tip', root);
  const show = (el, x, y) => {
    tip.textContent = el.dataset.tip;
    tip.hidden = false;
    const r = root.getBoundingClientRect();
    const tw = tip.offsetWidth;
    tip.style.left = `${Math.min(Math.max(8, x - r.left - tw / 2), r.width - tw - 8)}px`;
    tip.style.top = `${y - r.top + root.scrollTop - 44}px`;
    $$('.active', root).forEach(a => a.classList.remove('active'));
    el.classList.add('active');
  };
  const hide = () => { tip.hidden = true; $$('.active', root).forEach(a => a.classList.remove('active')); };
  root.addEventListener('pointermove', e => {
    const el = e.target.closest('[data-tip]');
    if (el) show(el, e.clientX, e.clientY); else if (e.pointerType === 'mouse') hide();
  });
  root.addEventListener('pointerdown', e => {
    const el = e.target.closest('[data-tip]');
    if (el) show(el, e.clientX, e.clientY); else hide();
  });
  root.addEventListener('scroll', hide, { passive: true });
}

// ---------------- page ----------------

export async function renderStats(root, nav) {
  const [books, allSessions] = await Promise.all([db.getAllBooks(), db.getAllSessions()]);
  const types = DEVICE_TYPES.filter(t => allSessions.some(s => (s.deviceType || 'Other') === t));
  let devFilter = localStorage.getItem('grantha.statsDevice') || 'all';
  if (devFilter !== 'all' && !types.includes(devFilter)) devFilter = 'all';
  const sessions = devFilter === 'all' ? allSessions : allSessions.filter(s => (s.deviceType || 'Other') === devFilter);
  const st = computeStats(books, sessions);
  const everywhere = computeStats(books, allSessions);
  const stacked = devFilter === 'all' && types.length > 1;
  const metric = localStorage.getItem('grantha.statsMetric') || 'time';
  const bookById = new Map(books.map(b => [b.id, b]));

  const last30 = [];
  for (let i = 29; i >= 0; i--) {
    const ts = addDays(st.today, -i);
    const d = st.byDay.get(dayKey(ts)) || { s: 0, p: 0 };
    const dt = st.byDayType.get(dayKey(ts)) || {};
    const date = new Date(ts);
    const lbl = date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    const val = x => (metric === 'time' ? x.s / 60 : x.p);
    last30.push({
      v: val(d),
      label: String(date.getDate()),
      forceLabel: i === 0,
      hi: i === 0,
      segs: stacked ? types.map(t => ({ v: dt[t] ? val(dt[t]) : 0, color: deviceColor(t) })) : null,
      tip: `${lbl}: ${fmtDuration(d.s)} · ${d.p} pages` +
        (stacked ? ' — ' + types.filter(t => dt[t]?.s).map(t => `${t} ${fmtDuration(dt[t].s)}`).join(', ') : ''),
    });
  }
  const hours = st.hourOfDay.map((s, i) => ({
    v: s / 60, label: i % 6 === 0 ? `${i}h` : '',
    tip: `${String(i).padStart(2, '0')}:00–${String(i + 1).padStart(2, '0')}:00 · ${fmtDuration(s)}`,
  }));
  const wdNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const wd = st.weekday.map((s, i) => ({ v: s / 60, label: wdNames[i], tip: `${wdNames[i]} · ${fmtDuration(s)} in total` }));
  const peakHour = st.hourOfDay.indexOf(Math.max(...st.hourOfDay));
  const peakDay = st.weekday.indexOf(Math.max(...st.weekday));

  const rows = books.map(b => {
    const pb = st.perBook.get(b.id) || { s: 0, p: 0, sessions: 0, last: 0 };
    const spp = pb.p >= 5 ? pb.s / pb.p : st.secPerPage;
    const remaining = b.status === 'completed' ? 0 : Math.max(0, b.pageCount - (b.currentPage || 1));
    return { b, ...pb, spp, eta: spp && remaining ? remaining * spp : 0, remaining };
  }).sort((a, c) => c.s - a.s || (c.b.lastOpenedAt || 0) - (a.b.lastOpenedAt || 0));

  const recent = [...sessions].sort((a, b) => b.start - a.start).slice(0, 8);
  const devices = [...everywhere.perDevice.values()];
  const typeRows = types.map(t => {
    const ds = devices.filter(d => d.type === t).sort((a, b) => b.s - a.s);
    const sum = ds.reduce((a, d) => ({ s: a.s + d.s, p: a.p + d.p, n: a.n + d.sessions }), { s: 0, p: 0, n: 0 });
    return { type: t, devices: ds, ...sum, share: everywhere.totalS ? sum.s / everywhere.totalS : 0 };
  }).sort((a, b) => b.s - a.s);
  const thisDevice = getDevice();
  const statusCounts = STATUSES.map(s => ({ ...s, n: books.filter(b => b.status === s.id).length }));
  const ppm = st.secPerPage ? 60 / st.secPerPage : 0;

  root.innerHTML = `
    <header class="topbar"><div><h1>Analysis</h1><div class="muted small">${
      devices.length > 1 ? `Your reading on all ${devices.length} devices` : 'Your reading on this device'}</div></div></header>

    ${types.length > 1 ? `
    <div class="chips" role="tablist" aria-label="Device">
      <button class="chip ${devFilter === 'all' ? 'on' : ''}" data-dev="all">All devices</button>
      ${types.map(t => `<button class="chip ${devFilter === t ? 'on' : ''}" data-dev="${esc(t)}"><i class="dot" style="background:${deviceColor(t)}"></i>${esc(t)}</button>`).join('')}
    </div><div style="height:12px"></div>` : ''}

    ${sessions.length === 0 ? `
      <div class="empty"><h2>No reading yet</h2>
      <p class="muted">Open a book and read. Time counts while the reader is open and you are active; a page counts after 3 seconds on screen.</p></div>` : ''}

    <section class="tiles">
      <div class="tile"><div class="tile-v">${fmtDuration(st.totalS)}</div><div class="tile-l">Total reading time</div></div>
      <div class="tile"><div class="tile-v">${st.totalP.toLocaleString()}</div><div class="tile-l">Pages read</div></div>
      <div class="tile"><div class="tile-v">${st.streak}<small> ${st.streak === 1 ? 'day' : 'days'}</small></div><div class="tile-l">Current streak · best ${st.longest}</div></div>
      <div class="tile"><div class="tile-v">${books.filter(b => b.status === 'completed').length}</div><div class="tile-l">Books completed · ${st.finishedThisYear} this year</div></div>
      <div class="tile"><div class="tile-v">${fmtDuration(st.week.s)}</div><div class="tile-l">Last 7 days · ${st.week.p} pages</div></div>
      <div class="tile"><div class="tile-v">${ppm ? ppm.toFixed(1) : '–'}<small> pages/min</small></div><div class="tile-l">Reading speed${st.secPerPage ? ` · ${fmtDuration(st.secPerPage)}/page` : ''}</div></div>
      <div class="tile"><div class="tile-v">${fmtDuration(st.avgSession)}</div><div class="tile-l">Average session · ${st.sessionsCount} ${st.sessionsCount === 1 ? 'session' : 'sessions'}</div></div>
      <div class="tile"><div class="tile-v">${st.daysRead}</div><div class="tile-l">Days with reading</div></div>
    </section>

    ${typeRows.length ? `
    <section class="panel">
      <h2>By device</h2>
      <div class="muted tiny">${typeRows.length > 1
        ? `You read most on ${esc(typeRows[0].type)}: ${Math.round(typeRows[0].share * 100)}% of your reading time`
        : `All your reading so far is on ${esc(typeRows[0].type)}. Connect sync in More to add your other devices.`}</div>
      <div class="dev-rows">
        ${typeRows.map(r => `
          <div class="dev-row" data-tip="${esc(`${r.type}: ${fmtDuration(r.s)}, ${r.p} pages, ${r.n} sessions`)}">
            <div class="dev-top">
              <span class="dev-name"><i class="dot" style="background:${deviceColor(r.type)}"></i>${esc(r.type)}</span>
              <span class="small"><b>${Math.round(r.share * 100)}%</b> <span class="muted">· ${fmtDuration(r.s)} · ${r.p} pages</span></span>
            </div>
            <div class="share"><span style="width:${(r.share * 100).toFixed(1)}%;background:${deviceColor(r.type)}"></span></div>
            ${r.devices.length > 1 || r.devices[0].name !== r.type ? `<div class="dev-list tiny muted">${r.devices.map(d =>
              `${esc(d.name)}${d.id === thisDevice.id ? ' (this one)' : ''}: ${fmtDuration(d.s)}, ${d.p} pages, last ${fmtRelative(d.last)}`).join('<br>')}</div>` : ''}
            <div class="tiny muted">${r.p ? `${(r.p / (r.s / 60)).toFixed(1)} pages/min · ` : ''}${r.n} ${r.n === 1 ? 'session' : 'sessions'}</div>
          </div>`).join('')}
      </div>
    </section>` : ''}

    <section class="panel">
      <div class="panel-head">
        <h2>Last 30 days</h2>
        <div class="seg small-seg">
          <button data-metric="time" class="${metric === 'time' ? 'on' : ''}">Minutes</button>
          <button data-metric="pages" class="${metric === 'pages' ? 'on' : ''}">Pages</button>
        </div>
      </div>
      <div class="muted tiny">Last 30 days: ${fmtDuration(st.month.s)} · ${st.month.p} pages</div>
      ${stacked ? `<div class="legend left tiny muted">${types.map(t => `<span><i class="dot" style="background:${deviceColor(t)}"></i>${esc(t)}</span>`).join('')}</div>` : ''}
      ${barChart(last30, { id: 'c30', labelEvery: 5, unit: v => (metric === 'time' ? axisMin(v) : `${Math.round(v)}`), minMax: metric === 'time' ? 1 : 4 })}
    </section>

    <section class="panel">
      <h2>Reading calendar</h2>
      <div class="heat-wrap">${heatmap(st.byDay, st.today)}</div>
    </section>

    <section class="panel">
      <h2>When you read</h2>
      <div class="muted tiny">${st.totalS ? `Most reading around ${String(peakHour).padStart(2, '0')}:00 and on ${['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'][peakDay]}` : 'No data yet'}</div>
      <div class="sublabel">By hour of day</div>
      ${barChart(hours, { id: 'ch', height: 120, unit: axisMin })}
      <div class="sublabel">By day of week</div>
      ${barChart(wd, { id: 'cw', height: 120, unit: axisMin })}
    </section>

    <section class="panel">
      <h2>Books</h2>
      <div class="status-row">
        ${statusCounts.map(s => `<div><b>${s.n}</b><span class="tiny muted">${s.label}</span></div>`).join('')}
      </div>
      <div class="book-rows">
        ${rows.length === 0 ? '<p class="muted small">No books yet.</p>' : rows.map(r => `
          <button class="book-row" data-open="${r.b.id}">
            <img src="${coverUrl(r.b) || ''}" alt="">
            <div class="grow">
              <div class="br-title">${esc(r.b.title)}</div>
              <div class="tiny muted">${statusLabel(r.b.status)} · p. ${r.b.currentPage}/${r.b.pageCount}${r.sessions ? ` · ${r.sessions} sessions` : ''}</div>
              <div class="bar thin"><span style="width:${(progressOf(r.b) * 100).toFixed(1)}%"></span></div>
              <div class="tiny muted">${fmtDuration(r.s)} read · ${r.p} pages${r.eta ? ` · about ${fmtDuration(r.eta)} left` : ''}</div>
            </div>
          </button>`).join('')}
      </div>
      ${rows.some(r => r.eta) ? '<p class="tiny muted">"Time left" = pages left × your seconds per page in that book (or overall, before 5 pages).</p>' : ''}
    </section>

    ${recent.length ? `
    <section class="panel">
      <h2>Recent sessions</h2>
      <div class="sessions">
        ${recent.map(s => `
          <div class="session">
            <div class="grow"><div class="small">${esc(bookById.get(s.bookId)?.title || 'Deleted book')}</div>
            <div class="tiny muted">${fmtRelative(s.start)} · ${esc(s.deviceName || s.deviceType || '')} · p. ${s.startPage}→${s.endPage}</div></div>
            <div class="right"><div class="small">${fmtDuration(s.seconds)}</div><div class="tiny muted">${s.pagesRead} pages</div></div>
          </div>`).join('')}
      </div>
    </section>` : ''}
    <div class="tip" hidden></div>
  `;

  $$('[data-metric]', root).forEach(b => b.onclick = () => {
    localStorage.setItem('grantha.statsMetric', b.dataset.metric);
    const y = root.scrollTop;
    renderStats(root, nav).then(() => { root.scrollTop = y; });
  });
  $$('[data-open]', root).forEach(b => b.onclick = () => nav(`#/read/${b.dataset.open}`));
  $$('[data-dev]', root).forEach(b => b.onclick = () => {
    localStorage.setItem('grantha.statsDevice', b.dataset.dev);
    renderStats(root, nav);
  });
  attachTips(root);
}
