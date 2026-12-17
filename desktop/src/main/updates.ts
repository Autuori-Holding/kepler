// Auto-update for official Mac releases. Only a build from the release workflow ships app-update.yml: electron-builder
// writes it when KEPLER_RELEASE=1 gives it a publish target (electron-builder.cjs). Local and private builds have no
// such file, so they never check for updates and a public release can never replace them.
// The Windows and Linux previews have no publish target, so they never carry the file: nothing would check who made an
// update for them, since the feed's sha512 comes from the same release as the download.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, Notification } from 'electron';
import { autoUpdater, type UpdateInfo } from 'electron-updater';

const EVERY = 6 * 60 * 60 * 1000;

const readOrNull = (path: string): string | null => (existsSync(path) ? readFileSync(path, 'utf8') : null);

/** Whether this build checks GitHub Releases for updates. */
export function updatesOn(
  packaged: boolean,
  resources: string,
  read: (path: string) => string | null = readOrNull,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return packaged && platform !== 'linux' && read(join(resources, 'app-update.yml')) !== null;
}

/**
 * Whether an update comes from the release tag of its own version, v<version>. GitHub's provider follows whichever
 * release GitHub calls latest, whatever its tag, and names that tag in the update info; only v* tags are protected.
 */
export const fromVersionTag = (info: UpdateInfo & { tag?: string }): boolean => info.tag === `v${info.version}`;

type Updater = Pick<typeof autoUpdater, 'autoDownload' | 'on' | 'downloadUpdate'>;

/** Downloads an update only from its version's tag, and says once it's ready. */
export function followUpdates(updater: Updater, notify: (version: string) => void): void {
  updater.autoDownload = false;
  updater.on('update-available', (info: UpdateInfo & { tag?: string }) => {
    if (!fromVersionTag(info)) {
      console.warn(`Kepler: ignoring update ${info.version}, published under the tag ${info.tag ?? 'none'}, not v${info.version}`);
      return;
    }
    void updater.downloadUpdate().catch((e: unknown) => console.warn('Kepler: update download failed', e));
  });
  updater.on('update-downloaded', (info: UpdateInfo) => notify(info.version));
}

/** Checks now and every 6 hours. A downloaded update installs when Kepler quits, and a notification says once it's ready. */
export function startUpdates(): void {
  if (!updatesOn(app.isPackaged, process.resourcesPath)) return;
  followUpdates(autoUpdater, (version) =>
    new Notification({
      title: 'A new update is ready to install',
      body: `${app.name} version ${version} has been downloaded and will be automatically installed on exit`,
    }).show(),
  );
  const check = (): void => void autoUpdater.checkForUpdates().catch((e: unknown) => console.warn('Kepler: update check failed', e));
  check();
  setInterval(check, EVERY);
}
