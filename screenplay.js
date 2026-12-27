// screenplay.js — Fountain parsing, screenplay layout and pagination.
// Pure logic, no DOM: the same output drives the on-screen preview and the PDF,
// so what you see is exactly what prints.

// ---------------------------------------------------------------------------
// Page geometry (US Letter, inches). Courier 12pt = 10 characters per inch,
// 6 lines per inch. 1" top and bottom leaves 9" = 54 lines of body text.
// ---------------------------------------------------------------------------
export const PAGE = {
  width: 8.5,
  height: 11,
  top: 1,
  bottom: 1,
  left: 1.5,
  right: 1,
  linesPerPage: 54,
  pageNumberY: 0.5, // page numbers sit in the top margin
};

const CHAR = 0.1; // inches per character
const LINE = 1 / 6; // inches per line

// Element positions from the left edge of the page (Hollywood Standard).
const FMT = {
  scene: { x: 1.5, max: 60 },
  action: { x: 1.5, max: 60 },
  character: { x: 3.7, max: 38 },
  paren: { x: 3.1, max: 25, hang: 1 },
  dialogue: { x: 2.5, max: 35 },
  transition: { right: 7.5, max: 60 },
  centered: { center: 4.5, max: 60 },
};

// Dual dialogue: two narrower columns side by side.
const DUAL = {
  left: { character: { x: 2.4, max: 19 }, paren: { x: 1.9, max: 22, hang: 1 }, dialogue: { x: 1.5, max: 28 } },
  right: { character: { x: 5.4, max: 20 }, paren: { x: 4.9, max: 25, hang: 1 }, dialogue: { x: 4.6, max: 29 } },
};

const TITLE_KEYS = new Set([
  'title', 'credit', 'author', 'authors', 'source', 'notes', 'draft date', 'date',
  'contact', 'contact info', 'copyright', 'revision', 'episode', 'series',
]);

const SCENE_PREFIX = /^(?:INT\.?\/EXT|INT\/EXT|EXT\.?\/INT|I\/E|INT|EXT|EST)(?:\.|\s)/i;
const SCENE_PREFIX_CAPTURE = /^((?:INT\.?\/EXT|INT\/EXT|EXT\.?\/INT|I\/E|INT|EXT|EST)\.?)\s*/i;
const SCENE_NUMBER = /\s*#([\w.\-]+)#\s*$/;
const CONTD = /\(\s*CONT['’]?D\s*\)/i;

export const TIMES_OF_DAY = [
  'DAY', 'NIGHT', 'MORNING', 'AFTERNOON', 'EVENING', 'DAWN', 'DUSK',
  'CONTINUOUS', 'LATER', 'MOMENTS LATER', 'SAME TIME',
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const isBlank = (s) => s.trim() === '';
const isSpacer = (s) => /^ {2,}$/.test(s); // two spaces keep a dialogue block going

export function isSceneHeadingText(t) {
  return SCENE_PREFIX.test(t) || /^\.(?![.\s])/.test(t);
}

// A line that can be a character cue (Fountain: all caps, or forced with @).
export function isCueText(t) {
  if (t.startsWith('@')) return t.trim().length > 1;
  const name = t.replace(/\^\s*$/, '').replace(/\(.*?\)/g, '').trim();
  if (!name || name.endsWith(':')) return false;
  if (!/\p{Lu}/u.test(name)) return false;
  return name === name.toUpperCase();
}

// An all-caps line that ends like a sentence ("BANG!", "SHE SCREAMS.") is action
// when it's still being typed, not a character name. Abbreviations like DR. are fine.
export function readsLikeSentence(t) {
  const s = t.replace(/^@/, '').replace(/\^\s*$/, '').replace(/(\s*\(.*?\))+\s*$/, '').trim();
  if (/[!?,;:]$/.test(s)) return true;
  if (/\.$/.test(s)) return !/(^|\s)(MR|MRS|MS|DR|ST|JR|SR|PROF|REV|SGT|LT|CAPT|COL|GEN|CPL|PVT|NO|MT|FT)\.$/i.test(s);
  return false;
}

// "JOHN (V.O.) (CONT'D)" -> "JOHN"
export function speakerName(cue) {
  return cue.replace(/^@/, '').replace(/\^\s*$/, '').replace(/\(.*?\)/g, '').trim().toUpperCase();
}

// "INT. HOUSE - KITCHEN - NIGHT" -> { prefix: 'INT.', location: 'HOUSE - KITCHEN', time: 'NIGHT' }
export function splitHeading(text) {
  let t = text.replace(SCENE_NUMBER, '').trim();
  if (t.startsWith('.')) t = t.slice(1);
  const m = t.match(SCENE_PREFIX_CAPTURE);
  const prefix = m ? m[1].toUpperCase() : '';
  const rest = m ? t.slice(m[0].length) : t;
  const dash = rest.lastIndexOf(' - ');
  if (dash >= 0) return { prefix, location: rest.slice(0, dash).trim(), time: rest.slice(dash + 3).trim() };
  return { prefix, location: rest.trim(), time: '' };
}

// ---------------------------------------------------------------------------
// Inline emphasis: ***bold italic***, **bold**, *italic*, _underline_.
// Returns plain text plus a per-character style bitmask (1 bold, 2 italic, 4 underline).
// ---------------------------------------------------------------------------
const ESC_STAR = '';
const ESC_UNDER = '';

// map[i] is the index in `text` that plain[i] came from; it lets a tap on the
// formatted pages put the cursor on the exact letter in the editor.
export function parseInline(text) {
  let src = '';
  const srcToText = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && (text[i + 1] === '*' || text[i + 1] === '_')) {
      src += text[i + 1] === '*' ? ESC_STAR : ESC_UNDER;
      srcToText.push(i + 1);
      i++;
    } else {
      src += text[i];
      srcToText.push(i);
    }
  }
  const parts = src.split(/(\*\*\*|\*\*|\*|_)/);
  const isMarker = (p) => p === '***' || p === '**' || p === '*' || p === '_';
  const pair = new Array(parts.length).fill(-1);
  for (let a = 0; a < parts.length; a++) {
    if (!isMarker(parts[a]) || pair[a] !== -1) continue;
    for (let b = a + 1; b < parts.length; b++) {
      if (parts[b] === parts[a] && pair[b] === -1) {
        pair[a] = b;
        pair[b] = a;
        break;
      }
    }
  }
  let plain = '';
  const styles = [];
  const map = [];
  let cur = 0;
  let off = 0;
  const bit = { '***': 3, '**': 1, '*': 2, _: 4 };
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k];
    if (isMarker(p) && pair[k] !== -1) {
      cur ^= bit[p];
      off += p.length;
      continue;
    }
    // One entry per UTF-16 unit, so styles stay aligned after emoji.
    for (let j = 0; j < p.length; j++) {
      const ch = p[j];
      plain += ch === ESC_STAR ? '*' : ch === ESC_UNDER ? '_' : ch;
      styles.push(cur);
      map.push(srcToText[off + j]);
    }
    off += p.length;
  }
  return { plain, styles, map };
}

export function stripInline(text) {
  return parseInline(text).plain;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------
// Returns { titlePage, tokens, lineTypes, characters, locations, scenes }.
// lineTypes has one entry per source line, used by the editor for colouring.
// opts.caretLine: the line the cursor is on. An empty caret line right after an
// all-caps name counts as the start of dialogue, so a cue is recognised the
// moment you press Return after typing it.
export function parse(source, opts = {}) {
  const raw = source.replace(/\r\n?/g, '\n').split('\n');
  const lineTypes = new Array(raw.length).fill('blank');
  const caretLine = opts.caretLine ?? -1;

  // 1. Remove /* boneyard */ and [[notes]], keeping track of source lines.
  const lines = []; // { text, src }
  let inBone = false;
  let inNote = false;
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i].replace(/\t/g, '    ');
    let out = '';
    let j = 0;
    let touched = inBone || inNote;
    const startedInBone = inBone;
    if (inNote && isBlank(s)) inNote = false; // a note never crosses a blank line
    while (j < s.length) {
      if (inBone) {
        const e = s.indexOf('*/', j);
        if (e < 0) j = s.length;
        else { inBone = false; j = e + 2; }
        continue;
      }
      if (inNote) {
        const e = s.indexOf(']]', j);
        if (e < 0) j = s.length;
        else { inNote = false; j = e + 2; }
        continue;
      }
      const b = s.indexOf('/*', j);
      const n = s.indexOf('[[', j);
      let k = -1;
      let kind = null;
      if (b >= 0 && (n < 0 || b < n)) { k = b; kind = 'bone'; }
      else if (n >= 0) { k = n; kind = 'note'; }
      if (k < 0) { out += s.slice(j); break; }
      out += s.slice(j, k);
      j = k + 2;
      touched = true;
      if (kind === 'bone') inBone = true;
      else inNote = true;
    }
    if (touched && isBlank(out)) {
      lineTypes[i] = startedInBone || /\/\*/.test(s) ? 'boneyard' : 'note';
      continue; // comment-only line: removed, not blank
    }
    lines.push({ text: out.replace(/\s+$/, (m) => (isSpacer(out) ? m : '')), src: i });
  }

  // 2. Title page: must start the document with a known key.
  const titlePage = [];
  let p = 0;
  while (p < lines.length && isBlank(lines[p].text)) p++;
  const keyRe = /^([A-Za-z][A-Za-z ]*?)\s*:\s*(.*)$/;
  const first = p < lines.length ? lines[p].text.match(keyRe) : null;
  if (first && TITLE_KEYS.has(first[1].toLowerCase())) {
    let field = null;
    while (p < lines.length && !isBlank(lines[p].text)) {
      const { text, src } = lines[p];
      const m = text.match(keyRe);
      if (m && !/^\s/.test(text)) {
        field = { key: m[1].toLowerCase(), values: [] };
        if (m[2].trim()) field.values.push(m[2].trim());
        titlePage.push(field);
      } else if (field) {
        field.values.push(text.trim());
      }
      lineTypes[src] = 'title';
      p++;
    }
  }

  // 3. Body.
  const body = lines.slice(p);
  const tokens = [];
  const characters = new Map(); // NAME -> count
  const locations = new Map();
  const scenes = [];
  const blankAt = (i) => i < 0 || i >= body.length || isBlank(body[i].text);
  // The empty line under the cursor counts as dialogue-to-come, so a name is recognised the
  // moment you press Return after it, unless the line reads like a sentence ("BANG!").
  const nextHasText = (i) =>
    i + 1 < body.length && (!isBlank(body[i + 1].text) || isSpacer(body[i + 1].text) ||
      (body[i + 1].src === caretLine && !readsLikeSentence(body[i].text.trim())));
  const setType = (i, t) => { lineTypes[body[i].src] = t; };

  let i = 0;
  while (i < body.length) {
    const { text, src } = body[i];
    const t = text.trim();
    if (t === '') { i++; continue; }
    const prevBlank = blankAt(i - 1);

    // Page break
    if (/^={3,}$/.test(t)) {
      tokens.push({ type: 'page_break', src });
      setType(i, 'page_break');
      i++;
      continue;
    }
    // Section (# Act One) — outline only, not printed
    if (/^#/.test(t)) {
      const depth = t.match(/^#+/)[0].length;
      tokens.push({ type: 'section', depth, text: t.slice(depth).trim(), src });
      scenes.push({ kind: 'section', depth, text: t.slice(depth).trim(), src });
      setType(i, 'section');
      i++;
      continue;
    }
    // Synopsis (= text) — outline only
    if (/^=(?!=)/.test(t)) {
      tokens.push({ type: 'synopsis', text: t.slice(1).trim(), src });
      setType(i, 'synopsis');
      i++;
      continue;
    }
    // Centered (> THE END <), consecutive lines grouped
    if (/^>.*<$/.test(t)) {
      const group = [];
      while (i < body.length && /^>.*<$/.test(body[i].text.trim())) {
        group.push({ text: body[i].text.trim().slice(1, -1).trim(), src: body[i].src });
        setType(i, 'centered');
        i++;
      }
      tokens.push({ type: 'centered', lines: group, src });
      continue;
    }
    // Scene heading
    if (prevBlank && isSceneHeadingText(t)) {
      let h = t.startsWith('.') ? t.slice(1).trim() : t;
      let number = null;
      const nm = h.match(SCENE_NUMBER);
      if (nm) { number = nm[1]; h = h.replace(SCENE_NUMBER, '').trim(); }
      tokens.push({ type: 'scene', text: h, number, src });
      scenes.push({ kind: 'scene', text: h.toUpperCase(), number, src });
      const loc = splitHeading(h).location.toUpperCase();
      if (loc) locations.set(loc, (locations.get(loc) || 0) + 1);
      setType(i, 'scene');
      i++;
      continue;
    }
    // Transition (forced with > or ALL CAPS ending in TO:)
    if (prevBlank && !t.startsWith('!') &&
        ((t.startsWith('>') && !t.endsWith('<')) ||
         (t === t.toUpperCase() && /\p{Lu}/u.test(t) && /TO:$/.test(t) && blankAt(i + 1)))) {
      tokens.push({ type: 'transition', text: t.startsWith('>') ? t.slice(1).trim() : t, src });
      setType(i, 'transition');
      i++;
      continue;
    }
    // Character + dialogue
    if (prevBlank && !t.startsWith('!') && isCueText(t) && nextHasText(i)) {
      let cue = t;
      let dual = false;
      if (/\^\s*$/.test(cue)) { dual = true; cue = cue.replace(/\^\s*$/, '').trim(); }
      if (cue.startsWith('@')) cue = cue.slice(1).trim();
      const name = speakerName(cue);
      characters.set(name, (characters.get(name) || 0) + 1);
      setType(i, 'character');
      const content = [];
      let j = i + 1;
      while (j < body.length && (!isBlank(body[j].text) || isSpacer(body[j].text))) {
        let lt = body[j].text.trim();
        const lsrc = body[j].src;
        if (isSpacer(body[j].text)) {
          content.push({ type: 'dialogue', text: '', src: lsrc });
          setType(j, 'dialogue');
          j++;
          continue;
        }
        if (lt.startsWith('(')) {
          // A parenthetical is a whole line in brackets: "(quietly)".
          if (lt.endsWith(')')) {
            content.push({ type: 'paren', text: lt, src: lsrc });
            setType(j, 'paren');
            j++;
            continue;
          }
          // It may wrap onto the next lines, but must close within three lines.
          // Otherwise (e.g. "(beat) Then she..."), the line is dialogue.
          if (!lt.includes(')')) {
            let end = -1;
            for (let k = j + 1; k < Math.min(body.length, j + 4); k++) {
              const nt = body[k].text.trim();
              if (isBlank(body[k].text) || nt.startsWith('(')) break;
              if (nt.includes(')')) {
                if (nt.endsWith(')') && !nt.includes('(')) end = k;
                break;
              }
            }
            if (end !== -1) {
              for (let k = j; k <= end; k++) {
                content.push({ type: 'paren', text: body[k].text.trim(), src: body[k].src, cont: k > j });
                setType(k, 'paren');
              }
              j = end + 1;
              continue;
            }
          }
        }
        const lyric = lt.startsWith('~');
        if (lyric) lt = lt.slice(1).trim();
        content.push({ type: 'dialogue', text: lt, src: lsrc, lyric });
        setType(j, 'dialogue');
        j++;
      }
      const tok = { type: 'dialogue', cue, name, content, dual, src };
      const prev = tokens[tokens.length - 1];
      if (dual && prev && prev.type === 'dialogue' && !prev.dual) {
        tokens[tokens.length - 1] = { type: 'dual', left: prev, right: tok, src: prev.src };
      } else {
        tokens.push(tok);
      }
      i = j;
      continue;
    }
    // Lyrics (~)
    if (t.startsWith('~')) {
      const group = [];
      while (i < body.length && body[i].text.trim().startsWith('~')) {
        group.push({ text: body[i].text.trim().slice(1).trim(), src: body[i].src });
        setType(i, 'lyric');
        i++;
      }
      tokens.push({ type: 'lyric', lines: group, src });
      continue;
    }
    // Action: consecutive lines until a blank line
    const group = [];
    while (i < body.length && !isBlank(body[i].text)) {
      const lt = body[i].text.trim();
      if (group.length && (/^={3,}$/.test(lt) || /^>.*<$/.test(lt))) break;
      let line = body[i].text.replace(/\s+$/, '');
      if (line.trimStart().startsWith('!')) line = line.replace(/^(\s*)!/, '$1');
      group.push({ text: line, src: body[i].src });
      setType(i, 'action');
      i++;
    }
    tokens.push({ type: 'action', lines: group, src });
  }

  return { titlePage, tokens, lineTypes, characters, locations, scenes };
}

// ---------------------------------------------------------------------------
// Layout: tokens -> blocks of positioned lines.
// A line is { type, x (inches), runs:[{t,b,i,u}], src, sentEnd, row }.
// ---------------------------------------------------------------------------
function wrapRanges(plain, max, hang = 0) {
  const out = [];
  const N = plain.length;
  let s = 0;
  let firstLine = true;
  while (s < N) {
    const lim = Math.max(1, firstLine ? max : max - hang);
    if (N - s <= lim) { out.push({ s, e: N }); break; }
    let br = -1;
    let keep = false;
    for (let k = s + lim; k > s; k--) {
      if (plain[k] === ' ') { br = k; break; }
      if (plain[k - 1] === '-' && k - 1 > s && plain[k - 2] !== ' ' && plain[k - 2] !== '-') { br = k; keep = true; break; }
    }
    if (br <= s) {
      out.push({ s, e: s + lim });
      s += lim;
    } else if (keep) {
      out.push({ s, e: br });
      s = br;
    } else {
      let e = br;
      while (e > s && plain[e - 1] === ' ') e--;
      out.push({ s, e });
      s = br;
      while (s < N && plain[s] === ' ') s++;
    }
    firstLine = false;
  }
  if (!out.length) out.push({ s: 0, e: 0 });
  return out;
}

function toRuns(plain, styles, s, e, extra = 0) {
  const runs = [];
  let k = s;
  while (k < e) {
    const st = styles[k] | extra;
    let m = k + 1;
    while (m < e && (styles[m] | extra) === st) m++;
    runs.push({ t: plain.slice(k, m), b: !!(st & 1), i: !!(st & 2), u: !!(st & 4) });
    k = m;
  }
  return runs;
}

// Where a page may break a speech or paragraph. A hyphen alone (a word wrapped
// at "well-") is not a sentence end; an interruption "--" is.
const SENT_END = /(--|[.?!…:;"”'’)\]—–۔؟،])$/;

// Right-to-left scripts (Arabic, Urdu, Persian, Hebrew).
const RTL_CHAR = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
export function isRTLChar(ch) {
  return RTL_CHAR.test(ch);
}
// A line's direction comes from its first strong letter, like the editor shows it.
export function startsRTL(s) {
  for (const ch of s) {
    if (RTL_CHAR.test(ch)) return true;
    if (/\p{L}/u.test(ch)) return false;
  }
  return false;
}

// Wrap one source line of an element into positioned lines.
// Right-to-left lines also get a box: { left, width, align } in inches,
// so the preview and the PDF can align them within the element's column.
function wrapText(text, fmt, type, src, style = 0) {
  const { plain, styles } = parseInline(text);
  const ranges = wrapRanges(plain, fmt.max, fmt.hang || 0);
  // Direction is set once per paragraph (its first strong letter), like the editor.
  const rtlPara = startsRTL(plain);
  return ranges.map((r, idx) => {
    const str = plain.slice(r.s, r.e);
    let x;
    if (fmt.right != null) x = fmt.right - str.length * CHAR;
    else if (fmt.center != null) x = fmt.center - (str.length * CHAR) / 2;
    else x = fmt.x + (idx > 0 && fmt.hang ? fmt.hang * CHAR : 0);
    const line = {
      type,
      x,
      runs: toRuns(plain, styles, r.s, r.e, style),
      src,
      sentEnd: idx === ranges.length - 1 || SENT_END.test(str.trimEnd()),
    };
    if (rtlPara) {
      const width = fmt.max * CHAR;
      line.rtl = true;
      if (fmt.right != null) line.box = { left: fmt.right - width, width, align: 'right' };
      else if (fmt.center != null) line.box = { left: fmt.center - width / 2, width, align: 'center' };
      else if (type === 'character') line.box = { left: fmt.x, width, align: 'left' };
      else line.box = { left: fmt.x, width, align: 'right' };
    }
    return line;
  });
}

const withRows = (lines) => lines.map((l, row) => ({ ...l, row }));

function dialogueColumn(tok, fmt, cueText) {
  const lines = wrapText(cueText, fmt.character, 'character', tok.src);
  for (const c of tok.content) {
    // Continuation lines of a wrapped parenthetical sit one character in, under the text after "(".
    if (c.type === 'paren') lines.push(...wrapText(c.text, c.cont ? { ...fmt.paren, x: fmt.paren.x + CHAR } : fmt.paren, 'paren', c.src));
    else if (c.text === '') lines.push({ type: 'dialogue', x: fmt.dialogue.x, runs: [], src: c.src, sentEnd: true });
    else lines.push(...wrapText(c.text, fmt.dialogue, 'dialogue', c.src, c.lyric ? 2 : 0));
  }
  return lines;
}

export const DEFAULT_LAYOUT_OPTIONS = {
  autoContd: true,
  sceneNumbers: false,
  boldScenes: false,
  doubleSpaceScenes: false,
};

export function layout(parsed, opts = {}) {
  const o = { ...DEFAULT_LAYOUT_OPTIONS, ...opts };
  const blocks = [];
  let lastSpeaker = null;
  let sceneCount = 0;

  const cueFor = (tok) => {
    const speaker = tok.name;
    let cue = tok.cue;
    if (o.autoContd && !CONTD.test(cue) && lastSpeaker === speaker) cue += " (CONT'D)";
    return cue;
  };

  for (const tok of parsed.tokens) {
    switch (tok.type) {
      case 'scene': {
        sceneCount++;
        lastSpeaker = null;
        const lines = wrapText(tok.text.toUpperCase(), FMT.scene, 'scene', tok.src, o.boldScenes ? 1 : 0);
        const num = tok.number || (o.sceneNumbers ? String(sceneCount) : null);
        if (num) lines[0].sceneNumber = num;
        blocks.push({ kind: 'scene', lines: withRows(lines), height: lines.length, spaceBefore: o.doubleSpaceScenes ? 2 : 1, keepWithNext: true, src: tok.src });
        break;
      }
      case 'action': {
        const lines = [];
        for (const l of tok.lines) lines.push(...wrapText(l.text, FMT.action, 'action', l.src));
        blocks.push({ kind: 'action', lines: withRows(lines), height: lines.length, spaceBefore: 1, src: tok.src });
        break;
      }
      case 'lyric': {
        const lines = [];
        for (const l of tok.lines) lines.push(...wrapText(l.text, FMT.action, 'lyric', l.src, 2));
        blocks.push({ kind: 'action', lines: withRows(lines), height: lines.length, spaceBefore: 1, src: tok.src });
        break;
      }
      case 'dialogue': {
        const cue = cueFor(tok);
        lastSpeaker = tok.name;
        const lines = dialogueColumn(tok, FMT, cue);
        blocks.push({
          kind: 'dialogue', lines: withRows(lines), height: lines.length, spaceBefore: 1, src: tok.src,
          cueBase: tok.cue.replace(CONTD, '').replace(/\s+/g, ' ').trim(), cueX: FMT.character.x,
        });
        break;
      }
      case 'dual': {
        const left = dialogueColumn(tok.left, DUAL.left, cueFor(tok.left));
        const right = dialogueColumn(tok.right, DUAL.right, tok.right.cue);
        lastSpeaker = null;
        const lines = [...withRows(left), ...withRows(right)];
        blocks.push({ kind: 'dual', lines, height: Math.max(left.length, right.length), spaceBefore: 1, src: tok.src });
        break;
      }
      case 'transition': {
        lastSpeaker = null;
        const lines = wrapText(tok.text.toUpperCase(), FMT.transition, 'transition', tok.src);
        blocks.push({ kind: 'transition', lines: withRows(lines), height: lines.length, spaceBefore: 1, src: tok.src });
        break;
      }
      case 'centered': {
        const lines = [];
        for (const l of tok.lines) lines.push(...wrapText(l.text, FMT.centered, 'centered', l.src));
        blocks.push({ kind: 'centered', lines: withRows(lines), height: lines.length, spaceBefore: 1, src: tok.src });
        break;
      }
      case 'page_break':
        blocks.push({ kind: 'page_break', lines: [], height: 0, spaceBefore: 0, src: tok.src });
        break;
      default:
        break; // sections, synopses: not printed
    }
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------
function restBlock(b, lines) {
  return { ...b, lines: withRows(lines), height: lines.length, spaceBefore: 0 };
}

// Split an action block so that `avail` lines stay on this page.
// Normal splits need two lines on each side and a sentence (or line) ending;
// forced splits (block taller than a page) take what fits.
function splitAction(b, avail, forced) {
  const n = b.lines.length;
  const maxK = Math.min(avail, n - (forced ? 1 : 2));
  for (let k = maxK; k >= (forced ? 1 : 2); k--) {
    if (forced || b.lines[k - 1].sentEnd) {
      return { first: b.lines.slice(0, k), rest: restBlock(b, b.lines.slice(k)) };
    }
  }
  if (forced && maxK >= 1) return { first: b.lines.slice(0, maxK), rest: restBlock(b, b.lines.slice(maxK)) };
  return null;
}

// Split a dialogue block across a page: (MORE) at the bottom,
// NAME (CONT'D) at the top of the next page. The cue keeps at least two
// lines of dialogue with it, and a parenthetical never ends a page.
function splitDialogue(b, avail, forced) {
  const [cue, ...content] = b.lines;
  const m = content.length;
  const maxK = Math.min(avail - 2, m - 1); // room for cue + k lines + (MORE)
  const pick = (k) => {
    const last = content[k - 1];
    const more = { type: 'more', x: b.cueX, runs: [{ t: '(MORE)', b: false, i: false, u: false }], src: last.src, sentEnd: true };
    const contCue = { type: 'character', x: b.cueX, runs: [{ t: `${b.cueBase} (CONT'D)`, b: false, i: false, u: false }], src: content[k].src, sentEnd: true };
    if (startsRTL(b.cueBase)) {
      contCue.rtl = true;
      contCue.box = { left: b.cueX, width: FMT.character.max * CHAR, align: 'left' };
    }
    return { first: [cue, ...content.slice(0, k), more], rest: restBlock(b, [contCue, ...content.slice(k)]) };
  };
  for (let k = maxK; k >= 2; k--) {
    const last = content[k - 1];
    if (last.type !== 'paren' && last.sentEnd) return pick(k);
  }
  if (forced) {
    for (let k = maxK; k >= 1; k--) if (content[k - 1].type !== 'paren') return pick(k);
  }
  return null;
}

export function paginate(blocks) {
  const LPP = PAGE.linesPerPage;
  const pages = [];
  let page = [];
  let y = 0;
  const newPage = () => {
    pages.push(page);
    page = [];
    y = 0;
  };
  const placeLines = (lines, height) => {
    for (const l of lines) page.push({ ...l, y: y + l.row });
    y += height;
  };

  const queue = blocks.slice();
  let guard = 0;
  for (let qi = 0; qi < queue.length; ) {
    if (++guard > 200000) break; // safety net against pathological input
    const b = queue[qi];
    if (b.kind === 'page_break') {
      if (y > 0) newPage();
      qi++;
      continue;
    }
    const sp = y === 0 ? 0 : b.spaceBefore;
    let fits = y + sp + b.height <= LPP;
    // A scene heading stays only if what follows can really start on this page.
    const next = queue[qi + 1];
    if (fits && b.keepWithNext && y > 0 && next && next.kind !== 'page_break') {
      const after = LPP - (y + sp + b.height) - next.spaceBefore;
      fits = next.height <= after ||
        (next.kind === 'action' && !!splitAction(next, after, false)) ||
        (next.kind === 'dialogue' && !!splitDialogue(next, after, false));
    }
    if (fits) {
      y += sp;
      placeLines(b.lines, b.height);
      qi++;
      continue;
    }
    const forced = y === 0;
    if (b.kind === 'action' || b.kind === 'dialogue') {
      const avail = LPP - y - sp;
      const s = b.kind === 'action' ? splitAction(b, avail, forced) : splitDialogue(b, avail, forced);
      if (s) {
        y += sp;
        placeLines(withRows(s.first), s.first.length);
        newPage();
        queue[qi] = s.rest;
        continue;
      }
    }
    if (forced) {
      // Too tall for an empty page and cannot split: place it anyway.
      placeLines(b.lines, b.height);
      qi++;
      continue;
    }
    newPage();
  }
  if (page.length || !pages.length) pages.push(page);

  return pages.map((lines, idx) => {
    let srcMin = Infinity;
    let srcMax = -1;
    for (const l of lines) {
      if (l.src < srcMin) srcMin = l.src;
      if (l.src > srcMax) srcMax = l.src;
    }
    return { number: idx + 1, lines, srcMin, srcMax, used: lines.reduce((m, l) => Math.max(m, l.y + 1), 0) };
  });
}

// ---------------------------------------------------------------------------
// Title page layout: lines with absolute y in inches.
// ---------------------------------------------------------------------------
export function layoutTitlePage(fields) {
  if (!fields || !fields.length) return null;
  const get = (...keys) => {
    const f = fields.find((x) => keys.includes(x.key));
    return f && f.values.length ? f.values : null; // an empty field (e.g. no title yet) takes no space
  };
  const lines = [];
  const centered = (values, y) => {
    for (const v of values) {
      for (const l of wrapText(v, FMT.centered, 'title', -1)) {
        lines.push({ ...l, yIn: y });
        y += LINE;
      }
    }
    return y;
  };
  let y = 3.5;
  const title = get('title');
  if (title) y = centered(title, y) + LINE * 3;
  const credit = get('credit');
  if (credit) y = centered(credit, y) + LINE;
  const author = get('author', 'authors');
  if (author) y = centered(author, y) + LINE * 3;
  const source = get('source');
  if (source) centered(source, y);

  // Bottom left: contact (and notes above it). Bottom right: draft date, copyright.
  const bottomBlock = (values, align) => {
    const out = [];
    for (const v of values) {
      const fmt = align === 'right' ? { right: 7.5, max: 30 } : { x: 1.5, max: 34 };
      out.push(...wrapText(v, fmt, 'title', -1));
    }
    return out;
  };
  const left = [];
  const notes = get('notes');
  const contact = get('contact', 'contact info');
  if (notes) left.push(...bottomBlock(notes, 'left'));
  if (notes && contact) left.push({ type: 'title', x: 1.5, runs: [], src: -1 });
  if (contact) left.push(...bottomBlock(contact, 'left'));
  const right = [];
  for (const key of ['revision', 'draft date', 'date', 'copyright']) {
    const v = get(key);
    if (v) right.push(...bottomBlock(v, 'right'));
  }
  const bottom = PAGE.height - PAGE.bottom;
  left.forEach((l, k) => lines.push({ ...l, yIn: bottom - (left.length - k) * LINE }));
  right.forEach((l, k) => lines.push({ ...l, yIn: bottom - (right.length - k) * LINE }));
  return { lines };
}

// ---------------------------------------------------------------------------
// One call for everything the app needs.
// ---------------------------------------------------------------------------
export function typeset(source, opts = {}, parsedAlready = null) {
  const parsed = parsedAlready || parse(source, opts);
  const blocks = layout(parsed, opts);
  const pages = paginate(blocks);
  const titlePage = layoutTitlePage(parsed.titlePage);
  let words = 0;
  for (const pg of pages) for (const l of pg.lines) for (const r of l.runs) words += (r.t.match(/\S+/g) || []).length;
  const last = pages[pages.length - 1];
  const empty = pages.length === 1 && last.lines.length === 0;
  const exactPages = empty ? 0 : pages.length - 1 + last.used / PAGE.linesPerPage;
  return {
    parsed,
    pages: empty ? [] : pages,
    titlePage,
    stats: {
      pages: empty ? 0 : pages.length,
      minutes: Math.max(empty ? 0 : 1, Math.round(exactPages)),
      exactPages,
      words,
      scenes: parsed.scenes.filter((s) => s.kind === 'scene').length,
    },
  };
}

// Line top in inches for a body line on a page.
export const lineTop = (y) => PAGE.top + y * LINE;
export const GEOMETRY = { CHAR, LINE };
