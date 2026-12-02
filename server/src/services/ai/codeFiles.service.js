import JSZip from 'jszip';
import { toFile } from 'openai';
import { getOpenAI } from '../../config/openai.js';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';

/**
 * Real files made the way ChatGPT makes them: the model writes and runs Python
 * (python-docx, openpyxl, python-pptx, reportlab, matplotlib …) in an OpenAI Code
 * Interpreter container, and we download what it saved.
 *
 *  1. A fresh container per request, with NO internet access, that expires on its own.
 *  2. The chat's pictures and documents are copied in (only ones the caller has
 *     already checked belong to this client and chat).
 *  3. One Responses API call with the code_interpreter tool.
 *  4. Every file the model cites (or saved under /mnt/data) is downloaded and checked
 *     (type, size, that it opens), then the container is deleted.
 */

export const FILE_TYPES = {
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', label: 'Word document', part: 'word/document.xml' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', label: 'Excel spreadsheet', part: 'xl/workbook.xml' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', label: 'PowerPoint presentation', part: 'ppt/presentation.xml' },
  pdf: { mime: 'application/pdf', label: 'PDF' },
  csv: { mime: 'text/csv', label: 'CSV file' },
  png: { mime: 'image/png', label: 'chart image' },
};
/** What a user can ask for (deliver_as). */
export const DELIVERABLE_TYPES = ['docx', 'xlsx', 'pptx', 'pdf'];
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILES = 6;
const MAX_INPUT_FILES = 12;

let engine = null;
/** 'code' (Code Interpreter) or 'markdown' (built-in converter). Tests switch it with setDocumentsEngine. */
export const documentsEngine = () => engine || env.AI_DOCUMENTS_ENGINE || 'markdown';
export function setDocumentsEngine(value) {
  engine = value;
}

const extOf = (name) => String(name || '').toLowerCase().match(/\.([a-z0-9]{1,5})$/)?.[1] || '';
const baseName = (p) => String(p || '').split('/').pop();

/** File names safe inside the container, unique, keeping the extension. */
function containerName(name, used) {
  const ext = extOf(name);
  const stem = String(name || 'file').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/\s+/g, '-').slice(0, 60) || 'file';
  let candidate = ext ? `${stem}.${ext}` : stem;
  for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = ext ? `${stem}-${n}.${ext}` : `${stem}-${n}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

/** The model's links to its sandbox ("sandbox:/mnt/data/x.docx") mean nothing to the user — the app shows the files. */
export function cleanReply(text) {
  return String(text || '')
    // "…is ready: [Download the quote](sandbox:/mnt/data/q.docx)." → "…is ready." (the app shows the download card)
    .replace(/[:\s-]*!?\[\s*(?:download|open|get|view)\b[^\]]*\]\((?:sandbox:)?\/mnt\/data\/[^)]*\)/gi, '')
    .replace(/!?\[([^\]]*)\]\((?:sandbox:)?\/mnt\/data\/[^)]*\)/g, '$1')
    .replace(/\(?sandbox:\/mnt\/data\/[^\s)]*\)?/g, '')
    .replace(/^\s*[-*]\s*(?:Download\s+)?\S+\.(?:docx|xlsx|pptx|pdf|csv|png)\s*$/gim, '')
    .replace(/^\s*[-*]\s*$/gm, '')
    // a leftover bare "Download the quote" line (the model's link text without a link)
    .replace(/^\s*(?:download|open)\b[^\n.]{0,60}\.?\s*$/gim, '')
    .replace(/[ \t]+([.,])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Fixes chart settings that python-pptx / python-docx / openpyxl write but Office refuses to open.
 * Known case: a label position (`c:dLblPos`) on a doughnut chart — valid only for pie charts — makes
 * PowerPoint reject the whole file. Returns the original buffer when nothing needed fixing.
 */
export async function repairOfficeFile(name, buffer) {
  if (!['docx', 'xlsx', 'pptx'].includes(extOf(name))) return buffer;
  const zip = await JSZip.loadAsync(buffer);
  let changed = false;
  const fix = async (part, transform) => {
    const xml = await zip.file(part).async('string');
    const fixed = transform(xml);
    if (fixed !== xml) {
      zip.file(part, fixed);
      changed = true;
    }
  };
  const parts = Object.keys(zip.files).filter((n) => n.endsWith('.xml') && !zip.files[n].dir);
  for (const part of parts.filter((n) => /(^|\/)charts\/chart\d*\.xml$/.test(n))) {
    await fix(part, (xml) => xml.replace(/<c:doughnutChart>[\s\S]*?<\/c:doughnutChart>/g, (block) => block.replace(/<c:dLblPos\b[^>]*\/>/g, '')));
  }
  // Text anchoring in shapes and table cells only accepts t / ctr / b / just / dist; "mid", "middle", "top" … make PowerPoint refuse the file.
  const ANCHOR = { mid: 'ctr', middle: 'ctr', center: 'ctr', centre: 'ctr', top: 't', bottom: 'b' };
  for (const part of parts.filter((n) => /^(ppt|word|xl)\//.test(n))) {
    await fix(part, (xml) => xml.replace(/(<a:(?:tcPr|bodyPr)\b[^>]*?\banchor=")(mid|middle|center|centre|top|bottom)"/g, (_, head, v) => `${head}${ANCHOR[v]}"`));
  }
  return changed ? zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : buffer;
}

/** Throws unless the bytes really are a usable file of that type. */
export async function validateFile(name, buffer) {
  const ext = extOf(name);
  const type = FILE_TYPES[ext];
  if (!type) throw new Error(`unsupported file type .${ext}`);
  if (!buffer?.length) throw new Error('empty file');
  if (buffer.length > MAX_FILE_BYTES) throw new Error('file too large');
  if (type.part) {
    if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) throw new Error('not an Office file');
    const zip = await JSZip.loadAsync(buffer);
    if (!zip.file(type.part)) throw new Error(`missing ${type.part}`);
  } else if (ext === 'pdf') {
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('not a PDF');
  } else if (ext === 'png') {
    if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  }
  return { ext, mimeType: type.mime, label: type.label };
}

function citedFiles(response) {
  const out = [];
  for (const item of response.output || []) {
    for (const part of item.content || []) {
      for (const a of part.annotations || []) {
        if (a.type === 'container_file_citation' && a.file_id && !out.some((f) => f.fileId === a.file_id)) out.push({ fileId: a.file_id, name: a.filename || baseName(a.path) });
      }
    }
  }
  return out;
}

/**
 * @param {{ model: string, instructions: string, content: object[], images?: Array<{label:string,name:string,buffer:Buffer,mimeType:string}>,
 *           files?: Array<{name:string,buffer:Buffer,mimeType:string}>, runId: string }} p
 * @returns {Promise<{ text: string, files: Array<{name:string, ext:string, mimeType:string, label:string, buffer:Buffer}>, usage: object|null, providerRequestId: string|null, skipped: string[] }>}
 */
export async function makeFiles({ model, instructions, content, images = [], files = [], runId }) {
  const client = getOpenAI();
  const container = await client.containers.create({
    name: `studioflow-${runId}`.slice(0, 64),
    memory_limit: '1g',
    expires_after: { anchor: 'last_active_at', minutes: 20 },
    network_policy: { type: 'disabled' },
  });
  try {
    // Inputs: pictures keep their chat number in the name ("image-2-logo.png") so the model can match them.
    const used = new Set();
    const inputs = [];
    for (const img of images.slice(-MAX_INPUT_FILES)) {
      const name = containerName(`${img.label.toLowerCase().replace(/\s+/g, '-')}-${img.name}`, used);
      await client.containers.files.create(container.id, { file: await toFile(img.buffer, name, { type: img.mimeType }) });
      inputs.push(`${img.label} → /mnt/data/${name}`);
    }
    for (const f of files.slice(0, MAX_INPUT_FILES)) {
      const name = containerName(f.name, used);
      await client.containers.files.create(container.id, { file: await toFile(f.buffer, name, { type: f.mimeType }) });
      inputs.push(`${f.name} → /mnt/data/${name}`);
    }
    const listing = inputs.length ? `\n\nFiles already in /mnt/data for you to use:\n${inputs.map((l) => `- ${l}`).join('\n')}` : '';
    const body = content.map((c, i) => (i === 0 && c.type === 'input_text' ? { ...c, text: `${c.text}${listing}` } : c));

    const response = await client.responses.create(
      {
        model,
        instructions,
        input: [{ role: 'user', content: body }],
        tools: [{ type: 'code_interpreter', container: container.id }],
        max_output_tokens: 24000,
        store: false,
      },
      { timeout: env.AI_DOCUMENTS_TIMEOUT_MS, maxRetries: 0 },
    );
    if (response.status === 'incomplete') {
      const err = new Error('The document took too long to make.');
      err.code = 'AI_INCOMPLETE';
      throw err;
    }

    // What to fetch: the files the reply cites, else anything new the model saved in /mnt/data.
    let wanted = citedFiles(response);
    if (!wanted.length) {
      const page = await client.containers.files.list(container.id, { limit: 100 });
      const listed = page?.data || [];
      wanted = listed
        .filter((f) => f.source !== 'user' && /^\/mnt\/data\//.test(f.path || '') && FILE_TYPES[extOf(f.path)])
        .map((f) => ({ fileId: f.id, name: baseName(f.path) }));
    }
    // Only real deliverables (Word / Excel / PowerPoint / PDF): page renders and helper files the model made to check its work stay behind.
    wanted = wanted.filter((w) => DELIVERABLE_TYPES.includes(extOf(w.name)));
    const out = [];
    const skipped = [];
    for (const w of wanted.slice(0, MAX_FILES)) {
      try {
        const res = await client.containers.files.content.retrieve(w.fileId, { container_id: container.id });
        const buffer = await repairOfficeFile(w.name, Buffer.from(await res.arrayBuffer()));
        const v = await validateFile(w.name, buffer);
        out.push({ name: w.name, ...v, buffer });
      } catch (err) {
        skipped.push(w.name);
        logger.warn({ file: w.name, reason: err?.message }, 'generated file rejected');
      }
    }
    return { text: cleanReply(response.output_text), files: out, usage: response.usage || null, providerRequestId: response._request_id || null, skipped };
  } finally {
    client.containers.delete(container.id).catch(() => {}); // it also expires on its own after 20 minutes
  }
}
