import { describe, expect, it } from 'vitest';
import type { BrainNoteRecord } from '../../../shared/brainNotes';
import { backlinks, findNote, folderTree, headings, joinBlocks, linkify, noteGraph, renameLinks, splitBlocks } from './vaultModel';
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

  it('splits into blocks that join back, keeping fenced code whole', () => {
    const text = '# Title\n\n- one\n- two\n\n```\na\n\nb\n```\n\nend';
    expect(splitBlocks(text)).toEqual(['# Title', '- one\n- two', '```\na\n\nb\n```', 'end']);
    expect(joinBlocks(splitBlocks(text))).toBe(text);
    expect(headings(text)).toEqual([{ level: 1, text: 'Title', block: 0 }]);
  });

  it('moves links to a renamed note, keeping what they show', () => {
    expect(renameLinks('[[Palette]] [[design/palette|colors]] [[Other]] `[[Palette]]`', 'design/Palette', 'design/Colors')).toBe(
      '[[Colors]] [[Colors|colors]] [[Other]] `[[Palette]]`',
    );
  });

  it('turns wiki links into links, except inside code', () => {
    expect(linkify('[[A (b)|shown]] `[[code]]`')).toBe('[shown](#wiki=A%20%28b%29) `[[code]]`');
  });
});
