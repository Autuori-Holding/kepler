// Segment audio helpers for the local (voxtype) transcription path: turn one recorded
// segment into the 16 kHz mono WAV the transcriber accepts, and measure its level so
// silence never reaches the (per-call, model-loading) transcriber.

/** RMS level of mono samples, 0 for silence up to about 1 for a loud signal. */
export function rmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / samples.length);
}

/** Encodes mono float samples as a 16-bit PCM WAV at the given sample rate. */
export function encodeWavPcm16(samples: Float32Array, sampleRate = 16_000): ArrayBuffer {
  const bytesPerSample = 2;
  const dataBytes = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * bytesPerSample, Math.round(clamped * 32767), true);
  }
  return buffer;
}

/**
 * Decodes a recorded segment (any container the browser produced) and resamples it to
 * mono 16 kHz samples through an offline context, whatever the source rate was.
 */
export async function decodeSegmentToMono16k(blob: Blob): Promise<Float32Array> {
  const bytes = await blob.arrayBuffer();
  const probe = new OfflineAudioContext(1, 1, 16_000);
  const decoded = await probe.decodeAudioData(bytes.slice(0));
  const frames = Math.max(1, Math.round(decoded.duration * 16_000));
  const offline = new OfflineAudioContext(1, frames, 16_000);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}
