// Overlap layout for one day column, ported from the mockup's layoutDay().
// Overlapping blocks cascade with a 14px indent per level; blocks that start within
// 30 minutes of a block they overlap sit side by side instead. When Kepler sessions and
// Google events overlap each other, layoutTogether() puts them in side-by-side columns.

export interface Span {
  start: number;
  end: number;
}

export interface Placed<T extends Span> {
  b: T;
  depth: number;
  /** Drawn on top of another block, so it gets a panel-colored outline. */
  casc: boolean;
  /** Place within a side-by-side group, and the group's size (1 when alone). */
  i: number;
  n: number;
  /** How many of the `n` places it spans (1 unless a column layout lets it widen into free columns). */
  span: number;
  left: string;
  width: string;
}

/** Expects blocks sorted by start, longest first on ties. */
export function layoutDay<T extends Span>(bs: readonly T[]): Placed<T>[] {
  interface Rec {
    b: T;
    depth: number;
    grp: Rec[] | null;
  }
  const recs: Rec[] = [];
  for (const b of bs) {
    const ov = recs.filter((r) => r.b.start < b.end && b.start < r.b.end);
    const rec: Rec = { b, depth: 0, grp: null };
    if (ov.length) {
      const near = ov.find((r) => b.start - r.b.start < 30);
      if (near) {
        if (!near.grp) near.grp = [near];
        near.grp.push(rec);
        rec.grp = near.grp;
        rec.depth = near.depth;
      } else rec.depth = Math.max(...ov.map((r) => r.depth)) + 1;
    }
    recs.push(rec);
  }
  return recs.map((r) => {
    const base = r.depth * 14, n = r.grp ? r.grp.length : 1, i = r.grp ? r.grp.indexOf(r) : 0;
    return {
      b: r.b,
      depth: r.depth,
      casc: r.depth > 0 || i > 0,
      i,
      n,
      span: 1,
      left: `calc(${base + 2}px + (100% - ${base + 6}px) * ${(i / n).toFixed(4)})`,
      width: `calc((100% - ${base + 6}px) / ${n} - ${n > 1 ? 2 : 0}px)`,
    };
  });
}

/**
 * Google Calendar's column layout for one overlap cluster (blocks sorted by start): each block takes the first column that's free
 * when it starts, every block in the cluster shares the cluster's column count, and a block widens right into columns that stay
 * free for its whole length.
 */
function columns<T extends Span>(bs: readonly T[]): Placed<T>[] {
  const cols: T[][] = [];
  const at = bs.map((b) => {
    let c = cols.findIndex((col) => col[col.length - 1].end <= b.start);
    if (c < 0) c = cols.push([]) - 1;
    cols[c].push(b);
    return c;
  });
  const n = cols.length;
  return bs.map((b, k) => {
    const i = at[k];
    let span = 1;
    while (i + span < n && !cols[i + span].some((o) => o.start < b.end && b.start < o.end)) span++;
    return {
      b,
      depth: 0,
      casc: false,
      i,
      n,
      span,
      left: `calc(2px + (100% - 6px) * ${(i / n).toFixed(4)})`,
      width: `calc((100% - 6px) * ${(span / n).toFixed(4)} - ${n > 1 ? 2 : 0}px)`,
    };
  });
}

/**
 * Sessions and Google events in one day column (sorted by start, longest first on ties). Blocks that overlap only their own kind
 * keep layoutDay's cascade; an overlap cluster holding both kinds splits into side-by-side columns, so a long session narrows
 * instead of covering your calendar. `isEvent` tells the kinds apart.
 */
export function layoutTogether<T extends Span>(bs: readonly T[], isEvent: (b: T) => boolean): Placed<T>[] {
  const out: Placed<T>[] = [];
  let cluster: T[] = [], end = -1;
  const flush = () => {
    if (!cluster.length) return;
    const mixed = cluster.some(isEvent) && !cluster.every(isEvent);
    out.push(...(mixed ? columns(cluster) : layoutDay(cluster)));
    cluster = [];
  };
  for (const b of bs) {
    if (b.start >= end) flush();
    cluster.push(b);
    end = cluster.length === 1 ? b.end : Math.max(end, b.end);
  }
  flush();
  return out;
}

/** The same placement in points for a column `w` wide, with `indent` per cascade level. */
export function placeAt(p: Pick<Placed<Span>, 'depth' | 'i' | 'n'> & { span?: number }, w: number, indent = 14): { left: number; width: number } {
  const base = p.depth * indent, room = w - base - 6;
  return { left: base + 2 + room * (p.i / p.n), width: (room * (p.span ?? 1)) / p.n - (p.n > 1 ? 2 : 0) };
}

/** Sort order the calendar uses before laying out a day. */
export const byStartThenLongest = (a: Span, b: Span): number => a.start - b.start || b.end - b.start - (a.end - a.start);
