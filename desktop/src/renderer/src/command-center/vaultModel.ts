// A Brain seen as vaults of notes: folders from the slashes in a title, blocks to edit one at a
// time, headings, and who links to whom.
import type { BrainNoteRecord, BrainNotesView } from '../../../shared/brainNotes';
import { brainLinks, noteName, wikiLinks } from './brainGraph';
import { withAdjacency, type GraphData, type GraphLink, type GraphNode } from './forceGraph';

export interface Vault {
  id: string;
  label: string;
  scope: BrainNoteRecord['scope'];
  agentId?: string;
}

/** The vaults of one project: its own, its team's, one per agent, and the owner's. */
export function vaultsOf(data: BrainNotesView, projectName: string): Vault[] {
  return [
    { id: 'project', label: projectName, scope: 'project' },
    ...(data.teamId ? [{ id: 'team', label: 'Team', scope: 'team' as const }] : []),
    ...data.agents.map((agent) => ({ id: `agent:${agent.id}`, label: agent.name, scope: 'agent' as const, agentId: agent.id })),
    ...(data.ownerVisible ? [{ id: 'owner', label: 'Yours', scope: 'owner' as const }] : []),
  ];
}

export const vaultOf = (note: Pick<BrainNoteRecord, 'scope' | 'scopeId'>): string => (note.scope === 'agent' ? `agent:${note.scopeId}` : note.scope);

export interface Folder {
  name: string;
  path: string;
  folders: Folder[];
  notes: BrainNoteRecord[];
}

/** `area/sub/Name` puts a note in folders, without the store knowing about folders. */
export function folderTree(notes: BrainNoteRecord[]): Folder {
  const root: Folder = { name: '', path: '', folders: [], notes: [] };
  for (const note of notes) {
    let folder = root;
    for (const part of note.title.split('/').slice(0, -1).filter(Boolean)) {
      let next = folder.folders.find((f) => f.name === part);
      if (!next) folder.folders.push((next = { name: part, path: `${folder.path}${part}/`, folders: [], notes: [] }));
      folder = next;
    }
    folder.notes.push(note);
  }
  const sort = (folder: Folder): Folder => {
    folder.folders.sort((a, b) => a.name.localeCompare(b.name)).forEach(sort);
    folder.notes.sort((a, b) => noteName(a.title).localeCompare(noteName(b.title)));
    return folder;
  };
  return sort(root);
}

/** Paragraphs, lists and fenced code, each editable on its own. */
export function splitBlocks(content: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fenced = false;
  const close = (): void => {
    if (current.length) blocks.push(current.join('\n'));
    current = [];
  };
  for (const line of content.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    if (!fenced && !line.trim()) close();
    else current.push(line);
  }
  close();
  return blocks;
}

export const joinBlocks = (blocks: string[]): string => blocks.filter((block) => block.trim()).join('\n\n');

export function headings(content: string): Array<{ level: number; text: string; block: number }> {
  return splitBlocks(content).flatMap((block, index) => {
    const match = /^(#{1,6})\s+(.+)/.exec(block);
    return match ? [{ level: match[1]!.length, text: match[2]!.trim(), block: index }] : [];
  });
}

/** `[[Note|shown]]` as a markdown link the reader can follow. Code is left as written. */
export function linkify(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target: string, alias?: string) => `[${alias ?? target}](#wiki=${encodeURIComponent(target.trim()).replace(/\(/g, '%28').replace(/\)/g, '%29')})`),
    )
    .join('');
}

/** The note `[[title]]` means when written in a vault: the same vault wins, then any. */
export function findNote(notes: BrainNoteRecord[], title: string, vault: string): BrainNoteRecord | undefined {
  const wanted = title.trim().toLowerCase();
  const matches = notes.filter((note) => note.title.toLowerCase() === wanted || noteName(note.title).toLowerCase() === wanted);
  return matches.find((note) => vaultOf(note) === vault) ?? matches[0];
}

/** The notes that point at this one, with the line where they do. */
export function backlinks(notes: BrainNoteRecord[], target: BrainNoteRecord): Array<{ note: BrainNoteRecord; line: string }> {
  return notes.flatMap((note) => {
    if (note.id === target.id) return [];
    const line = note.content.split('\n').find((text) => wikiLinks(text).some((title) => findNote(notes, title, vaultOf(note))?.id === target.id));
    return line ? [{ note, line: line.trim().slice(0, 160) }] : [];
  });
}

/** Notes and the links between them; links to notes not written yet show as their own dots. */
export function noteGraph(notes: BrainNoteRecord[], around?: string): GraphData {
  const nodes: GraphNode[] = notes.map((note) => ({ id: note.id, label: noteName(note.title), kind: vaultOf(note).split(':')[0]!, degree: 0 }));
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const links: GraphLink[] = brainLinks(notes).map((link) => ({ source: index.get(link.from)!, target: index.get(link.to)!, viaTag: link.kind === 'suggested' }));
  for (const note of notes) {
    for (const title of wikiLinks(note.content)) {
      if (findNote(notes, title, vaultOf(note))) continue;
      const id = `missing:${title.toLowerCase()}`;
      if (!index.has(id)) {
        index.set(id, nodes.length);
        nodes.push({ id, label: title, kind: 'missing', degree: 0 });
      }
      links.push({ source: index.get(note.id)!, target: index.get(id)!, viaTag: true });
    }
  }
  for (const link of links) {
    nodes[link.source]!.degree += 1;
    nodes[link.target]!.degree += 1;
  }
  const full = withAdjacency(nodes, links);
  if (around === undefined) return full;
  // The local graph: one note and what it touches.
  const centre = index.get(around);
  if (centre === undefined) return withAdjacency([], []);
  const keep = [centre, ...(full.adjacency[centre] ?? [])];
  const at = new Map(keep.map((old, i) => [old, i]));
  return withAdjacency(
    keep.map((old) => nodes[old]!),
    links.filter((link) => at.has(link.source) && at.has(link.target)).map((link) => ({ ...link, source: at.get(link.source)!, target: at.get(link.target)! })),
  );
}

/** After a rename, points the links that meant the old note at its new name. */
export function renameLinks(content: string, from: string, to: string): string {
  const old = new Set([from.toLowerCase(), noteName(from).toLowerCase()]);
  return content
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/\[\[([^\]|\n]+)(\|[^\]\n]+)?\]\]/g, (whole, target: string, alias = '') => (old.has(target.trim().toLowerCase()) ? `[[${noteName(to)}${alias}]]` : whole)),
    )
    .join('');
}
