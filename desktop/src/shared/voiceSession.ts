// The voice session rules, pure and renderer-free: when listening starts and stops,
// when a finished phrase becomes one submission, when talking over a reply interrupts
// it, and how long the follow-up window stays open after an answer.
//
// One submission carries one request id, minted per phrase. A redelivered final (the
// recognition engine repeats itself) within two seconds is dropped, so the same words
// never become two turns. The caller owns the microphone, the recognizer, and the
// session the text joins; this machine only decides.

export type VoicePhase = 'idle' | 'listening' | 'speaking' | 'followup';

export interface VoiceSessionState {
  phase: VoicePhase;
  /** Epoch millis until the follow-up window closes. */
  followUpUntil: number;
  /** The request id of the phrase currently being answered, if any. */
  activeRequestId: string | null;
  lastFinalText: string;
  lastFinalAt: number;
}

export type VoiceEvent =
  | { type: 'toggleOn' }
  | { type: 'toggleOff' }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string }
  | { type: 'replyStarted' }
  | { type: 'replyDone' }
  | { type: 'tick' };

export type VoiceAction =
  | { kind: 'none' }
  | { kind: 'listen' }
  | { kind: 'stopListening' }
  | { kind: 'submit'; text: string; requestId: string }
  | { kind: 'bargeIn' };

export interface VoiceStep {
  state: VoiceSessionState;
  actions: VoiceAction[];
}

/** How long the microphone stays open for a follow-up after an answer or a phrase. */
export const FOLLOW_UP_MS = 8_000;
/** A repeated final inside this window is the recognizer talking twice, not a new phrase. */
export const DUPLICATE_FINAL_MS = 2_000;

export function initialVoiceState(): VoiceSessionState {
  return { phase: 'idle', followUpUntil: 0, activeRequestId: null, lastFinalText: '', lastFinalAt: 0 };
}

/**
 * Removes a leading wake phrase (and its trailing comma) from a segment that woke the
 * session, so the command that followed it submits without the name. Unchanged when
 * the text does not start with the wake phrase.
 */
export function stripWakePrefix(text: string, wakeWord = 'hey kepler'): string {
  const trimmed = text.trim();
  const needle = wakeWord.trim().toLowerCase();
  const needles = needle === 'hey kepler' ? [needle, 'ehi kepler'] : [needle];
  const lower = trimmed.toLowerCase();
  for (const entry of needles) {
    if (entry && lower.startsWith(entry)) {
      return trimmed.slice(entry.length).replace(/^[\s,]+/, '');
    }
  }
  return trimmed;
}

function hasWakeWord(text: string, wakeWord: string): boolean {
  const needle = wakeWord.trim().toLowerCase();
  if (!needle) return false;
  // The principal name is Kepler: both ways of saying hey wake it.
  const needles = needle === 'hey kepler' ? [needle, 'ehi kepler'] : [needle];
  return needles.some((entry) => {
    const escaped = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, 'iu').test(text);
  });
}

function submitFinal(
  state: VoiceSessionState,
  text: string,
  now: number,
  makeRequestId: () => string,
  bargeIn: boolean,
): VoiceStep {
  const clean = text.trim();
  if (!clean) return { state, actions: [{ kind: 'none' }] };
  if (clean === state.lastFinalText && now - state.lastFinalAt < DUPLICATE_FINAL_MS) {
    return { state, actions: [{ kind: 'none' }] };
  }
  const requestId = makeRequestId();
  const actions: VoiceAction[] = bargeIn
    ? [{ kind: 'bargeIn' }, { kind: 'submit', text: clean, requestId }]
    : [{ kind: 'submit', text: clean, requestId }];
  return {
    state: {
      phase: 'followup',
      followUpUntil: now + FOLLOW_UP_MS,
      activeRequestId: requestId,
      lastFinalText: clean,
      lastFinalAt: now,
    },
    actions,
  };
}

/**
 * One transition. `now` is epoch millis, `makeRequestId` mints one id per submitted
 * phrase, and `wakeWord` is matched in partial transcripts while listening.
 */
export function stepVoice(
  state: VoiceSessionState,
  event: VoiceEvent,
  now: number,
  makeRequestId: () => string,
  wakeWord = 'hey kepler',
): VoiceStep {
  switch (event.type) {
    case 'toggleOn':
      if (state.phase !== 'idle') return { state, actions: [{ kind: 'none' }] };
      return { state: { ...state, phase: 'listening' }, actions: [{ kind: 'listen' }] };
    case 'toggleOff':
      if (state.phase === 'idle') return { state, actions: [{ kind: 'none' }] };
      return {
        state: { ...initialVoiceState() },
        actions: [{ kind: 'stopListening' }],
      };
    case 'partial': {
      if (state.phase === 'speaking' && event.text.trim()) {
        // Talking over the reply: interrupt it and listen to the owner instead.
        return {
          state: { ...state, phase: 'listening', activeRequestId: null },
          actions: [{ kind: 'bargeIn' }, { kind: 'listen' }],
        };
      }
      if (state.phase === 'idle' && event.text.trim() && hasWakeWord(event.text, wakeWord)) {
        return { state: { ...state, phase: 'listening' }, actions: [{ kind: 'listen' }] };
      }
      if (state.phase === 'listening' && hasWakeWord(event.text, wakeWord)) {
        return { state, actions: [{ kind: 'listen' }] };
      }
      return { state, actions: [{ kind: 'none' }] };
    }
    case 'final': {
      if (state.phase === 'speaking') return submitFinal(state, event.text, now, makeRequestId, true);
      if (state.phase === 'listening' || state.phase === 'followup') {
        return submitFinal(state, event.text, now, makeRequestId, false);
      }
      return { state, actions: [{ kind: 'none' }] };
    }
    case 'replyStarted':
      if (state.phase === 'idle') return { state, actions: [{ kind: 'none' }] };
      return { state: { ...state, phase: 'speaking' }, actions: [{ kind: 'none' }] };
    case 'replyDone':
      if (state.phase !== 'speaking') return { state, actions: [{ kind: 'none' }] };
      return {
        state: {
          ...state,
          phase: 'followup',
          followUpUntil: now + FOLLOW_UP_MS,
          activeRequestId: null,
        },
        actions: [{ kind: 'listen' }],
      };
    case 'tick':
      if (state.phase === 'followup' && now >= state.followUpUntil) {
        return {
          state: { ...initialVoiceState() },
          actions: [{ kind: 'stopListening' }],
        };
      }
      return { state, actions: [{ kind: 'none' }] };
  }
}
