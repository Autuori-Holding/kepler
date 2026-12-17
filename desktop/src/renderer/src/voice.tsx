// Voice input on Mac: the recorder behind Kepler Agent's mic, its waveform and its timer. Audio stays in memory: it
// is recorded in segments of at most ~1.8 MB (a fresh MediaRecorder each, so every segment is a whole file), each
// sent to Convex for transcription as it closes, then dropped. Behaviour follows Capy.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type RefObject } from 'react';
import { useVoiceStatus, type AgentConn } from '../../shared/agentClient';
import { useAgentConn } from './data';
import { I } from './icons';
import { canRetry, elapsed, finishTimeoutMs, insertTranscript, micErrorCode, replaceTranscript, voiceKey, MIN_CLIP_MS, SEGMENT_BYTES, SEGMENT_MS, SILENT_AFTER_MS, transcriptQueue, VOICE_LIMIT_MS, voiceErrorText, WAVE_BARS, WAVE_STEP_MS, waveScale, type TranscriptQueue, type VoiceCode, type VoicePhase } from '../../shared/voice';
import { openSettings, toast } from './store';
import { keyText, primaryDown } from './platform';
import { useT } from '../../shared/i18n/react';

interface Session {
  done: boolean;
  send: boolean;
  stream?: MediaStream;
  recorder?: MediaRecorder;
  audio?: AudioContext;
  queue?: TranscriptQueue;
  /** On a Retry after a cut-off transcript: the text already in the draft that the fuller one replaces. */
  replace?: string;
  startedAt: number;
  timers: ReturnType<typeof setTimeout>[];
  frame: number;
  heard: boolean;
  release?: () => void;
}

const MIC: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
/** AAC in MP4 first: Gemini takes it inline, where it may refuse WebM. */
const TYPE = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find((t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t));

export interface Voice {
  state: VoicePhase;
  level: RefObject<number>;
  /** Click: record until ✓, ✕ or Enter. Hold: record while ⌘⌥V is held, and keep the text on release. */
  start: (hold?: boolean) => void;
  /** Stops and transcribes; `send` sends the draft once the text lands (Enter while recording). */
  accept: (send?: boolean) => void;
  /** Sends a recording whose transcription failed again, from the audio kept in memory. */
  retry: () => void;
  discard: () => void;
  /** False while no speech service is set up, so the mic offers Settings › Integrations instead of recording. */
  setUp: boolean | undefined;
}

/**
 * The recorder. `onText` gets the transcript, whether to send right after inserting it, and, on a Retry after a
 * cut-off transcript, the earlier text it should replace.
 */
export function useVoice(conn: AgentConn | null, onText: (text: string, send: boolean, replace?: string) => void): Voice {
  const [state, setState] = useState<VoicePhase>({ phase: 'idle' });
  const t = useT();
  const level = useRef(0), session = useRef<Session | null>(null);
  /** A recording whose transcription failed, kept so Retry can send it again without recording it again. */
  const held = useRef<{ queue: TranscriptQueue; took: number; send: boolean; inserted?: string } | null>(null);
  const status = useVoiceStatus(conn), setUp = status ? status.via !== null : undefined;
  const latest = useRef({ conn, onText, setUp });
  latest.current = { conn, onText, setUp };

  /** Stops the current recorder; `keep` sends what it holds as a segment, otherwise it's thrown away. */
  const close = (s: Session, keep: boolean): Promise<void> => {
    const r = s.recorder;
    s.recorder = undefined;
    if (!r || r.state === 'inactive') return Promise.resolve();
    return new Promise((resolve) => {
      r.onstop = () => resolve();
      if (!keep) r.ondataavailable = null;
      r.stop();
    });
  };
  /** A fresh recorder on the open stream, closing itself into a segment once it holds SEGMENT_BYTES or SEGMENT_MS. */
  const open = (s: Session) => {
    const r = new MediaRecorder(s.stream!, { ...(TYPE ? { mimeType: TYPE } : {}), audioBitsPerSecond: 64_000 });
    const chunks: Blob[] = [], began = Date.now();
    let bytes = 0;
    r.ondataavailable = (e) => {
      if (!e.data.size) return;
      chunks.push(e.data);
      bytes += e.data.size;
      if (r.state === 'recording' && s.recorder === r && !s.done && (bytes >= SEGMENT_BYTES || Date.now() - began >= SEGMENT_MS)) {
        void close(s, true);
        open(s);
      }
    };
    r.addEventListener('stop', () => {
      if (!r.ondataavailable || !chunks.length) return;
      const blob = new Blob(chunks, { type: r.mimeType || TYPE || 'audio/webm' });
      chunks.length = 0;
      s.queue?.add(blob.arrayBuffer(), blob.type.split(';')[0]!);
    });
    s.recorder = r;
    r.start(1000);
  };
  const release = (s: Session) => {
    for (const t of s.timers) clearTimeout(t);
    cancelAnimationFrame(s.frame);
    s.release?.();
    for (const t of s.stream?.getTracks() ?? []) t.stop();
    void s.audio?.close().catch(() => undefined);
    level.current = 0;
  };
  const end = (s: Session, next: VoicePhase) => {
    s.done = true;
    void close(s, false);
    release(s);
    session.current = null;
    setState(next);
  };
  const warn = (code: VoiceCode) => toast(t('shell.voice.failed', { reason: voiceErrorText(code, t) }), false, 'error');
  const fail = (s: Session, code: VoiceCode) => {
    if (session.current !== s) return;
    end(s, { phase: 'error', code });
    warn(code);
  };
  /** Waits for the recording's text; a failure that sending again could fix keeps the audio for Retry. */
  const finish = async (s: Session, took: number) => {
    setState({ phase: 'finalizing' });
    const r = await s.queue!.finish(finishTimeoutMs(took));
    if (session.current !== s) return;
    if (r.ok) {
      session.current = null;
      held.current = r.truncated ? { queue: s.queue!, took, send: false, inserted: r.text } : null;
      setState(r.truncated ? { phase: 'idle', note: 'truncated' } : { phase: 'idle' });
      return latest.current.onText(r.text, s.send, s.replace);
    }
    if (!canRetry(r.code)) return fail(s, r.code);
    session.current = null;
    held.current = { queue: s.queue!, took, send: s.send, inserted: s.replace };
    setState({ phase: 'error', code: r.code, kept: true });
    warn(r.code);
  };
  const discard = () => {
    held.current = null;
    const s = session.current;
    if (!s) return setState({ phase: 'idle' });
    end(s, { phase: 'idle' });
  };
  const retry = () => {
    const h = held.current;
    if (!h || session.current) return;
    held.current = null;
    const s: Session = { done: true, send: h.send, queue: h.queue, replace: h.inserted, startedAt: 0, timers: [], frame: 0, heard: true };
    session.current = s;
    h.queue.retry();
    void finish(s, h.took);
  };
  const accept = (send = false) => {
    const s = session.current;
    if (!s || s.done) return;
    if (!s.recorder) return discard();
    const took = Date.now() - s.startedAt;
    if (took < MIN_CLIP_MS) return fail(s, 'too_short');
    s.done = true;
    s.send = send;
    void (async () => {
      await close(s, true);
      release(s);
      if (session.current !== s) return;
      if (!s.queue?.size()) return fail(s, 'empty_transcript');
      await finish(s, took);
    })();
  };
  const start = (hold = false) => {
    if (session.current) return;
    held.current = null;
    if (latest.current.setUp === false) return setState({ phase: 'error', code: 'not_set_up' });
    const s: Session = { done: false, send: false, startedAt: 0, timers: [], frame: 0, heard: false };
    session.current = s;
    setState({ phase: 'starting' });
    const c = latest.current.conn;
    if (!c) return fail(s, 'unavailable');
    s.queue = transcriptQueue(c);
    if (hold) {
      const up = (e: KeyboardEvent) => {
        if (e.code === 'KeyV' || e.key === 'Meta' || e.key === 'Alt') accept();
      };
      const blur = () => accept();
      window.addEventListener('keyup', up, true);
      window.addEventListener('blur', blur);
      s.release = () => {
        window.removeEventListener('keyup', up, true);
        window.removeEventListener('blur', blur);
      };
    }
    void (async () => {
      try {
        s.stream = await navigator.mediaDevices.getUserMedia({ audio: MIC });
      } catch (e) {
        return fail(s, micErrorCode(e));
      }
      if (s.done || session.current !== s) return release(s);
      try {
        open(s);
      } catch (e) {
        return fail(s, micErrorCode(e));
      }
      s.audio = new AudioContext();
      const analyser = s.audio.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.8;
      s.audio.createMediaStreamSource(s.stream).connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteFrequencyData(bins);
        let sum = 0;
        for (const b of bins) sum += b * b;
        if (sum > 0) s.heard = true;
        level.current = Math.sqrt(sum / bins.length) / 255;
        s.frame = requestAnimationFrame(tick);
      };
      s.frame = requestAnimationFrame(tick);
      s.startedAt = Date.now();
      s.timers.push(setTimeout(() => s.heard || fail(s, 'microphone_silent'), SILENT_AFTER_MS), setTimeout(() => accept(), VOICE_LIMIT_MS));
      setState({ phase: 'recording', startedAt: s.startedAt });
    })();
  };

  useEffect(() => () => {
    const s = session.current;
    if (!s) return;
    s.done = true;
    void close(s, false);
    release(s);
    session.current = null;
  }, []);

  return { state, level, start, accept, retry, discard, setUp };
}

/** 60 bars of recent input level, newest on the right, with the m:ss timer: Capy's recording strip. */
export function Waveform({ level, startedAt }: { level: RefObject<number>; startedAt: number }): ReactElement {
  const bars = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    const el = bars.current;
    if (!el) return;
    const levels = new Float64Array(WAVE_BARS);
    let last = 0, frame = 0;
    const draw = (t: number) => {
      if (!last || t - last >= WAVE_STEP_MS) {
        last = t;
        levels.copyWithin(0, 1);
        levels[WAVE_BARS - 1] = Math.max(0, Math.min(level.current ?? 0, 1));
        for (let i = 0; i < WAVE_BARS; i += 1) {
          const bar = el.children[i] as HTMLElement | undefined;
          if (!bar) continue;
          bar.style.transform = `scaleY(${waveScale(levels[i]!)})`;
          bar.style.opacity = String(0.4 + levels[i]! * 0.6);
        }
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [level]);
  return (
    <div className="ya-wave">
      <div ref={bars} className="ya-bars" aria-hidden="true">
        {Array.from({ length: WAVE_BARS }, (_, i) => <span key={i} />)}
      </div>
      <span className="ya-timer">{elapsed(now - startedAt)}</span>
    </div>
  );
}

export const micIcon = (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="1.75" width="5" height="8" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M3.25 7.5a4.75 4.75 0 0 0 9.5 0M8 12.25v2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
);
export const spinner = <span className="ya-spin" aria-hidden="true" />;

/** The mic in a chat composer other than Kepler Agent's: records, then puts the transcript where the cursor was. */
export interface Dictation {
  voice: Voice;
  listen: (hold?: boolean) => void;
  /** The composer's keydown: ⌘⌥V holds to talk and Enter while recording keeps the text. True when it took the key. */
  onKey: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;
}

export function useDictation(box: RefObject<HTMLTextAreaElement | null>, text: string, setText: (value: string) => void): Dictation {
  const draft = useRef(text), at = useRef<[number, number]>([0, 0]), caret = useRef<number | null>(null);
  draft.current = text;
  const voice = useVoice(useAgentConn(), (said, _send, replace) => {
    const r = (replace ? replaceTranscript(draft.current, replace, said) : null) ?? insertTranscript(draft.current, at.current[0], at.current[1], said);
    if (!r) return;
    caret.current = r.caret;
    setText(r.value);
  });
  useLayoutEffect(() => {
    const el = box.current, c = caret.current;
    if (!el || c === null) return;
    caret.current = null;
    el.focus();
    el.setSelectionRange(c, c);
  }, [text]);
  const listen = (hold = false) => {
    const el = box.current;
    at.current = el ? [el.selectionStart, el.selectionEnd] : [draft.current.length, draft.current.length];
    voice.start(hold);
  };
  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const k = voiceKey({ key: e.key, code: e.code, metaKey: primaryDown(e), altKey: e.altKey, shiftKey: e.shiftKey, repeat: e.repeat, isComposing: e.nativeEvent.isComposing }, voice.state.phase);
    if (!k) return false;
    e.preventDefault();
    if (k === 'hold') listen(true);
    else if (k === 'accept') voice.accept();
    return true;
  };
  return { voice, listen, onKey };
}

/** The mic button, in each of its states: a gap while the strip below records, a spinner while starting or transcribing. */
export function MicButton({ voice, onListen }: { voice: Voice; onListen: () => void }): ReactElement {
  const s = voice.state;
  const t = useT();
  if (s.phase === 'recording') return <span className="ya-mic" aria-hidden="true" />;
  if (s.phase === 'starting') return <button type="button" className="ya-mic" aria-label={t('shell.voice.cancel')} onClick={(e) => (e.stopPropagation(), voice.discard())}>{spinner}</button>;
  if (s.phase === 'finalizing') return <button type="button" className="ya-mic" aria-label={t('shell.voice.processing')} disabled>{spinner}</button>;
  if (voice.setUp === false || (s.phase === 'error' && s.code === 'not_set_up')) return <button type="button" className="ya-mic off" aria-label={t('shell.voice.err.notSetUp')} title={t('shell.voice.setUpInput')} onMouseDown={(e) => e.preventDefault()} onClick={(e) => (e.stopPropagation(), onListen())}>{micIcon}</button>;
  if (s.phase === 'error') return <button type="button" className="ya-mic err" aria-label={t(s.kept ? 'shell.voice.failedRetryKept' : 'shell.voice.failedRetry', { reason: voiceErrorText(s.code, t) })} onClick={(e) => (e.stopPropagation(), s.kept ? voice.retry() : onListen())}>{micIcon}</button>;
  return <button type="button" className="ya-mic" aria-label={t('shell.voice.input')} title={keyText(t('shell.voice.hold'))} onMouseDown={(e) => e.preventDefault()} onClick={(e) => (e.stopPropagation(), onListen())}>{micIcon}</button>;
}

/**
 * Under the text while recording: ✕ throws it away, the waveform and timer, ✓ keeps the text. After a failed
 * transcription it says why and that the recording is kept, with ✕ to throw it away and Retry to send it again. After a
 * cut-off transcript it says so quietly, and Retry swaps in a fuller one.
 */
export function VoiceStrip({ voice }: { voice: Voice }): ReactElement | null {
  const st = voice.state;
  const t = useT();
  if (st.phase === 'error' && st.code === 'not_set_up')
    return (
      <div className="ya-rec ya-held" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="ya-ib" aria-label={t('shell.dismiss')} title={t('shell.dismiss')} onClick={() => voice.discard()}>{I.x}</button>
        <span className="ya-held-msg quiet" role="status">{t('shell.voice.needsKey')}</span>
        <button type="button" className="ya-btn acc" onClick={() => (voice.discard(), openSettings('integrations'))}>{t('shell.voice.setUp')}</button>
      </div>
    );
  if (st.phase === 'error' && st.kept)
    return (
      <div className="ya-rec ya-held" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="ya-ib" aria-label={t('shell.voice.discard')} title={t('shell.voice.discard')} onClick={() => voice.discard()}>{I.x}</button>
        <span className="ya-held-msg" role="status">{t('shell.voice.kept', { reason: voiceErrorText(st.code, t) })}</span>
        <button type="button" className="ya-btn" aria-label={t('shell.voice.retryTranscription')} onClick={() => voice.retry()}>{t('shell.voice.retry')}</button>
      </div>
    );
  if (st.phase === 'idle' && st.note === 'truncated')
    return (
      <div className="ya-rec ya-held" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="ya-ib" aria-label={t('shell.dismiss')} title={t('shell.dismiss')} onClick={() => voice.discard()}>{I.x}</button>
        <span className="ya-held-msg quiet" role="status">{t('shell.voice.cutOff')}</span>
        <button type="button" className="ya-btn" aria-label={t('shell.voice.retryTranscription')} onClick={() => voice.retry()}>{t('shell.voice.retry')}</button>
      </div>
    );
  if (st.phase !== 'recording') return null;
  return (
    <div className="ya-rec" onClick={(e) => e.stopPropagation()}>
      <button type="button" className="ya-ib" aria-label={t('shell.voice.discard')} title={t('shell.voice.discard')} onClick={() => voice.discard()}>{I.x}</button>
      <Waveform level={voice.level} startedAt={st.startedAt} />
      <button type="button" className="ya-mic acc" aria-label={t('shell.voice.accept')} title={t('shell.voice.accept')} onClick={() => voice.accept()}>{I.check}</button>
    </div>
  );
}
