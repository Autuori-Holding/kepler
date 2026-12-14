---
modello: auto
tipo: difficile
file:
  - desktop/src/renderer/src/command-center/cascadeMenu.ts
leggi:
  - desktop/src/renderer/src/command-center/cascadeMenu.test.ts
---
GOAL: implement the pure logic of a cascading menu so that cascadeMenu.test.ts passes.

1. Create `desktop/src/renderer/src/command-center/cascadeMenu.ts` exporting exactly these types:
```ts
export interface MenuNode {
  id: string;
  label: string;
  hint?: string;
  section?: string;
  checked?: boolean;
  danger?: boolean;
  dot?: 'owner' | 'project' | 'team' | 'agent';
  shortcut?: string;
  children?: MenuNode[];
  onSelect?: () => void;
}
export interface Box { left: number; right: number; top: number; bottom: number }
export interface Size { width: number; height: number }
export interface SubmenuPlacement { side: 'right' | 'left'; left: number; top: number; maxHeight: number }
```
2. Add `export function placeSubmenu(parent: Box, row: Box, size: Size, viewport: Size): SubmenuPlacement` with gap 4, margin 8, row offset 6. Right position is parent.right + 4, left position is parent.left - 4 - size.width. Use right when it ends inside viewport.width - 8, else left when it starts at 8 or more, else the side with more room, clamped between 8 and viewport.width - 8 - size.width. maxHeight is min(size.height, viewport.height - 16). top is row.top - 6 clamped between 8 and viewport.height - 8 - maxHeight.
3. Add `export function filterMenu(nodes: MenuNode[], query: string): MenuNode[]`: blank query returns nodes. Compare lower case and without accents (normalize('NFD') and remove marks) against label and hint. A matching node is kept as is. A node with a matching descendant is kept as a copy with only the matching children. Never mutate the input.
4. Add `export function nextIndex(current: number, delta: 1 | -1, length: number): number` as the test describes.
5. Add `export function sectionRuns(nodes: MenuNode[]): Array<{ section: string | undefined; items: MenuNode[] }>` grouping consecutive nodes with the same section.

CHECK:
- every test in cascadeMenu.test.ts passes
- the only file touched is `desktop/src/renderer/src/command-center/cascadeMenu.ts`
