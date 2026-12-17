// Voice input in Kepler Agent's composer, matching Capy's composer: click the mic or hold ⌘⌥V,
// talk with a live level and timer, then ✓ inserts the text at the cursor for editing and ✕ throws it away.
// Mac and phone record their own way; these are the parts they share. A long recording goes up as several
// compressed segments, each its own recorder file, because one transcription call carries at most ~2.4 MB of audio.
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { AgentConn } from './agentClient';
import { t, type Key, type Translate } from './i18n';

export type VoiceCode =
  | 'microphone_permission_denied'
  | 'microphone_not_found'
  | 'microphone_unavailable'
  | 'microphone_silent'
  | 'unavailable'
  | 'not_set_up'
  | 'empty_transcript'
  | 'too_long'
  | 'transcribe_failed'
  | 'timeout'
  | 'too_short'
  | 'rate_limited'
  | 'network';

export type VoicePhase =
  | { phase: 'idle'; note?: 'truncated' }
  | { phase: 'starting' }
  | { phase: 'recording'; startedAt: number }
  | { phase: 'finalizing' }
  | { phase: 'error'; code: VoiceCode; kept?: boolean };

/** Capy stops at 10 minutes and keeps what it heard. */
export const VOICE_LIMIT_MS = 10 * 60_000;
/** A microphone that has sent nothing but silence this long is broken or muted. */
export const SILENT_AFTER_MS = 5_000;
/** Capy's waveform: 60 bars, one new level every 48 ms, scrolling right to left. */
export const WAVE_BARS = 60;
export const WAVE_STEP_MS = 48;
/** The resting bar is 3 of 23 px tall; a full level fills it. */
export const WAVE_REST = 3 / 23;
export const waveScale = (level: number): number => WAVE_REST + Math.max(0, Math.min(level, 1)) * (1 - WAVE_REST);

const TEXT: Record<VoiceCode, Key> = {
  microphone_permission_denied: 'shell.voice.err.permission',
  microphone_not_found: 'shell.voice.err.noMic',
  microphone_unavailable: 'shell.voice.err.micUnavailable',
  microphone_silent: 'shell.voice.err.silent',
  unavailable: 'shell.voice.err.unavailable',
  not_set_up: 'shell.voice.err.notSetUp',
  empty_transcript: 'shell.voice.err.empty',
  too_long: 'shell.voice.err.tooLong',
  transcribe_failed: 'shell.voice.err.transcribe',
  timeout: 'shell.voice.err.timeout',
  too_short: 'shell.voice.err.tooShort',
  rate_limited: 'shell.voice.err.rateLimited',
  network: 'shell.voice.err.network',
};
export const voiceErrorText = (code: VoiceCode, tr: Translate = t): string => tr(TEXT[code] ?? 'shell.voice.err.failed');

/** The voice code for a getUserMedia or recorder failure, by the error's name, as Capy reads it. */
export function micErrorCode(e: unknown): VoiceCode {
  const name = e instanceof Error || (typeof e === 'object' && e && 'name' in e) ? String((e as { name: unknown }).name) : '';
  const message = e instanceof Error ? e.message : String(e ?? '');
  if (name === 'NotAllowedError' || name === 'SecurityError' || /permission|not allowed|denied/i.test(message)) return 'microphone_permission_denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'microphone_not_found';
  return 'microphone_unavailable';
}

/** The recording timer, m:ss. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Puts a transcript where the cursor was when recording started, keeping the text either side, the way Capy's
 * editor does: a space before it when it lands against a word, one trailing space, and the caret after that.
 * Null when there is nothing to insert.
 */
export function insertTranscript(value: string, start: number, end: number, transcript: string): { value: string; caret: number } | null {
  const said = transcript.trim().replace(/\s+/g, ' ');
  if (!said) return null;
  const a = Math.max(0, Math.min(start, value.length)), b = Math.max(a, Math.min(end, value.length));
  const before = value.slice(0, a), after = value.slice(b);
  const head = before && !/\s$/.test(before) ? `${before} ` : before;
  const piece = after && /^\s/.test(after) ? said : `${said} `;
  return { value: head + piece + after, caret: head.length + piece.length };
}

/**
 * Swaps a transcript already put in the draft for a fuller one (Retry after a cut-off transcript), leaving the rest of
 * the draft as it is. Null when the earlier text is no longer there, so the caller inserts at the cursor instead.
 */
export function replaceTranscript(value: string, previous: string, transcript: string): { value: string; caret: number } | null {
  const was = previous.trim().replace(/\s+/g, ' '), said = transcript.trim().replace(/\s+/g, ' ');
  const at = was && said ? value.indexOf(was) : -1;
  if (at < 0) return null;
  return { value: value.slice(0, at) + said + value.slice(at + was.length), caret: at + said.length };
}

/**
 * What a key in a composer means for voice input, as Kepler Agent reads it. `metaKey` is the primary modifier, ⌘ on a Mac
 * and Ctrl on Windows and Linux (the caller passes it), so ⌘⌥V or Ctrl+Alt+V starts a hold-to-talk recording when
 * the mic is free, Enter while recording stops it and keeps the text, and Enter while the mic starts or transcribes
 * does nothing, so nothing is sent ahead of the text. Null leaves the key to the composer.
 */
export function voiceKey(e: { key: string; code: string; metaKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean; isComposing: boolean }, phase: VoicePhase['phase']): 'hold' | 'accept' | 'swallow' | null {
  if (e.metaKey && e.altKey && e.code === 'KeyV') return !e.repeat && (phase === 'idle' || phase === 'error') ? 'hold' : 'swallow';
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return null;
  return phase === 'recording' ? 'accept' : phase === 'starting' || phase === 'finalizing' ? 'swallow' : null;
}

/**
 * How long the spinner may wait for a transcript: a minute, plus a quarter of the clip's length, at most 3 minutes.
 * In production 4 of 61 calls took 24 to 53 s, past the old 10 s + a quarter, so they were lost.
 */
export const finishTimeoutMs = (durationMs: number): number => Math.min(180_000, 60_000 + Math.max(0, durationMs) / 4);

/** A recording shorter than this isn't sent: the model invents text for a clip with no speech in it. */
export const MIN_CLIP_MS = 600;

/** A segment closes once it holds this much audio, well under the ~2.4 MB one transcription call takes. */
export const SEGMENT_BYTES = 1_800_000;
/** …or after this long, whichever comes first (64 kbps AAC makes about 1.4 MB in 3 minutes). */
export const SEGMENT_MS = 3 * 60_000;

/** A waveform level from 0 to 1, from a recorder's metering in dBFS (-60 dB and below is silence). */
export const levelFromDb = (db: number | undefined): number => (db === undefined || !Number.isFinite(db) ? 0 : Math.max(0, Math.min(1, (db + 60) / 60)));

export type Transcript = FunctionReturnType<typeof api.voice.transcribe>;

/** Failures that keep the recording for Retry or Discard; the others are about the audio itself or the microphone. */
const RETRYABLE: ReadonlySet<VoiceCode> = new Set(['transcribe_failed', 'timeout', 'rate_limited', 'network', 'unavailable', 'not_set_up', 'too_short']);
export const canRetry = (code: VoiceCode): boolean => RETRYABLE.has(code);

/** A failed Convex call as a voice code: the client's "Connection lost while action was in flight" is a dropped connection. */
const callError = (e: unknown): VoiceCode => (/connection lost/i.test(e instanceof Error ? e.message : String(e ?? '')) ? 'network' : 'transcribe_failed');

export type TranscriptQueue = {
  add: (audio: ArrayBuffer | Promise<ArrayBuffer>, mimeType: string) => void;
  size: () => number;
  finish: (timeoutMs: number) => Promise<Transcript>;
  retry: () => void;
};

/**
 * Segments of one recording, each sent for transcription the moment it closes so a long recording is mostly done
 * by the time ✓ is pressed. `finish` waits for all of them and joins their text in recording order; the first
 * failure other than silence answers for the whole recording. Every segment's audio stays here until the queue is
 * dropped, so a failed recording can be sent again: `retry` resends only the segments that failed and keeps waiting
 * on any still out, so a call that answers after the deadline is used rather than paid for twice. A transcript the
 * output cap cut (`truncated`) counts as text, and Retry sends those segments again too.
 */
export function transcriptQueue(conn: AgentConn): TranscriptQueue {
  type Part = { audio: Promise<ArrayBuffer>; mimeType: string; result?: Promise<Transcript>; done?: Transcript };
  const parts: Part[] = [];
  const send = (p: Part): Promise<Transcript> => {
    p.done = undefined;
    return p.audio
      .then((a) => conn.client.action(api.voice.transcribe, { audio: a, mimeType: p.mimeType }))
      .catch((e: unknown): Transcript => ({ ok: false, code: callError(e) }))
      .then((r) => (p.done = r));
  };
  return {
    add: (audio, mimeType) => {
      const p: Part = { audio: Promise.resolve(audio), mimeType };
      p.result = send(p);
      parts.push(p);
    },
    size: () => parts.length,
    retry: () => {
      for (const p of parts) if (p.done && (p.done.ok ? p.done.truncated : canRetry(p.done.code))) p.result = send(p);
    },
    finish: async (timeoutMs) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<Transcript>((resolve) => (timer = setTimeout(() => resolve({ ok: false, code: 'timeout' }), timeoutMs)));
      const all = (async (): Promise<Transcript> => {
        const done = await Promise.all(parts.map((p) => p.result!));
        const failed = done.find((r) => !r.ok && r.code !== 'empty_transcript');
        if (failed) return failed;
        const text = done.flatMap((r) => (r.ok ? [r.text] : [])).join(' ');
        if (!text) return { ok: false, code: 'empty_transcript' };
        return done.some((r) => r.ok && r.truncated) ? { ok: true, text, truncated: true } : { ok: true, text };
      })();
      try {
        return await Promise.race([all, late]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
