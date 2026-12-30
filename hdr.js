'use strict';
/* ================================================================
   HDR blend: exposure fusion (Mertens et al.) on the GPU.
   Every exposure is aligned to a reference, weighted per pixel by how well it is exposed,
   and the exposures are mixed in a Laplacian pyramid so that no seams appear.
   ================================================================ */
let hdrBusy = false;
const HDR_MAX = TOUCH ? 12e6 : 40e6;                                  // pixels; larger sets are scaled down to save graphics memory

/* ---------- 1. alignment (CPU, on a reduced grey copy) ---------- */
function grayOf(bmp, max) {
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height)), w = Math.max(8, Math.round(bmp.width * s)), h = Math.max(8, Math.round(bmp.height * s));
  const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high'; x.drawImage(bmp, 0, 0, w, h); const d = x.getImageData(0, 0, w, h).data, g = new Float32Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2];
  return { w, h, d: g };
}
function halve(a) {
  const w = a.w >> 1, h = a.h >> 1, d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = 2 * y * a.w + 2 * x; d[y * w + x] = (a.d[i] + a.d[i + 1] + a.d[i + a.w] + a.d[i + a.w + 1]) / 4; }
  return { w, h, d };
}
function cdf(g) { const c = new Float64Array(256); for (const v of g.d) c[Math.min(255, Math.round(v))]++; for (let i = 1; i < 256; i++) c[i] += c[i - 1]; for (let i = 0; i < 256; i++) c[i] /= g.d.length; return c; }
/** brightness of image k -> range of brightness the same thing has in the reference (histogram matching) */
function matchLut(ck, cr) {
  const inv = q => { let i = 0; while (i < 255 && cr[i] < q - 1e-9) i++; return i; }, lo = new Float32Array(256), hi = new Float32Array(256);
  for (let v = 0; v < 256; v++) { lo[v] = inv(v ? ck[v - 1] + 1e-6 : 0); hi[v] = Math.max(lo[v], inv(ck[v])); }
  return { lo, hi };
}
/** exposure curve between two aligned pictures, ref = b * img^g in linear light (robust fit; moving objects are outliers) */
function fitCurve(ref, img, T) {
  const { w, h } = ref, m = Math.max(w, h), J = new Uint32Array(65536);
  for (let y = 2; y < h - 2; y += 2) for (let x = 2; x < w - 2; x += 2) {
    const px = (x + 0.5 - w / 2) / m, py = (y + 0.5 - h / 2) / m, X = Math.round(((1 + T[0]) * px - T[1] * py + T[2]) * m + w / 2 - 0.5), Y = Math.round((T[1] * px + (1 + T[0]) * py + T[3]) * m + h / 2 - 0.5);
    if (X >= 0 && Y >= 0 && X < w && Y < h) J[Math.min(255, Math.round(img.d[Y * w + X])) * 256 + Math.min(255, Math.round(ref.d[y * w + x]))]++;
  }
  const pts = [];
  for (let k = 8; k <= 242; k++) { let n = 0; for (let r = 0; r < 256; r++) n += J[k * 256 + r]; if (n < 8) continue; let a = 0, r = 0; while (r < 255 && (a += J[k * 256 + r]) < n / 2) r++; if (r >= 8 && r <= 242) pts.push([Math.log(sToL(k / 255)), Math.log(sToL(r / 255)), Math.sqrt(n)]); }
  let g = 1, lb = 0; if (pts.length < 3) return null;
  for (let it = 0; it < 25; it++) {
    let sw = 0, sx = 0, sy = 0, xx = 0, xy = 0;
    for (const [x, y, n] of pts) { const e = it ? y - lb - g * x : 0, W = n / (1 + (e / 0.25) ** 2); sw += W; sx += W * x; sy += W * y; xx += W * x * x; xy += W * x * y; }
    const mx = sx / sw, my = sy / sw, v = xx / sw - mx * mx; g = clamp((xy / sw - mx * my + 0.1) / (v + 0.1), 0.5, 2); lb = my - g * mx;   // pulled slightly towards g = 1
  }
  return { b: Math.exp(lb), g };
}
const curveLut = c => { const l = Float32Array.from({ length: 256 }, (_, v) => Math.min(255, 255 * lToS(c.b * Math.pow(sToL(v / 255), c.g)))); return { lo: l, hi: l }; };
/** similarity transform T = [scale-1, rotation, tx, ty] in units of the longer side, reference -> image */
function alignTo(ref, img, lut, start) {
  const mid = v => { const a = Math.min(255, Math.max(0, v)), i = Math.floor(a), f = a - i, m = j => (lut.lo[j] + lut.hi[j]) / 2; return i >= 255 ? m(255) : m(i) * (1 - f) + m(i + 1) * f; };
  const R = [ref], K = [{ w: img.w, h: img.h, d: img.d.map(mid) }], U = [img];
  while (Math.max(R[0].w, R[0].h) > 140) { R.unshift(halve(R[0])); K.unshift(halve(K[0])); U.unshift(halve(U[0])); }
  const T = start ? [...start] : [0, 0, 0, 0];
  if (!start) { // coarse shift: exhaustive search on the smallest level
    const r = R[0], k = K[0], m = Math.max(r.w, r.h), n = Math.round(m * 0.09); let best = Infinity;
    for (let dy = -n; dy <= n; dy++) for (let dx = -n; dx <= n; dx++) {
      let s = 0, c = 0; for (let y = Math.max(0, -dy); y < Math.min(r.h, r.h - dy); y++) for (let x = Math.max(0, -dx); x < Math.min(r.w, r.w - dx); x++) { s += Math.min(40, Math.abs(k.d[(y + dy) * r.w + x + dx] - r.d[y * r.w + x])); c++; }
      s = s / c + 0.002 * Math.hypot(dx, dy); if (s < best) { best = s; T[2] = dx / m; T[3] = dy / m; }
    }
  }
  const pass = (L, T, solve) => {
    const r = R[L], k = K[L], u = U[L], { w, h } = r, m = Math.max(w, h), step = w * h > 6e5 ? 2 : 1, H = new Float64Array(16), b = new Float64Array(4); let err = 0, cnt = 0;
    for (let y = 1; y < h - 1; y += step) for (let x = 1; x < w - 1; x += step) {
      const i = y * w + x, v = r.d[i]; if (v < 6 || v > 249) continue;
      const px = (x + 0.5 - w / 2) / m, py = (y + 0.5 - h / 2) / m;
      const qx = ((1 + T[0]) * px - T[1] * py + T[2]) * m + w / 2 - 0.5, qy = (T[1] * px + (1 + T[0]) * py + T[3]) * m + h / 2 - 0.5;
      const X = Math.floor(qx), Y = Math.floor(qy); if (X < 0 || Y < 0 || X >= w - 1 || Y >= h - 1) continue;
      const j = Y * w + X, uu = u.d[j]; if (uu < 6 || uu > 249) continue;
      const fx = qx - X, fy = qy - Y, e = (k.d[j] * (1 - fx) + k.d[j + 1] * fx) * (1 - fy) + (k.d[j + w] * (1 - fx) + k.d[j + w + 1] * fx) * fy - v, ae = Math.abs(e);
      if (e + v > 250) continue;
      err += Math.min(ae, 40); cnt++; if (!solve) continue;
      const gx = (r.d[i + 1] - r.d[i - 1]) / 2 * m, gy = (r.d[i + w] - r.d[i - w]) / 2 * m, W = ae < 8 ? 1 : 8 / ae / (1 + ae / 30);
      const J0 = gx * px + gy * py, J1 = gy * px - gx * py, J = [J0, J1, gx, gy];
      for (let a = 0; a < 4; a++) { b[a] += W * J[a] * e; for (let c = a; c < 4; c++) H[a * 4 + c] += W * J[a] * J[c]; }
    }
    return { H, b, err: cnt ? err / cnt : Infinity, cnt };
  };
  const solve4 = (H, b) => { // Cholesky-free elimination with light damping
    const A = []; for (let a = 0; a < 4; a++) { A.push([]); for (let c = 0; c < 4; c++) A[a].push(a <= c ? H[a * 4 + c] : H[c * 4 + a]); A[a][a] = A[a][a] * 1.0001 + 1e-6; A[a].push(b[a]); }
    for (let a = 0; a < 4; a++) { const p = A[a][a]; for (let c = a; c < 5; c++) A[a][c] /= p; for (let r = 0; r < 4; r++) if (r !== a) { const f = A[r][a]; for (let c = a; c < 5; c++) A[r][c] -= f * A[a][c]; } }
    return A.map(r => r[4]);
  };
  for (let L = start ? Math.max(0, R.length - 2) : 0; L < R.length; L++) {
    const m = Math.max(R[L].w, R[L].h);
    for (let it = 0; it < (L < R.length - 1 ? 14 : 7); it++) {
      const r = pass(L, T, true); if (r.cnt < 200) break; const d = solve4(r.H, r.b); if (!d.every(isFinite)) break;
      for (let a = 0; a < 4; a++) T[a] -= d[a];
      if (Math.hypot(d[2], d[3]) * m < 0.01 && Math.hypot(d[0], d[1]) * m < 0.02) break;
    }
  }
  const L = R.length - 1, e1 = pass(L, T).err, e0 = pass(L, [0, 0, 0, 0]).err;
  const ok = Math.abs(T[0]) < 0.06 && Math.abs(T[1]) < 0.09 && Math.hypot(T[2], T[3]) < 0.15 && e1 <= e0 * 1.001 + 0.1;
  return ok ? { T, ok: true, e0, e1 } : { T: [0, 0, 0, 0], ok: false, e0, e1 };
}

/* ---------- 2. fusion (GPU) ---------- */
const HFS = `#version 300 es
precision highp float; precision highp sampler2D; in vec2 vUv; out vec4 o;
uniform sampler2D uA, uB, uC; uniform vec2 uCur; uniform vec4 uT; uniform vec2 uIso, uPx; uniform vec3 uW; uniform vec2 uGh; uniform float uLod, uRefImg; uniform vec2 uRange; uniform int uMode;
const vec3 LU = vec3(0.2126,0.7152,0.0722);
float hash(vec2 p){ vec3 q=fract(vec3(p.xyx)*.1031); q+=dot(q,q.yzx+33.33); return fract((q.x+q.y)*q.z); }
vec3 conv(vec3 a, vec2 c){                           // same light, other exposure
  vec3 l=mix(a/12.92,pow((a+.055)/1.055,vec3(2.4)),step(vec3(.04045),a)); l=min(c.x*pow(max(l,vec3(1e-5)),vec3(c.y)),vec3(1.));
  return mix(l*12.92,1.055*pow(l,vec3(1./2.4))-.055,step(vec3(.0031308),l));
}
vec3 off(vec3 a, vec3 b, vec2 c){                    // how far b is from what a predicts; clipped values only give a limit
  vec3 p=conv(a,c); vec3 lo=mix(p,vec3(0.),step(a,vec3(.03))), hi=mix(p,vec3(1.),step(vec3(.96),a));
  return max(max(lo-b,b-hi),vec3(0.));
}
vec4 expo(vec2 uv){                                  // rgb = aligned pixel, a = raw weight
  vec2 p=(uv-.5)*uIso, q=vec2((1.+uT.x)*p.x-uT.y*p.y, uT.y*p.x+(1.+uT.x)*p.y)+uT.zw, s=q/uIso+.5;
  vec3 c=textureLod(uA,s,0.).rgb;
  bool outside=uRefImg<.5 && (any(lessThan(s,vec2(0.)))||any(greaterThan(s,vec2(1.)))); float gh=0.;
  if(uGh.y>0. && uRefImg<.5){                        // something moved here (or nothing was recorded): use the reference, converted to this exposure
    vec2 inv=vec2(pow(uCur.x,-1./uCur.y),1./uCur.y);
    vec3 k=textureLod(uA,s,uLod).rgb, r=textureLod(uC,uv,uLod).rgb, d=max(off(k,r,uCur),off(r,k,inv)*.7);
    gh=outside?1.:smoothstep(uGh.x,uGh.y,max(d.r,max(d.g,d.b)));
    float rm=max(r.r,max(r.g,r.b)); if(!outside) gh*=(1.-smoothstep(.9,.97,rm))*smoothstep(.02,.06,rm);   // a clipped reference knows nothing
    c=mix(c,conv(textureLod(uC,uv,0.).rgb,inv),gh);
  } else if(outside) return vec4(c,0.);
  vec3 g=(c-.5)/uW.x; float we=exp(-.5*dot(g,g));
  float m=(c.r+c.g+c.b)/3., sat=sqrt(dot(c-m,c-m)/3.);
  float lap=abs(4.*dot(c,LU)-dot(textureLod(uA,s+vec2(uPx.x,0.),0.).rgb+textureLod(uA,s-vec2(uPx.x,0.),0.).rgb+textureLod(uA,s+vec2(0.,uPx.y),0.).rgb+textureLod(uA,s-vec2(0.,uPx.y),0.).rgb,LU));
  float w=(we+1e-4)*pow(sat+.06,uW.y)*pow(lap*(1.-gh)+.03,uW.z)*64.;
  return vec4(c,w);
}
vec4 up(sampler2D t, vec2 uv){ vec2 h=.5/vec2(textureSize(t,0)); return .25*(texture(t,uv+h)+texture(t,uv-h)+texture(t,uv+vec2(h.x,-h.y))+texture(t,uv+vec2(-h.x,h.y))); }
void main(){
  if(uMode==0){ o=vec4(expo(vUv).a); }                                                        // sum of weights
  else if(uMode==1){ vec4 e=expo(vUv); o=vec4(e.rgb, e.a/max(texelFetch(uB,ivec2(gl_FragCoord.xy),0).r,1e-6)); }  // finest level
  else if(uMode==2){ vec2 h=.75/vec2(textureSize(uA,0)); o=.25*(texture(uA,vUv+h)+texture(uA,vUv-h)+texture(uA,vUv+vec2(h.x,-h.y))+texture(uA,vUv+vec2(-h.x,h.y))); }  // next level
  else if(uMode==3){ vec4 g=texelFetch(uA,ivec2(gl_FragCoord.xy),0); o=vec4((g.rgb-up(uB,vUv).rgb)*g.a,g.a); }  // weighted detail
  else if(uMode==4){ vec4 g=texelFetch(uA,ivec2(gl_FragCoord.xy),0); o=vec4(g.rgb*g.a,g.a); }                   // weighted rest
  else if(uMode==5){ o=vec4(texelFetch(uA,ivec2(gl_FragCoord.xy),0).rgb+up(uB,vUv).rgb,1.); }                   // rebuild
  else if(uMode==6){ o=vec4(texelFetch(uA,ivec2(gl_FragCoord.xy),0).rgb,1.); }
  else { vec3 c=(texelFetch(uA,ivec2(gl_FragCoord.xy),0).rgb-uRange.x)/(uRange.y-uRange.x);
    o=vec4(c+(hash(gl_FragCoord.xy)-.5)/255.,1.); }
}`;
let hdrProg = null;
const HDR_LOOKS = { natural: [0.32, 0.25, 0], balanced: [0.22, 0.5, 0.15], strong: [0.16, 0.8, 0.35] };

/** blobs -> { canvas, notes }. opt: { align, ghost: 0|1|2, look } */
async function hdrFuse(blobs, opt, say = () => {}) {
  if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('Deine Grafikkarte unterstützt HDR-Blends nicht.');
  const n = blobs.length, notes = [], tick = () => new Promise(r => setTimeout(r, 15)), dead = [], fbs = [];
  const decode = async i => {
    let b = await createImageBitmap(blobs[i], { imageOrientation: 'from-image' });
    if (W && (b.width !== W || b.height !== H)) { const s = await createImageBitmap(b, { resizeWidth: W, resizeHeight: H, resizeQuality: 'high' }); b.close(); b = s; }
    return b;
  };
  let W = 0, H = 0; const gray = [], cd = []; let ow, oh;
  for (let i = 0; i < n; i++) {
    say(`Belichtung ${i + 1} von ${n} wird gelesen …`); await tick(); const b = await decode(i);
    if (!i) { ow = b.width; oh = b.height; } else if (b.width !== ow || b.height !== oh) { b.close(); throw new Error('Die Fotos müssen alle gleich groß sein und dieselbe Ausrichtung haben.'); }
    gray.push(grayOf(b, 1600)); cd.push(cdf(gray[i])); b.close();
  }
  const sc = Math.min(1, Math.sqrt(HDR_MAX / (ow * oh)), Math.min(MAXTEX, 16384) / Math.max(ow, oh)); W = Math.round(ow * sc); H = Math.round(oh * sc);
  if (sc < 1) notes.push(`auf ${(W * H / 1e6).toFixed(0)} MP verkleinert`);
  const mean = gray.map(g => g.d.reduce((a, v) => a + v, 0) / g.d.length), ref = mean.reduce((b, v, i) => Math.abs(v - 118) < Math.abs(mean[b] - 118) ? i : b, 0);
  if (Math.max(...mean) - Math.min(...mean) < 8) notes.push('die Fotos sind fast gleich hell');
  const al = [], curves = []; let failed = 0;
  for (let i = 0; i < n; i++) {
    if (i === ref) { al.push({ T: [0, 0, 0, 0], ok: true }); curves.push({ b: 1, g: 1 }); continue; }
    const lut = matchLut(cd[i], cd[ref]); let a = { T: [0, 0, 0, 0], ok: true };
    say(`Belichtung ${i + 1} von ${n} wird ausgerichtet …`); await tick(); 
    if (opt.align) { a = alignTo(gray[ref], gray[i], lut); const cv = a.ok && fitCurve(gray[ref], gray[i], a.T); if (cv) { const b = alignTo(gray[ref], gray[i], curveLut(cv), a.T); if (b.ok) a = b; } if (!a.ok) failed++; }
    al.push(a); curves.push(fitCurve(gray[ref], gray[i], a.T));
  }
  if (failed) notes.push(failed === 1 ? 'ein Foto ließ sich nicht ausrichten' : failed + ' Fotos ließen sich nicht ausrichten');

  const P = hdrProg ??= compile(VS, HFS); while (gl.getError()) { }
  const tex = (w, h, fmt, filter = gl.LINEAR) => {
    const t = gl.createTexture(); dead.push(t); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const f = makeFbo(t); fbs.push(f); return { t, f, w, h };
  };
  const draw = (mode, dst, a, b) => {
    gl.useProgram(P); gl.uniform1i(P.u('uMode'), mode); gl.bindFramebuffer(gl.FRAMEBUFFER, dst.f); gl.viewport(0, 0, dst.w, dst.h);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, b || null); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, a || null); gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  const add = (...a) => { gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE); draw(...a); gl.disable(gl.BLEND); };
  const clear = d => { gl.bindFramebuffer(gl.FRAMEBUFFER, d.f); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); };
  try {
    gl.disable(gl.BLEND);
    const img = gl.createTexture(), refTex = opt.ghost ? gl.createTexture() : null; dead.push(img); if (refTex) dead.push(refTex);
    const iso = [W / Math.max(W, H), H / Math.max(W, H)], lod = Math.max(0, Math.log2(Math.max(W, H) / 700));
    const upload = async (i, t = img) => {
      const b = await decode(i); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, b); b.close(); gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    };
    const setup = i => {
      gl.useProgram(P); const f = (k, ...v) => gl['uniform' + v.length + 'f'](P.u(k), ...v);
      ['uA', 'uB', 'uC'].forEach((k, j) => gl.uniform1i(P.u(k), j));
      f('uT', ...al[i].T); f('uIso', ...iso); f('uPx', 1 / W, 1 / H); f('uW', ...HDR_LOOKS[opt.look]); f('uLod', lod); f('uRefImg', i === ref ? 1 : 0);
      f('uGh', ...(curves[i] ? [[0, 0], [0.07, 0.14], [0.035, 0.08]][opt.ghost] : [0, 0])); f('uCur', curves[i]?.b ?? 1, curves[i]?.g ?? 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, refTex);
    };
    if (refTex) await upload(ref, refTex);
    const sum = tex(W, H, gl.R16F, gl.NEAREST); clear(sum);
    for (let i = 0; i < n; i++) { say(`Belichtung ${i + 1} von ${n} wird bewertet …`); await tick(); await upload(i); setup(i); add(0, sum, img); }
    const pyr = [], acc = []; let w = W, h = H;
    for (;;) { pyr.push(tex(w, h, gl.RGBA16F)); acc.push(tex(w, h, gl.RGBA16F)); clear(acc[acc.length - 1]); if (Math.min(w, h) <= 12) break; w = (w + 1) >> 1; h = (h + 1) >> 1; }
    const top = pyr.length - 1;
    if (gl.getError()) throw new Error('Der Grafikspeicher reicht für diese Fotos nicht aus.');
    for (let i = 0; i < n; i++) {
      say(`Belichtung ${i + 1} von ${n} wird verschmolzen …`); await tick(); await upload(i); setup(i); draw(1, pyr[0], img, sum.t);
      for (let l = 1; l <= top; l++) draw(2, pyr[l], pyr[l - 1].t);
      for (let l = 0; l < top; l++) add(3, acc[l], pyr[l].t, pyr[l + 1].t);
      add(4, acc[top], pyr[top].t);
    }
    say('Foto wird fertiggestellt …'); await tick();
    draw(6, pyr[top], acc[top].t); for (let l = top - 1; l >= 0; l--) draw(5, pyr[l], acc[l].t, pyr[l + 1].t);
    // keep everything inside the visible range, and use most of it
    const m = pyr.find(p => Math.max(p.w, p.h) <= 1200) || pyr[top], fl = new Float32Array(m.w * m.h * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, m.f); gl.readPixels(0, 0, m.w, m.h, gl.RGBA, gl.FLOAT, fl);
    const lum = new Float32Array(m.w * m.h); for (let i = 0; i < lum.length; i++) lum[i] = 0.2126 * fl[4 * i] + 0.7152 * fl[4 * i + 1] + 0.0722 * fl[4 * i + 2]; lum.sort();
    const lo = lum[Math.floor(lum.length * 0.001)], hi = lum[Math.floor((lum.length - 1) * 0.999)];
    const out = tex(W, H, gl.RGBA8, gl.NEAREST); gl.useProgram(P); gl.uniform2f(P.u('uRange'), lo < 0 ? lo : lo * 0.6, hi > 1 ? hi : hi + (1 - hi) * 0.4); draw(7, out, pyr[0].t);
    const c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d'), id = x.createImageData(W, H);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(id.data.buffer)); if (gl.getError() || gl.isContextLost()) throw new Error('Der Grafikspeicher reicht für diese Fotos nicht aus.');
    x.putImageData(id, 0, 0); return { canvas: c, notes, ref, align: al, curves };
  } finally {
    gl.disable(gl.BLEND); gl.bindFramebuffer(gl.FRAMEBUFFER, null); for (const f of fbs) gl.deleteFramebuffer(f); for (const t of dead) gl.deleteTexture(t);
    for (let i = 2; i >= 0; i--) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, null); }
  }
}

/* ================================================================
   Dialog
   ================================================================ */
const HO = Object.assign({ align: true, ghost: 1, look: 'balanced' }, store.get('lw:hdr', {})); let hs = [];
{
  const d = el('dialog', '', `<h2>HDR-Blend</h2><div class="dbody">
    <p class="hint">Wähle zwei oder mehr unterschiedlich belichtete Aufnahmen desselben Motivs. Lichtwerk nimmt aus jeder die gut belichteten Stellen.</p>
    <div id="hList"></div><button class="btn" id="hAdd">Fotos hinzufügen …</button>
    <div class="hopt"><div class="field"><div>Wirkung</div><div class="chips" id="hLook"></div></div><div class="field"><div>Bewegtes bereinigen</div><div class="chips" id="hGhost"></div></div><div class="field"><div>Ausrichten</div><div class="chips" id="hAlign"></div></div></div>
    <div id="hNote"></div></div><div class="dfoot"><button class="btn" id="hNo">Abbrechen</button><button class="btn primary" id="hGo">Verschmelzen</button></div>`);
  d.id = 'dHdr'; document.body.append(d);
}
function hdrChips() {
  for (const [id, key, items] of [['hLook', 'look', [['natural', 'Natürlich'], ['balanced', 'Ausgewogen'], ['strong', 'Kräftig']]], ['hGhost', 'ghost', [[0, 'Aus'], [1, 'Normal'], [2, 'Stark']]], ['hAlign', 'align', [[true, 'An'], [false, 'Aus']]]])
    $('#' + id).replaceChildren(...items.map(([v, n]) => { const c = el('button', 'chip' + (HO[key] === v ? ' on' : '')); c.textContent = n; c.onclick = () => { HO[key] = v; store.set('lw:hdr', HO); hdrChips(); }; return c; }));
}
const evOf = x => x.exp && x.f ? Math.log2(x.f * x.f / x.exp) - Math.log2((x.iso || 100) / 100) : null;
function hdrSync() {
  const on = hs.filter(h => h.on); $('#hGo').disabled = on.length < 2 || on.length > 9;
  const evs = on.map(h => evOf(h.x || {})).filter(v => v != null), base = evs.length ? [...evs].sort((a, b) => a - b)[evs.length >> 1] : 0;
  for (const h of hs) {
    h.node.classList.toggle('on', h.on); h.cb.checked = h.on; const x = h.x || {}, ev = evOf(x), rel = ev == null ? null : base - ev;
    h.info.textContent = x.exp ? (x.exp < 0.4 ? '1/' + Math.round(1 / x.exp) : +x.exp.toFixed(1)) + ' s' + (rel != null && h.on ? ` · ${rel > 0.05 ? '+' : rel < -0.05 ? '−' : ''}${Math.abs(rel).toFixed(1).replace('.', ',')} EV` : '') : '';
  }
  const dims = new Set(on.map(h => h.dim).filter(Boolean));
  $('#hNote').textContent = on.length < 2 ? 'Noch mindestens ' + (on.length ? 'ein Foto' : 'zwei Fotos') + ' auswählen.' : on.length > 9 ? 'Höchstens neun Fotos.' : dims.size > 1 ? 'Die ausgewählten Fotos sind unterschiedlich groß.'
    : `${on.length} Fotos ausgewählt.` + (NAT && on[0].src.path ? ' Das Ergebnis wird als neue Datei neben den Originalen gespeichert.' : '');
  if (dims.size > 1) $('#hGo').disabled = true;
}
async function hdrAdd(list, on) {
  const neu = [];
  for (const s of list) {
    const k = hs.find(h => s.path ? samePath(h.src.path, s.path) : h.src === s || (h.src.name === s.name && h.src.size === s.size)); if (k) { if (on) k.on = true; continue; }
    const node = el('label', 'hs', '<canvas width="300" height="200"></canvas><input type="checkbox"><span></span><small></small>'), h = { src: s, on, node, cb: node.querySelector('input'), info: node.querySelector('small') };
    node.querySelector('span').textContent = s.name; h.cb.onchange = () => { h.on = h.cb.checked; hdrSync(); }; hs.push(h); neu.push(h); $('#hList').append(node);
  }
  hdrSync(); const mine = hs;
  for (const h of neu) {
    if (hs !== mine) return;
    try {
      const b = await blobOf(h.src); h.x = await infoOf(h.src);
      const i = await createImageBitmap(b, { imageOrientation: 'from-image' }), c = h.node.querySelector('canvas'); h.dim = i.width + 'x' + i.height;
      c.width = Math.round(200 * i.width / i.height); const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(i, 0, 0, c.width, 200); i.close();
    } catch (e) { h.info.textContent = 'Kann nicht gelesen werden'; h.on = false; }
    hdrSync();
  }
}
async function openHdr(list) {
  if (hdrBusy || !gl) return; exitCrop(); hs = []; $('#hList').replaceChildren(); hdrChips(); $('#dHdr').showModal();
  if (list?.length) return hdrAdd(list, true);
  if (galOpen) return hdrSync();
  const few = lib.length >= 2 && lib.length <= 5, mine = hs; await hdrAdd(lib, few);
  if (few || !cur || hs !== mine || hs.some(h => h.on)) return;
  // many photos open: preselect the bracket around the current one (same size, seconds apart, different exposure)
  const me = hs.find(h => h.src === cur), t = me?.x?.taken; if (!t) return;
  const grp = hs.filter(h => h.x?.taken && h.dim === me.dim && Math.abs(h.x.taken - t) <= 5000), evs = new Set(grp.map(h => evOf(h.x)?.toFixed(1)));
  if (grp.length >= 2 && grp.length <= 9 && evs.size === grp.length) { for (const h of grp) h.on = true; hdrSync(); }
}
$('#hNo').onclick = () => $('#dHdr').close();
$('#dHdr').onclose = () => { hs = []; };
$('#hAdd').onclick = async () => {
  if (NAT) { const l = await nat('oeffnen', { titel: 'Belichtungen auswählen' }); if (l.length) hdrAdd(l, true); return; }
  const i = el('input'); i.type = 'file'; i.multiple = true; i.accept = 'image/*'; i.onchange = async () => hdrAdd(await resolveFiles([...i.files]), true); i.click();
};
$('#hGo').onclick = async () => {
  const src = hs.filter(h => h.on).map(h => ({ ...h.src, x: h.x })); $('#dHdr').close(); await runHdr(src, HO);
};
async function runHdr(src, opt) {
  if (hdrBusy) return; hdrBusy = true; let entry = null, notes = [];
  try {
    busy('Fotos werden gelesen …'); const blobs = []; for (const s of src) blobs.push(await blobOf(s));
    const r = await hdrFuse(blobs, opt, busy); notes = r.notes; busy('Foto wird gespeichert …');
    const blob = await new Promise(res => r.canvas.toBlob(res, 'image/jpeg', 1)); if (!blob) throw new Error('Das Ergebnis konnte nicht erzeugt werden.');
    const base = src[r.ref], file = await withExif(blob, base.x || {}), name = base.name.replace(/\.[^.]+$/, '') + '_HDR.jpg';
    if (NAT || (WEB && catReady)) {
      let f; const alt = async () => natWrite(await nat('bilderordner') + '\\' + name, file, true);
      if (base.path) try { f = await natWrite(dirOf(base.path) + '\\' + name, file, true); } catch (e) { console.warn(e); f = await alt(); notes.push('gespeichert unter Bilder\\Lichtwerk'); } else f = await alt();
      if (catReady) { const p = catAdd(f, { kind: 'hdr', edited: Date.now(), w: r.canvas.width, h: r.canvas.height, taken: base.x?.taken || 0 }); await saveThumb(p, r.canvas).catch(e => console.warn(e)); }
      entry = f;
    } else entry = ofFile(new File([file], name, { type: 'image/jpeg', lastModified: Date.now() }));
  } catch (e) { console.error(e); toast('HDR-Blend fehlgeschlagen: ' + e.message, 6000); }
  finally { hdrBusy = false; busy(false); }
  if (entry) { closeGallery(false); await addEntries([entry], { quiet: true }); toast(`HDR-Foto gespeichert: ${entry.name}` + (notes.length ? ` (Hinweis: ${notes.join(', ')})` : ''), 4500); }
  else if (galOpen) thumbWork(); else requestRender();
}
