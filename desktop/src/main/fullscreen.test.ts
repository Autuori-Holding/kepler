import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { hideWindow, LEAVE_TIMEOUT_MS, showWindow } from './fullscreen';

/** A BrowserWindow stand-in with macOS's async fullscreen: setFullScreen only starts the animation, finish() ends it. */
class FakeWindow extends EventEmitter {
  fullScreen = false;
  visible = true;
  destroyed = false;
  calls: string[] = [];
  private target: boolean | null = null;
  isFullScreen = () => this.fullScreen;
  isVisible = () => this.visible;
  isDestroyed = () => this.destroyed;
  hide = () => {
    this.calls.push(`hide fullScreen=${this.fullScreen}`);
    this.visible = false;
  };
  show = () => {
    this.calls.push('show');
    this.visible = true;
  };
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
}

const win = (fullScreen = false) => {
  const w = new FakeWindow();
  w.fullScreen = fullScreen;
  return w;
};
const as = (w: FakeWindow) => w as unknown as BrowserWindow;

describe('Mac: closing Kepler from native fullscreen leaves no black Space', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('hides a windowed window at once', () => {
    const w = win();
    hideWindow(as(w));
    expect(w.calls).toEqual(['hide fullScreen=false']);
    expect(w.visible).toBe(false);
  });

  it('never hides while fullscreen: it leaves fullscreen and hides after leave-full-screen', () => {
    const w = win(true);
    hideWindow(as(w));
    expect(w.calls).toEqual(['setFullScreen(false)']);
    expect(w.visible).toBe(true);
    w.finish();
    expect(w.calls).toEqual(['setFullScreen(false)', 'hide fullScreen=false']);
    expect(w.visible).toBe(false);
    expect(w.listenerCount('leave-full-screen')).toBe(0);
  });

  it('ignores a second close during the exit animation', () => {
    const w = win(true);
    hideWindow(as(w));
    hideWindow(as(w));
    w.finish();
    expect(w.calls).toEqual(['setFullScreen(false)', 'hide fullScreen=false']);
  });

  it('reopens in fullscreen after a close from fullscreen', () => {
    const w = win(true);
    hideWindow(as(w));
    w.finish();
    showWindow(as(w));
    w.finish();
    expect(w.calls.slice(2)).toEqual(['show', 'setFullScreen(true)']);
    expect(w.visible && w.fullScreen).toBe(true);
  });

  it('reopens windowed after a close from a windowed or zoomed window', () => {
    const w = win();
    hideWindow(as(w));
    showWindow(as(w));
    expect(w.calls).toEqual(['hide fullScreen=false', 'show']);
    expect(w.fullScreen).toBe(false);
  });

  it('restores fullscreen only once', () => {
    const w = win(true);
    hideWindow(as(w));
    w.finish();
    showWindow(as(w));
    w.finish();
    w.setFullScreen(false);
    w.finish();
    hideWindow(as(w));
    showWindow(as(w));
    expect(w.fullScreen).toBe(false);
    expect(w.calls.filter((c) => c === 'setFullScreen(true)')).toHaveLength(1);
  });

  it('reopening during the exit animation cancels the hide and goes back to fullscreen', () => {
    const w = win(true);
    hideWindow(as(w));
    showWindow(as(w));
    w.finish();
    expect(w.visible).toBe(true);
    expect(w.calls).not.toContain('hide fullScreen=false');
    expect(w.listenerCount('leave-full-screen')).toBe(0);
    vi.advanceTimersByTime(LEAVE_TIMEOUT_MS);
    expect(w.visible).toBe(true);
  });

  it('stays visible, not black, when leave-full-screen never comes and the window is still fullscreen', () => {
    const w = win(true);
    w.setFullScreen = (on: boolean) => void w.calls.push(`setFullScreen(${on})`);
    hideWindow(as(w));
    vi.advanceTimersByTime(LEAVE_TIMEOUT_MS);
    expect(w.calls).toEqual(['setFullScreen(false)']);
    expect(w.visible).toBe(true);
    expect(w.listenerCount('leave-full-screen')).toBe(0);
    hideWindow(as(w));
    expect(w.calls).toEqual(['setFullScreen(false)', 'setFullScreen(false)']);
  });

  it('hides on the timeout when the window left fullscreen without the event', () => {
    const w = win(true);
    w.setFullScreen = (on: boolean) => {
      w.calls.push(`setFullScreen(${on})`);
      w.fullScreen = on;
    };
    hideWindow(as(w));
    expect(w.visible).toBe(true);
    vi.advanceTimersByTime(LEAVE_TIMEOUT_MS);
    expect(w.calls).toEqual(['setFullScreen(false)', 'hide fullScreen=false']);
  });

  it('does not hide a window destroyed during the exit animation (⌘Q)', () => {
    const w = win(true);
    hideWindow(as(w));
    w.destroyed = true;
    w.finish();
    expect(w.calls).toEqual(['setFullScreen(false)']);
  });
});
