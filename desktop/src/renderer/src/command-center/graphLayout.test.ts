import { describe, expect, it } from 'vitest';
import { layoutGraph, type LayoutNode } from './graphLayout';

const groups = ['a', 'b', 'c'];
const nodes: LayoutNode[] = groups.flatMap((group) => [0, 1, 2, 3].map((i) => ({ id: `${group}${i}`, group })));
const edges = groups.flatMap((g) => [{ from: `${g}0`, to: `${g}1` }, { from: `${g}1`, to: `${g}2` }, { from: `${g}2`, to: `${g}3` }]);
const size = { width: 800, height: 600 };
const distance = (p: { x: number; y: number }, q: { x: number; y: number }) => Math.hypot(p.x - q.x, p.y - q.y);

describe('layoutGraph', () => {
  const placed = layoutGraph(nodes, edges, size);
  const pairs = nodes.flatMap((a, i) => nodes.slice(i + 1).map((b) => [a, b] as const));

  it('is deterministic', () => {
    expect([...layoutGraph(nodes, edges, size)]).toEqual([...placed]);
  });
  it('places every node inside the margins', () => {
    expect(placed.size).toBe(12);
    for (const p of placed.values()) {
      expect(p.x).toBeGreaterThanOrEqual(40);
      expect(p.x).toBeLessThanOrEqual(760);
      expect(p.y).toBeGreaterThanOrEqual(40);
      expect(p.y).toBeLessThanOrEqual(560);
    }
  });
  it('keeps nodes apart', () => {
    for (const [a, b] of pairs) expect(distance(placed.get(a.id)!, placed.get(b.id)!)).toBeGreaterThanOrEqual(32);
  });
  it('clusters groups', () => {
    const mean = (same: boolean) => {
      const list = pairs.filter(([a, b]) => (a.group === b.group) === same).map(([a, b]) => distance(placed.get(a.id)!, placed.get(b.id)!));
      return list.reduce((sum, d) => sum + d, 0) / list.length;
    };
    expect(mean(true)).toBeLessThan(mean(false) * 0.75);
  });
  it('handles the small cases', () => {
    expect(layoutGraph([], [], size).size).toBe(0);
    expect(layoutGraph([{ id: 'x', group: 'a' }], [], size).get('x')).toEqual({ x: 400, y: 300 });
    expect(layoutGraph(nodes, edges, { width: 0, height: 0 }).get('a0')).toEqual({ x: 0, y: 0 });
    expect(layoutGraph(nodes, [{ from: 'a0', to: 'nobody' }], size).size).toBe(12);
  });
  it('stays fast and finite with 150 nodes', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `n${i}`, group: groups[i % 3]! }));
    const start = performance.now();
    const result = layoutGraph(many, many.slice(1).map((n, i) => ({ from: `n${i}`, to: n.id })), size);
    expect(performance.now() - start).toBeLessThan(2500);
    for (const p of result.values()) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
  });
});
