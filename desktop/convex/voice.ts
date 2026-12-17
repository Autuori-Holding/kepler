// Voice input for Kepler's composers. The app records a segment, this action holds it in memory just long enough to hand
// it to a speech-to-text service, and answers the text. The audio is never written anywhere. The service is ElevenLabs
// Scribe on the key connected in Settings › Integrations, else the overlay's transcriber (convex/overlay.ts) when the
// deployment has one that can answer, else Gemini Flash on the deployment's GEMINI_API_KEY. With none, voice isn't set up.
import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { internalMutation, internalQuery, type QueryCtx } from './_generated/server';
import { userAction, userMutation, userQuery } from './lib';
import { convexOverlay } from './overlay';
import { ProviderError, rateLimited } from './providers/shared';
import { checkElevenLabsKey, gemini, scribe, type Heard } from './providers/speech';
import { bindRow, openToken, sealInput } from './tokens';
import type { VoiceCode } from '../src/shared/voice';

declare const process: { env: Record<string, string | undefined> };

/** The most audio one call takes: the apps close a segment well before this (src/shared/voice.ts SEGMENT_BYTES). */
export const MAX_AUDIO_BYTES = 2_400_000;

export type Transcript = { ok: true; text: string; truncated?: true } | { ok: false; code: VoiceCode };

/** The fallback's name in Settings while no ElevenLabs key is connected. */
const GEMINI_NAME = 'Gemini Flash';

const geminiKey = (): string | null => process.env.GEMINI_API_KEY?.trim() || null;

const keyRow = (ctx: QueryCtx) => ctx.db.query('voiceKeys').withIndex('by_service', (q) => q.eq('service', 'elevenlabs')).first();


/**
 * What voice input runs on, for Settings › Integrations and the mic: `via` is null when it isn't set up. `fallback`
 * names what answers without an ElevenLabs key. Never the key itself.
 */
export const status = userQuery({
  args: {},
  handler: async (ctx) => {
    const [row, overlay] = await Promise.all([keyRow(ctx), convexOverlay.transcribeStatus?.(ctx) ?? null]);
    const fallback = overlay?.name ?? (geminiKey() ? GEMINI_NAME : null);
    const via: 'elevenlabs' | 'fallback' | null = row ? 'elevenlabs' : fallback ? 'fallback' : null;
    return { via, elevenlabs: row ? { connectedAt: row.createdAt } : null, fallback };
  },
});

/** Connects an ElevenLabs key: checked with ElevenLabs first, then stored sealed (tokens.ts), replacing any earlier one. */
export const connectElevenLabs = userAction({
  args: { apiKey: v.string() },
  handler: async (ctx, { apiKey }): Promise<void> => {
    const key = apiKey.trim();
    if (!key) throw new ConvexError('Paste your ElevenLabs API key');
    try {
      await checkElevenLabsKey(key);
    } catch (e) {
      throw e instanceof ProviderError ? new ConvexError(e.message) : e;
    }
    await bindRow(ctx, 'voiceKeys', await ctx.runMutation(internal.voice.saveKey, { apiKey: await sealInput(key, { table: 'voiceKeys', field: 'apiKey', id: '' }) }));
  },
});

export const saveKey = internalMutation({
  args: { apiKey: v.string() },
  handler: async (ctx, { apiKey }): Promise<Id<'voiceKeys'>> => {
    for (const r of await ctx.db.query('voiceKeys').withIndex('by_service', (q) => q.eq('service', 'elevenlabs')).collect()) await ctx.db.delete(r._id);
    return ctx.db.insert('voiceKeys', { service: 'elevenlabs', apiKey, createdAt: Date.now() });
  },
});

/** Disconnects ElevenLabs; voice falls back to Gemini Flash, or isn't set up. */
export const disconnectElevenLabs = userMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    for (const r of await ctx.db.query('voiceKeys').withIndex('by_service', (q) => q.eq('service', 'elevenlabs')).collect()) await ctx.db.delete(r._id);
  },
});

/** The sealed ElevenLabs key transcribe() runs on, with its row, or null. */
export const elevenLabsKey = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ id: Id<'voiceKeys'>; apiKey: string } | null> => {
    const row = await keyRow(ctx);
    return row ? { id: row._id, apiKey: row.apiKey } : null;
  },
});

/** A service's failure as the composer's voice error. A refused key reads as unavailable: Settings is where it's fixed. */
function failure(e: unknown): VoiceCode {
  if (!(e instanceof ProviderError)) return 'transcribe_failed';
  if (e.status === 401 || e.status === 403) return 'unavailable';
  return rateLimited(e) ? 'rate_limited' : 'transcribe_failed';
}

const answer = (heard: Heard): Transcript => {
  const text = heard.text.trim();
  if (!text) return { ok: false, code: 'empty_transcript' };
  return heard.truncated ? { ok: true, text, truncated: true } : { ok: true, text };
};

/** Transcribes one clip. "not_set_up" means no service is configured; "unavailable" that the one in use refused. */
export const transcribe = userAction({
  args: { audio: v.bytes(), mimeType: v.string() },
  handler: async (ctx, { audio, mimeType }): Promise<Transcript> => {
    if (!audio.byteLength) return { ok: false, code: 'empty_transcript' };
    if (audio.byteLength > MAX_AUDIO_BYTES) return { ok: false, code: 'too_long' };
    const sealed = await ctx.runQuery(internal.voice.elevenLabsKey, {});
    if (!sealed) {
      const heard = await convexOverlay.transcribe?.(ctx, audio, mimeType);
      if (heard) return heard;
    }
    const key = geminiKey();
    const run = sealed ? { name: 'ElevenLabs', go: async () => scribe(await openToken(sealed.apiKey, { table: 'voiceKeys', field: 'apiKey', id: sealed.id }), audio, mimeType) } : key ? { name: 'Gemini', go: () => gemini(key, audio, mimeType) } : null;
    if (!run) return { ok: false, code: 'not_set_up' };
    try {
      return answer(await run.go());
    } catch (e) {
      console.warn(`voice: ${run.name} failed (${e instanceof ProviderError ? `${e.status}${e.code ? ` ${e.code}` : ''}` : 'no status'})`);
      return { ok: false, code: failure(e) };
    }
  },
});
