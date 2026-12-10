// Génère un PDF de test pour la compression sans perte (dev/test/heavy.pdf) : flux non compressés, texte en
// ASCII85, image brute, image PNG insérée deux fois, JPEG avec EXIF, miniature de page, PieceInfo.
// Usage : node dev/make-compress-test.mjs   (nécessite Playwright et Chromium, ainsi que @cantoo/pdf-lib de dev/)
import { PDFDocument, PDFName, PDFRawStream, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test');
mkdirSync(dir, { recursive: true });

// Images : capture d'un dégradé (PNG) et d'une « photo » (JPEG)
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
await page.setContent(`<body style="margin:0;width:900px;height:600px;background:linear-gradient(135deg,#1e3c72,#2a5298 40%,#f6d365 80%,#fda085)">
  <div style="font:bold 64px Arial;color:#fff;padding:60px">Graphique 2026</div>
  <svg width="900" height="300" style="position:absolute;top:260px"><polyline fill="none" stroke="#fff" stroke-width="6" points="40,250 180,160 320,200 460,80 600,140 760,40"/></svg></body>`);
const png = await page.screenshot({ type: 'png' });
await page.setContent(`<body style="margin:0;width:900px;height:600px;background:radial-gradient(circle at 30% 40%,#ffd27f,#c0392b 45%,#2c3e50)"></body>`);
let jpg = await page.screenshot({ type: 'jpeg', quality: 85 });
await browser.close();
// EXIF factice de 24 Ko (comme un appareil photo : aperçu intégré, données de prise de vue)
const app1Len = 24 * 1024;
const app1 = Buffer.alloc(app1Len + 2);
app1[0] = 0xff; app1[1] = 0xe1; app1.writeUInt16BE(app1Len, 2); app1.write('Exif\0\0', 4, 'latin1');
for (let i = 10; i < app1.length; i++) app1[i] = (i * 7919) & 255;
jpg = Buffer.concat([jpg.subarray(0, 2), app1, jpg.subarray(2)]);

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const ctx = doc.context;
const pngImg = await doc.embedPng(png);
const pngImg2 = await doc.embedPng(png); // même image insérée deux fois
const jpgImg = await doc.embedJpg(jpg);

for (let p = 0; p < 3; p++) {
  const pg = doc.addPage([595.28, 841.89]);
  pg.drawText(`Rapport annuel — page ${p + 1}`, { x: 50, y: 790, size: 20, font, color: rgb(0.1, 0.2, 0.5) });
  for (let i = 0; i < 40; i++) pg.drawText(`Ligne ${i + 1} : le chiffre d'affaires progresse de ${(i * 1.7).toFixed(1)} % sur la période.`, { x: 50, y: 760 - i * 12, size: 9, font });
  pg.drawImage(p === 1 ? pngImg2 : pngImg, { x: 50, y: 120, width: 300, height: 200 });
  if (p === 2) pg.drawImage(jpgImg, { x: 360, y: 120, width: 180, height: 120 });
  pg.node.set(PDFName.of('PieceInfo'), ctx.obj({ Illustrator: { Private: ctx.obj('x'.repeat(2000)) } }));
}
// Image brute (non compressée), 400 x 300 RGB : dégradé lisse
const W = 400, H = 300, raw = new Uint8Array(W * H * 3);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 3; raw[i] = x * 255 / W; raw[i + 1] = y * 255 / H; raw[i + 2] = 128; }
const rawRef = ctx.register(PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }), raw));
const pg = doc.getPage(0);
pg.node.Resources().lookup(PDFName.of('XObject')).set(PDFName.of('Raw1'), rawRef);
// Contenu non compressé et contenu en ASCII85 (comme certains vieux générateurs)
const plain = new TextEncoder().encode('q 200 0 0 150 360 330 cm /Raw1 Do Q\n' + Array.from({ length: 200 }, (_, i) => `0.5 w ${50 + i} 60 m ${50 + i} 100 l S`).join('\n'));
const plainRef = ctx.register(PDFRawStream.of(ctx.obj({}), plain));
const a85src = new TextEncoder().encode(Array.from({ length: 150 }, (_, i) => `0 0 1 RG ${300 + i} 40 m ${300 + i} 70 l S`).join('\n'));
const a85 = ascii85(a85src);
const a85Ref = ctx.register(PDFRawStream.of(ctx.obj({ Filter: 'ASCII85Decode' }), a85));
pg.node.addContentStream(plainRef);
pg.node.addContentStream(a85Ref);
// Miniature de page (inutile : les lecteurs la recalculent)
const thumb = new Uint8Array(60 * 85 * 3).fill(200);
pg.node.set(PDFName.of('Thumb'), ctx.register(PDFRawStream.of(ctx.obj({ Width: 60, Height: 85, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }), thumb)));

writeFileSync(path.join(dir, 'heavy.pdf'), await doc.save({ useObjectStreams: false }));
console.log('dev/test/heavy.pdf');

function ascii85(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 4) {
    const chunk = [0, 0, 0, 0];
    const n = Math.min(4, bytes.length - i);
    for (let k = 0; k < n; k++) chunk[k] = bytes[i + k];
    let v = ((chunk[0] << 24) >>> 0) + (chunk[1] << 16) + (chunk[2] << 8) + chunk[3];
    if (v === 0 && n === 4) { out += 'z'; continue; }
    const c = [];
    for (let k = 0; k < 5; k++) { c.unshift(String.fromCharCode((v % 85) + 33)); v = Math.floor(v / 85); }
    out += c.slice(0, n + 1).join('');
  }
  return new TextEncoder().encode(out + '~>');
}
