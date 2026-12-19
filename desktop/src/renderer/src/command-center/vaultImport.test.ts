import { describe, expect, it } from 'vitest';
import { importSummary, noteTitle, planImport } from './vaultImport';

const file = (path: string, text = 'body'): { path: string; text: string } => ({ path, text });

describe('vault import', () => {
  it('names notes from the vault root, as Obsidian links do, and drops the extension', () => {
    expect(noteTitle('My Brain/area/Note one.md')).toBe('area/Note one');
    expect(noteTitle('My Brain\\area\\Note.MD')).toBe('area/Note');
    expect(noteTitle('My Brain/Home.md')).toBe('Home');
  });

  it('can keep the picked folder as a top folder so two vaults stay apart', () => {
    expect(noteTitle('My Brain/area/Note.md', true)).toBe('My Brain/area/Note');
    expect(planImport([file('A/x.md')], new Set(), true).notes[0]?.title).toBe('A/x');
  });

  it('takes Markdown only and leaves hidden folders such as .obsidian and .git alone', () => {
    const plan = planImport(
      [file('V/a.md'), file('V/.obsidian/app.md'), file('V/.git/HEAD'), file('V/pic.png'), file('V/sub/b.md')],
      new Set(),
    );
    expect(plan.notes.map((n) => n.title)).toEqual(['a', 'sub/b']);
    expect(plan.skipped).toMatchObject({ hidden: 2, notMarkdown: 1 });
  });

  it('is idempotent: notes already in the vault are skipped, and so are repeats in the same pick', () => {
    const first = planImport([file('V/a.md'), file('V/b.md'), file('V/b.md')], new Set(['a']));
    expect(first.notes.map((n) => n.title)).toEqual(['b']);
    expect(first.skipped.existing).toBe(2);
    const again = planImport([file('V/a.md'), file('V/b.md')], new Set(['a', 'b']));
    expect(again.notes).toHaveLength(0);
  });

  it('skips a note too large or with a name the store would refuse, instead of failing the whole import', () => {
    const big = 'x'.repeat(200_001);
    const longName = `V/${'n'.repeat(250)}.md`;
    const plan = planImport([file('V/big.md', big), file(longName), file('V/ok.md')], new Set());
    expect(plan.notes.map((n) => n.title)).toEqual(['ok']);
    expect(plan.skipped).toMatchObject({ tooLarge: 1, badName: 1 });
  });

  it('says what happened in one sentence', () => {
    const plan = planImport([file('V/a.md'), file('V/x.png')], new Set());
    expect(importSummary(1, plan, 0)).toBe('Imported 1 note, skipped 1 not Markdown.');
    expect(importSummary(3, planImport([], new Set()), 0)).toBe('Imported 3 notes.');
  });
});
