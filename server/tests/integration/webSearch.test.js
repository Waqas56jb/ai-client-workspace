import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { authHeader, createTestContext, USERS } from '../helpers/testApp.js';
import { aiLimiter } from '../../src/middleware/rateLimiter.js';
import { waitForIdle } from '../../src/jobs/generationQueue.js';
import { setWebSearch, withSources } from '../../src/services/ai/execution.service.js';
import { ROUTER_INSTRUCTIONS } from '../../src/services/ai/router.service.js';
import { ASSISTANT_INSTRUCTIONS } from '../../src/services/ai/prompt.builder.js';
import { webSources } from '../../src/services/ai/text.service.js';

/** Client report (Dec 2026): "it still can't browse the internet" — chat answers now search the web like ChatGPT. */

const clientId = 'a7400000-0000-4000-8000-000000000001';
const A = authHeader(USERS.amelia);
const blank = { summary: '', writing_format: 'unknown', source_image: null, reference_images: [], look_at_images: [], use_files: [], change: '', preserve: [], edit_scope: 'local', use_brand_style: false, width: null, height: null, question: null, limitation: null, remember: [], forget: [], deliver_as: 'chat' };
const calls = [];
const openai = {
  responses: {
    create: async (params) => {
      if (params.text?.format?.name === 'route') return { id: 'r', status: 'completed', output_text: JSON.stringify({ ...blank, action: 'answer' }), usage: {} };
      calls.push(params);
      const text = 'The listing says Command Grey; Ford lists it as **Command Grey** (paint code YZ).';
      return {
        id: 't',
        status: 'completed',
        output_text: text,
        output: [
          { type: 'web_search_call', status: 'completed' },
          { type: 'message', content: [{ type: 'output_text', text, annotations: [
            { type: 'url_citation', url: 'https://www.ford.com.au/ranger/colours/?utm_source=openai', title: 'Ranger colours | Ford Australia' },
            { type: 'url_citation', url: 'https://www.sunburyford.com.au/cars/used-command-grey-2026-ford-ranger-s7xk', title: 'Used 2026 Ford Ranger' },
            { type: 'url_citation', url: 'javascript:alert(1)', title: 'bad' },
          ] }] },
        ],
        usage: {},
      };
    },
  },
  images: { generate: async () => ({ data: [] }), edit: async () => ({ data: [] }) },
};

let app;
let taskId;
beforeAll(async () => {
  let db;
  ({ app, db } = await createTestContext({ openai }));
  await db.query(`insert into public.ai_workspace_clients (id, name, slug, status) values ($1, 'Sunbury Ford', 'sunbury-ford', 'active')`, [clientId]);
  taskId = (await request(app).post('/api/v1/assistant/session').set(A).send({ clientId })).body.data.taskId;
});
afterAll(() => setWebSearch(null));
beforeEach(() => aiLimiter.resetKey(`user:${USERS.amelia.id}`));
afterEach(() => waitForIdle());

async function ask(prompt) {
  const res = await request(app).post('/api/v1/ai/assistant/message').set(A).send({ taskId, prompt });
  for (let i = 0; i < 400; i += 1) {
    const r = await request(app).get(`/api/v1/ai/generations/${res.body.data.generationId}`).set(A);
    if (['succeeded', 'failed'].includes(r.body.data.status)) return r.body.data;
    await new Promise((ok) => setTimeout(ok, 20));
  }
  throw new Error('generation did not finish');
}

describe('web search in chat answers', () => {
  it('a look-up question gets the web_search tool and the answer lists its sources (safe links only)', async () => {
    setWebSearch('on');
    const done = await ask('Can you please look up the Internet and tell me the correct manufacturer colour name for this grey 2026 Ford Ranger: https://www.sunburyford.com.au/cars/used-command-grey-2026-ford-ranger-s7xk');
    expect(done.status).toBe('succeeded');
    expect(calls.at(-1).tools).toEqual([{ type: 'web_search' }]);
    const text = done.assistantMessage.content;
    expect(text).toContain('**Sources**');
    expect(text).toContain('- [Ranger colours | Ford Australia](https://www.ford.com.au/ranger/colours/)');
    expect(text).toContain('(https://www.sunburyford.com.au/cars/used-command-grey-2026-ford-ranger-s7xk)');
    expect(text).not.toContain('javascript:');
    expect(text).not.toContain('utm_source');
  });

  it('switched off (AI_WEB_SEARCH=off), no tool is sent', async () => {
    setWebSearch('off');
    await ask('Is the 2024 Ford Everest five-star ANCAP?');
    expect(calls.at(-1).tools).toBeUndefined();
  });

  it('the assistant and the router no longer say browsing is impossible', () => {
    expect(ASSISTANT_INSTRUCTIONS).toMatch(/CAN search the web and open web pages/);
    expect(ASSISTANT_INSTRUCTIONS).toMatch(/Never say you cannot browse the internet/);
    expect(ASSISTANT_INSTRUCTIONS).not.toMatch(/CANNOT:[^\n]*browse/);
    expect(ROUTER_INSTRUCTIONS).toMatch(/look up or check online[^\n]*the answer step searches the web/);
    expect(ROUTER_INSTRUCTIONS).not.toMatch(/unsupported:[^\n]*browse the internet or use live data/);
  });

  it('sources already linked in the text are not repeated', () => {
    expect(withSources('See [Ford](https://ford.com.au).', [{ url: 'https://ford.com.au', title: 'Ford' }])).toBe('See [Ford](https://ford.com.au).');
    expect(webSources({ output: [] })).toEqual([]);
    // Inline citations carry "?utm_source=openai": removed, so the same page is not listed twice.
    const inline = 'Code 5ZTA ([axalta.com](https://axalta.com/guide.pdf?utm_source=openai#page=2)).';
    expect(withSources(inline, [{ url: 'https://axalta.com/guide.pdf#page=2', title: 'Axalta' }])).toBe('Code 5ZTA ([axalta.com](https://axalta.com/guide.pdf#page=2)).');
  });
});
