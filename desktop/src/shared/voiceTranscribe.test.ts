import { describe, expect, it } from 'vitest';
import { parseVoxtypeOutput } from './voiceTranscribe';

describe('parseVoxtypeOutput', () => {
  it('keeps only the transcript from a real voxtype run', () => {
    const stdout = [
      'Loading audio file: "/tmp/kepler-voice-x/seg.wav"',
      'Audio format: 16000 Hz, 1 channel(s), Int',
      'Processing 74880 samples (4.68s)...',
      '2026-12-16T08:38:06.971114Z  INFO voxtype: Using subprocess-isolated whisper transcription (gpu_isolation=true)',
      '',
      'Hey Kepler, open the settings. What time is it?',
      '',
    ].join('\n');
    expect(parseVoxtypeOutput(stdout)).toBe('Hey Kepler, open the settings. What time is it?');
  });

  it('joins a wrapped transcript and drops progress noise', () => {
    const stdout = 'Processing 16000 samples (1.00s)...\nfirst part\nsecond part\n';
    expect(parseVoxtypeOutput(stdout)).toBe('first part second part');
  });

  it('returns empty for a silent or failed run', () => {
    expect(parseVoxtypeOutput('Audio format: 16000 Hz\nProcessing 0 samples (0.00s)...\n')).toBe('');
    expect(parseVoxtypeOutput('')).toBe('');
  });
});
