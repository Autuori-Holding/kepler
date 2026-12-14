# Responsive layout at the seven required viewports

Issue #17 asks for a real reflow at 1440x900, 1280x800, 1024x768, 977x1030, 768x1024, 390x844 and
360x800: no global horizontal overflow, no content cut behind an overlay, no play area inside another
one, with a screenshot per viewport. This document records how that was measured and what the
measurement found.

## Three widths, not twenty

The command center CSS used to switch at 1240, 1200, 1180, 1120, 1100, 1024, 1020, 1019, 980, 960,
900, 899, 860, 820, 819, 780, 768, 767, 760, 720, 700, 650, 600 and 560 pixels. Every rule in
`desktop/src/renderer/src/command-center/**/*.css` and `styles.css` now belongs to one of three:

| Tier | Applies at | What it means |
| --- | --- | --- |
| Compact desktop | `max-width: 1279px` | four KPI columns become three, the studio topbar drops its labels |
| Tablet | `max-width: 1023px` | the left rail and the right panel become overlays with a backdrop, Settings takes the screen |
| Phone | `max-width: 767px` | one column everywhere, the tab strips wrap, a table becomes a list of cards |
| Wide | `min-width: 1280px` and `min-width: 1024px` | the complementary rules of the two upper tiers |

The old values were mapped to the nearest tier boundary, never past a required viewport, so 1280 and
1024 keep the layout they had and 977, 768, 390 and 360 gain the compact one. The mapping is the only
change to those files apart from the three fixes below; it moved no colour, no spacing and no
font.

## What the measurement found

The harness drives a real Chrome over the DevTools protocol against an isolated instance of the app
(its own state file, its own PostgreSQL, ports 18090 and 3100, nothing of the running stack touched).
For each viewport and each of the seven screens it clicks the screen, waits, then reads the document:

- `overflow`: `document.scrollWidth - innerWidth`, the global horizontal overflow;
- `clipped`: every visible element whose `overflow: hidden` or `clip` hides at least 4 pixels of its
  own content, minus the deliberate ellipsis and line clamp;
- `nested`: a vertical scroller that contains another vertical scroller.

Before the change the run found two broken screens:

- **390x844 Automations, 6 pixels** and **360x800 Automations, 36 pixels** cut. The tab strip
  (`Marketplace`-style segmented control, `.kp-ag-segmented`) is one row of fixed-width buttons, so the
  last tab left the page and the page's `overflow: hidden` swallowed it. The same strip is used in
  Brain, Projects, Automations and the customizations catalog, so the fix is one rule: below 767 the
  strip wraps and its buttons share the width.
- **The model route table lost its column names.** Above 560 pixels of container the table already
  stacked its cells as blocks (an existing container query at 1040), but the header row was hidden and
  nothing replaced it: at 768x1024 the reader saw four unlabelled lines per route. Each cell now
  carries `data-label`, and the stacked layout prints it.

The same run also showed the settings dialog not closing on Escape at 977, 768, 390 and 360 once the
board, the market and the studio had been visited. A screen behind the dialog stops the key from
reaching `window`, and the dialog listened in the bubble phase. It now listens in the capture phase,
so the dialog on top always wins.

## The table becomes cards

A `.cc-table` that carries `data-label` on its cells turns into a list of cards inside any panel
narrower than 560 pixels: the header row is removed, the first cell becomes the card title, and every
other cell prints its column name on the left and its value on the right. Tables whose cells cannot
carry a static label (markdown tables, the editable grid) keep their horizontal scroll, which is the
honest behaviour for content whose columns are not known ahead of time.

## Results

Each of the seven viewports was checked on seven screens: the orchestrator, Brain, Board, Market,
Automations, the workspace editor and the Settings dialog. 49 checks, no global overflow, no clipped
content, no nested scroller. The Settings dialog was then opened at each viewport with each of its
four tabs: 28 more checks, same result.

| Viewport | Overflow | Clipped | Nested scrollers | Settings tabs |
| --- | --- | --- | --- | --- |
| 1440x900 | 0 | none | none | 4/4 |
| 1280x800 | 0 | none | none | 4/4 |
| 1024x768 | 0 | none | none | 4/4 |
| 977x1030 | 0 | none | none | 4/4 |
| 768x1024 | 0 | none | none | 4/4 |
| 390x844 | 0 | none | none | 4/4 |
| 360x800 | 0 | none | none | 4/4 |

Screenshots, one per required viewport, plus the Settings dialog at 768 and 390 where the card
layout and the full-height dialog are visible:

![1440x900](responsive/1440x900-home.png)
![1280x800](responsive/1280x800-home.png)
![1024x768](responsive/1024x768-home.png)
![977x1030](responsive/977x1030-home.png)
![768x1024](responsive/768x1024-home.png)
![390x844](responsive/390x844-home.png)
![360x800](responsive/360x800-home.png)
![768x1024 settings](responsive/768x1024-settings.png)
![390x844 settings](responsive/390x844-settings.png)

## What is not covered here

The Projects, Agents and swarm board hubs could not be opened in the isolated instance (they need a
project with repositories and a live run), so the labels added to their tables are covered by the type
check and by the shared card rule, not by a browser screenshot. The legacy Electron pages
(`Documents.css`, `TaskPage.css`, `Tabs.css`, `Inbox.css`, `ModelPicker.css`, `PetalLoader.css`) keep
their own widths: they are not part of the command center and were not touched.
