// The desktop app's session, kept between launches.
//
// The browser stays signed in because it keeps a cookie. The desktop app talks to the control plane
// through the main process and has no cookie, so its session used to live in the page's memory only
// and every launch asked for the password again. Here the session token is written to a file in the
// app's data folder, encrypted by the operating system's keyring (Electron `safeStorage`), and read
// back at the next launch. It is removed only when the person signs out or the server says the
// session is over; a server that cannot be reached does not sign anyone out.
//
// What this protects: the file alone (a backup, a copied folder, another account) is useless without
// the keyring. What it does not: another program running as the same user can ask an unlocked
// keyring for the key, as it could read the browser's cookies. Nothing is written when the keyring
// cannot be trusted, because a plain-text fallback would leave the session open to everyone. The
// token is never logged, and the server ends every session half a year after sign-in.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A session token as the server issues it: letters and digits. */
const TOKEN = /^[A-Za-z0-9]{16,256}$/;

export interface VaultCrypto {
  /** True only when the keyring really protects the value (not the plain-text fallback). */
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(blob: Buffer): string;
}

export interface VaultFiles {
  read(path: string): string | null;
  /** Writes atomically with mode 0600. */
  write(path: string, text: string): void;
  remove(path: string): void;
}

export interface SessionVault {
  /** The saved token for this control plane, or null. A file for another control plane is left alone. */
  load(origin: string): string | null;
  /** Returns false when nothing was written (no trustworthy keyring, or not a token). */
  save(origin: string, token: string): boolean;
  clear(): void;
}

interface Stored {
  v: 1;
  origin: string;
  blob: string;
}

export const nodeFiles: VaultFiles = {
  read(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  write(path, text) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  },
  remove(path) {
    rmSync(path, { force: true });
  },
};

function parse(text: string | null): Stored | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as Partial<Stored>;
    if (value.v === 1 && typeof value.origin === 'string' && typeof value.blob === 'string') return value as Stored;
  } catch {
    // A damaged file is the same as none.
  }
  return null;
}

export function createSessionVault(path: string, crypto: VaultCrypto, files: VaultFiles = nodeFiles): SessionVault {
  return {
    load(origin) {
      const text = files.read(path);
      const stored = parse(text);
      if (!stored) {
        // A file that is there but not ours never becomes readable: remove it.
        if (text !== null) files.remove(path);
        return null;
      }
      if (stored.origin !== origin) return null;
      if (!crypto.available()) return null;
      try {
        const token = crypto.decrypt(Buffer.from(stored.blob, 'base64'));
        if (TOKEN.test(token)) return token;
      } catch {
        // A locked keyring fails the same way as a changed one: keep the file, so the session comes
        // back when the keyring opens. The next sign-in overwrites it.
        return null;
      }
      // Decrypted, but not a token: nothing will ever make it one.
      files.remove(path);
      return null;
    },
    save(origin, token) {
      if (!TOKEN.test(token) || !origin || !crypto.available()) return false;
      try {
        const stored: Stored = { v: 1, origin, blob: crypto.encrypt(token).toString('base64') };
        files.write(path, JSON.stringify(stored));
        return true;
      } catch {
        return false;
      }
    },
    clear() {
      files.remove(path);
    },
  };
}

/**
 * Electron picks the Linux keyring from the desktop name, and on a tiling window manager it finds none
 * and settles for a fixed password, which protects nothing (so nothing would be saved). The Secret
 * Service (GNOME Keyring, KeePassXC, KWallet's bridge) is on the session bus either way, so ask for it,
 * unless the launch already named a store.
 */
export function chooseLinuxKeyring(
  platform: string,
  commandLine: { hasSwitch(name: string): boolean; appendSwitch(name: string, value?: string): void },
): void {
  if (platform !== 'linux' || commandLine.hasSwitch('password-store')) return;
  commandLine.appendSwitch('password-store', 'gnome-libsecret');
}
