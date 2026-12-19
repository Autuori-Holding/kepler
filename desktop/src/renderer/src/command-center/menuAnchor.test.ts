// @vitest-environment jsdom
// The conversation menu in the sidebar must open beside its button even when the list scrolls,
// which is why it is positioned fixed from the button instead of absolutely inside the scroller.
import { describe, expect, it, vi } from 'vitest';
import { conversationMenuAnchor, fixedMenuStyle } from './menuAnchor';

function buttonAt(top: number, height: number, right = 240): HTMLElement {
  return {
    getBoundingClientRect: () => ({ top, bottom: top + height, left: right - 24, right, width: 24, height, x: right - 24, y: top, toJSON: () => ({}) }),
  } as unknown as HTMLElement;
}

describe('conversation menu anchor', () => {
  it('opens below when there is room', () => {
    vi.stubGlobal('innerHeight', 1000);
    vi.stubGlobal('innerWidth', 1440);
    const a = conversationMenuAnchor(buttonAt(100, 24));
    expect(a.placement).toBe('below');
    expect(a.top).toBe(130);
    expect(a.left).toBeLessThanOrEqual(240 - 150);
  });

  it('opens above near the bottom of the window', () => {
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal('innerWidth', 1440);
    const a = conversationMenuAnchor(buttonAt(700, 24));
    expect(a.placement).toBe('above');
    expect(a.top).toBeLessThan(700);
    expect(a.top).toBeGreaterThanOrEqual(6);
  });

  it('keeps the menu inside the window on the left edge', () => {
    vi.stubGlobal('innerHeight', 1000);
    vi.stubGlobal('innerWidth', 1440);
    const a = conversationMenuAnchor(buttonAt(100, 24, 30));
    expect(a.left).toBeGreaterThanOrEqual(6);
  });
});

describe('fixedMenuStyle', () => {
  it('pins the menu by its left edge and releases the right one so it keeps its own width', () => {
    const style = fixedMenuStyle({ top: 40, left: 33, minWidth: 180, placement: 'below' });
    expect(style).toMatchObject({ position: 'fixed', top: 40, left: 33, right: 'auto', minWidth: 180 });
  });

  it('lets a caller choose the minimum width and gives no style without an anchor', () => {
    expect(fixedMenuStyle({ top: 1, left: 2, minWidth: 180, placement: 'above' }, 200)?.minWidth).toBe(200);
    expect(fixedMenuStyle(null)).toBeUndefined();
  });
});
