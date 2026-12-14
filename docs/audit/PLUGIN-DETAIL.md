# One plugin detail for the marketplace

Issue #19 asks for a detail card per plugin: identity (an official or category icon), full name,
description, category, state, permissions, requirements, every action (install, configure, enable,
disable, remove) and error diagnostics, opened from the catalog card with the catalog preserved
behind it, and the catalog distinguishing installed, configurable and native plugins. This records
what changed and how it was proven.

## What a plugin now shows

The same plugin is described in three places, so the description is computed once in
`desktop/src/shared/pluginPresentation.ts` and the cards and the sheet both read it:

- `pluginStage` returns one of `native`, `installed`, `configured`, `needs-setup`, `available` or
  `disabled`. Readiness is computed from the requirements themselves, not from the server's
  `configured` flag, which counts an endpoint URL as configuration even when a credential is
  required.
- `pluginRequirements` answers what a plugin needs before its tools work: a credential in the
  workspace vault and a companion MCP server installed in the workspace, each with a met/missing
  mark and a sentence saying how to satisfy it.
- `pluginDiagnostics` returns one sentence per thing that stops the plugin from working, in the order
  a reader can fix it, plus a line when an installed plugin is disabled.
- `pluginKindExplanation` says what the classification means, so `Native` is not a bare badge.

`PluginDetailSheet` (`desktop/src/renderer/src/command-center/components/PluginDetailSheet.tsx`) is
the one place for all of it. It opens from a card in the catalog, from a card in the installed list,
and from the chevron on an installed card in the customizations view; the same sheet carries the
Install action for a catalog item and Configure, Enable/Disable, Remove and the inline vault form for
an installed one. The catalog stays behind it, and a "Back to catalog" button returns to it.

The identity tile is `brandTile`, moved out of `CustomizationsView` into
`components/brandTile.tsx` so the catalog cards, the installed cards and the detail sheet share one
category icon. No publisher logo is invented; the icon is the category glyph already used across the
app.

`SideSheet`, which the detail uses, was a `div` overlay with a backdrop `onClick`. It is now a native
`<dialog>` opened with `showModal()`: the platform traps focus, restores it to the card on close,
paints a real `::backdrop`, and dismisses on Escape and on a click outside without any JavaScript for
the common case (`closedby="any"`). The page behind it does not scroll (`overscroll-behavior:
contain`). Where `closedBy` is unsupported, a pointer fallback keeps the same light dismiss.

## Classification in the catalog

Installed plugin cards now carry the identity tile, the full name as the button that opens the
detail, the publisher, version and category, and the classification badge (`Native`, `Installed`,
`Configured`, `Needs setup`, `Disabled`) instead of a loose "Setup"/"Built In" tag. The installed
section prints a legend with the counts of each kind, so the reader sees at a glance how many plugins
are native, configurable, needing setup or disabled. A catalog item that is not installed is
`Available` and its sheet offers Install.

## How it was measured

An isolated instance of the app (its own state file, its own credential, ports 3100 and 9333, nothing
of the running stack touched) was driven over the Chrome DevTools protocol, with `Page.captureScreenshot`
for the images and `document` reads for the assertions. The plugin fixtures were reset so a plugin
starts in `Needs setup`, which is the interesting state.

What the run proved:

| Step | Result |
| --- | --- |
| Open Cloudflare from the installed list | sheet is a native dialog (`:modal`), title matches, badge `Needs setup`, two unmet requirements, two diagnostics |
| Configure and save a credential | credential requirement turns met, its diagnostic disappears, badge stays `Needs setup` because the companion MCP server is still missing |
| Open Mobbin and save its credential, then enable | badge moves to `Configured`, diagnostics empty |
| Escape | sheet closed, catalog visible, focus back on the page |
| Open an available catalog plugin (AWS Cloud Control) | badge `Available`, requirements listed, single `Install` action |
| Install it | sheet closes, the plugin appears under `Installed`, no console error |
| Open a native plugin (AAA UI Studio) | badge `Native`, only Enable/Disable and no Configure or Remove, kind sentence says it ships with Kepler |
| 390x844 | the sheet is full width (390), no page overflow, the catalog behind it has no horizontal overflow |

Uncaught errors and unhandled rejections were watched for the whole run: none.

| Viewport | Check |
| --- | --- |
| 1440x900 | detail open, available detail, native, configured |
| 390x844 | full-width sheet, catalog cards one column |

Before the change the catalog had no detail at all: actions lived inline and in a kebab menu, and the
name was clamped to two lines with no way to read a plugin's requirements or the reason it was not
working.

## Tests

`desktop/src/shared/pluginPresentation.test.ts` covers the pure logic: a built-in plugin is `native`;
a plugin with an unmet credential is `needs-setup` and becomes `configured` once the credential is
stored; a companion MCP server counts as a requirement of its own; diagnostics read correctly; a
disabled plugin is `disabled`; an uninstalled catalog item is `available`.

`desktop/src/renderer/src/command-center/components/PluginDetailSheet.test.ts` renders the real sheet
in jsdom (with a minimal `showModal`/`close` shim): a catalog item shows its full name, description,
both requirements and Install; an installed plugin reports the missing credential and saves one from
the same sheet, then toggles; a native plugin is called `Native` and hides configuration it does not
need. These fail without the component and without the presentation module.

The full desktop suite is green: 351 files, 3407 passed, 4 skipped. `pnpm typecheck`, `pnpm build` and
`node ../scripts/check-budgets.mjs` are green.

## What is not covered here

The reachable plugin catalog is the customizations view, and that is what the browser run
exercised. `SkillsMarketplaceView` carries its own plugin tab, but every caller opens that view with
`allowedTabs` that excludes `plugins`, so that tab is not reachable today and was left untouched
rather than shipping a change no browser can show.

## Screenshots

![Cloudflare detail at 1440x900](plugin-detail/plugin19-1440-detail.png)
![Cloudflare after saving the credential](plugin-detail/plugin19-1440-after-save.png)
![Mobbin configured at 1440x900](plugin-detail/plugin19-1440-configured.png)
![Available catalog item with Install](plugin-detail/plugin19-1440-available-detail.png)
![Native plugin detail](plugin-detail/plugin19-1440-native.png)
![Full-width detail at 390x844](plugin-detail/plugin19-390-detail.png)
![Catalog cards at 390x844](plugin-detail/plugin19-390-catalog.png)
