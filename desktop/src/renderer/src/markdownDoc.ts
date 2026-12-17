// Markdown as document blocks and back. Every block you don't change keeps the exact Markdown it was written in, so
// opening a file, toggling the view or editing one paragraph never rewrites the rest. What the editor can't show as
// rich text (front matter, HTML, link definitions, a picture inside a line, a list mixing tasks and items…) stays a raw
// block holding its Markdown as written.
import { Lexer, type Token, type Tokens } from 'marked';

type Mark = { type: string; attrs?: Record<string, unknown> };
export type MdNode = { type: string; attrs?: Record<string, unknown>; content?: MdNode[]; text?: string; marks?: Mark[] };

export interface MarkdownOptions {
  /**
   * `file`: a Markdown file, where the editor has every heading level, table alignment and raw blocks. `document`: a
   * Kepler document, where headings stop at level 3, pictures must be https and raw Markdown becomes a code block.
   */
  flavour: 'file' | 'document';
  /** The block as the editor holds it (its schema's JSON): how an unchanged block is recognised. Throws for a block the editor can't hold. */
  key: (node: MdNode) => string;
  /** Text for an inline chip or block with no Markdown of its own (a task chip, a sub-page). */
  label?: (node: MdNode) => string;
}

interface Block { raw: string; gap: string; key: string; node: MdNode }
/** The Markdown each block came from, and the blank lines around it. */
export interface MarkdownSource { blocks: Block[]; tail: string }
/** What a file's text had that the editor's text doesn't: a byte order mark and Windows line endings. */
export interface FileFormat { bom: boolean; crlf: boolean }

const FRONT_MATTER = /^(---|\+\+\+)[ \t]*\n[\s\S]*?\n\1[ \t]*(?=\n|$)/;
const PUNCT = /[!-/:-@[-`{-~]/;

export function fileFormat(text: string): FileFormat {
  return { bom: text.startsWith('\uFEFF'), crlf: /\r\n/.test(text) };
}
/** The editor's text without a byte order mark or carriage returns. */
export function plainText(text: string): string {
  return (text.startsWith('\uFEFF') ? text.slice(1) : text).replace(/\r\n?/g, '\n');
}
/** The text written back to the file, in the file's own format. */
export function formatted(text: string, format: FileFormat): string {
  return (format.bom ? '\uFEFF' : '') + (format.crlf ? text.replace(/\n/g, '\r\n') : text);
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
function decode(text: string): string {
  return text.replace(/&(#\d{1,7}|#x[\da-f]{1,6}|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== '#') return NAMED[name.toLowerCase()] ?? whole;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const raw = (text: string, kind: string | null, options: MarkdownOptions): MdNode => options.flavour === 'file'
  ? { type: 'rawBlock', attrs: { kind }, content: [{ type: 'text', text }] }
  : { type: 'codeBlock', attrs: { language: kind === 'frontmatter' ? 'yaml' : kind === 'html' ? 'html' : 'markdown' }, content: [{ type: 'text', text }] };

/** Inline tokens as text nodes with marks; null when the editor would lose something (a file then keeps the block raw). */
function inline(tokens: Token[], options: MarkdownOptions, marks: Mark[] = []): MdNode[] | null {
  const out: MdNode[] = [];
  let underline = false;
  const push = (text: string, with_: Mark[]) => {
    if (!text) return;
    out.push(with_.length ? { type: 'text', text, marks: with_ } : { type: 'text', text });
  };
  const nested = (children: Token[] | undefined, mark: Mark, now: Mark[]) => {
    const content = inline(children ?? [], options, [...now, mark]);
    if (!content) return false;
    out.push(...content);
    return true;
  };
  for (const token of tokens) {
    const now = underline ? [...marks, { type: 'underline' }] : marks;
    switch (token.type) {
      case 'text':
        if ('tokens' in token && token.tokens?.length) {
          const content = inline(token.tokens, options, now);
          if (!content) return null;
          out.push(...content);
        } else push(decode(token.text), now);
        break;
      case 'escape': push(token.text, now); break;
      case 'codespan': push(token.text, [...now, { type: 'code' }]); break;
      case 'strong': if (!nested(token.tokens, { type: 'bold' }, now)) return null; break;
      case 'em': if (!nested(token.tokens, { type: 'italic' }, now)) return null; break;
      case 'del': if (!nested(token.tokens, { type: 'strike' }, now)) return null; break;
      case 'link':
        if (!nested(token.tokens, { type: 'link', attrs: { href: token.href, ...(token.title ? { title: token.title } : {}) } }, now)) return null;
        break;
      case 'br': out.push({ type: 'hardBreak' }); break;
      case 'html':
        if (/^<u>$/i.test(token.raw) && !underline) underline = true;
        else if (/^<\/u>$/i.test(token.raw) && underline) underline = false;
        else push(token.raw, now);
        break;
      case 'checkbox': break;
      default:
        if (options.flavour === 'file') return null;
        push(token.raw, now);
    }
  }
  return underline && options.flavour === 'file' ? null : out;
}

function paragraph(tokens: Token[], options: MarkdownOptions): MdNode | null {
  const solid = tokens.filter((t) => !(t.type === 'text' && !t.raw.trim()));
  if (solid.length === 1 && solid[0].type === 'image' && solid.length === tokens.length) {
    const image = solid[0] as Tokens.Image;
    if (options.flavour === 'file' || /^https:\/\//i.test(image.href)) return { type: 'image', attrs: { src: image.href, alt: image.text || null, title: image.title || null } };
  }
  const content = inline(tokens, options);
  if (!content) return null;
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
}

function list(token: Tokens.List, options: MarkdownOptions): MdNode | null {
  const tasks = token.items.filter((item) => item.task).length;
  if (tasks && (tasks !== token.items.length || token.ordered)) return null;
  const items: MdNode[] = [];
  for (const item of token.items) {
    const kids = item.tokens.filter((t) => t.type !== 'space' && t.type !== 'checkbox');
    let first: MdNode | null = { type: 'paragraph' }, rest = kids;
    if (kids.length && (kids[0].type === 'text' || kids[0].type === 'paragraph')) {
      const lead = kids[0] as Tokens.Text | Tokens.Paragraph;
      first = paragraph(lead.tokens ?? [{ type: 'text', raw: lead.raw, text: lead.text } as Token], options);
      rest = kids.slice(1);
    } else if (kids.length) first = null;
    if (!first || first.type !== 'paragraph') return null;
    const more = blocks(rest, options);
    items.push({ type: tasks ? 'taskItem' : 'listItem', ...(tasks ? { attrs: { checked: !!item.checked } } : {}), content: [first, ...more] });
  }
  const node: MdNode = { type: tasks ? 'taskList' : token.ordered ? 'orderedList' : 'bulletList', content: items };
  const start = Number(token.start);
  if (token.ordered && Number.isInteger(start) && start !== 1) node.attrs = { start: Math.max(start, 1) };
  return node;
}

function table(token: Tokens.Table, options: MarkdownOptions): MdNode | null {
  const row = (cells: Tokens.TableCell[], type: string): MdNode | null => {
    const content: MdNode[] = [];
    for (const [i, cell] of cells.entries()) {
      const body = paragraph(cell.tokens, options);
      if (!body || body.type !== 'paragraph') return null;
      const align = options.flavour === 'file' ? token.align[i] : null;
      content.push({ type, ...(align ? { attrs: { align } } : {}), content: [body] });
    }
    return { type: 'tableRow', content };
  };
  const rows = [row(token.header, 'tableHeader'), ...token.rows.map((cells) => row(cells, 'tableCell'))];
  return rows.every(Boolean) ? { type: 'table', content: rows as MdNode[] } : null;
}

function block(token: Token, options: MarkdownOptions): MdNode | null {
  switch (token.type) {
    case 'heading': {
      const content = inline(token.tokens ?? [], options);
      if (!content) return null;
      return { type: 'heading', attrs: { level: options.flavour === 'file' ? token.depth : Math.min(token.depth, 3) }, ...(content.length ? { content } : {}) };
    }
    case 'paragraph': return paragraph(token.tokens ?? [], options);
    case 'text': return paragraph((token as Tokens.Text).tokens ?? [{ type: 'text', raw: token.raw, text: (token as Tokens.Text).text } as Token], options);
    case 'code': return { type: 'codeBlock', attrs: { language: (token as Tokens.Code).lang || null }, ...(token.text ? { content: [{ type: 'text', text: token.text }] } : {}) };
    case 'blockquote': {
      const content = blocks(token.tokens ?? [], options);
      return { type: 'blockquote', content: content.length ? content : [{ type: 'paragraph' }] };
    }
    case 'list': return list(token as Tokens.List, options);
    case 'table': return table(token as Tokens.Table, options);
    case 'hr': return { type: 'horizontalRule' };
    default: return null;
  }
}

/** Nested blocks; one the editor can't show stays raw in its place. */
function blocks(tokens: Token[], options: MarkdownOptions): MdNode[] {
  return tokens.filter((t) => t.type !== 'space').map((t) => block(t, options) ?? raw(t.raw.replace(/\n+$/, ''), t.type === 'html' ? 'html' : null, options));
}

/** `node` as the editor holds it, or the raw block that replaces it when the editor can't hold it. */
function settle(node: MdNode | null, text: string, kind: string | null, options: MarkdownOptions): { node: MdNode; key: string } {
  if (node) {
    try { return { node, key: options.key(node) }; } catch { /* the editor can't hold it: keep it raw */ }
  }
  const kept = raw(text, kind, options);
  return { node: kept, key: options.key(kept) };
}

/**
 * Markdown as a document. With `previous`, a block whose Markdown is unchanged keeps the node it had, so chips,
 * sub-pages and anything else Markdown can't spell survive an edit in the Markdown view.
 */
export function parseMarkdown(input: string, options: MarkdownOptions, previous?: MarkdownSource): { doc: MdNode; source: MarkdownSource } {
  const text = plainText(input);
  const reuse = new Map<string, Block[]>();
  for (const b of previous?.blocks ?? []) reuse.set(b.raw, [...(reuse.get(b.raw) ?? []), b]);
  const out: Block[] = [];
  let gap = '', at = 0;
  const add = (piece: string, node: MdNode | null, kind: string | null) => {
    const body = piece.replace(/\n+$/, '');
    const kept = reuse.get(body)?.shift();
    const settled = kept ? { node: kept.node, key: kept.key } : settle(node, body, kind, options);
    out.push({ raw: body, gap, ...settled });
    gap = piece.slice(body.length);
  };
  const front = FRONT_MATTER.exec(text);
  if (front) { add(front[0], null, 'frontmatter'); at = front[0].length; }
  for (const token of Lexer.lex(text.slice(at), { gfm: true })) {
    if (token.type === 'space') gap += token.raw;
    else add(token.raw, block(token, options), token.type === 'html' ? 'html' : null);
  }
  const content = out.map((b) => b.node);
  return { doc: { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] }, source: { blocks: out, tail: gap } };
}

/** A Kepler document's blocks as Markdown, each written fresh: what its Markdown view starts from. */
export function documentSource(doc: MdNode, options: MarkdownOptions): MarkdownSource {
  const nodes = (doc.content ?? []).filter((node) => !empty(node));
  return { blocks: nodes.map((node, i) => ({ raw: blockMarkdown(node, options), gap: i ? '\n\n' : '', key: safeKey(node, options), node })), tail: '\n' };
}

const empty = (node: MdNode) => node.type === 'paragraph' && !node.content?.length;
const safeKey = (node: MdNode, options: MarkdownOptions) => { try { return options.key(node); } catch { return `?${JSON.stringify(node)}`; } };

/**
 * A document as Markdown. Each block that's unchanged from `source` is written exactly as it was, with the blank lines
 * around it; a new or edited block is written fresh, and checked to read back as the same block.
 */
export function serializeMarkdown(doc: MdNode, options: MarkdownOptions, source?: MarkdownSource): string {
  const nodes = (doc.content ?? []).filter((node) => !empty(node));
  if (!nodes.length) return '';
  const byKey = new Map<string, number[]>();
  source?.blocks.forEach((b, i) => byKey.set(b.key, [...(byKey.get(b.key) ?? []), i]));
  const used = new Set<number>();
  let out = '', last = -1, previous = '';
  nodes.forEach((node, n) => {
    const candidates = byKey.get(safeKey(node, options)) ?? [];
    const i = candidates.find((c) => !used.has(c) && c > last) ?? candidates.find((c) => !used.has(c));
    if (i === undefined) {
      previous = blockMarkdown(node, options, n && node.type === nodes[n - 1].type ? previous : undefined);
      out += (n ? '\n\n' : '') + previous;
      last = -2;
      return;
    }
    used.add(i);
    const b = source!.blocks[i];
    out += (i === last + 1 ? b.gap : !n ? '' : /\n[ \t]*\n/.test(b.gap) ? b.gap : '\n\n') + b.raw;
    previous = b.raw;
    last = i;
  });
  return out + (source ? source.tail : '\n');
}

/** Blocks written fresh, one blank line apart: what Copy as Markdown puts on the clipboard. */
export function toMarkdown(nodes: MdNode[], options: MarkdownOptions): string {
  return joined(nodes, options);
}

/** Inline content as Markdown: a selection inside one paragraph or heading. */
export function inlineMarkdown(nodes: MdNode[], options: MarkdownOptions): string {
  return inlineMd(nodes, options, 'some', {});
}

type Escape = 'some' | 'all';

/** One block as Markdown, escaping only what needs it, or every punctuation mark when that's what it takes to read back as the same block. */
function blockMarkdown(node: MdNode, options: MarkdownOptions, after?: string): string {
  if (node.type === 'rawBlock') return textOf(node);
  const key = safeKey(node, options), marker = markerAfter(node, after);
  const some = write(node, options, 'some', marker);
  if (readsBack(some, key, options)) return some;
  const all = write(node, options, 'all', marker);
  return readsBack(all, key, options) ? all : some;
}

/** A list right after another of its kind takes the other marker, or the two would read as one list. */
function markerAfter(node: MdNode, after: string | undefined): string | undefined {
  if (!after || !/List$/.test(node.type)) return undefined;
  const ordered = node.type === 'orderedList', before = (ordered ? /^\s*\d{1,9}([.)])\s/ : /^\s*([-*+])\s/).exec(after)?.[1];
  if (!before) return undefined;
  return ordered ? (before === '.' ? ')' : '.') : before === '-' ? '*' : '-';
}

/** Sibling blocks as Markdown, one blank line apart. */
function joined(nodes: MdNode[], options: MarkdownOptions): string {
  let out = '', last = '';
  for (const node of nodes.filter((n) => !empty(n))) {
    last = blockMarkdown(node, options, last);
    out += (out ? '\n\n' : '') + last;
  }
  return out;
}

function readsBack(markdown: string, key: string, options: MarkdownOptions): boolean {
  const { source } = parseMarkdown(markdown, options);
  return source.blocks.length === 1 && source.blocks[0].key === key;
}

const textOf = (node: MdNode): string => node.text ?? (node.content ?? []).map(textOf).join('');

function write(node: MdNode, options: MarkdownOptions, escape: Escape, marker?: string): string {
  const kids = node.content ?? [];
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case 'paragraph': return lineStarts(inlineMd(kids, options, escape, {}), escape);
    case 'heading': return ('#'.repeat(Number(attrs.level) || 1) + ' ' + inlineMd(kids, options, escape, { heading: true })).trimEnd();
    case 'codeBlock': {
      const code = textOf(node);
      const fence = '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
      return fence + (typeof attrs.language === 'string' ? attrs.language : '') + '\n' + code + '\n' + fence;
    }
    case 'blockquote': return joined(kids, options).split('\n').map((line) => (line ? '> ' + line : '>')).join('\n');
    case 'bulletList': case 'orderedList': case 'taskList': return listMd(node, options, escape, marker);
    case 'horizontalRule': return '---';
    case 'image': {
      const title = typeof attrs.title === 'string' && attrs.title ? ' "' + attrs.title.replace(/["\\]/g, '\\$&') + '"' : '';
      return '![' + escapeText(String(attrs.alt ?? ''), escape, {}) + '](' + destination(String(attrs.src ?? '')) + title + ')';
    }
    case 'table': return tableMd(node, options, escape);
    case 'rawBlock': return textOf(node);
    case 'fileAttachment': return '[' + escapeText(String(attrs.name ?? 'File'), escape, {}) + '](' + destination(String(attrs.src ?? '')) + ')';
    case 'pageLink': return escapeText(options.label?.(node) ?? String(attrs.title ?? 'Untitled'), escape, {});
    default: return kids.length ? inlineMd(kids, options, escape, {}) : options.label?.(node) ?? '';
  }
}

function listMd(node: MdNode, options: MarkdownOptions, escape: Escape, marker = node.type === 'orderedList' ? '.' : '-'): string {
  const start = Number(node.attrs?.start) || 1;
  const items = node.content ?? [];
  const loose = items.some((item) => (item.content ?? []).slice(1).some((part) => !/List$/.test(part.type)));
  return items.map((item, i) => {
    const lead = node.type === 'orderedList' ? (start + i) + marker + ' ' : marker + ' ';
    const box = node.type === 'taskList' ? (item.attrs?.checked ? '[x] ' : '[ ] ') : '';
    const body = (item.content ?? []).map((part, j) => (j ? (/List$/.test(part.type) && !loose ? '\n' : '\n\n') : '') + write(part, options, escape)).join('');
    const pad = ' '.repeat(lead.length);
    return lead + box + body.split('\n').map((line, k) => (k && line ? pad + line : line)).join('\n');
  }).join(loose ? '\n\n' : '\n');
}

function tableMd(node: MdNode, options: MarkdownOptions, escape: Escape): string {
  const rows = (node.content ?? []).map((row) => (row.content ?? []).map((cell) => (cell.content ?? []).map((part) => (part.type === 'paragraph' || part.type === 'heading' ? inlineMd(part.content ?? [], options, escape, { table: true }) : write(part, options, escape).replace(/\n/g, ' '))).filter(Boolean).join('<br>')));
  if (!rows.length) return '';
  const width = Math.max(1, ...rows.map((row) => row.length));
  const line = (cells: string[]) => '| ' + Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ') + ' |';
  const aligns = (node.content![0].content ?? []).map((cell) => cell.attrs?.align);
  const rule = '| ' + Array.from({ length: width }, (_, i) => ({ left: ':---', right: '---:', center: ':---:' } as Record<string, string>)[aligns[i] as string] ?? '---').join(' | ') + ' |';
  return [line(rows[0]), rule, ...rows.slice(1).map(line)].join('\n');
}

interface Where { table?: boolean; heading?: boolean }
const ORDER = ['link', 'bold', 'italic', 'strike', 'underline', 'code'];
const sameMark = (a: Mark, b: Mark) => a.type === b.type && JSON.stringify(a.attrs ?? {}) === JSON.stringify(b.attrs ?? {});

/** Text nodes as Markdown: each run of nodes sharing a mark is wrapped once, outermost mark first, with spaces kept outside the delimiters. */
function inlineMd(nodes: MdNode[], options: MarkdownOptions, escape: Escape, where: Where): string {
  let out = '';
  for (let i = 0; i < nodes.length;) {
    const node = nodes[i];
    const mark = (node.marks ?? []).filter((m) => ORDER.includes(m.type)).sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type))[0];
    if (!mark) { out += atom(node, options, escape, where); i++; continue; }
    let j = i + 1;
    while (j < nodes.length && (nodes[j].marks ?? []).some((m) => sameMark(m, mark))) j++;
    const inner = nodes.slice(i, j).map((n) => ({ ...n, marks: (n.marks ?? []).filter((m) => !sameMark(m, mark)) }));
    out += wrap(mark, inner, options, escape, where);
    i = j;
  }
  return out;
}

function wrap(mark: Mark, nodes: MdNode[], options: MarkdownOptions, escape: Escape, where: Where): string {
  if (mark.type === 'code') {
    const code = nodes.map((n) => n.text ?? '').join('');
    const ticks = '`'.repeat(Math.max(1, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    const pad = /^`|`$/.test(code) || /^ .*\S.* $/.test(code) ? ' ' : '';
    return ticks + pad + (where.table ? code.replace(/\|/g, '\\|') : code) + pad + ticks;
  }
  const inner = inlineMd(nodes, options, escape, where);
  if (mark.type === 'link') {
    const href = String(mark.attrs?.href ?? '');
    const title = typeof mark.attrs?.title === 'string' && mark.attrs.title ? ' "' + mark.attrs.title.replace(/["\\]/g, '\\$&') + '"' : '';
    if (!title && nodes.length === 1 && !nodes[0].marks?.length && nodes[0].text === href && /^https?:\/\/[^\s<>]+$/i.test(href)) return '<' + href + '>';
    return '[' + inner + '](' + destination(href) + title + ')';
  }
  const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  if (!core) return inner;
  const [open, close] = mark.type === 'bold' ? ['**', '**'] : mark.type === 'italic' ? ['*', '*'] : mark.type === 'strike' ? ['~~', '~~'] : ['<u>', '</u>'];
  return lead + open + core + close + trail;
}

function atom(node: MdNode, options: MarkdownOptions, escape: Escape, where: Where): string {
  if (node.type === 'text') return escapeText(node.text ?? '', escape, where);
  if (node.type === 'hardBreak') return where.table ? '<br>' : where.heading ? ' ' : '\\\n';
  return escapeText(options.label?.(node) ?? String(node.attrs?.taskId ?? node.attrs?.title ?? ''), escape, where);
}

const destination = (href: string) => (/[\s()<>]/.test(href) ? '<' + href.replace(/[<>]/g, (c) => encodeURIComponent(c)) + '>' : href);
const word = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);

/** Text with the characters that would read as Markdown escaped: `some` escapes only those that would, `all` every punctuation mark. */
function escapeText(text: string, escape: Escape, where: Where): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1];
    if (where.table && c === '\n') { out += ' '; continue; }
    if (escape === 'all' ? PUNCT.test(c) : (
      c === '*' || c === '`' || (where.table && c === '|')
      || (c === '\\' && !!next && PUNCT.test(next))
      || (c === '_' && (!word(text[i - 1]) || !word(next)))
      || (c === '~' && (next === '~' || text[i - 1] === '~'))
      || (c === '[' && /^[^\]]*\]\s*[([:]/.test(text.slice(i + 1)))
      || (c === '&' && /^&(#\d+|#x[\da-f]+|[a-z]+);/i.test(text.slice(i)))
    )) out += '\\';
    out += c;
  }
  return out;
}

/** Escapes what would turn a paragraph line into a heading, quote, list, rule or fence. */
function lineStarts(markdown: string, escape: Escape): string {
  if (escape === 'all') return markdown;
  return markdown.split('\n').map((line) => line
    .replace(/^(\s{0,3})(#{1,6}(?=\s|$)|>|[-+](?=\s|$))/, '$1\\$2')
    .replace(/^(\s{0,3}\d{1,9})([.)])(?=\s|$)/, '$1\\$2')
    .replace(/^(\s{0,3})(={2,}|-{2,}|~{3,})(\s*)$/, '$1\\$2$3')).join('\n');
}
