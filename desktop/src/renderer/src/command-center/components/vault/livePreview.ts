// Draws what `preview.ts` decides, inside CodeMirror.
import { Facet, StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import type { Wiki } from '../../MarkdownView';
import { preview, type Piece } from './preview';

export type { Wiki };

export const wikiFacet = Facet.define<() => Wiki, () => Wiki>({
  combine: (values) => values[0] ?? (() => ({ exists: () => false, open: () => {} })),
});
/** Sent when the set of notes changed, so links are checked again. */
export const notesChanged = StateEffect.define<null>();
const focusChanged = StateEffect.define<boolean>();

function wikiButton(view: EditorView, target: string, label: string, known: boolean): HTMLElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `kp-md-wiki${known ? '' : ' is-missing'}`;
  button.textContent = label;
  button.title = known ? target : `Create ${target}`;
  // Before the editor moves the cursor there, which would turn the link back into its source.
  button.addEventListener('mousedown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    view.state.facet(wikiFacet)().open(target);
  });
  button.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') view.state.facet(wikiFacet)().open(target);
  });
  return button;
}

class WikiWidget extends WidgetType {
  constructor(readonly target: string, readonly label: string, readonly known: boolean) {
    super();
  }
  eq(other: WikiWidget): boolean {
    return other.target === this.target && other.label === this.label && other.known === this.known;
  }
  toDOM(view: EditorView): HTMLElement {
    return wikiButton(view, this.target, this.label, this.known);
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class TextWidget extends WidgetType {
  constructor(readonly className: string, readonly text: string) {
    super();
  }
  eq(other: TextWidget): boolean {
    return other.className === this.className;
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = this.className;
    span.textContent = this.text;
    return span;
  }
}

class TaskWidget extends WidgetType {
  constructor(readonly from: number, readonly done: boolean) {
    super();
  }
  eq(other: TaskWidget): boolean {
    return other.done === this.done && other.from === this.from;
  }
  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'kp-md-task';
    box.checked = this.done;
    box.setAttribute('aria-label', this.done ? 'Mark as not done' : 'Mark as done');
    box.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      // `[ ]` is three characters: only the one in the middle changes.
      view.dispatch({ changes: { from: this.from + 1, to: this.from + 2, insert: this.done ? ' ' : 'x' }, userEvent: 'input.task' });
    });
    return box;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

const INLINE = /(\[\[[^\]\n]+\]\]|\*\*[^*]+\*\*|`[^`]+`)/;

/** A cell's text with its links, bold and code. Built node by node: a note is never read as HTML. */
function fill(view: EditorView, cell: HTMLElement, text: string): void {
  for (const part of text.split(INLINE)) {
    if (part.startsWith('[[')) {
      const [target = '', label] = part.slice(2, -2).split('|');
      cell.append(wikiButton(view, target.trim(), (label ?? target).trim(), view.state.facet(wikiFacet)().exists(target.trim())));
    } else if (part.startsWith('**') || part.startsWith('`')) {
      const bold = part.startsWith('*');
      const node = document.createElement(bold ? 'strong' : 'code');
      node.textContent = part.slice(bold ? 2 : 1, bold ? -2 : -1);
      cell.append(node);
    } else if (part) cell.append(part);
  }
}

class TableWidget extends WidgetType {
  constructor(readonly from: number, readonly rows: string[][], readonly stamp: string) {
    super();
  }
  eq(other: TableWidget): boolean {
    return other.stamp === this.stamp && other.from === this.from;
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'kp-md-table';
    const table = wrap.appendChild(document.createElement('table'));
    this.rows.forEach((row, index) => {
      const line = table.appendChild(document.createElement('tr'));
      for (const text of row) fill(view, line.appendChild(document.createElement(index ? 'td' : 'th')), text);
    });
    wrap.addEventListener('mousedown', (event) => {
      event.preventDefault();
      view.dispatch({ selection: { anchor: this.from } });
      view.focus();
    });
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

function decorate(state: EditorState, focused: boolean): DecorationSet {
  const wiki = state.facet(wikiFacet)();
  const ranges: Array<Range<Decoration>> = [];
  const selection = focused ? state.selection.ranges.map(({ from, to }) => ({ from, to })) : [];
  for (const piece of preview(state.doc.toString(), selection)) {
    const decoration = drawn(piece, wiki);
    if (decoration) ranges.push(piece.kind === 'line' ? decoration.range(piece.from) : decoration.range(piece.from, piece.to));
  }
  return Decoration.set(ranges, true);
}

function drawn(piece: Piece, wiki: Wiki): Decoration | null {
  if (piece.kind === 'line') return Decoration.line({ class: piece.class });
  if (piece.from === piece.to) return null;
  switch (piece.kind) {
    case 'mark':
      return Decoration.mark({ class: piece.class, attributes: piece.href ? { 'data-href': piece.href } : undefined });
    case 'hide':
      return Decoration.replace({});
    case 'bullet':
      return Decoration.replace({ widget: new TextWidget('kp-md-bullet', '•') });
    case 'rule':
      return Decoration.replace({ widget: new TextWidget('kp-md-rule', '') });
    case 'task':
      return Decoration.replace({ widget: new TaskWidget(piece.from, piece.done) });
    case 'wiki':
      return Decoration.replace({ widget: new WikiWidget(piece.target, piece.label, wiki.exists(piece.target)) });
    case 'table': {
      const links = piece.rows.flat().join(' ').match(/\[\[[^\]|\n]+/g) ?? [];
      const stamp = `${JSON.stringify(piece.rows)}${links.map((l) => (wiki.exists(l.slice(2).trim()) ? 1 : 0)).join('')}`;
      return Decoration.replace({ widget: new TableWidget(piece.from, piece.rows, stamp), block: true });
    }
  }
}

// Whole tables are replaced, so the decorations must come from the state and not from the viewport.
const field = StateField.define<{ focused: boolean; decorations: DecorationSet }>({
  create: (state) => ({ focused: false, decorations: decorate(state, false) }),
  update(value, transaction) {
    let focused = value.focused;
    let again = transaction.docChanged || Boolean(transaction.selection);
    for (const effect of transaction.effects) {
      if (effect.is(focusChanged)) focused = effect.value;
      if (effect.is(focusChanged) || effect.is(notesChanged)) again = true;
    }
    return again ? { focused, decorations: decorate(transaction.state, focused) } : value;
  },
  provide: (self) => EditorView.decorations.from(self, (value) => value.decorations),
});

const openLinks = EditorView.domEventHandlers({
  mousedown(event) {
    const href = (event.target as HTMLElement).closest<HTMLElement>('[data-href]')?.dataset.href;
    // Only web addresses leave the app.
    if (!href || !/^https?:\/\//i.test(href) || !(event.ctrlKey || event.metaKey)) return false;
    window.open(href, '_blank', 'noopener,noreferrer');
    return true;
  },
});

export const livePreview: Extension = [field, openLinks, EditorView.focusChangeEffect.of((_, focusing) => focusChanged.of(focusing))];
