import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserWindow } from 'electron';
import { ipcHandle } from './guard';
import { parseVoxtypeOutput } from '../shared/voiceTranscribe';

const MAX_WAV_BASE64 = 12 * 1024 * 1024;
const TIMEOUT_MS = 120_000;

function voxtypeBinary(): string {
  const fromEnv = process.env.KEPLER_VOXTYPE_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  if (existsSync('/usr/bin/voxtype')) return '/usr/bin/voxtype';
  return 'voxtype';
}

function runTranscribe(file: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(voxtypeBinary(), ['transcribe', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Voice transcription timed out'));
    }, TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > 1_000_000) stdout = stdout.slice(-1_000_000);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Voxtype could not start: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const last = stderr.trim().split('\n').pop();
        reject(new Error(`Voxtype failed (${code})${last ? `: ${last}` : ''}`));
        return;
      }
      resolvePromise(parseVoxtypeOutput(stdout));
    });
  });
}

/**
 * Local speech-to-text for the composer's voice segments: the renderer records a
 * segment, this handler writes it as WAV and lets voxtype (local whisper) transcribe
 * it. Nothing leaves the machine. Only the main window may ask.
 */
export function registerVoiceTranscribe(isMain: (window: BrowserWindow | null) => boolean): void {
  ipcHandle('voice:transcribe', async (event, wavBase64: unknown) => {
    if (!isMain(BrowserWindow.fromWebContents(event.sender))) {
      throw new Error('Voice transcription is available in the main window.');
    }
    if (typeof wavBase64 !== 'string' || wavBase64.length === 0 || wavBase64.length > MAX_WAV_BASE64) {
      throw new Error('Invalid voice segment');
    }
    const wav = Buffer.from(wavBase64, 'base64');
    if (wav.length < 44 || wav.subarray(0, 4).toString() !== 'RIFF') {
      throw new Error('Invalid voice segment');
    }
    const dir = await mkdtemp(join(tmpdir(), 'kepler-voice-'));
    const file = join(dir, `${randomUUID()}.wav`);
    try {
      await writeFile(file, wav);
      return await runTranscribe(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
