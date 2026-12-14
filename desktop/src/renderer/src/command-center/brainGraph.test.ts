import { describe, expect, it } from 'vitest';
import { brainHealth, brainLinks, missingLinks, wikiLinks, type BrainNote } from './brainGraph';

const note = (id: string, scope: BrainNote['scope'], title: string, content: string, sourceEntryId?: string): BrainNote =>
  ({ id, scope, title, content, tags: [], sourceEntryId });

const notes: BrainNote[] = [
  note('o1', 'owner', 'Answer style', 'Short sentences.'),
  note('p1', 'project', 'Payments', 'Refunds follow [[Answer style]] and [[Checkout|the checkout]]. `[[not a link]]`'),
  note('p2', 'project', 'Checkout', 'See Payments for refunds.'),
  note('t1', 'team', 'Checkout', '[[Checkout]]'),
  note('t2', 'team', 'Review rules', 'Read [[checkout]].'),
  note('a1', 'agent', 'My mistakes', 'Forgot the empty cart. [[Missing page]] Prepayments are fine.', 'p1'),
  note('t3', 'team', 'Release list', 'Check Payments before shipping.'),
  note('o2', 'owner', 'Alone', 'Nothing here.'),
];

describe('wikiLinks', () => {
  it('reads titles, drops aliases and code', () => {
    expect(wikiLinks(notes[1]!.content)).toEqual(['Answer style', 'Checkout']);
    expect(wikiLinks('[[ A ]] [[a]] `[[b]]`\n```\n[[c]]\n```\n[[]]')).toEqual(['A']);
  });
});

describe('brainLinks', () => {
  const links = brainLinks(notes);
  it('finds written, promoted and suggested links, one per pair', () => {
    expect(links).toEqual(expect.arrayContaining([
      { from: 'p1', to: 'o1', kind: 'written' },
      { from: 'p1', to: 'p2', kind: 'written' },
      { from: 't1', to: 'p2', kind: 'written' },
      { from: 't2', to: 't1', kind: 'written' },
      { from: 'p1', to: 'a1', kind: 'promoted' },
      { from: 't3', to: 'p1', kind: 'suggested' },
    ]));
    expect(links).toHaveLength(6);
  });
  it('never links a note to itself', () => {
    expect(brainLinks([note('x', 'owner', 'Payments', '[[Payments]] and Payments again')])).toEqual([]);
  });
});

describe('missingLinks', () => {
  it('lists wikilinks with no note yet', () => {
    expect(missingLinks(notes)).toEqual([{ from: 'a1', title: 'Missing page' }]);
  });
});

describe('brainHealth', () => {
  it('reports orphans, suggestions, missing pages and duplicate titles', () => {
    expect(brainHealth(notes, brainLinks(notes))).toEqual({ orphans: ['o2'], suggested: 1, missing: 1, duplicates: [['p2', 't1']] });
  });
});
