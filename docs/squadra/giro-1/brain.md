---
modello: auto
tipo: difficile
file:
  - desktop/src/renderer/src/command-center/brainGraph.ts
leggi:
  - desktop/src/renderer/src/command-center/brainGraph.test.ts
---
GOAL: derive links between Brain notes so that brainGraph.test.ts passes.

1. Create `desktop/src/renderer/src/command-center/brainGraph.ts` exporting exactly these types:
```ts
export type BrainScope = 'owner' | 'team' | 'project' | 'agent';
export interface BrainNote { id: string; scope: BrainScope; title: string; content: string; tags: string[]; sourceEntryId?: string | null }
export type LinkKind = 'written' | 'promoted' | 'suggested';
export interface BrainLink { from: string; to: string; kind: LinkKind }
export interface BrainHealth { orphans: string[]; suggested: number; missing: number; duplicates: string[][] }
```
2. Add `export function wikiLinks(content: string): string[]`: remove fenced code blocks and inline backtick code, then read every [[Title]] or [[Title|alias]], trim the title, skip empty ones, keep the first spelling of titles that differ only in case.
3. Add `export function brainLinks(notes: BrainNote[]): BrainLink[]`. Titles compare case-insensitive. A title resolves to one note other than the current one: a note with the same scope wins, else the first in input order. Order of precedence, one link per unordered pair: (a) written: each wikilink of a note, from that note to the target; (b) promoted: for a note whose sourceEntryId is the id of another note, from the source to the note; (c) suggested: the note content, with code and every [[...]] removed, mentions the title of another note of 6 characters or more as whole words (escape the title for RegExp, use Unicode letter and digit boundaries), from that note to the resolved target.
4. Add `export function missingLinks(notes: BrainNote[]): Array<{ from: string; title: string }>`: wikilinks whose title matches no note at all.
5. Add `export function brainHealth(notes: BrainNote[], links: BrainLink[]): BrainHealth`: orphans are note ids in no link, suggested counts suggested links, missing is missingLinks(notes).length, duplicates are groups of two or more ids sharing a title (case-insensitive), in input order.

CHECK:
- every test in brainGraph.test.ts passes
- the only file touched is `desktop/src/renderer/src/command-center/brainGraph.ts`
