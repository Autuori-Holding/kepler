// @vitest-environment jsdom
import { act, createElement, useRef, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DropPane, guardFileDrops, useDropInto } from './paneDrop';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

const photo = new File(['png'], 'photo.png', { type: 'image/png' });

/** A drag event as Chromium sends it for files from the Finder or Explorer (jsdom has no DragEvent or DataTransfer). */
function drag(type: string, { files = [photo], related = null as Node | null, kinds = ['Files'] } = {}): Event {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const list = Object.assign([...files], { item: (i: number) => files[i] ?? null });
  Object.defineProperty(e, 'dataTransfer', { value: { types: kinds, files: list, dropEffect: 'none' } });
  Object.defineProperty(e, 'relatedTarget', { value: related });
  return e;
}

/** Stands in for a composer: its attach takes the files and focuses its box, as CaptainComposer and Reply do. */
function Composer({ name, took, off = false }: { name: string; took: (name: string, files: FileList) => void; off?: boolean }): ReactElement {
  const box = useRef<HTMLTextAreaElement>(null);
  useDropInto(off ? null : (files) => (took(name, files), box.current?.focus()));
  return createElement('textarea', { ref: box, 'data-composer': name });
}

function Pane({ name, took, composer = true, off = false }: { name: string; took: (name: string, files: FileList) => void; composer?: boolean; off?: boolean }): ReactElement {
  return createElement(DropPane, { className: 'ibx-pane ag-pane', label: name }, createElement('div', { className: 'ibx-doc', 'data-doc': name }, createElement('p', null, 'An earlier message')), composer ? createElement(Composer, { name, took, off }) : null);
}

function mount(...panes: ReactElement[]): HTMLElement {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement('div', null, ...panes)));
  return host;
}

const pane = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`article[aria-label="${name}"]`)!;
const doc = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-doc="${name}"] p`)!;
const send = (el: Element, e: Event) => (act(() => void el.dispatchEvent(e)), e);

describe('file drops anywhere on an agent or chat pane', () => {
  it('highlights the whole pane on drag-enter and drag-over and accepts the drop', () => {
    const host = mount(createElement(Pane, { key: 'a', name: 'Agent thread', took: vi.fn() }));
    const enter = send(doc(host, 'Agent thread'), drag('dragenter'));
    expect(enter.defaultPrevented).toBe(true);
    expect(pane(host, 'Agent thread').classList.contains('pane-drop')).toBe(true);
    const over = send(doc(host, 'Agent thread'), drag('dragover')) as Event & { dataTransfer: { dropEffect: string } };
    expect(over.defaultPrevented).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe('copy');
  });

  it('keeps the highlight moving within the pane and clears it on leaving the pane or dropping', () => {
    const host = mount(createElement(Pane, { key: 'a', name: 'Agent thread', took: vi.fn() }));
    const el = pane(host, 'Agent thread');
    send(doc(host, 'Agent thread'), drag('dragenter'));
    send(doc(host, 'Agent thread'), drag('dragleave', { related: host.querySelector('textarea') }));
    expect(el.classList.contains('pane-drop')).toBe(true);
    send(doc(host, 'Agent thread'), drag('dragleave', { related: null }));
    expect(el.classList.contains('pane-drop')).toBe(false);
    send(doc(host, 'Agent thread'), drag('dragover'));
    send(doc(host, 'Agent thread'), drag('drop'));
    expect(el.classList.contains('pane-drop')).toBe(false);
  });

  it('routes a drop to the composer of the pane it lands on, focused or not and empty, and focuses that composer', () => {
    const took = vi.fn();
    const host = mount(createElement(Pane, { key: 'a', name: 'Agent thread', took }), createElement(Pane, { key: 'c', name: 'Chat', took }));
    expect(document.activeElement).toBe(document.body);
    const onAgent = send(doc(host, 'Agent thread'), drag('drop'));
    expect(onAgent.defaultPrevented).toBe(true);
    expect(took).toHaveBeenCalledTimes(1);
    expect(took.mock.calls[0]![0]).toBe('Agent thread');
    expect([...took.mock.calls[0]![1]]).toEqual([photo]);
    expect(document.activeElement).toBe(host.querySelector('[data-composer="Agent thread"]'));
    send(doc(host, 'Chat'), drag('drop'));
    expect(took).toHaveBeenCalledTimes(2);
    expect(took.mock.calls[1]![0]).toBe('Chat');
    expect(document.activeElement).toBe(host.querySelector('[data-composer="Chat"]'));
    expect(pane(host, 'Agent thread').classList.contains('pane-drop')).toBe(false);
  });

  it('does nothing on a pane with no composer, or whose composer cannot take files right now', () => {
    const took = vi.fn();
    const host = mount(createElement(Pane, { key: 'n', name: 'Plain chat', took, composer: false }), createElement(Pane, { key: 'e', name: 'Editing', took, off: true }));
    for (const name of ['Plain chat', 'Editing']) {
      expect(send(doc(host, name), drag('dragover')).defaultPrevented).toBe(false);
      expect(pane(host, name).classList.contains('pane-drop')).toBe(false);
      expect(send(doc(host, name), drag('drop')).defaultPrevented).toBe(false);
    }
    expect(took).not.toHaveBeenCalled();
  });

  it('leaves a drop that something inside the pane already took, and drags that carry no files', () => {
    const took = vi.fn();
    const host = mount(createElement(Pane, { key: 'a', name: 'Agent thread', took }));
    const inner = doc(host, 'Agent thread');
    inner.addEventListener('drop', (e) => e.preventDefault());
    send(inner, drag('drop'));
    expect(took).not.toHaveBeenCalled();
    const text = send(host.querySelector('[data-doc]')!, drag('dragover', { kinds: ['text/plain'], files: [] }));
    expect(text.defaultPrevented).toBe(false);
    expect(pane(host, 'Agent thread').classList.contains('pane-drop')).toBe(false);
  });

  it('forgets a composer once it is gone', () => {
    const took = vi.fn();
    const host = mount(createElement(Pane, { key: 'a', name: 'Agent thread', took }));
    act(() => root!.render(createElement('div', null, createElement(Pane, { key: 'a', name: 'Agent thread', took, composer: false }))));
    expect(send(doc(host, 'Agent thread'), drag('drop')).defaultPrevented).toBe(false);
    expect(took).not.toHaveBeenCalled();
  });
});

describe('file drops nothing takes', () => {
  it('never open the file in the window, while editors and handled drops keep theirs', () => {
    guardFileDrops();
    const plain = document.body.appendChild(document.createElement('div'));
    const over = send(plain, drag('dragover')) as Event & { dataTransfer: { dropEffect: string } };
    expect(over.defaultPrevented).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe('none');
    expect(send(plain, drag('drop')).defaultPrevented).toBe(true);
    const editor = document.body.appendChild(document.createElement('div'));
    Object.defineProperty(editor, 'isContentEditable', { value: true });
    expect(send(editor, drag('dragover')).defaultPrevented).toBe(false);
    expect(send(plain, drag('dragover', { kinds: ['text/plain'], files: [] })).defaultPrevented).toBe(false);
  });
});

describe('the window', () => {
  it('guards file drops before anything mounts', () => {
    expect(readFileSync(`${import.meta.dirname}/main.tsx`, 'utf8')).toContain('guardFileDrops();');
  });
});
