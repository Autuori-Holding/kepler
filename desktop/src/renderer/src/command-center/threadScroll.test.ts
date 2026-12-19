import { describe, expect, it } from 'vitest';
import { followBottom, isPinned } from './threadScroll';

const box = (scrollHeight: number, scrollTop: number, clientHeight = 600) => ({ scrollHeight, scrollTop, clientHeight });

describe('thread scroll', () => {
  it('is pinned at the bottom and within a small slack of it', () => {
    expect(isPinned(box(1500, 900))).toBe(true);
    expect(isPinned(box(1500, 840))).toBe(true);
  });

  it('lets go once the owner scrolled up to read', () => {
    expect(isPinned(box(1500, 300))).toBe(false);
  });

  it('a short thread with nothing to scroll is pinned', () => {
    expect(isPinned(box(400, 0))).toBe(true);
  });

  it('follows the end only when pinned', () => {
    const grown = box(2000, 900);
    expect(followBottom(grown, true)).toBe(true);
    expect(grown.scrollTop).toBe(2000);

    const reading = box(2000, 300);
    expect(followBottom(reading, false)).toBe(false);
    expect(reading.scrollTop).toBe(300);
  });
});
