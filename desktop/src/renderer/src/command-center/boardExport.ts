// One page of a whiteboard as a picture, drawn from its elements: what is exported is what is stored.
import { colorOf, onPage, type BoardColor, type BoardElement } from './boardModel';

export const HEX: Record<BoardColor, string> = { gray: '#9399b2', blue: '#89b4fa', green: '#a6e3a1', yellow: '#f9e2af', orange: '#fab387', pink: '#f5c2e7', purple: '#cba6f7' };
const PAPER = '#1e1e2e';
const INK = '#cdd6f4';
const MARGIN = 40;

const escape = (value: string): string => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Breaks words into lines that fit, counting an average letter as half its height. */
export function wrap(text: string, width: number, size: number): string[] {
  const room = Math.max(1, Math.floor(width / (size * 0.55)));
  return text.split('\n').flatMap((paragraph) => {
    const lines = [''];
    for (const word of paragraph.split(' ')) {
      const joined = lines[lines.length - 1] ? `${lines[lines.length - 1]} ${word}` : word;
      if (joined.length <= room) lines[lines.length - 1] = joined;
      else {
        if (lines[lines.length - 1]) lines.push('');
        for (let i = 0; i < word.length; i += room) {
          if (i) lines.push('');
          lines[lines.length - 1] = word.slice(i, i + room);
        }
      }
    }
    return lines;
  });
}

function words(text: string, x: number, y: number, width: number, height: number, size: number, fill: string, anchor: 'middle' | 'start' = 'middle'): string {
  if (!text) return '';
  const lines = wrap(text, width - 16, size);
  const step = size * 1.3;
  const left = anchor === 'middle' ? x + width / 2 : x + 8;
  const top = y + height / 2 - ((lines.length - 1) * step) / 2 + size * 0.35;
  return `<text font-size="${size}" fill="${fill}" text-anchor="${anchor}">${lines.map((line, i) => `<tspan x="${left}" y="${top + i * step}">${escape(line)}</tspan>`).join('')}</text>`;
}

function element(el: BoardElement): string {
  const { x, y, w, h } = el;
  const hex = HEX[colorOf(el.color)];
  if (el.type === 'stroke') {
    const points = (el.points ?? []).map((v, i) => Number(v) + (i % 2 ? y : x)).join(' ');
    return `<polyline points="${points}" fill="none" stroke="${hex}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  if (el.type === 'image') return `<image x="${x}" y="${y}" width="${w}" height="${h}" href="${escape(el.src ?? '')}"/>`;
  if (el.type === 'table') {
    const rows = el.rows ?? [];
    const [cw, ch] = [w / (rows[0]?.length || 1), h / (rows.length || 1)];
    return rows
      .flatMap((row, r) => row.map((cell, c) => `<rect x="${x + c * cw}" y="${y + r * ch}" width="${cw}" height="${ch}" fill="${PAPER}" stroke="${hex}"/>${words(cell, x + c * cw, y + r * ch, cw, ch, 13, INK)}`))
      .join('');
  }
  if (el.type === 'text') return words(el.text, x, y, w, h, 24, el.color === 'gray' ? INK : hex, 'start');
  if (el.type === 'section') {
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${hex}" fill-opacity="0.07" stroke="${hex}" stroke-dasharray="6 4"/>${words(el.text, x, y, w, 36, 15, INK, 'start')}`;
  }
  const note = el.kind === 'note';
  const look = `fill="${note ? hex : PAPER}" stroke="${note ? 'none' : hex}" stroke-width="1.5"`;
  const shape =
    el.kind === 'ellipse'
      ? `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" ${look}/>`
      : el.kind === 'diamond'
        ? `<polygon points="${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}" ${look}/>`
        : `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${note ? 4 : 12}" ${look}/>`;
  return shape + words(el.text, x, y, w, h, 14, note ? PAPER : INK);
}

/** An arrow leaves the side that faces the other block and turns once half way. */
function arrow(el: BoardElement, a: BoardElement, b: BoardElement): string {
  const [dx, dy] = [b.x + b.w / 2 - (a.x + a.w / 2), b.y + b.h / 2 - (a.y + a.h / 2)];
  const flat = Math.abs(dx) > Math.abs(dy);
  const from = flat ? [a.x + (dx > 0 ? a.w : 0), a.y + a.h / 2] : [a.x + a.w / 2, a.y + (dy > 0 ? a.h : 0)];
  const to = flat ? [b.x + (dx > 0 ? 0 : b.w), b.y + b.h / 2] : [b.x + b.w / 2, b.y + (dy > 0 ? 0 : b.h)];
  const mid = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
  const bends = flat ? `${mid[0]},${from[1]} ${mid[0]},${to[1]}` : `${from[0]},${mid[1]} ${to[0]},${mid[1]}`;
  const label = el.text
    ? `<text x="${mid[0]}" y="${mid[1] - 6}" font-size="12" fill="${INK}" text-anchor="middle">${escape(el.text)}</text>`
    : '';
  return `<polyline points="${from.join(',')} ${bends} ${to.join(',')}" fill="none" stroke="${HEX.gray}" stroke-width="1.5" marker-end="url(#head)"/>${label}`;
}

export function toSvg(all: BoardElement[], page: string): { svg: string; width: number; height: number } {
  const here = onPage(all, page).filter((el) => el.type !== 'comment');
  const blocks = here.filter((el) => el.type !== 'arrow').sort((a, b) => Number(b.type === 'section') - Number(a.type === 'section'));
  const byId = new Map(blocks.map((el) => [el.id, el]));
  const left = blocks.length ? Math.min(...blocks.map((el) => el.x)) - MARGIN : 0;
  const top = blocks.length ? Math.min(...blocks.map((el) => el.y)) - MARGIN : 0;
  const width = Math.ceil(blocks.length ? Math.max(...blocks.map((el) => el.x + el.w)) - left + MARGIN : 2 * MARGIN);
  const height = Math.ceil(blocks.length ? Math.max(...blocks.map((el) => el.y + el.h)) - top + MARGIN : 2 * MARGIN);
  const arrows = here.flatMap((el) => {
    const a = byId.get(el.from ?? '');
    const b = byId.get(el.to ?? '');
    return el.type === 'arrow' && a && b ? [arrow(el, a, b)] : [];
  });
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${left} ${top} ${width} ${height}" font-family="system-ui, sans-serif">` +
    `<defs><marker id="head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L10 5L0 10z" fill="${HEX.gray}"/></marker></defs>` +
    `<rect x="${left}" y="${top}" width="${width}" height="${height}" fill="${PAPER}"/>` +
    blocks.map(element).join('') +
    arrows.join('') +
    '</svg>';
  return { svg, width, height };
}
