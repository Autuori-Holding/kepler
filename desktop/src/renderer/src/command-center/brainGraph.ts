// Links between Brain notes: what was written, what was copied from another scope, and what only
// looks related because one note names another.
export type BrainScope = 'owner' | 'team' | 'project' | 'agent';

export interface BrainNote {
  id: string;
  scope: BrainScope;
  title: string;
  content: string;
  tags: string[];
  sourceEntryId?: string | null;
}

export type LinkKind = 'written' | 'promoted' | 'suggested';

export interface BrainLink {
  from: string;
  to: string;
  kind: LinkKind;
}

export interface BrainHealth {
  orphans: string[];
  suggested: number;
  missing: number;
  duplicates: string[][];
}

const MENTION_MIN_LENGTH = 6;
const WIKILINK = /\[\[([^\]|]*)(?:\|[^\]]*)?\]\]/g;

const withoutCode = (content: string): string => content.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
const key = (title: string): string => title.trim().toLowerCase();
/** The last part of `folder/Name`: how a note is shown and can be linked. */
export const noteName = (title: string): string => title.split('/').filter(Boolean).pop() ?? title;
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function wikiLinks(content: string): string[] {
  const titles = new Map<string, string>();
  for (const match of withoutCode(content).matchAll(WIKILINK)) {
    const title = match[1]!.trim();
    if (title && !titles.has(key(title))) titles.set(key(title), title);
  }
  return [...titles.values()];
}

function byTitle(notes: BrainNote[]): Map<string, BrainNote[]> {
  const index = new Map<string, BrainNote[]>();
  for (const note of notes) {
    for (const name of new Set([key(note.title), key(noteName(note.title))])) index.set(name, [...(index.get(name) ?? []), note]);
  }
  return index;
}

/** The note a title means when written inside `from`: its own scope wins. */
function resolve(candidates: BrainNote[] | undefined, from: BrainNote): BrainNote | undefined {
  const others = candidates?.filter((note) => note.id !== from.id);
  return others?.find((note) => note.scope === from.scope) ?? others?.[0];
}

export function brainLinks(notes: BrainNote[]): BrainLink[] {
  const index = byTitle(notes);
  const ids = new Set(notes.map((note) => note.id));
  const seen = new Set<string>();
  const links: BrainLink[] = [];
  const add = (from: string, to: string, kind: LinkKind): void => {
    const pair = from < to ? `${from} ${to}` : `${to} ${from}`;
    if (from === to || seen.has(pair)) return;
    seen.add(pair);
    links.push({ from, to, kind });
  };

  for (const note of notes) {
    for (const title of wikiLinks(note.content)) {
      const target = resolve(index.get(key(title)), note);
      if (target) add(note.id, target.id, 'written');
    }
  }
  for (const note of notes) {
    if (note.sourceEntryId && ids.has(note.sourceEntryId)) add(note.sourceEntryId, note.id, 'promoted');
  }
  const mentions = [...index.entries()]
    .filter(([title]) => title.length >= MENTION_MIN_LENGTH)
    .map(([title, candidates]) => ({
      candidates,
      pattern: new RegExp(`(?<![\\p{L}\\p{N}])${escape(title)}(?![\\p{L}\\p{N}])`, 'iu'),
    }));
  for (const note of notes) {
    const text = withoutCode(note.content).replace(WIKILINK, ' ');
    for (const { candidates, pattern } of mentions) {
      if (!pattern.test(text)) continue;
      const target = resolve(candidates, note);
      if (target) add(note.id, target.id, 'suggested');
    }
  }
  return links;
}

export function missingLinks(notes: BrainNote[]): Array<{ from: string; title: string }> {
  const index = byTitle(notes);
  return notes.flatMap((note) =>
    wikiLinks(note.content)
      .filter((title) => !index.has(key(title)))
      .map((title) => ({ from: note.id, title })),
  );
}

export function brainHealth(notes: BrainNote[], links: BrainLink[]): BrainHealth {
  const linked = new Set(links.flatMap((link) => [link.from, link.to]));
  return {
    orphans: notes.filter((note) => !linked.has(note.id)).map((note) => note.id),
    suggested: links.filter((link) => link.kind === 'suggested').length,
    missing: missingLinks(notes).length,
    // A note in a folder is listed under two names: only the same full title is a duplicate.
    duplicates: [...byTitle(notes).entries()]
      .map(([name, group]) => group.filter((note) => key(note.title) === name)).filter((group) => group.length > 1).map((group) => group.map((note) => note.id)),
  };
}
