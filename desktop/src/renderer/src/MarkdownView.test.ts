import { describe, expect, it, vi } from 'vitest';
import { getSchema } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { documentExtensions } from './documentEditor';
import { parseMarkdown, serializeMarkdown, toMarkdown, type MdNode } from './markdownDoc';
import { copyMarkdown, fileDocumentId, filePathOf, isFileDocument, markdownOptions, selectionMarkdown } from './MarkdownView';

const schema = getSchema(documentExtensions(() => undefined, { markdownFile: true }));
const options = markdownOptions(schema, 'file');
const TEXT = '# Launch\n\nShip **the demo** with *Tomas Bell* and [notes](https://example.com/n).\n\n- [x] Record\n- [ ] Post\n  - [ ] Draft\n\n| Who | When |\n| :-- | --: |\n| Mara | Fri |\n';
const { doc } = parseMarkdown(TEXT, options);
const node = schema.nodeFromJSON(doc);
/** The selection between the first places that \`from\` and \`to\` occur in the document's text. */
const at = (text: string, end = false) => {
  let found = -1;
  node.descendants((child, pos) => {
    if (found < 0 && child.isText && child.text!.includes(text)) found = pos + child.text!.indexOf(text) + (end ? text.length : 0);
  });
  return found;
};
const editorWith = (selection: (state: EditorState) => EditorState['selection']) => {
  const state = EditorState.create({ schema, doc: node });
  return { state: state.apply(state.tr.setSelection(selection(state))) } as unknown as Editor;
};

describe('Copy as Markdown', () => {
  it('copies a selection inside one paragraph as inline Markdown', () => {
    const editor = editorWith((s) => TextSelection.create(s.doc, at('Ship'), at('Bell', true)));
    expect(selectionMarkdown(editor, options)).toBe('Ship **the demo** with *Tomas Bell*');
  });

  it('copies a selection across blocks with the blocks it touches', () => {
    const editor = editorWith((s) => TextSelection.create(s.doc, at('Launch'), at('Post', true)));
    expect(selectionMarkdown(editor, options)).toBe('# Launch\n\nShip **the demo** with *Tomas Bell* and [notes](https://example.com/n).\n\n- [x] Record\n- [ ] Post');
  });

  it('copies selected table cells as a table', () => {
    const editor = editorWith((s) => {
      let cells: number[] = [];
      s.doc.descendants((child, pos) => { if (child.type.name === 'tableHeader' || child.type.name === 'tableCell') cells.push(pos); });
      return CellSelection.create(s.doc, cells[0], cells[3]);
    });
    expect(selectionMarkdown(editor, options)).toBe('| Who | When |\n| :--- | ---: |\n| Mara | Fri |');
  });

  it('copies nothing for an empty selection, and the whole file as written', () => {
    expect(selectionMarkdown(editorWith((s) => TextSelection.create(s.doc, 3)), options)).toBe('');
    expect(serializeMarkdown(node.toJSON() as MdNode, options, parseMarkdown(TEXT, options).source)).toBe(TEXT);
  });

  it('copies a Kepler document with chips as their task and sub-pages as their title', () => {
    const documentSchema = getSchema(documentExtensions(() => undefined));
    const labelled = markdownOptions(documentSchema, 'document', (n: MdNode) => (n.type === 'taskMention' ? 'YJ-7 Pick the colours' : 'Launch plan'));
    const content: MdNode[] = [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Next' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Ask about ' }, { type: 'taskMention', attrs: { taskId: 'task1' } }] },
      { type: 'pageLink', attrs: { docId: 'doc1', title: null } },
    ];
    expect(toMarkdown(content, labelled)).toBe('## Next\n\nAsk about YJ-7 Pick the colours\n\nLaunch plan');
    const state = EditorState.create({ schema: documentSchema, doc: documentSchema.nodeFromJSON({ type: 'doc', content }) });
    const editor = { state: state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 18))) } as unknown as Editor;
    expect(selectionMarkdown(editor, labelled)).toBe('## Next\n\nAsk about YJ-7 Pick the colours');
  });

  it('puts it on the clipboard', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    copyMarkdown('**hi**', 'selection');
    expect(writeText).toHaveBeenCalledWith('**hi**');
    vi.unstubAllGlobals();
  });
});

describe('file document ids', () => {
  it('carry the file’s path', () => {
    const id = fileDocumentId('/Users/mara/Notes/orbit.md');
    expect(isFileDocument(id) && !isFileDocument('k57doc') && !isFileDocument(null)).toBe(true);
    expect(filePathOf(id)).toBe('/Users/mara/Notes/orbit.md');
  });
});
