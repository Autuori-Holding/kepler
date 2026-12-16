import { describe, expect, it } from 'vitest';
import {
  FOLLOW_UP_MS,
  initialVoiceState,
  stepVoice,
  stripWakePrefix,
  type VoiceAction,
  type VoiceSessionState,
} from './voiceSession';

function rig() {
  let counter = 0;
  const makeRequestId = () => `req-${(counter += 1)}`;
  let state: VoiceSessionState = initialVoiceState();
  const send = (event: Parameters<typeof stepVoice>[1], now: number, wakeWord?: string): VoiceAction[] => {
    const step = stepVoice(state, event, now, makeRequestId, wakeWord);
    state = step.state;
    return step.actions;
  };
  return { send, state: () => state };
}

describe('voice session machine', () => {
  it('stays idle until toggled on, then listens', () => {
    const v = rig();
    expect(v.send({ type: 'final', text: 'hello' }, 1000)).toEqual([{ kind: 'none' }]);
    expect(v.send({ type: 'toggleOn' }, 1000)).toEqual([{ kind: 'listen' }]);
    expect(v.state().phase).toBe('listening');
    expect(v.send({ type: 'toggleOn' }, 1100)).toEqual([{ kind: 'none' }], 'second toggle is a no-op');
  });

  it('submits each finished phrase once, with a fresh request id', () => {
    const v = rig();
    v.send({ type: 'toggleOn' }, 0);
    expect(v.send({ type: 'final', text: ' open the settings ' }, 100)).toEqual([
      { kind: 'submit', text: 'open the settings', requestId: 'req-1' },
    ]);
    expect(v.state().phase).toBe('followup');
    expect(v.state().followUpUntil).toBe(100 + FOLLOW_UP_MS);
    expect(v.send({ type: 'final', text: 'open the settings' }, 500)).toEqual([{ kind: 'none' }], 'redelivery inside two seconds');
    expect(v.send({ type: 'final', text: 'and the volume' }, 900)).toEqual([
      { kind: 'submit', text: 'and the volume', requestId: 'req-2' },
    ]);
  });

  it('keeps the window open for a follow-up, then closes it', () => {
    const v = rig();
    v.send({ type: 'toggleOn' }, 0);
    v.send({ type: 'final', text: 'first question' }, 100);
    expect(v.send({ type: 'tick' }, 100 + FOLLOW_UP_MS - 1)).toEqual([{ kind: 'none' }]);
    expect(v.send({ type: 'tick' }, 100 + FOLLOW_UP_MS)).toEqual([{ kind: 'stopListening' }]);
    expect(v.state().phase).toBe('idle');
    expect(v.send({ type: 'final', text: 'late words' }, 100 + FOLLOW_UP_MS + 10)).toEqual([{ kind: 'none' }]);
  });

  it('interrupts a reply when the owner talks over it', () => {
    const v = rig();
    v.send({ type: 'toggleOn' }, 0);
    v.send({ type: 'final', text: 'tell me a story' }, 100);
    v.send({ type: 'replyStarted' }, 200);
    expect(v.state().phase).toBe('speaking');
    expect(v.send({ type: 'partial', text: 'wait stop' }, 300)).toEqual([{ kind: 'bargeIn' }, { kind: 'listen' }]);
    expect(v.state().phase).toBe('listening');
    expect(v.send({ type: 'partial', text: 'more talking' }, 400)).toEqual([{ kind: 'none' }], 'interrupt once');
  });

  it('barging in with a finished phrase stops the reply and submits', () => {
    const v = rig();
    v.send({ type: 'toggleOn' }, 0);
    v.send({ type: 'final', text: 'long answer please' }, 100);
    v.send({ type: 'replyStarted' }, 200);
    expect(v.send({ type: 'final', text: 'stop, shorter' }, 300)).toEqual([
      { kind: 'bargeIn' },
      { kind: 'submit', text: 'stop, shorter', requestId: 'req-2' },
    ]);
    expect(v.state().phase).toBe('followup');
  });

  it('reopens the follow-up window when a reply ends', () => {
    const v = rig();
    v.send({ type: 'toggleOn' }, 0);
    v.send({ type: 'final', text: 'question' }, 100);
    v.send({ type: 'replyStarted' }, 200);
    expect(v.send({ type: 'replyDone' }, 5000)).toEqual([{ kind: 'listen' }]);
    expect(v.state().phase).toBe('followup');
    expect(v.state().followUpUntil).toBe(5000 + FOLLOW_UP_MS);
    expect(v.state().activeRequestId).toBeNull();
  });

  it('takes the toggle off back to idle from any phase', () => {
    const v = rig();
    v.send({ type: 'toggleOn' }, 0);
    v.send({ type: 'final', text: 'question' }, 100);
    expect(v.send({ type: 'toggleOff' }, 200)).toEqual([{ kind: 'stopListening' }]);
    expect(v.state()).toEqual(initialVoiceState());
  });

  it('wakes on the principal name from standby, in both languages', () => {
    const v = rig();
    expect(v.send({ type: 'partial', text: 'a normal sentence' }, 100)).toEqual([{ kind: 'none' }]);
    expect(v.state().phase).toBe('idle');
    expect(v.send({ type: 'partial', text: 'hey kepler, open settings' }, 200)).toEqual([{ kind: 'listen' }]);
    expect(v.state().phase).toBe('listening');
    const italian = rig();
    expect(italian.send({ type: 'partial', text: 'ehi kepler apri le impostazioni' }, 200)).toEqual([{ kind: 'listen' }]);
    expect(italian.state().phase).toBe('listening');
  });

  it('strips the wake prefix so the command submits clean', () => {
    expect(stripWakePrefix('Hey Kepler, open the settings')).toBe('open the settings');
    expect(stripWakePrefix('ehi kepler apri le impostazioni')).toBe('apri le impostazioni');
    expect(stripWakePrefix('hey kepler')).toBe('');
    expect(stripWakePrefix('open the settings')).toBe('open the settings');
    expect(stripWakePrefix('hey jarvis open it', 'jarvis')).toBe('hey jarvis open it');
    expect(stripWakePrefix('jarvis, open it', 'jarvis')).toBe('open it');
  });

  it('the configured wake word wins over the default name', () => {
    const v = rig();
    v.send({ type: 'toggleOn' }, 200);
    expect(v.send({ type: 'partial', text: 'hey kepler' }, 300, 'jarvis')).toEqual([{ kind: 'none' }]);
    expect(v.send({ type: 'partial', text: 'jarvis, open settings' }, 400, 'jarvis')).toEqual([{ kind: 'listen' }]);
  });
});
