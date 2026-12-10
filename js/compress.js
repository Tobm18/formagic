// Compression sans perte d'un PDF (pdf-lib) : rien de ce qui s'affiche ou s'imprime ne change.
// - flux recompressés au niveau maximal (Deflate niveau 9), flux non compressés ou en ASCII compressés ;
// - images « brutes » ou en Deflate : prédicteur PNG (comme un PNG optimisé), sans toucher aux pixels ;
// - JPEG : métadonnées internes retirées (EXIF, aperçus, commentaires), image intacte ;
// - objets identiques fusionnés (polices, images, profils couleur répétés), objets inutilisés supprimés ;
// - données sans effet sur l'affichage retirées : miniatures de pages, données privées d'applications
//   (PieceInfo), métadonnées XMP attachées aux images et aux polices ;
// - structure compacte : objets regroupés dans des flux d'objets et table des références compressée.
import {
  PDFName, PDFDict, PDFArray, PDFNumber, PDFRef, PDFRawStream, PDFStream, PDFNull, PDFBool, decodePDFRawStream,
} from '../lib/pdf-lib/pdf-lib.esm.min.js';
import { zlibSync } from '../lib/fflate/fflate.esm.min.js';

const N = (s) => PDFName.of(s);
const ALIAS = { AHx: 'ASCIIHexDecode', A85: 'ASCII85Decode', RL: 'RunLengthDecode', Fl: 'FlateDecode', LZW: 'LZWDecode', DCT: 'DCTDecode', CCF: 'CCITTFaxDecode' };
const TEXTUAL = new Set(['ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode']);
const ZIP = new Set(['FlateDecode', 'LZWDecode']);
const nameOf = (o) => (o instanceof PDFName ? (ALIAS[o.decodeText()] || o.decodeText()) : null);

const deflate = (data) => zlibSync(data, { level: 9, mem: 12 });

/**
 * Optimise le document pdf-lib `doc` en place.
 * onProgress(0..1) suit l'avancement. Renvoie des statistiques.
 */
export async function compressDoc(doc, { onProgress } = {}) {
  const ctx = doc.context;
  const stats = { streams: 0, images: 0, jpegs: 0, duplicates: 0, removed: 0, cleaned: 0 };
  let last = now();
  const tick = async (p) => {
    if (now() - last > 40) { onProgress?.(p); await new Promise((r) => setTimeout(r)); last = now(); }
  };

  // 1) Données sans effet sur l'affichage
  const catalog = ctx.lookup(ctx.trailerInfo.Root);
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    const d = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    if (!d) continue;
    const type = nameOf(d.get(N('Type')));
    const sub = nameOf(d.get(N('Subtype')));
    if (d.has(N('PieceInfo'))) { d.delete(N('PieceInfo')); stats.cleaned++; }
    if (type === 'Page' && d.has(N('Thumb'))) { d.delete(N('Thumb')); stats.cleaned++; }
    const isResource = sub === 'Image' || sub === 'Form' || type === 'FontDescriptor' || type === 'Font';
    if (isResource && d !== catalog && d.has(N('Metadata'))) { d.delete(N('Metadata')); stats.cleaned++; }
  }
  stats.removed += collect(ctx);
  onProgress?.(0.05);

  // 2) Flux
  const entries = ctx.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFStream);
  for (let i = 0; i < entries.length; i++) {
    const [ref, s] = entries[i];
    await tick(0.05 + (0.8 * i) / entries.length);
    try {
      const r = optimizeStream(ctx, s);
      if (!r) continue;
      ctx.assign(ref, r.stream);
      stats.streams++;
      if (r.kind === 'image') stats.images++;
      if (r.kind === 'jpeg') stats.jpegs++;
    } catch (e) {
      console.warn('Flux laissé tel quel', ref.toString(), e);
    }
  }

  // 3) Objets identiques (plusieurs passes : fusionner deux polices peut rendre identiques leurs descripteurs…)
  for (let pass = 0; pass < 4; pass++) {
    await tick(0.86 + pass * 0.03);
    const n = await dedupe(ctx);
    stats.duplicates += n;
    if (!n) break;
  }
  stats.removed += collect(ctx);
  onProgress?.(1);
  return stats;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// ---------- Filtres ----------
function filtersOf(ctx, dict) {
  const f = ctx.lookup(dict.get(N('Filter')));
  const p = ctx.lookup(dict.get(N('DecodeParms')) ?? dict.get(N('DP')));
  const parm = (o) => { const v = ctx.lookup(o); return v instanceof PDFDict ? v : null; };
  if (f == null) return { names: [], parms: [] };
  if (f instanceof PDFName) return { names: [nameOf(f)], parms: [parm(p instanceof PDFArray ? p.get(0) : p)] };
  if (f instanceof PDFArray) {
    const names = [], parms = [];
    for (let i = 0; i < f.size(); i++) {
      const n = nameOf(ctx.lookup(f.get(i)));
      if (!n) return null;
      names.push(n);
      parms.push(p instanceof PDFArray ? parm(p.get(i)) : i === 0 ? parm(p) : null);
    }
    return { names, parms };
  }
  return null;
}

function decodeOne(ctx, name, parms, data) {
  const d = ctx.obj({});
  d.set(N('Filter'), N(name));
  if (parms) d.set(N('DecodeParms'), parms);
  return decodePDFRawStream(PDFRawStream.of(d, data)).decode();
}

/** Paramètres du prédicteur PNG/TIFF à conserver (ceux de LZW n'ont pas EarlyChange en Deflate) */
function predictorParms(ctx, parms) {
  if (!parms) return null;
  const pr = ctx.lookup(parms.get(N('Predictor')));
  if (!(pr instanceof PDFNumber) || pr.asNumber() <= 1) return null;
  const out = parms.clone(ctx);
  out.delete(N('EarlyChange'));
  return out;
}

function setFilters(ctx, dict, names, parms) {
  dict.delete(N('Filter')); dict.delete(N('DecodeParms')); dict.delete(N('DP')); dict.delete(N('DL'));
  if (!names.length) return;
  dict.set(N('Filter'), names.length === 1 ? N(names[0]) : ctx.obj(names.map((n) => N(n))));
  if (parms.some(Boolean)) {
    dict.set(N('DecodeParms'), parms.length === 1 ? parms[0] : ctx.obj(parms.map((p) => p || PDFNull)));
  }
}

/** Renvoie { stream, kind } si une version plus petite a été trouvée, sinon null. */
function optimizeStream(ctx, s) {
  const dict0 = s.dict;
  const type = nameOf(dict0.get(N('Type')));
  if (type === 'XRef' || type === 'ObjStm' || type === 'Metadata') return null;
  if (dict0.has(N('F'))) return null; // données dans un fichier externe
  let contents, fl, origLen;
  if (s instanceof PDFRawStream) {
    contents = s.contents;
    origLen = contents.length;
    fl = filtersOf(ctx, dict0);
  } else if (typeof s.getUnencodedContents === 'function') {
    // flux créé pendant cette session (texte, dessins ajoutés) : repartir du contenu non compressé
    contents = s.getUnencodedContents();
    origLen = s.getContentsSize?.() ?? s.getContents().length;
    fl = { names: [], parms: [] };
  } else return null;
  if (!fl || fl.names.includes('Crypt')) return null;

  // Décoder les filtres « réversibles » de tête : ASCII…, puis un éventuel Deflate / LZW
  let data = contents, k = 0, zipParms = null, hadZip = false;
  while (k < fl.names.length && TEXTUAL.has(fl.names[k])) { data = decodeOne(ctx, fl.names[k], fl.parms[k], data); k++; }
  if (k < fl.names.length && ZIP.has(fl.names[k])) {
    data = decodeOne(ctx, fl.names[k], fl.parms[k], data);
    zipParms = predictorParms(ctx, fl.parms[k]);
    hadZip = true;
    k++;
  }
  const rest = fl.names.slice(k), restParms = fl.parms.slice(k);
  if (rest.some((n) => TEXTUAL.has(n) || ZIP.has(n))) return null; // ordre inhabituel : on n'y touche pas

  const cands = [];
  let kind = 'stream';
  const sub = nameOf(dict0.get(N('Subtype')));
  if (rest.length === 1 && rest[0] === 'DCTDecode') {
    const stripped = stripJpeg(data, dict0.has(N('ColorSpace')));
    if (stripped.length < data.length) kind = 'jpeg';
    // (pas d'enveloppe Deflate autour du JPEG : gain minime, et moins bien lu par certains appareils)
    cands.push({ data: stripped, names: ['DCTDecode'], parms: restParms });
  } else {
    cands.push({ data: deflate(data), names: ['FlateDecode', ...rest], parms: [zipParms, ...restParms] });
    if (rest.length && !hadZip) cands.push({ data, names: rest, parms: restParms });
  }
  // Image en pixels bruts : prédicteur PNG (souvent bien plus compact que Deflate seul)
  if (sub === 'Image' && !rest.length && !zipParms && data.length >= 1024) {
    const geo = imageGeometry(ctx, dict0);
    if (geo) {
      const pred = pngPredict(data, geo);
      if (pred) {
        const parms = ctx.obj({ Predictor: 15, Colors: geo.colors, BitsPerComponent: geo.bpc, Columns: geo.w });
        cands.push({ data: deflate(pred), names: ['FlateDecode'], parms: [parms], kind: 'image' });
      }
    }
  }
  let best = null;
  for (const c of cands) if (!best || c.data.length < best.data.length) best = c;
  // un gain de quelques octets ne vaut pas une réécriture
  if (!best || best.data.length >= origLen - 8) return null;
  const dict = dict0.clone(ctx);
  setFilters(ctx, dict, best.names, best.parms);
  dict.delete(N('Length'));
  return { stream: PDFRawStream.of(dict, best.data), kind: best.kind || kind };
}

// ---------- Images ----------
function componentsOf(ctx, cs) {
  cs = ctx.lookup(cs);
  const n = nameOf(cs);
  if (n) return { DeviceGray: 1, G: 1, CalGray: 1, DeviceRGB: 3, RGB: 3, CalRGB: 3, DeviceCMYK: 4, CMYK: 4 }[n] || 0;
  if (cs instanceof PDFArray && cs.size()) {
    const fam = nameOf(ctx.lookup(cs.get(0)));
    if (fam === 'ICCBased') {
      const icc = ctx.lookup(cs.get(1));
      const nn = icc instanceof PDFStream ? ctx.lookup(icc.dict.get(N('N'))) : null;
      return nn instanceof PDFNumber ? nn.asNumber() : 0;
    }
    if (fam === 'Indexed' || fam === 'I' || fam === 'Separation' || fam === 'CalGray') return 1;
    if (fam === 'CalRGB' || fam === 'Lab') return 3;
    if (fam === 'DeviceN') { const names = ctx.lookup(cs.get(1)); return names instanceof PDFArray ? names.size() : 0; }
  }
  return 0;
}

function imageGeometry(ctx, d) {
  const num = (k) => { const v = ctx.lookup(d.get(N(k))); return v instanceof PDFNumber ? v.asNumber() : 0; };
  const w = num('Width'), h = num('Height');
  const mask = ctx.lookup(d.get(N('ImageMask')));
  const isMask = mask instanceof PDFBool && mask.asBoolean();
  const bpc = isMask ? 1 : num('BitsPerComponent');
  const colors = isMask ? 1 : componentsOf(ctx, d.get(N('ColorSpace')));
  if (!w || !h || !colors || ![1, 2, 4, 8, 16].includes(bpc)) return null;
  return { w, h, bpc, colors };
}

/** Filtres PNG choisis ligne par ligne (heuristique de la somme des écarts minimale) */
function pngPredict(data, { w, h, bpc, colors }) {
  const rowLen = Math.ceil((colors * bpc * w) / 8);
  if (data.length < rowLen * h) return null;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const out = new Uint8Array((rowLen + 1) * h);
  const tmp = [0, 1, 2, 3, 4].map(() => new Uint8Array(rowLen));
  const zero = new Uint8Array(rowLen);
  for (let y = 0; y < h; y++) {
    const cur = data.subarray(y * rowLen, (y + 1) * rowLen);
    const up = y ? data.subarray((y - 1) * rowLen, y * rowLen) : zero;
    let bestF = 0, bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const t = tmp[f];
      let sum = 0;
      for (let i = 0; i < rowLen; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0, b = up[i], c = i >= bpp ? up[i - bpp] : 0;
        let v;
        if (f === 0) v = cur[i];
        else if (f === 1) v = cur[i] - a;
        else if (f === 2) v = cur[i] - b;
        else if (f === 3) v = cur[i] - ((a + b) >> 1);
        else {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = cur[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
        }
        v &= 255;
        t[i] = v;
        sum += v < 128 ? v : 256 - v;
        if (sum >= bestSum) break;
      }
      if (sum < bestSum) { bestSum = sum; bestF = f; }
    }
    // la boucle peut s'être arrêtée tôt : recalculer la ligne retenue en entier
    const o = y * (rowLen + 1);
    out[o] = bestF;
    for (let i = 0; i < rowLen; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = up[i], c = i >= bpp ? up[i - bpp] : 0;
      let v;
      if (bestF === 0) v = cur[i];
      else if (bestF === 1) v = cur[i] - a;
      else if (bestF === 2) v = cur[i] - b;
      else if (bestF === 3) v = cur[i] - ((a + b) >> 1);
      else {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = cur[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      out[o + 1 + i] = v & 255;
    }
  }
  return out;
}

/**
 * Retire d'un JPEG les segments sans effet sur l'image : EXIF / XMP (APP1), aperçus et données d'applications
 * (APP3 à APP13, APP15), commentaires. Conservés : JFIF (APP0), Adobe (APP14, transformation des couleurs) et
 * le profil ICC (APP2) quand le PDF ne donne pas lui-même l'espace colorimétrique.
 */
function stripJpeg(d, hasColorSpace) {
  if (d.length < 4 || d[0] !== 0xff || d[1] !== 0xd8) return d;
  const parts = [d.subarray(0, 2)];
  let p = 2, dropped = 0;
  while (p + 4 <= d.length) {
    if (d[p] !== 0xff) return d;
    const m = d[p + 1];
    if (m === 0xff) { p++; continue; }
    if (m === 0xda) { parts.push(d.subarray(p)); break; } // début des données compressées
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { parts.push(d.subarray(p, p + 2)); p += 2; continue; }
    const len = (d[p + 2] << 8) | d[p + 3];
    if (len < 2 || p + 2 + len > d.length) return d;
    const drop = m === 0xfe || (m >= 0xe1 && m <= 0xef && m !== 0xee && (m !== 0xe2 || hasColorSpace));
    if (drop) dropped += len + 2; else parts.push(d.subarray(p, p + 2 + len));
    p += 2 + len;
  }
  if (!dropped || p + 4 > d.length) return d;
  const out = new Uint8Array(parts.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of parts) { out.set(x, o); o += x.length; }
  return out;
}

// ---------- Objets inutilisés ----------
function collect(ctx) {
  const seen = new Set();
  const stack = [];
  const ti = ctx.trailerInfo || {};
  for (const k of ['Root', 'Info', 'Encrypt']) if (ti[k]) stack.push(ti[k]);
  while (stack.length) {
    const o = stack.pop();
    if (!o) continue;
    if (o instanceof PDFRef) {
      if (seen.has(o)) continue;
      seen.add(o);
      stack.push(ctx.lookup(o));
    } else if (o instanceof PDFDict) {
      for (const [, v] of o.entries()) stack.push(v);
    } else if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) stack.push(o.get(i));
    } else if (o instanceof PDFStream) {
      stack.push(o.dict);
    }
  }
  let removed = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref)) { ctx.delete(ref); removed++; }
  return removed;
}

// ---------- Objets identiques ----------
const MERGEABLE_TYPES = new Set(['Font', 'FontDescriptor', 'ExtGState', 'Encoding', 'Pattern', 'Shading', 'XObject']);

async function hashBytes(bytes) {
  const h = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function dedupe(ctx) {
  const keyOf = new Map(); // clé -> ref canonique
  const map = new Map();   // ref en double -> ref canonique
  const catalog = ctx.trailerInfo.Root;
  for (const [ref, o] of ctx.enumerateIndirectObjects()) {
    if (ref === catalog || ref === ctx.trailerInfo.Info) continue;
    let key = null;
    if (o instanceof PDFRawStream) {
      const d = o.dict.clone(ctx);
      d.delete(N('Length'));
      key = 'S' + d.toString() + '#' + o.contents.length + ':' + (await hashBytes(o.contents));
    } else if (o instanceof PDFDict) {
      const t = nameOf(o.get(N('Type')));
      if (t && MERGEABLE_TYPES.has(t)) key = 'D' + o.toString();
    } else if (o instanceof PDFArray && o.size() && o.get(0) instanceof PDFName) {
      key = 'A' + o.toString(); // espaces colorimétriques ([/ICCBased …], [/Indexed …]…)
    }
    if (!key) continue;
    const canon = keyOf.get(key);
    if (canon) map.set(ref, canon); else keyOf.set(key, ref);
  }
  if (!map.size) return 0;
  const fix = (o) => {
    if (o instanceof PDFDict) {
      for (const [k, v] of o.entries()) {
        if (v instanceof PDFRef) { if (map.has(v)) o.set(k, map.get(v)); } else fix(v);
      }
    } else if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) {
        const v = o.get(i);
        if (v instanceof PDFRef) { if (map.has(v)) o.set(i, map.get(v)); } else fix(v);
      }
    } else if (o instanceof PDFStream) fix(o.dict);
  };
  for (const [, o] of ctx.enumerateIndirectObjects()) fix(o);
  for (const ref of map.keys()) ctx.delete(ref);
  return map.size;
}
