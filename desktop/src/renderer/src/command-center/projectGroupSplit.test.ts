import { describe, expect, it } from 'vitest';
import { splitProjectGroups } from './projectGroupSplit';

const groups = [
  { id: 'g-new', projectId: 'p-new' },
  { id: 'g-old', projectId: 'p-old' },
  { id: 'g-repo', projectId: null },
];

describe('sidebar project groups', () => {
  it('lists a project that has no runs yet, and keeps an attached repository in the main list', () => {
    const { active, archived } = splitProjectGroups(groups, new Set(), null);
    expect(active.map((g) => g.id)).toEqual(['g-new', 'g-old', 'g-repo']);
    expect(archived).toEqual([]);
  });

  it('puts only archived projects under Archived and linked, unless one is in focus', () => {
    expect(splitProjectGroups(groups, new Set(['p-old']), null).archived.map((g) => g.id)).toEqual(['g-old']);
    expect(splitProjectGroups(groups, new Set(['p-old']), 'p-old').archived).toEqual([]);
  });
});
