'use strict';
/* ================================================================
   Storage on the phone. The Windows app works on real files; a phone gives no access to them,
   so pictures you edit are kept as a copy inside the app (IndexedDB). Same commands as Bruecke.cs.
   ================================================================ */
let dbP = null; const webMem = new Map();            // path -> File that is still being written
function db() {
  return dbP ??= new Promise((res, rej) => {
    const r = indexedDB.open('lichtwerk', 1);
    r.onupgradeneeded = () => { for (const s of ['datei', 'info', 'vorschau', 'katalog']) r.result.createObjectStore(s); };
    r.onsuccess = () => res(r.result); r.onerror = () => { dbP = null; rej(r.error); };
  });
}
async function dbDo(stores, mode, fn) {
  const d = await db(); return new Promise((res, rej) => {
    const t = d.transaction(stores, mode), q = fn(...stores.map(s => t.objectStore(s)));
    t.oncomplete = () => res(q?.result); t.onerror = t.onabort = () => rej(t.error || new Error('Speichern nicht möglich'));
  });
}
const dbGet = (s, k) => dbDo([s], 'readonly', o => o.get(k));
let asked = false;
async function webPut(path, blob, mtime = Date.now()) {
  if (!asked) { asked = true; navigator.storage?.persist?.().catch(() => {}); }
  const b = new Blob([await blob.arrayBuffer()], { type: blob.type }), i = { path, name: path.slice(path.lastIndexOf('\\') + 1), size: b.size, mtime };
  await dbDo(['datei', 'info'], 'readwrite', (d, n) => { d.put(b, low(path)); n.put(i, low(path)); }); return i;
}
/** keeps the picture behind a new gallery entry */
function webKeep(p, file) {
  webMem.set(low(p.path), file);
  webPut(p.path, file, p.mtime).catch(e => { console.error(e); catRemove([p]); renderGallery(); toast('Das Foto konnte nicht in der Galerie gespeichert werden. Ist der Speicher voll?', 5000); }).finally(() => webMem.delete(low(p.path)));
}
async function webCmd(cmd, a) {
  switch (cmd) {
    case 'init': return { katalog: await dbGet('katalog', 'haupt') || null, sicherung: await dbGet('katalog', 'vorher') || null };
    case 'speichern': return dbDo(['katalog'], 'readwrite', k => { const g = k.get('haupt'); g.onsuccess = () => { if (g.result) k.put(g.result, 'vorher'); k.put(a.json, 'haupt'); }; });
    case 'pruefen': return Promise.all(a.paths.map(async p => webMem.has(low(p)) ? { path: p, name: webMem.get(low(p)).name, size: webMem.get(low(p)).size, mtime: webMem.get(low(p)).lastModified } : await dbGet('info', low(p)) || null));
    case 'exif': { const b = webMem.get(low(a.path)) || await dbGet('datei', low(a.path)); return b ? readExif(await b.slice(0, 131072).arrayBuffer()) : {}; }
    case 'vorschauWeg': return dbDo(['vorschau'], 'readwrite', v => { for (const i of a.ids) v.delete(i); });
    case 'dateiWeg': return dbDo(['datei', 'info'], 'readwrite', (d, n) => { for (const p of a.paths) { d.delete(low(p)); n.delete(low(p)); } });
    case 'bilderordner': return 'Lichtwerk';
    default: return true;
  }
}
async function webFetch(url, opt) {
  const u = new URL(url), q = k => u.searchParams.get(k), what = u.pathname.slice(1);
  if (opt?.method === 'POST') {
    const b = new Blob([opt.body], { type: 'image/' + (/\.(png|webp)$/i.exec(q('p') || '')?.[1].toLowerCase() || 'jpeg') });
    if (what === 'vorschau') { await dbDo(['vorschau'], 'readwrite', v => v.put(b, q('id'))); return new Response(''); }
    let p = q('p'); if (q('neu')) { const m = p.match(/^(.*?)(\.[^.\\]+)$/); for (let i = 2; await dbGet('info', low(p)); i++) p = `${m[1]} (${i})${m[2]}`; }
    return new Response(JSON.stringify(await webPut(p, b)));
  }
  const b = what === 'vorschau' ? await dbGet('vorschau', q('id')) : webMem.get(low(q('p'))) || await dbGet('datei', low(q('p')));
  if (!b) throw new Error('Das Foto ist nicht mehr da.');
  return new Response(b, { headers: { 'Content-Type': b.type || 'image/jpeg' } });
}
const imgUrls = new Map();
async function webImg(img, url) {
  let o = imgUrls.get(url);
  if (!o) { try { o = URL.createObjectURL(await (await webFetch(url)).blob()); } catch { return; } imgUrls.set(url, o); while (imgUrls.size > 600) { const [k, v] = imgUrls.entries().next().value; URL.revokeObjectURL(v); imgUrls.delete(k); } }
  if (img.dataset.u === url) img.src = o;
}
if (WEB) document.addEventListener('visibilitychange', () => { if (document.hidden) catFlush(); });

/** phones: hand the finished pictures to the share sheet (needs a fresh tap, hence the dialog) */
function offerShare(files) {
  const can = navigator.canShare?.({ files }), d = el('dialog', '', '<h2></h2><div class="dbody"><p></p></div><div class="dfoot"><button class="btn">Fertig</button><button class="btn">Herunterladen</button><button class="btn primary">Sichern oder teilen</button></div>');
  const [no, dl, sh] = d.querySelectorAll('button'); d.querySelector('h2').textContent = files.length === 1 ? 'Foto ist fertig' : files.length + ' Fotos sind fertig';
  d.querySelector('p').textContent = can ? 'Über „Sichern oder teilen“ legst du es in deiner Fotomediathek ab oder schickst es weiter. Eine Kopie liegt in der Galerie.' : 'Eine Kopie liegt in der Galerie.'; sh.hidden = !can; if (!can) dl.classList.add('primary');
  no.onclick = () => d.close(); d.onclose = () => d.remove();
  dl.onclick = () => { files.forEach((f, i) => setTimeout(() => { const a = el('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 20000); }, i * 400)); d.close(); };
  sh.onclick = async () => { try { await navigator.share({ files }); d.close(); } catch (e) { if (e.name !== 'AbortError') toast('Teilen hat nicht geklappt: ' + e.message, 4000); } };
  document.body.append(d); d.showModal();
}

/* ================================================================
   Full screen: the whole app (F11) or only the photo (F)
   ================================================================ */
let appFull = false, solo = false, isFull = false;
const canFull = NAT || document.fullscreenEnabled;
function syncFull() {
  document.body.classList.toggle('solo', solo); $('#bFull').classList.toggle('on', appFull); requestRender();
  const on = appFull || solo || showOpen; if (!canFull || on === isFull) return; isFull = on;
  if (NAT) nat('vollbild', on ? { an: 1 } : {}).catch(() => {});
  else if (on) document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => { isFull = false; }); else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
function toggleFull() { appFull = !appFull; syncFull(); }
function setSolo(on) { if (on && (!cur || galOpen)) return; if (on) { exitCrop(); setTool(null); closeTab(); } solo = on; syncFull(); if (on && !TOUCH) toast('Taste F oder Esc bringt die Werkzeuge zurück.', 1800); }
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && isFull) { isFull = appFull = solo = false; syncFull(); } });
$('#bFull').onclick = toggleFull; $('#bFull').hidden = !canFull;
{ const x = el('button', 'btn icon', '×'); x.id = 'soloX'; x.title = 'Werkzeuge wieder zeigen (F)'; x.onclick = () => setSolo(false); document.body.append(x); }

/* ================================================================
   Phone layout: photo on top, tools as tabs at the bottom
   ================================================================ */
const TABS = [['!auto', 'Auto'], ['!sug', 'Vorschläge'], ['looks', 'Looks'], ['light', 'Licht'], ['color', 'Farbe'], ['geo', 'Zuschnitt'], ['masks', 'Masken'], ['heal', 'Reparieren'], ['detail', 'Details'], ['curve', 'Kurve'], ['hsl', 'Farbmischer'], ['grade', 'Farblook'], ['fx', 'Effekte'], ['lens', 'Optik'], ['vers', 'Versionen']];
const tabBar = el('nav'); tabBar.id = 'mTabs'; let tab = null;
for (const [id, name] of TABS) { const b = el('button'); b.textContent = name; b.dataset.t = id; b.onclick = () => openTab(id); tabBar.append(b); }
document.body.append(tabBar);
const isMob = () => document.body.classList.contains('mob');
function closeTab() { if (!isMob()) return; tab = null; showTab(); }
function showTab() {
  document.body.classList.toggle('mopen', !!tab); for (const S of SECTIONS) S.el.classList.toggle('mcur', S.id === tab);
  for (const b of tabBar.children) b.classList.toggle('on', b.dataset.t === tab); $('#panel').scrollTop = 0; requestRender();
}
function openTab(id) {
  if (!cur) { toast('Öffne zuerst ein Foto.'); return; }
  if (id === '!auto') return autoTone(); if (id === '!sug') return openSuggest();
  const next = tab === id ? null : id; if (cropMode && next !== 'geo') exitCrop(); if (tool && next !== (tool === 'mask' ? 'masks' : 'heal')) { selMask = -1; setTool(null); }
  tab = next; if (tab) SECTIONS.find(s => s.id === tab).el.classList.remove('closed'); showTab();
  if (tab === 'geo') enterCrop(); else if (tab === 'masks' && tool !== 'mask') $('#bMask').click(); else if (tab === 'heal' && tool !== 'heal') setTool('heal'); else if (tab === 'looks') scheduleThumbs(10); else if (tab === 'curve') setTimeout(drawCurve, 30);
  tabBar.querySelector('.on')?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
}
$('#cDone').addEventListener('click', closeTab);
function fitLayout() {
  const w = innerWidth, h = innerHeight, m = w <= 820 || (TOUCH && w < 1400); document.body.classList.toggle('mob', m); document.body.classList.toggle('land', m && w > h); document.body.classList.toggle('touch', TOUCH);
  if (m) showTab(); else document.body.classList.remove('mopen'); requestRender();
}
addEventListener('resize', fitLayout); fitLayout();
new ResizeObserver(() => requestRender()).observe($('#stage'));

$('#bMore').onclick = () => {
  const d = el('dialog', 'more', '<div class="dbody"></div>'), box = d.firstChild, act = [['HDR-Blend', '#bHdr'], ['Einstellungen kopieren', '#bCopy'], ['Einstellungen einfügen', '#bPaste'], ['Auf alle geöffneten Fotos übertragen', '#bSync'], ['Warnung für ausgebrannte Bereiche', '#bClip'], ['Hilfe', '#bHelp']];
  if (cur && !galOpen) act.splice(1, 0, ['Nur das Foto zeigen', () => setSolo(true)]); if (canFull) act.splice(1, 0, [appFull ? 'Vollbild beenden' : 'Vollbild', toggleFull]);
  for (const [n, t] of act) { const b = el('button', 'btn'); b.textContent = n; b.disabled = typeof t === 'string' && $(t).disabled; b.onclick = () => { d.close(); typeof t === 'string' ? $(t).click() : t(); }; box.append(b); }
  d.onclick = e => { if (e.target === d) d.close(); }; d.onclose = () => d.remove(); document.body.append(d); d.showModal();
};

/* ---------- fingers on the photo: pinch, swipe, hold for the original ---------- */
(() => {
  const s = $('#stage'), P = new Map(); let pinch = null, block = false, first = null, hold = 0;
  const mid = () => { const [a, b] = [...P.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)) }; };
  s.addEventListener('pointerdown', e => {
    if (!e.isTrusted || e.pointerType !== 'touch' || !cur || cropMode) return; P.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (P.size === 1) {
      first = { id: e.pointerId, x: e.clientX, y: e.clientY, h: cur.hIdx, len: cur.hist.length, onPhoto: e.target === canvas };
      if (first.onPhoto && !tool) hold = setTimeout(() => { holdOrig = true; first.held = true; requestRender(); }, 380);
      return;
    }
    clearTimeout(hold); e.stopPropagation(); e.preventDefault(); if (P.size > 2) return;
    if (holdOrig) { holdOrig = false; requestRender(); }
    // the first finger may already have painted: take that back
    $('#ov').dispatchEvent(new PointerEvent('pointercancel', { pointerId: first.id })); canvas.dispatchEvent(new PointerEvent('pointercancel', { pointerId: first.id }));
    if (cur.hist.length > first.len || cur.hIdx > first.h) { stepHist(-1); cur.hist.length = cur.hIdx + 1; syncButtons(); }
    const m = mid(), r = canvas.getBoundingClientRect(); pinch = { d: m.d, zoom, ux: vx + (m.x - r.left) / r.width / zoom, uy: vy + (m.y - r.top) / r.height / zoom }; block = true;
  }, true);
  s.addEventListener('pointermove', e => {
    if (!P.has(e.pointerId)) return; P.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (first && Math.hypot(e.clientX - first.x, e.clientY - first.y) > 8 && !first.held) clearTimeout(hold);
    if (!block) return; e.stopPropagation(); if (!pinch || P.size !== 2) return;
    const m = mid(), r = canvas.getBoundingClientRect(), [ow] = outSize(cur.settings); zoom = clamp(pinch.zoom * m.d / pinch.d, 1, Math.max(2, ow / canvas.width * 4)); vx = pinch.ux - (m.x - r.left) / r.width / zoom; vy = pinch.uy - (m.y - r.top) / r.height / zoom; requestRender();
  }, true);
  const up = e => {
    if (!P.has(e.pointerId) || !e.isTrusted) return; P.delete(e.pointerId); clearTimeout(hold);
    if (holdOrig && first?.held) { holdOrig = false; requestRender(); }
    else if (!block && first?.onPhoto && !tool && zoom <= 1.0001 && e.type === 'pointerup') { const dx = e.clientX - first.x, dy = e.clientY - first.y; if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) { const n = lib[lib.indexOf(cur) + (dx < 0 ? 1 : -1)]; if (n) select(n); } }
    if (block) { e.stopPropagation(); if (P.size < 2) pinch = null; } if (!P.size) { block = false; first = null; }
  };
  s.addEventListener('pointerup', up, true); s.addEventListener('pointercancel', up, true);
  // viewer: swipe sideways to browse, down to close, tap to show or hide the buttons
  let v0 = null; V.addEventListener('pointerdown', e => { if (e.target.tagName === 'CANVAS' || e.target === V) v0 = { x: e.clientX, y: e.clientY, idle: V.classList.contains('idle') }; }, true);
  V.addEventListener('pointerup', e => { if (!v0 || e.pointerType !== 'touch') return; const dx = e.clientX - v0.x, dy = e.clientY - v0.y, i = v0.idle; v0 = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) viewShow(vAt + (dx < 0 ? 1 : -1)); else if (dy > 90) closeShow(); else if (Math.hypot(dx, dy) < 10) i ? viewWake() : V.classList.add('idle'); });
  addEventListener('contextmenu', e => { if (TOUCH && !(e.target instanceof HTMLInputElement)) e.preventDefault(); });
})();

/** gallery on touch screens: tap opens the picture, a long press starts selecting */
function touchCell(c, p) {
  if (!TOUCH) return; c.draggable = false; let t = 0, x = 0, y = 0, long = false;
  c.addEventListener('pointerdown', e => { long = false; x = e.clientX; y = e.clientY; t = setTimeout(() => { long = true; gsel.add(p.id); anchor = p.id; navigator.vibrate?.(15); syncSel(); }, 420); });
  c.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - x, e.clientY - y) > 8) clearTimeout(t); });
  for (const n of ['pointerup', 'pointercancel', 'pointerleave']) c.addEventListener(n, () => clearTimeout(t));
  c.ondblclick = null; c.onclick = () => { if (long) { long = false; return; } if (gsel.size) { gsel.has(p.id) ? gsel.delete(p.id) : gsel.add(p.id); syncSel(); } else openShow(shown, shown.filter(q => !st(q).missing).indexOf(p)); };
}

/* ---------- installable, works offline ---------- */
if (!NAT && 'serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('sw.js').catch(e => console.warn(e));
