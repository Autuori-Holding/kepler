import { describe, expect, it } from 'vitest';
import { FIRST_PAGE, type BoardElement } from './boardModel';
import { align, distribute, duplicate, fromJson, nudge, reorder, toJson } from './boardEdit';

function box(id: string, x: number, y: number, w = 100, h = 50): BoardElement {
  return { id, type: 'shape', kind: 'box', x, y, w, h, text: '', color: 'blue' };
}

const arrow = (id: string, from: string, to: string): BoardElement => ({ id, type: 'arrow', from, to, x: 0, y: 0, w: 0, h: 0, text: '', color: 'gray' });

describe('boardEdit', () => {
  it('duplicates selected boxes and their arrow', () => {
    const input = [box('e1', 10, 20), box('e2', 40, 60), arrow('e3', 'e1', 'e2')];
    const result = duplicate(input, new Set(['e1', 'e2', 'e3']));

    expect(result.added).toEqual(['e4', 'e5', 'e6']);
    expect(result.elements).toHaveLength(6);
    expect(result.elements[3]).toEqual({ ...box('e1', 34, 44), id: 'e4' });
    expect(result.elements[4]).toEqual({ ...box('e2', 64, 84), id: 'e5' });
    expect(result.elements[5]).toEqual({ ...arrow('e6', 'e4', 'e5'), x: 24, y: 24 });
  });

  it('does not duplicate an arrow with an unselected end', () => {
    const input = [box('e1', 10, 20), box('e2', 40, 60), box('e3', 90, 100), arrow('e4', 'e1', 'e3')];
    const result = duplicate(input, new Set(['e1', 'e2']));

    expect(result.added).toEqual(['e5', 'e6']);
    expect(result.elements).toHaveLength(6);
    expect(result.elements.filter((el) => el.type === 'arrow').map((el) => el.id)).toEqual(['e4']);
  });

  it('aligns left, right and centre Y', () => {
    const input = [box('e1', 10, 0), box('e2', 50, 100), box('e3', 90, 200)];
    const ids = new Set(['e1', 'e2', 'e3']);

    expect(align(input, ids, 'left').map((el) => el.x)).toEqual([10, 10, 10]);
    expect(align(input, ids, 'right').map((el) => el.x)).toEqual([90, 90, 90]);
    expect(align([box('e1', 0, 0), box('e2', 0, 100)], new Set(['e1', 'e2']), 'centerY').map((el) => el.y)).toEqual([50, 50]);
  });

  it('returns the same array when aligning fewer than two elements', () => {
    const input = [box('e1', 10, 20)];

    expect(align(input, new Set(['e1']), 'left')).toBe(input);
  });

  it('distributes boxes with equal gaps', () => {
    const input = [box('e1', 0, 0), box('e2', 10, 0), box('e3', 300, 0)];

    expect(distribute(input, new Set(['e1', 'e2', 'e3']), 'x').map((el) => el.x)).toEqual([0, 150, 300]);
  });

  it('reorders to front and back', () => {
    const front = reorder([box('e1', 0, 0), box('e2', 0, 0), box('e3', 0, 0)], new Set(['e1']), 'front');
    expect(front.map((el) => el.id)).toEqual(['e2', 'e3', 'e1']);

    const section: BoardElement = { id: 's1', type: 'section', x: 0, y: 0, w: 560, h: 340, text: '', color: 'gray' };
    const back = reorder([section, box('e1', 0, 0), box('e2', 0, 0), box('e3', 0, 0)], new Set(['e3']), 'back');
    expect(back.map((el) => el.id)).toEqual(['s1', 'e3', 'e1', 'e2']);
  });

  it('nudges only selected movable elements', () => {
    const input = [box('e1', 10, 20), box('e2', 40, 60), arrow('e3', 'e1', 'e2')];
    const result = nudge(input, new Set(['e1', 'e3']), 5, -3);

    expect(result[0]).toEqual(box('e1', 15, 17));
    expect(result[1]).toEqual(box('e2', 40, 60));
    expect(result[2]).toEqual(arrow('e3', 'e1', 'e2'));
  });

  it('round trips JSON with new ids and joined arrows', () => {
    const input = [box('e10', 10, 20), box('e20', 120, 70), arrow('e30', 'e10', 'e20')];
    const text = toJson(input, FIRST_PAGE);

    expect(JSON.parse(text)).toEqual({ kind: 'kepler-whiteboard', version: 1, elements: input });
    expect(fromJson(text, [], FIRST_PAGE)).toEqual({
      elements: [box('e1', 10, 20), box('e2', 120, 70), arrow('e3', 'e1', 'e2')],
      added: ['e1', 'e2', 'e3'],
    });
  });

  it('rejects invalid JSON and other kinds', () => {
    expect(fromJson('not json', [], FIRST_PAGE)).toBeNull();
    expect(fromJson('{"kind":"other","version":1,"elements":[]}', [], FIRST_PAGE)).toBeNull();
  });

  it('does not mutate its input', () => {
    const input = [box('e1', 0, 0), box('e2', 10, 20), box('e3', 300, 40), arrow('e4', 'e1', 'e3')];
    const before = JSON.stringify(input);
    const ids = new Set(['e1', 'e2', 'e3', 'e4']);

    duplicate(input, ids);
    align(input, ids, 'centerX');
    distribute(input, ids, 'x');
    reorder(input, new Set(['e1']), 'front');
    nudge(input, new Set(['e1']), 5, 6);
    fromJson(toJson(input, FIRST_PAGE), input, FIRST_PAGE);

    expect(JSON.stringify(input)).toBe(before);
  });
});