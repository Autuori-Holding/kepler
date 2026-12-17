// @vitest-environment jsdom
// The Mac Inbox opens on its top row without reading it (#461). Scrolling that row's pane by hand, with a wheel, a
// trackpad or a finger, reads it the way a click does; a scroll Kepler makes itself (scrollTo, a layout shift) doesn't.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxItem } from './integrationsData';

const state = vi.hoisted(() => ({ items: [] as InboxItem[], reads: [] as string[], rerender: () => undefined as void }));

vi.mock('./integrationsData', async (original) => {
  const real = await original<typeof import('./integrationsData')>();
  const source = new Proxy({} as Record<string, unknown>, {
    get: (_, key) => {
      if (key === 'then') return undefined;
      if (key === 'scope') return 'test';
      if (key === 'watch') return () => () => undefined;
      if (key === 'setRead')
        return (ids: string[], read: boolean) => {
          if (read) state.reads.push(...ids);
          state.items = state.items.map((i) => (ids.includes(i._id) ? { ...i, read } : i));
          state.rerender();
          return Promise.resolve(null);
        };
      return () => Promise.resolve(null);
    },
  });
  return {
    ...real,
    useInbox: () => ({ items: state.items, unread: state.items.filter((i) => !i.read).length, ready: true, error: null, source }),
    useIntegrations: () => ({ connections: [], calendars: [], ready: true, error: null, source }),
  };
});

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => undefined;
  Element.prototype.scrollTo ??= function (this: Element, o?: ScrollToOptions | number) {
    if (typeof o === 'object' && o.top !== undefined) this.scrollTop = o.top;
    this.dispatchEvent(new Event('scroll'));
  } as Element['scrollTo'];
});

const { Inbox } = await import('./Inbox');
const { SCROLL_READ_PX } = await import('./inboxRead');

const item = (_id: string, author: string, title: string, createdAt: number): InboxItem => ({
  _id, provider: 'asana', connectionId: 'c1', externalId: `asana:${_id}`, kind: 'comment', title, body: `${title}. Notes from ${author}.`,
  author, context: 'Launch plan', url: `https://app.example.com/${_id}`, createdAt, read: false, archived: false,
});

let host: HTMLDivElement, root: Root;
const draw = () => act(() => root.render(createElement(Inbox)));
const doc = () => host.querySelector<HTMLElement>('.ibx-doc')!;
const wheel = (deltaY: number, init: WheelEventInit = {}) => act(() => void doc().dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, ...init })));
const touch = (type: 'touchstart' | 'touchmove', clientY: number) =>
  act(() => {
    const e = new Event(type, { bubbles: true }) as Event & { touches: { clientY: number }[] };
    Object.defineProperty(e, 'touches', { value: [{ clientY }] });
    doc().dispatchEvent(e);
  });
const unread = (id: string) => !state.items.find((i) => i._id === id)!.read && !!host.querySelector('.ibx-row.on.unread');

beforeEach(() => {
  state.items = [item('top', 'Mara Quill', 'Draft the launch checklist', 3), item('second', 'Tobin Vale', 'Review the pricing copy', 2)];
  state.reads = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  state.rerender = () => void root.render(createElement(Inbox));
  draw();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Mac Inbox: scrolling the row it opens on reads it', () => {
  it('opens on the top row and leaves it unread when you only look', () => {
    expect(host.querySelector('.ibx-row.on')?.textContent).toContain('Mara Quill');
    expect(doc().textContent).toContain('Draft the launch checklist');
    expect(state.reads).toEqual([]);
    expect(unread('top')).toBe(true);
  });

  it('reads it once you scroll it with a wheel or trackpad', () => {
    wheel(120);
    expect(state.reads).toEqual(['top']);
    expect(state.items[0]!.read).toBe(true);
    wheel(120);
    expect(state.reads).toEqual(['top']);
    expect(host.querySelector('.ibx-row.on')?.className).not.toContain('unread');
  });

  it("adds up a trackpad's small steps, up or down, until they pass SCROLL_READ_PX", () => {
    for (let i = 0; i < 4; i++) wheel(i % 2 ? -9 : 9);
    expect(state.reads).toEqual([]);
    wheel(SCROLL_READ_PX - 36);
    expect(state.reads).toEqual(['top']);
  });

  it('leaves it unread on a nudge under the threshold, or a pinch to zoom', () => {
    wheel(12);
    wheel(400, { ctrlKey: true });
    expect(state.reads).toEqual([]);
  });

  it('counts a wheel that scrolls by lines', () => {
    wheel(3, { deltaMode: 1 });
    expect(state.reads).toEqual(['top']);
  });

  it('reads it when a finger drags the pane', () => {
    touch('touchstart', 300);
    touch('touchmove', 280);
    expect(state.reads).toEqual([]);
    touch('touchmove', 250);
    expect(state.reads).toEqual(['top']);
  });

  it('leaves it unread when Kepler scrolls the pane itself', () => {
    act(() => doc().scrollTo({ top: 600 }));
    act(() => void doc().dispatchEvent(new Event('scroll', { bubbles: true })));
    expect(state.reads).toEqual([]);
    expect(unread('top')).toBe(true);
  });

  it('only reads the row on screen, and not one that is already read', () => {
    state.items = state.items.map((i) => (i._id === 'top' ? { ...i, read: true } : i));
    draw();
    wheel(200);
    expect(state.reads).toEqual([]);
  });
});
