import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userData = '';
let resources = '';
let encryption = { available: true, fails: false, backend: 'gnome_libsecret' };
let packaged = true;
const platform = process.platform;
const runOn = (os: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: os, configurable: true });

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return packaged;
    },
    getPath: () => userData,
  },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => encryption.available,
    getSelectedStorageBackend: () => encryption.backend,
    encryptString: (value: string) => {
      if (encryption.fails) throw new Error('Keychain denied');
      return Buffer.from(`sealed:${value}`);
    },
    decryptString: (buf: Buffer) => {
      const text = buf.toString();
      if (encryption.fails || !text.startsWith('sealed:')) throw new Error('Keychain denied');
      return text.slice('sealed:'.length);
    },
  },
}));

const keyFile = () => join(userData, 'access-key');
const settingsFile = () => join(userData, 'settings.json');
const stored = () => JSON.parse(readFileSync(settingsFile(), 'utf8')) as Record<string, unknown>;

async function launch(signed: boolean) {
  if (signed) writeFileSync(join(resources, 'keychain'), '');
  else rmSync(join(resources, 'keychain'), { force: true });
  vi.resetModules();
  const config = await import('./config');
  config.loadSettings();
  await config.prepareSealing();
  return config;
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'yoji-config-'));
  resources = mkdtempSync(join(tmpdir(), 'yoji-resources-'));
  Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
  encryption = { available: true, fails: false, backend: 'gnome_libsecret' };
  packaged = true;
  runOn('darwin');
  writeFileSync(settingsFile(), JSON.stringify({ convexUrl: 'https://example.convex.cloud' }));
});

afterEach(() => {
  runOn(platform);
  rmSync(userData, { recursive: true, force: true });
  rmSync(resources, { recursive: true, force: true });
});

describe('upgrading from the shared access key', () => {
  const legacy = { convexUrl: 'https://example.convex.cloud', theme: 'dark', accessKeyEnc: Buffer.from('sealed:k-123').toString('base64'), accessKeyPlain: 'k-123' };

  it('deletes accessKeyEnc, accessKeyPlain and the access-key file on the first launch, keeping the other settings', async () => {
    writeFileSync(settingsFile(), JSON.stringify(legacy));
    writeFileSync(keyFile(), 'k-123', { mode: 0o600 });
    const config = await launch(true);
    expect(stored()).toEqual({ convexUrl: 'https://example.convex.cloud', shortcut: 'Control+Space', launchAtLogin: true, notifications: true, inboxNotifications: true, theme: 'dark' });
    expect(existsSync(keyFile())).toBe(false);
    expect(config.isFirstRun()).toBe(false);
    expect(config.settings()).toMatchObject({ convexUrl: 'https://example.convex.cloud', theme: 'dark' });
    expect(config.settings()).not.toHaveProperty('accessKey');
    expect(config).not.toHaveProperty('accessKey');
    expect(JSON.stringify(config.settings())).not.toMatch(/k-123/);
  });

  it('cleans up on unsigned builds and when the Keychain refuses, since it needs nothing decrypted', async () => {
    encryption.fails = true;
    writeFileSync(settingsFile(), JSON.stringify(legacy));
    writeFileSync(keyFile(), 'k-123', { mode: 0o600 });
    await launch(false);
    expect(stored()).not.toHaveProperty('accessKeyEnc');
    expect(stored()).not.toHaveProperty('accessKeyPlain');
    expect(existsSync(keyFile())).toBe(false);
  });

  it('deletes a key file left without settings.json, and then runs as a first run', async () => {
    rmSync(settingsFile());
    writeFileSync(keyFile(), 'k-123', { mode: 0o600 });
    const config = await launch(true);
    expect(existsSync(keyFile())).toBe(false);
    expect(config.isFirstRun()).toBe(true);
  });

  it('leaves a settings file with no key untouched', async () => {
    const before = readFileSync(settingsFile(), 'utf8');
    await launch(true);
    expect(readFileSync(settingsFile(), 'utf8')).toBe(before);
  });

  it('never writes a key back', async () => {
    writeFileSync(settingsFile(), JSON.stringify(legacy));
    const config = await launch(true);
    config.saveSettings({ theme: 'light' });
    expect(readFileSync(settingsFile(), 'utf8')).not.toMatch(/accessKey|k-123/);
    expect(existsSync(keyFile())).toBe(false);
  });
});

describe('secret storage on Windows and Linux', () => {
  it('seals with DPAPI on Windows without the Mac marker', async () => {
    runOn('win32');
    const config = await launch(false);
    expect(config.sealing()).toBe(true);
    expect(config.secretsInFile()).toBe(false);
  });

  it('seals on Linux only with a real keyring', async () => {
    runOn('linux');
    for (const backend of ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) {
      encryption.backend = backend;
      const config = await launch(false);
      expect(config.sealing()).toBe(true);
      expect(config.secretsInFile()).toBe(false);
    }
  });

  it('says secrets sit in files on Linux with no keyring (basic_text, unknown or no safeStorage)', async () => {
    runOn('linux');
    for (const [backend, available] of [['basic_text', true], ['unknown', true], ['gnome_libsecret', false]] as const) {
      Object.assign(encryption, { backend, available });
      const config = await launch(false);
      expect(config.sealing()).toBe(false);
      expect(config.secretsInFile()).toBe(true);
    }
  });

  it('deletes an old access key on Windows and Linux too, sealed or in its file', async () => {
    for (const os of ['win32', 'linux'] as const) {
      runOn(os);
      writeFileSync(settingsFile(), JSON.stringify({ convexUrl: 'https://example.convex.cloud', accessKeyEnc: Buffer.from('sealed:k-123').toString('base64') }));
      writeFileSync(keyFile(), 'k-123', { mode: 0o600 });
      const config = await launch(false);
      expect(stored()).not.toHaveProperty('accessKeyEnc');
      expect(stored().convexUrl).toBe('https://example.convex.cloud');
      expect(existsSync(keyFile())).toBe(false);
      expect(JSON.stringify(config.settings())).not.toContain('k-123');
    }
  });

  it('says secrets sit in files on a packaged Mac build without a Developer ID, and not on a signed one', async () => {
    const adHoc = await launch(false);
    expect(adHoc.sealing()).toBe(false);
    expect(adHoc.secretsInFile()).toBe(true);
    const signed = await launch(true);
    expect(signed.sealing()).toBe(true);
    expect(signed.secretsInFile()).toBe(false);
  });

  it('says nothing on a Mac running yoji from source (pnpm dev)', async () => {
    packaged = false;
    expect((await launch(true)).secretsInFile()).toBe(false);
    expect((await launch(false)).secretsInFile()).toBe(false);
  });
});

describe('the Claude Code and Codex settings an older build kept', () => {
  it('deletes them from settings.json on launch and keeps everything else', async () => {
    writeFileSync(settingsFile(), JSON.stringify({ convexUrl: 'https://example.convex.cloud', localAgents: true, connectedAgents: ['claude'], agentFolders: { claude: '/Users/sam/code' } }));
    const config = await launch(false);
    expect(stored()).not.toHaveProperty('localAgents');
    expect(stored()).not.toHaveProperty('connectedAgents');
    expect(stored()).not.toHaveProperty('agentFolders');
    expect(config.settings().convexUrl).toBe('https://example.convex.cloud');
  });
});
