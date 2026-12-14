// What a note looks like while it is written: formatting shows as formatting, and its marks come back
// where the cursor is. This file only decides; `livePreview.ts` draws.
import { markdownLanguage } from '@codemirror/lang-markdown';

export interface Span {
  from: number;
  to: number;
}

export type Piece = Span &
  (
    | { kind: 'line'; class: string }
    | { kind: 'mark'; class: string; href?: string }
    | { kind: 'hide' }
    | { kind: 'bullet' }
    | { kind: 'rule' }
    | { kind: 'task'; done: boolean }
    | { kind: 'wiki'; target: string; label: string }
    | { kind: 'table'; rows: string[][] }
  );

const WIKI = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g;
const TAG = /(^|\s)(#[\p{L}\d_][\p{L}\d_/-]*)/gu;
const STYLED: Record<string, string> = {
  Emphasis: 'kp-md-em',
  StrongEmphasis: 'kp-md-strong',
  Strikethrough: 'kp-md-strike',
  InlineCode: 'kp-md-code',
};
const MARKS = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark']);

/** The cells of a table's source, without its dashed row. */
export function tableRows(source: string): string[][] {
  return source
    .split('\n')
    .filter((line, index) => index !== 1 && line.trim())
    .map((line) =>
      line
        .trim()
        .replace(/^\||(?<!\\)\|$/g, '')
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim().replaceAll('\\|', '|')),
    );
}

/**
 * The pieces of a note. `selection` is where the cursor is, or nothing while the note is only read.
 */
export function preview(text: string, selection: readonly Span[]): Piece[] {
  const pieces: Piece[] = [];
  const lineStart = (at: number): number => text.lastIndexOf('\n', at - 1) + 1;
  const lineEnd = (at: number): number => {
    const next = text.indexOf('\n', at);
    return next < 0 ? text.length : next;
  };
  const touches = (from: number, to: number): boolean => selection.some((s) => s.from <= to && s.to >= from);
  const onLines = (from: number, to: number): boolean => touches(lineStart(from), lineEnd(to));
  const eachLine = (from: number, to: number, className: string): void => {
    for (let at = lineStart(from); at <= to; at = lineEnd(at) + 1) pieces.push({ kind: 'line', from: at, to: at, class: className });
  };
  const hide = (from: number, to: number): void => {
    if (to > from) pieces.push({ kind: 'hide', from, to });
  };

  const tree = markdownLanguage.parser.parse(text);
  const code: Span[] = [];
  tree.iterate({
    enter: (node) => {
      if (node.name === 'InlineCode' || node.name === 'FencedCode' || node.name === 'CodeBlock') code.push({ from: node.from, to: node.to });
    },
  });

  const links: Span[] = [];
  for (const match of text.matchAll(WIKI)) {
    const from = match.index;
    const to = from + match[0].length;
    if (code.some((c) => from >= c.from && from < c.to)) continue;
    links.push({ from, to });
    if (touches(from, to)) pieces.push({ kind: 'mark', from, to, class: 'kp-md-wiki-source' });
    else pieces.push({ kind: 'wiki', from, to, target: match[1]!.trim(), label: (match[2] ?? match[1])!.trim() });
  }
  const inLink = (from: number, to: number): boolean => links.some((l) => from < l.to && to > l.from);

  for (const match of text.matchAll(TAG)) {
    const from = match.index + match[1]!.length;
    const to = from + match[2]!.length;
    if (!inLink(from, to) && !code.some((c) => from >= c.from && from < c.to)) pieces.push({ kind: 'mark', from, to, class: 'kp-md-tag' });
  }

  tree.iterate({
    enter: (node) => {
      const { name, from, to } = node;
      const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
      if (heading) eachLine(from, to, `kp-md-h${heading[1]}`);
      else if (name === 'HeaderMark' && text[from] === '#') {
        if (!onLines(from, to)) hide(from, to + (text[to] === ' ' ? 1 : 0));
      } else if (STYLED[name]) {
        pieces.push({ kind: 'mark', from, to, class: STYLED[name] });
      } else if (MARKS.has(name)) {
        const parent = node.node.parent!;
        if (parent.name !== 'FencedCode' && !touches(parent.from, parent.to)) hide(from, to);
      } else if (name === 'Link' && !inLink(from, to)) {
        const marks = node.node.getChildren('LinkMark');
        const url = node.node.getChild('URL');
        if (marks.length < 2 || !url) return;
        const href = text.slice(url.from, url.to);
        pieces.push({ kind: 'mark', from: marks[0]!.to, to: marks[1]!.from, class: 'kp-md-link', href });
        if (!touches(from, to)) {
          hide(from, marks[0]!.to);
          hide(marks[1]!.from, to);
        }
      } else if (name === 'Blockquote') eachLine(from, to, 'kp-md-quote');
      else if (name === 'QuoteMark') {
        if (!onLines(from, to)) hide(from, to + (text[to] === ' ' ? 1 : 0));
      } else if (name === 'FencedCode') {
        eachLine(from, to, 'kp-md-fence');
        // The fences come back as soon as the cursor is anywhere in the block.
        if (!touches(from, to)) {
          hide(from, lineEnd(from));
          if (lineStart(to) > from && /^\s*(`{3}|~{3})/.test(text.slice(lineStart(to), to))) hide(lineStart(to), to);
        }
      } else if (name === 'ListMark') {
        const item = node.node.parent!;
        if (touches(from, to)) return;
        if (item.getChild('Task')) hide(from, to + 1);
        else if (item.parent?.name === 'BulletList') pieces.push({ kind: 'bullet', from, to });
      } else if (name === 'TaskMarker') {
        const done = /x/i.test(text.slice(from, to));
        if (done) pieces.push({ kind: 'mark', from: to, to: lineEnd(to), class: 'kp-md-done' });
        if (!touches(from, to)) pieces.push({ kind: 'task', from, to, done });
      } else if (name === 'HorizontalRule') {
        if (!onLines(from, to)) pieces.push({ kind: 'rule', from, to });
      } else if (name === 'Table') {
        const start = lineStart(from);
        const end = lineEnd(to);
        if (touches(start, end)) eachLine(start, end, 'kp-md-table-source');
        else {
          pieces.push({ kind: 'table', from: start, to: end, rows: tableRows(text.slice(start, end)) });
          return false;
        }
      }
      return undefined;
    },
  });
  // A table is drawn whole: nothing decided inside its lines may survive.
  const tables = pieces.filter((p) => p.kind === 'table');
  return pieces.filter((p) => p.from <= p.to && (p.kind === 'table' || !tables.some((t) => p.from >= t.from && p.to <= t.to)));
}
