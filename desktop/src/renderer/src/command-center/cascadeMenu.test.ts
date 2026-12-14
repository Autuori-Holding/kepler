import { describe, expect, it } from 'vitest';
import { filterMenu, nextIndex, placeSubmenu, sectionRuns, type MenuNode } from './cascadeMenu';

const viewport = { width: 1000, height: 600 };
const row = (left: number, top: number) => ({ left, right: left + 228, top, bottom: top + 32 });

describe('placeSubmenu', () => {
  it('opens to the right of the parent panel, level with the row', () => {
    expect(placeSubmenu({ left: 100, right: 340, top: 50, bottom: 400 }, row(106, 120), { width: 240, height: 200 }, viewport))
      .toEqual({ side: 'right', left: 344, top: 114, maxHeight: 200 });
  });
  it('flips to the left when the right side has no room', () => {
    expect(placeSubmenu({ left: 660, right: 900, top: 50, bottom: 400 }, row(666, 120), { width: 240, height: 200 }, viewport))
      .toEqual({ side: 'left', left: 416, top: 114, maxHeight: 200 });
  });
  it('stays inside the bottom edge', () => {
    expect(placeSubmenu({ left: 100, right: 340, top: 300, bottom: 590 }, row(106, 560), { width: 240, height: 200 }, viewport).top).toBe(392);
  });
  it('limits a tall panel to the viewport', () => {
    expect(placeSubmenu({ left: 100, right: 340, top: 0, bottom: 400 }, row(106, 120), { width: 240, height: 900 }, viewport))
      .toMatchObject({ top: 8, maxHeight: 584 });
  });
  it('clamps on the roomier side when neither side fits', () => {
    expect(placeSubmenu({ left: 60, right: 300, top: 0, bottom: 400 }, row(66, 100), { width: 240, height: 100 }, { width: 400, height: 600 }))
      .toMatchObject({ side: 'right', left: 152 });
  });
});

const nodes: MenuNode[] = [
  {
    id: 'shop',
    label: 'Online shop',
    children: [
      { id: 'dev', label: 'Development', children: [{ id: 'rev', label: 'Reviewer' }, { id: 'cod', label: 'Programmer' }] },
      { id: 'content', label: 'Content', hint: 'two writers' },
    ],
  },
  { id: 'gym', label: 'Gym app', children: [{ id: 'qa', label: 'Tester' }] },
  { id: 'city', label: 'Città' },
];

describe('filterMenu', () => {
  it('returns everything for an empty or blank query', () => {
    expect(filterMenu(nodes, '')).toEqual(nodes);
    expect(filterMenu(nodes, '   ')).toEqual(nodes);
  });
  it('keeps every child of a node that matches', () => {
    expect(filterMenu(nodes, 'gym')).toEqual([nodes[1]]);
  });
  it('keeps only the path that leads to a matching descendant', () => {
    expect(filterMenu(nodes, 'REVIEW')).toEqual([
      { id: 'shop', label: 'Online shop', children: [{ id: 'dev', label: 'Development', children: [{ id: 'rev', label: 'Reviewer' }] }] },
    ]);
  });
  it('ignores accents and looks at the hint', () => {
    expect(filterMenu(nodes, 'citta').map((n) => n.id)).toEqual(['city']);
    expect(filterMenu(nodes, 'writers')[0]?.children?.map((n) => n.id)).toEqual(['content']);
  });
  it('returns nothing when nothing matches, without touching the input', () => {
    const before = JSON.stringify(nodes);
    expect(filterMenu(nodes, 'zzz')).toEqual([]);
    expect(JSON.stringify(nodes)).toBe(before);
  });
});

describe('nextIndex', () => {
  it('wraps in both directions', () => {
    expect(nextIndex(0, 1, 3)).toBe(1);
    expect(nextIndex(2, 1, 3)).toBe(0);
    expect(nextIndex(0, -1, 3)).toBe(2);
  });
  it('starts from an edge when nothing is focused', () => {
    expect(nextIndex(-1, 1, 3)).toBe(0);
    expect(nextIndex(-1, -1, 3)).toBe(2);
  });
  it('returns -1 for an empty list', () => {
    expect(nextIndex(-1, 1, 0)).toBe(-1);
  });
});

describe('sectionRuns', () => {
  it('groups consecutive nodes that share a section', () => {
    const list: MenuNode[] = [
      { id: '1', label: 'a', section: 'A' },
      { id: '2', label: 'b', section: 'A' },
      { id: '3', label: 'c' },
      { id: '4', label: 'd', section: 'A' },
    ];
    expect(sectionRuns(list).map((run) => [run.section, run.items.map((n) => n.id)])).toEqual([
      ['A', ['1', '2']],
      [undefined, ['3']],
      ['A', ['4']],
    ]);
    expect(sectionRuns([])).toEqual([]);
  });
});
