// The elements of a whiteboard: what is stored, what a person draws and what the Orchestrator writes.

export const BOARD_COLORS = ['gray', 'blue', 'green', 'yellow', 'orange', 'pink', 'purple'] as const;
export type BoardColor = (typeof BOARD_COLORS)[number];
export type ShapeKind = 'box' | 'ellipse' | 'diamond' | 'note';
export type BoardType = 'shape' | 'section' | 'text' | 'stroke' | 'arrow';

export interface BoardElement {
  id: string;
  type: BoardType;
  kind?: ShapeKind;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color: BoardColor;
  /** A pen line: x0, y0, x1, y1… from the element's corner. */
  points?: number[];
  from?: string;
  to?: string;
}

/** What the Orchestrator may write: positions are its own, ids only join its arrows. */
export interface BoardShape {
  id?: string;
  kind: ShapeKind | 'section' | 'text' | 'arrow';
  text?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  color?: string;
  from?: string;
  to?: string;
}

export const SIZES: Record<Exclude<BoardShape['kind'], 'arrow'>, { w: number; h: number }> = {
  box: { w: 220, h: 100 },
  ellipse: { w: 200, h: 110 },
  diamond: { w: 180, h: 130 },
  note: { w: 180, h: 180 },
  section: { w: 560, h: 340 },
  text: { w: 320, h: 48 },
};

const TYPES: readonly BoardType[] = ['shape', 'section', 'text', 'stroke', 'arrow'];
const number = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
export const colorOf = (value: unknown, fallback: BoardColor = 'gray'): BoardColor =>
  BOARD_COLORS.includes(value as BoardColor) ? (value as BoardColor) : fallback;

/** Stored content is read as untrusted: what is not an element is left out. */
export function readElements(content: unknown): BoardElement[] {
  const list = (content as { elements?: unknown } | null)?.elements;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw: Partial<BoardElement> | null): BoardElement[] => {
    if (!raw || typeof raw.id !== 'string' || !TYPES.includes(raw.type as BoardType)) return [];
    return [
      {
        ...raw,
        id: raw.id,
        type: raw.type as BoardType,
        x: number(raw.x, 0),
        y: number(raw.y, 0),
        w: number(raw.w, 200),
        h: number(raw.h, 100),
        text: typeof raw.text === 'string' ? raw.text : '',
        color: colorOf(raw.color),
      },
    ];
  });
}

export function nextId(elements: BoardElement[]): () => string {
  let highest = elements.reduce((max, el) => Math.max(max, Number(/^e(\d+)$/.exec(el.id)?.[1] ?? 0)), 0);
  return () => `e${++highest}`;
}

/** Removes elements and the arrows that would be left hanging. */
export function without(elements: BoardElement[], ids: ReadonlySet<string>): BoardElement[] {
  return elements.filter((el) => !ids.has(el.id) && !(el.type === 'arrow' && (ids.has(el.from!) || ids.has(el.to!))));
}

/** Adds the Orchestrator's shapes under what is already there, so nothing lands on anyone's work. */
export function addShapes(elements: BoardElement[], shapes: BoardShape[]): BoardElement[] {
  const id = nextId(elements);
  const named = new Map<string, string>();
  const added: BoardElement[] = [];
  shapes.forEach((shape, index) => {
    if (shape.kind === 'arrow') return;
    const size = SIZES[shape.kind];
    const el: BoardElement = {
      id: id(),
      type: shape.kind === 'section' || shape.kind === 'text' ? shape.kind : 'shape',
      ...(shape.kind === 'section' || shape.kind === 'text' ? {} : { kind: shape.kind }),
      x: number(shape.x, index * 300),
      y: number(shape.y, 0),
      w: number(shape.w, size.w),
      h: number(shape.h, size.h),
      text: (shape.text ?? '').slice(0, 2000),
      color: colorOf(shape.color, shape.kind === 'note' ? 'yellow' : shape.kind === 'text' || shape.kind === 'section' ? 'gray' : 'blue'),
    };
    if (shape.id) named.set(shape.id, el.id);
    added.push(el);
  });

  const placed = elements.filter((el) => el.type !== 'arrow');
  if (placed.length && added.length) {
    const dx = Math.min(...placed.map((el) => el.x)) - Math.min(...added.map((el) => el.x));
    const dy = Math.max(...placed.map((el) => el.y + el.h)) + 80 - Math.min(...added.map((el) => el.y));
    for (const el of added) {
      el.x += dx;
      el.y += dy;
    }
  }

  for (const shape of shapes) {
    const from = shape.kind === 'arrow' && shape.from ? named.get(shape.from) : undefined;
    const to = shape.kind === 'arrow' && shape.to ? named.get(shape.to) : undefined;
    if (from && to) added.push({ id: id(), type: 'arrow', from, to, x: 0, y: 0, w: 0, h: 0, text: (shape.text ?? '').slice(0, 200), color: 'gray' });
  }
  // Sections lie under what they frame.
  return [...elements, ...added.sort((a, b) => Number(b.type === 'section') - Number(a.type === 'section'))];
}

/** Keeps what changed here since `base`, and takes everything else from `remote`. */
export function mergeBoards(base: BoardElement[], local: BoardElement[], remote: BoardElement[]): BoardElement[] {
  const map = (list: BoardElement[]): Map<string, BoardElement> => new Map(list.map((el) => [el.id, el]));
  const [was, mine, theirs] = [map(base), map(local), map(remote)];
  const ids = new Set([...theirs.keys(), ...mine.keys()]);
  const merged = [...ids].flatMap((key) => {
    const changedHere = JSON.stringify(mine.get(key)) !== JSON.stringify(was.get(key));
    const el = changedHere ? mine.get(key) : theirs.get(key);
    return el ? [el] : [];
  });
  const alive = new Set(merged.map((el) => el.id));
  return merged.filter((el) => el.type !== 'arrow' || (alive.has(el.from!) && alive.has(el.to!)));
}

/** A pen line in board coordinates, as an element with its own box. */
export function strokeFrom(path: Array<{ x: number; y: number }>, id: string, color: BoardColor): BoardElement | null {
  if (path.length < 2) return null;
  const x = Math.min(...path.map((p) => p.x));
  const y = Math.min(...path.map((p) => p.y));
  const points = path.flatMap((p) => [Math.round(p.x - x), Math.round(p.y - y)]);
  return { id, type: 'stroke', x, y, w: Math.max(8, Math.max(...path.map((p) => p.x)) - x), h: Math.max(8, Math.max(...path.map((p) => p.y)) - y), text: '', color, points };
}
