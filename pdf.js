// pdf.js — builds the screenplay PDF entirely on this device (no internet needed).
// Uses the bundled jsPDF library, Courier Prime for English and
// Noto Naskh Arabic for Arabic and Urdu.

import { PAGE, lineTop, GEOMETRY, isRTLChar } from './screenplay.js';

const PT = 72; // points per inch
const CW = GEOMETRY.CHAR * PT; // 7.2pt per character at 12pt
// Courier Prime: ascent 1600/2048 em. On a 12pt line the baseline sits 8.64pt
// below the line top, which is where the browser draws it in the preview.
const BASELINE = 8.64;

export const FONT_FILES = [
  ['normal', 'CourierPrime-Regular.ttf'],
  ['bold', 'CourierPrime-Bold.ttf'],
  ['italic', 'CourierPrime-Italic.ttf'],
  ['bolditalic', 'CourierPrime-BoldItalic.ttf'],
  ['naskh', 'NotoNaskhArabic-Regular.ttf'],
];

// ---------------------------------------------------------------------------
// Loading (browser)
// ---------------------------------------------------------------------------
let jsPDFPromise = null;
function loadJsPDF() {
  if (window.jspdf && window.jspdf.jsPDF) return Promise.resolve(window.jspdf.jsPDF);
  if (!jsPDFPromise) {
    jsPDFPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/jspdf.umd.min.js';
      s.onload = () => resolve(window.jspdf.jsPDF);
      s.onerror = () => {
        jsPDFPromise = null;
        reject(new Error('The PDF engine did not load. Reopen Qalam and try again.'));
      };
      document.head.appendChild(s);
    });
  }
  return jsPDFPromise;
}

export function bytesToBinary(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return bin;
}

let fontCache = null;
async function loadFonts() {
  if (fontCache) return fontCache;
  fontCache = await Promise.all(
    FONT_FILES.map(async ([style, file]) => {
      const res = await fetch(`fonts/${file}`);
      if (!res.ok) throw new Error(`Missing font file ${file}.`);
      return { style, file, bin: bytesToBinary(new Uint8Array(await res.arrayBuffer())) };
    }),
  );
  return fontCache;
}

// Start loading in the background so the first export is quick.
export function warmUp() {
  loadJsPDF().then(loadFonts).catch(() => {});
}

export async function buildPDF(ts, opts = {}) {
  const jsPDF = await loadJsPDF();
  const fonts = await loadFonts();
  const doc = new jsPDF({ unit: 'pt', format: 'letter', orientation: 'portrait', compress: true });
  registerFonts(doc, fonts);
  drawScreenplay(doc, ts, opts);
  return doc.output('blob');
}

// ---------------------------------------------------------------------------
// Drawing (works in the browser and in Node for testing)
// ---------------------------------------------------------------------------
export function registerFonts(doc, fonts) {
  for (const f of fonts) {
    doc.addFileToVFS(f.file, f.bin);
    if (f.style === 'naskh') doc.addFont(f.file, 'Naskh', 'normal');
    else doc.addFont(f.file, 'CourierPrime', f.style);
  }
}

const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«' };
const isArabicScript = (ch) => /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/.test(ch);

// Reverse a right-to-left string for left-to-right drawing, keeping
// combining marks (harakat) after their base letter.
function reverseClusters(str) {
  const clusters = [];
  for (const ch of str) {
    if (/\p{M}/u.test(ch) && clusters.length) clusters[clusters.length - 1] += ch;
    else clusters.push(ch);
  }
  return clusters.reverse().join('');
}

// Split a line into directional runs, in the order they are drawn (left to right).
// A compact version of the Unicode bidi rules: strong letters set direction,
// digits always read left to right, and spaces/punctuation take the direction
// of the letters around them (or the line's direction at a boundary).
function visualRuns(line) {
  const chars = [];
  for (const r of line.runs) for (const ch of r.t) chars.push({ ch, b: r.b, i: r.i, u: r.u });
  const n = chars.length;
  const base = line.rtl ? 'R' : 'L';
  const dir = chars.map(({ ch }) => (/\p{Nd}/u.test(ch) ? 'L' : isRTLChar(ch) ? 'R' : /\p{L}/u.test(ch) ? 'L' : 'N'));
  for (let k = 0; k < n; k++) {
    if (dir[k] !== 'N') continue;
    let p = k - 1;
    while (p >= 0 && dir[p] === 'N') p--;
    let q = k + 1;
    while (q < n && dir[q] === 'N') q++;
    const a = p >= 0 ? dir[p] : base;
    const b = q < n ? dir[q] : base;
    dir[k] = a === b ? a : base;
  }
  const runs = [];
  for (let k = 0; k < n; k++) {
    const last = runs[runs.length - 1];
    if (last && last.dir === dir[k]) last.chars.push(chars[k]);
    else runs.push({ dir: dir[k], chars: [chars[k]] });
  }
  if (base === 'R') runs.reverse();
  return runs;
}

// Turn a run into drawable segments: { text, font, style, underline }.
function segments(doc, run) {
  const out = [];
  const push = (text, font, style, underline) => {
    const last = out[out.length - 1];
    if (last && last.font === font && last.style === style && last.underline === underline) last.text += text;
    else out.push({ text, font, style, underline });
  };
  if (run.dir === 'R') {
    const logical = run.chars.map((c) => c.ch).join('');
    const shaped = doc.processArabic ? doc.processArabic(logical) : logical;
    const visual = Array.from(reverseClusters(shaped), (ch) => MIRROR[ch] || ch);
    const underline = run.chars.every((c) => c.u);
    for (const ch of visual) {
      // Noto Naskh also has . , ! : so Arabic sentences keep their own punctuation spacing.
      const arabic = isArabicScript(ch) || ch === ' ' || /\p{M}/u.test(ch) || '.,!:'.includes(ch);
      push(ch, arabic ? 'Naskh' : 'CourierPrime', 'normal', underline);
    }
  } else {
    for (const c of run.chars) {
      if (isArabicScript(c.ch)) push(c.ch, 'Naskh', 'normal', c.u);
      else push(c.ch, 'CourierPrime', c.b && c.i ? 'bolditalic' : c.b ? 'bold' : c.i ? 'italic' : 'normal', c.u);
    }
  }
  return out;
}

export function drawScreenplay(doc, ts, { title = 'Screenplay', author = '', includeTitlePage = true } = {}) {
  doc.setFontSize(12);
  doc.setTextColor(0, 0, 0);
  doc.setDrawColor(0, 0, 0);
  doc.setLineWidth(0.6);
  doc.setProperties({ title, author, creator: 'Qalam' });

  let curFont = '';
  const setFont = (family, style) => {
    const key = family + style;
    if (key !== curFont) {
      doc.setFont(family, style);
      curFont = key;
    }
  };
  const width = (seg) => {
    if (seg.font === 'CourierPrime') return seg.text.length * CW;
    setFont(seg.font, seg.style);
    return doc.getTextWidth(seg.text);
  };
  // Visual-order text: tell jsPDF not to reorder it again.
  const VISUAL = { isInputVisual: true, isOutputVisual: true };

  const drawLine = (l, topIn) => {
    const y = topIn * PT + BASELINE;
    const simple = !l.rtl && l.runs.every((r) => !/[֐-ࣿיִ-﷿ﹰ-﻿]/.test(r.t));
    if (simple) {
      // Pure English: monospace positioning, one call per style run.
      let x = l.x * PT;
      for (const r of l.runs) {
        if (!r.t) continue;
        setFont('CourierPrime', r.b && r.i ? 'bolditalic' : r.b ? 'bold' : r.i ? 'italic' : 'normal');
        doc.text(r.t, x, y, VISUAL);
        if (r.u) doc.line(x, y + 1.8, x + r.t.length * CW, y + 1.8);
        x += r.t.length * CW;
      }
    } else {
      const segs = visualRuns(l).flatMap((run) => segments(doc, run));
      const widths = segs.map(width);
      const total = widths.reduce((a, b) => a + b, 0);
      let x = l.x * PT;
      if (l.box) {
        const left = l.box.left * PT;
        const w = l.box.width * PT;
        x = l.box.align === 'right' ? left + w - total : l.box.align === 'center' ? left + (w - total) / 2 : left;
      }
      segs.forEach((seg, k) => {
        setFont(seg.font, seg.style);
        doc.text(seg.text, x, y, VISUAL);
        if (seg.underline) doc.line(x, y + 1.8, x + widths[k], y + 1.8);
        x += widths[k];
      });
    }
    if (l.sceneNumber) {
      setFont('CourierPrime', 'normal');
      const n = l.sceneNumber;
      doc.text(n, (PAGE.left - 0.4) * PT - n.length * CW, y, VISUAL);
      doc.text(n, (PAGE.width - PAGE.right + 0.4) * PT, y, VISUAL);
    }
  };

  let first = true;
  if (includeTitlePage && ts.titlePage) {
    for (const l of ts.titlePage.lines) drawLine(l, l.yIn);
    first = false;
  }
  for (const page of ts.pages) {
    if (!first) doc.addPage('letter', 'portrait');
    first = false;
    if (page.number > 1) {
      setFont('CourierPrime', 'normal');
      const label = `${page.number}.`;
      doc.text(label, (PAGE.width - PAGE.right) * PT - label.length * CW, PAGE.pageNumberY * PT + BASELINE, VISUAL);
    }
    for (const l of page.lines) drawLine(l, lineTop(l.y));
  }
  return doc;
}
