---
modello: auto
tipo: difficile
file:
  - desktop/src/renderer/src/command-center/graphLayout.ts
leggi:
  - desktop/src/renderer/src/command-center/graphLayout.test.ts
---
GOAL: a deterministic force layout for the Brain graph so that graphLayout.test.ts passes.

1. Create `desktop/src/renderer/src/command-center/graphLayout.ts` exporting:
```ts
export interface LayoutNode { id: string; group: string }
export interface LayoutEdge { from: string; to: string }
export interface Point { x: number; y: number }
export interface LayoutOptions { iterations?: number; margin?: number }
export function layoutGraph(nodes: LayoutNode[], edges: LayoutEdge[], size: { width: number; height: number }, options: LayoutOptions = {}): Map<string, Point>
```
2. Defaults: margin 40, iterations 260 (use 120 when there are more than 80 nodes). Return an empty map for no nodes. If width or height is not larger than twice the margin, or there is exactly one node, put every node at the center (width / 2, height / 2).
3. Each group gets an anchor evenly spaced on an ellipse around the center (radius 32 percent of width and height, groups sorted by name, first at the top). Start node i near its anchor with a golden-angle offset (angle i * 2.39996, radius growing with i inside the group). No randomness.
4. Each iteration: all pairs repel (force proportional to 1 / distance squared, capped), edges between known ids pull toward length 90, each node is pulled toward its group anchor, then positions are clamped inside the margins. Cool the step size from 1 to 0.1.
5. After the iterations run up to 40 passes that push apart any two nodes closer than 34 and clamp again. Handle identical positions by separating them along an angle derived from their indices.

CHECK:
- every test in graphLayout.test.ts passes
- the only file touched is `desktop/src/renderer/src/command-center/graphLayout.ts`
