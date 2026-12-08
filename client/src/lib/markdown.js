/**
 * The light markdown AI answers and drafts use — headings, **bold**, *italic*,
 * `code`, bullet and numbered lists, tables and fenced code blocks — parsed once
 * and turned into: React blocks (RichText), clean HTML for the clipboard (so bold
 * survives a paste into Gmail or Outlook) and plain text with no symbols.
 */

const BULLET = /^\s*[-*•]\s+/;
const NUMBER = /^\s*\d+[.)]\s+/;
const HEADING = /^(#{1,6})\s+/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
/** A line that only places chat pictures in a document: "[[Image 1]]" or "[[Image 1]] [[Image 2]]". */
const IMAGE_LINE = /^\s*(?:\[\[\s*Image\s+\d{1,3}\s*\]\]\s*)+$/i;
const LETTERHEAD_OPEN = /^\s*:::\s*letterhead\b(.*)$/i;
const BLOCK_CLOSE = /^\s*:::\s*$/;
const HTML_BREAK = /^\s*(<br\s*\/?>\s*)+$/i;
const imageLabels = (line) => [...line.matchAll(/\[\[\s*Image\s+(\d{1,3})\s*\]\]/gi)].map((m) => `Image ${Number(m[1])}`);

const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

/** @returns {Array<{type:'h',level:number,text:string}|{type:'p',lines:string[]}|{type:'ul'|'ol',items:string[]}|{type:'code',text:string}|{type:'table',rows:string[][]}|{type:'hr'}|{type:'images',labels:string[]}>} */
export function parseBlocks(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const isStart = (l, next) => /^```/.test(l) || IMAGE_LINE.test(l) || LETTERHEAD_OPEN.test(l) || HTML_BREAK.test(l) || BULLET.test(l) || NUMBER.test(l) || HEADING.test(l) || RULE.test(l) || (TABLE_ROW.test(l) && TABLE_RULE.test(next || ''));
  while (i < lines.length) {
    const line = lines[i];
    if (LETTERHEAD_OPEN.test(line)) {
      // :::letterhead [[Image 1]] / name / address lines / ::: — laid out like a printed letterhead
      let end = lines.findIndex((l, n) => n > i && BLOCK_CLOSE.test(l));
      if (end < 0) end = Math.min(lines.length, i + 6);
      const inner = lines.slice(i + 1, end);
      out.push({
        type: 'letterhead',
        labels: [...imageLabels(line), ...inner.filter((l) => IMAGE_LINE.test(l)).flatMap(imageLabels)],
        lines: inner.filter((l) => l.trim() && !IMAGE_LINE.test(l)).map((l) => l.replace(/\*\*|__/g, '').replace(/^#+\s*/, '').trim()),
      });
      i = end + 1;
    } else if (HTML_BREAK.test(line)) {
      i += 1;
    } else if (IMAGE_LINE.test(line)) {
      out.push({ type: 'images', labels: imageLabels(line) });
      i += 1;
    } else if (/^```/.test(line)) {
      const code = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[(i += 1) - 1]);
      i += 1;
      out.push({ type: 'code', text: code.join('\n') });
    } else if (RULE.test(line)) {
      out.push({ type: 'hr' });
      i += 1;
    } else if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[i + 1] || '')) {
      const rows = [cells(line)];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i])) rows.push(cells(lines[(i += 1) - 1]));
      out.push({ type: 'table', rows });
    } else if (BULLET.test(line)) {
      const items = [];
      while (i < lines.length && BULLET.test(lines[i])) items.push(lines[(i += 1) - 1].replace(BULLET, ''));
      out.push({ type: 'ul', items });
    } else if (NUMBER.test(line)) {
      const items = [];
      while (i < lines.length && NUMBER.test(lines[i])) items.push(lines[(i += 1) - 1].replace(NUMBER, ''));
      out.push({ type: 'ol', items });
    } else if (HEADING.test(line)) {
      out.push({ type: 'h', level: line.match(HEADING)[1].length, text: line.replace(HEADING, '').replace(/\s+#+\s*$/, '') });
      i += 1;
    } else if (!line.trim()) {
      i += 1;
    } else {
      const para = [];
      while (i < lines.length && lines[i].trim() && !isStart(lines[i], lines[i + 1])) para.push(lines[(i += 1) - 1]);
      if (!para.length) para.push(lines[(i += 1) - 1]);
      out.push({ type: 'p', lines: para });
    }
  }
  return out;
}

/** Splits a line into text / bold / italic / code pieces. */
export function parseInline(text) {
  const parts = [];
  const re = /(\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|\*\*[^*\n]+?\*\*|__[^_\n]+?__|`[^`\n]+`|(?<![*\w])\*(?!\s)[^*\n]+?(?<!\s)\*(?![*\w])|(?<![_\w])_(?!\s)[^_\n]+?(?<!\s)_(?![_\w]))/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ type: 'text', text: text.slice(last, m.index) });
    const t = m[0];
    const link = t.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (link) parts.push({ type: 'link', text: link[1].replace(/\*\*/g, ''), href: link[2] });
    else if (t.startsWith('**') || t.startsWith('__')) parts.push({ type: 'bold', text: t.slice(2, -2) });
    else if (t.startsWith('`')) parts.push({ type: 'code', text: t.slice(1, -1) });
    else parts.push({ type: 'italic', text: t.slice(1, -1) });
    last = m.index + t.length;
  }
  if (last < text.length) parts.push({ type: 'text', text: text.slice(last) });
  return parts;
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const inlineHtml = (text) =>
  parseInline(text)
    .map((p) =>
      p.type === 'link'
        ? `<a href="${esc(p.href)}">${esc(p.text)}</a>`
        : p.type === 'bold'
          ? `<strong>${esc(p.text)}</strong>`
          : p.type === 'italic'
            ? `<em>${esc(p.text)}</em>`
            : p.type === 'code'
              ? `<code>${esc(p.text)}</code>`
              : esc(p.text),
    )
    .join('');

const inlinePlain = (text) =>
  parseInline(text)
    .map((p) => (p.type === 'link' ? `${p.text} (${p.href})` : p.text))
    .join('');

const FONT = 'font-family:Arial,Helvetica,sans-serif;font-size:11pt;line-height:1.5;color:#1f2937;';

/** Clean, email-safe HTML (inline styles, everything escaped) for pasting into Gmail, Outlook or Word. */
export function markdownToHtml(text) {
  const html = parseBlocks(text)
    .map((b) => {
      if (b.type === 'h') return `<p style="margin:16px 0 4px;"><strong>${inlineHtml(b.text)}</strong></p>`;
      if (b.type === 'p') return `<p style="margin:0 0 12px;">${b.lines.map(inlineHtml).join('<br>')}</p>`;
      if (b.type === 'ul' || b.type === 'ol') return `<${b.type} style="margin:0 0 12px;padding-left:24px;">${b.items.map((it) => `<li>${inlineHtml(it)}</li>`).join('')}</${b.type}>`;
      if (b.type === 'code') return `<pre style="font-family:Consolas,monospace;font-size:10pt;">${esc(b.text)}</pre>`;
      if (b.type === 'hr') return '<hr>';
      if (b.type === 'images') return `<p style="margin:0 0 12px;color:#6b7280;"><em>[${esc(b.labels.join(', '))}]</em></p>`;
      if (b.type === 'letterhead') return `<p style="margin:0 0 16px;padding-bottom:8px;border-bottom:2px solid #1f3b73;"><strong style="font-size:14pt;color:#1f3b73;">${esc(b.lines[0] || '')}</strong>${b.lines.slice(1).map((l) => `<br>${esc(l)}`).join('')}</p>`;
      return `<table style="border-collapse:collapse;margin:0 0 12px;">${b.rows
        .map((r, i) => `<tr>${r.map((c) => `<${i ? 'td' : 'th'} style="border:1px solid #d1d5db;padding:4px 8px;text-align:left;">${inlineHtml(c)}</${i ? 'td' : 'th'}>`).join('')}</tr>`)
        .join('')}</table>`;
    })
    .join('');
  return `<div style="${FONT}">${html}</div>`;
}

/** Plain text with the markdown symbols removed — what a .txt download or a plain paste should contain. */
export function markdownToPlain(text) {
  return parseBlocks(text)
    .map((b) => {
      if (b.type === 'h') return inlinePlain(b.text);
      if (b.type === 'p') return b.lines.map(inlinePlain).join('\n');
      if (b.type === 'ul') return b.items.map((it) => `• ${inlinePlain(it)}`).join('\n');
      if (b.type === 'ol') return b.items.map((it, n) => `${n + 1}. ${inlinePlain(it)}`).join('\n');
      if (b.type === 'code') return b.text;
      if (b.type === 'hr') return '';
      if (b.type === 'images') return `[${b.labels.join(', ')}]`;
      if (b.type === 'letterhead') return b.lines.join('\n');
      return b.rows.map((r) => r.map(inlinePlain).join('\t')).join('\n');
    })
    .join('\n\n')
    .trim();
}
