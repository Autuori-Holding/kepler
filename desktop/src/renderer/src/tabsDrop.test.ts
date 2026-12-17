// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { serializeTabs } from './tabsModel';

vi.mock('./agentsUi', () => ({ GridIcon: () => null }));
vi.mock('./icons', () => ({ I: {}, ProjectIcon: () => null, StatusIcon: () => null }));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const place = (el: HTMLElement) => Array.from(el.parentElement?.children ?? []).indexOf(el);
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 160 });
  Object.defineProperty(HTMLElement.prototype, 'offsetLeft', { configurable: true, get(this: HTMLElement) { return place(this) * 162; } });
  Element.prototype.setPointerCapture = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => vi.useRealTimers());

const pointer = (type: string, clientX: number) => new MouseEvent(type, { bubbles: true, button: 0, clientX });

describe('Mac tab strip drop', () => {
  it.each([2, 3])('clears the neighbours’ drag offsets and transition before the tabs reorder, dropping on slot %i', async (slot) => {
    localStorage.setItem('kepler.tabs', serializeTabs({ tabs: [{ kind: 'agents' }, { kind: 'inbox' }, { kind: 'tasks' }, { kind: 'cal' }], active: 'agents' }));
    vi.resetModules();
    const { Tabs } = await import('./Tabs');
    vi.useFakeTimers();
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    act(() => root.render(createElement(Tabs, { onNavigate: () => undefined })));
    const strip = host.querySelector<HTMLElement>('.tabs-scroll')!;
    const tab = host.querySelector<HTMLElement>('.tabs-tab')!;
    act(() => { tab.dispatchEvent(pointer('pointerdown', 10)); });
    act(() => { tab.dispatchEvent(pointer('pointermove', 10 + slot * 162 + 40)); });
    expect(strip.classList.contains('dragging')).toBe(true);
    expect(Array.from(strip.querySelectorAll<HTMLElement>('.tabs-tab')).slice(1, slot + 1).every((el) => el.style.transform.startsWith('translateX(-'))).toBe(true);
    act(() => { tab.dispatchEvent(pointer('pointerup', 10 + slot * 162 + 40)); });

    const seen = new MutationObserver(() => undefined);
    seen.observe(strip, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
    act(() => { vi.advanceTimersByTime(200); });
    const records = seen.takeRecords();
    seen.disconnect();

    const reorder = records.findIndex((r) => r.type === 'childList');
    const undrag = records.findIndex((r) => r.target === strip && r.attributeName === 'class');
    const unshift = records.map((r, i) => (r.attributeName === 'style' && r.target !== tab ? i : -1)).filter((i) => i >= 0);
    expect(reorder).toBeGreaterThan(-1);
    expect(undrag).toBeGreaterThan(-1);
    expect(undrag).toBeLessThan(reorder);
    expect(unshift.length).toBe(slot);
    expect(unshift.every((i) => i < reorder)).toBe(true);
    expect(Array.from(strip.querySelectorAll('.tabs-label')).map((el) => el.textContent)).toEqual(['Inbox', 'Tasks', 'Calendar'].toSpliced(slot, 0, 'Agents'));
    act(() => root.unmount());
    host.remove();
  });
});
