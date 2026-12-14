import { describe, expect, it } from 'vitest';
import { firstRunNotes } from './firstRun';

describe('firstRunNotes', () => {
  it('creates a note only for an answered question', () => {
    expect(firstRunNotes({ style: ' ', never: '', purpose: '' }, 'Shop')).toEqual([]);
    expect(firstRunNotes({ style: '', never: ' Deploy ', purpose: 'Sell shoes' }, 'Shop')).toEqual([
      { scope: 'owner', kind: 'policy', title: 'Ask me before', content: 'Deploy' },
      { scope: 'project', kind: 'context', title: 'What Shop is for', content: 'Sell shoes' },
    ]);
  });
});
