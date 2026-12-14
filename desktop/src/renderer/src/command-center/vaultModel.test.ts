import { describe, expect, it } from 'vitest';
import type { BrainNoteRecord } from '../../../shared/brainNotes';
import { backlinks, findNote, folderTree, headings, noteGraph, renameLinks } from './vaultModel';
import { brainHealth, brainLinks } from './brainGraph';

const note = (id: string, title: string, content = 'x', scope: BrainNoteRecord['scope'] = 'project'): BrainNoteRecord => ({
  id, scope, scopeId: scope, kind: 'context', title, content, tags: [], status: 'draft', version: 1, sourceEntryId: null, updatedAt: '2026-01-01T00:00:00Z',
});

describe('vault model', () => {
  const notes = [note('a', 'design/Palette', 'Colors'), note('b', 'Index', 'intro\nSee [[palette]] and [[Roadmap]].', 'team'), note('c', 'Index', 'x')];

  it('builds folders from the slashes in titles', () => {
    const tree = folderTree(notes);
    expect(tree.folders.map((f) => [f.name, f.notes.map((n) => n.id)])).toEqual([['design', ['a']]]);
    expect(tree.notes.map((n) => n.id)).toEqual(['b', 'c']);
  });

  it('follows a link by the note name, preferring the vault it is written in', () => {
    expect(findNote(notes, 'palette', 'team')?.id).toBe('a');
    expect(findNote(notes, 'index', 'team')?.id).toBe('b');
    expect(findNote(notes, 'index', 'project')?.id).toBe('c');
    expect(brainLinks(notes).map((l) => [l.from, l.to])).toContainEqual(['b', 'a']);
    expect(brainHealth(notes, brainLinks(notes)).duplicates).toEqual([['b', 'c']]);
  });

  it('lists who points here, with the line', () => {
    expect(backlinks(notes, notes[0]!).map((b) => [b.note.id, b.line])).toEqual([['b', 'See [[palette]] and [[Roadmap]].']]);
  });

  it('draws a note not written yet as its own dot, and a local graph around one note', () => {
    expect(noteGraph(notes).nodes.filter((n) => n.kind === 'missing').map((n) => n.label)).toEqual(['Roadmap']);
    expect(noteGraph(notes, 'a').nodes.map((n) => n.id).sort()).toEqual(['a', 'b']);
  });

  it('lists the headings with their lines, skipping fenced code', () => {
    expect(headings('# Title\n\n```\n# not one\n```\n## Part')).toEqual([
      { level: 1, text: 'Title', line: 1 },
      { level: 2, text: 'Part', line: 6 },
    ]);
  });

  it('moves links to a renamed note, keeping what they show', () => {
    expect(renameLinks('[[Palette]] [[design/palette|colors]] [[Other]] `[[Palette]]`', 'design/Palette', 'design/Colors')).toBe(
      '[[Colors]] [[Colors|colors]] [[Other]] `[[Palette]]`',
    );
  });
});
