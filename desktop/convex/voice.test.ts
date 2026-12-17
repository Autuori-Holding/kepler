// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { defineSchema } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { integrationTables } from './integrationsSchema';
import { GEMINI_MODEL, SCRIBE_MODEL } from './providers/speech';
import { MAX_AUDIO_BYTES } from './voice';
import base from './schema';
import { isSealed, openToken } from './tokens';

const schema = defineSchema({ ...base.tables, ...integrationTables });
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-10-23T18:00:00Z');

type Sent = { url: string; headers: Headers; body: BodyInit | null | undefined };
/** ElevenLabs and Gemini, mocked: each answers with the status and JSON set here. */
let elevenlabs: { status: number; body: unknown } = { status: 200, body: { text: ' move the launch to Friday ' } };
let user: { status: number; body: unknown } = { status: 200, body: { user_id: 'u1' } };
let geminiReply: { status: number; body: unknown } = { status: 200, body: { candidates: [{ content: { parts: [{ text: 'move the launch to Friday\n' }] }, finishReason: 'STOP' }] } };
let sent: Sent[] = [];

const json = (r: { status: number; body: unknown }) => new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.stubEnv('GEMINI_API_KEY', '');
  elevenlabs = { status: 200, body: { text: ' move the launch to Friday ' } };
  user = { status: 200, body: { user_id: 'u1' } };
  geminiReply = { status: 200, body: { candidates: [{ content: { parts: [{ text: 'move the launch to Friday\n' }] }, finishReason: 'STOP' }] } };
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    sent.push({ url, headers: new Headers(init?.headers), body: init?.body });
    if (url === 'https://api.elevenlabs.io/v1/user') return json(user);
    if (url === 'https://api.elevenlabs.io/v1/speech-to-text') return json(elevenlabs);
    if (url === `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`) return json(geminiReply);
    return new Response('unmocked', { status: 404 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const clip = (bytes: number[]) => new Uint8Array(bytes).buffer;
const say = (t: ReturnType<typeof convexTest>, mimeType = 'audio/mp4') => t.action(api.voice.transcribe, { audio: clip([0, 1, 2, 250, 255]), mimeType });
const connect = async (t: ReturnType<typeof convexTest>) => {
  await t.action(api.voice.connectElevenLabs, { apiKey: '  sk_fictional_key  ' });
  sent = [];
};

describe('voice without a speech key', () => {
  it('is not set up, and says so to the mic without calling anything', async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.voice.status, {})).toEqual({ via: null, elevenlabs: null, fallback: null });
    expect(await say(t)).toEqual({ ok: false, code: 'not_set_up' });
    expect(sent).toEqual([]);
  });
});

describe('ElevenLabs', () => {
  it('checks a key with ElevenLabs, then stores it sealed, never handing it back', async () => {
    const t = convexTest(schema, modules);
    await t.action(api.voice.connectElevenLabs, { apiKey: '  sk_fictional_key  ' });
    expect(sent.map((s) => [s.url, s.headers.get('xi-api-key')])).toEqual([['https://api.elevenlabs.io/v1/user', 'sk_fictional_key']]);
    const rows = await t.run((ctx) => ctx.db.query('voiceKeys').collect());
    expect(rows).toHaveLength(1);
    expect(isSealed(rows[0]!.apiKey)).toBe(true);
    expect(await openToken(rows[0]!.apiKey, { table: 'voiceKeys', field: 'apiKey', id: rows[0]!._id })).toBe('sk_fictional_key');
    expect(await t.query(internal.tokens.plainCount, {})).toBe(0);
    const status = await t.query(api.voice.status, {});
    expect(status).toEqual({ via: 'elevenlabs', elevenlabs: { connectedAt: NOW }, fallback: null });
    expect(JSON.stringify(status)).not.toContain('sk_');
  });

  it('refuses a wrong key and saves nothing, but takes a key limited to speech to text', async () => {
    const t = convexTest(schema, modules);
    await expect(t.action(api.voice.connectElevenLabs, { apiKey: ' ' })).rejects.toThrow(/Paste your ElevenLabs API key/);
    user = { status: 401, body: { detail: { status: 'invalid_api_key', message: 'Invalid API key' } } };
    await expect(t.action(api.voice.connectElevenLabs, { apiKey: 'sk_wrong' })).rejects.toThrow(/ElevenLabs refused that key/);
    expect(await t.run((ctx) => ctx.db.query('voiceKeys').collect())).toEqual([]);
    user = { status: 401, body: { detail: { status: 'missing_permissions', message: 'The API key you used is missing the permission user_read to execute this operation.' } } };
    await t.action(api.voice.connectElevenLabs, { apiKey: 'sk_speech_only' });
    expect(await t.run((ctx) => ctx.db.query('voiceKeys').collect())).toHaveLength(1);
  });

  it('replaces the earlier key, and disconnecting deletes it', async () => {
    const t = convexTest(schema, modules);
    await connect(t);
    await t.action(api.voice.connectElevenLabs, { apiKey: 'sk_second_key' });
    const rows = await t.run((ctx) => ctx.db.query('voiceKeys').collect());
    expect(rows).toHaveLength(1);
    expect(await openToken(rows[0]!.apiKey, { table: 'voiceKeys', field: 'apiKey', id: rows[0]!._id })).toBe('sk_second_key');
    await t.mutation(api.voice.disconnectElevenLabs, {});
    expect(await t.run((ctx) => ctx.db.query('voiceKeys').collect())).toEqual([]);
    expect((await t.query(api.voice.status, {})).via).toBeNull();
  });

  it('transcribes each clip with Scribe on the key, storing nothing', async () => {
    const t = convexTest(schema, modules);
    await connect(t);
    expect(await say(t, 'audio/webm')).toEqual({ ok: true, text: 'move the launch to Friday' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect(sent[0]!.headers.get('xi-api-key')).toBe('sk_fictional_key');
    const form = sent[0]!.body as FormData;
    expect(form.get('model_id')).toBe(SCRIBE_MODEL);
    expect(form.get('tag_audio_events')).toBe('false');
    const file = form.get('file') as File;
    expect(file.type).toBe('audio/webm');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([0, 1, 2, 250, 255]));
    expect(await t.run(async (ctx) => (await ctx.db.system.query('_storage').collect()).length)).toBe(0);
  });

  it('maps what Scribe answers to the composer’s errors', async () => {
    const t = convexTest(schema, modules);
    await connect(t);
    const cases: [{ status: number; body: unknown }, unknown][] = [
      [{ status: 200, body: { text: '   ' } }, { ok: false, code: 'empty_transcript' }],
      [{ status: 401, body: { detail: { status: 'invalid_api_key', message: 'Invalid API key' } } }, { ok: false, code: 'unavailable' }],
      [{ status: 429, body: { detail: { status: 'too_many_concurrent_requests', message: 'Too many requests' } } }, { ok: false, code: 'rate_limited' }],
      [{ status: 400, body: { detail: { status: 'invalid_file', message: 'Unsupported file' } } }, { ok: false, code: 'transcribe_failed' }],
      [{ status: 503, body: 'down' }, { ok: false, code: 'transcribe_failed' }],
      [{ status: 200, body: { words: [] } }, { ok: false, code: 'transcribe_failed' }],
    ];
    for (const [reply, want] of cases) {
      elevenlabs = reply;
      expect(await say(t)).toEqual(want);
    }
  });

  it('is used before Gemini when both are set', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'gm-fictional');
    const t = convexTest(schema, modules);
    await connect(t);
    expect(await t.query(api.voice.status, {})).toMatchObject({ via: 'elevenlabs', fallback: 'Gemini Flash' });
    await say(t);
    expect(sent.map((s) => s.url)).toEqual(['https://api.elevenlabs.io/v1/speech-to-text']);
  });
});

describe('Gemini Flash on GEMINI_API_KEY', () => {
  it('is the fallback without an ElevenLabs key, sent inline with the deployment’s key', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'gm-fictional');
    const t = convexTest(schema, modules);
    expect(await t.query(api.voice.status, {})).toEqual({ via: 'fallback', elevenlabs: null, fallback: 'Gemini Flash' });
    expect(await say(t, 'audio/mp4;codecs=mp4a.40.2')).toEqual({ ok: true, text: 'move the launch to Friday' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers.get('x-goog-api-key')).toBe('gm-fictional');
    const body = JSON.parse(String(sent[0]!.body));
    expect(body.contents[0].parts[1]).toEqual({ inline_data: { mime_type: 'audio/mp4', data: 'AAEC+v8=' } });
  });

  it('marks a transcript the output cap cut, and maps refusals', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'gm-fictional');
    const t = convexTest(schema, modules);
    geminiReply = { status: 200, body: { candidates: [{ content: { parts: [{ text: 'move the launch to' }] }, finishReason: 'MAX_TOKENS' }] } };
    expect(await say(t)).toEqual({ ok: true, text: 'move the launch to', truncated: true });
    geminiReply = { status: 200, body: { candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }] } };
    expect(await say(t)).toEqual({ ok: false, code: 'empty_transcript' });
    geminiReply = { status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } } };
    expect(await say(t)).toEqual({ ok: false, code: 'rate_limited' });
    geminiReply = { status: 403, body: { error: { status: 'PERMISSION_DENIED', message: 'API key not valid' } } };
    expect(await say(t)).toEqual({ ok: false, code: 'unavailable' });
    geminiReply = { status: 200, body: { candidates: [] } };
    expect(await say(t)).toEqual({ ok: false, code: 'transcribe_failed' });
  });
});

describe('voice.transcribe', () => {
  it('refuses an empty clip and one over what a call takes (~2.4 MB) before calling anything', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'gm-fictional');
    const t = convexTest(schema, modules);
    expect(await t.action(api.voice.transcribe, { audio: clip([]), mimeType: 'audio/wav' })).toEqual({ ok: false, code: 'empty_transcript' });
    expect(await t.action(api.voice.transcribe, { audio: new ArrayBuffer(MAX_AUDIO_BYTES + 1), mimeType: 'audio/wav' })).toEqual({ ok: false, code: 'too_long' });
    expect(sent).toEqual([]);
  });

  it('needs the owner’s sign-in, for transcribing and for the key', async () => {
    const t = convexTest(schema, modules);
    vi.stubEnv('KEPLER_DEV_OPEN', '');
    await expect(t.action(api.voice.transcribe, { audio: clip([1]), mimeType: 'audio/wav' })).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.action(api.voice.connectElevenLabs, { apiKey: 'sk_fictional_key' })).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.mutation(api.voice.disconnectElevenLabs, {})).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.query(api.voice.status, {})).rejects.toThrow(/^Sign in to Kepler/);
  });
});
