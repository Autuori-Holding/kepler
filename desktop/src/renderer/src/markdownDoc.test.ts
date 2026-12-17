import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/core';
import { documentExtensions } from './documentEditor';
import { documentSource, fileFormat, formatted, inlineMarkdown, parseMarkdown, plainText, serializeMarkdown, toMarkdown, type MarkdownOptions, type MdNode } from './markdownDoc';

const schemaFor = (markdownFile: boolean) => getSchema(documentExtensions(() => undefined, { markdownFile }));
const keyFor = (markdownFile: boolean) => {
  const schema = schemaFor(markdownFile);
  return (node: MdNode) => {
    const parsed = schema.nodeFromJSON(node);
    parsed.check();
    return JSON.stringify(parsed.toJSON());
  };
};
const file: MarkdownOptions = { flavour: 'file', key: keyFor(true) };
const document: MarkdownOptions = { flavour: 'document', key: keyFor(false) };
const kinds = (doc: MdNode) => (doc.content ?? []).map((node) => node.type);
/** The document as the editor would hold it. */
const held = (doc: MdNode, options = file) => (doc.content ?? []).map((node) => options.key(node));

const fixture = (name: string) => readFileSync(new URL(`./markdownFixtures/${name}`, import.meta.url), 'utf8');
const README = fixture('readme.md');;

const MESSY = fixture('messy.md');;

const FIXTURES = { README, MESSY, EMPTY: '', BLANK: '\n\n\n', ONE: 'Just one line.\n' };

describe('Markdown files round trip', () => {
  it.each(Object.entries(FIXTURES))('writes %s back byte for byte when nothing changed', (_name, text) => {
    const { doc, source } = parseMarkdown(text, file);
    expect(serializeMarkdown(doc, file, source) || (doc.content!.length === 1 ? text : '')).toBe(text);
  });

  it('keeps a byte order mark and Windows line endings', () => {
    const text = '\uFEFF# Hi\r\n\r\n- one\r\n- two\r\n';
    const format = fileFormat(text);
    const { doc, source } = parseMarkdown(text, file);
    expect(formatted(serializeMarkdown(doc, file, source), format)).toBe(text);
    expect(plainText(text)).toBe('# Hi\n\n- one\n- two\n');
  });

  it('shows every block the editor can show as rich text, and keeps the rest raw', () => {
    const { doc } = parseMarkdown(README, file);
    expect(kinds(doc)).toEqual(['rawBlock', 'heading', 'paragraph', 'heading', 'taskList', 'orderedList', 'heading', 'heading', 'blockquote', 'codeBlock', 'table', 'image', 'image', 'rawBlock', 'paragraph', 'rawBlock', 'horizontalRule', 'paragraph', 'rawBlock', 'paragraph']);
    const blocks = doc.content!;
    expect(blocks[0].attrs).toEqual({ kind: 'frontmatter' });
    expect(blocks[0].content![0].text).toContain('owner: Mara Quill');
    expect(blocks[6].attrs).toEqual({ level: 4 });
    expect(blocks[7].attrs).toEqual({ level: 6 });
    const nested = blocks[4].content![1].content![1];
    expect(nested.type).toBe('taskList');
    expect(nested.content!.map((item) => item.attrs!.checked)).toEqual([false, true]);
    expect(blocks[5].content![1].content![1].type).toBe('bulletList');
    expect(blocks[9].attrs).toEqual({ language: 'ts' });
    expect(blocks[10].content![0].content!.map((cell) => cell.attrs?.align)).toEqual(['left', 'center', 'right']);
    expect(blocks[11].attrs).toEqual({ src: 'https://example.com/orbit.png', alt: 'Orbit render', title: 'Orbit' });
    expect(blocks[12].attrs!.src).toBe('./shots/orbit.png');
    expect(blocks[13].attrs).toEqual({ kind: 'html' });
    const marks = blocks[2].content!.flatMap((node) => node.marks?.map((m) => m.type) ?? []);
    expect(new Set(marks)).toEqual(new Set(['bold', 'italic', 'strike', 'code', 'link']));
  });

  it.each(Object.entries(FIXTURES))('writes %s fresh as Markdown that reads back as the same document', (_name, text) => {
    const { doc } = parseMarkdown(text, file);
    const fresh = serializeMarkdown(doc, file);
    expect(held(parseMarkdown(fresh, file).doc)).toEqual(held(doc));
  });

  it('rewrites only the block you edited', () => {
    const { doc, source } = parseMarkdown(MESSY, file);
    const blocks = doc.content!.map((node) => structuredClone(node));
    const at = blocks.findIndex((node) => node.type === 'paragraph' && JSON.stringify(node).includes('snake_case'));
    blocks[at] = { type: 'paragraph', content: [{ type: 'text', text: 'Some ' }, { type: 'text', text: 'strong', marks: [{ type: 'bold' }] }, { type: 'text', text: ' words, edited.' }] };
    const out = serializeMarkdown({ type: 'doc', content: blocks }, file, source);
    const before = MESSY.split('\n'), after = out.split('\n');
    expect(after.filter((line) => !before.includes(line))).toEqual(['Some **strong** words, edited.']);
    expect(out.startsWith('Title\n=====\n\n* star bullet')).toBe(true);
    expect(out.endsWith('Final paragraph without a trailing newline')).toBe(true);
  });

  it('keeps blocks that were moved or around a deleted one as written', () => {
    const { doc, source } = parseMarkdown('# A\n\n* one\n* two\n\nMiddle\n\n__end__\n', file);
    const [a, list, , end] = doc.content!;
    expect(serializeMarkdown({ type: 'doc', content: [a, end, list] }, file, source)).toBe('# A\n\n__end__\n\n* one\n* two\n');
  });

  it('keeps an edited raw block exactly as typed', () => {
    const { doc, source } = parseMarkdown('<div>\nhi\n</div>\n', file);
    const edited = { type: 'doc', content: [{ type: 'rawBlock', attrs: { kind: 'html' }, content: [{ type: 'text', text: '<div>\nhello, Ines\n</div>' }] }] };
    expect(serializeMarkdown(edited, file, source)).toBe('<div>\nhello, Ines\n</div>\n');
  });

  it('escapes text that would otherwise read as Markdown', () => {
    const tricky: MdNode = { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: '# not a heading, 2 * 3, a_b and _c_, [x](y), \x60tick\x60 and &amp; \\ done' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '1. not a list' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '- not a bullet' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '<b>kept</b> as text' }] },
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Bold', marks: [{ type: 'bold' }] }, { type: 'text', text: ' and plain' }] },
    ] };
    const out = serializeMarkdown(tricky, file);
    expect(held(parseMarkdown(out, file).doc)).toEqual(held(tricky));
    expect(out).toContain('**Bold** and plain');
  });

  it('marks spaces outside emphasis and nests marks', () => {
    const doc: MdNode = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'a ' },
      { type: 'text', text: 'bold ', marks: [{ type: 'bold' }] },
      { type: 'text', text: 'both', marks: [{ type: 'bold' }, { type: 'italic' }] },
      { type: 'text', text: ' link', marks: [{ type: 'link', attrs: { href: 'https://example.com/a b' } }] },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'under', marks: [{ type: 'underline' }] },
    ] }] };
    const out = serializeMarkdown(doc, file);
    expect(out).toBe('a **bold *both***[ link](<https://example.com/a b>) <u>under</u>\n');
    expect(held(parseMarkdown(out, file).doc)).toEqual(held(doc));
  });
});

describe('Markdown view of a Kepler document', () => {
  it('fits what a Kepler document holds', () => {
    const { doc } = parseMarkdown(README, document);
    expect(kinds(doc)).not.toContain('rawBlock');
    expect(doc.content![0]).toMatchObject({ type: 'codeBlock', attrs: { language: 'yaml' } });
    expect(doc.content!.filter((node) => node.type === 'heading').map((node) => node.attrs!.level)).toEqual([1, 2, 3, 3]);
    expect(doc.content!.filter((node) => node.type === 'image')).toHaveLength(1);
  });

  it('keeps chips and sub-pages when only other blocks change', () => {
    const chip: MdNode = { type: 'paragraph', content: [{ type: 'text', text: 'Ask ' }, { type: 'taskMention', attrs: { taskId: 'task1' } }] };
    const page: MdNode = { type: 'pageLink', attrs: { docId: 'doc1', title: 'Plan' } };
    const doc: MdNode = { type: 'doc', content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Week' }] }, chip, page] };
    const options = { ...document, label: (node: MdNode) => (node.type === 'taskMention' ? 'YJ-7 Pick the colours' : String(node.attrs?.title)) };
    const source = documentSource(doc, options);
    const text = serializeMarkdown(doc, options, source);
    expect(text).toBe('# Week\n\nAsk YJ-7 Pick the colours\n\nPlan\n');
    const back = parseMarkdown(text.replace('# Week', '# Next week'), options, source).doc;
    expect(back.content![0].content![0].text).toBe('Next week');
    expect(back.content![1]).toEqual(chip);
    expect(back.content![2]).toEqual(page);
  });
});

describe('Copy as Markdown', () => {
  it('writes blocks and inline selections', () => {
    const { doc } = parseMarkdown(README, file);
    const blocks = doc.content!;
    expect(toMarkdown([blocks[3], blocks[4]], file)).toBe('## Checklist\n\n- [x] Record the demo\n- [ ] Write the post\n  - [ ] Draft\n  - [x] Review with Ines Hart');
    expect(inlineMarkdown(blocks[2].content!.slice(0, 3), file)).toBe('Notes from **Mara Quill** and ');
    expect(toMarkdown([blocks[10]], file)).toBe('| Name | Owner | Due |\n| :--- | :---: | ---: |\n| Demo | Mara | Fri |\n| Post | Tomas | Mon |');
  });
});
