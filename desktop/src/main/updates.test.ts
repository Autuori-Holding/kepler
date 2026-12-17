import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('electron-updater', () => ({ autoUpdater: {} }));

const { followUpdates, fromVersionTag, updatesOn } = await import('./updates');

const reader = (files: Record<string, string>) => (path: string) => files[path] ?? null;

describe('auto-update', () => {
  it('is on only for a packaged build that carries app-update.yml', () => {
    const resources = join('/App', 'Contents', 'Resources');
    const read = reader({ [join(resources, 'app-update.yml')]: 'provider: github' });
    expect(updatesOn(true, resources, read, 'darwin')).toBe(true);
    expect(updatesOn(false, resources, read, 'darwin')).toBe(false);
    expect(updatesOn(true, join('/Other', 'Resources'), read, 'darwin')).toBe(false);
  });

  it('stays off on Windows while the preview ships without app-update.yml', () => {
    const resources = join('C:', 'kepler', 'resources');
    expect(updatesOn(true, resources, reader({}), 'win32')).toBe(false);
  });

  it('stays off on Linux, even for a package that carries app-update.yml', () => {
    const resources = join('/opt', 'kepler', 'resources');
    const feed = { [join(resources, 'app-update.yml')]: 'channel: preview' };
    expect(updatesOn(true, resources, reader(feed), 'linux')).toBe(false);
    expect(updatesOn(true, resources, reader({ ...feed, [join(resources, 'package-type')]: 'deb\n' }), 'linux')).toBe(false);
  });
});

describe('which updates download', () => {
  it('takes an update only from the tag of its own version', () => {
    expect(fromVersionTag({ version: '0.2.1', tag: 'v0.2.1' } as never)).toBe(true);
    expect(fromVersionTag({ version: '0.2.1', tag: 'hotfix' } as never)).toBe(false);
    expect(fromVersionTag({ version: '9.9.9', tag: 'v0.2.1' } as never)).toBe(false);
    expect(fromVersionTag({ version: '0.2.1', tag: '0.2.1' } as never)).toBe(false);
    expect(fromVersionTag({ version: '0.2.1' } as never)).toBe(false);
  });

  function follow() {
    const updater = Object.assign(new EventEmitter(), { autoDownload: true, downloadUpdate: vi.fn(async () => []) });
    const notify = vi.fn();
    followUpdates(updater as never, notify);
    return { updater, notify };
  }

  it('turns off automatic downloads and downloads an update from its version tag', () => {
    const { updater } = follow();
    expect(updater.autoDownload).toBe(false);
    updater.emit('update-available', { version: '0.2.1', tag: 'v0.2.1', files: [] });
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('ignores an update that GitHub calls latest under any other tag', () => {
    const { updater } = follow();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    updater.emit('update-available', { version: '9.9.9', tag: 'totally-not-a-release', files: [] });
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ignoring update 9.9.9'));
    warn.mockRestore();
  });

  it('says once a downloaded update is ready', () => {
    const { updater, notify } = follow();
    updater.emit('update-downloaded', { version: '0.2.1' });
    expect(notify).toHaveBeenCalledWith('0.2.1');
  });
});
