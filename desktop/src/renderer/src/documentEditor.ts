import { Extension, getMarkRange, mergeAttributes, Node, type Editor, type NodeViewRenderer, type Range } from '@tiptap/core';
import Image from '@tiptap/extension-image';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import Placeholder from '@tiptap/extension-placeholder';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import Suggestion, { exitSuggestion, type SuggestionProps } from '@tiptap/suggestion';
import { MAX_DOCUMENT_LENGTH, MAX_DOCUMENT_TITLE, MAX_FILE_BYTES, mentionItems, type MentionItem, type MentionTask } from '../../shared/documentContent';
import { looksLikeMarkdown, markdownBlocks } from '../../shared/documentMarkdown';
import { idOf, type Status } from '../../shared/types';
import { mediaTypeOf } from '../../shared/uploads';
import { blockLabel } from '../../shared/documentBlocks';
import { t } from '../../shared/i18n';

/** inTable: an action on the table the cursor is in, offered only there (and Table itself only outside one). */
export interface BlockCommand { id: string; label: string; shortcut: string; icon: string; keywords: string; run: (editor: Editor) => void; inTable?: true }
const HEADING_DIGITS = ['M11.5 9.2 13 8v5', 'M11 9c.3-.6.8-.9 1.5-.9.8 0 1.4.5 1.4 1.2 0 1.4-2.9 2-2.9 3.7h2.9', 'M11.1 8.1h2.7l-1.5 1.7c.9 0 1.6.6 1.6 1.4 0 .9-.7 1.5-1.6 1.5-.6 0-1.1-.3-1.3-.7'];
export const BLOCK_COMMANDS: BlockCommand[] = [
  { id: 'text', label: 'Text', shortcut: '', icon: 'M3 3.5h10M8 3.5v9', keywords: 'paragraph plain', run: (e) => { e.chain().focus().clearNodes().setParagraph().run(); } },
  ...([1, 2, 3] as const).map((level) => ({ id: `heading${level}`, label: `Heading ${level}`, shortcut: '#'.repeat(level), icon: `M2 3.5v9M8 3.5v9M2 8h6${HEADING_DIGITS[level - 1]}`, keywords: 'title section', run: (e: Editor) => { e.chain().focus().clearNodes().setHeading({ level }).run(); } })),
  { id: 'bullet', label: 'Bullet list', shortcut: '-', icon: 'M6 4.5h7.5M6 8h7.5M6 11.5h7.5M2.75 4.5h.01M2.75 8h.01M2.75 11.5h.01', keywords: 'unordered list', run: (e) => { e.chain().focus().clearNodes().toggleBulletList().run(); } },
  { id: 'ordered', label: 'Numbered list', shortcut: '1.', icon: 'M6.5 4.5h7M6.5 8h7M6.5 11.5h7M2.2 3.6l1-.6v3.1M2 9.4c.2-.4.5-.6 1-.6s.9.3.9.8c0 .9-1.9 1.3-1.9 2.2h1.9', keywords: 'ordered list', run: (e) => { e.chain().focus().clearNodes().toggleOrderedList().run(); } },
  { id: 'task', label: 'Checklist', shortcut: '[]', icon: 'M2.5 3h3.5v3.5H2.5zM8.5 4.75h5M2.5 9.5h3.5V13H2.5zM8.5 11.25h5', keywords: 'todo task check list', run: (e) => { e.chain().focus().clearNodes().toggleTaskList().run(); } },
  { id: 'quote', label: 'Quote', shortcut: '>', icon: 'M3 3.5v9M6.5 5h7M6.5 8h7M6.5 11h4.5', keywords: 'blockquote', run: (e) => { e.chain().focus().clearNodes().toggleBlockquote().run(); } },
  { id: 'code', label: 'Code block', shortcut: '```', icon: 'M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5', keywords: 'pre snippet', run: (e) => { e.chain().focus().clearNodes().setCodeBlock().run(); } },
  { id: 'image', label: 'Image', shortcut: '', icon: 'M2.5 3.5h11v9h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3 3M10.5 6.25h.01', keywords: 'picture photo upload screenshot', run: (e) => { e.chain().focus().pickImage().run(); } },
  { id: 'file', label: 'File', shortcut: '', icon: 'M4 1.75h5l3 3v9.5H4zM9 1.75v3h3M6 8.5h4M6 11h4', keywords: 'pdf attach attachment upload document', run: (e) => { e.chain().focus().pickFile().run(); } },
  { id: 'page', label: 'Page', shortcut: '', icon: 'M4 1.75h5l3 3v9.5H4zM9 1.75v3h3M6 8.5h4M6 11h4', keywords: 'sub-page subpage child nested document', run: (e) => { e.commands.newPage(); } },
  { id: 'divider', label: 'Divider', shortcut: '---', icon: 'M2 8h12', keywords: 'horizontal rule line', run: (e) => { e.chain().focus().setHorizontalRule().run(); } },
  { id: 'table', label: 'Table', shortcut: '', icon: 'M2.5 3h11v10h-11zM2.5 6.3h11M2.5 9.7h11M6.2 3v10', keywords: 'grid rows columns spreadsheet', run: (e) => { e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(); } },
  { id: 'rowBelow', label: 'Add row below', shortcut: '', icon: 'M2.5 3h11v6h-11zM2.5 6h11M8 11.2v3.3M6.35 12.85h3.3', keywords: 'table insert row', inTable: true, run: (e) => { e.chain().focus().addRowAfter().run(); } },
  { id: 'columnRight', label: 'Add column right', shortcut: '', icon: 'M3 2.5h6v11H3zM6 2.5v11M12.85 6.35v3.3M11.2 8h3.3', keywords: 'table insert column', inTable: true, run: (e) => { e.chain().focus().addColumnAfter().run(); } },
  { id: 'headerRow', label: 'Header row', shortcut: '', icon: 'M2.5 3h11v10h-11zM2.5 6.3h11M2.5 4.65h11', keywords: 'table heading toggle', inTable: true, run: (e) => { e.chain().focus().toggleHeaderRow().run(); } },
  { id: 'deleteRow', label: 'Delete row', shortcut: '', icon: 'M2.5 5.5h11v5h-11zM6 8h4', keywords: 'table remove row', inTable: true, run: (e) => { e.chain().focus().deleteRow().run(); } },
  { id: 'deleteColumn', label: 'Delete column', shortcut: '', icon: 'M5.5 2.5h5v11h-5zM8 6v4', keywords: 'table remove column', inTable: true, run: (e) => { e.chain().focus().deleteColumn().run(); } },
  { id: 'deleteTable', label: 'Delete table', shortcut: '', icon: 'M2.5 3h11v10h-11zM6 6.5l4 4M10 6.5l-4 4', keywords: 'table remove', inTable: true, run: (e) => { e.chain().focus().deleteTable().run(); } },
];

/** In a table its own actions come first and Table itself isn't offered; elsewhere table actions are hidden. */
export function matchingCommands(query: string, inTable = false): BlockCommand[] {
  const words = query.toLowerCase().trim().split(/\s+/);
  const fit = BLOCK_COMMANDS.filter((item) => (inTable ? item.id !== 'table' : !item.inTable) && words.every((word) => `${blockLabel(item.id, item.label)} ${item.label} ${item.keywords}`.toLowerCase().includes(word)));
  return inTable ? [...fit.filter((item) => item.inTable), ...fit.filter((item) => !item.inTable)] : fit;
}

export interface SlashState { items: BlockCommand[]; selected: number; range: Range; rect: DOMRect | null }
export const slashKey = new PluginKey('kepler-document-slash');

export function selectBlock(editor: Editor, item: BlockCommand, range?: Range): void {
  if (range) editor.chain().focus().deleteRange(range).run();
  item.run(editor);
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    keplerImages: { pickImage: () => ReturnType; pickFile: () => ReturnType };
    keplerPages: { newPage: () => ReturnType };
    keplerLinks: { editLink: () => ReturnType };
  }
}

/** Where task chips and the "@" picker get their tasks; `list` is null until tasks have loaded. */
export interface TaskMentions {
  list: () => readonly MentionTask[] | null;
  subscribe: (listener: () => void) => () => void;
  open: (id: string) => void;
  /** Makes a todo with this title and answers its id once it exists, or null. */
  create?: (title: string) => Promise<string | null>;
}

export interface MentionState { items: MentionItem[]; selected: number; range: Range; rect: DOMRect | null }
export const mentionKey = new PluginKey('kepler-document-mention');

const STATUS_SVG: Record<Status, string> = {
  backlog: '<circle cx="7" cy="7" r="5.6" fill="none" style="stroke:var(--icon)" stroke-width="1.4" stroke-dasharray="1.4 1.95"/>',
  todo: '<circle cx="7" cy="7" r="5.6" fill="none" style="stroke:var(--text-2)" stroke-width="1.4"/>',
  progress: '<circle cx="7" cy="7" r="5.6" fill="none" style="stroke:var(--yellow)" stroke-width="1.4"/><path d="M7 3.4A3.6 3.6 0 0 1 7 10.6Z" style="fill:var(--yellow)"/>',
  review: '<circle cx="7" cy="7" r="5.6" fill="none" style="stroke:var(--blue)" stroke-width="1.4"/><path d="M7 7V3.4A3.6 3.6 0 1 1 3.4 7Z" style="fill:var(--blue)"/>',
  blocked: '<circle cx="7" cy="7" r="5.6" fill="none" style="stroke:var(--red)" stroke-width="1.4"/><path d="M4.6 7h4.8" style="stroke:var(--red)" stroke-width="1.6" stroke-linecap="round"/>',
  done: '<circle cx="7" cy="7" r="6.3" style="fill:var(--green)"/><path d="M4.4 7.1l1.8 1.8 3.5-3.6" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  canceled: '<circle cx="7" cy="7" r="6.3" style="fill:var(--muted)"/><path d="M5 5l4 4M9 5l-4 4" style="stroke:var(--text-2)" stroke-width="1.5" stroke-linecap="round"/>',
};

const mentionTask = (tasks: TaskMentions | undefined, id: string) => tasks?.list()?.find((task) => task.id === id);

/** A chip's plain text, for copying and selections: "YJ-12 Title", or "Deleted task". */
export function mentionText(tasks: TaskMentions | undefined, id: string): string {
  const task = mentionTask(tasks, id);
  return task ? `${idOf(task)} ${task.title}` : tasks?.list() ? t('docs.deletedTask') : t('docs.task');
}

/** An inline chip for a task, stored as just its id and drawn live from `tasks`: status, ID and title, struck through once it's closed. Clicking opens the task. */
function taskMention(tasks: TaskMentions | undefined) {
  return Node.create({
    name: 'taskMention',
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return { taskId: { default: '', parseHTML: (el) => el.getAttribute('data-task-id') ?? '', renderHTML: (attrs) => ({ 'data-task-id': attrs.taskId }) } };
    },
    parseHTML() {
      return [{ tag: 'span[data-type="task-mention"]' }];
    },
    renderHTML({ HTMLAttributes }) {
      return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'task-mention' })];
    },
    renderText({ node }) {
      return mentionText(tasks, node.attrs.taskId as string);
    },
    addNodeView() {
      return ({ node }) => {
        const dom = document.createElement('span');
        dom.className = 'task-mention';
        dom.contentEditable = 'false';
        dom.dataset.type = 'task-mention';
        let id = node.attrs.taskId as string, drawn = '';
        const draw = () => {
          const task = mentionTask(tasks, id), label = mentionText(tasks, id);
          const key = task ? `${task.status}|${label}` : label;
          if (key === drawn) return;
          drawn = key;
          dom.classList.toggle('gone', !task);
          dom.classList.toggle('closed', task?.status === 'done' || task?.status === 'canceled');
          dom.title = task ? label : '';
          const text = document.createElement('span');
          text.className = 'tm-title';
          text.textContent = task ? task.title : label;
          if (!task) return dom.replaceChildren(text);
          const icon = document.createElement('span'), num = document.createElement('span');
          icon.className = 'tm-icon';
          icon.innerHTML = `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">${STATUS_SVG[task.status]}</svg>`;
          num.className = 'tm-id';
          num.textContent = idOf(task);
          dom.replaceChildren(icon, num, text);
        };
        draw();
        const off = tasks?.subscribe(draw);
        dom.addEventListener('mousedown', (event) => event.preventDefault());
        dom.addEventListener('click', (event) => {
          event.preventDefault();
          if (mentionTask(tasks, id)) tasks?.open(id);
        });
        return {
          dom,
          update: (next: PMNode) => {
            if (next.type.name !== 'taskMention') return false;
            id = next.attrs.taskId as string;
            draw();
            return true;
          },
          ignoreMutation: () => true,
          destroy: () => off?.(),
        };
      };
    },
  });
}

/** Where sub-page cards get their titles and open from; `list` is null until documents have loaded. */
export interface PageLinks {
  list: () => readonly { _id: string; title: string }[] | null;
  subscribe: (listener: () => void) => () => void;
  open: (id: string) => void;
}

/** A sub-page card's title: the page's own, else the one saved when it was linked, or "Deleted page" once the list shows it's gone. */
export function pageLinkTitle(pages: PageLinks | undefined, id: string, saved: string | null): string {
  const list = pages?.list(), page = list?.find((d) => d._id === id);
  return page ? page.title : list ? t('docs.deletedPage') : saved || t('docs.untitled');
}

const PAGE_ID = /^[\w-]{1,64}$/;
const LISTS = new Set(['bulletList', 'orderedList', 'taskList']), ITEMS = new Set(['listItem', 'taskItem']);
const PLUS = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5"/></svg>';
const GRIP = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="6" cy="4" r="1.1"/><circle cx="10" cy="4" r="1.1"/><circle cx="6" cy="8" r="1.1"/><circle cx="10" cy="8" r="1.1"/><circle cx="6" cy="12" r="1.1"/><circle cx="10" cy="12" r="1.1"/></svg>';

/** A New page card after the last sub-page of each run of them. */
function newPageCards(state: EditorState, editor: Editor, onNewPage: (editor: Editor, at?: number) => void): DecorationSet {
  const cards: Decoration[] = [];
  state.doc.forEach((node, offset, index) => {
    if (node.type.name !== 'pageLink' || state.doc.maybeChild(index + 1)?.type.name === 'pageLink') return;
    cards.push(Decoration.widget(offset + node.nodeSize, (_view, getPos) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'docs-subpage-new';
      card.contentEditable = 'false';
      card.innerHTML = '<span class="docs-subpage-mini">' + PLUS + '</span><span class="docs-subpage-t">' + t('docs.newPage') + '</span>';
      card.addEventListener('mousedown', (event) => event.preventDefault());
      card.addEventListener('click', () => onNewPage(editor, getPos()));
      return card;
    }, { side: -1, key: 'new-page-' + cards.length, ignoreSelection: true }));
  });
  return DecorationSet.create(state.doc, cards);
}

/** A whole block left selected by a drag (a text block, list or quote) becomes a caret at its end; atoms stay selected. */
export function caretAfterDrag(state: EditorState): Transaction | null {
  const { selection } = state;
  if (!(selection instanceof NodeSelection) || selection.node.isAtom) return null;
  return state.tr.setSelection(TextSelection.near(state.doc.resolve(selection.to), -1));
}

/**
 * + and a drag grip in the gutter beside the block or list item under the pointer, as in Craft. + adds a block below and
 * opens the / menu (or a new item below an item); dragging the grip moves it, and clicking it selects it. Sub-page cards
 * drag themselves.
 */
function blockHandles() {
  return Extension.create({
    name: 'keplerBlockHandles',
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [new Plugin({
        key: new PluginKey('kepler-block-handles'),
        view: (view) => {
          const page = (view.dom.closest('.docs-page') ?? view.dom.parentElement) as HTMLElement;
          const bar = document.createElement('div');
          bar.className = 'docs-handle';
          bar.contentEditable = 'false';
          bar.innerHTML = '<button type="button" class="docs-handle-add" tabindex="-1" aria-label="' + t('docs.handle.add') + '">' + PLUS + '</button><button type="button" class="docs-handle-grip" tabindex="-1" draggable="true" aria-label="' + t('docs.handle.grip') + '">' + GRIP + '</button>';
          page.append(bar);
          const [add, grip] = bar.children as unknown as [HTMLButtonElement, HTMLButtonElement];
          let at: number | null = null, doc: PMNode | null = null, offsets: number[] = [];
          const hide = () => { at = null; bar.classList.remove('on'); };
          const blockAt = (y: number): number | null => {
            if (doc !== view.state.doc) {
              doc = view.state.doc;
              offsets = [];
              doc.forEach((_node, offset) => { offsets.push(offset); });
            }
            let low = 0, high = offsets.length - 1, hit: number | null = null;
            while (low <= high) {
              const middle = (low + high) >> 1, dom = view.nodeDOM(offsets[middle]);
              if (!(dom instanceof HTMLElement)) return null;
              const box = dom.getBoundingClientRect();
              if (y < box.top) high = middle - 1;
              else {
                hit = offsets[middle];
                if (y <= box.bottom) break;
                low = middle + 1;
              }
            }
            return hit;
          };
          const itemAt = (list: number, y: number): number | null => {
            const node = view.state.doc.nodeAt(list);
            if (!node) return null;
            for (let i = 0, offset = list + 1; i < node.childCount; offset += node.child(i++).nodeSize) {
              const dom = view.nodeDOM(offset);
              if (dom instanceof HTMLElement && y >= dom.getBoundingClientRect().top && y <= dom.getBoundingClientRect().bottom) return offset;
            }
            return null;
          };
          const targetAt = (y: number): number | null => {
            let at = blockAt(y);
            while (at !== null && LISTS.has(view.state.doc.nodeAt(at)?.type.name ?? '')) {
              const item = itemAt(at, y), node = item === null ? null : view.state.doc.nodeAt(item);
              if (item === null || !node) break;
              at = item;
              let nested: number | null = null;
              for (let i = 0, offset = item + 1; i < node.childCount; offset += node.child(i++).nodeSize) {
                const dom = view.nodeDOM(offset);
                if (LISTS.has(node.child(i).type.name) && dom instanceof HTMLElement && y >= dom.getBoundingClientRect().top) nested = offset;
              }
              if (nested === null) break;
              at = nested;
            }
            return at;
          };
          const show = (offset: number) => {
            const node = view.state.doc.nodeAt(offset), dom = view.nodeDOM(offset);
            if (!node || node.type.name === 'pageLink' || !(dom instanceof HTMLElement)) return hide();
            const line = dom.matches('ul,ol,blockquote,li') ? dom.querySelector('p') ?? dom : dom;
            const box = line.getBoundingClientRect(), base = page.getBoundingClientRect(), text = view.dom.getBoundingClientRect();
            const height = Math.min(parseFloat(getComputedStyle(line).lineHeight) || 24, box.height || 24);
            at = offset;
            bar.style.transform = 'translate(' + Math.round(text.left - base.left - 48) + 'px,' + Math.round(box.top - base.top + (height - 24) / 2) + 'px)';
            bar.classList.add('on');
          };
          const move = (event: MouseEvent) => {
            if (!view.editable || (event.buttons && !bar.contains(event.target as globalThis.Node))) return;
            if (bar.contains(event.target as globalThis.Node)) return;
            const offset = targetAt(event.clientY);
            if (offset === null) hide(); else show(offset);
          };
          add.addEventListener('mousedown', (event) => event.preventDefault());
          add.addEventListener('click', () => {
            const node = at === null ? null : view.state.doc.nodeAt(at);
            if (at === null || !node) return;
            const chain = editor.chain().focus();
            if (ITEMS.has(node.type.name)) chain.insertContentAt(at + node.nodeSize, { type: node.type.name, content: [{ type: 'paragraph' }] }).setTextSelection(at + node.nodeSize + 2).run();
            else if (node.type.name === 'paragraph' && !node.content.size) chain.setTextSelection(at + 1).insertContent('/').run();
            else chain.insertContentAt(at + node.nodeSize, { type: 'paragraph' }).setTextSelection(at + node.nodeSize + 1).insertContent('/').run();
            hide();
          });
          grip.addEventListener('click', () => {
            if (at === null) return;
            view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, at)));
            view.focus();
          });
          grip.addEventListener('dragstart', (event) => {
            const dom = at === null ? null : view.nodeDOM(at);
            if (at === null || !event.dataTransfer || !(dom instanceof HTMLElement)) return;
            const selection = NodeSelection.create(view.state.doc, at), slice = selection.content(), copy = view.serializeForClipboard(slice);
            view.dispatch(view.state.tr.setSelection(selection));
            event.dataTransfer.clearData();
            event.dataTransfer.setData('text/html', copy.dom.innerHTML);
            event.dataTransfer.setData('text/plain', copy.text);
            event.dataTransfer.effectAllowed = 'copyMove';
            event.dataTransfer.setDragImage(dom, 0, 0);
            view.dragging = { slice, move: true };
          });
          grip.addEventListener('dragend', () => {
            hide();
            const tr = caretAfterDrag(view.state);
            if (tr) view.dispatch(tr);
          });
          page.addEventListener('mousemove', move);
          page.addEventListener('mouseleave', hide);
          view.dom.addEventListener('keydown', hide);
          return {
            update: (_view, previous) => { if (!previous.doc.eq(view.state.doc)) hide(); },
            destroy: () => {
              page.removeEventListener('mousemove', move);
              page.removeEventListener('mouseleave', hide);
              view.dom.removeEventListener('keydown', hide);
              bar.remove();
            },
          };
        },
      })];
    },
  });
}

/** A sub-page as a block card, stored as its document's id and the title it had then, drawn live from `pages`. Clicking opens it. */
function pageLink({ pages, pageView, onNewPage }: RichOptions) {
  return Node.create({
    name: 'pageLink',
    group: 'block',
    atom: true,
    draggable: true,
    selectable: true,
    addAttributes() {
      return {
        docId: { default: '', parseHTML: (el) => el.getAttribute('data-doc-id') ?? '', renderHTML: (attrs) => ({ 'data-doc-id': attrs.docId }) },
        title: { default: null, parseHTML: (el) => el.getAttribute('data-title')?.slice(0, MAX_DOCUMENT_TITLE) || null, renderHTML: (attrs) => (attrs.title ? { 'data-title': attrs.title } : {}) },
      };
    },
    parseHTML() {
      return [{ tag: 'div[data-type="page-link"]', getAttrs: (el) => (PAGE_ID.test(el.getAttribute('data-doc-id') ?? '') ? null : false) }];
    },
    renderHTML({ node, HTMLAttributes }) {
      return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'page-link', class: 'page-link' }), pageLinkTitle(pages, node.attrs.docId as string, node.attrs.title as string | null)];
    },
    renderText({ node }) {
      return pageLinkTitle(pages, node.attrs.docId as string, node.attrs.title as string | null);
    },
    addCommands() {
      return { newPage: () => ({ editor }) => { onNewPage?.(editor); return !!onNewPage; } };
    },
    addProseMirrorPlugins() {
      if (!onNewPage) return [];
      const editor = this.editor;
      return [new Plugin({
        key: new PluginKey('kepler-new-page'),
        state: {
          init: (_, state) => newPageCards(state, editor, onNewPage),
          apply: (tr, cards, _, state) => (tr.docChanged ? newPageCards(state, editor, onNewPage) : cards),
        },
        props: { decorations(state) { return this.getState(state); } },
      })];
    },
    addNodeView() {
      if (pageView) return pageView;
      return ({ node }) => {
        const dom = document.createElement('div'), title = document.createElement('span');
        dom.className = 'page-link';
        dom.contentEditable = 'false';
        dom.dataset.type = 'page-link';
        dom.innerHTML = '<svg class="pl-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.75h5l3 3v9.5H4zM9 1.75v3h3M6 8.5h4M6 11h4"/></svg>';
        title.className = 'pl-title';
        dom.append(title);
        let current = node;
        const draw = () => {
          const id = current.attrs.docId as string, live = pages?.list()?.some((d) => d._id === id);
          title.textContent = pageLinkTitle(pages, id, current.attrs.title as string | null);
          dom.classList.toggle('gone', !!pages?.list() && !live);
        };
        draw();
        const off = pages?.subscribe(draw);
        dom.addEventListener('click', (event) => {
          event.preventDefault();
          const id = current.attrs.docId as string;
          if (pages?.list()?.some((d) => d._id === id)) pages.open(id);
        });
        return {
          dom,
          update: (next: PMNode) => {
            if (next.type.name !== 'pageLink') return false;
            current = next;
            draw();
            return true;
          },
          ignoreMutation: () => true,
          destroy: () => off?.(),
        };
      };
    },
  });
}

/**
 * Holds a spot in the document through later edits and puts a task's chip there once the task exists (null
 * drops it): with a space after for a typed mention, or before for one placed after selected text.
 */
export function mentionSlot(editor: Editor, pos: number, space: 'before' | 'after'): (taskId: string | null) => void {
  let at = pos, done = false;
  const track = ({ transaction }: { transaction: Transaction }) => {
    at = transaction.mapping.map(at);
  };
  editor.on('transaction', track);
  return (taskId) => {
    editor.off('transaction', track);
    if (done || !taskId || editor.isDestroyed) return;
    done = true;
    at = Math.min(at, editor.state.doc.content.size);
    const parent = editor.state.doc.resolve(at).parent;
    if (!parent.inlineContent || parent.type.spec.code) return;
    const gap = { type: 'text', text: ' ' }, chip = { type: 'taskMention', attrs: { taskId } };
    editor.chain().insertContentAt(at, space === 'after' ? [chip, gap] : [gap, chip]).run();
  };
}

/** Puts the picked task's chip where "@query" was typed; Create makes the todo first and drops its chip in once it exists. */
export function pickMention(editor: Editor, item: MentionItem, range: Range, tasks: TaskMentions): void {
  if (item.kind === 'task') {
    editor.chain().focus().insertContentAt(range, [{ type: 'taskMention', attrs: { taskId: item.task.id } }, { type: 'text', text: ' ' }]).run();
    return;
  }
  editor.chain().focus().deleteRange(range).run();
  const place = mentionSlot(editor, range.from, 'after');
  void (tasks.create?.(item.title) ?? Promise.resolve(null)).then(place, () => place(null));
}

/** The selected text for "Create task", and the slot right after it for the new task's chip. */
export function selectionTask(editor: Editor, tasks?: TaskMentions): { text: string; place: (taskId: string | null) => void } | null {
  const { from, to, empty } = editor.state.selection;
  if (empty) return null;
  const text = editor.state.doc.textBetween(from, to, '\n', (leaf) => (leaf.type.name === 'taskMention' ? mentionText(tasks, leaf.attrs.taskId as string) : '')).trim();
  return text ? { text, place: mentionSlot(editor, to, 'before') } : null;
}

/**
 * Shows another device's version as one change limited to what differs, outside the undo history: the caret and
 * scroll stay where they were, and ⌘Z only takes back what was typed here.
 */
export function showVersion(editor: Editor, content: Record<string, unknown>): void {
  const tr = versionTr(editor.state, content);
  if (tr) editor.view.dispatch(tr);
}

export function versionTr(state: EditorState, content: Record<string, unknown>): Transaction | null {
  const next = state.schema.nodeFromJSON(content);
  const start = state.doc.content.findDiffStart(next.content);
  if (start === null) return null;
  let { a, b } = state.doc.content.findDiffEnd(next.content) ?? { a: state.doc.content.size, b: next.content.size };
  const overlap = start - Math.min(a, b);
  if (overlap > 0) { a += overlap; b += overlap; }
  return state.tr.replace(start, a, next.slice(start, b)).setMeta('addToHistory', false).setMeta('preventUpdate', true);
}

/** Uploads an image and answers with the https URL to embed. */
export type ImageUploader = (file: File) => Promise<string>;

export interface RichOptions {
  placeholder?: string;
  /** The documents sub-page cards show and open; without it they show the title saved with them. */
  pages?: PageLinks;
  /** Draws sub-page cards in place of the plain one. */
  pageView?: NodeViewRenderer;
  /** Makes a sub-page of this document and links it at the caret, or at `at`: turns on the Page command and a New page card after each run of sub-pages. */
  onNewPage?: (editor: Editor, at?: number) => void;
  /** Shows + (add a block) and a drag grip beside the block under the pointer. */
  blockHandles?: boolean;
  /** The tasks that task chips show; without it chips read "Task". */
  tasks?: TaskMentions;
  /** Turns on the "@" task picker, which reports here as you type. Needs `tasks`. */
  onMention?: (state: MentionState | null) => void;
  upload?: ImageUploader;
  onUploadError?: (error: unknown) => void;
  /** Opens an attached file (a PDF…); without it, a new window. */
  onOpenFile?: (url: string, name: string) => void;
  /** ⌘K with text selected: open the link field. */
  onLinkKey?: () => void;
  /** Turns on the size check: a paste that would take the document past MAX_DOCUMENT_LENGTH is refused whole and reported here with the length it would have made. */
  onTooLarge?: (length: number) => void;
  /** Hands each upload to the document it was added to (documentUploads.ts), so it outlives the editor; answers each one's id and placeholder. Without it an upload ends with its editor. */
  keepUploads?: (files: File[]) => { id: string; dom: HTMLElement }[];
  /** A Markdown file on this Mac (markdownDoc.ts): every heading level, table column alignment, raw Markdown blocks and pictures from relative paths. */
  markdownFile?: boolean;
}

export { MAX_FILE_BYTES };

export const uploadsKey = new PluginKey<DecorationSet>('kepler-uploads');

/** An upload's placeholder at `at`; clicks on its buttons (Retry, Remove) stay out of the editor. */
export const uploadWidget = (at: number, id: string | object, dom: HTMLElement, side: number): Decoration =>
  Decoration.widget(at, dom, { id, side, stopEvent: (event) => event.target instanceof Element && !!event.target.closest('button') });

function uploadPlaceholder(file: File): HTMLElement {
  const box = document.createElement('span');
  box.className = 'doc-uploading';
  box.contentEditable = 'false';
  box.setAttribute('role', 'img');
  box.setAttribute('aria-label', t('docs.uploading', { name: file.name || t('docs.fileLower') }));
  if (file.type.startsWith('image/') && !/hei[cf]/.test(file.type)) {
    const preview = document.createElement('img');
    preview.src = URL.createObjectURL(file);
    preview.alt = '';
    box.append(preview);
  } else box.textContent = file.name || t('docs.block.file');
  return box;
}

/** Uploads files and inserts each one as its own block at `pos` (the selection when omitted): pictures as images, anything else (a PDF…) as a file card. Until each upload finishes, a placeholder (the picture itself, faded) holds its place and follows edits around it, so the file lands where it was pasted, before anything typed meanwhile, and the caret stays put. With `keep` the uploads belong to the document instead of the editor (documentUploads.ts). */
export function insertImages(editor: Editor, files: File[], upload: ImageUploader, onError: (error: unknown) => void, pos?: number, keep?: RichOptions['keepUploads']): boolean {
  if (!files.length) return false;
  const tr = editor.state.tr;
  if (pos === undefined && !tr.selection.empty) tr.deleteSelection();
  const $at = tr.doc.resolve(pos ?? tr.selection.from);
  const at = $at.parent.isTextblock && !$at.parent.content.size && $at.depth ? $at.before() : $at.pos;
  if (keep) {
    const kept = keep(files);
    editor.view.dispatch(tr.setMeta(uploadsKey, { add: kept.map((slot, index) => uploadWidget(at, slot.id, slot.dom, index - kept.length)) }));
    return true;
  }
  const slots = files.map((file, index) => ({ file, id: {}, dom: uploadPlaceholder(file), side: index - files.length }));
  editor.view.dispatch(tr.setMeta(uploadsKey, { add: slots.map((slot) => uploadWidget(at, slot.id, slot.dom, slot.side)) }));
  for (const slot of slots) void (async () => {
    const { file } = slot;
    let node: Record<string, unknown> | null = null;
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error(t('docs.upload.overLimit', { name: file.name }));
      const src = await upload(file), image = mediaTypeOf(file).startsWith('image/');
      if (image) {
        const loading = new globalThis.Image();
        loading.src = src;
        await loading.decode().catch(() => undefined);
      }
      node = image ? { type: 'image', attrs: { src, alt: file.name } } : { type: 'fileAttachment', attrs: { src, name: file.name || 'File', size: file.size } };
    } catch (error) {
      onError(error);
    }
    const preview = slot.dom.querySelector('img');
    if (preview) URL.revokeObjectURL(preview.src);
    if (editor.isDestroyed) return;
    const held = uploadsKey.getState(editor.state)?.find(undefined, undefined, (spec) => spec.id === slot.id)[0];
    editor.chain().command(({ tr: next }) => { next.setMeta(uploadsKey, { remove: slot.id }); return true; })
      .command(({ commands }) => !node || !held || commands.insertContentAt(held.from, node, { updateSelection: false })).run();
  })();
  return true;
}

const fileSize = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`);

/** An attached file (a PDF…) as a card with its name and size; clicking it opens the file. */
function fileAttachment(options: RichOptions) {
  return Node.create({
    name: 'fileAttachment',
    group: 'block',
    atom: true,
    draggable: true,
    addAttributes() {
      return { src: { default: '' }, name: { default: 'File' }, size: { default: null } };
    },
    parseHTML() {
      return [{ tag: 'a[data-file]', getAttrs: (el) => ({ src: (el as HTMLElement).getAttribute('href') ?? '', name: (el as HTMLElement).dataset.name ?? 'File', size: Number((el as HTMLElement).dataset.size) || null }) }];
    },
    renderHTML({ node }) {
      const { src, name, size } = node.attrs as { src: string; name: string; size: number | null };
      const kind = /\.pdf$/i.test(name) ? 'PDF' : (name.split('.').pop() ?? '').toUpperCase().slice(0, 4) || 'FILE';
      return ['a', { 'data-file': '', 'data-name': name, 'data-size': size ?? '', href: src, target: '_blank', rel: 'noopener', class: 'doc-file', contenteditable: 'false' },
        ['span', { class: 'doc-file-kind' }, kind],
        ['span', { class: 'doc-file-text' }, ['span', { class: 'doc-file-name' }, name], ['span', { class: 'doc-file-size' }, size ? fileSize(size) : '']]];
    },
    addProseMirrorPlugins() {
      return [new Plugin({
        key: new PluginKey('kepler-file-open'),
        props: {
          handleClickOn: (_view, _pos, node, _nodePos, event) => {
            if (node.type.name !== 'fileAttachment') return false;
            event.preventDefault();
            const src = node.attrs.src as string;
            if (options.onOpenFile) options.onOpenFile(src, node.attrs.name as string);
            else window.open(src, '_blank', 'noopener');
            return true;
          },
          handleDOMEvents: {
            click: (_view, event) => {
              if (!(event.target as Element | null)?.closest?.('a.doc-file')) return false;
              event.preventDefault();
              return true;
            },
          },
        },
      })];
    },
  });
}

/** Paste, drop and the Image command upload pictures instead of embedding them as data. */
function imageUpload(options: RichOptions) {
  return Extension.create({
    name: 'keplerImages',
    addCommands() {
      return {
        pickImage: () => ({ editor }) => {
          const upload = options.upload;
          if (!upload) return false;
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = 'image/*';
          input.multiple = true;
          input.onchange = () => insertImages(editor, [...(input.files ?? [])], upload, options.onUploadError ?? (() => undefined), undefined, options.keepUploads);
          input.click();
          return true;
        },
        pickFile: () => ({ editor }) => {
          const upload = options.upload;
          if (!upload) return false;
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = 'application/pdf,.pdf,*/*';
          input.multiple = true;
          input.onchange = () => insertImages(editor, [...(input.files ?? [])], upload, options.onUploadError ?? (() => undefined), undefined, options.keepUploads);
          input.click();
          return true;
        },
      };
    },
    addProseMirrorPlugins() {
      const editor = this.editor, upload = options.upload, onError = options.onUploadError ?? (() => undefined);
      if (!upload) return [];
      return [new Plugin<DecorationSet>({
        key: uploadsKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, set) => {
            const change = tr.getMeta(uploadsKey) as { add?: Decoration[]; remove?: object } | undefined;
            let next = set.map(tr.mapping, tr.doc);
            if (change?.add) next = next.add(tr.doc, change.add);
            if (change?.remove) next = next.remove(next.find(undefined, undefined, (spec) => spec.id === change.remove));
            return next;
          },
        },
        props: { decorations: (state) => uploadsKey.getState(state) },
      }), new Plugin({
        key: new PluginKey('kepler-image-upload'),
        props: {
          handlePaste: (_view, event) => insertImages(editor, [...(event.clipboardData?.files ?? [])], upload, onError, undefined, options.keepUploads),
          handleDrop: (view, event) => {
            const files = [...((event as DragEvent).dataTransfer?.files ?? [])];
            const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
            if (!insertImages(editor, files, upload, onError, at, options.keepUploads)) return false;
            event.preventDefault();
            return true;
          },
        },
      })];
    },
  });
}

/** Markdown pasted as plain text (a ChatGPT answer, a README) becomes blocks, headings past level 3 paste as level 3, and with `onTooLarge` a paste that would take the document past its size limit is refused whole. */
function pasting(options: RichOptions) {
  return Extension.create({
    name: 'keplerPaste',
    addProseMirrorPlugins() {
      return [new Plugin({
        key: new PluginKey('kepler-paste'),
        props: {
          transformPastedHTML: (html) => html.replace(/<(\/?)h[4-6](?=[\s>])/gi, '<$1h3'),
          handlePaste: (view, event, slice) => {
            const data = event.clipboardData, text = data?.getData('text/plain') ?? '';
            let pasted: Slice | null = null;
            if (text && !data?.types.includes('text/html') && !view.state.selection.$from.parent.type.spec.code && looksLikeMarkdown(text)) {
              try {
                const blocks = markdownBlocks(text);
                if (blocks.length) pasted = Slice.maxOpen(Fragment.fromJSON(view.state.schema, blocks));
              } catch { pasted = null; }
            }
            if (!pasted && !options.onTooLarge) return false;
            const tr = view.state.tr.replaceSelection(pasted ?? slice);
            if (options.onTooLarge) {
              const length = JSON.stringify(tr.doc.toJSON()).length;
              if (length > MAX_DOCUMENT_LENGTH) { options.onTooLarge(length); return true; }
            }
            if (!pasted) return false;
            view.dispatch(tr.scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
            return true;
          },
        },
      })];
    },
  });
}

/** ⌘K turns the selected text into a link, or edits the link the caret is in; anywhere else it falls through to the command menu. */
function linkKey(options: RichOptions) {
  return Extension.create({
    name: 'keplerLinks',
    addCommands() {
      return { editLink: () => () => { options.onLinkKey?.(); return !!options.onLinkKey; } };
    },
    addKeyboardShortcuts() {
      return { 'Mod-k': ({ editor }) => (!editor.state.selection.empty || !!linkAt(editor.state, editor.state.selection.from)) && editor.commands.editLink() };
    },
  });
}

/** An http(s) or mailto link from what someone typed; bare domains get https. */
export function linkHref(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (/^(https?:\/\/|mailto:)/i.test(value)) return value;
  if (/^localhost(:\d+)?(\/\S*)?$/.test(value)) return `http://${value}`;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(value)) return `https://${value}`;
  return null;
}

/** A whole link in the document: where it starts and ends, and where it goes. */
export interface LinkSpan { from: number; to: number; href: string }

/** The link touching `pos` (starting there, ending there or around it), whole. */
export function linkAt(state: EditorState, pos: number): LinkSpan | null {
  const type = state.schema.marks.link;
  if (!type) return null;
  const $pos = state.doc.resolve(pos);
  const mark = type.isInSet($pos.nodeAfter?.marks ?? []) ?? type.isInSet($pos.nodeBefore?.marks ?? []);
  const range = mark && getMarkRange($pos, type, mark.attrs);
  return mark && range ? { ...range, href: mark.attrs.href as string } : null;
}

/** Points the link somewhere else, or takes it off and keeps the text when `input` is blank; one undo step. Null when `input` isn't a link. */
export function editLinkTr(state: EditorState, link: LinkSpan, input: string): Transaction | null {
  const type = state.schema.marks.link;
  if (!input.trim()) return state.tr.removeMark(link.from, link.to, type);
  const href = linkHref(input);
  return href ? state.tr.addMark(link.from, link.to, type.create({ href })) : null;
}

/** A table column's alignment from a Markdown file's delimiter row (:---, ---:, :---:). */
const ALIGN = { align: { default: null, parseHTML: (element: HTMLElement) => element.style.textAlign || null, renderHTML: (attrs: { align?: string | null }) => (attrs.align ? { style: `text-align: ${attrs.align}` } : {}) } };

/** Markdown kept as written: front matter, HTML, link definitions, anything rich text can't show. It reads and edits as plain text. */
export const RawBlock = Node.create({
  name: 'rawBlock',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  addAttributes() {
    return { kind: { default: null, parseHTML: (element) => element.getAttribute('data-kind'), renderHTML: (attrs) => (attrs.kind ? { 'data-kind': attrs.kind } : {}) } };
  },
  parseHTML() { return [{ tag: 'pre[data-raw]', preserveWhitespace: 'full' }]; },
  renderHTML({ HTMLAttributes }) { return ['pre', mergeAttributes(HTMLAttributes, { 'data-raw': '', class: 'docs-raw-block' }), ['code', 0]]; },
});

/** A file's pictures: a web address shows the picture; a path on this Mac (./shot.png) shows its name, and stays as written. */
const LocalImage = Image.extend({
  renderHTML({ HTMLAttributes }) {
    const src = String(HTMLAttributes.src ?? '');
    if (/^(https?:|data:)/i.test(src)) return ['img', HTMLAttributes];
    return ['figure', { class: 'docs-image-local', title: src }, String(HTMLAttributes.alt || src.split('/').pop() || src)];
  },
});

export function documentExtensions(onSlash: (state: SlashState | null) => void, options: RichOptions = {}) {
  const Slash = Extension.create({
    name: 'documentSlash',
    addProseMirrorPlugins() {
      let current: SuggestionProps<BlockCommand> | null = null, selected = 0;
      const publish = () => {
        if (current) onSlash({ items: current.items, selected, range: current.range, rect: current.clientRect?.() ?? null });
      };
      return [Suggestion<BlockCommand>({
        editor: this.editor,
        pluginKey: slashKey,
        char: '/',
        startOfLine: true,
        allowSpaces: true,
        allow: ({ state }) => !state.selection.$from.parent.type.spec.code,
        items: ({ query, editor }) => matchingCommands(query, editor.isActive('table')).filter((item) => (item.id !== 'page' || !!options.onNewPage) && (item.id !== 'image' || !!options.upload)),
        command: ({ editor, range, props }) => selectBlock(editor, props, range),
        render: () => ({
          onStart: (props) => { current = props; selected = 0; publish(); },
          onUpdate: (props) => { current = props; selected = 0; publish(); },
          onExit: () => { current = null; onSlash(null); },
          onKeyDown: ({ event, view }) => {
            if (event.key === 'Escape') { exitSuggestion(view, slashKey); return true; }
            if (!current?.items.length) return false;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + current.items.length) % current.items.length;
              publish();
              return true;
            }
            if (event.key === 'Enter') { current.command(current.items[selected]); return true; }
            return false;
          },
        }),
      })];
    },
  });
  const tasks = options.tasks, onMention = options.onMention;
  const Mention = Extension.create({
    name: 'documentMention',
    addProseMirrorPlugins() {
      if (!tasks || !onMention) return [];
      let current: SuggestionProps<MentionItem> | null = null, selected = 0;
      const publish = () => {
        if (current) onMention({ items: current.items, selected, range: current.range, rect: current.clientRect?.() ?? null });
      };
      return [Suggestion<MentionItem>({
        editor: this.editor,
        pluginKey: mentionKey,
        char: '@',
        allowSpaces: true,
        allow: ({ state, range }) => !state.selection.$from.parent.type.spec.code && !/^@\s/.test(state.doc.textBetween(range.from, range.to)),
        items: ({ query }) => mentionItems(tasks.list() ?? [], query),
        command: ({ editor, range, props }) => pickMention(editor, props, range, tasks),
        render: () => ({
          onStart: (props) => { current = props; selected = 0; publish(); },
          onUpdate: (props) => { current = props; selected = 0; publish(); },
          onExit: () => { current = null; onMention(null); },
          onKeyDown: ({ event, view }) => {
            if (event.key === 'Escape') { exitSuggestion(view, mentionKey); return true; }
            if (!current?.items.length) return false;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + current.items.length) % current.items.length;
              publish();
              return true;
            }
            if (event.key === 'Enter') { current.command(current.items[selected]); return true; }
            return false;
          },
        }),
      })];
    },
  });
  const file = !!options.markdownFile;
  return [
    StarterKit.configure({ heading: { levels: file ? [1, 2, 3, 4, 5, 6] : [1, 2, 3] }, link: { openOnClick: true, autolink: true, linkOnPaste: true, defaultProtocol: 'https', protocols: ['mailto'] } }),
    Placeholder.configure({ placeholder: () => options.placeholder ?? t('docs.placeholder') }),
    (file ? LocalImage : Image).configure({ inline: false, allowBase64: false }),
    ...(file ? [RawBlock] : []),
    fileAttachment(options),
    imageUpload(options),
    pasting(options),
    linkKey(options),
    TaskList,
    TaskItem.configure({ nested: true }),
    Table.configure({ resizable: false }),
    TableRow,
    file ? TableHeader.extend({ addAttributes() { return { ...this.parent?.(), ...ALIGN }; } }) : TableHeader,
    file ? TableCell.extend({ addAttributes() { return { ...this.parent?.(), ...ALIGN }; } }) : TableCell,
    Slash,
    taskMention(tasks),
    pageLink(options),
    ...(options.blockHandles ? [blockHandles()] : []),
    Mention,
  ];
}
