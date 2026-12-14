import { describe, expect, it } from 'vitest';
import { toSvg, wrap } from './boardExport';
import { addShapes, mergeBoards, onPage, pagesOf, readElements, without, type BoardElement } from './boardModel';

const el = (id: string, over: Partial<BoardElement> = {}): BoardElement => ({ id, type: 'shape', kind: 'box', x: 0, y: 0, w: 220, h: 100, text: id, color: 'blue', ...over });
const page = el('p2', { type: 'page', text: 'Ideas' });

describe('whiteboard pages, comments, tables and pictures', () => {
  const board = [el('e1'), page, el('e2', { page: 'p2' }), el('c1', { type: 'comment', page: 'p2' }), el('r1', { type: 'reply', from: 'c1' })];

  it('keeps each page to itself and drops a page with what was on it', () => {
    expect(pagesOf(board).map((p) => p.name)).toEqual(['Page 1', 'Ideas']);
    expect(onPage(board, 'p0').map((e) => e.id)).toEqual(['e1']);
    expect(onPage(board, 'p2').map((e) => e.id)).toEqual(['e2', 'c1']);
    expect(without(board, new Set(['p2'])).map((e) => e.id)).toEqual(['e1']);
  });

  it('keeps both replies written at once, and none for a removed comment', () => {
    const base = [el('c1', { type: 'comment' })];
    const mine = [...base, el('r-a', { type: 'reply', from: 'c1' })];
    const theirs = [...base, el('r-b', { type: 'reply', from: 'c1' })];
    expect(mergeBoards(base, mine, theirs).map((e) => e.id)).toEqual(['c1', 'r-b', 'r-a']);
    expect(mergeBoards(base, mine, []).map((e) => e.id)).toEqual([]);
  });

  it('refuses a picture that would be fetched, and squares a ragged table', () => {
    const read = readElements({
      elements: [
        { id: 'i1', type: 'image', src: 'https://example.com/track.png' },
        { id: 'i2', type: 'image', src: 'data:image/png;base64,AAAA' },
        { id: 't1', type: 'table', rows: [['a', 'b'], ['c'], 7] },
      ],
    });
    expect(read.map((e) => e.id)).toEqual(['i2', 't1']);
    expect(read[1].rows).toEqual([['a', 'b'], ['c', ''], ['', '']]);
  });

  it('draws one page as a picture, with its words escaped and comments left out', () => {
    const { svg, width } = toSvg([el('e1', { text: '<b>&' }), el('e2', { x: 400 }), el('a', { type: 'arrow', from: 'e1', to: 'e2' }), el('c', { type: 'comment', text: 'secret note' }), el('z', { page: 'p2', text: 'elsewhere' })], 'p0');
    expect(svg).toContain('&#60;b&#62;&#38;');
    expect(svg).toContain('marker-end');
    expect(svg).not.toContain('secret note');
    expect(svg).not.toContain('elsewhere');
    expect(width).toBe(700);
  });

  it('wraps long words', () => {
    expect(wrap('one two threeeeeeeeee', 55, 10)).toEqual(['one two', 'threeeeeee', 'eee']);
  });

  it('lets the Orchestrator write a table', () => {
    expect(addShapes([], [{ kind: 'table', rows: [['Plan', 'Price']] }])[0]).toMatchObject({ type: 'table', rows: [['Plan', 'Price']] });
  });
});
