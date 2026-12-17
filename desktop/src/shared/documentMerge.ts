// Two devices editing one document: a three-way merge, block by block, of what each side changed since the version
// both started from. Changes to different blocks combine. Where both changed the same blocks, both versions are
// kept (the other device's first, then this one's), so neither edit is lost. A title has one line, so when both
// renamed the document this one's title stays and the other is handed back (otherTitle) for the editor to offer.
import { parseDocument } from './documentContent';
import type { DocumentDraft } from './documentAutosave';

export interface MergedDocument {
  draft: DocumentDraft;
  /** Places where both sides changed the same blocks and both versions were kept. */
  kept: number;
  /** The other device's title when both renamed the document differently; `draft.title` is this one's. */
  otherTitle?: string;
}

const blocksOf = (content: string): string[] => (parseDocument(content).content as unknown[]).map((block) => JSON.stringify(block));
const same = (a: string[], b: string[]) => a.length === b.length && a.every((value, i) => value === b[i]);

/** Index pairs of a longest common subsequence of `a` and `b`; a shared head and tail are matched first, so typical edits stay small. */
export function common(a: string[], b: string[]): [number, number][] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const pairs: [number, number][] = [];
  for (let i = 0; i < head; i++) pairs.push([i, i]);
  const n = a.length - head - tail, m = b.length - head - tail;
  if (n && m && n * m <= 4_000_000) {
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) table[i][j] = a[head + i] === b[head + j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    for (let i = 0, j = 0; i < n && j < m;) {
      if (a[head + i] === b[head + j]) { pairs.push([head + i, head + j]); i++; j++; }
      else if (table[i + 1][j] >= table[i][j + 1]) i++;
      else j++;
    }
  }
  for (let k = tail; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}

/** diff3 over blocks: walks the base blocks both sides still have, and settles each stretch between them; a stretch where both sides only edited blocks in place (neighbouring paragraphs) is settled block by block. */
function mergeBlocks(base: string[], local: string[], remote: string[]): { blocks: string[]; kept: number } {
  const inLocal = new Map(common(base, local)), inRemote = new Map(common(base, remote));
  const blocks: string[] = [];
  let kept = 0, b = 0, l = 0, r = 0;
  const settle = (b1: number, l1: number, r1: number) => {
    const was = base.slice(b, b1), mine = local.slice(l, l1), theirs = remote.slice(r, r1);
    if (same(mine, was)) blocks.push(...theirs);
    else if (same(theirs, was) || same(mine, theirs)) blocks.push(...mine);
    else if (mine.length === was.length && theirs.length === was.length) {
      for (let k = 0; k < was.length; k++) {
        if (mine[k] === was[k] || mine[k] === theirs[k]) blocks.push(theirs[k]);
        else if (theirs[k] === was[k]) blocks.push(mine[k]);
        else { blocks.push(theirs[k], mine[k]); kept++; }
      }
    } else {
      blocks.push(...theirs, ...mine.filter((block) => !theirs.includes(block)));
      kept++;
    }
  };
  for (let i = 0; i < base.length; i++) {
    const li = inLocal.get(i), ri = inRemote.get(i);
    if (li === undefined || ri === undefined || li < l || ri < r) continue;
    settle(i, li, ri);
    blocks.push(base[i]);
    b = i + 1; l = li + 1; r = ri + 1;
  }
  settle(base.length, local.length, remote.length);
  return { blocks, kept };
}

/**
 * Merges this device's draft with a newer saved version from another device. `base` is the saved version this
 * draft started from; without it (a draft kept from before Kepler stored one), the blocks both sides share stand in.
 * Null when either side can't be read or the result would be over the size limit.
 */
export function mergeDocuments(base: DocumentDraft | null, local: DocumentDraft, remote: DocumentDraft): MergedDocument | null {
  try {
    const mine = blocksOf(local.content), theirs = blocksOf(remote.content);
    const was = base ? blocksOf(base.content) : common(mine, theirs).map(([i]) => mine[i]);
    const { blocks, kept } = mergeBlocks(was, mine, theirs);
    const content = JSON.stringify({ type: 'doc', content: blocks.map((block) => JSON.parse(block)) });
    parseDocument(content);
    const title = base && local.title === base.title ? remote.title : local.title;
    const clash = title.trim() !== remote.title.trim() && (!base || remote.title !== base.title);
    return { draft: { title, content }, kept, ...(clash ? { otherTitle: remote.title } : {}) };
  } catch {
    return null;
  }
}
