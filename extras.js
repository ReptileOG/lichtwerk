'use strict';
const pause = ms => new Promise(r => setTimeout(r, ms));

/* ================================================================
   Camera data
   ================================================================ */
/** { taken, exp, f, iso, mm, make, model, lens } for any supported file */
async function infoOf(x) {
  if (x.info) return x.info; let r = {};
  try { r = x.path && !x.file ? await nat('exif', { path: x.path }) : readExif(await headOf(x)); } catch (e) { console.warn(e); }
  return x.info = r;
}
const fmtExp = t => (t < 0.4 ? '1/' + Math.round(1 / t) : String(+t.toFixed(1)).replace('.', ',')) + ' s';
async function showInfo(item) {
  const box = $('#camInfo'); box.textContent = ''; box.title = ''; if (!item) return;
  const i = await infoOf(item); if (cur !== item) return;
  box.textContent = [i.exp && fmtExp(i.exp), i.f && 'f/' + String(+i.f.toFixed(1)).replace('.', ','), i.iso && 'ISO ' + i.iso, i.mm && Math.round(i.mm) + ' mm', i.model].filter(Boolean).join(' · ');
  box.title = [[i.make, i.model].filter(Boolean).join(' '), i.lens, i.taken && new Date(i.taken).toLocaleString('de')].filter(Boolean).join('\n');
}
/** adds camera data (no location) to a JPEG that comes from a canvas */
async function withExif(blob, i) {
  const E = [], S = [], two = n => String(n).padStart(2, '0'), d = i.taken ? new Date(i.taken) : null, ds = d && `${d.getFullYear()}:${two(d.getMonth() + 1)}:${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  const enc = new TextEncoder(), str = s => { const b = enc.encode(s.normalize('NFKD').replace(/[^\x20-\x7e]/g, '') + '\0'); return [2, b.length, b]; };
  const rat = v => { const den = v < 1 ? 1e6 : 1e3, b = new Uint8Array(8), w = new DataView(b.buffer); w.setUint32(0, Math.round(v * den)); w.setUint32(4, den); return [5, 1, b]; };
  const sh = v => [3, 1, new Uint8Array([v >> 8, v & 255])], lg = v => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v); return [4, 1, b]; };
  if (i.make) E.push([0x10F, ...str(i.make)]); if (i.model) E.push([0x110, ...str(i.model)]); E.push([0x112, ...sh(1)], [0x131, ...str('Lichtwerk')]); if (ds) E.push([0x132, ...str(ds)]); E.push([0x8769, ...lg(0)]);
  if (i.exp) S.push([0x829A, ...rat(i.exp)]); if (i.f) S.push([0x829D, ...rat(i.f)]); if (i.iso) S.push([0x8827, ...sh(Math.min(65535, Math.round(i.iso)))]); S.push([0x9000, 7, 4, enc.encode('0230')]);
  if (ds) S.push([0x9003, ...str(ds)]); if (i.mm) S.push([0x920A, ...rat(i.mm)]); S.push([0xA001, ...sh(1)]); if (i.lens) S.push([0xA434, ...str(i.lens)]);
  const size = l => 6 + l.length * 12 + l.reduce((s, e) => s + (e[3].length > 4 ? e[3].length + (e[3].length & 1) : 0), 0), o1 = 8, o2 = o1 + size(E), len = o2 + size(S), t = new Uint8Array(len), v = new DataView(t.buffer);
  E[E.length - 1][3] = lg(o2)[2]; t.set([0x4D, 0x4D, 0, 42]); v.setUint32(4, 8);
  const put = (l, o) => { v.setUint16(o, l.length); let x = o + 6 + l.length * 12; l.forEach(([tag, ty, n, b], k) => { const p = o + 2 + k * 12; v.setUint16(p, tag); v.setUint16(p + 2, ty); v.setUint32(p + 4, n); if (b.length > 4) { v.setUint32(p + 8, x); t.set(b, x); x += b.length + (b.length & 1); } else t.set(b, p + 8); }); };
  put(E, o1); put(S, o2); if (len + 8 > 65535) return blob;
  const head = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, (len + 8) >> 8, (len + 8) & 255, 0x45, 0x78, 0x69, 0x66, 0, 0]);
  return new Blob([head, t, blob.slice(2)], { type: 'image/jpeg' });
}
function drawMark(c, text) {
  const g = c.getContext('2d'), s = Math.max(12, Math.round(Math.min(c.width, c.height) * 0.028)); g.save(); g.font = `600 ${s}px "Segoe UI",sans-serif`; g.textAlign = 'right'; g.textBaseline = 'alphabetic';
  g.shadowColor = '#000a'; g.shadowBlur = s * 0.35; g.fillStyle = '#ffffffd9'; g.fillText(text, c.width - s, c.height - s, c.width - 2 * s); g.restore();
}

/* ================================================================
   Suggestions: finished versions of this photo to choose from
   ================================================================ */
const KEEP = [...GEOKEYS, 'lensDist', 'perspV', 'perspH', 'lensScale', 'ca', 'masks', 'spots'];
const SUGS = [['So wie jetzt', null], ['Natürlich', null, 0], ['Leuchtend', 'vivid', 80], ['Warm', 'golden', 80], ['Kühl', 'nordic', 85], ['Kino', 'teal', 90], ['Dramatisch', 'moody', 90], ['Weich', 'portrait', 100], ['Schwarzweiß', 'bw', 100]];
{
  const d = el('dialog', '', '<h2>Vorschläge für dieses Foto</h2><div class="dbody"><p class="hint">Klick auf die Version, die dir gefällt. Du kannst danach alles weiter anpassen.</p><div id="sGrid"></div></div><div class="dfoot"><button class="btn">Abbrechen</button></div>');
  d.id = 'dSug'; document.body.append(d); d.querySelector('.btn').onclick = () => d.close();
}
async function openSuggest() {
  if (!cur?.stats || loadedId !== cur.id) return; exitCrop(); const me = cur, base = D(); for (const k of KEEP) base[k] = structuredClone(cur.settings[k]);
  const auto = autoSettings(cur.stats, base), grid = $('#sGrid'), [ow, oh] = outSize(cur.settings), s = 560 / Math.max(ow, oh); grid.replaceChildren(); $('#dSug').showModal();
  for (const [name, look, amt] of SUGS) {
    if (cur !== me || !$('#dSug').open) return;
    const set = amt === undefined ? cur.settings : Object.assign(structuredClone(auto), look ? { look, lookAmt: amt } : {});
    const b = el('button', 'sug'), t = el('span'); t.textContent = name; b.append(renderToCanvas(ow * s, oh * s, effective(set)), t);
    b.onclick = () => { $('#dSug').close(); if (amt !== undefined) applySettings(structuredClone(set), `„${name}“ übernommen.`); }; grid.append(b); await pause(0);
  }
}

/* ================================================================
   Own looks
   ================================================================ */
function saveLook(name, s) {
  const e = effective(s), d = {}, curves = {};
  for (const [k, v] of Object.entries(e)) {
    if (KEEP.includes(k) || k === 'look' || k === 'lookAmt' || k === 'curve') continue;
    if (Array.isArray(v)) { if (v.some(x => x)) d[k] = [...v]; }
    else if (/^g(Sh|Mi|Hi)H$/.test(k)) { if (e[k.slice(0, 3) + 'S']) d[k] = v; }
    else if (typeof v === 'number' && v !== DEF[k]) d[k] = Math.round((v - DEF[k]) * 100) / 100;
  }
  for (const c of ['rgb', 'r', 'g', 'b']) if (!isLinear(e.curve[c])) curves[c] = structuredClone(e.curve[c]);
  if (!Object.keys(d).length && !Object.keys(curves).length) return null;
  const L = { id: 'u' + newId(), name, d, curves, own: true }; LOOKS.push(L); (CAT.looks ??= []).push(L); catSave(); drawLooks(); return L;
}
async function askSaveLook() {
  if (!cur) return; if (!catReady) { toast('Eigene Looks gibt es nur in der Lichtwerk-App.'); return; }
  const n = await ask({ title: 'Als Look speichern', text: 'Farben, Licht und Effekte werden gespeichert. Zuschnitt, Masken und Reparaturen gehören zum Foto und bleiben außen vor.', ok: 'Speichern', input: '' }); if (!n) return;
  toast(saveLook(n, cur.settings) ? `Look „${n}“ gespeichert.` : 'Dieses Foto hat noch keine Bearbeitung, die sich als Look speichern lässt.', 3200);
}
async function deleteLook(L) {
  if (!await ask({ title: `Look „${L.name}“ löschen?`, text: 'Fotos, die ihn schon verwenden, sehen weiter gleich aus.', ok: 'Look löschen' })) return;
  L.del = true; catSave(); drawLooks();          // the recipe stays, so that edited photos keep their appearance
}
function loadOwnLooks() { for (const L of CAT.looks || []) if (!LOOKS.some(x => x.id === L.id)) LOOKS.push(L); drawLooks(); }

/* ================================================================
   Versions of one photo
   ================================================================ */
function renderVersions() {
  const box = $('#versBox'); if (!box) return; const p = catOf(cur), l = p?.versions || [];
  box.replaceChildren(el('p', 'hint', l.length ? 'Klick lädt eine Version. Der jetzige Stand bleibt über „Rückgängig“ erreichbar.' : 'Speichere einen Stand, bevor du etwas anderes ausprobierst.'));
  const list = el('div', 'mlist');
  for (const v of l) {
    const m = el('div', 'mitem' + (cur && JSON.stringify(v.s) === JSON.stringify(cur.settings) ? ' sel' : '')), n = el('span', 'nm'), x = el('button', '', '×'); n.textContent = v.name; m.title = new Date(v.at).toLocaleString('de'); x.title = 'Version löschen';
    m.onclick = () => applySettings(Object.assign(D(), structuredClone(v.s)), `Version „${v.name}“ geladen.`);
    x.onclick = e => { e.stopPropagation(); p.versions = p.versions.filter(q => q !== v); catSave(); prune(p); renderVersions(); }; m.append(n, x); list.append(m);
  }
  const b = el('button', 'btn', 'Stand speichern'); b.disabled = !cur; b.onclick = saveVersion; box.append(list, b);
}
function saveVersion() {
  if (!cur) return; if (!cur.path || !catReady) { toast('Versionen gibt es nur für Dateien auf diesem Gerät.'); return; }
  const p = catAdd(cur), l = p.versions ??= []; l.push({ name: 'Version ' + (1 + Math.max(0, ...l.map(v => +(v.name.match(/^Version (\d+)$/)?.[1] || 0)))), at: Date.now(), s: structuredClone(cur.settings) });
  catSave(); renderVersions(); toast('Stand gespeichert.');
}

/* ================================================================
   Automatic straightening: finds the angle at which edges line up best
   ================================================================ */
/** tilt in degrees of the horizontal/vertical lines in a canvas, or null when there is no clear answer */
function tiltOf(c) {
  const w = c.width, h = c.height, d = c.getContext('2d').getImageData(0, 0, w, h).data, g = new Float32Array(w * h), P = [];
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.3 * d[j] + 0.6 * d[j + 1] + 0.1 * d[j + 2];
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x, gx = g[i + 1] - g[i - 1] + (g[i + 1 + w] - g[i - 1 + w] + g[i + 1 - w] - g[i - 1 - w]) / 2, gy = g[i + w] - g[i - w] + (g[i + w + 1] - g[i - w + 1] + g[i + w - 1] - g[i - w - 1]) / 2, m = Math.hypot(gx, gy); if (m < 24) continue;
    const a = Math.abs(gx), b = Math.abs(gy); if (Math.min(a, b) > 0.27 * Math.max(a, b)) continue;      // within 15 degrees of an axis
    P.push([x - w / 2, y - h / 2, b > a, Math.min(m, 120)]);
  }
  if (P.length < 150) return null; const step = Math.max(1, Math.ceil(P.length / 9000)), Q = P.filter((_, i) => i % step === 0), R = Math.ceil(Math.hypot(w, h) / 2) + 2;
  const score = deg => { const t = deg * Math.PI / 180, cs = Math.cos(t), sn = Math.sin(t), H = new Float32Array(2 * R + 2), V = new Float32Array(2 * R + 2); let s = 0;
    for (const [x, y, hor, m] of Q) { const r = (hor ? y * cs - x * sn : x * cs + y * sn) + R, i = Math.floor(r), f = r - i, T = hor ? H : V; T[i] += m * (1 - f); T[i + 1] += m * f; }
    for (let i = 0; i < H.length; i++) s += H[i] * H[i] + V[i] * V[i]; return s; };
  let best = 0, bs = -1; const all = []; for (let a = -12; a <= 12; a += 0.25) { const s = score(a); all.push(s); if (s > bs) { bs = s; best = a; } }
  for (let a = best - 0.25, b0 = best; a <= b0 + 0.25; a += 0.05) { const s = score(a); if (s > bs) { bs = s; best = a; } }
  const med = [...all].sort((a, b) => a - b)[all.length >> 1]; return bs > med * 1.25 && Math.abs(best) < 11.9 ? best : null;
}
function autoStraighten() {
  if (!cur || loadedId !== cur.id) return; const s = cur.settings, [fw, fh] = frameSize(s), k = 900 / Math.max(fw, fh);
  const t = tiltOf(renderToCanvas(fw * k, fh * k, { ...D(), orient: s.orient, flip: s.flip, lensDist: s.lensDist, perspV: s.perspV, perspH: s.perspH }, true));
  if (t == null) { toast('Keine eindeutigen Linien gefunden. Bitte von Hand gerade richten.', 3200); return; }
  const a = Math.round(TILT_SIGN * t * 10) / 10; if (Math.abs(a - s.angle) < 0.1) { toast('Das Foto ist schon gerade.'); return; }
  const n = structuredClone(s); n.angle = a; applySettings(n, `Um ${String(Math.abs(a)).replace('.', ',')}° gerade gerichtet.`);
}
const TILT_SIGN = -1;

/* ================================================================
   Full-screen viewer: show, rate, sort out
   ================================================================ */
const V = el('section'); V.id = 'show'; V.hidden = true; V.tabIndex = -1;
V.innerHTML = '<canvas></canvas><div id="vTop"><span id="vName"></span><span id="vPos"></span></div><div id="vBar"><button class="btn icon" data-v="prev" title="Vorheriges (←)">‹</button><div id="vStars"></div><button class="btn" data-v="rej" title="Aussortieren (X)">Aussortieren</button><button class="btn" data-v="play" title="Diashow (P)">Diashow</button><button class="btn" data-v="edit" title="Bearbeiten (Enter)">Bearbeiten</button><button class="btn" data-v="close" title="Schließen (Esc)">Schließen</button><button class="btn icon" data-v="next" title="Nächstes (→)">›</button></div>';
document.body.append(V);
let showOpen = false, vList = [], vAt = 0, vTok = 0, vPlay = 0, vHide = 0; const vCache = new Map(); let vChain = Promise.resolve();
const vKey = p => p.id + ':' + p.sv;
/** finished picture at screen size; one at a time, because all share the graphics memory of the editor */
function viewCanvas(p) {
  const k = vKey(p); if (vCache.has(k)) return vCache.get(k);
  const job = vChain.then(async () => {
    const M = Math.max(screen.width, screen.height) * (devicePixelRatio || 1);
    if (p.s) {
      const it = { id: ++uid, name: p.name, path: p.path, size: p.size, settings: Object.assign(D(), structuredClone(p.s)) };
      if (!await loadSource(it, ++selTok)) throw new Error('unterbrochen');
      const [ow, oh] = outSize(it.settings), s = Math.min(1, M / Math.max(ow, oh)); return renderToCanvas(ow * s, oh * s, effective(it.settings));
    }
    const b = await createImageBitmap(await blobOf(p), { imageOrientation: 'from-image' }), s = Math.min(1, M / Math.max(b.width, b.height)), c = document.createElement('canvas'); c.width = Math.round(b.width * s); c.height = Math.round(b.height * s);
    const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(b, 0, 0, c.width, c.height); b.close(); return c;
  });
  vChain = job.catch(() => {}); vCache.set(k, job); job.catch(() => vCache.delete(k)); while (vCache.size > 5) vCache.delete(vCache.keys().next().value); return job;
}
async function viewShow(i) {
  if (!vList.length) { closeShow(); return; } vAt = (i + vList.length) % vList.length; const p = vList[vAt], tok = ++vTok; viewSync(); let c;
  try { c = await viewCanvas(p); } catch (e) { if (tok === vTok && showOpen) toast(`„${p.name}“ kann nicht gezeigt werden.`); return; }
  if (tok !== vTok || !showOpen) return; const t = V.querySelector('canvas'); t.width = c.width; t.height = c.height; t.getContext('2d').drawImage(c, 0, 0);
  if (vPlay) { clearTimeout(vPlay); vPlay = setTimeout(() => viewShow(vAt + 1), 4000); }
  if (vList.length > 1) viewCanvas(vList[(vAt + 1) % vList.length]).catch(() => {});
}
function viewSync() {
  const p = vList[vAt]; $('#vName').textContent = p.name; $('#vPos').textContent = `${vAt + 1} von ${vList.length}`;
  $('#vStars').replaceChildren(...[1, 2, 3, 4, 5].map(n => { const b = el('button', n <= p.rating ? 'on' : '', '★'); b.onclick = () => viewRate(n === p.rating ? 0 : n); return b; }));
  V.querySelector('[data-v=rej]').classList.toggle('on', !!p.rej); V.querySelector('[data-v=play]').classList.toggle('on', !!vPlay); V.querySelector('[data-v=play]').textContent = vPlay ? 'Anhalten' : 'Diashow';
}
function keepIn(p) { if (!inGallery(p)) p.keep = 1; }
function viewRate(n) { const p = vList[vAt]; p.rating = n; keepIn(p); catSave(); viewSync(); }
function viewReject() { const p = vList[vAt]; p.rej = !p.rej; keepIn(p); catSave(); viewSync(); if (p.rej && vAt < vList.length - 1) viewShow(vAt + 1); else toast(p.rej ? 'Aussortiert. Die Datei bleibt erhalten.' : 'Wieder aufgenommen.'); }
function openShow(l, at = 0) {
  l = l.filter(p => !st(p).missing); if (!l.length) return; vList = l; vCache.clear(); showOpen = true; V.hidden = false; V.focus(); syncFull(); viewWake(); viewShow(Math.max(0, at));
}
function closeShow() {
  if (!showOpen) return; showOpen = false; vTok++; clearTimeout(vPlay); vPlay = 0; V.hidden = true; vCache.clear(); syncFull();
  const p = vList[vAt]; if (p && !TOUCH) { gsel.clear(); gsel.add(p.id); anchor = p.id; } renderGallery(); cells.get(p?.id)?.scrollIntoView({ block: 'nearest' });
}
function viewWake() { V.classList.remove('idle'); clearTimeout(vHide); vHide = setTimeout(() => V.classList.add('idle'), 2500); }
const VACT = {
  prev: () => viewShow(vAt - 1), next: () => viewShow(vAt + 1), rej: viewReject, close: closeShow,
  play: () => { if (vPlay) { clearTimeout(vPlay); vPlay = 0; } else vPlay = setTimeout(() => viewShow(vAt + 1), 4000); viewSync(); },
  edit: () => { const p = vList[vAt]; closeShow(); openPhotos([p]); },
};
for (const b of V.querySelectorAll('[data-v]')) b.onclick = () => { VACT[b.dataset.v](); V.focus(); };
V.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') viewWake(); }); V.addEventListener('wheel', e => { viewShow(vAt + Math.sign(e.deltaY)); });
function showKey(e, k) {
  const a = { ArrowRight: 'next', ArrowLeft: 'prev', ' ': 'next', Escape: 'close', Enter: 'edit' }[e.key] || { x: 'rej', p: 'play' }[k];
  if (a) { e.preventDefault(); VACT[a](); } else if (/^[0-5]$/.test(e.key)) viewRate(+e.key);
}

/* ================================================================
   Copy an edit to several photos in the gallery
   ================================================================ */
function galCopy(p) { clipboard = geoless(Object.assign(D(), structuredClone(p.s || {}))); store.set('lw:clip', clipboard); syncButtons(); syncSel(); toast('Bearbeitung kopiert. Wähle nun die Fotos aus, die sie bekommen sollen.', 3200); }
function galPaste(l) {
  if (!clipboard) return; let n = 0;
  for (const p of l) {
    const it = lib.find(x => samePath(x.path, p.path)), s = Object.assign(D(), structuredClone(p.s || {}), structuredClone(clipboard)), ed = isEdited(s); keepIn(p);
    if (it) { it.settings = structuredClone(s); it.hist = it.hist.slice(0, it.hIdx + 1); it.hist.push(JSON.stringify(s)); it.hIdx = it.hist.length - 1; it.thDone = false; if (it === cur) loadedId = -1; }
    p.s = ed ? s : null; p.edited = Date.now(); p.sv++; st(p).tfail = false; n++;
    if (ed) store.set('lw:e:' + p.name + '|' + p.size, s); else try { localStorage.removeItem('lw:e:' + p.name + '|' + p.size); } catch { }
  }
  catSave(); syncUI(); renderGallery(); toast(n === 1 ? 'Bearbeitung auf 1 Foto übertragen.' : `Bearbeitung auf ${n} Fotos übertragen.`);
}
$('#cAuto').onclick = autoStraighten;
