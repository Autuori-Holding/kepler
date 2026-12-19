import { describe, expect, it } from 'vitest';
import { chooseLinuxKeyring, createSessionVault, type VaultCrypto, type VaultFiles } from './sessionVault';

const TOKEN = 'sessionTokenForTests0123456789abcd';
const ORIGIN = 'https://kepler.example.com';

/** A keyring that "encrypts" by reversing, so a test can tell the plain token from what is stored. */
const keyring = (available = true): VaultCrypto => ({
  available: () => available,
  encrypt: (plain) => Buffer.from([...plain].reverse().join('')),
  decrypt: (blob) => [...blob.toString()].reverse().join(''),
});

function memoryFiles(initial: Record<string, string> = {}): VaultFiles & { disk: Record<string, string> } {
  const disk = { ...initial };
  return {
    disk,
    read: (path) => disk[path] ?? null,
    write: (path, text) => {
      disk[path] = text;
    },
    remove: (path) => {
      delete disk[path];
    },
  };
}

describe('the saved desktop session', () => {
  it('comes back at the next launch, for the control plane it was saved for', () => {
    const files = memoryFiles();
    const vault = createSessionVault('/data/session', keyring(), files);
    expect(vault.save(ORIGIN, TOKEN)).toBe(true);
    expect(createSessionVault('/data/session', keyring(), files).load(ORIGIN)).toBe(TOKEN);
  });

  it('never writes the token in the clear', () => {
    const files = memoryFiles();
    createSessionVault('/data/session', keyring(), files).save(ORIGIN, TOKEN);
    expect(files.disk['/data/session']).not.toContain(TOKEN);
  });

  it('is not handed to another control plane, and is kept for the one it belongs to', () => {
    const files = memoryFiles();
    const vault = createSessionVault('/data/session', keyring(), files);
    vault.save(ORIGIN, TOKEN);
    expect(vault.load('https://other.example.com')).toBeNull();
    expect(vault.load(ORIGIN)).toBe(TOKEN);
  });

  it('is gone after sign-out', () => {
    const files = memoryFiles();
    const vault = createSessionVault('/data/session', keyring(), files);
    vault.save(ORIGIN, TOKEN);
    vault.clear();
    expect(vault.load(ORIGIN)).toBeNull();
    expect(files.disk['/data/session']).toBeUndefined();
  });

  it('writes nothing without a keyring that protects it', () => {
    const files = memoryFiles();
    const vault = createSessionVault('/data/session', keyring(false), files);
    expect(vault.save(ORIGIN, TOKEN)).toBe(false);
    expect(files.disk).toEqual({});
  });

  it('refuses a value that is not a session token', () => {
    const vault = createSessionVault('/data/session', keyring(), memoryFiles());
    for (const bad of ['', 'short', 'has space in it which is long enough', `${TOKEN}\n`, 'a'.repeat(300)]) {
      expect(vault.save(ORIGIN, bad)).toBe(false);
    }
    expect(vault.save('', TOKEN)).toBe(false);
  });

  it('treats a damaged file as no session and removes it', () => {
    const damaged = memoryFiles({ '/data/session': '{not json' });
    expect(createSessionVault('/data/session', keyring(), damaged).load(ORIGIN)).toBeNull();
    expect(damaged.disk['/data/session']).toBeUndefined();
  });

  it('keeps a file the keyring cannot open right now, and removes one that opens to something else', () => {

    const files = memoryFiles();
    createSessionVault('/data/session', keyring(), files).save(ORIGIN, TOKEN);
    const broken: VaultCrypto = {
      available: () => true,
      encrypt: () => Buffer.alloc(0),
      decrypt: () => {
        throw new Error('another account');
      },
    };
    expect(createSessionVault('/data/session', broken, files).load(ORIGIN)).toBeNull();
    expect(files.disk['/data/session']).toBeDefined();

    const wrong: VaultCrypto = { ...keyring(), decrypt: () => 'not a session token!' };
    expect(createSessionVault('/data/session', wrong, files).load(ORIGIN)).toBeNull();
    expect(files.disk['/data/session']).toBeUndefined();
  });

  it('keeps the file while the keyring is locked, so the session returns when it opens', () => {
    const files = memoryFiles();
    createSessionVault('/data/session', keyring(), files).save(ORIGIN, TOKEN);
    expect(createSessionVault('/data/session', keyring(false), files).load(ORIGIN)).toBeNull();
    expect(files.disk['/data/session']).toBeDefined();
    expect(createSessionVault('/data/session', keyring(), files).load(ORIGIN)).toBe(TOKEN);
  });
});

describe('the Linux keyring', () => {
  const line = (named: string[] = []) => {
    const set = new Map<string, string | undefined>(named.map((name) => [name, 'given']));
    return {
      set,
      hasSwitch: (name: string) => set.has(name),
      appendSwitch: (name: string, value?: string) => void set.set(name, value),
    };
  };

  it('asks for the Secret Service when the launch named no store', () => {
    const commandLine = line();
    chooseLinuxKeyring('linux', commandLine);
    expect(commandLine.set.get('password-store')).toBe('gnome-libsecret');
  });

  it('leaves a store the person chose, and other systems, alone', () => {
    const chosen = line(['password-store']);
    chooseLinuxKeyring('linux', chosen);
    expect(chosen.set.get('password-store')).toBe('given');
    for (const platform of ['darwin', 'win32']) {
      const other = line();
      chooseLinuxKeyring(platform, other);
      expect(other.set.size).toBe(0);
    }
  });
});
