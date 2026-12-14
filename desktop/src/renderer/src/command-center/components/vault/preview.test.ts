import { describe, expect, it } from 'vitest';
import { preview, type Piece } from './preview';

const at = (position: number) => [{ from: position, to: position }];
const shown = (text: string, pieces: Piece[], kind: Piece['kind']) => pieces.filter((p) => p.kind === kind).map((p) => text.slice(p.from, p.to));

describe('the live preview of a note', () => {
  const note = '# Title\n\nSome **bold** and [[Palette|the colors]] #design';

  it('hides the marks of a page that is only being read', () => {
    const pieces = preview(note, []);

    expect(shown(note, pieces, 'hide')).toEqual(['# ', '**', '**']);
    expect(pieces.find((p) => p.kind === 'wiki')).toMatchObject({ target: 'Palette', label: 'the colors' });
    expect(pieces).toContainEqual({ kind: 'line', from: 0, to: 0, class: 'kp-md-h1' });
    expect(pieces.filter((p) => p.kind === 'mark' && p.class === 'kp-md-tag').map((p) => note.slice(p.from, p.to))).toEqual(['#design']);
  });

  it('gives back the marks where the cursor is, and only there', () => {
    expect(shown(note, preview(note, at(note.indexOf('bold'))), 'hide')).toEqual(['# ']);
    expect(shown(note, preview(note, at(note.indexOf('colors'))), 'wiki')).toEqual([]);
    expect(shown(note, preview(note, at(2)), 'hide')).toEqual(['**', '**']);
  });

  it('leaves code as written', () => {
    const text = '`[[not a link]] #no`\n\n```\n[[nor this]]\n```';

    expect(preview(text, []).filter((p) => p.kind === 'wiki')).toEqual([]);
    expect(preview(text, []).filter((p) => p.kind === 'mark' && p.class === 'kp-md-tag')).toEqual([]);
  });

  it('draws lists, tasks, rules and links', () => {
    const text = '- one\n- [x] done\n\n---\n\n[site](https://example.com)';
    const pieces = preview(text, []);

    expect(shown(text, pieces, 'bullet')).toEqual(['-']);
    expect(pieces.find((p) => p.kind === 'task')).toMatchObject({ done: true });
    expect(shown(text, pieces, 'rule')).toEqual(['---']);
    expect(pieces.find((p) => p.kind === 'mark' && p.href)).toMatchObject({ href: 'https://example.com' });
    expect(shown(text, pieces, 'hide')).toEqual(['- ', '[', '](https://example.com)']);
  });

  it('draws a table whole, and shows its source while the cursor is in it', () => {
    const text = 'Before\n\n| A | B |\n| - | - |\n| 1 | [[N]] |';
    const table = preview(text, []).find((p) => p.kind === 'table');

    expect(table).toMatchObject({ rows: [['A', 'B'], ['1', '[[N]]']] });
    expect(preview(text, []).some((p) => p.kind === 'wiki')).toBe(false);
    expect(preview(text, at(text.length)).some((p) => p.kind === 'table')).toBe(false);
  });
});
