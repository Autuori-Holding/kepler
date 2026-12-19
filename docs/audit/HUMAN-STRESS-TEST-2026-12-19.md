# Human browser stress test, 19 Dec 2026

Scope: the Command Center served by the Rust control plane built from `main` at `4def95a`, on a disposable
instance (throwaway PostgreSQL, fresh organization, test owner created through the sign-up form).
Viewports 1440x900 and 390x844. Browser: Chromium driven through DevTools, one operator, no scripted
shortcuts for the write flows (the crawler in `docs/audit/ui-audit-scripts/` was used only to read state).

The real local instance and the production node were not written to.

## Result

| Area | Result |
| --- | --- |
| Sign-up, wrong password, sign-in, reload | PASS, one defect (D1) |
| Project team create, validation, board switch | PASS |
| Card create, edit all fields, reload, delete (two-step) | PASS, one defect (D2) |
| Brain note create, rename, edit, delete (two-step) | PASS, one defect (D3) |
| Automations: add a routine, pause, delete | PASS, one defect (D5) |
| Market: open details, disable, enable, Esc | PASS, one defect (D8) |
| Settings: Appearance, Models and Keys, Team and Governance, Runtime, Esc | PASS |
| Orchestrator send with no model | PASS (clear message, no crash) |
| Cloud: Overview, OVH, GCP, Deploys, Billing | PASS (neutral empty states) |
| Mobile 390x844, ten views | PASS, `scrollWidth` 390 everywhere, one defect (D4) |
| Console errors, HTTP 5xx, unexpected 404 | 0, 0, 0 |
| Server log after the sweep | only the two expected start-up warnings (no encryption key, no Web Push key on a throwaway instance) |

Counts of observed network failures: one `409` on the terminal session route when no checkout is attached
(handled business error, see D7). Nothing else.

## Defects

| ID | Page and viewport | What the user sees | Severity | Cause |
| --- | --- | --- | --- | --- |
| D1 | Sign-in, desktop | A wrong password shows `Request failed (HTTP 401)` instead of `Invalid credentials` | media | `apiClient.ts` read only `{error}`; sign-in answers `{code, message}`. **Fixed here** (`errorMessage`, test) |
| D2 | Task board card drawer, desktop | Typing a description and pressing Esc closes the drawer and the text is gone, with no save and no warning | alta | Escape unmounts the textarea before the browser blurs it, so `onBlur` never saves. **Fixed here** (blur before close, test fails without it) |
| D3 | Brain, desktop with the right panel open | The note editor is 22 px wide, the body wraps one letter per line | media | `brainVault.css:5` fixes 250 px and 280 px side columns; the narrow rule at line 105 reacts to the viewport, not to the width the vault really has. Not fixed: needs a container query |
| D4 | Brain, 390 px | The empty-state sentence is cut (`...ault.`) behind the file tree | bassa | same grid, absolute file pane over the empty state |
| D5 | Automations, desktop | Deleting a routine removes it at once; cards and notes ask for a second click | bassa | no confirmation on routine delete. Not fixed |
| D6 | Left sidebar, desktop | Group titled `Archivio / Collegati` in an English interface, and the project in focus is listed under it | bassa | `KeplerLeftSidebar.tsx:971`, `ProjectsReposView.tsx:774`. The title is **fixed here** (`Archived and linked`); grouping rule `KeplerLeftSidebar.tsx:254` still files a project without runs under it |
| D7 | Terminal drawer, desktop | Status `error` next to `Connecting Kepler WebSocket PTY session...` when no checkout is attached | bassa | the 409 is expected, the wording is not. Not fixed |
| D8 | Market plugin sheet, desktop | After Esc the focus lands on the navigation, not on the row that opened the sheet | bassa | WCAG 2.4.3; the dialogs fixed in #244 return focus, this sheet does not. Not fixed |

Not defects, checked and rejected: a reload signs the user out (the token lives in memory by design), the
`409` on terminal sessions (handled), a plugin that stayed disabled after a scripted click (a real click
re-enables it).

## Sections to remove or merge

None found. One pair worth a decision: the routine templates stay listed under `Add with one click` after
one of them has been added, so the same routine can be added twice.

## Not tested, and why

- Workflow editor save, publish and run, mandates and approvals: no routine or mandate had a model to run.
- Orchestrator answer with a real model: the instance has none.
- Cloud tabs with real credentials: none configured; only the empty states were read.
- Terminal over a real checkout, file upload and download, Web Push, second user and role isolation.
- Production and the owner's real local instance: read-only, by rule.
