// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import schema from './schema';
import { canvasAgent } from './canvasAgent.fixture';
import { sealedBefore } from './sealed.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

// A plain chat's images and PDFs reach the model in each provider's own format: base64 image and document blocks for
// Anthropic, input_image and input_file data URLs for OpenAI's Responses API, image_url parts for an OpenAI-compatible
// server. A model that can't read them refuses them at send, and the house model (text only) never gets bytes.

const overlay = vi.hoisted(() => ({ messages: [] as unknown[] }));
vi.mock('@private/convex', () => ({ default: { model: { id: 'brain', name: 'Brain', model: 'house', generate: async (_token: string, messages: unknown[]) => (overlay.messages.push(messages), { text: 'From the brain.', claude: true, finish: 'stop', cost: null }) } } }));

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG64 = btoa(String.fromCharCode(...PNG));
const PDF = new TextEncoder().encode('%PDF-1.7 tiny');
const PDF64 = btoa(String.fromCharCode(...PDF));

type Call = { url: string; body: any };
let calls: Call[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  calls = [];
  overlay.messages = [];
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
  vi.stubEnv('KEPLER_ALLOW_PRIVATE_URLS', '1');
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    if (c.url === 'https://api.anthropic.com/v1/models?limit=100') return json({ data: [{ id: 'claude-sonnet-9' }] });
    if (c.url === 'https://api.anthropic.com/v1/messages') return json({ content: [{ type: 'text', text: 'A cat.' }], stop_reason: 'end_turn' });
    if (c.url === 'https://api.openai.com/v1/models') return json({ data: [{ id: 'gpt-5.2' }, { id: 'o3-mini' }] });
    if (c.url === 'https://api.openai.com/v1/responses') return json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'A cat.' }] }] });
    if (c.url === 'http://localhost:11434/v1/models') return json({ data: [{ id: 'llava' }] });
    if (c.url === 'http://localhost:11434/v1/chat/completions') return json({ choices: [{ message: { content: 'A cat.' }, finish_reason: 'stop' }] });
    return json({}, 404);
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  const openai = (await t.action(api.models.connect, { kind: 'openai', apiKey: 'sk-o', model: 'gpt-5.2' })) as string;
  const local = (await t.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llava' })) as string;
  const claude = (await t.action(api.models.connect, { kind: 'anthropic', apiKey: 'sk-ant', model: 'claude-sonnet-9' })) as string;
  calls = [];
  return { t, openai, local, claude };
}

const store = (t: ReturnType<typeof convexTest>, bytes: Uint8Array<ArrayBuffer>, type: string) => t.run((ctx) => ctx.storage.store(new Blob([bytes], { type })));

async function ask(t: ReturnType<typeof convexTest>, args: { text: string; chatId?: string; model?: { provider: string; model: string }; files?: { storageId: Id<'_storage'>; name: string }[] }) {
  vi.useFakeTimers();
  const sent = await t.mutation(api.plainChats.send, { today: '2026-11-27', timezone: 'America/New_York', ...args });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  return sent;
}

const asked = () => calls.filter((c) => !c.url.includes('/models'));

describe('plain chat attachments', () => {
  it('sends an image and a PDF to Anthropic as base64 blocks ahead of the text, and again on the next turn', async () => {
    const { t, claude } = await setup();
    const img = await store(t, PNG, 'image/png'), pdf = await store(t, PDF, 'application/pdf');
    const sent = await ask(t, { text: 'What is this?', model: { provider: claude, model: 'claude-sonnet-9' }, files: [{ storageId: img, name: 'cat.png' }, { storageId: pdf, name: 'brief.pdf' }] });
    const [call] = asked();
    expect(call!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(call!.body.messages).toEqual([{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG64 } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF64 } },
      { type: 'text', text: 'What is this?' },
    ] }]);
    const mine = (await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m.role === 'user')!;
    expect(mine.files).toEqual([{ name: 'cat.png', type: 'image/png', bytes: PNG.length, url: expect.any(String) }, { name: 'brief.pdf', type: 'application/pdf', bytes: PDF.length, url: expect.any(String) }]);

    calls = [];
    await ask(t, { text: 'And the colour?', chatId: sent.chatId });
    expect(asked()[0]!.body.messages.map((m: { role: string; content: unknown }) => [m.role, typeof m.content === 'string' ? m.content : (m.content as { type: string }[]).map((b) => b.type)])).toEqual([
      ['user', ['image', 'document', 'text']], ['assistant', 'A cat.'], ['user', 'And the colour?'],
    ]);

    await t.mutation(api.agent.deleteChat, { chatId: sent.chatId });
    expect(await t.run(async (ctx) => [await ctx.storage.get(img), await ctx.storage.get(pdf)])).toEqual([null, null]);
  });

  it('sends an image alone (no text) and a PDF to OpenAI as input_image and input_file data URLs', async () => {
    const { t, openai } = await setup();
    const img = await store(t, PNG, 'image/png'), pdf = await store(t, PDF, 'application/pdf');
    const sent = await ask(t, { text: '', model: { provider: openai, model: 'gpt-5.2' }, files: [{ storageId: img, name: 'cat.png' }, { storageId: pdf, name: 'brief.pdf' }] });
    const [call] = asked();
    expect(call!.url).toBe('https://api.openai.com/v1/responses');
    expect(call!.body.input).toEqual([{ role: 'user', content: [
      { type: 'input_image', image_url: `data:image/png;base64,${PNG64}` },
      { type: 'input_file', filename: 'brief.pdf', file_data: `data:application/pdf;base64,${PDF64}` },
    ] }]);
    expect((await t.query(api.plainChats.list, {}))[0]).toMatchObject({ _id: sent.chatId, title: 'cat.png' });
  });

  it('sends images to an OpenAI-compatible server as image_url parts, and refuses a PDF there before anything is sent', async () => {
    const { t, local } = await setup();
    const img = await store(t, PNG, 'image/png'), pdf = await store(t, PDF, 'application/pdf');
    await ask(t, { text: 'Look', model: { provider: local, model: 'llava' }, files: [{ storageId: img, name: 'cat.png' }] });
    expect(asked()[0]!.body.messages.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG64}` } }] });
    calls = [];
    await expect(ask(t, { text: 'Read', model: { provider: local, model: 'llava' }, files: [{ storageId: pdf, name: 'brief.pdf' }] })).rejects.toThrow('brief.pdf can’t go to this model: it reads PNG, JPEG, GIF and WebP images.');
    expect(asked()).toEqual([]);
  });

  it('refuses attachments on a model that reads text only, and on a type no model here reads', async () => {
    const { t, openai, claude } = await setup();
    const img = await store(t, PNG, 'image/png'), doc = await store(t, PDF, 'application/msword');
    await expect(ask(t, { text: 'Hi', model: { provider: openai, model: 'o3-mini' }, files: [{ storageId: img, name: 'cat.png' }] })).rejects.toThrow('cat.png can’t go to this model: it reads text only.');
    await expect(ask(t, { text: 'Hi', model: { provider: claude, model: 'claude-sonnet-9' }, files: [{ storageId: doc, name: 'notes.doc' }] })).rejects.toThrow('notes.doc can’t go to this model');
    expect(await t.query(api.plainChats.list, {})).toEqual([]);
  });

  it('never sends bytes to the house model: it refuses new files, and names earlier ones in the text when a chat falls back to it', async () => {
    const { t, claude, openai, local } = await setup();
    const accessToken = await sealedBefore('agent-token');
    await t.run((ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken, createdAt: 1 }));
    const img = await store(t, PNG, 'image/png');
    await expect(ask(t, { text: 'Hi', model: { provider: 'brain', model: 'house' }, files: [{ storageId: img, name: 'cat.png' }] })).rejects.toThrow('cat.png can’t go to this model: it reads text only.');

    const sent = await ask(t, { text: 'What is this?', model: { provider: claude, model: 'claude-sonnet-9' }, files: [{ storageId: img, name: 'cat.png' }] });
    for (const id of [claude, openai, local]) await t.mutation(api.models.remove, { id: id as Id<'modelProviders'> });
    await ask(t, { text: 'Still there?', chatId: sent.chatId });
    expect(overlay.messages).toHaveLength(1);
    const turns = overlay.messages[0] as { role: string; content: string; files?: unknown }[];
    expect(turns.every((m) => !('files' in m))).toBe(true);
    expect(turns[1]).toEqual({ role: 'user', content: 'What is this?\n\n(Attached cat.png, which this model can’t read.)' });
  });
});
