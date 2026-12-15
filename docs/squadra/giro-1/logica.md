---
modello: auto
tipo: agente
file:
  - desktop/src/renderer/src/command-center/boardEdit.ts
  - desktop/src/renderer/src/command-center/boardEdit.test.ts
leggi:
  - desktop/src/renderer/src/command-center/boardModel.ts
---
GOAL: add pure editing helpers for the whiteboard (duplicate, align, distribute, reorder, nudge, JSON export and import) with exact tests.

1. Create `desktop/src/renderer/src/command-center/boardEdit.ts`. It imports `type BoardElement`, `FIRST_PAGE`, `nextId`, `pageOf`, `readElements` from `./boardModel` and nothing else. Every function is pure: it never mutates its input.

2. Add `const MOVABLE = (el: BoardElement): boolean => el.type !== 'arrow' && el.type !== 'page' && el.type !== 'reply';`

3. Export `duplicate(elements: BoardElement[], ids: ReadonlySet<string>, tag = '', offset = 24): { elements: BoardElement[]; added: string[] }`.
   - The copied set is every element whose id is in `ids` and is MOVABLE.
   - Ids come from one `nextId(elements, tag)` generator, called once per copy, in the order of `elements`.
   - Each copy is `{ ...el, id: newId, x: el.x + offset, y: el.y + offset }`.
   - An arrow whose `from` and `to` are both copied is copied too, with `from` and `to` pointing at the new ids. Other arrows are not copied.
   - A copied `table` keeps its own `rows` array cloned (`rows.map((r) => [...r])`), a copied `stroke` keeps `points` cloned.
   - The copies are appended at the end of `elements`. `added` lists the new ids.

4. Export `type AlignMode = 'left' | 'centerX' | 'right' | 'top' | 'centerY' | 'bottom'` and `align(elements, ids, mode): BoardElement[]`.
   - Only MOVABLE elements in `ids` move. Fewer than 2 of them: return `elements` unchanged (same array).
   - `left`: x of each = minimum x. `right`: x + w of each = maximum of x + w. `centerX`: centre of each = centre of the bounding box. `top`, `bottom`, `centerY` the same on y and h.
   - Round every new coordinate with `Math.round`.

5. Export `distribute(elements, ids, axis: 'x' | 'y'): BoardElement[]`.
   - Only MOVABLE elements in `ids`. Fewer than 3: return `elements` unchanged.
   - Sort them by their position on the axis. The first and the last stay. The free space is (last end - first start) minus the sum of all sizes, split in equal gaps between neighbours. Round positions with `Math.round`.

6. Export `reorder(elements, ids, to: 'front' | 'back'): BoardElement[]`.
   - `front`: the elements in `ids` keep their relative order and move to the end of the array.
   - `back`: they move to the start, but every `section` that is not in `ids` stays before them, so a section never covers anything.

7. Export `nudge(elements, ids, dx: number, dy: number): BoardElement[]`: MOVABLE elements in `ids` move by (dx, dy).

8. Export `toJson(elements, page: string): string`: `JSON.stringify({ kind: 'kepler-whiteboard', version: 1, elements: <the elements of that page: MOVABLE ones with pageOf(el) === page, plus the arrows whose two ends are among them> })`. Pages themselves and replies are left out.

9. Export `fromJson(text: string, existing: BoardElement[], page: string, tag = ''): { elements: BoardElement[]; added: string[] } | null`.
   - Parse the text; on a parse error, or when `kind` is not `'kepler-whiteboard'` or `version` is not 1, return `null`.
   - Run the parsed `elements` through `readElements({ elements })`. Keep only MOVABLE ones and arrows. Give every element a new id from `nextId(existing, tag)`, rewrite arrow `from` and `to` through the same map and drop arrows with a missing end. Set `page` to `page` when `page !== FIRST_PAGE`, and remove the `page` key otherwise.
   - Shift the imported group so its top-left corner is 24 below and right of the top-left corner of what is on `page` already (or leave it where it is when the page is empty).
   - Append at the end of `existing`; `added` lists the new ids.

10. Create `desktop/src/renderer/src/command-center/boardEdit.test.ts` with Vitest. Build a small helper `box(id, x, y, w = 100, h = 50)` returning a `shape` element (`kind: 'box'`, `text: ''`, `color: 'blue'`). Tests that must exist, each with exact values:
   - `duplicate` of boxes `e1`, `e2` and the arrow `e3` between them (all selected) gives the new ids `e4`, `e5`, `e6`, shifts the copies by 24, and the new arrow points at `e4` and `e5`.
   - `duplicate` does not copy an arrow whose other end is not selected.
   - `align` `left` of boxes at x 10, 50, 90 gives x 10 for all; `right` of the same boxes (width 100) gives x 90 for all; `centerY` of boxes at y 0 (h 50) and y 100 (h 50) gives y 50 for both.
   - `align` with one element returns the very same array (`toBe`).
   - `distribute` `x` of boxes at x 0, 10 and 300 (all w 100): the free space is (300 + 100 - 0) - 300 = 100, each gap is 50, so the middle box ends at x 150 and the other two stay at 0 and 300.
   - `reorder` `front` moves `e1` after `e3`; `back` moves `e3` before `e1` but after a section `s1` that was first.
   - `nudge` moves only the selected ones.
   - `toJson` then `fromJson` into an empty list gives the same boxes with new ids and an arrow that still joins them.
   - `fromJson` returns `null` for `'not json'` and for `{"kind":"other","version":1,"elements":[]}`.
   - None of the functions mutates its input (compare `JSON.stringify` of the input before and after).

CHECK:
- both files exist and only they are touched
- `boardEdit.ts` imports only from `./boardModel`
- every test in `boardEdit.test.ts` passes with Vitest
- no `any`, no `@ts-ignore`
