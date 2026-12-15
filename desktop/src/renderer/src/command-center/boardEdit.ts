import { FIRST_PAGE, nextId, pageOf, readElements, type BoardElement } from './boardModel';

const MOVABLE = (el: BoardElement): boolean => el.type !== 'arrow' && el.type !== 'page' && el.type !== 'reply';

export function duplicate(elements: BoardElement[], ids: ReadonlySet<string>, tag = '', offset = 24): { elements: BoardElement[]; added: string[] } {
  const chosen = elements.filter((el) => ids.has(el.id) && MOVABLE(el));
  const id = nextId(elements, tag);
  const renamed = new Map<string, string>();
  const copies = chosen.map((el) => {
    const newId = id();
    renamed.set(el.id, newId);
    const copy: BoardElement = { ...el, id: newId, x: el.x + offset, y: el.y + offset };
    if (el.type === 'table' && el.rows) copy.rows = el.rows.map((r) => [...r]);
    if (el.type === 'stroke' && el.points) copy.points = [...el.points];
    return copy;
  });
  const arrows = elements.flatMap((el) => {
    if (el.type !== 'arrow' || el.from === undefined || el.to === undefined) return [];
    const from = renamed.get(el.from);
    const to = renamed.get(el.to);
    if (!from || !to) return [];
    const newId = id();
    return [{ ...el, id: newId, from, to, x: el.x + offset, y: el.y + offset }];
  });
  const added = [...copies, ...arrows].map((el) => el.id);
  return { elements: [...elements, ...copies, ...arrows], added };
}

export type AlignMode = 'left' | 'centerX' | 'right' | 'top' | 'centerY' | 'bottom';

export function align(elements: BoardElement[], ids: ReadonlySet<string>, mode: AlignMode): BoardElement[] {
  const chosen = elements.filter((el) => ids.has(el.id) && MOVABLE(el));
  if (chosen.length < 2) return elements;
  const selected = new Set(chosen.map((el) => el.id));
  const minX = Math.min(...chosen.map((el) => el.x));
  const maxX = Math.max(...chosen.map((el) => el.x + el.w));
  const minY = Math.min(...chosen.map((el) => el.y));
  const maxY = Math.max(...chosen.map((el) => el.y + el.h));
  return elements.map((el) => {
    if (!selected.has(el.id)) return el;
    const x =
      mode === 'left'
        ? Math.round(minX)
        : mode === 'right'
          ? Math.round(maxX - el.w)
          : mode === 'centerX'
            ? Math.round((minX + maxX) / 2 - el.w / 2)
            : el.x;
    const y =
      mode === 'top'
        ? Math.round(minY)
        : mode === 'bottom'
          ? Math.round(maxY - el.h)
          : mode === 'centerY'
            ? Math.round((minY + maxY) / 2 - el.h / 2)
            : el.y;
    return { ...el, x, y };
  });
}

export function distribute(elements: BoardElement[], ids: ReadonlySet<string>, axis: 'x' | 'y'): BoardElement[] {
  const chosen = elements.filter((el) => ids.has(el.id) && MOVABLE(el));
  if (chosen.length < 3) return elements;
  const selected = new Set(chosen.map((el) => el.id));
  const sorted = [...chosen].sort((a, b) => (axis === 'x' ? a.x - b.x : a.y - b.y));
  const size = (el: BoardElement): number => (axis === 'x' ? el.w : el.h);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const firstStart = axis === 'x' ? first.x : first.y;
  const lastEnd = axis === 'x' ? last.x + last.w : last.y + last.h;
  const gap = (lastEnd - firstStart - sorted.reduce((sum, el) => sum + size(el), 0)) / (sorted.length - 1);
  const position = new Map<string, number>();
  position.set(first.id, firstStart);
  position.set(last.id, axis === 'x' ? last.x : last.y);
  let cursor = firstStart + size(first) + gap;
  for (let i = 1; i < sorted.length - 1; i++) {
    position.set(sorted[i].id, Math.round(cursor));
    cursor += size(sorted[i]) + gap;
  }
  return elements.map((el) => {
    if (!selected.has(el.id)) return el;
    return axis === 'x' ? { ...el, x: position.get(el.id)! } : { ...el, y: position.get(el.id)! };
  });
}

export function reorder(elements: BoardElement[], ids: ReadonlySet<string>, to: 'front' | 'back'): BoardElement[] {
  const chosen = elements.filter((el) => ids.has(el.id));
  const rest = elements.filter((el) => !ids.has(el.id));
  if (to === 'front') return [...rest, ...chosen];
  return [...rest.filter((el) => el.type === 'section'), ...chosen, ...rest.filter((el) => el.type !== 'section')];
}

export function nudge(elements: BoardElement[], ids: ReadonlySet<string>, dx: number, dy: number): BoardElement[] {
  return elements.map((el) => (ids.has(el.id) && MOVABLE(el) ? { ...el, x: el.x + dx, y: el.y + dy } : el));
}

export function toJson(elements: BoardElement[], page: string): string {
  const movable = elements.filter((el) => MOVABLE(el) && pageOf(el) === page);
  const alive = new Set(movable.map((el) => el.id));
  const arrows = elements.filter((el) => el.type === 'arrow' && el.from !== undefined && el.to !== undefined && alive.has(el.from) && alive.has(el.to));
  return JSON.stringify({ kind: 'kepler-whiteboard', version: 1, elements: [...movable, ...arrows] });
}

export function fromJson(text: string, existing: BoardElement[], page: string, tag = ''): { elements: BoardElement[]; added: string[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const source = parsed as { kind?: unknown; version?: unknown; elements?: unknown };
  if (source.kind !== 'kepler-whiteboard' || source.version !== 1) return null;
  const parsedElements = readElements({ elements: source.elements });
  const wanted = parsedElements.filter((el) => MOVABLE(el) || el.type === 'arrow');
  const id = nextId(existing, tag);
  const renamed = new Map<string, string>();
  for (const el of wanted) renamed.set(el.id, id());
  const imported = wanted.flatMap((el): BoardElement[] => {
    const newId = renamed.get(el.id);
    if (!newId) return [];
    const base: BoardElement = { ...el, id: newId };
    const placed: BoardElement = { ...base };
    if (page === FIRST_PAGE) delete placed.page;
    else placed.page = page;
    if (el.type === 'arrow') {
      const from = el.from === undefined ? undefined : renamed.get(el.from);
      const to = el.to === undefined ? undefined : renamed.get(el.to);
      if (!from || !to) return [];
      return [{ ...placed, from, to }];
    }
    return [placed];
  });

  const anchors = imported.filter((el) => el.type !== 'arrow');
  const onExisting = existing.filter((el) => MOVABLE(el) && pageOf(el) === page);
  const placed =
    anchors.length && onExisting.length
      ? imported.map((el) => ({
          ...el,
          x: el.x + Math.min(...onExisting.map((item) => item.x)) + 24 - Math.min(...anchors.map((item) => item.x)),
          y: el.y + Math.min(...onExisting.map((item) => item.y)) + 24 - Math.min(...anchors.map((item) => item.y)),
        }))
      : imported;
  return { elements: [...existing, ...placed], added: placed.map((el) => el.id) };
}