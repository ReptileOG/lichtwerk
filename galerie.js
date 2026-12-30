'use strict';
/* ================================================================
   Connection to the Windows app (Bruecke.cs)
   ================================================================ */
const NAT = !!window.chrome?.webview, WEB = !NAT && !!window.indexedDB, FBASE = 'https://lichtwerk-datei.invalid/';
let natId = 0; const natWait = new Map();
function nat(cmd, args = {}, objs) {
  if (WEB) return webCmd(cmd, args);
  return new Promise((res, rej) => {
    const id = ++natId, m = { id, cmd, ...args }; natWait.set(id, { res, rej });
    if (objs) chrome.webview.postMessageWithAdditionalObjects(m, objs); else chrome.webview.postMessage(m);
  });
}
if (NAT) chrome.webview.addEventListener('message', async e => {
  const m = e.data;
  if (m.ereignis === 'schliessen') { try { await catFlush(); } finally { nat('tschuess'); } return; }
  const w = natWait.get(m.id); if (!w) return; natWait.delete(m.id);
  m.ok ? w.res(m.r) : w.rej(new Error(m.err));
});
const natUrl = (what, q) => FBASE + what + '?' + Object.entries(q).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
async function natFetch(url, opt) { if (WEB) return webFetch(url, opt); const r = await fetch(url, opt); if (!r.ok) throw new Error(await r.text()); return r; }
async function natWrite(path, blob, unique) {
  const q = { p: path }; if (unique) q.neu = 1;
  return (await natFetch(natUrl('schreiben', q), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: await blob.arrayBuffer() })).json();
}
async function blobOf(x) { return x.file || (await natFetch(natUrl('datei', { p: x.path }))).blob(); }
async function headOf(x) { return x.file ? x.file.slice(0, 131072).arrayBuffer() : (await natFetch(natUrl('datei', { p: x.path, n: 131072 }))).arrayBuffer(); }
const low = p => p.toLowerCase();
const samePath = (a, b) => !!a && !!b && low(a) === low(b);
const dirOf = p => p.slice(0, p.lastIndexOf('\\'));

async function resolveFiles(files) {
  if (!NAT) return files.map(f => WEB ? { ...ofFile(f), path: 'Fotos\\' + f.size + '\\' + f.name } : ofFile(f));
  const out = [];
  for (let i = 0; i < files.length; i += 50) {
    const part = files.slice(i, i + 50); let r = [];
    try { r = await nat('pfade', {}, part); } catch (e) { console.warn(e); }
    part.forEach((f, k) => r[k] ? out.push(...r[k]) : out.push(ofFile(f)));
  }
  return out;
}

/* ---------- EXIF (JPEG): capture time and exposure ---------- */
function readExif(buf) {
  const v = new DataView(buf), r = {}; if (v.byteLength < 12 || v.getUint16(0) !== 0xFFD8) return r;
  try {
    for (let p = 2; p + 4 < v.byteLength;) {
      const mk = v.getUint16(p), len = v.getUint16(p + 2);
      if (mk === 0xFFE1 && v.getUint32(p + 4) === 0x45786966) {
        const t = p + 10, le = v.getUint16(t) === 0x4949, u16 = o => v.getUint16(o, le), u32 = o => v.getUint32(o, le);
        const ifd = o => { const m = {}; for (let i = 0, n = u16(o); i < n; i++) { const e = o + 2 + i * 12; m[u16(e)] = e; } return m; };
        const rat = e => { const o = t + u32(e + 8), d = u32(o + 4); return d ? u32(o) / d : 0; };
        const i0 = ifd(t + u32(t + 4)), txt = e => { const n = u32(e + 4), o = n > 4 ? t + u32(e + 8) : e + 8; let s = ''; for (let i = 0; i < Math.min(n, 100); i++) { const c = v.getUint8(o + i); if (!c) break; s += String.fromCharCode(c); } return s.trim(); };
        if (i0[0x10F]) r.make = txt(i0[0x10F]); if (i0[0x110]) r.model = txt(i0[0x110]); if (!i0[0x8769]) return r;
        const x = ifd(t + u32(i0[0x8769] + 8));
        if (x[0x9003]) {
          let s = ''; const o = t + u32(x[0x9003] + 8); for (let i = 0; i < 19; i++) s += String.fromCharCode(v.getUint8(o + i));
          const m = s.match(/^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/); if (m && +m[1]) r.taken = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
        }
        if (x[0x829A]) r.exp = rat(x[0x829A]); if (x[0x829D]) r.f = rat(x[0x829D]); if (x[0x8827]) r.iso = u16(x[0x8827] + 8); if (x[0x920A]) r.mm = rat(x[0x920A]); if (x[0xA434]) r.lens = txt(x[0xA434]);
        return r;
      }
      if (mk === 0xFFDA || (mk & 0xFF00) !== 0xFF00) return r;
      p += 2 + len;
    }
  } catch { }
  return r;
}

/* ================================================================
   Catalogue: remembers every picture that was edited, exported or added.
   Pictures themselves stay where they are on the disk.
   photo: { id, path, name, size, mtime, taken, w, h, added, edited, rating, kind: original|export|hdr, keep, albums[], s: settings|null, sv, tv }
   ================================================================ */
let CAT = { v: 1, photos: [], albums: [], sort: 'edited', dir: -1, cell: 200 };
const byPath = new Map(), stats = new Map();
let catReady = false, catT = 0, catDirty = false;
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const inGallery = p => !!(p.s || p.rej || p.versions?.length || p.kind !== 'original' || p.keep || p.rating || p.albums.length);
const live = new Map();                              // id -> { missing, tfail }: state of this session, not saved
const st = p => { let x = live.get(p.id); if (!x) live.set(p.id, x = {}); return x; };

function catSave() { if (!catReady) return; catDirty = true; clearTimeout(catT); catT = setTimeout(() => catFlush(), 400); }
async function catFlush() {
  clearTimeout(catT); if (!catReady || !catDirty) return; catDirty = false;
  try { await nat('speichern', { json: JSON.stringify(CAT) }); }
  catch (e) { catDirty = true; toast('Die Galerie konnte nicht gespeichert werden: ' + e.message, 5000); }
}
async function catLoad() {
  let r; try { r = await nat('init'); } catch (e) { toast('Die Galerie konnte nicht gelesen werden: ' + e.message, 6000); return; }
  const parse = t => { try { const o = JSON.parse(t); return Array.isArray(o?.photos) && Array.isArray(o?.albums) ? o : null; } catch { return null; } };
  const o = parse(r.katalog) || parse(r.sicherung);
  if (o) Object.assign(CAT, o);
  else if (r.katalog) { await nat('defekt'); toast('Die Galeriedatei war beschädigt. Lichtwerk beginnt neu und hat eine Kopie aufgehoben.', 6000); }
  for (const p of CAT.photos) byPath.set(low(p.path), p);
  catReady = true;
}
/** catalogue entry for a file on disk; recognises a moved file by name and size */
function catLookup(f) {
  if (!f.path || !catReady) return null;
  const p = byPath.get(low(f.path)); if (p) return p;
  const moved = CAT.photos.find(q => q.name === f.name && q.size === f.size && st(q).missing);
  if (moved) { relink(moved, f); return moved; }
  return null;
}
function relink(p, f) { byPath.delete(low(p.path)); Object.assign(p, { path: f.path, name: f.name, size: f.size, mtime: f.mtime }); byPath.set(low(p.path), p); st(p).missing = false; st(p).tfail = false; catSave(); }
function catAdd(f, more = {}) {
  let p = byPath.get(low(f.path));
  if (!p) {
    p = { id: newId(), path: f.path, name: f.name, size: f.size, mtime: f.mtime, added: Date.now(), edited: 0, rating: 0, kind: 'original', albums: [], s: null, sv: 1, tv: 0 };
    CAT.photos.push(p); byPath.set(low(p.path), p); if (WEB && f.file) webKeep(p, f.file);
  }
  Object.assign(p, more); catSave(); return p;
}
function catRemove(ps) {
  const set = new Set(ps); CAT.photos = CAT.photos.filter(p => !set.has(p));
  for (const p of ps) { byPath.delete(low(p.path)); gsel.delete(p.id); live.delete(p.id); }
  if (WEB && ps.length) nat('dateiWeg', { paths: ps.map(p => p.path) }).catch(() => {});
  if (ps.length) nat('vorschauWeg', { ids: ps.map(p => p.id) }).catch(() => {});
  catSave();
}
const prune = p => { if (!inGallery(p)) catRemove([p]); };
const catOf = item => item?.path && catReady ? byPath.get(low(item.path)) : null;

/** called whenever the edit of an opened photo changes */
function catPersist(item) {
  if (!item.path || !catReady) return;
  if (isEdited(item.settings)) { const p = catAdd(item); p.s = structuredClone(item.settings); p.edited = Date.now(); p.sv++; }
  else { const p = catOf(item); if (p?.s) { p.s = null; p.sv++; catSave(); prune(p); } }
}
function rateItem(item, n) {
  if (!item.path || !catReady) { toast('Bewertungen gibt es nur für Dateien auf diesem Gerät.'); return; }
  const p = catAdd(item); p.rating = n; prune(p); toast(n ? '★'.repeat(n) + '☆'.repeat(5 - n) : 'Bewertung entfernt.', 1200);
}

/* ---------- previews ---------- */
const TH = 480;
function thumbSize(w, h) { const s = Math.min(1, TH / Math.min(w, h), 1100 / Math.max(w, h)); return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))]; }
async function saveThumb(p, src) {
  const sv = p.sv, [w, h] = thumbSize(src.width, src.height), c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, w, h);
  const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.86));
  await natFetch(natUrl('vorschau', { id: p.id }), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: await b.arrayBuffer() });
  p.tv = sv; p.tw = w; p.th = h; st(p).tfail = false; catSave(); updateCell(p);
}
const thumbUrl = p => natUrl('vorschau', { id: p.id, v: p.tv });
/** preview of the photo that is loaded in the editor right now */
function galThumb(item) {
  const p = catOf(item); if (!p || p.tv === p.sv) return;
  const [ow, oh] = outSize(item.settings), [w, h] = thumbSize(ow, oh);
  p.w = Math.round(ow); p.h = Math.round(oh);
  saveThumb(p, renderToCanvas(w, h, effective(item.settings))).catch(e => console.warn(e));
}
/** faster strip preview when the gallery already has one */
async function stripBlob(item) { if (WEB && item.file && !catOf(item)?.tv) return item.file; const p = catOf(item); if (p && p.tv) try { return await (await natFetch(thumbUrl(p))).blob(); } catch { }
  return item.path ? (await natFetch(natUrl('datei', { p: item.path, klein: 1 }))).blob() : blobOf(item); }

let thumbRun = false;
async function thumbWork() {
  if (thumbRun || !galOpen) return; thumbRun = true;
  try {
    while (galOpen && !hdrBusy && !showOpen) {
      const p = shown.find(q => q.tv !== q.sv && !st(q).tfail && !st(q).missing); if (!p) break;
      try {
        if (p.taken === undefined) p.taken = (await infoOf({ path: p.path })).taken || 0;
        if (p.s) {
          const it = { id: ++uid, name: p.name, path: p.path, size: p.size, settings: Object.assign(D(), structuredClone(p.s)) };
          busy(false);
          if (!await loadSource(it, ++selTok)) continue;
          const [ow, oh] = outSize(it.settings), [w, h] = thumbSize(ow, oh); p.w = Math.round(ow); p.h = Math.round(oh);
          await saveThumb(p, renderToCanvas(w, h, effective(it.settings)));
        } else {
          const b = await createImageBitmap(await blobOf(p), { imageOrientation: 'from-image' }); p.w = b.width; p.h = b.height;
          try { await saveThumb(p, b); } finally { b.close(); }
        }
      } catch (e) { console.warn(p.name, e); st(p).tfail = true; updateCell(p); }
      await new Promise(r => setTimeout(r));
    }
  } finally { thumbRun = false; }
}

/* ---------- export ---------- */
function exportAllowed(path) {
  if (lib.some(it => samePath(it.path, path))) return false;
  const p = byPath.get(low(path)); return !p || (p.kind === 'export' && !p.s);
}
async function exportDone(item, f, cnv) {
  if (!catReady) return; const src = catOf(item);
  const p = catAdd(f, { size: f.size, mtime: f.mtime, name: f.name, kind: 'export', edited: Date.now(), w: cnv.width, h: cnv.height, taken: src?.taken || (await infoOf(item)).taken || 0 });
  p.sv++; for (const a of src?.albums || []) if (!p.albums.includes(a)) p.albums.push(a);
  st(p).missing = false; await saveThumb(p, cnv).catch(e => console.warn(e));
}

/* ================================================================
   Gallery view
   ================================================================ */
let galOpen = false, view = 'all', query = '', shown = [], anchor = null, dragSel = false;
const gsel = new Set();
const VIEWS = [['all', 'Alle Fotos', p => true], ['edited', 'Bearbeitet', p => !!p.s], ['export', 'Exportiert', p => p.kind === 'export'], ['hdr', 'HDR', p => p.kind === 'hdr'],
  ['rated', 'Bewertet', p => p.rating > 0], ['loose', 'Ohne Album', p => !p.albums.length], ['rej', 'Aussortiert', p => p.rej]];
const SORTS = [['edited', 'Zuletzt bearbeitet'], ['taken', 'Aufnahmedatum'], ['added', 'Hinzugefügt'], ['name', 'Name'], ['rating', 'Bewertung']];
const G = $('#gal');
G.innerHTML = `
  <nav id="gNav"><div id="gViews"></div>
    <div class="gh"><span>Alben</span><button id="gNew" title="Neues Album">+</button></div><div id="gAlbums"></div></nav>
  <div id="gMain">
    <div id="gBar"><h2 id="gTitle"></h2><span id="gCount"></span><div class="spacer"></div>
      <input type="search" id="gSearch" placeholder="Name suchen" spellcheck="false">
      <select id="gSort" title="Sortieren nach">${SORTS.map(s => `<option value="${s[0]}">${s[1]}</option>`).join('')}</select>
      <button class="btn icon" id="gDir"></button>
      <input type="range" id="gCell" min="110" max="380" step="10" title="Größe der Vorschaubilder">
      <button class="btn" id="gShow" title="Vollbild und Diashow (Leertaste)">Vollbild</button><button class="btn" id="gImport" title="Fotos zur Galerie hinzufügen, ohne sie zu bearbeiten">Fotos hinzufügen</button></div>
    <div id="gGrid"></div>
    <div id="gEmpty" hidden></div>
    <div id="gSel" hidden><b id="gSelN"></b><div id="gStars"></div>
      <button class="btn primary" data-a="open">Bearbeiten</button><button class="btn" data-a="view" title="Vollbild (Leertaste)">Ansehen</button><button class="btn" data-a="copy" title="Bearbeitung dieses Fotos kopieren">Kopieren</button><button class="btn" data-a="paste" title="Kopierte Bearbeitung übertragen (ohne Zuschnitt und Masken)">Übertragen</button><button class="btn" data-a="album">Album …</button><button class="btn" data-a="hdr">HDR-Blend</button>
      <button class="btn" data-a="show">Im Explorer zeigen</button><button class="btn" data-a="relink">Datei suchen …</button><button class="btn" data-a="unalbum">Aus Album entfernen</button><button class="btn" data-a="rej" title="Aussortieren oder wieder aufnehmen (X)">Aussortieren</button><button class="btn" data-a="remove">Entfernen</button>
      <button class="btn icon" data-a="none" title="Auswahl aufheben (Esc)">×</button></div>
  </div>`;

const ps = () => CAT.photos.filter(p => inGallery(p));
const albumOf = v => v.startsWith('a:') ? CAT.albums.find(a => a.id === v.slice(2)) : null;
function inView(v) {
  if (v === 'missing') return ps().filter(p => st(p).missing);
  const a = albumOf(v), f = a ? p => p.albums.includes(a.id) : (VIEWS.find(x => x[0] === v) || VIEWS[0])[2];
  return ps().filter(p => !st(p).missing && !!p.rej === (v === 'rej') && f(p));
}
function sorted(l) {
  const k = CAT.sort, d = CAT.dir, nm = (a, b) => a.name.localeCompare(b.name, 'de', { numeric: true });
  const val = k === 'taken' ? p => p.taken || p.mtime : k === 'edited' ? p => p.edited || p.added : p => p[k] || 0;
  return l.sort((a, b) => k === 'name' ? d * nm(a, b) : d * (val(a) - val(b)) || nm(a, b));
}
function navItem(v, name, n, album) {
  const b = el('div', 'gn' + (view === v ? ' on' : '')); b.tabIndex = 0; b.setAttribute('role', 'button');
  const t = el('span', 'nm'); t.textContent = name; b.append(t);
  if (album) for (const [txt, tip, fn] of [['✎', 'Umbenennen', () => renameAlbum(album)], ['×', 'Album löschen (Fotos bleiben)', () => deleteAlbum(album)]]) {
    const x = el('button', 'act', txt); x.title = tip; x.onclick = e => { e.stopPropagation(); fn(); }; b.append(x);
  }
  b.append(el('span', 'n', String(n)));
  b.onclick = () => { view = v; gsel.clear(); anchor = null; renderGallery(); $('#gGrid').scrollTop = 0; };
  b.onkeydown = e => { if (e.key === 'Enter' && e.target === b) { e.stopPropagation(); b.onclick(); } };
  if (album) {
    b.ondragover = e => { if (dragSel) { e.preventDefault(); b.classList.add('drop'); } }; b.ondragleave = () => b.classList.remove('drop');
    b.ondrop = e => { if (!dragSel) return; e.preventDefault(); e.stopPropagation(); b.classList.remove('drop'); toAlbum(selected(), album); };
  }
  return b;
}
function renderNav() {
  const miss = inView('missing').length; if (view === 'missing' && !miss) view = 'all';
  $('#gViews').replaceChildren(...VIEWS.map(([v, n]) => navItem(v, n, inView(v).length)), ...(miss ? [navItem('missing', 'Nicht gefunden', miss)] : []));
  const al = [...CAT.albums].sort((a, b) => a.name.localeCompare(b.name, 'de', { numeric: true }));
  $('#gAlbums').replaceChildren(...al.map(a => navItem('a:' + a.id, a.name, inView('a:' + a.id).length, a)));
  if (!al.length) $('#gAlbums').append(el('div', 'hint', 'Noch keine Alben. Lege mit + eines an und zieh Fotos darauf.'));
}
const cells = new Map();
function fillCell(p) {
  const c = cells.get(p.id); if (!c) return; const s = st(p);
  const ar = clamp((p.tw || p.w || 3) / (p.th || p.h || 2), 0.4, 3); c.style.setProperty('--ar', ar);
  c.classList.toggle('sel', gsel.has(p.id)); c.classList.toggle('miss', !!s.missing);
  const img = c.querySelector('img'), url = p.tv ? thumbUrl(p) : '';
  if (img.dataset.u !== url) { img.dataset.u = url; if (url) WEB ? webImg(img, url) : img.src = url; else img.removeAttribute('src'); }
  c.querySelector('.wait').textContent = p.tv ? '' : s.tfail ? 'Keine Vorschau' : s.missing ? '' : 'Vorschau wird erstellt …';
  c.querySelector('.nm').textContent = p.name; c.querySelector('.stars').textContent = '★'.repeat(p.rating);
  c.querySelector('.kind').textContent = p.kind === 'export' ? 'Export' : p.kind === 'hdr' ? 'HDR' : '';
  c.title = p.path + (p.w ? `\n${p.w} × ${p.h}` : '');
}
function updateCell(p) { if (galOpen) fillCell(p); }
function makeCell(p) {
  const c = el('div', 'gc', '<img draggable="false" loading="lazy" alt=""><span class="wait"></span><span class="kind"></span><span class="cap"><span class="nm"></span><span class="stars"></span></span>');
  c.draggable = true; c.dataset.id = p.id;
  c.onclick = e => {
    if (e.shiftKey && anchor) {
      const i = shown.findIndex(q => q.id === anchor), j = shown.indexOf(p); if (!e.ctrlKey) gsel.clear();
      if (i >= 0) for (const q of shown.slice(Math.min(i, j), Math.max(i, j) + 1)) gsel.add(q.id);
    } else { if (e.ctrlKey) gsel.has(p.id) ? gsel.delete(p.id) : gsel.add(p.id); else { gsel.clear(); gsel.add(p.id); } anchor = p.id; }
    syncSel();
  };
  c.ondblclick = () => openPhotos([p]);
  c.ondragstart = e => { if (!gsel.has(p.id)) { gsel.clear(); gsel.add(p.id); syncSel(); } dragSel = true; e.dataTransfer.setData('text/plain', p.name); e.dataTransfer.effectAllowed = 'copy'; };
  c.ondragend = () => { dragSel = false; }; touchCell(c, p);
  return c;
}
const selected = () => shown.filter(p => gsel.has(p.id));
function syncSel() {
  for (const [id, c] of cells) c.classList.toggle('sel', gsel.has(id));
  const l = selected(), n = l.length, miss = l.some(p => st(p).missing); $('#gSel').hidden = !n; if (!n) return;
  $('#gSelN').textContent = n === 1 ? '1 Foto' : n + ' Fotos';
  G.querySelector('[data-a=rej]').textContent = l.every(p => p.rej) ? 'Wieder aufnehmen' : 'Aussortieren';
  const vis = { open: !miss, view: !miss, copy: n === 1 && !!l[0].s, paste: !!clipboard && !miss, rej: !miss, album: true, hdr: n >= 2 && !miss, show: NAT && n === 1 && !miss, relink: NAT && n === 1 && miss, unalbum: !!albumOf(view), remove: true, none: true };
  for (const b of G.querySelectorAll('[data-a]')) b.hidden = !vis[b.dataset.a];
  const r = l.every(p => p.rating === l[0].rating) ? l[0].rating : 0;
  $('#gStars').replaceChildren(...[1, 2, 3, 4, 5].map(i => { const b = el('button', i <= r ? 'on' : '', '★'); b.title = i === r ? 'Bewertung entfernen' : i + (i === 1 ? ' Stern' : ' Sterne'); b.onclick = () => rate(i === r ? 0 : i); return b; }));
}
function renderGallery() {
  if (!galOpen) return; renderNav();
  const q = query.trim().toLowerCase(), a = albumOf(view); if (view.startsWith('a:') && !a) { view = 'all'; renderNav(); }
  shown = sorted(inView(view).filter(p => !q || p.name.toLowerCase().includes(q)));
  for (const id of [...gsel]) if (!shown.some(p => p.id === id)) gsel.delete(id);
  $('#gTitle').textContent = a ? a.name : view === 'missing' ? 'Nicht gefunden' : VIEWS.find(x => x[0] === view)[1];
  $('#gCount').textContent = shown.length === 1 ? '1 Foto' : shown.length + ' Fotos';
  $('#gSort').value = CAT.sort; $('#gDir').textContent = CAT.dir < 0 ? '↓' : '↑'; $('#gDir').title = CAT.dir < 0 ? 'Absteigend' : 'Aufsteigend';
  $('#gCell').value = CAT.cell; $('#gGrid').style.setProperty('--ch', CAT.cell + 'px');
  const keep = new Set(shown.map(p => p.id)); for (const id of [...cells.keys()]) if (!keep.has(id)) cells.delete(id);
  for (const p of shown) { if (!cells.has(p.id)) cells.set(p.id, makeCell(p)); fillCell(p); }
  $('#gGrid').replaceChildren(...shown.map(p => cells.get(p.id)), el('div', 'gfill'));
  const e = $('#gEmpty'); e.hidden = shown.length > 0;
  e.textContent = !catReady ? 'Die Galerie ist hier nicht verfügbar.' : q ? 'Kein Foto mit diesem Namen.' : a ? 'Dieses Album ist leer. Zieh Fotos aus „Alle Fotos“ auf den Albumnamen.'
    : view === 'all' ? 'Hier landet jedes Foto, das du bearbeitest oder exportierst.' : 'Hier ist noch nichts.';
  syncSel(); thumbWork();
}
/** which files still exist? Vanished ones move to "Nicht gefunden" and return by themselves. */
async function checkFiles() {
  if (!catReady) return; const l = [...CAT.photos]; let r;
  try { r = await nat('pruefen', { paths: l.map(p => p.path) }); } catch (e) { console.warn(e); return; }
  let ch = false;
  l.forEach((p, i) => {
    const f = r[i], s = st(p); if (!!s.missing !== !f) { s.missing = !f; s.tfail = false; ch = true; }
    if (f && (f.size !== p.size || f.mtime !== p.mtime)) { p.size = f.size; p.mtime = f.mtime; p.taken = undefined; p.sv++; s.tfail = false; catSave(); ch = true; }
  });
  if (ch) renderGallery();
}
function openGallery() {
  if (galOpen) return; exitCrop(); setTool(null); if (cur && loadedId === cur.id) refreshThumb(cur);
  galOpen = true; G.hidden = false; document.body.classList.add('gal'); $('#bGal').classList.add('on'); $('#bGal span').textContent = 'Zum Editor';
  gsel.clear(); renderGallery(); checkFiles();
}
function closeGallery(reload = true) {
  if (!galOpen) return; galOpen = false; G.hidden = true; document.body.classList.remove('gal'); $('#bGal').classList.remove('on'); $('#bGal span').textContent = 'Galerie';
  if (reload && cur) { if (loadedId !== cur.id) select(cur); else requestRender(); }
}
async function openPhotos(l) {
  l = l.filter(p => !st(p).missing); if (!l.length) { toast('Die Datei wurde nicht gefunden.'); return; }
  closeGallery(false); await addEntries(l.map(p => ({ path: p.path, name: p.name, size: p.size, mtime: p.mtime })), { quiet: true });
}
function importToGallery(l) {
  l = l.filter(isImg); const a = albumOf(view), noPath = l.filter(f => !f.path).length; let n = 0;
  if (!catReady) { toast('Die Galerie ist nicht verfügbar.'); return; }
  for (const f of l) if (f.path) { catLookup(f); const p = catAdd(f, { keep: 1 }); if (a && !p.albums.includes(a.id)) p.albums.push(a.id); n++; }
  if (!a && n) view = 'all';
  renderGallery(); toast(n ? (n === 1 ? '1 Foto' : n + ' Fotos') + (a ? ` in „${a.name}“` : ' in der Galerie') + '.' : noPath ? 'Diese Bilder liegen nicht als Datei auf dem Gerät.' : 'Keine unterstützten Bilder gefunden.');
}

/* ---------- actions ---------- */
function rate(n) { for (const p of selected()) { p.rating = n; if (!n && !inGallery(p)) p.keep = 1; } catSave(); renderGallery(); }
/** small dialog: resolves to the text (input), true, or null when cancelled */
function ask({ title, text = '', ok = 'OK', input }) {
  return new Promise(res => {
    const d = el('dialog', '', '<h2></h2><div class="dbody"><p></p><div class="field"><input type="text" maxlength="80" spellcheck="false"></div></div><div class="dfoot"><button class="btn">Abbrechen</button><button class="btn primary"></button></div>');
    const [no, yes] = d.querySelectorAll('button'), i = d.querySelector('input'); let r = null;
    d.querySelector('h2').textContent = title; d.querySelector('p').textContent = text; d.querySelector('p').hidden = !text; yes.textContent = ok;
    i.parentNode.hidden = input === undefined; i.value = input ?? '';
    const go = () => { if (input !== undefined && !i.value.trim()) return; r = input === undefined ? true : i.value.trim(); d.close(); };
    yes.onclick = go; no.onclick = () => d.close(); i.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
    d.onclose = () => { d.remove(); res(r); }; document.body.append(d); d.showModal(); if (input !== undefined) i.select(); else yes.focus();
  });
}
async function newAlbum() {
  const n = await ask({ title: 'Neues Album', ok: 'Anlegen', input: '' }); if (!n) return null;
  const same = CAT.albums.find(a => a.name.toLowerCase() === n.toLowerCase()); if (same) { toast('Dieses Album gibt es schon.'); return same; }
  const a = { id: newId(), name: n, created: Date.now() }; CAT.albums.push(a); catSave(); renderGallery(); return a;
}
async function renameAlbum(a) { const n = await ask({ title: 'Album umbenennen', ok: 'Umbenennen', input: a.name }); if (n) { a.name = n; catSave(); renderGallery(); } }
async function deleteAlbum(a) {
  if (!await ask({ title: `Album „${a.name}“ löschen?`, text: 'Die Fotos bleiben in der Galerie und auf dem Gerät.', ok: 'Album löschen' })) return;
  CAT.albums = CAT.albums.filter(x => x !== a); for (const p of CAT.photos) if (p.albums.includes(a.id)) { p.albums = p.albums.filter(x => x !== a.id); if (!inGallery(p)) p.keep = 1; }
  catSave(); renderGallery();
}
function toAlbum(l, a) { let n = 0; for (const p of l) if (!p.albums.includes(a.id)) { p.albums.push(a.id); n++; } catSave(); renderGallery(); toast(n ? `${n === 1 ? '1 Foto' : n + ' Fotos'} in „${a.name}“.` : 'Schon in diesem Album.'); }
function chooseAlbums(l) {
  const d = el('dialog', '', '<h2>In Alben einsortieren</h2><div class="dbody"><div class="alist"></div><button class="btn">Neues Album …</button></div><div class="dfoot"><button class="btn primary">Fertig</button></div>');
  const [add, done] = d.querySelectorAll('button'), host = d.querySelector('.alist');
  const draw = () => host.replaceChildren(...CAT.albums.map(a => {
    const w = el('label', 'acheck'), c = el('input'); c.type = 'checkbox'; const n = l.filter(p => p.albums.includes(a.id)).length; c.checked = n === l.length; c.indeterminate = n > 0 && n < l.length;
    c.onchange = () => { for (const p of l) { p.albums = p.albums.filter(x => x !== a.id); if (c.checked) p.albums.push(a.id); else if (!inGallery(p)) p.keep = 1; } catSave(); };
    const t = el('span'); t.textContent = a.name; w.append(c, t); return w;
  }));
  draw(); add.onclick = async () => { const a = await newAlbum(); if (a) { for (const p of l) if (!p.albums.includes(a.id)) p.albums.push(a.id); catSave(); draw(); } };
  done.onclick = () => d.close(); d.onclose = () => { d.remove(); renderGallery(); }; document.body.append(d); d.showModal();
}
async function removeFromGallery(l) {
  const n = l.length, ed = l.filter(p => p.s).length;
  if (!await ask({ title: n === 1 ? `„${l[0].name}“ aus der Galerie entfernen?` : `${n} Fotos aus der Galerie entfernen?`,
    text: (WEB ? 'Das Original in deiner Fotomediathek bleibt erhalten, die Kopie in Lichtwerk wird gelöscht.' : 'Die Dateien bleiben auf dem Gerät.') + (ed ? (n === 1 ? ' Die Bearbeitung dieses Fotos geht dabei verloren.' : ` Die Bearbeitung von ${ed === 1 ? 'einem Foto' : ed + ' Fotos'} geht dabei verloren.`) : ''), ok: 'Entfernen' })) return;
  for (const p of l) {
    try { localStorage.removeItem('lw:e:' + p.name + '|' + p.size); } catch { }
    const it = lib.find(x => samePath(x.path, p.path));
    if (it) { lib.splice(lib.indexOf(it), 1); it.th.remove(); if (cur === it) { cur = null; loadedId = -1; } }
  }
  catRemove(l); if (!cur) { if (lib.length) cur = lib[0]; else showEmpty(); markStrip(); syncUI(); } renderGallery();
}
const viewSel = () => { const l = selected(); if (l.length > 1) openShow(l); else openShow(shown, l.length ? shown.filter(p => !st(p).missing).indexOf(l[0]) : 0); };
function rejectSel() { const l = selected(), on = !l.every(p => p.rej); for (const p of l) { p.rej = on; keepIn(p); } catSave(); renderGallery(); toast(on ? 'Aussortiert. Die Dateien bleiben erhalten.' : 'Wieder aufgenommen.'); }
const ACT = {
  view: viewSel, copy: () => galCopy(selected()[0]), paste: () => galPaste(selected()), rej: rejectSel,
  open: () => openPhotos(selected()), album: () => chooseAlbums(selected()), hdr: () => openHdr(selected()),
  show: () => nat('zeigen', { path: selected()[0].path }).catch(e => toast(e.message)),
  unalbum: () => { const a = albumOf(view); for (const p of selected()) { p.albums = p.albums.filter(x => x !== a.id); if (!inGallery(p)) p.keep = 1; } catSave(); renderGallery(); },
  remove: () => removeFromGallery(selected()), none: () => { gsel.clear(); syncSel(); },
  relink: async () => {
    const p = selected()[0], [f] = await nat('oeffnen', { titel: `„${p.name}“ suchen`, einzeln: 1 }); if (!f) return;
    if (byPath.has(low(f.path))) { toast('Diese Datei ist schon in der Galerie.'); return; }
    relink(p, f); p.sv++; view = 'all'; renderGallery();
  },
};
for (const b of G.querySelectorAll('[data-a]')) b.onclick = () => ACT[b.dataset.a]();
$('#gNew').onclick = newAlbum; $('#gShow').onclick = viewSel; $('#gImport').onclick = openFiles;
$('#gSearch').oninput = e => { query = e.target.value; renderGallery(); };
$('#gSort').onchange = e => { CAT.sort = e.target.value; CAT.dir = CAT.sort === 'name' ? 1 : -1; catSave(); renderGallery(); };
$('#gDir').onclick = () => { CAT.dir = -CAT.dir; catSave(); renderGallery(); };
$('#gCell').oninput = e => { CAT.cell = +e.target.value; $('#gGrid').style.setProperty('--ch', CAT.cell + 'px'); catSave(); };
$('#gGrid').onclick = e => { if (e.target.id === 'gGrid' || e.target.className === 'gfill') { gsel.clear(); syncSel(); } };
$('#bGal').onclick = () => galOpen ? closeGallery() : openGallery();
addEventListener('focus', () => { if (galOpen) checkFiles(); });

function galKey(e, k, mod) {
  const a = document.activeElement;
  if (a?.type === 'search') { if (e.key === 'Escape') { a.value = ''; query = ''; a.blur(); renderGallery(); } return; }
  if (a?.tagName === 'SELECT') return;
  if (mod && k === 'a') { e.preventDefault(); for (const p of shown) gsel.add(p.id); syncSel(); return; }
  if (mod && k === 'f') { e.preventDefault(); $('#gSearch').focus(); return; }
  if (mod || e.altKey) return;
  const l = selected();
  if (e.key === 'Escape') { if (appFull) toggleFull(); else if (gsel.size) { gsel.clear(); syncSel(); } else closeGallery(); }
  else if (k === 'g') closeGallery();
  else if (k === 'f') viewSel();
  else if (e.key === ' ' && a?.tagName !== 'BUTTON') { e.preventDefault(); viewSel(); }
  else if (k === 'x' && l.length) rejectSel();
  else if (k === 'h') openHdr(l);
  else if (e.key === '?') $('#dHelp').showModal();
  else if (e.key === 'Enter' && l.length && a?.tagName !== 'BUTTON') openPhotos(l);
  else if (e.key === 'Delete' && l.length) removeFromGallery(l);
  else if (/^[0-5]$/.test(e.key) && l.length) rate(+e.key);
  else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && a?.type !== 'range' && shown.length) {
    const i = shown.findIndex(p => p.id === anchor), j = clamp(i + (e.key === 'ArrowRight' ? 1 : -1), 0, shown.length - 1);
    gsel.clear(); gsel.add(shown[j].id); anchor = shown[j].id; syncSel(); cells.get(anchor)?.scrollIntoView({ block: 'nearest' }); e.preventDefault();
  }
}

/* start: with pictures in the gallery, the app opens on them */
function galStart() { if (NAT || WEB) catLoad().then(() => { loadOwnLooks(); renderVersions(); if (ps().length && !lib.length) openGallery(); }); }
