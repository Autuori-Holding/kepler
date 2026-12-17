import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = { relaunch: vi.fn(), quit: vi.fn(), exit: vi.fn() };
const flushStorageData = vi.fn();
vi.mock('electron', () => ({ app, BrowserWindow: { getAllWindows: () => [] }, session: { defaultSession: { flushStorageData } } }));

const { BUILD_ID_FILE, installedBuild, restartToUpdate, updateReady, watchBuild, watchesBuild } = await import('./bundle');

const RUNNING = 'b3c1e0d2-7a4f-4e8b-9c2d-1f0e5a6b7c8d';
const NEXT = '9f8e7d6c-5b4a-4321-8fed-cba987654321';
const resources = join('/Applications', 'kepler.app', 'Contents', 'Resources');
const file = join(resources, BUILD_ID_FILE);

/** The installed bundle as the watcher reads it: a build id, or nothing there (mid-swap). */
function disk(id: string | null) {
  const state = { id };
  const read = (path: string): string => {
    if (path !== file || state.id === null) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT' });
    return `${state.id}\n`;
  };
  return { state, read };
}

describe('installed build', () => {
  it('reads the id beside app.asar, and null when there is none to read', () => {
    expect(installedBuild(resources, disk(RUNNING).read)).toBe(RUNNING);
    expect(installedBuild(resources, disk(null).read)).toBeNull();
    expect(installedBuild(resources, () => '')).toBeNull();
    expect(installedBuild(resources, () => '<half written')).toBeNull();
  });

  it('is ready only for a different build', () => {
    expect(updateReady(false, RUNNING, RUNNING)).toBe(false);
    expect(updateReady(false, RUNNING, NEXT)).toBe(true);
    expect(updateReady(true, RUNNING, RUNNING)).toBe(false);
  });

  it('keeps what it knew while the bundle is missing mid-swap', () => {
    expect(updateReady(false, RUNNING, null)).toBe(false);
    expect(updateReady(true, RUNNING, null)).toBe(true);
  });

  it('never looks in a development run, without an id, or when the updater owns updates', () => {
    expect(watchesBuild(true, RUNNING, false)).toBe(true);
    expect(watchesBuild(false, RUNNING, false)).toBe(false);
    expect(watchesBuild(true, '', false)).toBe(false);
    expect(watchesBuild(true, RUNNING, true)).toBe(false);
  });
});

describe('watching the installed bundle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('stays quiet while the same build is installed, however often it looks', () => {
    const { read } = disk(RUNNING), onChange = vi.fn();
    const w = watchBuild(RUNNING, resources, onChange, read);
    w.check();
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(onChange).not.toHaveBeenCalled();
    w.stop();
  });

  it('flags a different build on the next focus, or within 5 minutes', () => {
    const a = disk(RUNNING), onFocus = vi.fn();
    const focused = watchBuild(RUNNING, resources, onFocus, a.read);
    a.state.id = NEXT;
    focused.check();
    expect(onFocus).toHaveBeenCalledExactlyOnceWith(true);
    focused.stop();

    const b = disk(RUNNING), onTimer = vi.fn();
    const timed = watchBuild(RUNNING, resources, onTimer, b.read);
    b.state.id = NEXT;
    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    expect(onTimer).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTimer).toHaveBeenCalledExactlyOnceWith(true);
    timed.stop();
  });

  it('survives a swap: no flag and no throw while the bundle is gone, then the new build flags', () => {
    const { state, read } = disk(RUNNING), onChange = vi.fn();
    const w = watchBuild(RUNNING, resources, onChange, read);
    state.id = null;
    expect(() => w.check()).not.toThrow();
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(onChange).not.toHaveBeenCalled();
    state.id = NEXT;
    w.check();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);
    state.id = null;
    w.check();
    expect(onChange).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('clears the flag when the running build is put back', () => {
    const { state, read } = disk(NEXT), onChange = vi.fn();
    const w = watchBuild(RUNNING, resources, onChange, read);
    expect(onChange).toHaveBeenLastCalledWith(true);
    state.id = RUNNING;
    w.check();
    expect(onChange).toHaveBeenLastCalledWith(false);
    w.stop();
  });
});

describe('restart to update', () => {
  it('saves storage, relaunches and quits, leaving anyway if the quit is held up', () => {
    vi.useFakeTimers();
    restartToUpdate();
    expect(flushStorageData).toHaveBeenCalled();
    expect(app.relaunch).toHaveBeenCalledOnce();
    expect(app.quit).toHaveBeenCalledOnce();
    expect(app.exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(app.exit).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });
});
