import { describe, expect, it } from 'vitest';
import { encodeWavPcm16, rmsLevel } from './voiceAudio';

describe('voice audio helpers', () => {
  it('encodes a valid 16 kHz mono WAV header', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const wav = encodeWavPcm16(samples);
    const view = new DataView(wav);
    const text = (from: number, to: number) =>
      String.fromCharCode(...new Uint8Array(wav, from, to - from));
    expect(text(0, 4)).toBe('RIFF');
    expect(text(8, 12)).toBe('WAVE');
    expect(text(36, 40)).toBe('data');
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
    expect(view.getInt16(44, true)).toBe(0);
    expect(view.getInt16(44 + 2, true)).toBe(Math.round(0.5 * 32767));
    expect(view.getInt16(44 + 6, true)).toBe(32767);
    expect(view.getInt16(44 + 8, true)).toBe(-32767);
  });

  it('measures silence as zero and speech as clearly above the gate', () => {
    expect(rmsLevel(new Float32Array([]))).toBe(0);
    expect(rmsLevel(new Float32Array([0, 0, 0]))).toBe(0);
    expect(rmsLevel(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect(rmsLevel(new Float32Array([0.001, -0.001]))).toBeLessThan(0.008);
  });
});
