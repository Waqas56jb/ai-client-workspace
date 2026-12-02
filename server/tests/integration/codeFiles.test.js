import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { authHeader, createTestContext, USERS } from '../helpers/testApp.js';
import { aiLimiter } from '../../src/middleware/rateLimiter.js';
import { waitForIdle } from '../../src/jobs/generationQueue.js';
import { cleanReply, repairOfficeFile, setDocumentsEngine, validateFile } from '../../src/services/ai/codeFiles.service.js';

/**
 * Real files made like ChatGPT does (step 1a): Word / Excel / PowerPoint / PDF requests run Python in an
 * OpenAI Code Interpreter container. The fake OpenAI below records containers, uploads and downloads.
 */

const clientId = 'a7200000-0000-4000-8000-000000000001';
const A = authHeader(USERS.amelia);
const blank = { summary: '', writing_format: 'unknown', source_image: null, reference_images: [], look_at_images: [], use_files: [], change: '', preserve: [], edit_scope: 'local', use_brand_style: false, width: null, height: null, question: null, limitation: null, remember: [], forget: [] };
const fake = { route: () => ({ ...blank, action: 'answer' }), files: [], text: 'Here is your file: [Download](sandbox:/mnt/data/Sales.xlsx)', fail: null };
const log = { containers: [], uploads: [], deleted: [], codeCalls: [], textCalls: [] };

const openai = {
  responses: {
    create: async (params) => {
      if (params.text?.format?.name === 'route') return { id: 'r', status: 'completed', output_text: JSON.stringify(fake.route(params)), usage: {} };
      if (params.tools?.some((t) => t.type === 'code_interpreter')) {
        log.codeCalls.push(params);
        if (fake.fail) throw fake.fail;
        const containerId = params.tools[0].container;
        const annotations = fake.files.map((f, i) => ({ type: 'container_file_citation', container_id: containerId, file_id: `cfile_${i}`, filename: f.name }));
        return { id: 'c', status: 'completed', output_text: fake.text, output: [{ type: 'message', content: [{ type: 'output_text', text: fake.text, annotations }] }], usage: { input_tokens: 10, output_tokens: 5 } };
      }
      log.textCalls.push(params);
      return { id: 't', status: 'completed', output_text: '# Quote\n\nMarkdown fallback document.', usage: {} };
    },
  },
  containers: {
    create: async (body) => {
      const c = { id: `cntr_${log.containers.length + 1}`, ...body };
      log.containers.push(c);
      return c;
    },
    delete: async (id) => {
      log.deleted.push(id);
    },
    files: {
      create: async (containerId, { file }) => {
        log.uploads.push({ containerId, name: file.name, size: (await file.arrayBuffer()).byteLength });
        return { id: `in_${log.uploads.length}`, path: `/mnt/data/${file.name}` };
      },
      list: async () => ({ data: [] }),
      content: {
        retrieve: async (fileId) => {
          const f = fake.files[Number(fileId.replace('cfile_', ''))];
          return { arrayBuffer: async () => f.buffer.buffer.slice(f.buffer.byteOffset, f.buffer.byteOffset + f.buffer.byteLength) };
        },
      },
    },
  },
  images: { generate: async () => ({ data: [] }), edit: async () => ({ data: [] }) },
};

async function xlsx() {
  const wb = new ExcelJS.Workbook();
  const s = wb.addWorksheet('Sales');
  s.addRow(['Model', 'Units']);
  s.addRow(['EV Hatch', 42]);
  s.addRow(['Total', { formula: 'B2', result: 42 }]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

let app;
let taskId;
beforeAll(async () => {
  let db;
  ({ app, db } = await createTestContext({ openai }));
  await db.query(`insert into public.ai_workspace_clients (id, name, slug, status) values ($1, 'Swim Club', 'swim-club', 'active')`, [clientId]);
  taskId = (await request(app).post('/api/v1/assistant/session').set(A).send({ clientId })).body.data.taskId;
  setDocumentsEngine('code');
});
afterAll(() => setDocumentsEngine(null));
beforeEach(() => {
  aiLimiter.resetKey(`user:${USERS.amelia.id}`);
  fake.fail = null;
});
afterEach(() => waitForIdle());

async function poll(id) {
  for (let i = 0; i < 400; i += 1) {
    const r = await request(app).get(`/api/v1/ai/generations/${id}`).set(A);
    if (['succeeded', 'failed'].includes(r.body.data.status)) return r.body.data;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error('generation did not finish');
}
const say = async (body) => poll((await request(app).post('/api/v1/ai/assistant/message').set(A).send({ taskId, ...body })).body.data.generationId);
const upload = async (buffer, filename, contentType) =>
  (await request(app).post('/api/v1/files/upload').set(A).field('clientId', clientId).field('taskId', taskId).field('category', 'attachment').attach('file', buffer, { filename, contentType })).body.data.id;

describe('real files with Code Interpreter', () => {
  it('“put it in an Excel sheet” → a real .xlsx made in a locked-down container, stored and downloadable; the chat picture goes in too', async () => {
    const logo = await upload(await sharp({ create: { width: 200, height: 200, channels: 3, background: '#1f3b73' } }).png().toBuffer(), 'club-logo.png', 'image/png');
    fake.route = () => ({ ...blank, action: 'answer', deliver_as: 'xlsx' });
    // The model also cites a page render it made to check its work — that must not reach the user.
    fake.files = [{ name: 'Sales.xlsx', buffer: await xlsx() }, { name: 'check-render.png', buffer: await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).png().toBuffer() }];
    const done = await say({ prompt: 'Put these sales figures in an Excel spreadsheet with a total.', attachmentIds: [logo] });

    expect(done.status).toBe('succeeded');
    const m = done.assistantMessage;
    expect(m.exportAs).toBe('xlsx');
    expect(m.documents).toEqual([expect.objectContaining({ name: 'Sales.xlsx', mimeType: expect.stringMatching(/spreadsheetml/) })]);
    expect(m.content).not.toMatch(/sandbox:|\/mnt\/data/); // the app shows the file, not the sandbox link

    // The container: no internet, expires on its own, deleted afterwards; the chat's picture was copied in by its chat number.
    const c = log.containers.at(-1);
    expect(c.network_policy).toEqual({ type: 'disabled' });
    expect(c.expires_after).toEqual({ anchor: 'last_active_at', minutes: 20 });
    expect(log.deleted).toContain(c.id);
    expect(log.uploads.filter((u) => u.containerId === c.id).map((u) => u.name)).toContain('image-1-club-logo.png');
    const call = log.codeCalls.at(-1);
    expect(call.tools).toEqual([{ type: 'code_interpreter', container: c.id }]);
    expect(call.store).toBe(false);
    expect(call.instructions).toMatch(/real Excel spreadsheet \(\.xlsx\)/);
    expect(JSON.stringify(call.input)).toContain('Image 1 → /mnt/data/image-1-club-logo.png');

    // Stored like an upload of this client/task and downloadable through the normal, authorised file route.
    const dl = await request(app).get(`/api/v1/files/${m.documents[0].fileId}/download`).set(A);
    expect(dl.status).toBe(200);
    const file = await request(app).get(`/api/v1/files/${m.documents[0].fileId}`).set(A);
    expect(file.body.data).toMatchObject({ name: 'Sales.xlsx' });
    expect((await request(app).get(`/api/v1/files/${m.documents[0].fileId}/download`).set(authHeader(USERS.outsider))).status).not.toBe(200);
  });

  it('a supplied Word file to update goes into the container as the original', async () => {
    const zip = new JSZip();
    zip.file('word/document.xml', '<w:document/>');
    const docx = await upload(await zip.generateAsync({ type: 'nodebuffer' }), 'Old letter.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    fake.route = () => ({ ...blank, action: 'answer', deliver_as: 'pdf' });
    fake.files = [{ name: 'Letter.pdf', buffer: Buffer.from('%PDF-1.7\n1 0 obj\n%%EOF') }];
    const done = await say({ prompt: 'Turn this letter into a PDF.', attachmentIds: [docx] });
    expect(done.assistantMessage.exportAs).toBe('pdf');
    expect(log.uploads.filter((u) => u.containerId === log.containers.at(-1).id).map((u) => u.name)).toContain('Old-letter.docx');
  });

  it('a file that is not what it claims is never stored; a Word request then falls back to the built-in converter', async () => {
    fake.route = () => ({ ...blank, action: 'answer', deliver_as: 'docx' });
    fake.files = [{ name: 'Quote.docx', buffer: Buffer.from('not really a word file') }];
    const done = await say({ prompt: 'Make the quote as a Word document.' });
    expect(done.status).toBe('succeeded');
    expect(done.assistantMessage.exportAs).toBe('docx');
    expect(done.assistantMessage.documents).toEqual([]);
    expect(done.assistantMessage.content).toContain('Markdown fallback document.');
  });

  it('when the code tool itself fails, Word falls back; PowerPoint fails honestly with a retry', async () => {
    fake.fail = Object.assign(new Error('container error'), { status: 500 });
    fake.route = () => ({ ...blank, action: 'answer', deliver_as: 'docx' });
    expect((await say({ prompt: 'Word document of this please.' })).assistantMessage.exportAs).toBe('docx');

    fake.route = () => ({ ...blank, action: 'answer', deliver_as: 'pptx' });
    fake.fail = null;
    fake.files = [];
    const failed = await say({ prompt: 'Make a PowerPoint deck of this.' });
    expect(failed.status).toBe('failed');
    expect(failed.error.message).toMatch(/PowerPoint presentation could not be made this time/);
  });

  it('with the built-in engine, any file request becomes the Word export (nothing runs in a container)', async () => {
    setDocumentsEngine('markdown');
    const before = log.codeCalls.length;
    fake.route = () => ({ ...blank, action: 'answer', deliver_as: 'xlsx' });
    const done = await say({ prompt: 'As an Excel file please.' });
    setDocumentsEngine('code');
    expect(log.codeCalls.length).toBe(before);
    expect(done.assistantMessage.exportAs).toBe('docx');
  });
});

describe('file checks and reply clean-up', () => {
  it('validateFile accepts real files and rejects fakes', async () => {
    await expect(validateFile('a.xlsx', await xlsx())).resolves.toMatchObject({ ext: 'xlsx' });
    await expect(validateFile('a.pdf', Buffer.from('%PDF-1.4 x'))).resolves.toMatchObject({ ext: 'pdf' });
    await expect(validateFile('a.docx', Buffer.from('hello'))).rejects.toThrow(/not an Office file/);
    await expect(validateFile('a.exe', Buffer.from('MZ'))).rejects.toThrow(/unsupported/);
    const zip = new JSZip();
    zip.file('x.txt', 'x');
    await expect(validateFile('a.pptx', await zip.generateAsync({ type: 'nodebuffer' }))).rejects.toThrow(/missing ppt\/presentation.xml/);
  });

  it('cleanReply removes sandbox links and "Download …" leftovers but keeps the sentence', () => {
    expect(cleanReply('Your quote is ready: [Download the quote](sandbox:/mnt/data/Quote.docx). Fill in the prices.')).toBe('Your quote is ready. Fill in the prices.');
    expect(cleanReply('See [the quote](sandbox:/mnt/data/Quote.docx) for details.')).toBe('See the quote for details.');
    expect(cleanReply('Done.\n\n- Quote.docx\n- sandbox:/mnt/data/Quote.docx')).toBe('Done.');
    expect(cleanReply('Done — the polished Word quote is ready.\n\nDownload the quote')).toBe('Done — the polished Word quote is ready.');
  });

  it('a doughnut chart label position that PowerPoint refuses (python-pptx) is removed; other charts are untouched', async () => {
    const chart = (kind) => `<c:chartSpace><c:chart><c:plotArea><c:${kind}><c:dLbls><c:dLblPos val="bestFit"/></c:dLbls></c:${kind}></c:plotArea></c:chart></c:chartSpace>`;
    const zip = new JSZip();
    zip.file('ppt/presentation.xml', '<p/>');
    zip.file('ppt/charts/chart1.xml', chart('doughnutChart'));
    zip.file('ppt/charts/chart2.xml', chart('pieChart'));
    const fixed = await JSZip.loadAsync(await repairOfficeFile('deck.pptx', await zip.generateAsync({ type: 'nodebuffer' })));
    expect(await fixed.file('ppt/charts/chart1.xml').async('string')).not.toContain('dLblPos');
    expect(await fixed.file('ppt/charts/chart2.xml').async('string')).toContain('<c:dLblPos val="bestFit"/>');
    const clean = await zip.generateAsync({ type: 'nodebuffer' });
    expect(await repairOfficeFile('a.pdf', clean)).toBe(clean);
  });

  it('a table cell or text box anchored "mid" (PowerPoint refuses the whole deck) becomes "ctr"; valid values stay', async () => {
    const zip = new JSZip();
    zip.file('ppt/presentation.xml', '<p/>');
    zip.file('ppt/slides/slide2.xml', '<a:tbl><a:tc><a:tcPr marL="1" anchor="mid"/></a:tc><a:tc><a:tcPr anchor="b"/></a:tc></a:tbl><a:bodyPr wrap="square" anchor="top"/>');
    const fixed = await JSZip.loadAsync(await repairOfficeFile('deck.pptx', await zip.generateAsync({ type: 'nodebuffer' })));
    expect(await fixed.file('ppt/slides/slide2.xml').async('string')).toBe('<a:tbl><a:tc><a:tcPr marL="1" anchor="ctr"/></a:tc><a:tc><a:tcPr anchor="b"/></a:tc></a:tbl><a:bodyPr wrap="square" anchor="t"/>');
  });
});
