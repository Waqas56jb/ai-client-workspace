import OpenAI from 'openai';
import { getDatabase } from '../../config/db.js';
import { ACTIVITY, DB_TO_TOOL } from '../../constants/domain.js';
import { AppError, fromDatabaseError } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';
import { env } from '../../config/env.js';
import { logActivity } from '../../repositories/activity.repository.js';
import * as runsRepo from '../../repositories/generationRuns.repository.js';
import { insertMessage } from '../../repositories/messages.repository.js';
import * as outputService from '../output.service.js';
import { getObject, removeObjects } from '../storage.service.js';
import {
  fetchAttachmentContent,
  fetchClientLogo,
  fetchImageInputs,
  loadAttachments,
  loadHistory,
  loadImageInputs,
  loadInstruction,
  loadPreset,
  loadTaskScope,
} from './context.service.js';
import { buildAnswerRequest, buildImageEditPrompt, buildImagePrompt, buildTextRequest } from './prompt.builder.js';
import { generateText, maxOutputTokens, stripTracking } from './text.service.js';
import { processGeneratedImage, requestImages } from './image.service.js';
import { changeCheck, editStrategy, toPng } from './imageProcessing.js';
import sharp from 'sharp';
import { clientMemories, maybeSummarise } from './memory.service.js';
import { buildImageRegistry, describeImage } from './imageRegistry.js';
import { DELIVERABLE_TYPES as FILE_EXPORTS, documentsEngine, makeFiles } from './codeFiles.service.js';
import { endStream, pushText, startStream } from '../../jobs/streamHub.js';
import {
  WRITING_FORMAT_LABELS,
  advertisingTitle,
  deriveWritingTitle,
  parseAdvertisingSections,
  vehicleMissing,
  vehicleTitle,
} from './parsers.js';

/**
 * Executes one generation run (called by the in-process queue):
 *   1. (tx) queued → running, reload TRUSTED context as the run's creator (RLS)
 *   2. (no tx) call OpenAI, parse / post-process
 *   3. (tx) persist outputs + assistant message + run succeeded + activity
 * Any failure → (tx) run failed with a safe code/message + assistant error message.
 * Prompts and generated content are never logged — only ids, sizes and codes.
 */

const TOOL_NAMES = { writing: 'Writing', image: 'Image', advertising: 'Advertising', vehicle: 'Vehicle description' };
const RETRY_HINT = 'No output was created — retry to send the same request again.';

/** Maps any error to a safe { code, message } (never raw provider text). */
export function safeError(err) {
  if (err instanceof AppError) return { code: err.code, message: err.message };
  const db = fromDatabaseError(err);
  if (db) return { code: db.code, message: db.message };
  if (err?.code === 'AI_NOT_CONFIGURED') return { code: 'AI_NOT_CONFIGURED', message: 'The AI service is not configured on the server.' };
  // The SDK's error classes all report name "Error"; classify by class (constructor name as a fallback).
  const kind = `${err?.name || ''} ${err?.constructor?.name || ''}`;
  const status = Number(err?.status);
  const providerCode = String(err?.code || err?.error?.code || '');
  if (err instanceof OpenAI.APIConnectionTimeoutError || /timeout/i.test(kind)) {
    return { code: 'AI_TIMEOUT', message: 'The AI service did not respond in time.' };
  }
  if (err instanceof OpenAI.APIConnectionError || /connection/i.test(kind)) return { code: 'AI_UNAVAILABLE', message: 'The AI service could not be reached.' };
  if (status === 429) return { code: 'AI_PROVIDER_BUSY', message: 'The AI service is busy or the usage limit was reached.' };
  if (status === 401 || status === 403) return { code: 'AI_PROVIDER_AUTH', message: 'The AI service rejected the server credentials.' };
  if (status === 400 && /moderation|content_policy|safety/i.test(providerCode)) {
    return { code: 'AI_CONTENT_REJECTED', message: 'The AI service declined this request under its content policy. Try rephrasing it.' };
  }
  if (status === 400) return { code: 'AI_BAD_REQUEST', message: 'The AI service could not process this request.' };
  if (status >= 500) return { code: 'AI_UNAVAILABLE', message: 'The AI service is temporarily unavailable.' };
  return { code: 'AI_PROVIDER_ERROR', message: 'The AI request could not be completed.' };
}

// ── Phase 1: context ───────────────────────────────────────────────────────────

async function loadRunContext(tx, run) {
  const ro = run.request_options || {};
  const tool = DB_TO_TOOL[run.tool_type];
  const { task, job, client } = await loadTaskScope(tx, run.task_id);
  if (task.client_id !== run.client_id) throw new AppError('CONTEXT_MISMATCH', 'The task no longer belongs to the original client.', 409);
  const instruction = await loadInstruction(tx, tool);
  const options = ro.options || {};
  const preset = tool === 'image' ? await loadPreset(tx, options.presetId, client) : null;
  const attachments = await loadAttachments(tx, ro.attachmentIds || [], task);
  const history = await loadHistory(tx, run.conversation_id, { excludeIds: [run.input_message_id].filter(Boolean) });
  const workspace = await runsRepo.getWorkspaceSettings(tx);

  let target = null;
  if (ro.targetOutputId) {
    target = await runsRepo.getOutputWithCurrentVersion(tx, ro.targetOutputId);
    if (!target || target.task_id !== task.id) throw new AppError('NOT_FOUND', 'The output to revise no longer exists.', 404);
    if (ro.sourceVersionId && ro.sourceVersionId !== target.version_id) {
      const v = await runsRepo.getOutputVersion(tx, target.id, ro.sourceVersionId);
      if (!v) throw new AppError('NOT_FOUND', 'The version to revise no longer exists.', 404);
      Object.assign(target, v);
    }
  }
  const logo = tool === 'image' && options.overlayLogo ? await fetchClientLogo(tx, client) : null;
  // Pictures chosen by the assistant (edit source, references, pictures to look at) — re-checked here.
  const imageInputs = await loadImageInputs(tx, ro.imageInputs || [], task);
  const vision = await loadImageInputs(tx, ro.vision || [], task);
  const memories = tool === 'image' ? [] : await clientMemories(tx, client.id);
  // A Word document may place the chat's pictures ([[Image N]]): the model gets the same numbered list the chat shows.
  // Every chat answer may show them too (a letterhead preview, a mock-up), so the list is given whenever this is an answer.
  const registryList = ro.mode === 'answer' && run.conversation_id ? (await buildImageRegistry(tx, run.conversation_id)).list : [];
  const documentPictures = registryList.map(describeImage);
  // A real file (Code Interpreter): the chat's pictures (this conversation only, read with the user's access) and the client's logo go into the container.
  const makesFile = ro.mode === 'answer' && FILE_EXPORTS.includes(ro.exportAs) && documentsEngine() === 'code';
  const documentImages = makesFile ? registryList : [];
  const clientLogo = makesFile ? await fetchClientLogo(tx, client) : null;
  return { runId: run.id, ro, tool, task, job, client, instruction, preset, attachments, history, workspace, target, logo, imageInputs, vision, memories, documentPictures, makesFile, documentImages, clientLogo };
}

// ── Phase 2: model calls ───────────────────────────────────────────────────────

async function runText(ctx, model) {
  const { ro, tool, task, job, client, instruction, history, workspace, target } = ctx;
  const files = await fetchAttachmentContent(ctx.attachments);
  const { references } = files;
  const isRevision = ro.mode === 'revise';
  const options = ro.options || {};
  const { instructions, input } = buildTextRequest({
    tool,
    instruction,
    client,
    job,
    task,
    workspace,
    prompt: ro.prompt,
    options,
    history,
    references,
    revision: isRevision ? { content: versionText(target) } : null,
    memories: ctx.memories,
    files,
  });
  const result = await generateText({ model, instructions, input: withPdfs(input, files.pdfs), maxTokens: maxOutputTokens(instruction), onDelta: ctx.onDelta });

  let output;
  if (tool === 'advertising') {
    const sections = parseAdvertisingSections(result.text);
    output = { title: target?.title || advertisingTitle(options), content: '', sections, outputType: 'advertising' };
  } else if (tool === 'vehicle') {
    const missing = vehicleMissing(options, client.approved_warranty_wording);
    output = { title: target?.title || vehicleTitle(options), content: result.text, missing, outputType: 'vehicle' };
  } else {
    const format = options.format || 'other';
    output = { title: target?.title || deriveWritingTitle(result.text, format), content: result.text, outputType: format };
  }
  return { kind: 'text', outputs: [output], result };
}

/** Direct chat answer: text model, chat memory, documents, and the pictures it must look at. */
/** Text input plus any PDFs as files the model reads itself (text and scanned pages). */
function withPdfs(text, pdfs = []) {
  if (!pdfs.length) return text;
  return [{ role: 'user', content: [{ type: 'input_text', text }, ...pdfs.map((d) => ({ type: 'input_file', filename: d.name, file_data: `data:application/pdf;base64,${d.buffer.toString('base64')}` }))] }];
}

async function runAnswer(ctx, model) {
  const { ro, task, job, client, history, workspace } = ctx;
  const files = await fetchAttachmentContent(ctx.attachments);
  const { references } = files;
  const pictures = await fetchImageInputs(ctx.vision);
  const docs = files.pdfs;
  const labels = pictures.map((p) => p.label || p.name);
  const { instructions, input } = buildAnswerRequest({ client, job, task, workspace, prompt: ro.prompt, history, references, imageLabels: labels, memories: ctx.memories, files, asDocument: Boolean(ro.exportAs), documentPictures: ctx.documentPictures });
  const content = [{ type: 'input_text', text: input }];
  for (const p of pictures) {
    const jpg = await sharp(p.buffer).rotate().resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    content.push({ type: 'input_image', image_url: `data:image/jpeg;base64,${jpg.toString('base64')}`, detail: 'auto' });
  }
  for (const d of docs) content.push({ type: 'input_file', filename: d.name, file_data: `data:application/pdf;base64,${d.buffer.toString('base64')}` });
  // Like ChatGPT: the model may search the web and open links the user gives when the answer needs current or online facts.
  const tools = webSearchOn() ? [{ type: 'web_search' }] : null;
  const result = await generateText({ model, instructions, input: [{ role: 'user', content }], maxTokens: ro.exportAs ? 16000 : 6000, raw: true, onDelta: ctx.onDelta, tools });
  return { kind: 'answer', outputs: [], answer: withSources(result.text, result.sources), result };
}

let webSearchOverride = null;
/** Tests switch web search on or off; production follows AI_WEB_SEARCH. */
export function setWebSearch(value) {
  webSearchOverride = value;
}
const webSearchOn = () => (webSearchOverride ?? env.AI_WEB_SEARCH) === 'on';

/** Web pages the answer relied on, listed under it unless the text already links them. */
export function withSources(answer, sources = []) {
  const text = stripTracking(answer);
  const missing = sources.filter((s) => !text.includes(s.url));
  if (!missing.length) return text;
  const clean = (t) => t.replace(/[[\]]/g, '').slice(0, 120);
  return `${text}\n\n**Sources**\n${missing.map((s) => `- [${clean(s.title)}](${s.url})`).join('\n')}`;
}

const FILE_NAMES = { docx: 'Word document', xlsx: 'Excel spreadsheet', pptx: 'PowerPoint presentation', pdf: 'PDF' };

/**
 * A real Word / Excel / PowerPoint / PDF file made in a Code Interpreter container (like ChatGPT).
 * If no usable file comes back, a Word request falls back to the built-in converter; other types fail honestly.
 */
async function runFileAnswer(ctx, model) {
  const { ro, task, job, client, history, workspace } = ctx;
  const files = await fetchAttachmentContent(ctx.attachments);
  const pictures = await fetchImageInputs(ctx.vision);
  const { instructions, input } = buildAnswerRequest({
    client, job, task, workspace, prompt: ro.prompt, history, references: files.references,
    imageLabels: pictures.map((p) => p.label || p.name), memories: ctx.memories, files, documentPictures: ctx.documentPictures, fileType: ro.exportAs,
  });
  const content = [{ type: 'input_text', text: input }];
  for (const p of pictures) {
    const jpg = await sharp(p.buffer).rotate().resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    content.push({ type: 'input_image', image_url: `data:image/jpeg;base64,${jpg.toString('base64')}`, detail: 'auto' });
  }
  for (const d of files.pdfs) content.push({ type: 'input_file', filename: d.name, file_data: `data:application/pdf;base64,${d.buffer.toString('base64')}` });

  // Pictures of this chat (numbered as the chat shows them) and the client's logo, as real files in the container.
  const images = [];
  for (const e of ctx.documentImages.slice(-12)) {
    try {
      images.push({ label: e.label, name: e.name || `${e.label}.png`, mimeType: e.mimeType || 'image/png', buffer: await getObject(e.objectPath || e.previewPath) });
    } catch (err) {
      logger.warn({ code: err?.code, key: e.key }, 'picture for the file could not be loaded');
    }
  }
  if (ctx.clientLogo) images.push({ label: 'Client logo', name: 'logo.png', mimeType: 'image/png', buffer: await sharp(ctx.clientLogo).png().toBuffer() });
  // Documents attached to this request (already checked to belong to this client): the originals, so they can be converted or updated.
  const inputFiles = [];
  for (const f of ctx.attachments) {
    if (f.file_category === 'image' || !f.object_path) continue;
    inputFiles.push({ name: f.file_name, mimeType: f.mime_type, buffer: await getObject(f.object_path) });
  }

  let made;
  try {
    made = await makeFiles({ model, instructions, content, images, files: inputFiles, runId: ctx.runId });
  } catch (err) {
    if (ro.exportAs !== 'docx' || err?.code === 'AI_NOT_CONFIGURED') throw err;
    logger.warn({ runId: ctx.runId, reason: err?.message, status: err?.status }, 'file tool failed; using the built-in Word converter');
    return runAnswer({ ...ctx, onDelta: undefined }, model);
  }
  if (!made.files.length) {
    logger.warn({ runId: ctx.runId, skipped: made.skipped }, 'file tool returned no usable file');
    if (ro.exportAs === 'docx') return runAnswer({ ...ctx, onDelta: undefined }, model);
    throw new AppError('AI_NO_FILE', `The ${FILE_NAMES[ro.exportAs] || 'file'} could not be made this time. Please try again.`, 502);
  }
  const answer = made.text || `Here is your ${FILE_NAMES[ro.exportAs] || 'file'}.`;
  return { kind: 'answer', outputs: [], answer, documents: made.files, result: { text: answer, usage: made.usage, providerRequestId: made.providerRequestId } };
}

function versionText(v) {
  if (!v) return '';
  if (Array.isArray(v.sections) && v.sections.length) return v.sections.map((s) => `${s.label}: ${s.text}`).join('\n');
  return v.content || '';
}

async function runImage(ctx, model) {
  const { ro, task, job, client, instruction, preset, target, logo } = ctx;
  const options = ro.options || {};
  const width = Number(options.width);
  const height = Number(options.height);
  const isEdit = ro.mode === 'image_edit';
  let { references, images } = await fetchAttachmentContent(ctx.attachments, { includeImages: true }); // eslint-disable-line prefer-const

  let refImages = images;
  if (isEdit) {
    if (!target?.version_object_path) throw new AppError('NOT_FOUND', 'The image to edit could not be found.', 404);
    // The image being edited first, then any attached reference images (max 16 inputs).
    refImages = [{ buffer: await getObject(target.version_object_path), mimeType: 'image/png', name: 'current.png' }, ...images].slice(0, 16);
  }
  // Pictures picked by the assistant: an uploaded photo to edit (role 'source') and references.
  const inputs = await fetchImageInputs(ctx.imageInputs);
  const photoSource = ro.mode === 'photo_edit' ? inputs.find((i) => i.role === 'source') : null;
  if (ro.mode === 'photo_edit' && !photoSource) throw new AppError('NOT_FOUND', 'The photo to edit could not be found.', 404);
  // Files attached with this message that are already inputs (e.g. the photo being edited) are not sent twice.
  images = images.filter((img) => !inputs.some((x) => x.fileId === img.id));
  const inputRefs = inputs.filter((i) => i !== photoSource).map((i) => ({ buffer: i.buffer, mimeType: i.mimeType, name: i.name }));
  if (photoSource) refImages = [{ buffer: photoSource.buffer, mimeType: photoSource.mimeType, name: photoSource.name }, ...inputRefs, ...images].slice(0, 16);
  else if (isEdit) refImages = [...refImages, ...inputRefs].slice(0, 16);
  else refImages = [...inputRefs, ...images].slice(0, 16);

  // A faithful edit (assistant) uses its own prompt: what to change, what to keep — no preset layout.
  const faithful = !!ro.edit && (isEdit || !!photoSource);
  const prompt = faithful
    ? buildImageEditPrompt({ client, change: ro.edit.change || ro.prompt, preserve: ro.edit.preserve, scope: ro.edit.scope, useBrandStyle: ro.edit.useBrandStyle, width, height, references: refImages.length - 1 })
    : buildImagePrompt({ instruction, client, job, task, prompt: ro.prompt, preset, width, height, references, edit: isEdit || !!photoSource });
  const count = ro.targetOutputId || photoSource ? 1 : Math.min(4, Math.max(1, Number(options.count) || 1));
  const quality = options.quality || instruction.modelConfiguration?.quality || (faithful ? 'high' : 'medium');
  const gen = await requestImages({ model, prompt, count, width, height, quality, references: refImages, faithful: faithful || isEdit || !!photoSource });

  const sourceBuffer = isEdit || photoSource ? refImages[0].buffer : null;
  const outputs = [];
  for (let i = 0; i < gen.buffers.length; i += 1) {
    // Edits never crop or stretch the subject: same shape → uniform resize, otherwise the canvas is extended.
    const strategy = sourceBuffer ? editStrategy(gen.size.width, gen.size.height, width, height) : preset?.resize_strategy || 'cover';
    const processed = await processGeneratedImage(gen.buffers[i], {
      width,
      height,
      strategy,
      background: client.background_colour,
      logo,
      logoPlacement: preset?.logo_placement_instructions || '',
      model,
      presetId: preset?.id || options.presetId || null,
      prompt: ro.prompt,
      size: gen.size,
    });
    if (sourceBuffer) {
      // Honest change check against the picture that was edited (coarse: global similarity + changed area).
      const check = await changeCheck(await toPng(sourceBuffer).then((x) => x.buffer), processed.finalImage.buffer);
      processed.imageMeta = {
        ...processed.imageMeta,
        changeCheck: check,
        inputFidelity: gen.inputFidelity,
        editedFrom: ro.edit?.sourceLabel || null,
        sourceFileId: photoSource?.fileId || null,
        sourceVersionId: isEdit ? target?.version_id || null : null,
        editScope: ro.edit?.scope || null,
      };
    }
    const baseTitle = target?.title || (photoSource ? imageTitle(ro.edit?.title || ro.edit?.change || ro.prompt) : imageTitle(ro.prompt));
    outputs.push({ ...processed, title: gen.buffers.length > 1 ? `${baseTitle} (${String.fromCharCode(65 + i)})` : baseTitle });
  }
  return { kind: 'image', outputs, result: { model, providerRequestId: gen.providerRequestId, usage: gen.usage, size: gen.size } };
}

function imageTitle(prompt = '') {
  const quoted = String(prompt).match(/[“"]([^”"]{2,60})[”"]/);
  const base = quoted ? quoted[1] : String(prompt).replace(/\s+/g, ' ').trim().split(' ').slice(0, 7).join(' ');
  return (base || 'Generated image').slice(0, 60);
}

// ── Phase 3: persistence ───────────────────────────────────────────────────────

function replyFor(ctx, gen, outputIds) {
  const { ro, tool, client } = ctx;
  const options = ro.options || {};
  if (ro.mode === 'revise') return `Revised “${gen.outputs[0].title}” — saved as a new draft version.`;
  if (ro.mode === 'regenerate') return `Regenerated “${gen.outputs[0].title}” as a new draft version.`;
  if (ro.mode === 'image_edit' || ro.mode === 'photo_edit') {
    const o = gen.outputs[0];
    const what = ro.mode === 'image_edit' ? `Edited ${ro.edit?.sourceLabel || `“${o.title}”`} — saved as a new draft version` : `Edited ${ro.edit?.sourceLabel || 'your photo'} — saved as a new picture (your photo is unchanged)`;
    return `${what} at ${o.imageMeta.actualWidth} × ${o.imageMeta.actualHeight}px.${changeNote(o.imageMeta.changeCheck, ro.edit?.scope, ro.edit?.change)}`;
  }
  if (tool === 'image') {
    const n = outputIds.length;
    return `Created ${n} image${n > 1 ? 's' : ''} at ${options.width} × ${options.height}px for ${client.name}${ctx.preset ? ` using the “${ctx.preset.name}” preset` : ''}.`;
  }
  if (tool === 'advertising') return `Generated ${gen.outputs[0].sections.length} copy sections${options.platform ? ` for ${options.platform}` : ''}. Each section can be copied or edited on its own.`;
  if (tool === 'vehicle') {
    const m = gen.outputs[0].missing.length;
    return m
      ? `Listing generated from the supplied details only. ${m} item${m > 1 ? 's were' : ' was'} not supplied and ${m > 1 ? 'have' : 'has'} been left out — see “Missing information”.`
      : 'Listing generated from the supplied details.';
  }
  const label = WRITING_FORMAT_LABELS[options.format]?.toLowerCase() || 'draft';
  const noun = label === 'other text' ? 'draft' : label;
  return `Here is ${/^(e|sms|a|o|i|u)/i.test(noun) ? 'an' : 'a'} ${noun} in ${client.name}’s voice.`;
}

/** One honest sentence about how much of the picture changed (the check is coarse). */
function changeNote(check, scope, change = '') {
  if (!check) return '';
  const kept = Math.round((1 - check.changedArea) * 100);
  // Replacing a background or the whole scene legitimately changes most of the picture.
  const bigByNature = /background|backdrop|scene|sky|setting|surroundings/i.test(change);
  if (bigByNature) return ` Change check: about ${100 - kept}% of the picture changed (expected when the background changes). Please check the main subject before use.`;
  if (scope === 'local' && check.changedArea > 0.45) {
    return ` Change check: about ${100 - kept}% of the picture changed — more than a small edit should. The AI may have altered other details; compare it with the original before using it.`;
  }
  return ` Change check: about ${kept}% of the picture is unchanged. AI edits can still alter small details, so please check it before use.`;
}

async function persist(tx, run, ctx, gen, model, startedAt) {
  const { ro, tool, task, client, instruction } = ctx;
  const userId = run.created_by;
  if (gen.kind === 'answer') return persistAnswer(tx, run, ctx, gen, model, startedAt);
  const outputIds = [];
  const versionIds = [];

  if (ro.targetOutputId) {
    const o = gen.outputs[0];
    const note = ro.note || (ro.mode === 'revise' ? 'AI revision' : ro.mode === 'image_edit' ? 'AI edit of the previous version' : 'Regenerated');
    if (gen.kind === 'image') {
      const r = await outputService.addImageRevision(tx, { userId, outputId: ro.targetOutputId, finalImage: o.finalImage, originalImage: o.originalImage, imageMeta: o.imageMeta, note });
      versionIds.push(r.versionId);
    } else {
      const r = await outputService.addTextRevision(tx, {
        userId,
        outputId: ro.targetOutputId,
        content: o.content,
        sections: o.sections || null,
        missing: o.missing || null,
        note,
        sourceVersionId: ctx.target?.version_id || null,
      });
      versionIds.push(r.versionId);
    }
    outputIds.push(ro.targetOutputId);
  } else {
    for (const o of gen.outputs) {
      if (gen.kind === 'image') {
        const r = await outputService.createImageOutput(tx, {
          userId,
          task,
          conversationId: run.conversation_id,
          title: o.title,
          finalImage: o.finalImage,
          originalImage: o.originalImage,
          imageMeta: o.imageMeta,
          note: 'Initial generation',
        });
        outputIds.push(r.outputId);
        versionIds.push(r.versionId);
      } else {
        const r = await outputService.createTextOutput(tx, {
          userId,
          task,
          conversationId: run.conversation_id,
          tool,
          outputType: o.outputType,
          title: o.title,
          content: o.content,
          sections: o.sections || null,
          missing: o.missing || null,
          note: 'Initial generation',
        });
        outputIds.push(r.outputId);
        versionIds.push(r.versionId);
      }
    }
  }

  const requestMeta = {
    simulated: false,
    tool,
    model,
    requestId: run.id,
    providerRequestId: gen.result.providerRequestId || null,
    instructionVersion: instruction.version,
    presetId: ctx.preset?.id || null,
    format: tool === 'writing' ? ro.options?.format || null : null,
  };
  const message = await insertMessage(tx, {
    conversationId: run.conversation_id,
    role: 'assistant',
    content: replyFor(ctx, gen, outputIds),
    messageType: 'response',
    metadata: { tool, outputIds, versionIds, requestMeta, generationId: run.id },
    userId: null,
  });
  const succeeded = await runsRepo.markSucceeded(tx, run.id, {
    outputMessageId: message.id,
    model,
    outputMetadata: {
      model,
      mode: ro.mode,
      outputIds,
      usage: gen.result.usage || null,
      providerRequestId: gen.result.providerRequestId || null,
      generationSize: gen.result.size?.sizeParam || null,
      durationMs: Date.now() - startedAt,
    },
  });
  // The run was reconciled as interrupted meanwhile (e.g. by another instance):
  // roll everything back so a retry cannot produce duplicate outputs.
  if (!succeeded) throw new AppError('RUN_SUPERSEDED', 'This AI request was interrupted before it finished.', 409);
  await runsRepo.touchConversation(tx, run.conversation_id, { toolType: run.tool_type, userId });
  if (!ro.targetOutputId && gen.outputs[0]?.title) {
    await runsRepo.titleConversationFromFirstOutput(tx, run.conversation_id, gen.outputs[0].title.replace(/ — (email|SMS|WhatsApp)$/i, ''), outputIds);
  }
  await runsRepo.markTaskInProgress(tx, task.id, userId);
  const title = gen.outputs[0]?.title || 'output';
  await logActivity(tx, {
    userId,
    type: ACTIVITY.AI_REQUEST,
    resourceType: 'task',
    resourceId: task.id,
    clientId: task.client_id,
    jobId: task.job_id,
    taskId: task.id,
    description: `${TOOL_NAMES[tool] || 'AI'} ${ro.targetOutputId ? 'revision' : 'request'} for ${client.name}: ${title}`.slice(0, 500),
    metadata: { generationId: run.id, model, outputIds, mode: ro.mode, usage: gen.result.usage || null },
  });
}

async function recordFailure(runId, userId, err) {
  const safe = safeError(err);
  logger.warn({ runId, code: safe.code, providerStatus: err?.status ?? null }, 'generation run failed');
  try {
    await getDatabase().withUser(userId, async (tx) => {
      const run = await runsRepo.getRun(tx, runId);
      if (!run || !['queued', 'running'].includes(run.status)) return; // already succeeded or reconciled
      const tool = DB_TO_TOOL[run.tool_type];
      const message = await insertMessage(tx, {
        conversationId: run.conversation_id,
        role: 'assistant',
        content: `The AI request failed: ${safe.message} ${RETRY_HINT}`,
        messageType: 'error',
        metadata: { tool, outputIds: [], generationId: run.id, errorCode: safe.code, requestMeta: { tool, model: run.model, requestId: run.id } },
        userId: null,
      });
      await runsRepo.markFailed(tx, runId, { errorCode: safe.code, errorMessage: safe.message, outputMessageId: message.id });
    });
  } catch (e) {
    logger.error({ runId, code: e?.code }, 'could not record generation failure');
  }
}

/** Executes a queued run as its creator. Never throws. */
export async function executeRun(runId, userId) {
  const db = getDatabase();
  const startedAt = Date.now();
  let run;
  let ctx;
  try {
    ({ run, ctx } = await db.withUser(userId, async (tx) => {
      const r = await runsRepo.markRunning(tx, runId);
      if (!r) return { run: null, ctx: null };
      return { run: r, ctx: await loadRunContext(tx, r) };
    }));
    if (!run) return;

    const model = run.model;
    // Text answers and drafts are streamed to the chat while they are written (GET /ai/generations/:id/stream).
    if (ctx.tool !== 'image') {
      startStream(runId);
      ctx.onDelta = (d) => pushText(runId, d);
    }
    const gen = ctx.tool === 'image' ? await runImage(ctx, model) : ctx.ro.mode === 'answer' ? await (ctx.makesFile ? runFileAnswer(ctx, model) : runAnswer(ctx, model)) : await runText(ctx, model);
    // Storage objects uploaded during persistence are removed if the transaction fails.
    const uploaded = [];
    try {
      await db.withUser(userId, (tx) => persist(Object.assign(tx, { uploadedObjects: uploaded }), run, ctx, gen, model, startedAt));
    } catch (err) {
      if (uploaded.length) await removeObjects(uploaded).catch(() => {});
      throw err;
    }
    endStream(runId, 'succeeded');
    logger.info({ runId, tool: ctx.tool, outputs: gen.outputs.length, ms: Date.now() - startedAt }, 'generation run succeeded');
    // Long chats: fold the part that left the memory window into the chat summary (background, never fails the run).
    setImmediate(() => maybeSummarise(run.conversation_id, userId));
  } catch (err) {
    await recordFailure(runId, userId, err);
    endStream(runId, 'failed');
  }
}

/** A direct answer: an assistant message with the text (no saved draft). */
async function persistAnswer(tx, run, ctx, gen, model, startedAt) {
  const { tool, task, client } = ctx;
  // Real files (Code Interpreter) are stored like uploads and listed on the message; otherwise a file request
  // is the built-in Word export of the answer text.
  const documents = [];
  for (const file of gen.documents || []) {
    documents.push(await outputService.storeGeneratedFile(tx, { userId: run.created_by, task, conversationId: run.conversation_id, file }));
  }
  const exportAs = documents.length ? ctx.ro.exportAs : ctx.ro.exportAs ? 'docx' : null;
  const message = await insertMessage(tx, {
    conversationId: run.conversation_id,
    role: 'assistant',
    content: gen.answer,
    messageType: 'response',
    metadata: { tool, outputIds: [], generationId: run.id, intent: 'answer', ...(exportAs ? { exportAs } : {}), ...(documents.length ? { documents } : {}), requestMeta: { tool: 'assistant', model, requestId: run.id, simulated: false } },
    userId: null,
  });
  const ok = await runsRepo.markSucceeded(tx, run.id, {
    outputMessageId: message.id,
    model,
    outputMetadata: { model, mode: 'answer', outputIds: [], usage: gen.result.usage || null, providerRequestId: gen.result.providerRequestId || null, durationMs: Date.now() - startedAt },
  });
  if (!ok) throw new AppError('RUN_SUPERSEDED', 'This AI request was interrupted before it finished.', 409);
  await runsRepo.touchConversation(tx, run.conversation_id, { toolType: run.tool_type, userId: run.created_by });
  await logActivity(tx, {
    userId: run.created_by,
    type: ACTIVITY.AI_REQUEST,
    resourceType: 'task',
    resourceId: task.id,
    clientId: task.client_id,
    jobId: task.job_id,
    taskId: task.id,
    description: `Chat answer for ${client.name}`.slice(0, 500),
    metadata: { generationId: run.id, model, mode: 'answer', usage: gen.result.usage || null },
  });
}
