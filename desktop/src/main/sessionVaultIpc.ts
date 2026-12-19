import { app, BrowserWindow, safeStorage } from 'electron';
import { join } from 'node:path';
import { controlPlaneAuthOrigin } from './controlPlaneCredential';
import { ipcHandle } from './guard';
import { createSessionVault, type VaultCrypto } from './sessionVault';

const keyring: VaultCrypto = {
  available() {
    if (!safeStorage.isEncryptionAvailable()) return false;
    // On Linux without a keyring Electron falls back to a fixed password: that protects nothing.
    const backend = (safeStorage as { getSelectedStorageBackend?: () => string }).getSelectedStorageBackend?.();
    return backend !== 'basic_text';
  },
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (blob) => safeStorage.decryptString(blob),
};

/**
 * The saved desktop session. The control plane it belongs to is read here, never taken from the page, so
 * a page cannot ask for the session of one server under the name of another.
 */
export function registerSessionVault(isMain: (window: BrowserWindow | null) => boolean): void {
  const vault = createSessionVault(join(app.getPath('userData'), 'session.bin.json'), keyring);
  const origin = (): string | null => controlPlaneAuthOrigin(process.env);
  const mainOnly = (sender: Electron.WebContents): void => {
    if (!isMain(BrowserWindow.fromWebContents(sender))) throw new Error('The session is available in the main window.');
  };

  ipcHandle('session-vault:load', ({ sender }) => {
    mainOnly(sender);
    const where = origin();
    return where ? vault.load(where) : null;
  });
  ipcHandle('session-vault:save', ({ sender }, token: unknown) => {
    mainOnly(sender);
    const where = origin();
    return typeof token === 'string' && where ? vault.save(where, token) : false;
  });
  ipcHandle('session-vault:clear', ({ sender }) => {
    mainOnly(sender);
    vault.clear();
  });
}
