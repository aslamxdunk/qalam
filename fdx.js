// fdx.js — Final Draft (.fdx) export and import, so scripts move cleanly
// between Qalam and Final Draft (and apps that read FDX, like Fade In and WriterDuet).

import { parse, parseInline } from './screenplay.js';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function textXML(text) {
  const { plain, styles } = parseInline(text);
  if (!plain) return '<Text></Text>';
  let out = '';
  let k = 0;
  while (k < plain.length) {
    const st = styles[k];
    let m = k + 1;
    while (m < plain.length && styles[m] === st) m++;
    const names = [];
    if (st & 1) names.push('Bold');
    if (st & 2) names.push('Italic');
    if (st & 4) names.push('Underline');
    const attr = names.length ? ` Style="${names.join('+')}"` : '';
    out += `<Text${attr}>${esc(plain.slice(k, m))}</Text>`;
    k = m;
  }
  return out;
}

function para(type, text, extra = '') {
  return `    <Paragraph Type="${type}"${extra}>${textXML(text)}</Paragraph>\n`;
}

function dialogueXML(tok) {
  let out = para('Character', tok.cue);
  for (const c of tok.content) out += para(c.type === 'paren' ? 'Parenthetical' : 'Dialogue', c.text);
  return out;
}

export function toFDX(source) {
  const parsed = parse(source);
  let body = '';
  let newPage = false;
  const startAttr = () => {
    const a = newPage ? ' StartsNewPage="Yes"' : '';
    newPage = false;
    return a;
  };
  for (const tok of parsed.tokens) {
    switch (tok.type) {
      case 'scene':
        body += para('Scene Heading', tok.text.toUpperCase(), (tok.number ? ` Number="${esc(tok.number)}"` : '') + startAttr());
        break;
      case 'action':
        for (const l of tok.lines) body += para('Action', l.text, startAttr());
        break;
      case 'lyric':
        for (const l of tok.lines) body += para('Action', `*${l.text}*`, startAttr());
        break;
      case 'centered':
        for (const l of tok.lines) body += para('Action', l.text, ' Alignment="Center"' + startAttr());
        break;
      case 'transition':
        body += para('Transition', tok.text.toUpperCase(), startAttr());
        break;
      case 'dialogue':
        body += dialogueXML(tok).replace('<Paragraph Type="Character"', `<Paragraph Type="Character"${startAttr()}`);
        break;
      case 'dual':
        body += `    <Paragraph${startAttr()}><DualDialogue>\n${dialogueXML(tok.left)}${dialogueXML(tok.right)}    </DualDialogue></Paragraph>\n`;
        break;
      case 'page_break':
        newPage = true;
        break;
      default:
        break;
    }
  }
  const tp = parsed.titlePage;
  let title = '';
  if (tp.length) {
    const get = (...keys) => (tp.find((f) => keys.includes(f.key)) || { values: [] }).values;
    const center = (v) => `      <Paragraph Alignment="Center" Type="Action">${textXML(v)}</Paragraph>\n`;
    const left = (v) => `      <Paragraph Alignment="Left" Type="Action">${textXML(v)}</Paragraph>\n`;
    const right = (v) => `      <Paragraph Alignment="Right" Type="Action">${textXML(v)}</Paragraph>\n`;
    const blank = '      <Paragraph Type="Action"><Text></Text></Paragraph>\n';
    let c = blank.repeat(14);
    for (const v of get('title')) c += center(v);
    c += blank.repeat(2);
    for (const v of get('credit')) c += center(v);
    c += blank;
    for (const v of get('author', 'authors')) c += center(v);
    for (const v of get('source')) c += blank + center(v);
    c += blank.repeat(12);
    for (const v of get('contact', 'contact info')) c += left(v);
    for (const v of get('draft date', 'date')) c += right(v);
    title = `  <TitlePage>\n    <Content>\n${c}    </Content>\n  </TitlePage>\n`;
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<FinalDraft DocumentType="Script" Template="No" Version="5">
  <Content>
${body}  </Content>
${title}</FinalDraft>
`;
}

// ---------------------------------------------------------------------------
// Import: FDX -> Fountain text
// ---------------------------------------------------------------------------
function paraText(p) {
  let out = '';
  for (const t of p.querySelectorAll(':scope > Text')) {
    const style = t.getAttribute('Style') || '';
    let s = t.textContent || '';
    if (!s) continue;
    if (/Underline/i.test(style)) s = `_${s}_`;
    if (/Italic/i.test(style)) s = `*${s}*`;
    if (/Bold/i.test(style)) s = `**${s}**`;
    out += s;
  }
  return out.replace(/\s+$/, '');
}

const SCENE_START = /^(INT|EXT|EST|INT\.?\/EXT|I\/E)[.\s]/i;

export function fromFDX(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror') || !doc.querySelector('FinalDraft')) {
    throw new Error('This file is not a Final Draft script.');
  }
  const out = [];
  const blank = () => {
    if (out.length && out[out.length - 1] !== '') out.push('');
  };

  // Title page
  const tpParas = [...doc.querySelectorAll('FinalDraft > TitlePage > Content > Paragraph')]
    .map((p) => ({ text: paraText(p).trim(), align: p.getAttribute('Alignment') || '' }))
    .filter((p) => p.text);
  if (tpParas.length) {
    const fields = [];
    const centered = tpParas.filter((p) => !/left|right/i.test(p.align));
    const lefts = tpParas.filter((p) => /left/i.test(p.align));
    const rights = tpParas.filter((p) => /right/i.test(p.align));
    if (centered[0]) fields.push(`Title: ${centered[0].text}`);
    const byIdx = centered.findIndex((p, i) => i > 0 && /^(written\s+)?by\b|screenplay by|story by/i.test(p.text));
    if (byIdx > 0) {
      fields.push(`Credit: ${centered[byIdx].text}`);
      if (centered[byIdx + 1]) fields.push(`Author: ${centered[byIdx + 1].text}`);
    } else if (centered[1]) {
      fields.push(`Author: ${centered[1].text}`);
    }
    if (lefts.length) fields.push('Contact:', ...lefts.map((p) => `    ${p.text}`));
    if (rights.length) fields.push(`Draft date: ${rights[0].text}`);
    out.push(...fields, '');
  }

  const emitDialogue = (paras, dualSecond) => {
    for (const p of paras) {
      const type = p.getAttribute('Type');
      const text = paraText(p).trim();
      if (type === 'Character') {
        blank();
        let cue = text;
        const name = cue.replace(/\(.*?\)/g, '');
        if (name !== name.toUpperCase() || !/\p{Lu}/u.test(name)) cue = '@' + cue;
        out.push(cue + (dualSecond ? ' ^' : ''));
      } else if (type === 'Parenthetical') {
        out.push(text.startsWith('(') ? text : `(${text})`);
      } else if (text) {
        out.push(text);
      }
    }
  };

  let pendingBreak = false;
  for (const p of doc.querySelectorAll('FinalDraft > Content > Paragraph')) {
    if (p.getAttribute('StartsNewPage') === 'Yes') pendingBreak = true;
    const dual = p.querySelector(':scope > DualDialogue');
    if (pendingBreak && out.length) {
      blank();
      out.push('===');
    }
    pendingBreak = false;
    if (dual) {
      const inner = [...dual.querySelectorAll(':scope > Paragraph')];
      const second = inner.findIndex((q, i) => i > 0 && q.getAttribute('Type') === 'Character');
      emitDialogue(second > 0 ? inner.slice(0, second) : inner, false);
      if (second > 0) emitDialogue(inner.slice(second), true);
      continue;
    }
    const type = p.getAttribute('Type') || 'Action';
    const text = paraText(p);
    const t = text.trim();
    switch (type) {
      case 'Scene Heading':
        blank();
        out.push(SCENE_START.test(t) ? t.toUpperCase() : `.${t.toUpperCase()}`);
        break;
      case 'Character':
        emitDialogue([p], false);
        break;
      case 'Parenthetical':
      case 'Dialogue':
        if (out.length && out[out.length - 1] === '') out.pop(); // keep dialogue attached
        emitDialogue([p], false);
        break;
      case 'Transition':
        blank();
        out.push(t.toUpperCase().endsWith('TO:') ? t.toUpperCase() : `> ${t.toUpperCase()}`);
        break;
      default: {
        // Action, Shot, General, etc.
        blank();
        if (!t) break;
        if (/center/i.test(p.getAttribute('Alignment') || '')) out.push(`> ${t} <`);
        else if (SCENE_START.test(t) || (t === t.toUpperCase() && /\p{Lu}/u.test(t) && !/[.!?]$/.test(t))) out.push(`!${text}`);
        else out.push(text);
      }
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
