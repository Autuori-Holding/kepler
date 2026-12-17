import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Electron's BrowserWindow, mocked with macOS's async fullscreen: setFullScreen starts the animation, finish() ends it. */
class FakeBrowserWindow extends EventEmitter {
  static all: FakeBrowserWindow[] = [];
  static getAllWindows = () => FakeBrowserWindow.all;
  /** Whether new windows start out still loading their page. */
  static loading = false;
  fullScreen = false;
  visible = false;
  destroyed = false;
  loading = FakeBrowserWindow.loading;
  calls: string[] = [];
  private target: boolean | null = null;
  webContents = Object.assign(new EventEmitter(), { isLoading: () => this.loading, send: vi.fn(), setWindowOpenHandler: vi.fn() });
  constructor(public opts: Record<string, unknown>) {
    super();
    FakeBrowserWindow.all.push(this);
  }
  isFullScreen = () => this.fullScreen;
  isVisible = () => this.visible;
  isDestroyed = () => this.destroyed;
  destroy = () => void (this.destroyed = true);
  setAlwaysOnTop = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  isMinimized = () => false;
  hide = () => {
    this.calls.push(`hide fullScreen=${this.fullScreen}`);
    this.visible = false;
  };
  show = () => {
    this.calls.push('show');
    this.visible = true;
  };
  focus = vi.fn();
  restore = vi.fn();
  loadURL = vi.fn();
  setFullScreen = (on: boolean) => {
    this.calls.push(`setFullScreen(${on})`);
    if (on !== this.fullScreen) this.target = on;
  };
  finish() {
    if (this.target === null) return;
    this.fullScreen = this.target;
    this.target = null;
    this.emit(this.fullScreen ? 'enter-full-screen' : 'leave-full-screen');
  }
  /** What the red button and ⌘W do: Electron emits 'close', and the window closes unless a handler prevents it. */
  close() {
    let prevented = false;
    this.emit('close', { preventDefault: () => (prevented = true) });
    if (!prevented) this.calls.push('closed');
  }
}

const app = new EventEmitter() as EventEmitter & { isPackaged: boolean };
app.isPackaged = true;
vi.mock('electron', () => ({
  app,
  BrowserWindow: FakeBrowserWindow,
  nativeTheme: { shouldUseDarkColors: false },
  screen: { getAllDisplays: () => [], getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1512, height: 920 } }) },
  shell: { openExternal: vi.fn() },
}));
vi.mock('./config', () => ({ savedBounds: () => undefined, saveBounds: vi.fn() }));
vi.mock('./media', () => ({ mediaActions: vi.fn() }));
vi.mock('./trayHost', () => ({ trayHost: async () => true }));

const { atLeast, closeWindows, dropPosition, fitFlight, mainWindow, openWindows, reloadPages, showMain, warmWindows, widened } = await import('./windows');

describe('reloadPages', () => {
  it('reloads the windows on Kepler’s page, so they load the new deployment’s policy, and nothing else', () => {
    const page = (url: string, destroyed = false) => ({ isDestroyed: () => destroyed, webContents: { getURL: () => url, reload: vi.fn() } });
    const pages = [page('app://kepler/index.html#/main'), page('app://kepler/index.html#/quick'), page('app://kepler/blank.html'), page('https://example.com/'), page('app://kepler/index.html#/main', true)];
    const before = FakeBrowserWindow.all;
    FakeBrowserWindow.all = pages as never;
    try {
      reloadPages();
    } finally {
      FakeBrowserWindow.all = before;
    }
    expect(pages.map((p) => p.webContents.reload.mock.calls.length)).toEqual([1, 1, 0, 0, 0]);
  });
});

describe('the tray dropdown opens beside its icon, on screen', () => {
  it('on the Mac, under the menu bar item and right-aligned to it, exactly as before', () => {
    const area = { x: 0, y: 25, width: 1512, height: 920 }, item = { x: 1200, y: 0, width: 40, height: 24 };
    expect(dropPosition(item, area, 300)).toEqual({ x: 1240 - 332, y: 28, above: false });
    expect(dropPosition({ ...item, x: 1490 }, area, 300).x).toBe(1512 - 332 - 8);
  });

  it('on Windows, above a taskbar at the bottom, and never past the screen’s right edge', () => {
    const area = { x: 0, y: 0, width: 1920, height: 1032 }, icon = { x: 1700, y: 1040, width: 24, height: 40 };
    expect(dropPosition(icon, area, 300)).toEqual({ x: 1724 - 332, y: 1040 - 300 - 4, above: true });
    expect(dropPosition({ ...icon, x: 1890 }, area, 300).x).toBe(1920 - 332 - 8);
  });

  it('beside a taskbar on the left or right, with its bottom at the icon', () => {
    const left = { x: 48, y: 0, width: 1872, height: 1080 }, right = { x: 0, y: 0, width: 1872, height: 1080 };
    expect(dropPosition({ x: 12, y: 900, width: 24, height: 24 }, left, 300)).toEqual({ x: 40, y: 624, above: false });
    expect(dropPosition({ x: 1884, y: 900, width: 24, height: 24 }, right, 300)).toEqual({ x: 1884 - 332 - 4, y: 624, above: false });
  });

  it('under a taskbar at the top, like the Mac', () => {
    expect(dropPosition({ x: 1700, y: 0, width: 24, height: 40 }, { x: 0, y: 40, width: 1920, height: 1040 }, 300)).toEqual({ x: 1724 - 332, y: 44, above: false });
  });
});

describe('Mac: the main window closes to the menu bar without a black fullscreen Space', () => {
  let w: FakeBrowserWindow;
  beforeEach(() => {
    w = mainWindow() as unknown as FakeBrowserWindow;
    w.calls = [];
    if (w.fullScreen) {
      w.setFullScreen(false);
      w.finish();
    }
    showMain();
    w.calls = [];
  });

  it('the red button or ⌘W in fullscreen leaves fullscreen, then hides', () => {
    w.setFullScreen(true);
    w.finish();
    w.calls = [];
    w.close();
    expect(w.calls).toEqual(['setFullScreen(false)']);
    expect(w.visible).toBe(true);
    w.finish();
    expect(w.calls).toEqual(['setFullScreen(false)', 'hide fullScreen=false']);
  });

  it('the Dock or the shortcut brings it back in fullscreen', () => {
    w.setFullScreen(true);
    w.finish();
    w.close();
    w.finish();
    w.calls = [];
    showMain();
    w.finish();
    expect(w.calls).toEqual(['show', 'setFullScreen(true)']);
    expect(w.visible && w.fullScreen).toBe(true);
  });

  it('a windowed or zoomed window hides at once and comes back windowed', () => {
    w.close();
    expect(w.calls).toEqual(['hide fullScreen=false']);
    showMain();
    expect(w.calls).toEqual(['hide fullScreen=false', 'show']);
    expect(w.fullScreen).toBe(false);
  });

  it('⌘Q lets the close through, fullscreen or not', () => {
    w.setFullScreen(true);
    w.finish();
    w.calls = [];
    app.emit('before-quit');
    w.close();
    expect(w.calls).toEqual(['closed']);
  });
});

describe('In flight docked: the main window makes room for it', () => {
  const area = { x: 0, y: 25, width: 1512, height: 920 };
  /** A main window at these bounds that records what fitFlight asks of it. */
  const win = (bounds: { x: number; y: number; width: number; height: number }, state: { maximized?: boolean; fullScreen?: boolean } = {}) => {
    const w = { bounds: { ...bounds }, min: [760, 640], getBounds: () => ({ ...w.bounds }), setBounds: (b: typeof bounds) => void (w.bounds = { ...b }), setMinimumSize: (width: number, height: number) => void (w.min = [width, height]), isMaximized: () => !!state.maximized, isFullScreen: () => !!state.fullScreen };
    return w;
  };
  const fit = (w: ReturnType<typeof win>, room: { min: number; want: number } | null) => fitFlight(w as unknown as Parameters<typeof fitFlight>[0], room);

  it('grows a window rightwards, or leftwards at the screen edge, and never past the screen', () => {
    expect(widened({ x: 100, y: 40, width: 960, height: 800 }, area, 1042)).toEqual({ x: 100, y: 40, width: 1042, height: 800 });
    expect(widened({ x: 500, y: 40, width: 960, height: 800 }, area, 1042)).toEqual({ x: 470, y: 40, width: 1042, height: 800 });
    expect(widened({ x: 0, y: 40, width: 1400, height: 800 }, area, 1800)).toEqual({ x: 0, y: 40, width: 1512, height: 800 });
    expect(widened({ x: 0, y: 40, width: 1200, height: 800 }, area, 1042)).toBeNull();
  });

  it('a stale, phone-sized saved window opens at a usable size inside its screen', () => {
    const min = { width: 1180, height: 760 };
    // The size a stale bounds file holds: grown, and kept where it was.
    expect(atLeast({ x: 12, y: 30, width: 950, height: 650 }, area, min)).toEqual({ x: 12, y: 30, width: 1180, height: 760 });
    // Big enough already: only the position is clamped into the work area.
    expect(atLeast({ x: 400, y: 60, width: 1400, height: 880 }, area, min)).toEqual({ x: 112, y: 60, width: 1400, height: 880 });
    // A screen narrower than the minimum cannot be widened past itself.
    expect(atLeast({ x: 0, y: 0, width: 900, height: 600 }, { x: 0, y: 0, width: 1024, height: 768 }, min)).toEqual({ x: 0, y: 0, width: 1024, height: 760 });
  });

  it('opening In flight grows the window to what it wants and sets its minimum; closing gives both back', () => {
    const w = win({ x: 500, y: 40, width: 960, height: 800 });
    fit(w, { min: 922, want: 1042 });
    expect(w.bounds).toEqual({ x: 470, y: 40, width: 1042, height: 800 });
    expect(w.min).toEqual([922, 640]);
    fit(w, { min: 922, want: 922 });
    expect(w.bounds.width).toBe(1042);
    fit(w, null);
    expect(w.bounds).toEqual({ x: 500, y: 40, width: 960, height: 800 });
    expect(w.min).toEqual([760, 640]);
  });

  it('keeps a size you chose after In flight grew the window when it closes', () => {
    const w = win({ x: 100, y: 40, width: 960, height: 800 });
    fit(w, { min: 922, want: 1042 });
    w.bounds.width = 1300;
    fit(w, null);
    expect(w.bounds.width).toBe(1300);
  });

  it('grows a window that the sidebar or a list view makes too narrow while In flight is open', () => {
    const w = win({ x: 100, y: 40, width: 1042, height: 800 });
    fit(w, { min: 1138, want: 1138 });
    expect(w.bounds.width).toBe(1138);
    expect(w.min).toEqual([1138, 640]);
    fit(w, null);
  });

  it('leaves a fullscreen or maximized window as it is, and never asks for a minimum wider than the screen', () => {
    const w = win({ x: 0, y: 25, width: 1512, height: 920 }, { maximized: true });
    fit(w, { min: 1600, want: 1700 });
    expect(w.bounds.width).toBe(1512);
    expect(w.min).toEqual([1512, 640]);
    fit(w, null);
    const f = win({ x: 0, y: 0, width: 900, height: 700 }, { fullScreen: true });
    fit(f, { min: 922, want: 1042 });
    expect(f.bounds.width).toBe(900);
    fit(f, null);
  });
});

describe('the dropdown and quick add load once the main window has settled, not at launch', () => {
  /** The routes of the windows still open: '/' is the main window, '/tray' the dropdown, '/quick' quick add. */
  const routes = () => FakeBrowserWindow.all.filter((w) => !w.destroyed).map((w) => new URL(w.loadURL.mock.calls[0][0] as string).hash.slice(1)).sort();
  const warmed = process.platform === 'linux' ? ['/main', '/quick'] : ['/main', '/quick', '/tray'];
  beforeEach(() => {
    vi.useFakeTimers();
    closeWindows();
    FakeBrowserWindow.all = [];
  });
  afterEach(() => {
    closeWindows();
    FakeBrowserWindow.loading = false;
    vi.useRealTimers();
  });

  it('opens only the main window, then the others two seconds after it loaded', () => {
    FakeBrowserWindow.loading = true;
    openWindows('');
    const [main] = FakeBrowserWindow.all;
    vi.advanceTimersByTime(10_000);
    expect(routes()).toEqual(['/main']);
    main.loading = false;
    main.webContents.emit('did-stop-loading');
    vi.advanceTimersByTime(1_999);
    expect(routes()).toEqual(['/main']);
    vi.advanceTimersByTime(1);
    expect(routes()).toEqual(warmed);
  });

  it('loads every window from Kepler’s page on app://kepler, never from a file', () => {
    openWindows('');
    vi.advanceTimersByTime(2_000);
    expect(FakeBrowserWindow.all.map((w) => w.loadURL.mock.calls[0][0] as string).sort()).toEqual(
      warmed.map((route) => `app://kepler/index.html?view=${route.slice(1)}#${route}`).sort(),
    );
  });

  it('runs what waits for them at the same point, once', () => {
    mainWindow();
    const then = vi.fn();
    warmWindows(then);
    vi.advanceTimersByTime(1_999);
    expect(then).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(then).toHaveBeenCalledTimes(1);
    warmWindows();
    vi.advanceTimersByTime(2_000);
    expect(then).toHaveBeenCalledTimes(1);
  });

  it('a switch to another account cancels the old one’s pending load, so no window opens in its session', () => {
    openWindows('');
    closeWindows();
    vi.advanceTimersByTime(10_000);
    expect(routes()).toEqual([]);
    openWindows('');
    vi.advanceTimersByTime(2_000);
    expect(routes()).toEqual(warmed);
  });
});
