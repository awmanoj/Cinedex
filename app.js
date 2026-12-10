{
'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtVotes = n => n >= 1e6 ? (n/1e6).toFixed(1).replace(/\.0$/,'') + 'M' : n >= 1e3 ? Math.round(n/1e3) + 'K' : String(n);
const fmtRuntime = m => m ? (m >= 60 ? `${Math.floor(m/60)}h ${m%60 ? m%60 + 'm' : ''}`.trim() : `${m}m`) : '';
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
                set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };

const ROLES = { cast:'Cast', directors:'Director', creators:'Creator', writers:'Writer', music:'Music', lyrics:'Lyrics',
                singers:'Singer / performer', producers:'Producer', cinematography:'Cinematography', editing:'Editor' };
const PAGE = 60;
const years = (x, open) => x.endYear && x.endYear !== x.year ? `${x.year}–${x.endYear}` : (x.type === 'tvSeries' && !x.endYear ? `${x.year}–${open}` : x.year);
const DATA = {};            // tab -> {items, people, langs, countries, genres, generated}
const fresh = () => ({ q:'', people:[], genres:new Set(), yFrom:null, yTo:null, rMin:0, lang:'', country:'', trailer:false, mine:'' });
const STATE = { movies: fresh(), series: fresh() };
let tab = 'movies', view = store.get('ts.view', 'grid'), sort = store.get('ts.sort', 'rank');
let results = [], shown = 0;

/* ---------- my list (local only) ---------- */
// marks: imdbId -> 'seen' | 'want' | 'skip'. IMDb ids are unique across movies and series, so one map serves both tabs.
const MARKS = { want: { label: 'Watchlist', icon: '+' }, seen: { label: 'Watched', icon: '✓' }, skip: { label: 'Not for me', icon: '⊘' } };
const MINE = { ...MARKS, none: { label: 'Unmarked' } };
let marks = store.get('ts.marks', {}), hideSkip = store.get('ts.hideSkip', true);
function markBar(x, big) {
  const m = marks[x.id];
  return `<div class="mk${big ? ' big' : ''}" role="group" aria-label="My list">${Object.entries(MARKS).map(([k, v]) =>
    `<button type="button" class="mk-${k}${m === k ? ' on' : ''}" data-mark="${k}" data-mid="${esc(x.id)}" aria-pressed="${m === k}" aria-label="${v.label}"${big ? '' : ` data-tip="${v.label}"`}><i>${v.icon}</i>${big ? `<span>${v.label}</span>` : ''}</button>`).join('')}</div>`;
}
const DONE = { want: 'Added to Watchlist', seen: 'Marked as watched', skip: 'Marked not for me · hidden from results' };
let toastTimer;
function toast(msg, undo) {
  const t = $('#toast'), d = $('#detail');
  (d.open ? d : document.body).append(t);   // a modal dialog sits in the top layer, above anything outside it
  t.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button class="link" id="toast-undo">Undo</button>' : ''}`;
  t.hidden = false;
  if (undo) $('#toast-undo').onclick = () => { undo(); t.hidden = true; };
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 4000);
}
function setMark(id, k) {
  const prev = marks[id], next = prev === k ? undefined : k;
  applyMark(id, next);
  const title = DATA[tab]?.items.find(i => i.id === id)?.title || 'Title';
  toast(next ? `${title}: ${DONE[next]}` : `${title}: removed from ${MARKS[k].label}`, () => applyMark(id, prev));
}
function applyMark(id, m) {
  if (m) marks[id] = m; else delete marks[id];
  store.set('ts.marks', marks);
  document.querySelectorAll(`[data-mid="${id}"]`).forEach(b => { const on = b.dataset.mark === m; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  document.querySelectorAll(`.frame[data-id="${id}"]`).forEach(f => { f.classList.remove('m-want', 'm-seen', 'm-skip'); if (m) f.classList.add(`m-${m}`); });
  renderMine();   // counts only: the card stays put until the next filter change, so a mis-click is easy to undo
}
function exportMarks() {
  const blob = new Blob([JSON.stringify({ app: 'cinedex', version: 1, exported: new Date().toISOString(), marks }, null, 1)], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `cinedex-my-list-${new Date().toISOString().slice(0, 10)}.json` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function importMarks(file) {
  try {
    const data = JSON.parse(await file.text()), inc = data?.marks;
    if (!inc || typeof inc !== 'object') throw new Error('no marks in file');
    let n = 0;
    for (const [id, v] of Object.entries(inc)) if (/^tt\d+$/.test(id) && MARKS[v]) { marks[id] = v; n++; }
    store.set('ts.marks', marks); render();
    alert(`Imported ${n} title${n === 1 ? '' : 's'}.`);
  } catch (e) { alert(`Couldn't import that file: ${e.message}`); }
}

/* ---------- data ---------- */
async function load(t) {
  if (DATA[t]) return DATA[t];
  if (t === tab) $('#status').textContent = `Loading ${t}…`;
  const res = await fetch(`data/${t}.json`);
  if (!res.ok) throw new Error(`data/${t}.json: ${res.status}. Run the scripts in README first.`);
  const { items, generated } = await res.json();
  const people = new Map(), langs = new Map(), countries = new Map(), genres = new Map();
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const x of items) {
    x._ids = {};
    const names = [x.title, x.originalTitle || ''];
    for (const role of Object.keys(ROLES)) {
      const ids = new Set();
      for (const p of x[role] || []) {
        ids.add(p.id);
        let e = people.get(p.id);
        if (!e) people.set(p.id, e = { id: p.id, name: p.name, roles: {}, n: 0, seen: new Set() });
        e.roles[role] = (e.roles[role] || 0) + 1;
        if (!e.seen.has(x.id)) { e.seen.add(x.id); e.n++; }
        if (role === 'cast' || role === 'directors' || role === 'creators') names.push(p.name);
      }
      x._ids[role] = ids;
    }
    x._text = names.join(' | ').toLowerCase();
    x.languages.forEach(l => bump(langs, l));
    x.countries.forEach(c => bump(countries, c));
    x.genres.forEach(g => bump(genres, g));
    x._hasVideo = !!(x.trailer || x.youtube);
  }
  for (const e of people.values()) { e.key = e.name.toLowerCase(); delete e.seen; }
  const byCount = m => [...m].sort((a, b) => b[1] - a[1]);
  return DATA[t] = { items, people: [...people.values()], langs: byCount(langs), countries: byCount(countries),
                     genres: byCount(genres), generated };
}

/* ---------- filtering ---------- */
function filtered(skip = {}) {
  const s = STATE[tab], d = DATA[tab], q = s.q.trim().toLowerCase();
  return d.items.filter(x =>
    (skip.mine || (s.mine ? (s.mine === 'none' ? !marks[x.id] : marks[x.id] === s.mine) : !(hideSkip && marks[x.id] === 'skip'))) &&
    (!q || x._text.includes(q)) &&
    (skip.genres || [...s.genres].every(g => x.genres.includes(g))) &&
    (s.yFrom == null || (x.year ?? 0) >= s.yFrom) &&
    (s.yTo == null || (x.year ?? 9999) <= s.yTo) &&
    x.rating >= s.rMin &&
    (!s.lang || x.languages.includes(s.lang)) &&
    (!s.country || x.countries.includes(s.country)) &&
    (!s.trailer || x._hasVideo) &&
    s.people.every(p => p.role === 'any'
      ? Object.values(x._ids).some(set => set.has(p.id))
      : x._ids[p.role]?.has(p.id)));
}
const SORTS = {
  rank: (a, b) => a.rank - b.rank,
  rating: (a, b) => b.rating - a.rating || b.votes - a.votes,
  votes: (a, b) => b.votes - a.votes,
  new: (a, b) => (b.year ?? 0) - (a.year ?? 0) || a.rank - b.rank,
  old: (a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.rank - b.rank,
  title: (a, b) => a.title.localeCompare(b.title),
};

/* ---------- rendering ---------- */
function shot(x, big) {
  const t = x.trailer, title = esc(x.title);
  let img;
  if (t?.thumb) img = `<img src="${esc(t.thumb)}" alt="Trailer still: ${title}" loading="lazy" data-fallback="${esc(x.poster || '')}">`;
  else if (x.poster) img = `<img class="bgblur" src="${esc(x.poster)}" alt="" loading="lazy"><img class="poster" src="${esc(x.poster)}" alt="Poster: ${title}" loading="lazy">`;
  else img = `<div class="noimg">${title}</div>`;
  const play = x._hasVideo ? `<span class="play"><i></i>${esc(t?.duration || 'Trailer')}</span>` : '';
  return `<div class="shot">${img}<span class="num"><small>#</small>${x.rank}</span>${play}</div>`;
}
const names = (arr, n) => (arr || []).slice(0, n).map(p => esc(p.name)).join(', ');
function card(x) {
  const lead = tab === 'series' ? (x.creators?.length ? x.creators : x.cast) : x.directors;
  const leadLabel = tab === 'series' ? (x.creators?.length ? 'Created by' : 'Starring') : 'Dir.';
  const yr = years(x, '');
  const cast = tab === 'series' && !x.creators?.length ? '' : names(x.cast, 3);
  const m = marks[x.id];
  return `<article class="frame${m ? ` m-${m}` : ''}" tabindex="0" data-id="${esc(x.id)}" aria-label="${esc(x.title)}">
    ${shot(x)}${markBar(x)}
    <div class="meta">
      <h3>${esc(x.title)} <span>${esc(yr ?? '')}</span></h3>
      <div class="line"><span class="star">★ <b>${x.rating.toFixed(1)}</b></span><span>${fmtVotes(x.votes)} votes</span>
        ${x.runtime ? `<span>${fmtRuntime(x.runtime)}</span>` : ''}${x.type === 'tvMiniSeries' ? '<span>Mini-series</span>' : ''}</div>
      ${lead?.length ? `<div class="people">${leadLabel} <b>${names(lead, 2)}</b>${cast ? ` · ${cast}` : ''}</div>` : ''}
      <div class="tags">${x.genres.map(g => `<span class="tag">${esc(g)}</span>`).join('')}${x.languages[0] ? `<span class="tag">${esc(x.languages[0])}</span>` : ''}</div>
    </div></article>`;
}

function renderPage() {
  const grid = $('#grid');
  grid.insertAdjacentHTML('beforeend', results.slice(shown, shown + PAGE).map(card).join(''));
  shown = Math.min(results.length, shown + PAGE);
}

function render() {
  const d = DATA[tab], s = STATE[tab];
  results = filtered().sort(SORTS[sort]);
  shown = 0;
  $('#grid').innerHTML = '';
  $('#grid').className = 'grid' + (view === 'list' ? ' list' : '');
  renderPage();
  $('#empty').hidden = results.length > 0;
  $('#status').innerHTML = `<b>${results.length.toLocaleString()}</b> of ${d.items.length.toLocaleString()} ${tab}`;

  // genre chips with counts in the current result set (ignoring the genre filter itself)
  const counts = new Map();
  for (const x of filtered({ genres: true })) {
    if ([...s.genres].every(g => x.genres.includes(g))) x.genres.forEach(g => counts.set(g, (counts.get(g) || 0) + 1));
  }
  $('#genres').innerHTML = d.genres.map(([g]) =>
    `<button class="chip${s.genres.has(g) ? ' on' : ''}${counts.get(g) ? '' : ' zero'}" data-genre="${esc(g)}">${esc(g)}<span class="n">${counts.get(g) || 0}</span></button>`).join('');

  // decades
  const decs = [...new Set(d.items.map(x => Math.floor((x.year || 2000) / 10) * 10))].sort();
  $('#decades').innerHTML = decs.map(dc =>
    `<button class="chip${s.yFrom === dc && s.yTo === dc + 9 ? ' on' : ''}" data-decade="${dc}">${dc}s</button>`).join('');

  // active filter chips
  const act = [];
  if (s.mine) act.push(`<button class="chip on x" data-clear="mine">${MINE[s.mine].label}</button>`);
  if (s.q) act.push(`<button class="chip on x" data-clear="q">“${esc(s.q)}”</button>`);
  s.people.forEach((p, i) => act.push(`<button class="chip on x" data-clear="person" data-i="${i}">${esc(p.name)}${p.role !== 'any' ? ` · ${esc(ROLES[p.role])}` : ''}</button>`));
  s.genres.forEach(g => act.push(`<button class="chip on x" data-clear="genre" data-g="${esc(g)}">${esc(g)}</button>`));
  if (s.yFrom != null || s.yTo != null) act.push(`<button class="chip on x" data-clear="year">${s.yFrom ?? '…'}–${s.yTo ?? '…'}</button>`);
  if (s.rMin > 0) act.push(`<button class="chip on x" data-clear="rating">★ ${s.rMin.toFixed(1)}+</button>`);
  if (s.lang) act.push(`<button class="chip on x" data-clear="lang">${esc(s.lang)}</button>`);
  if (s.country) act.push(`<button class="chip on x" data-clear="country">${esc(s.country)}</button>`);
  if (s.trailer) act.push(`<button class="chip on x" data-clear="trailer">Has trailer</button>`);
  $('#active').innerHTML = act.join('');
  $('#fcount').textContent = act.length ? `(${act.length})` : '';
  renderMine();
  $('#person-chips').innerHTML = s.people.map((p, i) =>
    `<button class="chip on x" data-clear="person" data-i="${i}">${esc(p.name)}${p.role !== 'any' ? ` · ${esc(ROLES[p.role])}` : ''}</button>`).join('');
}

function renderMine() {
  const s = STATE[tab], counts = { want: 0, seen: 0, skip: 0, none: 0 };
  for (const x of filtered({ mine: true })) counts[marks[x.id] || 'none']++;
  $('#mine').innerHTML = Object.entries(MINE).map(([k, v]) =>
    `<button class="chip mine-${k}${s.mine === k ? ' on' : ''}${counts[k] ? '' : ' zero'}" data-mine="${k}">${v.label}<span class="n">${counts[k]}</span></button>`).join('');
  $('#hide-skip').checked = hideSkip;
  $('#hide-skip').disabled = !!s.mine;
}

function syncControls() {
  const d = DATA[tab], s = STATE[tab];
  $('#q').value = s.q;
  $('#y-from').value = s.yFrom ?? ''; $('#y-to').value = s.yTo ?? '';
  $('#r-min').value = s.rMin; $('#r-out').textContent = s.rMin > 0 ? `★ ${s.rMin.toFixed(1)}+` : 'any';
  $('#has-trailer').checked = s.trailer;
  $('#lang').innerHTML = `<option value="">All languages</option>` + d.langs.map(([l, n]) => `<option value="${esc(l)}">${esc(l)} (${n})</option>`).join('');
  $('#country').innerHTML = `<option value="">All countries</option>` + d.countries.map(([c, n]) => `<option value="${esc(c)}">${esc(c)} (${n})</option>`).join('');
  $('#lang').value = s.lang; $('#country').value = s.country;
  $('#sort').value = sort;
  document.querySelectorAll('.view-toggle button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  document.querySelectorAll('.tabs a').forEach(a => { a.classList.toggle('on', a.dataset.tab === tab); a.setAttribute('aria-selected', a.dataset.tab === tab); });
  const isM = tab === 'movies';
  $('#headline').textContent = `The ${d.items.length.toLocaleString()} highest-rated ${isM ? 'films' : 'TV series'}`;
  $('#subline').textContent = `Ranked by IMDb weighted rating · min. ${isM ? '25,000' : '15,000'} votes · data ${d.generated}`;
  $('#gen').textContent = `Data built ${d.generated}.`;
  $('#reel').innerHTML = d.items.slice(0, 10).map(card).join('');
}

/* ---------- detail ---------- */
let current = null;
function playerHTML(x, src) {
  if (src?.kind === 'imdb') return `<iframe src="https://www.imdb.com/video/embed/${esc(src.id)}/?autoplay=true" allow="autoplay; fullscreen; encrypted-media" allowfullscreen title="Trailer"></iframe>`;
  if (src?.kind === 'yt') return `<iframe src="https://www.youtube-nocookie.com/embed/${esc(src.id)}?autoplay=1&rel=0" allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen title="Trailer"></iframe>`;
  return '';
}
function credit(role, label, x, withRole) {
  const list = x[role] || [];
  if (!list.length) return '';
  return `<div><h4>${esc(label)}</h4><ul>${list.map(p =>
    `<li><button data-person="${esc(p.id)}" data-name="${esc(p.name)}" data-role="${role}" title="Show all ${esc(tab)} with ${esc(p.name)}">${esc(p.name)}</button>${
      withRole && (p.role || p.job) ? ` <span>${esc(p.role || p.job)}</span>` : ''}</li>`).join('')}</ul></div>`;
}
function openDetail(id, push = true) {
  const x = DATA[tab].items.find(i => i.id === id);
  if (!x) return;
  current = x;
  const t = x.trailer;
  const sources = [];
  if (t) sources.push({ kind: 'imdb', id: t.id, label: 'IMDb trailer' });
  if (x.youtube) sources.push({ kind: 'yt', id: x.youtube, label: 'YouTube' });
  const cover = t?.thumb || x.posterLarge || x.poster;
  const yr = years(x, 'present');
  const ytSearch = `https://www.youtube.com/results?search_query=${encodeURIComponent(`${x.title} ${x.year} official trailer`)}`;
  const isS = tab === 'series';
  $('#d-body').innerHTML = `
    <button class="d-close" aria-label="Close">✕</button>
    <div class="player" id="player">
      ${cover ? `<img class="cover" src="${esc(cover)}" alt="">` : ''}
      ${sources.length ? `<button class="bigplay" aria-label="Play trailer" data-src="0"></button>` :
        `<div class="nov"><div>No trailer on file.<br><a class="btn primary" href="${ytSearch}" target="_blank" rel="noopener">Search YouTube</a></div></div>`}
    </div>
    ${sources.length ? `<div class="src-bar"><span class="muted">Play from</span>${sources.map((s, i) =>
      `<button class="chip" data-src="${i}">${esc(s.label)}</button>`).join('')}
      <a class="link" href="${ytSearch}" target="_blank" rel="noopener">Find on YouTube ↗</a></div>` : ''}
    <div class="d-main">
      <div class="d-poster">${x.posterLarge ? `<img src="${esc(x.posterLarge)}" alt="Poster: ${esc(x.title)}">` : ''}</div>
      <div>
        <h2 class="d-title">${esc(x.title)}</h2>
        ${x.originalTitle ? `<p class="d-orig">${esc(x.originalTitle)}</p>` : ''}
        <div class="d-facts"><span class="d-rank">#${x.rank}</span>
          <span class="star">★ <b>${x.rating.toFixed(1)}</b></span><span>${x.votes.toLocaleString()} votes</span>
          <span>${esc(yr ?? '')}</span>${x.runtime ? `<span>${fmtRuntime(x.runtime)}${isS ? ' / ep' : ''}</span>` : ''}
          ${x.type === 'tvMiniSeries' ? '<span>Mini-series</span>' : ''}</div>
        ${markBar(x, true)}
        <div class="chips" style="margin-bottom:14px">${x.genres.map(g => `<button class="chip" data-genre-go="${esc(g)}">${esc(g)}</button>`).join('')}
          ${x.languages.map(l => `<button class="chip" data-lang-go="${esc(l)}">${esc(l)}</button>`).join('')}
          ${x.countries.map(c => `<span class="chip">${esc(c)}</span>`).join('')}</div>
        ${x.plot ? `<p class="d-plot clamp" id="d-plot">${esc(x.plot)}</p>${x.plot.length > 420 ? '<button class="link more" id="d-more">More</button>' : ''}` : ''}
        <div class="credits">
          ${credit('creators', 'Created by', x, false)}
          ${credit('directors', isS ? 'Directors' : (x.directors.length > 1 ? 'Directors' : 'Director'), x, false)}
          ${credit('cast', 'Cast', x, true)}
          ${credit('writers', 'Writers', x, true)}
          ${credit('music', 'Music', x, false)}
          ${credit('lyrics', 'Lyrics', x, false)}
          ${credit('singers', 'Singers & performers', x, false)}
          ${credit('producers', 'Producers', x, true)}
          ${credit('cinematography', 'Cinematography', x, false)}
          ${credit('editing', 'Editing', x, false)}
        </div>
        <div class="d-links">
          <a class="btn" href="https://www.imdb.com/title/${esc(x.id)}/" target="_blank" rel="noopener">IMDb ↗</a>
          <a class="btn" href="https://www.imdb.com/title/${esc(x.id)}/fullcredits" target="_blank" rel="noopener">Full credits ↗</a>
          <a class="btn" href="https://www.imdb.com/title/${esc(x.id)}/soundtrack" target="_blank" rel="noopener">Soundtrack & singers ↗</a>
          ${x.wiki ? `<a class="btn" href="https://en.wikipedia.org/wiki/${encodeURIComponent(x.wiki)}" target="_blank" rel="noopener">Wikipedia ↗</a>` : ''}
        </div>
      </div>
    </div>
    ${x.videos?.length > 1 ? `<div class="vids">${x.videos.map(v =>
      `<button data-vid="${esc(v.id)}">${v.thumb ? `<img src="${esc(v.thumb)}" alt="" loading="lazy">` : ''}<span>${esc(v.title || 'Video')} · ${esc(v.duration || '')}</span></button>`).join('')}</div>` : ''}`;
  $('#d-body').dataset.sources = JSON.stringify(sources);
  const dlg = $('#detail');
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
  if (push) history.pushState(null, '', `#${tab}/${x.id}`);
}
function play(src) {
  $('#player').innerHTML = playerHTML(current, src);
  document.querySelectorAll('.src-bar .chip').forEach((c, i) => c.classList.toggle('on', JSON.parse($('#d-body').dataset.sources)[i]?.id === src.id));
  document.querySelectorAll('.vids button').forEach(b => b.classList.toggle('on', b.dataset.vid === src.id));
}
function closeDetail() {
  const dlg = $('#detail');
  if (dlg.open) dlg.close();
}

/* ---------- routing ---------- */
async function route() {
  const [t, id] = (location.hash.slice(1) || 'movies').split('/');
  const nextTab = t === 'series' ? 'series' : 'movies';
  try { await load(nextTab); } catch (e) { $('#status').textContent = e.message; return; }
  if (nextTab !== tab || !$('#grid').children.length) {
    tab = nextTab; syncControls(); render();
  }
  if (id) openDetail(id, false);
  else closeDetail();
}

/* ---------- events ---------- */
const S = () => STATE[tab];
const rerender = () => { render(); };
let qTimer;
$('#q').addEventListener('input', e => { clearTimeout(qTimer); qTimer = setTimeout(() => { S().q = e.target.value; rerender(); }, 140); });
$('#y-from').addEventListener('change', e => { S().yFrom = e.target.value ? +e.target.value : null; rerender(); });
$('#y-to').addEventListener('change', e => { S().yTo = e.target.value ? +e.target.value : null; rerender(); });
$('#r-min').addEventListener('input', e => { S().rMin = +e.target.value; $('#r-out').textContent = S().rMin > 0 ? `★ ${S().rMin.toFixed(1)}+` : 'any'; rerender(); });
$('#lang').addEventListener('change', e => { S().lang = e.target.value; rerender(); });
$('#country').addEventListener('change', e => { S().country = e.target.value; rerender(); });
$('#has-trailer').addEventListener('change', e => { S().trailer = e.target.checked; rerender(); });
$('#hide-skip').addEventListener('change', e => { hideSkip = e.target.checked; store.set('ts.hideSkip', hideSkip); rerender(); });
$('#export').addEventListener('click', exportMarks);
$('#import').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importMarks(f); });
// keep several open tabs in step
window.addEventListener('storage', e => {
  if (e.key === 'ts.marks') { marks = store.get('ts.marks', {}); if (DATA[tab]) render(); }
});
$('#sort').addEventListener('change', e => { sort = e.target.value; store.set('ts.sort', sort); rerender(); });
document.querySelector('.view-toggle').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  view = b.dataset.view; store.set('ts.view', view); syncControls(); render();
});
const resetAll = () => { STATE[tab] = fresh(); syncControls(); render(); };
$('#reset').addEventListener('click', resetAll);
$('#reset2').addEventListener('click', resetAll);
$('#open-filters').addEventListener('click', () => $('#filters').classList.add('open'));
$('#close-filters').addEventListener('click', () => $('#filters').classList.remove('open'));

document.addEventListener('click', e => {
  const g = e.target.closest('[data-genre]');
  if (g) { const s = S(); s.genres.has(g.dataset.genre) ? s.genres.delete(g.dataset.genre) : s.genres.add(g.dataset.genre); return rerender(); }
  const dc = e.target.closest('[data-decade]');
  if (dc) { const s = S(), v = +dc.dataset.decade; if (s.yFrom === v && s.yTo === v + 9) { s.yFrom = s.yTo = null; } else { s.yFrom = v; s.yTo = v + 9; } syncControls(); return rerender(); }
  const c = e.target.closest('[data-clear]');
  if (c) {
    const s = S();
    ({ q: () => s.q = '', person: () => s.people.splice(+c.dataset.i, 1), genre: () => s.genres.delete(c.dataset.g),
       year: () => s.yFrom = s.yTo = null, rating: () => s.rMin = 0, lang: () => s.lang = '', country: () => s.country = '',
       trailer: () => s.trailer = false, mine: () => s.mine = '' })[c.dataset.clear]();
    syncControls(); return rerender();
  }
  const mk = e.target.closest('[data-mark]');
  if (mk) return setMark(mk.dataset.mid, mk.dataset.mark);
  const mn = e.target.closest('[data-mine]');
  if (mn) { const s = S(); s.mine = s.mine === mn.dataset.mine ? '' : mn.dataset.mine; return rerender(); }
  const card = e.target.closest('.frame');
  if (card) return openDetail(card.dataset.id);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.classList?.contains('frame')) openDetail(e.target.dataset.id);
  if (e.key === '/' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); $('#q').focus(); }
});
// broken trailer thumbs fall back to the poster
document.addEventListener('error', e => {
  const img = e.target;
  if (img.tagName === 'IMG' && img.dataset.fallback) { const f = img.dataset.fallback; delete img.dataset.fallback; img.src = f; img.style.objectFit = 'contain'; }
}, true);

// detail dialog interactions
const dlg = $('#detail');
dlg.addEventListener('click', e => {
  if (e.target === dlg || e.target.closest('.d-close')) { history.pushState(null, '', `#${tab}`); return closeDetail(); }
  if (e.target.id === 'd-more') { const pl = $('#d-plot'); pl.classList.toggle('clamp'); e.target.textContent = pl.classList.contains('clamp') ? 'More' : 'Less'; return; }
  const srcBtn = e.target.closest('[data-src]');
  if (srcBtn) return play(JSON.parse($('#d-body').dataset.sources)[+srcBtn.dataset.src]);
  const vid = e.target.closest('[data-vid]');
  if (vid) { $('#player').scrollIntoView({ behavior: 'smooth' }); return play({ kind: 'imdb', id: vid.dataset.vid }); }
  const p = e.target.closest('[data-person]');
  if (p) {
    const s = S();
    if (!s.people.some(x => x.id === p.dataset.person)) s.people.push({ id: p.dataset.person, name: p.dataset.name, role: p.dataset.role });
    history.pushState(null, '', `#${tab}`); closeDetail(); syncControls(); render(); window.scrollTo({ top: $('.layout').offsetTop - 70 });
    return;
  }
  const gg = e.target.closest('[data-genre-go]');
  if (gg) { S().genres.add(gg.dataset.genreGo); history.pushState(null, '', `#${tab}`); closeDetail(); render(); return; }
  const lg = e.target.closest('[data-lang-go]');
  if (lg) { S().lang = lg.dataset.langGo; history.pushState(null, '', `#${tab}`); closeDetail(); syncControls(); render(); }
});
dlg.addEventListener('close', () => {
  $('#d-body').innerHTML = '';   // stops playback
  if (location.hash.includes('/')) history.pushState(null, '', `#${tab}`);
});

// person autocomplete
const pq = $('#person-q'), pl = $('#person-list');
let acItems = [], acIdx = 0;
function acRender() {
  const q = pq.value.trim().toLowerCase(), role = $('#person-role').value;
  if (q.length < 2) { pl.hidden = true; return; }
  acItems = DATA[tab].people
    .filter(p => p.key.includes(q) && (role === 'any' || p.roles[role]))
    .map(p => ({ p, score: (p.key.startsWith(q) || p.key.includes(' ' + q) ? 1000 : 0) + (role === 'any' ? p.n : p.roles[role]) }))
    .sort((a, b) => b.score - a.score).slice(0, 10).map(o => o.p);
  acIdx = 0;
  pl.innerHTML = acItems.length ? acItems.map((p, i) => {
    const top = Object.entries(p.roles).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r]) => ROLES[r]).join(', ');
    return `<li role="option" data-i="${i}" aria-selected="${i === acIdx}">${esc(p.name)}<small>${esc(top)} · ${role === 'any' ? p.n : p.roles[role]}</small></li>`;
  }).join('') : `<li aria-disabled="true"><small>No match</small></li>`;
  pl.hidden = false;
}
function acPick(i) {
  const p = acItems[i]; if (!p) return;
  const role = $('#person-role').value;
  if (!S().people.some(x => x.id === p.id && x.role === role)) S().people.push({ id: p.id, name: p.name, role });
  pq.value = ''; pl.hidden = true; render();
}
pq.addEventListener('input', acRender);
$('#person-role').addEventListener('change', acRender);
pq.addEventListener('keydown', e => {
  if (pl.hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); acIdx = (acIdx + (e.key === 'ArrowDown' ? 1 : -1) + acItems.length) % acItems.length;
    pl.querySelectorAll('li').forEach((li, i) => li.setAttribute('aria-selected', i === acIdx));
  } else if (e.key === 'Enter') { e.preventDefault(); acPick(acIdx); }
  else if (e.key === 'Escape') pl.hidden = true;
});
pl.addEventListener('mousedown', e => { const li = e.target.closest('li[data-i]'); if (li) { e.preventDefault(); acPick(+li.dataset.i); } });
pq.addEventListener('blur', () => setTimeout(() => pl.hidden = true, 150));

// infinite scroll
const io = new IntersectionObserver(es => { if (es[0].isIntersecting && shown < results.length) renderPage(); }, { rootMargin: '1200px' });
io.observe($('#sentinel'));

window.addEventListener('hashchange', route);
window.addEventListener('popstate', route);

// counts on tabs (series loads lazily)
(async () => {
  await route();
  for (const t of ['movies', 'series']) {
    try { const d = await load(t); $(`#count-${t}`).textContent = d.items.length.toLocaleString(); } catch {}
  }
})();
}
